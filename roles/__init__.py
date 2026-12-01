"""Built-in role definitions and safe toolset intersection helpers."""

from .registry import (
    AUXILIARY_TASK_SPECS,
    BUILT_IN_ROLES,
    RoleSpec,
    get_role,
    list_roles_payload,
    resolve_allowed_toolsets,
)

__all__ = [
    "AUXILIARY_TASK_SPECS",
    "BUILT_IN_ROLES",
    "RoleSpec",
    "get_role",
    "list_roles_payload",
    "resolve_allowed_toolsets",
]
