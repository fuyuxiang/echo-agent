"""SandboxBackend — tiered OS-level isolation for command execution.

Provides a small, testable abstraction over local OS sandbox wrappers
(macOS sandbox-exec, Linux bubblewrap) and container execution, plus a bounded
prewarm pool so sandbox setup cost is paid ahead of demand.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import sys
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any


class SandboxTier(str, Enum):
    LOCAL_OS = "local_os"
    CONTAINER = "container"
    NONE = "none"


@dataclass(frozen=True)
class SandboxPolicy:
    workspace: str = ""
    network_allowed: bool = False
    allow_read_paths: tuple[str, ...] = ()
    allow_write_paths: tuple[str, ...] = ()
    max_memory_mb: int = 512
    max_cpu_seconds: int = 30
    max_file_size_mb: int = 64
    env_allowlist: tuple[str, ...] = ("PATH", "LANG", "LC_ALL", "TERM", "HOME", "TMPDIR")


@dataclass
class SandboxCommand:
    program: str
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    tier: SandboxTier = SandboxTier.LOCAL_OS
    profile: str = ""

    def argv(self) -> list[str]:
        return [self.program, *self.args]


class SandboxBackend(ABC):
    """Abstract sandbox backend that wraps a shell command."""

    tier: SandboxTier = SandboxTier.NONE
    name: str = "base"

    @abstractmethod
    def is_available(self) -> bool:
        """Whether this backend can actually enforce isolation on this host."""

    @abstractmethod
    def wrap(self, command: str, policy: SandboxPolicy) -> SandboxCommand:
        """Return the argv/env that runs ``command`` under this sandbox."""

    async def setup(self) -> None:
        return None

    async def teardown(self) -> None:
        return None


def _workspace_path(policy: SandboxPolicy) -> str:
    return str(Path(policy.workspace).resolve()) if policy.workspace else os.getcwd()


def build_macos_sandbox_profile(policy: SandboxPolicy) -> str:
    workspace = _workspace_path(policy)
    read_paths = [workspace, "/usr", "/bin", "/sbin", "/System", "/Library", "/private/var", "/dev", "/etc", "/tmp"]
    read_paths.extend(policy.allow_read_paths)
    write_paths = [workspace, "/tmp", "/private/tmp", "/dev/null"]
    write_paths.extend(policy.allow_write_paths)
    lines = [
        "(version 1)",
        "(deny default)",
        "(allow process*)",
        "(allow sysctl-read)",
        "(allow mach-lookup)",
        "(allow signal (target self))",
    ]
    for path in dict.fromkeys(read_paths):
        lines.append(f'(allow file-read* (subpath "{path}"))')
    for path in dict.fromkeys(write_paths):
        lines.append(f'(allow file-write* (subpath "{path}"))')
    if policy.network_allowed:
        lines.append("(allow network*)")
    else:
        lines.append("(deny network*)")
    return "\n".join(lines)


def build_linux_bwrap_args(command: str, policy: SandboxPolicy) -> tuple[str, list[str]]:
    workspace = _workspace_path(policy)
    args = ["--die-with-parent", "--unshare-pid", "--unshare-uts", "--chdir", workspace]
    if not policy.network_allowed:
        args.append("--unshare-net")
    args.extend(["--ro-bind", "/", "/"])
    args.extend(["--bind", workspace, workspace])
    for path in policy.allow_write_paths:
        args.extend(["--bind", path, path])
    args.extend(["/bin/sh", "-c", command])
    return "bwrap", args


class LocalOSIsolationBackend(SandboxBackend):
    """macOS sandbox-exec / Linux bubblewrap local OS sandbox."""

    tier = SandboxTier.LOCAL_OS
    name = "local_os"

    def __init__(self, *, prefer: str = "") -> None:
        self._prefer = prefer

    def _mode(self) -> str:
        if self._prefer:
            return self._prefer
        if sys.platform == "darwin" and shutil.which("sandbox-exec"):
            return "sandbox-exec"
        if shutil.which("bwrap"):
            return "bwrap"
        return "unavailable"

    def is_available(self) -> bool:
        return self._mode() != "unavailable"

    def wrap(self, command: str, policy: SandboxPolicy) -> SandboxCommand:
        mode = self._mode()
        if mode == "sandbox-exec":
            profile = build_macos_sandbox_profile(policy)
            return SandboxCommand(
                program="sandbox-exec",
                args=["-p", profile, "/bin/sh", "-c", command],
                env=self._filter_env(policy),
                tier=self.tier,
                profile=profile,
            )
        if mode == "bwrap":
            program, args = build_linux_bwrap_args(command, policy)
            profile = " ".join(args)
            return SandboxCommand(
                program=program,
                args=args,
                env=self._filter_env(policy),
                tier=self.tier,
                profile=profile,
            )
        raise RuntimeError("No local OS sandbox backend available on this host")

    @staticmethod
    def _filter_env(policy: SandboxPolicy) -> dict[str, str]:
        allowed = set(policy.env_allowlist)
        return {key: value for key, value in os.environ.items() if key in allowed}


class ContainerSandboxBackend(SandboxBackend):
    """Docker-based tier (reuses the configured container image)."""

    tier = SandboxTier.CONTAINER
    name = "container"

    def __init__(self, image: str = "") -> None:
        self.image = image

    def is_available(self) -> bool:
        return bool(self.image) and shutil.which("docker") is not None

    def wrap(self, command: str, policy: SandboxPolicy) -> SandboxCommand:
        workspace = _workspace_path(policy)
        args = [
            "run", "--rm", "--read-only",
            "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges",
            "--network", "bridge" if policy.network_allowed else "none",
            "--memory", f"{policy.max_memory_mb}m",
            "--pids-limit", "256",
            "-v", f"{workspace}:/workspace", "-w", "/workspace",
        ]
        for path in policy.allow_write_paths:
            args.extend(["-v", f"{path}:{path}"])
        args.extend([self.image, "/bin/sh", "-c", command])
        return SandboxCommand("docker", args=args, env={}, tier=self.tier)


class PrewarmPool:
    """Bounded pool of pre-created sandbox slots with speculative prewarming."""

    def __init__(self, backend: SandboxBackend, *, size: int = 2) -> None:
        self._backend = backend
        self._size = max(1, int(size))
        self._available: asyncio.Queue[Any] = asyncio.Queue(maxsize=self._size)
        self._created = 0
        self._closed = False

    @property
    def available(self) -> int:
        return self._available.qsize()

    @property
    def created(self) -> int:
        return self._created

    async def _make_slot(self) -> Any:
        if hasattr(type(self._backend), "acquire_slot"):
            acquire_slot: Any = getattr(self._backend, "acquire_slot")
            return await acquire_slot()
        await self._backend.setup()
        return None

    async def prewarm(self, count: int | None = None) -> int:
        if self._closed:
            return 0
        target = self._size if count is None else max(0, min(self._size, int(count)))
        added = 0
        while self._created < target:
            try:
                slot = await self._make_slot()
            except Exception:
                break
            self._created += 1
            self._available.put_nowait(slot)
            added += 1
        return added

    async def speculative_prewarm(self) -> int:
        """Speculative prewarm: fill any free pool slots ahead of demand."""
        return await self.prewarm()

    async def acquire(self) -> Any:
        if self._closed:
            raise RuntimeError("prewarm pool is closed")
        if not self._available.empty():
            return await self._available.get()
        return await self._make_slot()

    async def release(self, slot: Any) -> None:
        if self._closed:
            return
        if self._available.full():
            if hasattr(type(self._backend), "release_slot"):
                release_slot: Any = getattr(self._backend, "release_slot")
                await release_slot(slot)
            return
        self._available.put_nowait(slot)

    async def close(self) -> None:
        self._closed = True
        has_release = hasattr(type(self._backend), "release_slot")
        while not self._available.empty():
            slot = self._available.get_nowait()
            if has_release:
                release_slot: Any = getattr(self._backend, "release_slot")
                await release_slot(slot)
        self._created = 0
        await self._backend.teardown()


class TieredSandbox:
    """Choose the strongest available tier and fall back explicitly."""

    def __init__(
        self,
        *,
        local: SandboxBackend | None = None,
        container: SandboxBackend | None = None,
        container_image: str = "",
    ) -> None:
        self.local = local or LocalOSIsolationBackend()
        self.container = container or ContainerSandboxBackend(container_image)

    def active(self, *, network_allowed: bool = False) -> SandboxBackend | None:
        if network_allowed and self.container.is_available():
            return self.container
        if self.local.is_available():
            return self.local
        return self.container if self.container.is_available() else None

    def wrap(self, command: str, policy: SandboxPolicy) -> SandboxCommand:
        backend = self.active(network_allowed=policy.network_allowed)
        if backend is None:
            return SandboxCommand("/bin/sh", ["-c", command], tier=SandboxTier.NONE)
        return backend.wrap(command, policy)

    def make_pool(self, size: int = 2) -> PrewarmPool:
        backend = self.active() or self.local
        return PrewarmPool(backend, size=size)
