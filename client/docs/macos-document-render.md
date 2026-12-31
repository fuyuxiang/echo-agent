# macOS 本机文档转换与发行核验

当前仅为 Apple Silicon 编译 PDF 取页助手。它是应用主程序的独立运行模式，在启动界面和模型连接之前进入隔离进程。发布脚本会挂载待分发的 DMG，使用包内的中文字体制作两页 PDF，在沙箱内验证只生成第 2 页。发布仍需通过正式签名、公证和 Gatekeeper 检查。

## 托管 Office 转换器

仅 PDF 取页无需额外安装。需要 PPTX 或 Word 分页时，由管理员为运行桌面应用的账号提供获准使用的 macOS arm64 无界面 LibreOffice 26.8.0.0 应用包。经实际验证的构建标识在 `src-tauri/src/document-office.requirement`。请从有权提供该构建的渠道取得完整签名包，包括其许可证。仓库不分发该二进制。

```sh
node scripts/install-macos-document-renderer.mjs "/完整路径/LibreOfficeDev.app"
```

脚本核对签名、证书团队及代码摘要，将原包复制到该用户的 `~/Library/Application Support/com.echoagent.desktop/renderers/LibreOffice-26.8.0.0.app`。再次运行只核验已安装版本。桌面端每次启动转换前重新验签，并校验应用随附的 Noto Sans CJK SC 字体摘要。它不会搜索 PATH、启动用户打开的 Office 实例或下载缺失的组件。未获准的版本、签名和字体校验失败时停止转换。其他平台继续使用安全文本及允许的嵌图。

- 私人文档阅读使用 `ECHO_DOCUMENT_PLANNER=1`。图像需要 `ECHO_DIRECT_DOCUMENT_VISION=1` 和主模型连接的有效图像验证。Word 分页还需要 `ECHO_WORD_PAGE_RENDER=1`。开关不能绕过机型、签名和文件预检。
- 单次转换输入上限 5 MiB，输出最多 12 张 PNG，最长边 1600 像素，单张不超过 5 MiB，合计不超过 12 MiB。25 秒到期或取消时终止转换进程组。实际页数受本轮授权和模型限制。
- PPTX 排除隐藏页和备注，校验可见页数。Word 仅对可安全重建的内容分页，必须通过可见正文和强制分页符核对。若指定页无法取得，不发送全文。字体或复杂对象不适配时，请提供定稿 PDF。

## 离线验收

在目标机上安装候选应用及受管理转换器后，于对应版本的仓库根目录运行。测试只使用合成数据，不调用模型。以下命令将材料放在新建的临时目录，测试结束后清理。

```sh
set -eu
app=/Applications/EchoPilot.app
binary=$(plutil -extract CFBundleExecutable raw -o - "$app/Contents/Info.plist")
codesign --verify --strict --deep "$app"
node scripts/test-macos-document-render.mjs "$app" "$binary"
fixtures=$(mktemp -d)
trap 'rm -rf "$fixtures"' EXIT
pnpm office:build
node scripts/test-document-reader.mjs --fixtures "$fixtures"
export ECHO_TEST_RENDER_ROOT="$app/Contents/MacOS/$binary"
export ECHO_TEST_RENDER_PDF="$fixtures/test.pdf"
export ECHO_TEST_RENDER_SLIDES="$fixtures/test.pptx"
export ECHO_TEST_RENDER_WORD="$fixtures/test.docx"
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib document_render:: -- --include-ignored --test-threads=1
```

确认 PDF 和 PPTX 中央色块及浅色角落通过，Word 中英文分页、指定页纯文字与错误页码拒绝通过，且沙箱拒绝本机网络连接、修改输入和读取工作目录外的文件。测试环境变量仅由测试代码读取。上述检查不代表已发图给模型或已核对版式。
