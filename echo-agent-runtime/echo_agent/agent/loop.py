"""Agent loop — the core processing engine.

Receives events → builds context → calls LLM → executes tools → sends responses.
Orchestrates pipeline stages: context building, inference, and response finalization.
"""

from __future__ import annotations

import asyncio
import hashlib
import time
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from loguru import logger

from echo_agent.agent.approval_gate import ApprovalGate
from echo_agent.agent.consolidation import ConsolidationWorker
from echo_agent.agent.context import ContextBuilder
from echo_agent.permissions.allowlist import ApprovalAllowlist
from echo_agent.agent.compression import ConversationCompressor
from echo_agent.agent.pipeline.context_stage import ContextStage
from echo_agent.agent.pipeline.inference_stage import InferenceStage
from echo_agent.agent.pipeline.response_stage import ResponseStage, _is_ephemeral_session
from echo_agent.agent.tools.circuit_breaker import ToolCircuitBreaker
from echo_agent.agent.tools.registry import ToolRegistry
from echo_agent.agent.turn_run_store import DuplicateTurnClaim
from echo_agent.bus.events import (
    EventType,
    InboundEvent,
    OutboundEvent,
    stamp_turn_outcome,
)
from echo_agent.bus.queue import MessageBus
from echo_agent.config.schema import Config
from echo_agent.cost.budget import CostTracker
from echo_agent.memory.consolidator import MemoryConsolidator
from echo_agent.memory.prefetch import RetrievalPrefetcher
from echo_agent.memory.service import MemoryService
from echo_agent.memory.store import MemoryStore
from echo_agent.models.inference import InferenceController
from echo_agent.models.provider import LLMProvider
from echo_agent.models.model_windows import compression_window, resolve_context_window
from echo_agent.models.router import ModelRouter
from echo_agent.observability.monitor import TraceLogger
from echo_agent.permissions.manager import ApprovalManager, ApprovalStatus, CredentialManager
from echo_agent.runtime_paths import bundled_skills_dir
from echo_agent.session.manager import Session, SessionManager
from echo_agent.skills.store import SkillStore
from echo_agent.agent.streaming import (
    ProcessResult as _ProcessResult,
    TokenStreamPublisher as _TokenStreamPublisher,
    channel_matches as _channel_matches,
)
from echo_agent.agent.progress_heartbeat import ProgressHeartbeat, SharedActivityState
from echo_agent.agent.degraded_notice import GENERIC_FALLBACK_TEXT


def _resolve_builtin_skills_dir(workspace: Path, configured_path: str) -> Path | None:
    raw_path = Path(configured_path).expanduser()
    candidates: list[Path] = []
    if raw_path.is_absolute():
        candidates.append(raw_path)
    else:
        candidates.append(workspace / raw_path)
        bundled = bundled_skills_dir()
        if bundled:
            candidates.append(bundled)
    for candidate in candidates:
        if candidate.exists():
            return candidate
    return None


_EMBED_CIRCUIT_THRESHOLD = 3


def _embed_model_identity(provider: Any, emb_model: str | None) -> str:
    """Stable embedding-model id: unwrap transport wrappers (rate-limit /
    credential-pool) to the concrete provider class, then append the model.

    The id is persisted in the vectors table and compared on startup to detect
    a genuine embedding-model change. Deriving it from the OUTER wrapper class
    (e.g. RateLimitedProvider) would flip the id whenever rate-limiting or
    credential pooling is toggled between runs, wrongly marking every stored
    vector stale and forcing a full re-embed even though the model never
    changed. Unwrapping to the real provider keeps the id tied to what actually
    determines the embedding space."""
    inner = provider
    # Wrappers expose the delegate as `_inner`; follow the chain to the bottom.
    for _ in range(8):  # bounded guard against accidental cycles
        nxt = getattr(inner, "_inner", None)
        if nxt is None or nxt is inner:
            break
        inner = nxt
    model_id = f"{type(inner).__name__.lower()}:{emb_model or 'default'}"
    endpoint = getattr(inner, "embedding_endpoint", None) or getattr(inner, "api_base", None)
    if not isinstance(endpoint, str) or not endpoint:
        return model_id
    url = urlsplit(endpoint)
    # The authority and deployment path identify the vector space. Never
    # persist user info, query parameters, or the endpoint itself.
    deployment = f"{url.scheme.lower()}://{url.netloc.rsplit('@', 1)[-1].lower()}{url.path.rstrip('/')}"
    return f"{model_id}:{hashlib.sha256(deployment.encode()).hexdigest()}"


class _ProviderEmbedFn:
    """provider embedding 入口的熔断包装。连续失败达阈值后停止调用底层、
    返回 []（对检索与 flush 两条路径都安全），并只告警一次。止损后由重启
    重新决策 backend（不做运行时热切换，避免维度污染）。"""

    def __init__(self, provider: Any, model: str | None):
        self._provider = provider
        self._model = model
        self._consecutive_failures = 0
        self.tripped = False

    def retry(self) -> None:
        self._consecutive_failures = 0
        self.tripped = False

    async def __call__(self, text: str) -> list[float]:
        if self.tripped:
            return []
        try:
            result = await self._provider.embed(text, model=self._model)
        except Exception as e:
            logger.debug("Provider embedding raised: {}", e)
            result = None
        if result:
            self._consecutive_failures = 0
            return result
        self._consecutive_failures += 1
        if self._consecutive_failures >= _EMBED_CIRCUIT_THRESHOLD and not self.tripped:
            self.tripped = True
            logger.warning(
                "Provider embedding failed {} times consecutively; embedding backfill "
                "paused. Fix the endpoint and rebuild the knowledge index to retry, "
                "or switch to memory.embedding_backend=local and restart.",
                _EMBED_CIRCUIT_THRESHOLD,
            )
        return []


def resolve_embed_fallback(
    embed_provider,
    emb_model,
    local_model_name,
    local_load_timeout=60.0,
    hf_endpoint="",
    cache_dir="",
    max_load_attempts=5,
    retry_backoff=30.0,
):
    """Resolve the embedding tier: provider-backed when available, else the
    local fastembed fallback (zero-config vector search), else nothing.

    Returns (embed_fn | None, embed_model_id, local_embedder | None)."""
    if embed_provider is not None:

        async def _embed(text: str, _p=embed_provider, _model=emb_model) -> list[float]:
            result = await _p.embed(text, model=_model)
            return result or []

        model_id = _embed_model_identity(embed_provider, emb_model)
        return _embed, model_id, None

    if local_model_name:
        from echo_agent.memory.local_embed import LocalEmbedder

        resolved_cache = str(Path(cache_dir).expanduser()) if cache_dir else ""
        local = LocalEmbedder(
            local_model_name,
            load_timeout_seconds=local_load_timeout,
            hf_endpoint=hf_endpoint,
            cache_dir=resolved_cache,
            max_load_attempts=max_load_attempts,
            retry_backoff_seconds=retry_backoff,
        )
        if local.available:
            logger.info(
                "No embed-capable provider; using local embedding fallback '{}'",
                local_model_name,
            )
            return local.embed, local.model_id, local
        logger.warning(
            "fastembed not importable; vector search degrades to keyword mode",
        )
        return None, "", None

    logger.warning(
        "No embedding-capable provider registered and local fallback disabled; "
        "vector search and hybrid retrieval will degrade to keyword mode"
    )
    return None, "", None


def pick_embed_candidate(backend, provider, router, emb_model):
    """挑候选 embed provider（不发网络）。local 模式恒不挑 provider。
    返回 (candidate_provider | None, resolved_model)。"""
    if backend == "local":
        return None, emb_model
    if provider.supports_embed():
        return provider, emb_model
    if router is not None:
        cand, routed_model = router.find_embed_provider(emb_model or "")
        if cand is not None:
            return cand, (routed_model or emb_model)
    return None, emb_model


async def probe_embed_provider(provider, model, timeout) -> int:
    """发一次探针 embedding。成功且非空返回维度(>0)，否则返回 0。"""
    try:
        vec = await asyncio.wait_for(provider.embed("ping", model=model), timeout=timeout)
    except Exception as e:
        logger.info("Embedding probe failed, will fall back to local: {}", e)
        return 0
    return len(vec) if vec else 0


def _should_publish_reply(event: InboundEvent, final_text: str) -> bool:
    """Reply convergence gate. Normal rounds always publish (behaviour unchanged).

    Inspection rounds (metadata _inspection=True) are silenced when the agent's
    final reply is empty or carries the INSPECT_OK sentinel — honouring the
    "no news, stay silent" contract. The sentinel check only applies to
    inspection rounds, so ordinary replies that happen to contain the literal
    "INSPECT_OK" are never suppressed.
    """
    if not event.metadata.get("_inspection"):
        return True
    from echo_agent.agent.inspection.policy import should_deliver

    return should_deliver(final_text)


def _harness_enabled_for(config: Any, storage: Any) -> bool:
    """Enable the durable harness only for real Config + SQLite storage."""
    harness_cfg = getattr(config, "harness", None)
    if getattr(harness_cfg, "enabled", False) is not True:
        return False
    if storage is None:
        return False
    from echo_agent.storage.sqlite import SQLiteBackend

    return isinstance(storage, SQLiteBackend)


class AgentLoop:
    """Core processing engine that ties all subsystems together."""

    _MAX_TOOL_RESULT_CHARS = 16000

    def __init__(
        self,
        bus: MessageBus,
        config: Config,
        provider: LLMProvider,
        workspace: Path,
        router: ModelRouter | None = None,
        scheduler: Any = None,
        storage: Any = None,
        task_manager: Any = None,
        workflow_engine: Any = None,
        harness: Any = None,
    ):
        self.bus = bus
        from echo_agent.agent.cognitive_emitter import CognitiveEmitter

        self.cognitive_emitter = CognitiveEmitter(bus)
        self.config = config
        self.provider = provider
        self.router = router
        self.workspace = workspace
        # Optional program-owned policy is installed only after plugin activation.
        self._runtime_extension = None
        self._runtime_failure = None
        # 阶段 B(start 内 _resolve_embed_and_index)需要 storage 才能定案 backend
        # 并构造 VectorIndex/依赖它的消费者,故在此固化引用。
        self._storage = storage
        self._turn_runs = None
        if storage is not None:
            from echo_agent.agent.turn_run_store import TurnRunStore

            self._turn_runs = TurnRunStore(storage)
            set_turn_run_store = getattr(self.bus, "set_turn_run_store", None)
            if callable(set_turn_run_store):
                set_turn_run_store(self._turn_runs)
        try:
            provider_default_model = provider.get_default_model()
        except Exception as e:
            logger.debug("Failed to get default model from provider: {}", e)
            provider_default_model = ""
        self._default_model = config.models.default_model or provider_default_model or ""

        self.sessions = SessionManager(
            sessions_dir=workspace / config.storage.sessions_dir,
            expiry_hours=config.session.expiry_hours,
            storage=storage,
        )
        self.memory = MemoryStore(
            memory_dir=workspace / config.storage.memory_dir,
            max_user=config.memory.max_user_memories,
            max_env=config.memory.max_env_memories,
            decay_half_life_days=config.memory.importance_decay_days,
            storage=storage,
            scope_policy=config.memory.scope_policy,
            contradiction_scan_on_store=config.memory.contradiction_scan_on_store,
            archival_threshold=config.memory.archival_threshold,
            forget_threshold=config.memory.forget_threshold,
            lineage_max_versions=config.memory.lineage_max_versions,
            lineage_retention_days=config.memory.lineage_retention_days,
            # R1 Task8:唯一写口。所有写者经 self._memory_service 单例(下方构造)
            # 走八步写序,故 store 置 service_only,外部绕过 service 直写即软告警。
            service_only=config.memory.enabled,
            snapshot_layering=config.memory.snapshot_layering,
            snapshot_user_core_max=config.memory.snapshot_user_core_max,
            snapshot_env_core_max=config.memory.snapshot_env_core_max,
        )
        # R1 Task8:统一装配的 MemoryService 单例——所有写者(工具/reviewer/REST/
        # promotion/reflection/detector/归档)共享此实例,失效/flush/审计集中一处,
        # 审计统一落 logs_dir/memory_audit.jsonl(复用 tool_audit.jsonl 同目录)。
        # 收口前各入口就近 new 独立 service,失效/审计各自为政;此处收敛为单例。
        self._memory_service = MemoryService(
            self.memory,
            invalidate_fn=self._invalidate_memory_caches,
            flush_fn=self.memory.flush_pending_embeds,
            audit_path=workspace / config.storage.logs_dir / "memory_audit.jsonl",
            allow_env_writes=config.memory.allow_model_environment_writes,
        )
        from echo_agent.spill.policy import SpillPolicy
        from echo_agent.spill.store import SpillStore

        self._spill_store = SpillStore(workspace / config.storage.spill_dir)
        # 清扫循环的句柄,由 start() 建、aclose() 收。见 _start_spill_sweeper。
        self._spill_sweep_task: asyncio.Task | None = None
        self._artifact_sweep_task: asyncio.Task | None = None
        self.tools = ToolRegistry(
            audit_log_path=workspace / config.storage.logs_dir / "tool_audit.jsonl",
            config=config,
            spill_policy=SpillPolicy(
                self._spill_store,
                max_inline_chars=config.spill.max_inline_chars,
                enabled=config.spill.enabled,
            ),
        )
        pipeline_cfg = getattr(config, "harness", None)
        if (getattr(pipeline_cfg, "enabled", True) is not False
                and getattr(pipeline_cfg, "tool_pipeline_enabled", False) is True):
            try:
                from echo_agent.harness.adversarial_review import AdversarialReviewer
                from echo_agent.harness.audit import TamperEvidentAuditLog
                from echo_agent.harness.capability_policy import CapabilityPolicy
                from echo_agent.harness.tool_pipeline import ToolExecutionPipeline

                path_enforce = getattr(pipeline_cfg, "capability_path_enforcement", False) is True
                network_domains = list(getattr(pipeline_cfg, "network_domain_allowlist", []) or [])
                policy = CapabilityPolicy(
                    workspace_root=workspace if path_enforce else None,
                    network_domains=network_domains or None,
                    command_allowlist=list(getattr(pipeline_cfg, "command_allowlist", []) or []),
                    command_asklist=list(getattr(pipeline_cfg, "command_asklist", []) or []),
                    command_denylist=list(getattr(pipeline_cfg, "command_denylist", []) or []),
                    default_command_policy=str(getattr(pipeline_cfg, "default_command_policy", "allow") or "allow"),
                )
                reviewer = AdversarialReviewer(
                    enabled=getattr(pipeline_cfg, "adversarial_review_enabled", False) is True,
                )
                audit = None
                if getattr(pipeline_cfg, "audit_chain_enabled", False) is True:
                    logs_dir = getattr(config.storage, "logs_dir", "logs")
                    audit = TamperEvidentAuditLog(
                        workspace / str(logs_dir) / "audit_chain.jsonl",
                        hmac_key=str(getattr(pipeline_cfg, "audit_chain_hmac_key", "") or ""),
                    )
                self.tools.set_pipeline(ToolExecutionPipeline(
                    capability_policy=policy,
                    reviewer=reviewer,
                    audit=audit,
                    sanitize_output_enabled=getattr(pipeline_cfg, "output_sanitization_enabled", True) is True,
                    audit_enabled=audit is not None,
                ))
            except Exception as e:
                logger.warning("Tool execution pipeline initialization failed; continuing without it: {}", e)
        self._harness: Any = None
        self._lane_scheduler: Any = None
        # True when this loop constructed the harness itself (direct/embedded
        # use and tests). When app.bootstrap passes one in, AppRuntime owns its
        # start/stop lifecycle so there is exactly one recovery and one close.
        self._owns_harness = False
        if harness is not None:
            self._harness = harness
        elif _harness_enabled_for(config, storage):
            try:
                from echo_agent.harness import HarnessRuntime

                self._harness = HarnessRuntime(storage=storage, config=config)
                self._owns_harness = True
            except Exception as e:
                logger.warning("Harness runtime initialization failed; continuing without it: {}", e)
                self._harness = None
        if self._harness is not None:
            try:
                self.tools.set_harness(self._harness)
                if router is not None and hasattr(router, "set_circuit_registry"):
                    router.set_circuit_registry(self._harness.breakers)
                lanes_cfg = getattr(getattr(config, "harness", None), "lanes", None)
                if getattr(lanes_cfg, "enabled", False) is True:
                    self._lane_scheduler = self._harness.lanes
            except Exception as e:
                logger.warning("Harness runtime wiring failed; continuing without it: {}", e)
                self._harness = None
                self._lane_scheduler = None
        from echo_agent.gateway.media import MediaCache

        media_cache = MediaCache(
            cache_dir=workspace / config.gateway.media_cache_dir,
            max_size_mb=config.gateway.media_cache_max_mb,
            max_file_mb=config.gateway.media_max_file_mb,
            concurrency=config.gateway.media_download_concurrency,
            allow_private=config.gateway.media_allow_private_addresses,
        )
        from echo_agent.agent.media.understanding import default_understanders

        understanders = default_understanders(
            config.media_understanding,
            transcription_api_key=config.channels.transcription_api_key,
            vision_provider=provider,
        )
        self.context = ContextBuilder(
            workspace,
            media_cache=media_cache,
            doc_enabled=config.tools.inbound_document_enabled,
            doc_max_chars=config.tools.inbound_document_max_chars,
            understanders=understanders,
        )
        self.bus.attachments = self.context.attachments
        self.context.attachments.configure(retention_days=config.attachments.retention_days,
                                           max_mb=config.attachments.max_mb)
        self.context.attachments.trusted_roots.add((workspace / config.gateway.media_cache_dir).resolve())
        # Resolve the default model's real window up front so the gauge and
        # compression threshold start correct, before any LLM round runs. The
        # inference stage re-syncs this per round to the model that answers.
        self._initial_context_window = resolve_context_window(
            self._default_model,
            captured_windows=config.models.model_windows,
            config_default=config.session.context_window_tokens,
        )
        _comp_window = compression_window(
            self._initial_context_window,
            config.session.compression_window_cap,
        )
        self.compressor = ConversationCompressor(
            config=config.compression,
            context_window_tokens=_comp_window,
            provider=provider,
            default_model=self._default_model,
            storage=storage,
            router=router,
        )
        # Display gauge should show the real window; only the compression budget
        # is capped. context_window_tokens holds the real value for display.
        self.compressor.context_window_tokens = self._initial_context_window
        try:
            from echo_agent.models.tokenizer import TokenCounter

            provider_name = getattr(config.models, "default_provider", "") or ""
            if not provider_name and config.models.providers:
                provider_name = config.models.providers[0].name
            if self._default_model:
                tc = TokenCounter.for_model(provider_name, self._default_model)
                if hasattr(self.compressor, "set_token_counter"):
                    self.compressor.set_token_counter(tc)
        except Exception as e:
            logger.debug("Tokenizer initialization skipped: {}", e)
        self.approval = ApprovalManager(
            require_approval=config.permissions.approval.require_approval,
            auto_approve=config.permissions.approval.auto_approve,
            auto_deny=config.permissions.approval.auto_deny,
            default_policy=config.permissions.approval.default_policy,
            store_path=workspace / "data" / "approvals.json",
            durable_store=self._harness.approvals if self._harness is not None else None,
        )
        from echo_agent.agent.clarify_manager import ClarifyManager

        self.clarify = ClarifyManager()
        self.bus.set_clarification_checker(self._has_im_clarification)
        from echo_agent.agent.interrupt_manager import InterruptManager

        self.interrupt = InterruptManager()
        self.inference = InferenceController()
        if config.permissions.approval.require_approval:
            from echo_agent.models.inference import InferenceConstraints

            self.inference.set_constraints(
                InferenceConstraints(
                    require_confirmation_for=list(config.permissions.approval.require_approval),
                    blocked_tools=list(config.permissions.approval.auto_deny),
                )
            )
        self.approval_gate = ApprovalGate(
            config=config,
            approval=self.approval,
            inference=self.inference,
            bus=bus,
            provider=provider,
            registry=self.tools,
            router=router,
            cognitive_emitter=self.cognitive_emitter,
            turn_run_store=self._turn_runs,
            harness_runtime=self._harness,
            allowlist=ApprovalAllowlist(
                store_path=self.workspace / "data" / "approval_allowlist.json",
            ),
        )
        self.credentials = CredentialManager(
            store_path=workspace / "data" / "credentials.json",
            encryption_key_env=config.credentials.encryption_key_env,
            require_encryption=config.credentials.require_encryption,
            key_path=workspace / ".credential_key",
        )
        self.tracer = TraceLogger(
            logs_dir=workspace / config.storage.logs_dir,
            enabled=config.observability.trace_enabled,
            max_trace_files=config.observability.max_trace_files,
        )
        self.consolidator = MemoryConsolidator(
            memory_store=self.memory,
            llm_call=self.provider.chat_with_retry,
            context_window_tokens=self._initial_context_window,
            consolidation_threshold=config.memory.consolidation_threshold,
        )

        self._working_memories: OrderedDict[str, Any] = OrderedDict()
        self._hybrid_retriever = None
        self._vector_index = None
        self._embed_fn = None
        self._local_embedder = None
        self._reranker = None
        self._embed_model_id = ""
        self._episodic = None
        # 两阶段接线的默认值：memory 关闭时 _init_advanced_memory 不跑，
        # 但 start() 仍会调 _resolve_embed_and_index，这些属性须先就位。
        self._embed_backend = config.memory.embedding_backend
        self._embed_candidate: tuple[Any | None, str | None] = (None, None)
        self._contradiction_detector = None
        if config.memory.enabled:
            self._init_advanced_memory(config, storage)

        self.planner = None
        self._plan_run_store = None
        if config.planning.enabled:
            from echo_agent.agent.planning import AgentPlanner

            self.planner = AgentPlanner(
                llm_call=self.provider.chat_with_retry,
                default_strategy=config.planning.default_strategy,
                max_tree_depth=config.planning.max_tree_depth,
                reflection_enabled=config.planning.reflection_enabled,
                max_branches=config.planning.max_branches,
            )
            if storage is not None:
                from echo_agent.agent.planning.plan_run_store import PlanRunStore

                self._plan_run_store = PlanRunStore(storage)

        self._telemetry = None
        if config.observability.otel_enabled:
            from echo_agent.observability.telemetry import TelemetryManager

            self._telemetry = TelemetryManager(
                service_name=config.observability.otel_service_name,
                otel_endpoint=config.observability.otel_endpoint,
                export_interval_ms=config.observability.otel_export_interval_ms,
            )
            self._telemetry.setup()
            if self._telemetry.available:
                self.tracer.set_otel_tracer(self._telemetry.get_tracer())
        from echo_agent.observability.genai_telemetry import GenAITelemetry

        self._genai_telemetry = GenAITelemetry(
            tracer=self._telemetry.get_tracer() if self._telemetry and self._telemetry.available else None,
            meter=self._telemetry.get_meter() if self._telemetry and self._telemetry.available else None,
        )
        if self._harness is not None:
            self._harness.breakers.telemetry = self._genai_telemetry
        self.mcp_manager: Any = None
        self.knowledge: Any = None
        self.evolution: Any = None
        if config.knowledge.enabled:
            from echo_agent.knowledge import KnowledgeIndex

            self.knowledge = KnowledgeIndex(
                workspace=workspace,
                docs_dir=config.knowledge.docs_dir,
                index_path=config.knowledge.index_path,
                chunk_size=config.knowledge.chunk_size,
                chunk_overlap=config.knowledge.chunk_overlap,
                allowed_extensions=config.knowledge.allowed_extensions,
            )
            self.knowledge.ensure_ready(auto_index=config.knowledge.auto_index)

        # skills.enabled gates the whole subsystem. It was schema-only before:
        # setting it false left every skill tool registered and the skill list
        # still injected into the system prompt, so the switch did nothing.
        # skill_store=None is the established "off" signal — build_tools() skips
        # registering the five skill tools and build_skills_context() returns "".
        self.skill_store = None
        if config.skills.enabled:
            skills_dir = _resolve_builtin_skills_dir(workspace, config.skills.skills_dir)
            self.skill_store = SkillStore(
                user_dir=workspace / "data" / "skills",
                builtin_dir=skills_dir,
                external_dirs=[Path(d) for d in config.skills.external_dirs],
                disabled=config.skills.disabled,
            )
        else:
            logger.info("Skills system disabled (skills.enabled=false)")

        self._running = False
        self._max_iterations = config.agent.max_iterations
        self._nudge_interval = config.skills.creation_nudge_interval
        self._memory_nudge_interval = config.memory.memory_nudge_interval
        self._tool_iters_since_skill_check = 0
        self._tool_iters_since_memory_check = 0
        self._snapshot_enabled = config.memory.snapshot_enabled
        self._last_context_budgets: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._memory_snapshots: OrderedDict[str, str] = OrderedDict()
        self._memory_snapshot_ids: "OrderedDict[str, frozenset[str]]" = OrderedDict()
        self._memory_snapshot_meta: dict[str, tuple[str, int]] = {}
        self._scope_versions: dict[str, int] = {}
        self._global_memory_version = 0
        self._retrieval_cache: OrderedDict[str, Any] = OrderedDict()
        self._max_cached_sessions = 200
        from echo_agent.agent.background import BackgroundScheduler

        self._bg_scheduler = BackgroundScheduler(config.execution.max_background_tasks)
        if self._lane_scheduler is not None:
            self._bg_scheduler.set_lane_scheduler(self._lane_scheduler, lane="maintenance")
        self._state_lock = asyncio.Lock()
        self._plugin_manager: Any = None
        # Kept so a finished CRON turn can write its real outcome back to the job
        # (see _on_inbound); the scheduler otherwise only ever sees "queued".
        self._scheduler = scheduler
        # Retained for the dashboard task API (gateway/api/tasks.py); previously
        # only forwarded into tool discovery and never held on the instance.
        self._task_manager = task_manager
        self._release_clarification_attempt: Callable[[str, str], None] | None = None
        # Retained so the REST transition endpoint can advance workflows after
        # a terminal task transition — the same closing-the-loop hook TaskTool got.
        self._workflow_engine = workflow_engine
        # Required plugins may own tool policy; assemble native tools only after they activate.
        self._native_tools_deferred = bool(config.plugins.required)
        if not self._native_tools_deferred:
            self._register_tools(scheduler=scheduler, task_manager=task_manager, workflow_engine=workflow_engine)

        # Pipeline stages
        self._circuit_breaker = ToolCircuitBreaker(
            failure_threshold=config.circuit_breaker.failure_threshold,
            recovery_seconds=config.circuit_breaker.recovery_seconds,
            half_open_max=config.circuit_breaker.half_open_max,
        )
        self._consolidation_worker = ConsolidationWorker(
            sessions=self.sessions,
            consolidator=self.consolidator,
            sleep_consolidation=config.memory.sleep_consolidation,
        )
        self._context_stage = ContextStage(
            config=config,
            sessions=self.sessions,
            memory=self.memory,
            compressor=self.compressor,
            context_builder=self.context,
            skill_store=self.skill_store,
            knowledge=self.knowledge,
            hybrid_retriever=getattr(self, "_hybrid_retriever", None),
            planner=self.planner,
            inference=self.inference,
            working_memories=self._working_memories,
            memory_snapshots=self._memory_snapshots,
            memory_snapshot_ids=self._memory_snapshot_ids,
            put_snapshot=self.put_memory_snapshot,
            memory_snapshot_meta=self._memory_snapshot_meta,
            scope_version_fn=self._scope_version,
            snapshot_enabled=self._snapshot_enabled,
            memory_enabled=config.memory.enabled,
            tool_definitions_fn=self.tools.get_definitions,
            episodic=self._episodic,
            narrative_episode_count=config.memory.narrative_episode_count,
            plan_run_store=self._plan_run_store,
            retrieval_cache_get=self._get_retrieval_cache,
            retrieval_on_miss=config.memory.retrieval_on_miss,
            retrieval_miss_timeout=config.memory.retrieval_miss_timeout_seconds,
            cache_ttl=config.memory.cache_ttl_seconds,
            cache_jaccard_min=config.memory.cache_jaccard_min,
            cognitive_emitter=self.cognitive_emitter,
            pre_compaction_flush=self._flush_memory_before_compaction,
            genai_telemetry=getattr(self, "_genai_telemetry", None),
        )
        self._cost_tracker = CostTracker(
            storage=storage,
            enabled=config.cost.enabled,
            daily_budget_usd=config.cost.daily_budget_usd,
            soft_ratio=config.cost.soft_threshold_ratio,
            pricing_overrides=config.cost.pricing_overrides,
        )
        self.tools.set_skill_usage_recorder(self._cost_tracker.record_skill)
        if not self._native_tools_deferred:
            self._setup_delegation()
        self._inference_stage = InferenceStage(
            config=config,
            bus=bus,
            provider=provider,
            router=self.router,
            tools=self.tools,
            approval_gate=self.approval_gate,
            credentials=self.credentials,
            tracer=self.tracer,
            telemetry=self._telemetry,
            inference=self.inference,
            circuit_breaker=self._circuit_breaker,
            default_model=self._default_model,
            max_iterations=self._max_iterations,
            planner=self.planner,
            plan_run_store=self._plan_run_store,
            cost_tracker=self._cost_tracker,
            cognitive_emitter=self.cognitive_emitter,
            compressor=self.compressor,
            memory_store=self.memory,
            clarify_manager=self.clarify,
            interrupt_manager=self.interrupt,
            turn_run_store=self._turn_runs,
            workspace=workspace,
            harness_runtime=self._harness,
            genai_telemetry=getattr(self, "_genai_telemetry", None),
        )
        self._prefetcher = (
            self._build_retrieval_prefetcher(config) if self._hybrid_retriever else None
        )
        # Skill admission gate — always-on, independent of evolution.enabled.
        # Uses its own TrajectoryStore over the shared storage backend so skill
        # distillation governance works even when the evolution engine is off.
        # Schema init is deferred to start() (init_schema is async; doing it as a
        # fire-and-forget in __init__ would race the first skill review).
        self._skill_admission = None
        self._skill_candidate_store = None
        # SkillAdmission writes through skill_store unconditionally, so it can
        # only exist when the skills system is on.
        if storage is not None and self.skill_store is not None:
            from echo_agent.evolution.store import TrajectoryStore
            from echo_agent.skills.admission import SkillAdmission

            self._skill_candidate_store = TrajectoryStore(storage)
            self._skill_admission = SkillAdmission(
                skill_store=self.skill_store,
                candidate_store=self._skill_candidate_store,
                policy=config.skills.admission_policy,
                auto_write_risk=config.skills.auto_write_risk,
            )
        self._response_stage = ResponseStage(
            config=config,
            sessions=self.sessions,
            memory=self.memory,
            provider=provider,
            consolidation_worker=self._consolidation_worker,
            default_model=self._default_model,
            spawn_fn=self._spawn_background,
            clear_memory_snapshot_fn=self._clear_memory_snapshot,
            skill_store=self.skill_store,
            skill_admission=self._skill_admission,
            working_memories=self._working_memories,
            prefetcher=self._prefetcher,
            scope_version_fn=self._scope_version,
            invalidate_memory_caches_fn=self._invalidate_memory_caches,
            memory_enabled=config.memory.enabled,
            # R1 Task8:Reviewer 经 ResponseStage 后台 review 注入 loop 单例 service。
            memory_service=self._memory_service,
        )

    def _register_tools(self, scheduler: Any = None, task_manager: Any = None, workflow_engine: Any = None) -> None:
        from echo_agent.agent.tools import discover_tools

        all_tools = discover_tools(
            config=self.config,
            workspace=self.workspace,
            bus=self.bus,
            provider=self.provider,
            scheduler=scheduler,
            session_manager=self.sessions,
            skill_store=self.skill_store,
            # memory.enabled 是总开关：关闭时连 memory_store 都不传，
            # discover_tools 的 `if memory_store:` 门控即不注册 memory 工具；
            # 配套的矛盾检测/失效回调在关闭时一并传 None，避免半开状态。
            memory_store=self.memory if self.config.memory.enabled else None,
            contradiction_detector=(
                getattr(self, "_contradiction_detector", None) if self.config.memory.enabled else None
            ),
            task_manager=task_manager,
            workflow_engine=workflow_engine,
            knowledge_index=self.knowledge,
            approval=self.approval,
            clarify_manager=self.clarify,
            memory_invalidate_fn=(self._invalidate_memory_caches if self.config.memory.enabled else None),
            # R1 Task8:MemoryTool 注入 loop 单例 service,不再就近 new。
            memory_service=(self._memory_service if self.config.memory.enabled else None),
        )
        for tool in all_tools:
            self.tools.register(tool)

        report = self.tools.get_readiness_report()
        not_ready = [(name, reason) for name, ready, reason in report if not ready]
        if not_ready:
            logger.warning("Tools not ready: {}", ", ".join(f"{n} ({r})" for n, r in not_ready))
        else:
            logger.info("All {} registered tools are ready", len(report))

    def _init_advanced_memory(self, config: Config, storage: Any) -> None:
        """初始化高级记忆子系统：分层记忆、向量索引、混合检索、矛盾检测。"""
        from echo_agent.memory.tiers import EpisodicManager, SemanticManager, ArchivalManager

        forgetting = self.memory.forgetting_curve

        episodic = EpisodicManager(storage) if storage else None
        # R1 Task8:晋升(SemanticManager)与归档/遗忘删除(ArchivalManager)均注入
        # loop 的 _memory_service 单例,失效/flush/审计统一收敛。
        semantic = SemanticManager(self._memory_service)
        archival = ArchivalManager(storage, service=self._memory_service) if storage else None

        self._episodic = episodic
        self.consolidator.set_episodic_manager(episodic)
        self.consolidator.set_semantic_manager(semantic)
        self.consolidator.set_forgetting_curve(forgetting)
        self.consolidator.set_archival_manager(archival)

        # 阶段 A：只挑候选 provider（不发网络、不构造索引、不构造依赖向量的消费者）。
        # 最终 backend 由 start() 内的探针在 _resolve_embed_and_index 定案，
        # VectorIndex / embed_fn / 矛盾检测 / HybridRetriever / reflection 一并在那时构造。
        # 阶段 A 后至 start() 前，_vector_index / _embed_fn 保持 None 是安全的
        # （下游消费者与 retrieval.py 均有 None 判断），生产环境处理事件必经 start()。
        self._local_embedder = None
        self._embed_model_id = ""
        self._embed_backend = config.memory.embedding_backend
        self._embed_candidate = (None, None)
        # 依赖向量的消费者推迟到阶段 B 构造；阶段 A 先把属性初始化好，
        # 使 __init__ 后续（_register_tools / _context_stage / prefetcher）拿到确定的初值。
        self._contradiction_detector = None
        self._hybrid_retriever = None
        if config.memory.vector_enabled and storage:
            emb_model = config.memory.embedding_model or None
            self._embed_candidate = pick_embed_candidate(
                self._embed_backend,
                self.provider,
                self.router,
                emb_model,
            )
        self._vector_index = None
        self._embed_fn = None

    def _setup_delegation(self) -> None:
        if not self.config.multi_agent.enabled:
            return
        from echo_agent.agent.multi_agent.registry import WorkerRegistry
        from echo_agent.agent.tools.delegate import DelegateTool

        worker_registry = WorkerRegistry.from_config(self.config.multi_agent)
        audit_path = Path(self.config.multi_agent.audit_path).expanduser()
        if not audit_path.is_absolute():
            audit_path = self.workspace / audit_path

        delegate_tool = DelegateTool(
            provider=self.provider,
            model_router=self.router,
            tool_registry=self.tools,
            worker_registry=worker_registry,
            approval_gate=self.approval_gate,
            credentials=self.credentials,
            audit_path=audit_path,
            max_depth=self.config.multi_agent.max_depth,
            max_parallel_workers=self.config.multi_agent.max_parallel_workers,
            max_worker_iterations=self.config.multi_agent.max_iterations,
            default_model=self._default_model,
            progress_enabled=self.config.channels.send_progress,
            cost_tracker=self._cost_tracker,
            lane_scheduler=self._lane_scheduler,
        )
        self.tools.register(delegate_tool)

        # spawn_task shares delegate's execution engine so its background worker
        # runs real tool calls (exec/write_file/cronjob) through the approval
        # flow, instead of being a tool-less completion that only "plans".
        from echo_agent.agent.tools.delegate import SpawnTool

        spawn_tool = SpawnTool(
            provider=self.provider,
            bus=self.bus,
            tool_registry=self.tools,
            approval_gate=self.approval_gate,
            credentials=self.credentials,
            model_router=self.router,
            default_model=self._default_model,
            max_iterations=self.config.multi_agent.max_iterations,
            cost_tracker=self._cost_tracker,
            lane_scheduler=self._lane_scheduler,
        )
        self.tools.register(spawn_tool)
        logger.info("Delegation enabled with {} worker templates", len(worker_registry.list()))

    def set_plugin_manager(self, manager: Any) -> None:
        """Attach the plugin manager after bootstrap. Passes hook_registry to InferenceStage."""
        from echo_agent.plugins.runtime import RuntimeExtension

        self._plugin_manager = manager
        extension = manager.runtime_extension
        self._runtime_extension = extension if isinstance(extension, RuntimeExtension) else None
        self.config._runtime_extension = self._runtime_extension
        self.tools.set_execution_guard(self._assert_runtime_healthy)
        self._inference_stage.set_hook_registry(manager.hooks)
        if self._native_tools_deferred:
            self._register_tools(self._scheduler, self._task_manager, self._workflow_engine)
            self._setup_delegation()
            self._native_tools_deferred = False

    def set_evolution_engine(self, engine: Any) -> None:
        """Attach the evolution engine after bootstrap. Registers its tools and shares hooks."""
        self.evolution = engine
        if engine is None:
            return
        # Register agent-facing evolution tools so the LLM can introspect / trigger.
        try:
            from echo_agent.evolution.tools import build_evolution_tools

            for tool in build_evolution_tools(engine):
                self.tools.register(tool)
        except Exception as e:
            logger.warning("Failed to register evolution tools: {}", e)

    @property
    def is_running(self) -> bool:
        return self._running

    # ── Public accessors for the dashboard/gateway API ───────────────────────
    # These back the read paths in gateway/api/{analytics,cron_api,tasks,logs}.
    # The underlying state is held privately; exposing it via properties keeps a
    # stable public contract without leaking mutation access to internals.

    @property
    def cost_tracker(self) -> Any:
        """CostTracker backing the analytics API (daily/skill/channel usage)."""
        return self._cost_tracker

    @property
    def scheduler(self) -> Any:
        """Cron scheduler backing the cron API; None when scheduling is off."""
        return self._scheduler

    @property
    def task_manager(self) -> Any:
        """TaskManager backing the tasks API; None when no manager was wired."""
        return self._task_manager

    @property
    def workflow_engine(self) -> Any:
        """WorkflowEngine for DAG advance on task completion; None when unwired."""
        return self._workflow_engine

    def set_clarification_attempt_listener(self, listener: Callable[[str, str], None]) -> None:
        self._release_clarification_attempt = listener

    @property
    def turn_runs(self) -> Any:
        """Durable per-event lifecycle ledger; None without persistent storage."""
        return self._turn_runs

    def unblock_session_for_reset(self, session_key: str) -> None:
        """Release human-input waits before an explicit reset takes the lock.

        Clarification and approval tools intentionally wait while holding the
        per-session turn lock. A manual reset that waited for that same lock
        before cancelling them could deadlock until their long timeout. This
        narrow pre-reset hook only wakes those waits; cache/history mutation
        still happens later under the lock.
        """
        self.clarify.cancel_session(session_key)
        self.approval.cancel_session(session_key, reason="session reset")

    async def _mark_turn_running(
        self,
        event_id: str,
        session_key: str,
        *,
        context_key: str,
        trace_id: str,
        metadata: dict[str, Any] | None = None,
    ) -> bool:
        turn_runs = getattr(self, "_turn_runs", None)
        if turn_runs is None:
            return True
        try:
            return await turn_runs.mark_running(
                event_id,
                session_key,
                context_key=context_key,
                trace_id=trace_id,
                metadata=metadata,
            )
        except Exception as e:
            logger.warning("Turn running ledger write failed for {}: {}", event_id, e)
            # Preserve the ledger's best-effort availability contract. Built-in
            # SQLite returns an authoritative bool; a storage outage must not
            # silently drop every otherwise valid inbound message.
            return True

    async def _mark_turn_terminal(
        self,
        event_id: str,
        status: str,
        *,
        response_text: str = "",
        error: str = "",
    ) -> None:
        """Best-effort observability write; never turn it into a task failure."""
        turn_runs = getattr(self, "_turn_runs", None)
        if turn_runs is None:
            return
        try:
            await turn_runs.mark_terminal(
                event_id,
                status,
                response_text=response_text,
                error=error,
            )
        except Exception as e:
            logger.warning("Turn terminal ledger write failed for {}: {}", event_id, e)

    async def _on_inbound_rejected(self, event: InboundEvent, reason: str) -> None:
        """Converge ledger/task state when the bus refuses an accepted event."""
        if event.is_control:
            return
        interrupt = getattr(self, "interrupt", None)
        discard = getattr(interrupt, "discard", None)
        if callable(discard):
            discard(event.session_key, event.event_id)
        status = "interrupted" if reason == "shutdown" else "failed"
        await self._record_cron_outcome(event, "error", reason)
        await self._record_task_outcome(event, "error", reason)
        await self._mark_turn_terminal(event.event_id, status, error=reason)

    async def reset_session_state(self, session_key: str) -> None:
        """Clear every reset-bounded, prompt-bearing process-local state.

        Durable user/environment memories intentionally survive. Persisted
        episodes and plans are isolated by the incremented conversation epoch,
        so no destructive database purge is needed here.
        """
        from echo_agent.session.context_epoch import belongs_to_session

        async with self._state_lock:
            for cache in (
                self._working_memories,
                self._memory_snapshots,
                getattr(self, "_last_context_budgets", {}),
                self._memory_snapshot_ids,
                self._retrieval_cache,
            ):
                for key in list(cache):
                    if belongs_to_session(key, session_key):
                        cache.pop(key, None)
            for key in list(self._memory_snapshot_meta):
                if belongs_to_session(key, session_key):
                    self._memory_snapshot_meta.pop(key, None)
        self.compressor.on_session_reset(session_key)
        self._response_stage.on_session_reset(session_key)
        # Reset happens under the session lock in GatewayServer, so no normal
        # turn can be executing here. These are defensive cleanup for abandoned
        # prompts/control state from a disconnected client.
        self.unblock_session_for_reset(session_key)
        self.interrupt.clear(session_key)
        # Tool approvals are scoped to the durable session identity rather than
        # the conversation epoch.  Explicitly clear the session map here so a
        # reset cannot inherit SESSION / SESSION_ALL grants.  ALWAYS grants stay
        # effective because ApprovalAllowlist retains them in its permanent set.
        self.approval_gate.clear_session(session_key)

    @property
    def log_buffer(self) -> Any:
        """Recent structured log records backing the logs API.

        Sourced from the process-global buffer, so it reflects all logging
        regardless of which subsystem emitted it.
        """
        from echo_agent.observability.log_buffer import get_log_buffer

        return get_log_buffer()

    def _resolved_vector_dimensions(self) -> int:
        """Dimension for knowledge attach: explicit config wins, then the live
        index, then the local model's known dim, then the legacy default."""
        if self.config.memory.vector_dimensions:
            return self.config.memory.vector_dimensions
        if self._vector_index is not None and self._vector_index.dimensions:
            return self._vector_index.dimensions
        if self._local_embedder is not None and self._local_embedder.dimensions:
            return self._local_embedder.dimensions
        return 1536

    async def _resolve_embed_and_index(self, storage: Any) -> None:
        """阶段 B：探针定案 backend，构造 VectorIndex 与依赖它的消费者。

        由 start() 在向量初始化前调用。provider 模式探针失败抛 RuntimeError（不回退），
        auto 模式探针失败静默回退 fastembed，local 模式（候选恒为 None）直接走本地兜底。
        """
        config = self.config
        # memory.enabled 关闭时,阶段 A 的 _init_advanced_memory 整段被跳过,
        # 原实现下不存在任何向量索引/消费者,这里同样短路以保持行为一致。
        if not config.memory.enabled:
            return
        # vector_enabled=False 或无 storage 时,探针+建索引整段跳过,但消费者仍需
        # 按原语义接线(关键词模式):改造前 HybridRetriever/矛盾检测/reflection/预取
        # 的构造在向量块之外,只受各自开关+storage 控制。此处以 vector_index=None、
        # embed_fn=None 调用 _wire_vector_consumers,HybridRetriever 退化为 BM25。
        if not (config.memory.vector_enabled and storage):
            self._wire_vector_consumers(None, None)
            return
        candidate, emb_model = self._embed_candidate
        embed_fn = None
        self._embed_model_id = ""
        self._local_embedder = None
        probe_dim = 0

        use_provider = False
        if candidate is not None:
            dim = await probe_embed_provider(
                candidate,
                emb_model,
                config.memory.embed_timeout_seconds,
            )
            if dim > 0:
                use_provider = True
                probe_dim = dim
            elif self._embed_backend == "provider":
                raise RuntimeError(
                    "memory.embedding_backend=provider but the embedding probe "
                    "failed; fix the endpoint or switch to auto/local."
                )
            else:
                use_provider = False  # auto：静默回退 fastembed
        elif self._embed_backend == "provider":
            # provider 模式却没挑到任何 embed 候选（主 provider 无 embed 能力且无路由）：
            # 契约要求强制 provider、不回退，这里同样报错而非静默降级。
            raise RuntimeError(
                "memory.embedding_backend=provider but no embed-capable provider "
                "is available; register one or switch to auto/local."
            )

        if use_provider:
            # _ProviderEmbedFn 失败返回 []（非 None），且连续失败熔断，止损后靠重启重决策。
            embed_fn = _ProviderEmbedFn(candidate, emb_model)
            self._embed_model_id = _embed_model_identity(candidate, emb_model)
        else:
            embed_fn, self._embed_model_id, self._local_embedder = resolve_embed_fallback(
                None,
                emb_model,
                config.memory.local_embedding_model,
                local_load_timeout=config.memory.embed_load_timeout_seconds,
                hf_endpoint=config.memory.hf_embedding_endpoint,
                cache_dir=config.memory.local_embedding_cache_dir,
                max_load_attempts=config.memory.local_embedding_max_load_attempts,
                retry_backoff=config.memory.local_embedding_retry_backoff_seconds,
            )

        from echo_agent.memory.vectors import VectorIndex

        # 维度优先用探针实测值（config.vector_dimensions 默认 0=自动跟随），
        # 让索引在首个向量入库前就知道正确维度。
        vector_index = VectorIndex(
            storage,
            dimensions=probe_dim or config.memory.vector_dimensions,
            model_id=self._embed_model_id,
        )
        self._vector_index = vector_index
        self._embed_fn = embed_fn
        self.memory.set_vector_index(vector_index)
        self.memory.set_embed_fn(embed_fn)
        self.consolidator.set_embed_fn(embed_fn)
        if self._episodic is not None and embed_fn is not None:
            # Same vector floor as the hybrid retriever: a low-cosine episode
            # must not enter the candidate pool (it would only be filtered later
            # at the retrieve() admission gate — cheaper to drop it at source).
            self._episodic.attach_embedding(
                embed_fn,
                vector_index,
                min_similarity=config.memory.rrf_min_similarity,
            )
        self._wire_vector_consumers(vector_index, embed_fn)

    def _wire_vector_consumers(self, vector_index: Any, embed_fn: Any) -> None:
        """构造依赖最终 vector_index/embed_fn 的消费者（矛盾检测/reflection/混合检索），
        并把 __init__ 阶段以 None 占位的持有者（context_stage / memory 工具 / prefetcher）
        重新指向最终对象——这些持有者在 __init__ 里按值捕获引用，不重指会永久停在 None。"""
        config = self.config
        storage = self._storage
        forgetting = self.memory.forgetting_curve

        if config.memory.contradiction_detection and storage:
            from echo_agent.memory.contradiction import ContradictionDetector

            # R1 Task8:裁决 mark_superseded 走 loop 单例 service 的 maintenance
            # 通道(统一失效+审计)。矛盾镜像跟踪(unresolved 标记/清除)仍直接落 store。
            detector = ContradictionDetector(
                storage,
                vector_index,
                store=self.memory,
                service=self._memory_service,
            )
            self._contradiction_detector = detector
            self.consolidator.set_contradiction_detector(detector)
            self.consolidator.set_auto_resolve_contradictions(config.memory.auto_resolve_contradictions)
            # memory 工具在 _register_tools 时以 None 建成，这里补上检测器引用。
            mem_tool = self.tools.get("memory")
            if mem_tool is not None and hasattr(mem_tool, "_contradiction_detector"):
                mem_tool._contradiction_detector = detector

        if config.memory.reflection_enabled:
            from echo_agent.memory.reflection import ReflectionEngine

            # R1 Task8:reflection 的写(蒸馏 add/清 tag/裁决 mark_superseded)注入
            # loop 单例 service,统一走 maintenance 通道失效+审计。收口前就近 new 的
            # reflection service 无 audit_path,审计 no-op——收敛后一并落统一审计。
            self.consolidator.set_reflection(
                ReflectionEngine(
                    self._memory_service,
                    llm_call=self.provider.chat_with_retry,
                    contradiction_detector=self._contradiction_detector,
                )
            )

        from echo_agent.memory.retrieval import HybridRetriever

        def entries_fn() -> list:
            return list(self.memory._entries.values())

        # Episode candidates by relevance (semantic + LIKE), assembled inside
        # retrieve() so they ride the same call the prefetcher warms — this is
        # what keeps episodic recall alive on the CLI degrade-on-miss path (a
        # cache hit now carries episodes). None-safe: no episodic manager ⇒ no
        # episode candidates, retrieval stays memory-only.
        episodic_mgr = self._episodic

        async def _episode_search(query: str, session_key: str, limit: int) -> list:
            if episodic_mgr is None:
                return []
            return await episodic_mgr.search_episodes(query, session_key=session_key or None, limit=limit)

        # Optional cross-encoder reranker. Built once here; the rerank_fn closure
        # bounds each call with the INFERENCE budget so a slow/still-loading model
        # degrades THIS turn to the un-reranked RRF order instead of stalling the
        # reply. The model load gets its own, far larger budget: a ~1GB ONNX load
        # can never finish inside a per-turn budget, and sharing one value meant
        # every wait timed out (silent permanent degrade). start() warms the model
        # in the background so the first real turn likely finds it hot.
        rerank_fn = None
        rerank_min_score = None
        if config.memory.rerank_enabled:
            from echo_agent.memory.local_rerank import LocalReranker

            self._reranker = LocalReranker(
                model_name=config.memory.rerank_model,
                load_timeout_seconds=config.memory.rerank_load_timeout_seconds,
                hf_endpoint=config.memory.hf_embedding_endpoint,
                cache_dir=config.memory.local_embedding_cache_dir,
                max_load_attempts=config.memory.local_embedding_max_load_attempts,
                retry_backoff_seconds=config.memory.local_embedding_retry_backoff_seconds,
            )
            _reranker = self._reranker
            _rerank_budget = max(0.1, float(config.memory.rerank_timeout_seconds))

            async def rerank_fn(query: str, docs: list) -> "list[float] | None":
                try:
                    return await asyncio.wait_for(_reranker.rerank(query, docs), timeout=_rerank_budget)
                except (asyncio.TimeoutError, TimeoutError):
                    logger.debug("Rerank exceeded {}s budget; keeping RRF order", _rerank_budget)
                    return None

            _floor = float(config.memory.rerank_min_score)
            rerank_min_score = _floor if _floor > 0 else None

        self._hybrid_retriever = HybridRetriever(
            entries_fn=entries_fn,
            vector_index=vector_index,
            forgetting=forgetting,
            embed_fn=embed_fn,
            embed_timeout=config.memory.embed_timeout_seconds,
            visibility_fn=self.memory.is_visible_in_session,
            episode_search_fn=_episode_search if episodic_mgr is not None else None,
            episode_visible_fn=self.memory.is_episode_visible,
            is_unresolved_fn=self.memory.is_unresolved,
            min_similarity=config.memory.rrf_min_similarity,
            rerank_fn=rerank_fn,
            rerank_top_k=config.memory.rerank_top_k,
            rerank_min_score=rerank_min_score,
        )
        self.memory.set_retriever(self._hybrid_retriever)
        # The stages hold the references passed at construction, so update both
        # once the retriever is ready.
        self._context_stage._hybrid_retriever = self._hybrid_retriever
        self._prefetcher = self._build_retrieval_prefetcher(config)
        self._response_stage._prefetcher = self._prefetcher

    def _build_retrieval_prefetcher(self, config: Config) -> RetrievalPrefetcher:
        async def _knowledge_fetch(query: str, user_id: str, channel: str = "") -> str:
            # Use the same keyword and vector retrieval as the inline path so
            # a cache hit retains vector recall.
            results = await self.knowledge.search_async(
                query, limit=config.knowledge.max_results, user_id=user_id, channel=channel
            )
            return self.knowledge.format_results(results)

        return RetrievalPrefetcher(
            self._hybrid_retriever,
            self._put_retrieval_cache,
            # The inline path's budget is five memories and three episodes.
            limit=8,
            knowledge_fetch=_knowledge_fetch if self.knowledge else None,
        )

    async def _warmup_embedding(self) -> None:
        """Prime the embedding backend once at startup.

        The inline retrieval budget (memory.retrieval_miss_timeout_seconds,
        default 0.8s) is spent almost entirely on the FIRST embedding call —
        a local fastembed model lazy-loads/JITs on first use, then serves
        subsequent queries in ~10-50ms. Without a warmup the first real turn
        (and every topic-switch cache miss until the model is hot) times out
        and degrades to keyword-only — dropping the one signal that carries
        absolute relevance. A throwaway embed here moves that cost off the
        user-facing path. Best-effort: failure just leaves the old lazy
        behavior intact.
        """
        if self._embed_fn is None:
            return
        try:
            await asyncio.wait_for(
                self._embed_fn("warmup"),
                timeout=self.config.memory.embed_load_timeout_seconds,
            )
            logger.info("Embedding backend warmed up")
        except Exception as e:
            logger.debug("Embedding warmup skipped ({}); first query will lazy-load", e)

    async def _warmup_reranker(self) -> None:
        """Prime the cross-encoder reranker once at startup.

        Same reasoning as _warmup_embedding, only more so: the reranker model is
        an order of magnitude larger (~1GB ONNX), so its first-use lazy load can
        never fit inside a per-turn budget. Without a warmup the reranker is
        effectively dead weight — every turn waits out the inference budget, gets
        None, and silently keeps the RRF order, while the model file sits unused
        on disk. Warming it here moves that one-time cost off the user-facing path.

        The wait uses the LOAD budget (not the per-turn inference budget) because
        that is what is actually happening here. Outcome is logged at INFO/WARNING
        rather than DEBUG: "is the reranker actually serving?" is otherwise
        unanswerable from the logs, which is exactly how a permanently degraded
        reranker went unnoticed.
        """
        if self._reranker is None:
            return
        budget = self.config.memory.rerank_load_timeout_seconds
        # LocalReranker.rerank already bounds its own load wait by the load
        # budget, and only THEN runs inference. So this outer guard gets the load
        # budget plus one inference budget — sized at exactly the load budget it
        # could abort a load that had just succeeded and report a misleading
        # failure. This is only a backstop against a wedged call; the inner waits
        # are what normally decide the outcome.
        guard = budget + max(0.1, float(self.config.memory.rerank_timeout_seconds))
        try:
            scores = await asyncio.wait_for(
                self._reranker.rerank("warmup", ["warmup document"]),
                timeout=guard,
            )
        except Exception as e:
            logger.warning(
                "Reranker warmup failed ({}); retrieval keeps the RRF order until the model loads on a later turn",
                e,
            )
            return
        if scores:
            logger.info("Reranker warmed up: {}", self.config.memory.rerank_model)
        else:
            # rerank() swallows its own failures and returns None, so an empty
            # result here means "not ready" — the load is still running, hit its
            # own budget, or failed. Either way retrieval degrades to RRF order,
            # and that must be visible.
            logger.warning(
                "Reranker '{}' not ready after {}s; retrieval keeps the un-reranked "
                "RRF order until the background load completes",
                self.config.memory.rerank_model,
                budget,
            )

    async def start(self) -> None:
        if getattr(self, "_native_tools_deferred", False):
            raise RuntimeError("required plugins must be activated before starting the agent")
        if getattr(self, "_runtime_extension", None) is not None:
            await self._runtime_extension.recover()
            self._runtime_failure = None
        # Rejections happen outside the normal inbound handler (session limiter,
        # shutdown deadline), so subscribe a dedicated lifecycle sink before the
        # bus can leave any already-accepted event without a terminal record.
        self.bus.subscribe_inbound_rejected(self._on_inbound_rejected)
        # Reconcile before any expensive initialization and, critically, before
        # subscribing to inbound traffic.  Every non-terminal row at this point
        # belongs to a process instance that can no longer finish it.
        if self._turn_runs is not None:
            try:
                reconciled = await self._turn_runs.reconcile_orphaned()
                if reconciled:
                    logger.info("Reconciled {} orphaned agent turn(s) at startup", reconciled)
            except Exception as e:
                # The ledger is observability/reconnect state.  A storage failure
                # here must be visible but must not make the whole agent unavailable.
                logger.warning("Turn-run startup reconciliation failed: {}", e)
        harness = getattr(self, "_harness", None)
        if harness is not None:
            try:
                # Idempotent: AppRuntime already starts the harness in the
                # full runtime; direct bootstrap/AgentLoop users start here.
                start = getattr(harness, "start", None)
                if callable(start):
                    await start()
                else:
                    await harness.ensure_schema()
                    await harness.resume_interrupted()
            except Exception as e:
                logger.warning("Harness startup recovery failed: {}", e)
            if isinstance(getattr(self, "approval", None), ApprovalManager):
                await self.approval.sync_pending()
        await self._resolve_embed_and_index(self._storage)
        if self._embed_fn is not None:
            # Off the critical path: warm the model in the background so startup
            # isn't blocked, but the first retrieval likely finds it hot.
            self._spawn_background(self._warmup_embedding())
        if self._reranker is not None:
            # Same deal for the reranker, and it matters more here: its model is
            # ~20x larger, so without this the first turns are guaranteed to
            # degrade to the RRF order.
            self._spawn_background(self._warmup_reranker())
        if self._vector_index is not None:
            # Order matters: purge orphan rows BEFORE the index loads (so they
            # never enter the matrix), then queue re-embeds for entries whose
            # vector is missing or was produced by a different model.
            try:
                await self.memory.scan_orphan_vectors()
            except Exception as e:
                logger.warning("Orphan vector scan failed: {}", e)
            await self._vector_index.initialize()
            queued = self.memory.queue_missing_embeds(self._vector_index.stale_source_ids)
            if queued:
                self._spawn_background(self.memory.flush_pending_embeds())
            if self._episodic is not None:
                try:
                    await self._episodic.requeue_stale(self._vector_index.stale_source_ids)
                except Exception as e:
                    logger.warning("Episodic stale re-embed failed: {}", e)
        # Knowledge vectors reuse the same embed_fn but stay in their own sidecar
        # store. Inject here in start() — both self.knowledge and self._embed_fn
        # are assigned during __init__, but _init_advanced_memory runs before
        # knowledge is constructed, so injection cannot live there.
        if self.knowledge is not None and self._embed_fn is not None:
            self.knowledge.attach_embedding(
                self._embed_fn,
                self._resolved_vector_dimensions(),
                embed_timeout=self.config.memory.embed_timeout_seconds,
                model_id=self._embed_model_id,
                retry_embeddings=self._embed_fn.retry if isinstance(self._embed_fn, _ProviderEmbedFn) else None,
            )
        if self.knowledge is not None and self.knowledge.needs_vector_backfill():
            self._spawn_background(self.knowledge.rebuild_async())
        await self._cost_tracker.load()
        if self._contradiction_detector is not None:
            try:
                self.memory.reset_unresolved()
                # unresolved 镜像本身是全局索引,启动重建必须扫全库——这是
                # get_unresolved 唯一合法的不带 memory_scope(全库)调用方。
                for c in await self._contradiction_detector.get_unresolved(limit=10000):
                    self.memory.mark_contradiction_unresolved(c.id, c.memory_id_a, c.memory_id_b)
            except Exception as e:
                logger.warning("Unresolved-contradiction rebuild failed: {}", e)
        # DURABLE, not DISCARDABLE: MCP startup is the only thing that ever
        # registers these tools, so if the background pool happens to be
        # saturated at boot a DISCARDABLE task is dropped and the agent runs
        # for its whole lifetime with no MCP tools and no error anyone sees.
        from echo_agent.agent.background import Tier

        if getattr(self, "_runtime_extension", None) is not None:
            await self._start_mcp_background()
            self._assert_runtime_healthy()
        else:
            self._spawn_background(self._start_mcp_background(), tier=Tier.DURABLE)
        self._start_spill_sweeper()
        self._start_artifact_sweeper()
        # Skill admission candidate store: ensure schema exists before the first
        # background skill review can stage a candidate. Must run BEFORE
        # subscribe_inbound to close the startup race where an inbound event
        # triggers a review against a not-yet-created table. Independent of evolution.
        if self._skill_candidate_store is not None:
            try:
                await self._skill_candidate_store.init_schema()
            except Exception as e:
                logger.warning("Skill candidate store schema init failed: {}", e)
        self.bus.subscribe_inbound(self._on_inbound)
        # 置位必须在 subscribe_inbound 之后、且在所有可抛异常的初始化完成之后:
        # 之前 _running=True 在 start() 首行,embedding 探针/索引初始化中途抛错时
        # 健康检查(app.py 以 is_running 为 HEALTHY 判据)会对一个收不了消息的
        # 半启动实例误报健康。
        self._running = True
        if self._plugin_manager:
            await self._plugin_manager.hooks.dispatch("on_agent_start")
        if self.evolution is not None:
            try:
                await self.evolution.start()
            except Exception as e:
                logger.warning("Evolution engine failed to start: {}", e)
        logger.info("Agent loop started")

    async def _flush_memory_before_compaction(self) -> None:
        """Pre-Compaction Memory Flush: drain pending memory work before compaction."""
        memory = getattr(self, "memory", None)
        flush = getattr(memory, "flush_pending_embeds", None)
        if callable(flush):
            try:
                await flush()
            except Exception as e:
                logger.debug("Pre-compaction embed flush failed: {}", e)
        service = getattr(self, "_memory_service", None)
        service_flush = getattr(service, "flush_for_compaction", None)
        if callable(service_flush):
            await service_flush()

    async def stop(self, *, close_shared_browser_sessions: bool = True) -> None:
        self._running = False
        self.bus.unsubscribe_inbound(self._on_inbound)
        self.bus.unsubscribe_inbound_rejected(self._on_inbound_rejected)
        if isinstance(getattr(self, "approval", None), ApprovalManager):
            await self.approval.sync_pending()
        if self.evolution is not None:
            try:
                await self.evolution.stop()
            except Exception as e:
                logger.debug("Evolution engine stop raised: {}", e)
        plugin_owns_tool = None
        if self._plugin_manager:
            # The stop hook is the plugin's last notification while every tool
            # and shared dependency is still alive. Plugin-registered tools are
            # owned and closed by PluginManager (whether or not the plugin has a
            # deactivate hook), so exclude them from the registry-wide close
            # below to avoid double-closing non-idempotent third-party resources.
            await self._plugin_manager.hooks.dispatch("on_agent_stop")
            plugin_owns_tool = getattr(self._plugin_manager, "owns_tool", None)
        # Tools may own work that depends on plugins, MCP clients, credentials,
        # or other tools. Close every duck-typed lifecycle owner in reverse
        # registration order (LIFO) before dismantling those dependencies. This
        # covers SpawnTool as well as ProcessTool and future host-owned tools
        # without another hard-coded shutdown branch.
        for name in reversed(self.tools.tool_names):
            tool = self.tools.get(name)
            if tool is not None and callable(plugin_owns_tool) and plugin_owns_tool(tool) is True:
                continue
            close = getattr(tool, "aclose", None)
            if not callable(close):
                continue
            try:
                await close()
            except Exception as e:
                logger.debug("{} aclose raised (ignored): {}", name, e)
        if self._plugin_manager:
            await self._plugin_manager.shutdown()
        if self.mcp_manager:
            await self.mcp_manager.stop_all()
        try:
            from echo_agent.agent.browser.session import manager as _browser_manager

            if close_shared_browser_sessions:
                await _browser_manager.close_all()
        except Exception as e:
            logger.debug("browser manager close_all raised (ignored): {}", e)
        # spill 清扫循环不属于调度器,自己收。它绝大多数时间停在 sleep 上,
        # cancel 即刻生效;正在 to_thread 里扫的那一轮会跑完(线程不可中断),
        # 故这里等它,不 fire-and-forget。
        if self._spill_sweep_task is not None:
            self._spill_sweep_task.cancel()
            try:
                await self._spill_sweep_task
            except (asyncio.CancelledError, Exception) as e:  # noqa: BLE001
                if not isinstance(e, asyncio.CancelledError):
                    logger.debug("spill 清扫任务收尾异常(忽略): {}", e)
            self._spill_sweep_task = None
        if self._artifact_sweep_task is not None:
            self._artifact_sweep_task.cancel()
            try:
                await self._artifact_sweep_task
            except (asyncio.CancelledError, Exception) as e:  # noqa: BLE001
                if not isinstance(e, asyncio.CancelledError):
                    logger.debug("artifact cleanup shutdown failed (ignored): {}", e)
            self._artifact_sweep_task = None
        # All background work is spawned via ``_spawn_background`` and owned by
        # the scheduler; ``aclose`` cancels discardable tasks and flushes durable
        # ones. This is the single shutdown path for background work.
        await self._bg_scheduler.aclose(timeout=10.0)
        harness = getattr(self, "_harness", None)
        if harness is not None and getattr(self, "_owns_harness", True):
            try:
                await harness.close()
            except Exception as e:
                logger.debug("Harness close raised (ignored): {}", e)
        # 调度器 aclose 后再排空 store 的在途镜像任务:DURABLE 任务可能刚产生镜像写,
        # 顺序不能反。消除关闭时 aiosqlite 向已关闭事件循环回调的资源警告。
        if getattr(self, "memory", None) is not None:
            try:
                await self.memory.aclose()
            except Exception as e:
                logger.debug("Memory store aclose raised (ignored): {}", e)
        # Release the local embedder's dedicated thread pool, if one was built.
        if self._local_embedder is not None:
            try:
                self._local_embedder.close()
            except Exception as e:
                logger.debug("Local embedder close raised (ignored): {}", e)
        # Same for the reranker's dedicated pool.
        if self._reranker is not None:
            try:
                self._reranker.close()
            except Exception as e:
                logger.debug("Local reranker close raised (ignored): {}", e)
        # Export the final telemetry batch only after every task/tool that can
        # create spans has stopped. TelemetryManager.shutdown is synchronous and
        # idempotent, but keep this boundary best-effort for embedded/custom
        # managers so it cannot prevent the rest of process shutdown.
        if self._telemetry is not None:
            try:
                self._telemetry.shutdown()
            except Exception as e:
                logger.debug("Telemetry shutdown raised (ignored): {}", e)
        logger.info("Agent loop stopped")

    def _spawn_background(self, coro: Any, *, tier: Any = None) -> None:
        from echo_agent.agent.background import Tier

        self._bg_scheduler.spawn(coro, tier=tier or Tier.DISCARDABLE)

    def _start_spill_sweeper(self) -> None:
        """启动 spill 清扫循环,持有独立生命周期,不进 BackgroundScheduler。

        调度器是为"有界的一次性工作"设计的,而这是个永不返回的循环,放进去有两个
        后果:启动时若池已饱和,DISCARDABLE 会被永久丢弃(不是漏一轮,是这辈子
        不再清扫);启动成功则永久占住一个信号量槽,max_background_tasks=1 时后续
        DURABLE 全部排队等它——而它永远不结束。

        不以 spill.enabled 为条件:关掉开关只是不再产生新产物,已有的敏感内容
        仍须继续受 retentionDays/maxTotalMb 约束。目录不存在时循环自身是 no-op,
        所以无条件启动是安全的。
        """
        from echo_agent.spill.sweeper import sweep_forever

        # 挂在 start() 而非 __init__:AgentLoop 在 app.py 里于事件循环之外构造,
        # 那里 create_task 会抛 "no running event loop"。
        self._spill_sweep_task = asyncio.create_task(
            sweep_forever(
                self._spill_store.root,
                self.config.spill.retention_days,
                self.config.spill.max_total_mb,
                self.config.spill.sweep_interval_hours,
            )
        )

    def _start_artifact_sweeper(self) -> None:
        """Own the perpetual user-artifact retention loop outside the worker pool."""
        if not self.config.artifacts.enabled:
            return
        from echo_agent.artifacts.sweeper import sweep_forever

        workspace_root = self.workspace.resolve()
        configured_root = workspace_root / self.config.artifacts.root_dir
        root = configured_root.resolve()
        try:
            root.relative_to(workspace_root)
        except ValueError:
            logger.error("Artifact cleanup disabled: configured root escapes the workspace")
            return
        if configured_root.is_symlink():
            logger.error("Artifact cleanup disabled: configured root is a symbolic link")
            return
        self._artifact_sweep_task = asyncio.create_task(
            sweep_forever(
                root,
                self.config.artifacts.retention_days,
                self.config.artifacts.max_total_mb,
                self.config.artifacts.sweep_interval_hours,
            )
        )

    async def _lru_put(self, cache: OrderedDict, key: str, value: Any) -> None:  # type: ignore[type-arg]
        async with self._state_lock:
            cache[key] = value
            cache.move_to_end(key)
            while len(cache) > self._max_cached_sessions:
                cache.popitem(last=False)

    async def put_memory_snapshot(
        self,
        key: str,
        value: str,
        ids: "frozenset[str] | None" = None,
        scope: str = "",
        version: int = 0,
    ) -> None:
        """快照缓存的唯一写入入口:经统一 LRU 管控。同时写入进入快照的 entry.id 集,
        供动态召回去重。并记录构建时的 (scope, version),读侧据此按 scope 版本校验:
        某 scope 被写后 bump 版本,挂在任意 session_key 上的旧快照都因版本不符失效。"""
        await self._lru_put(self._memory_snapshots, key, value)
        await self._lru_put(self._memory_snapshot_ids, key, ids or frozenset())
        async with self._state_lock:
            self._memory_snapshot_meta[key] = (scope, version)
            # meta 不走 _lru_put,快照被 LRU 逐出后其 meta 会残留。按当前快照键集
            # 剪除孤儿 meta,保证 meta 不超出快照上限、不无界增长(读侧已先 gate
            # session_key in _memory_snapshots,孤儿 meta 不会误命中,但须防泄漏)。
            if len(self._memory_snapshot_meta) > len(self._memory_snapshots):
                live = set(self._memory_snapshots)
                for k in [mk for mk in self._memory_snapshot_meta if mk not in live]:
                    del self._memory_snapshot_meta[k]

    def _scope_version(self, scope: str) -> int:
        # Both counters only increase. Include global changes even for a scope
        # with no cached snapshot yet, and for reads already in flight.
        return getattr(self, "_global_memory_version", 0) + self._scope_versions.get(scope, 0)

    async def _clear_memory_snapshot(self, session_key: str) -> None:
        async with self._state_lock:
            self._memory_snapshots.pop(session_key, None)
            self._memory_snapshot_ids.pop(session_key, None)
            self._memory_snapshot_meta.pop(session_key, None)

    async def _invalidate_memory_caches(self, scope: str, global_scope: bool = False) -> None:
        """记忆写操作后的缓存失效。per-scope 用版本号:bump 该 scope 的版本,
        使所有在旧版本下构建、共享该 memory_scope 的快照/检索缓存(可能挂在
        不同 session_key 上)读取时因版本不符而失效——根治按单 session_key
        pop 清不掉跨通道共享 scope 的问题。environment/矛盾裁决影响所有会话,
        仍全局 clear。"""
        async with self._state_lock:
            if global_scope:
                self._global_memory_version = getattr(self, "_global_memory_version", 0) + 1
                self._memory_snapshots.clear()
                self._memory_snapshot_ids.clear()
                self._memory_snapshot_meta.clear()
                self._retrieval_cache.clear()
            else:
                self._scope_versions[scope] = self._scope_versions.get(scope, 0) + 1

    async def _put_retrieval_cache(self, session_key: str, entry: Any) -> None:
        """检索预取缓存的唯一写入入口:复用统一 LRU(锁 + 上限),
        与 snapshot 缓存共用上限策略,避免无界增长。"""
        await self._lru_put(self._retrieval_cache, session_key, entry)

    def _get_retrieval_cache(self, session_key: str) -> Any:
        return self._retrieval_cache.get(session_key)

    async def _start_mcp_background(self) -> None:
        try:
            await self._start_mcp()
        except Exception as e:
            from echo_agent.plugins.runtime import RuntimeExtensionError
            if isinstance(e, RuntimeExtensionError):
                self._runtime_failure = e
                if self.mcp_manager is not None:
                    await self.mcp_manager.stop_all()
                raise
            logger.error("MCP initialization failed (agent continues without MCP tools): {}", e)

    def _assert_runtime_healthy(self) -> None:
        failure = getattr(self, "_runtime_failure", None)
        if failure is not None:
            raise failure
        if getattr(self, "_runtime_extension", None) is not None and self.mcp_manager is not None:
            self.mcp_manager.assert_extension_healthy()

    async def _start_mcp(self) -> None:
        # tools.mcp.enabled 是 setup 向导写入的总开关,而这里过去只读 mcp_servers,
        # 全代码库没有任何位置读它 —— 用户在向导里取消勾选 MCP、配置写入
        # enabled: false,重启后所有 server 照旧连接。这就是那段注释声称要修掉的
        # fake toggle 换个地方复现。显式关闭必须压过"还有 server 配置"。
        if not self.config.tools.mcp.enabled:
            if self.config.tools.mcp_servers:
                logger.info(
                    "MCP is disabled (tools.mcp.enabled=false) — skipping {} configured server(s)",
                    len(self.config.tools.mcp_servers),
                )
            return

        mcp_servers = self._filter_mcp_servers(self.config.tools.mcp_servers)
        if not mcp_servers:
            return
        from echo_agent.mcp.manager import MCPManager

        self.mcp_manager = MCPManager(
            workspace=self.workspace,
            security_policy=self.config.tools.mcp_security_policy,
            extension=getattr(self, "_runtime_extension", None),
            breaker_registry=(
                getattr(self, "_harness", None).breakers
                if getattr(self, "_harness", None) is not None else None
            ),
        )
        await self.mcp_manager.start_all(mcp_servers)
        await self.mcp_manager.discover_tools(self.tools)
        self._assert_runtime_healthy()
        self._apply_runtime_tool_policy()

    def _apply_runtime_tool_policy(self) -> None:
        from echo_agent.security.tool_policy import is_tool_allowed

        for name in list(self.tools.tool_names):
            if name.startswith("mcp_") and not is_tool_allowed(self.config, name):
                self.tools.unregister(name)
                logger.info("Tool policy skipped MCP tool '{}'", name)

    def _filter_mcp_servers(self, servers: dict[str, Any]) -> dict[str, Any]:
        filtered: dict[str, Any] = {}
        for name, cfg in servers.items():
            if cfg.url and self.config.execution.network_policy == "deny":
                logger.warning("Skipping MCP server '{}' because networkPolicy is deny", name)
                continue
            if (
                cfg.command
                and self.config.security.profile == "public_gateway"
                and not self.config.permissions.elevated.enabled
            ):
                logger.warning(
                    "Skipping stdio MCP server '{}' under public_gateway profile without elevated access", name
                )
                continue
            filtered[name] = cfg
        return filtered

    async def _record_cron_outcome(self, event: InboundEvent, status: str, error: str = "") -> None:
        """For a fired CRON job, write the turn's terminal outcome back to the
        scheduler so last_status reflects reality instead of staying "queued".

        "completed" means the agent turn finished and its reply was published to
        the bus — NOT a confirmed channel delivery receipt (that would need the
        SendResult to propagate back from the channel, which is out of scope
        here). This is still strictly more truthful than the enqueue-time
        "queued". No-op for non-cron events or when no scheduler is wired."""
        # getattr guard: some code paths (and tests) build AgentLoop via
        # __new__, bypassing __init__ where _scheduler is set.
        scheduler = getattr(self, "_scheduler", None)
        if scheduler is None or event.event_type != EventType.CRON:
            return
        job_id = str(event.metadata.get("job_id") or "")
        if not job_id:
            return
        try:
            run_id = str(event.metadata.get("run_id") or "")
            await scheduler.record_run_outcome(job_id, status, error,
                                               **({"run_id": run_id} if run_id else {}))
            outputs = getattr(self.bus, "scheduled_outputs", None)
            if outputs is not None:
                await outputs.finished(event)
        except Exception as e:
            logger.debug("Cron outcome writeback failed for job {}: {}", job_id, e)

    async def _record_task_outcome(self, event: InboundEvent, status: str, error: str = "", *, response_text: str = "") -> None:
        """For a dispatched board task, drive it to a terminal state after its turn
        finishes — the safety net that keeps a task from being stuck at RUNNING if
        the agent didn't close it out via the task tool itself. `status` is one of
        "completed" (clean finish → SUCCESS), "incomplete" (turn produced a reply
        but did not finish the task: provider error / budget / iteration ceiling /
        forced convergence / interrupt → FAILED) or "error" (the turn raised →
        FAILED). Idempotent: if the agent already completed/failed it (terminal),
        mark_terminal no-ops, and a task cancelled mid-run is already terminal so a
        later writeback can't resurrect it. No-op for non-task events or when no
        task_manager is wired."""
        manager = getattr(self, "_task_manager", None)
        task_id = str(event.metadata.get("task_id") or "")
        if manager is None or not task_id:
            return
        from echo_agent.tasks.models import TERMINAL_TASK_STATUSES, TaskStatus

        target = TaskStatus.SUCCESS if status == "completed" else TaskStatus.FAILED
        if status == "incomplete" and not error:
            error = "任务未完成即结束(模型报错/预算或轮次耗尽/被中断),已按失败处理"
        try:
            # Snapshot the pre-writeback status: if the agent already closed the
            # task via the task tool, it's already terminal AND the tool already
            # advanced the workflow — mark_terminal no-ops and we must NOT advance
            # again. We only advance the workflow when THIS writeback is what
            # drove the task terminal (the agent didn't call complete/fail).
            before = await manager.get(task_id)
            was_open = before is not None and before.status not in TERMINAL_TASK_STATUSES
            attempt_id = str(event.metadata.get("task_attempt_id") or "")
            after = await manager.mark_terminal(task_id, target, error=error, result=response_text,
                                                **({"expected_attempt_id": attempt_id} if attempt_id else {}))
        except Exception as e:
            logger.debug("Task outcome writeback failed for task {}: {}", task_id, e)
            return
        # Safety-net terminal transition on a workflow step: advance the owning
        # workflow so its next eligible steps get queued (same hook TaskTool runs
        # when the agent closes a step itself). Best-effort — the writeback
        # already persisted; a failed advance is recoverable via explicit advance.
        engine = getattr(self, "_workflow_engine", None)
        if (
            engine is not None
            and was_open
            and after is not None
            and getattr(after, "workflow_id", "")
            and after.status in TERMINAL_TASK_STATUSES
        ):
            try:
                await engine.on_task_complete(after.id)
            except Exception as e:
                logger.debug("Workflow advance after task writeback failed for {}: {}", task_id, e)

    async def _on_inbound(self, event: InboundEvent) -> None:
        """入站事件处理入口，负责追踪、错误处理和响应发布。"""
        if not self._running:
            return
        # 群聊会话作用域解析：把按策略解析出的隔离键固化到 override，
        # 使下游全部 session_key 读取(锁/working memory/快照/可见性/source_session)统一按此键隔离。
        extension = getattr(self, "_runtime_extension", None)
        scope = (extension.session_scope if extension else None) or self.config.session.group_session_scope
        if not event.session_key_override:
            event.session_key_override = event.scoped_session_key(scope)
        # 记忆作用域(memory_scope)的冻结统一下沉到 _process_event,使 _on_inbound
        # 与 process_direct(A2A/CLI)两条入站路径共享同一处逻辑,避免新增入口漏设。
        # Approval decisions (/approve, /deny, /approvals) are handled BEFORE
        # acquiring the session lock — by design. A turn that is blocked waiting
        # for approval holds the session lock while parked in wait_for_decision;
        # routing the decision through a separate lock-free path (not _process_event)
        # is what lets it wake the waiter without deadlocking on that same lock.
        # Do not move this below sessions.acquire().
        if self._is_approval_command(event.text):
            response_text = await self._handle_approval_command(event)
            if response_text is not None:
                out = OutboundEvent.from_text_with_media(
                    channel=event.channel,
                    chat_id=event.chat_id,
                    text=response_text,
                    reply_to_id=event.reply_to_id,
                )
                out.metadata = dict(event.metadata)
                out.metadata["_inbound_event_id"] = event.event_id
                await self.bus.publish_outbound(out)
                await self._mark_turn_terminal(
                    event.event_id,
                    "completed",
                    response_text=response_text,
                )
                return
        # Clarify answers, like approval decisions, are handled BEFORE acquiring
        # the session lock — the blocked agent holds that lock while parked in
        # wait_for_answer, so resolving must run on a lock-free path. Do not move
        # this below sessions.acquire().
        if self._is_clarify_command(event.text):
            response_text = await self._handle_clarify_command(event)
            if response_text is not None:
                out = OutboundEvent.from_text_with_media(
                    channel=event.channel,
                    chat_id=event.chat_id,
                    text=response_text,
                    reply_to_id=event.reply_to_id,
                )
                out.metadata = dict(event.metadata)
                out.metadata["_inbound_event_id"] = event.event_id
                await self.bus.publish_outbound(out)
                await self._mark_turn_terminal(
                    event.event_id,
                    "completed",
                    response_text=response_text,
                )
                return
        # Session-interrupt escape valve, handled BEFORE the session lock for the
        # same reason as clarify answers: the agent blocked in wait_for_answer
        # holds the lock, so the wake must run on a lock-free path. Synthesized by
        # the gateway on ws disconnect; internal control command, no reply.
        if self._is_clarify_cancel_command(event.text):
            await self._handle_clarify_cancel(event)
            return
        # Turn-interrupt escape valve. Handled BEFORE the session lock for the
        # same reason as clarify-cancel: the running turn holds the lock, so the
        # cooperative-stop signal must be delivered on a lock-free path — the
        # inference loop polls the flag at its next checkpoint and stops cleanly.
        # Synthesized by the gateway from a Ctrl+C interrupt frame; internal
        # control command, no reply.
        if self._is_interrupt_command(event.text):
            await self._handle_interrupt(event)
            return
        # IM follow-up continuation. On IM channels a clarify tool call cannot
        # block the turn, so the agent's question was remembered per session
        # (InferenceStage._prepare_clarify → register_im_pending). If this
        # session has an unanswered, unexpired follow-up, bind this message to it
        # so the model sees WHAT is being answered — otherwise a bare "A" reads
        # as an isolated, ambiguous message. This runs on IM channels only; CLI
        # uses the blocking /clarify path and never registers an IM pending.
        session_lock = await self.sessions.acquire(event.session_key)
        async with session_lock:
            trace_id = uuid.uuid4().hex[:12]
            span = self.tracer.start_span(trace_id, f"s_{trace_id}", "process_message", "input")
            heartbeat = ProgressHeartbeat(
                self.bus,
                event,
                self.config.agent.heartbeat,
                cognitive_emitter=self.cognitive_emitter,
            )
            activity = SharedActivityState(started_at=time.monotonic())
            # Register this turn so a lock-free /__interrupt__ can flag it for a
            # cooperative stop. request() always starts un-interrupted, so a
            # stale flag from a prior turn cannot leak into this one.
            self.interrupt.request(event.session_key, event.event_id)
            try:
                await heartbeat.start(activity)
                result = await self._process_event(event, trace_id, publish_response=True, activity=activity)
                response_text = result.response_text
                if result.termination_reason == "awaiting_clarification":
                    session = await self.sessions.get_or_create(event.session_key)
                    session.metadata["_latest_clarification_id"] = event.metadata.get("_clarification", {}).get("id", "")
                    await self.sessions.save(session)

                # Delivery point. Text convergence (degraded notices, English
                # filler → Chinese fallback) already happened in
                # ResponseStage.finalize BEFORE the session was persisted, so
                # history, stream, and this publish all carry the same text.
                # Here we only decide whether an outbound message is still
                # needed: streamed turns already delivered it.
                final_text = "" if result.outbound_sent else response_text

                # Terminal state must reflect the REAL delivery fate, not merely
                # that we called publish. Only a non-streaming publish here can
                # fail: a streamed turn only sets outbound_sent when its finalize
                # receipt was ok, and a FAILED stream falls back to republishing
                # response_text (final_text non-empty) which is judged below.
                # Default True so a turn with nothing to publish (e.g. silenced
                # inspection, or an already-delivered stream) is not falsely faulted.
                delivered = True
                delivery = getattr(result, "delivery_result", None)
                if delivery is not None and delivery.detail.get("delivery_unknown"):
                    # A timed-out final may already be visible remotely. Keep
                    # its failure truthful and let the operator verify it.
                    final_text = ""
                    delivered = False
                if final_text and event.channel != "task" and _should_publish_reply(event, final_text):
                    out = OutboundEvent.from_text_with_media(
                        event_id=f"reply:{event.event_id}",
                        channel=event.channel,
                        chat_id=event.chat_id,
                        text=final_text,
                        reply_to_id=event.reply_to_id,
                    )
                    out.metadata = dict(event.metadata)
                    out.metadata["_inbound_event_id"] = event.event_id
                    from dataclasses import replace
                    out.delivery_origin = replace(event, metadata=dict(event.metadata))
                    if result.termination_reason == "awaiting_clarification":
                        out.message_kind = "clarification"
                    if getattr(result, "task_incomplete", False):
                        outcome = "interrupted" if result.termination_reason == "interrupted" else "incomplete"
                        stamp_turn_outcome(
                            out.metadata,
                            outcome,
                            error=result.termination_reason,
                        )
                    else:
                        stamp_turn_outcome(out.metadata, "completed")
                    delivery = await self.bus.publish_outbound(out)
                    delivered = delivery.ok
                extension = getattr(self, "_runtime_extension", None)
                if extension is not None and delivery is not None:
                    await extension.record_delivery(event, delivery)
                if (result.termination_reason == "awaiting_clarification" and
                        (event.channel == "task" or delivery is not None and delivery.ok
                         and not delivery.detail.get("skipped") and not delivery.detail.get("deferred"))):
                    await self._commit_im_clarification(event)
                self.tracer.end_span(span, metadata={"response_len": len(response_text or "")})
                # A turn that returned without raising still may not have FINISHED
                # the task: a failed delivery, or a provider error / budget /
                # iteration ceiling / forced convergence / interrupt that produced
                # a reply but left the task incomplete. Fault the terminal state so
                # neither cron history nor the board shows an undelivered or
                # half-done turn as done.
                if result.termination_reason == "delivery_pending":
                    await self._record_cron_outcome(event, "completed")
                    await self._record_task_outcome(event, "incomplete")
                    await self._mark_turn_terminal(event.event_id, "incomplete", response_text=response_text,
                                                   error="delivery_pending")
                elif not delivered:
                    # IM 追问发送失败时撤销待答绑定，不能把下一条消息当作未送达问题的答案。
                    if result.termination_reason == "awaiting_clarification":
                        self.clarify.clear_im_pending(event.session_key)
                    await self._record_cron_outcome(event, "error", delivery.error if delivery and delivery.error else "delivery failed")
                    if result.termination_reason == "awaiting_clarification":
                        await self._wait_task_for_clarification(event, response_text, delivery_failed=True)
                    else:
                        await self._record_task_outcome(event, "error", "delivery failed")
                    await self._mark_turn_terminal(
                        event.event_id,
                        "failed",
                        response_text=response_text,
                        error="delivery failed",
                    )
                elif getattr(result, "task_incomplete", False):
                    cron_status = "interrupted" if result.termination_reason == "interrupted" else "incomplete"
                    await self._record_cron_outcome(event, cron_status, result.termination_reason)
                    if result.termination_reason == "awaiting_clarification":
                        await self._wait_task_for_clarification(event, response_text)
                    else:
                        await self._record_task_outcome(event, "incomplete")
                    terminal = "interrupted" if result.termination_reason == "interrupted" else "incomplete"
                    await self._mark_turn_terminal(
                        event.event_id,
                        terminal,
                        response_text=response_text,
                        error=result.termination_reason,
                    )
                    if result.termination_reason == "awaiting_clarification" and event.channel == "task":
                        release = self._release_clarification_attempt
                        if release is not None:
                            release(str(event.metadata.get("task_id") or ""),
                                    str(event.metadata.get("task_attempt_id") or ""))
                else:
                    await self._record_cron_outcome(event, "completed")
                    task_result = {"response_text": response_text} if event.metadata.get("task_id") else {}
                    await self._record_task_outcome(event, "completed", **task_result)
                    await self._mark_turn_terminal(
                        event.event_id,
                        "completed",
                        response_text=response_text,
                    )
            except DuplicateTurnClaim:
                # The first claimant owns execution, response delivery and the
                # terminal ledger transition. A duplicate must touch none of
                # those or it could contradict the authoritative run.
                logger.info("Duplicate inbound event {} skipped", event.event_id)
                self.tracer.end_span(span, metadata={"duplicate": True})
            except asyncio.CancelledError:
                # A bus hard-stop or outer task cancellation is still a terminal
                # lifecycle event.  CancelledError is a BaseException, so the
                # generic handler cannot persist it and the ledger would otherwise
                # remain accepted/running forever.
                self.tracer.end_span(span, error="cancelled")
                await self._record_cron_outcome(event, "error", "cancelled")
                await self._record_task_outcome(event, "error", "cancelled")
                await self._mark_turn_terminal(
                    event.event_id,
                    "interrupted",
                    error="cancelled",
                )
                raise
            except Exception as e:
                logger.error("Processing failed for event {}: {}", event.event_id, e)
                self.tracer.end_span(span, error=str(e))
                error_out = OutboundEvent.text_reply(
                    channel=event.channel,
                    chat_id=event.chat_id,
                    text=GENERIC_FALLBACK_TEXT,
                    reply_to_id=event.reply_to_id,
                )
                error_out.metadata = dict(event.metadata)
                error_out.metadata["_inbound_event_id"] = event.event_id
                stamp_turn_outcome(
                    error_out.metadata,
                    "failed",
                    error="agent processing failed",
                )
                await self.bus.publish_outbound(error_out)
                await self._record_cron_outcome(event, "error", str(e))
                await self._record_task_outcome(event, "error", str(e))
                await self._mark_turn_terminal(
                    event.event_id,
                    "failed",
                    error=str(e),
                )
            finally:
                # Deregister the turn so a finished turn leaves no residue for
                # the next one to trip over (mirrors request() above).
                self.interrupt.clear(event.session_key)
                await heartbeat.stop()
                self.tracer.flush_trace(trace_id)

    async def _process_event(
        self, event: InboundEvent, trace_id: str, *, publish_response: bool = False, activity: Any = None
    ) -> _ProcessResult:
        """处理单个入站事件 — 委托给 pipeline stages。"""
        # 记忆作用域键:与 session_key 解耦(后者承载会话锁/历史/投递路由,不能按人
        # 归一)。此处是所有入站路径(_on_inbound、A2A/CLI 的 process_direct)的唯一
        # 咽喉点,统一冻结可确保任何入口都拿到正确作用域。单主体下 1:1 私聊(任意通道,
        # 含 A2A/CLI)归一到 owner 键实现跨通道记忆互通,群聊保持 per_user 隔离;
        # 开关关闭时退回按会话键(旧行为)。
        extension = getattr(self, "_runtime_extension", None)
        if extension is not None and extension.memory_namespace:
            # Namespace and user identity come from program policy, never model prose.
            event.memory_scope = f"{extension.memory_namespace}:{event.channel}:{event.sender_id}"
        elif not event.memory_scope:
            if self.config.memory.cross_channel_owner:
                scope = self.config.session.group_session_scope
                event.memory_scope = event.memory_scope_key(
                    scope,
                    self.config.memory.owner_key,
                    frozenset(self.config.memory.principal_bindings),
                )
            else:
                event.memory_scope = event.session_key
        session = await self.sessions.get_or_create(event.session_key)
        from echo_agent.session.context_epoch import conversation_context_key

        context_key = conversation_context_key(event.session_key, session)
        if context_key not in self._working_memories:
            from echo_agent.memory.tiers import WorkingMemory

            await self._lru_put(
                self._working_memories, context_key, WorkingMemory(max_entries=self.config.memory.max_working_memory)
            )
        if not event.is_control:
            from echo_agent.bus.idempotency import idempotency_ledger_metadata

            claimed = await self._mark_turn_running(
                event.event_id,
                event.session_key,
                context_key=context_key,
                trace_id=trace_id,
                metadata=idempotency_ledger_metadata(event.metadata),
            )
            if not claimed:
                raise DuplicateTurnClaim(event.event_id)
        self._assert_runtime_healthy()
        command_response = await extension.handle_event(event) if extension is not None else None
        if command_response is None:
            command_response = await self._handle_approval_command(event)
        if command_response is None and self._is_context_command(event.text):
            return _ProcessResult(response_text=await self._handle_context_command(event, session))
        if command_response is not None:
            session.add_message("user", event.text)
            session.add_message("assistant", command_response)
            await self.sessions.save(session)
            return _ProcessResult(response_text=command_response)

        if extension is not None:
            await extension.before_turn(self.mcp_manager)
            self._assert_runtime_healthy()
            self._apply_runtime_tool_policy()

        # Hooks may refuse a turn. Consume an answer only after those checks, so
        # a transient runtime failure does not discard the question or its task.
        if event.event_type == EventType.MESSAGE and not event.unattended and not event.is_control:
            had_persisted_question = "_im_clarification" in session.metadata
            self._restore_im_clarification(session)
            self._maybe_bind_im_clarify_answer(event)
            if had_persisted_question and (event.clarification_answer or event.session_key not in self.clarify._im_pending):
                session.metadata.pop("_im_clarification", None)
                await self.sessions.save(session)
            if event.clarification_answer and not await self._resume_clarification_task(event):
                return _ProcessResult(response_text="该任务已结束，不能继续执行。请重新发起任务。")
        elif event.clarification_answer and event.channel == "task":
            session.metadata.pop("_im_clarification", None)
            self.clarify.clear_im_pending(event.session_key)
            await self.sessions.save(session)

        if (event.media_items and event.event_type == EventType.MESSAGE
                and not event.text.strip() and not event.unattended and not event.is_control
                and not event.clarification_answer):
            media = await self.context.prepare_event_media(event)
            from echo_agent.scheduler.reminders import bind_pending_attachments
            ids = [item["attachment_id"] for item in media if item.get("attachment_id")]
            bound = bind_pending_attachments(self.scheduler, self.context.attachments, event.session_key, ids)
            if bound and not event.text.strip():
                refs = self._context_stage._build_media_refs(media)
                session.add_message("user", "\n".join(self.context.attachments.describe(
                    self.context.attachments.get(event.session_key, attachment_id)) for attachment_id in ids), media_refs=refs)
                session.add_message("assistant", bound)
                await self.sessions.save(session)
                return _ProcessResult(response_text=bound)
        run_handle: Any = None
        run_started = time.monotonic()
        run_status = "failed"
        harness = getattr(self, "_harness", None)
        if harness is not None:
            try:
                run_handle = await harness.start_run(
                    session_key=event.session_key,
                    trace_id=trace_id,
                    model=self._default_model,
                    max_iterations=self._max_iterations,
                )
            except Exception as e:
                logger.warning("Harness start_run failed for event {}: {}", event.event_id, e)
                return _ProcessResult(
                    response_text="无法建立本轮执行记录，任务未开始。请稍后重试。",
                    task_incomplete=True, termination_reason="storage_unavailable",
                )
        recorder = self.evolution.recorder if self.evolution is not None else None
        if recorder is not None and not _is_ephemeral_session(event.session_key, event.channel):
            try:
                await recorder.begin_turn(
                    session_key=event.session_key,
                    chat_id=event.chat_id,
                    channel=event.channel,
                    task_input=event.text or "",
                    model_used=self._default_model,
                )
            except Exception as e:
                logger.debug("Recorder begin_turn failed: {}", e)

        should_introduce = self._should_introduce(session)
        intro_text = self._build_introduction(event) if should_introduce else ""
        _flush_chars, _flush_interval_ms, _paragraph_mode = self._stream_flush_params(event.channel)
        stream_publisher = _TokenStreamPublisher(
            self.bus,
            event,
            enabled=publish_response and self._should_stream_channel(event.channel),
            flush_chars=_flush_chars,
            flush_interval_ms=_flush_interval_ms,
            paragraph_mode=_paragraph_mode,
            intro_text=intro_text,
        )
        ctx = None
        inference_result = None
        result = None
        process_error: BaseException | None = None
        try:
            if publish_response:
                await stream_publisher.start()
            # Stage 1: Context building
            ctx = await self._context_stage.build(
                event,
                session,
                publish_response=publish_response,
                trace_id=trace_id,
                stream_publisher=stream_publisher,
                intro_text=intro_text,
            )
            if ctx.context_budget:
                await self._lru_put(self._last_context_budgets, ctx.context_key, ctx.context_budget)
            if activity is not None:
                ctx.activity = activity
            if run_handle is not None:
                ctx.run_id = run_handle.run_id
                ctx.run_budget = run_handle.budget
                try:
                    await harness.record_context(
                        run_handle.run_id,
                        model=self._default_model,
                        system_prompt=ctx.system_prompt,
                        tool_defs=ctx.tool_defs,
                        message_count=len(ctx.messages),
                        message_chars=sum(len(str(msg.get("content", ""))) for msg in ctx.messages),
                        retrieval_chars=len(ctx.retrieval or ""),
                    )
                    if ctx.compaction_applied:
                        info = ctx.compaction_info or {}
                        await harness.record_compaction(
                            run_handle.run_id,
                            tokens_before=int(info.get("tokens_before", 0) or 0),
                            tokens_after=int(info.get("tokens_after", 0) or 0),
                            summary=str(info.get("summary", "") or ""),
                        )
                except Exception as e:
                    logger.debug("Harness context journal failed: {}", e)
            # Stage 2: Inference (LLM + tool execution loop)
            inference_result = await self._inference_stage.run(ctx)
            if extension is not None and inference_result.termination_reason != "awaiting_clarification":
                presentation = await extension.presentation(event)
                if presentation is not None:
                    inference_result.response_text = presentation

            # Stage 3: Response finalization
            result = await self._response_stage.finalize(ctx, inference_result)
            from echo_agent.harness.state import finished_status

            run_status = finished_status({"termination_reason": result.termination_reason,
                                          "metadata": {"task_incomplete": result.task_incomplete}})
            if run_handle is not None:
                try:
                    await harness.finish_run(
                        run_handle.run_id,
                        response_text=result.response_text,
                        termination_reason=result.termination_reason,
                        metadata={"task_incomplete": result.task_incomplete},
                    )
                except Exception as e:
                    logger.debug("Harness finish_run journal failed: {}", e)
        except asyncio.CancelledError as exc:
            process_error = exc
            run_status = "cancelled"
            if run_handle is not None:
                try:
                    await harness.finish_run(run_handle.run_id, termination_reason="cancelled")
                except Exception as journal_err:
                    logger.warning("Failed to record cancellation: {}", journal_err)
            raise
        except Exception as e:
            process_error = e
            if run_handle is not None:
                try:
                    await harness.fail_run(run_handle.run_id, f"{type(e).__name__}: {e}")
                except Exception as journal_err:
                    logger.debug("Harness fail_run journal failed: {}", journal_err)
            raise
        finally:
            if run_handle is not None and getattr(self, "_genai_telemetry", None) is not None:
                try:
                    self._genai_telemetry.record_run(
                        run_id=run_handle.run_id, session_key=event.session_key, status=run_status,
                        duration_ms=(time.monotonic() - run_started) * 1000,
                        tool_calls=getattr(inference_result, "total_tool_calls", 0),
                    )
                except Exception as exc:
                    logger.debug("Run telemetry unavailable: {}", exc)
            if recorder is not None:
                try:
                    if process_error is not None:
                        await recorder.end_turn(
                            session_key=event.session_key,
                            error=f"{type(process_error).__name__}: {process_error}",
                            outcome="failure",
                            task_type=getattr(ctx, "task_type", "") if ctx is not None else "",
                            spawn_fn=self._spawn_background,
                        )
                    else:
                        await recorder.end_turn(
                            session_key=event.session_key,
                            response_text=result.response_text if result else "",
                            iteration_count=getattr(inference_result, "total_tool_calls", 0) or 0,
                            task_type=getattr(ctx, "task_type", "") if ctx is not None else "",
                            spawn_fn=self._spawn_background,
                        )
                except Exception as e:
                    logger.debug("Recorder end_turn failed: {}", e)

        return _ProcessResult(
            response_text=result.response_text,
            outbound_sent=result.outbound_sent,
            degraded_notices=result.degraded_notices,
            task_incomplete=result.task_incomplete,
            output_truncated=result.output_truncated,
            termination_reason=result.termination_reason,
            delivery_result=getattr(result, "delivery_result", None),
        )

    async def _handle_approval_command(self, event: InboundEvent) -> str | None:
        text = event.text.strip()
        if not self._is_approval_command(text):
            return None
        parts = text.split(maxsplit=2)
        command = parts[0].lower()

        if command == "/approvals":
            pending = self.approval.get_pending()
            visible = [req for req in pending if self._can_decide_approval(event.sender_id, req)]
            if not visible:
                return "No pending approval requests."
            lines = ["Pending approval requests:"]
            for req in visible:
                lines.append(f"- {req.id}: {req.tool_name or req.action} requested by {req.user_id}")
            return "\n".join(lines)

        if len(parts) < 2:
            return f"Usage: `{command} <request_id>`"
        request_id = parts[1]
        req = self.approval.get(request_id)
        if not req:
            # Not pending — distinguish "already decided / expired" from "never existed"
            # so users don't see a misleading "not found" for a request they just acted on.
            return self._describe_inactive_approval(request_id)
        if not self._can_decide_approval(event.sender_id, req):
            return "You are not allowed to decide this approval request."

        if command == "/approve":
            level = parts[2] if len(parts) >= 3 else ""
            ok = self.approval.approve(request_id, level=level, decided_by=event.sender_id)
            if isinstance(self.approval, ApprovalManager):
                await self.approval.sync_decision(request_id)
            # `ok` is True on the happy path: get()/approve() both read _pending and
            # no await separates the check above from this act, so today nothing can
            # decide the request in between. The `else` is a check-then-act (TOCTOU)
            # guard: if a future change introduces an await in that window, a
            # concurrent decision could pop the request first — then approve()
            # returns False and we describe its now-historic state instead of
            # silently dropping the user's command. See the redeny test for the
            # forced-False path.
            return f"Approval request {request_id} approved." if ok else self._describe_inactive_approval(request_id)

        reason = parts[2] if len(parts) >= 3 else ""
        ok = self.approval.deny(request_id, reason=reason, decided_by=event.sender_id)
        if isinstance(self.approval, ApprovalManager):
            await self.approval.sync_decision(request_id)
        # Same check-then-act guard as /approve above.
        return f"Approval request {request_id} denied." if ok else self._describe_inactive_approval(request_id)

    def _is_context_command(self, text: str) -> bool:
        stripped = (text or "").strip()
        if not stripped:
            return False
        parts = stripped.split(maxsplit=1)
        return parts[0].lower() == "/context" and (
            len(parts) == 1 or parts[1].strip().lower() == "inspect"
        )

    async def _handle_context_command(self, event: InboundEvent, session: Any) -> str:
        from echo_agent.harness.context_inspect import (
            build_context_inspection,
            render_context_inspection,
        )
        from echo_agent.session.context_epoch import conversation_context_key

        parts = (event.text or "").strip().split(maxsplit=1)
        sub = parts[1].strip().lower() if len(parts) > 1 else "inspect"
        if sub != "inspect":
            return "Usage: /context inspect"
        context_key = conversation_context_key(event.session_key, session)
        budgets = getattr(self, "_last_context_budgets", {}) or {}
        info = build_context_inspection(
            session,
            memory_store=getattr(self, "memory", None) if getattr(self.config.memory, "enabled", True) else None,
            skill_store=getattr(self, "skill_store", None),
            budget_snapshot=budgets.get(context_key),
        )
        return render_context_inspection(info)

    def _describe_inactive_approval(self, request_id: str) -> str:
        """Explain why a non-pending request can't be acted on, based on its history.

        A request leaves `_pending` once it is approved, denied, or times out. The
        command layer only looks at `_pending`, so without this lookup all three
        cases collapse into a misleading "not found".
        """
        historic = self.approval._find_history(request_id)
        if historic is None:
            return f"Approval request not found: {request_id}"
        status = historic.status
        if status == ApprovalStatus.APPROVED:
            when = historic.decided_at or "earlier"
            return f"Approval request {request_id} was already approved ({when}); no action needed."
        if status == ApprovalStatus.DENIED:
            suffix = f": {historic.reason}" if historic.reason else ""
            return f"Approval request {request_id} was already denied{suffix}."
        if status == ApprovalStatus.EXPIRED:
            return (
                f"Approval request {request_id} expired before it was approved; "
                "the action did not run. Please re-trigger it to get a fresh request."
            )
        return f"Approval request not found: {request_id}"

    def _is_approval_command(self, text: str) -> bool:
        stripped = text.strip()
        if not stripped.startswith("/"):
            return False
        command = stripped.split(maxsplit=1)[0].lower()
        return command in {"/approvals", "/approve", "/deny"}

    def _is_clarify_command(self, text: str) -> bool:
        return text.strip().split(maxsplit=1)[0].lower() == "/clarify" if text.strip() else False

    def _maybe_bind_im_clarify_answer(self, event: InboundEvent) -> None:
        """Bind an IM message to a pending follow-up question on its session.

        The agent asked a question on an IM channel last turn; that question was
        remembered (register_im_pending). We surface it to the model by reusing
        the reply-quote injection path: setting reply_to_text makes
        build_user_message_with_reply prepend the question (and any options) to
        the history copy, so the model sees the user is answering it — without
        rewriting event.text (retrieval/history keep the raw reply). We do NOT
        force-map "A" → option ourselves; the model resolves the choice from the
        full quoted context, which also handles free-text answers uniformly.

        No-ops when: the event is not a real user message (cron / unattended /
        internal control events must not consume pending — they reuse the source
        session key and would otherwise mis-bind to the last question); the loop
        has no clarify manager wired (lightweight __new__ construction paths); the
        session has no pending; the pending expired (TTL); or the message already
        carries its own quote. In the quoted case the explicit user reference wins
        over the implicit follow-up binding, but the stale pending is still cleared
        so it cannot bind to a later unrelated message.
        """
        # 仅真实用户的常规消息才能消费待答状态。定时任务(cron/unattended)与内部
        # 控制事件复用同一 source_session_key 时,不应把 TTL 内的下一次调度误当成
        # “回答上次问题”而绑定到 pending。
        if event.event_type != EventType.MESSAGE or event.unattended or event.is_control:
            return
        # clarify 兜底:__new__ 绕过 __init__ 的构造路径(如部分轻量测试)不接线
        # self.clarify,此处安全 no-op 而非抛 AttributeError。
        clarify = getattr(self, "clarify", None)
        if clarify is None:
            return
        session_key = event.session_key
        if not session_key:
            return
        # 用户显式引用了某条消息:引用意图优先于隐式追问绑定,不再改写 reply_to_text。
        # 但仍要清理本 session 的待答状态,否则旧问题会残留 —— 引用回答成功后,下一条
        # 无关消息会被误绑到已被回答过的旧问题上。
        ttl = float(self.config.session.im_clarify_pending_ttl_seconds)
        pending = clarify.peek_im_pending(session_key, ttl, event.sender_id)
        if pending is None:
            return
        if event.reply_to_text and (not event.reply_to_is_own or pending.question not in event.reply_to_text):
            clarify.clear_im_pending(session_key)
            return
        req = clarify.take_im_pending(session_key, ttl, event.sender_id)
        if req is None:
            return
        question = (req.question or "").strip()
        if not question:
            return
        from echo_agent.agent.tools.clarify import ClarifyTool
        # 复用实际投递格式，保证选项标签与用户看到的一致。
        quoted = ClarifyTool._render_text(question, req.options)
        event.reply_to_text = quoted
        event.reply_to_is_own = True
        event.reply_to_sender = None
        event.clarification_answer = True
        event.metadata.update(req.continuation)

    def _restore_im_clarification(self, session: Any) -> None:
        if session.key in self.clarify._im_pending:
            return
        state = session.metadata.get("_im_clarification")
        if not isinstance(state, dict):
            return
        expires = state.get("expires_at", 0)
        if expires and (not isinstance(expires, (int, float)) or expires <= time.time()):
            session.metadata.pop("_im_clarification", None)
            return
        if not isinstance(state.get("question"), str) or not isinstance(state.get("options", []), list):
            session.metadata.pop("_im_clarification", None)
            return
        req = self.clarify.register_im_pending(
            session.key, state["question"], state.get("options", []), state.get("user_id", ""),
            continuation=state.get("continuation", {}),
        )
        if expires:
            ttl = float(self.config.session.im_clarify_pending_ttl_seconds)
            req.created_at -= max(0, ttl - (expires - time.time()))

    async def _commit_im_clarification(self, event: InboundEvent) -> None:
        req = self.clarify._im_pending.get(event.session_key)
        if req is None:
            return
        if not await self._wait_task_for_clarification(event, req.question):
            if self.clarify._im_pending.get(event.session_key) is req:
                self.clarify.clear_im_pending(event.session_key)
            return
        ttl = float(self.config.session.im_clarify_pending_ttl_seconds)
        session = await self.sessions.get_or_create(event.session_key)
        session.metadata["_im_clarification"] = {
            "id": event.metadata.get("_clarification", {}).get("id", req.id),
            "question": req.question, "options": req.options, "user_id": req.user_id,
            "continuation": req.continuation, "expires_at": time.time() + ttl if ttl > 0 else 0,
        }
        await self.sessions.save(session)
        self.clarify.confirm_im_delivery(event.session_key)

    async def _has_im_clarification(self, channel: str, chat_id: str, sender_id: str,
                                    *, is_group: bool = False) -> bool:
        event = InboundEvent(channel=channel, chat_id=chat_id, sender_id=sender_id, is_group=is_group)
        extension = getattr(self, "_runtime_extension", None)
        scope = (extension.session_scope if extension else None) or self.config.session.group_session_scope
        key = event.scoped_session_key(scope)
        session = await self.sessions.get(key)
        if session is not None:
            self._restore_im_clarification(session)
        return self.clarify.peek_im_pending(
            key, float(self.config.session.im_clarify_pending_ttl_seconds), sender_id,
            include_staged=True,
        ) is not None

    async def can_recover_clarification(self, outbound: OutboundEvent) -> bool:
        state = outbound.metadata.get("_clarification", {})
        session = await self.sessions.get(state.get("session_key", ""))
        latest = session.metadata.get("_latest_clarification_id") if session else None
        if latest and latest != state.get("id"):
            return False
        task_id = state.get("continuation", {}).get("task_id")
        manager = getattr(self, "_task_manager", None)
        if task_id and manager is not None:
            from echo_agent.tasks.models import TaskStatus
            task = await manager.get(task_id)
            attempt_id = str(state.get("continuation", {}).get("task_attempt_id") or "")
            return (task is not None and task.status == TaskStatus.BLOCKED
                    and bool(task.metadata.get("_awaiting_clarification"))
                    and manager.matches_execution(task, attempt_id))
        return True

    async def restore_delivered_clarification(self, outbound: OutboundEvent, *, already_locked: bool = False) -> None:
        state = outbound.metadata.get("_clarification")
        if outbound.message_kind != "clarification" or not isinstance(state, dict):
            return
        event = InboundEvent(channel=outbound.channel, chat_id=outbound.chat_id,
                             sender_id=state["user_id"], session_key_override=state["session_key"],
                             metadata=dict(state.get("continuation", {})))
        if not already_locked:
            lock = await self.sessions.acquire(event.session_key)
            async with lock:
                return await self.restore_delivered_clarification(outbound, already_locked=True)
        event.metadata["_clarification"] = state
        event.metadata["_clarification_recovered"] = True
        self.clarify.register_im_pending(event.session_key, state["question"], state.get("options", []),
                                         event.sender_id, delivered=False,
                                         continuation=state.get("continuation", {}))
        await self._commit_im_clarification(event)
        await self._wait_task_for_clarification(event, state["question"])

    async def record_recovered_delivery(self, outbound: OutboundEvent, result: Any) -> None:
        extension = getattr(self, "_runtime_extension", None)
        if extension is not None and outbound.delivery_origin is not None:
            await extension.record_delivery(outbound.delivery_origin, result)

    async def _wait_task_for_clarification(self, event: InboundEvent, question: str,
                                          *, delivery_failed: bool = False) -> bool:
        manager = getattr(self, "_task_manager", None)
        task_id = event.metadata.get("task_id")
        if manager is None or not task_id:
            return True
        reason = f"提问暂未送达，等待投递恢复。\n{question}" if delivery_failed else question
        clarification = event.metadata.get("_clarification") if event.channel == "task" else None
        task = await manager.block_for_clarification(
            task_id, reason,
            attempt_id=str(event.metadata.get("task_attempt_id") or ""),
            event_id=event.event_id if not event.metadata.get("_clarification_recovered") else "",
            clarification=clarification if isinstance(clarification, dict) else None,
        )
        return task is not None

    async def _resume_clarification_task(self, event: InboundEvent) -> bool:
        manager = getattr(self, "_task_manager", None)
        task_id = event.metadata.get("task_id")
        if manager is None or not task_id:
            return True
        task = await manager.resume_after_clarification(
            task_id, event.session_key, event.event_id,
            attempt_id=str(event.metadata.get("task_attempt_id") or ""),
        )
        if task is None:
            return False
        event.metadata["task_attempt_id"] = task.attempt_id
        return True

    _CLARIFY_CANCEL_CMD = "/__clarify_cancel__"

    def _is_clarify_cancel_command(self, text: str) -> bool:
        return text.strip() == self._CLARIFY_CANCEL_CMD

    async def _handle_clarify_cancel(self, event: InboundEvent) -> None:
        # Wake any clarify blocked on this session with the interrupt sentinel,
        # so a disconnected/quit CLI does not leave the agent parked in
        # wait_for_answer until the 24h registry backstop. Internal control
        # command — no user-facing reply.
        self.clarify.cancel_session(event.session_key)
        # Same reasoning for approvals: a turn parked on wait_for_decision is
        # waiting for a human who is no longer connected, and it holds the session
        # lock while it waits. Releasing only clarify left that case blocked for
        # the full wait_timeout_seconds (300s), during which the user's next
        # message queued behind a decision nobody could make. Denying is the safe
        # direction — the call needed a human and none is present.
        self.approval.cancel_session(event.session_key)

    _INTERRUPT_CMD = "/__interrupt__"

    def _is_interrupt_command(self, text: str) -> bool:
        return text.strip() == self._INTERRUPT_CMD

    async def _handle_interrupt(self, event: InboundEvent) -> None:
        # Flag the session's running turn for a cooperative stop. Also cancel any
        # clarify parked on this session: a Ctrl+C while the agent waits for an
        # answer should unblock it (mirrors the disconnect escape valve), not
        # sit idle. Internal control command — no user-facing reply; the turn
        # itself emits the "stopped" text when it converges at the checkpoint.
        # The gateway stamps the turn the user meant to stop into metadata; pass
        # it through so a delayed stop frame can't land on a later turn. Empty
        # means "stop whatever is running" (older clients that don't track IDs).
        target_event_id = str(event.metadata.get("_interrupt_target_event_id", ""))
        targets_running = self.interrupt.targets_running(
            event.session_key,
            target_event_id,
        )
        self.interrupt.interrupt(event.session_key, target_event_id)
        if not targets_running:
            # A targeted control may have been retained for admitted-but-queued
            # work. It must not mutate the clarification/approval owned by a
            # different turn that happens to be current for this session.
            return
        self.clarify.cancel_session(event.session_key)
        # A turn parked on an approval must be stoppable too. The interrupt flag
        # is only polled at the inference loop's checkpoints, and a turn blocked
        # in wait_for_decision never reaches one — so a Ctrl+C would appear to do
        # nothing until the 300s approval timeout expired. Deny the prompt to
        # unblock it, mirroring the disconnect escape valve.
        self.approval.cancel_session(event.session_key, reason="interrupted by user")

    async def _handle_clarify_command(self, event: InboundEvent) -> str | None:
        # Format: /clarify <clarify_id> <answer...>
        #
        # Only the command word and the id are whitespace-delimited; everything
        # after the id is the answer verbatim. split(maxsplit=2) was wrong for
        # a whitespace-only answer: it collapsed "/clarify c1   " down to two
        # tokens, so an answer the user really did send arrived as "" and was
        # indistinguishable from "no answer argument at all" — the model then
        # learned nothing and re-asked the same question. Splitting off exactly
        # the two leading tokens keeps the answer's own leading/trailing
        # whitespace intact, and lets a missing id (the only genuinely
        # malformed case) still be reported as such.
        head = event.text.lstrip()
        parts = head.split(maxsplit=1)
        if len(parts) < 2:
            return "用法:`/clarify <id> <答案>`"
        rest = parts[1]
        clarify_id = rest.split(maxsplit=1)[0]
        # Slice the answer out by offset rather than re-splitting: split() would
        # discard exactly the whitespace this parse exists to preserve. Only the
        # single separator between the id and the answer is dropped.
        answer = rest[len(clarify_id) :]
        if answer[:1].isspace():
            answer = answer[1:]
        ok = self.clarify.resolve(clarify_id, answer)
        if ok:
            return f"已回复澄清请求 {clarify_id}。"
        return f"澄清请求未找到或已处理:{clarify_id}"

    def _can_decide_approval(self, user_id: str, request: Any) -> bool:
        if user_id in (self.config.permissions.admin_users or []):
            return True
        if not self.config.permissions.admin_users:
            return not request.user_id or request.user_id == user_id
        return False

    def _should_introduce(self, session: Session) -> bool:
        if not self.config.session.introduction_enabled:
            return False
        return not any(msg.get("role") == "assistant" for msg in session.messages)

    def _build_introduction(self, event: InboundEvent) -> str:
        template = self.config.session.introduction_template.strip()
        if not template:
            if event.channel in {"wecom", "weixin"}:
                template = "你好，我是 {agent_name}，很高兴为你服务。"
            else:
                template = "Hello, I'm {agent_name}. How can I help?"

        values = {
            "agent_name": self.context.agent_name,
            "channel": event.channel,
            "chat_id": event.chat_id,
            "session_key": event.session_key,
        }
        try:
            return template.format(**values).strip()
        except Exception:
            logger.warning("Invalid session introduction template, using raw text")
            return template

    @staticmethod
    def _channel_matches(channel: str, patterns: list[str]) -> bool:
        # Thin alias kept for existing call sites/tests; the implementation lives
        # in agent.streaming so the inference stage can share it.
        return _channel_matches(channel, patterns)

    def _should_stream_channel(self, channel: str) -> bool:
        extension = getattr(self, "_runtime_extension", None)
        if extension is not None and not extension.streaming_enabled:
            return False
        return _channel_matches(channel, self.config.channels.stream_channels)

    def _stream_flush_params(self, channel: str) -> tuple[int, int, bool]:
        """Return (flush_chars, flush_interval_ms, paragraph_mode) for a channel.

        Local channels (cli, gateway websocket) get the low-latency tier: frames
        cost nothing and the TUI redraws in place, so there is no reason to sit
        on tokens for a 180-char paragraph boundary. IM channels keep the
        paragraph-mode defaults, which exist to stay inside edit-API budgets.
        """
        ch = self.config.channels
        if ch.stream_local_flush_chars > 0 and _channel_matches(channel, ch.stream_local_channels):
            return (ch.stream_local_flush_chars, ch.stream_local_flush_interval_ms, False)
        return (ch.stream_flush_chars, ch.stream_flush_interval_ms, ch.stream_paragraph_mode)

    async def process_direct(
        self, content: str, session_key: str = "cli:direct", channel: str = "cli",
        *, allowed_tools: frozenset[str] | None = None,
    ) -> str:
        """Process a message directly (for CLI or testing)."""
        result = await self.process_direct_result(
            content, session_key=session_key, channel=channel, allowed_tools=allowed_tools,
        )
        return result.response_text or ""

    async def process_direct_result(
        self, content: str, session_key: str = "cli:direct", channel: str = "cli",
        *, allowed_tools: frozenset[str] | None = None,
    ) -> _ProcessResult:
        """Direct execution retaining the business outcome for protocol adapters."""
        event = InboundEvent.text_message(
            channel=channel,
            sender_id="user",
            chat_id="direct",
            text=content,
            session_key_override=session_key,
            allowed_tools=frozenset(allowed_tools or frozenset()),
        )
        # Hold the same per-session lock the inbound dispatcher uses so two
        # concurrent CLI calls on the same session_key serialize their writes
        # to the message history.
        session_lock = await self.sessions.acquire(event.session_key)
        async with session_lock:
            try:
                result = await self._process_event(
                    event,
                    uuid.uuid4().hex[:12],
                    publish_response=False,
                )
                status = "incomplete" if result.task_incomplete else "completed"
                if result.termination_reason == "interrupted":
                    status = "interrupted"
                await self._mark_turn_terminal(
                    event.event_id,
                    status,
                    response_text=result.response_text,
                    error=result.termination_reason,
                )
            except asyncio.CancelledError:
                from echo_agent.storage.sqlite import _settle_cleanup

                await _settle_cleanup(self._mark_turn_terminal(event.event_id, "interrupted", error="cancelled"))
                raise
            except Exception as e:
                await self._mark_turn_terminal(
                    event.event_id,
                    "failed",
                    error=str(e),
                )
                raise
        return result
