# Dev Swarm — Hermes Desktop 研发多智能体插件

面向严肃软件开发（功能研发、架构重写、代码迁移）的独立 Hermes Desktop 插件。零外部档案（Profiles）依赖，原生嵌入 Hermes Desktop 右侧停靠战情室与左侧原生对话流，内置 5 个专注角色、按阶段精准加载私有开源技能，支持**协作模式**与无人值守**目标模式（Goal Mode）**。

---

## 核心特性

1. **左对话 · 右战情室（原生 Hermes Desktop 体验）**
   - 左侧继续使用 Hermes 原生对话作为**架构师 / 主控大脑**入口，并在对话流内直接渲染交互式《方案确认卡》（`post_card` + `TRANSCRIPT_DIRECTIVE_AREA`）。
   - 右侧停靠原生战情室 Pane（`62%`）：
     - **5 列活看板**：`待契约 / 就绪` → `开发中` → `审查测试`（同卡流转与打回，不拆散复审卡）→ `受阻 / 中断` → `已完成`。
     - 结合 Gateway `subagent.list` / `subagent.tail` / `subagent.steer` / `subagent.interrupt` RPC，实时显示运行中的工具、日志轨迹与插话纠偏。
     - **本地 + Hermes Cloud 双兼容同步**：通过 `ctx.onEvent('plugin.dev-swarm.updated')` 事件广播 + 4s React Query 轮询兜底，在本地网关与 Hermes Cloud（OAuth Remote）下都能稳定刷新。
2. **零档案依赖 · 5 角色与 0 全局技能继承**
   - 内置 5 个角色：`[A] architect`、`[R] researcher`、`[F] frontend`、`[B] backend`、`[V] verifier`。
   - 子代理通过 `ctx.subagent_lifecycle` 排除 `"skills"` 工具集，彻底隔离默认档案的全局技能包袱；改由 `core/skill_loader.py` 按 `(role, stage, ui_mode)` 从私有 `role_skills/` 精准注入 1–2 个技能并严格控制在 `26,000` 字符以内：
     - `architect`：`writing-plans` + 契约/波次规则
     - `researcher`：`repo-recon`（只读拓扑与依赖摸底）
     - `frontend`：`ui_mode=app` 加载 `frontend-design`，`ui_mode=prototype` 加载 `claude-design`，被打回切换 `systematic-debugging` + `receiving-code-review`
     - `backend`：开发加载 `test-driven-development`，被打回切换 `systematic-debugging` + `receiving-code-review`
     - `verifier`：必载 `verification-before-completion`；前端/全栈附加 `dogfood` 实测
3. **目标模式（Goal Mode）与 4 道硬熔断**
   - 上一波子代理结束时，`subagent_stop` 钩子以原子 CAS（`try_claim_wave_advance`）防重复并调用 `ctx.inject_message` 自动唤醒主控进入下一波。
   - 内置熔断：`max_card_rejections`（单卡打回上限转受阻）、`max_run_cost_usd`（按 `post_api_request` token 累计自动暂停）、`pre_tool_call` 高危破坏性命令硬拦截（强推 `git push --force`、根目录递归删除、`DROP DATABASE`、`git reset --hard`）、启动自动对账将残留运行卡标为 `interrupted` 供一键恢复。

---

## 快速使用与 `/swarm` 命令

1. **在左侧原生对话中直接调用**：
   - `/swarm <目标>`：以**协作模式**新建任务，生成方案并弹出交互式确认卡。
   - `/swarm goal <目标>`：以**目标模式**新建任务，自动走完 Wave 0 侦察 → 契约锁定 → 并行开发 → 自动审查 → 串行合并队列 → DoD 验收。
   - `/swarm status` / `/swarm approve` / `/swarm pause` / `/swarm resume`
2. **在右侧战情室中可视化操作**：
   - 点击左上角 **`+ 新建任务`** 直接填写目标、模式、仓库路径和 DoD 验收命令并下发给主控；
   - 切换 **活看板**（含波次/角色筛选、实时工具、STALLED 超时告警）、**契约与合并**（查看锁定契约、DoD 命令与串行合并队列状态/重试合并）、**协作流**、**角色与技能** 4 个视图。

---

## 安装与配置（Hermes v0.23.5+）

### 1. 放到 Hermes 插件目录

Windows（推荐用目录联接 / Junction，改源码后在桌面端点 Rescan 即可同步）：

```powershell
# PowerShell（默认 HERMES_HOME 为 $env:USERPROFILE\.hermes 或 $env:HERMES_HOME）
$HermesHome = if ($env:HERMES_HOME) { $env:HERMES_HOME } else { Join-Path $env:USERPROFILE ".hermes" }
New-Item -ItemType Directory -Force -Path (Join-Path $HermesHome "plugins"), (Join-Path $HermesHome "desktop-plugins") | Out-Null
cmd /c mklink /J "$HermesHome\plugins\dev-swarm" "E:\vscode\hermes-dev-swarm"
cmd /c mklink /J "$HermesHome\desktop-plugins\dev-swarm" "E:\vscode\hermes-dev-swarm\desktop"
```

macOS / Linux：

```bash
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/plugins" "${HERMES_HOME:-$HOME/.hermes}/desktop-plugins"
ln -s /path/to/hermes-dev-swarm "${HERMES_HOME:-$HOME/.hermes}/plugins/dev-swarm"
ln -s /path/to/hermes-dev-swarm/desktop "${HERMES_HOME:-$HOME/.hermes}/desktop-plugins/dev-swarm"
```

### 2. 开启两个独立开关（Unified Package 必须两处都开）

1. **Python 后端开关**：运行 `hermes plugins enable dev-swarm`，并在 `$HERMES_HOME/config.yaml` 中补入下方 `plugins.entries` / `delegation` 配置；
2. **Desktop 前端开关**：打开 Hermes Desktop → 左侧栏 **技能与工具 → 插件**（英文界面为 **Capabilities → Plugins**），打开 **Dev Swarm** 开关（或按 `Ctrl+K / ⌘K → Reload desktop plugins`）。

### 3. 推荐的 `config.yaml` 配置（使用 `nous` + `deepseek/deepseek-v4.1-flash-1017`）

```yaml
plugins:
  enabled:
    - dev-swarm
  entries:
    dev-swarm:
      allow_gateway_injection: true          # 允许目标模式 subagent_stop 后自动唤醒主控
      granted_capabilities:
        - conversation.cards                 # 允许在主控对话内弹出交互式方案确认卡
      config:
        default_mode: "collab"               # 新建任务默认协作模式；也可切为 "goal"
        max_concurrent_workers: 6            # 每波并发上限（Hermes 进程池上限为 8）
        max_card_rejections: 4               # 单卡最大打回次数熔断
        max_run_cost_usd: 5.0                # 单次 Run 费用熔断（USD）
        block_destructive_commands: true     # 拦截高危破坏性命令
        default_provider: "nous"
        default_model: "deepseek/deepseek-v4.1-flash-1017"

delegation:
  worktree_isolation: true                   # 每个子代理独立 git worktree 隔离
  inherit_mcp_toolsets: false                # 防止无关 MCP schema 泄漏给叶子工人

# 可选：在桌面端【设置 → 模型 → Auxiliary】也可单独调整以下 5 个角色槽位
auxiliary:
  dev_swarm_architect:
    provider: nous
    model: deepseek/deepseek-v4.1-flash-1017
  dev_swarm_researcher:
    provider: nous
    model: deepseek/deepseek-v4.1-flash-1017
  dev_swarm_frontend:
    provider: nous
    model: deepseek/deepseek-v4.1-flash-1017
  dev_swarm_backend:
    provider: nous
    model: deepseek/deepseek-v4.1-flash-1017
  dev_swarm_verifier:
    provider: nous
    model: deepseek/deepseek-v4.1-flash-1017
```

---

## 与你当前本地设置的兼容性说明

- **模型路由选了 `配置档案路由`（`content_writer / reviewer / worker`）**：**不会冲突**。`ctx.subagent_lifecycle` 明确绕过 `delegation.backend` 的档案路由，直接使用插件读取 `auxiliary.dev_swarm_*`（或 `default_provider/default_model`）传入的模型。
- **安全审批模式为 `Off`**：对目标模式反而有利（普通测试/构建命令不会被自动拒绝），同时本插件的 `pre_tool_call` 钩子专门兜底拦住强推 `git push --force`、根目录递归删除、`DROP DATABASE`、`git reset --hard` 等高危破坏性操作并推入 `受阻` 列。
- **使用 `Hermes Cloud` 网关**：在 OAuth 远程网关下 `ctx.socket()` 是空操作，因此本插件已内置 `ctx.onEvent` + 4s 轮询双机制，云端网关和本地网关都能正常驱动 UI。

---

## 开发与校验

```powershell
# 运行单元测试
& "C:\Users\35337\AppData\Local\hermes\hermes-agent\venv\Scripts\python.exe" -m unittest discover -s E:\vscode\hermes-dev-swarm\tests -v

# Hermes 官方插件合规校验
& "C:\Users\35337\AppData\Local\hermes\bin\hermes.exe" plugins validate --json E:\vscode\hermes-dev-swarm

# Desktop ESM 语法检查
node --check E:\vscode\hermes-dev-swarm\desktop\plugin.js
```
