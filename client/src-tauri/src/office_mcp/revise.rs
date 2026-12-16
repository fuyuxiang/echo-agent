//! Patch literal text in one DOCX part. Unrelated parts (styles, headers,
//! drawings, sections and explicit page breaks) are copied without reflow.
use quick_xml::{events::Event, Reader};
use serde::Deserialize;
use std::io::{Cursor, Read, Write};
use std::path::Path;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Revision {
    pub source: String,
    pub output_path: String,
    pub replacements: Vec<Replacement>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Replacement {
    find: String,
    replace: String,
    paragraph: Option<usize>,
}
struct Run {
    paragraph: usize,
    start: usize,
    end: usize,
    text: String,
}

fn patch(xml: &str, replacements: &[Replacement]) -> Result<String, String> {
    let mut reader = Reader::from_str(xml);
    let mut runs = Vec::new();
    let mut paragraph = 0;
    let mut start = None;
    let mut groups = Vec::new();
    let mut group = 0;
    loop {
        let pos = reader.buffer_position() as usize;
        match reader.read_event().map_err(|e| e.to_string())? {
            Event::Eof => break,
            Event::Start(tag) | Event::Empty(tag) if tag.name().as_ref() == b"w:p" => {
                paragraph += 1;
                group += 1;
            }
            Event::Start(tag) if tag.name().as_ref() == b"w:t" => {
                start = Some(reader.buffer_position() as usize)
            }
            Event::Empty(tag) | Event::Start(tag)
                if matches!(
                    tag.name().as_ref(),
                    b"w:br" | b"w:tab" | b"w:fldChar" | b"w:cr" | b"w:drawing"
                ) =>
            {
                group += 1
            }
            Event::End(tag) if tag.name().as_ref() == b"w:t" => {
                let from = start.take().ok_or("Word 正文结构异常")?;
                let raw = &xml[from..pos];
                if raw.contains('<') {
                    return Err("暂不支持嵌套文本节点".into());
                }
                let text = quick_xml::escape::unescape(raw)
                    .map_err(|e| e.to_string())?
                    .into_owned();
                runs.push(Run {
                    paragraph,
                    start: from,
                    end: pos,
                    text,
                });
                groups.push(group);
            }
            _ => {}
        }
    }
    // Match against the original text. Never let a replacement create a new
    // match for a later instruction or span paragraph / break boundaries.
    let mut writes: Vec<(usize, usize, usize, String)> = vec![];
    for (i, change) in replacements.iter().enumerate() {
        if change.find.trim().is_empty()
            || change.find.len() > 4096
            || change.replace.len() > 8192
            || change.replace.chars().any(char::is_control)
            || change.find == change.replace
        {
            return Err(format!("第 {} 项需要有效的原文和不同的单行替换文本", i + 1));
        }
        let mut hits = 0;
        let mut first = 0;
        while first < runs.len() {
            let mut end = first + 1;
            while end < runs.len() && groups[end] == groups[first] {
                end += 1
            }
            if change.paragraph.is_none_or(|p| p == runs[first].paragraph) {
                let joined = runs[first..end]
                    .iter()
                    .map(|r| r.text.as_str())
                    .collect::<String>();
                if let Some(offset) = joined.find(&change.find) {
                    hits += 1;
                    // match_indices skips overlapping matches, e.g. 甲甲 in 甲甲甲.
                    let next = offset + change.find.chars().next().unwrap().len_utf8();
                    if hits > 1 || joined[next..].contains(&change.find) {
                        return Err(format!(
                            "第 {} 项匹配多处，请提供唯一上下文或限定段落",
                            i + 1
                        ));
                    }
                    let stop = offset + change.find.len();
                    let mut base = 0;
                    for (index, run) in runs[first..end].iter().enumerate() {
                        let limit = base + run.text.len();
                        if base < stop && limit > offset && limit > base {
                            writes.push((
                                first + index,
                                offset.saturating_sub(base),
                                stop.min(limit) - base,
                                if base <= offset {
                                    change.replace.clone()
                                } else {
                                    String::new()
                                },
                            ));
                        }
                        base = limit;
                    }
                }
            }
            first = end;
        }
        if hits == 0 {
            return Err(format!("第 {} 项原文未找到，请重新读取对应段落", i + 1));
        }
    }
    writes.sort_unstable();
    for pair in writes.windows(2) {
        if pair[0].0 == pair[1].0 && pair[0].2 > pair[1].1 {
            return Err("修改范围重叠，请合并为一次替换".into());
        }
    }
    let mut changed = std::collections::BTreeSet::new();
    for (index, from, end, value) in writes.into_iter().rev() {
        runs[index].text.replace_range(from..end, &value);
        changed.insert(index);
    }
    let mut result = String::with_capacity(xml.len());
    let mut cursor = 0;
    for i in changed {
        let run = &runs[i];
        result.push_str(&xml[cursor..run.start]);
        result.push_str(&quick_xml::escape::escape(&run.text));
        cursor = run.end;
    }
    result.push_str(&xml[cursor..]);
    Ok(result)
}

pub(super) fn revise(bytes: Vec<u8>, changes: &[Replacement], output: &Path) -> Result<(), String> {
    if !(1..=64).contains(&changes.len()) {
        return Err("每次支持 1 至 64 处定点修改".into());
    }
    let mut source = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    if source.len() > 4000 {
        return Err("文档部件过多".into());
    }
    let mut writer =
        zip::ZipWriter::new(std::fs::File::create_new(output).map_err(|e| e.to_string())?);
    let mut body = None;
    let mut preserved = std::collections::BTreeMap::new();
    for i in 0..source.len() {
        let part = source.by_index(i).map_err(|e| e.to_string())?;
        let name = part.name().map_err(|e| e.to_string())?;
        if name.to_lowercase().contains("vbaproject") || name.starts_with("_xmlsignatures/") {
            return Err("不支持改写含宏或数字签名的文档".into());
        }
        if name != "word/document.xml" {
            if preserved
                .insert(name.into_owned(), (part.size(), part.crc32()))
                .is_some()
            {
                return Err("文档部件名称重复".into());
            }
            writer.raw_copy_file(part).map_err(|e| e.to_string())?;
            continue;
        }
        if body.is_some() || part.size() > 8 * 1024 * 1024 {
            return Err("正文重复或超过 8 MiB".into());
        }
        let mut xml = String::new();
        part.take(8 * 1024 * 1024 + 1)
            .read_to_string(&mut xml)
            .map_err(|e| e.to_string())?;
        let edited = patch(&xml, changes)?;
        writer
            .start_file(
                "word/document.xml",
                zip::write::SimpleFileOptions::default(),
            )
            .map_err(|e| e.to_string())?;
        writer
            .write_all(edited.as_bytes())
            .map_err(|e| e.to_string())?;
        body = Some(edited);
    }
    writer.finish().map_err(|e| e.to_string())?;
    // Read back the staged package before any receipt or publication. Body
    // XML must exactly match the literal patch, including all layout nodes.
    let expected = body.ok_or("缺少正文")?;
    let mut check = zip::ZipArchive::new(std::fs::File::open(output).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let mut actual = String::new();
    check
        .by_name("word/document.xml")
        .map_err(|e| e.to_string())?
        .take(expected.len() as u64 + 1)
        .read_to_string(&mut actual)
        .map_err(|e| e.to_string())?;
    if actual != expected || check.len() != preserved.len() + 1 {
        return Err("修订后的正文或部件数量与预期不符".into());
    }
    for (name, stamp) in preserved {
        let part = check.by_name(&name).map_err(|e| e.to_string())?;
        if stamp != (part.size(), part.crc32()) {
            return Err("修订改变了原有文档部件".into());
        }
    }
    if !echo_agent_tools::desktop_outputs::readable(output) {
        return Err("无法验证修订后的 Word 结构".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn two_revisions_preserve_headers_styles_and_manual_breaks() {
        let temp = tempfile::tempdir().unwrap();
        let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let body = r#"<w:document><w:body><w:p><w:r><w:t>周五交接</w:t><w:br w:type="page"/></w:r></w:p></w:body></w:document>"#;
        let parts = [
            ("[Content_Types].xml", "<Types/>"),
            ("word/styles.xml", "<w:styles/>"),
            ("word/header1.xml", "<w:hdr>交接</w:hdr>"),
            ("word/document.xml", body),
        ];
        for (name, text) in parts {
            archive
                .start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            archive.write_all(text.as_bytes()).unwrap();
        }
        let mut bytes = archive.finish().unwrap().into_inner();
        for (find, replace) in [("周五", "周一"), ("交接", "复核")] {
            let out = temp.path().join(format!("{find}.docx"));
            revise(
                bytes,
                &[Replacement {
                    find: find.into(),
                    replace: replace.into(),
                    paragraph: Some(1),
                }],
                &out,
            )
            .unwrap();
            bytes = std::fs::read(out).unwrap();
        }
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_eq!(archive.len(), parts.len());
        for (name, original) in parts {
            let mut text = String::new();
            archive
                .by_name(name)
                .unwrap()
                .read_to_string(&mut text)
                .unwrap();
            assert_eq!(text, original.replace("周五交接", "周一复核"));
        }
    }

    #[test]
    fn patch_counts_empty_paragraphs_and_rejects_overlapping_occurrences() {
        let xml =
            "<w:document><w:p/><w:p><w:t>原文</w:t></w:p><w:p><w:t>原文</w:t></w:p></w:document>";
        let change = Replacement {
            find: "原文".into(),
            replace: "新版".into(),
            paragraph: Some(2),
        };
        assert_eq!(
            patch(xml, &[change]).unwrap(),
            xml.replacen("原文", "新版", 1)
        );
        let ambiguous = Replacement {
            find: "甲甲".into(),
            replace: "乙".into(),
            paragraph: None,
        };
        assert!(
            patch("<w:p><w:t>甲</w:t><w:t>甲甲</w:t></w:p>", &[ambiguous])
                .unwrap_err()
                .contains("匹配多处")
        );
    }

    #[test]
    fn patch_preserves_breaks_styles_and_other_paragraphs() {
        let xml = r#"<w:document><w:p><w:r><w:t>原文</w:t><w:br w:type="page"/></w:r></w:p><w:p><w:r><w:t>原</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>文末</w:t></w:r></w:p></w:document>"#;
        let mut change = Replacement {
            find: "原文".into(),
            replace: "甲&乙".into(),
            paragraph: None,
        };
        assert!(patch(xml, std::slice::from_ref(&change)).is_err());
        change.paragraph = Some(2);
        let result = patch(xml, &[change]).unwrap();
        assert!(result.contains("<w:t>甲&amp;乙</w:t>"));
        assert!(result.contains("<w:rPr><w:b/></w:rPr><w:t>末</w:t>"));
        assert!(result.contains("<w:t>原文</w:t><w:br"));
    }
}
