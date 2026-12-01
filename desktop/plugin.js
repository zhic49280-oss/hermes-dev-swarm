/**
 * Dev Swarm — Native Hermes Desktop War Room Plugin (v0.7).
 *
 * Plain ESM (zero-build, no JSX syntax): imports strictly `@hermes/plugin-sdk`,
 * `react`, and `react/jsx-runtime`.
 *
 * Architecture:
 *   - Unified native Kanban workspace with always-resident first column
 *     `TeamTriageColumn` (架构师分诊 + 团队真实协作交流 + 图片粘贴/拖拽/上传)
 *   - Zero tool-call clutter inside chat/triage: all tool logs go to `操作日志` tab
 *   - Lag-free syncing: 30s background polls, debounced event invalidation, 150ms delta throttle
 *   - Real selectable multi-delete (`ManageRunsDialog` + card multi-select bar)
 */

import {
  Badge,
  Button,
  Checkbox,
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
  },
  monitor: {
    badge: 'M',
    label: '监控门禁',
    chipClass: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 ring-1 ring-rose-500/25'
  }
}

const KIND_LABELS = {
  assignment: '认领',
  contract: '契约',
  progress: '汇报',
  verdict: '审查',
  blocker: '阻塞',
  human: '确认',
  system: '系统'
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

function formatClock(ts) {
  if (!ts) return ''
  const d = new Date(Number(ts) * 1000)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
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
    '请第一时间通过 devswarm_lock_contract 创建只读侦察卡 (role="researcher") 并调用 devswarm_dispatch_wave 派发给子智能体并行分析，让成员间的汇报与审查交接在团队协作流中实时推进。'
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
  const chatMessages = []
  const tools = []
  let baseTs = 0
  for (let i = 0; i < rawMsgs.length; i++) {
    const m = rawMsgs[i]
    if (!m) continue
    const ts = typeof m.timestamp === 'number' && m.timestamp > 0 ? m.timestamp : baseTs + 0.001
    baseTs = ts
    if (m.role === 'user') {
      const clean = stripSwarmEnvelope(m.text || m.content || '')
      if (clean) chatMessages.push({ id: `m-${i}-${m.row_id || i}`, role: 'user', text: clean, ts })
    } else if (m.role === 'assistant') {
      const txt = String(m.text || m.content || '').trim()
      if (txt) chatMessages.push({ id: `m-${i}-${m.row_id || i}`, role: 'assistant', text: txt, ts })
    } else if (m.role === 'tool' && m.name) {
      tools.push({ id: `t-${i}`, name: m.name, context: m.context || '', ts })
    }
  }

  const inflight = res && typeof res.inflight === 'object' ? res.inflight : null
  let inflightAssistant = ''
  if (inflight) {
    const inflightUser = stripSwarmEnvelope(inflight.user || '')
    if (inflightUser) {
      const hasSameUser = chatMessages.some(m => m.role === 'user' && m.text === inflightUser)
      if (!hasSameUser) {
        chatMessages.push({
          id: `inf-u-${chatMessages.length}`,
          role: 'user',
          text: inflightUser,
          ts: Date.now() / 1000
        })
      }
    }
    inflightAssistant = String(inflight.assistant || '').trim()
  }

  return {
    chatMessages,
    tools,
    inflightAssistant,
    running: Boolean(res?.running)
  }
}

function readImageFiles(fileList, onImages) {
  const files = Array.from(fileList || []).filter(f => f && String(f.type || '').startsWith('image/'))
  for (const file of files) {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result || '')
      if (!dataUrl) return
      onImages({
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: file.name || 'screenshot.png',
        dataUrl
      })
    }
    reader.readAsDataURL(file)
  }
}

async function deleteRunsRequest(ctx, runIds) {
  const ids = Array.from(new Set((runIds || []).map(x => String(x || '').trim()).filter(Boolean)))
  if (ids.length === 0) return { deleted: [] }
  try {
    return await ctx.rest('/runs/batch-delete', {
      method: 'POST',
      body: { run_ids: ids }
    })
  } catch (batchErr) {
    const msg = String(batchErr?.message || batchErr || '')
    if (!/404|405|not found|method not allowed/i.test(msg)) {
      throw batchErr
    }
    const deleted = []
    for (const rid of ids) {
      try {
        await ctx.rest(`/runs/${encodeURIComponent(rid)}/delete`, { method: 'POST' })
      } catch (_postErr) {
        await ctx.rest(`/runs/${encodeURIComponent(rid)}`, { method: 'DELETE' })
      }
      deleted.push(rid)
    }
    return { ok: true, deleted }
  }
}

async function deleteCardRequest(ctx, runId, cardId) {
  try {
    return await ctx.rest(`/runs/${encodeURIComponent(runId)}/cards/${encodeURIComponent(cardId)}/delete`, {
      method: 'POST'
    })
  } catch (err) {
    const msg = String(err?.message || err || '')
    if (!/404|405|not found|method not allowed/i.test(msg)) throw err
    return ctx.rest(`/runs/${encodeURIComponent(runId)}/cards/${encodeURIComponent(cardId)}`, {
      method: 'DELETE'
    })
  }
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

function useLiveSync(ctx) {
  const qc = useQueryClient()
  const timerRef = useRef(null)
  useEffect(() => {
    const off = ctx.onEvent('plugin.dev-swarm.updated', () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        qc.invalidateQueries({ queryKey: [ID] })
      }, 300)
    })
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      if (typeof off === 'function') off()
    }
  }, [ctx, qc])
}

function useRuns(ctx) {
  return useQuery({
    queryKey: [ID, 'runs'],
    queryFn: () => ctx.rest('/runs'),
    refetchInterval: 30_000,
    retry: 1
  })
}

function useRunDetail(ctx, runId) {
  return useQuery({
    queryKey: [ID, 'run', runId],
    queryFn: () => ctx.rest(`/runs/${encodeURIComponent(runId)}`),
    enabled: Boolean(runId),
    refetchInterval: 30_000,
    retry: 1
  })
}

function useRoles(ctx) {
  return useQuery({
    queryKey: [ID, 'roles'],
    queryFn: () => ctx.rest('/roles'),
    staleTime: 60_000,
    retry: 1
  })
}

function useLiveSubagents(runtimeSid, enabled) {
  return useQuery({
    queryKey: [ID, 'live-subagents', runtimeSid],
    queryFn: async () => {
      if (!runtimeSid) return { subagents: [] }
      return host.request('subagent.list', { session_id: runtimeSid }).catch(() => ({ subagents: [] }))
    },
    enabled: Boolean(runtimeSid && enabled),
    refetchInterval: 10_000,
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
      host.notify({ kind: 'error', message: String(err && err.message ? err.message : err) })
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

function CardTile({ card, liveInfo, isStalled, selected, multiChecked, onSelect, onToggleCheck }) {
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

  return jsxs('div', {
    role: 'button',
    tabIndex: 0,
    onClick: e => {
      haptic('tap')
      if (e.ctrlKey || e.metaKey) {
        onToggleCheck(card.id)
        return
      }
      onSelect(card)
    },
    onKeyDown: e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onSelect(card)
      }
    },
    style: { borderLeftColor: leftTone },
    className: [
      'group relative flex w-full shrink-0 cursor-pointer flex-col gap-2 overflow-hidden rounded-md border border-(--ui-stroke-tertiary,var(--border)) border-l-2 bg-(--ui-bg-elevated,var(--card)) p-2.5 text-left transition-colors hover:bg-primary/[0.06]',
      selected || multiChecked ? 'border-primary bg-primary/[0.05] ring-1 ring-primary/30' : ''
    ].join(' '),
    children: [
      jsxs('div', {
        className: 'flex w-full min-w-0 items-start gap-1.5',
        children: [
          jsx('div', {
            className: 'line-clamp-2 min-w-0 flex-1 break-words text-[0.8125rem] font-medium leading-snug text-foreground',
            children: card.title
          }),
          jsx('button', {
            type: 'button',
            title: multiChecked ? '取消勾选' : '勾选卡片（支持批量删除）',
            onClick: e => {
              e.stopPropagation()
              onToggleCheck(card.id)
            },
            className: [
              'mt-0.5 grid size-4 shrink-0 place-items-center rounded border text-[0.6rem] transition-opacity',
              multiChecked
                ? 'border-primary bg-primary text-primary-foreground opacity-100'
                : 'border-border bg-background/80 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
            ].join(' '),
            children: multiChecked ? '✓' : ''
          })
        ]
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

function RunSwitcher({ runs, activeRun, totalCards, onPickRun, onNewRun, onManageRuns }) {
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
          jsxs(DropdownMenuItem, {
            className: 'flex items-center gap-1.5 text-xs text-muted-foreground',
            onSelect: onManageRuns,
            children: [
              jsx(Codicon, { name: 'trash', size: '0.8rem' }),
              '管理 / 批量删除项目…'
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

function ManageRunsDialog({ ctx, open, onClose, runs, initialSelectedIds, onDeleted }) {
  const qc = useQueryClient()
  const [selectedIds, setSelectedIds] = useState(new Set())
  const [error, setError] = useState('')

  useEffect(() => {
    if (open) {
      setSelectedIds(new Set(initialSelectedIds || []))
      setError('')
    }
  }, [open, initialSelectedIds])

  const delMut = useMutation({
    mutationFn: ids => deleteRunsRequest(ctx, ids),
    onSuccess: (res, ids) => {
      haptic('tap')
      qc.invalidateQueries({ queryKey: [ID] })
      onDeleted?.(res?.deleted?.length ? res.deleted : ids)
      onClose()
      host.notify({ kind: 'info', message: `已删除 ${ids.length} 个项目` })
    },
    onError: err => {
      const msg = String(err?.message || err || '删除失败（若刚更新过插件请先重启 Hermes Desktop）')
      setError(msg)
      host.notify({ kind: 'error', message: msg })
    }
  })

  const toggle = id => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const allSelected = runs.length > 0 && selectedIds.size === runs.length

  return jsx(Dialog, {
    open,
    onOpenChange: v => {
      if (!v && !delMut.isPending) onClose()
    },
    children: jsxs(DialogContent, {
      className: 'w-[min(34rem,94vw)] max-w-none',
      children: [
        jsx(DialogHeader, {
          children: jsx(DialogTitle, { children: '管理 / 批量删除 Swarm 项目' })
        }),
        jsxs('div', {
          className: 'flex flex-col gap-2 text-xs',
          children: [
            jsxs('div', {
              className: 'flex items-center justify-between text-muted-foreground',
              children: [
                jsx('span', { children: `勾选要删除的 Swarm 项目（共 ${runs.length} 个）` }),
                runs.length > 0 &&
                  jsx(Button, {
                    size: 'xs',
                    variant: 'ghost',
                    onClick: () => setSelectedIds(allSelected ? new Set() : new Set(runs.map(r => r.id))),
                    children: allSelected ? '取消全选' : '全选'
                  })
              ]
            }),
            jsx(ScrollArea, {
              className: 'max-h-72 rounded-md border border-border',
              children: jsxs('div', {
                className: 'flex flex-col divide-y divide-border/60',
                children: runs.length === 0
                  ? [jsx('div', { className: 'py-6 text-center text-muted-foreground', children: '暂无项目' }, 'none')]
                  : runs.map(r => {
                      const checked = selectedIds.has(r.id)
                      const cnt = r.card_counts || { total: 0, active: 0, done: 0, blocked: 0 }
                      const tone = cnt.blocked > 0 ? 'bad' : cnt.active > 0 || r.phase === 'running' ? 'good' : 'muted'
                      return jsxs(
                        'label',
                        {
                          className: `flex cursor-pointer items-center gap-2.5 px-3 py-2 transition-colors hover:bg-muted/50 ${checked ? 'bg-destructive/5' : ''}`,
                          children: [
                            jsx(Checkbox, {
                              checked,
                              onCheckedChange: () => toggle(r.id)
                            }),
                            jsx(StatusDot, { tone }),
                            jsx('span', { className: 'min-w-0 flex-1 truncate font-medium text-foreground', children: r.title }),
                            jsx(Badge, { variant: 'muted', children: MODE_SHORT_LABELS[r.mode] || '协作' }),
                            jsx('span', { className: 'shrink-0 tabular-nums text-muted-foreground', children: `${cnt.done}/${cnt.total}` })
                          ]
                        },
                        r.id
                      )
                    })
              })
            }),
            jsx('div', {
              className: 'text-[0.6875rem] text-muted-foreground',
              children: '说明：仅清理 Swarm 任务板记录（卡片、协作流与合并队列），不会删除你的代码仓库或主会话历史。'
            }),
            error &&
              jsx('div', {
                className: 'rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-destructive',
                children: error
              })
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', size: 'sm', disabled: delMut.isPending, onClick: onClose, children: '取消' }),
            jsx(Button, {
              variant: 'destructive',
              size: 'sm',
              disabled: selectedIds.size === 0 || delMut.isPending,
              onClick: () => delMut.mutate(Array.from(selectedIds)),
              children: delMut.isPending ? '删除中…' : `删除所选 (${selectedIds.size})`
            })
          ]
        })
      ]
    })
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
    refetchInterval: liveInfo ? 5000 : false,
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
    },
    onError: err => host.notify({ kind: 'error', message: String(err?.message || err) })
  })

  const deleteMut = useMutation({
    mutationFn: () => deleteCardRequest(ctx, runId, card.id),
    onSuccess: () => {
      haptic('tap')
      qc.invalidateQueries({ queryKey: [ID] })
      onClose()
      host.notify({ kind: 'info', message: '已删除任务卡。' })
    },
    onError: err => host.notify({ kind: 'error', message: String(err?.message || err) })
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
                children: deleteMut.isPending ? '删除中…' : '删除'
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

function TeamTriageColumn({
  ctx,
  activeRun,
  boardMessages,
  cards,
  onSelectCardId,
  onRunCreated,
  onOpenExternal,
  onOpenLogs,
  onToolLogsChange
}) {
  const qc = useQueryClient()
  const [draft, setDraft] = useState('')
  const [draftMode, setDraftMode] = useState('collab')
  const [feedFilter, setFeedFilter] = useState('all') // 'all' | 'team' | 'chat'
  const [pendingImages, setPendingImages] = useState([])
  const [chatSid, setChatSid] = useState({ runtimeSid: '', storedSid: '', boundRunId: '' })
  const [chatMessages, setChatMessages] = useState([])
  const [streamingText, setStreamingText] = useState('')
  const [isStreaming, setIsStreaming] = useState(false)
  const [resuming, setResuming] = useState(false)
  const [sending, setSending] = useState(false)
  const [chatError, setChatError] = useState('')
  const [toolCount, setToolCount] = useState(0)

  const chatSidRef = useRef(chatSid)
  chatSidRef.current = chatSid
  const streamingRef = useRef('')
  const flushTimerRef = useRef(null)
  const loadedStoredRef = useRef('')
  const fileInputRef = useRef(null)
  const bottomRef = useRef(null)

  const cardById = useMemo(() => {
    const m = {}
    for (const c of cards) m[c.id] = c
    return m
  }, [cards])

  const appendToolEntries = useCallback(
    entries => {
      if (!entries || entries.length === 0) return
      setToolCount(prev => prev + entries.length)
      onToolLogsChange?.(prev => [...prev, ...entries].slice(-200))
    },
    [onToolLogsChange]
  )

  const syncFromStoredSession = useCallback(
    storedKey => {
      if (!storedKey) return Promise.resolve()
      return host
        .request('session.resume', { session_id: storedKey })
        .then(res => {
          if (chatSidRef.current.storedSid && chatSidRef.current.storedSid !== storedKey) return
          const state = normalizeResumeState(res)
          setChatMessages(state.chatMessages)
          onToolLogsChange?.(state.tools)
          setToolCount(state.tools.length)
          if (state.inflightAssistant && !streamingRef.current) {
            streamingRef.current = state.inflightAssistant
            setStreamingText(state.inflightAssistant)
          }
          setIsStreaming(state.running)
        })
        .catch(() => {})
    },
    [onToolLogsChange]
  )

  useEffect(() => {
    if (!activeRun) {
      loadedStoredRef.current = ''
      setChatSid({ runtimeSid: '', storedSid: '', boundRunId: '' })
      setChatMessages([])
      onToolLogsChange?.([])
      setToolCount(0)
      streamingRef.current = ''
      setStreamingText('')
      setIsStreaming(false)
      return
    }

    const storedKey = String(activeRun.controller_session_key || '').trim()
    if (!storedKey) {
      loadedStoredRef.current = ''
      setChatSid({ runtimeSid: '', storedSid: '', boundRunId: activeRun.id })
      setChatMessages([])
      onToolLogsChange?.([])
      setToolCount(0)
      streamingRef.current = ''
      setStreamingText('')
      setIsStreaming(false)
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
        setChatMessages(state.chatMessages)
        onToolLogsChange?.(state.tools)
        setToolCount(state.tools.length)
        streamingRef.current = state.inflightAssistant
        setStreamingText(state.inflightAssistant)
        setIsStreaming(state.running)
      })
      .catch(err => {
        if (cancelled) return
        setChatError(`恢复记录失败：${err?.message || err}`)
      })
      .finally(() => {
        if (!cancelled) setResuming(false)
      })

    return () => {
      cancelled = true
    }
  }, [activeRun?.id, activeRun?.controller_session_key, onToolLogsChange])

  // Real-time event listener with 150ms delta throttle; ZERO tool rows leak into Triage column.
  useEffect(() => {
    const matchSid = ev => {
      const target = chatSidRef.current.runtimeSid
      return Boolean(target && ev && ev.session_id === target)
    }

    const flushDelta = () => {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      setStreamingText(streamingRef.current)
    }

    const offs = [
      ctx.onEvent('message.start', ev => {
        if (!matchSid(ev)) return
        setIsStreaming(true)
        setChatError('')
        streamingRef.current = ''
        flushDelta()
      }),
      ctx.onEvent('message.delta', ev => {
        if (!matchSid(ev)) return
        const chunk = typeof ev.payload?.text === 'string' ? ev.payload.text : ''
        if (!chunk) return
        setIsStreaming(true)
        streamingRef.current += chunk
        if (!flushTimerRef.current) {
          flushTimerRef.current = setTimeout(() => {
            flushTimerRef.current = null
            setStreamingText(streamingRef.current)
          }, 150)
        }
      }),
      ctx.onEvent('message.interim', ev => {
        if (!matchSid(ev)) return
        const txt = String(ev.payload?.text || '').trim()
        streamingRef.current = ''
        flushDelta()
        if (txt) {
          setChatMessages(prev => {
            const last = prev[prev.length - 1]
            if (last && last.role === 'assistant' && last.text === txt) return prev
            return [...prev, { id: `int-${Date.now()}-${Math.random()}`, role: 'assistant', text: txt, ts: Date.now() / 1000 }]
          })
        }
      }),
      ctx.onEvent('tool.complete', ev => {
        if (!matchSid(ev)) return
        const name = String(ev.payload?.name || 'tool')
        const context = String(ev.payload?.preview || ev.payload?.context || '')
        appendToolEntries([{ id: `tl-${Date.now()}-${Math.random()}`, name, context, ts: Date.now() / 1000 }])
        if (name.startsWith('devswarm_')) {
          qc.invalidateQueries({ queryKey: [ID] })
        }
      }),
      ctx.onEvent('message.complete', ev => {
        if (!matchSid(ev)) return
        const finalText = String(ev.payload?.text || ev.payload?.rendered || streamingRef.current || '').trim()
        streamingRef.current = ''
        flushDelta()
        setIsStreaming(false)
        if (finalText) {
          setChatMessages(prev => {
            const last = prev[prev.length - 1]
            if (last && last.role === 'assistant' && last.text === finalText) return prev
            return [...prev, { id: `done-${Date.now()}-${Math.random()}`, role: 'assistant', text: finalText, ts: Date.now() / 1000 }]
          })
        } else if (chatSidRef.current.storedSid) {
          void syncFromStoredSession(chatSidRef.current.storedSid)
        }
        qc.invalidateQueries({ queryKey: [ID] })
      }),
      ctx.onEvent('error', ev => {
        if (!matchSid(ev)) return
        streamingRef.current = ''
        flushDelta()
        setIsStreaming(false)
        setChatError(String(ev.payload?.message || ev.payload?.error || '架构师回复中断'))
      })
    ]

    return () => {
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current)
      for (const off of offs) {
        if (typeof off === 'function') off()
      }
    }
  }, [ctx, qc, appendToolEntries, syncFromStoredSession])

  // Merge conversation turns + live team handoff/review comments chronologically.
  const triageTimeline = useMemo(() => {
    const items = []
    if (feedFilter !== 'team') {
      for (const m of chatMessages) {
        items.push({
          type: 'chat',
          key: m.id,
          ts: Number(m.ts || 0),
          seq: 0,
          message: m
        })
      }
    }
    if (feedFilter !== 'chat') {
      for (const bm of boardMessages || []) {
        if (!bm || bm.kind === 'system') continue
        if (bm.author === 'human' && String(bm.body || '').startsWith('Created swarm run')) continue
        items.push({
          type: 'team',
          key: `bm-${bm.seq}`,
          ts: Number(bm.created_at || 0),
          seq: Number(bm.seq || 0),
          comment: bm
        })
      }
    }
    items.sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq))
    return items
  }, [chatMessages, boardMessages, feedFilter])

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [triageTimeline.length, streamingText])

  const addImages = useCallback(fileList => {
    readImageFiles(fileList, img => {
      setPendingImages(prev => [...prev.slice(-4), img])
    })
  }, [])

  const handleSend = useCallback(async () => {
    const raw = draft.trim()
    const imgs = [...pendingImages]
    if ((!raw && imgs.length === 0) || sending) return
    setSending(true)
    setChatError('')
    haptic('tap')

    try {
      let rtSid = chatSidRef.current.runtimeSid
      let storedSid = chatSidRef.current.storedSid
      const needNewRun = !activeRun
      const parsed = parseSwarmInput(raw || '请结合我发送的截图分析当前问题并拆解给团队处理', draftMode)

      if (!rtSid) {
        const createdSession = await host.request('session.create', {
          title: (parsed.goal || raw || 'Swarm 图片讨论').slice(0, 48)
        })
        rtSid = String(createdSession?.session_id || '')
        storedSid = String(createdSession?.stored_session_id || '')
        if (!rtSid) throw new Error('未能创建架构师会话')
        loadedStoredRef.current = storedSid
      }

      if (imgs.length > 0) {
        for (const img of imgs) {
          const attached = await host.request('image.attach_bytes', {
            session_id: rtSid,
            content_base64: img.dataUrl,
            filename: img.name
          })
          if (attached && attached.attached === false) {
            throw new Error(attached.message || `图片上传失败：${img.name}`)
          }
        }
      }

      let promptText = raw || '请结合我发送的截图进行分析并安排团队处理'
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
        if (!createdRun || !createdRun.id) throw new Error('创建 Swarm 项目失败')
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
        if (cards.length === 0 && chatMessages.length === 0) {
          promptText = buildArchitectEnvelope(activeRun, storedSid, promptText)
        }
      }

      setDraft('')
      setPendingImages([])
      setChatMessages(prev => [
        ...prev,
        {
          id: `u-${Date.now()}`,
          role: 'user',
          text: stripSwarmEnvelope(raw || `[发送了 ${imgs.length} 张截图]`),
          images: imgs.map(i => i.dataUrl),
          ts: Date.now() / 1000
        }
      ])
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
  }, [draft, pendingImages, sending, activeRun, draftMode, cards.length, chatMessages.length, ctx, qc, onRunCreated])

  const effectiveStoredSid = chatSid.storedSid || (activeRun ? activeRun.controller_session_key : '')

  return jsxs('div', {
    onDragOver: e => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault()
    },
    onDrop: e => {
      const files = e.dataTransfer?.files
      if (files && files.length > 0) {
        e.preventDefault()
        addImages(files)
      }
    },
    className: 'flex h-full w-88 shrink-0 flex-col rounded-lg bg-[color-mix(in_srgb,var(--ui-bg-quinary,var(--muted))_55%,transparent)] p-2',
    children: [
      jsxs('header', {
        className: 'mb-1.5 flex h-5 shrink-0 items-center gap-1.5 px-1',
        children: [
          jsx('span', { className: 'size-1.5 shrink-0 rounded-full', style: { backgroundColor: '#6366f1' } }),
          jsx('span', { className: 'truncate text-[0.6875rem] font-medium text-(--ui-text-tertiary,var(--muted-foreground))', children: '团队分诊 · 交流' }),
          isStreaming && jsx(GlyphSpinner, { ariaLabel: '协作中', className: 'text-xs text-primary' }),
          jsxs('div', {
            className: 'ml-auto flex shrink-0 items-center gap-0.5',
            children: [
              jsx(Button, {
                size: 'xs',
                variant: 'ghost',
                className: 'h-5 px-1.5 text-[0.625rem] text-muted-foreground',
                onClick: onOpenLogs,
                children: `日志 (${toolCount})`
              }),
              effectiveStoredSid &&
                jsx(Button, {
                  size: 'icon-xs',
                  variant: 'ghost',
                  className: 'size-5',
                  title: '同步会话记录',
                  onClick: () => void syncFromStoredSession(effectiveStoredSid),
                  children: jsx(Codicon, { name: 'refresh', size: '0.7rem' })
                }),
              effectiveStoredSid &&
                jsx(Button, {
                  size: 'icon-xs',
                  variant: 'ghost',
                  className: 'size-5',
                  title: '全屏会话打开',
                  onClick: () => onOpenExternal(effectiveStoredSid),
                  children: jsx(Codicon, { name: 'link-external', size: '0.7rem' })
                })
            ]
          })
        ]
      }),
      jsxs('div', {
        className: 'mb-1.5 flex shrink-0 items-center gap-1 px-0.5',
        children: [
          ['all', '全部交流'],
          ['team', '成员交接'],
          ['chat', '仅对话']
        ].map(([fid, flabel]) =>
          jsx(
            Button,
            {
              size: 'xs',
              variant: feedFilter === fid ? 'secondary' : 'ghost',
              className: 'h-5 px-2 text-[0.625rem]',
              onClick: () => setFeedFilter(fid),
              children: flabel
            },
            fid
          )
        )
      }),
      jsxs('div', {
        className: 'flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5',
        children: [
          resuming &&
            jsxs('div', {
              className: 'flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground',
              children: [jsx(GlyphSpinner, {}), '正在恢复记录…']
            }),
          !resuming &&
            triageTimeline.length === 0 &&
            !streamingText &&
            jsxs('div', {
              className: 'rounded-md border border-dashed border-(--ui-stroke-tertiary,var(--border)) bg-(--ui-bg-elevated,var(--card))/60 p-3 text-[0.6875rem] leading-relaxed text-muted-foreground',
              children: [
                jsx('div', { className: 'mb-1 font-medium text-foreground', children: '真实团队协作分诊泳道' }),
                jsx('div', {
                  children: activeRun
                    ? '你可以随时在此发送指令或粘贴/拖拽截图给架构师；所有成员的认领、汇报、审查打回与交接评论都会同步呈现在这里（底层工具调用已收纳进右上角「日志」）。'
                    : '直接在这里输入需求或粘贴截图（也可以点右上角「+ 新建项目」），架构师会自动拆解卡片并调度团队成员协作。'
                })
              ]
            }),
          triageTimeline.map(entry => {
            if (entry.type === 'team') {
              const cm = entry.comment
              const rm = ROLE_META[cm.author] || { badge: '?', label: cm.author, chipClass: 'bg-primary/10 text-primary' }
              const cardObj = cm.card_id ? cardById[cm.card_id] : null
              const kindTxt = KIND_LABELS[cm.kind] || cm.kind
              return jsxs(
                'div',
                {
                  className: 'flex flex-col gap-1.5 rounded-md border border-(--ui-stroke-tertiary,var(--border)) bg-(--ui-bg-elevated,var(--card)) p-2.5 text-xs',
                  children: [
                    jsxs('div', {
                      className: 'flex items-center justify-between gap-1.5',
                      children: [
                        jsxs('div', {
                          className: 'flex min-w-0 items-center gap-1.5',
                          children: [
                            jsx('span', {
                              className: `inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-[0.625rem] font-semibold ${rm.chipClass}`,
                              children: rm.badge
                            }),
                            jsx('span', { className: 'truncate font-medium text-foreground', children: rm.label }),
                            jsx(Badge, {
                              variant: cm.kind === 'blocker' ? 'destructive' : cm.kind === 'verdict' ? 'warn' : 'muted',
                              children: kindTxt
                            })
                          ]
                        }),
                        jsxs('div', {
                          className: 'flex shrink-0 items-center gap-1.5 text-[0.625rem] text-muted-foreground',
                          children: [
                            cardObj &&
                              jsx('button', {
                                type: 'button',
                                onClick: () => onSelectCardId(cardObj.id),
                                className: 'font-mono text-primary hover:underline',
                                children: cardObj.id.slice(-6)
                              }),
                            jsx('span', { children: formatClock(cm.created_at) })
                          ]
                        })
                      ]
                    }),
                    jsx(MarkdownBox, { text: cm.body, className: 'text-[0.75rem] leading-relaxed text-foreground/90' })
                  ]
                },
                entry.key
              )
            }

            const msg = entry.message
            if (msg.role === 'user') {
              return jsxs(
                'div',
                {
                  className: 'ml-6 self-end rounded-md border border-primary/20 bg-primary/10 px-2.5 py-2 text-xs text-foreground',
                  children: [
                    msg.images &&
                      msg.images.length > 0 &&
                      jsxs('div', {
                        className: 'mb-1.5 flex flex-wrap gap-1.5',
                        children: msg.images.map((src, idx) =>
                          jsx(
                            'img',
                            {
                              src,
                              alt: '截图附件',
                              className: 'h-16 w-16 rounded border border-border object-cover'
                            },
                            idx
                          )
                        )
                      }),
                    jsx('div', { className: 'whitespace-pre-wrap break-words leading-relaxed', children: msg.text })
                  ]
                },
                entry.key
              )
            }

            return jsxs(
              'div',
              {
                className: 'flex flex-col gap-1 rounded-md border border-(--ui-stroke-tertiary,var(--border)) bg-(--ui-bg-elevated,var(--card)) p-2.5 text-xs',
                children: [
                  jsxs('div', {
                    className: 'flex items-center justify-between gap-1.5',
                    children: [
                      jsxs('div', {
                        className: 'flex items-center gap-1.5',
                        children: [
                          jsx('span', {
                            className: `inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-[0.625rem] font-semibold ${ROLE_META.architect.chipClass}`,
                            children: 'A'
                          }),
                          jsx('span', { className: 'font-medium text-foreground', children: '架构师' })
                        ]
                      }),
                      jsx('span', { className: 'text-[0.625rem] text-muted-foreground', children: formatClock(msg.ts) })
                    ]
                  }),
                  jsx(MarkdownBox, { text: msg.text, className: 'text-[0.75rem] leading-relaxed' })
                ]
              },
              entry.key
            )
          }),
          streamingText &&
            jsxs('div', {
              className: 'flex flex-col gap-1 rounded-md border border-primary/30 bg-(--ui-bg-elevated,var(--card)) p-2.5 text-xs',
              children: [
                jsxs('div', {
                  className: 'flex items-center gap-1.5',
                  children: [
                    jsx('span', {
                      className: `inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-[0.625rem] font-semibold ${ROLE_META.architect.chipClass}`,
                      children: 'A'
                    }),
                    jsx('span', { className: 'font-medium text-foreground', children: '架构师' }),
                    jsx(GlyphSpinner, { className: 'text-primary' })
                  ]
                }),
                jsx(MarkdownBox, { text: streamingText, className: 'text-[0.75rem] leading-relaxed' })
              ]
            }),
          isStreaming &&
            !streamingText &&
            jsxs('div', {
              className: 'flex items-center gap-1.5 px-1 py-1 text-[0.6875rem] text-muted-foreground',
              children: [jsx(GlyphSpinner, { className: 'text-primary' }), '架构师与团队成员协作中…']
            }),
          chatError &&
            jsx('div', {
              className: 'rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[0.6875rem] text-destructive',
              children: chatError
            }),
          jsx('div', { ref: bottomRef })
        ]
      }),
      jsxs('div', {
        className: 'mt-2 flex shrink-0 flex-col gap-1.5 border-t border-border/60 pt-2',
        children: [
          !activeRun &&
            jsxs('div', {
              className: 'flex items-center justify-between gap-2',
              children: [
                jsx('span', { className: 'text-[0.625rem] text-muted-foreground', children: '初始模式' }),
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
          pendingImages.length > 0 &&
            jsx('div', {
              className: 'flex flex-wrap gap-1.5',
              children: pendingImages.map(img =>
                jsxs(
                  'div',
                  {
                    className: 'relative rounded border border-border bg-background p-0.5',
                    children: [
                      jsx('img', { src: img.dataUrl, alt: img.name, className: 'h-12 w-12 rounded-sm object-cover' }),
                      jsx('button', {
                        type: 'button',
                        title: '移除图片',
                        onClick: () => setPendingImages(prev => prev.filter(x => x.id !== img.id)),
                        className: 'absolute -top-1.5 -right-1.5 grid size-4 place-items-center rounded-full bg-destructive text-[0.6rem] text-destructive-foreground shadow-xs',
                        children: '×'
                      })
                    ]
                  },
                  img.id
                )
              )
            }),
          jsx('input', {
            ref: fileInputRef,
            type: 'file',
            accept: 'image/*',
            multiple: true,
            className: 'hidden',
            onChange: e => {
              if (e.target.files) addImages(e.target.files)
              e.target.value = ''
            }
          }),
          jsx(Textarea, {
            rows: 2,
            className: 'bg-(--ui-bg-elevated,var(--background)) text-xs',
            value: draft,
            onChange: e => setDraft(e.target.value),
            onPaste: e => {
              const items = e.clipboardData?.items
              if (!items) return
              const imgFiles = []
              for (const item of Array.from(items)) {
                if (item.kind === 'file' && String(item.type || '').startsWith('image/')) {
                  const f = item.getAsFile()
                  if (f) imgFiles.push(f)
                }
              }
              if (imgFiles.length > 0) {
                e.preventDefault()
                addImages(imgFiles)
              }
            },
            onKeyDown: e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                e.preventDefault()
                handleSend()
              }
            },
            placeholder: '发分诊指令、回复澄清或 Ctrl+V 粘贴截图…'
          }),
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsxs(Button, {
                type: 'button',
                size: 'xs',
                variant: 'ghost',
                onClick: () => fileInputRef.current?.click(),
                children: [jsx(Codicon, { name: 'file-media', size: '0.75rem' }), '图片']
              }),
              jsx('span', {
                className: 'truncate text-[0.625rem] text-muted-foreground',
                children: '支持粘贴 / 拖拽截图'
              }),
              jsx(Button, {
                size: 'xs',
                disabled: (!draft.trim() && pendingImages.length === 0) || sending,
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
  const [selectedCardIds, setSelectedCardIds] = useState(() => new Set())
  const [roleFilter, setRoleFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [colOverrides, setColOverrides] = useState({})
  const [newCardOpen, setNewCardOpen] = useState(false)
  const [newRunOpen, setNewRunOpen] = useState(false)
  const [manageRunsState, setManageRunsState] = useState({ open: false, initialIds: [] })
  const [toolLogs, setToolLogs] = useState([])

  const selectRun = useCallback(
    v => {
      setPickedRunId(v)
      ctx.storage?.set?.('pickedRunId', v)
      setSelectedCardId('')
      setSelectedCardIds(new Set())
      setColOverrides({})
    },
    [ctx]
  )

  const activeRunId = useMemo(() => {
    if (pickedRunId && runs.some(r => r.id === pickedRunId)) return pickedRunId
    return runs.length > 0 ? runs[0].id : ''
  }, [pickedRunId, runs])

  const detailQuery = useRunDetail(ctx, activeRunId)
  const run = detailQuery.data && detailQuery.data.run
  const cards = useMemo(() => (detailQuery.data && detailQuery.data.cards) || [], [detailQuery.data])
  const messages = useMemo(() => (detailQuery.data && detailQuery.data.messages) || [], [detailQuery.data])
  const merges = useMemo(() => (detailQuery.data && detailQuery.data.merges) || [], [detailQuery.data])
  const stalledSet = useMemo(
    () => new Set((detailQuery.data && detailQuery.data.stalled_card_ids) || []),
    [detailQuery.data]
  )

  const hasInFlightCards = useMemo(
    () => cards.some(c => c.status === 'developing' || (c.status === 'review' && Boolean(c.verifier_subagent_id))),
    [cards]
  )
  const liveQuery = useLiveSubagents(runtimeSid, hasInFlightCards)

  const liveBySubId = useMemo(() => {
    const map = {}
    const list = (liveQuery.data && liveQuery.data.subagents) || []
    for (const item of list) {
      if (item && item.subagent_id) map[item.subagent_id] = item
    }
    return map
  }, [liveQuery.data])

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

  const bulkDeleteCardsMut = useMutation({
    mutationFn: async ids => {
      for (const cid of ids) {
        await deleteCardRequest(ctx, activeRunId, cid)
      }
      return ids
    },
    onSuccess: ids => {
      haptic('tap')
      setSelectedCardIds(new Set())
      if (ids.includes(selectedCardId)) setSelectedCardId('')
      qc.invalidateQueries({ queryKey: [ID] })
      host.notify({ kind: 'info', message: `已删除 ${ids.length} 张卡片` })
    },
    onError: err => {
      host.notify({ kind: 'error', message: String(err?.message || err || '批量删除失败') })
    }
  })

  const roles = (rolesQuery.data && rolesQuery.data.roles) || []
  const boardHasWork = cards.length > 0

  const toggleColumn = (colId, isCurrentlyCollapsed) => {
    setColOverrides(prev => ({ ...prev, [colId]: isCurrentlyCollapsed ? 'expanded' : 'collapsed' }))
  }

  const toggleCardCheck = useCallback(cardId => {
    setSelectedCardIds(prev => {
      const next = new Set(prev)
      if (next.has(cardId)) next.delete(cardId)
      else next.add(cardId)
      return next
    })
  }, [])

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
              onManageRuns: () => setManageRunsState({ open: true, initialIds: [] })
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
                    jsx(TabsTrigger, { value: 'logs', className: 'h-5.5 px-2.5 text-xs', children: `操作日志 (${toolLogs.length})` }),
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
                      title: `选中删除「${r.title}」`,
                      className: 'grid size-4 shrink-0 place-items-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/15 hover:text-destructive group-hover/pill:opacity-100 focus-visible:opacity-100',
                      onClick: e => {
                        e.stopPropagation()
                        setManageRunsState({ open: true, initialIds: [r.id] })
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
              onClick: () => setManageRunsState({ open: true, initialIds: [] }),
              children: [jsx(Codicon, { name: 'checklist', size: '0.7rem' }), '管理 / 删项目']
            })
          ]
        }),
      jsxs('div', {
        className: 'flex min-h-0 flex-1 overflow-hidden',
        children: [
          tab === 'kanban' &&
            jsxs('div', {
              className: 'flex min-h-0 flex-1 gap-2 overflow-x-auto px-4 pt-3 pb-3',
              children: [
                jsx(TeamTriageColumn, {
                  ctx,
                  activeRun: run,
                  boardMessages: messages,
                  cards,
                  onSelectCardId: id => setSelectedCardId(id),
                  onRunCreated: id => {
                    selectRun(id)
                    setTab('kanban')
                  },
                  onOpenExternal: openControllerSession,
                  onOpenLogs: () => setTab('logs'),
                  onToolLogsChange: setToolLogs
                }),
                run &&
                  COLUMNS.map(col => {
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
                                        multiChecked: selectedCardIds.has(card.id),
                                        onSelect: c => setSelectedCardId(c.id),
                                        onToggleCheck: toggleCardCheck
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
              ]
            }),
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
          tab === 'logs' &&
            jsx(ScrollArea, {
              className: 'min-h-0 flex-1 px-5 py-4',
              children: toolLogs.length === 0
                ? jsx(EmptyState, { title: '暂无底层工具调用日志', description: '架构师调用工具的具体操作轨迹会自动收纳在这里，不干扰左侧分诊沟通流。' })
                : jsxs('div', {
                    className: 'mx-auto flex max-w-4xl flex-col gap-1.5 font-mono text-xs',
                    children: toolLogs.map((tl, idx) =>
                      jsxs(
                        'div',
                        {
                          className: 'flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-[0.6875rem]',
                          children: [
                            jsx(StatusDot, { tone: 'good' }),
                            jsx('span', { className: 'shrink-0 font-semibold text-foreground', children: tl.name }),
                            tl.context && jsx('span', { className: 'min-w-0 flex-1 truncate text-muted-foreground', children: tl.context }),
                            tl.ts && jsx('span', { className: 'shrink-0 text-[0.625rem] text-muted-foreground/70', children: formatClock(tl.ts) })
                          ]
                        },
                        `${tl.id}-${idx}`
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
      }),
      tab === 'kanban' &&
        selectedCardIds.size > 0 &&
        jsxs('div', {
          className: 'pointer-events-auto fixed bottom-5 left-1/2 z-30 flex -translate-x-1/2 items-center gap-3 rounded-full border border-border bg-card px-4 py-1.5 text-xs shadow-lg',
          children: [
            jsx('span', { className: 'font-medium text-foreground', children: `已选 ${selectedCardIds.size} 张卡片` }),
            jsx(Button, {
              size: 'xs',
              variant: 'destructive',
              disabled: bulkDeleteCardsMut.isPending,
              onClick: () => bulkDeleteCardsMut.mutate(Array.from(selectedCardIds)),
              children: bulkDeleteCardsMut.isPending ? '删除中…' : '批量删除'
            }),
            jsx(Button, {
              size: 'xs',
              variant: 'ghost',
              onClick: () => setSelectedCardIds(new Set()),
              children: '取消选择'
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
      jsx(ManageRunsDialog, {
        ctx,
        open: manageRunsState.open,
        onClose: () => setManageRunsState({ open: false, initialIds: [] }),
        runs,
        initialSelectedIds: manageRunsState.initialIds,
        onDeleted: deletedIds => {
          if (deletedIds.includes(pickedRunId)) {
            setPickedRunId('')
            ctx.storage?.set?.('pickedRunId', '')
          }
          setSelectedCardId('')
          setSelectedCardIds(new Set())
        }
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
