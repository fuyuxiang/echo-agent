# 文档贡献指南

文档站使用 MkDocs Material、双语 Markdown 与 SVG / Mermaid 图表生成。中文是默认语言，英文页面与中文保持相同主题和功能边界。

## 选择文档位置

| 读者的问题 | 写在哪里 | 写什么 |
| --- | --- | --- |
| 这个项目能帮我做什么 | 仓库 README | 典型任务、Desktop 与 Runtime 的选择、可尝试的示例 |
| 如何试用 Python 包 | Runtime README | PyPI 安装、预期结果、源码构建与部署入口。PyPI 也展示这个文件，使用绝对链接 |
| 第一次怎样跑通 | 快速开始 | 必要条件、一条完整路径、可复制的请求、看得见的结果 |
| 怎样完成一项工作 | 使用指南 | 输入、操作、输出、核对方式和常见问题 |
| 系统怎样工作 | 核心概念 | 组件职责、数据流和设计取舍 |
| 支持哪些参数和版本 | 参考手册或集成专题 | 接口、版本、默认值和平台矩阵 |
| 失败了怎么办 | 部署与运维 | 症状、原因、恢复步骤和验证方法 |

## 让读者知道下一步怎么做

- 用标题、导航或首句说明适用产品。在用户需要选择时再给出跨产品链接。
- 指明提供功能的入口。例如“Gateway 接收文本任务，Python 应用通过 `A2AClient` 发起委派”。协议细节放在 [A2A 专题](../integrations/a2a.md)。
- 影响首次成功、费用、隐私或数据安全的条件，紧挨相关操作说明。开关和默认值放在配置示例旁。其他启动方式集中写在[运行模式](../operations/runtime-modes.md)。
- 错误提示给出可执行的处理办法。文件访问被拒绝时，指明要检查的工作区和授权目录。上传文件后，说明在哪里确认投递成功。
- 中英文同步更新示例、前提、默认值和预期结果。同一个操作保留一份完整步骤，其他入口按需链接。

审查翻译时，逐项核对命令参数、配置键、代码示例、故障恢复步骤和内部链接。从文档指定的目录验证示例。发布时同步更新 `echo-agent-runtime/CHANGELOG.md` 和 `echo-agent-runtime/CHANGELOG.en.md` 中的版本号、日期和兼容性说明。

## 事实核对

安装要求对照依赖声明和发行脚本，命令参数对照解析器，配置默认值同时检查 schema 和随包配置。界面名称以执行操作的组件为准。Desktop 使用 TOML 和内嵌 Rust 引擎，Runtime 使用 YAML 和 Python，两端分别核对。

## 图表规范

| 目的 | 图种 | 记法要求 |
| --- | --- | --- |
| 描述系统与外部依赖 | C4 系统上下文图 | 标注 Person、Software System 与关系含义，不混入源码模块 |
| 展开某个运行单元 | C4 风格组件图 | 声明视图范围，区分组件、外部实体、存储和可选部分 |
| 解释消息先后 | UML 时序图 | 参与者与生命线，实线请求、虚线返回，使用 alt / opt / loop / par 片段 |
| 解释生命周期 | UML 状态图 | 初态、状态、带事件或条件的转换；终态仅用于实际终止 |
| 解释控制分支 | 标准流程图 | 开始/结束端点、处理矩形、判断菱形；出口标注条件 |
| 解释数据流动 | Yourdon / DeMarco 数据流图 | 外部实体矩形、处理圆形、平行线存储；箭头使用数据名 |

每张图说明适用范围和必要图例。数据流编号不是步骤顺序；架构依赖不是默认共享状态；流程图不应把条件藏在无标签箭头里。实际不支持的方向不画连接。颜色只作辅助，不单独承载语义。

SVG 使用明确文字、箭头和矢量形状；Mermaid 采用对应图种语法。检查中英文长标签、箭头交叉、边框、字体和窄屏缩放；生成器一致性检查不能代替视觉检查。

## 本地生成与预览

以下命令从仓库根目录执行：

```bash
python -m pip install -e "./echo-agent-runtime[docs,dev]"
python -m echo_agent.config.docgen --output-dir docs/reference --lang both
mkdocs serve
```

打开 `mkdocs serve` 打印的本地地址。配置参考是生成产物，在预览和严格构建之前生成，不手动维护。

## 提交前验证

```bash
python scripts/generate-readme-diagrams.py --check
python -m pytest scripts/tests/test_docs_structure.py echo-agent-runtime/tests/test_docs_consistency.py
mkdocs build --strict
```

还应检查生成站点的内部链接，并在浏览器确认中英文首页、入门页和图表页面。仓库文档工作流会在构建后检查内部链接；推送到主分支后才部署 GitHub Pages。

## 文件与生成产物

中文页面使用 `docs/section/page.md`，英文使用同位置的 `page.en.md`，导航在 `mkdocs.yml` 中维护。稳定页面地址尽量保留，新增内容从相关入口链接。

`docs/reference/configuration.md` 与英文版本、`docs/assets/generated/` 的配置示例由配置生成器维护。`docs/assets/readme/` 的架构、流程和数据流 SVG 由 `scripts/generate-readme-diagrams.py` 维护，修改关系时应同步更新生成器与说明。
