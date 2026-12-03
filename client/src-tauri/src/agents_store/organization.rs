use std::collections::HashMap;
use std::path::Path;

use echo_agent_core::config::{McpInheritance, McpServerRef, PermissionMode, PromptMode};
use echo_agent_core::AgentDefinition;
use serde::{Deserialize, Serialize};
use serde_yaml::Mapping;
use sha2::{Digest, Sha256};

use super::{
    agents_get, definition_yaml, remember_local_agents, save_agent_at, scan_dir_all,
    slug_for_agent, user_agents_dir, AgentEntry, MAX_AGENT_NAME_CHARS,
};

const SOURCE_FIELD: &str = "echoOrganizationExpert";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortableCapabilities {
    tools: Vec<String>,
    disallowed_tools: Vec<String>,
    discover_skills: bool,
    inherit_skills: bool,
    mcp_servers: Vec<String>,
    mcp_inheritance: McpInheritance,
    agents_md: bool,
    inject_default_tools: bool,
    prompt_mode: PromptMode,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct OrganizationExpertContent {
    pub name: String,
    description: String,
    prompt: String,
    skills: Vec<String>,
    capabilities: PortableCapabilities,
}

impl OrganizationExpertContent {
    fn from_local(raw: &str) -> Result<Self, String> {
        let definition =
            AgentDefinition::parse(raw).map_err(|error| format!("专家配置无效：{error}"))?;
        let yaml = definition_yaml(raw)?;
        let unsupported = ["toolConfig", "userMessageTemplate", "toolOverrides"]
            .into_iter()
            .find(|field| yaml.contains_key(*field));
        if let Some(field) = unsupported {
            return Err(format!(
                "此专家使用了组织共享不支持的配置项 {field}，请先调整本机定义。"
            ));
        }
        if definition.capability_mode.is_some()
            || definition.permission_mode != PermissionMode::Default
            || definition.hooks.is_some()
            || definition.memory.is_some()
            || definition.initial_prompt.is_some()
            || definition.completion_requirement.is_some()
            || definition.isolation.is_some()
            || definition.max_turns.is_some()
            || definition.effort.is_some()
            || definition.background.is_some()
        {
            return Err("此专家包含无法共享的权限、执行或记忆设置，请先调整本机定义。".into());
        }
        let mcp_servers = definition
            .mcp_servers
            .into_iter()
            .map(|server| match server {
                McpServerRef::Named(name) => Ok(name),
                McpServerRef::Inline { .. } => {
                    Err("此专家包含内联连接器配置，请改用连接器名称引用后再发布。".to_string())
                }
            })
            .collect::<Result<Vec<_>, _>>()?;
        let content = Self {
            name: definition.name.trim().into(),
            description: definition.description,
            prompt: definition.prompt_body.ok_or("请为专家填写指令后再发布。")?,
            skills: definition.skills,
            capabilities: PortableCapabilities {
                tools: definition.tools,
                disallowed_tools: definition.disallowed_tools,
                discover_skills: definition.discover_skills,
                inherit_skills: definition.inherit_skills,
                mcp_servers,
                mcp_inheritance: definition.mcp_inheritance,
                agents_md: definition.agents_md,
                inject_default_tools: definition.inject_default_tools,
                prompt_mode: definition.prompt_mode,
            },
        };
        content.validate()?;
        Ok(content)
    }

    fn validate(&self) -> Result<(), String> {
        if self.name.trim().is_empty()
            || self.name.encode_utf16().count() > MAX_AGENT_NAME_CHARS
            || self.name.chars().any(char::is_control)
            || self.description.encode_utf16().count() > 4096
            || self.description.contains('\0')
            || self.prompt.trim().is_empty()
            || self.prompt.encode_utf16().count() > 64 * 1024
            || self.prompt.contains('\0')
        {
            return Err("专家名称、描述或指令为空、过长或包含不支持的字符。".into());
        }
        for references in [
            &self.skills,
            &self.capabilities.tools,
            &self.capabilities.disallowed_tools,
            &self.capabilities.mcp_servers,
        ] {
            validate_references(references)?;
        }
        if let McpInheritance::Named(references) | McpInheritance::Except(references) =
            &self.capabilities.mcp_inheritance
        {
            validate_references(references)?;
        }
        Ok(())
    }

    fn local_yaml(&self, name: &str) -> Result<Mapping, String> {
        // JSON's mapping representation is also the Runtime YAML representation
        // for name-based connector filters.
        let portable = serde_json::to_value(&self.capabilities).map_err(|e| e.to_string())?;
        let mut yaml: Mapping =
            serde_yaml::from_value(serde_yaml::to_value(portable).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        yaml.insert("name".into(), name.into());
        yaml.insert("description".into(), self.description.as_str().into());
        yaml.insert(
            "skills".into(),
            serde_yaml::to_value(&self.skills).map_err(|error| error.to_string())?,
        );
        yaml.insert("strictTools".into(), true.into());
        Ok(yaml)
    }
}

fn validate_references(references: &[String]) -> Result<(), String> {
    if references.len() > 64
        || references.iter().any(|value| {
            value.trim().is_empty()
                || value.trim() != value
                || value.encode_utf16().count() > 256
                || value.chars().any(char::is_control)
        })
    {
        return Err("专家的 Skill、工具或连接器引用无效或过多。".into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrganizationExpertPreview {
    #[serde(flatten)]
    pub content: OrganizationExpertContent,
    pub fingerprint: String,
}

pub(crate) fn organization_expert_preview(
    path: String,
) -> Result<OrganizationExpertPreview, String> {
    let raw = agents_get(path)?;
    let content = OrganizationExpertContent::from_local(&raw)?;
    let encoded = serde_json::to_vec(&content).map_err(|error| error.to_string())?;
    Ok(OrganizationExpertPreview {
        content,
        fingerprint: format!("{:x}", Sha256::digest(encoded)),
    })
}

#[derive(Deserialize, Serialize)]
struct Source {
    identity: String,
    revision: u64,
    digest: String,
}

struct Copy {
    entry: AgentEntry,
    source: Source,
    edited: bool,
}

pub(crate) struct OrganizationExpertInventory {
    copies: HashMap<String, Vec<Copy>>,
    names: Vec<String>,
}

impl OrganizationExpertInventory {
    pub(crate) fn load() -> Result<Self, String> {
        Self::at(&user_agents_dir())
    }

    fn at(root: &Path) -> Result<Self, String> {
        let mut inventory = Self {
            copies: HashMap::new(),
            names: Vec::new(),
        };
        for entry in scan_dir_all(root, "user")? {
            inventory.names.push(entry.name.clone());
            if let Some((source, edited)) = local_source(&entry.raw) {
                inventory
                    .copies
                    .entry(source.identity.clone())
                    .or_default()
                    .push(Copy {
                        entry,
                        source,
                        edited,
                    });
            }
        }
        Ok(inventory)
    }

    fn clean_copy(&self, identity: &str) -> Option<&Copy> {
        self.copies
            .get(identity)?
            .iter()
            .filter(|copy| !copy.edited)
            .max_by_key(|copy| copy.source.revision)
    }

    pub(crate) fn status(&self, server: &str, id: &str, revision: u64) -> &'static str {
        let identity = source_identity(server, id);
        match self.clean_copy(&identity) {
            Some(copy) if copy.source.revision == revision => "installed",
            Some(_) => "updateAvailable",
            None if self.copies.contains_key(&identity) => "edited",
            None => "available",
        }
    }

    fn name_available(&self, name: &str) -> bool {
        let lower = name.to_lowercase();
        let slug = slug_for_agent(name).to_lowercase();
        !self.names.iter().any(|existing| {
            existing.to_lowercase() == lower || slug_for_agent(existing).to_lowercase() == slug
        })
    }
}

fn source_identity(server: &str, id: &str) -> String {
    format!("{:x}", Sha256::digest(format!("{server}\0{id}").as_bytes()))
}

fn local_source(raw: &str) -> Option<(Source, bool)> {
    if !raw.contains(SOURCE_FIELD) {
        return None;
    }
    let mut mapping = definition_yaml(raw).ok()?;
    let source: Source = serde_yaml::from_value(mapping.remove(SOURCE_FIELD)?).ok()?;
    let definition = AgentDefinition::parse(raw).ok()?;
    let prompt = definition.prompt_body.unwrap_or_default();
    let digest = definition_digest(&mapping, &prompt).ok()?;
    mapping.insert(SOURCE_FIELD.into(), serde_yaml::to_value(&source).ok()?);
    let edited = source.digest != digest || render_definition(&mapping, &prompt).ok()? != raw;
    Some((source, edited))
}

fn render_definition(yaml: &Mapping, prompt: &str) -> Result<String, String> {
    let yaml = serde_yaml::to_string(yaml).map_err(|error| error.to_string())?;
    Ok(format!("---\n{yaml}---\n\n{prompt}\n"))
}

fn definition_digest(yaml: &Mapping, prompt: &str) -> Result<String, String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(render_definition(yaml, prompt)?.as_bytes())
    ))
}

pub(crate) fn install_organization_expert(
    content: OrganizationExpertContent,
    server: &str,
    id: &str,
    revision: u64,
    save_copy: bool,
) -> Result<AgentEntry, String> {
    install_at(
        &user_agents_dir(),
        content,
        &source_identity(server, id),
        revision,
        save_copy,
    )
}

fn install_at(
    root: &Path,
    content: OrganizationExpertContent,
    identity: &str,
    revision: u64,
    save_copy: bool,
) -> Result<AgentEntry, String> {
    content.validate()?;
    let inventory = OrganizationExpertInventory::at(root)?;
    let previous = inventory.clean_copy(identity);
    if let Some(copy) = previous {
        if copy.source.revision == revision {
            let expected =
                definition_digest(&content.local_yaml(&copy.entry.name)?, &content.prompt)?;
            if copy.source.digest != expected {
                return Err("组织返回的同版本专家内容不一致，请联系组织管理员。".into());
            }
            remember_local_agents(std::slice::from_ref(&copy.entry))?;
            return Ok(copy.entry.clone());
        }
        if copy.source.revision > revision {
            return Err("本机已有更新版本，请刷新组织专家后重试。".into());
        }
    } else if inventory.copies.contains_key(identity) && !save_copy {
        return Err("本机副本已编辑，请刷新详情后选择另存一份。".into());
    }

    let name = if let Some(copy) = previous {
        copy.entry.name.clone()
    } else if inventory.name_available(&content.name) {
        content.name.clone()
    } else {
        let short_name: String = content.name.chars().take(224).collect();
        let base = format!("组织 {} · {short_name}", &identity[..10]);
        if inventory.name_available(&base) {
            base
        } else {
            (2..=super::MAX_AGENT_FILES + 1)
                .map(|index| format!("组织 {}-{index} · {short_name}", &identity[..10]))
                .find(|name| inventory.name_available(name))
                .ok_or("无法为组织专家找到可用的本机名称。")?
        }
    };
    let mut yaml = content.local_yaml(&name)?;
    let source = Source {
        identity: identity.into(),
        revision,
        digest: definition_digest(&yaml, &content.prompt)?,
    };
    yaml.insert(
        SOURCE_FIELD.into(),
        serde_yaml::to_value(source).map_err(|e| e.to_string())?,
    );
    let raw = render_definition(&yaml, &content.prompt)?;
    save_agent_at(
        root,
        &name,
        raw,
        previous.map(|copy| (Path::new(&copy.entry.path), copy.entry.raw.as_str())),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local_definition(prompt: &str) -> String {
        format!("---\r\nname: 组织评审样例\r\ndescription: 共享配置\r\ntools: [read_file]\r\ndisallowedTools: [shell]\r\nmcpInheritance: {{ named: [reports] }}\r\ndiscoverSkills: false\r\n---  \r\n{prompt}\r\n")
    }

    #[test]
    fn organization_preview_reads_only_the_runtime_body_and_portable_settings() {
        let raw = local_definition("核对结果。\n\n---\n\n记录结论。").replace(
            "tools: [read_file]",
            "model: local-model\r\ntools: [read_file]",
        );
        let content = OrganizationExpertContent::from_local(&raw).unwrap();
        let encoded = serde_json::to_value(&content).unwrap();
        assert_eq!(encoded["prompt"], "核对结果。\n\n---\n\n记录结论。");
        assert!(!encoded.to_string().contains("local-model"));
        assert_eq!(encoded["capabilities"]["tools"][0], "read_file");
        assert_eq!(
            encoded["capabilities"]["mcpInheritance"]["named"][0],
            "reports"
        );
        let inline = raw.replace(
            "model: local-model",
            "mcpServers: [{ local: { command: example } }]",
        );
        assert!(OrganizationExpertContent::from_local(&inline).is_err());
        assert!(OrganizationExpertContent::from_local(&local_definition("")).is_err());
    }

    #[test]
    fn organization_install_updates_the_same_copy_and_preserves_local_edits_and_name_collisions() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let local = local_definition("本机独立专家");
        let existing = save_agent_at(root, "组织评审样例", local.clone(), None).unwrap();
        let server = "https://organization.example";
        let identity = source_identity(server, "expert-id");
        let install = |prompt, revision, save_copy| {
            let content = OrganizationExpertContent::from_local(&local_definition(prompt)).unwrap();
            install_at(root, content, &identity, revision, save_copy)
        };
        let first = install("第一个版本", 1, false).unwrap();
        assert_ne!(first.path, existing.path);
        assert_eq!(first.path, install("第一个版本", 1, false).unwrap().path);
        assert_eq!(
            OrganizationExpertInventory::at(root)
                .unwrap()
                .status(server, "expert-id", 2),
            "updateAvailable"
        );
        let next = install("第二个版本", 2, false).unwrap();
        assert_eq!(next.path, first.path);
        let definition = AgentDefinition::parse(&next.raw).unwrap();
        assert_eq!(definition.tools, ["read_file"]);
        assert_eq!(definition.disallowed_tools, ["shell"]);
        assert_eq!(
            definition.mcp_inheritance,
            McpInheritance::Named(vec!["reports".into()])
        );
        assert!(!definition.discover_skills);
        assert!(definition.strict_tools);
        assert_eq!(definition.prompt_body.as_deref(), Some("第二个版本"));
        let edited = next.raw.replace("第二个版本", "用户编辑");
        save_agent_at(
            root,
            &next.name,
            edited.clone(),
            Some((Path::new(&next.path), &next.raw)),
        )
        .unwrap();
        assert_eq!(
            OrganizationExpertInventory::at(root)
                .unwrap()
                .status(server, "expert-id", 2),
            "edited"
        );
        assert!(install("第二个版本", 2, false).is_err());
        let copy = install("第二个版本", 2, true).unwrap();
        assert_ne!(copy.path, next.path);
        assert_eq!(install("第三个版本", 3, false).unwrap().path, copy.path);
        assert_eq!(
            super::super::read_agent_file(Path::new(&next.path)).unwrap(),
            edited
        );
        assert_eq!(
            super::super::read_agent_file(Path::new(&existing.path)).unwrap(),
            local
        );
    }

    #[tokio::test]
    async fn organization_installation_keeps_tool_limits_in_the_runtime_profile() {
        use echo_agent_tools::computer::local::LocalTerminalBackend;
        use echo_agent_tools::notification::ToolNotificationHandle;
        use std::sync::Arc;

        let directory = tempfile::tempdir().unwrap();
        let raw = local_definition("只读取验收材料。").replace(
            "tools: [read_file]",
            "tools: [read_file, unavailable_on_this_device]",
        );
        let content = OrganizationExpertContent::from_local(&raw).unwrap();
        let entry = install_at(
            directory.path(),
            content,
            &source_identity("https://organization.example", "tools"),
            1,
            false,
        )
        .unwrap();
        let (profile, _) = super::super::resolve_profile(&entry.raw, "inherit", None).unwrap();
        let definition = serde_json::from_value::<AgentDefinition>(profile).unwrap();
        assert!(definition.strict_tools);
        let agent = echo_agent_core::AgentBuilder::new(
            directory.path().to_path_buf(),
            Arc::new(LocalTerminalBackend::new()),
            ToolNotificationHandle::noop(),
        )
        .from_definition(definition)
        .build()
        .await
        .unwrap();
        let tools = agent.tool_definitions().await;
        assert!(tools.iter().any(|tool| tool.function.name == "read_file"));
        assert!(!tools
            .iter()
            .any(|tool| tool.function.name == "search_replace"
                || tool.function.name == "run_terminal_command"));
    }
}
