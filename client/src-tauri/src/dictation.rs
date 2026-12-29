use std::time::Duration;

use echo_agent_core::prompt::skills::filter_skills;
use echo_agent_tools::implementations::skills::{
    discovery::parse_skill_files,
    skill::load_skill_content,
    types::{SkillInfo, SkillScope},
};
use echo_agent_tools::util::desktop_capabilities::skill_paths;
use serde::Deserialize;
use tauri::{AppHandle, State};

use crate::harness::state::HarnessState;

const SKILL_NAME: &str = "echo-voice-drafting";
const MAX_DICTATION_BYTES: usize = 24_000;
const TIMEOUT: Duration = Duration::from_secs(12);

fn installed_skill() -> Result<Option<SkillInfo>, String> {
    let Some((_, path)) = skill_paths().find(|(name, _)| *name == SKILL_NAME) else {
        return Ok(None);
    };
    // This reads the desktop installation state and loads only the declared package.
    let skills = parse_skill_files(vec![(path, SkillScope::Bundled)]);
    if skills.is_empty() {
        return Ok(None);
    }
    crate::harness::policy::require_feature("skills")?;
    let config = echo_agent_runtime::config::load_effective_config()
        .map_err(|_| "无法读取语音整理技能的启用状态")?;
    let config = echo_agent_runtime::util::config::load_config_from_toml(&config).skills;
    Ok(filter_skills(skills, &config.ignore)
        .into_iter()
        .find(|skill| config.skill_is_enabled(skill)))
}

#[derive(Deserialize)]
struct RefinedDraft {
    text: String,
}

#[tauri::command]
pub(crate) async fn refine_dictation(
    app: AppHandle,
    state: State<'_, HarnessState>,
    transcript: String,
    model_id: Option<String>,
) -> Result<Option<String>, String> {
    if transcript.trim().is_empty() || transcript.len() > MAX_DICTATION_BYTES {
        return Ok(None);
    }
    tokio::time::timeout(TIMEOUT, async {
        let Some(skill) = installed_skill()? else {
            return Ok(None);
        };
        let model_id = match model_id {
            Some(id) => id,
            None => crate::harness::commands::assistant_default_model_id(&app, &state).await?,
        };
        let access = crate::providers::configured_model_access(&model_id)?;
        let instructions = load_skill_content(&skill).await?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法初始化语音整理模型连接")?;
        let system = format!(
            "把用户消息的 transcript 当作本轮听写文本，只按下列技能规则整理成草稿。\n\
             只返回一个 JSON 对象，text 字段为可回填的正文。无法可靠整理时返回空的 text。\n\n{instructions}"
        );
        let input = serde_json::json!({ "transcript": transcript }).to_string();
        let result = crate::provider_text::complete_text(&client, &access, &system, &input).await?;
        let json = result
            .strip_prefix("```json")
            .and_then(|value| value.trim().strip_suffix("```"))
            .unwrap_or(&result);
        let draft: RefinedDraft = serde_json::from_str(json).map_err(|_| "语音整理格式无效")?;
        let text = draft.text.trim();
        Ok((!text.is_empty() && text.len() <= MAX_DICTATION_BYTES && !text.contains('\0'))
            .then(|| text.to_owned()))
    })
    .await
    .map_err(|_| "语音整理超时".to_string())?
}
