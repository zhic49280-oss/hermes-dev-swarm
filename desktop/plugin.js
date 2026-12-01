/**
 * Dev Swarm — Native Hermes Desktop War Room Plugin.
 *
 * Plain ESM (zero-build, no JSX syntax): imports strictly `@hermes/plugin-sdk`,
 * `react`, and `react/jsx-runtime`.
 *
 * Syncs via `ctx.onEvent('plugin.dev-swarm.updated')` + React Query 4s polling
 * so it works identically on Local Gateway and Hermes Cloud (OAuth remotes).
 */

import {
  Badge,
  Button,
  EmptyState,
  PANES_AREA,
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

const ROLE_META = {
  architect: { badge: 'A', label: '架构师' },
  researcher: { badge: 'R', label: '侦察员' },
  frontend: { badge: 'F', label: 'UI / 前端' },
  backend: { badge: 'B', label: '后端' },
  verifier: { badge: 'V', label: '审查测试' }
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
    return jsx('div', { className: 'text-xs text-(--ui-text-tertiary)', children: '无效的 Swarm 方案卡（缺少 run_id）。' })
  }

  const approved = Boolean(run && run.plan_approved)
  const cardCount = detailQuery.data && Array.isArray(detailQuery.data.cards) ? detailQuery.data.cards.length : 0

  return jsxs('div', {
    className: 'my-2 flex flex-col gap-2 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) p-3',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx(StatusDot, { tone: approved ? 'good' : 'warn' }),
              jsx('span', { className: 'text-xs font-semibold text-(--ui-text-primary)', children: `Swarm 方案确认 · ${title}` })
            ]
          }),
          jsx(Badge, {
            variant: approved ? 'success' : 'warn',
            children: approved ? '已批准' : `待确认 (${cardCount} 卡)`
          })
        ]
      }),
      jsx('div', {
        className: 'text-xs text-(--ui-text-tertiary)',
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

function CardTile({ card, liveInfo, selected, onSelect }) {
  const roleInfo = ROLE_META[card.role] || { badge: '?', label: card.role }
  const isLive = Boolean(liveInfo && liveInfo.status === 'running')
  const isBlocked = card.status === 'blocked' || card.status === 'interrupted'
  const dotTone = isLive ? 'good' : isBlocked ? 'bad' : card.status === 'done' ? 'good' : 'muted'

  return jsxs('button', {
    type: 'button',
    onClick: () => {
      haptic('tap')
      onSelect(card)
    },
    className: [
      'flex w-full flex-col gap-1.5 rounded-md border p-2.5 text-left transition-colors',
      selected
        ? 'border-primary bg-(--ui-bg-tertiary)'
        : 'border-(--ui-stroke-secondary) bg-(--ui-bg-primary) hover:bg-(--ui-bg-secondary)'
    ].join(' '),
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-1.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx('span', {
                className: 'inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[0.6875rem] font-semibold text-primary',
                children: roleInfo.badge
              }),
              jsx('span', {
                className: 'truncate text-xs font-medium text-(--ui-text-primary)',
                children: card.title
              })
            ]
          }),
          jsx('span', {
            className: 'shrink-0 text-[0.625rem] text-(--ui-text-quaternary)',
            children: `W${card.wave}`
          })
        ]
      }),
      jsx('div', {
        className: 'line-clamp-2 text-[0.6875rem] leading-snug text-(--ui-text-tertiary)',
        children: card.blocked_reason || card.last_rejection_reason || card.summary || card.goal
      }),
      jsxs('div', {
        className: 'flex items-center justify-between gap-1.5 pt-0.5 text-[0.625rem]',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx(StatusDot, { tone: dotTone }),
              jsx('span', {
                className: 'truncate text-(--ui-text-tertiary)',
                children: isLive && liveInfo.last_tool
                  ? `${liveInfo.last_tool} (#${liveInfo.tool_count || 0})`
                  : isLive
                    ? '运行中…'
                    : card.status === 'interrupted'
                      ? '进程中断（可恢复）'
                      : roleInfo.label
              })
            ]
          }),
          card.rejections > 0 &&
            jsx(Badge, {
              variant: 'warn',
              children: `打回 ${card.rejections}`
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

  const tailQuery = useQuery({
    queryKey: [ID, 'tail', runtimeSid, card.subagent_id],
    queryFn: async () => {
      if (!runtimeSid || !card.subagent_id) return { available: false, text: '' }
      return host.request('subagent.tail', { session_id: runtimeSid, subagent_id: card.subagent_id }).catch(() => ({ available: false, text: '' }))
    },
    enabled: Boolean(runtimeSid && card.subagent_id),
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
        subagent_id: card.subagent_id,
        text
      }),
    onSuccess: () => {
      setSteerText('')
      haptic('tap')
      host.notify({ kind: 'info', message: '已向运行中的子智能体发送纠偏指令。' })
    }
  })

  const interruptMut = useMutation({
    mutationFn: () =>
      host.request('subagent.interrupt', {
        session_id: runtimeSid,
        subagent_id: card.subagent_id
      }),
    onSuccess: () => {
      haptic('tap')
      qc.invalidateQueries({ queryKey: [ID] })
    }
  })

  const roleInfo = ROLE_META[card.role] || { badge: '?', label: card.role }
  const isBlocked = card.status === 'blocked' || card.status === 'interrupted'

  return jsxs('div', {
    className: 'flex h-full w-80 shrink-0 flex-col border-l border-(--ui-stroke-secondary) bg-(--ui-bg-secondary)',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2 border-b border-(--ui-stroke-secondary) px-3 py-2',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-1.5',
            children: [
              jsx(Badge, { variant: 'default', children: `${roleInfo.badge} · ${roleInfo.label}` }),
              jsx('span', { className: 'truncate text-xs font-semibold', children: card.title })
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
                jsx('div', { className: 'font-medium text-(--ui-text-secondary)', children: '任务目标' }),
                jsx('div', { className: 'rounded bg-(--ui-bg-primary) p-2 text-(--ui-text-primary)', children: card.goal })
              ]
            }),
            card.ownership && card.ownership.length > 0 &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-(--ui-text-secondary)', children: '目录所有权' }),
                  jsx('div', {
                    className: 'rounded bg-(--ui-bg-primary) p-2 font-mono text-[0.6875rem] text-(--ui-text-tertiary)',
                    children: card.ownership.join(', ')
                  })
                ]
              }),
            card.worktree_branch &&
              jsxs('div', {
                className: 'flex items-center justify-between text-[0.6875rem] text-(--ui-text-tertiary)',
                children: [
                  jsx('span', { children: 'Worktree 分支' }),
                  jsx('span', { className: 'font-mono', children: card.worktree_branch })
                ]
              }),
            card.last_rejection_reason &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-amber-600 dark:text-amber-300', children: `审查打回记录（第 ${card.rejections} 轮）` }),
                  jsx('div', { className: 'rounded border border-amber-500/30 bg-amber-500/5 p-2 whitespace-pre-wrap', children: card.last_rejection_reason })
                ]
              }),
            card.blocked_reason &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-destructive', children: '阻塞原因' }),
                  jsx('div', { className: 'rounded border border-destructive/30 bg-destructive/5 p-2 whitespace-pre-wrap', children: card.blocked_reason })
                ]
              }),
            card.summary &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-(--ui-text-secondary)', children: '阶段结果摘要' }),
                  jsx('div', { className: 'rounded bg-(--ui-bg-primary) p-2 whitespace-pre-wrap', children: card.summary })
                ]
              }),
            tailQuery.data && tailQuery.data.text &&
              jsxs('div', {
                className: 'flex flex-col gap-1',
                children: [
                  jsx('div', { className: 'font-medium text-(--ui-text-secondary)', children: '实时执行轨迹 (subagent.tail)' }),
                  jsx('pre', {
                    className: 'max-h-48 overflow-auto rounded bg-(--ui-bg-primary) p-2 font-mono text-[0.625rem] whitespace-pre-wrap text-(--ui-text-tertiary)',
                    children: tailQuery.data.text
                  })
                ]
              }),
            liveInfo && liveInfo.status === 'running' &&
              jsxs('div', {
                className: 'flex flex-col gap-1.5 border-t border-(--ui-stroke-secondary) pt-2',
                children: [
                  jsx('div', { className: 'font-medium text-(--ui-text-secondary)', children: '运行中插话纠偏' }),
                  jsx(Textarea, {
                    rows: 2,
                    value: steerText,
                    onChange: e => setSteerText(e.target.value),
                    placeholder: '输入纠偏指令，子智能体将在下一轮工具边界接收…'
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
                        children: '中断子代理'
                      })
                    ]
                  })
                ]
              }),
            isBlocked &&
              jsxs('div', {
                className: 'flex flex-col gap-1.5 border-t border-(--ui-stroke-secondary) pt-2',
                children: [
                  jsx('div', { className: 'font-medium text-(--ui-text-secondary)', children: '人工回复 / 解除阻塞' }),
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

  const roles = (rolesQuery.data && rolesQuery.data.roles) || []
  const activeCount = cards.filter(c => c.status === 'developing' || (c.role === 'verifier' && c.status === 'review')).length

  return jsxs('div', {
    className: 'flex h-full min-h-0 flex-col bg-(--ui-bg-primary) text-(--ui-text-primary)',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center justify-between gap-2 border-b border-(--ui-stroke-secondary) px-3 py-2',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 items-center gap-2',
            children: [
              jsx('span', { className: 'text-xs font-semibold tracking-tight', children: 'Dev Swarm 战情室' }),
              runs.length > 0 &&
                jsxs(Select, {
                  value: activeRunId,
                  onValueChange: v => {
                    setPickedRunId(v)
                    setSelectedCardId('')
                  },
                  children: [
                    jsx(SelectTrigger, { className: 'h-7 w-48 text-xs', children: jsx(SelectValue, { placeholder: '选择任务' }) }),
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
        className: 'flex items-center justify-between border-b border-(--ui-stroke-secondary) px-3 py-1.5',
        children: [
          jsx(Tabs, {
            value: tab,
            onValueChange: setTab,
            children: jsxs(TabsList, {
              className: 'h-7',
              children: [
                jsx(TabsTrigger, { value: 'kanban', className: 'h-5 px-2.5 text-xs', children: `活看板 (${cards.length})` }),
                jsx(TabsTrigger, { value: 'feed', className: 'h-5 px-2.5 text-xs', children: `协作流 (${messages.length})` }),
                jsx(TabsTrigger, { value: 'roles', className: 'h-5 px-2.5 text-xs', children: `角色与技能 (${roles.length || 5})` })
              ]
            })
          }),
          run &&
            jsx('span', {
              className: 'text-[0.6875rem] text-(--ui-text-tertiary)',
              children: `Wave ${run.current_wave}`
            })
        ]
      }),
      jsxs('div', {
        className: 'flex min-h-0 flex-1',
        children: [
          tab === 'kanban' &&
            (!run
              ? jsx('div', {
                  className: 'flex-1 p-6',
                  children: jsx(EmptyState, {
                    title: '还没有运行中的 Swarm 任务',
                    description: '在左侧主控对话里描述研发目标，架构师生成契约并确认后，这里会实时亮起 5 列活看板。'
                  })
                })
              : jsx('div', {
                  className: 'flex min-h-0 flex-1 gap-2.5 overflow-x-auto p-3',
                  children: COLUMNS.map(col => {
                    const colCards = cards.filter(c =>
                      col.id === 'blocked' ? c.status === 'blocked' || c.status === 'interrupted' : c.status === col.id
                    )
                    return jsxs(
                      'div',
                      {
                        className: 'flex min-w-52 flex-1 flex-col rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary)',
                        children: [
                          jsxs('div', {
                            className: 'flex items-center justify-between border-b border-(--ui-stroke-secondary) px-2.5 py-2',
                            children: [
                              jsxs('div', {
                                className: 'flex items-center gap-1.5',
                                children: [
                                  jsx(StatusDot, { tone: col.tone }),
                                  jsx('span', { className: 'text-xs font-medium', children: col.title })
                                ]
                              }),
                              jsx('span', { className: 'text-[0.6875rem] text-(--ui-text-tertiary)', children: colCards.length })
                            ]
                          }),
                          jsx(ScrollArea, {
                            className: 'min-h-0 flex-1 p-2',
                            children: jsxs('div', {
                              className: 'flex flex-col gap-2',
                              children: colCards.length
                                ? colCards.map(card =>
                                    jsx(
                                      CardTile,
                                      {
                                        card,
                                        liveInfo: card.subagent_id ? liveBySubId[card.subagent_id] : null,
                                        selected: selectedCardId === card.id,
                                        onSelect: c => setSelectedCardId(c.id)
                                      },
                                      card.id
                                    )
                                  )
                                : [
                                    jsx(
                                      'div',
                                      {
                                        className: 'py-6 text-center text-[0.6875rem] text-(--ui-text-quaternary)',
                                        children: '暂无卡片'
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
          tab === 'feed' &&
            jsx(ScrollArea, {
              className: 'min-h-0 flex-1 p-3',
              children: messages.length === 0
                ? jsx(EmptyState, { title: '暂无协作消息', description: '派活、契约锁定、审查打回和阻塞告警都会在这里按时间顺序留痕。' })
                : jsxs('div', {
                    className: 'flex flex-col gap-2',
                    children: messages.map(m =>
                      jsxs(
                        'div',
                        {
                          className: 'rounded-md border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) p-2.5 text-xs',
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
                                    jsx('span', { className: 'font-semibold', children: `@${m.author}` })
                                  ]
                                }),
                                m.card_id && jsx('span', { className: 'font-mono text-[0.625rem] text-(--ui-text-tertiary)', children: m.card_id })
                              ]
                            }),
                            jsx('div', { className: 'whitespace-pre-wrap text-(--ui-text-primary)', children: m.body })
                          ]
                        },
                        m.seq
                      )
                    )
                  })
            }),
          tab === 'roles' &&
            jsx(ScrollArea, {
              className: 'min-h-0 flex-1 p-3',
              children: jsxs('div', {
                className: 'grid grid-cols-1 gap-2.5 md:grid-cols-2',
                children: roles.map(r =>
                  jsxs(
                    'div',
                    {
                      className: 'flex flex-col gap-1.5 rounded-lg border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) p-3 text-xs',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center justify-between gap-2',
                          children: [
                            jsxs('div', {
                              className: 'flex items-center gap-2',
                              children: [
                                jsx(Badge, { variant: 'default', children: r.badge }),
                                jsx('span', { className: 'font-semibold', children: r.title })
                              ]
                            }),
                            jsx(Badge, {
                              variant: r.stateless ? 'muted' : 'success',
                              children: r.stateless ? '无状态 (0 全局技能)' : '主控保留记忆'
                            })
                          ]
                        }),
                        jsx('div', { className: 'text-[0.6875rem] text-(--ui-text-tertiary)', children: r.description }),
                        jsxs('div', {
                          className: 'text-[0.6875rem] text-(--ui-text-secondary)',
                          children: [
                            '模型槽位 ',
                            jsx('code', { className: 'font-mono', children: `auxiliary.${r.aux_task_key}` }),
                            ': ',
                            r.model ? `${r.provider || 'auto'}/${r.model}` : '未指定（跟随插件默认/主模型）'
                          ]
                        }),
                        jsxs('div', {
                          className: 'text-[0.625rem] text-(--ui-text-tertiary)',
                          children: ['私有按需技能: ', JSON.stringify(r.skill_routing)]
                        })
                      ]
                    },
                    r.id
                  )
                )
              })
            }),
          tab === 'kanban' &&
            selectedCard &&
            jsx(CardDetailDrawer, {
              ctx,
              runId: activeRunId,
              card: selectedCard,
              liveInfo: selectedCard.subagent_id ? liveBySubId[selectedCard.subagent_id] : null,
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
    className: 'px-1.5 text-[0.6875rem] text-(--ui-text-tertiary) hover:text-(--ui-text-primary)',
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

  return jsxs('div', {
    className: 'flex flex-col gap-3 p-4 text-xs',
    children: [
      jsx('div', { className: 'text-sm font-semibold', children: 'Dev Swarm 运行配置与模型槽位' }),
      jsx('div', {
        className: 'text-(--ui-text-tertiary)',
        children: '各角色模型可在【设置 → 模型 → Auxiliary】单独指定，或在插件配置里填写 default_provider / default_model（如 nous + deepseek/deepseek-v4.1-flash-1017）。'
      }),
      jsx('div', {
        className: 'rounded-md border border-(--ui-stroke-secondary) bg-(--ui-bg-secondary) p-3 font-mono text-[0.6875rem]',
        children: JSON.stringify(cfg, null, 2)
      }),
      jsxs('div', {
        className: 'flex flex-col gap-1.5',
        children: roles.map(r =>
          jsxs(
            'div',
            {
              className: 'flex items-center justify-between rounded border border-(--ui-stroke-secondary) px-2.5 py-1.5',
              children: [
                jsx('span', { children: `[${r.badge}] ${r.title}` }),
                jsx('span', {
                  className: 'font-mono text-(--ui-text-tertiary)',
                  children: r.model ? `${r.provider || 'auto'}/${r.model}` : `auxiliary.${r.aux_task_key} (auto)`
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
      id: 'war-room-pane',
      area: PANES_AREA,
      title: 'Swarm 战情室',
      data: { placement: 'right', dock: { pane: 'workspace', pos: 'right' }, width: '62%' },
      render: () => jsx(WarRoom, { ctx })
    })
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
