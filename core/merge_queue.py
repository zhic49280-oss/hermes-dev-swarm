"""Serial merge queue and Windows-safe worktree process cleanup.

``SubagentLifecycleService`` drops ``raw["worktree"]`` from ``SubagentResult``,
so this module resolves deterministic ``hermes-subagent/subagent-<id>`` branches,
runs serial rebase + verification gates before merging into the base branch,
and kills lingering process trees on Windows before deleting worktrees.
"""

from __future__ import annotations

import os
import signal
import subprocess
from pathlib import Path
from typing import Any, Iterable, Optional


def deterministic_branch_candidates(subagent_id: str) -> list[str]:
    """Return candidate branch names produced by Hermes ``subagent_worktree``."""
    raw = str(subagent_id or "").strip().replace("/", "-")
    if not raw:
        return []
    if raw.startswith("subagent-"):
        return [f"hermes-subagent/{raw}", f"hermes-subagent/subagent-{raw}"]
    return [f"hermes-subagent/subagent-{raw}", f"hermes-subagent/{raw}"]


def _run_cmd(argv: list[str] | str, cwd: str, shell: bool = False, timeout: int = 120) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        argv,
        cwd=cwd,
        shell=shell,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def resolve_branch(repo_path: str, subagent_id: str) -> str:
    """Resolve the actual git branch for *subagent_id* if present in *repo_path*."""
    candidates = deterministic_branch_candidates(subagent_id)
    if not candidates:
        return ""
    if repo_path and Path(repo_path).is_dir():
        for branch in candidates:
            res = _run_cmd(["git", "rev-parse", "--verify", "--quiet", branch], cwd=repo_path, timeout=15)
            if res.returncode == 0:
                return branch
    return candidates[0]


def cleanup_worktree_processes(pids: Iterable[int]) -> list[int]:
    """Terminate lingering child PIDs so Windows releases file/directory locks."""
    killed: list[int] = []
    for pid in pids:
        try:
            pid_int = int(pid)
        except (TypeError, ValueError):
            continue
        if pid_int <= 0:
            continue
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(pid_int), "/T", "/F"],
                    capture_output=True,
                    timeout=10,
                )
            else:
                os.kill(pid_int, signal.SIGTERM)
            killed.append(pid_int)
        except Exception:
            continue
    return killed


def process_merge_item(
    *,
    repo_path: str,
    base_branch: str,
    branch: str,
    verify_cmd: Optional[str] = None,
    tracked_pids: Optional[Iterable[int]] = None,
) -> dict[str, Any]:
    """Serially rebase *branch* onto *base_branch*, run *verify_cmd*, and fast-forward merge."""
    if tracked_pids:
        cleanup_worktree_processes(tracked_pids)

    if not repo_path or not Path(repo_path).is_dir():
        return {"ok": False, "status": "failed", "detail": f"Invalid repo_path: {repo_path!r}"}
    if not branch:
        return {"ok": False, "status": "failed", "detail": "Missing branch name"}

    chk = _run_cmd(["git", "rev-parse", "--verify", "--quiet", branch], cwd=repo_path, timeout=15)
    if chk.returncode != 0:
        return {"ok": False, "status": "failed", "detail": f"Branch not found: {branch}"}

    # Rebase feature branch onto latest base_branch cleanly
    co_feat = _run_cmd(["git", "checkout", branch], cwd=repo_path, timeout=30)
    if co_feat.returncode != 0:
        return {"ok": False, "status": "failed", "detail": co_feat.stderr.strip() or co_feat.stdout.strip()}

    rb = _run_cmd(["git", "rebase", base_branch], cwd=repo_path, timeout=60)
    if rb.returncode != 0:
        _run_cmd(["git", "rebase", "--abort"], cwd=repo_path, timeout=30)
        _run_cmd(["git", "checkout", base_branch], cwd=repo_path, timeout=30)
        return {
            "ok": False,
            "status": "conflict",
            "detail": f"Rebase conflict on {branch} -> {base_branch}: {(rb.stderr or rb.stdout).strip()}",
        }

    if verify_cmd:
        ver = _run_cmd(verify_cmd, cwd=repo_path, shell=True, timeout=300)
        if ver.returncode != 0:
            _run_cmd(["git", "checkout", base_branch], cwd=repo_path, timeout=30)
            return {
                "ok": False,
                "status": "failed",
                "detail": f"Verification gate failed ({verify_cmd}): {(ver.stderr or ver.stdout)[-1000:]}",
            }

    co_base = _run_cmd(["git", "checkout", base_branch], cwd=repo_path, timeout=30)
    if co_base.returncode != 0:
        return {"ok": False, "status": "failed", "detail": co_base.stderr.strip()}

    mg = _run_cmd(["git", "merge", "--ff-only", branch], cwd=repo_path, timeout=30)
    if mg.returncode != 0:
        return {"ok": False, "status": "conflict", "detail": mg.stderr.strip() or mg.stdout.strip()}

    return {"ok": True, "status": "merged", "detail": f"Merged {branch} into {base_branch}"}
