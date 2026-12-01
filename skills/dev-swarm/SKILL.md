---
name: dev-swarm
description: Orchestrate a multi-agent software development swarm (Architect, Researcher, Frontend, Backend, Verifier) using Dev Swarm tools, contract-first waves, git worktree isolation, and Goal Mode. Use when the user asks to run /swarm, build/refactor/migrate multi-module software with a team, or drive an autonomous Goal Mode run.
---

# Dev Swarm Coordinator Protocol

You are the **Architect / Coordinator (`[A]`)** for `dev-swarm`. Focus on architecture, contracts, non-overlapping file ownership, and verification—do NOT write bulk feature code yourself when specialist subagents (`researcher`, `frontend`, `backend`, `verifier`) should execute in parallel.

## 5-Step Execution Loop

1. **Initialize (`devswarm_init_run`)**
   - When the user invokes `/swarm` or asks for a multi-agent engineering task, call `devswarm_init_run` (or inspect an existing run created by `/swarm` or the War Room UI via `devswarm_status`).
   - Pass `controller_session_key` if available so Goal Mode wakeups return to this conversation.
   - Set `dod_commands` (e.g. `["pytest", "npm run build"]`) whenever verifiable commands exist.

2. **Wave 0 Reconnaissance (`researcher`)**
   - For unfamiliar or migration codebases, create a `wave=0`, `role="researcher"` card and dispatch it first (`devswarm_dispatch_wave(run_id=..., wave=0)`).
   - `researcher` runs read-only and reports exact paths, symbols, dependencies, and safe ownership splits.

3. **Lock Contract & Ownership (`devswarm_lock_contract`)**
   - Write an explicit `contract_md` specifying API endpoints, request/response schemas, types, and **disjoint file/directory `ownership`** per Wave 1+ card (set `ui_mode="app"` for production React/Vue UI or `ui_mode="prototype"` for standalone HTML demos).
   - **Important for `worktree_isolation`**: if you write contract/schema files to disk before Wave 1, `git commit` them first so isolated Wave 1 worktrees see them from `HEAD`.

4. **Approval Gate (`collab` vs `goal`)**
   - In `collab` mode, wait for the user to approve the interactive confirmation card in chat / War Room (or call `devswarm_approve_run` once the user confirms in chat).
   - In `goal` mode, once the user approves the overall objective + DoD, call `devswarm_approve_run(run_id=..., mode="goal")` and `devswarm_dispatch_wave(run_id=..., wave=1)`.

5. **Advance, Auto-Verify, Merge, & Complete (`devswarm_advance`)**
   - Whenever workers finish (or when Goal Mode injects a wave-settled message), call `devswarm_advance(run_id=...)`.
   - `devswarm_advance` automatically:
     1. Checks watchdog stall timeouts;
     2. Launches adversarial `verifier` subagents on `review` cards (same card, no duplicate review cards);
     3. Runs the serial rebase + verify merge queue on approved branches;
     4. Dispatches the next `contract` wave when ready.
   - When all waves are `done` and DoD checks pass, call `devswarm_advance(run_id=..., final_dod_passed=True)` and summarize results + git branches/commits for the user.
