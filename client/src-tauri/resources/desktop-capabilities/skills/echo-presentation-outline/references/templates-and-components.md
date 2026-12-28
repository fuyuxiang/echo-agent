# 模板、组件和文件参数

## 选择整套模板

只在 `slides[0].template` 设置一次。其余页继承配色、字体和母版，可按各页内容自由选择版式。模板定义和配色位于 [本地模板表](../assets/templates.json)。

| 模板 | 适用场景 | 常用组合 |
| --- | --- | --- |
| `business` 商务决策 | 经营汇报、项目复盘、方案提案 | 封面、指标、图表与解读、行动计划 |
| `academic` 学术教学 | 答辩、培训、课堂课件 | 封面、研究问题、方法流程、图表或练习 |
| `editorial` 叙事图文 | 品牌、文化、图文随笔 | 封面、图文或分栏、时间轴、结语 |

## 按内容选择单页组件

| `layout` | 用途与字段 |
| --- | --- |
| `cover` | `title`、`subtitle` 和可选的说明或本地 `image`。 |
| `text` | 一个主题和几条正文要点。`body` 存放可编辑正文。 |
| `columns` | 两到三组并列或对比内容。`columns` 每项包含 `title`、`body`。 |
| `image-text` | 配图与短文并排。传本地 `image`，可通过 `imagePosition` 指定左右。 |
| `process` | 具有先后关系的 2–5 个步骤。`steps` 每项包含 `title` 和可选 `body`。 |
| `timeline` | 2–5 个时间节点，按时间顺序排列。沿用 `steps`，在标题中写真实日期或阶段。 |
| `metrics` | 2–4 个关键指标。`metrics` 每项有 `title`、带单位的 `value` 和可选 `body`。 |
| `data` | 一个原生 `table` 或 `chart`，可加 1–2 条 `insights`，每条包含 `title` 和 `body`。 |
| `quote` | 简短引文、结论或行动请求。出处可用 `subtitle` 或 `notes`。 |

标题尽量控制在一行，副标题最多两行。流程、指标和解读的说明应简短，复杂内容拆页。图表的分类和数据按顺序一一对应，单位和时间范围写在可见标题或副标题里。表格在 1–12 行、1–8 列内使用，首行为表头。加入解读栏时要缩短表头和分类名。备注最多 2400 字，可记录讲述内容、来源、口径或转场。

## 文件参数示例

```json
{
  "title": "试点项目复盘",
  "format": "pptx",
  "slides": [
    {"layout":"cover","template":"business","title":"试点项目复盘","subtitle":"第一阶段汇报","notes":"说明试点范围和本次需要讨论的决策。"},
    {"layout":"process","title":"从样本测试到小范围试用","steps":[{"title":"验证样本"},{"title":"记录问题"},{"title":"收集试用反馈"}]},
    {"layout":"data","title":"试用范围逐月扩大","subtitle":"单位为试用团队数","chart":{"type":"bar","categories":["四月","五月","六月"],"series":[{"name":"参与团队","values":[2,4,6]}]},"insights":[{"title":"参与团队增加","body":"六月的参与团队数达到四月的三倍。"}]}
  ]
}
```

该调用示例中的数据用于说明字段。制作用户文件时使用用户提供或经授权取得的数据。
