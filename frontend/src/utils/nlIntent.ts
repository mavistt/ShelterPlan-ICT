import type { AssignmentRow, ShelterRecord } from '../api/types'
import { WALK_MIN_OPTIONS, type BudgetId, type RecoveryCandidate } from '../state/workspace'
import {
  BUDGET_PRESETS,
  buildAssessPrompt,
  buildRecoveryPrompt,
  buildStressPrompt,
  pickCandidates,
  pickClusteredHighLoadShelters,
  pickMostLoadedShelter,
  pickTopLoadedShelters,
} from './plan'

export type ResolvedNlCommand =
  | {
      kind: 'recover'
      prompt: string
      displayText: string
      damagedIds: string[]
      damagedShelters: ShelterRecord[]
      candidates: RecoveryCandidate[]
      budget: number
      budgetId: BudgetId
      walkMin: number
      demandRatio: number
    }
  | {
      kind: 'damage'
      prompt: string
      displayText: string
      damagedIds: string[]
      damagedShelters: ShelterRecord[]
      walkMin: number
      demandRatio: number
    }
  | {
      kind: 'assess'
      prompt: string
      displayText: string
      walkMin: number
      demandRatio: number
    }
  | {
      kind: 'passthrough'
      prompt: string
      displayText: string
    }

const EXPLAIN_RE = /解释|说明一下|解读|刚才的结果|上次(?:那个)?结果|上一条结果|结果怎么样|为什么(?:覆盖|结果|这样)|什么意思/
const DIAGNOSE_RE = /诊断|瓶颈|缺口原因|未服务.*(?:原因|节点)|为什么.*没(?:覆盖|服务)/
const COMPARE_OR_SENS_RE = /对比|比较|差异|vs\.?|敏感性|(?:对比|比较|不同|各)\s*档位|不同预算|分别(?:按|用)/i
const UNDO_OR_CANCEL_RE = /^(?:算了|取消|停止|撤销|回退|还原)|撤销(?:上一步|上一轮|停用|预算)/

const DAMAGE_RE = /受损|损坏|停用|关停|关闭|瘫痪|垮了|坏了|不可用|失灵|倒塌|被毁|受灾|压力测试|压测|失效|断电|被淹|双核|连片/
const RECOVERY_RE = /恢复|解决|方案|怎么(?:办|处理|应对|补救|恢复|解决)|对策|救灾|重建|预案|补救|如何(?:应对|恢复|解决)|给个(?:方案|建议|办法)|扩容/
const ASSESS_RE = /评估|现状|覆盖(?:情况|率|能力|多少)|能覆盖|够不够|能服务多少|服务能力|承载能力|重评/

const MOST_LOADED_RE = /负载最高|最满|最忙|压力最大|最拥挤|负荷最高|高负载|主力(?:场所|枢纽|点)/
const MAX_CAP_RE = /容量最大|最大(?:的|那个|那处|一处|两处|三处|几处)?(?:避难)?(?:场所|点|枢纽)/
const CLUSTER_RE = /片区连片|多点连片|连片受灾|连片停用|片区并发/
const CURRENT_REF_RE = /当前选中|这个(?:场所|点)|刚选的|所选(?:场所)?|这一处/

const GENERIC_ALIAS_STOPWORDS = new Set([
  '中山', '中山市', '石岐', '石岐街道', '东区', '东区街道', '小榄', '小榄镇',
  '场所', '避难', '避难场所', '应急', '应急避难', '避护', '中心', '广场',
  '社区', '小学', '中学', '学校', '公园', '办公楼', '服务', '街道',
])

const CN_DIGIT_MAP: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
}

function buildShelterAliases(shelter: ShelterRecord): string[] {
  const full = shelter.name.trim()
  const aliases = new Set<string>()
  const add = (candidate: string) => {
    const clean = candidate.trim()
    if (clean.length >= 2 && !GENERIC_ALIAS_STOPWORDS.has(clean)) {
      aliases.add(clean)
    }
  }

  add(full)

  // Strip common administrative prefixes and facility suffixes
  const noPrefix = full
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/^中山(?=石岐|纪念|漫画)/, '')
    .replace(/^中山/, '')
    .replace(/^(?:石岐街道|东区街道|小榄镇)/, '')
  add(noPrefix)

  const noSuffix = full
    .replace(/(?:室内)?应急避[护难](?:场所|中心)$/, '')
    .replace(/避护中心$/, '')
    .replace(/党群服务中心办公楼$/, '')
    .replace(/经联社办公楼$/, '')
    .replace(/办公楼$/, '')
    .replace(/（[^）]*）$/, '')
  add(noSuffix)

  const core = noPrefix
    .replace(/(?:室内)?应急避[护难](?:场所|中心)$/, '')
    .replace(/避护中心$/, '')
    .replace(/党群服务中心办公楼$/, '')
    .replace(/经联社办公楼$/, '')
    .replace(/办公楼$/, '')
    .replace(/（[^）]*）$/, '')
  add(core)

  // Strip trailing 广场 / 前广场 / 社区 for natural colloquial references
  // e.g. "孙中山纪念堂前广场" -> "孙中山纪念堂", "纪念堂前广场", "纪念堂广场", "纪念堂"
  const noPlaza = core.replace(/前?广场$/, '')
  add(noPlaza)
  if (full.includes('孙中山纪念堂')) {
    add('孙中山纪念堂')
    add('纪念堂前广场')
    add('纪念堂广场')
    add('纪念堂')
  }
  if (core.startsWith('石岐') && core.length > 4) {
    add(core.slice(2))
  }
  if (core.endsWith('社区') && core.length >= 4) {
    add(core.slice(0, -2))
  }
  if (core.includes('华侨中学')) {
    if (core.includes('高中部')) {
      add('华侨高中')
      add('华侨高中部')
      add('侨中高中部')
      add('侨中高中')
      add('华侨中学')
    } else if (core.includes('初中部')) {
      add('华侨初中')
      add('华侨初中部')
      add('侨中初中部')
      add('侨中初中')
      add('华侨中学')
    }
  }
  if (full.includes('体育馆')) {
    add('石岐体育馆')
    add('体育馆')
  }
  if (full.includes('漫画馆')) {
    add('漫画馆')
  }
  if (full.includes('郑伟权')) {
    add('郑伟权学校')
    add('厚兴郑伟权学校')
    add('郑伟权')
  }
  if (full.includes('张溪郑二')) {
    add('张溪郑二小学')
    add('郑二小学')
  }
  if (full.includes('文化公园')) {
    add('文化公园')
  }
  if (full.includes('技师学院')) {
    add('技师学院')
    add('技师学院东校区')
  }
  if (full.includes('特殊教育学校')) {
    add('特教学校')
    add('特殊教育学校')
  }
  if (core.includes('第一中学')) {
    add('中山一中')
    add('一中')
  }
  if (core.includes('纪念图书馆')) {
    add('纪念图书馆')
    add('图书馆')
  }

  return Array.from(aliases)
}

/**
 * Fuzzy-match Chinese shelter names, colloquial aliases, or explicit zs_ IDs in free text.
 * Longer non-overlapping spans win; identical spans tie-break to the higher-capacity hub.
 */
export function matchSheltersInText(text: string, shelters: ShelterRecord[]): ShelterRecord[] {
  if (!text.trim() || !shelters.length) return []

  type SpanHit = { start: number; end: number; len: number; shelter: ShelterRecord }
  const hits: SpanHit[] = []

  // 1. Explicit zs_ IDs
  const idByLower = new Map(shelters.map((s) => [s.shelter_id.toLowerCase(), s]))
  const idRe = /zs_[a-f0-9]{6,12}/gi
  let idMatch: RegExpExecArray | null
  while ((idMatch = idRe.exec(text)) !== null) {
    const s = idByLower.get(idMatch[0].toLowerCase())
    if (s) {
      hits.push({ start: idMatch.index, end: idMatch.index + idMatch[0].length, len: idMatch[0].length + 20, shelter: s })
    }
  }

  // 2. Alias substring scan
  for (const shelter of shelters) {
    const aliases = buildShelterAliases(shelter)
    let best: SpanHit | null = null
    for (const alias of aliases) {
      const idx = text.indexOf(alias)
      if (idx === -1) continue
      const candidate: SpanHit = { start: idx, end: idx + alias.length, len: alias.length, shelter }
      if (!best || candidate.len > best.len) {
        best = candidate
      }
    }
    if (best) hits.push(best)
  }

  if (!hits.length) return []

  // Sort by longest span first, then higher capacity for identical spans (e.g. "实验小学" -> 中山市实验小学)
  hits.sort((a, b) => (b.len - a.len) || (b.shelter.capacity - a.shelter.capacity) || (a.start - b.start))

  const chosen: SpanHit[] = []
  const seenIds = new Set<string>()
  for (const hit of hits) {
    if (seenIds.has(hit.shelter.shelter_id)) continue
    const overlapsExisting = chosen.some((c) => !(hit.end <= c.start || hit.start >= c.end))
    if (overlapsExisting) continue
    chosen.push(hit)
    seenIds.add(hit.shelter.shelter_id)
  }

  // Return in reading order of mention
  chosen.sort((a, b) => a.start - b.start)
  return chosen.map((h) => h.shelter)
}

function snapWalkMin(val: number, fallback: number): number {
  if (!Number.isFinite(val) || val <= 0) return fallback
  const clamped = Math.min(60, Math.max(5, Math.round(val)))
  // Prefer canonical walk options if exact; keep arbitrary integer minutes if explicitly named
  return WALK_MIN_OPTIONS.includes(clamped as (typeof WALK_MIN_OPTIONS)[number]) ? clamped : clamped
}

function extractWalkMin(text: string, fallback: number): number {
  if (/半小时|半个小时/.test(text)) return 30
  const m = text.match(/(\d+(?:\.\d+)?)\s*(?:分钟|min)/i)
  if (m) return snapWalkMin(Number(m[1]), fallback)
  return fallback
}

function extractDemandRatio(text: string, fallback: number): number {
  const pctMatch = text.match(/(?:需求(?:比例|率)?|比例)?\s*(\d+(?:\.\d+)?)\s*%/)
  if (pctMatch) {
    const v = Number(pctMatch[1]) / 100
    if (Number.isFinite(v) && v >= 0.05 && v <= 1) {
      return Math.round(Math.min(0.4, Math.max(0.1, v)) * 100) / 100
    }
  }
  const decMatch = text.match(/(?:需求(?:比例|率)?|比例)\s*(?:为|是|设为|调到|调至|按)?\s*(0?\.\d+)/)
  if (decMatch) {
    const v = Number(decMatch[1])
    if (Number.isFinite(v) && v >= 0.05 && v <= 1) {
      return Math.round(Math.min(0.4, Math.max(0.1, v)) * 100) / 100
    }
  }
  const chengMatch = text.match(/([一二两三四])\s*成/)
  if (chengMatch) {
    const n = CN_DIGIT_MAP[chengMatch[1]]
    if (n) return n / 10
  }
  return fallback
}

function parseCnOrDigitCount(token: string): number | null {
  if (/^\d+$/.test(token)) return Number(token)
  return CN_DIGIT_MAP[token] ?? null
}

/** Extract how many damaged shelters a multi-hazard superlative request asks for (2..5). */
function extractTargetCount(text: string): number | null {
  const patterns = [
    /(?:前|最[高大满忙]的?|负载最[高大]的?|负荷最[高大]的?|容量最[高大]的?|主力)\s*([二两三四五2-5])\s*[处个家座所]?/,
    /([二两三四五2-5])\s*[处个家座所]\s*(?:主力|高负载|负载最高|负荷最高|容量最大|核心|关键|重要)?(?:避难)?(?:场所|枢纽|点)?(?:\s*(?:同时|都|一起|并发|连片))?/,
    /(?:同时停用|同时受损|并发受灾?|连片受灾?)\s*[（(]?\s*([二两三四五2-5])\s*[处个家座所]?/,
  ]
  for (const re of patterns) {
    const m = text.match(re)
    if (m) {
      const n = parseCnOrDigitCount(m[1])
      if (n && n >= 2 && n <= 5) return n
    }
  }
  if (/双核|双枢纽|两个主力|两处主力/.test(text)) return 2
  if (/片区连片|多点连片|连片受灾|三核/.test(text)) return 3
  return null
}

function closestBudgetPreset(raw: number): { id: BudgetId; value: number } {
  let best = BUDGET_PRESETS[0]
  let bestDiff = Math.abs(raw - best.value)
  for (const p of BUDGET_PRESETS) {
    const diff = Math.abs(raw - p.value)
    if (diff < bestDiff) {
      best = p
      bestDiff = diff
    }
  }
  return best
}

function extractBudget(text: string, currentBudgetId: BudgetId): { budget: number; budgetId: BudgetId } {
  const explicit = text.match(/(?:预算|经费)\s*(?:上限)?\s*(?:为|是|设为|给|按|不超过)?\s*(\d+(?:\.\d+)?)/)
  if (explicit) {
    const raw = Number(explicit[1])
    if (Number.isFinite(raw) && raw >= 0) {
      const nearest = closestBudgetPreset(raw)
      return { budget: raw, budgetId: nearest.id }
    }
  }
  const byId = (id: BudgetId) => BUDGET_PRESETS.find((b) => b.id === id)
  if (/预算充裕|最大预算|预算拉满|最高预算|预算充沛/.test(text)) {
    const target = byId('max') ?? BUDGET_PRESETS[BUDGET_PRESETS.length - 1]
    return { budget: target.value, budgetId: target.id }
  }
  if (/预算充足|充足预算|高预算|预算多|多给点预算/.test(text)) {
    const target = byId('high') ?? BUDGET_PRESETS[BUDGET_PRESETS.length - 1]
    return { budget: target.value, budgetId: target.id }
  }
  if (/预算较少|预算有限|低预算|预算紧张|少花点|预算低/.test(text)) {
    const target = byId('low') ?? BUDGET_PRESETS[0]
    return { budget: target.value, budgetId: target.id }
  }
  if (/预算适中|适中预算|中等预算|常规预算/.test(text)) {
    const target = byId('mid') ?? BUDGET_PRESETS[1] ?? BUDGET_PRESETS[0]
    return { budget: target.value, budgetId: target.id }
  }
  const preset = byId(currentBudgetId) ?? BUDGET_PRESETS[1] ?? BUDGET_PRESETS[0]
  return { budget: preset.value, budgetId: preset.id }
}

export function resolveNaturalLanguageCommand(input: {
  text: string
  town: string
  shelters: ShelterRecord[]
  resultRows: AssignmentRow[]
  walkMin: number
  demandRatio: number
  budgetId: BudgetId
  selectedShelterId: string | null
  stressedShelterIds: string[]
}): ResolvedNlCommand {
  const raw = input.text.trim()
  if (!raw || !input.shelters.length) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  // Already-structured prompts with explicit candidate tables go straight to backend
  if (/候选项目：|zs_[a-f0-9]{6,}.*扩容\d+人/i.test(raw)) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  // Never hijack undo/cancel, pure explanations, comparisons, or sensitivity sweeps
  if (UNDO_OR_CANCEL_RE.test(raw) || COMPARE_OR_SENS_RE.test(raw)) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  const hasDamage = DAMAGE_RE.test(raw)
  const hasRecovery = RECOVERY_RE.test(raw)
  const hasAssess = ASSESS_RE.test(raw)

  if (EXPLAIN_RE.test(raw) && !hasDamage && !hasRecovery) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }
  if (DIAGNOSE_RE.test(raw) && !hasRecovery) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  const walkMin = extractWalkMin(raw, input.walkMin)
  const demandRatio = extractDemandRatio(raw, input.demandRatio)
  const { budget, budgetId } = extractBudget(raw, input.budgetId)

  const matchedShelters = matchSheltersInText(raw, input.shelters)
  const shelterById = new Map(input.shelters.map((s) => [s.shelter_id, s]))

  const resolveDamagedTargets = (): ShelterRecord[] => {
    const maxCount = Math.min(5, Math.max(1, input.shelters.length - 1))
    if (matchedShelters.length > 0) return matchedShelters.slice(0, maxCount)

    const requestedCount = extractTargetCount(raw)
    if (CLUSTER_RE.test(raw)) {
      const n = Math.min(maxCount, requestedCount ?? 3)
      return pickClusteredHighLoadShelters(input.shelters, input.resultRows, n)
    }
    if (MAX_CAP_RE.test(raw)) {
      const n = Math.min(maxCount, requestedCount ?? 1)
      return [...input.shelters].sort((a, b) => b.capacity - a.capacity).slice(0, n)
    }
    if (MOST_LOADED_RE.test(raw) || (requestedCount !== null && requestedCount >= 2)) {
      const n = Math.min(maxCount, requestedCount ?? 1)
      return pickTopLoadedShelters(input.shelters, input.resultRows, n)
    }
    if (CURRENT_REF_RE.test(raw)) {
      if (input.selectedShelterId && shelterById.has(input.selectedShelterId)) {
        return [shelterById.get(input.selectedShelterId)!]
      }
      if (input.stressedShelterIds.length > 0) {
        return input.stressedShelterIds
          .map((id) => shelterById.get(id))
          .filter((s): s is ShelterRecord => Boolean(s))
      }
    }
    if (input.stressedShelterIds.length > 0) {
      return input.stressedShelterIds
        .map((id) => shelterById.get(id))
        .filter((s): s is ShelterRecord => Boolean(s))
    }
    const fallback = pickMostLoadedShelter(input.shelters, input.resultRows)
    return fallback ? [fallback] : []
  }

  // 1. Recovery NL: e.g. "孙中山纪念堂受损了，给个解决方案" / "孙中山纪念堂和实验小学都受损了，给个解决方案"
  if ((hasDamage && hasRecovery) || (/灾后恢复|恢复规划|恢复方案|生成恢复|给个恢复/.test(raw))) {
    const targets = resolveDamagedTargets()
    const damagedIds = targets.map((s) => s.shelter_id)
    const candidates = pickCandidates(input.shelters, damagedIds, input.resultRows)
    if (damagedIds.length > 0 && candidates.length > 0) {
      return {
        kind: 'recover',
        prompt: buildRecoveryPrompt(input.town, damagedIds, budget, candidates, walkMin, demandRatio),
        displayText: raw,
        damagedIds,
        damagedShelters: targets,
        candidates,
        budget,
        budgetId,
        walkMin,
        demandRatio,
      }
    }
  }

  // 2. Damage simulation NL: e.g. "模拟一下孙中山纪念堂受损" / "把实验小学停用看看影响"
  if (hasDamage && !hasRecovery) {
    const targets = resolveDamagedTargets()
    const damagedIds = targets.map((s) => s.shelter_id)
    if (damagedIds.length > 0) {
      return {
        kind: 'damage',
        prompt: buildStressPrompt(input.town, damagedIds, walkMin, demandRatio),
        displayText: raw,
        damagedIds,
        damagedShelters: targets,
        walkMin,
        demandRatio,
      }
    }
  }

  // 3. Baseline Assessment NL: e.g. "评估一下石岐现状" / "看看20分钟步行、25%需求能覆盖多少人"
  if (hasAssess && !hasDamage && !hasRecovery) {
    return {
      kind: 'assess',
      prompt: buildAssessPrompt(input.town, walkMin, demandRatio),
      displayText: raw,
      walkMin,
      demandRatio,
    }
  }

  return { kind: 'passthrough', prompt: raw, displayText: raw }
}
