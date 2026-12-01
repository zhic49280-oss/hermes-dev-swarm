/**
 * Dev Swarm — Native Hermes Desktop War Room Plugin (v0.3).
 *
 * Plain ESM (zero-build, no JSX syntax): imports strictly `@hermes/plugin-sdk`,
 * `react`, and `react/jsx-runtime`.
 *
 * Uses native Hermes Chat (with full image paste, file attach, and multi-turn
 * Architect discussion) as the conversational entry point, paired with a clean
 * single-workspace War Room view at `/dev-swarm`.
 */

import {
  Badge,
  Button,
  EmptyState,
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
import { useEffect, useMemo, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'dev-swarm'
const ROUTE = '/dev-swarm'

const COLUMNS = [
  { id: 'contract', title: '待契约 / 就绪', tone: 'muted' },
  { id: 'developing', title: '开发中', tone: 'good' },
  { id: 'review', title: '审查测试', tone: 'warn' },
  { id: 'blocked', title: '受阻 / 中断', tone: 'bad' },
  { id: 'done', title: '已完成', tone: 'good' }
]

const STATUS_STRIPE = {
  contract: 'border-l-2 border-l-sky-500',
  developing: 'border-l-2 border-l-emerald-500',
  review: 'border-l-2 border-l-amber-500',
  blocked: 'border-l-2 border-l-destructive',
  interrupted: 'border-l-2 border-l-destructive',
  done: 'border-l-2 border-l-emerald-600/60'
}

const ROLE_META = {
  architect: { badge: 'A', label: '架构师' },
  researcher: { badge: 'R', label: '侦察员' },
  frontend: { badge: 'F', label: 'UI / 前端' },
  backend: { badge: 'B', label: '后端' },
  verifier: { badge: 'V', label: '审查测试' }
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

function launchSwarmChat(prefix) {
  haptic('tap')
  host.navigate('/')
  setTimeout(() => {
    try {
      host.composer?.setDraft?.(null, prefix)
      host.composer?.focus?.(null)
    } catch (_e) {
      // Ignore if composer isn't mounted yet
    }
  }, 80)
}

function openControllerSession(sessionKey) {
  haptic('tap')
  if (sessionKey && typeof host.openSession === 'function') {
    host.openSession(sessionKey).catch(() => host.navigate('/'))
    return
  }
  host.navigate('/')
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
      host.notify({ kind: 'info', message: 'Dev Swarm 方案已批准，正在启动波次。' })
    },
    onError: err => {
      host.notifyError?.({ message: String(err && err.message ? err.message : err) })
    }
  })

  if (!runId) {
    return jsx('div', { className: 'text-xs text-muted-foreground', children: '无效的 Swarm 方案卡（缺少任务编号）。' })
  }

  const approved = Boolean(run && run.plan_approved)
  const cardCount = detailQuery.data && Array.isArray(detailQuery.data.cards) ? detailQuery.data.cards.length : 0

  return jsxs('div', {
    className: 'my-2 flex flex-col gap-2 rounded-lg border border-border bg-card p-3 shadow-xs',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx(StatusDot, { tone: approved ? 'good' : 'warn' }),
              jsx('span', { className: 'text-xs font-semibold text-foreground', children: `Swarm 方案确认 · ${title}` })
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
          ? `模式: ${run.mode === 'goal' ? '目标模式（全自动波次）' : '协作模式'} · 并发上限 ${run.max_concurrent_workers} · 预算 $${Number(run.max_run_cost_usd || 0).toFixed(2)}`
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
              children: approveMut.isPending ? '提交中…' : '批准开干（协作）'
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
              children: '打开战情室'
            })
          ]
        })
    ]
  })
}

function CardTile({ card, liveInfo, isStalled, selected, onSelect }) {
  const roleInfo = ROLE_META[card.role] || { badge: '?', label: card.role }
  const isLive = Boolean(liveInfo && liveInfo.status === 'running')
  const isVerifying = card.status === 'review' && Boolean(card.verifier_subagent_id)
  const isBlocked = card.status === 'blocked' || card.status === 'interrupted'
  const dotTone = isStalled || isBlocked ? 'bad' : isLive || isVerifying ? 'good' : card.status === 'done' ? 'good' : 'muted'
  const elapsed = formatElapsed(card.last_activity_at)
  const stripeClass = STATUS_STRIPE[card.status] || ''

  return jsxs('button', {
    type: 'button',
    onClick: () => {
      haptic('tap')
      onSelect(card)
    },
    className: [
      'flex w-full flex-col gap-1.5 rounded-md border bg-card p-2.5 text-left shadow-xs transition-colors',
      stripeClass,
      selected ? 'border-primary ring-1 ring-primary/30' : 'border-border hover:bg-muted/30'
    ].join(' '),
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-1.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx('span', {
                className: 'inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[0.6875rem] font-semibold text-primary',
                children: roleInfo.badge
              }),
              jsx('span', {
                className: 'truncate text-xs font-medium text-foreground',
                children: card.title
              })
            ]
          }),
          jsx('span', {
            className: 'shrink-0 text-[0.625rem] text-muted-foreground',
            children: `W${card.wave}${elapsed ? ` · ${elapsed}` : ''}`
          })
        ]
      }),
      jsx('div', {
        className: 'line-clamp-2 text-[0.6875rem] leading-snug text-muted-foreground',
        children: card.blocked_reason || card.last_rejection_reason || card.summary || card.goal
      }),
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-1 pt-0.5 text-[0.625rem]',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx(StatusDot, { tone: dotTone }),
              jsx('span', {
                className: 'truncate text-muted-foreground',
                children: isLive && liveInfo.last_tool
                  ? `${liveInfo.last_tool} (#${liveInfo.tool_count || 0})`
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
            className: 'flex items-center gap-1',
            children: [
              isStalled && jsx(Badge, { variant: 'destructive', children: '超时告警' }),
              card.rejections > 0 && jsx(Badge, { variant: 'warn', children: `打回 ${card.rejections}` })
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
    className: 'flex h-full w-80 shrink-0 flex-col border-l border-border bg-card',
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
                jsx('div', { className: 'rounded-md border border-border bg-muted/40 p-2 text-foreground', children: card.goal })
              ]
            }),
            card.ownership && card.ownership.length > 0 &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '负责目录范围' }),
                  jsx('div', {
                    className: 'rounded-md border border-border bg-muted/40 p-2 font-mono text-[0.6875rem] text-muted-foreground',
                    children: card.ownership.join(', ')
                  })
                ]
              }),
            card.worktree_branch &&
              jsxs('div', {
                className: 'flex items-center justify-between text-[0.6875rem] text-muted-foreground',
                children: [
                  jsx('span', { children: '工作分支' }),
                  jsx('span', { className: 'font-mono', children: card.worktree_branch })
                ]
              }),
            card.last_rejection_reason &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-amber-600 dark:text-amber-300', children: `审查打回记录（第 ${card.rejections} 轮）` }),
                  jsx('div', { className: 'rounded-md border border-amber-500/30 bg-amber-500/5 p-2 whitespace-pre-wrap', children: card.last_rejection_reason })
                ]
              }),
            card.blocked_reason &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-destructive', children: '阻塞原因' }),
                  jsx('div', { className: 'rounded-md border border-destructive/30 bg-destructive/5 p-2 whitespace-pre-wrap', children: card.blocked_reason })
                ]
              }),
            card.summary &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '阶段结果摘要' }),
                  jsx('div', { className: 'rounded-md border border-border bg-muted/40 p-2 whitespace-pre-wrap', children: card.summary })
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

  return jsxs('div', {
    className: 'flex h-full min-h-0 flex-col bg-background text-foreground',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-5 py-2.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 flex-wrap items-center gap-2',
            children: [
              jsx('span', { className: 'text-sm font-semibold tracking-tight text-foreground', children: 'Dev Swarm' }),
              jsx(Button, {
                size: 'xs',
                onClick: () => launchSwarmChat('/swarm '),
                children: '+ 对话发起协作'
              }),
              jsx(Button, {
                size: 'xs',
                variant: 'secondary',
                onClick: () => launchSwarmChat('/swarm goal '),
                children: '+ 目标模式对话'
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
                    jsx(SelectTrigger, { className: 'h-7 w-52 text-xs', children: jsx(SelectValue, { placeholder: '选择任务' }) }),
                    jsx(SelectContent, {
                      children: runs.map(r => jsx(SelectItem, { key: r.id, value: r.id, children: r.title }, r.id))
                    })
                  ]
                }),
              run &&
                jsx(Badge, {
                  variant: (PHASE_BADGE[run.phase] || PHASE_BADGE.planning).variant,
                  children: (PHASE_BADGE[run.phase] || { label: run.phase }).label
                }),
              run &&
                run.controller_session_key &&
                jsx(Button, {
                  size: 'xs',
                  variant: 'ghost',
                  onClick: () => openControllerSession(run.controller_session_key),
                  children: '打开主控对话'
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
                    { id: 'collab', label: '协作模式' },
                    { id: 'goal', label: '目标模式' }
                  ]
                }),
                jsx(Badge, {
                  variant: 'muted',
                  children: `并发 ${activeCount}/${run.max_concurrent_workers} · $${Number(run.estimated_cost_usd || 0).toFixed(3)} / $${Number(run.max_run_cost_usd || 0).toFixed(2)}`
                }),
                !run.plan_approved &&
                  jsx(Button, {
                    size: 'xs',
                    disabled: approveMut.isPending,
                    onClick: () => approveMut.mutate(),
                    children: '批准开干'
                  }),
                run.phase === 'paused'
                  ? jsx(Button, { size: 'xs', variant: 'secondary', onClick: () => resumeMut.mutate(), children: '继续恢复' })
                  : run.phase === 'running' &&
                    jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => pauseMut.mutate(), children: '暂停' })
              ]
            })
        ]
      }),
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-5 py-2',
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
        className: 'flex min-h-0 flex-1 bg-background',
        children: [
          tab === 'kanban' &&
            (!run
              ? jsxs('div', {
                  className: 'flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center',
                  children: [
                    jsx(EmptyState, {
                      title: '在正常对话里开始多智能体研发',
                      description: '直接去聊天窗口输入 /swarm 你的需求（或 /swarm goal 你的目标），可自由粘贴截图、发文件、和架构师讨论后再一键派活。'
                    }),
                    jsxs('div', {
                      className: 'flex flex-wrap items-center justify-center gap-2',
                      children: [
                        jsx(Button, {
                          size: 'sm',
                          onClick: () => launchSwarmChat('/swarm '),
                          children: '去对话发起协作'
                        }),
                        jsx(Button, {
                          size: 'sm',
                          variant: 'secondary',
                          onClick: () => launchSwarmChat('/swarm goal '),
                          children: '去对话开启目标模式'
                        })
                      ]
                    })
                  ]
                })
              : jsx('div', {
                  className: 'flex min-h-0 flex-1 gap-3 overflow-x-auto px-5 py-4',
                  children: COLUMNS.map(col => {
                    const colCards = filteredCards.filter(c =>
                      col.id === 'blocked' ? c.status === 'blocked' || c.status === 'interrupted' : c.status === col.id
                    )
                    return jsxs(
                      'div',
                      {
                        className: 'flex min-w-56 flex-1 flex-col rounded-lg border border-border bg-muted/40',
                        children: [
                          jsxs('div', {
                            className: 'flex items-center justify-between border-b border-border px-3 py-2',
                            children: [
                              jsxs('div', {
                                className: 'flex items-center gap-1.5',
                                children: [
                                  jsx(StatusDot, { tone: col.tone }),
                                  jsx('span', { className: 'text-xs font-medium text-foreground', children: col.title })
                                ]
                              }),
                              jsx('span', { className: 'text-[0.6875rem] text-muted-foreground', children: colCards.length })
                            ]
                          }),
                          jsx(ScrollArea, {
                            className: 'min-h-0 flex-1 p-2',
                            children: jsxs('div', {
                              className: 'flex flex-col gap-2',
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
                                        className: 'py-8 text-center text-[0.6875rem] text-muted-foreground/70',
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
                ? jsx(EmptyState, { title: '暂无进行中的任务', description: '在对话里发起 /swarm 后，架构师锁定的接口契约、验收标准和分支合并状态会显示在这里。' })
                : jsxs('div', {
                    className: 'mx-auto flex max-w-4xl flex-col gap-4 text-xs',
                    children: [
                      jsxs('div', {
                        className: 'flex flex-col gap-1.5',
                        children: [
                          jsx('div', { className: 'font-semibold text-foreground', children: '已锁定接口契约与目录分工' }),
                          jsx('pre', {
                            className: 'max-h-64 overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-[0.6875rem] whitespace-pre-wrap shadow-xs',
                            children: run.contract_md || '架构师尚未锁定接口契约。'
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
                            ? jsx('div', { className: 'text-muted-foreground', children: '暂无待合并分支，审查通过后会自动入队合并。' })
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
                            jsx('div', { className: 'whitespace-pre-wrap text-foreground', children: m.body })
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
}

function StatusChip({ ctx }) {
  const runsQuery = useRuns(ctx)
  const runs = (runsQuery.data && runsQuery.data.runs) || []
  const activeRun = runs.find(r => r.phase === 'running' || r.phase === 'verifying') || runs[0]
  const label = activeRun
    ? `Swarm · ${activeRun.mode === 'goal' ? '目标' : '协作'} · $${Number(activeRun.estimated_cost_usd || 0).toFixed(2)}`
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
    ['默认工作模式', cfg.default_mode === 'goal' ? '目标模式（全自动推进）' : '协作模式（关键节点确认）'],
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
