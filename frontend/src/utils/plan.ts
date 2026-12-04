import type { AssignmentRow, ShelterRecord, TurnEnvelope } from '../api/types'
import { DEFAULT_DEMAND_RATIO, DEFAULT_WALK_MIN, type BudgetId, type RecoveryCandidate, type WorkspaceMessage } from '../state/workspace'

export type { BudgetId, RecoveryCandidate }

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

/** Budget presets shown to users as three simple choices. */
export const BUDGET_PRESETS: Array<{ id: BudgetId; label: string; value: number }> = [
  { id: 'low', label: '较少', value: 3 },
  { id: 'mid', label: '适中', value: 6 },
  { id: 'high', label: '充足', value: 10 },
]

// Example expansion scales and costs. The first option has the best "people per cost"
// ratio, so a one-by-one (greedy) pick grabs it first; the global optimizer can find
// that two smaller options together serve more people under the same budget.
const CANDIDATE_SIZES: Array<{ capacity: number; cost: number }> = [
  { capacity: 640, cost: 4 },
  { capacity: 450, cost: 3 },
  { capacity: 450, cost: 3 },
]

/** Pick the open shelters nearest to the damaged ones as expansion candidates. */
export function pickCandidates(shelters: ShelterRecord[], damagedIds: string[]): RecoveryCandidate[] {
  const damaged = shelters.filter((s) => damagedIds.includes(s.shelter_id))
  if (!damaged.length) return []
  const cx = damaged.reduce((sum, s) => sum + s.lon, 0) / damaged.length
  const cy = damaged.reduce((sum, s) => sum + s.lat, 0) / damaged.length
  const cosLat = Math.cos((cy * Math.PI) / 180)
  return shelters
    .filter((s) => !damagedIds.includes(s.shelter_id) && s.capacity > 0)
    .map((s) => ({ s, d: Math.hypot((s.lon - cx) * cosLat, s.lat - cy) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, CANDIDATE_SIZES.length)
    .map(({ s }, i) => ({ shelterId: s.shelter_id, ...CANDIDATE_SIZES[i] }))
}

/** Pick the highest-load shelter from assessment results (fallback: highest capacity). */
export function pickMostLoadedShelter(shelters: ShelterRecord[], resultRows: AssignmentRow[]): ShelterRecord | null {
  const shelterById = new Map(shelters.map((s) => [s.shelter_id, s]))
  const byLoad = [...resultRows]
    .filter((r) => typeof r.load_persons === 'number' && shelterById.has(r.shelter_id))
    .sort((a, b) => (b.load_persons ?? 0) - (a.load_persons ?? 0))[0]
  if (byLoad) return shelterById.get(byLoad.shelter_id) ?? null
  return [...shelters].sort((a, b) => b.capacity - a.capacity)[0] ?? null
}

export function buildAssessPrompt(
  town: string,
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
): string {
  return `评估${town}当前避难服务覆盖情况，需求比例为${formatRatio(demandRatio)}，步行时间为${walkMin}分钟。`
}

export function buildStressPrompt(
  town: string,
  damagedIds: string[],
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
): string {
  return `请对${town}执行受灾压力测试：停用场所 ${damagedIds.join('、')}，需求比例为${formatRatio(demandRatio)}，步行时间为${walkMin}分钟。`
}

export function buildRecoveryPrompt(
  town: string,
  damagedIds: string[],
  budget: number,
  candidates: RecoveryCandidate[],
  walkMin: number = DEFAULT_WALK_MIN,
  demandRatio: number = DEFAULT_DEMAND_RATIO,
): string {
  const items = candidates.map((c) => `${c.shelterId} 扩容${c.capacity}人，成本为${c.cost}`).join('；')
  return `请分析${town}灾后恢复规划。停用场所 ${damagedIds.join('、')}。恢复预算为${budget}个单位，需求比例为${formatRatio(demandRatio)}，步行时间为${walkMin}分钟。候选项目：${items}。`
}

export function stripOptionPrefix(optionId: string): string {
  return optionId.replace(/^RECOVERY_/i, '').replace(/^OPT_/i, '')
}
