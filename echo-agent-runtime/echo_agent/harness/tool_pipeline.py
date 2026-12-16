"""Unified tool execution pipeline.

One place every tool call can flow through:
    schema validation → capability policy → adversarial review → sandbox →
    execution → output sanitization → tamper-evident audit

The registry already owns durable idempotency/budget/breaker semantics; this
pipeline is intentionally composable so it can be attached to ToolRegistry
(``set_pipeline``) or used standalone in tests/embedders.
"""

from __future__ import annotations

import asyncio
import inspect
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from loguru import logger

from echo_agent.harness.adversarial_review import AdversarialReviewer
from echo_agent.harness.audit import TamperEvidentAuditLog, sanitize_output
from echo_agent.harness.capability_policy import CapabilityPolicy
from echo_agent.harness.sandbox import SandboxPolicy, TieredSandbox
from echo_agent.tools import Tool, ToolExecutionContext, ToolResult


@dataclass
class PipelineOutcome:
    stage: str
    ok: bool
    message: str = ""
    metadata: dict[str, Any] = field(default_factory=dict)


class ToolExecutionPipeline:
    """Ordered tool execution stages with fail-closed gates."""

    def __init__(
        self,
        *,
        capability_policy: CapabilityPolicy | None = None,
        reviewer: AdversarialReviewer | None = None,
        audit: TamperEvidentAuditLog | None = None,
        sandbox: TieredSandbox | None = None,
        sanitize_output_enabled: bool = True,
        audit_enabled: bool = True,
        stage_hooks: dict[str, Callable[..., Awaitable[Any] | Any]] | None = None,
    ) -> None:
        self.capability_policy = capability_policy or CapabilityPolicy()
        self.reviewer = reviewer or AdversarialReviewer(enabled=False)
        self.audit = audit
        self.sandbox = sandbox
        self.sanitize_output_enabled = sanitize_output_enabled
        self.audit_enabled = audit_enabled
        self._hooks = dict(stage_hooks or {})

    async def _run_hook(self, stage: str, *args: Any) -> Any:
        hook = self._hooks.get(stage)
        if hook is None:
            return None
        result = hook(*args)
        return await result if inspect.isawaitable(result) else result

    async def precheck(
        self,
        tool: Tool,
        params: dict[str, Any],
        ctx: ToolExecutionContext | None = None,
    ) -> ToolResult | None:
        """Run all pre-execution gates. Returns a denial ToolResult or None."""
        validated = await self._run_hook("validate", tool, params, ctx)
        if validated is None:
            errors = tool.validate_params(params)
            if errors:
                return ToolResult(
                    success=False,
                    error=f"Invalid parameters: {'; '.join(errors)}",
                    error_kind="validation",
                    metadata={"pipeline_stage": "validate"},
                )
        elif isinstance(validated, ToolResult) and not validated.success:
            validated.metadata.setdefault("pipeline_stage", "validate")
            return validated

        decision = self.capability_policy.evaluate(tool.name, params)
        if not decision.allowed or decision.action == "deny":
            return ToolResult(
                success=False,
                error=f"Capability policy denied '{tool.name}': {decision.reason}",
                error_kind="business",
                metadata={
                    "pipeline_stage": "capability",
                    "capability": decision.capability,
                    "capability_denied": True,
                    "reason": decision.reason,
                    **decision.detail,
                },
            )
        if decision.action == "ask":
            approved = bool(ctx and (
                tool.name in getattr(ctx, "approved_actions", frozenset())
                or getattr(ctx, "approval_source", "") == "human"
            ))
            if not approved:
                return ToolResult(
                    success=False,
                    error=f"Tool '{tool.name}' requires approval: {decision.reason}",
                    error_kind="business",
                    metadata={
                        "pipeline_stage": "capability",
                        "requires_approval": True,
                        "capability": decision.capability,
                        "reason": decision.reason,
                        **decision.detail,
                    },
                )

        verdict = await self.reviewer.review_tool_call(tool.name, params)
        if verdict.decision == "deny":
            return ToolResult(
                success=False,
                error=(
                    f"Adversarial reviewer denied '{tool.name}': "
                    f"{'; '.join(verdict.reasons) or 'high risk'}"
                ),
                error_kind="business",
                metadata={
                    "pipeline_stage": "review",
                    "review": verdict.to_dict(),
                    "review_denied": True,
                },
            )
        if verdict.decision == "flag":
            logger.warning("Adversarial reviewer flagged tool call {}: {}", tool.name, verdict.reasons)
        check = await self._run_hook("sandbox", tool, params, ctx)
        if isinstance(check, ToolResult) and not check.success:
            return check
        return None

    async def postprocess(
        self,
        tool_name: str,
        params: dict[str, Any],
        result: ToolResult,
        ctx: ToolExecutionContext | None = None,
        *,
        review_meta: dict[str, Any] | None = None,
    ) -> ToolResult:
        if self.sanitize_output_enabled:
            original_output = result.output
            original_error = result.error
            sanitized_output = sanitize_output(original_output) if original_output else original_output
            sanitized_error = sanitize_output(original_error) if original_error else original_error
            if sanitized_output != original_output or sanitized_error != original_error:
                metadata = dict(result.metadata or {})
                metadata["sanitized"] = True
                result = ToolResult(
                    success=result.success,
                    output=sanitized_output,
                    error=sanitized_error,
                    metadata=metadata,
                    error_kind=result.error_kind,
                )
        verdict = await self.reviewer.review_output(result.output or result.error or "")
        if verdict.decision != "allow":
            metadata = dict(result.metadata or {})
            metadata["output_review"] = verdict.to_dict()
            result = ToolResult(
                success=result.success,
                output=result.output,
                error=result.error,
                metadata=metadata,
                error_kind=result.error_kind,
            )
        await self._run_hook("after_execute", tool_name, params, result, ctx)
        if self.audit is not None and self.audit_enabled:
            try:
                await asyncio.to_thread(
                    self.audit.append,
                    "tool_executed",
                    {
                        "tool": tool_name,
                        "params": params,
                        "success": result.success,
                        "error": result.error[:500],
                        "output_preview": result.output[:500],
                        "stage": "postprocess",
                    },
                    actor=(getattr(ctx, "user_id", "") if ctx is not None else ""),
                )
            except Exception as exc:
                # Audit failure must not alter the tool result, but must be visible.
                logger.warning("Audit chain append failed for {}: {}", tool_name, exc)
        return result

    async def execute(
        self,
        tool: Tool,
        params: dict[str, Any],
        ctx: ToolExecutionContext | None = None,
        *,
        executor: Callable[[Tool, dict[str, Any], ToolExecutionContext | None], Awaitable[ToolResult]] | None = None,
    ) -> ToolResult:
        denied = await self.precheck(tool, params, ctx)
        if denied is not None:
            if self.audit is not None and self.audit_enabled:
                try:
                    self.audit.append(
                        "tool_denied",
                        {"tool": tool.name, "params": params, "reason": denied.error,
                         "stage": denied.metadata.get("pipeline_stage")},
                        actor=(getattr(ctx, "user_id", "") if ctx is not None else ""),
                    )
                except Exception as exc:
                    logger.debug("Audit chain append failed for denied {}: {}", tool.name, exc)
            return denied
        try:
            if executor is not None:
                result = await executor(tool, params, ctx)
            else:
                result = await tool.execute(params, ctx)
        except Exception as exc:
            result = ToolResult(success=False, error=f"Tool '{tool.name}' error: {exc}", error_kind="internal")
        return await self.postprocess(tool.name, params, result, ctx)

    def prepare_sandbox_command(self, command: str, *, workspace: str, network_allowed: bool = False) -> Any:
        """Wrap a shell command for the strongest available sandbox tier."""
        if self.sandbox is None:
            return None
        policy = SandboxPolicy(
            workspace=workspace,
            network_allowed=network_allowed,
        )
        return self.sandbox.wrap(command, policy)
