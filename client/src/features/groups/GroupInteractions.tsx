import { Button as MaiaButton } from "@/components/ui/button";
import { useRef, useState } from "react";
import { PermissionInlineCard } from "@/components/PermissionDialog";
import { QuestionInlineCard } from "@/components/QuestionInlineCard";
import { agentResolvePlanApproval, type PlanApprovalOutcome } from "@/lib/agent-client";
import { refreshPendingPlanApprovals } from "@/lib/session-interactions";
import { usePermissionStore } from "@/stores/permission-store";
import { useQuestionStore } from "@/stores/question-store";
import { useSessionStore } from "@/stores/session-store";

export function GroupInteractions({ member, session, onToast }: { member: string; session: string; onToast?: (message: string) => void }) {
  const permission = usePermissionStore(state => state.queues[session]?.[0]);
  const question = useQuestionStore(state => state.queues[session]?.[0]);
  const plan = useSessionStore(state => state.transcripts[session]?.planApprovals?.[0]);
  const [planDecision, setPlanDecision] = useState<{ requestId: string; pending: boolean; error?: string }>();
  const pendingPlans = useRef(new Set<string>());
  const decision = planDecision?.requestId === plan?.requestId ? planDecision : undefined;

  const resolvePlan = async (requestId: string, outcome: PlanApprovalOutcome) => {
    if (pendingPlans.current.has(requestId)) return;
    pendingPlans.current.add(requestId);
    setPlanDecision({ requestId, pending: true });
    let error: string | undefined;
    try {
      const acknowledged = await agentResolvePlanApproval(requestId, outcome);
      const state = useSessionStore.getState();
      if (state.transcripts[session]) state.dismissPlanApproval(requestId, session);
      if (!acknowledged) {
        onToast?.("此方案的审批请求已结束。");
        void refreshPendingPlanApprovals(session);
      }
    } catch (reason) {
      error = String(reason).replace(/^Error:\s*/, "");
    } finally {
      pendingPlans.current.delete(requestId);
      setPlanDecision(current => current?.requestId === requestId ? { requestId, pending: false, error } : current);
    }
  };

  if (!permission && !question && !plan) return null;
  return <section className="group-interaction" id={`group-interaction-${session}`}>
    <strong>{member} 需要你处理</strong>
    <PermissionInlineCard sessionId={session} groupScope />
    <QuestionInlineCard sessionId={session} />
    {plan && <div aria-busy={decision?.pending ?? false}>
      <h3>执行方案</h3>
      <pre>{plan.planContent}</pre>
      {decision?.error && <p className="groups-error" role="alert">{decision.error}</p>}
      <MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={decision?.pending}
        onClick={() => void resolvePlan(plan.requestId, "approved")}>批准方案</MaiaButton>
      <MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={decision?.pending}
        onClick={() => void resolvePlan(plan.requestId, "cancelled")}>退回方案</MaiaButton>
    </div>}
  </section>;
}
