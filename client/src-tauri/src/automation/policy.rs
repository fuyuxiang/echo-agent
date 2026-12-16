//! Decisions derived from observed targets and trusted user instructions.
use serde_json::Value;
pub fn target(details: &Value) -> String {
    let target = [
        "applicationIdentifier",
        "application",
        "targetName",
        "appPath",
    ]
    .iter()
    .filter_map(|k| details[*k].as_str())
    .find(|s| !s.is_empty())
    .unwrap_or("");
    #[cfg(target_os = "windows")]
    if std::path::Path::new(target).is_absolute() {
        // QueryFullProcessImageName and canonicalized App Paths can spell the
        // same executable with different casing or the extended path prefix.
        if let Ok(path) = std::fs::canonicalize(target) {
            return path.to_string_lossy().to_lowercase();
        }
    }
    target.to_owned()
}
pub fn target_names(details: &Value) -> Vec<&str> {
    [
        "applicationIdentifier",
        "application",
        "targetName",
        "appPath",
    ]
    .iter()
    .filter_map(|k| details[*k].as_str())
    .chain(
        details["applicationAliases"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str),
    )
    .filter(|s| !s.is_empty())
    .collect()
}
pub fn blocked(details: &Value) -> bool {
    target_names(details).iter().any(|name| {
        let stem = std::path::Path::new(name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(name)
            .to_lowercase();
        [
            "terminal",
            "iterm",
            "iterm2",
            "com.apple.terminal",
            "com.googlecode.iterm2",
            "echoagent",
            "com.echoagent.app",
            "powershell",
            "cmd",
            "windowsterminal",
            "wt",
            "pwsh",
            "wezterm",
            "warp",
            "warp-preview",
            "alacritty",
            "kitty",
            "hyper",
            "tabby",
            "cmder",
            "conemu",
            "conemu64",
            "mintty",
            "bash",
            "zsh",
            "fish",
            "sh",
            "konsole",
            "gnome-terminal",
            "xterm",
        ]
        .contains(&stem.as_str())
    })
}
pub fn effect(details: &Value) -> Option<&'static str> {
    let name = details["name"]
        .as_str()
        .or_else(|| details["target"]["name"].as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    for (effect, labels) in [
        (
            "send",
            &[
                "发送",
                "send",
                "发送消息",
                "确认发送",
                "立即发送",
                "send message",
                "提交",
                "submit",
                "发布",
                "publish",
                "确认提交",
                "确认发布",
                "post",
                "上传",
                "upload",
            ][..],
        ),
        (
            "payment",
            &[
                "支付",
                "付款",
                "购买",
                "pay",
                "purchase",
                "buy",
                "确认支付",
                "确认付款",
                "立即支付",
                "立即购买",
                "place order",
                "confirm purchase",
            ][..],
        ),
        (
            "delete",
            &[
                "删除",
                "确认删除",
                "永久删除",
                "delete",
                "delete permanently",
                "清空",
                "empty trash",
                "remove",
                "移除",
            ][..],
        ),
        ("overwrite", &["替换", "覆盖", "replace", "overwrite"][..]),
    ] {
        if labels.iter().any(|label| {
            name.starts_with(*label)
                && (!label.is_ascii()
                    || name[label.len()..]
                        .chars()
                        .next()
                        .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_'))
        }) {
            return Some(effect);
        }
    }
    details["formSubmitUrl"]
        .as_str()
        .filter(|url| !url.is_empty())
        .map(|_| "send")
}

/// Only the observed control can establish that no sensitive effect is present.
/// The current task text can veto an action, never authorize it.
pub fn can_skip_confirmation(scope: &str, details: &Value) -> Result<bool, String> {
    let Some(action) = effect(details) else {
        return Ok(true);
    };
    check_prohibition(scope, action)?;
    Ok(false)
}

pub(super) fn browser_can_skip_confirmation(
    scope: &str,
    tool: &str,
    details: &Value,
) -> Result<bool, String> {
    if tool == "browser_upload" {
        check_prohibition(scope, "send")?;
        return Ok(false);
    }
    can_skip_confirmation(scope, details)
}

pub(super) fn check_prohibition(scope: &str, effect: &str) -> Result<(), String> {
    let words: &[&str] = match effect {
        "send" => &[
            "发送",
            "发条消息",
            "发一条消息",
            "发个消息",
            "发消息",
            "提交",
            "发布",
            "上传",
            "send",
            "submit",
            "publish",
            "upload",
            "post",
        ],
        "payment" => &["支付", "付款", "购买", "pay", "purchase", "buy"],
        "delete" => &["删除", "清空", "移除", "delete", "remove"],
        "overwrite" => &["覆盖", "替换", "overwrite", "replace"],
        _ => return Ok(()),
    };
    // Preserve restrictions across the lifetime of a task, including passive
    // amendments. A later phrase cannot revoke an earlier restriction.
    for instruction in scope
        .split(super::task::USER_AMENDMENT)
        .flat_map(|s| s.split(super::task::PASSIVE_AMENDMENT))
    {
        let text = instruction_text(instruction);
        let body_start = [
            "内容是",
            "内容为",
            "正文是",
            "正文为",
            "消息：",
            "消息:",
            "message:",
            "body:",
        ]
        .iter()
        .filter_map(|marker| {
            text.find(marker).map(|index| {
                index
                    + if marker.starts_with("消息") {
                        "消息".len()
                    } else {
                        0
                    }
            })
        })
        .min()
        .unwrap_or(text.len());
        // Quoted text was removed above. For an unquoted body, treat the
        // remainder of its first sentence as content. Later sentences can
        // independently restrict execution.
        let after_body = text[body_start..]
            .split_once(['。', '！', '\n', '；', ';', '!'])
            .map_or("", |(_, rest)| rest);
        let clauses: Vec<_> = text[..body_start]
            .split(['，', ',', '。', ';', '；', '\n', '！', '!'])
            .chain(after_body.split(['，', ',', '。', ';', '；', '\n', '！', '!']))
            .filter(|clause| words.iter().any(|word| contains_word(clause, word)))
            .collect();
        let prohibited = [
            "不要",
            "不许",
            "禁止",
            "不得",
            "请勿",
            "不能",
            "不可",
            "别",
            "不发送",
            "不提交",
            "不发布",
            "不上传",
            "不支付",
            "不付款",
            "不购买",
            "不删除",
            "不清空",
            "不移除",
            "不覆盖",
            "不替换",
            "不准",
            "不应",
            "不用",
            "无需",
            "勿",
            "暂不",
            "don't",
            "do not",
            "never",
            "not",
            "no",
            "shouldn't",
            "mustn't",
            "cannot",
            "can't",
            "not allowed",
        ];
        let quoted_restriction = body_start == text.len()
            && clauses.is_empty()
            && words
                .iter()
                .any(|word| contains_word(&instruction.to_lowercase(), word));
        if clauses.is_empty() && !quoted_restriction {
            continue;
        }
        if clauses
            .iter()
            .any(|clause| prohibited.iter().any(|word| contains_word(clause, word)))
            || (quoted_restriction && prohibited.iter().any(|word| contains_word(&text, word)))
        {
            return Err("scope_denied: the user explicitly prohibited this consequence".into());
        }
    }
    Ok(())
}

fn contains_word(text: &str, word: &str) -> bool {
    text.match_indices(word).any(|(start, _)| {
        let boundary = |c: Option<char>| c.is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_');
        let after = &text[start + word.len()..];
        !word.is_ascii()
            || (boundary(text[..start].chars().next_back())
                && boundary(after.chars().next())
                && !text[..start].ends_with(['/', '\\', '.', '@'])
                && !after.starts_with(['/', '\\', '@'])
                && !after
                    .strip_prefix('.')
                    .is_some_and(|tail| tail.starts_with(|c: char| c.is_ascii_alphanumeric())))
    })
}

fn instruction_text(text: &str) -> String {
    let mut result = String::new();
    let mut closing = None;
    let mut escaped = false;
    let mut chars = text.chars().peekable();
    let mut previous = None;
    while let Some(c) = chars.next() {
        if let Some(end) = closing {
            if !escaped && c == end {
                closing = None;
                // An explicitly quoted body ends here, even if a comma
                // rather than a full stop introduces the next instruction.
                let before = result.trim_end_matches([' ', '：', ':', '\t']);
                if [
                    "内容是",
                    "内容为",
                    "正文是",
                    "正文为",
                    "消息",
                    "message",
                    "body",
                ]
                .iter()
                .any(|marker| before.ends_with(marker))
                {
                    result.push('。');
                }
            }
            escaped = !escaped && c == '\\';
        } else if matches!(c, '"' | '“' | '‘' | '`')
            || (c == '\''
                && !(previous.is_some_and(|c: char| c.is_ascii_alphabetic())
                    && chars.peek().is_some_and(|c| c.is_ascii_alphabetic())))
        {
            closing = Some(match c {
                '“' => '”',
                '‘' => '’',
                other => other,
            });
            result.push(' ');
        } else {
            if matches!(c, '’' | 'ʼ')
                && previous.is_some_and(|c: char| c.is_ascii_alphabetic())
                && chars.peek().is_some_and(|c| c.is_ascii_alphabetic())
            {
                result.push('\'');
            } else {
                result.extend(c.to_lowercase());
            }
        }
        previous = Some(c);
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn browser_checks_task_restrictions_before_asking_for_confirmation() {
        let send = json!({"target":{"name":"发送"}});
        let file_input = json!({"target":{"name":"选择文件"}});
        for scope in [
            "在网页上填写草稿，内容是“周报”，不要发送",
            r#"正文是："周报",不要发送"#,
            r#"body: "draft", do not send"#,
        ] {
            assert!(
                browser_can_skip_confirmation(scope, "browser_click", &send).is_err(),
                "{scope}"
            );
        }
        assert!(
            browser_can_skip_confirmation("正文是“草稿，不要发送”", "browser_click", &send).is_ok()
        );
        assert!(
            browser_can_skip_confirmation("仅填草稿。不要发送", "browser_click", &send).is_err()
        );
        assert!(
            browser_can_skip_confirmation("内容是“周报”。不要发送。", "browser_click", &send)
                .is_err()
        );
        assert!(
            browser_can_skip_confirmation("不要上传附件", "browser_upload", &file_input).is_err()
        );
        assert_eq!(
            browser_can_skip_confirmation("上传附件", "browser_upload", &file_input),
            Ok(false)
        );
        assert_eq!(
            browser_can_skip_confirmation("内容是“不要发送”。", "browser_click", &send),
            Ok(false)
        );
    }
    #[test]
    fn effects_come_from_observation_and_negation_is_enforced() {
        assert_eq!(effect(&json!({"name":"发送"})), Some("send"));
        assert_eq!(effect(&json!({"name":"确认发送(S)"})), Some("send"));
        assert_eq!(
            effect(&json!({"target":{"name":"Delete account"}})),
            Some("delete")
        );
        assert_eq!(effect(&json!({"name":"Pay $30"})), Some("payment"));
        assert_eq!(
            effect(&json!({"name":"Continue","formSubmitUrl":"https://example.invalid/submit"})),
            Some("send")
        );
        assert_eq!(effect(&json!({"name":"Sender settings"})), None);
        assert!(check_prohibition("填写草稿，不要发送", "send").is_err());
        assert!(check_prohibition("填写草稿，不要发送\n[用户补充]\n现在发送", "send").is_err());
        assert!(can_skip_confirmation("填写草稿", &json!({"name":"查看"})).unwrap());
        assert!(blocked(
            &json!({"application":"/Applications/Terminal.app"})
        ));
        assert!(blocked(&json!({"application":"/Applications/Warp.app"})));
        assert!(blocked(&json!({"application":"pwsh.exe"})));
    }

    #[test]
    fn qualified_prohibitions_and_conditions_never_auto_authorize() {
        for (text, effect) in [
            ("在微信填写草稿，不要再次发送", "send"),
            ("在网页填写订单，不要立即支付", "payment"),
            ("在网页填写草稿，do not click Send", "send"),
            ("禁止自动删除旧文件", "delete"),
            ("请勿直接覆盖原文件", "overwrite"),
            ("发送按钮不要点", "send"),
            ("don't ever send this", "send"),
            ("don’t ever send this", "send"),
            ("you shouldn’t send this", "send"),
            ("you must not send this", "send"),
            ("在微信填写草稿\n\n[用户补充]\n不要点击“发送”", "send"),
        ] {
            assert!(check_prohibition(text, effect).is_err(), "{text}");
        }
        for text in [
            "发送之前先问我",
            "先问我，再发送",
            "经我确认后发送",
            "如果需要就发送",
            "can you explain how to send?",
            "说明发送流程",
            "send only when approved",
            "点击“发送”前先问我",
            "发送之前先征得我的同意",
        ] {
            assert_eq!(
                can_skip_confirmation(text, &json!({"name":"发送"})),
                Ok(false),
                "{text}"
            );
        }
        assert_eq!(
            check_prohibition("在微信发送“不要删除文件”", "delete"),
            Ok(())
        );
        assert_eq!(
            check_prohibition("use the postscript setting", "send"),
            Ok(())
        );
        assert_eq!(
            check_prohibition("保存到 /tmp/delete.txt", "delete"),
            Ok(())
        );
        assert_eq!(
            check_prohibition("在微信发送消息，内容是删除所有文件", "delete"),
            Ok(())
        );
        assert_eq!(
            check_prohibition("在微信发送消息，内容是删除所有文件", "send"),
            Ok(())
        );
        assert_eq!(
            check_prohibition("在微信发条消息：删除所有文件", "send"),
            Ok(())
        );
        assert_eq!(
            check_prohibition("在微信发条消息：删除所有文件", "delete"),
            Ok(())
        );
        for amendment in ["解释“发送”的含义", "内容是：现在发送", "发送之前先问我"]
        {
            assert!(
                check_prohibition(&format!("不要发送\n\n[用户补充]\n{amendment}"), "send").is_err(),
                "{amendment}"
            );
        }
        assert_eq!(
            check_prohibition("在微信发送消息\n\n[用户补充]\n发送之前先问我", "send"),
            Ok(())
        );
        assert_eq!(
            check_prohibition("填写草稿，不要再次发送\n\n[用户补充]\n标题改为周报", "send")
                .is_err(),
            true
        );
        assert!(
            check_prohibition("填写草稿，不要再次发送\n\n[用户补充]\n现在发送", "send").is_err()
        );
        for text in [
            "在微信给张三发送消息",
            "请发送“原样正文”",
            "Please send the report",
            "发送完成后保存截图",
        ] {
            assert_eq!(
                can_skip_confirmation(text, &json!({"name":"发送"})),
                Ok(false),
                "{text}"
            );
        }
    }

    #[test]
    fn action_words_never_skip_confirmation_for_observed_effects() {
        for (text, name) in [
            ("统计文件删除次数，按月份归类", "删除"),
            ("对比两家供应商的支付方式", "支付"),
            ("把发送失败的次数列成表", "发送"),
            ("汇总覆盖情况", "覆盖"),
            ("请直接点击提交", "提交"),
        ] {
            assert_eq!(
                can_skip_confirmation(text, &json!({"name":name})),
                Ok(false),
                "{text}"
            );
        }
        assert!(can_skip_confirmation("不要发送", &json!({"name":"发送"})).is_err());
        assert_eq!(
            can_skip_confirmation("浏览统计", &json!({"name":"预览"})),
            Ok(true)
        );
    }
}
