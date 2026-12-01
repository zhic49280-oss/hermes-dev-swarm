/**
 * Dev Swarm — Native Hermes Desktop War Room Plugin (v0.2.1).
 *
 * Plain ESM (zero-build, no JSX syntax): imports strictly `@hermes/plugin-sdk`,
 * `react`, and `react/jsx-runtime`.
 *
 * Uses Hermes Desktop semantic theme tokens (`bg-background`, `bg-card`,
 * `bg-muted/40`, `border-border`, `text-foreground`, `text-muted-foreground`)
 * and registers a clean single-workspace `/dev-swarm` route + sidebar nav +
 * status-bar chip + inline `dev-swarm-plan` transcript approval card.
 */

import {
  Badge,
  Button,
  EmptyState,
  Input,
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
    return jsx('div', { className: 'text-xs text-muted-foreground', children: '无效的 Swarm 方案卡（缺少 run_id）。' })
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
            children: approved ? '已批准' : `待确认 (${cardCount} 卡)`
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

function NewRunPanel({ ctx, storedSid, onCreated, onClose }) {
  const qc = useQueryClient()
  const [title, setTitle] = useState('')
  const [goal, setGoal] = useState('')
  const [mode, setMode] = useState('collab')
  const [repoPath, setRepoPath] = useState('')
  const [dodText, setDodText] = useState('')

  const createMut = useMutation({
    mutationFn: () =>
      ctx.rest('/runs', {
        method: 'POST',
        body: {
          title: title.trim(),
          goal: goal.trim(),
          mode,
          repo_path: repoPath.trim(),
          controller_session_key: storedSid || '',
          dod_commands: dodText
            .split(/[\n;]/)
            .map(s => s.trim())
            .filter(Boolean)
        }
      }),
    onSuccess: data => {
      haptic('success')
      qc.invalidateQueries({ queryKey: [ID] })
      const rid = data && data.run && data.run.id ? data.run.id : ''
      if (rid) {
        onCreated(rid)
        try {
          host.composer?.submit?.(
            null,
            `请按 dev-swarm 技能编排刚创建的 Swarm 任务 \`${rid}\`（模式：${mode}）。先调用 devswarm_status(run_id="${rid}") 查看目标，按需派发 Wave 0 侦察，再锁定契约并推进波次。`
          )
        } catch (_e) {
          // Composer may not be mounted when viewing full-page /dev-swarm
        }
      }
      onClose()
    },
    onError: err => {
      host.notifyError?.({ message: String(err && err.message ? err.message : err) })
    }
  })

  return jsxs('div', {
    className: 'border-b border-border bg-muted/40 px-5 py-3 text-xs',
    children: [
      jsxs('div', {
        className: 'mx-auto flex max-w-4xl flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5 shadow-xs',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between',
            children: [
              jsx('span', { className: 'text-xs font-semibold text-foreground', children: '新建研发 Swarm 任务' }),
              jsx(Button, { size: 'xs', variant: 'ghost', onClick: onClose, children: '取消' })
            ]
          }),
          jsxs('div', {
            className: 'grid grid-cols-1 gap-2 md:grid-cols-2',
            children: [
              jsx(Input, {
                value: title,
                onChange: e => setTitle(e.target.value),
                placeholder: '任务标题（如：认证模块 JWT 迁移）'
              }),
              jsx(Input, {
                value: repoPath,
                onChange: e => setRepoPath(e.target.value),
                placeholder: '仓库绝对路径（可选，如 E:\\vscode\\my-app）'
              })
            ]
          }),
          jsx(Textarea, {
            rows: 2,
            value: goal,
            onChange: e => setGoal(e.target.value),
            placeholder: '详细描述研发目标、架构约束和要交付的模块…'
          }),
          jsxs('div', {
            className: 'flex flex-wrap items-center justify-between gap-2',
            children: [
              jsxs('div', {
                className: 'flex flex-1 flex-wrap items-center gap-2',
                children: [
                  jsx(SegmentedControl, {
                    sizing: 'content',
                    value: mode,
                    onChange: setMode,
                    options: [
                      { id: 'collab', label: '协作模式' },
                      { id: 'goal', label: '目标模式' }
                    ]
                  }),
                  jsx(Input, {
                    className: 'min-w-52 flex-1',
                    value: dodText,
                    onChange: e => setDodText(e.target.value),
                    placeholder: 'DoD 验收命令（分号分隔，如 pytest; npm run build）'
                  })
                ]
              }),
              jsx(Button, {
                size: 'xs',
                disabled: !title.trim() || !goal.trim() || createMut.isPending,
                onClick: () => createMut.mutate(),
                children: createMut.isPending ? '创建中…' : '创建并交由主控启动'
              })
            ]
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
              isStalled && jsx(Badge, { variant: 'destructive', children: 'STALLED' }),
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
      host.notify({ kind: 'info', message: '已向运行中的子智能体发送纠偏指令。' })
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
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '目录所有权' }),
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
                  jsx('span', { children: 'Worktree 分支' }),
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
                  jsx('div', { className: 'font-medium text-muted-foreground', children: '实时执行轨迹 (subagent.tail)' }),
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
  const storedSid = useValue(host.state.focusedStoredSessionId)
  const runsQuery = useRuns(ctx)
  const rolesQuery = useRoles(ctx)
  const runs = useMemo(() => (runsQuery.data && runsQuery.data.runs) || [], [runsQuery.data])

  const [pickedRunId, setPickedRunId] = useState('')
  const [tab, setTab] = useState('kanban')
  const [selectedCardId, setSelectedCardId] = useState('')
  const [showNewRun, setShowNewRun] = useState(false)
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
            className: 'flex min-w-0 items-center gap-2.5',
            children: [
              jsx('span', { className: 'text-sm font-semibold tracking-tight text-foreground', children: 'Dev Swarm' }),
              jsx(Button, {
                size: 'xs',
                variant: showNewRun ? 'secondary' : 'outline',
                onClick: () => setShowNewRun(v => !v),
                children: '+ 新建任务'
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
      showNewRun &&
        jsx(NewRunPanel, {
          ctx,
          storedSid,
          onCreated: rid => {
            setPickedRunId(rid)
            setSelectedCardId('')
          },
          onClose: () => setShowNewRun(false)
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
                jsx(TabsTrigger, { value: 'kanban', className: 'h-6 px-3 text-xs', children: `活看板 (${cards.length})` }),
                jsx(TabsTrigger, { value: 'contract', className: 'h-6 px-3 text-xs', children: `契约与合并 (${merges.length})` }),
                jsx(TabsTrigger, { value: 'feed', className: 'h-6 px-3 text-xs', children: `协作流 (${messages.length})` }),
                jsx(TabsTrigger, { value: 'roles', className: 'h-6 px-3 text-xs', children: `角色与技能 (${roles.length || 5})` })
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
              ? jsx('div', {
                  className: 'flex flex-1 items-center justify-center p-8',
                  children: jsx(EmptyState, {
                    title: '还没有运行中的 Swarm 任务',
                    description: '点击左上角【+ 新建任务】或在会话里输入 /swarm <目标>，架构师生成契约后这里会实时亮起 5 列活看板。'
                  })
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
          tab === 'contract' &&
            jsx(ScrollArea, {
              className: 'min-h-0 flex-1 px-5 py-4',
              children: !run
                ? jsx(EmptyState, { title: '未选择任务', description: '请先新建或选择一个 Swarm 任务查看锁定契约与合并队列。' })
                : jsxs('div', {
                    className: 'mx-auto flex max-w-4xl flex-col gap-4 text-xs',
                    children: [
                      jsxs('div', {
                        className: 'flex flex-col gap-1.5',
                        children: [
                          jsx('div', { className: 'font-semibold text-foreground', children: '已锁定接口契约与目录边界 (Wave 0)' }),
                          jsx('pre', {
                            className: 'max-h-64 overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-[0.6875rem] whitespace-pre-wrap shadow-xs',
                            children: run.contract_md || '尚未锁定接口契约（等待架构师调用 devswarm_lock_contract）。'
                          })
                        ]
                      }),
                      jsxs('div', {
                        className: 'flex flex-col gap-1.5',
                        children: [
                          jsx('div', { className: 'font-semibold text-foreground', children: 'DoD 验收命令清单' }),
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
                            : jsx('div', { className: 'text-muted-foreground', children: '未配置 DoD 命令行验收门禁。' })
                        ]
                      }),
                      jsxs('div', {
                        className: 'flex flex-col gap-1.5',
                        children: [
                          jsx('div', { className: 'font-semibold text-foreground', children: `串行合并队列 (${merges.length})` }),
                          merges.length === 0
                            ? jsx('div', { className: 'text-muted-foreground', children: '暂无待合并分支（卡片通过审查后自动进入队列）。' })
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
                ? jsx(EmptyState, { title: '暂无协作消息', description: '派活、契约锁定、审查打回和阻塞告警都会在这里按时间顺序留痕。' })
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
                children: roles.map(r =>
                  jsxs(
                    'div',
                    {
                      className: 'flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3.5 text-xs shadow-xs',
                      children: [
                        jsxs('div', {
                          className: 'flex items-center justify-between gap-2',
                          children: [
                            jsxs('div', {
                              className: 'flex items-center gap-2',
                              children: [
                                jsx(Badge, { variant: 'default', children: r.badge }),
                                jsx('span', { className: 'font-semibold text-foreground', children: r.title })
                              ]
                            }),
                            jsx(Badge, {
                              variant: r.stateless ? 'muted' : 'success',
                              children: r.stateless ? '无状态 (0 全局技能)' : '主控保留记忆'
                            })
                          ]
                        }),
                        jsx('div', { className: 'text-[0.6875rem] text-muted-foreground', children: r.description }),
                        jsxs('div', {
                          className: 'text-[0.6875rem] text-foreground/80',
                          children: [
                            '模型槽位 ',
                            jsx('code', { className: 'font-mono', children: `auxiliary.${r.aux_task_key}` }),
                            ': ',
                            r.model ? `${r.provider || 'auto'}/${r.model}` : '未指定（跟随插件默认/主模型）'
                          ]
                        }),
                        jsxs('div', {
                          className: 'text-[0.625rem] text-muted-foreground',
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

  return jsxs('div', {
    className: 'flex flex-col gap-3 p-4 text-xs',
    children: [
      jsx('div', { className: 'text-sm font-semibold text-foreground', children: 'Dev Swarm 运行配置与模型槽位' }),
      jsx('div', {
        className: 'text-muted-foreground',
        children: '各角色模型可在【设置 → 模型 → Auxiliary】单独指定，或在插件配置里填写 default_provider / default_model。'
      }),
      jsx('div', {
        className: 'rounded-md border border-border bg-card p-3 font-mono text-[0.6875rem]',
        children: JSON.stringify(cfg, null, 2)
      }),
      jsxs('div', {
        className: 'flex flex-col gap-1.5',
        children: roles.map(r =>
          jsxs(
            'div',
            {
              className: 'flex items-center justify-between rounded border border-border bg-card px-2.5 py-1.5',
              children: [
                jsx('span', { children: `[${r.badge}] ${r.title}` }),
                jsx('span', {
                  className: 'font-mono text-muted-foreground',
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
