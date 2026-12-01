/**
 * Dev Swarm — Native Hermes Desktop War Room Plugin (v0.4).
 *
 * Plain ESM (zero-build, no JSX syntax): imports strictly `@hermes/plugin-sdk`,
 * `react`, and `react/jsx-runtime`.
 *
 * Unified pure-panel workspace at `/dev-swarm`:
 *   - Left split pane: Embedded live streaming Architect chat (`session.create` /
 *     `session.resume` / `prompt.submit` + `ctx.onEvent` + `MessageTextContent`)
 *   - Right split pane: Native-Kanban-grade auto-collapsing board, contract &
 *     merge queue, team feed, role routing, and card inspection drawer.
 */

import {
  Badge,
  Button,
  EmptyState,
  GlyphSpinner,
  MessageTextContent,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  ScrollArea,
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
  { id: 'contract', title: '待契约 / 就绪', tone: 'muted', dotColor: 'var(--ui-text-tertiary, #64748b)' },
  { id: 'developing', title: '开发中', tone: 'good', dotColor: '#3b82f6' },
  { id: 'review', title: '审查测试', tone: 'warn', dotColor: '#f59e0b' },
  { id: 'blocked', title: '受阻 / 中断', tone: 'bad', dotColor: '#ef4444' },
  { id: 'done', title: '已完成', tone: 'good', dotColor: '#10b981' }
]

const STATUS_STRIPE = {
  contract: 'border-l-2 border-l-sky-500',
  developing: 'border-l-2 border-l-blue-500',
  review: 'border-l-2 border-l-amber-500',
  blocked: 'border-l-2 border-l-destructive',
  interrupted: 'border-l-2 border-l-destructive',
  done: 'border-l-2 border-l-emerald-500'
}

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

function openControllerSession(sessionKey) {
  haptic('tap')
  if (sessionKey && typeof host.openSession === 'function') {
    host.openSession(sessionKey).catch(() => host.navigate('/'))
    return
  }
  host.navigate('/')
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
              children: '打开工作台'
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
  const dotTone = isStalled || isBlocked ? 'bad' : isLive || isVerifying ? 'good' : card.status === 'done' ? 'good' : 'muted'
  const elapsed = formatElapsed(card.last_activity_at)
  const stripeClass = STATUS_STRIPE[card.status] || ''
  const preview = plainPreview(card.blocked_reason || card.last_rejection_reason || card.summary || card.goal)
  const shortId = String(card.id || '').slice(-6)

  return jsxs('button', {
    type: 'button',
    onClick: () => {
      haptic('tap')
      onSelect(card)
    },
    className: [
      'group relative flex w-full min-w-0 flex-col gap-2 overflow-hidden rounded-md border border-(--ui-stroke-tertiary,var(--border)) bg-(--ui-bg-elevated,var(--card)) p-2.5 text-left shadow-xs transition-colors hover:bg-primary/[0.06]',
      stripeClass,
      selected ? 'border-primary ring-1 ring-primary/30' : ''
    ].join(' '),
    children: [
      jsxs('div', {
        className: 'flex w-full min-w-0 items-center justify-between gap-1.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 flex-1 items-center gap-1.5',
            children: [
              jsx('span', {
                className: `inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[0.6875rem] font-semibold ${roleInfo.chipClass}`,
                children: roleInfo.badge
              }),
              jsx('span', {
                className: 'min-w-0 flex-1 truncate text-[0.8125rem] font-medium leading-snug text-foreground',
                children: card.title
              })
            ]
          }),
          jsx('span', {
            className: 'shrink-0 tabular-nums text-[0.625rem] text-muted-foreground',
            children: `W${card.wave}${elapsed ? ` · ${elapsed}` : ''}`
          })
        ]
      }),
      preview &&
        jsx('div', {
          className: 'w-full min-w-0 break-words line-clamp-2 text-[0.6875rem] leading-snug text-(--ui-text-tertiary,var(--muted-foreground))',
          children: preview
        }),
      jsxs('div', {
        className: 'flex w-full min-w-0 items-center justify-between gap-1.5 pt-0.5 text-[0.625rem]',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 flex-1 items-center gap-1.5',
            children: [
              jsx(StatusDot, { tone: dotTone }),
              jsx('span', {
                className: 'min-w-0 truncate text-muted-foreground',
                children: isLive && liveInfo.last_tool
                  ? `${liveInfo.last_tool} · ${liveInfo.tool_count || 0}`
                  : isVerifying
                    ? 'V 审查验证中…'
                    : isLive
                      ? '运行中…'
                      : card.status === 'interrupted'
                        ? '进程中断（可恢复）'
                        : roleInfo.label
              })
            ]
          }),
          jsxs('div', {
            className: 'flex shrink-0 items-center gap-1',
            children: [
              isStalled && jsx(Badge, { variant: 'destructive', children: '超时告警' }),
              card.rejections > 0 && jsx(Badge, { variant: 'warn', children: `打回 ${card.rejections}` }),
              jsx('span', { className: 'font-mono text-[0.625rem] text-muted-foreground/70', children: shortId })
            ]
          })
        ]
      })
    ]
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
    className: 'flex h-full w-96 max-w-full shrink-0 flex-col border-l border-border bg-card',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2 border-b border-border px-3 py-2.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx(Badge, { variant: 'default', children: `${roleInfo.badge} · ${roleInfo.label}` }),
              jsx('span', { className: 'truncate text-xs font-semibold text-foreground', children: card.title })
            ]
          }),
          jsx(Button, { size: 'xs', variant: 'ghost', onClick: onClose, children: '关闭' })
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

function ArchitectChatPane({ ctx, activeRun, cardCount, onRunCreated, onOpenExternal, onCollapse, newRunTrigger }) {
  const qc = useQueryClient()
  const [draft, setDraft] = useState('')
  const [draftMode, setDraftMode] = useState('collab')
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
  const inputRef = useRef(null)

  const startFreshDraft = useCallback(() => {
    setDetachedNewChat(true)
    loadedStoredRef.current = ''
    setChatSid({ runtimeSid: '', storedSid: '', boundRunId: '' })
    setMessages([])
    setStreamingText('')
    streamingRef.current = ''
    setIsStreaming(false)
    setActiveTool(null)
    setChatError('')
    setTimeout(() => inputRef.current?.focus?.(), 40)
  }, [])

  useEffect(() => {
    if (newRunTrigger > 0) {
      startFreshDraft()
    }
  }, [newRunTrigger, startFreshDraft])

  // Sync with selected run's controller_session_key when not in explicit new-chat draft mode.
  useEffect(() => {
    if (detachedNewChat) return
    if (!activeRun) {
      loadedStoredRef.current = ''
      setChatSid({ runtimeSid: '', storedSid: '', boundRunId: '' })
      setMessages([])
      setStreamingText('')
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
        setChatSid({ runtimeSid: rtSid, storedSid: storedKey, boundRunId: activeRun.id })
        const rawMsgs = Array.isArray(res?.messages) ? res.messages : []
        const normalized = []
        for (let i = 0; i < rawMsgs.length; i++) {
          const m = rawMsgs[i]
          if (!m) continue
          if (m.role === 'user' || m.role === 'assistant') {
            const txt = String(m.text || m.content || '').trim()
            if (txt) normalized.push({ id: `m-${i}-${m.row_id || i}`, role: m.role, text: txt })
          } else if (m.role === 'tool' && m.name) {
            normalized.push({ id: `t-${i}`, role: 'tool', name: m.name, context: m.context || '' })
          }
        }
        setMessages(normalized)
        setIsStreaming(Boolean(res?.running))
        setStreamingText('')
        streamingRef.current = ''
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

  // Subscribe to real-time Gateway streaming events for the bound Architect runtime session.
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
        }
        qc.invalidateQueries({ queryKey: [ID] })
      }),
      ctx.onEvent('error', ev => {
        if (!matchSid(ev)) return
        setIsStreaming(false)
        setActiveTool(null)
        const msg = String(ev.payload?.message || ev.payload?.error || '架构师回复中断')
        setChatError(msg)
      })
    ]

    return () => {
      for (const off of offs) {
        if (typeof off === 'function') off()
      }
    }
  }, [ctx, qc])

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [messages.length, streamingText, activeTool])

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
      const displayUserText = raw

      if (!rtSid) {
        const createdSession = await host.request('session.create', {
          title: (parsed.goal || raw).slice(0, 48)
        })
        rtSid = String(createdSession?.session_id || '')
        storedSid = String(createdSession?.stored_session_id || '')
        if (!rtSid) {
          throw new Error('未能创建主控会话（session_id 为空）')
        }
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
        if (!createdRun || !createdRun.id) {
          throw new Error('创建 Swarm 任务失败')
        }
        setDetachedNewChat(false)
        setChatSid({ runtimeSid: rtSid, storedSid, boundRunId: createdRun.id })
        qc.invalidateQueries({ queryKey: [ID] })
        onRunCreated?.(createdRun.id)

        const repoHint = createdRun.repo_path ? ` | repo_path: ${createdRun.repo_path}` : ''
        const modeHint =
          createdRun.mode === 'audit'
            ? '只读审查模式（audit）：跳过重型契约与合并，直接用 devswarm_lock_contract / devswarm_dispatch_wave 派发只读侦察卡即可。'
            : createdRun.mode === 'goal'
              ? '目标模式（goal）：请先侦察/锁定契约与卡片，再按波次全自动推进并核验 DoD。'
              : '协作模式（collab）：请先分析/锁定契约并拆分卡片，与我对齐或待确认后再派发编码波次。'
        promptText = `[Dev Swarm Run: ${createdRun.id} | mode: ${createdRun.mode}${repoHint} | controller_session_key: ${storedSid}]\n${modeHint}\n\n${parsed.goal}`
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
          promptText = `[Dev Swarm Run: ${activeRun.id} | mode: ${activeRun.mode} | repo_path: ${activeRun.repo_path || ''}]\n当前任务尚未创建卡片，请基于该 run_id 推进（不要重复新建 run）：\n\n${raw}`
        }
      }

      setDraft('')
      setMessages(prev => [...prev, { id: `u-${Date.now()}`, role: 'user', text: displayUserText }])
      setIsStreaming(true)
      streamingRef.current = ''
      setStreamingText('')

      await host.request('prompt.submit', {
        session_id: rtSid,
        text: promptText
      })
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
    className: 'flex h-full w-96 max-w-[44%] min-w-72 shrink-0 flex-col border-r border-border bg-card',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2 border-b border-border px-3 py-2',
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
              jsx(Button, {
                size: 'xs',
                variant: 'ghost',
                onClick: startFreshDraft,
                children: '+ 新任务'
              }),
              effectiveStoredSid &&
                jsx(Button, {
                  size: 'xs',
                  variant: 'ghost',
                  onClick: () => onOpenExternal(effectiveStoredSid),
                  children: '全屏打开'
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
            messages.length === 0 &&
            !streamingText &&
            jsxs('div', {
              className: 'flex flex-col gap-2.5 rounded-lg border border-dashed border-border bg-muted/30 p-3 text-xs text-muted-foreground',
              children: [
                jsx('div', { className: 'font-medium text-foreground', children: showModePicker ? '在这里直接与架构师对话启动任务' : '继续与架构师协作对齐' }),
                jsx('div', {
                  className: 'leading-relaxed',
                  children: showModePicker
                    ? '选择工作模式后描述你的目标与项目路径。只读排查会自动走轻量「审查」流，无需重契约；需要发图或贴大文件时可点右上角「全屏打开」。'
                    : `当前绑定任务「${activeRun?.title || ''}」。直接补充需求、调整分工或要求复查，右侧看板会实时刷新。`
                })
              ]
            }),
          jsxs('div', {
            className: 'flex flex-col gap-2.5',
            children: messages.map(msg => {
              if (msg.role === 'user') {
                return jsx(
                  'div',
                  {
                    className: 'ml-8 self-end rounded-lg bg-primary/12 px-3 py-2 text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words',
                    children: msg.text
                  },
                  msg.id
                )
              }
              if (msg.role === 'tool') {
                return jsxs(
                  'div',
                  {
                    className: 'flex min-w-0 items-center gap-1.5 rounded border border-border/60 bg-muted/40 px-2 py-1 text-[0.6875rem] text-muted-foreground',
                    children: [
                      jsx(StatusDot, { tone: 'good' }),
                      jsx('span', { className: 'shrink-0 font-mono text-foreground/80', children: msg.name }),
                      msg.context && jsx('span', { className: 'min-w-0 truncate', children: msg.context })
                    ]
                  },
                  msg.id
                )
              }
              return jsx(
                'div',
                {
                  className: 'min-w-0 rounded-lg border border-border/70 bg-background/70 px-3 py-2 text-xs text-foreground',
                  children: jsx(MarkdownBox, { text: msg.text })
                },
                msg.id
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
        className: 'flex flex-col gap-2 border-t border-border bg-card p-3',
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
                    { id: 'audit', label: '审查（只读）' },
                    { id: 'collab', label: '协作' },
                    { id: 'goal', label: '目标' }
                  ]
                })
              ]
            }),
          jsx(Textarea, {
            ref: inputRef,
            rows: 3,
            value: draft,
            onChange: e => setDraft(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                e.preventDefault()
                handleSend()
              }
            },
            placeholder: showModePicker
              ? '描述需求与目录，如：先分析 E:\\vscode\\pearl-walle，不要改代码 (Enter 发送)'
              : '继续向架构师提问、补充约束或调整波次… (Enter 发送，Shift+Enter 换行)'
          }),
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsx('span', {
                className: 'truncate text-[0.6875rem] text-muted-foreground',
                children: effectiveStoredSid ? '已连入实时会话' : '发送后自动创建主控会话'
              }),
              jsx(Button, {
                size: 'xs',
                disabled: !draft.trim() || sending,
                onClick: handleSend,
                children: sending ? '发送中…' : isStreaming ? '发送' : '发给架构师'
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

  const [pickedRunId, setPickedRunId] = useState('')
  const [tab, setTab] = useState('kanban')
  const [selectedCardId, setSelectedCardId] = useState('')
  const [roleFilter, setRoleFilter] = useState('all')
  const [waveFilter, setWaveFilter] = useState('all')
  const [chatOpen, setChatOpen] = useState(true)
  const [newRunTrigger, setNewRunTrigger] = useState(0)
  const [colOverrides, setColOverrides] = useState({})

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

  const waveOptions = useMemo(() => {
    return Array.from(new Set(cards.map(c => Number(c.wave)))).sort((a, b) => a - b)
  }, [cards])

  const filteredCards = useMemo(
    () =>
      cards.filter(c => {
        if (roleFilter !== 'all' && c.role !== roleFilter) return false
        if (waveFilter !== 'all' && String(c.wave) !== waveFilter) return false
        return true
      }),
    [cards, roleFilter, waveFilter]
  )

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

  const roles = (rolesQuery.data && rolesQuery.data.roles) || []
  const activeCount = cards.filter(
    c => c.status === 'developing' || (c.status === 'review' && Boolean(c.verifier_subagent_id))
  ).length

  const toggleColumn = (colId, isCurrentlyCollapsed) => {
    setColOverrides(prev => ({ ...prev, [colId]: isCurrentlyCollapsed ? 'expanded' : 'collapsed' }))
  }

  return jsxs('div', {
    className: 'flex h-full min-h-0 flex-col bg-background text-foreground',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 flex-wrap items-center gap-2',
            children: [
              jsx('span', { className: 'shrink-0 text-sm font-semibold tracking-tight text-foreground', children: 'Dev Swarm' }),
              jsx(Button, {
                size: 'xs',
                variant: chatOpen ? 'secondary' : 'default',
                onClick: () => setChatOpen(v => !v),
                children: chatOpen ? '收起对话' : '主控对话'
              }),
              jsx(Button, {
                size: 'xs',
                variant: 'ghost',
                onClick: () => {
                  setChatOpen(true)
                  setNewRunTrigger(n => n + 1)
                },
                children: '+ 新任务'
              }),
              runs.length > 0 &&
                jsxs(Select, {
                  value: activeRunId,
                  onValueChange: v => {
                    setPickedRunId(v)
                    setSelectedCardId('')
                    setWaveFilter('all')
                  },
                  children: [
                    jsx(SelectTrigger, {
                      className: 'h-7 w-56 max-w-56 min-w-0 overflow-hidden text-xs [&>span]:min-w-0 [&>span]:flex-1 [&>span]:truncate [&>span]:text-left',
                      children: jsx(SelectValue, { placeholder: '选择任务' })
                    }),
                    jsx(SelectContent, {
                      children: runs.map(r => jsx(SelectItem, { key: r.id, value: r.id, children: r.title }, r.id))
                    })
                  ]
                }),
              run &&
                jsx(Badge, {
                  variant: (PHASE_BADGE[run.phase] || PHASE_BADGE.planning).variant,
                  children: (PHASE_BADGE[run.phase] || { label: run.phase }).label
                })
            ]
          }),
          run &&
            jsxs('div', {
              className: 'flex flex-wrap items-center gap-2',
              children: [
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
                jsx(Badge, {
                  variant: 'muted',
                  children: `并发 ${activeCount}/${run.max_concurrent_workers} · $${Number(run.estimated_cost_usd || 0).toFixed(3)} / $${Number(run.max_run_cost_usd || 0).toFixed(2)}`
                }),
                run.mode !== 'audit' &&
                  !run.plan_approved &&
                  (cards.length === 0
                    ? jsx(Badge, { variant: 'muted', children: '等待架构师拆解…' })
                    : jsx(Button, {
                        size: 'xs',
                        disabled: approveMut.isPending,
                        onClick: () => approveMut.mutate(),
                        children: approveMut.isPending ? '提交中…' : '批准开干'
                      })),
                run.phase === 'paused'
                  ? jsx(Button, { size: 'xs', variant: 'secondary', onClick: () => resumeMut.mutate(), children: '继续恢复' })
                  : run.phase === 'running' &&
                    jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => pauseMut.mutate(), children: '暂停' })
              ]
            })
        ]
      }),
      jsxs('div', {
        className: 'flex min-h-0 flex-1 overflow-hidden bg-background',
        children: [
          chatOpen &&
            jsx(ArchitectChatPane, {
              ctx,
              activeRun: run,
              cardCount: cards.length,
              onRunCreated: id => {
                setPickedRunId(id)
                setSelectedCardId('')
                setTab('kanban')
              },
              onOpenExternal: openControllerSession,
              onCollapse: () => setChatOpen(false),
              newRunTrigger
            }),
          jsxs('div', {
            className: 'flex min-w-0 flex-1 flex-col overflow-hidden',
            children: [
              jsxs('div', {
                className: 'flex flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-2',
                children: [
                  jsx(Tabs, {
                    value: tab,
                    onValueChange: setTab,
                    children: jsxs(TabsList, {
                      className: 'h-8',
                      children: [
                        jsx(TabsTrigger, { value: 'kanban', className: 'h-6 px-3 text-xs', children: `实时进度 (${cards.length})` }),
                        jsx(TabsTrigger, { value: 'contract', className: 'h-6 px-3 text-xs', children: `契约与合并 (${merges.length})` }),
                        jsx(TabsTrigger, { value: 'feed', className: 'h-6 px-3 text-xs', children: `团队协作流 (${messages.length})` }),
                        jsx(TabsTrigger, { value: 'roles', className: 'h-6 px-3 text-xs', children: `团队角色 (${roles.length || 5})` })
                      ]
                    })
                  }),
                  tab === 'kanban' &&
                    run &&
                    jsxs('div', {
                      className: 'flex flex-wrap items-center gap-1',
                      children: [
                        ['all', 'architect', 'researcher', 'frontend', 'backend', 'verifier'].map(r =>
                          jsx(
                            Button,
                            {
                              size: 'xs',
                              variant: roleFilter === r ? 'secondary' : 'ghost',
                              onClick: () => setRoleFilter(r),
                              children: r === 'all' ? '全部角色' : ROLE_META[r].badge
                            },
                            r
                          )
                        ),
                        waveOptions.length > 1 &&
                          ['all', ...waveOptions.map(String)].map(w =>
                            jsx(
                              Button,
                              {
                                size: 'xs',
                                variant: waveFilter === w ? 'secondary' : 'ghost',
                                onClick: () => setWaveFilter(w),
                                children: w === 'all' ? '全波次' : `W${w}`
                              },
                              `w-${w}`
                            )
                          )
                      ]
                    })
                ]
              }),
              jsxs('div', {
                className: 'flex min-h-0 flex-1 overflow-hidden bg-background',
                children: [
                  tab === 'kanban' &&
                    (!run
                      ? jsxs('div', {
                          className: 'flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center',
                          children: [
                            jsx(EmptyState, {
                              title: '在左侧直接向架构师下达研发或审查目标',
                              description: '无需切回聊天页，在左侧选择「审查 / 协作 / 目标」模式并输入需求与项目目录，任务拆解与并发进度会在这里实时呈现。'
                            }),
                            !chatOpen &&
                              jsx(Button, {
                                size: 'sm',
                                onClick: () => setChatOpen(true),
                                children: '展开架构师对话面板'
                              })
                          ]
                        })
                      : jsx('div', {
                          className: 'flex min-h-0 flex-1 gap-2.5 overflow-x-auto px-4 py-3',
                          children: COLUMNS.map(col => {
                            const colCards = filteredCards.filter(c =>
                              col.id === 'blocked' ? c.status === 'blocked' || c.status === 'interrupted' : c.status === col.id
                            )
                            const override = colOverrides[col.id]
                            const isCollapsed = override ? override === 'collapsed' : colCards.length === 0

                            if (isCollapsed) {
                              return jsxs(
                                'button',
                                {
                                  type: 'button',
                                  onClick: () => toggleColumn(col.id, true),
                                  title: `展开「${col.title}」`,
                                  className: 'flex h-full w-9 shrink-0 flex-col items-center gap-2 rounded-lg border border-border/60 bg-muted/30 p-2 transition-colors hover:bg-muted/60',
                                  children: [
                                    jsx('span', { className: 'grid h-5 shrink-0 place-items-center', children: jsx('span', { className: 'size-1.5 rounded-full', style: { backgroundColor: col.dotColor } }) }),
                                    jsx('span', {
                                      className: 'text-[0.6875rem] font-medium tracking-wide text-muted-foreground [writing-mode:vertical-rl]',
                                      children: col.title
                                    }),
                                    colCards.length > 0 &&
                                      jsx('span', { className: 'text-[0.625rem] tabular-nums text-muted-foreground/80', children: colCards.length })
                                  ]
                                },
                                col.id
                              )
                            }

                            return jsxs(
                              'div',
                              {
                                className: 'group/col flex h-full min-w-60 flex-1 flex-col rounded-lg border border-border/70 bg-muted/35 p-2 transition-colors',
                                children: [
                                  jsxs('div', {
                                    className: 'mb-2 flex h-5 items-center gap-1.5 px-1',
                                    children: [
                                      jsx('span', { className: 'size-1.5 shrink-0 rounded-full', style: { backgroundColor: col.dotColor } }),
                                      jsx('span', { className: 'truncate text-[0.6875rem] font-medium text-muted-foreground', children: col.title }),
                                      jsx('span', { className: 'text-[0.625rem] tabular-nums text-muted-foreground/80', children: colCards.length }),
                                      jsx(Button, {
                                        size: 'xs',
                                        variant: 'ghost',
                                        className: 'ml-auto h-5 px-1.5 text-[0.625rem] text-muted-foreground opacity-0 group-hover/col:opacity-100 focus-visible:opacity-100',
                                        onClick: () => toggleColumn(col.id, false),
                                        children: '折叠'
                                      })
                                    ]
                                  }),
                                  jsx(ScrollArea, {
                                    className: 'min-h-0 flex-1',
                                    children: jsxs('div', {
                                      className: 'flex flex-col gap-2 pr-0.5',
                                      children: colCards.length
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
                                        : [
                                            jsx(
                                              'div',
                                              {
                                                className: 'py-6 text-center text-[0.6875rem] text-muted-foreground/70',
                                                children: '暂无任务'
                                              },
                                              'empty'
                                            )
                                          ]
                                    })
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
                        ? jsx(EmptyState, { title: '暂无进行中的任务', description: '在左侧对话或聊天里发起任务后，架构师锁定的范围契约与合并状态会显示在这里。' })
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
                                      : jsx('span', { className: 'text-muted-foreground', children: run.mode === 'audit' ? '当前为只读审查模式，无需重型契约即可派发只读侦察任务。' : '架构师尚未锁定接口契约。' })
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
          })
        ]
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
