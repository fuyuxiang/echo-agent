"""Approval and security gate for tool calls."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

from loguru import logger

from echo_agent.agent.degraded_notice import (
    REASON_APPROVAL_DELIVERY_FAILED,
    REASON_APPROVAL_TIMEOUT,
    REASON_APPROVAL_UNAVAILABLE,
    notice_for,
)
from echo_agent.tools import ToolResult
from echo_agent.bus.delivery import DeliveryResult, DeliveryStage
from echo_agent.bus.events import InboundEvent, OutboundEvent
from echo_agent.bus.queue import MessageBus
from echo_agent.config.schema import Config
from echo_agent.models.inference import InferenceController
from echo_agent.permissions.allowlist import ApprovalAllowlist, ApprovalLevel, build_pattern_key
from echo_agent.permissions.manager import ApprovalManager, ApprovalStatus
from echo_agent.security.guards import GuardDecision, evaluate_tool_call
from echo_agent.security.risk_classifier import RiskLevel, classify_risk


APPROVAL_SOURCE_HUMAN = "human"
APPROVAL_SOURCE_AUTO = "auto"

# Channel stand-in for a call made on behalf of a worker (delegate/spawn) rather
# than by a human turn. Deliberately not a real channel name and not "": it must
# not match _INTERACTIVE_CHANNELS (no keyboard behind it), must not match
# trusted_channels, and must be recognisable in denial messages. Nothing sends to
# it — it only ever flows into approval decisions.
_NESTED_CHANNEL = "worker:nested"


@dataclass
class ApprovalCheck:
    denial: ToolResult | None = None
    approved_actions: frozenset[str] = frozenset()
    notify_user: bool = False
    notice: str = ""
    # A terminal denial must end this inference turn after the tool result is
    # paired and persisted. Approval timeout/delivery failure has deterministic
    # user-facing copy; asking the LLM to paraphrase it produced contradictory
    # instructions and false claims that IM channels cannot use slash commands.
    terminal: bool = False
    # Which kind of decision let this call through — see
    # ToolExecutionContext.approval_source. Defaults to "auto" so any new
    # policy-based pass added later is conservative by construction: only the
    # manual-approval path may claim a human looked at the call.
    approval_source: str = APPROVAL_SOURCE_AUTO


class ApprovalGate:
    """Combines risk classification, channel trust, smart approval, and manual approval."""

    def __init__(
        self,
        *,
        config: Config,
        approval: ApprovalManager,
        inference: InferenceController,
        bus: MessageBus,
        provider: Any = None,
        allowlist: ApprovalAllowlist | None = None,
        registry: Any = None,
        router: Any = None,
        cognitive_emitter: Any = None,
        turn_run_store: Any = None,
        harness_runtime: Any = None,
    ):
        self._config = config
        self._approval = approval
        self._inference = inference
        self._bus = bus
        self._provider = provider
        self._allowlist = allowlist or ApprovalAllowlist()
        self._router = router
        self._cog = cognitive_emitter
        self._turn_runs = turn_run_store
        self._harness = harness_runtime
        if harness_runtime is not None and hasattr(approval, "bind_runtime"):
            approval.bind_runtime(harness_runtime)
        # The registry lets the gate read a tool's *declared* risk_level (e.g.
        # MCP tools classify destructiveHint → EXEC at adapter construction).
        # Without it, dynamic tools fall through to the WRITE default and skip
        # approval entirely.
        self._registry = registry

    def verify_artifact_approval(
        self, request_id: str, tool_name: str, arguments: dict[str, Any],
    ) -> tuple[bool, str]:
        """Check a persisted approval survives restart and still matches the artifact."""
        checker = getattr(self._approval, "check_reusable", None)
        if checker is None:
            return False, "unsupported"
        valid, reason, _record = checker(request_id, arguments, tool_name=tool_name)
        return bool(valid), str(reason)

    def clear_session(self, session_key: str) -> None:
        """Drop reset-bounded grants while retaining permanent approvals.

        The allowlist owns the persistence distinction: ``SESSION`` and
        ``SESSION_ALL`` entries live only in its per-session map, whereas
        ``ALWAYS`` entries also live in the permanent set.  Routing reset through
        this public hook keeps AgentLoop from reaching into gate internals.
        """
        self._allowlist.clear_session(session_key)

    async def check(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        sender_id: str,
        *,
        channel: str = "",
        event: InboundEvent | None = None,
        running: bool = True,
        unattended: bool = False,
        cron_authorized: bool = False,
        nested: bool = False,
        run_id: str = "",
        step_id: int = 0,
    ) -> ApprovalCheck:
        """Decide whether this tool call may proceed.

        ``unattended`` / ``cron_authorized`` let a caller that holds no
        InboundEvent — the delegate/spawn worker executor — still state the trust
        facts of the turn that dispatched it. When ``event`` is given its typed
        fields win; these parameters are the no-event path. Both default False so
        an older caller claims nothing.

        ``nested=True`` marks a call made on behalf of a worker rather than by a
        human turn. It suppresses the interactive-channel shortcuts: a worker has
        no keyboard to answer a prompt, so treating its ``channel=""`` as a local
        cli session (which ``_INTERACTIVE_CHANNELS`` does) was what let a worker's
        exec auto-approve while the same call from the parent needed consent.
        """
        approval_cfg = self._config.permissions.approval
        # An explicit operator denial is a hard rule, including for low-risk
        # tools, trusted/CLI callers, unattended grants and approval mode off.
        # Checking only in the manual flow let every earlier convenience pass
        # silently override the configured deny list.
        if tool_name in approval_cfg.auto_deny:
            return ApprovalCheck(ToolResult(
                success=False,
                error=f"Tool '{tool_name}' auto-denied by approval policy.",
            ))
        # A nested call carries the parent's channel for *provenance* (denial
        # messages, unattended fallback), but it must never inherit that
        # channel's pass-through privileges. Both cli_auto_approve and
        # trusted_channels exist to smooth out work a human is watching; a worker
        # is not watched by anyone. Rewriting unconditionally — not just for
        # _INTERACTIVE_CHANNELS — is what keeps a trusted_channels entry (e.g.
        # "telegram") from waving a worker's exec through Step 8.
        effective_channel = _NESTED_CHANNEL if nested else channel

        guard = evaluate_tool_call(self._config, tool_name, arguments)
        if guard.denied:
            return ApprovalCheck(ToolResult(
                success=False,
                error=f"Tool '{tool_name}' blocked by security policy: {guard.reason}",
                metadata={"guard_pattern": guard.pattern_key},
            ))

        if self._requires_elevated(tool_name) and not self._elevated_allowed(effective_channel, sender_id):
            return ApprovalCheck(ToolResult(
                success=False,
                error=(
                    f"Tool '{tool_name}' requires elevated execution rights for the configured "
                    "executor/security policy."
                ),
                metadata={"requires_elevated": True},
            ))

        # Step 3: Risk classification — fall back to a dynamic tool's *declared*
        # risk_level (e.g. MCP destructiveHint→EXEC) when it isn't in the static
        # map, so dynamic tools no longer slip through as the WRITE default.
        declared_risk = ""
        if self._registry is not None:
            tool = self._registry.get(tool_name)
            if tool is not None:
                declared_risk = getattr(tool, "risk_level", "") or ""
        risk = classify_risk(tool_name, arguments, tool_risk_level=declared_risk)

        # Approved-pass: any path that lets the call through must tell the tool
        # which actions were approved. The tool's own guard (e.g. CodeExecTool)
        # re-checks exec/code policy and blocks unless ctx.approved_actions
        # contains the action — so returning an empty ApprovalCheck() here would
        # silently fail EXEC tools even though the gate "approved" them.
        def _approved() -> ApprovalCheck:
            return ApprovalCheck(approved_actions=self._approved_actions(tool_name, guard))

        session_key = event.session_key if event else ""
        pattern_key = build_pattern_key(tool_name, arguments)

        # Step 4: Unattended calls are decided in ONE place.
        #
        # "Nobody is watching" is a property of the caller, not a stage in this
        # pipeline — but it used to sit at Step 11, below five independent passes
        # that each let unattended work through on their own terms: WRITE fell
        # through unconditionally (so a cron job with no grant still got
        # write_file / edit_file / patch / memory / notify — and the
        # cron_authorized WRITE branch in _resolve_unattended was dead code),
        # and auto_approve / trusted_channels / mode="off" / a persisted
        # allowlist entry each waved EXEC or DANGEROUS past the per-job check.
        # Fixing them one at a time is a losing game: every future pass added
        # above the check is the next hole.
        #
        # Routing unattended calls here first collapses those five implicit
        # bypasses into one documented switch (unattended_policy), and gives
        # `allow_safe` a real meaning: it is now the escape hatch for anyone who
        # wants the old permissive behaviour, statable in one sentence.
        #
        # The interactive-only passes below are deliberately NOT consulted for
        # these calls. A user adding "exec" to auto_approve, or trusting a
        # channel, is smoothing out their own interactive work — they are not
        # handing that authority to a job that fires at 3am with nobody there.
        # Unattended-ness is a fact about the ORIGIN, so this reads the real
        # channel rather than the nested sentinel: a worker dispatched by a cron
        # turn must still be recognised as unattended via the cron/scheduler
        # fallback, even when the parent event's typed flag did not reach us.
        if self._is_unattended(event, channel, unattended=unattended):
            # A board question is persisted on the task for an administrator to
            # answer. It grants no tool permissions and sends no external message.
            if tool_name == "clarify" and event is not None and event.channel == "task":
                return _approved()
            if risk == RiskLevel.READ_ONLY:
                return _approved()
            return self._resolve_unattended(
                tool_name, risk, session_key, pattern_key, guard, event,
                cron_authorized=cron_authorized,
            )

        # Step 5: READ_ONLY and WRITE always pass — they are protected by sandbox/path restrictions
        if risk in (RiskLevel.READ_ONLY, RiskLevel.WRITE):
            return _approved()

        # Step 6: Explicit auto_approve list
        if tool_name in approval_cfg.auto_approve:
            return _approved()

        # Steps 7-8 are interactive conveniences: both rest on "a human is
        # watching this channel and will notice". A worker is watched by nobody,
        # so neither applies to a nested call. Gating on the `nested` flag rather
        # than on the sentinel's spelling means an operator who happens to list
        # "worker:nested" in trusted_channels cannot reopen the containment.
        if not nested:
            # Step 7: CLI auto-approve. Unattended calls never reach here (Step 4),
            # so this is always a human-at-the-keyboard session.
            #
            # DANGEROUS is excluded even with a human present. The
            # premise of cli_auto_approve is smoothing out *repetitive, low-stakes*
            # work; a DANGEROUS tool creates persistent state that outlives the turn
            # (a cron job that will run unattended and carries its own grant, an
            # installed skill). cronjob.execute() documented "only reached after the
            # human approved this specific call" and signed a `tui-approval` grant on
            # that basis — but this step made that untrue by default
            # (profile=personal_cli + cli_auto_approve=True ship as defaults), so the
            # model could mint a valid unattended grant nobody ever saw. A one-off
            # convenience must not buy a persistent privilege: these land on the
            # manual prompt, which is exactly where the user sees what they grant.
            if self._should_auto_approve_cli(effective_channel) and risk != RiskLevel.DANGEROUS:
                return _approved()

            # Step 8: Channel trust — EXEC level auto-approved on trusted channels
            if risk == RiskLevel.EXEC and self._is_trusted_channel(effective_channel):
                return _approved()

        # Step 9: Approval mode "off" — bypass everything except hard blocks
        if approval_cfg.mode == "off":
            return _approved()

        # Step 10: Check if this tool actually requires approval
        if not self._approval_required(tool_name, guard, risk):
            return _approved()

        # Step 11: Allowlist check (EXEC and DANGEROUS)
        # The write path (ApprovalAllowlist.approve) records an "always" grant for
        # ANY risk level, but historically this read path only honoured it for
        # EXEC — so a permanent grant for a DANGEROUS tool (e.g. tool:cronjob) was
        # written to disk yet never matched, and the user kept getting re-prompted
        # despite choosing "always". Honour the grant for DANGEROUS too. The
        # Step-1 static guard has already hard-blocked genuinely destructive
        # patterns above, so this respects the user's explicit persistent consent
        # without weakening those hard blocks.
        if risk in (RiskLevel.EXEC, RiskLevel.DANGEROUS) and self._allowlist.is_approved(session_key, pattern_key):
            return _approved()

        # Step 12: Smart approval (EXEC level only)
        if risk == RiskLevel.EXEC and approval_cfg.mode == "smart" and self._provider:
            verdict = await self._run_smart_approval(tool_name, arguments, guard)
            if verdict == "approve":
                self._allowlist.approve(session_key, pattern_key, ApprovalLevel.SESSION)
                return _approved()
            if verdict == "deny":
                return ApprovalCheck(ToolResult(
                    success=False,
                    error=f"Smart approval denied '{tool_name}': {guard.reason or 'assessed as dangerous'}",
                ))
            if verdict == "unavailable":
                # Provider outage: fail closed but tell the user, instead of
                # falling through to a blocking manual wait that times out
                # silently. See spec 2.1.
                return ApprovalCheck(
                    denial=ToolResult(
                        success=False,
                        error=f"Approval system unavailable for '{tool_name}' (provider outage).",
                    ),
                    notify_user=True,
                    notice=notice_for(REASON_APPROVAL_UNAVAILABLE),
                )

        # Step 13: Manual approval flow
        approved_actions = self._approved_actions(tool_name, guard)
        if nested:
            # A worker cannot be the subject of an approval prompt: it holds no
            # InboundEvent, so _publish_approval_request has nowhere to send the
            # request, and nobody would answer it. Waiting anyway would park the
            # worker for the full wait_timeout_seconds (300s by default) and then
            # fail — the user sees a long stall and no explanation.
            #
            # Refuse immediately instead. The worker gets a clear error it can
            # report back to the orchestrator, which can then either do the work
            # itself (where the turn's own event CAN carry a prompt) or tell the
            # user what needs approving. Fail-closed without the stall.
            return ApprovalCheck(ToolResult(
                success=False,
                error=(
                    f"Tool '{tool_name}' requires human approval and cannot be "
                    "approved inside a delegated worker. Run it directly in the "
                    "conversation, where the approval prompt can be answered."
                ),
                metadata={"nested_approval_refused": True},
            ))
        return await self._manual_approval_flow(
            tool_name, arguments, sender_id, effective_channel, event, running,
            guard, approved_actions, session_key, pattern_key, risk,
            run_id=run_id, step_id=step_id,
        )

    async def _run_smart_approval(
        self, tool_name: str, arguments: dict[str, Any], guard: GuardDecision,
    ) -> str:
        from echo_agent.security.smart_approval import smart_approve
        command = str(arguments.get("command", "") or arguments.get("code", "") or arguments)
        description = guard.reason or f"tool '{tool_name}' requires approval"
        model = self._config.permissions.approval.smart_model
        return await smart_approve(tool_name, command, description, self._provider, model=model, router=self._router)

    async def _sync_decision(self, request_id: str) -> None:
        if isinstance(self._approval, ApprovalManager):
            await self._approval.sync_decision(request_id)

    async def _manual_approval_flow(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        sender_id: str,
        channel: str,
        event: InboundEvent | None,
        running: bool,
        guard: GuardDecision,
        approved_actions: frozenset[str],
        session_key: str,
        pattern_key: str,
        risk: RiskLevel = RiskLevel.EXEC,
        *,
        run_id: str = "",
        step_id: int = 0,
    ) -> ApprovalCheck:
        wait_timeout = getattr(
            getattr(getattr(self._config, "permissions", None), "approval", None),
            "wait_timeout_seconds", 300,
        )
        ttl_seconds = float(wait_timeout) if isinstance(wait_timeout, (int, float)) and not isinstance(wait_timeout, bool) else 300.0
        if getattr(self._approval, "durable_store", None) is not None:
            ttl = getattr(getattr(self._config, "harness", None), "approval_ttl_seconds", None)
            if isinstance(ttl, (float, int)) and not isinstance(ttl, bool):
                ttl_seconds = float(ttl)
        approval_req = self._approval.request_approval(
            tool_name, tool_name=tool_name, params=arguments, user_id=sender_id,
            expires_in_seconds=ttl_seconds,
            run_id=run_id,
            step_id=step_id,
            # Tags the request with its conversation so a channel disconnect can
            # release it instead of leaving this turn parked for the full
            # wait_timeout_seconds with the session lock held.
            session_key=session_key,
            # Reaching this flow means step 10 already found the call needs
            # approval, so instruct the manager rather than asking it again: its
            # default_policy="approve" fallback would otherwise return an
            # already-APPROVED request for any tool missing from
            # ``require_approval``, making that name list the real gate instead
            # of the risk tier. Explicit auto_approve / prior "always" grants are
            # checked ahead of this inside request_approval and still win.
            require=True,
        )
        initial_status = approval_req.status
        if initial_status == ApprovalStatus.DENIED:
            return ApprovalCheck(ToolResult(
                success=False,
                error=f"Tool '{tool_name}' denied by approval policy: {approval_req.reason}",
            ))
        if initial_status == ApprovalStatus.APPROVED:
            # Explicit prior rule/always-grant approval: no human is answering
            # this prompt, so provenance stays "auto".
            return ApprovalCheck(approved_actions=approved_actions)
        if initial_status == ApprovalStatus.PENDING and getattr(self._approval, "durable_store", None) is not None:
            try:
                await self._approval.register_durable_request(approval_req, ttl_seconds=ttl_seconds)
            except Exception as e:
                logger.debug("Durable approval registration failed for {}: {}", tool_name, e)
        if event is not None:
            try:
                delivery = await self._publish_approval_request(
                    event, approval_req.id, tool_name, guard, pattern_key, arguments, risk
                )
            except BaseException:
                self._approval.deny(approval_req.id, reason="approval delivery interrupted", decided_by="system")
                await self._sync_decision(approval_req.id)
                raise
            # MessageBus always returns DeliveryResult in production. Keep None
            # compatible with lightweight third-party/test buses written before
            # receipts existed, but require a real platform receipt whenever one
            # is available: ACCEPTED can mean the channel intentionally skipped
            # this non-final event, which is exactly how weixin lost prompts.
            if (
                isinstance(delivery, DeliveryResult)
                and delivery.stage is not DeliveryStage.DELIVERED
            ):
                detail = delivery.error or delivery.stage.value
                self._approval.deny(
                    approval_req.id,
                    reason=f"approval prompt delivery failed: {detail}",
                    decided_by="system",
                )
                await self._sync_decision(approval_req.id)
                return ApprovalCheck(
                    denial=ToolResult(
                        success=False,
                        error=(
                            f"Approval prompt for '{tool_name}' was not delivered; "
                            "the action was cancelled."
                        ),
                        metadata={"approval_request_id": approval_req.id},
                    ),
                    notify_user=True,
                    notice=notice_for(
                        REASON_APPROVAL_DELIVERY_FAILED,
                        tool=tool_name,
                        request_id=approval_req.id,
                    ),
                    terminal=True,
                )

        if not running and self._is_interactive_channel(channel):
            return ApprovalCheck(ToolResult(
                success=False,
                error=(
                    f"Approval required before executing '{tool_name}'. "
                    f"Request id: {approval_req.id}."
                ),
                metadata={"approval_request_id": approval_req.id},
            ))

        if self._turn_runs is not None and event is not None:
            try:
                await self._turn_runs.mark_activity(
                    event.event_id, status="waiting_approval", current_tool=tool_name,
                )
            except Exception as e:
                logger.debug("Approval wait ledger write failed: {}", e)
        try:
            decided = await self._approval.wait_for_decision(
                approval_req.id,
                timeout_seconds=self._config.permissions.approval.wait_timeout_seconds,
            )
        except asyncio.CancelledError:
            self._approval.deny(approval_req.id, reason="approval cancelled", decided_by="system")
            raise
        finally:
            await self._sync_decision(approval_req.id)
            if self._turn_runs is not None and event is not None:
                try:
                    await self._turn_runs.mark_activity(
                        event.event_id, status="running", current_tool="",
                    )
                except Exception as e:
                    logger.debug("Approval resume ledger write failed: {}", e)
        if decided and decided.status == ApprovalStatus.APPROVED:
            level = self._parse_approval_level(decided.reason)
            self._record_approval(session_key, pattern_key, level)
            # The one path where a person saw THIS call's details and said yes.
            # Tools that mint persistent privileges (cronjob's unattended grant)
            # key off this; every other pass above is policy, not consent.
            return ApprovalCheck(
                approved_actions=approved_actions,
                approval_source=APPROVAL_SOURCE_HUMAN,
            )
        if decided and decided.status == ApprovalStatus.DENIED:
            return ApprovalCheck(ToolResult(
                success=False,
                error=f"Tool '{tool_name}' denied: {decided.reason}",
                metadata={"approval_request_id": approval_req.id},
            ))
        return ApprovalCheck(
            denial=ToolResult(
                success=False,
                error=(
                    f"Approval timed out for '{tool_name}'. "
                    f"Request id: {approval_req.id} has expired. "
                    "Re-trigger the action to obtain a new approval request."
                ),
                metadata={"approval_request_id": approval_req.id},
            ),
            notify_user=True,
            notice=notice_for(REASON_APPROVAL_TIMEOUT, tool=tool_name, request_id=approval_req.id),
            terminal=True,
        )

    def _describe_action(self, tool_name: str, arguments: dict[str, Any] | None) -> str:
        """A one-line, human-readable summary of what is about to run.

        For shell/code tools the actual command/snippet is what the user needs to
        judge risk — the bare tool name ('exec') tells them nothing. Truncated so
        a huge heredoc can't flood the chat."""
        args = arguments or {}
        raw = ""
        if tool_name in ("exec", "process"):
            raw = str(args.get("command", "")).strip()
        elif tool_name == "execute_code":
            lang = str(args.get("language", "")).strip()
            raw = f"[{lang}] " + str(args.get("code", "")).strip()
        else:
            # Let the tool describe a call whose arguments are a reference to
            # stored state rather than the risk itself. Returns early: such a
            # description is multi-field and bounds its own parts, so the generic
            # one-line collapse and 200-char cut below would drop the last field
            # off the end — for cronjob that is the delivery target, the fact
            # deciding whether an unattended job can message people.
            described = self._describe_via_tool(tool_name, args)
            if described:
                return described
        if not raw:
            # Fall back to a compact key=value view of the args.
            raw = ", ".join(f"{k}={str(v)[:60]}" for k, v in args.items()) or tool_name
        raw = " ".join(raw.split())  # collapse newlines/whitespace to one line
        return raw if len(raw) <= 200 else raw[:200] + " …(截断)"

    # A described call may span several fields; cap each so one long instruction
    # cannot push the rest out of a chat message.
    _APPROVAL_FIELD_MAX = 160
    _APPROVAL_FIELDS_MAX = 8

    def _describe_via_tool(self, tool_name: str, args: dict[str, Any]) -> str:
        """Ask the tool to describe its own call, for the prompt only.

        Guarded end to end: this produces a display string, so no approval
        decision may depend on whether the tool could describe itself. A tool
        that raises, or is not registered, falls back to the generic argument
        rendering — less detail in the prompt, never no prompt.
        """
        if self._registry is None:
            return ""
        try:
            tool = self._registry.get(tool_name)
        except Exception:  # pragma: no cover - display path only
            return ""
        # getattr rather than a direct call: MCP adapters and third-party tools
        # are duck-typed and need not derive from Tool, so the hook may simply
        # not be there. That is not an error worth logging on every prompt.
        describe = getattr(tool, "describe_for_approval", None)
        if not callable(describe):
            return ""
        try:
            described = describe(dict(args))
        except Exception as e:
            logger.warning(
                "Tool '{}' failed to describe itself for approval: {}", tool_name, e,
            )
            return ""
        if not isinstance(described, str) or not described.strip():
            return ""
        lines = [" ".join(line.split()) for line in described.splitlines()]
        kept = [line for line in lines if line][: self._APPROVAL_FIELDS_MAX]
        return "\n".join(
            line if len(line) <= self._APPROVAL_FIELD_MAX
            else line[: self._APPROVAL_FIELD_MAX] + " …(截断)"
            for line in kept
        )

    async def _publish_approval_request(
        self,
        event: InboundEvent,
        request_id: str,
        tool_name: str,
        guard: GuardDecision,
        pattern_key: str,
        arguments: dict[str, Any] | None = None,
        risk: RiskLevel = RiskLevel.EXEC,
    ) -> DeliveryResult | None:
        reason = guard.reason or "审批策略要求确认"
        action = self._describe_action(tool_name, arguments)
        # The scope wording is written out in full so the user knows exactly what
        # each choice grants — the old "同类操作" was ambiguous about whether it
        # meant this one command or every command.
        family = pattern_key.split(":", 1)[0] if ":" in pattern_key else ""
        cmd_name = pattern_key.split(":", 1)[1] if ":" in pattern_key else pattern_key
        lines = [
            f"⚠️ 需要确认执行  (风险: {risk.value.upper()})",
            f"工具: {tool_name}",
            f"操作: {action}",
            f"原因: {reason}",
            "",
            "回复其一:",
            f"  /approve {request_id}          仅本次",
        ]
        # "approve all" only makes sense (and is only honoured) for EXEC-family
        # shell work — don't advertise it for DANGEROUS tools like cronjob.
        if family in self._SESSION_ALL_FAMILIES:
            lines.append(
                f"  /approve {request_id} all      本轮任务全放行:本会话内所有命令自动执行(推荐,省去逐条确认)"
            )
            lines.append(
                f"  /approve {request_id} session  本会话内只放行相同命令({cmd_name})"
            )
        else:
            lines.append(
                f"  /approve {request_id} session  本会话内放行相同操作"
            )
        lines.append(
            f"  /approve {request_id} always   永久放行相同操作({cmd_name}),写入磁盘"
        )
        lines.append(f"  /deny {request_id} [原因]      拒绝")
        text = "\n".join(lines)
        out = OutboundEvent.text_reply(
            channel=event.channel,
            chat_id=event.chat_id,
            text=text,
            reply_to_id=event.reply_to_id,
            # Approval prompts are NOT terminal — they are interactive prompts
            # that happen to look like a message. Marking them ``final`` would
            # claim the target in the delivery ledger, and the user's real
            # answer after /approve would be suppressed as a duplicate. The
            # default message_kind="final" therefore bypasses this: it is the
            # wrong default for an interactive prompt.
            is_final=False,
            message_kind="approval_prompt",
        )
        out.metadata = dict(event.metadata)
        out.metadata["_approval_request"] = True
        out.metadata["_inbound_event_id"] = event.event_id
        delivery = await self._bus.publish_outbound(out)
        # Additive: emit an interactive approval frame for an attached cli TUI.
        # Fires AFTER the text publish and never changes approval outcome.
        # Gate before building the params dict so IM channels pay nothing.
        if self._cog is not None and self._cog.active(event):
            await self._cog.emit(
                event, "approval_request",
                {"request_id": request_id, "action": tool_name, "tool": tool_name,
                 "params": {k: str(v)[:120] for k, v in (arguments or {}).items()},
                 "risk": reason},
                f"⚠️ 需要确认: {tool_name}",
            )
        return delivery

    def _approval_required(self, tool_name: str, guard: GuardDecision, risk: RiskLevel) -> bool:
        approval_cfg = self._config.permissions.approval
        if tool_name in approval_cfg.auto_deny:
            return True
        if guard.needs_approval:
            return True
        if self._inference.needs_confirmation(tool_name):
            return True
        if tool_name in approval_cfg.require_approval:
            return True
        if risk in (RiskLevel.EXEC, RiskLevel.DANGEROUS):
            return True
        return False

    # Channels that denote a local, human-at-the-keyboard session. The cli
    # attaches OVER the gateway, so its channel is "gateway:cli" — leaving that
    # spelling out sends attached cli into the unattended/manual-approval paths
    # and defeats cli_auto_approve. Both auto-approve and interactive checks read
    # this one set so they can never drift apart again (the earlier bug: only
    # _is_interactive_channel had been fixed to include "gateway:cli").
    _INTERACTIVE_CHANNELS = frozenset({"cli", "direct", "", "gateway:cli"})

    def _should_auto_approve_cli(self, channel: str) -> bool:
        approval_cfg = self._config.permissions.approval
        return (
            self._config.security.profile == "personal_cli"
            and approval_cfg.cli_auto_approve
            and channel in self._INTERACTIVE_CHANNELS
        )

    def _is_trusted_channel(self, channel: str) -> bool:
        return channel in self._config.permissions.approval.trusted_channels

    @classmethod
    def _is_interactive_channel(cls, channel: str) -> bool:
        """Local human-at-keyboard session. cli attaches over the gateway, so its
        channel is 'gateway:cli'; the bare {'cli','direct',''} check would misroute
        it into unattended/auto paths."""
        return channel in cls._INTERACTIVE_CHANNELS

    def _is_unattended(
        self, event: InboundEvent | None, channel: str, *, unattended: bool = False,
    ) -> bool:
        # Read the typed trust field, never metadata: only a trusted producer
        # (scheduler/delivery.py) can set event.unattended, whereas metadata is
        # attacker-influenced on external channels. The channel fallback keeps
        # the bare cron/scheduler pseudo-channels unattended even if a caller
        # somehow constructed the event without the flag.
        #
        # ``unattended`` is the no-event path: a delegate/spawn worker has no
        # InboundEvent but must not lose the fact that the turn dispatching it had
        # nobody watching. Without it a scheduled job's worker looked interactive,
        # which is the opposite of the truth.
        if unattended:
            return True
        if event and event.unattended:
            return True
        return channel in {"cron", "scheduler"}

    def _resolve_unattended(
        self, tool_name: str, risk: RiskLevel, session_key: str, pattern_key: str,
        guard: GuardDecision, event: InboundEvent | None = None,
        *, cron_authorized: bool = False,
    ) -> ApprovalCheck:
        policy = self._config.permissions.approval.unattended_policy
        approved = self._approved_actions(tool_name, guard)
        # Same event-vs-parameter split as _is_unattended: a worker dispatched by
        # an authorized cron job inherits that job's grant, but only because the
        # dispatching turn passed it explicitly. A worker can never manufacture it.
        authorized = cron_authorized or bool(event is not None and event.cron_authorized)

        # Per-job authorization: a cron job only lands in the scheduler because
        # its creation passed the DANGEROUS-tier cronjob approval, which is the
        # human's up-front consent to let this specific job run unattended. When
        # the fired event carries that authorization we allow its WRITE/EXEC work
        # regardless of the global unattended_policy — the Step-1 static guard has
        # already hard-blocked genuinely destructive patterns (rm -rf, fork bombs,
        # denied network, etc.) above, so this is not a blanket exec bypass.
        #
        # DANGEROUS stays denied even when authorized: that prevents an unattended
        # job from creating more cron jobs / installing skills with no human in
        # the loop (a privilege-escalation / recursion vector). The authorization
        # is scoped to the job's own work, not to spawning new privileged state.
        if authorized:
            if risk in (RiskLevel.WRITE, RiskLevel.EXEC):
                return ApprovalCheck(approved_actions=approved)
            # DANGEROUS (and anything else) falls through to the deny below.

        if policy == "allow_safe":
            if risk == RiskLevel.WRITE:
                return ApprovalCheck(approved_actions=approved)
            if risk == RiskLevel.EXEC and self._allowlist.is_approved(session_key, pattern_key):
                return ApprovalCheck(approved_actions=approved)
        return ApprovalCheck(ToolResult(
            success=False,
            error=(
                f"Tool '{tool_name}' requires approval but no user is available "
                f"(unattended mode).{self._unattended_hint(risk, event, authorized=authorized)}"
            ),
        ))

    def _unattended_hint(
        self, risk: RiskLevel, event: InboundEvent | None, *, authorized: bool = False,
    ) -> str:
        """Tell the operator how to fix the denial, in the denial itself.

        Since WRITE is no longer waved through unattended, a job that used to
        quietly work can now be refused — and the bare "requires approval but no
        user is available" gives no clue that a per-job grant is the answer, or
        which job it belongs to. The job id/name live only in the fired event's
        metadata, so this is the last point where they are still in reach."""
        meta = getattr(event, "metadata", None) or {}
        job_id = str(meta.get("job_id", "") or "")
        if not job_id:
            return ""
        job_name = str(meta.get("job_name", "") or "")
        label = f"'{job_name}' ({job_id})" if job_name else job_id
        # DANGEROUS is refused even for an authorized job, so pointing at the
        # authorize command there would be misleading advice.
        if risk == RiskLevel.DANGEROUS:
            return (
                f" 定时任务 {label} 不允许创建定时任务/安装技能等高危操作，"
                "无论是否已授权——这类操作需要人工在场确认。"
            )
        # Every path listed here must be one the reader can actually take. This
        # message is only ever produced by a RUNNING agent, and `echo-agent cron
        # authorize` refuses while the gateway holds the instance lock
        # (cron_cmd._gateway_is_running) — so recommending it unqualified sent
        # people to a command guaranteed to fail in precisely the situation that
        # produced the advice. The gate cannot detect the lock, and should not
        # learn to: coupling an approval decision to process-state probing is
        # worse than the wrong wording. Making every listed path
        # unconditionally true fixes it without that coupling, which is why the
        # in-conversation route leads and the CLI carries its precondition.
        from echo_agent.agent.tools.cronjob import UNAUTHORIZED_HINT

        if authorized:
            return (
                f" 定时任务 {label} 的授权已失效或不覆盖该操作（修改任务内容会使授权失效）。"
                + UNAUTHORIZED_HINT.format(job_id=job_id)
            )
        return (
            f" 定时任务 {label} 未获得无人值守授权。"
            + UNAUTHORIZED_HINT.format(job_id=job_id)
            + "若希望所有任务都能做写入类操作，"
            "可将 permissions.approval.unattended_policy 设为 allow_safe。"
        )

    @staticmethod
    def _approved_actions(tool_name: str, guard: GuardDecision) -> frozenset[str]:
        actions = {tool_name}
        if guard.pattern_key:
            actions.add(guard.pattern_key)
        if guard.approval_action:
            actions.add(guard.approval_action)
        return frozenset(actions)

    # Only these families can be granted session-wide via "approve all". They map
    # to EXEC-risk shell work (build_pattern_key emits exec:/code:/process:). A
    # "tool:*" wildcard is deliberately NOT allowed — that would blanket-approve
    # DANGEROUS tools (cronjob, skill install, spawn) for the session, the exact
    # privilege-escalation / recursion vector the unattended path guards against.
    _SESSION_ALL_FAMILIES = frozenset({"exec", "code", "process"})

    def _record_approval(self, session_key: str, pattern_key: str, level: ApprovalLevel) -> None:
        """Persist the user's decision at the requested scope.

        For SESSION_ALL we widen the recorded key to a family wildcard (exec:*)
        so later, differently-named commands in the same session run without a
        fresh prompt. If the family isn't an EXEC-family one, we fall back to a
        plain SESSION grant of the exact key — never a broad wildcard.
        """
        if level == ApprovalLevel.SESSION_ALL:
            family = pattern_key.split(":", 1)[0] if ":" in pattern_key else ""
            if family in self._SESSION_ALL_FAMILIES:
                self._allowlist.approve(session_key, f"{family}:*", ApprovalLevel.SESSION_ALL)
                return
            # Non-exec family (e.g. tool:cronjob): downgrade to an exact
            # session grant so "all" can't broaden a DANGEROUS tool.
            self._allowlist.approve(session_key, pattern_key, ApprovalLevel.SESSION)
            return
        self._allowlist.approve(session_key, pattern_key, level)

    @staticmethod
    def _parse_approval_level(reason: str) -> ApprovalLevel:
        if reason:
            lower = reason.strip().lower()
            if lower == "always":
                return ApprovalLevel.ALWAYS
            if lower in ("all", "session-all", "session_all", "task"):
                return ApprovalLevel.SESSION_ALL
            if lower == "session":
                return ApprovalLevel.SESSION
        return ApprovalLevel.ONCE

    def _requires_elevated(self, tool_name: str) -> bool:
        if tool_name not in {"exec", "execute_code", "process"}:
            return False
        host = self._config.tools.exec.host
        if host == "auto":
            host = self._config.execution.default_executor
        return host in {"local", "remote"} or self._config.tools.exec.security == "full"

    def _elevated_allowed(self, channel: str, sender_id: str) -> bool:
        elevated = self._config.permissions.elevated
        if not elevated.enabled:
            return False
        allow_from = elevated.allow_from or {}
        candidates = set(allow_from.get("*", [])) | set(allow_from.get(channel, []))
        if "*" in candidates or sender_id in candidates:
            return True
        return sender_id in (self._config.permissions.admin_users or [])
