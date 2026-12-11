import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "../../src/components/Button";
import { Select } from "../../src/components/Select";
import { useAppDialog } from "../../src/components/AppDialog";
import { WorkspaceStart } from "../../src/components/workspace-panel/WorkspaceStart";
import "../../src/styles/index.css";

const query = new URLSearchParams(location.search);
document.documentElement.dataset.theme = query.get("theme") ?? "light";
document.documentElement.style.colorScheme = query.get("theme") ?? "light";
document.documentElement.style.fontSize = `${16 * Number(query.get("font") ?? 13) / 13}px`;

function FocusReview() {
  const [result, setResult] = useState("");
  const [value, setValue] = useState("first");
  const { requestConfirmation, dialog } = useAppDialog();
  return <main className="app" style={{ height: "100%", overflow: "auto", padding: 24, display: "block" }}>
    <h1>交互焦点检查</h1>
    <section style={{ maxWidth: 680 }}>
      <WorkspaceStart onView={setResult} onFile={setResult} onWeb={setResult} />
    </section>
    <section style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 16, marginTop: 24 }}>
      <Button onClick={() => requestConfirmation({ title: "确认操作", description: "检查弹窗焦点与返回路径。", action: () => setResult("confirmed") })}>打开确认框</Button>
      <Button onClick={() => setResult("clicked")}>普通操作</Button>
      <Select aria-label="选择范围" value={value} onChange={event => setValue(event.target.value)}>
        <option value="first">当前工作区</option><option value="second">所有工作区</option>
      </Select>
      <label className="workspace-launcher-customizer__toggle">
        <input type="checkbox" aria-label="显示快捷入口" defaultChecked />
        <span className="workspace-launcher-customizer__check"><span>✓</span></span>
      </label>
      <input className="form-control" aria-label="名称" placeholder="输入名称" />
      <input className="form-control" aria-label="错误名称" aria-invalid="true" defaultValue="错误输入" />
      <textarea className="form-control" aria-label="说明" placeholder="输入说明" />
      <div className="toast toast--stacked" style={{ transform: "none" }}><span>操作已保存</span><button className="toast__close" aria-label="关闭通知">×</button></div>
    </section>
    <p role="status">{result || value}</p>
    {dialog}
  </main>;
}
createRoot(document.getElementById("root")!).render(<FocusReview />);
