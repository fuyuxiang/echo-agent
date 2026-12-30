// Only the sender's separate field may become an outbound web query.
pub(crate) fn keyword<'a>(value: &'a str, project: &str) -> Result<&'a str, String> {
    let query = value.trim();
    let compact = query.to_lowercase().replace(' ', "");
    let name = project.trim().to_lowercase().replace(' ', "");
    if !(2..=100).contains(&query.chars().count())
        || !query
            .chars()
            .all(|ch| ch.is_alphanumeric() || " .+#-".contains(ch))
        || !query.chars().any(char::is_alphabetic)
        || (!name.is_empty() && compact.contains(&name))
        || compact
            .split(|c: char| !c.is_numeric())
            .any(|n| n.chars().count() > 4)
        || compact
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|term| term.len() >= 32)
        || [
            "客户", "内部", "保密", "密码", "密钥", "secret", "token", "password", "apikey",
        ]
        .iter()
        .any(|word| compact.contains(word))
    {
        return Err("请单独填写可公开的搜索词，移除项目名、客户信息和内部编号".into());
    }
    Ok(query)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_queries_require_explicit_words_and_exclude_project_data() {
        assert_eq!(
            keyword("TypeScript 5.8 编译器", "123").unwrap(),
            "TypeScript 5.8 编译器"
        );
        for invalid in [
            "123 上线",
            "内部编号",
            "客户北风",
            "秘密 50123",
            "x@y.com",
            "https://private",
            "",
            "secret AGENT",
            "测试\n新行",
        ] {
            assert!(keyword(invalid, "123").is_err(), "{invalid}");
        }
    }
}
