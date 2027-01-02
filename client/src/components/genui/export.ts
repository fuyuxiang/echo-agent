import type { WidgetRecord } from "./protocol";
export async function offlineHtml(record: WidgetRecord) {
  const { shell, worker, css } = await import("virtual:echo-genui-offline");
  const payload = JSON.stringify({
    spec: record.spec,
    state: record.state,
    worker: record.spec.mode === "sandbox" ? worker : "",
  }).replace(/</g, "\\u003c");
  return (
    '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; worker-src blob:; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'\">" +
    "<title>Echo · 离线交互内容</title><style>body{font:14px system-ui;margin:24px auto;padding:0 16px;max-width:960px}footer{margin-top:22px;color:#667}</style><style>" +
    css +
    '</style><div id="app"></div><script id="data" type="application/json">' +
    payload +
    "</script><script>" +
    shell.replace(/<\/script/gi, "<\\/script") +
    "</script></html>"
  );
}
