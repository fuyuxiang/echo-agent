import {
  BookIcon, BriefcaseIcon, EchoFileSheetIcon, FileTextIcon, MailIcon, ShieldAlertIcon,
  TemplateCalendarIcon, TemplateListTodoIcon, TemplateMessagesSquareIcon,
  TemplateNewsIcon, TemplateWeeklyReportIcon, UsersIcon,
} from "@/foundation/components/Icon/icons";
import type { Automation, AutomationSchedule, AutomationTemplateBinding } from "@/lib/types";
import catalog from "./templates.json";

export const ALL_DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
export type WeekdayCode = (typeof ALL_DAYS)[number];
const icons = {
  todo: TemplateListTodoIcon, report: TemplateWeeklyReportIcon, news: TemplateNewsIcon,
  meeting: TemplateMessagesSquareIcon, risk: ShieldAlertIcon, sheet: EchoFileSheetIcon,
  calendar: TemplateCalendarIcon, file: FileTextIcon, book: BookIcon,
  mail: MailIcon, users: UsersIcon, briefcase: BriefcaseIcon,
};

export type TemplateSource = AutomationTemplateBinding["source"];
export type AutomationTemplate = Omit<(typeof catalog)[number], "sources"> & {
  sources: TemplateSource[];
  scheduleType: "recurring";
  schedule: AutomationSchedule;
  Icon: typeof TemplateNewsIcon;
};

// This same catalogue is embedded in the native scheduler. Saved tasks only
// store the binding, their editable prompt and their own schedule.
export function createAutomationTemplates(): AutomationTemplate[] {
  return catalog.map((item) => {
    const [byhour, byminute] = item.time.split(":").map(Number);
    return {
      ...item,
      sources: item.sources as TemplateSource[],
      scheduleType: "recurring",
      schedule: {
        freq: item.monthDay ? "MONTHLY" : "WEEKLY", interval: 1, intervalHours: 1,
        byhour, byminute, byday: item.days?.split(",") ?? [],
        bymonthday: item.monthDay ? [item.monthDay] : [], bymonth: [],
      },
      Icon: icons[item.icon as keyof typeof icons],
    };
  });
}

export const AUTOMATION_TEMPLATES = createAutomationTemplates();
export const FEATURED_COUNT = 6;

export function templateError(
  draft: Pick<Automation, "template" | "projectId" | "projectWeeklyReport" | "cwds" | "connectorIds">,
): { message: string; missing?: boolean } | null {
  const binding = draft.template;
  if (!binding) return null;
  const spec = AUTOMATION_TEMPLATES.find(item => item.id === binding.id);
  if (!spec?.sources.includes(binding.source)) return { message: "模板或资料来源不可用，请重新选择" };
  if (binding.source === "project" && (!draft.projectId || !draft.projectWeeklyReport)) {
    return { message: "请选择本机项目", missing: true };
  }
  if (binding.source === "connector" && !draft.connectorIds[0]) {
    return { message: spec.id === "mail-drafts" ? "请连接并选择工作邮箱" : "请选择已授权的客户管理连接器", missing: true };
  }
  if (binding.source === "folders" || binding.source === "web") {
    const missing = spec.folders.find((_, index) => !draft.cwds[index]?.trim());
    if (missing) return { message: "请选择「" + missing + "」文件夹", missing: true };
    if (new Set(draft.cwds.map(path => path.trim())).size !== spec.folders.length) {
      return { message: "请按资料用途分别选择不同的文件夹" };
    }
  }
  if (spec.input && !binding.input.trim()) return { message: "请填写" + spec.input, missing: true };
  if (binding.input.length > 500) return { message: "输入内容不能超过 500 字" };
  return null;
}
