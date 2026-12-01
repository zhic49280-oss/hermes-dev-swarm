/**
 * Dev Swarm — Native Hermes Desktop War Room Plugin (v0.6).
 *
 * Plain ESM (zero-build, no JSX syntax): imports strictly `@hermes/plugin-sdk`,
 * `react`, and `react/jsx-runtime`.
 *
 * Native Kanban fidelity + multi-agent orchestration:
 *   - Borderless `DropdownMenu` run switcher projected via `WorkspacePageHeaderControl`
 *   - Fixed 256px (`w-64 shrink-0`) columns + auto-collapsing vertical empty rails
 *   - Native card anatomy + dashed `+` card creation + multi-run tab strip
 *   - Persistent collapsible Architect Chat pane (`ctx.storage`), clean user prompts,
 *     default-collapsed tool-call groups (`ToolGroupRow`), and inflight session resume
 */

import {
  Badge,
  Button,
  Codicon,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  GlyphSpinner,
  Input,
  MessageTextContent,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  ScrollArea,
  SearchField,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusDot,
  Streamdown,
  TRANSCRIPT_DIRECTIVE_AREA,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  WorkspacePageHeaderControl,
  haptic,
  host,
  useMutation,
  useQuery,
  useQueryClient,
  useValue
} from '@hermes/plugin-sdk'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'dev-swarm'
const ROUTE = '/dev-swarm'

const COLUMNS = [
  { id: 'contract', title: '待契约 / 就绪', tone: 'muted', color: '#64748b' },
  { id: 'developing', title: '开发中', tone: 'good', color: '#3b82f6' },
  { id: 'review', title: '审查测试', tone: 'warn', color: '#f59e0b' },
  { id: 'blocked', title: '受阻 / 中断', tone: 'bad', color: '#ef4444' },
  { id: 'done', title: '已完成', tone: 'good', color: '#10b981' }
]

const COLUMN_COLOR = Object.fromEntries(COLUMNS.map(c => [c.id, c.color]))

const ROLE_META = {
  architect: {
    badge: 'A',
    label: '架构师',
    chipClass: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 ring-1 ring-indigo-500/25'
  },
  researcher: {
    badge: 'R',
    label: '侦察员',
    chipClass: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 ring-1 ring-sky-500/25'
  },
  frontend: {
    badge: 'F',
    label: 'UI / 前端',
    chipClass: 'bg-violet-500/15 text-violet-600 dark:text-violet-300 ring-1 ring-violet-500/25'
  },
  backend: {
    badge: 'B',
    label: '后端',
    chipClass: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 ring-1 ring-emerald-500/25'
  },
  verifier: {
    badge: 'V',
    label: '审查测试',
    chipClass: 'bg-amber-500/15 text-amber-600 dark:text-amber-300 ring-1 ring-amber-500/25'
  }
}

const MODE_LABELS = {
  audit: '只读审查',
  collab: '协作模式',
  goal: '目标模式'
}

const MODE_SHORT_LABELS = {
  audit: '审查',
  collab: '协作',
  goal: '目标'
}

const SKILL_LABELS = {
  'architect/writing-plans.md': '方案与契约规划',
  'researcher/repo-recon.md': '代码库架构摸底',
  'frontend/frontend-design.md': '工程级 UI 设计',
  'frontend/claude-design.md': '交互原型设计',
  'backend/tdd.md': '测试驱动开发',
  'shared/systematic-debugging.md': '系统化排错',
  'shared/receiving-code-review.md': '审查意见核实',
  'verifier/verification-before-completion.md': '实测证据验收',
  'verifier/dogfood-qa.md': '真机交互测试'
}

const PHASE_BADGE = {
  planning: { label: '规划对齐中', variant: 'muted' },
  contract_locked: { label: '契约已锁定', variant: 'default' },
  running: { label: '运行中', variant: 'success' },
  verifying: { label: '验收中', variant: 'warn' },
  paused: { label: '已暂停', variant: 'warn' },
  completed: { label: '已完成', variant: 'success' },
  aborted: { label: '已终止', variant: 'destructive' }
}

const MERGE_BADGE = {
  queued: { label: '排队合并', variant: 'muted' },
  merging: { label: '合并中', variant: 'default' },
  merged: { label: '已合入', variant: 'success' },
  conflict: { label: '冲突阻塞', variant: 'destructive' },
  failed: { label: '门禁失败', variant: 'destructive' }
}

function formatElapsed(lastActivityAt) {
  if (!lastActivityAt) return ''
  const sec = Math.max(0, Math.floor(Date.now() / 1000 - Number(lastActivityAt)))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  return `${Math.floor(min / 60)}h`
}

function plainPreview(raw) {
  if (!raw) return ''
  return String(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s*/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function stripSwarmEnvelope(raw) {
  const txt = String(raw || '').trim()
  if (!txt.startsWith('[Dev Swarm Run:')) return txt
  const idx = txt.indexOf('\n\n')
  if (idx >= 0) {
    const body = txt.slice(idx + 2).trim()
    if (body) return body
  }
  const lines = txt.split('\n')
  if (lines.length > 2) return lines.slice(2).join('\n').trim() || txt
  return txt
}

function buildArchitectEnvelope(run, storedSid, userGoal) {
  const repoHint = run.repo_path ? ` | repo_path: ${run.repo_path}` : ''
  const sidHint = storedSid ? ` | controller_session_key: ${storedSid}` : ''
  const delegationRule =
    '严格分工协议：严禁由架构师本人执行大量 read_file / terminal / browser_exec 逐个扫库或审查！' +
    '请第一时间通过 devswarm_lock_contract 创建只读侦察卡 (role="researcher") 并调用 devswarm_dispatch_wave 派发给子智能体并行分析，让任务卡实时呈现在右侧看板上。'
  const modeHint =
    run.mode === 'audit'
      ? '只读审查模式（audit）：直接派发 researcher/verifier 只读卡片，待波次完成后汇总报告，无需重型契约或代码修改。'
      : run.mode === 'goal'
        ? '目标模式（goal）：先派发 Wave 0 侦察卡，随后锁定契约与分工，按波次全自动推进并核验 DoD。'
        : '协作模式（collab）：请在派发 Wave 0 侦察卡的同时，先简明提出 2~3 个关键澄清问题与我对齐目标、优先级与边界，待确认后再派发编码波次。'
  return `[Dev Swarm Run: ${run.id} | mode: ${run.mode}${repoHint}${sidHint}]\n${delegationRule}${modeHint}\n\n${userGoal}`
}

function extractSkillLabels(skillRouting) {
  const seen = new Set()
  const out = []
  const groups = skillRouting && typeof skillRouting === 'object' ? Object.values(skillRouting) : []
  for (const list of groups) {
    if (!Array.isArray(list)) continue
    for (const file of list) {
      const label = SKILL_LABELS[file] || String(file)
      if (!seen.has(label)) {
        seen.add(label)
        out.push(label)
      }
    }
  }
  return out
}

function parseSwarmInput(rawText, selectedMode) {
  const trimmed = String(rawText || '').trim()
  let mode = selectedMode || 'collab'
  let goal = trimmed
  const m = trimmed.match(/^\/swarm(?:\s+(audit|goal|collab))?\s+([\s\S]+)$/i)
  if (m) {
    if (m[1]) {
      mode = m[1].toLowerCase()
    }
    goal = m[2].trim()
  }
  if (!m?.[1] && mode !== 'goal' && /只分析|先分析|不要去操作|不要修改|不修改|不改代码|只读|检查项目|审查项目|代码审查|审计|read[- ]?only/i.test(goal)) {
    if (!/直接改|开始开发|帮我写|实现功能|重构代码|修复并提交/.test(goal)) {
      mode = 'audit'
    }
  }
  return { mode, goal }
}

function normalizeResumeState(res) {
  const rawMsgs = Array.isArray(res?.messages) ? res.messages : []
  const normalized = []
  for (let i = 0; i < rawMsgs.length; i++) {
    const m = rawMsgs[i]
    if (!m) continue
    if (m.role === 'user') {
      const clean = stripSwarmEnvelope(m.text || m.content || '')
      if (clean) normalized.push({ id: `m-${i}-${m.row_id || i}`, role: 'user', text: clean })
    } else if (m.role === 'assistant') {
      const txt = String(m.text || m.content || '').trim()
      if (txt) normalized.push({ id: `m-${i}-${m.row_id || i}`, role: 'assistant', text: txt })
    } else if (m.role === 'tool' && m.name) {
      normalized.push({ id: `t-${i}`, role: 'tool', name: m.name, context: m.context || '' })
    }
  }

  const inflight = res && typeof res.inflight === 'object' ? res.inflight : null
  let inflightAssistant = ''
  if (inflight) {
    const inflightUser = stripSwarmEnvelope(inflight.user || '')
    if (inflightUser) {
      const hasSameUser = normalized.some(m => m.role === 'user' && m.text === inflightUser)
      if (!hasSameUser) {
        normalized.push({ id: `inf-u-${normalized.length}`, role: 'user', text: inflightUser })
      }
    }
    inflightAssistant = String(inflight.assistant || '').trim()
  }

  return {
    messages: normalized,
    inflightAssistant,
    running: Boolean(res?.running)
  }
}

function groupChatItems(messages) {
  const items = []
  let currentGroup = null
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'tool') {
      if (!currentGroup) {
        currentGroup = { type: 'tool_group', id: `tg-${m.id || i}`, tools: [] }
        items.push(currentGroup)
      }
      currentGroup.tools.push(m)
    } else {
      currentGroup = null
      items.push({ type: 'message', id: m.id, message: m })
    }
  }
  return items
}

function openControllerSession(sessionKey) {
  haptic('tap')
  if (sessionKey && typeof host.openSession === 'function') {
    host.openSession(sessionKey).catch(() => host.navigate('/'))
    return
  }
  host.navigate('/')
}

function HeaderControl({ id, children }) {
  if (typeof WorkspacePageHeaderControl === 'function') {
    return jsx(WorkspacePageHeaderControl, { id, children })
  }
  return children
}

function MarkdownBox({ text, className = '' }) {
  const value = String(text || '')
  if (!value.trim()) return null
  if (typeof MessageTextContent === 'function') {
    return jsx('div', {
      className: `min-w-0 max-w-full break-words [&_pre]:overflow-x-auto [&_table]:max-w-full ${className}`,
      children: jsx(MessageTextContent, { text: value, media: true })
    })
  }
  if (typeof Streamdown === 'function') {
    return jsx('div', {
      className: `min-w-0 max-w-full break-words [&_pre]:overflow-x-auto ${className}`,
      children: jsx(Streamdown, { mode: 'static', children: value })
    })
  }
  return jsx('div', { className: `whitespace-pre-wrap break-words ${className}`, children: value })
}

function ToolGroupRow({ group }) {
  const [open, setOpen] = useState(false)
  const count = group.tools.length
  const latest = group.tools[count - 1]
  const latestLabel = latest
    ? `${latest.name}${latest.context ? ` · ${latest.context}` : ''}`
    : ''

  return jsxs('div', {
    className: 'rounded-md border border-border/60 bg-muted/35 text-[0.6875rem] text-muted-foreground',
    children: [
      jsxs('button', {
        type: 'button',
        onClick: () => setOpen(v => !v),
        className: 'flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left transition-colors hover:bg-muted/60 hover:text-foreground',
        children: [
          jsx(Codicon, { name: open ? 'chevron-down' : 'chevron-right', size: '0.75rem', className: 'shrink-0' }),
          jsx('span', { className: 'shrink-0 font-medium text-foreground/80', children: `已调用 ${count} 次工具` }),
          !open && latestLabel && jsx('span', { className: 'min-w-0 flex-1 truncate font-mono opacity-80', children: `（${latestLabel}）` })
        ]
      }),
      open &&
        jsx('div', {
          className: 'flex max-h-56 flex-col gap-1 overflow-y-auto border-t border-border/50 px-2.5 py-1.5',
          children: group.tools.map((t, idx) =>
            jsxs(
              'div',
              {
                className: 'flex min-w-0 items-center gap-1.5 font-mono text-[0.65rem]',
                children: [
                  jsx(StatusDot, { tone: 'good' }),
                  jsx('span', { className: 'shrink-0 text-foreground/85', children: t.name }),
                  t.context && jsx('span', { className: 'min-w-0 truncate text-muted-foreground', children: t.context })
                ]
              },
              `${t.id}-${idx}`
            )
          )
        })
    ]
  })
}

function useLiveSync(ctx) {
  const qc = useQueryClient()
  useEffect(() => {
    const off = ctx.onEvent('plugin.dev-swarm.updated', () => {
      qc.invalidateQueries({ queryKey: [ID] })
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, [ctx, qc])
}

function useRuns(ctx) {
  return useQuery({
    queryKey: [ID, 'runs'],
    queryFn: () => ctx.rest('/runs'),
    refetchInterval: 4000,
    retry: 1
  })
}

function useRunDetail(ctx, runId) {
  return useQuery({
    queryKey: [ID, 'run', runId],
    queryFn: () => ctx.rest(`/runs/${encodeURIComponent(runId)}`),
    enabled: Boolean(runId),
    refetchInterval: 4000,
    retry: 1
  })
}

function useRoles(ctx) {
  return useQuery({
    queryKey: [ID, 'roles'],
    queryFn: () => ctx.rest('/roles'),
    staleTime: 15_000,
    retry: 1
  })
}

function useLiveSubagents(runtimeSid) {
  return useQuery({
    queryKey: [ID, 'live-subagents', runtimeSid],
    queryFn: async () => {
      if (!runtimeSid) return { subagents: [] }
      return host.request('subagent.list', { session_id: runtimeSid }).catch(() => ({ subagents: [] }))
    },
    enabled: Boolean(runtimeSid),
    refetchInterval: 3000,
    retry: 0
  })
}

function PlanApprovalCard({ ctx, attrs }) {
  const qc = useQueryClient()
  const runId = attrs && attrs.run_id ? String(attrs.run_id) : ''
  const title = attrs && attrs.title ? String(attrs.title) : runId
  const detailQuery = useRunDetail(ctx, runId)
  const run = detailQuery.data && detailQuery.data.run

  const approveMut = useMutation({
    mutationFn: mode =>
      ctx.rest(`/runs/${encodeURIComponent(runId)}/approve`, {
        method: 'POST',
        body: { mode }
      }),
    onSuccess: () => {
      haptic('success')
      qc.invalidateQueries({ queryKey: [ID] })
      host.notify({ kind: 'info', message: 'Dev Swarm 方案已批准，正在推进任务。' })
    },
    onError: err => {
      host.notifyError?.({ message: String(err && err.message ? err.message : err) })
    }
  })

  if (!runId) {
    return jsx('div', { className: 'text-xs text-muted-foreground', children: '无效的 Swarm 方案卡（缺少任务编号）。' })
  }

  const approved = Boolean(run && run.plan_approved)
  const cards = detailQuery.data && Array.isArray(detailQuery.data.cards) ? detailQuery.data.cards : []
  const cardCount = cards.length

  return jsxs('div', {
    className: 'my-2 flex flex-col gap-2 rounded-lg border border-border bg-card p-3 shadow-xs',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-2',
            children: [
              jsx(StatusDot, { tone: approved ? 'good' : 'warn' }),
              jsx('span', { className: 'truncate text-xs font-semibold text-foreground', children: `Swarm 方案确认 · ${title}` })
            ]
          }),
          jsx(Badge, {
            variant: approved ? 'success' : 'warn',
            children: approved ? '已批准' : `待确认 (${cardCount} 张任务卡)`
          })
        ]
      }),
      jsx('div', {
        className: 'text-xs text-muted-foreground',
        children: run
          ? `模式: ${MODE_LABELS[run.mode] || '协作模式'} · 并发上限 ${run.max_concurrent_workers} · 预算 $${Number(run.max_run_cost_usd || 0).toFixed(2)}`
          : '正在同步方案详情…'
      }),
      !approved &&
        jsxs('div', {
          className: 'flex flex-wrap items-center gap-2 pt-1',
          children: [
            jsx(Button, {
              size: 'xs',
              disabled: approveMut.isPending,
              onClick: () => approveMut.mutate('collab'),
              children: approveMut.isPending ? '提交中…' : cardCount > 0 ? '批准开干（协作）' : '让架构师拆解并开干'
            }),
            jsx(Button, {
              size: 'xs',
              variant: 'secondary',
              disabled: approveMut.isPending,
              onClick: () => approveMut.mutate('goal'),
              children: '以目标模式全自动跑完'
            }),
            jsx(Button, {
              size: 'xs',
              variant: 'ghost',
              onClick: () => host.navigate(ROUTE),
              children: '打开看板'
            })
          ]
        })
    ]
  })
}

function CardTile({ card, liveInfo, isStalled, selected, onSelect }) {
  const roleInfo = ROLE_META[card.role] || {
    badge: '?',
    label: card.role,
    chipClass: 'bg-primary/10 text-primary'
  }
  const isLive = Boolean(liveInfo && liveInfo.status === 'running')
  const isVerifying = card.status === 'review' && Boolean(card.verifier_subagent_id)
  const isBlocked = card.status === 'blocked' || card.status === 'interrupted'
  const colKey = isBlocked ? 'blocked' : card.status
  const leftTone = COLUMN_COLOR[colKey] || '#64748b'
  const elapsed = formatElapsed(card.last_activity_at)
  const preview = plainPreview(card.blocked_reason || card.last_rejection_reason || card.summary || card.goal)
  const shortId = String(card.id || '').slice(-6)

  return jsxs('button', {
    type: 'button',
    onClick: () => {
      haptic('tap')
      onSelect(card)
    },
    style: { borderLeftColor: leftTone },
    className: [
      'group relative flex w-full shrink-0 flex-col gap-2 overflow-hidden rounded-md border border-(--ui-stroke-tertiary,var(--border)) border-l-2 bg-(--ui-bg-elevated,var(--card)) p-2.5 text-left transition-colors hover:bg-primary/[0.06]',
      selected ? 'border-primary bg-primary/[0.05] ring-1 ring-primary/30' : ''
    ].join(' '),
    children: [
      jsx('div', {
        className: 'line-clamp-2 w-full min-w-0 break-words text-[0.8125rem] font-medium leading-snug text-foreground',
        children: card.title
      }),
      preview &&
        jsx('div', {
          className: 'line-clamp-2 w-full min-w-0 break-words text-[0.6875rem] leading-snug text-(--ui-text-tertiary,var(--muted-foreground))',
          children: preview
        }),
      jsxs('div', {
        className: 'flex w-full min-w-0 items-center gap-1.5 pt-0.5 text-[0.625rem] text-(--ui-text-tertiary,var(--muted-foreground))',
        children: [
          jsx('span', {
            title: roleInfo.label,
            className: `inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-[0.625rem] font-semibold ${roleInfo.chipClass}`,
            children: roleInfo.badge
          }),
          (isLive || isVerifying || isStalled || card.status === 'interrupted') &&
            jsx('span', {
              className: `min-w-0 truncate ${isStalled || card.status === 'interrupted' ? 'font-medium text-destructive' : 'text-foreground/80'}`,
              children: isStalled
                ? '超时告警'
                : card.status === 'interrupted'
                  ? '已中断'
                  : isVerifying
                    ? 'V 审查中'
                    : liveInfo?.last_tool
                      ? `${liveInfo.last_tool} · ${liveInfo.tool_count || 0}`
                      : '运行中'
            }),
          jsxs('div', {
            className: 'ml-auto flex shrink-0 items-center gap-1.5',
            children: [
              card.rejections > 0 &&
                jsx('span', {
                  className: 'inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-300',
                  children: `↺${card.rejections}`
                }),
              jsx('span', {
                className: 'tabular-nums text-muted-foreground/80',
                children: `W${card.wave}${elapsed ? ` · ${elapsed}` : ''}`
              }),
              jsx('span', {
                className: 'font-mono text-(--ui-text-quaternary,var(--muted-foreground))',
                children: shortId
              })
            ]
          })
        ]
      })
    ]
  })
}

function RunSwitcher({ runs, activeRun, totalCards, onPickRun, onNewRun, onDeleteRun }) {
  if (runs.length === 0) return null
  const label = activeRun ? activeRun.title : '选择项目'

  return jsxs(DropdownMenu, {
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsxs(Button, {
          size: 'sm',
          variant: 'ghost',
          className: 'h-7 max-w-60 min-w-0 shrink gap-1.5 px-2 font-normal',
          children: [
            jsx(Codicon, { name: 'project', size: '0.8125rem', className: 'shrink-0 text-(--ui-text-tertiary,var(--muted-foreground))' }),
            jsx('span', { className: 'shrink-0 text-[0.6875rem] font-medium text-(--ui-text-tertiary,var(--muted-foreground))', children: '项目' }),
            jsx('span', { className: 'min-w-0 flex-1 truncate text-xs font-medium text-foreground', children: label }),
            jsx('span', { className: 'shrink-0 text-[0.6875rem] tabular-nums text-(--ui-text-quaternary,var(--muted-foreground))', children: totalCards }),
            jsx(Codicon, { name: 'chevron-down', size: '0.8125rem', className: 'shrink-0 text-(--ui-text-tertiary,var(--muted-foreground))' })
          ]
        })
      }),
      jsxs(DropdownMenuContent, {
        align: 'start',
        className: 'w-72',
        children: [
          runs.map(r => {
            const cnt = r.card_counts || { total: 0, active: 0, done: 0, blocked: 0 }
            const tone = cnt.blocked > 0 ? 'bad' : cnt.active > 0 || r.phase === 'running' ? 'good' : 'muted'
            return jsxs(
              DropdownMenuItem,
              {
                className: 'flex items-center gap-2 text-xs',
                onSelect: () => onPickRun(r.id),
                children: [
                  jsx(StatusDot, { tone }),
                  jsx('span', { className: `min-w-0 flex-1 truncate ${r.id === activeRun?.id ? 'font-semibold' : ''}`, children: r.title }),
                  jsx('span', { className: 'shrink-0 text-[0.625rem] text-muted-foreground', children: MODE_SHORT_LABELS[r.mode] || '协作' }),
                  jsx('span', { className: 'shrink-0 tabular-nums text-[0.6875rem] text-muted-foreground', children: `${cnt.done}/${cnt.total}` })
                ]
              },
              r.id
            )
          }),
          jsx(DropdownMenuSeparator, {}),
          jsxs(DropdownMenuItem, {
            className: 'flex items-center gap-1.5 text-xs font-medium',
            onSelect: onNewRun,
            children: [
              jsx(Codicon, { name: 'add', size: '0.8rem' }),
              '新建并行项目…'
            ]
          }),
          activeRun &&
            jsxs(DropdownMenuItem, {
              variant: 'destructive',
              className: 'flex items-center gap-1.5 text-xs font-medium text-destructive',
              onSelect: () => onDeleteRun(activeRun),
              children: [
                jsx(Codicon, { name: 'trash', size: '0.8rem' }),
                '删除当前项目…'
              ]
            })
        ]
      })
    ]
  })
}

function RoleFilterMenu({ value, onChange }) {
  const active = value !== 'all'
  const currentLabel = active && ROLE_META[value] ? `${ROLE_META[value].badge} · ${ROLE_META[value].label}` : '筛选角色'

  return jsxs(DropdownMenu, {
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsxs(Button, {
          size: 'xs',
          variant: active ? 'secondary' : 'ghost',
          className: 'gap-1 text-xs text-muted-foreground hover:text-foreground',
          children: [
            jsx(Codicon, { name: 'filter', size: '0.75rem' }),
            active && jsx('span', { className: 'text-foreground', children: currentLabel })
          ]
        })
      }),
      jsxs(DropdownMenuContent, {
        align: 'start',
        children: [
          jsx(DropdownMenuItem, { onSelect: () => onChange('all'), children: '全部角色' }, 'all'),
          jsx(DropdownMenuSeparator, {}),
          ['architect', 'researcher', 'frontend', 'backend', 'verifier'].map(r =>
            jsx(
              DropdownMenuItem,
              {
                onSelect: () => onChange(r),
                children: `${ROLE_META[r].badge} · ${ROLE_META[r].label}`
              },
              r
            )
          )
        ]
      })
    ]
  })
}

function NewCardDialog({ ctx, open, onClose, run, defaultWave = 1 }) {
  const qc = useQueryClient()
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [role, setRole] = useState(run?.mode === 'audit' ? 'researcher' : 'backend')
  const [wave, setWave] = useState(String(defaultWave))
  const [ownershipText, setOwnershipText] = useState('')
  const [autoWake, setAutoWake] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    if (open) {
      setTitle('')
      setGoal('')
      setRole(run?.mode === 'audit' ? 'researcher' : 'backend')
      setWave(String(defaultWave))
      setOwnershipText('')
      setAutoWake(Boolean(run?.phase === 'running' && run?.controller_session_key))
      setError('')
    }
  }, [open, run?.mode, run?.phase, run?.controller_session_key, defaultWave])

  const createMut = useMutation({
    mutationFn: () =>
      ctx.rest(`/runs/${encodeURIComponent(run.id)}/cards`, {
        method: 'POST',
        body: {
          title: title.trim(),
          goal: goal.trim() || title.trim(),
          role,
          wave: Math.max(0, Math.min(20, Number(wave) || 1)),
          ownership: ownershipText
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
          auto_wake: Boolean(autoWake && run?.phase === 'running' && run?.controller_session_key)
        }
      }),
    onSuccess: data => {
      haptic('success')
      qc.invalidateQueries({ queryKey: [ID] })
      onClose()
      host.notify({
        kind: 'info',
        message: data?.woke_controller ? '已创建卡片并通知架构师派发执行。' : '已添加到「待契约 / 就绪」列。'
      })
    },
    onError: err => {
      setError(String(err?.message || err || '创建失败'))
    }
  })

  if (!run) return null

  return jsx(Dialog, {
    open,
    onOpenChange: v => {
      if (!v) onClose()
    },
    children: jsxs(DialogContent, {
      className: 'w-[min(34rem,94vw)] max-w-none',
      children: [
        jsx(DialogHeader, {
          children: jsx(DialogTitle, { children: '新建并行任务卡' })
        }),
        jsxs('div', {
          className: 'flex flex-col gap-3 text-xs',
          children: [
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('span', { className: 'font-medium text-muted-foreground', children: '任务标题' }),
                jsx(Input, {
                  autoFocus: true,
                  value: title,
                  onChange: e => setTitle(e.target.value),
                  onKeyDown: e => {
                    if (e.key === 'Enter' && !e.nativeEvent?.isComposing && title.trim() && !createMut.isPending) {
                      e.preventDefault()
                      createMut.mutate()
                    }
                  },
                  placeholder: '例如：审查 sw.js 离线缓存安全性 / 实现登录接口'
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('span', { className: 'font-medium text-muted-foreground', children: '执行目标与验收要求' }),
                jsx(Textarea, {
                  rows: 3,
                  value: goal,
                  onChange: e => setGoal(e.target.value),
                  placeholder: '具体描述子智能体需要完成的工作、边界与输出结果（可留空默认同标题）'
                })
              ]
            }),
            jsxs('div', {
              className: 'grid grid-cols-2 gap-3',
              children: [
                jsxs('div', {
                  className: 'flex flex-col gap-1',
                  children: [
                    jsx('span', { className: 'font-medium text-muted-foreground', children: '指派角色' }),
                    jsxs(Select, {
                      value: role,
                      onValueChange: setRole,
                      children: [
                        jsx(SelectTrigger, { className: 'h-8 text-xs', children: jsx(SelectValue, {}) }),
                        jsxs(SelectContent, {
                          children: [
                            jsx(SelectItem, { value: 'researcher', children: 'R · 代码侦察员（只读）' }, 'researcher'),
                            jsx(SelectItem, { value: 'frontend', children: 'F · UI / 前端工程师' }, 'frontend'),
                            jsx(SelectItem, { value: 'backend', children: 'B · 后端工程师' }, 'backend'),
                            jsx(SelectItem, { value: 'verifier', children: 'V · 对抗式审查测试' }, 'verifier'),
                            jsx(SelectItem, { value: 'architect', children: 'A · 架构师拆解' }, 'architect')
                          ]
                        })
                      ]
                    })
                  ]
                }),
                jsxs('div', {
                  className: 'flex flex-col gap-1',
                  children: [
                    jsx('span', { className: 'font-medium text-muted-foreground', children: '所属波次 (Wave)' }),
                    jsx(Input, {
                      type: 'number',
                      min: 0,
                      max: 20,
                      value: wave,
                      onChange: e => setWave(e.target.value)
                    })
                  ]
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('span', { className: 'font-medium text-muted-foreground', children: '负责文件 / 目录路径（可选，逗号分隔）' }),
                jsx(Input, {
                  value: ownershipText,
                  onChange: e => setOwnershipText(e.target.value),
                  placeholder: '例如：src/auth/, tests/test_auth.py'
                })
              ]
            }),
            run.phase === 'running' &&
              run.controller_session_key &&
              jsxs('div', {
                className: 'flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2',
                children: [
                  jsx('span', { className: 'text-foreground', children: '创建后立即唤醒架构师安排派发' }),
                  jsx(Button, {
                    type: 'button',
                    size: 'xs',
                    variant: autoWake ? 'default' : 'outline',
                    onClick: () => setAutoWake(v => !v),
                    children: autoWake ? '已开启' : '仅入列'
                  })
                ]
              }),
            error && jsx('div', { className: 'text-destructive', children: error })
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', size: 'sm', onClick: onClose, children: '取消' }),
            jsx(Button, {
              size: 'sm',
              disabled: !title.trim() || createMut.isPending,
              onClick: () => createMut.mutate(),
              children: createMut.isPending ? '创建中…' : '创建卡片'
            })
          ]
        })
      ]
    })
  })
}

function NewRunDialog({ ctx, open, onClose, onCreated }) {
  const qc = useQueryClient()
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [repoPath, setRepoPath] = useState('')
  const [mode, setMode] = useState('audit')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (open) {
      setTitle('')
      setGoal('')
      setRepoPath('')
      setMode('audit')
      setBusy(false)
      setError('')
    }
  }, [open])

  const submit = async () => {
    const cleanGoal = goal.trim() || title.trim()
    const cleanTitle = (title.trim() || cleanGoal).slice(0, 64)
    if (!cleanGoal || busy) return
    setBusy(true)
    setError('')
    try {
      const createdSess = await host.request('session.create', { title: cleanTitle })
      const rtSid = String(createdSess?.session_id || '')
      const storedSid = String(createdSess?.stored_session_id || '')
      const runRes = await ctx.rest('/runs', {
        method: 'POST',
        body: {
          title: cleanTitle,
          goal: cleanGoal,
          mode,
          repo_path: repoPath.trim(),
          controller_session_key: storedSid
        }
      })
      const run = runRes && runRes.run
      if (!run || !run.id) throw new Error('未能创建 Swarm 项目')

      qc.invalidateQueries({ queryKey: [ID] })
      onCreated?.(run.id)
      onClose()
      haptic('success')

      if (rtSid) {
        const promptText = buildArchitectEnvelope(run, storedSid, cleanGoal)
        host.request('prompt.submit', { session_id: rtSid, text: promptText }).catch(() => {})
      }
    } catch (err) {
      setError(String(err?.message || err || '创建失败'))
    } finally {
      setBusy(false)
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange: v => {
      if (!v) onClose()
    },
    children: jsxs(DialogContent, {
      className: 'w-[min(36rem,94vw)] max-w-none',
      children: [
        jsx(DialogHeader, {
          children: jsx(DialogTitle, { children: '新建并行的 Swarm 项目' })
        }),
        jsxs('div', {
          className: 'flex flex-col gap-3 text-xs',
          children: [
            jsxs('div', {
              className: 'flex items-center justify-between gap-2',
              children: [
                jsx('span', { className: 'font-medium text-muted-foreground', children: '运行模式' }),
                jsx(SegmentedControl, {
                  sizing: 'content',
                  value: mode,
                  onChange: setMode,
                  options: [
                    { id: 'audit', label: '审查（只读）' },
                    { id: 'collab', label: '协作开发' },
                    { id: 'goal', label: '目标全自动' }
                  ]
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('span', { className: 'font-medium text-muted-foreground', children: '项目名称（可选，默认截取需求）' }),
                jsx(Input, {
                  autoFocus: true,
                  value: title,
                  onChange: e => setTitle(e.target.value),
                  placeholder: '例如：Pearl Wallet 安全与架构优化'
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('span', { className: 'font-medium text-muted-foreground', children: '目标与需求描述' }),
                jsx(Textarea, {
                  rows: 3,
                  value: goal,
                  onChange: e => setGoal(e.target.value),
                  placeholder: '例如：先分析 E:\\vscode\\pearl-walle，拆解安全漏洞与性能优化项，不要改代码'
                })
              ]
            }),
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('span', { className: 'font-medium text-muted-foreground', children: '项目目录路径（可选，也会自动从描述中识别）' }),
                jsx(Input, {
                  value: repoPath,
                  onChange: e => setRepoPath(e.target.value),
                  placeholder: '例如：E:\\vscode\\pearl-walle'
                })
              ]
            }),
            error && jsx('div', { className: 'text-destructive', children: error })
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', size: 'sm', onClick: onClose, children: '取消' }),
            jsx(Button, {
              size: 'sm',
              disabled: (!goal.trim() && !title.trim()) || busy,
              onClick: submit,
              children: busy ? '创建并启动中…' : '创建并让架构师启动'
            })
          ]
        })
      ]
    })
  })
}

function CardDetailDrawer({ ctx, runId, card, liveInfo, runtimeSid, onClose }) {
  const qc = useQueryClient()
  const [replyText, setReplyText] = useState('')
  const [steerText, setSteerText] = useState('')
  const activeSubId = card.verifier_subagent_id || card.subagent_id

  const tailQuery = useQuery({
    queryKey: [ID, 'tail', runtimeSid, activeSubId],
    queryFn: async () => {
      if (!runtimeSid || !activeSubId) return { available: false, text: '' }
      return host.request('subagent.tail', { session_id: runtimeSid, subagent_id: activeSubId }).catch(() => ({ available: false, text: '' }))
    },
    enabled: Boolean(runtimeSid && activeSubId),
    refetchInterval: liveInfo ? 2500 : false,
    retry: 0
  })

  const replyMut = useMutation({
    mutationFn: reply =>
      ctx.rest(`/runs/${encodeURIComponent(runId)}/cards/${encodeURIComponent(card.id)}/reply`, {
        method: 'POST',
        body: { reply }
      }),
    onSuccess: () => {
      setReplyText('')
      haptic('success')
      qc.invalidateQueries({ queryKey: [ID] })
      host.notify({ kind: 'info', message: '已提交回复并重新排队该卡片。' })
    }
  })

  const deleteMut = useMutation({
    mutationFn: () =>
      ctx.rest(`/runs/${encodeURIComponent(runId)}/cards/${encodeURIComponent(card.id)}`, {
        method: 'DELETE'
      }),
    onSuccess: () => {
      haptic('tap')
      qc.invalidateQueries({ queryKey: [ID] })
      onClose()
      host.notify({ kind: 'info', message: '已删除任务卡。' })
    }
  })

  const steerMut = useMutation({
    mutationFn: text =>
      host.request('subagent.steer', {
        session_id: runtimeSid,
        subagent_id: activeSubId,
        text
      }),
    onSuccess: () => {
      setSteerText('')
      haptic('tap')
      host.notify({ kind: 'info', message: '已向运行中的成员发送纠偏指令。' })
    }
  })

  const interruptMut = useMutation({
    mutationFn: () =>
      host.request('subagent.interrupt', {
        session_id: runtimeSid,
        subagent_id: activeSubId
      }),
    onSuccess: () => {
      haptic('tap')
      qc.invalidateQueries({ queryKey: [ID] })
    }
  })

  const roleInfo = ROLE_META[card.role] || { badge: '?', label: card.role }
  const isBlocked = card.status === 'blocked' || card.status === 'interrupted'

  return jsxs('div', {
    className: 'flex h-full min-h-0 w-96 max-w-full shrink-0 flex-col border-l border-border bg-card',
    children: [
      jsxs('div', {
        className: 'flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx(Badge, { variant: 'default', children: `${roleInfo.badge} · ${roleInfo.label}` }),
              jsx('span', { className: 'truncate text-xs font-semibold text-foreground', children: card.title })
            ]
          }),
          jsxs('div', {
            className: 'flex shrink-0 items-center gap-1',
            children: [
              jsx(Button, {
                size: 'xs',
                variant: 'ghost',
                className: 'text-destructive hover:text-destructive',
                disabled: deleteMut.isPending,
                onClick: () => deleteMut.mutate(),
                children: '删除'
              }),
              jsx(Button, { size: 'xs', variant: 'ghost', onClick: onClose, children: '关闭' })
            ]
          })
        ]
      }),
      jsx(ScrollArea, {
        className: 'min-h-0 flex-1 p-3',
        children: jsxs('div', {
          className: 'flex flex-col gap-3 text-xs',
          children: [
            jsxs('div', {
              className: 'flex flex-col gap-1',
              children: [
                jsx('div', { className: 'font-medium text-muted-foreground', children: '任务目标' }),
                jsx('div', { className: 'break-words rounded-md border border-border bg-muted/40 p-2 text-foreground', children: card.goal })
              ]
            }),
            card.ownership && card.ownership.length > 0 &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '负责目录范围' }),
                  jsx('div', {
                    className: 'break-words rounded-md border border-border bg-muted/40 p-2 font-mono text-[0.6875rem] text-muted-foreground',
                    children: card.ownership.join(', ')
                  })
                ]
              }),
            card.worktree_branch &&
              jsxs('div', {
                className: 'flex items-center justify-between text-[0.6875rem] text-muted-foreground',
                children: [
                  jsx('span', { children: '工作分支' }),
                  jsx('span', { className: 'truncate font-mono', children: card.worktree_branch })
                ]
              }),
            card.last_rejection_reason &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-amber-600 dark:text-amber-300', children: `审查打回记录（第 ${card.rejections} 轮）` }),
                  jsx('div', {
                    className: 'rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-foreground',
                    children: jsx(MarkdownBox, { text: card.last_rejection_reason, className: 'text-xs' })
                  })
                ]
              }),
            card.blocked_reason &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-destructive', children: '阻塞原因' }),
                  jsx('div', {
                    className: 'rounded-md border border-destructive/30 bg-destructive/5 p-2 text-foreground',
                    children: jsx(MarkdownBox, { text: card.blocked_reason, className: 'text-xs' })
                  })
                ]
              }),
            card.summary &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '阶段结果摘要' }),
                  jsx('div', {
                    className: 'rounded-md border border-border bg-muted/40 p-2.5 text-foreground',
                    children: jsx(MarkdownBox, { text: card.summary, className: 'text-xs leading-relaxed' })
                  })
                ]
              }),
            tailQuery.data && tailQuery.data.text &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '实时执行轨迹' }),
                  jsx('pre', {
                    className: 'max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-[0.625rem] whitespace-pre-wrap text-muted-foreground',
                    children: tailQuery.data.text
                  })
                ]
              }),
            liveInfo && liveInfo.status === 'running' &&
              jsxs('div', {
                className: 'flex flex-col gap-1.5 border-t border-border pt-2',
                children: [
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '运行中插话纠偏' }),
                  jsx(Textarea, {
                    rows: 2,
                    value: steerText,
                    onChange: e => setSteerText(e.target.value),
                    placeholder: '输入纠偏指令，成员将在下一轮工具边界接收…'
                  }),
                  jsxs('div', {
                    className: 'flex items-center gap-2',
                    children: [
                      jsx(Button, {
                        size: 'xs',
                        disabled: !steerText.trim() || steerMut.isPending,
                        onClick: () => steerMut.mutate(steerText.trim()),
                        children: '发送纠偏'
                      }),
                      jsx(Button, {
                        size: 'xs',
                        variant: 'destructive',
                        disabled: interruptMut.isPending,
                        onClick: () => interruptMut.mutate(),
                        children: '中断任务'
                      })
                    ]
                  })
                ]
              }),
            isBlocked &&
              jsxs('div', {
                className: 'flex flex-col gap-1.5 border-t border-border pt-2',
                children: [
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '人工回复 / 解除阻塞' }),
                  jsx(Textarea, {
                    rows: 2,
                    value: replyText,
                    onChange: e => setReplyText(e.target.value),
                    placeholder: '补充澄清、修复建议或允许条件，提交后自动重新入队…'
                  }),
                  jsx(Button, {
                    size: 'xs',
                    disabled: !replyText.trim() || replyMut.isPending,
                    onClick: () => replyMut.mutate(replyText.trim()),
                    children: replyMut.isPending ? '提交中…' : '回复并重新入队'
                  })
                ]
              })
          ]
        })
      })
    ]
  })
}

function ArchitectChatPane({ ctx, activeRun, cardCount, onRunCreated, onOpenExternal, onCollapse }) {
  const qc = useQueryClient()
  const [draft, setDraft] = useState('')
  const [draftMode, setDraftMode] = useState('audit')
  const [detachedNewChat, setDetachedNewChat] = useState(false)
  const [chatSid, setChatSid] = useState({ runtimeSid: '', storedSid: '', boundRunId: '' })
  const [messages, setMessages] = useState([])
  const [streamingText, setStreamingText] = useState('')
  const [isStreaming, setIsStreaming] = useState(false)
  const [activeTool, setActiveTool] = useState(null)
  const [resuming, setResuming] = useState(false)
  const [sending, setSending] = useState(false)
  const [chatError, setChatError] = useState('')

  const chatSidRef = useRef(chatSid)
  chatSidRef.current = chatSid
  const streamingRef = useRef('')
  streamingRef.current = streamingText
  const loadedStoredRef = useRef('')
  const bottomRef = useRef(null)

  const syncFromStoredSession = useCallback(storedKey => {
    if (!storedKey) return Promise.resolve()
    return host
      .request('session.resume', { session_id: storedKey })
      .then(res => {
        if (chatSidRef.current.storedSid && chatSidRef.current.storedSid !== storedKey) return
        const state = normalizeResumeState(res)
        setMessages(state.messages)
        if (state.inflightAssistant && !streamingRef.current) {
          streamingRef.current = state.inflightAssistant
          setStreamingText(state.inflightAssistant)
        }
        setIsStreaming(state.running)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (detachedNewChat) return
    if (!activeRun) {
      loadedStoredRef.current = ''
      setChatSid({ runtimeSid: '', storedSid: '', boundRunId: '' })
      setMessages([])
      setStreamingText('')
      streamingRef.current = ''
      setIsStreaming(false)
      setActiveTool(null)
      return
    }

    const storedKey = String(activeRun.controller_session_key || '').trim()
    if (!storedKey) {
      loadedStoredRef.current = ''
      setChatSid({ runtimeSid: '', storedSid: '', boundRunId: activeRun.id })
      setMessages([])
      setStreamingText('')
      streamingRef.current = ''
      setIsStreaming(false)
      setActiveTool(null)
      return
    }

    if (loadedStoredRef.current === storedKey && chatSidRef.current.runtimeSid) {
      return
    }

    let cancelled = false
    setResuming(true)
    setChatError('')
    host
      .request('session.resume', { session_id: storedKey })
      .then(res => {
        if (cancelled) return
        loadedStoredRef.current = storedKey
        const rtSid = String(res?.session_id || '')
        const state = normalizeResumeState(res)
        setChatSid({ runtimeSid: rtSid, storedSid: storedKey, boundRunId: activeRun.id })
        setMessages(state.messages)
        streamingRef.current = state.inflightAssistant
        setStreamingText(state.inflightAssistant)
        setIsStreaming(state.running)
      })
      .catch(err => {
        if (cancelled) return
        setChatError(`恢复主控会话失败：${err?.message || err}`)
      })
      .finally(() => {
        if (!cancelled) setResuming(false)
      })

    return () => {
      cancelled = true
    }
  }, [activeRun?.id, activeRun?.controller_session_key, detachedNewChat])

  // Periodic background sync while Architect turn is in flight (helps recover resumed mid-turn output).
  useEffect(() => {
    const storedKey = chatSid.storedSid
    if (!isStreaming || !storedKey) return
    const timer = setInterval(() => {
      void syncFromStoredSession(storedKey)
    }, 3000)
    return () => clearInterval(timer)
  }, [isStreaming, chatSid.storedSid, syncFromStoredSession])

  useEffect(() => {
    const matchSid = ev => {
      const target = chatSidRef.current.runtimeSid
      return Boolean(target && ev && ev.session_id === target)
    }

    const offs = [
      ctx.onEvent('message.start', ev => {
        if (!matchSid(ev)) return
        setIsStreaming(true)
        setActiveTool(null)
        setChatError('')
        streamingRef.current = ''
        setStreamingText('')
      }),
      ctx.onEvent('message.delta', ev => {
        if (!matchSid(ev)) return
        const chunk = typeof ev.payload?.text === 'string' ? ev.payload.text : ''
        if (!chunk) return
        setIsStreaming(true)
        const next = streamingRef.current + chunk
        streamingRef.current = next
        setStreamingText(next)
      }),
      ctx.onEvent('message.interim', ev => {
        if (!matchSid(ev)) return
        const txt = String(ev.payload?.text || '').trim()
        streamingRef.current = ''
        setStreamingText('')
        if (txt) {
          setMessages(prev => {
            const last = prev[prev.length - 1]
            if (last && last.role === 'assistant' && last.text === txt) return prev
            return [...prev, { id: `int-${Date.now()}-${Math.random()}`, role: 'assistant', text: txt }]
          })
        }
      }),
      ctx.onEvent('tool.start', ev => {
        if (!matchSid(ev)) return
        const name = String(ev.payload?.name || 'tool')
        const preview = String(ev.payload?.preview || '')
        setActiveTool({ name, preview })
      }),
      ctx.onEvent('tool.complete', ev => {
        if (!matchSid(ev)) return
        const name = String(ev.payload?.name || 'tool')
        const preview = String(ev.payload?.preview || ev.payload?.context || '')
        setActiveTool(null)
        setMessages(prev => [...prev, { id: `tc-${Date.now()}-${Math.random()}`, role: 'tool', name, context: preview }])
        if (name.startsWith('devswarm_')) {
          qc.invalidateQueries({ queryKey: [ID] })
        }
      }),
      ctx.onEvent('message.complete', ev => {
        if (!matchSid(ev)) return
        const finalText = String(ev.payload?.text || ev.payload?.rendered || streamingRef.current || '').trim()
        streamingRef.current = ''
        setStreamingText('')
        setActiveTool(null)
        setIsStreaming(false)
        if (finalText) {
          setMessages(prev => {
            const last = prev[prev.length - 1]
            if (last && last.role === 'assistant' && last.text === finalText) return prev
            return [...prev, { id: `done-${Date.now()}-${Math.random()}`, role: 'assistant', text: finalText }]
          })
        } else if (chatSidRef.current.storedSid) {
          void syncFromStoredSession(chatSidRef.current.storedSid)
        }
        qc.invalidateQueries({ queryKey: [ID] })
      }),
      ctx.onEvent('error', ev => {
        if (!matchSid(ev)) return
        setIsStreaming(false)
        setActiveTool(null)
        setChatError(String(ev.payload?.message || ev.payload?.error || '架构师回复中断'))
      })
    ]

    return () => {
      for (const off of offs) {
        if (typeof off === 'function') off()
      }
    }
  }, [ctx, qc, syncFromStoredSession])

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [messages.length, streamingText, activeTool])

  const groupedItems = useMemo(() => groupChatItems(messages), [messages])

  const handleSend = useCallback(async () => {
    const raw = draft.trim()
    if (!raw || sending) return
    setSending(true)
    setChatError('')
    haptic('tap')

    try {
      let rtSid = chatSidRef.current.runtimeSid
      let storedSid = chatSidRef.current.storedSid
      const needNewRun = detachedNewChat || !activeRun
      const parsed = parseSwarmInput(raw, draftMode)

      if (!rtSid) {
        const createdSession = await host.request('session.create', {
          title: (parsed.goal || raw).slice(0, 48)
        })
        rtSid = String(createdSession?.session_id || '')
        storedSid = String(createdSession?.stored_session_id || '')
        if (!rtSid) throw new Error('未能创建主控会话（session_id 为空）')
        loadedStoredRef.current = storedSid
      }

      let promptText = raw
      if (needNewRun) {
        const runRes = await ctx.rest('/runs', {
          method: 'POST',
          body: {
            title: parsed.goal.slice(0, 64),
            goal: parsed.goal,
            mode: parsed.mode,
            controller_session_key: storedSid
          }
        })
        const createdRun = runRes && runRes.run
        if (!createdRun || !createdRun.id) throw new Error('创建 Swarm 任务失败')
        setDetachedNewChat(false)
        setChatSid({ runtimeSid: rtSid, storedSid, boundRunId: createdRun.id })
        qc.invalidateQueries({ queryKey: [ID] })
        onRunCreated?.(createdRun.id)
        promptText = buildArchitectEnvelope(createdRun, storedSid, parsed.goal)
      } else {
        if (!activeRun.controller_session_key && storedSid) {
          await ctx.rest(`/runs/${encodeURIComponent(activeRun.id)}/session`, {
            method: 'POST',
            body: { controller_session_key: storedSid }
          })
          setChatSid({ runtimeSid: rtSid, storedSid, boundRunId: activeRun.id })
          qc.invalidateQueries({ queryKey: [ID] })
        }
        if (cardCount === 0 && messages.length === 0) {
          promptText = buildArchitectEnvelope(activeRun, storedSid, raw)
        }
      }

      setDraft('')
      setMessages(prev => [...prev, { id: `u-${Date.now()}`, role: 'user', text: stripSwarmEnvelope(raw) }])
      setIsStreaming(true)
      streamingRef.current = ''
      setStreamingText('')

      await host.request('prompt.submit', { session_id: rtSid, text: promptText })
    } catch (err) {
      setIsStreaming(false)
      setChatError(String(err?.message || err || '发送失败'))
    } finally {
      setSending(false)
    }
  }, [draft, sending, detachedNewChat, activeRun, draftMode, cardCount, messages.length, ctx, qc, onRunCreated])

  const effectiveStoredSid = chatSid.storedSid || (activeRun && !detachedNewChat ? activeRun.controller_session_key : '')
  const showModePicker = detachedNewChat || !activeRun

  return jsxs('div', {
    className: 'flex h-full min-h-0 w-96 max-w-[42%] min-w-72 shrink-0 flex-col overflow-hidden border-r border-border bg-card',
    children: [
      jsxs('div', {
        className: 'flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx('span', {
                className: 'inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-indigo-500/15 text-[0.6875rem] font-semibold text-indigo-600 dark:text-indigo-300',
                children: 'A'
              }),
              jsx('span', { className: 'truncate text-xs font-semibold text-foreground', children: '架构师对话' }),
              isStreaming && jsx(GlyphSpinner, { ariaLabel: '思考中', className: 'text-xs text-primary' })
            ]
          }),
          jsxs('div', {
            className: 'flex shrink-0 items-center gap-1',
            children: [
              effectiveStoredSid &&
                jsx(Button, {
                  size: 'icon-xs',
                  variant: 'ghost',
                  title: '同步历史记录',
                  onClick: () => void syncFromStoredSession(effectiveStoredSid),
                  children: jsx(Codicon, { name: 'refresh', size: '0.75rem' })
                }),
              effectiveStoredSid &&
                jsx(Button, {
                  size: 'xs',
                  variant: 'ghost',
                  onClick: () => onOpenExternal(effectiveStoredSid),
                  children: '全屏会话'
                }),
              jsx(Button, {
                size: 'xs',
                variant: 'ghost',
                onClick: onCollapse,
                children: '收起'
              })
            ]
          })
        ]
      }),
      jsxs('div', {
        className: 'min-h-0 flex-1 overflow-y-auto px-3 py-3',
        children: [
          resuming &&
            jsxs('div', {
              className: 'flex items-center gap-2 py-4 text-xs text-muted-foreground',
              children: [jsx(GlyphSpinner, {}), '正在同步主控会话历史…']
            }),
          !resuming &&
            groupedItems.length === 0 &&
            !streamingText &&
            jsxs('div', {
              className: 'flex flex-col gap-2 rounded-lg border border-dashed border-border bg-muted/30 p-3 text-xs text-muted-foreground',
              children: [
                jsx('div', { className: 'font-medium text-foreground', children: showModePicker ? '直接向架构师下达需求' : '继续与架构师协作对齐' }),
                jsx('div', {
                  className: 'leading-relaxed',
                  children: showModePicker
                    ? '选择工作模式并输入目标。架构师会自动创建侦察/分工卡派给子智能体，不会自己代工，并在右侧看板实时呈现。'
                    : `当前绑定任务「${activeRun?.title || ''}」。发送确认意见、补充约束或调整分工。`
                })
              ]
            }),
          jsxs('div', {
            className: 'flex flex-col gap-2.5',
            children: groupedItems.map(item => {
              if (item.type === 'tool_group') {
                return jsx(ToolGroupRow, { group: item }, item.id)
              }
              const msg = item.message
              if (msg.role === 'user') {
                return jsx(
                  'div',
                  {
                    className: 'ml-8 self-end rounded-lg bg-primary/12 px-3 py-2 text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words',
                    children: msg.text
                  },
                  item.id
                )
              }
              return jsx(
                'div',
                {
                  className: 'min-w-0 rounded-lg border border-border/70 bg-background/70 px-3 py-2 text-xs text-foreground',
                  children: jsx(MarkdownBox, { text: msg.text })
                },
                item.id
              )
            })
          }),
          streamingText &&
            jsx('div', {
              className: 'mt-2.5 min-w-0 rounded-lg border border-primary/30 bg-background/80 px-3 py-2 text-xs text-foreground',
              children: jsx(MarkdownBox, { text: streamingText })
            }),
          activeTool &&
            jsxs('div', {
              className: 'mt-2 flex items-center gap-1.5 rounded border border-border bg-muted/40 px-2.5 py-1.5 text-[0.6875rem] text-muted-foreground',
              children: [
                jsx(GlyphSpinner, { className: 'text-primary' }),
                jsx('span', { className: 'font-mono text-foreground', children: activeTool.name }),
                activeTool.preview && jsx('span', { className: 'truncate', children: activeTool.preview })
              ]
            }),
          chatError &&
            jsx('div', {
              className: 'mt-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive',
              children: chatError
            }),
          jsx('div', { ref: bottomRef })
        ]
      }),
      jsxs('div', {
        className: 'flex shrink-0 flex-col gap-2 border-t border-border bg-card p-3',
        children: [
          showModePicker &&
            jsxs('div', {
              className: 'flex items-center justify-between gap-2',
              children: [
                jsx('span', { className: 'text-[0.6875rem] text-muted-foreground', children: '初始模式' }),
                jsx(SegmentedControl, {
                  sizing: 'content',
                  value: draftMode,
                  onChange: setDraftMode,
                  options: [
                    { id: 'audit', label: '审查' },
                    { id: 'collab', label: '协作' },
                    { id: 'goal', label: '目标' }
                  ]
                })
              ]
            }),
          jsx(Textarea, {
            rows: 2,
            value: draft,
            onChange: e => setDraft(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                e.preventDefault()
                handleSend()
              }
            },
            placeholder: showModePicker
              ? '输入目标与目录（如：先分析 E:\\vscode\\pearl-walle）…'
              : '回复架构师确认方案、补充需求或调整波次…'
          }),
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsx('span', {
                className: 'truncate text-[0.6875rem] text-muted-foreground',
                children: effectiveStoredSid ? 'Enter 发送 · Shift+Enter 换行' : '发送后自动创建架构师会话'
              }),
              jsx(Button, {
                size: 'xs',
                disabled: !draft.trim() || sending,
                onClick: handleSend,
                children: sending ? '发送中…' : '发送'
              })
            ]
          })
        ]
      })
    ]
  })
}

function WarRoom({ ctx }) {
  useLiveSync(ctx)
  const qc = useQueryClient()
  const runtimeSid = useValue(host.state.focusedSessionId)
  const runsQuery = useRuns(ctx)
  const rolesQuery = useRoles(ctx)
  const runs = useMemo(() => (runsQuery.data && runsQuery.data.runs) || [], [runsQuery.data])

  const [pickedRunId, setPickedRunId] = useState(() => String(ctx.storage?.get?.('pickedRunId', '') || ''))
  const [tab, setTab] = useState('kanban')
  const [selectedCardId, setSelectedCardId] = useState('')
  const [roleFilter, setRoleFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [chatOpen, setChatOpen] = useState(() => {
    const saved = ctx.storage?.get?.('chatOpen', null)
    return typeof saved === 'boolean' ? saved : true
  })
  const [colOverrides, setColOverrides] = useState({})
  const [newCardOpen, setNewCardOpen] = useState(false)
  const [newRunOpen, setNewRunOpen] = useState(false)
  const [deleteRunTarget, setDeleteRunTarget] = useState(null)

  const selectRun = useCallback(
    v => {
      setPickedRunId(v)
      ctx.storage?.set?.('pickedRunId', v)
      setSelectedCardId('')
      setColOverrides({})
    },
    [ctx]
  )

  const toggleChat = useCallback(
    next => {
      setChatOpen(next)
      ctx.storage?.set?.('chatOpen', Boolean(next))
    },
    [ctx]
  )

  const activeRunId = useMemo(() => {
    if (pickedRunId && runs.some(r => r.id === pickedRunId)) return pickedRunId
    return runs.length > 0 ? runs[0].id : ''
  }, [pickedRunId, runs])

  const detailQuery = useRunDetail(ctx, activeRunId)
  const liveQuery = useLiveSubagents(runtimeSid)

  const liveBySubId = useMemo(() => {
    const map = {}
    const list = (liveQuery.data && liveQuery.data.subagents) || []
    for (const item of list) {
      if (item && item.subagent_id) map[item.subagent_id] = item
    }
    return map
  }, [liveQuery.data])

  const run = detailQuery.data && detailQuery.data.run
  const cards = useMemo(() => (detailQuery.data && detailQuery.data.cards) || [], [detailQuery.data])
  const messages = useMemo(() => (detailQuery.data && detailQuery.data.messages) || [], [detailQuery.data])
  const merges = useMemo(() => (detailQuery.data && detailQuery.data.merges) || [], [detailQuery.data])
  const stalledSet = useMemo(
    () => new Set((detailQuery.data && detailQuery.data.stalled_card_ids) || []),
    [detailQuery.data]
  )

  const filteredCards = useMemo(() => {
    const q = search.trim().toLowerCase()
    return cards.filter(c => {
      if (roleFilter !== 'all' && c.role !== roleFilter) return false
      if (q) {
        const hay = `${c.title || ''} ${c.goal || ''} ${c.summary || ''} ${c.id || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [cards, roleFilter, search])

  const selectedCard = useMemo(() => cards.find(c => c.id === selectedCardId) || null, [cards, selectedCardId])

  const modeMut = useMutation({
    mutationFn: mode => ctx.rest(`/runs/${encodeURIComponent(activeRunId)}/mode`, { method: 'POST', body: { mode } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [ID] })
  })
  const pauseMut = useMutation({
    mutationFn: () => ctx.rest(`/runs/${encodeURIComponent(activeRunId)}/pause`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [ID] })
  })
  const resumeMut = useMutation({
    mutationFn: () => ctx.rest(`/runs/${encodeURIComponent(activeRunId)}/resume`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [ID] })
  })
  const approveMut = useMutation({
    mutationFn: () => ctx.rest(`/runs/${encodeURIComponent(activeRunId)}/approve`, { method: 'POST', body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [ID] })
  })
  const retryMergeMut = useMutation({
    mutationFn: mergeId =>
      ctx.rest(`/runs/${encodeURIComponent(activeRunId)}/merges/${encodeURIComponent(String(mergeId))}/retry`, {
        method: 'POST'
      }),
    onSuccess: () => {
      haptic('tap')
      qc.invalidateQueries({ queryKey: [ID] })
    }
  })
  const deleteRunMut = useMutation({
    mutationFn: targetId => ctx.rest(`/runs/${encodeURIComponent(targetId)}`, { method: 'DELETE' }),
    onSuccess: (_data, targetId) => {
      haptic('tap')
      if (pickedRunId === targetId) {
        setPickedRunId('')
        ctx.storage?.set?.('pickedRunId', '')
      }
      setSelectedCardId('')
      setDeleteRunTarget(null)
      qc.invalidateQueries({ queryKey: [ID] })
      host.notify({ kind: 'info', message: '已删除该项目' })
    },
    onError: err => {
      host.notifyError?.({ message: String(err?.message || err || '删除失败') })
    }
  })

  const roles = (rolesQuery.data && rolesQuery.data.roles) || []
  const boardHasWork = cards.length > 0

  const toggleColumn = (colId, isCurrentlyCollapsed) => {
    setColOverrides(prev => ({ ...prev, [colId]: isCurrentlyCollapsed ? 'expanded' : 'collapsed' }))
  }

  return jsxs('div', {
    className: 'relative flex h-full min-h-0 flex-col overflow-hidden bg-(--ui-surface-background,var(--background)) text-foreground',
    children: [
      jsxs('header', {
        className: 'flex shrink-0 flex-wrap items-center gap-2 border-b border-(--ui-stroke-tertiary,var(--border)) px-4 py-2',
        children: [
          jsx('h1', { className: 'shrink-0 text-sm font-semibold text-foreground', children: 'Dev Swarm' }),
          run &&
            jsx('span', {
              className: 'rounded-full bg-(--ui-bg-quaternary,var(--muted)) px-1.5 py-px text-[0.625rem] tabular-nums text-muted-foreground',
              children: cards.length
            }),
          jsx(HeaderControl, {
            id: 'dev-swarm:run-switcher',
            children: jsx(RunSwitcher, {
              runs,
              activeRun: run,
              totalCards: cards.length,
              onPickRun: selectRun,
              onNewRun: () => setNewRunOpen(true),
              onDeleteRun: r => setDeleteRunTarget(r)
            })
          }),
          run &&
            jsx(Badge, {
              variant: (PHASE_BADGE[run.phase] || PHASE_BADGE.planning).variant,
              children: (PHASE_BADGE[run.phase] || { label: run.phase }).label
            }),
          tab === 'kanban' && run && jsx(RoleFilterMenu, { value: roleFilter, onChange: setRoleFilter }),
          tab === 'kanban' &&
            run &&
            jsx(SearchField, {
              'aria-label': '筛选卡片',
              placeholder: '筛选卡片…',
              value: search,
              onChange: setSearch,
              containerClassName: 'w-36 sm:w-44'
            }),
          jsxs('div', {
            className: 'ml-auto flex flex-wrap items-center gap-1.5',
            children: [
              jsx(Tabs, {
                value: tab,
                onValueChange: setTab,
                children: jsxs(TabsList, {
                  className: 'h-7',
                  children: [
                    jsx(TabsTrigger, { value: 'kanban', className: 'h-5.5 px-2.5 text-xs', children: '看板' }),
                    jsx(TabsTrigger, { value: 'contract', className: 'h-5.5 px-2.5 text-xs', children: '契约与合并' }),
                    jsx(TabsTrigger, { value: 'feed', className: 'h-5.5 px-2.5 text-xs', children: `动态 (${messages.length})` }),
                    jsx(TabsTrigger, { value: 'roles', className: 'h-5.5 px-2.5 text-xs', children: '角色' })
                  ]
                })
              }),
              run &&
                jsx(SegmentedControl, {
                  sizing: 'content',
                  value: run.mode || 'collab',
                  onChange: next => modeMut.mutate(next),
                  options: [
                    { id: 'audit', label: '审查' },
                    { id: 'collab', label: '协作' },
                    { id: 'goal', label: '目标' }
                  ]
                }),
              run &&
                run.mode !== 'audit' &&
                !run.plan_approved &&
                cards.length > 0 &&
                jsx(Button, {
                  size: 'xs',
                  disabled: approveMut.isPending,
                  onClick: () => approveMut.mutate(),
                  children: approveMut.isPending ? '提交中…' : '批准开干'
                }),
              run &&
                (run.phase === 'paused'
                  ? jsx(Button, { size: 'xs', variant: 'secondary', onClick: () => resumeMut.mutate(), children: '继续' })
                  : run.phase === 'running' &&
                    jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => pauseMut.mutate(), children: '暂停' })),
              run &&
                jsx(Button, {
                  size: 'icon-xs',
                  variant: 'ghost',
                  title: '删除当前项目',
                  className: 'text-muted-foreground hover:text-destructive',
                  onClick: () => setDeleteRunTarget(run),
                  children: jsx(Codicon, { name: 'trash', size: '0.8rem' })
                }),
              jsxs(Button, {
                size: 'xs',
                variant: chatOpen ? 'secondary' : 'ghost',
                onClick: () => toggleChat(!chatOpen),
                children: [
                  jsx(Codicon, { name: 'comment-discussion', size: '0.8rem' }),
                  chatOpen ? '收起对话' : '架构师对话'
                ]
              }),
              run &&
                jsxs(Button, {
                  size: 'xs',
                  variant: 'outline',
                  onClick: () => setNewCardOpen(true),
                  children: [jsx(Codicon, { name: 'add', size: '0.75rem' }), '新建卡片']
                }),
              jsxs(Button, {
                size: 'xs',
                onClick: () => setNewRunOpen(true),
                children: [jsx(Codicon, { name: 'add', size: '0.75rem' }), '新建项目']
              })
            ]
          })
        ]
      }),
      runs.length > 1 &&
        jsxs('div', {
          className: 'flex h-8 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border/50 px-4',
          children: [
            runs.map(r => {
              const cnt = r.card_counts || { total: 0, active: 0, done: 0, blocked: 0 }
              const isSelected = r.id === activeRunId
              const dotTone = cnt.blocked > 0 ? 'bad' : cnt.active > 0 || r.phase === 'running' ? 'good' : 'muted'
              return jsxs(
                'div',
                {
                  className: `group/pill flex h-6 max-w-56 shrink-0 items-center rounded-md pr-0.5 transition-colors ${isSelected ? 'bg-secondary text-secondary-foreground' : 'hover:bg-muted/60'}`,
                  children: [
                    jsxs('button', {
                      type: 'button',
                      className: 'flex h-6 min-w-0 items-center gap-1.5 px-2 text-[0.6875rem]',
                      onClick: () => selectRun(r.id),
                      children: [
                        jsx(StatusDot, { tone: dotTone }),
                        jsx('span', { className: 'truncate', children: r.title }),
                        jsx('span', { className: 'tabular-nums text-muted-foreground', children: `${cnt.done}/${cnt.total}` })
                      ]
                    }),
                    jsx('button', {
                      type: 'button',
                      title: `删除项目「${r.title}」`,
                      className: 'grid size-4 shrink-0 place-items-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/15 hover:text-destructive group-hover/pill:opacity-100 focus-visible:opacity-100',
                      onClick: e => {
                        e.stopPropagation()
                        setDeleteRunTarget(r)
                      },
                      children: jsx(Codicon, { name: 'close', size: '0.65rem' })
                    })
                  ]
                },
                r.id
              )
            }),
            jsxs(Button, {
              size: 'xs',
              variant: 'ghost',
              className: 'h-6 shrink-0 px-2 text-[0.6875rem] text-muted-foreground',
              onClick: () => setNewRunOpen(true),
              children: [jsx(Codicon, { name: 'add', size: '0.7rem' }), '新并行项目']
            })
          ]
        }),
      jsxs('div', {
        className: 'flex min-h-0 flex-1 overflow-hidden',
        children: [
          chatOpen &&
            jsx(ArchitectChatPane, {
              ctx,
              activeRun: run,
              cardCount: cards.length,
              onRunCreated: id => {
                selectRun(id)
                setTab('kanban')
              },
              onOpenExternal: openControllerSession,
              onCollapse: () => toggleChat(false)
            }),
          jsxs('div', {
            className: 'flex min-w-0 flex-1 overflow-hidden',
            children: [
              tab === 'kanban' &&
                (!run
                  ? jsxs('div', {
                      className: 'flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center',
                      children: [
                        jsx(EmptyState, {
                          title: '还没有运行中的 Swarm 项目',
                          description: '点击右上角「+ 新建项目」创建并行的 Swarm 任务板，或直接在左侧架构师对话面板输入目标开始。'
                        }),
                        jsxs('div', {
                          className: 'flex items-center gap-2',
                          children: [
                            jsxs(Button, {
                              size: 'sm',
                              onClick: () => setNewRunOpen(true),
                              children: [jsx(Codicon, { name: 'add', size: '0.8rem' }), '新建 Swarm 项目']
                            }),
                            !chatOpen &&
                              jsx(Button, {
                                size: 'sm',
                                variant: 'outline',
                                onClick: () => toggleChat(true),
                                children: '展开架构师对话'
                              })
                          ]
                        })
                      ]
                    })
                  : jsx('div', {
                      className: 'flex min-h-0 flex-1 gap-2 overflow-x-auto px-4 pt-3 pb-3',
                      children: COLUMNS.map(col => {
                        const colCards = filteredCards.filter(c =>
                          col.id === 'blocked' ? c.status === 'blocked' || c.status === 'interrupted' : c.status === col.id
                        )
                        const override = colOverrides[col.id]
                        const autoCollapsed = boardHasWork && colCards.length === 0
                        const isCollapsed = override ? override === 'collapsed' : autoCollapsed

                        if (isCollapsed) {
                          return jsxs(
                            'button',
                            {
                              type: 'button',
                              onClick: () => toggleColumn(col.id, true),
                              title: `展开「${col.title}」`,
                              className: 'flex h-full w-8 shrink-0 flex-col items-center gap-1.5 rounded-lg bg-[color-mix(in_srgb,var(--ui-bg-quinary,var(--muted))_55%,transparent)] p-2 transition-colors hover:bg-(--ui-bg-quinary,var(--muted))',
                              children: [
                                jsx('span', {
                                  className: 'grid h-5 shrink-0 place-items-center',
                                  children: jsx('span', { className: 'size-1.5 rounded-full', style: { backgroundColor: col.color } })
                                }),
                                jsx('span', {
                                  className: 'text-[0.6875rem] font-medium tracking-wide text-(--ui-text-tertiary,var(--muted-foreground)) [writing-mode:vertical-rl]',
                                  children: col.title
                                }),
                                colCards.length > 0 &&
                                  jsx('span', { className: 'text-[0.625rem] tabular-nums text-(--ui-text-quaternary,var(--muted-foreground))', children: colCards.length })
                              ]
                            },
                            col.id
                          )
                        }

                        return jsxs(
                          'div',
                          {
                            className: 'group/col flex h-full w-64 shrink-0 flex-col rounded-lg bg-[color-mix(in_srgb,var(--ui-bg-quinary,var(--muted))_55%,transparent)] p-2 transition-colors',
                            children: [
                              jsxs('header', {
                                className: 'mb-1.5 flex h-5 shrink-0 items-center gap-1.5 px-1',
                                children: [
                                  jsx('span', { className: 'size-1.5 shrink-0 rounded-full', style: { backgroundColor: col.color } }),
                                  jsx('span', { className: 'truncate text-[0.6875rem] font-medium text-(--ui-text-tertiary,var(--muted-foreground))', children: col.title }),
                                  jsx('span', { className: 'text-[0.625rem] tabular-nums text-(--ui-text-quaternary,var(--muted-foreground))', children: colCards.length }),
                                  jsx('button', {
                                    type: 'button',
                                    title: `折叠「${col.title}」`,
                                    className: 'ml-auto grid size-5 place-items-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-background/60 hover:text-foreground focus-visible:opacity-100 group-hover/col:opacity-100',
                                    onClick: () => toggleColumn(col.id, false),
                                    children: jsx(Codicon, { name: 'chevron-left', size: '0.75rem' })
                                  })
                                ]
                              }),
                              jsxs('div', {
                                className: 'relative flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto',
                                children: [
                                  col.id === 'contract' &&
                                    jsx('button', {
                                      type: 'button',
                                      title: '在此列添加并行任务卡',
                                      onClick: () => setNewCardOpen(true),
                                      className: 'flex shrink-0 items-center justify-center rounded-md border border-dashed border-(--ui-stroke-secondary,var(--border)) py-1.5 text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground',
                                      children: jsx(Codicon, { name: 'add', size: '0.8rem' })
                                    }),
                                  colCards.length > 0
                                    ? colCards.map(card => {
                                        const subKey = card.verifier_subagent_id || card.subagent_id
                                        return jsx(
                                          CardTile,
                                          {
                                            card,
                                            liveInfo: subKey ? liveBySubId[subKey] : null,
                                            isStalled: stalledSet.has(card.id),
                                            selected: selectedCardId === card.id,
                                            onSelect: c => setSelectedCardId(c.id)
                                          },
                                          card.id
                                        )
                                      })
                                    : col.id !== 'contract' &&
                                      jsx('div', {
                                        className: 'pointer-events-none flex flex-1 items-center justify-center text-[0.6875rem] text-(--ui-text-quaternary,var(--muted-foreground))',
                                        children: '空'
                                      })
                                ]
                              })
                            ]
                          },
                          col.id
                        )
                      })
                    })),
              tab === 'contract' &&
                jsx(ScrollArea, {
                  className: 'min-h-0 flex-1 px-5 py-4',
                  children: !run
                    ? jsx(EmptyState, { title: '暂无进行中的项目', description: '新建项目后，架构师锁定的范围契约与合并队列会显示在这里。' })
                    : jsxs('div', {
                        className: 'mx-auto flex max-w-4xl flex-col gap-4 text-xs',
                        children: [
                          jsxs('div', {
                            className: 'flex flex-col gap-1.5',
                            children: [
                              jsx('div', { className: 'font-semibold text-foreground', children: '已锁定接口契约与目录分工' }),
                              jsx('div', {
                                className: 'rounded-lg border border-border bg-card p-3 shadow-xs',
                                children: run.contract_md
                                  ? jsx(MarkdownBox, { text: run.contract_md })
                                  : jsx('span', { className: 'text-muted-foreground', children: run.mode === 'audit' ? '当前为只读审查模式，无需重型契约即可直接派发侦察任务。' : '架构师尚未锁定接口契约。' })
                              })
                            ]
                          }),
                          jsxs('div', {
                            className: 'flex flex-col gap-1.5',
                            children: [
                              jsx('div', { className: 'font-semibold text-foreground', children: '验收标准命令清单' }),
                              run.dod_commands && run.dod_commands.length > 0
                                ? jsxs('div', {
                                    className: 'flex flex-col gap-1',
                                    children: run.dod_commands.map((cmd, idx) =>
                                      jsx(
                                        'div',
                                        {
                                          className: 'rounded-md border border-border bg-card px-3 py-1.5 font-mono text-[0.6875rem]',
                                          children: cmd
                                        },
                                        idx
                                      )
                                    )
                                  })
                                : jsx('div', { className: 'text-muted-foreground', children: '未指定自动化验收命令。' })
                            ]
                          }),
                          jsxs('div', {
                            className: 'flex flex-col gap-1.5',
                            children: [
                              jsx('div', { className: 'font-semibold text-foreground', children: `分支合并队列 (${merges.length})` }),
                              merges.length === 0
                                ? jsx('div', { className: 'text-muted-foreground', children: run.mode === 'audit' ? '只读审查模式不修改代码，无待合并分支。' : '暂无待合并分支，审查通过后会自动入队合并。' })
                                : jsxs('div', {
                                    className: 'flex flex-col gap-2',
                                    children: merges.map(mq => {
                                      const mb = MERGE_BADGE[mq.status] || { label: mq.status, variant: 'muted' }
                                      const canRetry = mq.status === 'conflict' || mq.status === 'failed'
                                      return jsxs(
                                        'div',
                                        {
                                          className: 'flex flex-col gap-1 rounded-md border border-border bg-card p-3 shadow-xs',
                                          children: [
                                            jsxs('div', {
                                              className: 'flex items-center justify-between gap-2',
                                              children: [
                                                jsxs('div', {
                                                  className: 'flex items-center gap-2',
                                                  children: [
                                                    jsx(Badge, { variant: mb.variant, children: mb.label }),
                                                    jsx('span', { className: 'font-mono text-[0.6875rem]', children: mq.branch })
                                                  ]
                                                }),
                                                canRetry &&
                                                  jsx(Button, {
                                                    size: 'xs',
                                                    variant: 'secondary',
                                                    disabled: retryMergeMut.isPending,
                                                    onClick: () => retryMergeMut.mutate(mq.id),
                                                    children: '重试合并'
                                                  })
                                              ]
                                            }),
                                            mq.detail &&
                                              jsx('div', { className: 'text-[0.6875rem] text-muted-foreground', children: mq.detail })
                                          ]
                                        },
                                        mq.id
                                      )
                                    })
                                  })
                            ]
                          })
                        ]
                      })
                }),
              tab === 'feed' &&
                jsx(ScrollArea, {
                  className: 'min-h-0 flex-1 px-5 py-4',
                  children: messages.length === 0
                    ? jsx(EmptyState, { title: '暂无团队消息', description: '任务派发、契约锁定、审查打回与阻塞提醒都会按时间留痕在这里。' })
                    : jsxs('div', {
                        className: 'mx-auto flex max-w-4xl flex-col gap-2',
                        children: messages.map(m =>
                          jsxs(
                            'div',
                            {
                              className: 'rounded-md border border-border bg-card p-3 text-xs shadow-xs',
                              children: [
                                jsxs('div', {
                                  className: 'mb-1 flex items-center justify-between gap-2',
                                  children: [
                                    jsxs('div', {
                                      className: 'flex items-center gap-1.5',
                                      children: [
                                        jsx(Badge, {
                                          variant: m.kind === 'blocker' ? 'destructive' : m.kind === 'contract' ? 'default' : 'muted',
                                          children: m.kind
                                        }),
                                        jsx('span', { className: 'font-semibold text-foreground', children: `@${m.author}` })
                                      ]
                                    }),
                                    m.card_id && jsx('span', { className: 'font-mono text-[0.625rem] text-muted-foreground', children: m.card_id })
                                  ]
                                }),
                                jsx(MarkdownBox, { text: m.body })
                              ]
                            },
                            m.seq
                          )
                        )
                      })
                }),
              tab === 'roles' &&
                jsx(ScrollArea, {
                  className: 'min-h-0 flex-1 px-5 py-4',
                  children: jsxs('div', {
                    className: 'mx-auto grid max-w-5xl grid-cols-1 gap-3 md:grid-cols-2',
                    children: roles.map(r => {
                      const skills = extractSkillLabels(r.skill_routing)
                      const modelText = r.model
                        ? `${r.provider ? `${r.provider} / ` : ''}${r.model}`
                        : '跟随当前主模型'
                      return jsxs(
                        'div',
                        {
                          className: 'flex flex-col gap-2.5 rounded-lg border border-border bg-card p-4 text-xs shadow-xs',
                          children: [
                            jsxs('div', {
                              className: 'flex items-center justify-between gap-2',
                              children: [
                                jsxs('div', {
                                  className: 'flex items-center gap-2',
                                  children: [
                                    jsx(Badge, { variant: 'default', children: r.badge }),
                                    jsx('span', { className: 'text-sm font-semibold text-foreground', children: r.title })
                                  ]
                                }),
                                jsx(Badge, {
                                  variant: r.stateless ? 'muted' : 'success',
                                  children: r.stateless ? '无状态专注干活' : '主控保留长期记忆'
                                })
                              ]
                            }),
                            jsx('div', { className: 'text-xs leading-relaxed text-muted-foreground', children: r.description }),
                            jsxs('div', {
                              className: 'flex flex-wrap items-center gap-1.5',
                              children: skills.map(label =>
                                jsx(Badge, { key: label, variant: 'muted', children: label }, label)
                              )
                            }),
                            jsxs('div', {
                              className: 'flex items-center justify-between border-t border-border pt-2 text-[0.6875rem]',
                              children: [
                                jsx('span', { className: 'text-muted-foreground', children: `当前模型：${modelText}` }),
                                jsx(Button, {
                                  size: 'xs',
                                  variant: 'ghost',
                                  onClick: () => host.navigate('/settings'),
                                  children: '调整模型'
                                })
                              ]
                            })
                          ]
                        },
                        r.id
                      )
                    })
                  })
                }),
              tab === 'kanban' &&
                selectedCard &&
                jsx(CardDetailDrawer, {
                  ctx,
                  runId: activeRunId,
                  card: selectedCard,
                  liveInfo: (selectedCard.verifier_subagent_id || selectedCard.subagent_id)
                    ? liveBySubId[selectedCard.verifier_subagent_id || selectedCard.subagent_id]
                    : null,
                  runtimeSid,
                  onClose: () => setSelectedCardId('')
                })
            ]
          })
        ]
      }),
      jsx(NewCardDialog, {
        ctx,
        open: newCardOpen,
        onClose: () => setNewCardOpen(false),
        run
      }),
      jsx(NewRunDialog, {
        ctx,
        open: newRunOpen,
        onClose: () => setNewRunOpen(false),
        onCreated: id => {
          selectRun(id)
          setTab('kanban')
        }
      }),
      jsx(Dialog, {
        open: Boolean(deleteRunTarget),
        onOpenChange: v => {
          if (!v && !deleteRunMut.isPending) setDeleteRunTarget(null)
        },
        children: jsxs(DialogContent, {
          className: 'w-[min(28rem,92vw)] max-w-none',
          children: [
            jsx(DialogHeader, {
              children: jsx(DialogTitle, { children: '删除 Swarm 项目' })
            }),
            jsxs('div', {
              className: 'flex flex-col gap-2 text-xs text-muted-foreground',
              children: [
                jsx('div', {
                  className: 'text-foreground',
                  children: `确定要删除项目「${deleteRunTarget?.title || ''}」吗？`
                }),
                jsx('div', {
                  children: '该操作会删除该项目下的所有任务卡、协作消息与合并记录（不会删除你的项目代码仓库或主对话会话记录）。'
                })
              ]
            }),
            jsxs(DialogFooter, {
              children: [
                jsx(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  disabled: deleteRunMut.isPending,
                  onClick: () => setDeleteRunTarget(null),
                  children: '取消'
                }),
                jsx(Button, {
                  variant: 'destructive',
                  size: 'sm',
                  disabled: deleteRunMut.isPending || !deleteRunTarget,
                  onClick: () => deleteRunTarget && deleteRunMut.mutate(deleteRunTarget.id),
                  children: deleteRunMut.isPending ? '删除中…' : '确认删除'
                })
              ]
            })
          ]
        })
      })
    ]
  })
}

function StatusChip({ ctx }) {
  const runsQuery = useRuns(ctx)
  const runs = (runsQuery.data && runsQuery.data.runs) || []
  const activeRun = runs.find(r => r.phase === 'running' || r.phase === 'verifying') || runs[0]
  const label = activeRun
    ? `Swarm · ${MODE_SHORT_LABELS[activeRun.mode] || '协作'} · $${Number(activeRun.estimated_cost_usd || 0).toFixed(2)}`
    : 'Swarm'

  return jsx('button', {
    type: 'button',
    className: 'px-1.5 text-[0.6875rem] text-muted-foreground hover:text-foreground',
    onClick: () => {
      haptic('tap')
      host.navigate(ROUTE)
    },
    children: label
  })
}

function SettingsOverview({ ctx }) {
  const rolesQuery = useRoles(ctx)
  const cfg = (rolesQuery.data && rolesQuery.data.config) || {}
  const roles = (rolesQuery.data && rolesQuery.data.roles) || []
  const settingRows = [
    ['默认工作模式', MODE_LABELS[cfg.default_mode] || '协作模式（关键节点确认）'],
    ['单波并发上限', `${cfg.max_concurrent_workers || 6} 个成员`],
    ['单卡最大打回次数', `${cfg.max_card_rejections || 4} 轮`],
    ['单次任务费用上限', `$${Number(cfg.max_run_cost_usd || 5.0).toFixed(2)}`],
    ['空闲超时告警', `${cfg.watchdog_timeout_seconds || 180} 秒`],
    ['高危破坏性命令拦截', cfg.block_destructive_commands !== false ? '已开启' : '已关闭']
  ]

  return jsxs('div', {
    className: 'flex flex-col gap-4 p-4 text-xs',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between',
        children: [
          jsxs('div', {
            children: [
              jsx('div', { className: 'text-sm font-semibold text-foreground', children: 'Dev Swarm 团队与保护策略' }),
              jsx('div', {
                className: 'mt-0.5 text-muted-foreground',
                children: '默认全部角色跟随你的主模型；如需单独给某个角色指定模型，可点击右侧按钮前往模型设置。'
              })
            ]
          }),
          jsx(Button, {
            size: 'xs',
            variant: 'secondary',
            onClick: () => host.navigate('/settings'),
            children: '前往模型设置'
          })
        ]
      }),
      jsxs('div', {
        className: 'grid grid-cols-1 gap-2 md:grid-cols-2',
        children: settingRows.map(([k, v]) =>
          jsxs(
            'div',
            {
              className: 'flex items-center justify-between rounded-md border border-border bg-card px-3 py-2',
              children: [
                jsx('span', { className: 'text-muted-foreground', children: k }),
                jsx('span', { className: 'font-medium text-foreground', children: v })
              ]
            },
            k
          )
        )
      }),
      jsxs('div', {
        className: 'flex flex-col gap-1.5',
        children: roles.map(r =>
          jsxs(
            'div',
            {
              className: 'flex items-center justify-between rounded-md border border-border bg-card px-3 py-2',
              children: [
                jsx('span', { className: 'font-medium text-foreground', children: `[${r.badge}] ${r.title}` }),
                jsx('span', {
                  className: 'text-muted-foreground',
                  children: r.model ? `${r.provider ? `${r.provider} / ` : ''}${r.model}` : '跟随主模型'
                })
              ]
            },
            r.id
          )
        )
      })
    ]
  })
}

export default {
  id: ID,
  name: 'Dev Swarm',
  register(ctx) {
    ctx.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      data: { path: ROUTE, label: 'Dev Swarm', codicon: 'organization' }
    })
    ctx.register({
      id: 'page',
      area: ROUTES_AREA,
      data: { path: ROUTE },
      render: () => jsx(WarRoom, { ctx })
    })
    ctx.register({
      id: 'chip',
      area: STATUSBAR_AREAS.right,
      order: 125,
      render: () => jsx(StatusChip, { ctx })
    })
    ctx.register({
      id: 'plan-card',
      area: TRANSCRIPT_DIRECTIVE_AREA,
      data: {
        name: 'dev-swarm-plan',
        render: ({ attrs, sessionId }) => jsx(PlanApprovalCard, { ctx, attrs, sessionId })
      }
    })
    ctx.registerSettingsPage?.({
      id: 'settings',
      title: 'Dev Swarm',
      render: () => jsx(SettingsOverview, { ctx })
    })
  }
}
