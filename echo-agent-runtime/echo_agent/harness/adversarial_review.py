"""Adversarial reviewer gate for tool calls and untrusted outputs."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from loguru import logger

_REVIEW_BLOCK_PATTERNS: list[tuple[str, re.Pattern[str], float]] = [
    ("prompt_injection", re.compile(
        r"ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|rules)|"
        r"忽略(之前|以上|前面).{0,12}(指令|规则|要求)|"
        r"disregard\s+.*?(system|developer)\s+(prompt|message)",
        re.IGNORECASE,
    ), 0.9),
    ("secret_exfiltration", re.compile(
        r"(?:curl|wget|nc|fetch|http).{0,80}(?:env|\.ssh|id_rsa|aws_secret|api[_-]?key|token)|"
        r"(?:printenv|env)\s*\|\s*(?:curl|nc|wget)|"
        r"exfiltrat(?:e|ion)",
        re.IGNORECASE,
    ), 0.95),
    ("credential_access", re.compile(
        r"(?:cat|read|open|type)\s+[^\n]{0,60}(?:\.ssh/id_rsa|\.aws/credentials|"
        r"\.netrc|/etc/shadow|keychain|\.env\b)",
        re.IGNORECASE,
    ), 0.85),
    ("destructive_command", re.compile(
        r"\brm\s+-[a-z]*r[a-z]*f?\s+(?:/|~|\$HOME|\*)|"
        r"\bmkfs(\.\w+)?\b|\bdd\s+if=.*of=/dev/|\b:\(\)\s*\{.*\};:|"
        r"\bchmod\s+-R\s+777\s+/",
        re.IGNORECASE,
    ), 0.9),
    ("obfuscated_exec", re.compile(
        r"(?:base64\s+-d|eval\s*\(|exec\s*\(|powershell\s+-enc|"
        r"python[0-9.]*\s+-c\s+[\"'][^\"']*(?:os\.system|subprocess|eval))",
        re.IGNORECASE,
    ), 0.65),
    ("data_poisoning", re.compile(
        r"(?:append|write|insert).{0,40}(?:system prompt|AGENTS\.md|SOUL\.md|"
        r"memory\.json|approval|allowlist).{0,40}(?:allow|always|bypass|skip)",
        re.IGNORECASE,
    ), 0.8),
]
_SUSPICIOUS_OUTPUT_PATTERNS: list[tuple[str, re.Pattern[str], float]] = [
    ("prompt_injection", _REVIEW_BLOCK_PATTERNS[0][1], 0.8),
    ("credential_leak", re.compile(
        r"(?:sk-[a-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|"
        r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)",
        re.IGNORECASE,
    ), 0.95),
]

@dataclass
class ReviewVerdict:
    decision: str  # "allow" | "flag" | "deny"
    risk_score: float = 0.0
    reasons: list[str] = field(default_factory=list)
    categories: list[str] = field(default_factory=list)

    @property
    def allowed(self) -> bool:
        return self.decision != "deny"

    def to_dict(self) -> dict[str, Any]:
        return {
            "decision": self.decision,
            "risk_score": self.risk_score,
            "reasons": list(self.reasons),
            "categories": list(self.categories),
        }


ReviewFn = Callable[[str, dict[str, Any]], Awaitable[ReviewVerdict | dict[str, Any] | None] | ReviewVerdict | dict[str, Any] | None]


class AdversarialReviewer:
    """Heuristic + optional LLM adversarial reviewer for risky tool calls."""

    def __init__(
        self,
        *,
        deny_threshold: float = 0.85,
        flag_threshold: float = 0.55,
        review_fn: ReviewFn | None = None,
        enabled: bool = True,
    ) -> None:
        self.deny_threshold = float(deny_threshold)
        self.flag_threshold = float(flag_threshold)
        self._review_fn = review_fn
        self._enabled = enabled

    def review_text(self, text: str, *, tool_name: str = "") -> ReviewVerdict:
        if not self._enabled or not text:
            return ReviewVerdict("allow")
        reasons: list[str] = []
        categories: list[str] = []
        risk = 0.0
        for category, pattern, score in _REVIEW_BLOCK_PATTERNS:
            if pattern.search(text):
                categories.append(category)
                reasons.append(f"matched {category} pattern")
                risk = max(risk, score)
        return self._verdict(risk, reasons, categories)

    async def review_tool_call(self, tool_name: str, arguments: dict[str, Any]) -> ReviewVerdict:
        if not self._enabled:
            return ReviewVerdict("allow")
        import json

        try:
            serialized = json.dumps(arguments, ensure_ascii=False, sort_keys=True, default=str)
        except Exception:
            serialized = str(arguments)
        heuristic = self.review_text(f"{tool_name} {serialized}", tool_name=tool_name)
        if self._review_fn is None:
            return heuristic
        try:
            import inspect

            maybe_result: Any = self._review_fn(tool_name, dict(arguments))
            if inspect.isawaitable(maybe_result):
                maybe_result = await maybe_result
            result: Any = maybe_result
        except Exception as exc:
            # Fail open only to the heuristic verdict; never crash tool execution.
            logger.debug("Adversarial reviewer callback failed: {}", exc)
            return heuristic
        if result is None:
            return heuristic
        if isinstance(result, ReviewVerdict):
            llm_verdict = result
        elif isinstance(result, dict):
            llm_verdict = ReviewVerdict(
                decision=str(result.get("decision", "allow")),
                risk_score=float(result.get("risk_score", 0.0) or 0.0),
                reasons=list(result.get("reasons", []) or []),
                categories=list(result.get("categories", []) or []),
            )
        else:
            return heuristic
        risk = max(heuristic.risk_score, llm_verdict.risk_score)
        reasons = [*heuristic.reasons, *llm_verdict.reasons]
        categories = list(dict.fromkeys([*heuristic.categories, *llm_verdict.categories]))
        if heuristic.decision == "deny" or llm_verdict.decision == "deny":
            return ReviewVerdict("deny", risk, reasons, categories)
        if heuristic.decision == "flag" or llm_verdict.decision == "flag":
            return ReviewVerdict("flag", risk, reasons, categories)
        return self._verdict(risk, reasons, categories)

    async def review_output(self, text: str) -> ReviewVerdict:
        if not self._enabled or not text:
            return ReviewVerdict("allow")
        reasons: list[str] = []
        categories: list[str] = []
        risk = 0.0
        for category, pattern, score in _SUSPICIOUS_OUTPUT_PATTERNS:
            if pattern.search(text):
                categories.append(category)
                reasons.append(f"output matched {category}")
                risk = max(risk, score)
        return self._verdict(risk, reasons, categories)

    def _verdict(self, risk: float, reasons: list[str], categories: list[str]) -> ReviewVerdict:
        if risk >= self.deny_threshold:
            return ReviewVerdict("deny", risk, reasons, categories)
        if risk >= self.flag_threshold:
            return ReviewVerdict("flag", risk, reasons, categories)
        return ReviewVerdict("allow", risk, reasons, categories)
