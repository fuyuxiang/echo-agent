//! Document authority is deliberately separate from model catalogue hints.
//! A successful text connection test never confers permission to send images.
use super::{ConfiguredModelAccess, Digest, Mutex, OnceLock, Sha256};
use crate::provider_text::media::Image;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, time::Duration};

pub(crate) fn enabled(key: &str) -> bool {
    std::env::var(key).as_deref() == Ok("1")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Capabilities {
    pub planner: bool,
    direct_vision: bool,
    pub revision: String,
    pub recipient: String,
    pub max_images: usize,
    source: &'static str,
    status: String,
    checked_at: Option<i64>,
    scoped_pdf: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Proof {
    status: String,
    checked_at: Option<i64>,
    main_images: usize,
    revision: String,
    model: String,
    host: String,
}

static PROOFS: std::sync::LazyLock<Mutex<HashMap<String, Proof>>> =
    std::sync::LazyLock::new(Default::default);

fn valid_at(status: &str, when: i64, now: i64) -> bool {
    (0..if status == "temporary" {
        60_000
    } else {
        86_400_000
    })
        .contains(&now.saturating_sub(when))
}

fn identity(access: &ConfiguredModelAccess, revision: &str, account: u64) -> String {
    static RUN: OnceLock<uuid::Uuid> = OnceLock::new();
    let material = json!([
        1,
        RUN.get_or_init(uuid::Uuid::new_v4),
        account,
        revision,
        access.catalog_model_id,
        access.endpoint,
        access.api_backend,
        access.remote_model_id,
        access.api_key,
        access.auth_scheme,
        access.extra_headers
    ]);
    format!("{:x}", Sha256::digest(material.to_string().as_bytes()))
}

fn gateway_url(access: &ConfiguredModelAccess) -> Result<url::Url, String> {
    let mut url = url::Url::parse(&access.endpoint).map_err(|_| "组织模型地址无效")?;
    let prefix = url
        .path()
        .strip_suffix("/api/v1/llm/v1/chat/completions")
        .ok_or("组织网关暂不支持文档能力验证")?;
    url.set_path(&format!("{prefix}/api/v1/llm/document-capabilities"));
    url.set_query(None);
    url.query_pairs_mut()
        .append_pair("model", &access.remote_model_id);
    Ok(url)
}

async fn gateway(access: &ConfiguredModelAccess) -> Result<Proof, String> {
    let client = super::provider_http_client(Duration::from_secs(8))?;
    let res = access
        .authorize(client.get(gateway_url(access)?))?
        .send()
        .await
        .map_err(|_| "无法核对组织模型")?;
    if !res.status().is_success() {
        return Err("组织网关未提供可用的文档能力".into());
    }
    let (bytes, truncated) = super::provider_response_bytes(res, 16384)
        .await
        .map_err(|_| "无法核对组织模型")?;
    let invalid = "组织模型能力回执无效";
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
    let mut proof: Proof = serde_json::from_value(body["data"].clone()).map_err(|_| invalid)?;
    if truncated
        || proof.revision.len() != 64
        || !proof.revision.bytes().all(|b| b.is_ascii_hexdigit())
        || proof.host.trim().is_empty()
        || proof.model.trim().is_empty()
    {
        return Err(invalid.into());
    }
    if proof.status == "unknown" {
        proof.checked_at = Some(chrono::Utc::now().timestamp_millis());
    }
    Ok(proof)
}

struct Connection {
    access: ConfiguredModelAccess,
    gateway: bool,
    key: String,
    permitted: bool,
}

fn connection(model: &str) -> Result<Connection, String> {
    crate::harness::policy::require_model(model)?;
    let config = super::read_config_checked()?;
    let access = super::configured_model_access_from_config(&config, model)?;
    let key = identity(
        &access,
        &super::model_config_revision_of(&config),
        crate::org::knowledge_account_generation(),
    );
    let gateway = config
        .get("model")
        .and_then(|m| m.get(model))
        .is_some_and(super::is_organization_model)
        || gateway_url(&access).is_ok();
    let permitted = super::declared_model_capabilities(&config, model).images != Some(false);
    Ok(Connection {
        access,
        key,
        gateway,
        permitted,
    })
}

impl Connection {
    fn capabilities(&mut self) -> Result<Capabilities, String> {
        let mut proofs = PROOFS.lock().map_err(|_| "无法读取文档验证状态")?;
        let now = chrono::Utc::now().timestamp_millis();
        proofs.retain(|_, p| p.checked_at.is_some_and(|t| valid_at(&p.status, t, now)));
        let proof = proofs.get(&self.key);
        let planner = enabled("ECHO_DOCUMENT_PLANNER");
        let direct_vision = enabled("ECHO_DIRECT_DOCUMENT_VISION") && self.permitted;
        let verified = proof.filter(|v| v.status == "verified" && direct_vision && planner);
        let max_images = verified.map_or(0, |p| p.main_images.min(12));
        let status = proof.map_or("unknown", |p| p.status.as_str());
        let recipient = if self.gateway && planner {
            let proof = proof.ok_or("尚未核对组织模型的实际接收方，请重新加载")?;
            self.access
                .extra_headers
                .retain(|(k, _)| !k.eq_ignore_ascii_case("x-echo-document-revision"));
            self.access
                .extra_headers
                .push(("x-echo-document-revision".into(), proof.revision.clone()));
            format!("{} / {}", proof.host, proof.model)
        } else {
            let url = url::Url::parse(&self.access.endpoint).map_err(|_| "模型地址无效")?;
            format!(
                "{} / {}",
                url.origin().ascii_serialization(),
                self.access.remote_model_id
            )
        };
        let version = json!([
            self.key,
            planner,
            direct_vision,
            max_images,
            proof.map(|p| &p.revision)
        ]);
        let revision = format!("{:x}", Sha256::digest(version.to_string().as_bytes()));
        Ok(Capabilities {
            planner,
            direct_vision,
            revision,
            recipient,
            max_images,
            source: if self.gateway { "gateway" } else { "local" },
            status: status.into(),
            checked_at: proof.and_then(|p| p.checked_at),
            scoped_pdf: false,
        })
    }
}

pub(crate) fn bound(
    model: &str,
    revision: &str,
) -> Result<(Capabilities, ConfiguredModelAccess), String> {
    let mut conn = connection(model)?;
    let snapshot = conn.capabilities()?;
    if !snapshot.planner || snapshot.revision != revision {
        return Err("文档接收方、能力或账号已变化，请重新确认".into());
    }
    Ok((snapshot, conn.access))
}

/// The bound chat channel can verify account/model changes without
/// contacting the gateway or receiving access to an external request.
pub(crate) fn local_revision(model: &str) -> Result<String, String> {
    if !enabled("ECHO_DOCUMENT_PLANNER") {
        return Err("文档阅读已关闭".into());
    }
    Ok(connection(model)?.key)
}

#[tauri::command]
pub(crate) async fn document_capabilities(model_id: String) -> Result<Capabilities, String> {
    if !enabled("ECHO_DOCUMENT_PLANNER") {
        // Leave the old attachment flow intact even with no configured model.
        return Ok(Capabilities {
            planner: false,
            direct_vision: false,
            revision: String::new(),
            recipient: String::new(),
            max_images: 0,
            source: "local",
            status: "unknown".into(),
            checked_at: None,
            scoped_pdf: false,
        });
    }
    let mut conn = connection(&model_id)?;
    if conn.gateway {
        let proof = gateway(&conn.access).await?;
        if connection(&model_id)?.key != conn.key {
            return Err("模型已变化，请重新确认".into());
        }
        PROOFS
            .lock()
            .map_err(|_| "无法保存验证状态")?
            .insert(conn.key.clone(), proof);
    }
    conn.capabilities()
}

pub(crate) fn sample(count: usize) -> Result<(Vec<Image>, Vec<Value>), String> {
    // Random four-digit labels on opposite sides, encoded only in pixels.
    const GLYPHS: [u16; 10] = [
        0o75557, 0o26227, 0o71747, 0o71717, 0o55711, 0o74717, 0o74757, 0o71111, 0o75757, 0o75717,
    ];
    let mut images = vec![];
    let mut marks = vec![];
    let flip = uuid::Uuid::new_v4().as_bytes()[0] & 1;
    for i in 0..count {
        let token = uuid::Uuid::new_v4();
        let code = format!("{:04}", token.as_u128() % 10000);
        let left = (i + usize::from(flip)).is_multiple_of(2);
        let mut bitmap = image::RgbImage::from_pixel(480, 144, image::Rgb([255; 3]));
        for (n, digit) in code.bytes().enumerate() {
            let glyph = GLYPHS[(digit - b'0') as usize];
            for pixel in 0..15 {
                if glyph & (1 << (14 - pixel)) == 0 {
                    continue;
                }
                let x = (if left { 20 } else { 280 }) + (4 * n as u32 + pixel % 3) * 12;
                let y = 42 + (pixel / 3) * 12;
                for dx in 0..12 {
                    for dy in 0..12 {
                        bitmap.put_pixel(x + dx, y + dy, image::Rgb([0; 3]));
                    }
                }
            }
        }
        let mut data = std::io::Cursor::new(vec![]);
        bitmap
            .write_to(&mut data, image::ImageFormat::Png)
            .map_err(|_| "无法生成内置样本")?;
        images.push(Image {
            mime: "image/png",
            data: STANDARD.encode(data.into_inner()),
        });
        marks.push(json!({"code":code,"side":if left{"left"}else{"right"}}));
    }
    Ok((images, marks))
}

fn matches_response(text: &str, marks: &[Value]) -> bool {
    serde_json::from_str::<Value>(text).is_ok_and(|v| v == json!({"marks":marks}))
}

#[tauri::command]
pub(crate) async fn probe_document_model(
    model_id: String,
    revision: String,
) -> Result<Capabilities, String> {
    let client = super::provider_http_client(Duration::from_secs(30))?;
    let mut conn = connection(&model_id)?;
    let caps = conn.capabilities()?;
    if conn.gateway || !caps.planner || !caps.direct_vision || revision != caps.revision {
        return Err("请核对当前模型和文档识图开关。组织模型由管理员验证。".into());
    }
    let mut status = "verified";
    let mut main_images = 0;
    for count in [1, 2] {
        let (_, access) = bound(&model_id, &revision)?;
        let (images, marks) = sample(count)?;
        let result = crate::provider_text::complete_with_images(
            &client,
            &access,
            "按图片顺序识别每张图的四位数字及其所在的左半边或右半边。只返回 JSON 对象。",
            r#"格式为 {"marks":[{"code":"四位数字字符串","side":"left 或 right"}]}，保留前导零。"#,
            &images,
            |_| {},
        )
        .await;
        match result {
            Ok(text) if matches_response(&text, &marks) => main_images = count,
            other => {
                if main_images == 0 {
                    status = if other.is_err() {
                        "temporary"
                    } else {
                        "unsupported"
                    };
                }
                break;
            }
        }
    }
    bound(&model_id, &revision)?;
    let proof = Proof {
        status: status.into(),
        checked_at: Some(chrono::Utc::now().timestamp_millis()),
        main_images,
        revision: uuid::Uuid::new_v4().to_string(),
        model: String::new(),
        host: String::new(),
    };
    PROOFS
        .lock()
        .map_err(|_| "无法保存验证状态")?
        .insert(conn.key.clone(), proof);
    conn.capabilities()
}
#[cfg(test)]
mod tests {
    use super::*;

    fn access() -> ConfiguredModelAccess {
        ConfiguredModelAccess {
            api_key: "test-secret".into(),
            endpoint: "https://host/api/v1/llm/v1/chat/completions".into(),
            catalog_model_id: Some("local".into()),
            remote_model_id: "same".into(),
            api_backend: "chat_completions".into(),
            auth_scheme: "bearer".into(),
            extra_headers: vec![],
        }
    }

    #[test]
    fn revision_matches_only_same_account_connection_model_credential_and_adapter() {
        let mut model = access();
        let key = identity(&model, "a", 1);
        assert_ne!(key, identity(&model, "b", 1));
        assert_ne!(key, identity(&model, "a", 2));
        model.api_key = "new".into();
        assert_ne!(key, identity(&model, "a", 1));
        model = access();
        model.endpoint.push_str("?route=other");
        assert_ne!(key, identity(&model, "a", 1));
        model = access();
        model.remote_model_id = "another".into();
        assert_ne!(key, identity(&model, "a", 1));
        assert!(!key.contains("test-secret"));
    }

    #[test]
    fn vision_probe_rejects_text_only_wrong_order_and_stale_proof() {
        let (images, marks) = sample(2).unwrap();
        assert_eq!(images.len(), 2);
        assert_ne!(marks[0]["side"], marks[1]["side"]);
        assert!(matches_response(
            &serde_json::json!({"marks":marks}).to_string(),
            &marks
        ));
        assert!(!matches_response(r#"{"answer":"ok"}"#, &marks));
        assert!(!matches_response(
            &serde_json::json!({"marks":[marks[1],marks[0]]}).to_string(),
            &marks
        ));
        assert!(!matches_response(
            &serde_json::json!({"marks":[marks[0]]}).to_string(),
            &marks
        ));
        assert!(valid_at("verified", 1, 86_400_000));
        assert!(!valid_at("verified", 1, 86_400_001));
        assert!(!valid_at("temporary", 1, 60_001));
    }

    #[test]
    fn gateway_cannot_redirect_capability_check_to_an_unrelated_host_or_origin_path() {
        let mut model = access();
        assert_eq!(
            gateway_url(&model).unwrap().as_str(),
            "https://host/api/v1/llm/document-capabilities?model=same"
        );
        model.endpoint = "https://host/v1/chat/completions".into();
        assert!(gateway_url(&model).is_err());
    }
}
