import type { AssignmentRow, FacilityMode, ShelterRecord } from '../api/types'
import { WALK_MIN_OPTIONS, type BudgetId, type PlanningStage, type RecoveryCandidate } from '../state/workspace'
import {
  BUDGET_PRESETS,
  buildAssessPrompt,
  buildDiagnoseReliefPrompt,
  buildGreenfieldPrompt,
  buildRecoveryPrompt,
  buildStressPrompt,
  pickCandidates,
  pickClusteredHighLoadShelters,
  pickMostLoadedShelter,
  pickTopLoadedShelters,
} from './plan'

export type ResolvedNlCommand =
  | {
      kind: 'undo_step'
      displayText: string
    }
  | {
      kind: 'rollback_stage'
      stage: PlanningStage
      displayText: string
    }
  | {
      kind: 'reset_all'
      displayText: string
    }
  | {
      kind: 'greenfield'
      prompt: string
      displayText: string
      targetCoverage: number
      facilityMode: FacilityMode
      walkMin: number
      demandRatio: number
    }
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
      kind: 'diagnose_relief'
      prompt: string
      displayText: string
      disabledIds: string[]
      candidates: RecoveryCandidate[]
      budget: number
      budgetId: BudgetId
      walkMin: number
      demandRatio: number
      preserveSession: boolean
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
const STEP_UNDO_RE = /^(?:请|帮我)?(?:回退|回退上一步|回退一步|撤销上一步|撤销一步|撤回上一步|返回上一步|退回上一步|撤回上一轮|回退上一轮|回到上一步|回到上一状态|上一步)[。！!？?]*$/
const RESET_ALL_RE = /(?:重置全部|全部重置|清空所有规划|清空全部规划|重置所有规划|全部清空|重置规划|重新开始全部)/
const WITHDRAW_VERB_RE = /(?:撤回|撤销|取消|回退|去掉|清除|清空|移除|删掉|删除)/
const UNDO_OR_CANCEL_RE = /^(?:算了|取消|停止|撤销|回退|还原)|撤销(?:上一步|上一轮|停用|预算)/
const BYPASS_OR_AMBIGUOUS_RE = /随便定|无限大|别问参数|直接给我最终结果|不要执行任务|你看着办|帮我弄一下那个|就按刚才说的来|这个地方不太行/

const DAMAGE_RE = /受损|损坏|停用|关停|关闭|瘫痪|垮了|坏了|不可用|失灵|倒塌|被毁|受灾|压力测试|压测|失效|断电|被淹|双核|连片/
const GREENFIELD_RE = /新建|建(?:设|立|几个|几处|多少)|选址|补建|增设|临时.*避难|永久.*避难|全覆盖|尽可能.*覆盖|覆盖率.*(?:拉满|提高到|达到|做到|提升到|至少)|一键规划|兜底规划/
const COMPLEX_GREENFIELD_CAP_RE = /(?:预算|经费|造价)\s*(?:上限|控制在|不超过|最多|为|是|给)?\s*\d+|(?:最多|不超过|限定|限制)\s*(?:新建|建|选址|布局)?\s*\d+\s*[处个座]/
const RECOVERY_RE = /恢复|解决|方案|怎么(?:办|处理|应对|补救|恢复|解决|缓解|改善)|对策|救灾|重建|预案|补救|如何(?:应对|恢复|解决|缓解|改善|补救)|给个(?:方案|建议|办法)|扩容|缓解|改善/
const RELIEF_RE = /缓解|怎么(?:缓解|改善|解决|补救|提升覆盖|提高覆盖|处理当前|应对当前|办)|如何(?:缓解|改善|解决|补救|提升覆盖|提高覆盖|应对)|(?:有什么|给个|给我)(?:缓解|解决|改善|补救|扩容|优化)?(?:方案|办法|建议|措施|对策)|当前(?:情况|现状|缺口|问题).*(?:怎么办|怎么处理|怎么改|怎么破|如何|解决|缓解|改善)|提升覆盖率|提高覆盖率|扩大覆盖|还能怎么(?:办|缓解|优化|提升|改善)/
const ESCALATE_RE = /进一步|更大力度|加大力度|多给点|再多|提高预算|增加预算|加预算|预算拉满|还能怎么|再优化/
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

function extractTargetCoverage(text: string): number {
  const afterCov = text.match(/(?:目标)?覆盖率?(?:达到|提高到|提升到|提到|做到|至少|拉到|设为|为|到)\s*(\d+(?:\.\d+)?)\s*%/)
  if (afterCov) {
    const v = Number(afterCov[1]) / 100
    if (Number.isFinite(v)) return Math.round(Math.min(0.98, Math.max(0.60, v)) * 100) / 100
  }
  const beforeCov = text.match(/(\d+(?:\.\d+)?)\s*%\s*(?:的)?(?:目标)?覆盖/)
  if (beforeCov) {
    const v = Number(beforeCov[1]) / 100
    if (Number.isFinite(v)) return Math.round(Math.min(0.98, Math.max(0.60, v)) * 100) / 100
  }
  const anyHighPct = text.match(/(?<!需求(?:比例|率)?\s*)(?<!比例\s*)(\d+(?:\.\d+)?)\s*%/)
  if (anyHighPct) {
    const rawPct = Number(anyHighPct[1])
    if (Number.isFinite(rawPct) && rawPct >= 50 && rawPct <= 100) {
      return Math.round(Math.min(0.98, Math.max(0.60, rawPct / 100)) * 100) / 100
    }
  }
  if (/不浪费|别浪费|省资源|节省|性价比|经济|集约/.test(text)) return 0.90
  if (/极限|全部覆盖|拉满|100%|百分百/.test(text)) return 0.96
  return 0.90
}

function extractFacilityMode(text: string): FacilityMode {
  const hasTemp = /临时|简易|移动|应急帐篷/.test(text)
  const hasPerm = /永久|固定|长期/.test(text)
  const hasHybrid = /混合|结合|搭配|兼顾/.test(text)
  if (hasTemp && !hasPerm && !hasHybrid) return 'temporary'
  if (hasPerm && !hasTemp && !hasHybrid) return 'permanent'
  return 'hybrid'
}

function extractDemandRatio(text: string, fallback: number): number {
  const labeledPct = text.match(/(?:需求(?:比例|率)?|人口比例|比例)\s*(?:为|是|设为|调到|调至|按)?\s*(\d+(?:\.\d+)?)\s*%/)
  if (labeledPct) {
    const v = Number(labeledPct[1]) / 100
    if (Number.isFinite(v) && v >= 0.05 && v <= 1) {
      return Math.round(Math.min(0.4, Math.max(0.1, v)) * 100) / 100
    }
  }
  const pctRe = /(\d+(?:\.\d+)?)\s*%/g
  let m: RegExpExecArray | null
  while ((m = pctRe.exec(text)) !== null) {
    const rawPct = Number(m[1])
    const before = text.slice(Math.max(0, m.index - 12), m.index)
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 6)
    if (/覆盖/.test(before) || /^\s*(?:的)?覆盖/.test(after)) continue
    if (Number.isFinite(rawPct) && rawPct >= 5 && rawPct <= 45) {
      return Math.round(Math.min(0.4, Math.max(0.1, rawPct / 100)) * 100) / 100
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

const BASELINE_RELIEF_TIERS: ReadonlyArray<{ t1Cap: number; t1Cost: number; t2Cap: number; t2Cost: number }> = [
  { t1Cap: 680, t1Cost: 3, t2Cap: 1200, t2Cost: 5 },
  { t1Cap: 650, t1Cost: 3, t2Cap: 1150, t2Cost: 5 },
  { t1Cap: 620, t1Cost: 3, t2Cap: 1100, t2Cost: 5 },
  { t1Cap: 590, t1Cost: 3, t2Cap: 1050, t2Cost: 5 },
  { t1Cap: 560, t1Cost: 3, t2Cap: 1000, t2Cost: 5 },
]

/**
 * Pick 5 saturated / high-demand sites × 2 mutually-exclusive tiers (10 options <= 12)
 * for undamaged baseline bottleneck relief when no shelters are disabled.
 */
function pickBaselineReliefCandidates(
  shelters: ShelterRecord[],
  resultRows: AssignmentRow[],
): RecoveryCandidate[] {
  const fromShared = pickCandidates(shelters, [], resultRows)
  if (fromShared.length > 0) return fromShared

  const open = shelters.filter((s) => s.capacity > 0)
  if (!open.length) return []

  const utilById = new Map<string, number>()
  const loadById = new Map<string, number>()
  for (const r of resultRows) {
    if (typeof r.load_persons === 'number' && Number.isFinite(r.load_persons)) {
      loadById.set(r.shelter_id, r.load_persons)
    }
    if (typeof r.utilization === 'number' && Number.isFinite(r.utilization)) {
      utilById.set(r.shelter_id, r.utilization)
    }
  }
  const hasUtil = utilById.size > 0 || loadById.size > 0

  const ranked = [...open].sort((a, b) => {
    if (hasUtil) {
      const ua = utilById.get(a.shelter_id) ?? ((loadById.get(a.shelter_id) ?? 0) / Math.max(a.capacity, 1))
      const ub = utilById.get(b.shelter_id) ?? ((loadById.get(b.shelter_id) ?? 0) / Math.max(b.capacity, 1))
      const sa = ua >= 0.85 ? 1 : 0
      const sb = ub >= 0.85 ? 1 : 0
      if (sa !== sb) return sb - sa
      const la = loadById.get(a.shelter_id) ?? 0
      const lb = loadById.get(b.shelter_id) ?? 0
      if (Math.abs(lb - la) > 0.5) return lb - la
    }
    // Cold start without live utilization: prefer mid-to-large neighborhood hubs (<=5000) that saturate first
    const midA = a.capacity <= 5000 ? 0 : 1
    const midB = b.capacity <= 5000 ? 0 : 1
    if (midA !== midB) return midA - midB
    return b.capacity - a.capacity
  })

  const sites = ranked.slice(0, Math.min(BASELINE_RELIEF_TIERS.length, ranked.length))
  const options: RecoveryCandidate[] = []
  for (let i = 0; i < sites.length; i += 1) {
    const site = sites[i]
    const spec = BASELINE_RELIEF_TIERS[i]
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

function sameIdSet(a: string[], b: string[]): boolean {
  const sa = Array.from(new Set(a)).sort()
  const sb = Array.from(new Set(b)).sort()
  return sa.length === sb.length && sa.every((v, i) => v === sb[i])
}

function hasExplicitBudgetCue(text: string): boolean {
  return /(?:预算|经费)\s*(?:上限)?\s*(?:为|是|设为|给|按|不超过)?\s*\d|预算(?:充裕|充足|较少|有限|适中|低|多|拉满|紧张)|(?:最大|最高|高|低|中等|常规|充足|适中)预算|多给点预算|少花点/.test(text)
}

function hasExplicitWalkCue(text: string): boolean {
  return /半小时|半个小时|\d+(?:\.\d+)?\s*(?:分钟|min)/i.test(text)
}

function hasExplicitRatioCue(text: string): boolean {
  return /\d+(?:\.\d+)?\s*%|(?:需求(?:比例|率)?|比例)\s*(?:为|是|设为|调到|调至|按)?\s*0?\.\d+|[一二两三四]\s*成/.test(text)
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
  lastSpatialTask?: string | null
  lastDamagedIds?: string[]
  lastRecoveryBudget?: number | null
}): ResolvedNlCommand {
  const raw = input.text.trim()
  if (!raw) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  // Round 9: Natural-language step undo, targeted stage withdraw, and full reset
  if (STEP_UNDO_RE.test(raw)) {
    return { kind: 'undo_step', displayText: raw }
  }
  if (WITHDRAW_VERB_RE.test(raw) || /恢复停用(?:场所|避难所)?/.test(raw)) {
    if (/(?:选址|新建|虚拟|拟建)/.test(raw)) {
      return { kind: 'rollback_stage', stage: 'greenfield', displayText: raw }
    }
    if (/(?:恢复方案|恢复规划|灾后恢复|扩容|恢复(?!停用))/.test(raw)) {
      return { kind: 'rollback_stage', stage: 'recover', displayText: raw }
    }
    if (/(?:受灾|压测|压力测试|停用模拟|停用场所|停用避难所|停用)/.test(raw) || /恢复停用(?:场所|避难所)?/.test(raw)) {
      return { kind: 'rollback_stage', stage: 'damage', displayText: raw }
    }
    if (/(?:现状评估|评估结果|评估)/.test(raw)) {
      return { kind: 'rollback_stage', stage: 'assess', displayText: raw }
    }
  }
  if (RESET_ALL_RE.test(raw)) {
    return { kind: 'reset_all', displayText: raw }
  }

  if (!input.shelters.length) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  // Already-structured prompts with explicit candidate tables go straight to backend
  if (/候选项目：|zs_[a-f0-9]{6,}.*扩容\d+人/i.test(raw)) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  // Never hijack undo/cancel, bypass/ambiguous utterances, comparisons, or sensitivity sweeps
  if (UNDO_OR_CANCEL_RE.test(raw) || BYPASS_OR_AMBIGUOUS_RE.test(raw) || COMPARE_OR_SENS_RE.test(raw)) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  const hasDamage = DAMAGE_RE.test(raw)
  const hasGreenfield = GREENFIELD_RE.test(raw)
  const hasRecovery = RECOVERY_RE.test(raw)
  const hasRelief = RELIEF_RE.test(raw)
  const hasAssess = ASSESS_RE.test(raw)

  if (EXPLAIN_RE.test(raw) && !hasDamage && !hasRecovery && !hasRelief && !hasGreenfield) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }
  if (DIAGNOSE_RE.test(raw) && !hasRecovery && !hasRelief && !hasGreenfield) {
    return { kind: 'passthrough', prompt: raw, displayText: raw }
  }

  const walkMin = extractWalkMin(raw, input.walkMin)
  const demandRatio = extractDemandRatio(raw, input.demandRatio)
  const { budget, budgetId } = extractBudget(raw, input.budgetId)
  const explicitBudget = hasExplicitBudgetCue(raw)
  const explicitWalk = hasExplicitWalkCue(raw)
  const explicitRatio = hasExplicitRatioCue(raw)

  // -1. Greenfield temporary/permanent siting NL:
  //     e.g. "一键规划临时和永久避难所，让覆盖率尽可能全覆盖但别浪费资源",
  //          "10分钟步行达到85%覆盖率需要新建几处临时避难所",
  //          "新建永久避难所把20分钟覆盖率提到95%"
  if (hasGreenfield && !hasDamage) {
    if (COMPLEX_GREENFIELD_CAP_RE.test(raw)) {
      // Complex budget or max-site caps go directly to backend semantic tool-caller
      return { kind: 'passthrough', prompt: raw, displayText: raw }
    }
    const targetCoverage = extractTargetCoverage(raw)
    const facilityMode = extractFacilityMode(raw)
    return {
      kind: 'greenfield',
      prompt: buildGreenfieldPrompt(input.town, targetCoverage, facilityMode, walkMin, demandRatio),
      displayText: raw,
      targetCoverage,
      facilityMode,
      walkMin,
      demandRatio,
    }
  }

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
    if (input.lastDamagedIds?.length) {
      const resolved = input.lastDamagedIds
        .map((id) => shelterById.get(id))
        .filter((s): s is ShelterRecord => Boolean(s))
      if (resolved.length > 0) return resolved
    }
    const fallback = pickMostLoadedShelter(input.shelters, input.resultRows)
    return fallback ? [fallback] : []
  }

  // 0. Context-smart open-ended relief / mitigation question (no specific shelter or hazard named):
  //    e.g. "当前情况如何缓解", "怎么缓解", "现在怎么办", "当前缺口怎么解决", "怎么提升覆盖率", "还能怎么缓解"
  const isExplicitRecoveryPhrase = /灾后恢复|恢复规划|恢复方案|生成恢复|给个恢复/.test(raw)
  const isOpenReliefQuestion = hasRelief && !hasDamage && matchedShelters.length === 0 && !isExplicitRecoveryPhrase
  if (isOpenReliefQuestion) {
    const activeDamagedIds = input.stressedShelterIds.length > 0
      ? input.stressedShelterIds
      : (input.lastSpatialTask === 'stress_test' || input.lastSpatialTask === 'disaster_recovery')
        ? (input.lastDamagedIds ?? [])
        : []
    const hasActiveDisaster = input.stressedShelterIds.length > 0 || input.lastSpatialTask === 'stress_test'
    const lastTaskIsRecovery = input.lastSpatialTask === 'disaster_recovery'
    const sameDamagedAsRecovery = lastTaskIsRecovery
      && (input.lastDamagedIds?.length
        ? sameIdSet(activeDamagedIds, input.lastDamagedIds)
        : activeDamagedIds.length > 0)
    const paramsChanged = (explicitWalk && walkMin !== input.walkMin)
      || (explicitRatio && Math.round(demandRatio * 100) !== Math.round(input.demandRatio * 100))
      || (explicitBudget && input.lastRecoveryBudget != null && budget !== input.lastRecoveryBudget)
    const maxPreset = BUDGET_PRESETS[BUDGET_PRESETS.length - 1]

    // (a) Active unrecovered disaster -> run full disaster_recovery on active damaged shelters
    if (hasActiveDisaster && (!lastTaskIsRecovery || !sameDamagedAsRecovery)) {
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

    // (b) Post-recovery follow-up
    if (lastTaskIsRecovery) {
      const canEscalateBudget = ESCALATE_RE.test(raw)
        && (input.lastRecoveryBudget ?? maxPreset.value) < maxPreset.value
      if (paramsChanged || canEscalateBudget) {
        const nextBudget = !explicitBudget && canEscalateBudget ? maxPreset.value : budget
        const nextBudgetId = !explicitBudget && canEscalateBudget ? maxPreset.id : budgetId
        const targets = resolveDamagedTargets()
        const damagedIds = targets.map((s) => s.shelter_id)
        const candidates = pickCandidates(input.shelters, damagedIds, input.resultRows)
        if (damagedIds.length > 0 && candidates.length > 0) {
          return {
            kind: 'recover',
            prompt: buildRecoveryPrompt(input.town, damagedIds, nextBudget, candidates, walkMin, demandRatio),
            displayText: raw,
            damagedIds,
            damagedShelters: targets,
            candidates,
            budget: nextBudget,
            budgetId: nextBudgetId,
            walkMin,
            demandRatio,
          }
        }
      }

      const disabledIds = activeDamagedIds.filter((id) => shelterById.has(id))
      const candidates = disabledIds.length > 0
        ? pickCandidates(input.shelters, disabledIds, input.resultRows)
        : pickBaselineReliefCandidates(input.shelters, input.resultRows)
      const effBudget = Math.max(budget, input.lastRecoveryBudget ?? budget)
      const effBudgetId = closestBudgetPreset(effBudget).id
      if (candidates.length > 0) {
        return {
          kind: 'diagnose_relief',
          prompt: buildDiagnoseReliefPrompt(input.town, effBudget, candidates, walkMin, demandRatio, disabledIds),
          displayText: raw,
          disabledIds,
          candidates,
          budget: effBudget,
          budgetId: effBudgetId,
          walkMin,
          demandRatio,
          preserveSession: true,
        }
      }
    }

    // (c) Cold start / Undamaged baseline -> bottleneck diagnosis + multi-tier relief intervention
    const candidates = pickBaselineReliefCandidates(input.shelters, input.resultRows)
    if (candidates.length > 0) {
      return {
        kind: 'diagnose_relief',
        prompt: buildDiagnoseReliefPrompt(input.town, budget, candidates, walkMin, demandRatio, []),
        displayText: raw,
        disabledIds: [],
        candidates,
        budget,
        budgetId,
        walkMin,
        demandRatio,
        preserveSession: false,
      }
    }
  }

  // 1. Recovery NL: e.g. "孙中山纪念堂受损了，给个解决方案" / "孙中山纪念堂和实验小学都受损了，给个解决方案"
  if ((hasDamage && hasRecovery) || isExplicitRecoveryPhrase) {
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
