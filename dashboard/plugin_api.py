"""FastAPI backend routes for dev-swarm, mounted at ``/api/plugins/dev-swarm``.

Important Hermes v0.23.5 invariant: HTTP request threads NEVER call
``ctx.subagent_lifecycle`` (which requires an active parent agent turn). All
state reads/writes go through thread-safe SQLite WAL (``SwarmDB``), and human
actions (Approve / Resume / Reply) update SQLite, broadcast ``plugin.dev-swarm.updated``,
and optionally wake the controller session via ``ctx.inject_message``.
"""

import importlib.util
import sys
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Body, HTTPException
from pydantic import BaseModel, Field

router = APIRouter()

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
_INIT_FILE = PLUGIN_ROOT / "__init__.py"
_PKG_NAME = "dev_swarm"
_FALLBACK_DB: Any = None


def _ensure_plugin_package():
    """Find the live Gateway-loaded plugin module or load it cleanly as a package."""
    for mod in list(sys.modules.values()):
        try:
            mod_file = getattr(mod, "__file__", None)
            if mod_file and Path(mod_file).resolve() == _INIT_FILE:
                return mod
        except (TypeError, OSError):
            continue

    existing = sys.modules.get(_PKG_NAME)
    if existing is not None:
        return existing

    spec = importlib.util.spec_from_file_location(
        _PKG_NAME,
        _INIT_FILE,
        submodule_search_locations=[str(PLUGIN_ROOT)],
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load dev-swarm package from {_INIT_FILE}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[_PKG_NAME] = mod
    spec.loader.exec_module(mod)
    return mod


def _get_runtime():
    global _FALLBACK_DB
    pkg = _ensure_plugin_package()
    orch = pkg.get_orchestrator() if hasattr(pkg, "get_orchestrator") else None
    if orch is not None:
        return orch.db, orch, pkg
    if _FALLBACK_DB is None:
        from importlib import import_module

        db_mod = import_module(f"{pkg.__name__}.core.db")
        _FALLBACK_DB = db_mod.SwarmDB()
    return _FALLBACK_DB, None, pkg


def _broadcast_updated(run_id: str, event: str, orch: Any = None) -> None:
    if orch is not None:
        orch._emit_update(run_id, event)
        return
    try:
        from hermes_cli.plugin_events import broadcast_plugin_event

        broadcast_plugin_event("dev-swarm", "updated", {"run_id": run_id, "event": event})
    except Exception:
        pass


def _wake_controller(orch: Any, run: dict[str, Any], message: str) -> bool:
    session_key = str(run.get("controller_session_key") or "").strip()
    if not session_key or orch is None or orch.ctx is None or not hasattr(orch.ctx, "inject_message"):
        return False
    try:
        return bool(orch.ctx.inject_message(message, session_key=session_key))
    except Exception:
        return False


class ApproveBody(BaseModel):
    mode: Optional[str] = None


class CreateRunBody(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    goal: str = Field(..., min_length=1, max_length=8000)
    mode: str = Field(default="collab", pattern="^(audit|collab|goal)$")
    repo_path: str = ""
    base_branch: str = "main"
    controller_session_key: str = ""
    dod_commands: list[str] = Field(default_factory=list)


class ModeBody(BaseModel):
    mode: str = Field(..., pattern="^(audit|collab|goal)$")


class SessionBindBody(BaseModel):
    controller_session_key: str = Field(..., min_length=1, max_length=200)


class ReplyBody(BaseModel):
    reply: str = Field(..., min_length=1, max_length=4000)


class CreateCardBody(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    goal: str = Field(default="", max_length=8000)
    role: str = Field(default="researcher", pattern="^(architect|researcher|frontend|backend|verifier)$")
    wave: int = Field(default=1, ge=0, le=20)
    ui_mode: str = Field(default="app", pattern="^(app|prototype)$")
    ownership: list[str] = Field(default_factory=list)
    auto_wake: bool = False


class BatchDeleteRunsBody(BaseModel):
    run_ids: list[str] = Field(..., min_length=1)


@router.get("/health")
def health() -> dict[str, Any]:
    return {"ok": True, "plugin": "dev-swarm", "version": "0.7.0"}


@router.get("/runs")
def list_runs() -> dict[str, Any]:
    db, _, _ = _get_runtime()
    return {"ok": True, "runs": db.list_runs_with_counts()}


@router.post("/runs")
def create_run(body: CreateRunBody) -> dict[str, Any]:
    db, orch, pkg = _get_runtime()
    from importlib import import_module

    orch_mod = import_module(f"{pkg.__name__}.core.orchestrator")
    cfg, _ = orch_mod.load_plugin_runtime_config()
    repo_path = body.repo_path.strip() or orch_mod._extract_repo_path(body.goal, "")
    run = db.create_run(
        title=body.title.strip(),
        goal=body.goal.strip(),
        mode=body.mode,
        repo_path=repo_path,
        base_branch=(body.base_branch or "main").strip(),
        controller_session_key=body.controller_session_key.strip(),
        dod_commands=[c.strip() for c in body.dod_commands if str(c).strip()],
        max_concurrent_workers=int(cfg.get("max_concurrent_workers") or 6),
        max_card_rejections=int(cfg.get("max_card_rejections") or 4),
        max_run_cost_usd=float(cfg.get("max_run_cost_usd") or 5.0),
    )
    db.post_message(
        run_id=run["id"],
        author="human",
        kind="assignment",
        body=f"Created swarm run `{run['id']}` ({run['mode']} mode): {run['title']}",
    )
    _broadcast_updated(run["id"], "run.created", orch)
    return {"ok": True, "run": run}


@router.get("/runs/{run_id}")
def get_run_detail(run_id: str) -> dict[str, Any]:
    db, _, pkg = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
    from importlib import import_module

    orch_mod = import_module(f"{pkg.__name__}.core.orchestrator")
    cfg, _ = orch_mod.load_plugin_runtime_config()
    stalled = db.check_stalled_cards(
        run_id,
        int(cfg.get("watchdog_timeout_seconds") or 180),
        mark_blocked=False,
    )
    return {
        "ok": True,
        "run": run,
        "cards": db.list_cards(run_id),
        "messages": db.list_messages(run_id),
        "merges": db.list_merge_queue(run_id),
        "stalled_card_ids": [c["id"] for c in stalled],
    }


@router.post("/runs/batch-delete")
def batch_delete_runs_endpoint(body: BatchDeleteRunsBody) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    deleted_ids: list[str] = []
    for raw_id in body.run_ids:
        rid = str(raw_id or "").strip()
        if not rid:
            continue
        if db.delete_run(rid):
            deleted_ids.append(rid)
    if deleted_ids:
        _broadcast_updated(deleted_ids[0], "run.deleted", orch)
    return {"ok": True, "deleted": deleted_ids}


@router.delete("/runs/{run_id}")
@router.post("/runs/{run_id}/delete")
def delete_run_endpoint(run_id: str) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
    deleted = db.delete_run(run_id)
    if deleted:
        _broadcast_updated(run_id, "run.deleted", orch)
    return {"ok": True, "deleted": run_id if deleted else ""}


@router.post("/runs/{run_id}/approve")
def approve_run(run_id: str, body: Optional[ApproveBody] = Body(default=None)) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
    raw_mode = (body.mode if body and body.mode else run["mode"]).strip().lower()
    clean_mode = raw_mode if raw_mode in ("audit", "collab", "goal") else "collab"
    cards = db.list_cards(run_id)
    updated = db.update_run(run_id, plan_approved=True, mode=clean_mode, phase="running")
    if len(cards) == 0:
        db.post_message(
            run_id=run_id,
            author="human",
            kind="human",
            body=f"Plan approved from War Room ({clean_mode} mode). Asking Architect to plan and create cards first.",
        )
        wake_msg = (
            f"Run {run_id} ({clean_mode} mode) is approved but has 0 cards yet. "
            f"First analyze the goal and create cards via devswarm_lock_contract(run_id='{run_id}', ...) "
            f"(set repo_path if needed), then call devswarm_dispatch_wave(run_id='{run_id}')."
        )
    else:
        db.post_message(
            run_id=run_id,
            author="human",
            kind="human",
            body=f"Plan approved from War Room ({clean_mode} mode). Dispatching Wave 1.",
        )
        wake_msg = f"Plan approved for run {run_id} in {clean_mode} mode. Call devswarm_dispatch_wave(run_id='{run_id}') now."
    woke = _wake_controller(orch, updated, wake_msg)
    _broadcast_updated(run_id, "run.approved", orch)
    return {"ok": True, "run": updated, "card_count": len(cards), "woke_controller": woke}


@router.patch("/runs/{run_id}/session")
@router.post("/runs/{run_id}/session")
def bind_run_session(run_id: str, body: SessionBindBody) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
    updated = db.update_run(run_id, controller_session_key=body.controller_session_key.strip())
    _broadcast_updated(run_id, "run.session_bound", orch)
    return {"ok": True, "run": updated}


@router.post("/runs/{run_id}/mode")
def set_mode(run_id: str, body: ModeBody) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
    updated = db.update_run(run_id, mode=body.mode)
    db.post_message(
        run_id=run_id,
        author="human",
        kind="system",
        body=f"Switched execution mode to **{body.mode}**.",
    )
    _broadcast_updated(run_id, "run.mode_changed", orch)
    return {"ok": True, "run": updated}


@router.post("/runs/{run_id}/pause")
def pause_run(run_id: str) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
    updated = db.update_run(run_id, phase="paused")
    db.post_message(run_id=run_id, author="human", kind="system", body="Run paused by operator.")
    _broadcast_updated(run_id, "run.paused", orch)
    return {"ok": True, "run": updated}


@router.post("/runs/{run_id}/resume")
def resume_run(run_id: str) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")

    requeued = 0
    for card in db.list_cards(run_id):
        if card["status"] == "interrupted":
            db.update_card(card["id"], status="contract", blocked_reason="")
            requeued += 1

    updated = db.update_run(run_id, phase="running")
    db.post_message(
        run_id=run_id,
        author="human",
        kind="system",
        body=f"Run resumed ({requeued} interrupted card(s) re-queued).",
    )
    woke = _wake_controller(
        orch,
        updated,
        f"Run {run_id} resumed ({requeued} card(s) re-queued). Call devswarm_advance(run_id='{run_id}') to continue.",
    )
    _broadcast_updated(run_id, "run.resumed", orch)
    return {"ok": True, "run": updated, "requeued": requeued, "woke_controller": woke}


@router.post("/runs/{run_id}/cards")
def create_card_endpoint(run_id: str, body: CreateCardBody) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")

    title = body.title.strip()
    goal = body.goal.strip() or title
    card = db.create_card(
        run_id=run_id,
        role=body.role,
        title=title,
        goal=goal,
        wave=body.wave,
        stage="develop",
        ui_mode=body.ui_mode,
        ownership=[p.strip() for p in body.ownership if str(p).strip()],
        status="contract",
    )
    db.post_message(
        run_id=run_id,
        card_id=card["id"],
        author="human",
        kind="assignment",
        body=f"Added card `{card['id']}` ([{card['role']}] W{card['wave']}): {title}",
    )
    woke = False
    if body.auto_wake and run["phase"] == "running" and run.get("controller_session_key"):
        woke = _wake_controller(
            orch,
            run,
            f"Human added card {card['id']} ({title}, role={card['role']}, wave={card['wave']}) to run {run_id}. Inspect and call devswarm_dispatch_wave(run_id='{run_id}', wave={card['wave']}) when ready.",
        )
    _broadcast_updated(run_id, "card.created", orch)
    return {"ok": True, "card": card, "woke_controller": woke}


@router.delete("/runs/{run_id}/cards/{card_id}")
@router.post("/runs/{run_id}/cards/{card_id}/delete")
def delete_card_endpoint(run_id: str, card_id: str) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    card = db.get_card(card_id)
    if not run or not card or card["run_id"] != run_id:
        raise HTTPException(status_code=404, detail="Run or card not found")

    deleted = db.delete_card(card_id)
    if deleted:
        db.post_message(
            run_id=run_id,
            author="human",
            kind="system",
            body=f"Removed card `{card_id}` ({card['title']}).",
        )
        _broadcast_updated(run_id, "card.deleted", orch)
    return {"ok": True, "deleted": card_id if deleted else ""}


@router.post("/runs/{run_id}/cards/{card_id}/reply")
def reply_to_card(run_id: str, card_id: str, body: ReplyBody) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    card = db.get_card(card_id)
    if not run or not card or card["run_id"] != run_id:
        raise HTTPException(status_code=404, detail="Run or card not found")

    updated = db.update_card(
        card_id,
        status="contract",
        human_reply=body.reply.strip(),
        blocked_reason="",
    )
    db.post_message(
        run_id=run_id,
        card_id=card_id,
        author="human",
        kind="human",
        body=f"Reply to `{card['title']}`: {body.reply.strip()}",
    )
    woke = False
    if run["mode"] in ("goal", "audit"):
        woke = _wake_controller(
            orch,
            run,
            f"Human unblocked card {card_id} ({card['title']}) with reply: {body.reply.strip()}. Call devswarm_advance(run_id='{run_id}').",
        )
    _broadcast_updated(run_id, "card.replied", orch)
    return {"ok": True, "card": updated, "woke_controller": woke}


@router.post("/runs/{run_id}/merges/{merge_id}/retry")
def retry_merge_item(run_id: str, merge_id: int) -> dict[str, Any]:
    db, orch, _ = _get_runtime()
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
    updated = db.retry_merge(merge_id)
    if not updated or updated.get("run_id") != run_id:
        raise HTTPException(status_code=404, detail=f"Merge item not found: {merge_id}")
    db.post_message(
        run_id=run_id,
        card_id=updated["card_id"],
        author="human",
        kind="system",
        body=f"Re-queued merge for branch `{updated['branch']}`.",
    )
    woke = _wake_controller(
        orch,
        run,
        f"Merge {merge_id} ({updated['branch']}) re-queued for run {run_id}. Call devswarm_advance(run_id='{run_id}').",
    )
    _broadcast_updated(run_id, "merge.requeued", orch)
    return {"ok": True, "merge": updated, "woke_controller": woke}


@router.get("/roles")
def get_roles() -> dict[str, Any]:
    _, _, pkg = _get_runtime()
    from importlib import import_module

    orch_mod = import_module(f"{pkg.__name__}.core.orchestrator")
    reg_mod = import_module(f"{pkg.__name__}.roles.registry")
    cfg, aux_slots = orch_mod.load_plugin_runtime_config()
    return {
        "ok": True,
        "config": cfg,
        "roles": reg_mod.list_roles_payload(aux_slots),
    }
