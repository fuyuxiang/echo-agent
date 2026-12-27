//! Edit only the selected Office XML parts. Other package entries are copied verbatim.
use super::super::assisted_edit::{
    check_office_text, utf16_boundary, Formatting, ReplacementResponse,
};
use roxmltree::{Document, Node};
use std::{
    collections::{HashMap, HashSet},
    io::{Cursor, Read, Write},
    ops::Range,
};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

const MAX_PART: usize = 4 * 1024 * 1024;
const INVALID: &str = "Office 文件结构无效，无法安全修改";
const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const STRICT_DRAWING: &str = "http://purl.oclc.org/ooxml/drawingml/main";
const RELATIONSHIP_ID: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const STRICT_RELATIONSHIP_ID: &str = "http://purl.oclc.org/ooxml/officeDocument/relationships";

type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;
type Patches = Vec<(Range<usize>, String)>;

fn archive(bytes: &[u8]) -> Result<Archive<'_>, String> {
    let archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
    if archive.len() > 4096 {
        return Err(INVALID.into());
    }
    let mut names = HashSet::with_capacity(archive.len());
    for name in archive.file_names() {
        let name = name.map_err(|_| INVALID)?;
        if name.to_ascii_lowercase().starts_with("_xmlsignatures/") {
            return Err("带数字签名的 Office 文件请在原应用中编辑".into());
        }
        if !names.insert(name) {
            return Err(INVALID.into());
        }
    }
    Ok(archive)
}

fn read_xml(archive: &mut Archive<'_>, path: &str) -> Result<String, String> {
    let mut entry = archive.by_name(path).map_err(|_| INVALID)?;
    if entry.size() > MAX_PART as u64 {
        return Err("Office 部件超过可编辑大小".into());
    }
    let mut xml = String::new();
    (&mut entry)
        .take(MAX_PART as u64 + 1)
        .read_to_string(&mut xml)
        .map_err(|_| INVALID)?;
    if xml.len() > MAX_PART {
        return Err("Office 部件超过可编辑大小".into());
    }
    Ok(xml)
}

fn parse(xml: &str) -> Result<Document<'_>, String> {
    Document::parse(xml).map_err(|_| INVALID.into())
}

fn child<'a, 's>(node: Node<'a, 's>, name: &str) -> Option<Node<'a, 's>> {
    node.children().find(|child| {
        child.has_tag_name(name) && child.tag_name().namespace() == node.tag_name().namespace()
    })
}

fn patched(xml: &str, mut patches: Patches) -> Result<String, String> {
    patches.sort_by_key(|(range, _)| range.start);
    let mut result = xml.to_owned();
    let mut previous = result.len();
    for (range, value) in patches.into_iter().rev() {
        if range.end > previous
            || !xml.is_char_boundary(range.start)
            || !xml.is_char_boundary(range.end)
        {
            return Err(INVALID.into());
        }
        previous = range.start;
        result.replace_range(range, &value);
    }
    Ok(result)
}

fn replace_parts(
    archive: &mut Archive<'_>,
    mut changes: HashMap<String, String>,
) -> Result<Vec<u8>, String> {
    let mut output = ZipWriter::new(Cursor::new(Vec::new()));
    for index in 0..archive.len() {
        let entry = archive.by_index_raw(index).map_err(|_| INVALID)?;
        let name = entry.name().map_err(|_| INVALID)?;
        if let Some(xml) = changes.remove(name.as_ref()) {
            parse(&xml)?;
            let options =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            output.start_file(name, options).map_err(|_| INVALID)?;
            output.write_all(xml.as_bytes()).map_err(|_| INVALID)?;
        } else {
            output.raw_copy_file(entry).map_err(|_| INVALID)?;
        }
    }
    if !changes.is_empty() {
        return Err(INVALID.into());
    }
    Ok(output.finish().map_err(|_| INVALID)?.into_inner())
}

fn qname(node: Node<'_, '_>, local: &str) -> String {
    let prefix = node
        .tag_name()
        .namespace()
        .and_then(|ns| node.lookup_prefix(ns))
        .unwrap_or("");
    if prefix.is_empty() {
        local.into()
    } else {
        format!("{prefix}:{local}")
    }
}

fn opening(xml: &str, node: Node<'_, '_>) -> Range<usize> {
    let start = node.range().start;
    let mut quote = None;
    for (position, byte) in xml.as_bytes()[start..node.range().end]
        .iter()
        .copied()
        .enumerate()
    {
        match (quote, byte) {
            (Some(value), byte) if value == byte => quote = None,
            (None, b'\'' | b'"') => quote = Some(byte),
            (None, b'>') => return start..start + position + 1,
            _ => {}
        }
    }
    unreachable!("parsed XML element has an opening tag")
}

fn attribute(xml: &str, node: Node<'_, '_>, name: &str, value: &str) -> (Range<usize>, String) {
    if let Some(existing) = node
        .attributes()
        .find(|attr| attr.namespace().is_none() && attr.name() == name)
    {
        return (
            existing.range_value(),
            quick_xml::escape::escape(value).into_owned(),
        );
    }
    let end = opening(xml, node).end;
    let offset = if xml.as_bytes()[end - 2] == b'/' {
        end - 2
    } else {
        end - 1
    };
    (
        offset..offset,
        format!(" {name}=\"{}\"", quick_xml::escape::escape(value)),
    )
}

fn content(xml: &str, node: Node<'_, '_>) -> Range<usize> {
    let open = opening(xml, node);
    if xml.as_bytes()[open.end - 2] == b'/' {
        return open.end..open.end;
    }
    open.end..node.range().start + xml[node.range()].rfind("</").expect("parsed closing tag")
}

fn element_text(xml: &str, node: Node<'_, '_>, value: &str) -> String {
    let name = qname(node, node.tag_name().name());
    let open = opening(xml, node);
    let start = xml[open].trim_end_matches('>').trim_end_matches('/');
    format!(
        "{start}>{}</{name}>",
        quick_xml::escape::escape(value).replace('\r', "&#13;")
    )
}

fn patched_node(xml: &str, node: Node<'_, '_>, patches: Patches) -> Result<String, String> {
    let range = node.range();
    patched(
        &xml[range.clone()],
        patches
            .into_iter()
            .map(|(span, value)| (span.start - range.start..span.end - range.start, value))
            .collect(),
    )
}

fn package_target(base: &str, target: &str, folder: &str) -> Result<String, String> {
    let base = url::Url::parse(&format!("https://office.invalid/{base}/")).map_err(|_| INVALID)?;
    let location = base.join(target).map_err(|_| INVALID)?;
    let path = location.path().trim_start_matches('/');
    if location.origin() != base.origin()
        || location.query().is_some()
        || location.fragment().is_some()
        || !path
            .strip_prefix(folder)
            .is_some_and(|name| !name.contains('/') && name.ends_with(".xml"))
    {
        return Err(INVALID.into());
    }
    Ok(path.into())
}

fn worksheet_path(archive: &mut Archive<'_>, name: &str) -> Result<String, String> {
    let workbook = read_xml(archive, "xl/workbook.xml")?;
    let workbook = parse(&workbook)?;
    let sheet = workbook
        .descendants()
        .find(|node| node.has_tag_name("sheet") && node.attribute("name") == Some(name))
        .ok_or(INVALID)?;
    let id = sheet
        .attribute((RELATIONSHIP_ID, "id"))
        .or_else(|| sheet.attribute((STRICT_RELATIONSHIP_ID, "id")))
        .ok_or(INVALID)?;
    let relationships = read_xml(archive, "xl/_rels/workbook.xml.rels")?;
    let relationships = parse(&relationships)?;
    let target = relationships
        .descendants()
        .find(|node| {
            node.has_tag_name("Relationship")
                && node.attribute("Id") == Some(id)
                && node.attribute("TargetMode") != Some("External")
        })
        .and_then(|node| node.attribute("Target"))
        .ok_or(INVALID)?;
    package_target("xl", target, "xl/worksheets/")
}

struct CellEdit {
    worksheet: String,
    path: String,
    shared: Option<String>,
}

impl CellEdit {
    fn open(archive: &mut Archive<'_>, sheet: &str, address: &str) -> Result<Self, String> {
        let path = worksheet_path(archive, sheet)?;
        let worksheet = read_xml(archive, &path)?;
        let document = parse(&worksheet)?;
        if child(document.root_element(), "sheetProtection").is_some() {
            return Err("受保护的工作表请在 Excel 中编辑".into());
        }
        let value = Self::cell(&document, address)?;
        let shared = if value.attribute("t") == Some("s") {
            Some(read_xml(archive, "xl/sharedStrings.xml")?)
        } else {
            None
        };
        Ok(Self {
            worksheet,
            path,
            shared,
        })
    }

    fn cell<'a, 's>(document: &'a Document<'s>, address: &str) -> Result<Node<'a, 's>, String> {
        let mut cells = document
            .descendants()
            .filter(|node| node.has_tag_name("c") && node.attribute("r") == Some(address));
        let cell = cells.next().ok_or("选中的单元格已变化，请重新选择")?;
        if cells.next().is_some()
            || child(cell, "f").is_some()
            || !matches!(cell.attribute("t"), Some("s" | "inlineStr" | "str"))
        {
            return Err("此操作仅支持文字单元格".into());
        }
        Ok(cell)
    }

    fn text_container<'a, 's>(
        cell: Node<'a, 's>,
        shared: Option<&'a Document<'s>>,
    ) -> Result<Node<'a, 's>, String> {
        match cell.attribute("t") {
            Some("inlineStr") => child(cell, "is").ok_or_else(|| INVALID.into()),
            Some("s") => {
                let index = child(cell, "v")
                    .and_then(|n| n.text())
                    .and_then(|t| t.parse::<usize>().ok())
                    .ok_or(INVALID)?;
                shared
                    .ok_or(INVALID)?
                    .root_element()
                    .children()
                    .filter(|n| n.has_tag_name("si"))
                    .nth(index)
                    .ok_or_else(|| INVALID.into())
            }
            _ => child(cell, "v").ok_or_else(|| INVALID.into()),
        }
    }
}

fn cell_runs<'a, 's>(container: Node<'a, 's>) -> Vec<Node<'a, 's>> {
    if container.has_tag_name("v") {
        return vec![container];
    }
    container
        .children()
        .filter_map(|node| {
            if node.has_tag_name("t") {
                Some(node)
            } else if node.has_tag_name("r") {
                child(node, "t")
            } else {
                None
            }
        })
        .collect()
}

fn find_sheet_style(cell: Node<'_, '_>, address: &str) -> usize {
    let col = address
        .bytes()
        .take_while(u8::is_ascii_uppercase)
        .fold(0_u32, |n, ch| n * 26 + u32::from(ch - b'A' + 1));
    let column_style = cell
        .document()
        .descendants()
        .find(|node| {
            node.has_tag_name("col")
                && node
                    .attribute("min")
                    .and_then(|v| v.parse().ok())
                    .is_some_and(|v: u32| col >= v)
                && node
                    .attribute("max")
                    .and_then(|v| v.parse().ok())
                    .is_some_and(|v: u32| col <= v)
        })
        .and_then(|node| node.attribute("style"));
    cell.attribute("s")
        .or_else(|| {
            cell.parent()
                .filter(|n| {
                    n.attribute("customFormat")
                        .is_some_and(|v| matches!(v, "1" | "true"))
                })
                .and_then(|n| n.attribute("s"))
        })
        .or(column_style)
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

fn xlsx_font(xml: &str, font: Node<'_, '_>, formatting: &Formatting) -> Result<String, String> {
    let inner = content(xml, font);
    let mut additions = String::new();
    let mut changes = Vec::new();
    for (name, enabled) in formatting.changes() {
        let tag = match name {
            "bold" => "b",
            "italic" => "i",
            "underline" => "u",
            _ => "strike",
        };
        let name = qname(font, tag);
        let value = if enabled {
            format!("<{name}/>")
        } else {
            let off = if tag == "u" { "none" } else { "0" };
            format!("<{name} val=\"{off}\"/>")
        };
        if let Some(old) = child(font, tag) {
            changes.push((old.range(), value));
        } else {
            additions.push_str(&value);
        }
    }
    if additions.is_empty() && changes.is_empty() {
        return Ok(xml[font.range()].to_owned());
    }
    if inner.start == inner.end && xml.as_bytes()[inner.end - 2] == b'/' {
        let name = qname(font, font.tag_name().name());
        return Ok(format!(
            "{}>{additions}</{name}>",
            &xml[font.range().start..inner.end - 2]
        ));
    }
    changes.push((inner.end..inner.end, additions));
    patched_node(xml, font, changes)
}

fn append_xml_records(xml: &str, node: Node<'_, '_>, count: usize, extra: String) -> Patches {
    let end = content(xml, node).end;
    vec![
        (end..end, extra),
        attribute(xml, node, "count", &count.to_string()),
    ]
}

fn xlsx_style(xml: &str, index: usize, formatting: &Formatting) -> Result<(usize, String), String> {
    let doc = parse(xml)?;
    let root = doc.root_element();
    let styles = child(root, "cellXfs").ok_or(INVALID)?;
    let fonts = child(root, "fonts").ok_or(INVALID)?;
    let style = styles
        .children()
        .filter(|node| node.has_tag_name("xf"))
        .nth(index)
        .ok_or(INVALID)?;
    let font_index = style
        .attribute("fontId")
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| INVALID)?;
    let font = fonts
        .children()
        .filter(|node| node.has_tag_name("font"))
        .nth(font_index)
        .ok_or(INVALID)?;
    let revised_font = xlsx_font(xml, font, formatting)?;
    if revised_font == xml[font.range()] && style.attribute("applyFont") != Some("0") {
        return Ok((index, xml.to_owned()));
    }
    let font_count = fonts.children().filter(|n| n.has_tag_name("font")).count();
    let style_count = styles.children().filter(|n| n.has_tag_name("xf")).count();
    let revised_style = patched_node(
        xml,
        style,
        vec![
            attribute(xml, style, "fontId", &font_count.to_string()),
            attribute(xml, style, "applyFont", "1"),
        ],
    )?;
    let mut patches = append_xml_records(xml, fonts, font_count + 1, revised_font);
    patches.extend(append_xml_records(
        xml,
        styles,
        style_count + 1,
        revised_style,
    ));
    Ok((style_count, patched(xml, patches)?))
}

pub(super) fn spreadsheet(
    bytes: &[u8],
    sheet: &str,
    address: &str,
    expected: &str,
    edit: Option<&ReplacementResponse>,
) -> Result<(Vec<String>, Option<Vec<u8>>), String> {
    let column_length = address.bytes().take_while(u8::is_ascii_uppercase).count();
    if !(1..=3).contains(&column_length)
        || !address[column_length..]
            .parse::<u32>()
            .is_ok_and(|row| (1..=1_048_576).contains(&row))
    {
        return Err("选中的单元格坐标无效".into());
    }
    let mut archive = archive(bytes)?;
    let target = CellEdit::open(&mut archive, sheet, address)?;
    let doc = parse(&target.worksheet)?;
    let cell = CellEdit::cell(&doc, address)?;
    let shared = target.shared.as_deref().map(parse).transpose()?;
    let container = CellEdit::text_container(cell, shared.as_ref())?;
    let runs = cell_runs(container);
    let originals = runs
        .iter()
        .map(|node| node.text().unwrap_or("").to_owned())
        .collect::<Vec<_>>();
    if originals.concat() != expected || originals.is_empty() {
        return Err("选中的单元格已变化，请重新选择".into());
    }
    let Some(edit) = edit else {
        return Ok((originals, None));
    };
    if edit.replacements.concat().encode_utf16().count() > 32767 {
        return Err("Excel 单元格最多支持 32,767 个字符".into());
    }
    for (original, replacement) in originals.iter().zip(&edit.replacements) {
        check_office_text(original, replacement, true)?;
    }
    let format = edit.formatting.changes().next().is_some();
    if originals == edit.replacements && !format {
        return Ok((originals, None));
    }
    let mut changes = HashMap::new();
    let mut patches = Vec::new();
    if format {
        let styles = read_xml(&mut archive, "xl/styles.xml")?;
        let (index, revised) =
            xlsx_style(&styles, find_sheet_style(cell, address), &edit.formatting)?;
        if styles != revised {
            changes.insert("xl/styles.xml".into(), revised);
            patches.push(attribute(&target.worksheet, cell, "s", &index.to_string()));
        }
    }
    let has_rich_format = runs
        .iter()
        .any(|run| run.parent().is_some_and(|parent| parent.has_tag_name("r")));
    if originals != edit.replacements || (format && has_rich_format) {
        let source = target.shared.as_deref().unwrap_or(&target.worksheet);
        let value_node = child(cell, "is")
            .or_else(|| child(cell, "v"))
            .ok_or(INVALID)?;
        let replacement_content = if container.has_tag_name("v") {
            let text_name = qname(cell, "t");
            format!(
                "<{text_name} xml:space=\"preserve\">{}</{text_name}>",
                quick_xml::escape::escape(&edit.replacements[0]).replace('\r', "&#13;")
            )
        } else {
            let mut replacements = Vec::new();
            for (run, replacement) in runs.into_iter().zip(&edit.replacements) {
                let open = opening(source, run);
                let text = element_text(source, run, replacement);
                // Preserve leading and trailing spaces even for a run that did not need it before.
                let preserve = "xml:space=\"preserve\"";
                let text = if run
                    .attribute(("http://www.w3.org/XML/1998/namespace", "space"))
                    .is_none()
                {
                    let pos = source[open]
                        .find(|ch: char| ch.is_whitespace() || ch == '>' || ch == '/')
                        .ok_or(INVALID)?;
                    format!("{} {preserve}{}", &text[..pos], &text[pos..])
                } else {
                    text
                };
                replacements.push((run.range(), text));
                if format {
                    if let Some(properties) = run
                        .parent()
                        .filter(|p| p.has_tag_name("r"))
                        .and_then(|p| child(p, "rPr"))
                    {
                        replacements.push((
                            properties.range(),
                            xlsx_font(source, properties, &edit.formatting)?,
                        ));
                    }
                }
            }
            let inner = content(source, container);
            patched(
                &source[inner.clone()],
                replacements
                    .into_iter()
                    .map(|(span, value)| (span.start - inner.start..span.end - inner.start, value))
                    .collect(),
            )?
        };
        if let Some(shared) = &shared {
            // Shared strings can belong to many cells. Add a new entry only this
            // cell references, retaining the shared table's namespaces and runs.
            let root = shared.root_element();
            let index = root
                .children()
                .filter(|node| node.has_tag_name("si"))
                .count();
            let name = qname(container, "si");
            let end = child(root, "extLst")
                .map_or_else(|| content(source, root).end, |node| node.range().start);
            let mut shared_patches =
                vec![(end..end, format!("<{name}>{replacement_content}</{name}>"))];
            if root.has_attribute("uniqueCount") {
                shared_patches.push(attribute(
                    source,
                    root,
                    "uniqueCount",
                    &(index + 1).to_string(),
                ));
            }
            changes.insert(
                "xl/sharedStrings.xml".into(),
                patched(source, shared_patches)?,
            );
            patches.push((
                value_node.range(),
                element_text(&target.worksheet, value_node, &index.to_string()),
            ));
        } else {
            let inline = qname(cell, "is");
            patches.push((
                value_node.range(),
                format!("<{inline}>{replacement_content}</{inline}>"),
            ));
            patches.push(attribute(&target.worksheet, cell, "t", "inlineStr"));
        }
    }
    if !patches.is_empty() {
        changes.insert(target.path, patched(&target.worksheet, patches)?);
    }
    let saved = if changes.is_empty() {
        None
    } else {
        Some(replace_parts(&mut archive, changes)?)
    };
    Ok((originals, saved))
}

fn is_drawing(node: Node<'_, '_>, name: &str) -> bool {
    node.has_tag_name((DRAWING, name)) || node.has_tag_name((STRICT_DRAWING, name))
}

struct SlideRun<'a, 's> {
    node: Node<'a, 's>,
    range: Range<usize>,
    selected: String,
    line: usize,
}

fn slide_runs<'a, 's>(
    paragraph: Node<'a, 's>,
    from: usize,
    to: usize,
    expected: &str,
) -> Result<Vec<SlideRun<'a, 's>>, String> {
    let mut offset = 0;
    let mut line = 0;
    let mut paragraphs_text = String::new();
    let mut selected = Vec::new();
    for run in paragraph.children() {
        if is_drawing(run, "br") {
            paragraphs_text.push('\n');
            if offset >= from {
                line += 1;
            }
            offset += 1;
        } else if is_drawing(run, "r") {
            let text = child(run, "t").and_then(|node| node.text()).unwrap_or("");
            let end = offset + text.encode_utf16().count();
            if from.max(offset) < to.min(end) {
                let start_byte = utf16_boundary(text, from.max(offset) - offset).ok_or(INVALID)?;
                let end_byte = utf16_boundary(text, to.min(end) - offset).ok_or(INVALID)?;
                selected.push(SlideRun {
                    node: run,
                    range: start_byte..end_byte,
                    selected: text[start_byte..end_byte].into(),
                    line,
                });
            }
            paragraphs_text.push_str(text);
            offset = end;
        }
    }
    let start = utf16_boundary(&paragraphs_text, from).ok_or(INVALID)?;
    let end = utf16_boundary(&paragraphs_text, to).ok_or(INVALID)?;
    if start >= end
        || &paragraphs_text[start..end] != expected
        || selected.is_empty()
        || paragraph.children().any(|node| is_drawing(node, "fld"))
    {
        return Err("选中的幻灯片文字已变化或包含字段，请重新选择".into());
    }
    Ok(selected)
}

fn ppt_run(
    xml: &str,
    run: Node<'_, '_>,
    value: &str,
    formatting: Option<&Formatting>,
) -> Result<String, String> {
    let text = child(run, "t").ok_or(INVALID)?;
    let mut patches = vec![(text.range(), element_text(xml, text, value))];
    if let Some(formatting) = formatting {
        let attributes = formatting
            .changes()
            .map(|(name, enabled)| match name {
                "bold" => ("b", if enabled { "1" } else { "0" }),
                "italic" => ("i", if enabled { "1" } else { "0" }),
                "underline" => ("u", if enabled { "sng" } else { "none" }),
                _ => ("strike", if enabled { "sngStrike" } else { "noStrike" }),
            })
            .collect::<Vec<_>>();
        if let Some(properties) = child(run, "rPr") {
            patches.extend(
                attributes
                    .iter()
                    .map(|(name, val)| attribute(xml, properties, name, val)),
            );
        } else {
            let tag = qname(run, "rPr");
            let attributes = attributes
                .into_iter()
                .map(|(name, value)| format!(" {name}=\"{value}\""))
                .collect::<String>();
            patches[0].1.insert_str(0, &format!("<{tag}{attributes}/>"));
        }
    }
    patched_node(xml, run, patches)
}

pub(super) fn presentation(
    bytes: &[u8],
    part: &str,
    paragraph: usize,
    from: usize,
    to: usize,
    expected: &str,
    edit: Option<&ReplacementResponse>,
) -> Result<(Vec<String>, Option<Vec<u8>>), String> {
    edit_presentation(
        bytes,
        part,
        paragraph,
        from,
        to,
        expected,
        edit.map(SlideEdit::Assisted),
    )
}

enum SlideEdit<'a> {
    Assisted(&'a ReplacementResponse),
    Manual(&'a str),
}

pub(super) fn replace_slide_text(
    bytes: &[u8],
    part: &str,
    paragraph: usize,
    from: usize,
    to: usize,
    expected: &str,
    replacement: &str,
) -> Result<Option<Vec<u8>>, String> {
    Ok(edit_presentation(
        bytes,
        part,
        paragraph,
        from,
        to,
        expected,
        Some(SlideEdit::Manual(replacement)),
    )?
    .1)
}

// Keep unchanged characters in their existing text runs. New characters take
// the style of the replaced run, or the nearest run at an insertion boundary.
fn manual_slide_replacements(
    runs: &[SlideRun<'_, '_>],
    expected: &str,
    replacement: &str,
) -> Result<Vec<String>, String> {
    use similar::{capture_diff_slices_deadline, Algorithm, DiffTag};
    use std::time::{Duration, Instant};

    if replacement
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
        || replacement.bytes().filter(|&ch| ch == b'\n').count()
            != expected.bytes().filter(|&ch| ch == b'\n').count()
    {
        return Err("手动改字需保留这段文字原有的换行".into());
    }
    let mut output = vec![String::new(); runs.len()];
    let deadline = Instant::now() + Duration::from_millis(75);
    for (line, (before, after)) in expected
        .split('\n')
        .zip(replacement.split('\n'))
        .enumerate()
    {
        if before == after {
            for (index, run) in runs.iter().enumerate().filter(|(_, run)| run.line == line) {
                output[index].clone_from(&run.selected);
            }
            continue;
        }
        let owners: Vec<usize> = runs
            .iter()
            .enumerate()
            .filter(|(_, run)| run.line == line)
            .flat_map(|(index, run)| run.selected.chars().map(move |_| index))
            .collect();
        if owners.is_empty() {
            return Err("空行内没有可修改文字，请选择已有文字".into());
        }
        let before: Vec<char> = before.chars().collect();
        let after: Vec<char> = after.chars().collect();
        if owners.len() != before.len() {
            return Err(INVALID.into());
        }
        for operation in
            capture_diff_slices_deadline(Algorithm::Myers, &before, &after, Some(deadline))
        {
            let old = operation.old_range();
            let new = operation.new_range();
            match operation.tag() {
                DiffTag::Equal | DiffTag::Replace => {
                    let replaced = &owners[old];
                    for (index, ch) in after[new].iter().enumerate() {
                        output[replaced[index.min(replaced.len() - 1)]].push(*ch);
                    }
                }
                DiffTag::Insert => {
                    let owner = owners[old.start.saturating_sub(1)];
                    output[owner].extend(after[new].iter().copied());
                }
                DiffTag::Delete => {}
            }
        }
    }
    Ok(output)
}

fn edit_presentation(
    bytes: &[u8],
    part: &str,
    paragraph: usize,
    from: usize,
    to: usize,
    expected: &str,
    edit: Option<SlideEdit<'_>>,
) -> Result<(Vec<String>, Option<Vec<u8>>), String> {
    if !part
        .strip_prefix("ppt/slides/")
        .is_some_and(|name| !name.contains('/') && name.ends_with(".xml"))
    {
        return Err(INVALID.into());
    }
    let mut archive = archive(bytes)?;
    let xml = read_xml(&mut archive, part)?;
    let doc = parse(&xml)?;
    if !doc.root_element().has_tag_name("sld") {
        return Err(INVALID.into());
    }
    let paragraph = doc
        .descendants()
        .filter(|node| is_drawing(*node, "p"))
        .nth(paragraph)
        .ok_or("找不到选中的幻灯片段落，请重新选择")?;
    let runs = slide_runs(paragraph, from, to, expected)?;
    let originals = runs
        .iter()
        .map(|run| run.selected.clone())
        .collect::<Vec<_>>();
    let Some(edit) = edit else {
        return Ok((originals, None));
    };
    let manual = matches!(edit, SlideEdit::Manual(_));
    let formatting;
    let replacements;
    match edit {
        SlideEdit::Assisted(edit) => {
            formatting = Some(&edit.formatting);
            replacements = edit.replacements.clone();
        }
        SlideEdit::Manual(value) => {
            formatting = None;
            replacements = manual_slide_replacements(&runs, expected, value)?;
        }
    }
    if replacements.len() != runs.len() {
        return Err(INVALID.into());
    }
    let mut changes = Vec::new();
    for (run, new) in runs.into_iter().zip(&replacements) {
        if !manual {
            check_office_text(&run.selected, new, false)?;
        }
        let source = child(run.node, "t").and_then(|n| n.text()).unwrap_or("");
        let before = &source[..run.range.start];
        let after = &source[run.range.end..];
        let format = formatting.filter(|f| f.changes().next().is_some() && !new.is_empty());
        let output = if let Some(format) = format {
            let mut runs = String::new();
            if !before.is_empty() {
                runs.push_str(&ppt_run(&xml, run.node, before, None)?);
            }
            runs.push_str(&ppt_run(&xml, run.node, new, Some(format))?);
            if !after.is_empty() {
                runs.push_str(&ppt_run(&xml, run.node, after, None)?);
            }
            runs
        } else if run.selected != *new {
            let value = format!("{before}{new}{after}");
            if value.is_empty() && !manual {
                String::new()
            } else {
                ppt_run(&xml, run.node, &value, None)?
            }
        } else {
            continue;
        };
        if output != xml[run.node.range()] {
            changes.push((run.node.range(), output));
        }
    }
    let output = if changes.is_empty() {
        None
    } else {
        Some(replace_parts(
            &mut archive,
            HashMap::from([(part.into(), patched(&xml, changes)?)]),
        )?)
    };
    Ok((originals, output))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document_workspace::assisted_edit::parse_response;

    fn package(parts: &[(&str, &str)]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, text) in parts {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn edits_xlsx_text_and_font_without_replacing_shared_values_or_formulas() {
        let bytes = package(&[
            (
                "xl/workbook.xml",
                r#"<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="计划" r:id="rId1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><sheetData><row r="1"><c r="A1" s="0" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c><c r="C1"><f>20+22</f><v>42</v></c></row></sheetData></worksheet>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<sst count="2" uniqueCount="1"><si><t>原文</t></si></sst>"#,
            ),
            (
                "xl/styles.xml",
                r#"<styleSheet><fonts count="1"><font><i/><color rgb="FF123456"/></font></fonts><cellXfs count="1"><xf fontId="0" fillId="2" borderId="3"><alignment wrapText="1"/></xf></cellXfs></styleSheet>"#,
            ),
            ("xl/charts/chart1.xml", "<chart/>"),
        ]);
        let (parts, _) = spreadsheet(&bytes, "计划", "A1", "原文", None).unwrap();
        assert_eq!(parts, ["原文"]);
        let edit = parse_response(
            r#"{"replacements":[" 新 & 文 "],"formatting":{"bold":true}}"#,
            1,
        )
        .unwrap();
        let updated = spreadsheet(&bytes, "计划", "A1", "原文", Some(&edit))
            .unwrap()
            .1
            .unwrap();
        let mut file = archive(&updated).unwrap();
        let (parts, _) = spreadsheet(&updated, "计划", "A1", " 新 & 文 ", None).unwrap();
        assert_eq!(parts, [" 新 & 文 "]);
        let (parts, _) = spreadsheet(&updated, "计划", "B1", "原文", None).unwrap();
        assert_eq!(parts, ["原文"]);
        assert!(spreadsheet(&updated, "计划", "C1", "42", None).is_err());
        assert!(read_xml(&mut file, "xl/worksheets/sheet1.xml")
            .unwrap()
            .contains("<f>20+22</f><v>42</v>"));
        let styles = read_xml(&mut file, "xl/styles.xml").unwrap();
        assert!(styles.contains(r#"<font><i/><color rgb="FF123456"/><b/></font>"#));
        assert!(
            styles.contains(r#"fillId="2" borderId="3" applyFont="1"><alignment wrapText="1"/>"#)
        );
        assert_eq!(
            read_xml(&mut file, "xl/charts/chart1.xml").unwrap(),
            "<chart/>"
        );
    }

    #[test]
    fn edits_pptx_selected_run_and_preserves_adjacent_styles_and_other_slides() {
        let slide = "ppt/slides/slide1.xml";
        let bytes = package(&[
            (
                slide,
                r#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr i="1" sz="1800"/><a:t>前🌱原文后</a:t></a:r></a:p><a:p><a:r><a:t>原文</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:sld>"#,
            ),
            ("ppt/slides/slide2.xml", "<slide/>"),
        ]);
        let edit = parse_response(
            r#"{"replacements":["新 & 文"],"formatting":{"bold":true}}"#,
            1,
        )
        .unwrap();
        assert!(presentation(&bytes, slide, 0, 3, 5, "不符", Some(&edit)).is_err());
        let updated = presentation(&bytes, slide, 0, 3, 5, "原文", Some(&edit))
            .unwrap()
            .1
            .unwrap();
        let mut file = archive(&updated).unwrap();
        let xml = read_xml(&mut file, slide).unwrap();
        assert!(xml.contains(r#"<a:rPr i="1" sz="1800"/><a:t>前🌱</a:t></a:r><a:r><a:rPr i="1" sz="1800" b="1"/><a:t>新 &amp; 文</a:t></a:r><a:r><a:rPr i="1" sz="1800"/><a:t>后</a:t>"#));
        assert!(xml.contains("<a:p><a:r><a:t>原文</a:t></a:r></a:p>"));
        assert_eq!(
            read_xml(&mut file, "ppt/slides/slide2.xml").unwrap(),
            "<slide/>"
        );
    }

    #[test]
    fn manual_slide_text_keeps_unchanged_runs_line_breaks_and_other_package_parts() {
        let slide = "ppt/slides/slide1.xml";
        let before = r#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:spTree><p:sp><p:spPr><a:xfrm rot="5400000"><a:off x="130" y="280"/><a:ext cx="5000" cy="2000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr wrap="none"/><a:p><a:pPr algn="ctr"/><a:r><a:rPr b="1"/><a:t>前甲</a:t></a:r><a:r><a:rPr i="1"/><a:t>保留🌱</a:t></a:r><a:r><a:rPr sz="1800"/><a:t>乙尾</a:t></a:r><a:br/><a:r><a:rPr u="sng"/><a:t>下一行</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:sld>"#;
        let unchanged = [
            ("ppt/slides/slide2.xml", "<other-slide/>"),
            ("ppt/slides/_rels/slide1.xml.rels", "<relationships/>"),
            ("ppt/theme/theme1.xml", "<theme/>"),
            ("ppt/media/image1.svg", "<svg/>"),
        ];
        let bytes = package(
            &[(slide, before)]
                .into_iter()
                .chain(unchanged)
                .collect::<Vec<_>>(),
        );
        let selected = "前甲保留🌱乙尾\n下一行";
        let end = selected.encode_utf16().count();
        let updated = replace_slide_text(
            &bytes,
            slide,
            0,
            0,
            end,
            selected,
            "前新加保留🌱丙尾\n下一行",
        )
        .unwrap()
        .unwrap();
        let mut file = archive(&updated).unwrap();
        assert_eq!(
            read_xml(&mut file, slide).unwrap(),
            before.replace("前甲", "前新加").replace("乙尾", "丙尾")
        );
        for (part, original) in unchanged {
            assert_eq!(read_xml(&mut file, part).unwrap(), original);
        }
        assert!(replace_slide_text(&bytes, slide, 0, 0, end, selected, "删除换行").is_err());
        assert!(replace_slide_text(&bytes, slide, 0, 0, end, "过期选区", selected).is_err());
    }
}
