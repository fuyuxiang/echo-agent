# Dashboard 开发

Dashboard 是 Runtime 的 React 前端。准备 Node.js 24 和 `web/package.json` 指定的 pnpm 版本，从 `echo-agent-runtime/` 目录执行下列命令。

## 技术栈

- React 19
- TypeScript 5.7
- Vite 6（构建工具）
- Tailwind CSS 4
- Zustand 5（状态管理）
- React Router 8
- i18next（国际化）
- Recharts（图表）和 @dnd-kit（拖放）
- Vitest 4 + Testing Library（测试）

## 环境搭建

```bash
cd web
pnpm install --frozen-lockfile
pnpm dev    # 启动开发服务器（HMR）
```

在浏览器打开 Vite 输出的本地地址，默认端口为 `5173`。

## 目录结构

```
web/
├── src/
│   ├── components/     # 通用组件
│   ├── pages/          # 页面组件
│   ├── stores/         # Zustand 状态
│   ├── hooks/          # 自定义 Hooks
│   ├── i18n/           # 国际化资源
│   └── lib/            # API 客户端与共用函数
├── package.json
├── pnpm-lock.yaml
├── vite.config.ts
└── tsconfig.json
```

## 常用命令

```bash
pnpm dev          # 开发服务器
pnpm build        # 生产构建（tsc -b && vite build && pnpm check:bundle）
pnpm test --run   # 运行测试
pnpm exec vite preview  # 预览构建产物
```

## 与 Gateway 对接

Dashboard 通过以下方式与 Gateway 通信：

- HTTP REST API: `/api/v1/*`
- WebSocket: `/ws/dashboard` (dashboard 管理流)

开发时，Vite 分别将 `/api` 和 `/ws` 代理到 `http://localhost:58123` 和 `ws://localhost:58123`。

## 构建产物

构建后的 SPA 输出到 `web/dist/`，通过 hatch_build.py 打包进 wheel：

```
echo_agent/_bundled/dashboard/index.html
```

源码开发者可用 `echo-agent dashboard build` 构建；已打包 wheel 内置 Dashboard，运行不需要 Node/pnpm。

## 测试

```bash
pnpm test --run     # 单次运行
pnpm test           # watch 模式
```

使用 Vitest + @testing-library/react + jsdom 环境。
