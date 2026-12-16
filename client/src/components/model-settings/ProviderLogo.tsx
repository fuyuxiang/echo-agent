import { Plug } from "lucide-react";
import claude from "@/assets/model-providers/claude.svg";
import deepseek from "@/assets/model-providers/deepseek.svg";
import kimi from "@/assets/model-providers/kimi.svg";
import minimax from "@/assets/model-providers/minimax.svg";
import openai from "@/assets/model-providers/openai.svg";
import qwen from "@/assets/model-providers/qwen.svg";
import zhipu from "@/assets/model-providers/zhipu.svg";
import type { ServiceKind } from "./provider-presets";

const logos: Record<ServiceKind, string | null> = {
  anthropic: claude,
  deepseek,
  kimi,
  minimax,
  openai,
  qwen,
  zhipu,
  custom: null,
  custom_anthropic: null,
};

export function ProviderLogo({ kind, size = 26 }: { kind: ServiceKind; size?: number }) {
  const src = logos[kind];
  return src
    ? <img className="provider-logo" src={src} width={size} height={size} alt="" draggable={false} />
    : <Plug className="provider-logo" size={size} strokeWidth={1.8} aria-hidden="true" />;
}
