//! Scoped text and format changes. The model never receives write access.
use serde::Deserialize;
use serde_json::{json, Value};
use std::{ops::Range, sync::OnceLock};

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

pub(super) fn utf16_boundary(text: &str, offset: usize) -> Option<usize> {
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

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Formatting {
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub underline: Option<bool>,
    pub strike: Option<bool>,
}

impl Formatting {
    pub(super) fn changes(&self) -> impl Iterator<Item = (&'static str, bool)> {
        [
            ("bold", self.bold),
            ("italic", self.italic),
            ("underline", self.underline),
            ("strike", self.strike),
        ]
        .into_iter()
        .filter_map(|(name, value)| value.map(|enabled| (name, enabled)))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReplacementResponse {
    pub replacements: Vec<String>,
    #[serde(default)]
    pub formatting: Formatting,
    error: Option<String>,
}

pub(super) fn parse_response(
    response: &str,
    expected_parts: usize,
) -> Result<ReplacementResponse, String> {
    let response = response.trim();
    let response = response
        .strip_prefix("```json")
        .and_then(|value| value.trim().strip_suffix("```"))
        .unwrap_or(response);
    let edit: ReplacementResponse =
        serde_json::from_str(response).map_err(|_| "模型没有返回有效的修改结果，请重试")?;
    if let Some(error) = edit.error {
        return Err(error.chars().take(300).collect());
    }
    if edit.replacements.len() != expected_parts
        || edit.replacements.iter().map(String::len).sum::<usize>() > MAX_TEXT_BYTES
    {
        return Err("模型返回的修改超出选区范围，请重试".into());
    }
    Ok(edit)
}

pub(super) const NATIVE_FORMAT_INSTRUCTIONS: &str = "使用 formatting 中的布尔值应用或取消原生字形格式，可选字段为 bold（加粗）、italic（斜体）、underline（下划线）、strike（删除线）。单纯修改格式时原样返回所有文字。禁止用成对星号、下划线、波浪线、HTML 标签等模拟格式。超出支持范围时返回 {\"replacements\":[],\"error\":\"原因\"}。";

/// Unambiguous formatting-only requests are lossless, even with a model that
/// returns display markup instead of a structured formatting operation.
pub(super) fn formatting_only(instruction: &str) -> Option<(&'static str, bool)> {
    static COMMAND: OnceLock<regex::Regex> = OnceLock::new();
    let command = COMMAND.get_or_init(|| regex::Regex::new(
        r"^(?:请)?(?:帮我)?(?:把|将|给)?(?:选中(?:的)?|所选|这段|这部分|这些)?(?:文字|文本|内容|单元格|段落)?(?:设置为|设为|改为|改成|添加|加上|加)?(?P<remove>取消|移除|去掉)?(?P<style>加粗|粗体|斜体|下划线|删除线)(?:一下)?[。！!.]*$"
    ).expect("valid formatting command pattern"));
    let compact = instruction.replace(char::is_whitespace, "");
    let captures = command.captures(&compact)?;
    let style = match &captures["style"] {
        "加粗" | "粗体" => "bold",
        "斜体" => "italic",
        "下划线" => "underline",
        _ => "strike",
    };
    Some((style, captures.name("remove").is_none()))
}

pub(super) fn direct_format_response(parts: &Value, instruction: &str) -> Option<String> {
    let (style, enabled) = formatting_only(instruction)?;
    Some(json!({ "replacements": parts, "formatting": { (style): enabled } }).to_string())
}

pub(super) fn check_office_text(
    original: &str,
    replacement: &str,
    allow_lines: bool,
) -> Result<(), String> {
    if replacement.chars().any(|character| {
        character.is_control()
            && !(matches!(character, '\r' | '\n' | '\t')
                && (allow_lines || original.contains(character)))
    }) {
        return Err("模型返回了不适合当前选区的换行或控制字符，请重试".into());
    }
    for marker in [
        "**", "__", "~~", "<b>", "<strong>", "<i>", "<em>", "<u>", "<s>",
    ] {
        if replacement.matches(marker).count() > original.matches(marker).count() {
            return Err("模型把格式标记写进了正文，请重试".into());
        }
    }
    Ok(())
}

pub(super) fn apply_replacements(
    mut document: Value,
    parts: Vec<TextPart>,
    response: &str,
) -> Result<Value, String> {
    let edit = parse_response(response, parts.len())?;

    // Reverse traversal keeps earlier sibling indices valid if a text node
    // is removed. Everything outside the selected text stays in place.
    for (part, replacement) in parts.into_iter().zip(edit.replacements).rev() {
        check_office_text(&part.original, &replacement, part.original.contains('\n'))?;
        let (index, parents) = part.path.split_last().ok_or("文档选区无效")?;
        let mut parent = &mut document;
        for index in parents {
            parent = &mut parent["content"][*index];
        }
        let children = parent["content"].as_array_mut().ok_or("文档选区无效")?;
        let node = children.get_mut(*index).ok_or("文档选区无效")?;
        let text = node["text"].as_str().ok_or("文档选区无效")?;
        let mut marked = node.clone();
        let mut marks = marked
            .get("marks")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for (name, enabled) in edit.formatting.changes() {
            if enabled && !marks.iter().any(|mark| mark["type"] == name) {
                marks.push(json!({"type": name}));
            } else if !enabled {
                marks.retain(|mark| mark["type"] != name);
            }
        }
        let original_marks = node
            .get("marks")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        if marks == original_marks {
            let mut revised = text.to_owned();
            revised.replace_range(part.bytes, &replacement);
            if revised.is_empty() {
                children.remove(*index);
            } else {
                node["text"] = Value::String(revised);
            }
            continue;
        }
        if marks.is_empty() {
            marked.as_object_mut().unwrap().remove("marks");
        } else {
            marked["marks"] = json!(marks);
        }
        let runs = [
            (node.clone(), &text[..part.bytes.start]),
            (marked, &replacement),
            (node.clone(), &text[part.bytes.end..]),
        ]
        .into_iter()
        .filter(|(_, text)| !text.is_empty())
        .map(|(mut run, text)| {
            run["text"] = json!(text);
            run
        })
        .collect::<Vec<_>>();
        children.splice(*index..*index + 1, runs);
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

    #[test]
    fn formats_only_selected_word_text_without_literal_delimiters() {
        let original = json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"前🌱原文后","marks":[{"type":"italic"}]}
        ]}]});
        let selection = AssistedSelection {
            from: 4,
            to: 6,
            text: "原文".into(),
        };
        let response = direct_format_response(&json!(["原文"]), "请把选中的文字加粗。").unwrap();
        let parts = text_parts(&original, Some(&selection)).unwrap();
        let edited = apply_replacements(original.clone(), parts, &response).unwrap();
        assert_eq!(
            edited["content"][0]["content"],
            json!([
                {"type":"text","text":"前🌱","marks":[{"type":"italic"}]},
                {"type":"text","text":"原文","marks":[{"type":"italic"},{"type":"bold"}]},
                {"type":"text","text":"后","marks":[{"type":"italic"}]}
            ])
        );
        let parts = text_parts(&original, Some(&selection)).unwrap();
        assert!(apply_replacements(original, parts, r#"{"replacements":["**原文**"]}"#).is_err());
        assert_eq!(formatting_only("加粗并改写"), None);
    }
}
