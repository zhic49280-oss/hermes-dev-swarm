"""Dev Swarm plugin entrypoint for Hermes Agent v0.23.5+."""

from __future__ import annotations

from .core.db import SwarmDB
from .core.orchestrator import DevSwarmOrchestrator
from .roles.registry import AUXILIARY_TASK_SPECS

TOOLSET = "dev-swarm"

_ORCHESTRATOR: DevSwarmOrchestrator | None = None


def get_orchestrator() -> DevSwarmOrchestrator | None:
    """Return the active in-process orchestrator when loaded inside Hermes Gateway."""
    return _ORCHESTRATOR


def _tool_schemas(orch: DevSwarmOrchestrator) -> list[tuple[str, str, dict, object]]:
    return [
        (
            "devswarm_init_run",
            "Initialize a dev-swarm run (audit, collab, or goal mode) with optional initial Wave 0/Wave 1 cards.",
            {
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "Short run title"},
                    "goal": {"type": "string", "description": "Overall engineering objective & DoD"},
                    "mode": {"type": "string", "enum": ["audit", "collab", "goal"], "default": "collab"},
                    "repo_path": {"type": "string"},
                    "base_branch": {"type": "string", "default": "main"},
                    "controller_session_key": {"type": "string", "description": "Durable ses_... key for Goal/Audit wakeups"},
                    "dod_commands": {"type": "array", "items": {"type": "string"}},
                    "cards": {"type": "array", "items": {"type": "object"}},
                },
                "required": ["title", "goal"],
            },
            orch.tool_init_run,
        ),
        (
            "devswarm_lock_contract",
            "Lock the API/schema contract (or audit scope) and file-ownership boundaries for a swarm run.",
            {
                "type": "object",
                "properties": {
                    "run_id": {"type": "string"},
                    "contract_md": {"type": "string"},
                    "repo_path": {"type": "string", "description": "Optional repository path override if the run initialized with a fallback cwd"},
                    "cards": {"type": "array", "items": {"type": "object"}},
                },
                "required": ["run_id", "contract_md"],
            },
            orch.tool_lock_contract,
        ),
        (
            "devswarm_approve_run",
            "Approve the locked plan/contract so coding waves may dispatch.",
            {
                "type": "object",
                "properties": {
                    "run_id": {"type": "string"},
                    "mode": {"type": "string", "enum": ["audit", "collab", "goal"]},
                },
                "required": ["run_id"],
            },
            orch.tool_approve_run,
        ),
        (
            "devswarm_dispatch_wave",
            "Dispatch ready cards in the target wave as isolated subagents with stage-routed private skills.",
            {
                "type": "object",
                "properties": {
                    "run_id": {"type": "string"},
                    "wave": {"type": "integer"},
                },
                "required": ["run_id"],
            },
            orch.tool_dispatch_wave,
        ),
        (
            "devswarm_advance",
            "Advance a swarm run: optionally run serial merges, dispatch next ready wave, or finalize DoD completion.",
            {
                "type": "object",
                "properties": {
                    "run_id": {"type": "string"},
                    "next_wave": {"type": "integer"},
                    "run_merges": {"type": "boolean", "default": False},
                    "final_dod_passed": {"type": "boolean", "default": False},
                },
                "required": ["run_id"],
            },
            orch.tool_advance,
        ),
        (
            "devswarm_card_update",
            "Update card status, summary, human reply, or adversarial verifier rejection (tracks circuit breaker).",
            {
                "type": "object",
                "properties": {
                    "run_id": {"type": "string"},
                    "card_id": {"type": "string"},
                    "status": {"type": "string", "enum": ["contract", "developing", "review", "blocked", "done", "interrupted"]},
                    "summary": {"type": "string"},
                    "rejection_reason": {"type": "string"},
                    "human_reply": {"type": "string"},
                    "stage": {"type": "string"},
                },
                "required": ["card_id"],
            },
            orch.tool_card_update,
        ),
        (
            "devswarm_status",
            "Read dev-swarm runs, cards, board messages, costs, and merge queue state.",
            {
                "type": "object",
                "properties": {
                    "run_id": {"type": "string", "description": "Optional run_id; omit to list all runs"},
                },
            },
            orch.tool_status,
        ),
    ]


def register(ctx) -> None:
    """Register dev-swarm auxiliary model slots, tools, and hooks with Hermes."""
    global _ORCHESTRATOR

    for spec in AUXILIARY_TASK_SPECS:
        ctx.register_auxiliary_task(
            spec["key"],
            display_name=spec["display_name"],
            description=spec["description"],
            defaults=spec["defaults"],
        )

    db = SwarmDB()
    db.reconcile_interrupted_on_startup()
    db.close()
    orch = DevSwarmOrchestrator(db=db, ctx=ctx)
    _ORCHESTRATOR = orch

    for name, desc, params_schema, handler in _tool_schemas(orch):
        ctx.register_tool(
            name=name,
            toolset=TOOLSET,
            schema={"name": name, "description": desc, "parameters": params_schema},
            handler=handler,
            description=desc,
        )

    ctx.register_hook("subagent_start", orch.hook_subagent_start)
    ctx.register_hook("subagent_stop", orch.hook_subagent_stop)
    ctx.register_hook("post_api_request", orch.hook_post_api_request)
    ctx.register_hook("pre_tool_call", orch.hook_pre_tool_call)
    ctx.register_command(
        "swarm",
        orch.handle_slash_command,
        description="Start or control Dev Swarm multi-agent development runs",
        args_hint="<audit|goal|status|approve|pause|resume|objective>",
    )
