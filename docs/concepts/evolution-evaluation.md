# 技能进化与评估

Runtime 从重复任务中提炼技能改进方案，用同一组用例比较候选版本与现有版本。改动作用于技能内容或启用状态，模型权重保持不变。

## 从经验到候选

任务轨迹保存目标、工具调用摘要、执行结果、用量和质量信息。Runtime 从中识别重复问题和有效做法，提出创建、修改或禁用技能的候选方案。候选版本与正式技能分开保存。

[![Runtime 记忆与技能进化流程，使用处理矩形、判断菱形和有条件分支](../assets/readme/memory-evolution.svg)](../assets/readme/memory-evolution.svg)

左侧为记忆召回，右侧为技能进化。两条流程服务后续任务，但分别管理事实与方法。

## 准入与对照评估

候选先接受格式、依赖和内容风险检查，再根据风险与配置进入审核或评估。评估使用技能副本构造基线与候选环境，在相同数据集上比较表现，避免直接把未验证内容写入正式技能库。

评测使用独立的技能快照、会话、SQLite 状态和临时目录。外部工具仍按各自的执行权限运行，选择用例时需控制它们可以访问的资源。

晋升时综合检查回归情况、质量差异、评估可信度、冷却期和人工审核策略。评估期间正式技能发生变化时，需以新版本为基线重新核对。

## 候选状态

```mermaid
stateDiagram-v2
    state "待处理" as Pending
    state "评估中" as Evaluating
    state "待审核" as Review
    state "已晋升" as Promoted
    state "已拒绝" as Rejected
    state "已回滚" as RolledBack
    [*] --> Pending : 生成候选
    Pending --> Review : 风险或策略要求先审核
    Pending --> Evaluating : 满足评估前提
    Pending --> Rejected : 验证失败
    Evaluating --> Rejected : 评估失败或未达策略
    Evaluating --> Review : 结果通过但仍需确认
    Evaluating --> Promoted : 结果通过且允许应用
    Review --> Evaluating : 审核允许后执行评估
    Review --> Rejected : 拒绝候选
    Promoted --> RolledBack : 手动回滚
```

## 开启审核与回滚

技能进化默认关闭。先准备有代表性的用例。希望在晋升前人工审核时，可以使用以下 Runtime 配置。

```yaml
evolution:
  enabled: true
  auto_promote: false
```

启用技能进化后，`auto_promote` 默认是 `true`，`candidate_review_required` 默认是 `false`。示例关闭自动晋升，候选先进入 `needs_review`，手动执行 `echo-agent evolution promote ID` 时再评估。若另设 `candidate_review_required: true`，评估通过后仍会停留在待审核状态。评估会增加模型调用次数和费用。

用 `echo-agent evolution list-candidates` 查看候选列表，运行 `echo-agent evolution show-candidate ID` 查看详情。晋升前检查回归结果。需要恢复时，执行 `echo-agent evolution rollback SKILL_NAME`，再检查恢复后的技能版本。回滚使用反向变更或保留的快照。

手动评测、晋升和回滚命令见 [CLI 参考](../reference/cli.md)。安装已有技能见[使用技能](../integrations/skills/using-skills.md)。
