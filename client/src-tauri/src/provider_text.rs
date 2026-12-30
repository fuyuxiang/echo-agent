//! Bounded, tool-free requests for features that consume model text.
use futures::StreamExt;
pub(crate) mod document_file;
pub(crate) mod media;

const MAX_API_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

async fn response_bytes_bounded(response: reqwest::Response) -> Result<Vec<u8>, String> {
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "读取模型响应失败")?;
        if bytes.len().saturating_add(chunk.len()) > MAX_API_RESPONSE_BYTES {
            return Err("模型响应超过大小上限".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub(crate) fn visible_completion_text(value: &str) -> &str {
    let mut visible = value.trim();
    while let Some(reasoning) = visible.strip_prefix("<think>") {
        let Some((_, remainder)) = reasoning.split_once("</think>") else {
            return "";
        };
        visible = remainder.trim_start();
    }
    visible.trim()
}

/// Use a configured provider for isolated, tool-free text generation.
pub(crate) async fn complete_text(
    client: &reqwest::Client,
    access: &crate::providers::ConfiguredModelAccess,
    system: &str,
    user: &str,
) -> Result<String, String> {
    complete_text_with_usage(client, access, system, user, |_| {}).await
}

pub(crate) async fn complete_text_with_usage(
    client: &reqwest::Client,
    access: &crate::providers::ConfiguredModelAccess,
    system: &str,
    user: &str,
    report_usage: impl FnOnce(&serde_json::Value),
) -> Result<String, String> {
    complete_with_images(client, access, system, user, &[], report_usage).await
}

pub(crate) async fn complete_with_images(
    client: &reqwest::Client,
    access: &crate::providers::ConfiguredModelAccess,
    system: &str,
    user: &str,
    images: &[media::Image],
    report_usage: impl FnOnce(&serde_json::Value),
) -> Result<String, String> {
    complete_labeled(client, access, system, user, images, None, report_usage).await
}

pub(crate) async fn complete_labeled(
    client: &reqwest::Client,
    access: &crate::providers::ConfiguredModelAccess,
    system: &str,
    user: &str,
    images: &[media::Image],
    labels: Option<&[String]>,
    report_usage: impl FnOnce(&serde_json::Value),
) -> Result<String, String> {
    let mut body = match access.api_backend.as_str() {
        "responses" => serde_json::json!({
            "model": access.remote_model_id, "instructions": system, "input": user,
            "max_output_tokens": 4096, "stream": false,
        }),
        "messages" => serde_json::json!({
            "model": access.remote_model_id, "system": system, "max_tokens": 4096,
            "messages": [{ "role": "user", "content": user }], "stream": false,
        }),
        _ => serde_json::json!({
            "model": access.remote_model_id,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user}
            ],
            "stream": false,
        }),
    };
    if let Some(labels) = labels {
        if images.len() != labels.len() {
            return Err("图像与来源数量不一致".into());
        }
        media::attach_labeled(&mut body, &access.api_backend, user, images, labels);
        let gateway = access
            .extra_headers
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case("x-echo-document-revision"));
        let limit = if gateway {
            2 * 1024 * 1024
        } else {
            8 * 1024 * 1024
        };
        if serde_json::to_vec(&body)
            .map_err(|_| "无法核对文档请求")?
            .len()
            > limit
        {
            return Err("图文请求超过所选连接的传输上限，未发送".into());
        }
    } else {
        media::attach(&mut body, &access.api_backend, user, images);
    }
    let request = access.authorize(client.post(&access.endpoint).json(&body))?;
    crate::harness::policy::require_model_identity(access.catalog_model_id.as_deref())?;
    let response = request.send().await.map_err(|_| "无法连接所选模型")?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("所选模型返回 HTTP {status}"));
    }
    let bytes = response_bytes_bounded(response).await?;
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "模型返回了无效响应")?;
    if value["usage"].is_object() {
        report_usage(&value["usage"]);
    }
    check_response_complete(&value, &access.api_backend)?;
    let text = access.response_text(&value).ok_or("模型没有返回文本")?;
    let visible = visible_completion_text(&text);
    if visible.is_empty() || value.get("error").is_some_and(|error| !error.is_null()) {
        return Err("模型没有返回文本".into());
    }
    if access.api_key.is_empty() {
        Ok(visible.to_owned())
    } else {
        Ok(visible.replace(&access.api_key, "[REDACTED]"))
    }
}

pub(crate) fn check_response_complete(
    value: &serde_json::Value,
    backend: &str,
) -> Result<(), String> {
    let incomplete = match backend {
        "responses" => value["status"]
            .as_str()
            .is_some_and(|status| status != "completed"),
        "messages" => matches!(
            value["stop_reason"].as_str(),
            Some(
                "max_tokens"
                    | "model_context_window_exceeded"
                    | "pause_turn"
                    | "refusal"
                    | "tool_use"
            )
        ),
        _ => matches!(
            value
                .pointer("/choices/0/finish_reason")
                .and_then(serde_json::Value::as_str),
            Some("length" | "content_filter" | "tool_calls" | "function_call")
        ),
    };
    if incomplete {
        return Err("模型未完成输出，请重试或更换模型".into());
    }
    Ok(())
}
