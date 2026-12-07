import { useEffect, useRef } from "react";
import { ArrowRight } from "lucide-react";
import artwork from "@/assets/assistant-welcome.webp";
import { Button } from "./Button";

export function AssistantWelcome({ onContinue }: { onContinue: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);

  return (
    <section className="assistant-welcome" aria-labelledby="assistant-welcome-title">
      <div className="assistant-welcome__content">
        <div className="assistant-welcome__art">
          <img src={artwork} alt="" width={512} height={512} />
        </div>
        <h1 id="assistant-welcome-title" ref={heading} tabIndex={-1}>认识你的 EchoPilot 助理</h1>
        <p className="assistant-welcome__description">我可以帮你安排任务、<wbr />跟进进度，<wbr />也能找回之前的成果。</p>
        <Button className="assistant-welcome__continue" variant="primary" size="large" onClick={onContinue}>
          继续<ArrowRight size={17} aria-hidden="true" />
        </Button>
        <p className="assistant-welcome__note">下一步可以设置助理偏好。</p>
      </div>
    </section>
  );
}
