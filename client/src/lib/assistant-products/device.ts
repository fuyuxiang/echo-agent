import {
  desktopPreferencesGet, desktopPreferencesSave, desktopNotificationPreviewSave,
  desktopPermissionModeSet, permissionModeGet,
} from "../agent-client";
import { automationCapabilities, automationRequestComputerPermissions } from "../automation-client";
import {
  loadDesktopNotifyStatus, loadNotifyChannels, setNotifyChannelEnabled, setDesktopNotifyEnabled, testNotifyChannel,
} from "../notify-channels";
import { orgSession } from "../org-client";
import { weixinDisconnect, weixinStatus } from "../weixin-client";
import { checkAppUpdate, downloadAppUpdate } from "../app-updater";
import { backupLastError, exportBackup, hasDeferredUiArchive, restoredUiThisLaunch } from "../backup-client";
import { hasLegacyWorkspaceArchive, pendingExternalOperations } from "../legacy-workspace";
import { check, choose, need, type Plan, type ProductTicket, type Navigation } from "./common";

const toggle = (value?: string) => choose(value, ["on","off"] as const) === "on";
const waiting = (message:string) => ({waitingDesktop:true,message:"等待桌面确认。" + message});

async function notifications({request:a}:ProductTicket):Promise<Plan> {
  const desktop=await loadDesktopNotifyStatus();
  if (a.operation === "deviceDesktopNotify") {
    const enabled=toggle(a.value);
    check(desktop.source !== "policy");
    return {title:enabled?"开启桌面通知":"关闭桌面通知",detail:"应用通知还受操作系统设置限制。",version:desktop,
      apply:async () => {
        await setDesktopNotifyEnabled(enabled);
        check((await loadDesktopNotifyStatus()).enabled === enabled);
        return {message:enabled?"已开启应用的桌面通知，请另核对系统权限。":"已关闭应用的桌面通知。"};
      }};
  }
  const channels=await loadNotifyChannels();
  if (a.operation === "deviceNotifyChannels") return {result:{desktop:desktop.enabled,source:desktop.source,
    channels:channels.map(({id,label,kind,enabled})=>({id,label,kind,enabled}))}};
  const selected=channels.filter(c=>c.id === need(a.target));
  check(selected.length === 1);
  const channel=selected[0];
  const label=channel.label + " · " + channel.kind + " #" + channel.id;
  if (a.operation === "deviceNotifyTest") return {title:"发送测试通知",detail:label + " · 发送测试消息到已保存的接收端。",
    version:channel,apply:async () => {
      const result=await testNotifyChannel(channel.id);
      check(result.id === channel.id);
      return {ok:result.ok,message:label + (result.ok?" 测试投递成功。":" 测试投递失败，请核对渠道设置。")};
    }};
  check(a.operation === "deviceNotifyToggle");
  const enabled=toggle(a.value);
  return {title:enabled?"启用通知渠道":"停用通知渠道",detail:label + " · 影响后续任务通知的投递。",version:channel,
    apply:async () => {
      await setNotifyChannelEnabled(channel.id,enabled);
      check((await loadNotifyChannels()).some(c=>c.id === channel.id && c.enabled === enabled && c.endpoint === channel.endpoint));
      return {message:label + (enabled?" 已启用。":" 已停用。")};
    }};
}

async function security({request:a}:ProductTicket):Promise<Plan> {
  const policy=await permissionModeGet();
  const {permissionMode,configuredPermissionMode,modeRevision,autoModeAvailable,locked,runtimeSyncState}=policy;
  if (a.operation === "devicePermission") {
    const mode=choose(a.value,["ask","auto"] as const);
    check(!locked && modeRevision != null && (mode === "ask" || autoModeAvailable));
    return {title:"更改新任务审批模式",detail:configuredPermissionMode + " → " + mode +
      (mode === "ask"?" · 需要授权时先询问。":" · 自动评估并批准符合规则的操作。"),version:policy,
      apply:async () => {
        const next=await desktopPermissionModeSet(mode,false,modeRevision);
        check(next.configuredPermissionMode === mode);
        return {message:"新任务默认配置 " + mode + "，实际生效模式 " + next.permissionMode + "。"};
      }};
  }
  const {operationsEnabled,browser,computer}=await automationCapabilities();
  const status={permissionMode,configuredPermissionMode,autoModeAvailable,locked,runtimeSyncState,operationsEnabled,
    browser:browser.available,computer:computer.available,screenCapture:computer.screenCapture,inputControl:computer.inputControl};
  if (a.operation === "deviceSecurity") return {result:status};
  check(a.operation === "deviceAccess");
  return {title:"申请电脑操作权限",detail:"需本人在本机系统设置中核对屏幕读取及输入控制权限。",version:status,
    apply:async () => {
      const state=await automationRequestComputerPermissions();
      return state.available?{message:"当前电脑控制可用，任务仍受单独授权限制。"}:waiting("请完成系统授权后再查询设备状态。");
    }};
}

const settings = {model:"模型",personalize:"个性化",security:"安全","agent-mail":"通知记录",
  "notify-channels":"通知渠道",shortcuts:"快捷键",usage:"用量",data:"数据管理",general:"通用",
  archived:"归档",help:"关于与更新",memory:"记忆","personal-memory":"个人记忆"};

const pages = {
  connector:["连接器","请在连接器页安全填写地址和凭据，再查询连接器状态。"],
  expert:["专家·技能·连接器","请在目录核对专家定义，再查询安装状态。"],
  skill:["技能","请核对来源并保存，再查询技能的版本和启用状态。"],
  plugin:["插件","请核对插件来源和信任权限，再查询插件状态。"],
  knowledge:["知识库","请核对授权范围、资料版本和索引状态，再从对应知识库查询。"],
  meeting:["录音转写","请在桌面选择输入或音频文件，再查询会议记录。"],
  automation:["自动化","请在桌面设置取数来源和输出位置，再查计划和运行记录。"],
} as const;

export async function deviceAction(ticket:ProductTicket,navigation?:Navigation):Promise<Plan> {
  const {request:a}=ticket;
  check(!ticket.project && !a.projectId);
  if (a.operation.startsWith("deviceNotify") || a.operation === "deviceDesktopNotify") return notifications(ticket);
  if (["deviceSecurity","devicePermission","deviceAccess"].includes(a.operation)) return security(ticket);
  if (["deviceTray","deviceNotificationPreview","devicePreferences"].includes(a.operation)) {
    const {closeToTray,showNotificationTaskTitle}=await desktopPreferencesGet();
    const version={closeToTray,showNotificationTaskTitle};
    if (a.operation === "devicePreferences") return {result:version};
    const tray=a.operation === "deviceTray";
    const enabled=toggle(a.value);
    const detail=tray?(enabled?"关闭窗口时保留后台运行。":"关闭窗口时退出应用，可能影响定时任务。"):
      (enabled?"桌面通知将显示任务标题，其他人可能看到。":"在桌面通知中隐藏任务标题。");
    return {title:"修改本机设置",detail,version,apply:async () => {
      if (tray) await desktopPreferencesSave(enabled);
      else await desktopNotificationPreviewSave(enabled);
      const saved=await desktopPreferencesGet();
      check((tray?saved.closeToTray:saved.showNotificationTaskTitle) === enabled);
      return {...saved,message:"设置已保存。" + detail};
    }};
  }
  if (a.operation === "deviceAccount" || a.operation === "deviceSignIn") {
    const {loggedIn,requiresReauthentication,organizationMemoryEnabled,accountGeneration}=await orgSession();
    check(accountGeneration == null || accountGeneration === ticket.generation);
    const state={loggedIn,requiresReauthentication,organizationMemoryEnabled};
    if (a.operation === "deviceAccount") return {result:state};
    check(navigation);
    return {title:"打开组织账号",detail:"请在桌面输入账号信息。换号会使原会话的待办授权失效。",version:state,apply:async () => {
      navigation.navigate("组织");
      return waiting("请在桌面操作，完成后在新账号中查询登录状态。");
    }};
  }
  if (["deviceWeixin","deviceBind","deviceDisconnect"].includes(a.operation)) {
    const {connected,contextReady,sessionExpired,online,bindingPresent,botId}=await weixinStatus();
    const state={connected,contextReady,sessionExpired,online,bindingPresent};
    if (a.operation === "deviceWeixin") return {result:state};
    check(!ticket.remote,"请在桌面助理中管理绑定，微信不能变更自己的授权。");
    if (a.operation === "deviceBind") {
      const open=navigation?.connect;
      check(open && (!connected || !contextReady));
      return {title:"连接微信",detail:"在本机打开绑定向导，请本人扫码或发送激活消息。",version:[state,botId],
        apply:async () => {await open();return waiting("请完成扫码及激活后再查询微信状态。");}};
    }
    check(bindingPresent || connected);
    return {title:"解除微信绑定",detail:"停止本机收发微信、清除当前绑定凭据，保留桌面对话。",version:[state,botId],
      apply:async () => {
        await weixinDisconnect();
        const now=await weixinStatus();
        check(!now.connected && !now.bindingPresent);
        return {message:"本机微信已解绑。"};
      }};
  }
  if (a.operation === "deviceData") return {result:{acknowledgedUiThisLaunch:restoredUiThisLaunch(),
    hasRestoreError:!!await backupLastError(),deferred:await hasDeferredUiArchive(),legacyArchive:await hasLegacyWorkspaceArchive(),
    pendingReview:(await pendingExternalOperations()).length,notice:"启动回执仅反映界面数据，不能证明某份备份已恢复。"}};
  if (a.operation === "deviceBackup") return {title:"备份本机数据",detail:"应用记录、草稿及个人设置可能含隐私。请在桌面选择安全的保存位置，不含额外工作区成果。",
    version:1,apply:async () => {
      const path=await exportBackup();
      return path?{message:"备份已导出至桌面所选位置。"}:{cancelled:true,message:"已取消备份。"};
    }};
  if (["deviceUpdate","deviceDownload","deviceInstall"].includes(a.operation)) {
    const {currentVersion,update,downloaded,checkedAt}=await checkAppUpdate();
    if (a.operation === "deviceUpdate") return {result:{currentVersion,available:update?.version,mandatory:update?.mandatory,downloaded,checkedAt}};
    check(update && update.version === need(a.target));
    const version=[currentVersion,update.version,update.mandatory];
    const detail=currentVersion + " → " + update.version;
    if (a.operation === "deviceDownload") return {title:"下载应用更新",detail,version,apply:async () => {
      const bytes=await downloadAppUpdate(update.version);
      return {message:detail + " 已下载 " + bytes + " 字节，尚未安装。"};
    }};
    check(navigation);
    return {title:"打开更新安装页",detail:detail + " · 由桌面用户重新核对版本并确认重启。",version,apply:async () => {
      navigation.settings("help");
      return waiting("请核对版本 " + update.version + "，重启后查询实际安装版本。");
    }};
  }
  check(navigation);
  if (a.operation === "deviceRestore" || a.operation === "deviceMigration") {
    const restore=a.operation === "deviceRestore";
    const detail=restore?"请在桌面重新选择可信备份、核对文件并单独确认覆盖及重启。":"请在桌面核对旧版工作区资料和外部操作。";
    return {title:restore?"打开恢复备份页":"打开迁移记录",detail,version:1,apply:async () => {
      if (restore) navigation.settings("data");
      else navigation.settings("data","legacy-workspace");
      return waiting(detail);
    }};
  }
  check(a.operation === "deviceSettings");
  if (a.value && Object.hasOwnProperty.call(pages,a.value)) {
    const [label,hint]=pages[a.value as keyof typeof pages];
    return {title:"打开" + label,detail:hint,version:label,apply:async () => {
      navigation.navigate(label);
      return waiting(hint);
    }};
  }
  const section=choose(a.value,Object.keys(settings) as (keyof typeof settings)[]);
  return {title:"打开设置",detail:settings[section] + " · 请在桌面核对并修改。",version:section,apply:async () => {
    navigation.settings(section);
    return waiting("打开" + settings[section] + "设置，没有代为修改。");
  }};
}
