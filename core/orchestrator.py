"""Orchestrator engine, tool handlers, and hook handlers for dev-swarm.

Uses strictly public Hermes v0.23.5 plugin APIs listed in
``hermes_cli/data/plugin_api.json``:
- ``agent.subagent_lifecycle.SubagentLaunchRequest`` (``role="leaf"``, no rejected fields)
- ``hermes_cli.config.load_config_readonly``
- ``hermes_cli.plugin_events.broadcast_plugin_event``
- ``ctx.register_auxiliary_task`` / ``ctx.post_card`` / ``ctx.inject_message``
"""

from __future__ import annotations

import json
import logging
import re
import subprocess
from pathlib import Path
from typing import Any, Callable, Mapping, Optional

from .db import SwarmDB
from .guards import (
    check_cost_budget,
    check_rejection_limit,
    estimate_tokens_cost_usd,
    is_destructive_command,
)
from .merge_queue import deterministic_branch_candidates, process_merge_item, resolve_branch
from .skill_loader import build_worker_context
from ..roles.registry import AUXILIARY_TASK_SPECS, BUILT_IN_ROLES, get_role, resolve_allowed_toolsets

logger = logging.getLogger("dev_swarm.orchestrator")

PLUGIN_ID = "dev-swarm"
_TERMINAL_TOOL_NAMES = frozenset({"terminal", "shell", "execute_command", "bash", "powershell"})
_REJECT_RE = re.compile(r"\b(?:REJECT(?:ED)?|CHANGES[\s_]+REQUIRED|FAIL(?:ED)?)\b|^STATUS\s*:\s*REJECT", re.I | re.M)
_WIN_PATH_RE = re.compile(r"[A-Za-z]:[\\/][^\s\"'`,;，。！？）)\]]+")
_POSIX_PATH_RE = re.compile(r"(?<![:\w])/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+")
_READONLY_AUDIT_RE = re.compile(
    r"只分析|先分析|不要去操作|不要修改|不修改|不改代码|只读|检查项目|审查项目|代码审查|审计|review\s+only|read[- ]?only|audit\s+only",
    re.I,
)
_WRITE_INTENT_RE = re.compile(r"直接改|开始开发|帮我写|实现功能|重构代码|修复并提交")


def _extract_repo_path(text: str, fallback: str = "") -> str:
    """Extract an existing directory (or parent of an existing file) path from prompt text."""
    raw = str(text or "")
    candidates: list[str] = []
    for pattern in (_WIN_PATH_RE, _POSIX_PATH_RE):
        for match in pattern.findall(raw):
            cleaned = match.rstrip(".,;:!?，。；：！？`'\"）)")
            if cleaned:
                candidates.append(cleaned)
    for cand in candidates:
        try:
            p = Path(cand)
            if p.is_dir():
                return str(p)
            if p.is_file():
                return str(p.parent)
        except OSError:
            continue
    return fallback


def _is_readonly_audit_intent(text: str) -> bool:
    """Detect whether the prompt asks for read-only analysis/inspection without edits."""
    raw = str(text or "")
    return bool(_READONLY_AUDIT_RE.search(raw)) and not bool(_WRITE_INTENT_RE.search(raw))


def _json_out(payload: dict[str, Any]) -> str:
    return json.dumps(payload, ensure_ascii=False, indent=2)


def _parse_args(args: Any, kwargs: Mapping[str, Any]) -> dict[str, Any]:
    merged: dict[str, Any] = {}
    if isinstance(args, Mapping):
        merged.update(args)
    for k, v in kwargs.items():
        if k not in ("parent_agent", "ctx", "session_id", "task_id", "tool_call_id") and v is not None:
            merged[k] = v
    return merged


def load_plugin_runtime_config() -> tuple[dict[str, Any], dict[str, dict[str, str]]]:
    """Read plugin config and ``auxiliary.dev_swarm_*`` model slots safely."""
    defaults = {
        "default_mode": "collab",
        "max_concurrent_workers": 6,
        "max_card_rejections": 4,
        "max_run_cost_usd": 5.0,
        "watchdog_timeout_seconds": 180,
        "block_destructive_commands": True,
        "default_provider": "",
        "default_model": "",
    }
    aux_slots: dict[str, dict[str, str]] = {}
    try:
        from hermes_cli.config import load_config_readonly

        cfg = load_config_readonly() or {}
    except Exception:
        return defaults, aux_slots

    entry = ((cfg.get("plugins") or {}).get("entries") or {}).get(PLUGIN_ID) or {}
    user_cfg = entry.get("config") if isinstance(entry.get("config"), Mapping) else entry
    if isinstance(user_cfg, Mapping):
        for key in defaults:
            if key in user_cfg and user_cfg[key] is not None:
                defaults[key] = user_cfg[key]

    aux = cfg.get("auxiliary") or {}
    if isinstance(aux, Mapping):
        for spec in AUXILIARY_TASK_SPECS:
            slot_key = str(spec["key"])
            raw_slot = aux.get(slot_key)
            if isinstance(raw_slot, Mapping):
                aux_slots[slot_key] = {
                    "provider": str(raw_slot.get("provider") or ""),
                    "model": str(raw_slot.get("model") or ""),
                }
    return defaults, aux_slots


class DevSwarmOrchestrator:
    """Stateful orchestrator bridging Hermes tools/hooks, SQLite WAL, and Desktop UI."""

    def __init__(
        self,
        db: Optional[SwarmDB] = None,
        ctx: Any = None,
        broadcaster: Optional[Callable[[str, str, dict[str, Any]], None]] = None,
        config_loader: Optional[Callable[[], tuple[dict[str, Any], dict[str, dict[str, str]]]]] = None,
    ) -> None:
        self.db = db or SwarmDB()
        self.ctx = ctx
        self._broadcaster = broadcaster
        self._config_loader = config_loader or load_plugin_runtime_config

    def _emit_update(self, run_id: str, event: str = "updated", extra: Optional[dict[str, Any]] = None) -> None:
        payload = {"run_id": run_id, "event": event, **(extra or {})}
        if self._broadcaster is not None:
            try:
                self._broadcaster(PLUGIN_ID, "updated", payload)
            except Exception:
                logger.debug("custom broadcaster failed", exc_info=True)
            return
        try:
            from hermes_cli.plugin_events import broadcast_plugin_event

            broadcast_plugin_event(PLUGIN_ID, "updated", payload)
        except Exception:
            logger.debug("broadcast_plugin_event unavailable outside gateway", exc_info=True)

    def _resolve_role_route(self, role_id: str) -> tuple[Optional[str], Optional[str]]:
        cfg, aux_slots = self._config_loader()
        spec = get_role(role_id)
        slot = aux_slots.get(spec.aux_task_key) or {}
        provider = str(slot.get("provider") or "").strip()
        model = str(slot.get("model") or "").strip()
        if provider.lower() == "auto":
            provider = ""
        if not model:
            provider = provider or str(cfg.get("default_provider") or "").strip()
            model = str(cfg.get("default_model") or "").strip()
        if provider.lower() == "auto":
            provider = ""
        return (provider or None), (model or None)

    def _launch_card_worker(
        self,
        run: dict[str, Any],
        card: dict[str, Any],
        *,
        worker_role: str,
        stage: str,
        goal_override: str = "",
        parent_enabled: Any = None,
    ) -> dict[str, Any]:
        from agent.subagent_lifecycle import SubagentLaunchRequest

        is_verifier = worker_role == "verifier"
        context_role = "verifier" if is_verifier else card["role"]
        attempt = int(card.get("attempt") or 0) + (0 if is_verifier else 1)
        rej_round = int(card.get("rejections") or 0) + 1
        correlation_id = (
            f"{run['id']}:w{card['wave']}:{card['id']}:a{max(1, attempt)}:v{rej_round}"
            if is_verifier
            else f"{run['id']}:w{card['wave']}:{card['id']}:a{attempt}"
        )

        card_for_ctx = {**card, "attempt": max(1, attempt)}
        if goal_override:
            card_for_ctx["goal"] = goal_override
        recent_messages = self.db.list_messages(run["id"], limit=10)
        worker_context = build_worker_context(
            role=context_role,
            stage=stage,
            ui_mode=card["ui_mode"],
            card=card_for_ctx,
            contract_md=run["contract_md"],
            repo_path=run["repo_path"],
            recent_messages=recent_messages,
        )
        allowed = resolve_allowed_toolsets(context_role, parent_enabled)
        provider, model = self._resolve_role_route(context_role)
        goal_text = goal_override or card["goal"]

        req = SubagentLaunchRequest(
            goal=f"[card:{card['id']}] {goal_text}",
            context=worker_context,
            role="leaf",
            model=model,
            provider=provider,
            allowed_toolsets=allowed if allowed else None,
            correlation_id=correlation_id,
            metadata={
                "run_id": run["id"],
                "card_id": card["id"],
                "swarm_role": context_role,
                "worker_role": worker_role,
                "wave": card["wave"],
                "stage": stage,
                "ui_mode": card["ui_mode"],
            },
        )
        service = self.ctx.subagent_lifecycle
        handle = service.launch(req)

        if is_verifier:
            self.db.update_card(
                card["id"],
                status="review",
                verifier_subagent_id=handle.subagent_id,
                correlation_id=correlation_id,
                handle=handle.to_dict(),
            )
        else:
            branch = deterministic_branch_candidates(handle.subagent_id)[0]
            next_status = "review" if card["role"] == "verifier" else "developing"
            self.db.update_card(
                card["id"],
                status=next_status,
                attempt=attempt,
                subagent_id=handle.subagent_id,
                verifier_subagent_id="",
                correlation_id=correlation_id,
                handle=handle.to_dict(),
                worktree_branch=branch,
            )

        self.db.record_child_mapping(
            subagent_id=handle.subagent_id,
            run_id=run["id"],
            card_id=card["id"],
            worker_role=worker_role,
            parent_session_id=str(handle.parent_session_id or ""),
            correlation_id=correlation_id,
        )
        self.db.ensure_wave(
            run["id"],
            card["wave"],
            status="verifying" if is_verifier else "running",
            reset_claim=True,
        )
        spec = BUILT_IN_ROLES[context_role]
        assign_note = (
            f"已接手对「{card['title']}」的对抗审查，开始核验契约合规与实测表现。"
            if is_verifier
            else f"已认领「{card['title']}」（Wave {card['wave']} · 第 {max(1, attempt)} 轮），开始执行。"
        )
        self.db.post_message(
            run_id=run["id"],
            card_id=card["id"],
            author=context_role,
            kind="assignment",
            body=assign_note,
        )
        return {"card_id": card["id"], "subagent_id": handle.subagent_id, "correlation_id": correlation_id, "worker_role": worker_role}

    def _resolve_session_cwd(self) -> str:
        if self.ctx is not None:
            for attr in ("session_cwd",):
                fn = getattr(self.ctx, attr, None)
                if callable(fn):
                    try:
                        val = str(fn() or "").strip()
                        if val:
                            return val
                    except Exception:
                        pass
        return ""

    # ── Tool Handlers ─────────────────────────────────────────────────────

    def tool_init_run(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        cfg, _ = self._config_loader()
        title = str(params.get("title") or "").strip()
        goal = str(params.get("goal") or "").strip()
        if not title or not goal:
            return _json_out({"ok": False, "error": "Both 'title' and 'goal' are required."})

        raw_mode = str(params.get("mode") or cfg.get("default_mode") or "collab").strip().lower()
        mode = raw_mode if raw_mode in ("audit", "collab", "goal") else "collab"
        explicit_repo = str(params.get("repo_path") or "").strip()
        repo_path = explicit_repo or _extract_repo_path(goal, self._resolve_session_cwd() or "")
        base_branch = str(params.get("base_branch") or "main").strip()
        controller_session_key = str(params.get("controller_session_key") or "").strip()
        dod_commands = [str(c) for c in (params.get("dod_commands") or []) if str(c).strip()]

        run = self.db.create_run(
            title=title,
            goal=goal,
            mode=mode,
            repo_path=repo_path,
            base_branch=base_branch,
            controller_session_key=controller_session_key,
            dod_commands=dod_commands,
            max_concurrent_workers=int(params.get("max_concurrent_workers") or cfg.get("max_concurrent_workers") or 6),
            max_card_rejections=int(params.get("max_card_rejections") or cfg.get("max_card_rejections") or 4),
            max_run_cost_usd=float(params.get("max_run_cost_usd") or cfg.get("max_run_cost_usd") or 5.0),
        )

        created_cards = []
        for raw in params.get("cards") or []:
            if not isinstance(raw, Mapping):
                continue
            role = str(raw.get("role") or "backend").strip().lower()
            get_role(role)
            wave = int(raw.get("wave") if raw.get("wave") is not None else 1)
            created_cards.append(
                self.db.create_card(
                    run_id=run["id"],
                    role=role,
                    title=str(raw.get("title") or f"{role} task"),
                    goal=str(raw.get("goal") or goal),
                    wave=wave,
                    stage=str(raw.get("stage") or "develop"),
                    ui_mode=str(raw.get("ui_mode") or "app"),
                    ownership=[str(p) for p in (raw.get("ownership") or [])],
                    depends_on=[str(d) for d in (raw.get("depends_on") or [])],
                    status="contract",
                )
            )

        self.db.post_message(
            run_id=run["id"],
            author="architect",
            kind="assignment",
            body=f"Swarm run `{run['id']}` initialized in **{run['mode']}** mode: {title}",
        )

        # In collaborative mode, post a native interactive approval card into the chat transcript.
        if run["mode"] == "collab" and self.ctx is not None and hasattr(self.ctx, "post_card"):
            try:
                card_payload = {
                    "id": f"plan-{run['id']}",
                    "text": f"Dev Swarm plan ready for `{run['title']}` ({len(created_cards)} cards). Approve to start coding waves.",
                    "directive": {
                        "name": "dev-swarm-plan",
                        "attrs": {"run_id": run["id"], "mode": run["mode"], "title": run["title"][:120]},
                    },
                }
                post_kw = {"session_key": controller_session_key} if controller_session_key else {}
                self.ctx.post_card(card_payload, **post_kw)
            except Exception:
                logger.debug("post_card skipped or unavailable", exc_info=True)

        self._emit_update(run["id"], "run.created")
        return _json_out({"ok": True, "run": run, "cards": created_cards})

    def tool_lock_contract(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        run_id = str(params.get("run_id") or "").strip()
        contract_md = str(params.get("contract_md") or "").strip()
        run = self.db.get_run(run_id)
        if not run:
            return _json_out({"ok": False, "error": f"Run not found: {run_id!r}"})
        if not contract_md:
            return _json_out({"ok": False, "error": "'contract_md' cannot be empty."})

        new_phase = "running" if (run["plan_approved"] or run["mode"] == "audit") else "contract_locked"
        update_fields: dict[str, Any] = {"contract_md": contract_md, "phase": new_phase}
        repo_path = str(params.get("repo_path") or "").strip()
        if repo_path:
            update_fields["repo_path"] = repo_path
        updated = self.db.update_run(run_id, **update_fields)

        added_cards = []
        for raw in params.get("cards") or []:
            if not isinstance(raw, Mapping):
                continue
            role = str(raw.get("role") or "backend").strip().lower()
            get_role(role)
            added_cards.append(
                self.db.create_card(
                    run_id=run_id,
                    role=role,
                    title=str(raw.get("title") or f"{role} task"),
                    goal=str(raw.get("goal") or ""),
                    wave=int(raw.get("wave") if raw.get("wave") is not None else 1),
                    stage=str(raw.get("stage") or "develop"),
                    ui_mode=str(raw.get("ui_mode") or "app"),
                    ownership=[str(p) for p in (raw.get("ownership") or [])],
                    depends_on=[str(d) for d in (raw.get("depends_on") or [])],
                    status="contract",
                )
            )

        self.db.post_message(
            run_id=run_id,
            author="architect",
            kind="contract",
            body=f"已锁定范围契约并拆解 {len(added_cards)} 张任务卡，各位成员按分工就位。",
        )
        self._emit_update(run_id, "contract.locked")
        return _json_out({"ok": True, "run": updated, "added_cards": added_cards})

    def tool_approve_run(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        run_id = str(params.get("run_id") or "").strip()
        run = self.db.get_run(run_id)
        if not run:
            return _json_out({"ok": False, "error": f"Run not found: {run_id!r}"})
        raw_mode = str(params.get("mode") or run["mode"]).strip().lower()
        clean_mode = raw_mode if raw_mode in ("audit", "collab", "goal") else "collab"
        updated = self.db.update_run(run_id, plan_approved=True, mode=clean_mode, phase="running")
        self.db.post_message(
            run_id=run_id,
            author="human",
            kind="human",
            body=f"Plan approved in **{clean_mode}** mode. Coding waves cleared for dispatch.",
        )
        self._emit_update(run_id, "run.approved")
        return _json_out({"ok": True, "run": updated})

    def tool_dispatch_wave(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        run_id = str(params.get("run_id") or "").strip()
        run = self.db.get_run(run_id)
        if not run:
            return _json_out({"ok": False, "error": f"Run not found: {run_id!r}"})

        wave = int(params.get("wave") if params.get("wave") is not None else (run["current_wave"] or 1))
        # Hard confirmation gate: Wave >= 1 coding/UI/backend cards cannot launch without plan approval.
        # In lightweight `audit` mode, read-only cards (researcher/verifier) dispatch directly without approval or contract.
        cards = self.db.list_cards(run_id, wave=wave)
        ready = [c for c in cards if c["status"] in ("contract", "interrupted")]
        if not ready:
            return _json_out({"ok": False, "error": f"No ready cards in wave {wave}."})

        needs_approval = any(
            c["wave"] >= 1
            and c["role"] != "researcher"
            and not (run["mode"] == "audit" and c["role"] == "verifier")
            for c in ready
        )
        if needs_approval and not run["plan_approved"]:
            return _json_out(
                {
                    "ok": False,
                    "blocked": "approval_required",
                    "error": "Plan is not approved yet. Call devswarm_approve_run or click [批准开干] first.",
                }
            )

        over_budget, budget_reason = check_cost_budget(run["estimated_cost_usd"], run["max_run_cost_usd"])
        if over_budget:
            self.db.update_run(run_id, phase="paused")
            self.db.post_message(run_id=run_id, author="monitor", kind="blocker", body=budget_reason)
            self._emit_update(run_id, "budget.paused")
            return _json_out({"ok": False, "blocked": "cost_budget", "error": budget_reason})

        if self.ctx is None or not hasattr(self.ctx, "subagent_lifecycle"):
            return _json_out({"ok": False, "error": "Active PluginContext.subagent_lifecycle is required to dispatch workers."})

        parent_agent = kwargs.get("parent_agent")
        parent_enabled = getattr(parent_agent, "enabled_toolsets", None) if parent_agent is not None else None

        max_workers = min(8, max(1, int(run["max_concurrent_workers"])))
        to_launch = ready[:max_workers]
        self.db.ensure_wave(run_id, wave, status="running", reset_claim=True)
        self.db.update_run(run_id, current_wave=wave, phase="running")

        launched: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []

        for card in to_launch:
            try:
                worker_role = "verifier" if card["role"] == "verifier" else "developer"
                info = self._launch_card_worker(
                    run,
                    card,
                    worker_role=worker_role,
                    stage=card["stage"],
                    parent_enabled=parent_enabled,
                )
                launched.append(info)
            except Exception as exc:
                self.db.update_card(card["id"], status="blocked", blocked_reason=str(exc))
                self.db.post_message(run_id=run_id, card_id=card["id"], author="monitor", kind="blocker", body=f"Launch failed: {exc}")
                errors.append({"card_id": card["id"], "error": str(exc)})

        self._emit_update(run_id, "wave.dispatched", {"wave": wave, "launched": len(launched)})
        return _json_out({"ok": len(errors) == 0, "wave": wave, "launched": launched, "errors": errors})

    def tool_advance(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        run_id = str(params.get("run_id") or "").strip()
        run = self.db.get_run(run_id)
        if not run:
            return _json_out({"ok": False, "error": f"Run not found: {run_id!r}"})

        cfg, _ = self._config_loader()
        stalled = self.db.check_stalled_cards(
            run_id,
            int(cfg.get("watchdog_timeout_seconds") or 180),
            mark_blocked=True,
        )

        # 1. Auto-dispatch adversarial verifier for cards in `review` awaiting verification
        all_cards = self.db.list_cards(run_id)
        needs_verifier = [
            c
            for c in all_cards
            if c["status"] == "review" and not str(c.get("verifier_subagent_id") or "").strip()
        ]
        launched_verifiers: list[dict[str, Any]] = []
        if needs_verifier and self.ctx is not None and hasattr(self.ctx, "subagent_lifecycle"):
            parent_agent = kwargs.get("parent_agent")
            parent_enabled = getattr(parent_agent, "enabled_toolsets", None) if parent_agent is not None else None
            max_workers = min(8, max(1, int(run["max_concurrent_workers"])))
            for card in needs_verifier[:max_workers]:
                branch = card.get("worktree_branch") or "HEAD"
                ver_stage = "ui" if card["role"] == "frontend" else "verify"
                ver_goal = (
                    f"Adversarial verification for card `{card['title']}` (role={card['role']}, branch=`{branch}`). "
                    f"Inspect `git diff {run['base_branch']}...{branch}` (when branch exists), check locked contract "
                    f"compliance and ownership `{', '.join(card.get('ownership') or [])}`, and run real tests. "
                    "End your final reply with `VERDICT: APPROVE` or `VERDICT: REJECT: <concrete evidence>`."
                )
                try:
                    info = self._launch_card_worker(
                        run,
                        card,
                        worker_role="verifier",
                        stage=ver_stage,
                        goal_override=ver_goal,
                        parent_enabled=parent_enabled,
                    )
                    launched_verifiers.append(info)
                except Exception as exc:
                    self.db.update_card(card["id"], status="blocked", blocked_reason=f"Verifier launch failed: {exc}")
                    self.db.post_message(run_id=run_id, card_id=card["id"], author="monitor", kind="blocker", body=f"Verifier launch failed: {exc}")

        # 2. Process queued serial merges automatically when a git repo_path exists (skipped in read-only audit mode)
        merge_results = []
        should_merge = bool(params.get("run_merges", True)) and run["mode"] != "audit"
        if should_merge and run["repo_path"] and (Path(run["repo_path"]) / ".git").exists():
            for mq in self.db.list_merge_queue(run_id):
                if mq["status"] != "queued":
                    continue
                branch = resolve_branch(run["repo_path"], mq["branch"].replace("hermes-subagent/", ""))
                res = process_merge_item(
                    repo_path=run["repo_path"],
                    base_branch=run["base_branch"],
                    branch=branch,
                    verify_cmd=run["dod_commands"][0] if run["dod_commands"] else None,
                )
                self.db.update_merge_status(mq["id"], res["status"], res["detail"])
                merge_results.append({"card_id": mq["card_id"], **res})
                if not res["ok"]:
                    self.db.update_card(mq["card_id"], status="blocked", blocked_reason=res["detail"])
                    self.db.post_message(run_id=run_id, card_id=mq["card_id"], author="monitor", kind="blocker", body=res["detail"])

        all_cards = self.db.list_cards(run_id)
        blocked = [c for c in all_cards if c["status"] in ("blocked", "interrupted")]
        in_flight = [
            c
            for c in all_cards
            if c["status"] == "developing" or (c["status"] == "review" and str(c.get("verifier_subagent_id") or "").strip())
        ]
        pending_review = [
            c
            for c in all_cards
            if c["status"] == "review" and not str(c.get("verifier_subagent_id") or "").strip()
        ]
        ready_next = [c for c in all_cards if c["status"] == "contract"]

        if ready_next and not blocked and not in_flight and not pending_review:
            next_wave = int(params.get("next_wave") or min(c["wave"] for c in ready_next))
            return self.tool_dispatch_wave({"run_id": run_id, "wave": next_wave}, **kwargs)

        # 3. Check DoD completion when all cards are done
        all_done = bool(all_cards) and all(c["status"] == "done" for c in all_cards)
        dod_ok = bool(params.get("final_dod_passed"))
        if all_done and not dod_ok:
            if run["mode"] == "goal" and run["dod_commands"] and run["repo_path"]:
                dod_ok = self._run_dod_commands(run["repo_path"], run["dod_commands"], run_id)
            elif run["mode"] == "audit" and not run["dod_commands"]:
                dod_ok = True

        if all_done and dod_ok and not blocked and not in_flight and not pending_review:
            updated = self.db.update_run(run_id, phase="completed")
            self.db.post_message(run_id=run_id, author="architect", kind="verdict", body="All waves and DoD checks passed. Run completed.")
            self._emit_update(run_id, "run.completed")
            return _json_out(
                {
                    "ok": True,
                    "run": updated,
                    "launched_verifiers": launched_verifiers,
                    "merges": merge_results,
                    "stalled_cards": [c["id"] for c in stalled],
                }
            )

        self._emit_update(run_id, "run.advanced")
        return _json_out(
            {
                "ok": True,
                "run": self.db.get_run(run_id),
                "launched_verifiers": launched_verifiers,
                "pending_review_cards": [c["id"] for c in pending_review],
                "blocked_cards": [c["id"] for c in blocked],
                "in_flight_cards": [c["id"] for c in in_flight],
                "ready_cards": [c["id"] for c in ready_next],
                "stalled_cards": [c["id"] for c in stalled],
                "merges": merge_results,
            }
        )

    def _run_dod_commands(self, repo_path: str, commands: list[str], run_id: str) -> bool:
        for cmd in commands:
            try:
                res = subprocess.run(cmd, cwd=repo_path, shell=True, capture_output=True, text=True, timeout=300)
                if res.returncode != 0:
                    self.db.post_message(
                        run_id=run_id,
                        author="verifier",
                        kind="blocker",
                        body=f"DoD command failed (`{cmd}`): {(res.stderr or res.stdout)[-800:]}",
                    )
                    return False
            except Exception as exc:
                self.db.post_message(run_id=run_id, author="verifier", kind="blocker", body=f"DoD command error (`{cmd}`): {exc}")
                return False
        return True

    def tool_card_update(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        run_id = str(params.get("run_id") or "").strip()
        card_id = str(params.get("card_id") or "").strip()
        card = self.db.get_card(card_id)
        run = self.db.get_run(run_id) if run_id else (self.db.get_run(card["run_id"]) if card else None)
        if not card or not run:
            return _json_out({"ok": False, "error": "Valid run_id and card_id are required."})

        rejection_reason = str(params.get("rejection_reason") or "").strip()
        if rejection_reason:
            new_rejections = int(card.get("rejections") or 0) + 1
            hit_cap, cap_msg = check_rejection_limit(new_rejections, run["max_card_rejections"])
            next_status = "blocked" if hit_cap else "contract"
            updated = self.db.update_card(
                card_id,
                status=next_status,
                stage="rejection",
                rejections=new_rejections,
                last_rejection_reason=rejection_reason,
                blocked_reason=cap_msg if hit_cap else "",
            )
            self.db.post_message(
                run_id=run["id"],
                card_id=card_id,
                author="verifier",
                kind="blocker" if hit_cap else "verdict",
                body=cap_msg if hit_cap else f"Rejected round {new_rejections}: {rejection_reason}",
            )
            self._emit_update(run["id"], "card.rejected", {"card_id": card_id})
            return _json_out({"ok": True, "card": updated, "circuit_breaker": hit_cap})

        fields: dict[str, Any] = {}
        for k in ("status", "summary", "stage", "human_reply", "blocked_reason"):
            if k in params and params[k] is not None:
                fields[k] = str(params[k])
        updated = self.db.update_card(card_id, **fields)
        if updated and updated["status"] == "done" and updated.get("worktree_branch"):
            self.db.enqueue_merge(run["id"], card_id, updated["worktree_branch"])
        if fields.get("summary") or fields.get("human_reply"):
            self.db.post_message(
                run_id=run["id"],
                card_id=card_id,
                author="human" if fields.get("human_reply") else card["role"],
                kind="human" if fields.get("human_reply") else "progress",
                body=fields.get("human_reply") or fields.get("summary") or "",
            )
        self._emit_update(run["id"], "card.updated", {"card_id": card_id})
        return _json_out({"ok": True, "card": updated})

    def tool_status(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        run_id = str(params.get("run_id") or "").strip()
        if not run_id:
            return _json_out({"ok": True, "runs": self.db.list_runs()})
        run = self.db.get_run(run_id)
        if not run:
            return _json_out({"ok": False, "error": f"Run not found: {run_id!r}"})
        return _json_out(
            {
                "ok": True,
                "run": run,
                "cards": self.db.list_cards(run_id),
                "messages": self.db.list_messages(run_id),
                "merges": self.db.list_merge_queue(run_id),
            }
        )

    # ── Hook Handlers ─────────────────────────────────────────────────────

    def hook_subagent_start(self, **kwargs: Any) -> None:
        subagent_id = str(kwargs.get("child_subagent_id") or "").strip()
        child_session_id = str(kwargs.get("child_session_id") or "").strip()
        parent_session_id = str(kwargs.get("parent_session_id") or "").strip()
        child_goal = str(kwargs.get("child_goal") or "").strip()

        card = self.db.find_card_by_subagent_or_goal(subagent_id=subagent_id, child_goal=child_goal)
        if not card:
            return

        effective_sub_id = subagent_id or card.get("verifier_subagent_id") or card.get("subagent_id") or ""
        if effective_sub_id:
            self.db.record_child_mapping(
                subagent_id=effective_sub_id,
                run_id=card["run_id"],
                card_id=card["id"],
                worker_role="",
                child_session_id=child_session_id,
                parent_session_id=parent_session_id,
                correlation_id=card.get("correlation_id") or "",
            )
        if child_session_id:
            self.db.update_card(card["id"], child_session_id=child_session_id)
        self._emit_update(card["run_id"], "subagent.started", {"card_id": card["id"]})

    def hook_subagent_stop(self, **kwargs: Any) -> None:
        child_session_id = str(kwargs.get("child_session_id") or "").strip()
        child_status = str(kwargs.get("child_status") or "").strip().lower()
        child_summary = str(kwargs.get("child_summary") or "").strip()

        mapping = self.db.find_mapping_by_child_session(child_session_id)
        if not mapping:
            return
        card = self.db.get_card(mapping["card_id"])
        run = self.db.get_run(mapping["run_id"])
        if not card or not run:
            return

        is_verifier_run = mapping.get("worker_role") == "verifier" or card["role"] == "verifier"
        is_blocked_text = "BLOCKED:" in child_summary
        if is_blocked_text or child_status not in ("completed", "ok", "succeeded", ""):
            reason = child_summary or f"子智能体异常结束（status={child_status or 'unknown'}）"
            self.db.update_card(card["id"], status="blocked", blocked_reason=reason, verifier_subagent_id="", summary=child_summary)
            self.db.post_message(
                run_id=run["id"],
                card_id=card["id"],
                author="verifier" if is_verifier_run else card["role"],
                kind="blocker",
                body=f"在「{card['title']}」遇到阻塞，请求 @架构师 或人工介入：\n{reason[:400]}",
            )
        elif is_verifier_run and _REJECT_RE.search(child_summary):
            new_rej = int(card.get("rejections") or 0) + 1
            hit_cap, cap_msg = check_rejection_limit(new_rej, run["max_card_rejections"])
            self.db.update_card(
                card["id"],
                status="blocked" if hit_cap else "contract",
                stage="rejection",
                rejections=new_rej,
                verifier_subagent_id="",
                last_rejection_reason=child_summary,
                blocked_reason=cap_msg if hit_cap else "",
                summary=child_summary,
            )
            role_tag = {"frontend": "@前端", "backend": "@后端", "researcher": "@侦察员"}.get(card["role"], f"@{card['role']}")
            msg_body = (
                cap_msg
                if hit_cap
                else f"审查未通过（第 {new_rej} 轮），请 {role_tag} 针对以下问题修复：\n{child_summary[:400]}"
            )
            self.db.post_message(
                run_id=run["id"],
                card_id=card["id"],
                author="verifier",
                kind="blocker" if hit_cap else "verdict",
                body=msg_body,
            )
        elif not is_verifier_run and card["role"] in ("frontend", "backend"):
            self.db.update_card(card["id"], status="review", verifier_subagent_id="", summary=child_summary)
            self.db.post_message(
                run_id=run["id"],
                card_id=card["id"],
                author=card["role"],
                kind="progress",
                body=f"已完成「{card['title']}」，请 @审查测试 核验：\n{child_summary[:320]}",
            )
        else:
            self.db.update_card(card["id"], status="done", verifier_subagent_id="", summary=child_summary)
            if card.get("worktree_branch") and card["role"] != "researcher" and run["mode"] != "audit":
                self.db.enqueue_merge(run["id"], card["id"], card["worktree_branch"])
            if is_verifier_run:
                done_body = f"审查通过「{card['title']}」，验收结论：\n{child_summary[:320]}"
            elif card["role"] == "researcher":
                done_body = f"已完成「{card['title']}」摸底，向 @架构师 汇报核心结论：\n{child_summary[:360]}"
            else:
                done_body = child_summary[:360] or f"已完成「{card['title']}」。"
            self.db.post_message(
                run_id=run["id"],
                card_id=card["id"],
                author="verifier" if is_verifier_run else card["role"],
                kind="verdict" if is_verifier_run else "progress",
                body=done_body,
            )

        # Goal / Audit Mode automatic wakeup when an entire wave settles
        if (
            run["mode"] in ("goal", "audit")
            and run["phase"] == "running"
            and self.db.is_wave_terminal(run["id"], card["wave"])
            and self.db.try_claim_wave_advance(run["id"], card["wave"])
        ):
            session_key = run.get("controller_session_key") or ""
            if session_key and self.ctx is not None and hasattr(self.ctx, "inject_message"):
                try:
                    self.ctx.inject_message(
                        f"Wave {card['wave']} settled for run {run['id']}. Call devswarm_advance(run_id='{run['id']}') now.",
                        session_key=session_key,
                    )
                except Exception:
                    logger.debug("inject_message wakeup failed", exc_info=True)

        self._emit_update(run["id"], "subagent.stopped", {"card_id": card["id"]})

    def hook_post_api_request(self, **kwargs: Any) -> None:
        session_id = str(kwargs.get("session_id") or "").strip()
        if not session_id:
            return
        mapping = self.db.find_mapping_by_child_session(session_id)
        if mapping:
            run_id, card_id = mapping["run_id"], mapping["card_id"]
        else:
            ctrl_run = self.db.find_active_run_by_controller(session_id)
            if not ctrl_run:
                return
            run_id, card_id = ctrl_run["id"], ""

        usage = kwargs.get("usage") if isinstance(kwargs.get("usage"), Mapping) else {}
        model = str(kwargs.get("response_model") or kwargs.get("model") or "")
        in_tok = int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
        out_tok = int(usage.get("output_tokens") or usage.get("completion_tokens") or 0)
        cost = estimate_tokens_cost_usd(model, in_tok, out_tok, usage=usage)
        total = self.db.add_cost_entry(
            run_id=run_id,
            card_id=card_id,
            session_id=session_id,
            model=model,
            input_tokens=in_tok,
            output_tokens=out_tok,
            cost_usd=cost,
        )
        run = self.db.get_run(run_id)
        if run:
            over, msg = check_cost_budget(total, run["max_run_cost_usd"])
            if over and run["phase"] != "paused":
                self.db.update_run(run["id"], phase="paused")
                self.db.post_message(run_id=run["id"], card_id=card_id, author="monitor", kind="blocker", body=msg)
                self._emit_update(run["id"], "budget.paused")

    def hook_pre_tool_call(self, **kwargs: Any) -> Optional[dict[str, str]]:
        cfg, _ = self._config_loader()
        if not cfg.get("block_destructive_commands", True):
            return None

        tool_name = str(kwargs.get("tool_name") or "").strip().lower()
        if tool_name not in _TERMINAL_TOOL_NAMES:
            return None

        args = kwargs.get("args") if isinstance(kwargs.get("args"), Mapping) else {}
        cmd = str(args.get("command") or args.get("cmd") or "").strip()
        blocked, reason = is_destructive_command(cmd)
        if not blocked:
            return None

        session_id = str(kwargs.get("session_id") or "").strip()
        mapping = self.db.find_mapping_by_child_session(session_id)
        if mapping:
            self.db.update_card(mapping["card_id"], status="blocked", blocked_reason=reason)
            self.db.post_message(
                run_id=mapping["run_id"],
                card_id=mapping["card_id"],
                author="monitor",
                kind="blocker",
                body=f"{reason} Command: `{cmd[:180]}`",
            )
            self._emit_update(mapping["run_id"], "tool.blocked", {"card_id": mapping["card_id"]})

        return {"action": "block", "message": reason}

    def handle_slash_command(self, raw_args: str = "", **kwargs: Any) -> str:
        """Handle ``/swarm ...`` commands in Hermes Desktop, TUI, and CLI."""
        text = str(raw_args or "").strip()
        if not text or text.lower() in ("help", "?"):
            return (
                "Dev Swarm commands:\n"
                "- `/swarm <objective>` — start a run in collaborative mode (auto-switches to read-only `audit` for inspection requests)\n"
                "- `/swarm audit <objective>` — start a lightweight read-only audit/inspection run\n"
                "- `/swarm goal <objective>` — start a run in autonomous Goal Mode\n"
                "- `/swarm status [run_id]` — show current runs and card counts\n"
                "- `/swarm approve [run_id]` — approve the latest pending plan\n"
                "- `/swarm pause [run_id]` / `/swarm resume [run_id]`"
            )

        parts = text.split(None, 1)
        cmd = parts[0].lower()
        rest = parts[1].strip() if len(parts) > 1 else ""

        if cmd == "status":
            runs = [self.db.get_run(rest)] if rest else self.db.list_runs(limit=5)
            runs = [r for r in runs if r]
            if not runs:
                return "No Dev Swarm runs found."
            lines = []
            for r in runs:
                cards = self.db.list_cards(r["id"])
                lines.append(
                    f"- `{r['id']}` **{r['title']}** [{r['mode']}/{r['phase']}] "
                    f"cards={len(cards)} cost=${r['estimated_cost_usd']:.3f}"
                )
            return "\n".join(lines)

        if cmd in ("approve", "pause", "resume"):
            target_id = rest or (self.db.list_runs(limit=1)[0]["id"] if self.db.list_runs(limit=1) else "")
            if not target_id:
                return "No run found."
            if cmd == "approve":
                res = json.loads(self.tool_approve_run({"run_id": target_id}))
                return f"Approved `{target_id}`." if res.get("ok") else str(res.get("error"))
            if cmd == "pause":
                self.db.update_run(target_id, phase="paused")
                self._emit_update(target_id, "run.paused")
                return f"Paused `{target_id}`."
            requeued = sum(
                1
                for c in self.db.list_cards(target_id)
                if c["status"] == "interrupted" and self.db.update_card(c["id"], status="contract", blocked_reason="")
            )
            self.db.update_run(target_id, phase="running")
            self._emit_update(target_id, "run.resumed")
            return f"Resumed `{target_id}` ({requeued} interrupted card(s) re-queued)."

        if cmd == "goal" and rest:
            mode = "goal"
            objective = rest
        elif cmd == "audit" and rest:
            mode = "audit"
            objective = rest
        else:
            objective = text
            mode = "audit" if _is_readonly_audit_intent(objective) else "collab"

        repo_path = _extract_repo_path(objective, self._resolve_session_cwd() or "")
        session_key = str(kwargs.get("session_key") or kwargs.get("session_id") or "").strip()
        created = json.loads(
            self.tool_init_run(
                {
                    "title": objective[:64],
                    "goal": objective,
                    "mode": mode,
                    "repo_path": repo_path,
                    "controller_session_key": session_key,
                }
            )
        )
        if not created.get("ok"):
            return f"Failed to initialize swarm: {created.get('error')}"
        rid = created["run"]["id"]
        detected_repo = created["run"].get("repo_path") or repo_path or "(session cwd)"
        if mode == "audit":
            return (
                f"Initialized Dev Swarm run `{rid}` (**audit** read-only mode, repo: `{detected_repo}`).\n"
                f"Next: Architect can dispatch read-only `researcher`/`verifier` cards immediately without waiting for contract/approval."
            )
        return (
            f"Initialized Dev Swarm run `{rid}` ({mode} mode, repo: `{detected_repo}`).\n"
            f"Next: ask the Architect to run Wave 0 recon / `devswarm_lock_contract(run_id='{rid}', ...)`."
        )
