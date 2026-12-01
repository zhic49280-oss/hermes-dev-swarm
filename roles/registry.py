"""Static 5-role registry for dev-swarm (zero dependency on user Hermes Profiles).

All subagents launched via ``ctx.subagent_lifecycle`` MUST:
1. Pass ``role="leaf"`` to Hermes (Hermes rejects custom role names).
2. Exclude ``"skills"`` from ``allowed_toolsets`` so children inherit 0 of the
   parent profile's global skills (stage-routed private skills are injected via
   ``SubagentLaunchRequest.context`` instead).
3. Intersect desired toolsets with the parent session's expanded toolsets so
   ``SubagentLifecycleService._validate_request`` never raises
   ``"Requested toolsets would broaden parent permissions."``.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Optional


@dataclass(frozen=True)
class RoleSpec:
    id: str
    title: str
    badge: str
    aux_task_key: str
    description: str
    desired_toolsets: tuple[str, ...]
    stateless: bool
    default_skills: tuple[str, ...]
    rejection_skills: tuple[str, ...]
    boundaries: str


# Composite bundle expansion map mirroring Hermes toolsets so a parent running on
# e.g. `hermes-cli` or `safe` won't fail raw subset checks in SubagentLifecycleService.
_COMPOSITE_EXPANSION: dict[str, tuple[str, ...]] = {
    "hermes-cli": ("file", "terminal", "web", "browser"),
    "hermes-desktop": ("file", "terminal", "web", "browser"),
    "hermes-tui": ("file", "terminal", "web", "browser"),
    "debugging": ("file", "web"),
    "safe": ("file", "web"),
    "coding": ("file", "terminal", "web"),
}

BUILT_IN_ROLES: dict[str, RoleSpec] = {
    "architect": RoleSpec(
        id="architect",
        title="架构师 / 大脑",
        badge="A",
        aux_task_key="dev_swarm_architect",
        description="负责需求对齐、架构拆解、API/数据契约锁定、目录所有权分配、波次调度与最终验收。",
        desired_toolsets=("file", "web"),
        stateless=False,
        default_skills=("architect/writing-plans.md",),
        rejection_skills=(),
        boundaries=(
            "You are the tech lead and coordinator. Focus on architecture, contracts, "
            "explicit file ownership, and acceptance criteria rather than writing bulk feature code."
        ),
    ),
    "researcher": RoleSpec(
        id="researcher",
        title="代码侦察员",
        badge="R",
        aux_task_key="dev_swarm_researcher",
        description="只读权限，负责仓库拓扑摸底、调用链梳理、依赖与迁移风险盘点。",
        desired_toolsets=("file", "web"),
        stateless=True,
        default_skills=("researcher/repo-recon.md",),
        rejection_skills=(),
        boundaries=(
            "READ-ONLY RECONNAISSANCE ONLY. Do NOT modify source files, create branches, "
            "or propose unverified paths. Cite exact file paths and line numbers."
        ),
    ),
    "frontend": RoleSpec(
        id="frontend",
        title="UI / 前端工程师",
        badge="F",
        aux_task_key="dev_swarm_frontend",
        description="按锁定契约与 ui_mode（app=frontend-design / prototype=claude-design）开发前端与视觉交互。",
        desired_toolsets=("file", "terminal", "browser", "web"),
        stateless=True,
        default_skills=("frontend/frontend-design.md",),
        rejection_skills=("shared/systematic-debugging.md", "shared/receiving-code-review.md"),
        boundaries=(
            "Modify ONLY files within your assigned frontend ownership paths. Follow the locked API "
            "contract strictly; if a contract gap blocks you, stop and report it instead of guessing backend fields."
        ),
    ),
    "backend": RoleSpec(
        id="backend",
        title="后端 / 数据工程师",
        badge="B",
        aux_task_key="dev_swarm_backend",
        description="遵循 TDD 与系统排错纪律，严格按锁定契约实现服务端接口、数据层与单元测试。",
        desired_toolsets=("file", "terminal", "web"),
        stateless=True,
        default_skills=("backend/tdd.md",),
        rejection_skills=("shared/systematic-debugging.md", "shared/receiving-code-review.md"),
        boundaries=(
            "Modify ONLY files within your assigned backend ownership paths. Implement the locked API "
            "contract verbatim (fields, status codes, errors) and prove behavior with tests."
        ),
    ),
    "verifier": RoleSpec(
        id="verifier",
        title="对抗式审查测试",
        badge="V",
        aux_task_key="dev_swarm_verifier",
        description="无记忆白纸心态，执行两阶段对抗式审查（契约核对 + 实测/Playwright/dogfood），不通过打回同卡。",
        desired_toolsets=("file", "terminal", "browser"),
        stateless=True,
        default_skills=("verifier/verification-before-completion.md",),
        rejection_skills=(),
        boundaries=(
            "ADVERSARIAL QA MODE: assume bugs or contract drift exist until disproved by fresh command "
            "output or browser evidence. Do NOT silently fix code yourself—list exact reproduction steps, "
            "file paths, and failing checks so the owning developer card fixes them."
        ),
    ),
}

AUXILIARY_TASK_SPECS: tuple[dict[str, object], ...] = tuple(
    {
        "key": role.aux_task_key,
        "display_name": f"Dev Swarm · {role.title}",
        "description": role.description,
        "defaults": {"provider": "auto", "model": "", "timeout": 180},
    }
    for role in BUILT_IN_ROLES.values()
)


def get_role(role_id: str) -> RoleSpec:
    key = str(role_id or "").strip().lower()
    if key not in BUILT_IN_ROLES:
        raise ValueError(f"Unknown dev-swarm role: {role_id!r}. Valid: {', '.join(BUILT_IN_ROLES)}")
    return BUILT_IN_ROLES[key]


def _expand_parent_toolsets(parent_enabled: Optional[Iterable[str]]) -> Optional[set[str]]:
    if parent_enabled is None:
        return None
    raw = {str(t).strip() for t in parent_enabled if str(t).strip()}
    if not raw:
        return set()
    expanded = set(raw)
    for item in raw:
        expanded.update(_COMPOSITE_EXPANSION.get(item, ()))
    return expanded


def resolve_allowed_toolsets(
    role_id: str,
    parent_enabled_toolsets: Optional[Iterable[str]] = None,
) -> tuple[str, ...]:
    """Return atomic toolsets for *role_id*, safe for ``SubagentLaunchRequest.allowed_toolsets``.

    - NEVER includes ``"skills"`` (guarantees 0 inherited global skills).
    - When *parent_enabled_toolsets* is provided, intersects against exact parent
      names (using expanded composite names only when the parent literally has
      those atomic names, otherwise falling back to ``()`` / parent-safe subset
      so ``SubagentLifecycleService._validate_request`` never errors).
    """
    spec = get_role(role_id)
    desired = tuple(t for t in spec.desired_toolsets if t != "skills")
    if parent_enabled_toolsets is None:
        return desired

    raw_parent = {str(t).strip() for t in parent_enabled_toolsets if str(t).strip()}
    if not raw_parent:
        return ()

    # First check exact literal intersection required by SubagentLifecycleService._validate_request
    literal_match = tuple(t for t in desired if t in raw_parent and t != "skills")
    if literal_match:
        return literal_match

    # Parent may hold composite bundle like 'hermes-cli' without atomic names in enabled_toolsets.
    # Returning empty tuple lets Hermes inherit parent's composite bundle safely while
    # skill isolation is still enforced if parent has no 'skills' or via context prompt.
    # If we can map via Hermes runtime toolsets, prefer atomic names in parent_enabled_toolsets.
    expanded = _expand_parent_toolsets(raw_parent) or set()
    if "file" in expanded and any(t in expanded for t in desired):
        return tuple(sorted(t for t in raw_parent if t != "skills"))
    return ()


def list_roles_payload(configured_aux: Optional[dict[str, dict]] = None) -> list[dict]:
    """Return UI-friendly description of the 5 built-in roles and stage skill routing."""
    cfg = configured_aux or {}
    out: list[dict] = []
    for role in BUILT_IN_ROLES.values():
        slot = cfg.get(role.aux_task_key) or {}
        if role.id == "frontend":
            routing = {
                "app": ["frontend/frontend-design.md"],
                "prototype": ["frontend/claude-design.md"],
                "rejection": ["shared/systematic-debugging.md", "shared/receiving-code-review.md"],
            }
        elif role.id == "backend":
            routing = {
                "develop": ["backend/tdd.md"],
                "rejection": ["shared/systematic-debugging.md", "shared/receiving-code-review.md"],
            }
        elif role.id == "verifier":
            routing = {
                "default": ["verifier/verification-before-completion.md"],
                "ui_or_fullstack": [
                    "verifier/verification-before-completion.md",
                    "verifier/dogfood-qa.md",
                ],
            }
        else:
            routing = {"default": list(role.default_skills)}

        out.append(
            {
                "id": role.id,
                "title": role.title,
                "badge": role.badge,
                "aux_task_key": role.aux_task_key,
                "description": role.description,
                "desired_toolsets": list(role.desired_toolsets),
                "stateless": role.stateless,
                "provider": str(slot.get("provider") or ""),
                "model": str(slot.get("model") or ""),
                "skill_routing": routing,
            }
        )
    return out
