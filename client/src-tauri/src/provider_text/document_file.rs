//! Private synthetic PDF pilot for the file-id chat protocol.
//! No attachment path, user bytes or model-supplied URL can enter this adapter.
use super::media::Image;
use crate::providers::{documents::sample, ConfiguredModelAccess};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{io::Write, path::Path, time::Instant};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    source: String,
    format: String,
    origin: String,
    revision: String,
    whole_document: bool,
    consented: bool,
    delete_supported: bool,
    retention_hours: u32,
    max_retention_hours: u32,
    input_micros: u32,
    output_micros: u32,
    max_cost_micros: u64,
}

// A closed two-page template with one visible text marker and a separate
// raster-only four-digit code on each page. No names, paths or metadata.
fn synthetic_pdf(images: &[Image], labels: &[String]) -> Option<Vec<u8>> {
    let mut objects = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Count 2 /Kids [4 0 R 7 0 R] >>".to_vec(),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
    ];
    for (image, label) in images.iter().zip(labels) {
        let pixels = image::load_from_memory(&STANDARD.decode(&image.data).ok()?)
            .ok()?
            .into_luma8();
        let id = objects.len() + 1;
        let draw = format!("BT /F 18 Tf 16 174 Td ({label}) Tj ET\nq 480 0 0 144 0 0 cm /I Do Q");
        objects.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 208] /Contents {} 0 R /Resources << /Font << /F 3 0 R >> /XObject << /I {} 0 R >> >> >>",id+1,id+2).into_bytes());
        objects
            .push(format!("<< /Length {} >>\nstream\n{draw}\nendstream", draw.len()).into_bytes());
        let mut raster = format!("<< /Type /XObject /Subtype /Image /Width 480 /Height 144 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length {} >>\nstream\n",pixels.len()).into_bytes();
        raster.extend(pixels.into_raw());
        raster.extend(b"\nendstream");
        objects.push(raster);
    }
    let mut pdf = b"%PDF-1.5\n".to_vec();
    let mut table = String::from("xref\n0 10\n0000000000 65535 f \n");
    for (i, object) in objects.into_iter().enumerate() {
        table.push_str(&format!("{:010} 00000 n \n", pdf.len()));
        writeln!(pdf, "{} 0 obj", i + 1).ok()?;
        pdf.extend(object);
        pdf.extend(b"\nendobj\n");
    }
    let start = pdf.len();
    writeln!(
        pdf,
        "{table}trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n{start}\n%%EOF"
    )
    .ok()?;
    Some(pdf)
}

fn score(response: &Value, expected: &[Value], policy: &Policy, start: Instant) -> Option<Value> {
    let reply: Value =
        serde_json::from_str(response.pointer("/choices/0/message/content")?.as_str()?).ok()?;
    let pages = reply["pages"].as_array()?;
    if pages.len() > expected.len() {
        return None;
    }
    let correct = |keys: &[&str]| {
        pages
            .iter()
            .zip(expected)
            .filter(|(actual, goal)| keys.iter().all(|k| actual[*k] == goal[*k]))
            .count()
    };
    let input = response["usage"]["prompt_tokens"].as_u64()?;
    let output = response["usage"]["completion_tokens"].as_u64()?;
    let cost = input
        .checked_mul(policy.input_micros.into())?
        .checked_add(output.checked_mul(policy.output_micros.into())?)?;
    Some(
        json!({"text":correct(&["marker"]),"visual":correct(&["code","side"]),
        "code":correct(&["code"]),"position":correct(&["side"]),"missingPages":expected.len()-pages.len(),
        "tokens":input.checked_add(output)?,"costMicros":cost,"latencyMs":start.elapsed().as_millis()}),
    )
}

// No IPC entry point. This synthetic trial is independent of document turns.
// Only an explicitly approved native transport may consume the requests.
#[allow(dead_code)]
pub(crate) async fn run_synthetic_trial(
    app: &tauri::AppHandle,
    model: &str,
    policy: Value,
) -> Value {
    use crate::providers::documents::{bound, enabled};
    let blocked = json!({"status":"blocked"});
    let Some(revision) = policy["revision"].as_str() else {
        return blocked;
    };
    let Ok((_, access)) = bound(model, revision) else {
        return blocked;
    };
    let Ok(directory) = crate::paths::desktop_data_dir(app) else {
        return blocked;
    };
    let result = trial(
        policy,
        &access,
        &directory.join("document-pdf-trial.pending"),
        |revision| {
            enabled("ECHO_SCOPED_FILE_INPUT")
                && bound(model, revision)
                    .is_ok_and(|(capabilities, _)| capabilities.max_images >= 2)
        },
        |client, request| async move {
            let response = client.execute(request).await.ok()?;
            if !response.status().is_success() {
                return None;
            }
            let bytes = super::response_bytes_bounded(response).await.ok()?;
            serde_json::from_slice(&bytes).ok()
        },
    )
    .await;
    if result["status"] == "delete_unconfirmed" {
        tracing::warn!("合成 PDF 的远端删除尚未确认，已暂停后续上传");
    }
    tracing::info!(status = %result["status"], reason = %result["reason"], "合成 PDF 试验结束");
    result
}

// The harness supplies the verified connection and intercepts every request.
// A missing or wrong deletion receipt leaves the marker across process restarts.
async fn trial<F: std::future::Future<Output = Option<Value>>>(
    input: Value,
    access: &ConfiguredModelAccess,
    pending: &Path,
    current: impl Fn(&str) -> bool,
    mut send: impl FnMut(reqwest::Client, reqwest::Request) -> F,
) -> Value {
    let blocked = json!({"status":"blocked","reason":"policy"});
    if input.get("bytes").is_some() {
        return json!({"status":"blocked","reason":"source"});
    }
    if input.get("pages").is_some() {
        return json!({"status":"blocked","reason":"scope"});
    }
    let Ok(p) = serde_json::from_value::<Policy>(input) else {
        return blocked;
    };
    if p.source != "synthetic" || p.format != "pdf" {
        return json!({"status":"blocked","reason":"source"});
    }
    if !p.whole_document {
        return json!({"status":"blocked","reason":"scope"});
    }
    let Ok(url) = url::Url::parse(&access.endpoint) else {
        return blocked;
    };
    let reserve = 10_240 * u64::from(p.input_micros) + 512 * u64::from(p.output_micros);
    if !current(&p.revision)
        || !p.consented
        || !p.delete_supported
        || p.retention_hours > p.max_retention_hours
        || 2 * reserve > p.max_cost_micros
        || pending.exists()
    {
        return blocked;
    }
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.origin().ascii_serialization() != p.origin
        || url.path() != "/v1/chat/completions"
        || url.query().is_some()
        || url.fragment().is_some()
        || access.api_backend != "chat_completions"
        || access.auth_scheme != "bearer"
        || access.remote_model_id.trim().is_empty()
        || !access.extra_headers.is_empty()
        || access.api_key.is_empty()
    {
        return json!({"status":"blocked","reason":"recipient"});
    }
    let Ok((images, mut marks)) = sample(2) else {
        return blocked;
    };
    let labels: Vec<_> = marks
        .iter_mut()
        .map(|mark| {
            let label = uuid::Uuid::new_v4().simple().to_string()[..8].to_owned();
            mark["marker"] = json!(label);
            label
        })
        .collect();
    let Some(pdf) = synthetic_pdf(&images, &labels) else {
        return blocked;
    };
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20))
        .build()
    else {
        return blocked;
    };
    let prompt = r#"按页返回 JSON {"pages":[{"marker":"该页文字","code":"图中四位数字","side":"left 或 right"}]}。保留前导零。"#;
    let chat = || {
        json!({"model":access.remote_model_id,"temperature":0,"stream":false,"max_tokens":512,
        "messages":[{"role":"user","content":prompt}]})
    };
    let mut body = chat();
    super::media::attach_labeled(&mut body, &access.api_backend, prompt, &images, &labels);
    let mut call = async |builder: reqwest::RequestBuilder| {
        let request = access.authorize(builder).ok()?.build().ok()?;
        if request.method() != reqwest::Method::DELETE && !current(&p.revision) {
            return None;
        }
        send(client.clone(), request).await
    };
    let start = Instant::now();
    let Some(mut baseline) = call(client.post(url.clone()).json(&body))
        .await
        .and_then(|r| score(&r, &marks, &p, start))
    else {
        return blocked;
    };
    baseline["inputImages"] = json!(images.len());
    baseline["requestBytes"] = json!(body.to_string().len());
    let available = p
        .max_cost_micros
        .saturating_sub(baseline["costMicros"].as_u64().unwrap_or(u64::MAX));
    if baseline["visual"] != 2 || baseline["text"] != 2 || available < reserve {
        return json!({"status":"blocked","images":baseline});
    }
    let upload_bytes = pdf.len();
    let file = reqwest::multipart::Part::bytes(pdf)
        .file_name("probe.pdf")
        .mime_str("application/pdf")
        .unwrap();
    let upload = reqwest::multipart::Form::new()
        .text("purpose", "user_data")
        .part("file", file);
    let files = format!("{}/v1/files", p.origin);
    if !current(&p.revision)
        || std::fs::File::create_new(pending)
            .and_then(|f| f.sync_all())
            .is_err()
    {
        return blocked;
    }
    let start = Instant::now();
    let receipt = call(client.post(&files).multipart(upload)).await;
    let unconfirmed = json!({"status":"delete_unconfirmed","deleted":false,"images":baseline,"uploadBytes":upload_bytes});
    let Some(id) = receipt
        .as_ref()
        .and_then(|r| r["id"].as_str())
        .filter(|id| {
            (1..=128).contains(&id.len())
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
        })
    else {
        return unconfirmed;
    };
    let mut body = chat();
    body["messages"][0]["content"] =
        json!([{"type":"text","text":prompt},{"type":"file","file":{"file_id":id}}]);
    let mut result = call(client.post(url).json(&body))
        .await
        .and_then(|r| score(&r, &marks, &p, start));
    if let Some(s) = result.as_mut() {
        s["inputPages"] = json!(images.len());
        s["requestBytes"] = json!(body.to_string().len());
    }
    let receipt = call(client.delete(format!("{files}/{id}"))).await;
    let deleted = receipt.is_some_and(|r| r["id"] == id && r["deleted"] == true)
        && std::fs::remove_file(pending).is_ok();
    let status = if !deleted {
        "delete_unconfirmed"
    } else {
        match &result {
            Some(s) if s["costMicros"].as_u64().unwrap_or(u64::MAX) > available => "failed",
            Some(s) if s["text"] == 2 && s["visual"] == 2 => "verified",
            Some(s) if s["text"] == 2 => "text_only",
            _ => "failed",
        }
    };
    json!({"status":status,"deleted":deleted,"images":baseline,"file":result,"uploadBytes":upload_bytes,"retentionHours":p.retention_hours})
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn decode(text: &Value, image: &Value) -> Value {
        let data = image["image_url"]["url"]
            .as_str()
            .unwrap()
            .strip_prefix("data:image/png;base64,")
            .unwrap();
        let bitmap = image::load_from_memory(&STANDARD.decode(data).unwrap())
            .unwrap()
            .into_luma8();
        let left = (20..56).any(|x| bitmap.get_pixel(x, 48)[0] == 0);
        let start = if left { 20 } else { 280 };
        let glyphs = [
            0o75557, 0o26227, 0o71747, 0o71717, 0o55711, 0o74717, 0o74757, 0o71111, 0o75757,
            0o75717,
        ];
        let code = (0..4)
            .map(|i| {
                let bits = (0..15).fold(0, |value, pixel| {
                    let black = bitmap
                        .get_pixel(start + 48 * i + 12 * (pixel % 3) + 6, 48 + 12 * (pixel / 3))[0]
                        == 0;
                    (value << 1) | i32::from(black)
                });
                glyphs.iter().position(|v| *v == bits).unwrap().to_string()
            })
            .collect::<String>();
        json!({"marker":text["text"],"side":if left {"left"} else {"right"},"code":code})
    }

    fn policy() -> Value {
        json!({"origin":"https://approved.invalid","format":"pdf","source":"synthetic",
            "wholeDocument":true,"consented":true,"deleteSupported":true,
            "retentionHours":1,"maxRetentionHours":2,"revision":"live",
            "inputMicros":4,"outputMicros":6,"maxCostMicros":100000})
    }

    fn access() -> ConfiguredModelAccess {
        ConfiguredModelAccess {
            api_key: "synthetic".into(),
            auth_scheme: "bearer".into(),
            catalog_model_id: Some("approved".into()),
            remote_model_id: "test".into(),
            api_backend: "chat_completions".into(),
            endpoint: "https://approved.invalid/v1/chat/completions".into(),
            extra_headers: vec![],
        }
    }

    #[tokio::test]
    async fn rejects_real_bytes_partial_selection_cross_host_and_stale_or_unknown_policy_before_transfer(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("pending");
        for patch in [
            json!({"source":"original"}),
            json!({"format":"pptx"}),
            json!({"pages":[2]}),
            json!({"bytes":"opaque"}),
            json!({"wholeDocument":false}),
            json!({"retentionHours":null}),
            json!({"consented":false}),
            json!({"deleteSupported":false}),
            json!({"retentionHours":5}),
            json!({"origin":"https://other.invalid"}),
            json!({"revision":"expired"}),
            json!({"inputMicros":null}),
            json!({"maxCostMicros":10}),
        ] {
            let mut p = policy();
            p.as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            let result = trial(
                p,
                &access(),
                &marker,
                |r| r == "live",
                |_, _| async { panic!("blocked") },
            )
            .await;
            assert_eq!(result["status"], "blocked");
            let reason = if ["source", "format", "bytes"]
                .iter()
                .any(|k| patch.get(k).is_some())
            {
                "source"
            } else if patch.get("wholeDocument").is_some() || patch.get("pages").is_some() {
                "scope"
            } else if patch.get("origin").is_some() {
                "recipient"
            } else {
                "policy"
            };
            assert_eq!(result["reason"], reason);
        }
        assert_eq!(
            trial(
                policy(),
                &access(),
                &marker,
                |_| false,
                |_, _| async { panic!("disabled") }
            )
            .await["status"],
            "blocked"
        );
        assert!(!marker.exists());
    }

    #[test]
    fn synthetic_pdf_contains_two_real_rasters_and_no_hidden_document_parts() {
        let (images, _) = sample(2).unwrap();
        let labels = vec!["PAGE_ONE".to_owned(), "PAGE_TWO".to_owned()];
        let pdf = synthetic_pdf(&images, &labels).unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
        let index = String::from_utf8_lossy(&pdf);
        assert!(index.contains("/Count 2"));
        assert!(!index.contains("/Annots") && !index.contains("/Metadata"));
        for (image, marker) in images.iter().zip(labels) {
            assert!(index.contains(&format!("({marker}) Tj")));
            let raster = image::load_from_memory(&STANDARD.decode(&image.data).unwrap())
                .unwrap()
                .into_luma8()
                .into_raw();
            assert!(pdf.windows(raster.len()).any(|part| part == raster));
        }
    }

    #[test]
    fn page_order_and_omissions_are_scored_separately_from_ocr() {
        let p = serde_json::from_value(policy()).unwrap();
        let first = json!({"marker":"first","code":"0035","side":"left"});
        let next = json!({"marker":"next","code":"7380","side":"right"});
        let actual = json!({"marker":"first","code":"0035","side":"right"});
        let reply = json!({"choices":[{"message":{"content":json!({"pages":[actual]}).to_string()}}],
            "usage":{"prompt_tokens":2,"completion_tokens":1}});
        let grade = score(&reply, &[first, next], &p, Instant::now()).unwrap();
        assert_eq!(grade["text"], 1);
        assert_eq!(grade["code"], 1);
        assert_eq!(grade["position"], 0);
        assert_eq!(grade["visual"], 0);
        assert_eq!(grade["missingPages"], 1);
    }

    #[tokio::test]
    async fn separates_image_and_text_scores_and_requires_an_exact_deletion_receipt() {
        for (text_only, deleted, failed) in [
            (false, true, false),
            (true, true, false),
            (false, false, false),
            (false, true, true),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let marker = dir.path().join("pending");
            let mut calls = 0;
            let mut pages = vec![];
            let result = trial(
                policy(),
                &access(),
                &marker,
                |_| true,
                |_, req| {
                    assert_eq!(req.url().host_str(), Some("approved.invalid"));
                    calls += 1;
                    std::future::ready(match calls {
                        1 | 3 => {
                            let body: Value =
                                serde_json::from_slice(req.body().unwrap().as_bytes().unwrap())
                                    .unwrap();
                            let content = &body["messages"][0]["content"];
                            if calls == 1 {
                                for i in [1, 3] {
                                    pages.push(decode(&content[i], &content[i + 1]));
                                }
                            } else {
                                assert_eq!(
                                    content[1],
                                    json!({"type":"file","file":{"file_id":"file-123"}})
                                );
                                if failed {
                                    return std::future::ready(None);
                                }
                                if text_only {
                                    for page in &mut pages {
                                        page["code"] = Value::Null;
                                    }
                                }
                            }
                            Some(
                                json!({"choices":[{"message":{"content":json!({"pages":pages}).to_string()}}],
                            "usage":{"prompt_tokens":20,"completion_tokens":10}}),
                            )
                        }
                        2 => {
                            assert!(marker.is_file());
                            assert_eq!(req.url().path(), "/v1/files");
                            assert!(req.headers()["content-type"]
                                .to_str()
                                .unwrap()
                                .starts_with("multipart/form-data;"));
                            Some(json!({"id":"file-123"}))
                        }
                        4 => {
                            assert_eq!(req.method(), "DELETE");
                            assert_eq!(req.url().path(), "/v1/files/file-123");
                            Some(
                                json!({"id":if deleted {"file-123"} else {"other"}, "deleted":true}),
                            )
                        }
                        _ => panic!("no retries"),
                    })
                },
            ).await;
            assert_eq!(calls, 4);
            assert_eq!(result["images"]["visual"], 2);
            assert_eq!(result["images"]["inputImages"], 2);
            assert!(result["images"]["requestBytes"].as_u64().unwrap() > 0);
            assert!(result["uploadBytes"].as_u64().unwrap() > 0);
            if !failed {
                assert_eq!(result["file"]["text"], 2);
                assert_eq!(result["file"]["inputPages"], 2);
                assert_eq!(result["file"]["costMicros"], 140);
            }
            assert_eq!(
                result["status"],
                if !deleted {
                    "delete_unconfirmed"
                } else if failed {
                    "failed"
                } else if text_only {
                    "text_only"
                } else {
                    "verified"
                }
            );
            assert_eq!(marker.exists(), !deleted);
            if !deleted {
                assert_eq!(
                    trial(
                        policy(),
                        &access(),
                        &marker,
                        |_| true,
                        |_, _| async { panic!("deletion pending") }
                    )
                    .await["status"],
                    "blocked"
                );
            }
            assert!(!result.to_string().contains("file-123"));
        }
    }
}
