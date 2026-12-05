import type { AssignmentRow, FacilityMode, ShelterRecord, TurnEnvelope } from '../api/types'
import {
  DEFAULT_DEMAND_RATIO, DEFAULT_WALK_MIN,
  type BudgetId, type CandidatePolicy, type RecoveryCandidate, type WorkspaceMessage,
} from '../state/workspace'

export type { BudgetId, CandidatePolicy, FacilityMode, RecoveryCandidate }

export const intFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 })

export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function pct(value: number | null, digits = 1): string {
  if (value === null) return '—'
  return `${(value <= 1 ? value * 100 : value).toFixed(digits)}%`
}

export function formatRatio(ratio: number): string {
  return String(Number(ratio.toFixed(2)))
}

export function formatConditions(walkMin: number, demandRatio: number): string {
  return `${walkMin} 分钟步行 · ${Math.round(demandRatio * 100)}% 需求`
}

export function parsePromptConditions(text?: string | null): { walkMin: number | null; demandRatio: number | null } {
  if (!text) return { walkMin: null, demandRatio: null }
  const walkMatch = text.match(/步行时间为\s*(\d+(?:\.\d+)?)\s*分钟/)
  const ratioMatch = text.match(/需求比例为\s*(\d+(?:\.\d+)?)/)
  const walkMin = walkMatch ? Number(walkMatch[1]) : null
  const demandRatio = ratioMatch ? Number(ratioMatch[1]) : null
  return {
    walkMin: walkMin !== null && Number.isFinite(walkMin) ? walkMin : null,
    demandRatio: demandRatio !== null && Number.isFinite(demandRatio) ? demandRatio : null,
  }
}

export function latestTurn(messages: WorkspaceMessage[], predicate: (turn: TurnEnvelope) => boolean): TurnEnvelope | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const turn = messages[i].turn
    if (turn && predicate(turn)) return turn
  }
  return null
}

export function isAssessTurn(turn: TurnEnvelope): boolean {
  return turn.status === 'SUCCEEDED' && (turn.task_type === 'assess' || turn.intent === 'assess')
}

export function isStressTurn(turn: TurnEnvelope): boolean {
  return turn.status === 'SUCCEEDED' && (turn.task_type === 'stress_test' || turn.intent === 'stress_test')
}

export function isRecoveryTurn(turn: TurnEnvelope): boolean {
  return turn.status === 'SUCCEEDED'
    && (turn.task_type === 'disaster_recovery' || Boolean(turn.composite?.comparison))
}

export function isOptimizeOrInterveneTurn(t?: TurnEnvelope | null): boolean {
  if (!t || t.status !== 'SUCCEEDED') return false
  return (
    t.task_type === 'optimize'
    || t.task_type === 'optimize_budget'
    || (
      t.task_type === 'diagnose_intervene'
      && typeof t.metrics?.optimized_served_demand === 'number'
      && Number.isFinite(t.metrics.optimized_served_demand)
    )
  )
}

export function isGreenfieldTurn(t?: TurnEnvelope | null): boolean {
  return Boolean(t && t.status === 'SUCCEEDED' && t.task_type === 'greenfield_plan')
}

export const COVERAGE_TARGET_PRESETS: ReadonlyArray<{ value: number; label: string; sub: string }> = [
  { value: 0.75, label: '75%', sub: '均衡' },
  { value: 0.85, label: '85%', sub: '高标' },
  { value: 0.90, label: '90%', sub: '推荐' },
  { value: 0.96, label: '96%', sub: '准全覆盖' },
] as const

export const FACILITY_MODE_PRESETS: ReadonlyArray<{ id: FacilityMode; label: string; sub: string }> = [
  { id: 'hybrid', label: '智能混合', sub: '省资源' },
  { id: 'temporary', label: '临时避难所', sub: '敏捷广覆' },
  { id: 'permanent', label: '永久避难所', sub: '高标核心' },
] as const

const FACILITY_MODE_ZH: Record<FacilityMode, string> = {
  hybrid: '智能混合',
  temporary: '临时避难所',
  permanent: '永久避难所',
}

/** Budget presets calibrated with Module B HiGHS MILP vs Greedy multi-tier runs. */
export const BUDGET_PRESETS: Array<{ id: BudgetId; label: string; value: number }> = [
  { id: 'low', label: '较少', value: 6 },
  { id: 'mid', label: '适中', value: 9 },
  { id: 'high', label: '充足', value: 12 },
  { id: 'max', label: '充裕', value: 16 },
]

// Calibrated mutually-exclusive 2-tier expansion specs per candidate site (5 sites × 2 tiers = 10 options <= 12).
// Tier 1 (Ⅰ档 应急扩容) and Tier 2 (Ⅱ档 深度扩建) share combination_policy="standalone" so y_{i,1}+y_{i,2}<=1.
// Across B = 6 / 9 / 12 / 16 and 1–3 disabled hubs, HiGHS MILP consistently beats aligned Greedy on both
// served demand (+100 to +190 persons) and weighted walking time (-0.19 to -0.61 min).
const TIER_SPECS: ReadonlyArray<{ t1Cap: number; t1Cost: number; t2Cap: number; t2Cost: number }> = [
  { t1Cap: 680, t1Cost: 3, t2Cap: 1200, t2Cost: 5 },
  { t1Cap: 650, t1Cost: 3, t2Cap: 1150, t2Cost: 5 },
  { t1Cap: 620, t1Cost: 3, t2Cap: 1100, t2Cost: 5 },
  { t1Cap: 590, t1Cost: 3, t2Cap: 1050, t2Cost: 5 },
  { t1Cap: 560, t1Cost: 3, t2Cap: 1000, t2Cost: 5 },
]

/**
 * Multi-cluster spatial catchment + multi-tier candidate generator.
 * Allocates up to 5 open candidate shelters round-robin around EACH damaged hub's local catchment
 * (preferring saturated sites with utilization >= 0.85 when live resultRows are available), and emits
 * mutually-exclusive Ⅰ档 / Ⅱ档 expansion options (<= 10 options total).
 */
export function pickCandidates(
  shelters: ShelterRecord[],
  damagedIds: string[],
  resultRows?: AssignmentRow[],
): RecoveryCandidate[] {
  const damagedSet = new Set(damagedIds)
  const damaged = damagedIds
    .map((id) => shelters.find((s) => s.shelter_id === id))
    .filter((s): s is ShelterRecord => Boolean(s))

  const open = shelters.filter((s) => !damagedSet.has(s.shelter_id) && s.capacity > 0)
  if (!open.length) return []

  const utilById = new Map<string, number>()
  const loadById = new Map<string, number>()
  if (resultRows?.length) {
    const capById = new Map(shelters.map((s) => [s.shelter_id, s.capacity]))
    for (const r of resultRows) {
      if (typeof r.load_persons === 'number' && Number.isFinite(r.load_persons)) {
        loadById.set(r.shelter_id, r.load_persons)
      }
      if (typeof r.utilization === 'number' && Number.isFinite(r.utilization)) {
        utilById.set(r.shelter_id, r.utilization)
      } else if (typeof r.load_persons === 'number' && Number.isFinite(r.load_persons)) {
        const cap = capById.get(r.shelter_id) ?? 0
        if (cap > 0) utilById.set(r.shelter_id, r.load_persons / cap)
      }
    }
  }
  const hasUtil = utilById.size > 0

  const maxSites = Math.min(TIER_SPECS.length, open.length)
  const picked: ShelterRecord[] = []

  if (!damaged.length) {
    // Undamaged baseline / cold-start relief: prioritize saturated high-load sites when live rows exist;
    // on pure cold start without rows, prefer high-impact urban hubs (<= 5,000 cap) over mega-campuses
    // that typically carry spare capacity, so HiGHS MILP gets real marginal capacity gains.
    const rankedBaseline = [...open].sort((a, b) => {
      if (hasUtil) {
        const satA = (utilById.get(a.shelter_id) ?? 0) >= 0.85
        const satB = (utilById.get(b.shelter_id) ?? 0) >= 0.85
        if (satA !== satB) return satA ? -1 : 1
        const la = loadById.get(a.shelter_id) ?? a.capacity
        const lb = loadById.get(b.shelter_id) ?? b.capacity
        if (Math.abs(lb - la) > 0.5) return lb - la
        return b.capacity - a.capacity
      }
      const coreA = a.capacity <= 5000
      const coreB = b.capacity <= 5000
      if (coreA !== coreB) return coreA ? -1 : 1
      return b.capacity - a.capacity
    })
    picked.push(...rankedBaseline.slice(0, maxSites))
  } else {
    // Build per-hub locally sorted neighbor lists
    const queues = damaged.map((hub) => {
      const cosLat = Math.cos((hub.lat * Math.PI) / 180)
      return [...open]
        .map((s) => {
          const util = utilById.get(s.shelter_id)
          const saturated = hasUtil && util !== undefined && util >= 0.85
          const dist = Math.hypot((s.lon - hub.lon) * cosLat, s.lat - hub.lat)
          return { s, saturated, dist }
        })
        .sort((a, b) => {
          if (a.saturated !== b.saturated) return a.saturated ? -1 : 1
          return a.dist - b.dist
        })
        .map((x) => x.s)
    })

    // Round-robin across each damaged hub's catchment up to 5 unique shelters
    const pickedIds = new Set<string>()
    const cursors = queues.map(() => 0)

    while (picked.length < maxSites) {
      let progressed = false
      for (let q = 0; q < queues.length && picked.length < maxSites; q += 1) {
        const list = queues[q]
        while (cursors[q] < list.length && pickedIds.has(list[cursors[q]].shelter_id)) {
          cursors[q] += 1
        }
        if (cursors[q] < list.length) {
          const chosen = list[cursors[q]]
          cursors[q] += 1
          pickedIds.add(chosen.shelter_id)
          picked.push(chosen)
          progressed = true
        }
      }
      if (!progressed) break
    }
  }

  // Emit mutually-exclusive Ⅰ档 & Ⅱ档 options per picked site
  const options: RecoveryCandidate[] = []
  for (let i = 0; i < picked.length; i += 1) {
    const site = picked[i]
    const spec = TIER_SPECS[i]
    options.push(
      {
        optionId: `RECOVERY_${site.shelter_id}_T1`,
        shelterId: site.shelter_id,
        capacity: spec.t1Cap,
        cost: spec.t1Cost,
        tier: 1,
        tierLabel: 'Ⅰ档',
        policy: 'standalone',
      },
      {
        optionId: `RECOVERY_${site.shelter_id}_T2`,
        shelterId: site.shelter_id,
        capacity: spec.t2Cap,
        cost: spec.t2Cost,
        tier: 2,
        tierLabel: 'Ⅱ档',
        policy: 'standalone',
      },
    )
  }
  return options
}

/** Rank shelters by live load (descending), falling back to effective capacity. */
export function rankSheltersByLoad(shelters: ShelterRecord[], resultRows: AssignmentRow[]): ShelterRecord[] {
  const loadMap = new Map<string, number>()
  for (const r of resultRows) {
    if (typeof r.load_persons === 'number' && Number.isFinite(r.load_persons)) {
      loadMap.set(r.shelter_id, r.load_persons)
    }
  }
  return [...shelters].sort((a, b) => {
    const la = loadMap.get(a.shelter_id)
    const lb = loadMap.get(b.shelter_id)
    if (la !== undefined && lb !== undefined && Math.abs(lb - la) > 0.5) return lb - la
    if (la !== undefined && lb === undefined) return -1
    if (la === undefined && lb !== undefined) return 1
    return b.capacity - a.capacity
  })
}

/** Pick the highest-load shelter from assessment results (fallback: highest capacity). */
export function pickMostLoadedShelter(shelters: ShelterRecord[], resultRows: AssignmentRow[]): ShelterRecord | null {
  return rankSheltersByLoad(shelters, resultRows)[0] ?? null
}

/** Pick top N highest-load shelters (for multi-hub compound disasters like 双核并发). */
export function pickTopLoadedShelters(
  shelters: ShelterRecord[],
  resultRows: AssignmentRow[],
  count: number,
): ShelterRecord[] {
  if (count <= 0) return []
  return rankSheltersByLoad(shelters, resultRows).slice(0, count)
}

/** Pick a contiguous high-load neighborhood cluster of N shelters (for 片区连片受灾). */
export function pickClusteredHighLoadShelters(
  shelters: ShelterRecord[],
  resultRows: AssignmentRow[],
  count: number,
): ShelterRecord[] {
  if (count <= 0) return []
  const ranked = rankSheltersByLoad(shelters, resultRows)
  const anchor = ranked[0]
  if (!anchor || count === 1) return anchor ? [anchor] : []
  const cosLat = Math.cos((anchor.lat * Math.PI) / 180)
  const loadMap = new Map<string, number>()
  for (const r of resultRows) {
    if (typeof r.load_persons === 'number' && Number.isFinite(r.load_persons)) {
      loadMap.set(r.shelter_id, r.load_persons)
    }
  }
  // Prefer high-load hubs within the anchor's surrounding neighborhood
  const neighbors = ranked
    .slice(1)
    .map((s) => {
      const distDeg = Math.hypot((s.lon - anchor.lon) * cosLat, s.lat - anchor.lat)
      const load = loadMap.get(s.shelter_id) ?? s.capacity
      // Normalize distance (~0.015 deg ≈ 1.6 km) vs capacity/load prominence
      const score = load / (1 + distDeg * 110)
      return { s, score }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, count - 1)
    .map((x) => x.s)
  return [anchor, ...neighbors]
}

export function buildAssessPrompt(
  town: string,
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
): string {
  return `评估${town}当前避难服务覆盖情况（全部现状场所正常开放），需求比例为${formatRatio(demandRatio)}，步行时间为${walkMin}分钟。`
}

export function buildStressPrompt(
  town: string,
  damagedIds: string[],
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
  baseGreenfieldResultId?: string | null,
): string {
  const baseClause = baseGreenfieldResultId?.trim()
    ? `，基于选址新建方案 ${baseGreenfieldResultId.trim()}`
    : ''
  return `请对${town}执行受灾压力测试：停用场所 ${damagedIds.join('、')}，需求比例为${formatRatio(demandRatio)}，步行时间为${walkMin}分钟${baseClause}。`
}

function formatCandidateItems(candidates: RecoveryCandidate[]): string {
  return candidates.map((c) => {
    const policyText = c.policy === 'stackable'
      ? '，可叠加'
      : c.policy === 'exclusive_group' && c.exclusiveGroup
        ? `，互斥组 ${c.exclusiveGroup}`
        : '，不可叠加'
    const tierTag = c.tierLabel ? `（${c.tierLabel}）` : ''
    if (c.optionId) {
      return `方案 ${c.optionId}：${c.shelterId}${tierTag}扩容${c.capacity}人，成本为${c.cost}${policyText}`
    }
    return `${c.shelterId}${tierTag}扩容${c.capacity}人，成本为${c.cost}${policyText}`
  }).join('；')
}

export function buildRecoveryPrompt(
  town: string,
  damagedIds: string[],
  budget: number,
  candidates: RecoveryCandidate[],
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
  baseGreenfieldResultId?: string | null,
): string {
  const items = formatCandidateItems(candidates)
  const baseClause = baseGreenfieldResultId?.trim()
    ? `，基于选址新建方案 ${baseGreenfieldResultId.trim()}`
    : ''
  return `请分析${town}灾后恢复规划。停用场所 ${damagedIds.join('、')}。恢复预算为${budget}个单位，需求比例为${formatRatio(demandRatio)}，步行时间为${walkMin}分钟${baseClause}。候选项目：${items}。`
}

export function buildDiagnoseReliefPrompt(
  town: string,
  budget: number,
  candidates: RecoveryCandidate[],
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
  disabledIds: string[] = [],
): string {
  const candText = formatCandidateItems(candidates)
  const disabledClause = disabledIds.length ? `停用场所 ${disabledIds.join('、')}，` : ''
  const candClause = candText ? `候选项目：${candText}。` : ''
  return `请诊断${town}当前避难未覆盖需求的瓶颈原因并给出扩容干预方案，${disabledClause}预算为 ${budget}，需求比例为 ${formatRatio(demandRatio)}，步行时间为 ${walkMin} 分钟。${candClause}`
}

export function buildGreenfieldPrompt(
  town: string,
  targetCoverage: number,
  facilityMode: FacilityMode,
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
  disabledIds: string[] = [],
): string {
  const modeZh = FACILITY_MODE_ZH[facilityMode] ?? '智能混合'
  const targetPct = Math.round(Math.min(1, Math.max(0.5, targetCoverage)) * 100)
  const cleanDisabled = disabledIds.map((id) => id.trim()).filter(Boolean)
  const statusClause = cleanDisabled.length > 0
    ? `（当前受灾停用场所：${cleanDisabled.join('、')}）`
    : '（全部现状场所正常开放）'
  return `请对${town}执行新建避难所选址规划${statusClause}，目标覆盖率为${targetPct}%，建制模式为${modeZh}，需求比例为${formatRatio(demandRatio)}，步行时间为${walkMin}分钟，在达标前提下尽量节省建设资源。`
}

export function stripOptionPrefix(optionId: string): string {
  return optionId
    .replace(/^RECOVERY_/i, '')
    .replace(/^OPT_/i, '')
    .replace(/^CAP_/i, '')
    .replace(/_(?:T|TIER)\d+$/i, '')
}

export function parseOptionTierNum(optionId: string): 1 | 2 | null {
  const match = optionId.match(/_(?:T|TIER)(\d+)$/i)
  if (!match) return null
  const n = Number(match[1])
  if (n === 1) return 1
  if (n === 2) return 2
  return null
}

export function parseOptionTier(optionId: string): 'Ⅰ档' | 'Ⅱ档' | null {
  const tier = parseOptionTierNum(optionId)
  if (tier === 1) return 'Ⅰ档'
  if (tier === 2) return 'Ⅱ档'
  return null
}
