# Dashboard Development

Work in `echo-agent-runtime/web/` to build and test the React dashboard. Start the commands below in `echo-agent-runtime/` with Node.js 24 and the pnpm version pinned in `web/package.json`.

## Tech Stack

- React 19, TypeScript 5.7, Vite 6
- Tailwind CSS 4, Zustand 5, React Router 8
- i18next, Recharts, @dnd-kit
- Vitest 4 + Testing Library

## Setup

```bash
cd web
pnpm install --frozen-lockfile
pnpm dev    # Start dev server with HMR
```

Open the local URL printed by Vite. The default port is `5173`. Vite proxies `/api` and `/ws` to Gateway on `http://localhost:58123` and `ws://localhost:58123`, respectively.

## Directory layout

```text
web/
├── src/
│   ├── components/     # Shared components
│   ├── pages/          # Route views
│   ├── stores/         # Zustand stores
│   ├── hooks/          # Custom React hooks
│   ├── i18n/           # Translations
│   └── lib/            # API client and utilities
├── package.json
├── pnpm-lock.yaml
├── vite.config.ts
└── tsconfig.json
```

## Commands

```bash
pnpm dev          # Dev server
pnpm build        # Production build (tsc -b && vite build && pnpm check:bundle)
pnpm test --run   # Run tests
pnpm exec vite preview  # Preview the production build
```

## Gateway integration

The Dashboard uses two Gateway endpoints.

- HTTP REST API: `/api/v1/*`
- WebSocket: `/ws/dashboard` (dashboard management stream)

## Build Output

Built SPA goes to `web/dist/`, bundled into the wheel at `echo_agent/_bundled/dashboard/index.html` by `hatch_build.py`.

Source developers can build with `echo-agent dashboard build`. Release wheels bundle the Dashboard and need no Node/pnpm at runtime.

## Testing

```bash
pnpm test --run     # Single run
pnpm test           # Watch mode
```

Uses Vitest + @testing-library/react with jsdom environment.
