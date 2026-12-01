"""Comprehensive verification suite for the dev-swarm Hermes plugin."""

from __future__ import annotations

import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

PLUGIN_ROOT = Path(__file__).resolve().parent.parent


def _load_plugin_pkg(name: str = "dev_swarm"):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(
        name,
        PLUGIN_ROOT / "__init__.py",
        submodule_search_locations=[str(PLUGIN_ROOT)],
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


PKG = _load_plugin_pkg()
SwarmDB = PKG.core.db.SwarmDB
DevSwarmOrchestrator = PKG.core.orchestrator.DevSwarmOrchestrator
build_worker_context = PKG.core.skill_loader.build_worker_context
select_skill_files = PKG.core.skill_loader.select_skill_files
is_destructive_command = PKG.core.guards.is_destructive_command
resolve_allowed_toolsets = PKG.roles.registry.resolve_allowed_toolsets
BUILT_IN_ROLES = PKG.roles.registry.BUILT_IN_ROLES
AUXILIARY_TASK_SPECS = PKG.roles.registry.AUXILIARY_TASK_SPECS


class _FakeHandle:
    def __init__(self, subagent_id: str, parent_session_id: str, req) -> None:
        self.subagent_id = subagent_id
        self.parent_session_id = parent_session_id
        self.correlation_id = req.correlation_id
        self.role = req.role
        self.model = req.model
        self.provider = req.provider

    def to_dict(self) -> dict:
        return {
            "subagent_id": self.subagent_id,
            "parent_session_id": self.parent_session_id,
            "correlation_id": self.correlation_id,
            "role": self.role,
            "model": self.model,
            "provider": self.provider,
        }


class _FakeLifecycle:
    def __init__(self, parent_session_id: str = "ses_parent_1") -> None:
        self.parent_session_id = parent_session_id
        self.requests = []
        self._counter = 0

    def launch(self, req):
        # Enforce Hermes v0.23.5 validation constraints inside the fake!
        assert req.role in ("leaf", "orchestrator"), f"Invalid Hermes role: {req.role}"
        assert req.working_directory is None, "working_directory is rejected by Hermes!"
        assert req.blocked_tools == (), "blocked_tools is rejected by Hermes!"
        assert req.timeout_seconds is None, "timeout_seconds is rejected by Hermes!"
        self._counter += 1
        self.requests.append(req)
        return _FakeHandle(f"sa_{self._counter:04d}", self.parent_session_id, req)


class _FakePluginContext:
    def __init__(self) -> None:
        self.subagent_lifecycle = _FakeLifecycle()
        self.posted_cards = []
        self.injected_messages = []
        self.aux_tasks = []
        self.tools = {}
        self.hooks = {}

    def register_auxiliary_task(self, key: str, **kwargs) -> None:
        self.aux_tasks.append((key, kwargs))

    def register_tool(self, *, name: str, toolset: str, schema: dict, handler, **kwargs) -> None:
        self.tools[name] = (toolset, schema, handler)

    def register_hook(self, name: str, cb) -> None:
        self.hooks[name] = cb

    def post_card(self, card: dict, **kwargs):
        self.posted_cards.append((card, kwargs))
        return {"ok": True}

    def inject_message(self, content: str, role: str = "user", **kwargs) -> bool:
        self.injected_messages.append((content, role, kwargs))
        return True

    def session_cwd(self) -> str:
        return str(PLUGIN_ROOT)


class TestDatabaseAndRecovery(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = SwarmDB(Path(self.tmp.name) / "test.db")

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_wal_crud_and_atomic_wave_advance(self) -> None:
        run = self.db.create_run(title="Test", goal="Build feature", mode="goal")
        c1 = self.db.create_card(run_id=run["id"], role="backend", title="API", goal="Implement API", wave=1)
        self.assertEqual(c1["status"], "contract")

        self.db.ensure_wave(run["id"], 1, status="running")
        self.assertTrue(self.db.try_claim_wave_advance(run["id"], 1))
        # Second claim on same wave MUST fail atomically (CAS)
        self.assertFalse(self.db.try_claim_wave_advance(run["id"], 1))

    def test_startup_reconciliation_marks_inflight_cards_interrupted(self) -> None:
        run = self.db.create_run(title="Recover", goal="Migrate")
        c_dev = self.db.create_card(run_id=run["id"], role="backend", title="BE", goal="BE", status="developing")
        c_rev = self.db.create_card(run_id=run["id"], role="verifier", title="QA", goal="QA", status="review")
        c_done = self.db.create_card(run_id=run["id"], role="researcher", title="Recon", goal="Recon", status="done")
        self.db.update_run(run["id"], phase="running")

        count = self.db.reconcile_interrupted_on_startup()
        self.assertEqual(count, 2)
        self.assertEqual(self.db.get_card(c_dev["id"])["status"], "interrupted")
        self.assertEqual(self.db.get_card(c_rev["id"])["status"], "interrupted")
        self.assertEqual(self.db.get_card(c_done["id"])["status"], "done")
        self.assertEqual(self.db.get_run(run["id"])["phase"], "paused")


class TestRolesAndSkillLoader(unittest.TestCase):
    def test_zero_global_skills_and_safe_toolset_intersection(self) -> None:
        for role_id, spec in BUILT_IN_ROLES.items():
            self.assertNotIn("skills", spec.desired_toolsets)
            self.assertEqual(
                resolve_allowed_toolsets(role_id, ["file", "terminal", "web", "browser", "skills"]),
                tuple(t for t in spec.desired_toolsets if t != "skills"),
            )
            # Composite parent bundle (e.g. hermes-cli) never triggers broadening rejection
            composite = resolve_allowed_toolsets(role_id, ["hermes-cli", "skills"])
            self.assertEqual(composite, ("hermes-cli",))
            self.assertNotIn("skills", composite)

    def test_stage_and_ui_mode_routing_with_size_cap(self) -> None:
        self.assertEqual(select_skill_files("frontend", stage="develop", ui_mode="app"), ["frontend/frontend-design.md"])
        self.assertEqual(select_skill_files("frontend", stage="develop", ui_mode="prototype"), ["frontend/claude-design.md"])
        self.assertEqual(
            select_skill_files("frontend", stage="rejection", ui_mode="app"),
            ["shared/systematic-debugging.md", "shared/receiving-code-review.md"],
        )
        self.assertEqual(select_skill_files("backend", stage="develop"), ["backend/tdd.md"])
        self.assertEqual(
            select_skill_files("backend", stage="rejection"),
            ["shared/systematic-debugging.md", "shared/receiving-code-review.md"],
        )
        self.assertEqual(
            select_skill_files("verifier", stage="ui"),
            ["verifier/verification-before-completion.md", "verifier/dogfood-qa.md"],
        )

        # Even with huge contract + AGENTS.md + double skills, must stay cleanly under 28k (and <= 26k)
        huge_contract = "endpoint /v1/orders: " + ("x" * 20000)
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / "AGENTS.md").write_text("Rule 1: Always run tests.\n" * 200, encoding="utf-8")
            ctx_text = build_worker_context(
                role="backend",
                stage="rejection",
                ui_mode="app",
                card={"id": "c-1", "title": "Orders API", "wave": 1, "attempt": 2, "ownership": ["api/orders.py"], "last_rejection_reason": "Missing 404 check"},
                contract_md=huge_contract,
                repo_path=td,
                max_chars=26000,
                recent_messages=[
                    {"author": "architect", "body": "请 @后端 与 @前端 对齐 /v1/orders 字段。"},
                    {"author": "researcher", "body": "已完成依赖拓扑排查。"},
                ],
            )
        self.assertLessEqual(len(ctx_text), 26000)
        self.assertIn("api/orders.py", ctx_text)
        self.assertIn("Missing 404 check", ctx_text)
        self.assertIn("Rule 1: Always run tests.", ctx_text)
        self.assertIn("systematic-debugging.md", ctx_text)
        self.assertIn("receiving-code-review.md", ctx_text)
        self.assertIn("## Team Discussion Context", ctx_text)
        self.assertIn("@architect", ctx_text)
        self.assertIn("请 @后端 与 @前端 对齐 /v1/orders 字段。", ctx_text)


class TestOrchestratorGuardsAndLifecycle(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = SwarmDB(Path(self.tmp.name) / "orch.db")
        self.ctx = _FakePluginContext()
        self.events = []
        self.orch = DevSwarmOrchestrator(
            db=self.db,
            ctx=self.ctx,
            broadcaster=lambda pid, ev, payload: self.events.append((pid, ev, payload)),
            config_loader=lambda: (
                {
                    "default_mode": "collab",
                    "max_concurrent_workers": 6,
                    "max_card_rejections": 2,
                    "max_run_cost_usd": 0.05,
                    "watchdog_timeout_seconds": 180,
                    "block_destructive_commands": True,
                    "default_provider": "nous",
                    "default_model": "deepseek/deepseek-v4.1-flash-1017",
                },
                {},
            ),
        )

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_full_lifecycle_approval_gate_goal_wakeup_and_breakers(self) -> None:
        init_res = json.loads(
            self.orch.tool_init_run(
                {
                    "title": "Auth Migration",
                    "goal": "Migrate auth to JWT",
                    "mode": "collab",
                    "controller_session_key": "ses_ctrl_1",
                    "cards": [
                        {"role": "backend", "title": "JWT Service", "goal": "Implement JWT", "wave": 1, "ownership": ["src/auth.py"]},
                        {"role": "frontend", "title": "Login UI", "goal": "Build login", "wave": 1, "ui_mode": "prototype", "ownership": ["web/login.tsx"]},
                    ],
                }
            )
        )
        self.assertTrue(init_res["ok"])
        run_id = init_res["run"]["id"]
        self.assertEqual(len(self.ctx.posted_cards), 1)
        self.assertEqual(self.ctx.posted_cards[0][0]["directive"]["name"], "dev-swarm-plan")

        lock_res = json.loads(self.orch.tool_lock_contract({"run_id": run_id, "contract_md": "POST /login -> {token}"}))
        self.assertTrue(lock_res["ok"])

        # Hard confirmation gate BEFORE approval
        blocked_dispatch = json.loads(self.orch.tool_dispatch_wave({"run_id": run_id, "wave": 1}))
        self.assertFalse(blocked_dispatch["ok"])
        self.assertEqual(blocked_dispatch["blocked"], "approval_required")

        # Approve and switch to Goal Mode
        app_res = json.loads(self.orch.tool_approve_run({"run_id": run_id, "mode": "goal"}))
        self.assertTrue(app_res["ok"])
        self.assertEqual(app_res["run"]["mode"], "goal")

        # Dispatch Wave 1
        fake_parent = types.SimpleNamespace(enabled_toolsets=["file", "terminal", "web", "browser", "skills"])
        disp = json.loads(self.orch.tool_dispatch_wave({"run_id": run_id, "wave": 1}, parent_agent=fake_parent))
        self.assertTrue(disp["ok"])
        self.assertEqual(len(disp["launched"]), 2)
        self.assertEqual(self.ctx.subagent_lifecycle.requests[0].provider, "nous")
        self.assertEqual(self.ctx.subagent_lifecycle.requests[0].model, "deepseek/deepseek-v4.1-flash-1017")
        self.assertNotIn("skills", self.ctx.subagent_lifecycle.requests[0].allowed_toolsets)

        # Simulate subagent_start + subagent_stop on both workers -> single Goal Mode wakeup!
        for idx, item in enumerate(disp["launched"], start=1):
            csid = f"child_ses_{idx}"
            self.orch.hook_subagent_start(
                child_subagent_id=item["subagent_id"],
                child_session_id=csid,
                parent_session_id="ses_parent_1",
                child_goal=f"[card:{item['card_id']}]",
            )
            self.orch.hook_subagent_stop(
                child_session_id=csid,
                child_status="completed",
                child_summary="Implemented and tests pass.",
            )

        # Exactly ONE wake injection despite 2 cards finishing in Wave 1!
        self.assertEqual(len(self.ctx.injected_messages), 1)
        self.assertIn("devswarm_advance", self.ctx.injected_messages[0][0])
        self.assertEqual(self.ctx.injected_messages[0][2]["session_key"], "ses_ctrl_1")

        # Cost circuit breaker via post_api_request
        self.orch.hook_post_api_request(
            session_id="child_ses_1",
            model="claude-opus",
            usage={"input_tokens": 5000, "output_tokens": 2000, "total_cost_usd": 0.08},
        )
        self.assertEqual(self.db.get_run(run_id)["phase"], "paused")

        # Rejection circuit breaker (max_card_rejections=2)
        c_id = disp["launched"][0]["card_id"]
        r1 = json.loads(self.orch.tool_card_update({"run_id": run_id, "card_id": c_id, "rejection_reason": "Missing 401"}))
        self.assertFalse(r1["circuit_breaker"])
        self.assertEqual(r1["card"]["status"], "contract")
        r2 = json.loads(self.orch.tool_card_update({"run_id": run_id, "card_id": c_id, "rejection_reason": "Still failing"}))
        self.assertTrue(r2["circuit_breaker"])
        self.assertEqual(r2["card"]["status"], "blocked")

    def test_pre_tool_call_blocks_destructive_commands_and_allows_safe_ones(self) -> None:
        run = self.db.create_run(title="Safety", goal="Safe")
        card = self.db.create_card(run_id=run["id"], role="backend", title="DB", goal="DB", status="developing")
        self.db.record_child_mapping(
            subagent_id="sa_danger",
            run_id=run["id"],
            card_id=card["id"],
            child_session_id="ses_danger",
        )

        # Safe command allowed
        self.assertIsNone(self.orch.hook_pre_tool_call(tool_name="terminal", args={"command": "pytest -q"}, session_id="ses_danger"))

        # Destructive commands blocked
        for cmd in (
            "git push origin main --force",
            "rm -rf /",
            "git reset --hard HEAD~3",
            "psql -c 'DROP DATABASE prod;'",
        ):
            ok, reason = is_destructive_command(cmd)
            self.assertTrue(ok, f"Expected destructive detection for: {cmd}")
            self.assertTrue(reason)

        res = self.orch.hook_pre_tool_call(
            tool_name="terminal",
            args={"command": "git push origin main --force"},
            session_id="ses_danger",
        )
        self.assertIsNotNone(res)
        self.assertEqual(res["action"], "block")
        self.assertEqual(self.db.get_card(card["id"])["status"], "blocked")


class TestFastApiAndDesktopPlugin(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = SwarmDB(Path(self.tmp.name) / "api.db")
        self.orch = DevSwarmOrchestrator(
            db=self.db,
            ctx=_FakePluginContext(),
            broadcaster=lambda *a: None,
        )
        PKG._ORCHESTRATOR = self.orch

        spec = importlib.util.spec_from_file_location("dev_swarm_api_test", PLUGIN_ROOT / "dashboard" / "plugin_api.py")
        assert spec is not None and spec.loader is not None
        api_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(api_mod)
        app = FastAPI()
        app.include_router(api_mod.router, prefix="/api/plugins/dev-swarm")
        self.client = TestClient(app)

    def tearDown(self) -> None:
        PKG._ORCHESTRATOR = None
        self.db.close()
        self.tmp.cleanup()

    def test_rest_endpoints_end_to_end(self) -> None:
        self.assertEqual(self.client.get("/api/plugins/dev-swarm/health").json()["plugin"], "dev-swarm")
        roles_resp = self.client.get("/api/plugins/dev-swarm/roles")
        self.assertEqual(roles_resp.status_code, 200)
        self.assertEqual(len(roles_resp.json()["roles"]), 5)

        run = self.db.create_run(title="UI Test", goal="Ship dashboard", controller_session_key="ses_1")
        card = self.db.create_card(run_id=run["id"], role="frontend", title="Board", goal="Render", status="blocked", blocked_reason="Need token")

        self.assertEqual(len(self.client.get("/api/plugins/dev-swarm/runs").json()["runs"]), 1)
        detail = self.client.get(f"/api/plugins/dev-swarm/runs/{run['id']}").json()
        self.assertEqual(detail["cards"][0]["id"], card["id"])

        app_resp = self.client.post(f"/api/plugins/dev-swarm/runs/{run['id']}/approve", json={"mode": "goal"})
        self.assertEqual(app_resp.status_code, 200)
        self.assertTrue(app_resp.json()["run"]["plan_approved"])
        self.assertTrue(app_resp.json()["woke_controller"])

        rep_resp = self.client.post(
            f"/api/plugins/dev-swarm/runs/{run['id']}/cards/{card['id']}/reply",
            json={"reply": "Use VITE_API_URL"},
        )
        self.assertEqual(rep_resp.status_code, 200)
        self.assertEqual(rep_resp.json()["card"]["status"], "contract")
        self.assertEqual(rep_resp.json()["card"]["human_reply"], "Use VITE_API_URL")

        self.assertEqual(self.client.post(f"/api/plugins/dev-swarm/runs/{run['id']}/pause").json()["run"]["phase"], "paused")
        self.assertEqual(self.client.post(f"/api/plugins/dev-swarm/runs/{run['id']}/resume").json()["run"]["phase"], "running")

    def test_desktop_plugin_js_allowlist_and_syntax(self) -> None:
        js_path = PLUGIN_ROOT / "desktop" / "plugin.js"
        src = js_path.read_text(encoding="utf-8")

        # Allowed imports ONLY
        imports = re.findall(r"""from\s+['"]([^'"]+)['"]""", src)
        self.assertEqual(set(imports), {"@hermes/plugin-sdk", "react", "react/jsx-runtime"})
        self.assertNotRegex(src, r"\beval\(|\bnew\s+Function\(|import\.meta|window\.hermesDesktop")

        proc = subprocess.run(["node", "--check", str(js_path)], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_aux_tasks_count(self) -> None:
        self.assertEqual(len(AUXILIARY_TASK_SPECS), 5)

    def test_post_runs_and_merge_retry_endpoints(self) -> None:
        create_resp = self.client.post(
            "/api/plugins/dev-swarm/runs",
            json={
                "title": "New UI Run",
                "goal": "Create run from War Room",
                "mode": "goal",
                "dod_commands": ["pytest -q"],
            },
        )
        self.assertEqual(create_resp.status_code, 200)
        rid = create_resp.json()["run"]["id"]
        self.assertEqual(create_resp.json()["run"]["mode"], "goal")

        mq = self.db.enqueue_merge(rid, "c-1", "hermes-subagent/subagent-abc")
        self.db.update_merge_status(mq["id"], "conflict", "merge conflict")
        retry_resp = self.client.post(f"/api/plugins/dev-swarm/runs/{rid}/merges/{mq['id']}/retry")
        self.assertEqual(retry_resp.status_code, 200)
        self.assertEqual(retry_resp.json()["merge"]["status"], "queued")

    def test_empty_run_approve_guard_and_session_bind(self) -> None:
        create_resp = self.client.post(
            "/api/plugins/dev-swarm/runs",
            json={
                "title": "Empty Run",
                "goal": "Analyze architecture first",
                "mode": "collab",
            },
        )
        self.assertEqual(create_resp.status_code, 200)
        rid = create_resp.json()["run"]["id"]

        bind_resp = self.client.post(
            f"/api/plugins/dev-swarm/runs/{rid}/session",
            json={"controller_session_key": "ses_bound_42"},
        )
        self.assertEqual(bind_resp.status_code, 200)
        self.assertEqual(bind_resp.json()["run"]["controller_session_key"], "ses_bound_42")

        app_resp = self.client.post(f"/api/plugins/dev-swarm/runs/{rid}/approve", json={})
        self.assertEqual(app_resp.status_code, 200)
        payload = app_resp.json()
        self.assertEqual(payload["run"]["mode"], "collab")
        self.assertEqual(payload["card_count"], 0)
        self.assertTrue(payload["woke_controller"])
        wake_text = self.orch.ctx.injected_messages[-1][0]
        self.assertIn("has 0 cards yet", wake_text)
        self.assertIn("devswarm_lock_contract", wake_text)

    def test_multi_run_counts_and_card_crud_endpoints(self) -> None:
        r1 = self.db.create_run(title="Project One", goal="Audit API", mode="audit", controller_session_key="ses_p1")
        r2 = self.db.create_run(title="Project Two", goal="Build UI", mode="collab")
        self.db.create_card(run_id=r2["id"], role="frontend", title="Header", goal="Header UI", status="done")

        # Create parallel cards via POST /runs/{run_id}/cards (with auto_wake=True on r1)
        c1 = self.client.post(
            f"/api/plugins/dev-swarm/runs/{r1['id']}/cards",
            json={
                "title": "Audit Auth",
                "goal": "Check JWT storage",
                "role": "researcher",
                "wave": 1,
                "ownership": ["src/auth.js"],
                "auto_wake": True,
            },
        )
        self.assertEqual(c1.status_code, 200)
        p1 = c1.json()
        self.assertTrue(p1["ok"])
        self.assertEqual(p1["card"]["role"], "researcher")
        self.assertEqual(p1["card"]["status"], "contract")
        self.assertTrue(p1["woke_controller"])
        self.assertIn("devswarm_dispatch_wave", self.orch.ctx.injected_messages[-1][0])

        c2 = self.client.post(
            f"/api/plugins/dev-swarm/runs/{r1['id']}/cards",
            json={"title": "Audit CSS", "role": "researcher", "wave": 1, "auto_wake": False},
        )
        self.assertEqual(c2.status_code, 200)
        cid2 = c2.json()["card"]["id"]

        # GET /runs returns enriched card_counts for all coexisting runs
        runs_resp = self.client.get("/api/plugins/dev-swarm/runs")
        self.assertEqual(runs_resp.status_code, 200)
        by_id = {r["id"]: r for r in runs_resp.json()["runs"]}
        self.assertEqual(by_id[r1["id"]]["card_counts"]["total"], 2)
        self.assertEqual(by_id[r1["id"]]["card_counts"]["done"], 0)
        self.assertEqual(by_id[r2["id"]]["card_counts"]["total"], 1)
        self.assertEqual(by_id[r2["id"]]["card_counts"]["done"], 1)

        # DELETE /runs/{run_id}/cards/{card_id} removes card cleanly
        del_resp = self.client.delete(f"/api/plugins/dev-swarm/runs/{r1['id']}/cards/{cid2}")
        self.assertEqual(del_resp.status_code, 200)
        self.assertEqual(del_resp.json()["deleted"], cid2)
        self.assertIsNone(self.db.get_card(cid2))
        self.assertEqual(len(self.db.list_cards(r1["id"])), 1)

        # DELETE /runs/{run_id} deletes the entire run and all dependent records
        del_run = self.client.delete(f"/api/plugins/dev-swarm/runs/{r1['id']}")
        self.assertEqual(del_run.status_code, 200)
        self.assertEqual(del_run.json()["deleted"], r1["id"])
        self.assertEqual(self.client.get(f"/api/plugins/dev-swarm/runs/{r1['id']}").status_code, 404)
        self.assertEqual(self.db.list_cards(r1["id"]), [])
        remaining_ids = [r["id"] for r in self.client.get("/api/plugins/dev-swarm/runs").json()["runs"]]
        self.assertEqual(remaining_ids, [r2["id"]])

        # POST deletion aliases + batch-delete work identically (for desktop/proxy compatibility)
        r3 = self.db.create_run(title="Beta", goal="G3")
        r4 = self.db.create_run(title="Gamma", goal="G4")
        c3_resp = self.client.post(
            f"/api/plugins/dev-swarm/runs/{r3['id']}/cards",
            json={"title": "Card 3", "goal": "Goal 3", "role": "researcher"},
        )
        self.assertEqual(c3_resp.status_code, 200)
        cid3 = c3_resp.json()["card"]["id"]

        post_del_card = self.client.post(f"/api/plugins/dev-swarm/runs/{r3['id']}/cards/{cid3}/delete")
        self.assertEqual(post_del_card.status_code, 200)
        self.assertEqual(post_del_card.json()["deleted"], cid3)
        self.assertIsNone(self.db.get_card(cid3))

        post_del_run = self.client.post(f"/api/plugins/dev-swarm/runs/{r3['id']}/delete")
        self.assertEqual(post_del_run.status_code, 200)
        self.assertEqual(post_del_run.json()["deleted"], r3["id"])
        self.assertEqual(self.client.get(f"/api/plugins/dev-swarm/runs/{r3['id']}").status_code, 404)

        batch_del = self.client.post(
            "/api/plugins/dev-swarm/runs/batch-delete",
            json={"run_ids": [r2["id"], r4["id"]]},
        )
        self.assertEqual(batch_del.status_code, 200)
        self.assertEqual(batch_del.json()["deleted"], [r2["id"], r4["id"]])
        self.assertEqual(self.client.get("/api/plugins/dev-swarm/runs").json()["runs"], [])


class TestAuditModeAndV04Fixes(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = SwarmDB(Path(self.tmp.name) / "v4.db")
        self.ctx = _FakePluginContext()
        self.orch = DevSwarmOrchestrator(
            db=self.db,
            ctx=self.ctx,
            broadcaster=lambda *a: None,
        )

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_repo_path_extraction_and_readonly_intent(self) -> None:
        extract_repo_path = PKG.core.orchestrator._extract_repo_path
        is_readonly = PKG.core.orchestrator._is_readonly_audit_intent

        sample_file = Path(self.tmp.name) / "main.py"
        sample_file.write_text("print('ok')\n", encoding="utf-8")

        self.assertEqual(
            extract_repo_path(f"我想优化一下项目，先分析 {self.tmp.name}，不要去操作", fallback="C:\\fallback"),
            self.tmp.name,
        )
        self.assertEqual(
            extract_repo_path(f"请检查 {sample_file} 的问题", fallback="C:\\fallback"),
            self.tmp.name,
        )
        self.assertEqual(
            extract_repo_path("请分析 Z:\\definitely_nonexistent_dir_12345 的结构", fallback="C:\\fallback"),
            "C:\\fallback",
        )

        self.assertTrue(is_readonly("我想优化一下项目，先分析 E:\\vscode\\pearl-walle，不要去操作"))
        self.assertTrue(is_readonly("只读审查一下代码安全风险"))
        self.assertFalse(is_readonly("帮我写一个登录模块并用 TDD 实现功能"))
        self.assertFalse(is_readonly("重构代码并修复并提交"))

    def test_slash_auto_audit_and_end_to_end_lightweight_audit_flow(self) -> None:
        out_audit = self.orch.handle_slash_command(
            f"我想优化一下项目，先分析 {self.tmp.name}，不要去操作",
            session_key="ses_audit_1",
        )
        self.assertIn("audit", out_audit)
        run = self.db.list_runs()[0]
        self.assertEqual(run["mode"], "audit")
        self.assertEqual(run["phase"], "running")
        self.assertTrue(run["plan_approved"])
        self.assertEqual(run["repo_path"], self.tmp.name)

        # Normal coding prompt without 'goal' stays in collab mode
        self.orch.handle_slash_command("实现用户登录页面", session_key="ses_collab_1")
        collab_run = self.db.list_runs()[0]
        self.assertEqual(collab_run["mode"], "collab")
        self.assertEqual(collab_run["phase"], "planning")

        # Audit mode: Wave 1 verifier/researcher cards dispatch without contract or approval gate
        # and devswarm_lock_contract can also update repo_path if needed.
        new_repo = Path(self.tmp.name) / "subproj"
        new_repo.mkdir()
        lock_res = json.loads(
            self.orch.tool_lock_contract(
                {
                    "run_id": run["id"],
                    "contract_md": "Read-only architecture & security audit.",
                    "repo_path": str(new_repo),
                    "cards": [
                        {"role": "researcher", "title": "Arch Recon", "goal": "Inspect layout", "wave": 1},
                        {"role": "verifier", "title": "Security Audit", "goal": "Audit secrets", "wave": 1},
                    ],
                }
            )
        )
        self.assertTrue(lock_res["ok"])
        self.assertEqual(lock_res["run"]["repo_path"], str(new_repo))

        disp = json.loads(self.orch.tool_dispatch_wave({"run_id": run["id"], "wave": 1}))
        self.assertTrue(disp["ok"])
        self.assertEqual(len(disp["launched"]), 2)

        for idx, item in enumerate(disp["launched"], start=1):
            csid = f"cs_audit_{idx}"
            self.orch.hook_subagent_start(
                child_subagent_id=item["subagent_id"],
                child_session_id=csid,
                parent_session_id="ses_parent_1",
            )
            self.orch.hook_subagent_stop(
                child_session_id=csid,
                child_status="completed",
                child_summary="Audit report complete. VERDICT: APPROVE",
            )

        # Audit mode MUST NOT enqueue merges and MUST wake controller once wave settles
        self.assertEqual(len(self.db.list_merge_queue(run["id"])), 0)
        self.assertEqual(len(self.ctx.injected_messages), 1)
        self.assertEqual(self.ctx.injected_messages[0][2]["session_key"], "ses_audit_1")

        # Advance completes audit run automatically without needing dod_commands
        adv = json.loads(self.orch.tool_advance({"run_id": run["id"]}))
        self.assertTrue(adv["ok"])
        self.assertEqual(adv["run"]["phase"], "completed")


class TestSameCardVerifierLoopWatchdogAndSlash(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = SwarmDB(Path(self.tmp.name) / "v2.db")
        self.ctx = _FakePluginContext()
        self.orch = DevSwarmOrchestrator(
            db=self.db,
            ctx=self.ctx,
            broadcaster=lambda *a: None,
            config_loader=lambda: (
                {
                    "default_mode": "collab",
                    "max_concurrent_workers": 6,
                    "max_card_rejections": 3,
                    "max_run_cost_usd": 5.0,
                    "watchdog_timeout_seconds": 60,
                    "block_destructive_commands": True,
                    "default_provider": "nous",
                    "default_model": "deepseek/deepseek-v4.1-flash-1017",
                },
                {},
            ),
        )

    def tearDown(self) -> None:
        self.db.close()
        self.tmp.cleanup()

    def test_same_card_verifier_reject_and_approve_loop_with_goal_wakeups(self) -> None:
        init = json.loads(
            self.orch.tool_init_run(
                {
                    "title": "Same Card QA",
                    "goal": "Build UI",
                    "mode": "goal",
                    "controller_session_key": "ses_arch",
                    "cards": [{"role": "frontend", "title": "Button UI", "goal": "Render button", "wave": 1}],
                }
            )
        )
        rid = init["run"]["id"]
        cid = init["cards"][0]["id"]
        self.orch.tool_approve_run({"run_id": rid, "mode": "goal"})

        # 1. Dispatch developer
        disp1 = json.loads(self.orch.tool_dispatch_wave({"run_id": rid, "wave": 1}))
        dev_sa1 = disp1["launched"][0]["subagent_id"]
        self.orch.hook_subagent_start(child_subagent_id=dev_sa1, child_session_id="cs_dev1", parent_session_id="ses_parent_1")
        self.orch.hook_subagent_stop(child_session_id="cs_dev1", child_status="completed", child_summary="UI implemented.")
        self.assertEqual(self.db.get_card(cid)["status"], "review")
        self.assertEqual(len(self.ctx.injected_messages), 1)

        # 2. tool_advance automatically launches verifier on SAME card!
        adv1 = json.loads(self.orch.tool_advance({"run_id": rid}))
        self.assertEqual(len(adv1["launched_verifiers"]), 1)
        ver_sa1 = adv1["launched_verifiers"][0]["subagent_id"]
        self.assertEqual(self.db.get_card(cid)["verifier_subagent_id"], ver_sa1)

        # 3. Verifier REJECTS -> same card returns to 'contract' with stage='rejection', NOT 'done'!
        self.orch.hook_subagent_start(child_subagent_id=ver_sa1, child_session_id="cs_ver1", parent_session_id="ses_parent_1")
        self.orch.hook_subagent_stop(child_session_id="cs_ver1", child_status="completed", child_summary="VERDICT: REJECT: Missing aria-label")
        c_after_rej = self.db.get_card(cid)
        self.assertEqual(c_after_rej["status"], "contract")
        self.assertEqual(c_after_rej["stage"], "rejection")
        self.assertEqual(c_after_rej["rejections"], 1)
        self.assertEqual(c_after_rej["verifier_subagent_id"], "")
        # Post-verification wakeup MUST fire again (2nd wakeup total)!
        self.assertEqual(len(self.ctx.injected_messages), 2)

        # 4. Developer retries -> Verifier approves -> card becomes 'done' AND enqueues into merge_queue!
        adv2 = json.loads(self.orch.tool_advance({"run_id": rid}))
        dev_sa2 = adv2["launched"][0]["subagent_id"]
        # Verify worker context on retry received recent team handoff discussion
        retry_req = self.ctx.subagent_lifecycle.requests[-1]
        retry_ctx = " ".join(str(v) for v in retry_req.__dict__.values())
        self.assertIn("## Team Discussion Context", retry_ctx)
        self.assertIn("Missing aria-label", retry_ctx)

        self.orch.hook_subagent_start(child_subagent_id=dev_sa2, child_session_id="cs_dev2", parent_session_id="ses_parent_1")
        self.orch.hook_subagent_stop(child_session_id="cs_dev2", child_status="completed", child_summary="Added aria-label.")
        adv3 = json.loads(self.orch.tool_advance({"run_id": rid}))
        ver_sa2 = adv3["launched_verifiers"][0]["subagent_id"]
        self.orch.hook_subagent_start(child_subagent_id=ver_sa2, child_session_id="cs_ver2", parent_session_id="ses_parent_1")
        self.orch.hook_subagent_stop(child_session_id="cs_ver2", child_status="completed", child_summary="VERDICT: APPROVE")

        # Verify natural Chinese team handoff discussion was posted to board_messages
        msgs = "\n".join(f"{m['author']}:{m['body']}" for m in self.db.list_messages(rid, limit=50))
        self.assertIn("已认领", msgs)
        self.assertIn("@审查测试", msgs)
        self.assertIn("审查未通过", msgs)

        self.assertEqual(self.db.get_card(cid)["status"], "done")
        merges = self.db.list_merge_queue(rid)
        self.assertEqual(len(merges), 1)
        self.assertEqual(merges[0]["card_id"], cid)

    def test_watchdog_stall_controller_cost_and_slash_commands(self) -> None:
        # /swarm goal command creates run
        out = self.orch.handle_slash_command("goal Rewrite legacy router", session_key="ses_slash_ctrl")
        self.assertIn("Initialized Dev Swarm run", out)
        runs = self.db.list_runs()
        rid = runs[0]["id"]
        self.assertEqual(runs[0]["mode"], "goal")

        # Controller session cost tracking
        self.orch.hook_post_api_request(
            session_id="ses_slash_ctrl",
            model="claude-opus",
            usage={"input_tokens": 1000, "output_tokens": 500, "total_cost_usd": 0.12},
        )
        self.assertAlmostEqual(self.db.get_run(rid)["estimated_cost_usd"], 0.12, places=4)

        # Watchdog flags stalled developing card
        c = self.db.create_card(run_id=rid, role="backend", title="Stalled Card", goal="Loop", status="developing")
        with self.db.tx() as conn:
            conn.execute("UPDATE cards SET last_activity_at = last_activity_at - 300 WHERE id = ?", (c["id"],))
        stalled = self.db.check_stalled_cards(rid, 60, mark_blocked=True)
        self.assertEqual(len(stalled), 1)
        self.assertEqual(self.db.get_card(c["id"])["status"], "blocked")
        self.assertIn("Watchdog timeout", self.db.get_card(c["id"])["blocked_reason"])

        status_text = self.orch.handle_slash_command("status")
        self.assertIn(rid, status_text)


class TestRealGitMergeQueue(unittest.TestCase):
    def test_serial_merge_clean_and_conflict(self) -> None:
        process_merge_item = PKG.core.merge_queue.process_merge_item
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            subprocess.run(["git", "init", "-b", "main"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.name", "test"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "config", "user.email", "test@local"], cwd=repo, check=True, capture_output=True)
            (repo / "app.txt").write_text("base\n", encoding="utf-8")
            subprocess.run(["git", "add", "app.txt"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "init"], cwd=repo, check=True, capture_output=True)

            # Clean feature branch
            subprocess.run(["git", "checkout", "-b", "hermes-subagent/subagent-001"], cwd=repo, check=True, capture_output=True)
            (repo / "feature.txt").write_text("ok\n", encoding="utf-8")
            subprocess.run(["git", "add", "feature.txt"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "feat 1"], cwd=repo, check=True, capture_output=True)

            # Conflicting branch created from initial commit before merge
            subprocess.run(["git", "checkout", "main"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "checkout", "-b", "hermes-subagent/subagent-002"], cwd=repo, check=True, capture_output=True)
            (repo / "app.txt").write_text("branch-2-edit\n", encoding="utf-8")
            subprocess.run(["git", "add", "app.txt"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "edit 2"], cwd=repo, check=True, capture_output=True)

            # Advance main with a conflicting change on app.txt
            subprocess.run(["git", "checkout", "main"], cwd=repo, check=True, capture_output=True)
            (repo / "app.txt").write_text("main-edit\n", encoding="utf-8")
            subprocess.run(["git", "add", "app.txt"], cwd=repo, check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "main edit"], cwd=repo, check=True, capture_output=True)

            # 1. Clean branch rebases + verifies + merges into main
            res_ok = process_merge_item(
                repo_path=str(repo),
                base_branch="main",
                branch="hermes-subagent/subagent-001",
                verify_cmd="git status --short",
            )
            self.assertTrue(res_ok["ok"], res_ok)
            self.assertEqual(res_ok["status"], "merged")
            self.assertTrue((repo / "feature.txt").is_file())

            # 2. Conflicting branch returns 'conflict' and cleanly aborts rebase leaving main intact
            res_conflict = process_merge_item(
                repo_path=str(repo),
                base_branch="main",
                branch="hermes-subagent/subagent-002",
            )
            self.assertFalse(res_conflict["ok"])
            self.assertEqual(res_conflict["status"], "conflict")
            self.assertEqual((repo / "app.txt").read_text(encoding="utf-8"), "main-edit\n")


if __name__ == "__main__":
    unittest.main()
