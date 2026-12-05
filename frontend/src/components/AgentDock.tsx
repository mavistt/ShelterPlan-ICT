import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  CircleHelp,
  Cpu,
  FileCheck2,
  LoaderCircle,
  MapPin,
  Minus,
  RotateCcw,
  Square,
  Undo2,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import type {
  AssignmentRow,
  GreenfieldSummary,
  ProposedShelterSite,
  RegionMetadata,
  ResultLayers,
  SemanticParseInfo,
  ShelterRecord,
  TurnEnvelope,
} from '../api/types'
import { turnStage, useWorkspace, type PlanningStage, type WorkspaceMessage } from '../state/workspace'
import { resolveNaturalLanguageCommand } from '../utils/nlIntent'
import {
  buildExecutiveSummary,
  extractMentionedShelters,
  extractSelectedOptions,
  humanizeText,
  type BottleneckBreakdown,
  type SelectedOptionMeta,
} from './AgentCopilot'

export type AgentDockProps = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  ready: boolean
  submitting: boolean
  demoRunning?: boolean
  localError: string | null
  onRun: (prompt: string, options?: { fresh?: boolean; displayText?: string; snapshotId?: string }) => Promise<TurnEnvelope | null>
  onCancel?: () => void
  onResetSession?: () => void
  onOpenEvidence?: (resultId?: string) => void
}

const TOOL_LABELS: Record<string, string> = {
  assess: '覆盖评估',
  stress_test: '受灾模拟',
  disaster_recovery: '灾后恢复规划',
  greenfield_plan: '新建选址规划',
  optimize: '预算扩容优化',
  optimize_budget: '预算扩容优化',
  diagnose_intervene: '缺口瓶颈诊断',
  compare: '多方案对比',
  sensitivity: '敏感性分析',
  explain_result: '结果解释',
}

const SEMANTIC_MODE_LABELS: Record<string, string> = {
  llm_tool_call: '模型原生工具调用',
  llm_json: '模型语义解析',
  semantic_rules: '语义规则引擎',
}

function formatSemanticArgs(args: Record<string, unknown>): string[] {
  const chips: string[] = []
  const modeMap: Record<string, string> = {
    hybrid: '智能混合',
    temporary: '仅临时',
    permanent: '仅永久',
  }
  for (const [key, val] of Object.entries(args)) {
    if (val === null || val === undefined || val === '') continue
    if (key === 'target_coverage_ratio' && typeof val === 'number') {
      chips.push(`目标覆盖 ${Math.round(val <= 1 ? val * 100 : val)}%`)
    } else if (key === 'facility_mode' && typeof val === 'string') {
      chips.push(`建制 ${modeMap[val] ?? val}`)
    } else if (key === 'max_walk_time_min' && typeof val === 'number') {
      chips.push(`步行 ${Number.isInteger(val) ? val : val.toFixed(1)} 分钟`)
    } else if (key === 'population_demand_ratio' && typeof val === 'number') {
      chips.push(`需求 ${Math.round(val <= 1 ? val * 100 : val)}%`)
    } else if (key === 'budget_units' && typeof val === 'number') {
      chips.push(`预算 ${val}`)
    } else if (key === 'max_new_sites' && typeof val === 'number') {
      chips.push(`最多 ${val} 处`)
    } else if (key === 'disabled_shelter_ids' && Array.isArray(val) && val.length > 0) {
      chips.push(`停用 ${val.length} 处`)
    }
  }
  return chips.slice(0, 5)
}

const STAGE_LABELS: Record<string, string> = {
  baseline: '灾前基线',
  damage: '受灾评估',
  diagnose: '瓶颈诊断',
  recovery: '恢复优化',
  compare: '三态对比',
  verify: '约束核验',
}

const PLANNING_STAGE_ZH: Record<PlanningStage, string> = {
  assess: '现状评估',
  damage: '受灾模拟',
  recover: '恢复规划',
  greenfield: '选址新建',
}

const intFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 })

function formatDuration(ms?: number | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 100) return '<0.1s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

/** Convert verbose button-generated prompts into crisp human-readable bubbles without raw zs_ IDs. */
function humanizeUserPrompt(text: string, shelterById: Map<string, ShelterRecord>): string {
  const trimmed = text.trim()
  const walkMatch = trimmed.match(/步行时间为\s*(\d+(?:\.\d+)?)\s*分钟/)
  const ratioMatch = trimmed.match(/需求比例为\s*(\d+(?:\.\d+)?)/)
  const budgetMatch = trimmed.match(/恢复预算为\s*(\d+(?:\.\d+)?)\s*个单位/)
  const condParts: string[] = []
  if (walkMatch) condParts.push(`${walkMatch[1]} 分钟步行`)
  if (ratioMatch) {
    const r = Number(ratioMatch[1])
    if (Number.isFinite(r)) condParts.push(`${Math.round(r <= 1 ? r * 100 : r)}% 需求`)
  }
  const condSuffix = condParts.length ? `（${condParts.join(' · ')}）` : ''

  if (/^评估.+当前避难服务覆盖情况/.test(trimmed)) {
    return `现状覆盖评估${condSuffix}`
  }
  if (/^请对.+执行受灾压力测试/.test(trimmed)) {
    const ids = trimmed.match(/zs_[a-f0-9]{6,12}/gi) ?? []
    const names = ids
      .map((id) => shelterById.get(id.toLowerCase())?.name)
      .filter((n): n is string => Boolean(n))
    const target = names.length > 2
      ? `停用「${names[0]}」「${names[1]}」等 ${names.length} 处`
      : names.length
        ? `停用「${names.join('」「')}」`
        : '停用受灾场所'
    return `受灾模拟：${target}${condSuffix}`
  }
  if (/^请分析.+灾后恢复规划/.test(trimmed)) {
    const beforeCand = trimmed.split('候选项目')[0] ?? trimmed
    const dmgIds = beforeCand.match(/zs_[a-f0-9]{6,12}/gi) ?? []
    const dmgNames = dmgIds
      .map((id) => shelterById.get(id.toLowerCase())?.name)
      .filter((n): n is string => Boolean(n))
    const dmgLabel = dmgNames.length > 2
      ? `停用「${dmgNames[0]}」「${dmgNames[1]}」等 ${dmgNames.length} 处`
      : dmgNames.length
        ? `停用「${dmgNames.join('」「')}」`
        : null
    const parts = [
      dmgLabel,
      budgetMatch ? `预算 ${budgetMatch[1]} 单位` : null,
      condParts.length ? condParts.join(' · ') : null,
    ].filter(Boolean)
    return `恢复规划：${parts.join('，')}`
  }
  if (/^请诊断.+瓶颈原因并给出扩容干预方案/.test(trimmed)) {
    const reliefBudget = trimmed.match(/预算为\s*(\d+(?:\.\d+)?)/)
    const parts = [
      reliefBudget ? `预算 ${reliefBudget[1]} 单位` : null,
      condParts.length ? condParts.join(' · ') : null,
    ].filter(Boolean)
    return parts.length ? `当前情况如何缓解（${parts.join(' · ')}）` : '当前情况如何缓解'
  }
  if (/^请对.+执行新建避难所选址规划/.test(trimmed)) {
    const targetMatch = trimmed.match(/目标覆盖率为\s*(\d+(?:\.\d+)?)\s*%/)
    const modeMatch = trimmed.match(/建制模式为\s*([^，。]+)/)
    const parts = [
      targetMatch ? `目标 ${targetMatch[1]}%` : null,
      modeMatch ? modeMatch[1].trim() : null,
      condParts.length ? condParts.join(' · ') : null,
    ].filter(Boolean)
    return parts.length ? `新建避难所选址规划（${parts.join(' · ')}）` : '新建避难所选址规划'
  }
  return humanizeText(trimmed, shelterById)
}

/** Highlight inline bold (**...**), code (`...`), and tabular numbers without raw markdown artifacts. */
function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  const out: ReactNode[] = []
  tokens.forEach((tok, idx) => {
    if (!tok) return
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      out.push(<strong key={`b-${idx}`}>{highlightNumbers(tok.slice(2, -2), `bn-${idx}`)}</strong>)
    } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      out.push(<code key={`c-${idx}`} className="ad-inline-code">{tok.slice(1, -1)}</code>)
    } else {
      out.push(<span key={`t-${idx}`}>{highlightNumbers(tok, `tn-${idx}`)}</span>)
    }
  })
  return out
}

const NUM_SPAN_RE = /([+\-−]?\d[\d,]*(?:\.\d+)?(?:\s*(?:%|人|分钟|min|单位|个|处|s|ms))?)/g

function highlightNumbers(text: string, prefix: string): ReactNode[] {
  const parts = text.split(NUM_SPAN_RE)
  return parts.map((part, i) => {
    if (i % 2 === 1 && /\d/.test(part)) {
      return <span key={`${prefix}-${i}`} className="ad-num num">{part}</span>
    }
    return part
  })
}

function MarkdownContent({ lines }: { lines: string[] }) {
  const blocks: ReactNode[] = []
  let listItems: string[] = []

  const flushList = (keyBase: string) => {
    if (!listItems.length) return
    blocks.push(
      <ul key={`ul-${keyBase}`} className="ad-md-list">
        {listItems.map((item, i) => (
          <li key={i}>{renderInlineMarkdown(item)}</li>
        ))}
      </ul>,
    )
    listItems = []
  }

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim()
    if (!line) {
      flushList(`gap-${idx}`)
      return
    }
    const headingMatch = line.match(/^#{1,3}\s+(.*)$/)
    if (headingMatch) {
      flushList(`h-${idx}`)
      blocks.push(<h4 key={`h-${idx}`} className="ad-md-heading">{renderInlineMarkdown(headingMatch[1])}</h4>)
      return
    }
    const bulletMatch = line.match(/^(?:[-•*]|\d+[.)、])\s+(.*)$/)
    if (bulletMatch) {
      listItems.push(bulletMatch[1])
      return
    }
    flushList(`p-${idx}`)
    blocks.push(<p key={`p-${idx}`} className="ad-md-p">{renderInlineMarkdown(line)}</p>)
  })
  flushList('end')

  return <div className="ad-md">{blocks}</div>
}

function ThinkingIndicator({ startedAt, prompt }: { startedAt: number; prompt?: string }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const tick = () => setElapsed(Math.max(0, (Date.now() - startedAt) / 1000))
    tick()
    const id = window.setInterval(tick, 200)
    return () => window.clearInterval(id)
  }, [startedAt])

  const label = prompt && /解释|说明|原因/.test(prompt)
    ? '正在结合求解结果整理说明'
    : '正在调用空间优化求解引擎'

  return (
    <div className="ad-thinking" role="status" aria-live="polite">
      <span className="ad-thinking-dots" aria-hidden="true">
        <i /><i /><i />
      </span>
      <span className="ad-thinking-label">{label}</span>
      <span className="ad-thinking-time num">{elapsed.toFixed(1)}s</span>
    </div>
  )
}

function humanizeSemanticSummary(text: string): string {
  return text.replace(/(需求(?:比例|率)?\s*(?:为|是)?\s*)(0\.\d+)/g, (_m, prefix: string, dec: string) => {
    const val = Number(dec)
    if (!Number.isFinite(val) || val <= 0 || val > 1) return _m
    const pct = Math.round(val * 1000) / 10
    return `${prefix}${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`
  })
}

/** Canonical ShelterPlan architectural reticle emblem shared 1:1 with TopBar and favicon.svg. */
function ShelterPlanAgentMark({
  size,
  busy = false,
  offline = false,
}: {
  size: number
  busy?: boolean
  offline?: boolean
}) {
  const gradId = useId()
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      className="ad-brand-svg"
      data-brand-mark="shelterplan-reticle"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="14" y1="0" x2="14" y2="28" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={offline ? '#64748B' : '#1E293B'} />
          <stop offset="100%" stopColor={offline ? '#475569' : '#0F172A'} />
        </linearGradient>
      </defs>
      <rect width="28" height="28" rx="7.5" fill={`url(#${gradId})`} />
      <rect x="0.5" y="0.5" width="27" height="27" rx="7" stroke="#FFFFFF" strokeOpacity="0.14" strokeWidth="1" />
      <path d="M14 6.5V21.5M6.5 14H21.5" stroke="#FFFFFF" strokeWidth="1.4" strokeOpacity="0.38" strokeLinecap="round" />
      <circle cx="14" cy="14" r="3.4" fill="#FFFFFF" />
      {busy && (
        <circle
          className="ad-beacon-pulse"
          cx="19.6"
          cy="8.4"
          r="3.5"
          stroke="#2F6BFF"
          strokeWidth="1.25"
          fill="none"
        />
      )}
      <circle
        cx="19.6"
        cy="8.4"
        r="2.35"
        fill={offline ? '#94A3B8' : '#2F6BFF'}
        stroke="#111827"
        strokeWidth="0.9"
      />
    </svg>
  )
}

function SemanticParseBlock({ info }: { info: SemanticParseInfo }) {
  const modeLabel = SEMANTIC_MODE_LABELS[info.mode] ?? info.mode
  const argChips = formatSemanticArgs(info.arguments ?? {})
  const summaryText = info.summary_zh ? humanizeSemanticSummary(info.summary_zh) : ''
  return (
    <div className="ad-semantic-box">
      <div className="ad-semantic-head">
        <span>语义拆解 → 工具调用</span>
        <em className={`ad-semantic-mode ${info.mode === 'llm_tool_call' ? 'is-native' : ''}`}>
          {modeLabel}
        </em>
      </div>
      <div className="ad-semantic-tool">
        <code>{info.tool_name}</code>
        {summaryText && <span>{summaryText}</span>}
      </div>
      {argChips.length > 0 && (
        <div className="ad-semantic-args">
          {argChips.map((chip) => (
            <span key={chip} className="ad-semantic-arg num">{chip}</span>
          ))}
        </div>
      )}
    </div>
  )
}

function ToolStepsChip({
  turn,
  onOpenEvidence,
}: {
  turn: TurnEnvelope
  onOpenEvidence?: (resultId?: string) => void
}) {
  const [open, setOpen] = useState(false)
  const taskLabel = (turn.task_type && TOOL_LABELS[turn.task_type]) || (turn.intent && TOOL_LABELS[turn.intent]) || '空间规划求解'
  const runDur = formatDuration(turn.timings?.run_ms)
  const stages = turn.composite?.stages ?? []
  const checks = turn.composite?.constraint_checks ?? []
  const passedChecks = checks.filter((c) => c.passed).length
  const isRunning = turn.status === 'RUNNING'

  if (!turn.task_type && !stages.length && !runDur && !isRunning && !turn.semantic_parse) return null

  const summaryLabel = isRunning
    ? `正在调用 ${taskLabel}…`
    : stages.length > 0
      ? `调用 ${taskLabel}（${stages.length} 阶段）${runDur ? ` · ${runDur}` : ''}`
      : `调用 ${taskLabel}${runDur ? ` · ${runDur}` : ''}`

  return (
    <div className={`ad-tool-wrap ${open ? 'is-open' : ''}`}>
      <button
        type="button"
        className={`ad-tool-chip ${isRunning ? 'is-running' : ''} status-${turn.status.toLowerCase()}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {isRunning ? (
          <LoaderCircle size={12} className="spin" />
        ) : turn.status === 'SUCCEEDED' ? (
          <Cpu size={12} />
        ) : turn.status === 'NEEDS_CLARIFICATION' ? (
          <CircleHelp size={12} />
        ) : (
          <AlertTriangle size={12} />
        )}
        <span className="ad-tool-text">{summaryLabel}</span>
        {!isRunning && <ChevronDown size={12} className="ad-tool-chev" />}
      </button>

      {open && !isRunning && (
        <div className="ad-tool-drawer">
          {turn.semantic_parse && <SemanticParseBlock info={turn.semantic_parse} />}
          {stages.length > 0 ? (
            <div className="ad-stage-list">
              {stages.map((st) => {
                const dur = formatDuration(st.duration_ms)
                return (
                  <div key={st.stage_id} className="ad-stage-row">
                    <i className={`ad-stage-dot ${st.status === 'COMPLETED' ? 'ok' : 'warn'}`} />
                    <span className="ad-stage-name">{STAGE_LABELS[st.stage_id] ?? st.stage_id}</span>
                    <span className="ad-stage-meta num">
                      {dur ?? '—'}
                    </span>
                    <span className="ad-stage-state">
                      {st.solver_status === 'OPTIMAL' ? '最优' : st.status === 'COMPLETED' ? '完成' : st.status}
                    </span>
                  </div>
                )
              })}
              {checks.length > 0 && (
                <div className="ad-tool-foot">
                  <span>约束契约核验</span>
                  <b className="num">{passedChecks} / {checks.length} 项通过</b>
                </div>
              )}
            </div>
          ) : (
            <div className="ad-tool-kv">
              <div>
                <span>执行工具</span>
                <b>{taskLabel}</b>
              </div>
              {runDur && (
                <div>
                  <span>求解耗时</span>
                  <b className="num">{runDur}</b>
                </div>
              )}
              <div>
                <span>核验状态</span>
                <b className={turn.status === 'SUCCEEDED' ? 'tone-ok' : ''}>
                  {turn.status === 'SUCCEEDED' ? '约束核验通过' : turn.status === 'NEEDS_CLARIFICATION' ? '等待补充条件' : '未完成'}
                </b>
              </div>
              {turn.llm?.fallback_used !== undefined && (
                <div>
                  <span>意图解析</span>
                  <b>{turn.llm.fallback_used ? '规则引擎解析' : '语言模型解析'}</b>
                </div>
              )}
              <div>
                <span>数据口径</span>
                <b>实时求解绑定 · 演示数据</b>
              </div>
            </div>
          )}

          {stages.length > 0 && (
            <div className="ad-tool-provenance">数据口径：实时求解绑定 · 演示数据</div>
          )}

          {onOpenEvidence && turn.result_id && turn.status === 'SUCCEEDED' && (
            <button
              type="button"
              className="ad-evidence-btn"
              onClick={() => onOpenEvidence(turn.result_id ?? undefined)}
            >
              <FileCheck2 size={12} />
              <span>查看计算审计证据</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function MiniBottleneckBar({ data }: { data: BottleneckBreakdown }) {
  const usePersons = data.noConnPersons + data.capShortPersons > 0
  const distVal = usePersons ? data.noConnPersons : data.noConnNodes
  const capVal = usePersons ? data.capShortPersons : data.capShortNodes
  const unit = usePersons ? '人' : '个网格'
  const total = Math.max(distVal + capVal, 1)
  const distPct = (distVal / total) * 100
  const capPct = (capVal / total) * 100

  return (
    <div className="ad-bottleneck">
      <div className="ad-bn-head">
        <span>缺口归因结构</span>
        <b className="num">{intFmt.format(total)} {unit}</b>
      </div>
      <div className="ad-bn-track" aria-hidden="true">
        <div className="ad-bn-seg is-dist" style={{ width: `${distPct}%` }} />
        <div className="ad-bn-seg is-cap" style={{ width: `${capPct}%` }} />
      </div>
      <div className="ad-bn-legend">
        <span><i className="is-dist" />步行盲区 <b className="num">{distPct.toFixed(1)}%</b>（{intFmt.format(distVal)}）</span>
        <span><i className="is-cap" />容量满载 <b className="num">{capPct.toFixed(1)}%</b>（{intFmt.format(capVal)}）</span>
      </div>
    </div>
  )
}

function MiniRecoveryStrip({
  baseServed,
  dmgServed,
  recServed,
  loss,
  gain,
}: {
  baseServed: number | null
  dmgServed: number | null
  recServed: number | null
  loss: number | null
  gain: number | null
}) {
  if (dmgServed === null || recServed === null) return null
  return (
    <div className="ad-tristate">
      {baseServed !== null && (
        <div className="ad-tri-cell">
          <span>灾前基线</span>
          <b className="num">{intFmt.format(Math.round(baseServed))}</b>
        </div>
      )}
      <div className="ad-tri-cell is-damage">
        <span>受灾后</span>
        <b className="num">{intFmt.format(Math.round(dmgServed))}</b>
        {loss !== null && loss > 0 && <small className="num">−{intFmt.format(Math.round(loss))}</small>}
      </div>
      <div className="ad-tri-cell is-recovery">
        <span>恢复后</span>
        <b className="num">{intFmt.format(Math.round(recServed))}</b>
        {gain !== null && gain > 0 && <small className="num">+{intFmt.format(Math.round(gain))}</small>}
      </div>
    </div>
  )
}

function compactShelterLabel(name: string): string {
  let short = name
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/^中山(?=石岐|漫画)/, '')
    .replace(/^(?:石岐|东区)街道/, '')
    .replace(/(?:室内)?应急避[护难](?:场所|中心)$/, '')
    .replace(/避护中心$/, '')
    .replace(/党群服务中心办公楼.*$/, '')
    .replace(/经联社办公楼.*$/, '')
    .replace(/（[^）]*）$/, '')
    .replace(/^孙中山纪念堂前广场$/, '纪念堂广场')
    .replace(/^石岐厚兴/, '')
    .replace(/华侨中学初中部$/, '华侨初中')
    .replace(/华侨中学高中部$/, '华侨高中')
    .replace(/市第一中学/, '中山一中')
    .trim()
  if (!short) short = name
  return short.length > 7 ? `${short.slice(0, 7)}…` : short
}

function MiniMetricStrip({ turn, hasBottleneck = false }: { turn: TurnEnvelope; hasBottleneck?: boolean }) {
  const m = turn.metrics
  if (!m) return null
  const items: Array<{ label: string; value: string; tone?: 'blue' | 'pine' | 'vermilion' }> = []
  const cov = typeof m.optimized_coverage_ratio === 'number'
    ? m.optimized_coverage_ratio
    : typeof m.coverage_ratio === 'number'
      ? m.coverage_ratio
      : null
  const served = typeof m.optimized_served_demand === 'number'
    ? m.optimized_served_demand
    : typeof m.served_demand === 'number'
      ? m.served_demand
      : null
  const totalDemand = typeof m.total_demand === 'number' && m.total_demand > 0 ? m.total_demand : null
  const walk = typeof m.optimized_weighted_walk_time_min === 'number'
    ? m.optimized_weighted_walk_time_min
    : typeof m.weighted_walk_time_min === 'number'
      ? m.weighted_walk_time_min
      : null
  const isStress = turn.task_type === 'stress_test'
  const isInterveneGain = (turn.task_type === 'diagnose_intervene' || turn.task_type === 'optimize' || turn.task_type === 'optimize_budget')
    && typeof m.optimized_served_demand === 'number'
    && typeof m.served_demand === 'number'
    && m.optimized_served_demand > m.served_demand
  const reliefGain = isInterveneGain
    ? Math.round((m.optimized_served_demand as number) - (m.served_demand as number))
    : null

  if (cov !== null) {
    items.push({
      label: isInterveneGain ? '扩容后覆盖' : '覆盖率',
      value: `${(cov <= 1.0001 ? cov * 100 : cov).toFixed(1)}%`,
      tone: isStress ? 'vermilion' : isInterveneGain ? 'pine' : 'blue',
    })
  }
  if (served !== null) {
    items.push({ label: isInterveneGain ? '扩容后服务' : '已服务', value: `${intFmt.format(Math.round(served))} 人` })
  }
  if (reliefGain !== null && reliefGain > 0) {
    items.push({ label: '扩容新增', value: `+${intFmt.format(reliefGain)} 人`, tone: 'pine' })
  } else if (walk !== null) {
    items.push({ label: '加权步行', value: `${walk.toFixed(1)} 分钟` })
  }
  if (!items.length) return null

  const covPct = cov !== null
    ? Math.max(0, Math.min(100, cov <= 1.0001 ? cov * 100 : cov))
    : served !== null && totalDemand
      ? Math.max(0, Math.min(100, (served / totalDemand) * 100))
      : null

  return (
    <div className="ad-metric-wrap">
      <div className="ad-metric-strip">
        {items.map((item) => (
          <div key={item.label} className={`ad-metric-pill ${item.tone ? `tone-${item.tone}` : ''}`}>
            <span>{item.label}</span>
            <b className="num">{item.value}</b>
          </div>
        ))}
      </div>
      {!hasBottleneck && totalDemand !== null && served !== null && covPct !== null && (
        <div className="ad-cov-bar">
          <div className="ad-cov-head">
            <span>应急需求覆盖占比</span>
            <b className="num">{intFmt.format(Math.round(served))} / {intFmt.format(Math.round(totalDemand))} 人</b>
          </div>
          <div className="ad-cov-track" aria-hidden="true">
            <div
              className={`ad-cov-fill ${isStress ? 'is-stress' : 'is-assess'}`}
              style={{ width: `${Math.max(covPct, 1.5)}%` }}
            />
          </div>
        </div>
      )}
    </div>
  )
}

function MiniGreenfieldStrip({ gf }: { gf: GreenfieldSummary }) {
  const covJumpPp = Math.max(0, (gf.final_coverage_ratio - gf.baseline_coverage_ratio) * 100)
  const hasSavings = gf.cost_saved_units > 0 && gf.cost_saved_ratio > 0.005
  return (
    <div className="ad-tristate ad-gf-strip">
      <div className="ad-tri-cell is-greenfield">
        <span>规划后覆盖率</span>
        <b className="num">{(gf.final_coverage_ratio * 100).toFixed(1)}%</b>
        <small className="num">+{covJumpPp.toFixed(1)}pp</small>
      </div>
      <div className="ad-tri-cell">
        <span>拟建永久 + 临时</span>
        <b className="num">{gf.total_new_sites} 处</b>
        <small className="num">永 {gf.permanent_count} · 临 {gf.temporary_count}</small>
      </div>
      <div className="ad-tri-cell is-recovery">
        <span>{hasSavings ? '省成本 / 利用率' : '资源利用率'}</span>
        <b className="num">
          {hasSavings
            ? `省 ${(gf.cost_saved_ratio * 100).toFixed(0)}%`
            : `${(gf.new_capacity_utilization * 100).toFixed(0)}%`}
        </b>
        <small className="num">
          {hasSavings
            ? `利用率 ${(gf.new_capacity_utilization * 100).toFixed(0)}%`
            : `成本 ${gf.total_cost_units} 单位`}
        </small>
      </div>
    </div>
  )
}

function compactProposedLabel(name: string): string {
  const clean = name.replace(/拟建(?:永久|临时)所?/g, '').trim()
  const idxMatch = clean.match(/^(.*?)(?:·(\d+))$/)
  let base = (idxMatch ? idxMatch[1] : clean)
    .replace(/片区$/g, '')
    .replace(/社区$/g, '')
    .replace(/华侨中学初中部/g, '华侨初中')
    .replace(/华侨中学高中部/g, '华侨高中')
    .replace(/^(.{3,})小学$/, '$1')
    .replace(/^石岐(?=中心小学|第一城)/, '')
    .replace(/·+/g, '·')
    .replace(/^·|·$/g, '')
    .trim()
  const suffix = idxMatch ? `·${idxMatch[2]}` : ''
  if (!base) base = clean || name
  const maxBase = suffix ? 5 : 7
  if (base.length > maxBase) base = `${base.slice(0, maxBase)}…`
  return `${base}${suffix}`
}

function AssistantBubble({
  message,
  prevSubstantiveTurn,
  shelterById,
  onShowOnMap,
  onFocusShelter,
  onFocusProposedSite,
  onOpenResults,
  onOpenEvidence,
}: {
  message: WorkspaceMessage
  prevSubstantiveTurn: TurnEnvelope | null
  shelterById: Map<string, ShelterRecord>
  onShowOnMap: (shelters: ShelterRecord[]) => void
  onFocusShelter: (shelter: ShelterRecord) => void
  onFocusProposedSite: (site: ProposedShelterSite) => void
  onOpenResults: (stage: PlanningStage | 'auto') => void
  onOpenEvidence?: (resultId?: string) => void
}) {
  const turn = message.turn
  if (!turn) return null

  const status = turn.status
  const startedAt = useMemo(() => {
    const t = Date.parse(message.createdAt)
    return Number.isFinite(t) ? t : Date.now()
  }, [message.createdAt])

  const errorMessage = typeof turn.error === 'object' && turn.error
    ? turn.error.message ?? ''
    : typeof turn.error === 'string'
      ? turn.error
      : ''

  const rawText = turn.clarification?.question ?? turn.message ?? errorMessage
  const summary = useMemo(
    () => buildExecutiveSummary(turn, rawText || '', shelterById),
    [rawText, shelterById, turn],
  )

  // Inherit shelters & multi-tier option metadata from explained planning turn when explain_result refers to an earlier run
  const selectedOptions = useMemo<SelectedOptionMeta[]>(() => {
    const direct = extractSelectedOptions(turn, rawText || '', shelterById)
    if (direct.length > 0) return direct
    if (turn.task_type === 'explain_result' && prevSubstantiveTurn) {
      return extractSelectedOptions(prevSubstantiveTurn, prevSubstantiveTurn.message ?? '', shelterById)
    }
    return []
  }, [prevSubstantiveTurn, rawText, shelterById, turn])

  const relatedShelters = useMemo(() => {
    if (summary.selectedShelters.length > 0) return summary.selectedShelters
    if (turn.task_type === 'explain_result' && prevSubstantiveTurn) {
      return extractMentionedShelters(prevSubstantiveTurn, prevSubstantiveTurn.message ?? '', shelterById)
    }
    return []
  }, [prevSubstantiveTurn, shelterById, summary.selectedShelters, turn.task_type])

  const actionTargets = useMemo<Array<{ key: string; shelter: ShelterRecord; tierLabel: 'Ⅰ档' | 'Ⅱ档' | null }>>(() => {
    if (selectedOptions.length > 0) {
      return selectedOptions.slice(0, 4).map((opt) => ({
        key: opt.optionId,
        shelter: opt.shelter,
        tierLabel: opt.tierLabel,
      }))
    }
    return relatedShelters.slice(0, 3).map((s) => ({
      key: s.shelter_id,
      shelter: s,
      tierLabel: null,
    }))
  }, [relatedShelters, selectedOptions])

  // Detect recovery 3-state comparison either on the turn itself or when explaining a recovery turn
  const recoveryComp = useMemo(() => {
    if (turn.composite?.comparison) return turn.composite.comparison
    if (
      turn.task_type === 'explain_result'
      && prevSubstantiveTurn?.composite?.comparison
      && /灾后恢复解释|恢复方案明细/.test(rawText || '')
    ) {
      return prevSubstantiveTurn.composite.comparison
    }
    return null
  }, [prevSubstantiveTurn, rawText, turn.composite, turn.task_type])

  const greenfield = useMemo(() => {
    if (turn.task_type === 'greenfield_plan' && turn.greenfield) return turn.greenfield
    if (
      turn.task_type === 'explain_result'
      && prevSubstantiveTurn?.task_type === 'greenfield_plan'
      && prevSubstantiveTurn.greenfield
    ) {
      return prevSubstantiveTurn.greenfield
    }
    return null
  }, [prevSubstantiveTurn, turn.greenfield, turn.task_type])
  const topProposedSites = useMemo(() => {
    if (!greenfield?.proposed_sites?.length) return []
    return [...greenfield.proposed_sites]
      .sort((a, b) => b.served_persons - a.served_persons)
      .slice(0, 4)
  }, [greenfield])

  const effectiveTurn = turn.task_type === 'explain_result' && prevSubstantiveTurn ? prevSubstantiveTurn : turn
  const effectiveStage = turnStage(effectiveTurn)

  const showMapAction = status === 'SUCCEEDED' && (
    relatedShelters.length > 0
    || Boolean(greenfield)
    || Boolean(turn.result_id)
    || ['assess', 'stress_test', 'disaster_recovery', 'greenfield_plan', 'optimize', 'explain_result', 'diagnose_intervene'].includes(turn.task_type ?? '')
  )

  const markdownLines = useMemo(() => {
    const lines: string[] = []
    if (summary.headline) lines.push(summary.headline)
    for (const b of summary.bullets) {
      lines.push(b.startsWith('- ') ? b : `- ${b}`)
    }
    return lines
  }, [summary.bullets, summary.headline])

  return (
    <article className={`ad-msg ad-msg-assistant status-${status.toLowerCase()}`}>
      <div className="ad-tool-bar">
        <ToolStepsChip turn={turn} onOpenEvidence={onOpenEvidence} />
        {message.createdAt && <span className="ad-msg-time num">{formatTime(message.createdAt)}</span>}
      </div>

      <div className="ad-assistant-body">
        {status === 'RUNNING' ? (
          <ThinkingIndicator startedAt={startedAt} prompt={turn.user_text} />
        ) : (
          <>
            {markdownLines.length > 0 ? (
              <MarkdownContent lines={markdownLines} />
            ) : (
              <p className="ad-md-p">
                {status === 'FAILED'
                  ? '本次分析未能完成，请调整提问条件后重试。'
                  : status === 'CANCELLED'
                    ? '已取消当前请求。'
                    : '已完成计算，可点击下方按钮查看地图分布。'}
              </p>
            )}

            {status === 'SUCCEEDED' && greenfield ? (
              <MiniGreenfieldStrip gf={greenfield} />
            ) : status === 'SUCCEEDED' && recoveryComp ? (
              <MiniRecoveryStrip
                baseServed={typeof recoveryComp.baseline?.served_demand === 'number' ? recoveryComp.baseline.served_demand : null}
                dmgServed={typeof recoveryComp.damaged?.served_demand === 'number' ? recoveryComp.damaged.served_demand : null}
                recServed={typeof recoveryComp.recovered?.optimized_served_demand === 'number' ? recoveryComp.recovered.optimized_served_demand : null}
                loss={typeof recoveryComp.damage_service_loss === 'number' ? recoveryComp.damage_service_loss : null}
                gain={typeof recoveryComp.recovery_service_gain === 'number' ? recoveryComp.recovery_service_gain : null}
              />
            ) : (
              status === 'SUCCEEDED' && <MiniMetricStrip turn={turn} hasBottleneck={Boolean(summary.bottleneck)} />
            )}

            {status === 'SUCCEEDED' && summary.bottleneck && (
              <MiniBottleneckBar data={summary.bottleneck} />
            )}

            {status === 'NEEDS_CLARIFICATION' && (
              <div className="ad-clarify-note">
                <CircleHelp size={13} />
                <span>直接在下方补充条件，我会接着继续完成分析。</span>
              </div>
            )}

            {showMapAction && (
              greenfield ? (
                <div className="ad-map-actions-stack">
                  <div className="ad-action-primary-row">
                    <button
                      type="button"
                      className="ad-map-btn results greenfield"
                      onClick={() => onOpenResults('greenfield')}
                    >
                      <span>查看选址简报</span>
                      <ArrowRight size={12} />
                    </button>
                    <button
                      type="button"
                      className="ad-map-btn primary"
                      onClick={() => onShowOnMap([])}
                    >
                      <MapPin size={12} />
                      <span>显示在地图</span>
                    </button>
                    <span className="ad-action-count num">{greenfield.total_new_sites} 处拟建点</span>
                  </div>
                  {topProposedSites.length > 0 && (
                    <div className="ad-action-shelter-row">
                      {topProposedSites.map((site) => (
                        <button
                          key={site.site_id}
                          type="button"
                          className="ad-map-btn shelter"
                          title={`定位到「${site.name}」· ${site.facility_type === 'permanent' ? '拟建永久' : '拟建临时'} · 服务 ${intFmt.format(Math.round(site.served_persons))} 人`}
                          aria-label={`定位到 ${site.name}`}
                          onClick={() => onFocusProposedSite(site)}
                        >
                          <span>{compactProposedLabel(site.name)}</span>
                          <em className={`ad-site-tag ${site.facility_type === 'permanent' ? 'is-perm' : 'is-temp'}`}>
                            {site.facility_type === 'permanent' ? '永久' : '临时'}
                          </em>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (recoveryComp && actionTargets.length >= 3) || (actionTargets.length >= 3 && actionTargets.some((t) => t.tierLabel)) ? (
                <div className="ad-map-actions-stack">
                  <div className="ad-action-primary-row">
                    {recoveryComp && (
                      <button
                        type="button"
                        className="ad-map-btn results"
                        onClick={() => onOpenResults('recover')}
                      >
                        <span>查看效果简报</span>
                        <ArrowRight size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="ad-map-btn primary"
                      onClick={() => onShowOnMap(relatedShelters)}
                    >
                      <MapPin size={12} />
                      <span>显示在地图</span>
                    </button>
                    <span className="ad-action-count num">{actionTargets.length} 处扩容点</span>
                  </div>
                  <div className="ad-action-shelter-row">
                    {actionTargets.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        className="ad-map-btn shelter"
                        title={item.tierLabel ? `定位到「${item.shelter.name} · ${item.tierLabel}」` : `定位到「${item.shelter.name}」`}
                        aria-label={item.tierLabel ? `定位到 ${item.shelter.name} ${item.tierLabel}` : `定位到 ${item.shelter.name}`}
                        onClick={() => onFocusShelter(item.shelter)}
                      >
                        <span>{compactShelterLabel(item.shelter.name)}</span>
                        {item.tierLabel && (
                          <em className={`ad-tier-tag ${item.tierLabel === 'Ⅱ档' ? 'is-t2' : 'is-t1'}`}>
                            {item.tierLabel}
                          </em>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className={`ad-map-actions ${recoveryComp && actionTargets.some((t) => t.tierLabel) ? 'is-multi' : ''}`}>
                  {recoveryComp || effectiveStage === 'recover' ? (
                    <button
                      type="button"
                      className="ad-map-btn results"
                      onClick={() => onOpenResults('recover')}
                    >
                      <span>查看效果简报</span>
                      <ArrowRight size={12} />
                    </button>
                  ) : effectiveStage === 'assess' ? (
                    <button
                      type="button"
                      className="ad-map-btn results assess"
                      onClick={() => onOpenResults('assess')}
                    >
                      <span>查看评估效果</span>
                      <ArrowRight size={12} />
                    </button>
                  ) : effectiveStage === 'damage' ? (
                    <button
                      type="button"
                      className="ad-map-btn results damage"
                      onClick={() => onOpenResults('damage')}
                    >
                      <span>查看受灾效果</span>
                      <ArrowRight size={12} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="ad-map-btn primary"
                    onClick={() => onShowOnMap(relatedShelters)}
                  >
                    <MapPin size={12} />
                    <span>显示在地图</span>
                  </button>
                  {actionTargets.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className="ad-map-btn shelter"
                      title={item.tierLabel ? `定位到「${item.shelter.name} · ${item.tierLabel}」` : `定位到「${item.shelter.name}」`}
                      aria-label={item.tierLabel ? `定位到 ${item.shelter.name} ${item.tierLabel}` : `定位到 ${item.shelter.name}`}
                      onClick={() => onFocusShelter(item.shelter)}
                    >
                      <span>{compactShelterLabel(item.shelter.name)}</span>
                      {item.tierLabel && (
                        <em className={`ad-tier-tag ${item.tierLabel === 'Ⅱ档' ? 'is-t2' : 'is-t1'}`}>
                          {item.tierLabel}
                        </em>
                      )}
                    </button>
                  ))}
                </div>
              )
            )}
          </>
        )}
      </div>
    </article>
  )
}

export function AgentDock({
  region,
  shelters,
  ready,
  submitting,
  demoRunning = false,
  localError,
  onRun,
  onCancel,
  onResetSession,
  onOpenEvidence,
}: AgentDockProps) {
  const queryClient = useContext(QueryClientContext)
  const agentOpen = useWorkspace((s) => s.agentOpen)
  const setAgentOpen = useWorkspace((s) => s.setAgentOpen)
  const sessionId = useWorkspace((s) => s.sessionId)
  const activeResultId = useWorkspace((s) => s.activeResultId)
  const messages = useWorkspace((s) => s.messages)
  const activeStatus = useWorkspace((s) => s.activeStatus)
  const activeTurnId = useWorkspace((s) => s.activeTurnId)
  const walkMin = useWorkspace((s) => s.walkMin)
  const demandRatio = useWorkspace((s) => s.demandRatio)
  const budgetId = useWorkspace((s) => s.budgetId)
  const selectedShelterId = useWorkspace((s) => s.selectedShelterId)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setWalkMin = useWorkspace((s) => s.setWalkMin)
  const setDemandRatio = useWorkspace((s) => s.setDemandRatio)
  const setBudgetId = useWorkspace((s) => s.setBudgetId)
  const setTargetCoverage = useWorkspace((s) => s.setTargetCoverage)
  const setFacilityMode = useWorkspace((s) => s.setFacilityMode)
  const setPlanTab = useWorkspace((s) => s.setPlanTab)
  const setResultsStage = useWorkspace((s) => s.setResultsStage)
  const pushStageSnapshot = useWorkspace((s) => s.pushStageSnapshot)
  const undoLastStage = useWorkspace((s) => s.undoLastStage)
  const rollbackStage = useWorkspace((s) => s.rollbackStage)
  const setSelectedShelterId = useWorkspace((s) => s.setSelectedShelterId)
  const setStressedShelterIds = useWorkspace((s) => s.setStressedShelterIds)
  const setRecoveryPlan = useWorkspace((s) => s.setRecoveryPlan)
  const flyTo = useWorkspace((s) => s.flyTo)
  const flyToOverview = useWorkspace((s) => s.flyToOverview)
  const setPage = useWorkspace((s) => s.setPage)

  const [draft, setDraft] = useState('')
  const [hasUnread, setHasUnread] = useState(false)
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const [rollbackNotice, setRollbackNotice] = useState<string | null>(null)
  const [scrollEdge, setScrollEdge] = useState({ top: false, bottom: false })
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const lastSeenIdRef = useRef<string | null>(null)
  const syncedGreenfieldTurnRef = useRef<string | null>(null)

  const syncScrollEdges = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const top = el.scrollTop > 6
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 6
    setScrollEdge((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
  }, [])

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])

  const latestAssistantTurn = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const t = messages[i].turn
      if (t) return t
    }
    return null
  }, [messages])

  const hasSubstantiveResult = useMemo(
    () => messages.some((m) => m.turn?.status === 'SUCCEEDED' && m.turn.task_type !== 'explain_result'),
    [messages],
  )

  const lastSpatialContext = useMemo(() => {
    const spatialTypes = new Set([
      'assess', 'stress_test', 'disaster_recovery', 'greenfield_plan', 'diagnose_intervene', 'optimize', 'optimize_budget',
    ])
    let spatialTurn: TurnEnvelope | null = null
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const t = messages[i].turn
      if (t?.status === 'SUCCEEDED' && ((t.task_type && spatialTypes.has(t.task_type)) || t.composite?.comparison)) {
        spatialTurn = t
        break
      }
    }
    const lastSpatialTask = spatialTurn
      ? (spatialTurn.task_type ?? (spatialTurn.composite?.comparison ? 'disaster_recovery' : null))
      : null
    let lastDamagedIds: string[] = []
    if (lastSpatialTask === 'disaster_recovery' && recoveryPlan?.damagedIds?.length) {
      lastDamagedIds = recoveryPlan.damagedIds
    } else if (spatialTurn?.user_text && (lastSpatialTask === 'disaster_recovery' || lastSpatialTask === 'stress_test')) {
      const beforeCand = spatialTurn.user_text.split('候选项目')[0] ?? spatialTurn.user_text
      lastDamagedIds = Array.from(new Set((beforeCand.match(/zs_[a-f0-9]{6,12}/gi) ?? []).map((id) => id.toLowerCase())))
    }
    const compBudget = spatialTurn?.composite?.comparison?.budget_units
      ?? spatialTurn?.composite?.comparison?.recovered?.budget_units
    const lastRecoveryBudget = lastSpatialTask === 'disaster_recovery'
      ? (typeof compBudget === 'number' ? compBudget : recoveryPlan?.budget ?? null)
      : null
    return { lastSpatialTask, lastDamagedIds, lastRecoveryBudget }
  }, [messages, recoveryPlan])

  const isBusy = submitting || activeStatus === 'RUNNING'
  const inputDisabled = !ready || isBusy || demoRunning

  // Track unread replies that arrive while the dock is minimized/closed
  useEffect(() => {
    if (!latestAssistantTurn) {
      lastSeenIdRef.current = null
      setHasUnread(false)
      return
    }
    const isTerminal = latestAssistantTurn.status !== 'RUNNING'
    if (agentOpen) {
      if (isTerminal) lastSeenIdRef.current = latestAssistantTurn.turn_id
      setHasUnread(false)
    } else if (isTerminal && latestAssistantTurn.turn_id !== lastSeenIdRef.current) {
      setHasUnread(true)
    }
  }, [agentOpen, latestAssistantTurn])

  // Auto-scroll stream cleanly to the bottom of the latest turn so delta cards and action buttons stay visible
  useEffect(() => {
    if (!agentOpen || !listRef.current) return
    const el = listRef.current
    el.scrollTop = el.scrollHeight
    syncScrollEdges()
  }, [agentOpen, isBusy, messages.length, latestAssistantTurn?.turn_id, latestAssistantTurn?.status, latestAssistantTurn?.message, syncScrollEdges])

  // Focus composer shortly after opening
  useEffect(() => {
    if (agentOpen) {
      const timer = window.setTimeout(() => inputRef.current?.focus(), 180)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [agentOpen])

  // Global Cmd+K / Ctrl+K shortcut toggles the floating AI dock cleanly
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        const currentlyOpen = useWorkspace.getState().agentOpen
        if (!currentlyOpen && latestAssistantTurn && latestAssistantTurn.status !== 'RUNNING') {
          lastSeenIdRef.current = latestAssistantTurn.turn_id
          setHasUnread(false)
        }
        setAgentOpen(!currentlyOpen)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [latestAssistantTurn, setAgentOpen])

  // Sync workspace state whenever a greenfield_plan turn completes via raw backend semantic tool-calling
  useEffect(() => {
    if (
      latestAssistantTurn?.status === 'SUCCEEDED'
      && latestAssistantTurn.task_type === 'greenfield_plan'
      && latestAssistantTurn.greenfield
      && syncedGreenfieldTurnRef.current !== latestAssistantTurn.turn_id
    ) {
      syncedGreenfieldTurnRef.current = latestAssistantTurn.turn_id
      setPlanTab('greenfield')
      setTargetCoverage(latestAssistantTurn.greenfield.target_coverage_ratio)
      setFacilityMode(latestAssistantTurn.greenfield.facility_mode)
    }
  }, [latestAssistantTurn, setFacilityMode, setPlanTab, setTargetCoverage])

  // Clear error dismissal whenever a new error arrives
  useEffect(() => {
    if (localError !== dismissedError) setDismissedError(null)
  }, [localError, dismissedError])

  // Auto-dismiss transient rollback confirmation notice
  useEffect(() => {
    if (!rollbackNotice) return undefined
    const timer = window.setTimeout(() => setRollbackNotice(null), 4800)
    return () => window.clearTimeout(timer)
  }, [rollbackNotice])

  const followUpChips = useMemo<Array<{ label: string; prompt: string; featured: boolean; nlRoute?: boolean }>>(() => {
    const justExplained = latestAssistantTurn?.status === 'SUCCEEDED' && latestAssistantTurn.task_type === 'explain_result'
    const justDiagnosed = latestAssistantTurn?.status === 'SUCCEEDED' && latestAssistantTurn.task_type === 'diagnose_intervene'
    const justGreenfield = latestAssistantTurn?.status === 'SUCCEEDED' && latestAssistantTurn.task_type === 'greenfield_plan'
    const justTempGreenfield = justGreenfield && latestAssistantTurn?.greenfield?.facility_mode === 'temporary'
    const afterAssessOrStress = lastSpatialContext.lastSpatialTask === 'assess' || lastSpatialContext.lastSpatialTask === 'stress_test'
    const greenfieldChip = {
      label: '一键选址规划（90%覆盖）',
      prompt: '一键规划临时和永久避难所，让覆盖率达到90%且不浪费资源',
      featured: false,
      nlRoute: true,
    }
    if (hasSubstantiveResult && justExplained) {
      return [
        afterAssessOrStress
          ? { label: '当前情况如何缓解', prompt: '当前情况如何缓解', featured: true, nlRoute: true }
          : { label: '缺口瓶颈原因', prompt: '请诊断当前区域未服务需求的主要瓶颈原因（容量不足还是步行距离受限）。', featured: true },
        greenfieldChip,
        { label: '10分 vs 20分步行', prompt: '请对比步行阈值 10 分钟和 20 分钟下的避难服务覆盖率差异。', featured: false },
      ]
    }
    if (hasSubstantiveResult) {
      return [
        { label: '解释一下刚才的结果', prompt: '解释一下刚才的结果', featured: true },
        ...(afterAssessOrStress
          ? [{ label: '当前情况如何缓解', prompt: '当前情况如何缓解', featured: true, nlRoute: true }]
          : justGreenfield
            ? [
                justTempGreenfield
                  ? { label: '切换混合建制（90%）', prompt: '一键规划临时和永久避难所，让覆盖率达到90%且不浪费资源', featured: false, nlRoute: true }
                  : { label: '10分钟85%临时选址', prompt: '10分钟步行达到85%覆盖率需要新建几处临时避难所', featured: false, nlRoute: true },
              ]
            : justDiagnosed
              ? [{ ...greenfieldChip, featured: true }]
              : [{ label: '缺口瓶颈原因', prompt: '请诊断当前区域未服务需求的主要瓶颈原因（容量不足还是步行距离受限）。', featured: false }]),
        justGreenfield
          ? { label: '10分 vs 20分步行', prompt: '请对比步行阈值 10 分钟和 20 分钟下的避难服务覆盖率差异。', featured: false }
          : greenfieldChip,
      ]
    }
    const ratioPct = Math.round(demandRatio * 100)
    return [
      { ...greenfieldChip, featured: true },
      {
        label: `评估 ${walkMin} 分钟步行覆盖`,
        prompt: `评估${region.town}当前避难服务覆盖情况，需求比例为${Number(demandRatio.toFixed(2))}，步行时间为${walkMin}分钟。`,
        featured: false,
      },
      {
        label: '缺口瓶颈诊断',
        prompt: `请诊断${region.town}当前避难未覆盖需求的主要瓶颈原因（步行距离盲区还是容量不足），需求比例 ${ratioPct}%。`,
        featured: false,
      },
    ]
  }, [demandRatio, hasSubstantiveResult, lastSpatialContext.lastSpatialTask, latestAssistantTurn?.greenfield?.facility_mode, latestAssistantTurn?.status, latestAssistantTurn?.task_type, region.town, walkMin])

  const getCachedResultRows = useCallback((): AssignmentRow[] => {
    if (!queryClient || !sessionId || !activeResultId) return []
    const cached = queryClient.getQueryData<ResultLayers>(['result-layers', sessionId, activeResultId])
    if (!cached?.layers?.length) return []
    return (
      cached.layers.find((l) => l.layer_id === 'shelter_utilization_baseline')?.rows
      ?? cached.layers.find((l) => l.layer_id === 'shelter_utilization')?.rows
      ?? cached.layers[0]?.rows
      ?? []
    )
  }, [activeResultId, queryClient, sessionId])

  const handleSend = (promptText?: string, opts?: { passthrough?: boolean }) => {
    const text = (promptText ?? draft).trim()
    if (!text || inputDisabled) return
    if (!promptText) setDraft('')
    setRollbackNotice(null)

    if (opts?.passthrough) {
      void onRun(text)
      return
    }

    const cmd = resolveNaturalLanguageCommand({
      text,
      town: region.town,
      shelters,
      resultRows: getCachedResultRows(),
      walkMin,
      demandRatio,
      budgetId,
      selectedShelterId,
      stressedShelterIds,
      lastSpatialTask: lastSpatialContext.lastSpatialTask,
      lastDamagedIds: lastSpatialContext.lastDamagedIds,
      lastRecoveryBudget: lastSpatialContext.lastRecoveryBudget,
    })

    const capturePreSnapshot = () => {
      const ws = useWorkspace.getState()
      const prevSpatial = [...ws.messages].reverse().find((m) => turnStage(m.turn) !== null)?.turn
      const prevStage = turnStage(prevSpatial)
      const prevLabel = prevStage ? PLANNING_STAGE_ZH[prevStage] : '初始沙盘'
      return pushStageSnapshot(prevLabel, prevStage)
    }

    if (cmd.kind === 'undo_step') {
      const res = undoLastStage()
      if (res) {
        if (sessionId) void api.rollbackSession(sessionId, res.survivingTurnIds)
        setRollbackNotice(`已回退至「${res.restoredLabel}」状态`)
      } else {
        setRollbackNotice('当前已处于初始状态，暂无可回退的上一步。')
      }
      return
    }

    if (cmd.kind === 'rollback_stage') {
      const res = rollbackStage(cmd.stage)
      const label = PLANNING_STAGE_ZH[cmd.stage]
      if (res.removedCount > 0) {
        if (sessionId) void api.rollbackSession(sessionId, res.survivingTurnIds)
        setRollbackNotice(`已撤回「${label}」规划结果，沙盘与效果页已同步更新。`)
      } else {
        setRollbackNotice(`当前会话中暂无可撤回的「${label}」结果。`)
      }
      return
    }

    if (cmd.kind === 'reset_all') {
      onResetSession?.()
      setRollbackNotice('已重置全部规划，回到初始沙盘状态。')
      return
    }

    if (cmd.kind === 'greenfield') {
      const snapshotId = capturePreSnapshot()
      setPage('plan')
      setPlanTab('greenfield')
      setTargetCoverage(cmd.targetCoverage)
      setFacilityMode(cmd.facilityMode)
      setWalkMin(cmd.walkMin)
      setDemandRatio(cmd.demandRatio)
      flyToOverview({ duration: 900 })
      void onRun(cmd.prompt, { displayText: cmd.displayText, snapshotId })
      return
    }

    if (cmd.kind === 'diagnose_relief') {
      const snapshotId = capturePreSnapshot()
      setWalkMin(cmd.walkMin)
      setDemandRatio(cmd.demandRatio)
      setBudgetId(cmd.budgetId)
      if (useWorkspace.getState().page === 'plan' && !cmd.preserveSession) {
        flyToOverview({ duration: 900 })
      }
      void onRun(cmd.prompt, { displayText: cmd.displayText, snapshotId })
      return
    }

    if (cmd.kind === 'recover') {
      const snapshotId = capturePreSnapshot()
      setPage('plan')
      setPlanTab('recover')
      setWalkMin(cmd.walkMin)
      setDemandRatio(cmd.demandRatio)
      setBudgetId(cmd.budgetId)
      setStressedShelterIds(cmd.damagedIds)
      setRecoveryPlan({
        budget: cmd.budget,
        damagedIds: [...cmd.damagedIds],
        candidates: cmd.candidates,
        walkMin: cmd.walkMin,
        demandRatio: cmd.demandRatio,
      })
      if (cmd.damagedShelters.length >= 2) {
        const avgLon = cmd.damagedShelters.reduce((sum, s) => sum + s.lon, 0) / cmd.damagedShelters.length
        const avgLat = cmd.damagedShelters.reduce((sum, s) => sum + s.lat, 0) / cmd.damagedShelters.length
        flyTo(avgLon, avgLat, undefined, cmd.damagedShelters.length >= 3 ? 13.45 : 13.75, {
          pitch: 50,
          bearing: -18,
          duration: 950,
        })
      } else if (cmd.damagedShelters[0]) {
        const target = cmd.damagedShelters[0]
        flyTo(target.lon, target.lat, undefined, 14.1, { pitch: 52, bearing: -18, duration: 950 })
      }
      void onRun(cmd.prompt, { displayText: cmd.displayText, snapshotId })
      return
    }

    if (cmd.kind === 'damage') {
      const snapshotId = capturePreSnapshot()
      setPage('plan')
      setPlanTab('damage')
      setWalkMin(cmd.walkMin)
      setDemandRatio(cmd.demandRatio)
      setStressedShelterIds(cmd.damagedIds)
      if (cmd.damagedShelters.length >= 2) {
        const avgLon = cmd.damagedShelters.reduce((sum, s) => sum + s.lon, 0) / cmd.damagedShelters.length
        const avgLat = cmd.damagedShelters.reduce((sum, s) => sum + s.lat, 0) / cmd.damagedShelters.length
        flyTo(avgLon, avgLat, undefined, cmd.damagedShelters.length >= 3 ? 13.5 : 13.85, {
          pitch: 52,
          bearing: -20,
          duration: 950,
        })
      } else if (cmd.damagedShelters[0]) {
        const target = cmd.damagedShelters[0]
        flyTo(target.lon, target.lat, undefined, 14.5, { pitch: 54, bearing: -24, duration: 950 })
      }
      void onRun(cmd.prompt, { displayText: cmd.displayText, snapshotId })
      return
    }

    if (cmd.kind === 'assess') {
      const snapshotId = capturePreSnapshot()
      setPage('plan')
      setPlanTab('assess')
      setWalkMin(cmd.walkMin)
      setDemandRatio(cmd.demandRatio)
      setStressedShelterIds([])
      setSelectedShelterId(null)
      flyToOverview({ duration: 900 })
      void onRun(cmd.prompt, { displayText: cmd.displayText, snapshotId })
      return
    }

    void onRun(cmd.prompt)
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    handleSend()
  }

  const handleFocusShelter = (shelter: ShelterRecord) => {
    setPage('plan')
    flyTo(shelter.lon, shelter.lat, shelter.shelter_id, 14.6, {
      pitch: 52,
      bearing: -20,
      duration: 950,
    })
  }

  const handleFocusProposedSite = (site: ProposedShelterSite) => {
    setPage('plan')
    flyTo(site.lon, site.lat, site.site_id, 14.8, {
      pitch: 52,
      bearing: -18,
      duration: 950,
    })
  }

  const handleShowOnMap = (related: ShelterRecord[]) => {
    setPage('plan')
    if (related.length === 1) {
      handleFocusShelter(related[0])
      return
    }
    if (related.length > 1) {
      const avgLon = related.reduce((sum, s) => sum + s.lon, 0) / related.length
      const avgLat = related.reduce((sum, s) => sum + s.lat, 0) / related.length
      flyTo(avgLon, avgLat, related[0].shelter_id, 14.1, {
        pitch: 50,
        bearing: -16,
        duration: 950,
      })
      return
    }
    flyToOverview({ duration: 900 })
  }

  const openDock = () => {
    if (latestAssistantTurn && latestAssistantTurn.status !== 'RUNNING') {
      lastSeenIdRef.current = latestAssistantTurn.turn_id
    }
    setHasUnread(false)
    setAgentOpen(true)
  }

  const closeDock = () => {
    if (latestAssistantTurn && latestAssistantTurn.status !== 'RUNNING') {
      lastSeenIdRef.current = latestAssistantTurn.turn_id
    }
    setHasUnread(false)
    setAgentOpen(false)
  }

  // Compute preceding substantive planning turn for each message (used by explain_result map jump & context)
  const prevSubstantiveByIndex = useMemo(() => {
    const out: Array<TurnEnvelope | null> = []
    let lastSub: TurnEnvelope | null = null
    for (const msg of messages) {
      out.push(lastSub)
      if (msg.turn?.status === 'SUCCEEDED' && msg.turn.task_type !== 'explain_result') {
        lastSub = msg.turn
      }
    }
    return out
  }, [messages])

  const visibleError = localError && localError !== dismissedError ? localError : null

  return (
    <div className={`ad-anchor ${agentOpen ? 'is-open' : 'is-collapsed'}`}>
      {!agentOpen ? (
        <button
          type="button"
          className={`ad-launcher ${isBusy ? 'is-busy' : ''} ${hasUnread ? 'has-unread' : ''} ${!ready ? 'is-offline' : ''}`}
          aria-label="打开 ShelterPlan 智能体"
          aria-expanded={false}
          onClick={openDock}
        >
          <span className="ad-launcher-mark" aria-hidden="true">
            <ShelterPlanAgentMark size={30} busy={isBusy} offline={!ready} />
            {hasUnread && ready && <span className="ad-status-dot is-unread" />}
          </span>
          <span className="ad-launcher-copy">
            <strong>ShelterPlan 智能体</strong>
            <small className={isBusy || hasUnread ? 'is-accent' : ''}>
              <i
                className={`ad-launcher-dot ${!ready ? 'is-off' : isBusy || hasUnread ? 'is-active' : 'is-ready'}`}
                aria-hidden="true"
              />
              <span>
                {isBusy
                  ? '正在求解计算…'
                  : hasUnread
                    ? '有新分析结果'
                    : ready
                      ? 'AI 推演 · 结果溯源'
                      : '等待服务连接'}
              </span>
            </small>
          </span>
          <kbd className="ad-kbd" aria-hidden="true">⌘K</kbd>
        </button>
      ) : (
        <section className={`ad-window ${!ready ? 'is-offline' : ''}`} role="dialog" aria-label="ShelterPlan 智能体">
          <header className="ad-head">
            <div className="ad-head-brand">
              <span className="ad-head-mark" aria-hidden="true">
                <ShelterPlanAgentMark size={26} busy={isBusy} offline={!ready} />
              </span>
              <div className="ad-head-copy">
                <strong>ShelterPlan 智能体</strong>
                <small>
                  <i className={`ad-head-dot ${ready ? (isBusy ? 'is-busy' : 'is-ready') : 'is-off'}`} />
                  {isBusy ? '正在分析求解…' : ready ? `${region.town} · 在线` : '等待规划服务'}
                </small>
              </div>
            </div>

            <div className="ad-head-actions">
              {onResetSession && messages.length > 0 && (
                <button
                  type="button"
                  className="ad-icon-btn"
                  aria-label="新对话"
                  title="清空并开始新对话"
                  disabled={isBusy || demoRunning}
                  onClick={onResetSession}
                >
                  <RotateCcw size={13} />
                </button>
              )}
              <button
                type="button"
                className="ad-icon-btn"
                aria-label="最小化助手"
                title="最小化"
                onClick={closeDock}
              >
                <Minus size={14} />
              </button>
              <button
                type="button"
                className="ad-icon-btn"
                aria-label="关闭助手"
                title="关闭"
                onClick={closeDock}
              >
                <X size={14} />
              </button>
            </div>
          </header>

          <div
            className={`ad-stream ${scrollEdge.top ? 'has-scroll-top' : ''} ${scrollEdge.bottom ? 'has-scroll-bottom' : ''}`}
            ref={listRef}
            onScroll={syncScrollEdges}
          >
            {messages.length === 0 ? (
              <div className="ad-empty">
                <div className="ad-empty-mark" aria-hidden="true">
                  <ShelterPlanAgentMark size={38} offline={!ready} />
                </div>
                <h3>规划问答与结果解读</h3>
                <p>
                  基于中山·{region.town}的实时求解数据回答，可随时追问刚计算出的结果、定位瓶颈或对比方案。
                </p>
                <div className="ad-empty-prompts">
                  {followUpChips.map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      className={`ad-starter-btn ${chip.featured ? 'is-featured' : ''}`}
                      disabled={inputDisabled}
                      onClick={() => handleSend(chip.prompt, { passthrough: !chip.nlRoute && !chip.prompt.startsWith('评估') })}
                    >
                      <span>{chip.label}</span>
                      <ArrowUp size={12} className="ad-starter-arrow" />
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg, idx) =>
                msg.role === 'user' ? (
                  <div key={msg.id} className="ad-msg ad-msg-user">
                    <div className="ad-user-bubble">
                      {humanizeUserPrompt(msg.text, shelterById)}
                    </div>
                  </div>
                ) : (
                  <AssistantBubble
                    key={msg.id}
                    message={msg}
                    prevSubstantiveTurn={prevSubstantiveByIndex[idx] ?? null}
                    shelterById={shelterById}
                    onShowOnMap={handleShowOnMap}
                    onFocusShelter={handleFocusShelter}
                    onFocusProposedSite={handleFocusProposedSite}
                    onOpenResults={(stage) => {
                      setResultsStage(stage)
                      setPage('results')
                    }}
                    onOpenEvidence={onOpenEvidence}
                  />
                ),
              )
            )}

            {visibleError && (
              <div className="ad-error-banner" role="alert">
                <AlertTriangle size={13} />
                <span>{visibleError}</span>
                <button
                  type="button"
                  aria-label="关闭提示"
                  onClick={() => setDismissedError(localError)}
                >
                  <X size={12} />
                </button>
              </div>
            )}
          </div>

          <footer className="ad-footer">
            {rollbackNotice && (
              <div className="ad-rollback-notice" role="status" aria-live="polite">
                <Undo2 size={12} />
                <span>{rollbackNotice}</span>
                <button
                  type="button"
                  aria-label="关闭回退提示"
                  onClick={() => setRollbackNotice(null)}
                >
                  <X size={11} />
                </button>
              </div>
            )}
            {messages.length > 0 && (
              <div className="ad-chips" aria-label="推荐追问">
                {followUpChips.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    className={`ad-chip ${chip.featured ? 'is-featured' : ''}`}
                    disabled={inputDisabled}
                    onClick={() => handleSend(chip.prompt, { passthrough: !chip.nlRoute && !chip.prompt.startsWith('评估') })}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            )}

            <form className="ad-composer" onSubmit={handleSubmit}>
              <textarea
                ref={inputRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={1}
                placeholder={
                  demoRunning
                    ? '演示模式进行中，结束后可随时提问…'
                    : isBusy
                      ? '正在求解并核验结果…'
                      : ready
                        ? '追问刚才的结果，或输入规划问题…'
                        : '等待规划服务连接…'
                }
                aria-label="向 ShelterPlan 智能体提问"
                disabled={inputDisabled}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    handleSend()
                  }
                }}
              />
              {isBusy && onCancel && activeTurnId ? (
                <button
                  type="button"
                  className="ad-send-btn is-stop"
                  aria-label="停止当前求解"
                  title="停止当前求解"
                  onClick={onCancel}
                >
                  <Square size={11} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="submit"
                  className="ad-send-btn"
                  aria-label="发送问题"
                  disabled={inputDisabled || !draft.trim()}
                >
                  <ArrowUp size={15} strokeWidth={2.3} />
                </button>
              )}
            </form>
          </footer>
        </section>
      )}
    </div>
  )
}
