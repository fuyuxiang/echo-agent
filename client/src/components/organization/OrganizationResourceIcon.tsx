import { UserRound } from "lucide-react";

const icons = import.meta.glob<string>("../../assets/organization/*", {
  eager: true,
  query: "?url",
  import: "default",
});

const prototypeNames = {
  memory: ["需求澄清", "项目复盘", "高效会议", "客户沟通", "时间管理", "知识整理", "问题定位", "决策权衡"],
  document: ["品牌手册", "产品资料", "商务合同", "年度财报", "行业研究", "业务流程", "验收清单", "会议纪要"],
  skill: ["文档检查", "材料齐全性", "PPT 提纲", "表格分析", "代码测试", "多语翻译", "录音转写", "方案提案"],
  expert: ["演示表达专家", "数据洞察专家", "短视频编导", "视觉创意师", "研发协作专家", "证券研究员", "界面设计师", "办公提效专家", "内容增长顾问"],
};

export function OrganizationResourceIcon({ kind, name, fallback = 0 }: {
  kind: keyof typeof prototypeNames;
  name: string;
  fallback?: number;
}) {
  const title = name.trim().replace(/\.[a-z0-9]{1,8}$/i, "");
  const exact = prototypeNames[kind].indexOf(title) + 1;
  const key = exact || fallback;
  const portrait = kind === "expert";
  const src = icons[`../../assets/organization/${kind}-${key}.${portrait ? "webp" : "svg"}`];
  const large = kind === "memory" && key === 1;
  return <span className={`org-resource-icon${portrait ? " org-resource-icon--portrait" : ""}`} aria-hidden="true">
    {src ? <img src={src} alt="" width={large ? 64 : 48} height={large ? 64 : 48}
      className={large ? "org-resource-icon__symbol" : undefined} loading="lazy" /> : <UserRound size={22} />}
  </span>;
}
