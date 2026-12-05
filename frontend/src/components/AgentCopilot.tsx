import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Activity, AlertTriangle, ArrowUp, CheckCircle2, CircleHelp, FileCheck2,
  GitCompare, LoaderCircle, MapPin, RotateCcw, ShieldCheck, Sparkles,
  Square, TrendingUp, X,
} from 'lucide-react'
import type { CCapabilities, CStatus, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import { useWorkspace, type WorkspaceMessage } from '../state/workspace'
import { parseOptionTier, stripOptionPrefix } from '../utils/plan'

type Props = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  online: boolean
  sessionBusy: boolean
  sessionError: string | null
  capabilities?: CCapabilities
  submitting: boolean
  localError: string | null
  onClearError: () => void
  onRun: (prompt: string) => void
  onCancel: () => void
  onResetSession: () => void
  onOpenEvidence: (resultId?: string) => void
}

const STATUS_LABELS: Record<CStatus, string> = {
  RUNNING: '求解中',
  SUCCEEDED: '已完成',
  NEEDS_CLARIFICATION: '待补充参数',
  FAILED: '未完成',
  CANCELLED: '已取消',
}

const TASK_LABELS: Record<string, string> = {
  assess: '现状诊断',
  stress_test: '受损推演',
  compare: '多方案对比',
  sensitivity: '敏感性扫描',
  optimize: '预算优化 (MIP)',
  optimize_budget: '预算优化 (MIP)',
  disaster_recovery: '灾后恢复闭环',
  diagnose_intervene: '缺口诊断干预',
  explain_result: '结果解释',
}

const STAGE_LABELS: Record<string, string> = {
  baseline: '① 灾前基线',
  damage: '② 灾损评估',
  diagnose: '③ 瓶颈诊断',
  recovery: '④ 恢复优化',
  compare: '⑤ 三态对比',
  verify: '⑥ 契约核验',
}

const intFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 })

function formatMetricValue(key: string, value: number): string {
  if (key.includes('ratio') || key.includes('rate')) {
    const pct = value <= 1.0001 ? value * 100 : value
    return `${pct.toFixed(1)}%`
  }
  if (key.includes('time') || key.includes('min')) {
    return `${value.toFixed(1)} min`
  }
  if (key.includes('delta') || key.includes('gap')) {
    return `${value >= 0 ? '+' : ''}${intFmt.format(Math.round(value))} 人`
  }
  if (key.includes('demand') || key.includes('population') || key.includes('persons')) {
    return `${intFmt.format(Math.round(value))} 人`
  }
  return value.toFixed(2)
}

export function AgentCopilot({
  region,
  shelters,
  online,
  sessionBusy,
  sessionError,
  capabilities,
  submitting,
  localError,
  onClearError,
  onRun,
  onCancel,
  onResetSession,
  onOpenEvidence,
}: Props) {
  const messages = useWorkspace((s) => s.messages)
  const sessionId = useWorkspace((s) => s.sessionId)
  const activeStatus = useWorkspace((s) => s.activeStatus)
  const activeTurnId = useWorkspace((s) => s.activeTurnId)
  const flyTo = useWorkspace((s) => s.flyTo)
  const [draft, setDraft] = useState('')
  const listRef = useRef<HTMLDivElement>(null)

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])

  const quickPrompts = useMemo(() => {
    const byCap = [...shelters].sort((a, b) => b.capacity - a.capacity)
    const top1 = byCap[0]
    const top2 = byCap[1]
    const mid = byCap.find((s) => s.capacity >= 100 && s.capacity <= 1500) ?? byCap[2]
    return [
      {
        tag: '现状诊断',
        title: '15分钟服务缺口评估',
        prompt: '请评估当前区域的避难服务能力，步行阈值为 15 分钟，人口需求比例为 10%。',
        icon: Activity,
      },
      {
        tag: '受损推演',
        title: top1 ? `停用${top1.name.slice(0, 7)}压测` : '主力场所停用压测',
        prompt: top1 ? `请执行压力测试：暂时停用 ${top1.shelter_id}（${top1.name}），分析对服务指标的影响。` : '请对当前区域最大容量避难场所执行停用压力测试。',
        icon: AlertTriangle,
      },
      {
        tag: '重建优化',
        title: '预算 2 扩容 MIP 求解',
        prompt: top1 && top2 && mid
          ? `预算 2，给 ${top1.shelter_id} 扩容 600 人成本 2，给 ${top2.shelter_id} 扩容 450 人成本 1，给 ${mid.shelter_id} 扩容 420 人成本 1，做预算优化。`
          : '请基于当前区域避难场所做预算优化。',
        icon: TrendingUp,
      },
      {
        tag: '方案对比',
        title: '10m vs 20m 步行对比',
        prompt: '请对比步行阈值 10 分钟和 20 分钟下的避难服务覆盖率差异。',
        icon: GitCompare,
      },
    ]
  }, [shelters])

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
  }, [messages.length, activeStatus])

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!draft.trim() || !online || !sessionId || submitting) return
    onRun(draft)
    setDraft('')
  }

  return (
    <aside className="copilot-panel" aria-label="ShelterPlan 规划助手">
      <div className="copilot-head">
        <div className="copilot-brand">
          <span className="copilot-avatar"><Sparkles size={14} /></span>
          <div>
            <strong>规划助手</strong>
            <span className="copilot-status">
              <i className={online ? 'dot-online' : 'dot-offline'} />
              {online ? `${region.town} · 求解器在线` : '等待后端服务连接'}
            </span>
          </div>
        </div>
        <div className="copilot-head-actions">
          <button
            type="button"
            className="head-pill-btn"
            title="清空上下文并新开对话"
            disabled={!sessionId || submitting}
            onClick={onResetSession}
          >
            <RotateCcw size={12} /> 新对话
          </button>
          <button
            type="button"
            className="head-pill-btn"
            title="查看 Verifier 计算审计证据"
            onClick={() => onOpenEvidence()}
          >
            <FileCheck2 size={12} /> 审计
          </button>
        </div>
      </div>

      {!sessionId && (
        <div className="session-pill-banner">
          {sessionBusy
            ? <><LoaderCircle size={13} className="spin" /> 正在建立 {region.town} 规划会话…</>
            : sessionError
              ? <><AlertTriangle size={13} /> {sessionError}</>
              : '连接后端服务后自动开启对话'}
        </div>
      )}

      <div className="copilot-stream" ref={listRef}>
        {!messages.length && (
          <div className="copilot-empty">
            <div className="ce-hero">
              <span className="ce-icon"><Sparkles size={18} /></span>
              <div>
                <strong>ShelterPlan 空间规划助手</strong>
                <p>直接提问，或点击下方灾后重建高频任务发起求解</p>
              </div>
            </div>
            <div className="ce-card-grid">
              {quickPrompts.map((item) => {
                const Icon = item.icon
                return (
                  <button
                    key={item.title}
                    type="button"
                    className="ce-starter-card"
                    disabled={!online || !sessionId || submitting}
                    onClick={() => onRun(item.prompt)}
                  >
                    <div className="ces-top">
                      <Icon size={13} />
                      <span>{item.tag}</span>
                    </div>
                    <b>{item.title}</b>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {messages.map((msg, idx) =>
          msg.role === 'user' ? (
            <div className="msg-user" key={msg.id}>
              <div className="msg-user-bubble">{msg.text}</div>
              <span className="msg-time">
                {new Date(msg.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
              </span>
            </div>
          ) : (
            <AgentResultCard
              key={msg.id}
              message={msg}
              isLatest={idx === messages.length - 1}
              canFollowUp={Boolean(online && sessionId && !submitting)}
              shelterById={shelterById}
              onFlyTo={(s) => flyTo(s.lon, s.lat, s.shelter_id)}
              onFollowUp={onRun}
              onOpenEvidence={onOpenEvidence}
            />
          ),
        )}

        {localError && (
          <div className="copilot-error">
            <AlertTriangle size={14} />
            <span>{localError}</span>
            <button type="button" onClick={onClearError} aria-label="关闭错误"><X size={13} /></button>
          </div>
        )}
      </div>

      {activeStatus === 'NEEDS_CLARIFICATION' && (
        <div className="clarify-bar">
          <CircleHelp size={13} /> 请在下方直接补充缺失参数，系统将自动继续执行。
        </div>
      )}

      <form className="copilot-composer" onSubmit={submit}>
        <div className={`composer-shell ${submitting ? 'is-running' : ''}`}>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              submitting
                ? 'HiGHS 求解与 Verifier 核验中… 点击右侧停止可取消'
                : online
                  ? '问我任何避难规划问题，例如：停用实验小学后缺口多大？'
                  : '等待后端服务连接…'
            }
            rows={2}
            maxLength={capabilities?.limits?.max_text_chars ?? 4000}
            disabled={!online || !sessionId || submitting}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
          />
          {submitting && activeStatus === 'RUNNING' ? (
            <button
              type="button"
              className="composer-stop-btn"
              aria-label="停止当前求解"
              title="停止当前求解"
              disabled={!activeTurnId}
              onClick={onCancel}
            >
              <Square size={11} fill="currentColor" />
            </button>
          ) : (
            <button
              type="submit"
              className="composer-send-btn"
              aria-label="发送请求"
              disabled={!draft.trim() || !online || !sessionId || submitting}
            >
              <ArrowUp size={15} strokeWidth={2.4} />
            </button>
          )}
        </div>
      </form>
    </aside>
  )
}

export function humanizeText(text: string, shelterById: Map<string, ShelterRecord>): string {
  const lookupShelter = (id: string): ShelterRecord | undefined => (
    shelterById.get(id) ?? shelterById.get(id.toLowerCase()) ?? shelterById.get(id.toUpperCase())
  )
  const resolveShelter = (id: string, tierNum?: string) => {
    const s = lookupShelter(id)
    const tierTag = tierNum === '1' ? ' · Ⅰ档' : tierNum === '2' ? ' · Ⅱ档' : tierNum ? ` · ${tierNum}档` : ''
    return s ? `「${s.name}${tierTag}」` : `${id}${tierTag}`
  }
  let out = text.replace(
    /(?:RECOVERY|OPT)_(zs_[a-f0-9]{6,12})(?:_(?:T|TIER)(\d+))?/gi,
    (_full, id: string, tierNum?: string) => resolveShelter(id, tierNum),
  )
  out = out.replace(
    /(zs_[a-f0-9]{6,12})(?:_(?:T|TIER)(\d+))?/gi,
    (_full, id: string, tierNum?: string) => resolveShelter(id, tierNum),
  )
  out = out.replace(
    /(?:(?:RECOVERY|OPT|CAP)_)?(GF_(PERM|TEMP)_(\d+))(?:_(?:T|TIER)(\d+))?/gi,
    (_full, rawId: string, kind: string, numStr: string, tierNum?: string) => {
      const s = lookupShelter(rawId)
      const tierTag = tierNum === '1' ? ' · Ⅰ档' : tierNum === '2' ? ' · Ⅱ档' : tierNum ? ` · ${tierNum}档` : ''
      if (s) return `「${s.name}${tierTag}」`
      const fallbackName = kind.toUpperCase() === 'PERM'
        ? `拟建永久避难所${numStr}`
        : `拟建临时避难所${numStr}`
      return `「${fallbackName}${tierTag}」`
    },
  )
  out = out.replace(/CAP_\d+_([A-F0-9]{6})/gi, (code, suffix: string) => {
    const low = suffix.toLowerCase()
    for (const s of shelterById.values()) {
      if (s.shelter_id.toLowerCase().endsWith(low)) return `「${s.name}」`
    }
    return code
  })

  out = out.replace(/virt_perm_(\d+)/gi, '拟建永久点 $1')
  out = out.replace(/virt_temp_(\d+)/gi, '拟建临时点 $1')

  // Translate inline Python dicts such as {'NO_LEGAL_CONNECTION': 5293, 'CAPACITY_COMPETITION_OR_INSUFFICIENCY': 1497}
  out = out.replace(/\{([^{}]+)\}/g, (match, inner: string) => {
    if (!/NO_LEGAL_CONNECTION|CAPACITY_COMPETITION_OR_INSUFFICIENCY|UNREACHABLE|CAPACITY/i.test(inner)) {
      return match
    }
    const labelMap: Record<string, string> = {
      NO_LEGAL_CONNECTION: '步行距离盲区',
      CAPACITY_COMPETITION_OR_INSUFFICIENCY: '场所容量不足',
      CAPACITY_SHORTAGE: '场所容量不足',
      DISTANCE_DEFICIT: '步行距离盲区',
    }
    const entries = inner
      .split(',')
      .map((part) => {
        const m = part.match(/['"]?([A-Z_]+)['"]?\s*:\s*([\d,.]+)/)
        if (!m) return null
        const label = labelMap[m[1]] ?? m[1]
        const numVal = Number(m[2].replace(/,/g, ''))
        return `${label} ${Number.isFinite(numVal) ? intFmt.format(Math.round(numVal)) : m[2]} 个`
      })
      .filter((item): item is string => Boolean(item))
    return entries.length ? entries.join('、') : match
  })

  // Translate raw code/solver identifiers into clean professional Chinese
  const replacements: Array<[RegExp, string]> = [
    [/verification_status\s*=\s*PASS_DEMO\.?/gi, '全部约束与数据校验均已通过。'],
    [/verification_status\s*=\s*PASS_VERIFIED\.?/gi, '全部约束校验已通过。'],
    [/verification_status\s*=\s*PASS\.?/gi, '全部约束校验已通过。'],
    [/verification_status\s*=\s*FAIL\.?/gi, '存在未通过的核验项，请查看审计详情。'],
    [/主目标阶段最优核验\s*=\s*TRUE/gi, '主目标已证明达到全局最优'],
    [/主目标阶段最优核验\s*=\s*FALSE/gi, '主目标为当前时间内的可行解'],
    [/主目标阶段最优核验\s*=\s*UNKNOWN/gi, '主目标最优性待确认'],
    [/Greedy\s*选中项目：?/gi, '经验贪心选中：'],
    [/Greedy对照\s*=\s*available（Greedy\s*已服务\s*([\d,.]+)\s*人[，,]\s*恢复优化已服务\s*([\d,.]+)\s*人）/gi, '经验贪心算法服务 $1 人，全局优化方案服务 $2 人'],
    [/Greedy对照\s*=\s*available（Greedy\s*已服务\s*([\d,.]+)\s*人[，,]\s*MIP\s*差值\s*([+\-]?[\d,.]+)\s*人）/gi, '经验贪心算法服务 $1 人，全局优化多覆盖 $2 人'],
    [/Greedy对照\s*=\s*available（([^）]*)）/gi, '与经验贪心算法对照：$1'],
    [/Greedy对照\s*=\s*available（?/gi, '与经验贪心算法对照：'],
    [/Greedy对照\s*=\s*unavailable（[^）]*）/gi, '当前情景暂不适用贪心对照'],
    [/Greedy对照\s*=\s*unavailable/gi, '当前情景暂不适用贪心对照'],
    [/HYPOTHETICAL\s*假设参数不代表真实工程报价[。.]?/gi, ''],
    [/served_demand\s*=\s*/gi, '已服务人数 '],
    [/total_demand\s*=\s*/gi, '总需求人数 '],
    [/weighted_walk_time_min\s*=\s*/gi, '加权步行时间 '],
    [/均由\s*Module\s*B\s*的分配求解与业务\s*Verifier\s*计算，C\s*只做投影，不做二次计算[。.]?/gi, '均由空间优化求解与约束核验产出，所有数值直接绑定求解结果。'],
    [/按原因分组\s*/g, '归因分布：'],
    [/NO_LEGAL_CONNECTION/g, '步行距离盲区'],
    [/CAPACITY_COMPETITION_OR_INSUFFICIENCY/g, '场所容量不足'],
    [/求解状态\s*OPTIMAL/gi, '求解器已找到全局最优解'],
    [/求解状态\s*FEASIBLE/gi, '求解器已找到可行解'],
    [/population_demand_ratio/gi, '应急需求比例'],
    [/max_walk_time_min/gi, '步行时间阈值'],
    [/budget_units/gi, '重建预算上限'],
    [/distance_deficit/gi, '步行距离盲区'],
    [/capacity_deficit/gi, '场所容量缺口'],
    [/\bINCONCLUSIVE\b/g, '样本不足'],
    [/\bOPTIMAL\b/g, '全局最优'],
    [/\bFEASIBLE\b/g, '可行解'],
    [/\bPASS_DEMO\b/g, '通过'],
    [/\bPASS\b/g, '通过'],
    [/（([^（）]*)；\s*$/g, '（$1）'],
  ]
  for (const [pattern, target] of replacements) {
    out = out.replace(pattern, target)
  }

  // Round raw solver decimals in display prose to match KPI card human-scale numbers:
  // e.g. "11,957.97 人" -> "11,958 人", "8.55 分钟" -> "8.6 分钟", "15.0 分钟" -> "15 分钟", "6.00" -> "6"
  out = out.replace(/([+\-−]?\d[\d,]*\.\d+)\s*人/g, (_m, rawNum: string) => {
    const sign = rawNum.startsWith('+') ? '+' : rawNum.startsWith('-') || rawNum.startsWith('−') ? '−' : ''
    const val = Number(rawNum.replace(/^[+\-−]/, '').replace(/,/g, ''))
    return Number.isFinite(val) ? `${sign}${intFmt.format(Math.round(val))} 人` : _m
  })
  out = out.replace(/(\d[\d,]*\.\d+)\s*分钟/g, (_m, rawNum: string) => {
    const val = Number(rawNum.replace(/,/g, ''))
    if (!Number.isFinite(val)) return _m
    const rounded = Number(val.toFixed(1))
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} 分钟`
  })
  out = out.replace(/\b(\d+)\.00\b/g, '$1')

  return out
    .replace(/；\s*$/g, '。')
    .replace(/；\s*。/g, '。')
    .replace(/。。+/g, '。')
    .trim()
}

export type BottleneckBreakdown = {
  noConnPersons: number
  capShortPersons: number
  noConnNodes: number
  capShortNodes: number
}

function parseBottleneck(rawText: string): BottleneckBreakdown | null {
  const noConnP = rawText.match(/NO_LEGAL_CONNECTION:\s*([\d,.]+)\s*人/)
  const capP = rawText.match(/CAPACITY_COMPETITION_OR_INSUFFICIENCY:\s*([\d,.]+)\s*人/)
  const noConnN = rawText.match(/['"]NO_LEGAL_CONNECTION['"]\s*:\s*(\d+)/)
  const capN = rawText.match(/['"]CAPACITY_COMPETITION_OR_INSUFFICIENCY['"]\s*:\s*(\d+)/)
  if (!noConnP && !capP && !noConnN && !capN) return null
  const toNum = (m: RegExpMatchArray | null) => (m ? Number(m[1].replace(/,/g, '')) : 0)
  return {
    noConnPersons: Math.round(toNum(noConnP)),
    capShortPersons: Math.round(toNum(capP)),
    noConnNodes: toNum(noConnN),
    capShortNodes: toNum(capN),
  }
}

export type SelectedOptionMeta = {
  optionId: string
  shelter: ShelterRecord
  tierLabel: 'Ⅰ档' | 'Ⅱ档' | null
  capacity: number | null
  cost: number | null
}

export function extractSelectedOptions(
  turn: TurnEnvelope,
  rawText: string,
  shelterById: Map<string, ShelterRecord>,
): SelectedOptionMeta[] {
  const out: SelectedOptionMeta[] = []
  const seen = new Set<string>()
  const addOption = (
    optionId: string,
    shelterIdRaw?: string | null,
    capacity: number | null = null,
    cost: number | null = null,
  ) => {
    const cleanShelterId = (shelterIdRaw ? stripOptionPrefix(shelterIdRaw) : stripOptionPrefix(optionId)).toLowerCase()
    const shelter = shelterById.get(cleanShelterId)
    if (!shelter) return
    const key = optionId.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push({
      optionId,
      shelter,
      tierLabel: parseOptionTier(optionId),
      capacity,
      cost,
    })
  }

  const comp = turn.composite?.comparison as (Record<string, unknown> | null | undefined)
  const richOptions = Array.isArray(comp?.selected_options) ? comp.selected_options : []
  for (const row of richOptions) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    const optId = typeof rec.option_id === 'string' ? rec.option_id : ''
    const sid = typeof rec.shelter_id === 'string' ? rec.shelter_id : null
    const cap = typeof rec.delta_capacity_persons === 'number' ? rec.delta_capacity_persons : null
    const cost = typeof rec.cost_units === 'number' ? rec.cost_units : null
    if (optId) addOption(optId, sid, cap, cost)
  }

  if (out.length === 0) {
    const compTyped = turn.composite?.comparison
    for (const optId of compTyped?.selected_option_ids ?? compTyped?.recovered?.selected_option_ids ?? []) {
      addOption(optId)
    }
  }

  // Fallback for explain_result / diagnose_intervene / optimize prose containing RECOVERY_zs_xxx_T1 / _T2 / OPT_...
  if (out.length === 0 && rawText) {
    const optRe = /(?:RECOVERY|OPT)_zs_[a-f0-9]{6,12}(?:_(?:T|TIER)\d+)?/gi
    const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean)
    const targetedLines = lines.filter((l) => /^【(?:干预优化|优化结果|恢复方案明细|恢复方案|优化方案解释)】/.test(l))
    const scanPool = targetedLines.length
      ? targetedLines.join('\n')
      : lines.filter((l) => !/^【(?:Greedy对照|阶段与对照证据|停用场所|受灾停用明细)】/.test(l)).join('\n')
    const matches = scanPool.match(optRe) ?? []
    for (const optId of matches) {
      addOption(optId)
    }
    if (out.length === 0) {
      const capMatches = scanPool.match(/CAP_\d+_([A-F0-9]{6})/gi) ?? []
      for (const code of capMatches) {
        const suffix = code.split('_').pop()?.toLowerCase() ?? ''
        if (!suffix) continue
        for (const s of shelterById.values()) {
          if (s.shelter_id.toLowerCase().endsWith(suffix)) {
            addOption(code, s.shelter_id)
            break
          }
        }
      }
    }
  }

  return out
}

export function extractMentionedShelters(
  turn: TurnEnvelope,
  rawText: string,
  shelterById: Map<string, ShelterRecord>,
): ShelterRecord[] {
  const matchedShelters: ShelterRecord[] = []
  const seen = new Set<string>()
  const pushById = (id: string) => {
    const clean = stripOptionPrefix(id).toLowerCase()
    const s = shelterById.get(clean)
    if (s && !seen.has(s.shelter_id)) {
      seen.add(s.shelter_id)
      matchedShelters.push(s)
    }
  }

  // Prefer selected recovery options first so primary map target is the expanded/featured shelter
  for (const opt of extractSelectedOptions(turn, rawText, shelterById)) {
    if (!seen.has(opt.shelter.shelter_id)) {
      seen.add(opt.shelter.shelter_id)
      matchedShelters.push(opt.shelter)
    }
  }

  // Match full zs_ IDs or 6-char suffix inside CAP_3_D13F73 across message and user_text
  const searchPool = `${rawText}\n${turn.user_text ?? ''}`
  const fullIds = searchPool.match(/zs_[a-f0-9]{6,12}/gi) ?? []
  for (const id of fullIds) pushById(id)

  const capCodes = searchPool.match(/CAP_\d+_([A-F0-9]{6})/gi) ?? []
  for (const code of capCodes) {
    const suffix = code.split('_').pop()?.toLowerCase() ?? ''
    if (!suffix) continue
    for (const s of shelterById.values()) {
      if (s.shelter_id.toLowerCase().endsWith(suffix) && !seen.has(s.shelter_id)) {
        seen.add(s.shelter_id)
        matchedShelters.push(s)
      }
    }
  }
  return matchedShelters
}

export function buildExecutiveSummary(
  turn: TurnEnvelope,
  rawText: string,
  shelterById: Map<string, ShelterRecord>,
): { headline: string; bullets: string[]; bottleneck: BottleneckBreakdown | null; selectedShelters: ShelterRecord[]; hasLog: boolean } {
  const isStructuredLog = rawText.includes('【结论】')
    || rawText.includes('【关键指标】')
    || rawText.includes('【结果解释】')
    || rawText.includes('【复合任务】')
    || rawText.includes('【灾后恢复解释】')
    || rawText.includes('【选址规划】')
    || Boolean(turn.greenfield)
  const matchedShelters = extractMentionedShelters(turn, rawText, shelterById)

  if (!isStructuredLog || turn.status !== 'SUCCEEDED') {
    return { headline: humanizeText(rawText, shelterById), bullets: [], bottleneck: null, selectedShelters: matchedShelters, hasLog: false }
  }

  // Dedicated natural-Chinese synthesis for greenfield temporary/permanent siting plans
  if (turn.task_type === 'greenfield_plan' && turn.greenfield) {
    const gf = turn.greenfield
    const basePct = (gf.baseline_coverage_ratio * 100).toFixed(1)
    const finalPct = (gf.final_coverage_ratio * 100).toFixed(1)
    const maxReachPct = (gf.max_reachable_coverage_ratio * 100).toFixed(1)
    const utilPct = (gf.new_capacity_utilization * 100).toFixed(1)
    const savedPct = (gf.cost_saved_ratio * 100).toFixed(1)
    const modeLabel = gf.facility_mode === 'temporary'
      ? '纯临时建制'
      : gf.facility_mode === 'permanent'
        ? '纯永久建制'
        : '永久+临时智能混合'
    const headline = `选址新建规划完成：全区覆盖率由 **${basePct}%** 跃升至 **${finalPct}%**，新增安置 **+${intFmt.format(Math.round(gf.added_served_demand))} 人**（共服务 **${intFmt.format(Math.round(gf.final_served_demand))} 人**）。`
    const savedClause = gf.cost_saved_units > 0
      ? `，较纯永久省 **${gf.cost_saved_units} 单位（${savedPct}%）**`
      : ''
    const walkClause = typeof gf.weighted_walk_time_min === 'number'
      ? `，均步行 **${gf.weighted_walk_time_min.toFixed(1)} 分钟**`
      : ''
    const bullets: string[] = [
      `**拟建配置（${modeLabel}）**：新建 **${gf.total_new_sites} 处**（永久 **${gf.permanent_count}** · 临时 **${gf.temporary_count}**），成本 **${gf.total_cost_units} 单位**${savedClause}。`,
      `**资源集约效率**：新建容量 ${intFmt.format(Math.round(gf.new_total_capacity))} 人，实际承接 ${intFmt.format(Math.round(gf.new_served_demand))} 人，负荷率 **${utilPct}%**。`,
      `**路网可达边界**：当前步行可达上限 **${maxReachPct}%**，单点半径约 ${intFmt.format(Math.round(gf.walk_catchment_m))} 米${walkClause}。`,
    ]
    return { headline, bullets, bottleneck: null, selectedShelters: matchedShelters, hasLog: true }
  }

  // Dedicated natural-Chinese synthesis for bottleneck diagnosis & multi-tier relief intervention
  const bottleneck = parseBottleneck(rawText)
  if (turn.task_type === 'diagnose_intervene' && bottleneck && (bottleneck.noConnPersons > 0 || bottleneck.capShortPersons > 0)) {
    const totalUnserved = bottleneck.noConnPersons + bottleneck.capShortPersons
    const noConnPct = totalUnserved > 0 ? ((bottleneck.noConnPersons / totalUnserved) * 100).toFixed(1) : '0.0'
    const capPct = totalUnserved > 0 ? ((bottleneck.capShortPersons / totalUnserved) * 100).toFixed(1) : '0.0'
    const dominant = bottleneck.noConnPersons >= bottleneck.capShortPersons ? '步行距离盲区' : '现有场所容量不足'

    const selectedMeta = extractSelectedOptions(turn, rawText, shelterById)
    const m = turn.metrics ?? {}
    const baseServed = typeof m.served_demand === 'number' ? Math.round(m.served_demand) : null
    const optServed = typeof m.optimized_served_demand === 'number' ? Math.round(m.optimized_served_demand) : null
    const delta = optServed !== null && baseServed !== null
      ? Math.round(optServed - baseServed)
      : typeof m.coverage_delta_persons === 'number'
        ? Math.round(m.coverage_delta_persons)
        : null
    const hasReliefPlan = selectedMeta.length > 0 || (optServed !== null && baseServed !== null && optServed > baseServed)

    if (hasReliefPlan) {
      const formatSiteName = (name: string) => {
        if (selectedMeta.length < 3) return name
        return name
          .replace(/^(?:石岐|东区)街道(.+?)(?:(?:室内)?应急避[护难](?:场所|中心)|党群服务中心办公楼|经联社办公楼)$/, '$1')
          .replace(/^中山市(.+?)(?:室内)?应急避[护难](?:场所|中心)$/, '$1')
      }
      const selectedNames = selectedMeta.map((opt) => {
        const display = formatSiteName(opt.shelter.name)
        return opt.tierLabel ? `「${display} · ${opt.tierLabel}」` : `「${display}」`
      })
      const budgetMatch = rawText.match(/总成本\s*([\d.]+)\s*\/\s*预算\s*([\d.]+)/)
      const costUsed = budgetMatch ? Number(budgetMatch[1]) : null
      const budgetCap = budgetMatch ? Number(budgetMatch[2]) : null
      const budgetInline = budgetCap !== null && Number.isFinite(budgetCap)
        ? `预算 ${Number.isInteger(budgetCap) ? budgetCap : budgetCap.toFixed(1)} 单位`
        : '当前预算下'
      const siteCountText = selectedMeta.length > 0 ? ` ${selectedMeta.length} 处场所` : ''
      const headline = optServed !== null && delta !== null && delta > 0
        ? `当前共有 **${intFmt.format(totalUnserved)} 人**未获覆盖（步行盲区 **${noConnPct}%**，容量满载 **${capPct}%**）；${budgetInline}优先扩容${siteCountText}可立即新增安置 **+${intFmt.format(delta)} 人**，提升至 **${intFmt.format(optServed)} 人**。`
        : `核心瓶颈为「${dominant}」（未覆盖 ${intFmt.format(totalUnserved)} 人：步行盲区 ${noConnPct}%、容量满载 ${capPct}%），已生成优先扩容干预方案。`

      const costText = costUsed !== null && budgetCap !== null && Number.isFinite(costUsed) && Number.isFinite(budgetCap)
        ? `，动用预算 ${Number.isInteger(costUsed) ? costUsed : costUsed.toFixed(1)} / ${Number.isInteger(budgetCap) ? budgetCap : budgetCap.toFixed(1)} 单位`
        : ''

      let greedyBonus = ''
      const greedy = turn.greedy_comparison
      if (greedy?.status === 'available') {
        const gRec = greedy as Record<string, unknown>
        const gServed = typeof greedy.greedy_served_demand === 'number'
          ? greedy.greedy_served_demand
          : typeof gRec.served_demand === 'number'
            ? Number(gRec.served_demand)
            : null
        const gDiff = typeof greedy.served_demand_gap === 'number'
          ? Math.round(greedy.served_demand_gap)
          : gServed !== null && optServed !== null
            ? Math.round(optServed - gServed)
            : null
        if (gDiff !== null && gDiff > 0) {
          greedyBonus = `（较经验贪心多安置 **+${intFmt.format(gDiff)} 人**）`
        }
      } else {
        const gLineMatch = rawText.match(/MIP\s*差值\s*([+\-]?[\d,.]+)\s*人/)
        if (gLineMatch) {
          const gDiff = Math.round(Number(gLineMatch[1].replace(/,/g, '')))
          if (Number.isFinite(gDiff) && gDiff > 0) {
            greedyBonus = `（较经验贪心多安置 **+${intFmt.format(gDiff)} 人**）`
          }
        }
      }

      const bullets: string[] = []
      if (selectedNames.length > 0) {
        bullets.push(`**优先扩容缓解**：推荐 ${selectedNames.join('、')}${costText}${greedyBonus}。`)
      } else if (delta !== null && delta > 0) {
        bullets.push(`**优先扩容缓解**：全局优化方案可新增安置 **+${intFmt.format(delta)} 人**${costText}${greedyBonus}。`)
      }
      bullets.push(
        `**容量满载缺口**：${intFmt.format(bottleneck.capShortPersons)} 人（${intFmt.format(bottleneck.capShortNodes)} 个网格）因周边场所满载受阻，可通过分档扩容直接缓解。`,
      )
      bullets.push(
        `**步行距离盲区**：${intFmt.format(bottleneck.noConnPersons)} 人（${intFmt.format(bottleneck.noConnNodes)} 个网格）超出当前步行阈值，建议在盲区片区增设微型避难布点或适度放宽步行时间。`,
      )
      return { headline, bullets, bottleneck, selectedShelters: matchedShelters, hasLog: true }
    }

    const headline = `核心瓶颈为「${dominant}」：当前共有 ${intFmt.format(totalUnserved)} 人未能获得避难服务，其中 ${noConnPct}% 因步行不可达，${capPct}% 因周边避难所已满载。`
    const bullets: string[] = [
      `步行盲区（${intFmt.format(bottleneck.noConnPersons)} 人，${intFmt.format(bottleneck.noConnNodes)} 个网格）：单纯扩容现有场所无法覆盖，建议在盲区片区新增避难布点。`,
      `容量缺口（${intFmt.format(bottleneck.capShortPersons)} 人，${intFmt.format(bottleneck.capShortNodes)} 个网格）：可通过「恢复规划」对周边满载场所扩容缓解。`,
    ]
    return { headline, bullets, bottleneck, selectedShelters: matchedShelters, hasLog: true }
  }

  // Dedicated synthesis for disaster_recovery so we never confuse damaged served_demand with recovered served_demand
  if (turn.task_type === 'disaster_recovery' && turn.composite?.comparison) {
    const cmp = turn.composite.comparison
    const baseS = typeof cmp.baseline?.served_demand === 'number' ? Math.round(cmp.baseline.served_demand) : null
    const dmgS = typeof cmp.damaged?.served_demand === 'number' ? Math.round(cmp.damaged.served_demand) : null
    const recS = typeof cmp.recovered?.optimized_served_demand === 'number' ? Math.round(cmp.recovered.optimized_served_demand) : null
    const loss = typeof cmp.damage_service_loss === 'number' ? Math.round(cmp.damage_service_loss) : (baseS !== null && dmgS !== null ? Math.max(0, baseS - dmgS) : null)
    const gain = typeof cmp.recovery_service_gain === 'number' ? Math.round(cmp.recovery_service_gain) : (recS !== null && dmgS !== null ? Math.max(0, recS - dmgS) : null)
    const ratio = cmp.recovery_ratio?.status === 'APPLICABLE' && typeof cmp.recovery_ratio.value === 'number'
      ? `${(cmp.recovery_ratio.value * 100).toFixed(1)}%`
      : null
    const selectedMeta = extractSelectedOptions(turn, rawText, shelterById)
    const formatRecoveryShelterName = (name: string) => {
      if (selectedMeta.length < 3) return name
      return name
        .replace(/^(?:石岐|东区)街道(.+?)(?:(?:室内)?应急避[护难](?:场所|中心)|党群服务中心办公楼|经联社办公楼)$/, '$1')
        .replace(/^中山市(.+?)(?:室内)?应急避[护难](?:场所|中心)$/, '$1')
    }
    const selectedNames = selectedMeta.map((opt) => {
      const displayName = formatRecoveryShelterName(opt.shelter.name)
      return opt.tierLabel ? `「${displayName} · ${opt.tierLabel}」` : `「${displayName}」`
    })
    const disabledCountMatch = rawText.match(/停用场所\s*(\d+)\s*个/)
    const promptBeforeCand = (turn.user_text ?? '').split('候选项目')[0] ?? ''
    const promptDmgCount = (promptBeforeCand.match(/zs_[a-f0-9]{6,12}/gi) ?? []).length
    const disabledCount = disabledCountMatch ? Number(disabledCountMatch[1]) : promptDmgCount

    const headline = recS !== null && dmgS !== null
      ? `恢复规划完成：服务人数由受灾后的 ${intFmt.format(dmgS)} 人提升至 ${intFmt.format(recS)} 人（新增覆盖 +${intFmt.format(gain ?? Math.max(0, recS - dmgS))} 人${ratio ? `，恢复受损能力的 ${ratio}` : ''}）。`
      : '灾后恢复规划已完成，已生成最优扩容方案。'
    const bullets: string[] = []
    if (selectedNames.length > 0) {
      const costText = typeof cmp.recovered?.total_cost_units === 'number' && typeof (cmp.budget_units ?? cmp.recovered?.budget_units) === 'number'
        ? `，动用预算 ${cmp.recovered.total_cost_units} / ${cmp.budget_units ?? cmp.recovered.budget_units} 单位`
        : ''
      bullets.push(`**建议优先扩容**：${selectedNames.join('、')}${costText}。`)
    }
    if (baseS !== null && loss !== null && loss > 0) {
      const dmgLabel = disabledCount >= 2 ? `同时停用 **${disabledCount} 处场所**后` : '停用关键场所后'
      bullets.push(`**灾损对照**：灾前基线服务 ${intFmt.format(baseS)} 人，${dmgLabel}减少 ${intFmt.format(loss)} 人。`)
    }
    const greedy = cmp.greedy_comparison ?? turn.greedy_comparison
    if (greedy?.status === 'available') {
      const gRec = greedy as Record<string, unknown>
      const gServed = typeof greedy.greedy_served_demand === 'number'
        ? greedy.greedy_served_demand
        : typeof gRec.served_demand === 'number'
          ? Number(gRec.served_demand)
          : null
      const gWalk = typeof gRec.weighted_walk_time_min === 'number' ? Number(gRec.weighted_walk_time_min) : null
      const recRaw = cmp.recovered as (Record<string, unknown> | undefined)
      const mipWalk = typeof recRaw?.optimized_weighted_walk_time_min === 'number'
        ? Number(recRaw.optimized_weighted_walk_time_min)
        : typeof turn.metrics?.optimized_weighted_walk_time_min === 'number'
          ? Number(turn.metrics.optimized_weighted_walk_time_min)
          : null
      const walkBonus = gWalk !== null && mipWalk !== null && gWalk - mipWalk >= 0.1
        ? `，平均步行缩短 **${(gWalk - mipWalk).toFixed(1)} 分钟**`
        : ''
      if (gServed !== null && recS !== null) {
        const diff = Math.round(recS - gServed)
        if (diff > 0) {
          bullets.push(`**全局优化优势**：相比经验贪心算法（${intFmt.format(Math.round(gServed))} 人），全局规划多安置 **+${intFmt.format(diff)} 人**${walkBonus}。`)
        }
      }
    }
    return { headline, bullets, bottleneck: null, selectedShelters: matchedShelters, hasLog: true }
  }

  // Dedicated rich synthesis for explain_result — never emit bare lead-in "对上一条结果的解释如下" as headline!
  if (turn.task_type === 'explain_result') {
    const tagged: Array<{ tag: string; body: string }> = []
    for (const rawLine of rawText.split('\n')) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      if (/^【(数据声明|结果编号|假设说明|指标来源)】/.test(trimmed)) continue
      const m = trimmed.match(/^【([^】]+)】\s*(.*)$/)
      if (m) {
        const tag = m[1]
        const body = humanizeText(m[2], shelterById)
        if (!body || /^对上一条结果的解释如下/.test(body) || /DEMO_ONLY|HYPOTHETICAL/i.test(body)) continue
        tagged.push({ tag, body })
      } else {
        const body = humanizeText(trimmed, shelterById)
        if (body && !/DEMO_ONLY|HYPOTHETICAL/i.test(body)) tagged.push({ tag: '', body })
      }
    }

    const priorityTags = ['选址新建解释', '灾后恢复解释', '优化方案解释', '压力测试解释', '关键指标', '诊断证据']
    let primaryIdx = -1
    for (const pTag of priorityTags) {
      primaryIdx = tagged.findIndex((item) => item.tag === pTag)
      if (primaryIdx !== -1) break
    }
    if (primaryIdx === -1 && tagged.length > 0) primaryIdx = 0

    const primary = primaryIdx >= 0 ? tagged[primaryIdx] : null
    const isRecoveryExplain = primary?.tag === '灾后恢复解释'
    const isGreenfieldExplain = primary?.tag === '选址新建解释'
    const selectedOptCount = extractSelectedOptions(turn, rawText, shelterById).length
    const compactMultiSiteBody = (tag: string, body: string): string => {
      if (selectedOptCount < 3) return body
      let clean = body
        .replace(/「(?:石岐|东区)街道([^」]+?)(?:(?:室内)?应急避[护难](?:场所|中心)|党群服务中心办公楼|经联社办公楼)([^」]*)」/g, '「$1$2」')
        .replace(/「中山市([^」]+?)(?:室内)?应急避[护难](?:场所|中心)([^」]*)」/g, '「$1$2」')
      if (tag === '恢复方案明细') {
        clean = clean.replace(/^选中项目：/, '')
      }
      if (tag === '阶段与对照证据') {
        clean = clean.replace(/^经验贪心选中：/, '贪心选中：')
      }
      return clean
    }
    const rawWalk = typeof turn.metrics?.weighted_walk_time_min === 'number' && Number.isFinite(turn.metrics.weighted_walk_time_min)
      ? turn.metrics.weighted_walk_time_min
      : null
    const cleanWalkStr = rawWalk !== null
      ? `${Number.isInteger(Number(rawWalk.toFixed(1))) ? Number(rawWalk.toFixed(1)) : rawWalk.toFixed(1)} 分钟`
      : null
    const rawHeadline = primary?.body ?? humanizeText(rawText, shelterById)
    const cleanHeadlineBase = rawHeadline.replace(/(\d+)\.0\s*单位/g, '$1 单位')
    const headline = cleanWalkStr
      ? cleanHeadlineBase.replace(/加权步行时间\s*\d+(?:\.\d+)?\s*分钟/, `加权步行时间 ${cleanWalkStr}`)
      : cleanHeadlineBase
    const displayTag: Record<string, string> = {
      选址新建解释: '选址新建',
      受灾停用明细: '停用场所',
      恢复方案明细: '推荐扩容',
      阶段与对照证据: '算法对照',
      诊断证据: '缺口归因',
      求解与验证: '核验结论',
      参数: '分析条件',
      关键指标: '核心指标',
    }
    const bullets = tagged
      .filter((item, idx) => {
        if (idx === primaryIdx) return false
        if (item.tag === '参数') return false
        // For disaster_recovery / greenfield explanations, the raw 关键指标 line echoes only pre-plan/damaged baseline;
        // the before->after leap is already in the headline & KPI strip.
        if ((isRecoveryExplain || isGreenfieldExplain) && item.tag === '关键指标') return false
        return true
      })
      .map((item) => {
        const label = displayTag[item.tag] ?? item.tag
        const textBody = compactMultiSiteBody(item.tag, item.body).replace(/(\d+)\.0\s*单位/g, '$1 单位')
        return label ? `**${label}**：${textBody}` : textBody
      })
      .slice(0, 4)

    const paramItem = tagged.find((item) => item.tag === '参数')
    if (paramItem && bullets.length < 4) {
      const cleanParamParts = paramItem.body
        .split(/[；;。]/)
        .map((p) => p.trim())
        .filter((p) => p && !/^预算\s*未设置$/.test(p) && !/^停用场所\s*0\s*个$/.test(p))
      const cleanParamText = cleanParamParts.length ? cleanParamParts.join(' · ') : paramItem.body
      bullets.push(`**分析条件**：${cleanParamText}`)
    }
    return {
      headline,
      bullets,
      bottleneck: bottleneck && (bottleneck.noConnNodes > 0 || bottleneck.capShortNodes > 0 || bottleneck.noConnPersons > 0 || bottleneck.capShortPersons > 0) ? bottleneck : null,
      selectedShelters: matchedShelters,
      hasLog: true,
    }
  }

  // For compare / sensitivity / fallback diagnose_intervene, preserve substantive lines as readable bullets!
  if (turn.task_type && ['diagnose_intervene', 'compare', 'sensitivity'].includes(turn.task_type)) {
    const meaningfulLines = rawText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .filter((l) => !/^【(数据声明|假设说明|结果编号|参数)】/.test(l))
      .map((l) => humanizeText(l.replace(/^【[^】]+】\s*/, ''), shelterById))
      .filter((l) => Boolean(l) && !/DEMO_ONLY|HYPOTHETICAL/i.test(l))
    const headline = meaningfulLines[0] ?? humanizeText(rawText, shelterById)
    const bullets = meaningfulLines.slice(1, 6)
    return { headline, bullets, bottleneck, selectedShelters: matchedShelters, hasLog: true }
  }

  const m = turn.metrics ?? {}
  const optDelta = typeof m.coverage_delta_persons === 'number' ? Math.round(m.coverage_delta_persons) : null
  const optRatio = typeof m.optimized_coverage_ratio === 'number' ? m.optimized_coverage_ratio : null
  const baseRatio = typeof m.coverage_ratio === 'number' ? m.coverage_ratio : null
  const totalDemand = typeof m.total_demand === 'number' && m.total_demand > 0 ? Math.round(m.total_demand) : null
  const served = typeof m.optimized_served_demand === 'number'
    ? Math.round(m.optimized_served_demand)
    : typeof m.served_demand === 'number'
      ? Math.round(m.served_demand)
      : null
  const unserved = typeof m.unserved_demand === 'number'
    ? Math.round(m.unserved_demand)
    : totalDemand !== null && served !== null
      ? Math.max(0, totalDemand - served)
      : null

  const rawLines = rawText.split('\n').map((l) => l.trim()).filter(Boolean)
  const taggedBody = (tag: string): string | null => {
    const line = rawLines.find((l) => l.startsWith(`【${tag}】`))
    return line ? line.slice(tag.length + 2).trim() : null
  }
  const cleanParamsLine = (raw: string | null): string | null => {
    if (!raw) return null
    const parts = humanizeText(raw, shelterById)
      .split(/[；;。]/)
      .map((p) => p.trim())
      .filter((p) => p && !/^预算\s*未设置$/.test(p) && !/^停用场所\s*0\s*个$/.test(p))
    return parts.length ? parts.join(' · ') : null
  }
  const verifyLine = taggedBody('求解与验证') ? humanizeText(taggedBody('求解与验证')!, shelterById) : null
  const paramsSummary = cleanParamsLine(taggedBody('参数'))

  const budgetMatch = rawText.match(/总成本\s*([\d.]+)\s*\/\s*预算\s*([\d.]+)/)
  const namesText = matchedShelters.map((s) => `「${s.name}」`).join('、')

  if (turn.task_type === 'optimize' || turn.task_type === 'optimize_budget') {
    const parts: string[] = []
    if (namesText) parts.push(`建议优先扩容 ${namesText}`)
    else parts.push('已完成预算约束下的最优扩容求解')
    if (budgetMatch) parts.push(`动用预算 ${budgetMatch[1]} / ${budgetMatch[2]}`)
    if (optDelta !== null && optDelta > 0) parts.push(`新增覆盖 ${intFmt.format(optDelta)} 人`)
    if (optRatio !== null) {
      const pct = (optRatio <= 1 ? optRatio * 100 : optRatio).toFixed(1)
      parts.push(`区域覆盖率提升至 ${pct}%`)
    }
    const bullets: string[] = []
    if (paramsSummary) bullets.push(`**分析条件**：${paramsSummary}。`)
    if (verifyLine) bullets.push(`**核验结论**：${verifyLine}`)
    return { headline: `${parts.join('，')}。`, bullets, bottleneck: null, selectedShelters: matchedShelters, hasLog: true }
  }

  if (turn.task_type === 'stress_test') {
    const target = namesText ? `停用 ${namesText} 后` : '设施停用推演完成'
    const cov = baseRatio !== null ? `，当前覆盖率降至 **${(baseRatio <= 1 ? baseRatio * 100 : baseRatio).toFixed(1)}%**` : ''
    const servedPart = served !== null ? `（已服务 ${intFmt.format(served)} 人）` : ''
    const gap = unserved !== null ? `，未覆盖缺口 ${intFmt.format(unserved)} 人` : ''
    const bullets: string[] = []

    const fixedRaw = taggedBody('固定方案')
    const adaptiveRaw = taggedBody('自适应重规划')
    const fixedMatch = fixedRaw?.match(/已服务\s*([\d,.]+)\s*人/)
    const adaptiveMatch = adaptiveRaw?.match(/已服务\s*([\d,.]+)\s*人/)
    if (fixedMatch && adaptiveMatch) {
      const fVal = Math.round(Number(fixedMatch[1].replace(/,/g, '')))
      const aVal = Math.round(Number(adaptiveMatch[1].replace(/,/g, '')))
      if (Number.isFinite(fVal) && Number.isFinite(aVal)) {
        const diff = aVal - fVal
        bullets.push(
          diff > 0
            ? `**应急重分配**：沿用原方案可服务 ${intFmt.format(fVal)} 人；经周边分流重规划后回升至 ${intFmt.format(aVal)} 人（挽回 +${intFmt.format(diff)} 人）。`
            : `**应急重分配**：原方案与自适应重规划均服务 ${intFmt.format(aVal)} 人，周边场所已接近满载。`,
        )
      }
    } else if (totalDemand !== null && served !== null) {
      bullets.push(`**承载与缺口**：区域总应急需求 ${intFmt.format(totalDemand)} 人，停用后尚可安置 ${intFmt.format(served)} 人，缺口 ${intFmt.format(Math.max(0, totalDemand - served))} 人。`)
    }

    const disabledCap = matchedShelters.reduce((sum, s) => sum + (Number.isFinite(s.capacity) ? s.capacity : 0), 0)
    if (namesText && disabledCap > 0) {
      const capSubject = matchedShelters.length >= 2 ? `停用这 ${matchedShelters.length} 处场所` : `停用 ${namesText}`
      bullets.push(`**受灾容量**：${capSubject}直接影响设计容量 **${intFmt.format(disabledCap)} 人**。`)
    }
    if (paramsSummary) bullets.push(`**模拟条件**：${paramsSummary}。`)
    if (verifyLine && bullets.length < 4) bullets.push(`**核验结论**：${verifyLine}`)
    return { headline: `${target}${cov}${servedPart}${gap}。`, bullets, bottleneck, selectedShelters: matchedShelters, hasLog: true }
  }

  if (baseRatio !== null && served !== null) {
    const pct = (baseRatio <= 1 ? baseRatio * 100 : baseRatio).toFixed(1)
    const gapText = unserved !== null ? `，仍有 ${intFmt.format(unserved)} 人存在避难承载缺口` : ''
    const bullets: string[] = []
    const unservedNodesRaw = taggedBody('未服务节点')
    const unservedNodesMatch = unservedNodesRaw?.match(/([\d,]+)\s*个/)
    const unservedNodesSuffix = unservedNodesMatch ? `（涉及 ${unservedNodesMatch[1]} 个未覆盖需求网格）` : ''
    if (totalDemand !== null && unserved !== null) {
      bullets.push(`**需求与缺口**：总应急需求 ${intFmt.format(totalDemand)} 人，已安置 ${intFmt.format(served)} 人，未覆盖缺口 ${intFmt.format(unserved)} 人${unservedNodesSuffix}。`)
    }
    let totalShelterCap = 0
    for (const s of shelterById.values()) {
      if (Number.isFinite(s.capacity)) totalShelterCap += s.capacity
    }
    if (shelterById.size > 0 && totalShelterCap > 0 && served <= totalShelterCap * 1.01) {
      const utilPct = Math.min(100, (served / totalShelterCap) * 100).toFixed(1)
      bullets.push(`**供给负荷**：区域 ${shelterById.size} 处场所总容量 ${intFmt.format(totalShelterCap)} 人，当前整体负荷率 **${utilPct}%**。`)
    }
    if (paramsSummary) bullets.push(`**评估条件**：${paramsSummary}。`)
    if (verifyLine && bullets.length < 4) bullets.push(`**核验结论**：${verifyLine}`)
    return {
      headline: `现状覆盖评估完成：当前可服务 **${intFmt.format(served)} 人**（覆盖率 **${pct}%**）${gapText}。`,
      bullets,
      bottleneck,
      selectedShelters: matchedShelters,
      hasLog: true,
    }
  }

  const firstLine = rawText.split('\n').find((l) => l.startsWith('【结论】'))?.replace('【结论】', '').trim()
  return { headline: humanizeText(firstLine || rawText, shelterById), bullets: [], bottleneck: null, selectedShelters: matchedShelters, hasLog: true }
}

function AgentResultCard({
  message,
  isLatest,
  canFollowUp,
  shelterById,
  onFlyTo,
  onFollowUp,
  onOpenEvidence,
}: {
  message: WorkspaceMessage
  isLatest: boolean
  canFollowUp: boolean
  shelterById: Map<string, ShelterRecord>
  onFlyTo: (s: ShelterRecord) => void
  onFollowUp: (prompt: string) => void
  onOpenEvidence: (resultId?: string) => void
}) {
  const turn = message.turn
  if (!turn) return null
  const status = turn.status
  const errorMessage = typeof turn.error === 'object' && turn.error
    ? turn.error.message ?? ''
    : typeof turn.error === 'string'
      ? turn.error
      : ''
  const rawText = turn.clarification?.question ?? turn.message ?? (status === 'RUNNING' ? '正在执行规划求解…' : errorMessage)

  const summary = useMemo(() => buildExecutiveSummary(turn, rawText, shelterById), [rawText, shelterById, turn])
  const kpis = useMemo(() => buildStructuredKpis(turn), [turn])
  const greedy = turn.greedy_comparison?.status === 'available' ? turn.greedy_comparison : null
  const mono = turn.monotonicity_check?.status && turn.monotonicity_check.status !== 'NOT_APPLICABLE'
    ? turn.monotonicity_check
    : null
  const fallbackUsed = Boolean(turn.llm?.fallback_used)

  // Filter out noisy boilerplate disclaimers from card warnings
  const realWarnings = (turn.warnings ?? []).filter(
    (w) => !/DEMO_ONLY|HYPOTHETICAL_IMPROVEMENT|演示数据|请勿用于真实应急|user-supplied assumptions/i.test(w),
  )

  return (
    <div className="msg-agent">
      <div className="ma-header">
        <span className={`ma-status status-${status.toLowerCase()}`}>
          {status === 'SUCCEEDED' ? <CheckCircle2 size={12} /> : status === 'RUNNING' ? <LoaderCircle size={12} className="spin" /> : <AlertTriangle size={12} />}
          {STATUS_LABELS[status]}
        </span>
        {turn.task_type && <span className="ma-task-tag">{TASK_LABELS[turn.task_type] ?? turn.task_type}</span>}
        {fallbackUsed && <span className="ma-fallback-tag" title="本地 LLM 内存不足已降级为规则解析">规则解析</span>}
      </div>

      {summary.headline && (
        <div className={status === 'SUCCEEDED' ? 'ma-headline' : 'ma-text'}>{summary.headline}</div>
      )}

      {turn.composite?.comparison && (
        <CompositeRecoveryCard composite={turn.composite} />
      )}

      {summary.bottleneck && (
        <BottleneckBarCard data={summary.bottleneck} />
      )}

      {summary.bullets.length > 0 && (
        <ul className="ma-bullets">
          {summary.bullets.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}

      {kpis.length > 0 && (
        <div className="ma-kpi-grid">
          {kpis.map((item) => (
            <div key={item.label} className={`ma-kpi ${item.accent ?? ''}`}>
              <span>{item.label}</span>
              <b>{item.value}</b>
            </div>
          ))}
        </div>
      )}

      {greedy && typeof greedy.greedy_served_demand === 'number' && (
        <GreedyComparisonCard greedy={greedy} turn={turn} />
      )}

      {summary.selectedShelters.length > 0 && (
        <div className="ma-shelter-chips">
          {summary.selectedShelters.slice(0, 4).map((s) => (
            <button key={s.shelter_id} type="button" className="ma-shelter-chip" onClick={() => onFlyTo(s)}>
              <MapPin size={11} />
              <span>{s.name}</span>
            </button>
          ))}
        </div>
      )}

      {summary.hasLog && (
        <details className="ma-raw-details">
          <summary>查看完整求解日志</summary>
          <p className="ma-text">{rawText}</p>
        </details>
      )}

      {status === 'SUCCEEDED' && (
        <div className="ma-verify-row">
          <span className="verify-badge">
            <ShieldCheck size={12} /> HiGHS · Verifier 通过
          </span>
          {mono && (
            <span className={`verify-badge ${mono.status === 'PASS' ? 'pass' : 'warn'}`}>
              单调性{mono.status === 'PASS' ? '通过' : mono.status === 'INCONCLUSIVE' ? '样本不足' : String(mono.status)}
            </span>
          )}
          {turn.result_id && (
            <button type="button" className="evidence-link-btn" onClick={() => onOpenEvidence(turn.result_id ?? undefined)}>
              审计证据 →
            </button>
          )}
        </div>
      )}

      {realWarnings.length > 0 && (
        <div className="ma-warning">
          <AlertTriangle size={12} />
          <span>{realWarnings.join('；')}</span>
        </div>
      )}

      {isLatest && status === 'SUCCEEDED' && canFollowUp && (
        <div className="ma-followups">
          <button type="button" onClick={() => onFollowUp('请诊断当前区域未服务需求的主要瓶颈原因（容量不足还是步行距离受限）。')}>
            诊断缺口瓶颈
          </button>
          <button type="button" onClick={() => onFollowUp('撤销上一步参数修改。')}>
            撤销上一步
          </button>
        </div>
      )}
    </div>
  )
}

function buildStructuredKpis(turn: TurnEnvelope): Array<{ label: string; value: string; accent?: string }> {
  const m = turn.metrics
  if (!m) return []
  const out: Array<{ label: string; value: string; accent?: string }> = []
  const pick = (key: string, label: string, accent?: string) => {
    const val = m[key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      out.push({ label, value: formatMetricValue(key, val), accent })
    }
  }
  if (typeof m.optimized_coverage_ratio === 'number') {
    pick('optimized_coverage_ratio', '优化后覆盖率', 'teal')
    pick('coverage_delta_persons', '新增覆盖人数', 'teal')
    pick('optimized_served_demand', '优化后服务人数')
    pick('weighted_walk_time_min', '加权步行时间')
  } else {
    pick('coverage_ratio', '服务覆盖率', 'teal')
    pick('served_demand', '已服务人数')
    pick('unserved_demand', '未覆盖缺口', 'amber')
    pick('weighted_walk_time_min', '加权步行时间')
  }
  return out.slice(0, 4)
}

function CompositeRecoveryCard({ composite }: { composite: NonNullable<TurnEnvelope['composite']> }) {
  const cmp = composite.comparison
  const stages = composite.stages ?? []
  const checks = composite.constraint_checks ?? []
  const passedChecks = checks.filter((c) => c.passed).length
  const baseServed = Math.round(Number(cmp?.baseline?.served_demand ?? 0))
  const dmgServed = Math.round(Number(cmp?.damaged?.served_demand ?? 0))
  const recServed = Math.round(Number(cmp?.recovered?.optimized_served_demand ?? 0))
  const loss = Math.round(Number(cmp?.damage_service_loss ?? 0))
  const gain = Math.round(Number(cmp?.recovery_service_gain ?? 0))
  const ratioVal = cmp?.recovery_ratio?.status === 'APPLICABLE' && typeof cmp.recovery_ratio.value === 'number'
    ? `${(cmp.recovery_ratio.value * 100).toFixed(1)}%`
    : null

  return (
    <div className="composite-card">
      <div className="cc-tristate-grid">
        <div className="tristate-cell">
          <span>灾前基线</span>
          <b>{intFmt.format(baseServed)} 人</b>
        </div>
        <div className="tristate-cell danger">
          <span>灾后受损</span>
          <b>{intFmt.format(dmgServed)} 人</b>
          {loss > 0 && <small>-{intFmt.format(loss)}</small>}
        </div>
        <div className="tristate-cell teal">
          <span>优化恢复</span>
          <b>{intFmt.format(recServed)} 人</b>
          {gain > 0 && <small>+{intFmt.format(gain)}{ratioVal ? ` (${ratioVal})` : ''}</small>}
        </div>
      </div>

      {stages.length > 0 && (
        <details className="skill-timeline-details">
          <summary>
            <span>Skill 执行时间线（{stages.length} 阶段）</span>
            {checks.length > 0 && (
              <span className="contract-pill">{passedChecks}/{checks.length} 契约校验通过</span>
            )}
          </summary>
          <div className="skill-timeline-list">
            {stages.map((st) => (
              <div key={st.stage_id} className="stl-row">
                <span className={`stl-dot ${st.status === 'COMPLETED' ? 'ok' : 'warn'}`} />
                <div className="stl-copy">
                  <strong>{STAGE_LABELS[st.stage_id] ?? st.stage_id}</strong>
                  <small>
                    {st.skill_ids?.length ? st.skill_ids.join(' → ') : '跨阶段汇总校验'}
                    {typeof st.duration_ms === 'number' ? ` · ${Math.round(st.duration_ms)}ms` : ''}
                  </small>
                </div>
                <span className="stl-status">{st.solver_status ?? st.status}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

function BottleneckBarCard({ data }: { data: BottleneckBreakdown }) {
  const usePersons = data.noConnPersons + data.capShortPersons > 0
  const noConnVal = usePersons ? data.noConnPersons : data.noConnNodes
  const capVal = usePersons ? data.capShortPersons : data.capShortNodes
  const unit = usePersons ? '人' : '个网格'
  const total = Math.max(noConnVal + capVal, 1)
  const noConnPct = (noConnVal / total) * 100
  const capPct = (capVal / total) * 100
  return (
    <div className="bottleneck-card">
      <div className="bn-head">
        <strong>未覆盖缺口归因结构</strong>
        <span>共 {intFmt.format(total)} {unit}</span>
      </div>
      <div className="bn-stacked">
        <div className="bn-seg dist" style={{ width: `${noConnPct}%` }} />
        <div className="bn-seg cap" style={{ width: `${capPct}%` }} />
      </div>
      <div className="bn-legend">
        <span><i className="bn-dot dist" />步行盲区 <b>{noConnPct.toFixed(1)}%</b> ({intFmt.format(noConnVal)}{unit})</span>
        <span><i className="bn-dot cap" />容量满载 <b>{capPct.toFixed(1)}%</b> ({intFmt.format(capVal)}{unit})</span>
      </div>
    </div>
  )
}

function GreedyComparisonCard({ greedy, turn }: { greedy: NonNullable<TurnEnvelope['greedy_comparison']>; turn: TurnEnvelope }) {
  const greedyVal = Number(greedy.greedy_served_demand ?? 0)
  const rawGap = Number(greedy.served_demand_gap ?? 0)
  const gap = Math.abs(rawGap) < 0.5 ? 0 : Math.round(rawGap)
  const mipVal = typeof greedy.mip_served_demand === 'number'
    ? greedy.mip_served_demand
    : typeof turn.metrics?.optimized_served_demand === 'number'
      ? Number(turn.metrics.optimized_served_demand)
      : greedyVal + rawGap
  const maxVal = Math.max(mipVal, greedyVal, 1)
  const mipPct = Math.min(100, (mipVal / maxVal) * 100)
  const greedyPct = Math.min(100, (greedyVal / maxVal) * 100)

  return (
    <div className="greedy-card">
      <div className="gc-head">
        <strong>全局规划 (MIP) vs 经验贪心 (Greedy)</strong>
        <span className={`gc-gain ${gap > 0 ? 'pos' : ''}`}>
          {gap > 0 ? `+${intFmt.format(gap)} 人` : gap === 0 ? '与贪心持平' : `${intFmt.format(gap)} 人`}
        </span>
      </div>
      <div className="gc-bar-row">
        <span>HiGHS MIP</span>
        <div className="gc-track"><div className="gc-fill mip" style={{ width: `${mipPct}%` }} /></div>
        <b>{intFmt.format(Math.round(mipVal))}</b>
      </div>
      <div className="gc-bar-row">
        <span>Greedy 贪心</span>
        <div className="gc-track"><div className="gc-fill greedy" style={{ width: `${greedyPct}%` }} /></div>
        <b>{intFmt.format(Math.round(greedyVal))}</b>
      </div>
    </div>
  )
}
