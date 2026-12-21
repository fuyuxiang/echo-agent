# EchoPilot 桌面内置能力

随应用分发的 Skill 使用为 EchoPilot 独立编写的中文工作流，基于应用已有的读取、分析和生成能力。需要可选工具、已授权连接器或可读输入时，Skill 页面会列出使用条件。

实际步骤、工具调用和交付检查以本目录的 Skill 为准。

发布清单由构建程序从 [内置能力索引](../../../src/lib/builtin-capabilities.json) 和本目录的定义生成。新增专家时填写唯一且长期稳定的 `id`。改名时保留原有 `id`，可用 `file` 指定原 Markdown 文件名。技能以索引键为标识。

「软件开发专家」关联软件需求梳理、软件架构设计、软件开发实现、软件测试验证和软件交付验收。可在同一次任务里按阶段交付独立产品，也可按用户要求处理单个阶段。候选指纹和交付检查使用本机 `python3`。

| 内置 Skill | 标识 |
| --- | --- |
| 文档检查 | `echo-document-check` |
| PPT 提纲 | `echo-presentation-outline` |
| 表格分析 | `echo-table-analysis` |
| 代码测试 | `echo-code-testing` |
| 技能创建 | `skill-creator` |
| 软件需求梳理 | `factory-requirements` |
| 软件架构设计 | `factory-architecture` |
| 软件开发实现 | `factory-development` |
| 软件测试验证 | `factory-testing` |
| 软件交付验收 | `factory-acceptance` |
| 录音转写 | `echo-audio-transcription` |
| 方案提案 | `echo-proposal-writing` |
| 知识整理 | `echo-knowledge-organization` |
| 邮件撰写 | `echo-email-drafting` |
| 日程安排 | `echo-meeting-scheduling` |
| 热点追踪 | `echo-trend-tracking` |
| 数据清洗 | `echo-data-cleaning` |
| 数据可视化 | `echo-data-visualization` |
| 合同审阅 | `echo-contract-review` |
| 发票识别 | `echo-invoice-recognition` |
| 简历优化 | `echo-resume-refinement` |
| 招聘匹配 | `echo-recruitment-match` |
| 会议纪要 | `echo-meeting-minutes` |
| 客服问答 | `echo-customer-faq` |
| 信息检索 | `echo-information-retrieval` |
| 文件批处理 | `echo-batch-files` |
| PDF 处理 | `echo-pdf-processing` |
| 思维导图 | `echo-mind-mapping` |
| 目标拆解 | `echo-goal-breakdown` |
| 项目排期 | `echo-project-scheduling` |
| 竞品研究 | `echo-competitor-research` |
| 用户调研 | `echo-user-research` |
| 文案润色 | `echo-copy-polish` |
| 社媒排期 | `echo-social-scheduling` |
| 短视频脚本 | `echo-short-video-script` |
| 无障碍检查 | `echo-accessibility-check` |
| 安全审计 | `echo-security-audit` |
| 周报与工作总结 | `echo-work-summary` |
| 表单与台账模板 | `echo-workbook-template` |
| 教学计划与备课 | `echo-teaching-design` |
| 教学评价与成绩复核 | `echo-teaching-assessment` |
| 个人日程安排 | `echo-personal-schedule` |
| 行程安排与预算复核 | `echo-trip-itinerary` |
| 课堂观察与反馈 | `echo-classroom-observation` |

下列设计项仍待补充具备对应工作流程和运行条件的技能。

材料齐全性、多语翻译、图片修复、财富规划、视频摘要、网页采集、API 调试、SQL 查询、自动化流程、风险评估、舆情分析、销售预测、供应链分析、库存盘点、物流路径、质量检测、数字人播报、学习计划、题库生成。
