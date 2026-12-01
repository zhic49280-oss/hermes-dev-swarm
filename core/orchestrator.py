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

        mode = str(params.get("mode") or cfg.get("default_mode") or "collab").strip().lower()
        repo_path = str(params.get("repo_path") or self._resolve_session_cwd() or "").strip()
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

        new_phase = "running" if run["plan_approved"] else "contract_locked"
        updated = self.db.update_run(run_id, contract_md=contract_md, phase=new_phase)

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
            body=f"Interface contract locked ({len(contract_md)} chars). {len(added_cards)} card(s) attached.",
        )
        self._emit_update(run_id, "contract.locked")
        return _json_out({"ok": True, "run": updated, "added_cards": added_cards})

    def tool_approve_run(self, args: Any = None, **kwargs: Any) -> str:
        params = _parse_args(args, kwargs)
        run_id = str(params.get("run_id") or "").strip()
        run = self.db.get_run(run_id)
        if not run:
            return _json_out({"ok": False, "error": f"Run not found: {run_id!r}"})
        mode = str(params.get("mode") or run["mode"]).strip().lower()
        clean_mode = "goal" if mode == "goal" else "collab"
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
        cards = self.db.list_cards(run_id, wave=wave)
        ready = [c for c in cards if c["status"] in ("contract", "interrupted")]
        if not ready:
            return _json_out({"ok": False, "error": f"No ready cards in wave {wave}."})

        needs_approval = any(c["wave"] >= 1 and c["role"] != "researcher" for c in ready)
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

        from agent.subagent_lifecycle import SubagentLaunchRequest

        service = self.ctx.subagent_lifecycle
        parent_agent = kwargs.get("parent_agent")
        parent_enabled = getattr(parent_agent, "enabled_toolsets", None) if parent_agent is not None else None

        max_workers = min(8, max(1, int(run["max_concurrent_workers"])))
        to_launch = ready[:max_workers]
        self.db.ensure_wave(run_id, wave, status="running")
        self.db.update_run(run_id, current_wave=wave, phase="running")

        launched: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []

        for card in to_launch:
            attempt = int(card.get("attempt") or 0) + 1
            correlation_id = f"{run_id}:w{wave}:{card['id']}:a{attempt}"
            worker_context = build_worker_context(
                role=card["role"],
                stage=card["stage"],
                ui_mode=card["ui_mode"],
                card={**card, "attempt": attempt},
                contract_md=run["contract_md"],
                repo_path=run["repo_path"],
            )
            allowed = resolve_allowed_toolsets(card["role"], parent_enabled)
            provider, model = self._resolve_role_route(card["role"])

            req = SubagentLaunchRequest(
                goal=f"[card:{card['id']}] {card['goal']}",
                context=worker_context,
                role="leaf",
                model=model,
                provider=provider,
                allowed_toolsets=allowed if allowed else None,
                correlation_id=correlation_id,
                metadata={
                    "run_id": run_id,
                    "card_id": card["id"],
                    "swarm_role": card["role"],
                    "wave": wave,
                    "stage": card["stage"],
                    "ui_mode": card["ui_mode"],
                },
            )
            try:
                handle = service.launch(req)
                branch = deterministic_branch_candidates(handle.subagent_id)[0]
                next_status = "review" if card["role"] == "verifier" else "developing"
                self.db.update_card(
                    card["id"],
                    status=next_status,
                    attempt=attempt,
                    subagent_id=handle.subagent_id,
                    correlation_id=correlation_id,
                    handle=handle.to_dict(),
                    worktree_branch=branch,
                )
                self.db.record_child_mapping(
                    subagent_id=handle.subagent_id,
                    run_id=run_id,
                    card_id=card["id"],
                    parent_session_id=str(handle.parent_session_id or ""),
                    correlation_id=correlation_id,
                )
                self.db.post_message(
                    run_id=run_id,
                    card_id=card["id"],
                    author=card["role"],
                    kind="assignment",
                    body=f"Dispatched `[{BUILT_IN_ROLES[card['role']].badge}] {card['title']}` (attempt {attempt}, subagent `{handle.subagent_id}`).",
                )
                launched.append({"card_id": card["id"], "subagent_id": handle.subagent_id, "correlation_id": correlation_id})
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

        all_cards = self.db.list_cards(run_id)
        blocked = [c for c in all_cards if c["status"] in ("blocked", "interrupted")]
        in_flight = [c for c in all_cards if c["status"] == "developing"]
        pending_review = [c for c in all_cards if c["status"] == "review" and c["role"] != "verifier"]

        # Process any queued merges safely if requested
        merge_results = []
        if params.get("run_merges") and run["repo_path"]:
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

        ready_next = [c for c in all_cards if c["status"] == "contract"]
        if ready_next and not blocked:
            next_wave = int(params.get("next_wave") or min(c["wave"] for c in ready_next))
            return self.tool_dispatch_wave({"run_id": run_id, "wave": next_wave}, **kwargs)

        if bool(params.get("final_dod_passed")) and not blocked and not in_flight and not pending_review:
            updated = self.db.update_run(run_id, phase="completed")
            self.db.post_message(run_id=run_id, author="architect", kind="verdict", body="All waves and DoD checks passed. Run completed.")
            self._emit_update(run_id, "run.completed")
            return _json_out({"ok": True, "run": updated, "merges": merge_results})

        return _json_out(
            {
                "ok": True,
                "run": run,
                "pending_review_cards": [c["id"] for c in pending_review],
                "blocked_cards": [c["id"] for c in blocked],
                "in_flight_cards": [c["id"] for c in in_flight],
                "ready_cards": [c["id"] for c in ready_next],
                "merges": merge_results,
            }
        )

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

        effective_sub_id = subagent_id or card.get("subagent_id") or ""
        if effective_sub_id:
            self.db.record_child_mapping(
                subagent_id=effective_sub_id,
                run_id=card["run_id"],
                card_id=card["id"],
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

        is_blocked_text = "BLOCKED:" in child_summary
        if is_blocked_text or child_status not in ("completed", "ok", "succeeded", ""):
            reason = child_summary or f"Subagent ended with status={child_status or 'unknown'}"
            self.db.update_card(card["id"], status="blocked", blocked_reason=reason, summary=child_summary)
            self.db.post_message(run_id=run["id"], card_id=card["id"], author=card["role"], kind="blocker", body=reason)
        elif card["role"] == "verifier" and _REJECT_RE.search(child_summary):
            new_rej = int(card.get("rejections") or 0) + 1
            hit_cap, cap_msg = check_rejection_limit(new_rej, run["max_card_rejections"])
            self.db.update_card(
                card["id"],
                status="blocked" if hit_cap else "contract",
                stage="rejection",
                rejections=new_rej,
                last_rejection_reason=child_summary,
                blocked_reason=cap_msg if hit_cap else "",
                summary=child_summary,
            )
            self.db.post_message(
                run_id=run["id"],
                card_id=card["id"],
                author="verifier",
                kind="blocker" if hit_cap else "verdict",
                body=cap_msg if hit_cap else child_summary,
            )
        elif card["role"] in ("frontend", "backend"):
            self.db.update_card(card["id"], status="review", summary=child_summary)
            self.db.post_message(
                run_id=run["id"],
                card_id=card["id"],
                author=card["role"],
                kind="progress",
                body=f"Ready for adversarial review: {child_summary[:400]}",
            )
        else:
            self.db.update_card(card["id"], status="done", summary=child_summary)
            if card.get("worktree_branch"):
                self.db.enqueue_merge(run["id"], card["id"], card["worktree_branch"])
            self.db.post_message(
                run_id=run["id"],
                card_id=card["id"],
                author=card["role"],
                kind="verdict" if card["role"] == "verifier" else "progress",
                body=child_summary[:500] or "Completed.",
            )

        # Goal Mode automatic wakeup when an entire wave settles
        if (
            run["mode"] == "goal"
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
        if not mapping:
            return

        usage = kwargs.get("usage") if isinstance(kwargs.get("usage"), Mapping) else {}
        model = str(kwargs.get("response_model") or kwargs.get("model") or "")
        in_tok = int(usage.get("input_tokens") or usage.get("prompt_tokens") or 0)
        out_tok = int(usage.get("output_tokens") or usage.get("completion_tokens") or 0)
        cost = estimate_tokens_cost_usd(model, in_tok, out_tok, usage=usage)
        total = self.db.add_cost_entry(
            run_id=mapping["run_id"],
            card_id=mapping["card_id"],
            session_id=session_id,
            model=model,
            input_tokens=in_tok,
            output_tokens=out_tok,
            cost_usd=cost,
        )
        run = self.db.get_run(mapping["run_id"])
        if run:
            over, msg = check_cost_budget(total, run["max_run_cost_usd"])
            if over and run["phase"] != "paused":
                self.db.update_run(run["id"], phase="paused")
                self.db.post_message(run_id=run["id"], card_id=mapping["card_id"], author="monitor", kind="blocker", body=msg)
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
