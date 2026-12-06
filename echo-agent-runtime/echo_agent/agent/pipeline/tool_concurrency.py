"""Decide which tool calls in one batch may run concurrently.

The inference loop supplies the tool's execution mode, approval verdict and
path arguments. This module checks paths before splitting the batch.
"""
from __future__ import annotations

import os
from dataclasses import dataclass

from echo_agent.security.path_policy import resolve_path

_PATH_KEYS = ("path", "file", "filename", "directory", "dir")


@dataclass
class ToolPlan:
    index: int
    name: str
    read_only: bool
    paths: list[str]
    approved: bool = True


def extract_paths(params: dict) -> list[str]:
    out: list[str] = []
    if not isinstance(params, dict):
        return out
    for key in _PATH_KEYS:
        val = params.get(key)
        if isinstance(val, str) and val:
            out.append(val)
    return out


def _norm(p: str) -> str:
    # Normalize for parent/child comparison: collapse trailing slash, posix sep.
    return p.replace("\\", "/").rstrip("/")


def paths_overlap(a: list[str], b: list[str]) -> bool:
    for pa in a:
        na = _norm(pa)
        for pb in b:
            nb = _norm(pb)
            if na == nb:
                return True
            # parent/child: one is a path-segment prefix of the other
            if nb.startswith(na + "/") or na.startswith(nb + "/"):
                return True
    return False


def partition_concurrent(
    candidates: list[ToolPlan], *, workspace: str | None = None,
) -> tuple[list[ToolPlan], list[ToolPlan]]:
    try:
        paths = {
            call.index: [os.path.normcase(str(resolve_path(path, workspace))) for path in call.paths]
            if workspace is not None else call.paths
            for call in candidates
        }
    except (OSError, RuntimeError, ValueError):
        # If a path cannot be resolved, preserve the model's ordering and let
        # the tools report their normal validation or filesystem errors.
        return [], list(candidates)

    # Side-effect tools always serial; collect their paths first so an
    # overlapping reader can be demoted.
    side_effect_paths: list[str] = []
    for c in candidates:
        if not c.read_only:
            side_effect_paths.extend(paths[c.index])

    concurrent: list[ToolPlan] = []
    serial: list[ToolPlan] = []
    for c in candidates:
        if (
            c.read_only
            and c.approved
            and not paths_overlap(paths[c.index], side_effect_paths)
        ):
            concurrent.append(c)
        else:
            serial.append(c)
    return concurrent, serial
