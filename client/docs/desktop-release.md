# 桌面发行流程

## 构建与验收

发行目标为 Windows x86_64、macOS Apple Silicon 和 macOS Intel。工具链按 [源码运行要求](../README.md#从源码运行) 和 [三平台验收工作流](../.github/workflows/desktop-validation.yml) 准备。

1. 在对应平台执行 `pnpm install --frozen-lockfile`。Windows 用 `pnpm dist:win`，两个 macOS 架构分别用 `pnpm dist:mac`。正式包使用平台签名，macOS 包还要通过 Gatekeeper 检查。
2. 正式发行前，核对同一提交的 [日常 CI](../.github/workflows/ci.yml) 和三个原生安装包验收作业均通过。安装包验收包括安装或挂载、WebView 启动、原生 IPC 及随包 Node.js 的离线 Office 导出。Windows 安装验收使用一次性 runner，覆盖当前用户安装、自定义目录、升级和临时路径拒绝。首次安装默认使用 `%LOCALAPPDATA%\EchoPilot`，升级沿用原安装位置。WiX 升级代码沿用品牌更新前的值。
3. Windows 打包脚本可先运行 `pnpm test:windows-packaging`。macOS DMG 处理可运行 `node --test scripts/test-macos-dmg.mjs`。

## 更新签名与发布

在受控发行机准备同版本的三个正式安装包。将 `TAURI_SIGNING_PRIVATE_KEY_PATH` 指向更新签名私钥文件，按需要提供 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

```sh
bash scripts/prepare-update-artifacts.sh \
  --windows-exe /path/to/windows-setup.exe \
  --mac-arm64-dmg /path/to/apple-silicon.dmg \
  --mac-x64-dmg /path/to/intel.dmg \
  --output-dir "$RELEASE_DIR"
bash scripts/publish-all-updates.sh --artifacts-dir "$RELEASE_DIR" --dry-run
```

`RELEASE_DIR` 指向本次发行产物目录。准备脚本核对包内版本、平台架构和签名，生成 updater 文件、签名、`artifacts.json` 和 `SHA256SUMS`。预检通过后，去掉 `--dry-run` 正式发布。可用 `--notes-file <文件>` 为本次发布提供面向用户的说明。分别检查 Windows、macOS arm64 和 macOS x64 的更新清单，核对版本、签名、下载地址及实际文件摘要。

## 更新服务与回滚

服务按 [`install.sh`](../deploy/update-server/install.sh) 部署 [`publish-update.py`](../deploy/update-server/publish-update.py) 和 [Nginx 路由](../deploy/update-server/nginx-location.conf)。首个 `EchoPilot-v` 发行包需要使用支持新文件名的发布程序。发布程序准备完整的三平台清单后，原子切换 `stable/current`。客户端清单入口由 [Tauri 配置](../src-tauri/tauri.conf.json) 指定。

需要回滚时，发行负责人先核验目标清单引用的三个更新文件仍可下载，再原子切换 `stable/current` 指向目标清单目录，并重新检查三个客户端入口。发布和回滚均记录清单目录、版本及核验结果。
