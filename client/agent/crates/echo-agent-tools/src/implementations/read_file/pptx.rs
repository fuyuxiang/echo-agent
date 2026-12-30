//! PPTX text extraction shared by read tools.
//!
//! Minimal zip + quick-xml implementation that replaces `omniparse` (which
//! dragged an old `scraper 0.18` / `cssparser 0.31` / `selectors 0.25` /
//! `calamine` line into the shipped pager binary for what is, here, just
//! "unzip and read the DrawingML text runs").
//!
//! Only the visible presentation order is eligible. Notes are private.

use std::collections::HashMap;
use std::io::{Cursor, Read};

use quick_xml::Reader;
use quick_xml::events::Event;
use zip::ZipArchive;

/// Cap on the decompressed size of any single XML entry we read, guarding
/// against zip bombs (the compressed input is already capped by the caller).
const MAX_XML_ENTRY_BYTES: u64 = 64 * 1024 * 1024;

/// Extract plain text from PPTX bytes.
///
/// Returns the concatenated slide texts, or an error string suitable for
/// `ReadFileOutput::FileReadError`.
pub(crate) fn extract_pptx_text_from_bytes(bytes: &[u8]) -> Result<String, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Failed to open PPTX archive: {e}"))?;

    let manifest =
        read_entry(&mut archive, "ppt/presentation.xml")?.ok_or("No slides found in PPTX")?;
    let rels = read_entry(&mut archive, "ppt/_rels/presentation.xml.rels")?
        .ok_or("Missing PPTX slide relationships")?;
    let mut targets = HashMap::new();
    let mut reader = Reader::from_str(&rels);
    loop {
        match reader.read_event().map_err(|e| e.to_string())? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"Relationship" => {
                if attr(&e, b"TargetMode").as_deref() == Some("External") {
                    continue;
                }
                let target = attr(&e, b"Target").unwrap_or_default();
                let path = target.strip_prefix("/ppt/").unwrap_or(&target);
                if let Some(name) = path.strip_prefix("slides/")
                    && name.ends_with(".xml")
                    && !name.contains('/')
                    && let Some(id) = attr(&e, b"Id")
                {
                    targets.insert(id, format!("ppt/{path}"));
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    let mut slides = Vec::new();
    let mut remaining = MAX_XML_ENTRY_BYTES;
    let mut reader = Reader::from_str(&manifest);
    loop {
        match reader.read_event().map_err(|e| e.to_string())? {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == b"sldId" => {
                let id = e
                    .attributes()
                    .flatten()
                    .find(|a| a.key.local_name().as_ref() == b"id" && a.key.as_ref() != b"id")
                    .ok_or("Missing PPTX slide ID")?;
                let path = targets
                    .get(std::str::from_utf8(&id.value).map_err(|e| e.to_string())?)
                    .ok_or("Unresolved PPTX slide relationship")?;
                let xml = read_entry(&mut archive, path)?.ok_or("Missing PPTX slide")?;
                remaining = remaining
                    .checked_sub(xml.len() as u64 + 1)
                    .ok_or("PPTX decompressed size limit exceeded")?;
                if let Some(text) = visible_slide_text(&xml, extract_drawingml_text)? {
                    slides.push(format!("--- Slide {} ---\n{}", slides.len() + 1, text));
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if slides.is_empty() {
        return Err("No slides found in PPTX".into());
    }
    Ok(slides.join("\n\n"))
}

fn attr(e: &quick_xml::events::BytesStart<'_>, key: &[u8]) -> Option<String> {
    let raw = e.try_get_attribute(key).ok()??;
    quick_xml::escape::unescape(std::str::from_utf8(&raw.value).ok()?)
        .ok()
        .map(|v| v.into_owned())
}

/// Read a zip entry to a string, `Ok(None)` if the entry does not exist.
fn read_entry(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    name: &str,
) -> Result<Option<String>, String> {
    let file = match archive.by_name(name) {
        Ok(file) => file,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("Failed to open {name}: {e}")),
    };
    let mut content = String::new();
    file.take(MAX_XML_ENTRY_BYTES)
        .read_to_string(&mut content)
        .map_err(|e| format!("Failed to read {name}: {e}"))?;
    if content.len() as u64 == MAX_XML_ENTRY_BYTES {
        return Err(format!("{name} exceeds the decompressed size limit"));
    }
    Ok(Some(content))
}

/// Apply the same visibility rules before either the local knowledge index
/// or the task reader sees slide text. Hidden groups include all descendants.
pub fn visible_slide_text(
    xml: &str,
    extract: fn(&str) -> Result<String, String>,
) -> Result<Option<String>, String> {
    let mut reader = Reader::from_str(xml);
    let mut writer = quick_xml::Writer::new(Vec::new());
    let mut visual = false;
    let mut shapes = Vec::new();
    let shape = |name: &[u8]| {
        matches!(
            name,
            b"sp" | b"grpSp" | b"pic" | b"graphicFrame" | b"cxnSp" | b"Fallback"
        )
    };
    loop {
        let event = reader.read_event().map_err(|e| e.to_string())?;
        match &event {
            Event::Start(e) | Event::Empty(e) => {
                let name = e.local_name();
                if name.as_ref() == b"sld"
                    && matches!(attr(e, b"show").as_deref(), Some("false" | "0" | "off"))
                {
                    return Ok(None);
                }
                if shape(name.as_ref()) && matches!(&event, Event::Start(_)) {
                    shapes.push((writer.get_ref().len(), visual, name.as_ref() == b"Fallback"));
                }
                if name.as_ref() == b"cNvPr"
                    && matches!(attr(e, b"hidden").as_deref(), Some("true" | "1" | "on"))
                {
                    if let Some(s) = shapes.last_mut() {
                        s.2 = true;
                    }
                }
                visual |= matches!(name.as_ref(), b"pic" | b"chart" | b"blip");
            }
            Event::End(e) if shape(e.local_name().as_ref()) => {
                if let Some((start, previous, true)) = shapes.pop() {
                    writer.get_mut().truncate(start);
                    visual = previous;
                    continue;
                }
            }
            Event::Eof => break,
            _ => {}
        }
        writer.write_event(event).map_err(|e| e.to_string())?;
    }
    if !shapes.is_empty() {
        return Err("Incomplete slide shape".into());
    }
    let xml = String::from_utf8(writer.into_inner()).map_err(|e| e.to_string())?;
    let mut text = extract(&xml)?;
    if visual {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str("[图片或图表未识别]");
    }
    Ok(Some(text))
}

/// Extract text from DrawingML: the character content of `<a:t>` runs,
/// concatenated per paragraph, one line per `<a:p>` paragraph.
fn extract_drawingml_text(xml: &str) -> Result<String, String> {
    // No `trim_text`: whitespace inside `<a:t>` runs is significant (runs are
    // frequently split mid-sentence), and text outside runs is already
    // excluded by the `in_text_run` gate below.
    let mut reader = Reader::from_str(xml);

    let mut text = String::new();
    let mut in_text_run = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(ref e)) if e.local_name().as_ref() == b"t" => in_text_run = true,
            Ok(Event::Text(e)) if in_text_run => {
                let content = e.xml10_content().map_err(|e| e.to_string())?;
                text.push_str(&content);
            }
            // quick-xml ≥0.37 emits `&amp;` / `&#233;` as separate events
            // instead of unescaping them inside `Event::Text`.
            Ok(Event::GeneralRef(e)) if in_text_run => {
                if let Some(ch) = e.resolve_char_ref().map_err(|e| e.to_string())? {
                    text.push(ch);
                } else {
                    let name = e.decode().map_err(|e| e.to_string())?;
                    match quick_xml::escape::resolve_predefined_entity(&name) {
                        Some(resolved) => text.push_str(resolved),
                        // Unknown entity: keep the raw reference visible.
                        None => {
                            text.push('&');
                            text.push_str(&name);
                            text.push(';');
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"t" => in_text_run = false,
                // End of paragraph: line break.
                b"p" if !text.is_empty() && !text.ends_with('\n') => text.push('\n'),
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => return Err(e.to_string()),
            _ => {}
        }
    }
    Ok(text.trim().to_string())
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;

    use super::*;

    /// Build an in-memory PPTX-shaped zip from (entry name, XML) pairs.
    fn build_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        for (name, content) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(content.as_bytes()).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn slide_xml(paragraphs: &[&str]) -> String {
        let body: String = paragraphs
            .iter()
            .map(|p| format!("<a:p><a:r><a:t>{p}</a:t></a:r></a:p>"))
            .collect();
        format!(
            r#"<?xml version="1.0"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>{body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#
        )
    }

    #[test]
    fn follows_visible_order_without_orphans_or_notes() {
        let s1 = slide_xml(&["hidden"]).replace("<p:sld ", "<p:sld show=\"0\" ");
        let s2 = slide_xml(&["Second"]);
        let s10 = slide_xml(&["Tenth"]).replace("</p:spTree>", r#"<p:sp><p:nvSpPr><p:cNvPr hidden="1"/></p:nvSpPr><a:p><a:t>PRIVATE</a:t></a:p></p:sp></p:spTree>"#);
        let notes2 = slide_xml(&["A note"]);
        let bytes = build_zip(&[
            ("[Content_Types].xml", "<Types/>"),
            (
                "ppt/presentation.xml",
                r#"<presentation><sldIdLst><sldId id="2" r:id="a"/><sldId r:id="h"/><sldId r:id="b"/><sldId r:id="i"/></sldIdLst></presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<Relationships><Relationship Id="a" Target="/ppt/slides/slide10.xml"/><Relationship Id="h" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/><Relationship Id="i" Target="slides/slide7.xml"/></Relationships>"#,
            ),
            ("ppt/slides/slide7.xml", "<sld><pic/></sld>"),
            ("ppt/slides/slide3.xml", &slide_xml(&["orphan"])),
            ("ppt/slides/slide10.xml", &s10),
            ("ppt/slides/slide1.xml", &s1),
            ("ppt/slides/slide2.xml", &s2),
            ("ppt/notesSlides/notesSlide2.xml", &notes2),
        ]);

        let text = extract_pptx_text_from_bytes(&bytes).unwrap();
        assert_eq!(
            text,
            "--- Slide 1 ---\nTenth\n\n--- Slide 2 ---\nSecond\n\n--- Slide 3 ---\n[图片或图表未识别]"
        );
    }

    #[test]
    fn split_text_runs_concatenate_without_injected_spaces() {
        // PowerPoint frequently splits a word across runs (e.g. spell-check
        // boundaries); the run texts must be joined without separators.
        let slide = r#"<p:sld xmlns:a="a" xmlns:p="p"><a:p><a:r><a:t>Hel</a:t></a:r><a:r><a:t>lo &amp; bye</a:t></a:r></a:p></p:sld>"#;
        let bytes = build_zip(&[
            (
                "ppt/presentation.xml",
                r#"<presentation><sldId r:id="a"/></presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<Relationships><Relationship Id="a" Target="slides/slide1.xml"/></Relationships>"#,
            ),
            ("ppt/slides/slide1.xml", slide),
        ]);
        let text = extract_pptx_text_from_bytes(&bytes).unwrap();
        assert_eq!(text, "--- Slide 1 ---\nHello & bye");
    }

    #[test]
    fn empty_text_elements_do_not_leak_surrounding_text() {
        // A self-closing <a:t/> must not flip the in-run flag on (omniparse
        // treated Empty like Start and then captured unrelated text nodes).
        let slide = r#"<p:sld xmlns:a="a" xmlns:p="p"><a:p><a:r><a:t/></a:r>stray<a:r><a:t>kept</a:t></a:r></a:p></p:sld>"#;
        let bytes = build_zip(&[
            (
                "ppt/presentation.xml",
                r#"<presentation><sldId r:id="a"/></presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<Relationships><Relationship Id="a" Target="slides/slide1.xml"/></Relationships>"#,
            ),
            ("ppt/slides/slide1.xml", slide),
        ]);
        let text = extract_pptx_text_from_bytes(&bytes).unwrap();
        assert_eq!(text, "--- Slide 1 ---\nkept");
    }

    #[test]
    fn not_a_zip_is_an_error() {
        let err = extract_pptx_text_from_bytes(b"plainly not a zip").unwrap_err();
        assert!(err.contains("Failed to open PPTX archive"), "{err}");
    }

    #[test]
    fn a_lone_unreferenced_slide_is_not_a_valid_presentation() {
        let bytes = build_zip(&[("ppt/slides/slide1.xml", &slide_xml(&["PRIVATE"]))]);
        assert!(extract_pptx_text_from_bytes(&bytes).is_err());
    }

    #[test]
    fn zip_without_slides_is_an_error() {
        let bytes = build_zip(&[("[Content_Types].xml", "<Types/>")]);
        let err = extract_pptx_text_from_bytes(&bytes).unwrap_err();
        assert_eq!(err, "No slides found in PPTX");
    }
}
