"""Thread-safe SQLite WAL persistence for dev-swarm.

Inside Hermes, uses the public ``plugins.plugin_storage.plugin_db("dev-swarm")``
helper (which stores data under ``<hermes_home>/plugin-data/dev-swarm/data.db``
with WAL pragmas). In standalone tests or outside a Hermes profile, opens the
provided ``db_path`` (or ``DEV_SWARM_DB_PATH``) with WAL and busy timeout.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Optional

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'collab',
    phase TEXT NOT NULL DEFAULT 'planning',
    repo_path TEXT NOT NULL DEFAULT '',
    base_branch TEXT NOT NULL DEFAULT 'main',
    controller_session_key TEXT NOT NULL DEFAULT '',
    contract_md TEXT NOT NULL DEFAULT '',
    dod_commands_json TEXT NOT NULL DEFAULT '[]',
    plan_approved INTEGER NOT NULL DEFAULT 0,
    current_wave INTEGER NOT NULL DEFAULT 0,
    max_concurrent_workers INTEGER NOT NULL DEFAULT 6,
    max_card_rejections INTEGER NOT NULL DEFAULT 4,
    max_run_cost_usd REAL NOT NULL DEFAULT 5.0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0.0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS waves (
    run_id TEXT NOT NULL,
    wave INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    advance_claimed INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (run_id, wave)
);

CREATE TABLE IF NOT EXISTS cards (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    wave INTEGER NOT NULL DEFAULT 1,
    role TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT 'develop',
    ui_mode TEXT NOT NULL DEFAULT 'app',
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    ownership_json TEXT NOT NULL DEFAULT '[]',
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'contract',
    attempt INTEGER NOT NULL DEFAULT 0,
    rejections INTEGER NOT NULL DEFAULT 0,
    last_rejection_reason TEXT NOT NULL DEFAULT '',
    blocked_reason TEXT NOT NULL DEFAULT '',
    human_reply TEXT NOT NULL DEFAULT '',
    subagent_id TEXT NOT NULL DEFAULT '',
    verifier_subagent_id TEXT NOT NULL DEFAULT '',
    child_session_id TEXT NOT NULL DEFAULT '',
    correlation_id TEXT NOT NULL DEFAULT '',
    worktree_branch TEXT NOT NULL DEFAULT '',
    handle_json TEXT NOT NULL DEFAULT '{}',
    summary TEXT NOT NULL DEFAULT '',
    last_activity_at REAL NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS board_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    card_id TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'progress',
    body TEXT NOT NULL,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS child_mappings (
    subagent_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    worker_role TEXT NOT NULL DEFAULT 'developer',
    child_session_id TEXT NOT NULL DEFAULT '',
    parent_session_id TEXT NOT NULL DEFAULT '',
    correlation_id TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS cost_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    card_id TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0.0,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS merge_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    branch TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    detail TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cards_run_wave ON cards(run_id, wave, status);
CREATE INDEX IF NOT EXISTS idx_msgs_run ON board_messages(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_map_child_session ON child_mappings(child_session_id);
CREATE INDEX IF NOT EXISTS idx_map_corr ON child_mappings(correlation_id);
"""


def _open_connection(db_path: Optional[str | Path] = None) -> sqlite3.Connection:
    explicit = db_path or os.environ.get("DEV_SWARM_DB_PATH")
    if not explicit:
        try:
            from plugins.plugin_storage import plugin_db

            conn = plugin_db("dev-swarm", "data.db")
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA busy_timeout=5000")
            return conn
        except Exception:
            pass

    target = Path(explicit) if explicit else (Path.home() / ".hermes" / "plugin-data" / "dev-swarm" / "data.db")
    target.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(target), check_same_thread=False, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


class SwarmDB:
    """Thread-safe SQLite DAL for dev-swarm runs, waves, cards, messages, and costs."""

    def __init__(self, db_path: Optional[str | Path] = None) -> None:
        self._explicit_path = Path(db_path) if db_path else None
        self._lock = threading.RLock()
        self._conn: Optional[sqlite3.Connection] = None
        self._initialized = False

    def _get_conn(self) -> sqlite3.Connection:
        with self._lock:
            if self._conn is None:
                self._conn = _open_connection(self._explicit_path)
            if not self._initialized:
                self._conn.executescript(_SCHEMA_SQL)
                self._migrate_columns(self._conn)
                self._conn.commit()
                self._initialized = True
            return self._conn

    @staticmethod
    def _migrate_columns(conn: sqlite3.Connection) -> None:
        card_cols = {r[1] for r in conn.execute("PRAGMA table_info(cards)").fetchall()}
        if "verifier_subagent_id" not in card_cols:
            conn.execute("ALTER TABLE cards ADD COLUMN verifier_subagent_id TEXT NOT NULL DEFAULT ''")
        map_cols = {r[1] for r in conn.execute("PRAGMA table_info(child_mappings)").fetchall()}
        if "worker_role" not in map_cols:
            conn.execute("ALTER TABLE child_mappings ADD COLUMN worker_role TEXT NOT NULL DEFAULT 'developer'")

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = self._get_conn()
            try:
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None
                self._initialized = False

    @staticmethod
    def _row_to_dict(row: Optional[sqlite3.Row]) -> Optional[dict[str, Any]]:
        if row is None:
            return None
        return dict(row)

    @staticmethod
    def _hydrate_card(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        d = dict(row)
        d["ownership"] = _safe_json_loads(d.pop("ownership_json", "[]"), [])
        d["depends_on"] = _safe_json_loads(d.pop("depends_on_json", "[]"), [])
        d["handle"] = _safe_json_loads(d.pop("handle_json", "{}"), {})
        return d

    @staticmethod
    def _hydrate_run(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
        d = dict(row)
        d["dod_commands"] = _safe_json_loads(d.pop("dod_commands_json", "[]"), [])
        d["plan_approved"] = bool(d.get("plan_approved", 0))
        return d

    # ── Runs & Waves ──────────────────────────────────────────────────────

    def create_run(
        self,
        *,
        title: str,
        goal: str,
        mode: str = "collab",
        repo_path: str = "",
        base_branch: str = "main",
        controller_session_key: str = "",
        dod_commands: Optional[list[str]] = None,
        max_concurrent_workers: int = 6,
        max_card_rejections: int = 4,
        max_run_cost_usd: float = 5.0,
        run_id: Optional[str] = None,
    ) -> dict[str, Any]:
        now = time.time()
        rid = run_id or f"run-{uuid.uuid4().hex[:8]}"
        raw_mode = str(mode or "collab").strip().lower()
        clean_mode = raw_mode if raw_mode in ("audit", "collab", "goal") else "collab"
        init_phase = "running" if clean_mode == "audit" else "planning"
        init_approved = 1 if clean_mode == "audit" else 0
        with self.tx() as conn:
            conn.execute(
                """
                INSERT INTO runs (
                    id, title, goal, mode, phase, repo_path, base_branch,
                    controller_session_key, dod_commands_json, plan_approved,
                    current_wave, max_concurrent_workers, max_card_rejections,
                    max_run_cost_usd, estimated_cost_usd, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0.0, ?, ?)
                """,
                (
                    rid,
                    title,
                    goal,
                    clean_mode,
                    init_phase,
                    repo_path,
                    base_branch,
                    controller_session_key,
                    json.dumps(dod_commands or []),
                    init_approved,
                    min(8, max(1, int(max_concurrent_workers))),
                    max(1, int(max_card_rejections)),
                    max(0.01, float(max_run_cost_usd)),
                    now,
                    now,
                ),
            )
            row = conn.execute("SELECT * FROM runs WHERE id = ?", (rid,)).fetchone()
        return self._hydrate_run(row)

    def get_run(self, run_id: str) -> Optional[dict[str, Any]]:
        with self._lock:
            row = self._get_conn().execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return self._hydrate_run(row) if row else None

    def list_runs(self, limit: int = 30) -> list[dict[str, Any]]:
        with self._lock:
            rows = (
                self._get_conn()
                .execute("SELECT * FROM runs ORDER BY updated_at DESC LIMIT ?", (limit,))
                .fetchall()
            )
        return [self._hydrate_run(r) for r in rows]

    def list_runs_with_counts(self, limit: int = 30) -> list[dict[str, Any]]:
        runs = self.list_runs(limit=limit)
        if not runs:
            return []
        ids = [r["id"] for r in runs]
        placeholders = ",".join("?" for _ in ids)
        counts_by_run: dict[str, dict[str, int]] = {
            rid: {"total": 0, "active": 0, "done": 0, "blocked": 0} for rid in ids
        }
        with self._lock:
            rows = (
                self._get_conn()
                .execute(
                    f"SELECT run_id, status, COUNT(*) AS cnt FROM cards WHERE run_id IN ({placeholders}) GROUP BY run_id, status",
                    ids,
                )
                .fetchall()
            )
        for r in rows:
            bucket = counts_by_run.get(r["run_id"])
            if bucket is None:
                continue
            n = int(r["cnt"] or 0)
            st = str(r["status"] or "")
            bucket["total"] += n
            if st in ("developing", "review"):
                bucket["active"] += n
            elif st == "done":
                bucket["done"] += n
            elif st in ("blocked", "interrupted"):
                bucket["blocked"] += n
        return [{**run, "card_counts": counts_by_run.get(run["id"], {"total": 0, "active": 0, "done": 0, "blocked": 0})} for run in runs]

    def update_run(self, run_id: str, **fields: Any) -> Optional[dict[str, Any]]:
        if not fields:
            return self.get_run(run_id)
        mapped: dict[str, Any] = {}
        for k, v in fields.items():
            if k == "dod_commands":
                mapped["dod_commands_json"] = json.dumps(v or [])
            elif k == "plan_approved":
                mapped["plan_approved"] = 1 if v else 0
            else:
                mapped[k] = v
        mapped["updated_at"] = time.time()
        cols = ", ".join(f"{k} = ?" for k in mapped)
        vals = list(mapped.values()) + [run_id]
        with self.tx() as conn:
            conn.execute(f"UPDATE runs SET {cols} WHERE id = ?", vals)
            row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return self._hydrate_run(row) if row else None

    def delete_run(self, run_id: str) -> bool:
        with self.tx() as conn:
            conn.execute("DELETE FROM child_mappings WHERE run_id = ?", (run_id,))
            conn.execute("DELETE FROM merge_queue WHERE run_id = ?", (run_id,))
            conn.execute("DELETE FROM cost_ledger WHERE run_id = ?", (run_id,))
            conn.execute("DELETE FROM board_messages WHERE run_id = ?", (run_id,))
            conn.execute("DELETE FROM cards WHERE run_id = ?", (run_id,))
            conn.execute("DELETE FROM waves WHERE run_id = ?", (run_id,))
            cur = conn.execute("DELETE FROM runs WHERE id = ?", (run_id,))
            return cur.rowcount > 0

    def ensure_wave(self, run_id: str, wave: int, status: str = "running", reset_claim: bool = False) -> None:
        now = time.time()
        with self.tx() as conn:
            if reset_claim:
                conn.execute(
                    """
                    INSERT INTO waves (run_id, wave, status, advance_claimed, created_at, updated_at)
                    VALUES (?, ?, ?, 0, ?, ?)
                    ON CONFLICT(run_id, wave) DO UPDATE SET
                        status = excluded.status,
                        advance_claimed = 0,
                        updated_at = excluded.updated_at
                    """,
                    (run_id, int(wave), status, now, now),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO waves (run_id, wave, status, advance_claimed, created_at, updated_at)
                    VALUES (?, ?, ?, 0, ?, ?)
                    ON CONFLICT(run_id, wave) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at
                    """,
                    (run_id, int(wave), status, now, now),
                )

    def try_claim_wave_advance(self, run_id: str, wave: int) -> bool:
        """Atomic CAS ensuring only ONE completion signal wakes the controller per wave."""
        now = time.time()
        with self._lock:
            conn = self._get_conn()
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    """
                    INSERT OR IGNORE INTO waves (run_id, wave, status, advance_claimed, created_at, updated_at)
                    VALUES (?, ?, 'running', 0, ?, ?)
                    """,
                    (run_id, int(wave), now, now),
                )
                cur = conn.execute(
                    """
                    UPDATE waves
                    SET advance_claimed = 1, status = 'completed', updated_at = ?
                    WHERE run_id = ? AND wave = ? AND advance_claimed = 0
                    """,
                    (now, run_id, int(wave)),
                )
                conn.commit()
                return cur.rowcount == 1
            except Exception:
                conn.rollback()
                raise

    # ── Cards ─────────────────────────────────────────────────────────────

    def create_card(
        self,
        *,
        run_id: str,
        role: str,
        title: str,
        goal: str,
        wave: int = 1,
        stage: str = "develop",
        ui_mode: str = "app",
        ownership: Optional[list[str]] = None,
        depends_on: Optional[list[str]] = None,
        status: str = "contract",
        blocked_reason: str = "",
        card_id: Optional[str] = None,
    ) -> dict[str, Any]:
        now = time.time()
        cid = card_id or f"card-{uuid.uuid4().hex[:6]}"
        with self.tx() as conn:
            conn.execute(
                """
                INSERT INTO cards (
                    id, run_id, wave, role, stage, ui_mode, title, goal,
                    ownership_json, depends_on_json, status, blocked_reason,
                    last_activity_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    cid,
                    run_id,
                    int(wave),
                    role,
                    stage,
                    ui_mode,
                    title,
                    goal,
                    json.dumps(ownership or []),
                    json.dumps(depends_on or []),
                    status,
                    blocked_reason,
                    now,
                    now,
                    now,
                ),
            )
            row = conn.execute("SELECT * FROM cards WHERE id = ?", (cid,)).fetchone()
        return self._hydrate_card(row)

    def get_card(self, card_id: str) -> Optional[dict[str, Any]]:
        with self._lock:
            row = self._get_conn().execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
        return self._hydrate_card(row) if row else None

    def delete_card(self, card_id: str) -> bool:
        with self.tx() as conn:
            conn.execute("DELETE FROM child_mappings WHERE card_id = ?", (card_id,))
            conn.execute("DELETE FROM merge_queue WHERE card_id = ?", (card_id,))
            cur = conn.execute("DELETE FROM cards WHERE id = ?", (card_id,))
            return cur.rowcount > 0

    def list_cards(self, run_id: str, wave: Optional[int] = None) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn()
            if wave is None:
                rows = conn.execute(
                    "SELECT * FROM cards WHERE run_id = ? ORDER BY wave ASC, created_at ASC",
                    (run_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM cards WHERE run_id = ? AND wave = ? ORDER BY created_at ASC",
                    (run_id, int(wave)),
                ).fetchall()
        return [self._hydrate_card(r) for r in rows]

    def update_card(self, card_id: str, **fields: Any) -> Optional[dict[str, Any]]:
        if not fields:
            return self.get_card(card_id)
        mapped: dict[str, Any] = {}
        for k, v in fields.items():
            if k == "ownership":
                mapped["ownership_json"] = json.dumps(v or [])
            elif k == "depends_on":
                mapped["depends_on_json"] = json.dumps(v or [])
            elif k == "handle":
                mapped["handle_json"] = json.dumps(v or {})
            else:
                mapped[k] = v
        now = time.time()
        mapped.setdefault("last_activity_at", now)
        mapped["updated_at"] = now
        cols = ", ".join(f"{k} = ?" for k in mapped)
        vals = list(mapped.values()) + [card_id]
        with self.tx() as conn:
            conn.execute(f"UPDATE cards SET {cols} WHERE id = ?", vals)
            row = conn.execute("SELECT * FROM cards WHERE id = ?", (card_id,)).fetchone()
        return self._hydrate_card(row) if row else None

    def is_wave_terminal(self, run_id: str, wave: int) -> bool:
        """True when no subagent (developer or verifier) is currently in-flight for *wave*."""
        cards = self.list_cards(run_id, wave=wave)
        if not cards:
            return False
        for c in cards:
            if c["status"] == "developing":
                return False
            if c["status"] == "review" and str(c.get("verifier_subagent_id") or "").strip():
                return False
        return True

    def find_active_run_by_controller(self, session_id: str) -> Optional[dict[str, Any]]:
        if not session_id:
            return None
        with self._lock:
            row = (
                self._get_conn()
                .execute(
                    """
                    SELECT * FROM runs
                    WHERE controller_session_key = ?
                      AND phase IN ('planning', 'contract_locked', 'running', 'verifying')
                    ORDER BY updated_at DESC LIMIT 1
                    """,
                    (session_id,),
                )
                .fetchone()
            )
        return self._hydrate_run(row) if row else None

    def check_stalled_cards(
        self,
        run_id: str,
        timeout_seconds: int,
        *,
        now: Optional[float] = None,
        mark_blocked: bool = True,
    ) -> list[dict[str, Any]]:
        """Detect cards stuck past *timeout_seconds* without activity."""
        if timeout_seconds <= 0:
            return []
        current = float(now if now is not None else time.time())
        stalled: list[dict[str, Any]] = []
        for card in self.list_cards(run_id):
            is_active_dev = card["status"] == "developing"
            is_active_ver = card["status"] == "review" and bool(str(card.get("verifier_subagent_id") or "").strip())
            if not (is_active_dev or is_active_ver):
                continue
            age = current - float(card.get("last_activity_at") or current)
            if age > float(timeout_seconds):
                if mark_blocked:
                    reason = f"Watchdog timeout: no activity for {int(age)}s (limit {int(timeout_seconds)}s)."
                    updated = self.update_card(
                        card["id"],
                        status="blocked",
                        blocked_reason=reason,
                        verifier_subagent_id="",
                    )
                    self.post_message(
                        run_id=run_id,
                        card_id=card["id"],
                        author="monitor",
                        kind="blocker",
                        body=reason,
                    )
                    stalled.append(updated or card)
                else:
                    stalled.append(card)
        return stalled

    # ── Board Messages ────────────────────────────────────────────────────

    def post_message(
        self,
        *,
        run_id: str,
        author: str,
        kind: str,
        body: str,
        card_id: str = "",
    ) -> dict[str, Any]:
        now = time.time()
        with self.tx() as conn:
            cur = conn.execute(
                """
                INSERT INTO board_messages (run_id, card_id, author, kind, body, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (run_id, card_id, author, kind, body, now),
            )
            row = conn.execute("SELECT * FROM board_messages WHERE seq = ?", (cur.lastrowid,)).fetchone()
        return dict(row)

    def list_messages(self, run_id: str, since_seq: int = 0, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = (
                self._get_conn()
                .execute(
                    "SELECT * FROM board_messages WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
                    (run_id, int(since_seq), int(limit)),
                )
                .fetchall()
            )
        return [dict(r) for r in rows]

    # ── Child Mapping & Costs ─────────────────────────────────────────────

    def record_child_mapping(
        self,
        *,
        subagent_id: str,
        run_id: str,
        card_id: str,
        worker_role: str = "developer",
        child_session_id: str = "",
        parent_session_id: str = "",
        correlation_id: str = "",
    ) -> None:
        now = time.time()
        with self.tx() as conn:
            conn.execute(
                """
                INSERT INTO child_mappings (
                    subagent_id, run_id, card_id, worker_role, child_session_id,
                    parent_session_id, correlation_id, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(subagent_id) DO UPDATE SET
                    worker_role = COALESCE(NULLIF(excluded.worker_role, ''), child_mappings.worker_role),
                    child_session_id = CASE WHEN excluded.child_session_id != '' THEN excluded.child_session_id ELSE child_mappings.child_session_id END,
                    parent_session_id = CASE WHEN excluded.parent_session_id != '' THEN excluded.parent_session_id ELSE child_mappings.parent_session_id END,
                    correlation_id = CASE WHEN excluded.correlation_id != '' THEN excluded.correlation_id ELSE child_mappings.correlation_id END
                """,
                (subagent_id, run_id, card_id, worker_role, child_session_id, parent_session_id, correlation_id, now),
            )

    def find_mapping_by_child_session(self, child_session_id: str) -> Optional[dict[str, Any]]:
        if not child_session_id:
            return None
        with self._lock:
            row = (
                self._get_conn()
                .execute("SELECT * FROM child_mappings WHERE child_session_id = ? ORDER BY created_at DESC LIMIT 1", (child_session_id,))
                .fetchone()
            )
        return dict(row) if row else None

    def find_mapping_by_subagent(self, subagent_id: str) -> Optional[dict[str, Any]]:
        if not subagent_id:
            return None
        with self._lock:
            row = (
                self._get_conn()
                .execute("SELECT * FROM child_mappings WHERE subagent_id = ?", (subagent_id,))
                .fetchone()
            )
        return dict(row) if row else None

    def find_card_by_subagent_or_goal(self, subagent_id: str = "", child_goal: str = "") -> Optional[dict[str, Any]]:
        with self._lock:
            conn = self._get_conn()
            if subagent_id:
                row = conn.execute(
                    "SELECT * FROM cards WHERE subagent_id = ? OR verifier_subagent_id = ? LIMIT 1",
                    (subagent_id, subagent_id),
                ).fetchone()
                if row:
                    return self._hydrate_card(row)
            if child_goal:
                # Workers launched by devswarm include `[card:<id>]` tag in goal for reliable correlation
                rows = conn.execute(
                    "SELECT * FROM cards WHERE status IN ('contract', 'developing', 'review') ORDER BY updated_at DESC LIMIT 50"
                ).fetchall()
                for r in rows:
                    if f"[card:{r['id']}]" in child_goal or r["goal"] == child_goal:
                        return self._hydrate_card(r)
        return None

    def add_cost_entry(
        self,
        *,
        run_id: str,
        card_id: str,
        session_id: str,
        model: str,
        input_tokens: int,
        output_tokens: int,
        cost_usd: float,
    ) -> float:
        now = time.time()
        with self.tx() as conn:
            conn.execute(
                """
                INSERT INTO cost_ledger (run_id, card_id, session_id, model, input_tokens, output_tokens, cost_usd, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (run_id, card_id, session_id, model, int(input_tokens), int(output_tokens), float(cost_usd), now),
            )
            conn.execute(
                "UPDATE runs SET estimated_cost_usd = estimated_cost_usd + ?, updated_at = ? WHERE id = ?",
                (float(cost_usd), now, run_id),
            )
            row = conn.execute("SELECT estimated_cost_usd FROM runs WHERE id = ?", (run_id,)).fetchone()
        return float(row["estimated_cost_usd"]) if row else float(cost_usd)

    def enqueue_merge(self, run_id: str, card_id: str, branch: str) -> dict[str, Any]:
        now = time.time()
        with self.tx() as conn:
            cur = conn.execute(
                """
                INSERT INTO merge_queue (run_id, card_id, branch, status, detail, created_at, updated_at)
                VALUES (?, ?, ?, 'queued', '', ?, ?)
                """,
                (run_id, card_id, branch, now, now),
            )
            row = conn.execute("SELECT * FROM merge_queue WHERE id = ?", (cur.lastrowid,)).fetchone()
        return dict(row)

    def update_merge_status(self, merge_id: int, status: str, detail: str = "") -> None:
        now = time.time()
        with self.tx() as conn:
            conn.execute(
                "UPDATE merge_queue SET status = ?, detail = ?, updated_at = ? WHERE id = ?",
                (status, detail, now, int(merge_id)),
            )

    def retry_merge(self, merge_id: int) -> Optional[dict[str, Any]]:
        now = time.time()
        with self.tx() as conn:
            conn.execute(
                "UPDATE merge_queue SET status = 'queued', detail = '', updated_at = ? WHERE id = ?",
                (now, int(merge_id)),
            )
            row = conn.execute("SELECT * FROM merge_queue WHERE id = ?", (int(merge_id),)).fetchone()
        return dict(row) if row else None

    def list_merge_queue(self, run_id: str) -> list[dict[str, Any]]:
        with self._lock:
            rows = (
                self._get_conn()
                .execute("SELECT * FROM merge_queue WHERE run_id = ? ORDER BY id ASC", (run_id,))
                .fetchall()
            )
        return [dict(r) for r in rows]

    def reconcile_interrupted_on_startup(self) -> int:
        """Mark stale in-flight cards from prior dead process runs as ``interrupted``."""
        now = time.time()
        with self.tx() as conn:
            stale = conn.execute(
                "SELECT id, run_id, title FROM cards WHERE status IN ('developing', 'review')"
            ).fetchall()
            if not stale:
                return 0
            conn.execute(
                "UPDATE cards SET status = 'interrupted', verifier_subagent_id = '', updated_at = ? WHERE status IN ('developing', 'review')",
                (now,),
            )
            affected_runs = {r["run_id"] for r in stale}
            for rid in affected_runs:
                conn.execute(
                    "UPDATE runs SET phase = CASE WHEN phase IN ('running', 'verifying') THEN 'paused' ELSE phase END, updated_at = ? WHERE id = ?",
                    (now, rid),
                )
                conn.execute(
                    """
                    INSERT INTO board_messages (run_id, card_id, author, kind, body, created_at)
                    VALUES (?, '', 'monitor', 'system', ?, ?)
                    """,
                    (
                        rid,
                        "检测到宿主进程已重启，未完成的进行中卡片已标记为中断（interrupted），可点击【继续恢复】从断点继续。",
                        now,
                    ),
                )
        return len(stale)


def _safe_json_loads(raw: Any, default: Any) -> Any:
    if isinstance(raw, (list, dict)):
        return raw
    try:
        return json.loads(raw) if raw else default
    except Exception:
        return default
