//! Summary output cleaning and carrier formatting.
//!
//! Shared by the compaction sampler and ChatState. Covers:
//!
//! - cleaning the compaction model's raw output ([`format_compact_summary`]),
//! - the echo-agent-build continuation carrier ([`format_compact_summary_content`]),
//! - the canonical `<user_query>` wrapping ([`wrap_user_query`]).

use pulldown_cmark::{Event, Parser, Tag};

/// Clean the compaction model's raw output into the plain-text `Summary:`
/// block that seeds the next turn.
///
/// Remove leading draft wrappers and neutralize control tokens quoted in the
/// body. Once summary text starts, its quoted tags cannot remove that text.
pub fn format_compact_summary(summary: &str) -> String {
    let summary = strip_tagged_drafts(summary);
    let formatted = match summary_wrapper(summary) {
        Some((preface, inner)) => {
            let inner = trim_inline_margin(inner);
            let end = unquoted_tag_offsets(inner, "</summary>").last();
            let body = strip_leading_scratchpad(strip_tagged_drafts(
                end.map_or(inner, |end| &inner[..end]),
            ));
            let (heading, open) = if protocol_margin(body).is_none() {
                ("Summary:\n\n", "<summary>\n\n")
            } else {
                ("Summary:\n", "<summary>")
            };
            if let Some(end) = end {
                let tail = &inner[end + "</summary>".len()..];
                format!("{preface}{heading}{body}{tail}")
            } else {
                format!("{preface}{open}{body}")
            }
        }
        None => summary.to_owned(),
    };
    let mut result = neutralize_compaction_control_tokens(&formatted);

    // Collapse excessive blank lines (3+ newlines → 2)
    while result.contains("\n\n\n") {
        result = result.replace("\n\n\n", "\n\n");
    }

    let result = skip_blank_lines(&result).trim_end();
    if protocol_margin(result).is_none() {
        result.to_owned()
    } else {
        result.trim_start().to_owned()
    }
}

fn summary_wrapper(text: &str) -> Option<(&str, &str)> {
    if let Some(inner) = leading_control(text, "<summary>") {
        return Some(("", inner));
    }

    // Some models introduce the wrapper with one line of prose. Require the
    // wrapper to start on its own line, before any numbered or Markdown body.
    let (preface, rest) = text.split_once('\n')?;
    let inner = leading_control(rest, "<summary>")?;
    let is_prose = protocol_margin(preface)?.starts_with(char::is_alphabetic)
        && !preface.contains(['<', '>', '`']);
    let standalone_open = inner.lines().next()?.trim().is_empty();
    let prefix_len = text.len() - inner.len() - "<summary>".len();
    (is_prose && standalone_open).then_some((&text[..prefix_len], inner))
}

fn strip_tagged_drafts(text: &str) -> &str {
    let mut text = skip_blank_lines(text);
    while let Some(draft) = leading_control(text, "<analysis>") {
        let draft = trim_inline_margin(draft);
        let Some(end) = unquoted_tag_offsets(draft, "</analysis>").next() else {
            // Recover a new block after a truncated draft. Inline mentions in
            // the draft are not a new summary.
            return unquoted_tag_offsets(draft, "<summary>")
                .find(|&start| starts_line(draft, start))
                .map_or("", |start| &draft[start..]);
        };
        text = skip_blank_lines(trim_inline_margin(&draft[end + "</analysis>".len()..]));
    }
    text
}

fn starts_line(text: &str, offset: usize) -> bool {
    let prefix = text[..offset].rsplit('\n').next().unwrap_or_default();
    protocol_margin(prefix).is_some_and(str::is_empty)
}

fn skip_blank_lines(text: &str) -> &str {
    let skipped: usize = text
        .split_inclusive('\n')
        .take_while(|line| line.trim().is_empty())
        .map(str::len)
        .sum();
    &text[skipped..]
}

fn leading_control<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    protocol_margin(skip_blank_lines(text))?.strip_prefix(tag)
}

fn protocol_margin(text: &str) -> Option<&str> {
    let candidate = text.trim_start_matches(' ');
    if text.len() - candidate.len() > 3 || candidate.starts_with('\t') {
        return None;
    }
    Some(trim_inline_margin(candidate))
}

fn trim_inline_margin(text: &str) -> &str {
    text.trim_start_matches(|ch: char| ch != '\n' && ch != '\r' && ch.is_whitespace())
}

/// Keep parser offsets aligned with the raw summary. Mask angle brackets so
/// Markdown's HTML rules cannot swallow code spans and fences. Standalone
/// protocol lines that can interrupt Markdown also delimit these paragraphs.
/// Unicode whitespace can precede a protocol token, but does not make the
/// line a Markdown block boundary.
fn markdown_for_tag_detection(text: &str) -> String {
    let mut markdown = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let content = body.trim_start_matches(' ');
        let is_protocol_line = body.len() - content.len() <= 3
            && matches!(
                content.trim_end_matches([' ', '\t']),
                "<analysis>" | "</analysis>" | "<summary>" | "</summary>"
            );
        if is_protocol_line {
            markdown.extend(std::iter::repeat_n(' ', body.len()));
            markdown.push_str(&line[body.len()..]);
        } else {
            markdown.push_str(&line.replace('<', "@"));
        }
    }
    markdown
}

fn unquoted_tag_offsets<'a>(text: &'a str, tag: &'a str) -> impl Iterator<Item = usize> + 'a {
    let mut matches = text.match_indices(tag).peekable();
    let mut code_and_quotes = Vec::new();
    if matches.peek().is_some() {
        let markdown = markdown_for_tag_detection(text);
        code_and_quotes.extend(Parser::new(&markdown).into_offset_iter().filter_map(
            |(event, range)| {
                matches!(
                    event,
                    Event::Code(_) | Event::Start(Tag::CodeBlock(_) | Tag::BlockQuote(_))
                )
                .then_some(range)
            },
        ));
    }
    matches.filter_map(move |(offset, _)| {
        let escapes = text.as_bytes()[..offset]
            .iter()
            .rev()
            .take_while(|&&byte| byte == b'\\')
            .count();
        (escapes % 2 == 0 && !code_and_quotes.iter().any(|range| range.contains(&offset)))
            .then_some(offset)
    })
}

/// Peel leading drafting scratchpad off an extracted `<summary>` block.
///
/// Only a recognized drafting header and a standalone closing line
/// delimit a scratchpad. Quoted tags inside body text are neutralized below.
fn strip_leading_scratchpad(inner: &str) -> &str {
    let mut s = skip_blank_lines(inner).trim_end();
    let Some(unindented) = protocol_margin(s) else {
        return s;
    };
    s = unindented;
    let lead = s.trim_start_matches(['#', '*', '-', '>', ' ', '\t']);
    if lead.starts_with("Analysis:") || lead.starts_with("Analysis (internal reasoning") {
        let Some(body) = unquoted_tag_offsets(s, "</analysis>").find_map(|offset| {
            let tail = &s[offset + "</analysis>".len()..];
            (starts_line(s, offset) && tail.split('\n').next()?.trim().is_empty()).then_some(tail)
        }) else {
            if s.starts_with('>') {
                return s;
            }
            // Ambiguous draft: reject through the existing minimum seed check.
            return "";
        };
        s = skip_blank_lines(body);
    }
    leading_control(s, "<summary>").map_or(s, skip_blank_lines)
}

/// Defuse compaction-control tokens echoed inside a summary body by inserting
/// a zero-width space after `<`, so they can't be read as live tags by the next
/// turn. Closers first so the inserted sentinel never re-matches.
fn neutralize_compaction_control_tokens(text: &str) -> String {
    text.replace("</summary>", "<\u{200b}/summary>")
        .replace("<summary>", "<\u{200b}summary>")
        .replace("</analysis>", "<\u{200b}/analysis>")
        .replace("<analysis>", "<\u{200b}analysis>")
        .replace("</summary_request>", "<\u{200b}/summary_request>")
        .replace("<summary_request>", "<\u{200b}summary_request>")
}

/// True when the cleaned summary seed is too small to plausibly carry the
/// task state of the conversation it would replace. Leading line indentation
/// is preserved for rendering but does not count toward the minimum.
/// Callers should retry like a transient failure.
pub fn is_degenerate_summary(raw_summary: &str) -> bool {
    let chars: usize = format_compact_summary(raw_summary)
        .split_inclusive('\n')
        .map(|line| trim_inline_margin(line).chars().count())
        .sum();
    chars < super::config::MIN_SUMMARY_SEED_CHARS
}

/// Clean tags via [`format_compact_summary`] and prepend the continuation
/// preamble. This is the user message content that replaces the compacted
/// conversation.
pub fn format_compact_summary_content(raw_summary: &str) -> String {
    let cleaned = format_compact_summary(raw_summary);
    format!(
        "This session is being continued from a previous conversation that ran out of context. \
         The summary below covers the earlier portion of the conversation.\n\n{cleaned}"
    )
}

/// Wrap text in `<user_query>...</user_query>` tags.
///
/// This is the canonical wrapping used for user messages that contain
/// a query or compaction summary. Centralised here so all harnesses
/// share the same format.
pub fn wrap_user_query(text: impl Into<String>) -> String {
    let text = text.into();
    format!("<user_query>\n{text}\n</user_query>")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn degenerate_summary_below_min_seed_chars() {
        let raw = "<summary>\n1. Primary Request: q\n</summary>";
        assert!(is_degenerate_summary(raw));
        let long = format!(
            "<summary>\n1. Primary Request: q\n{}\n</summary>",
            "y".repeat(500)
        );
        assert!(!is_degenerate_summary(&long));
    }

    #[test]
    fn unnumbered_constraint_survives_quoted_closing_tag() {
        for constraint in ["仅审查，不修改文件", "Review only"] {
            let raw = format!(
                "<summary>{constraint}\nQuoted </analysis> example\n{}\n</summary>",
                "next ".repeat(140)
            );
            let cleaned = format_compact_summary(&raw);
            assert!(cleaned.contains(constraint));
            assert!(!cleaned.contains("</analysis>"));
            assert!(!is_degenerate_summary(&raw));
        }
    }

    #[test]
    fn strips_analysis_keeps_summary() {
        let input = "<analysis>\nThinking about the problem...\n</analysis>\n\n<summary>\n1. Primary Request: Fix the bug\n</summary>";
        let result = format_compact_summary(input);
        assert!(!result.contains("Thinking about the problem"));
        assert!(result.contains("Summary:\n1. Primary Request: Fix the bug"));
        assert!(!result.contains("<analysis>"));
        assert!(!result.contains("<summary>"));
    }

    #[test]
    fn no_tags_passthrough() {
        assert_eq!(
            format_compact_summary("Just plain text summary."),
            "Just plain text summary."
        );
    }

    #[test]
    fn quoted_tags_in_unwrapped_summary_preserve_body_and_continuation() {
        let constraint = "唯一约束：保留草稿原文。";
        for example in [
            format!(
                "1. Literal `<analysis>`.\n2. {constraint}\n3. Literal `</analysis>` and `<summary>`."
            ),
            format!(
                "1. Example\n<summary>\n**Analysis:** literal heading\n2. {constraint}\n</analysis>\n3. Tail\n</summary>"
            ),
        ] {
            let raw = format!("{example}\n4. {}", "carry this ordinary note. ".repeat(30));
            assert!(!is_degenerate_summary(&raw));
            let cleaned = format_compact_summary(&raw);
            assert!(cleaned.starts_with("1. "));
            assert!(!cleaned.contains("Summary:\n"));
            assert!(format_compact_summary_content(&raw).contains(constraint));
            for tag in ["<analysis>", "</analysis>", "<summary>", "</summary>"] {
                assert!(!cleaned.contains(tag));
            }
        }
    }

    #[test]
    fn prefaced_summary_excludes_draft_from_admission_and_carrier() {
        for preface in ["Here is the summary.", "汇总如下："] {
            let raw = format!(
                "{preface}\n\n<summary>\n<analysis>\n{}\n</analysis>\n1. 仅保留用户公开约束。\n</summary>\nDone.",
                "synthetic draft line\n".repeat(31)
            );
            assert!(is_degenerate_summary(&raw));
            assert_eq!(
                format_compact_summary(&raw),
                format!("{preface}\n\nSummary:\n1. 仅保留用户公开约束。\nDone.")
            );
        }
    }

    #[test]
    fn quoted_draft_closers_do_not_expose_the_remainder_of_the_draft() {
        for quote in [
            "Example `</analysis>`",
            "Example `` x `</analysis>` y ``",
            "```xml\n</analysis>\n```",
            "~~~text\n</analysis>\n~~~~",
        ] {
            let raw = format!(
                "<analysis>\n{quote}\nDiscard this draft tail.\n</analysis>\n<summary>1. Keep the body.</summary>"
            );
            assert_eq!(format_compact_summary(&raw), "Summary:\n1. Keep the body.");
        }
    }

    #[test]
    fn real_protocol_boundary_separates_draft_and_body_backticks() {
        for separator in ["", "\n", "  \r\n"] {
            for punctuation in ["`", "\\`"] {
                let raw = format!(
                    "<analysis>\nDraft with a {punctuation} punctuation mark.\n</analysis>\n{separator}<summary>1. Keep `the` body.</summary>"
                );
                assert_eq!(
                    format_compact_summary(&raw),
                    "Summary:\n1. Keep `the` body."
                );
            }
        }
    }

    #[test]
    fn truncated_draft_recovers_a_summary_that_quotes_the_draft_closer() {
        for quote in [
            "`</analysis>`",
            "\\</analysis>",
            "\n> ~~~xml\n> </analysis>\n> ~~~",
        ] {
            let raw = format!(
                "<analysis>\nDiscard this draft.\n<summary>\n1. 保留原始约束。\n2. Example {quote}\n</summary>"
            );
            let cleaned = format_compact_summary(&raw);
            let literal = quote.replace("</analysis>", "<\u{200b}/analysis>");
            assert_eq!(
                cleaned,
                format!("Summary:\n1. 保留原始约束。\n2. Example {literal}")
            );
        }
    }

    #[test]
    fn multiline_code_with_a_unicode_margin_keeps_the_surrounding_summary() {
        for (left, right) in [("\u{3000}", ""), ("", "\u{3000}"), ("", "\u{00a0}")] {
            let raw = format!(
                "<analysis>Discard this unfinished draft.\n<summary>\n1. 保留正文的独立约束。\n2. Example `\n{left}</analysis>{right}\n` ends here.\n3. Keep the rest.\n</summary>"
            );
            assert_eq!(
                format_compact_summary(&raw),
                format!(
                    "Summary:\n1. 保留正文的独立约束。\n2. Example `\n{left}<\u{200b}/analysis>{right}\n` ends here.\n3. Keep the rest."
                )
            );
        }
    }

    #[test]
    fn truncated_summary_keeps_a_literal_summary_closer() {
        let raw = "<summary>\n1. 原始要求\n2. Example `</summary>`\n3. Keep the tail.";
        let cleaned = format_compact_summary(raw);
        assert!(cleaned.contains("2. Example `<\u{200b}/summary>`\n3. Keep the tail."));
    }

    #[test]
    fn truncated_summary_does_not_count_a_delimited_markdown_draft() {
        let raw = format!(
            "<summary>\n**Analysis:**\n{}\n</analysis>\n1. 仅保留短约束。\n2. Example `</summary>`.",
            "synthetic draft line\n".repeat(31)
        );
        let cleaned = format_compact_summary(&raw);
        assert!(cleaned.contains("1. 仅保留短约束。"));
        assert!(cleaned.contains("`<\u{200b}/summary>`"));
        assert!(!cleaned.contains("synthetic draft line"));
        assert!(is_degenerate_summary(&raw));
    }

    #[test]
    fn genuine_wrappers_accept_unicode_and_inline_spacing() {
        let draft = "synthetic draft\n".repeat(45);
        for raw in [
            format!(
                "<summary>\n\u{3000}<analysis>{draft}</analysis>\nShort public constraint.\n</summary>"
            ),
            format!(
                "<analysis>outer draft</analysis>    <summary>\n<analysis>{draft}</analysis>\nShort public constraint.\n</summary>"
            ),
            format!(
                "<summary>    <analysis>{draft}</analysis>\nShort public constraint.\n</summary>"
            ),
            format!("<analysis>    {draft}</analysis><summary>Short public constraint.</summary>"),
        ] {
            let cleaned = format_compact_summary(&raw);
            assert_eq!(cleaned, "Summary:\nShort public constraint.");
            assert!(is_degenerate_summary(&raw));
        }
    }

    #[test]
    fn quoted_analysis_heading_without_a_draft_closer_keeps_the_body() {
        let raw = "<summary>\n> Analysis: public citation\n\n1. 保留独立约束。\n</summary>";
        assert_eq!(
            format_compact_summary(raw),
            "Summary:\n> Analysis: public citation\n\n1. 保留独立约束。"
        );
    }

    #[test]
    fn indented_markdown_examples_remain_part_of_the_summary() {
        let code = "    **Analysis:** literal indented heading\n    1. 保留示例。\n    </analysis>";
        for raw in [
            format!("Documentation example.\n\n    <summary>\n{code}\n    </summary>"),
            format!("<summary>\n\n{code}\n\n2. 保留正文。\n</summary>"),
        ] {
            let cleaned = format_compact_summary(&raw);
            assert!(cleaned.contains("    **Analysis:** literal indented heading"));
            assert!(cleaned.contains("1. 保留示例。"));
            assert!(cleaned.contains("    <\u{200b}/analysis>"));
        }
    }

    #[test]
    fn continuation_keeps_the_leading_indented_markdown_block() {
        use pulldown_cmark::CodeBlockKind;

        for code in [
            "    first line\n    second line",
            "\tfirst line\n\tsecond line",
        ] {
            for raw in [
                code.to_owned(),
                format!("<summary>\n\n{code}\n\n2. Keep the prose.\n</summary>"),
                format!("<summary>\n\n{code}\n\n2. Keep the prose."),
            ] {
                let carrier = format_compact_summary_content(&raw);
                assert!(carrier.contains(code));
                assert!(Parser::new(&carrier).any(|event| matches!(
                    event,
                    Event::Start(Tag::CodeBlock(CodeBlockKind::Indented))
                )));
            }
        }
    }

    #[test]
    fn preserved_indentation_does_not_count_toward_the_minimum_summary() {
        for indent in [' ', '\t'] {
            let padded = format!("{}人", indent.to_string().repeat(499));
            for raw in [
                padded.clone(),
                format!("<summary>\n\n{padded}\n</summary>"),
                format!("<summary>\n\n{padded}"),
            ] {
                assert!(format_compact_summary(&raw).contains(&padded));
                assert!(is_degenerate_summary(&raw));
            }
        }
        assert!(is_degenerate_summary(&"人".repeat(499)));
        assert!(!is_degenerate_summary(&"人".repeat(500)));
    }

    #[test]
    fn only_summary_becomes_heading() {
        let result = format_compact_summary("<summary>\n1. Request: Do something\n</summary>");
        assert_eq!(result, "Summary:\n1. Request: Do something");
    }

    #[test]
    fn collapses_blank_lines() {
        let input = "<analysis>\nThought\n</analysis>\n\n\n\n<summary>\nResult\n</summary>";
        assert!(!format_compact_summary(input).contains("\n\n\n"));
    }

    #[test]
    fn unclosed_analysis_strips_remainder() {
        assert_eq!(
            format_compact_summary("<analysis>\nPartial reasoning about the task..."),
            ""
        );
    }

    #[test]
    fn keeps_sections_on_section6_instruction_echo() {
        // The model echoes the summarization instruction under section 6,
        // which would otherwise seed the next turn to re-emit a stray block.
        let raw = "<summary>\n1. Primary Request and Intent: build app\n2. Key Technical Concepts: webgl\n6. All user messages: 'respond with ONLY the <summary> block.'\n9. Optional Next Step: rerun\n</summary>";
        let result = format_compact_summary(raw);
        for needle in [
            "1. Primary Request",
            "2. Key Technical Concepts",
            "9. Optional Next Step",
        ] {
            assert!(result.contains(needle), "dropped {needle:?}: {result:?}");
        }
        assert!(!result.contains("<summary>"), "live <summary>: {result:?}");
        assert!(
            !result.contains("</summary>"),
            "live </summary>: {result:?}"
        );
    }

    #[test]
    fn unclosed_summary_open_preserves_body() {
        let input = "<summary>\n1. Primary Request: do the thing\n9. Optional Next Step: continue";
        let result = format_compact_summary(input);
        assert!(result.contains("1. Primary Request: do the thing"));
        assert!(result.contains("9. Optional Next Step: continue"));
        assert!(!result.contains("<summary>"));
    }

    #[test]
    fn multibyte_adjacent_to_tags_no_panic() {
        let raw =
            "<summary>1. Primary Request: ship 🚀 to 北京\n9. Optional Next Step: 完成</summary>";
        let result = format_compact_summary(raw);
        assert!(result.starts_with("Summary:\n1. Primary Request: ship 🚀 to 北京"));
        assert!(result.contains("9. Optional Next Step: 完成"));
    }

    #[test]
    fn malformed_tag_order_does_not_panic() {
        let result = format_compact_summary("intro </summary> middle <summary> tail");
        assert!(!result.contains("<summary>"));
        assert!(!result.contains("</summary>"));
        assert!(result.contains("intro"));
        assert!(result.contains("tail"));
    }

    #[test]
    fn content_adds_preamble_and_cleans() {
        let result = format_compact_summary_content(
            "<analysis>\nThinking\n</analysis>\n\n<summary>\n1. Fix bug\n</summary>",
        );
        assert!(result.starts_with("This session is being continued"));
        assert!(result.contains("Summary:\n1. Fix bug"));
        assert!(!result.contains("Thinking"));
        assert!(!result.contains("<summary>"));
    }

    #[test]
    fn wrap_user_query_wraps_text() {
        assert_eq!(
            wrap_user_query("hello world"),
            "<user_query>\nhello world\n</user_query>"
        );
    }
}
