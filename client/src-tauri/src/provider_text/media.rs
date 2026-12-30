use serde_json::{json, Value};

pub(crate) struct Image {
    pub mime: &'static str,
    pub data: String,
}
pub(crate) fn attach(body: &mut Value, backend: &str, user: &str, images: &[Image]) {
    attach_labeled(body, backend, user, images, &[])
}

pub(super) fn attach_labeled(
    body: &mut Value,
    backend: &str,
    user: &str,
    images: &[Image],
    labels: &[String],
) {
    if images.is_empty() {
        return;
    }
    let text_type = if backend == "responses" {
        "input_text"
    } else {
        "text"
    };
    let mut parts = vec![json!({"type":text_type, "text":user})];
    for (index, image) in images.iter().enumerate() {
        if let Some(label) = labels.get(index) {
            parts.push(json!({"type":text_type,"text":label}));
        }
        let url = || format!("data:{};base64,{}", image.mime, image.data);
        parts.push(match backend {
            "responses" => json!({"type":"input_image","image_url":url()}),
            "messages" => json!({"type":"image","source":{"type":"base64","media_type":image.mime,"data":image.data}}),
            _ => json!({"type":"image_url","image_url":{"url":url()}}),
        });
    }
    if backend == "responses" {
        body["input"] = json!([{"role":"user","content":parts}]);
    } else if let Some(user) = body["messages"]
        .as_array_mut()
        .and_then(|messages| messages.last_mut())
    {
        user["content"] = Value::Array(parts);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn encodes_each_selected_image_once_on_the_three_tool_free_transports() {
        for backend in ["responses", "messages", "chat_completions"] {
            let image = Image {
                mime: "image/png",
                data: "iVBORw0K".into(),
            };
            let mut body = json!({"model":"demo","messages":[{"role":"user","content":"核对"}]});
            attach(&mut body, backend, "核对", &[image]);
            let encoded = body.to_string();
            assert_eq!(encoded.matches("iVBORw0K").count(), 1);
            assert!(encoded.contains("image/png"));
            match backend {
                "responses" => assert_eq!(body["input"][0]["content"][1]["type"], "input_image"),
                "messages" => assert_eq!(
                    body["messages"][0]["content"][1]["source"]["type"],
                    "base64"
                ),
                _ => assert_eq!(
                    body["messages"][0]["content"][1]["image_url"]["url"],
                    "data:image/png;base64,iVBORw0K"
                ),
            }
            assert!(body["tools"].is_null());
        }
    }
    #[test]
    fn document_captions_stay_adjacent_on_each_transport() {
        for backend in ["responses", "chat_completions", "messages"] {
            let images = ["ONE", "TWO"].map(|s| Image {
                mime: "image/png",
                data: s.into(),
            });
            let mut body = json!({"messages":[{"role":"user","content":"check"}]});
            attach_labeled(
                &mut body,
                backend,
                "check",
                &images,
                &["D1-I1 第2页".into(), "D2-I1 第3页".into()],
            );
            let parts = if backend == "responses" {
                &body["input"][0]["content"]
            } else {
                &body["messages"][0]["content"]
            };
            assert_eq!(parts[1]["text"], "D1-I1 第2页");
            assert!(parts[2].to_string().contains("ONE"));
            assert_eq!(parts[3]["text"], "D2-I1 第3页");
            assert!(parts[4].to_string().contains("TWO"));
        }
    }
    #[test]
    fn text_only_calls_keep_the_original_schema() {
        let mut body = json!({"input":"问题"});
        attach(&mut body, "responses", "问题", &[]);
        assert_eq!(body, json!({"input":"问题"}));
    }
}
