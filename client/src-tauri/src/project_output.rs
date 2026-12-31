//! Bounded public output for explicitly shared project executions only.
use echo_agent_memory::text_utils::PublicText;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

const MAX_OUTPUT_UNITS: usize = 12_000;
const MAX_RUNS: usize = 128;

// The service validates JavaScript String.length. Keep the conclusion and
// never split a surrogate pair at the start of the retained suffix.
pub(crate) fn summary_tail(text: &str) -> &str {
    if text.len() <= MAX_OUTPUT_UNITS {
        return text;
    }
    let mut left = MAX_OUTPUT_UNITS;
    for (offset, ch) in text.char_indices().rev() {
        let Some(next) = left.checked_sub(ch.len_utf16()) else {
            return &text[offset + ch.len_utf8()..];
        };
        left = next;
    }
    text
}

#[derive(Default)]
struct Capture {
    filter: PublicText,
    text: String,
    events: VecDeque<String>,
}

impl Capture {
    fn append(&mut self, text: &str) {
        self.text.push_str(text);
        let removed = self.text.len() - summary_tail(&self.text).len();
        if removed > 0 {
            self.text.drain(..removed);
        }
    }
}

#[derive(Default)]
struct Outputs {
    runs: HashMap<(String, String), Capture>,
    order: VecDeque<(String, String)>,
}

impl Outputs {
    fn start(&mut self, session: &str, run: &str) {
        let key = (session.to_owned(), run.to_owned());
        if self.runs.contains_key(&key) {
            return;
        }
        while self.order.len() >= MAX_RUNS {
            if let Some(oldest) = self.order.pop_front() {
                self.runs.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.runs.insert(key, Capture::default());
    }

    fn observe(&mut self, session: &str, update: &Value, meta: Option<&Value>) {
        if update.get("sessionUpdate").and_then(Value::as_str) != Some("agent_message_chunk")
            || meta
                .and_then(|m| m.get(echo_agent_runtime::session::PRIVATE_MEMORY_LOOKUP_META))
                .and_then(Value::as_bool)
                == Some(true)
            || meta
                .and_then(|m| m.get("isReplay").or_else(|| m.get("replay")))
                .and_then(Value::as_bool)
                == Some(true)
        {
            return;
        }
        let Some(text) = update.pointer("/content/text").and_then(Value::as_str) else {
            return;
        };
        let Some(prompt) = meta
            .and_then(|m| m.get("promptId").or_else(|| m.get("prompt_id")))
            .or_else(|| update.get("promptId").or_else(|| update.get("prompt_id")))
            .and_then(Value::as_str)
        else {
            return;
        };
        // Publication requires the prompt that was explicitly bound to the run.
        let Some(capture) = self.runs.get_mut(&(session.to_owned(), prompt.to_owned())) else {
            return;
        };
        if let Some(event) = meta.and_then(|m| m.get("eventId")).and_then(Value::as_str) {
            if capture.events.iter().any(|id| id == event) {
                return;
            }
            capture.events.push_back(event.to_owned());
            if capture.events.len() > 256 {
                capture.events.pop_front();
            }
        }
        let public = capture.filter.push(text);
        capture.append(&public);
    }

    fn finish(&mut self, session: &str, run: &str) -> Option<String> {
        let key = (session.to_owned(), run.to_owned());
        self.order.retain(|entry| entry != &key);
        let mut capture = self.runs.remove(&key)?;
        let tail = capture.filter.finish();
        capture.append(&tail);
        let text = capture.text.trim().to_owned();
        (!text.is_empty()).then_some(text)
    }
}

static OUTPUTS: OnceLock<Mutex<Outputs>> = OnceLock::new();
pub(crate) fn start(session: &str, run: &str) {
    OUTPUTS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .start(session, run);
}
pub(crate) fn observe(session: &str, update: &Value, meta: Option<&Value>) {
    if let Some(outputs) = OUTPUTS.get() {
        outputs.lock().unwrap().observe(session, update, meta);
    }
}
pub(crate) fn active(session: &str, run: &str) -> bool {
    OUTPUTS.get().is_some_and(|outputs| {
        outputs
            .lock()
            .unwrap()
            .runs
            .contains_key(&(session.to_owned(), run.to_owned()))
    })
}

pub(crate) fn finish(session: &str, run: &str) -> Option<String> {
    OUTPUTS.get()?.lock().unwrap().finish(session, run)
}

/// Reconstruct from the *start* of the transcript. A tail slice could begin
/// inside a hidden reasoning block. If completeness is unknown, publish no text.
pub(crate) fn recover(directory: &std::path::Path, session: &str, run: &str) -> Option<String> {
    use std::io::{BufRead, BufReader, Read};
    let file =
        crate::shell_fs::open_regular_file_no_follow(&directory.join("updates.jsonl")).ok()?;
    let length = file.metadata().ok()?.len();
    if length > 64 * 1024 * 1024 {
        return None;
    }
    let mut reader = BufReader::new(file.take(length));
    let mut output = Outputs::default();
    output.start(session, run);
    let mut line = Vec::new();
    loop {
        line.clear();
        (&mut reader)
            .take(2 * 1024 * 1024)
            .read_until(b'\n', &mut line)
            .ok()?;
        if line.last() != Some(&b'\n') {
            return None;
        }
        let row: Value = serde_json::from_slice(&line).ok()?;
        let params = &row["params"];
        if params["sessionId"] != session {
            continue;
        }
        let update = &params["update"];
        if update["sessionUpdate"] == "turn_completed"
            && crate::harness::bridge::parse_live_durable_completion(session, params, update)
                .is_some_and(|event| event.prompt_id == run)
        {
            return output.finish(session, run);
        }
        output.observe(session, update, params.get("_meta"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn chunk(text: &str) -> Value {
        json!({"sessionUpdate":"agent_message_chunk","content":{"text":text}})
    }

    #[test]
    fn project_output_recovery_requires_matching_completion_and_filtered_public_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("updates.jsonl");
        let row = |session: &str, meta: Value, update: Value| {
            format!(
                "{}\n",
                json!({"params":{"sessionId":session, "_meta":meta, "update":update}})
            )
        };
        let mut data = row("s", json!({"promptId":"r"}), chunk("<thi"));
        data += &row("s", json!({"promptId":"r"}), chunk("nk>内部</think>结论"));
        data += &row(
            "s",
            json!({"promptId":"r","privateMemoryLookup":true}),
            chunk("私有"),
        );
        data += &row("s", json!({"promptId":"other"}), chunk("其他"));
        data += &row("s", json!({"promptId":"r","isReplay":true}), chunk("回放"));
        let complete =
            json!({"sessionUpdate":"turn_completed","prompt_id":"r","stop_reason":"end_turn"});
        data += &row("other", json!({}), complete.clone());
        std::fs::write(&path, &data).unwrap();
        assert!(recover(dir.path(), "s", "r").is_none());
        data += &row("s", json!({}), complete);
        std::fs::write(&path, &data).unwrap();
        assert_eq!(recover(dir.path(), "s", "r").as_deref(), Some("结论"));
        std::fs::write(&path, format!("invalid\n{data}")).unwrap();
        assert!(recover(dir.path(), "s", "r").is_none());
    }

    #[test]
    fn project_output_filters_hidden_text_replays_and_duplicate_events() {
        let mut output = Outputs::default();
        output.start("session", "run");
        output.observe(
            "session",
            &chunk("<thi"),
            Some(&json!({"promptId":"run","eventId":"1"})),
        );
        output.observe(
            "session",
            &chunk("nk>private</think>公开结论"),
            Some(&json!({"promptId":"run","eventId":"2"})),
        );
        output.observe(
            "session",
            &chunk("duplicate"),
            Some(&json!({"promptId":"run","eventId":"2"})),
        );
        output.observe(
            "session",
            &chunk("私人查询结果"),
            Some(&json!({"promptId":"run","privateMemoryLookup":true})),
        );
        output.observe(
            "session",
            &chunk("replay"),
            Some(&json!({"promptId":"run","isReplay":true})),
        );
        output.observe(
            "session",
            &json!({"sessionUpdate":"agent_thought_chunk","content":{"text":"secret"}}),
            None,
        );
        assert_eq!(output.finish("session", "run").as_deref(), Some("公开结论"));
        assert!(output.finish("session", "run").is_none());
    }

    #[test]
    fn project_output_fences_overlapping_prompts_and_unbound_sessions() {
        let mut output = Outputs::default();
        output.start("session", "old");
        output.observe("session", &chunk("unbound with one active run"), None);
        output.start("session", "new");
        output.observe("session", &chunk("ambiguous"), None);
        output.observe("private", &chunk("private chat"), None);
        output.observe(
            "session",
            &chunk("old result"),
            Some(&json!({"promptId":"old"})),
        );
        output.observe(
            "session",
            &chunk("new result"),
            Some(&json!({"promptId":"new"})),
        );
        assert_eq!(
            output.finish("session", "old").as_deref(),
            Some("old result")
        );
        assert_eq!(
            output.finish("session", "new").as_deref(),
            Some("new result")
        );
        assert!(output.runs.is_empty());
    }

    #[test]
    fn project_output_keeps_bounded_unicode_tail() {
        let mut output = Outputs::default();
        output.start("session", "run");
        let meta = json!({"promptId":"run"});
        output.observe("session", &chunk(&"中".repeat(20_000)), Some(&meta));
        output.observe("session", &chunk("最终结果"), Some(&meta));
        let text = output.finish("session", "run").unwrap();
        assert_eq!(text.encode_utf16().count(), MAX_OUTPUT_UNITS);
        assert!(text.ends_with("最终结果"));
        for i in 0..MAX_RUNS + 10 {
            output.start("s", &i.to_string());
        }
        assert_eq!(output.runs.len(), MAX_RUNS);
    }

    #[test]
    fn public_output_and_recovery_share_utf16_limits() {
        let dir = tempfile::tempdir().unwrap();
        for (input, expected) in [
            ("中".repeat(12_000), "中".repeat(12_000)),
            ("中".repeat(11_998) + "📌", "中".repeat(11_998) + "📌"),
            ("中".repeat(11_999) + "📌", "中".repeat(11_998) + "📌"),
            (format!("📌{}", "中".repeat(11_999)), "中".repeat(11_999)),
            ("📌".repeat(12_000), "📌".repeat(6_000)),
        ] {
            let meta = json!({"promptId":"run"});
            let update = chunk(&input);
            let mut live = Outputs::default();
            live.start("session", "run");
            live.observe("session", &update, Some(&meta));
            assert_eq!(live.finish("session", "run").unwrap(), expected);
            let transcript = format!(
                "{}\n{}\n",
                json!({"params":{"sessionId":"session","_meta":meta,"update":update}}),
                json!({"params":{"sessionId":"session","update":{"sessionUpdate":"turn_completed",
                    "prompt_id":"run","stop_reason":"end_turn"}}})
            );
            std::fs::write(dir.path().join("updates.jsonl"), transcript).unwrap();
            assert_eq!(recover(dir.path(), "session", "run").unwrap(), expected);
        }
    }
}
