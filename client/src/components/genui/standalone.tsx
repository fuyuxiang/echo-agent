import { createRoot } from "react-dom/client";
import { useState } from "react";
import { Surface } from "./Surface";
import type { WidgetRecord } from "./protocol";

const {
  spec,
  state: initial,
  worker,
} = JSON.parse(document.getElementById("data")!.textContent!) as WidgetRecord & { worker: string };
function offlineWorker() {
  const url = URL.createObjectURL(new Blob([worker], { type: "text/javascript" }));
  try {
    return new Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}
function App() {
  const [state, setState] = useState(initial);
  const [error, fail] = useState("");
  const [draft, setDraft] = useState("");
  const [version, reset] = useState(0);
  return (
    <main>
      <h2>{spec.title}</h2>
      <p>{spec.description}</p>
      {error ? (
        <p>
          {spec.fallbackText} · {error}
        </p>
      ) : (
        <Surface
          key={version}
          spec={spec}
          state={state}
          onState={setState}
          onPrompt={setDraft}
          onFailure={fail}
          workerFactory={offlineWorker}
        />
      )}
      <footer>
        <button
          onClick={() => {
            setState(spec.initialState || {});
            fail("");
            reset(version + 1);
            setDraft("");
          }}
        >
          重置
        </button>
        　Echo · 离线交互内容
      </footer>
      {draft && <p>可复制到 Echo 继续提问　{draft}</p>}
    </main>
  );
}
createRoot(document.getElementById("app")!).render(<App />);
