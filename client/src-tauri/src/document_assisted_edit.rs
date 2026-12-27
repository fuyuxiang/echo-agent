//! Scoped text replacements for the document editor. The model never receives write access.
use serde::Deserialize;
use serde_json::Value;
use std::ops::Range;

const MAX_PARTS: usize = 160;
const MAX_TEXT_BYTES: usize = 36 * 1024;
const MAX_INSTRUCTION_BYTES: usize = 8 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AssistedSelection {
    from: usize,
    to: usize,
    text: String,
}

pub(super) struct TextPart {
    path: Vec<usize>,
    bytes: Range<usize>,
    original: String,
}

impl TextPart {
    pub(super) fn original(&self) -> &str {
        &self.original
    }
}

pub(super) fn instruction_text(instruction: &str) -> Result<&str, String> {
    let instruction = instruction.trim();
    if instruction.is_empty() || instruction.len() > MAX_INSTRUCTION_BYTES {
        return Err("请输入有效的文档修改要求".into());
    }
    Ok(instruction)
}

fn utf16_boundary(text: &str, offset: usize) -> Option<usize> {
    let mut count = 0;
    for (byte, character) in text.char_indices() {
        if count == offset {
            return Some(byte);
        }
        count += character.len_utf16();
        if count > offset {
            return None;
        }
    }
    (count == offset).then_some(text.len())
}

fn collect(
    node: &Value,
    from: usize,
    selection: &Range<usize>,
    path: &mut Vec<usize>,
    parts: &mut Vec<TextPart>,
) -> Result<usize, String> {
    if node.get("type").and_then(Value::as_str) == Some("text") {
        let text = node
            .get("text")
            .and_then(Value::as_str)
            .ok_or("文档文字节点无效")?;
        let end = from + text.encode_utf16().count();
        let start = selection.start.max(from);
        let stop = selection.end.min(end);
        if start < stop {
            let left = utf16_boundary(text, start - from).ok_or("选区起点不在完整字符边界")?;
            let right = utf16_boundary(text, stop - from).ok_or("选区终点不在完整字符边界")?;
            parts.push(TextPart {
                path: path.clone(),
                bytes: left..right,
                original: text[left..right].to_owned(),
            });
            if parts.len() > MAX_PARTS {
                return Err("文档包含较多文字片段，请分段使用帮我修改".into());
            }
        }
        return Ok(end);
    }

    // ProseMirror positions use UTF-16 and one boundary on either side of
    // containers. The root has neither boundary, and leaf nodes occupy one.
    match node.get("type").and_then(Value::as_str) {
        Some("hardBreak" | "horizontalRule") => return Ok(from + 1),
        _ => (),
    }
    let boundary = usize::from(!path.is_empty());
    let mut pos = from + boundary;
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        for (index, child) in children.iter().enumerate() {
            path.push(index);
            pos = collect(child, pos, selection, path, parts)?;
            path.pop();
        }
    }
    Ok(pos + boundary)
}

pub(super) fn text_parts(
    document: &Value,
    selection: Option<&AssistedSelection>,
) -> Result<Vec<TextPart>, String> {
    let range = selection.map_or(0..usize::MAX, |selection| selection.from..selection.to);
    if range.is_empty() {
        return Err("请先选择要修改的文字".into());
    }
    let mut parts = Vec::new();
    let size = collect(document, 0, &range, &mut Vec::new(), &mut parts)?;
    if let Some(selection) = selection {
        // The editor inserts line breaks between text blocks when reporting a
        // quote. The stored structure supplies those boundaries separately.
        let expected = selection.text.replace(['\r', '\n'], "");
        let actual: String = parts
            .iter()
            .flat_map(|part| part.original.chars())
            .filter(|character| !matches!(character, '\r' | '\n'))
            .collect();
        if range.end > size || expected != actual {
            return Err("选中的文字已变化，请重新选择后再修改".into());
        }
    }
    let text_size: usize = parts.iter().map(|part| part.original.len()).sum();
    if text_size > MAX_TEXT_BYTES {
        return Err("内容较长，请选择一部分文字后分段修改".into());
    }
    if parts.iter().all(|part| part.original.trim().is_empty()) {
        return Err("当前范围没有可修改的文字".into());
    }
    Ok(parts)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplacementResponse {
    replacements: Vec<String>,
}

pub(super) fn apply_replacements(
    mut document: Value,
    parts: Vec<TextPart>,
    response: &str,
) -> Result<Value, String> {
    let response = response.trim();
    let response = response
        .strip_prefix("```json")
        .and_then(|value| value.trim().strip_suffix("```"))
        .unwrap_or(response);
    let replacement: ReplacementResponse =
        serde_json::from_str(response).map_err(|_| "模型没有返回有效的修改结果，请重试")?;
    if replacement.replacements.len() != parts.len()
        || replacement
            .replacements
            .iter()
            .map(String::len)
            .sum::<usize>()
            > MAX_TEXT_BYTES
    {
        return Err("模型返回的修改超出选区范围，请重试".into());
    }

    // Reverse traversal keeps earlier sibling indices valid if a text node
    // is removed. Everything outside the selected text stays in place.
    for (part, replacement) in parts.into_iter().zip(replacement.replacements).rev() {
        if replacement
            .chars()
            .any(|character| character.is_control() && !matches!(character, '\n' | '\t'))
            || replacement.contains('\n') && !part.original.contains('\n')
        {
            return Err("模型返回了不适合当前选区的换行或控制字符，请重试".into());
        }
        let (index, parents) = part.path.split_last().ok_or("文档选区无效")?;
        let mut parent = &mut document;
        for index in parents {
            parent = &mut parent["content"][*index];
        }
        let children = parent["content"].as_array_mut().ok_or("文档选区无效")?;
        let node = children.get_mut(*index).ok_or("文档选区无效")?;
        let text = node["text"].as_str().ok_or("文档选区无效")?;
        let mut revised = text.to_owned();
        revised.replace_range(part.bytes, &replacement);
        if revised.is_empty() {
            children.remove(*index);
        } else {
            node["text"] = Value::String(revised);
        }
    }
    Ok(document)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_replaces_selected_utf16_text_and_keeps_other_nodes_and_marks() {
        let original = json!({"type":"doc","content":[
            {"type":"paragraph","content":[
                {"type":"text","text":"我🌱选中","marks":[{"type":"bold"}]},
                {"type":"text","text":"文字后面"}
            ]},
            {"type":"paragraph","content":[{"type":"text","text":"别改这里"}]}
        ]});
        let selection = AssistedSelection {
            from: 4,
            to: 8,
            text: "选中文字".into(),
        };
        let parts = text_parts(&original, Some(&selection)).unwrap();
        assert_eq!(
            parts.iter().map(TextPart::original).collect::<Vec<_>>(),
            ["选中", "文字"]
        );
        let changed = apply_replacements(
            original.clone(),
            parts,
            r#"{"replacements":["改写","两字"]}"#,
        )
        .unwrap();
        assert_eq!(changed["content"][0]["content"][0]["text"], "我🌱改写");
        assert_eq!(
            changed["content"][0]["content"][0]["marks"],
            original["content"][0]["content"][0]["marks"]
        );
        assert_eq!(changed["content"][0]["content"][1]["text"], "两字后面");
        assert_eq!(changed["content"][1], original["content"][1]);
    }

    #[test]
    fn rejects_stale_text_and_invalid_replacement_shapes() {
        let original = json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"原文"}]}]});
        let wrong = AssistedSelection {
            from: 1,
            to: 3,
            text: "别处".into(),
        };
        assert!(text_parts(&original, Some(&wrong)).is_err());
        for malformed in [
            r#"{"replacements":["一","二"]}"#,
            r#"{"replacements":["跨\n行"]}"#,
        ] {
            let parts = text_parts(&original, None).unwrap();
            assert!(apply_replacements(original.clone(), parts, malformed).is_err());
        }
    }
}
