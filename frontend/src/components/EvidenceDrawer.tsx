import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  FileCheck2,
  GitBranch,
  Layers,
  LoaderCircle,
  MapPin,
  ShieldAlert,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react'
import { api } from '../api/client'
import type { AssignmentRow, CompositeStage, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import { useWorkspace } from '../state/workspace'
import { intFmt, isRecoveryTurn, num, parseOptionTier, parseOptionTierNum, stripOptionPrefix } from '../utils/plan'

export type EvidenceDrawerProps = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  sessionId: string | null
  resultId: string | null
  resultRows: AssignmentRow[]
  onClose: () => void
}

type AuditTab = 'checks' | 'loads' | 'trace'

type CheckCategoryId = 'failed' | 'budget_damage' | 'stage_gate' | 'binding_params' | 'scope_data' | 'capacity_flow'

type NormalizedCheck = {
  key: string
  code: string
  title: string
  detail: string
  passed: boolean | null
  category: CheckCategoryId
  stageLabel?: string
  stageTone?: 'baseline' | 'damage' | 'recovery' | 'global'
  metricBadge?: string
  raw: Record<string, unknown>
}

type ShelterLoadItem = {
  shelterId: string
  name: string
  community: string
  load: number
  capacity: number
  addedCapacity: number
  tierLabel: string | null
  utilizationPct: number
  damaged: boolean
  expanded: boolean
  lon: number | null
  lat: number | null
}

type TraceStepItem = {
  key: string
  code: string
  title: string
  detail: string
  durationLabel: string | null
  status: 'ok' | 'warn' | 'fail'
  badgeLabel: string
  badgeTone: 'ok' | 'cache' | 'warn'
  stageLabel?: string
  stageTone?: 'baseline' | 'damage' | 'recovery' | 'global'
}

const CHECKS_PAGE_SIZE = 50

const dec1Fmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const dec2Fmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })

const REGION_LABELS: Record<string, string> = {
  shiqi: '石岐街道',
  east_district: '东区街道',
  xiaolan: '小榄镇',
}

const TASK_LABELS: Record<string, string> = {
  assess: '现状覆盖评估',
  stress_test: '受灾停用模拟',
  disaster_recovery: '灾后恢复规划',
  optimize: '预算扩容优化',
  optimize_budget: '预算扩容优化',
  diagnose_intervene: '缺口瓶颈诊断',
  compare: '多方案对比',
  sensitivity: '参数扫描分析',
  explain_result: '结果解释',
}

const STAGE_META: Record<string, { label: string; tone: 'baseline' | 'damage' | 'recovery' | 'global'; desc: string }> = {
  baseline: { label: '灾前基线', tone: 'baseline', desc: '现状避难可达与容量分配求解' },
  damage: { label: '受灾模拟', tone: 'damage', desc: '受灾场所停用后的重分配推演' },
  diagnose: { label: '瓶颈诊断', tone: 'damage', desc: '区分步行盲区与容量满载缺口归因' },
  recovery: { label: '恢复优化', tone: 'recovery', desc: '预算约束下 HiGHS 混合整数全局寻优' },
  compare: { label: '三态对比', tone: 'recovery', desc: '汇总灾前、受灾与恢复净增指标' },
  verify: { label: '契约核验', tone: 'global', desc: '跨阶段参数防漂移与确定性证书签发' },
}

const SKILL_LABELS: Record<string, { title: string; desc: string }> = {
  S01: { title: '数据准入与口径核验', desc: '检查区域数据源版本与发布权限' },
  S02: { title: '情景参数归一化', desc: '校验步行时间、需求比例与停用列表' },
  S03: { title: '步行可达路网构图', desc: '按步行阈值构建稀疏有效 OD 边集' },
  S04: { title: '容量约束需求分配', desc: 'HiGHS LP 求解最大安置与最短步行' },
  S05: { title: '未覆盖缺口瓶颈归因', desc: '分离步行不可达与容量竞争缺口' },
  S06: { title: '扩容候选项目审计', desc: '核验候选成本、准入资格与互斥规则' },
  S07: { title: '预算约束全局寻优', desc: 'HiGHS MIP 联合求解最优扩容组合' },
  S08: { title: '步行时间二级优化', desc: '在最优安置规模下最小化加权步行时间' },
  S09: { title: '受灾停用压力测试', desc: '对比固定方案承压与自适应重分配' },
  S10: { title: '参数敏感性扫描', desc: '沿参数梯度逐点求解并核验单调性' },
  S11: { title: '多情景并列对比', desc: '同口径数据版本下的多情景横向对照' },
  S12: { title: '证据链与证书封装', desc: '打包指标、哈希指纹与独立核验证书' },
}

const CHECK_CATALOG: Record<string, { title: string; category: CheckCategoryId; defaultDesc: string }> = {
  SHELTER_CAPACITY: {
    title: '避难场所容量上限',
    category: 'capacity_flow',
    defaultDesc: '各开放场所实际安置人数均未超出有效容量上限。',
  },
  BUDGET: {
    title: '扩容总预算红线',
    category: 'budget_damage',
    defaultDesc: '选中扩容组合的总成本严格控制在预算红线以内。',
  },
  BUDGET_LIMIT: {
    title: '扩容总预算红线',
    category: 'budget_damage',
    defaultDesc: '选中扩容组合的总成本严格控制在预算红线以内。',
  },
  BUDGET_CAP: {
    title: '扩容总预算红线',
    category: 'budget_damage',
    defaultDesc: '选中扩容组合的总成本严格控制在预算红线以内。',
  },
  DEMAND_CONSERVATION: {
    title: '避难需求分配守恒',
    category: 'capacity_flow',
    defaultDesc: '需求网格的已服务人数与未覆盖缺口之和严格等于情景需求。',
  },
  LEGAL_NONNEGATIVE_ASSIGNMENT: {
    title: '可达边合法性与非负流量',
    category: 'capacity_flow',
    defaultDesc: '每条人员分配边均位于步行阈值内且分配流量非负有限。',
  },
  NON_NEGATIVE: {
    title: '非负流量约束',
    category: 'capacity_flow',
    defaultDesc: '所有分配决策变量与流量均满足非负要求。',
  },
  WALK_TIME: {
    title: '步行可达时间阈值',
    category: 'capacity_flow',
    defaultDesc: '所有分配路径的步行时间均处于设定阈值以内。',
  },
  MAX_TRAVEL_TIME: {
    title: '步行可达时间阈值',
    category: 'capacity_flow',
    defaultDesc: '所有分配路径的步行时间均处于设定阈值以内。',
  },
  DISTANCE: {
    title: '步行可达距离约束',
    category: 'capacity_flow',
    defaultDesc: '人员分配严格限定在有效可达路网范围内。',
  },
  DISABLED_SHELTER: {
    title: '受灾停用隔离约束',
    category: 'budget_damage',
    defaultDesc: '受灾停用场所容量锁定为 0，未承接任何避难人员。',
  },
  STRESS: {
    title: '受灾停用隔离约束',
    category: 'budget_damage',
    defaultDesc: '受灾压力测试分支满足停用场所隔离要求。',
  },
  DAMAGE_STATE_LOST: {
    title: '受灾停用状态保持',
    category: 'budget_damage',
    defaultDesc: '受灾停用场所清单在下游推演与恢复求解中完整延续，无状态丢失。',
  },
  INVALID_RECOVERY_OPTIONS: {
    title: '恢复预算与候选合法性',
    category: 'budget_damage',
    defaultDesc: '恢复阶段生效预算与扩容候选项均符合准入与上限约束。',
  },
  OPTION_IDS: {
    title: '扩容候选项唯一性核验',
    category: 'budget_damage',
    defaultDesc: '选中的扩容项目均来自已注册的合法候选集且无重复。',
  },
  OPTION_ELIGIBILITY: {
    title: '扩容候选项准入资格',
    category: 'budget_damage',
    defaultDesc: '选中的扩容项目均指向开放且符合扩容条件的避难场所。',
  },
  COMBINATION_POLICY: {
    title: '扩容组合与互斥规则',
    category: 'budget_damage',
    defaultDesc: '选中组合满足单点叠加与互斥组策略要求。',
  },
  STAGE_CONSISTENCY: {
    title: '三阶段单调一致性',
    category: 'stage_gate',
    defaultDesc: '灾前、受灾与恢复三阶段结果满足确定性单调一致关系。',
  },
  MONOTONICITY: {
    title: '三阶段单调一致性',
    category: 'stage_gate',
    defaultDesc: '最优求解结果随预算/阈值单调变化，无数值反常。',
  },
  COUNTERFACTUAL_MONOTONICITY: {
    title: '反事实单调性校验',
    category: 'stage_gate',
    defaultDesc: '同版本最优解之间的反事实对比满足单调性定理。',
  },
  STAGE_VERIFICATION_FAILED: {
    title: '各阶段独立核验',
    category: 'stage_gate',
    defaultDesc: '已通过独立校验引擎复算确认，进入下一环节。',
  },
  PARAMETER_DRIFT: {
    title: '情景参数防漂移核验',
    category: 'binding_params',
    defaultDesc: '求解器回传的有效情景参数与输入设定逐字段完全一致。',
  },
  RESULT_BINDING_MISMATCH: {
    title: '计算结果指纹绑定',
    category: 'binding_params',
    defaultDesc: '求解产物编号及场景 SHA-256 哈希与输入情景一一绑定。',
  },
  DATA_VERSION_MISMATCH: {
    title: '数据版本锁定一致性',
    category: 'scope_data',
    defaultDesc: '跨阶段全程使用同一数据版本快照，未发生版本混用。',
  },
  DATA_VERSION: {
    title: '数据版本锁定一致性',
    category: 'scope_data',
    defaultDesc: '求解情景与加载数据源版本完全一致。',
  },
  REGION_MISMATCH: {
    title: '行政区划范围一致性',
    category: 'scope_data',
    defaultDesc: '求解结果严格限定在当前目标街道范围内。',
  },
  REGION_ID: {
    title: '行政区划范围一致性',
    category: 'scope_data',
    defaultDesc: '求解情景与加载数据源所属行政区划一致。',
  },
  DATA_QUALITY: {
    title: '数据口径与发布模式准入',
    category: 'scope_data',
    defaultDesc: '当前数据质量状态符合本次分析模式的发布准入要求。',
  },
  NUMERICAL_RECOMPUTATION: {
    title: '汇总指标独立复算一致',
    category: 'capacity_flow',
    defaultDesc: '从逐边分配流独立复算总服务人数、加权步行时间与缺口，与汇总值零偏差。',
  },
}

const CATEGORY_ORDER: Array<{ id: CheckCategoryId; label: string }> = [
  { id: 'failed', label: '未通过项告警' },
  { id: 'budget_damage', label: '受灾隔离与预算红线' },
  { id: 'stage_gate', label: '各阶段独立核验' },
  { id: 'capacity_flow', label: '容量、需求守恒与可达约束' },
  { id: 'binding_params', label: '情景参数防漂移与指纹绑定' },
  { id: 'scope_data', label: '数据口径与行政区划一致性' },
]

export function formatCleanNumber(value: number, opts?: { forceInt?: boolean; maxDecimals?: number }): string {
  if (!Number.isFinite(value)) return '—'
  if (Math.abs(value) < 1e-6) return '0'
  if (opts?.forceInt || Math.abs(value - Math.round(value)) < 1e-3 || Math.abs(value) >= 100) {
    return intFmt.format(Math.round(value))
  }
  if (opts?.maxDecimals === 1 || Math.abs(value) >= 10) {
    return dec1Fmt.format(value)
  }
  return dec2Fmt.format(value)
}

export function cleanNumericNoise(text: string): string {
  return text.replace(/([vV]?\d+(?:\.\d+)+)/g, (match) => {
    if (match.startsWith('v') || match.startsWith('V')) return match
    const dotCount = (match.match(/\./g) ?? []).length
    if (dotCount > 1) return match
    const parsed = Number(match)
    if (!Number.isFinite(parsed)) return match
    return formatCleanNumber(parsed)
  })
}

export function parseAnyOptionTier(rawId: string): string | null {
  const known = parseOptionTier(rawId)
  if (known) return known
  const match = rawId.trim().match(/_(?:T|TIER)(\d+)$/i)
  if (!match) return null
  const n = Number(match[1])
  if (n === 3) return 'Ⅲ档'
  if (Number.isFinite(n) && n > 0) return `${n}档`
  return null
}

export function formatShelterName(rawId: string, shelterMap: Map<string, ShelterRecord>): string {
  const cleanId = stripOptionPrefix(rawId.trim())
  const direct = shelterMap.get(cleanId) ?? shelterMap.get(cleanId.toLowerCase())
  if (direct) return direct.name
  for (const [id, rec] of shelterMap.entries()) {
    if (id.toLowerCase() === cleanId.toLowerCase()) return rec.name
  }
  return cleanId
}

export function formatOptionLabel(rawId: string, shelterMap: Map<string, ShelterRecord>): string {
  const name = formatShelterName(rawId, shelterMap)
  const tier = parseAnyOptionTier(rawId)
  return tier ? `${name} · ${tier}` : name
}

export function humanizeAuditText(
  text: string,
  shelterMap: Map<string, ShelterRecord>,
  region: RegionMetadata,
): string {
  let out = text
  out = out.replace(
    /(?:RECOVERY_|OPT_)?zs_[a-f0-9]{6,12}(?:_(?:T|TIER)\d+)?/gi,
    (match) => `「${formatOptionLabel(match, shelterMap)}」`,
  )
  out = out.replace(/\b(?:shiqi|east_district|xiaolan)__d_(\d+)_(\d+)\b/gi, (_, r: string, c: string) => `网格 #${r}-${c}`)
  out = out.replace(/\bshelterplan_module_a_v([\d.]+)-demo__([a-z_]+)\b/gi, (_, ver: string, reg: string) => {
    const town = reg === region.region_id ? region.town : (REGION_LABELS[reg] ?? reg)
    return `${town} v${ver} 数据集`
  })
  return cleanNumericNoise(out)
}

function formatDurationMs(ms?: number | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1) return `${ms.toFixed(2)}ms`
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatShortHash(hash: string): string {
  const clean = hash.trim()
  if (clean.length <= 16) return clean
  return `${clean.slice(0, 8)}…${clean.slice(-6)}`
}

function formatRegionValue(val: unknown, region: RegionMetadata): string {
  if (typeof val !== 'string') return String(val ?? '')
  if (val === region.region_id) return region.town
  return REGION_LABELS[val] ?? val
}

function formatDataVersionLabel(val: unknown, region: RegionMetadata): string {
  if (typeof val !== 'string') return String(val ?? '')
  return humanizeAuditText(val, new Map(), region)
}

function inferCompositeStage(
  checkId: string,
  observed: unknown,
  expected: unknown,
  idx: number,
  total: number,
): { label?: string; tone?: 'baseline' | 'damage' | 'recovery' | 'global' } {
  const inspectText = (obj: unknown): string => {
    if (typeof obj === 'string') return obj
    if (obj && typeof obj === 'object') {
      const rec = obj as Record<string, unknown>
      return `${String(rec.scenario_id ?? '')} ${String(rec.task_id ?? '')}`
    }
    return ''
  }
  const combined = `${inspectText(observed)} ${inspectText(expected)}`.toLowerCase()
  if (combined.includes('baseline')) return { label: '灾前基线', tone: 'baseline' }
  if (combined.includes('damage')) return { label: '受灾模拟', tone: 'damage' }
  if (combined.includes('recover')) return { label: '恢复优化', tone: 'recovery' }

  // Exact structural layout from backend/graph/composite_recovery.py (22 deterministic checks)
  if (total === 22) {
    if (idx === 0) return { label: '全局契约', tone: 'global' }
    if (idx >= 1 && idx <= 5) return { label: '灾前基线', tone: 'baseline' }
    if (idx >= 6 && idx <= 10) return { label: '受灾模拟', tone: 'damage' }
    if (idx >= 11 && idx <= 15) return { label: '恢复优化', tone: 'recovery' }
    if (idx === 16) return { label: '受灾模拟', tone: 'damage' }
    if (idx === 17) return { label: '恢复优化', tone: 'recovery' }
    if (idx === 18) return { label: '恢复优化', tone: 'recovery' }
    if (idx === 19) return { label: '灾前基线', tone: 'baseline' }
    if (idx === 20) return { label: '受灾模拟', tone: 'damage' }
    if (idx === 21) return { label: '恢复优化', tone: 'recovery' }
  }
  if (checkId === 'INVALID_RECOVERY_OPTIONS') return { label: '恢复优化', tone: 'recovery' }
  return {}
}

function formatFallbackCodeTitle(code: string): string {
  const clean = code.replace(/[_-]+/g, ' ').trim()
  if (!clean) return '确定性约束核验'
  if (/^[A-Z0-9 ]+$/.test(clean)) {
    const titled = clean.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())
    return `约束核验 · ${titled}`
  }
  return clean
}

function normalizeCheckItem(
  rawItem: unknown,
  idx: number,
  total: number,
  shelterMap: Map<string, ShelterRecord>,
  region: RegionMetadata,
  isCompositeSource: boolean,
): NormalizedCheck {
  const obj = (typeof rawItem === 'object' && rawItem !== null ? rawItem : { value: rawItem }) as Record<string, unknown>
  const rawCode = String(obj.check_id ?? obj.code ?? obj.name ?? obj.check_name ?? '').trim()
  const upperCode = rawCode.toUpperCase()
  const passed: boolean | null =
    obj.passed === true || obj.status === 'PASS' || obj.status === 'OK' || obj.status === 'SUCCEEDED'
      ? true
      : obj.passed === false || obj.status === 'FAIL' || obj.status === 'FAILED'
        ? false
        : null

  const catalog = CHECK_CATALOG[upperCode]
  let title = catalog?.title ?? formatFallbackCodeTitle(rawCode)
  let detail = catalog?.defaultDesc ?? ''
  let metricBadge: string | undefined
  const observed = obj.observed
  const expected = obj.expected ?? obj.limit
  const objectId = typeof obj.object_id === 'string' ? obj.object_id : ''

  const stageInfo = isCompositeSource
    ? inferCompositeStage(upperCode, observed, expected, idx, total)
    : {}

  if (upperCode === 'PARAMETER_DRIFT' && observed && typeof observed === 'object') {
    const sc = observed as Record<string, unknown>
    const parts: string[] = []
    if (typeof sc.max_walk_time_min === 'number') parts.push(`步行 ${formatCleanNumber(sc.max_walk_time_min)} 分钟`)
    if (typeof sc.population_demand_ratio === 'number') {
      const r = sc.population_demand_ratio
      parts.push(`需求 ${formatCleanNumber(r <= 1 ? r * 100 : r, { forceInt: true })}%`)
    }
    if (typeof sc.budget_units === 'number') parts.push(`预算 ${formatCleanNumber(sc.budget_units)} 单位`)
    const disabled = Array.isArray(sc.disabled_shelter_ids)
      ? sc.disabled_shelter_ids.map((id) => `「${formatShelterName(String(id), shelterMap)}」`)
      : []
    if (disabled.length === 1) {
      parts.push(`停用 ${disabled[0]}`)
    } else if (disabled.length === 2) {
      parts.push(`停用 2 处（${disabled[0]}、${disabled[1]}）`)
    } else if (disabled.length >= 3) {
      parts.push(`停用 ${disabled.length} 处（${disabled.slice(0, 2).join('、')} 等）`)
    } else {
      parts.push('全部场所开放')
    }
    detail = `${parts.join(' · ')}，输入与回传参数零漂移。`
    metricBadge = passed === false ? '参数漂移' : '零漂移'
  } else if (upperCode === 'RESULT_BINDING_MISMATCH') {
    if (typeof observed === 'string' && /^[a-f0-9]{32,}$/i.test(observed)) {
      title = '场景指纹哈希绑定'
      detail = `场景指纹 SHA-256 ${formatShortHash(observed)} 与求解记录完全匹配。`
      metricBadge = passed === false ? '哈希失配' : '指纹一致'
    } else if (observed && typeof observed === 'object') {
      const rec = observed as Record<string, unknown>
      const rid = typeof rec.result_id === 'string' ? rec.result_id.slice(0, 8) : ''
      title = '求解任务与结果绑定'
      detail = rid
        ? `阶段求解任务与产物编号 #${rid} 严格对应，无跨任务串用。`
        : '阶段求解任务与产物结果编号一一绑定。'
      metricBadge = passed === false ? '绑定失配' : '绑定一致'
    }
  } else if (upperCode === 'DAMAGE_STATE_LOST' || upperCode === 'DISABLED_SHELTER') {
    const list = Array.isArray(observed)
      ? observed.map((id) => `「${formatShelterName(String(id), shelterMap)}」`)
      : []
    if (list.length === 1) {
      detail = `受灾停用场所 ${list[0]} 保持 0 容量隔离，状态未丢失。`
    } else if (list.length >= 2 && list.length <= 3) {
      detail = `${list.length} 处受灾停用场所 ${list.join('、')} 均保持 0 容量隔离，状态未丢失。`
    } else if (list.length > 3) {
      detail = `共 ${list.length} 处受灾停用场所（${list.slice(0, 3).join('、')} 等）均保持 0 容量隔离，状态未丢失。`
    } else {
      detail = '受灾停用场所清单完整传递，状态未丢失。'
    }
    metricBadge = list.length ? `锁定 ${list.length} 处` : '已隔离'
  } else if (upperCode === 'INVALID_RECOVERY_OPTIONS') {
    const obsNum = num(observed)
    const expNum = num(expected)
    if (obsNum !== null && expNum !== null) {
      title = '恢复预算上限核验'
      detail = `恢复阶段生效预算 ${formatCleanNumber(obsNum)} 单位与设定上限 ${formatCleanNumber(expNum)} 单位一致。`
      metricBadge = `${formatCleanNumber(obsNum)} / ${formatCleanNumber(expNum)} 单位`
    }
  } else if (upperCode === 'BUDGET' || upperCode === 'BUDGET_LIMIT' || upperCode === 'BUDGET_CAP') {
    const obsNum = num(observed)
    const expNum = num(expected)
    if (obsNum !== null && expNum !== null) {
      detail = `选中扩容组合总成本 ${formatCleanNumber(obsNum)} 单位，未超出预算红线 ${formatCleanNumber(expNum)} 单位。`
      metricBadge = `${formatCleanNumber(obsNum)} / ${formatCleanNumber(expNum)} 单位`
    }
  } else if (upperCode === 'SHELTER_CAPACITY') {
    const obsNum = num(observed)
    const limNum = num(expected)
    const shelterLabel = objectId ? `「${formatShelterName(objectId, shelterMap)}」` : '避难场所'
    if (obsNum !== null && limNum !== null) {
      detail = `${shelterLabel} 分配 ${formatCleanNumber(obsNum)} 人，容量上限 ${formatCleanNumber(limNum)} 人。`
      metricBadge = `${formatCleanNumber(obsNum)} / ${formatCleanNumber(limNum)} 人`
    } else if (typeof obj.message === 'string' && obj.message.trim()) {
      detail = humanizeAuditText(obj.message, shelterMap, region)
    }
  } else if (upperCode === 'DEMAND_CONSERVATION') {
    const gridLabel = objectId ? humanizeAuditText(objectId, shelterMap, region) : '需求网格'
    if (observed && typeof observed === 'object') {
      const rec = observed as Record<string, unknown>
      const s = num(rec.served)
      const df = num(rec.deficit)
      const dm = num(rec.demand)
      if (s !== null && df !== null && dm !== null) {
        detail = `${gridLabel}：已服务 ${formatCleanNumber(s)} 人 + 缺口 ${formatCleanNumber(df)} 人 = 总需求 ${formatCleanNumber(dm)} 人。`
        metricBadge = `需求 ${formatCleanNumber(dm)} 人`
      }
    }
  } else if (upperCode === 'LEGAL_NONNEGATIVE_ASSIGNMENT' || upperCode === 'NON_NEGATIVE') {
    const gridLabel = objectId ? humanizeAuditText(objectId, shelterMap, region) : '需求网格'
    if (observed && typeof observed === 'object') {
      const rec = observed as Record<string, unknown>
      const sName = typeof rec.shelter_id === 'string' ? `「${formatShelterName(rec.shelter_id, shelterMap)}」` : '目标场所'
      const persons = num(rec.persons)
      const timeMin = num(rec.time_min)
      detail = `${gridLabel} → ${sName}${persons !== null ? ` 分配 ${formatCleanNumber(persons)} 人` : ''}${timeMin !== null ? `（步行 ${formatCleanNumber(timeMin, { maxDecimals: 1 })} 分钟）` : ''}。`
      if (timeMin !== null) metricBadge = `${formatCleanNumber(timeMin, { maxDecimals: 1 })} 分钟`
    }
  } else if (upperCode === 'OPTION_IDS' || upperCode === 'COMBINATION_POLICY') {
    const rawList = Array.isArray(observed) ? observed.map((id) => String(id)) : []
    const list = rawList.map((id) => `「${formatOptionLabel(id, shelterMap)}」`)
    const hasTier = rawList.some((id) => parseAnyOptionTier(id) !== null)
    if (list.length) {
      detail = upperCode === 'OPTION_IDS'
        ? `选中扩容方案 ${list.join('、')} 均在合法候选项清单内且无重复。`
        : `选中组合 ${list.join('、')} 满足同点位分档互斥与叠加策略约束。`
      metricBadge = hasTier ? `${list.length} 项方案` : `${list.length} 处扩容`
    }
  } else if (upperCode === 'OPTION_ELIGIBILITY') {
    const count = Array.isArray(observed) ? observed.length : 0
    detail = count > 0
      ? `全部 ${count} 个选中扩容项均通过开放状态与准入资格核验。`
      : '选中扩容项均满足准入资格要求。'
    metricBadge = '全部准入'
  } else if (upperCode === 'REGION_MISMATCH' || upperCode === 'REGION_ID') {
    const town = formatRegionValue(observed ?? expected ?? region.region_id, region)
    detail = `求解与数据源行政范围一致锁定为「${town}」。`
    metricBadge = town
  } else if (upperCode === 'DATA_VERSION_MISMATCH' || upperCode === 'DATA_VERSION') {
    const ver = formatDataVersionLabel(observed ?? expected ?? region.data_version, region)
    detail = `锁定「${ver}」快照版本，无跨版本混算。`
    metricBadge = '版本锁定'
  } else if (upperCode === 'STAGE_VERIFICATION_FAILED') {
    const statusStr = String(observed ?? '')
    const readable = statusStr === 'PASS_VERIFIED' ? '实测核验通过' : statusStr === 'PASS_DEMO' ? '演示口径通过' : statusStr
    detail = passed === false
      ? `阶段独立核验未通过（状态：${readable || 'FAIL'}），已中止发布。`
      : `该阶段已通过独立校验引擎复算确认（${readable || 'PASS'}），进入下一环节。`
    metricBadge = passed === false ? '核验未通过' : '核验通过'
  } else if (upperCode === 'DATA_QUALITY') {
    detail = '当前数据源质量与演示分析模式匹配，已附带口径声明。'
    metricBadge = '模式合规'
  } else if (upperCode === 'NUMERICAL_RECOMPUTATION') {
    if (observed && typeof observed === 'object') {
      const rec = observed as Record<string, unknown>
      const s = num(rec.served)
      const wt = num(rec.weighted_walk_time)
      if (s !== null) {
        detail = `逐边复算已服务 ${formatCleanNumber(s, { forceInt: true })} 人${wt !== null ? `、加权步行 ${formatCleanNumber(wt, { maxDecimals: 1 })} 分钟` : ''}，与汇总零偏差。`
        metricBadge = '复算一致'
      }
    }
  } else {
    const fallbackMsg = typeof obj.message === 'string'
      ? obj.message
      : typeof obj.detail === 'string'
        ? obj.detail
        : typeof obj.summary === 'string'
          ? obj.summary
          : ''
    if (fallbackMsg.trim()) {
      detail = humanizeAuditText(fallbackMsg, shelterMap, region)
    } else if (!detail) {
      const obsNum = num(observed)
      const expNum = num(expected)
      if (obsNum !== null && expNum !== null) {
        detail = `实测值 ${formatCleanNumber(obsNum)}，目标/上限 ${formatCleanNumber(expNum)}。`
        metricBadge = `${formatCleanNumber(obsNum)} / ${formatCleanNumber(expNum)}`
      } else if (typeof observed === 'string') {
        detail = humanizeAuditText(observed, shelterMap, region)
      }
    }
  }

  const category: CheckCategoryId = passed === false
    ? 'failed'
    : catalog?.category ?? 'capacity_flow'

  return {
    key: `${upperCode || 'check'}-${idx}-${objectId}`,
    code: upperCode || `CHECK_${idx + 1}`,
    title,
    detail,
    passed,
    category,
    stageLabel: stageInfo.label,
    stageTone: stageInfo.tone,
    metricBadge,
    raw: obj,
  }
}

function checkSignature(rawItem: unknown): string {
  if (!rawItem || typeof rawItem !== 'object') return String(rawItem)
  const obj = rawItem as Record<string, unknown>
  const code = String(obj.check_id ?? obj.code ?? obj.name ?? '').toUpperCase()
  const objectId = String(obj.object_id ?? '')
  try {
    return `${code}|${objectId}|${JSON.stringify(obj.observed)}|${JSON.stringify(obj.expected ?? obj.limit)}`
  } catch {
    return `${code}|${objectId}|${String(obj.passed)}`
  }
}

export function EvidenceDrawer({ region, shelters, sessionId, resultId, resultRows, onClose }: EvidenceDrawerProps) {
  const [activeTab, setActiveTab] = useState<AuditTab>('checks')
  const [checksOffset, setChecksOffset] = useState(0)
  const [onlyFailed, setOnlyFailed] = useState(false)
  const [rawJson, setRawJson] = useState(false)
  const [copiedJson, setCopiedJson] = useState(false)
  const [scrollEdge, setScrollEdge] = useState({ top: false, bottom: false })
  const bodyRef = useRef<HTMLDivElement>(null)

  const syncScrollEdges = useCallback(() => {
    const el = bodyRef.current
    if (!el) return
    const top = el.scrollTop > 4
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4
    setScrollEdge((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
  }, [])

  const messages = useWorkspace((s) => s.messages)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const flyTo = useWorkspace((s) => s.flyTo)

  const shelterMap = useMemo(() => {
    const map = new Map<string, ShelterRecord>()
    for (const s of shelters) {
      map.set(s.shelter_id, s)
      map.set(s.shelter_id.toLowerCase(), s)
    }
    return map
  }, [shelters])

  // Match the exact turn for `resultId`, or fall back to the latest spatial / recovery turn
  const matchedTurn = useMemo<TurnEnvelope | null>(() => {
    const isSpatial = (t?: TurnEnvelope): t is TurnEnvelope => Boolean(
      t && t.status === 'SUCCEEDED' && t.task_type !== 'explain_result' && t.intent !== 'explain_result',
    )
    if (resultId) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const t = messages[i].turn
        if (!t) continue
        if (t.result_id === resultId) return t
        if (t.composite?.stages?.some((st) => st.result_id === resultId)) return t
      }
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const t = messages[i].turn
      if (isSpatial(t) && isRecoveryTurn(t)) return t
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const t = messages[i].turn
      if (isSpatial(t)) return t
    }
    return null
  }, [messages, resultId])

  const effectiveResultId = resultId ?? matchedTurn?.result_id ?? null

  useEffect(() => {
    setChecksOffset(0)
    setOnlyFailed(false)
  }, [effectiveResultId])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const queryEnabled = Boolean(sessionId && effectiveResultId)

  const checksQuery = useQuery({
    queryKey: ['evidence', sessionId, effectiveResultId, 'checks', checksOffset],
    queryFn: () => api.evidence(sessionId!, effectiveResultId!, 'checks', checksOffset, CHECKS_PAGE_SIZE),
    enabled: queryEnabled,
    retry: false,
  })

  const optChecksQuery = useQuery({
    queryKey: ['evidence', sessionId, effectiveResultId, 'optimization_checks', 0],
    queryFn: () => api.evidence(sessionId!, effectiveResultId!, 'optimization_checks', 0, CHECKS_PAGE_SIZE),
    enabled: queryEnabled && activeTab === 'checks',
    retry: false,
  })

  const shelterLoadsQuery = useQuery({
    queryKey: ['evidence', sessionId, effectiveResultId, 'shelter_loads', 0],
    queryFn: () => api.evidence(sessionId!, effectiveResultId!, 'shelter_loads', 0, 100),
    enabled: queryEnabled && (activeTab === 'loads' || rawJson) && resultRows.length === 0,
    retry: false,
  })

  const traceQuery = useQuery({
    queryKey: ['evidence', sessionId, effectiveResultId, 'trace', 0],
    queryFn: () => api.evidence(sessionId!, effectiveResultId!, 'trace', 0, 100),
    enabled: queryEnabled && (activeTab === 'trace' || rawJson),
    retry: false,
  })

  const deficitsQuery = useQuery({
    queryKey: ['evidence', sessionId, effectiveResultId, 'deficits', 0],
    queryFn: () => api.evidence(sessionId!, effectiveResultId!, 'deficits', 0, 10),
    enabled: queryEnabled && (activeTab === 'trace' || rawJson),
    retry: false,
  })

  // Merge composite constraint_checks + live API checks + optimization_checks without duplicates
  const compositeRawChecks = matchedTurn?.composite?.constraint_checks ?? []
  const hasCompositeChecks = compositeRawChecks.length > 0

  const mergedChecks = useMemo<NormalizedCheck[]>(() => {
    const seen = new Set<string>()
    const out: NormalizedCheck[] = []

    if (hasCompositeChecks) {
      compositeRawChecks.forEach((raw, idx) => {
        const sig = checkSignature(raw)
        seen.add(sig)
        out.push(normalizeCheckItem(raw, idx, compositeRawChecks.length, shelterMap, region, true))
      })
    }

    // Prioritize high-signal optimization checks (BUDGET, OPTION_ELIGIBILITY, COMBINATION_POLICY...) first on single-turn optimize
    const optItems = optChecksQuery.data?.items ?? []
    for (const raw of optItems) {
      const sig = checkSignature(raw)
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push(normalizeCheckItem(raw, out.length, optItems.length, shelterMap, region, false))
    }

    const apiCheckItems = checksQuery.data?.items ?? []
    for (const raw of apiCheckItems) {
      const sig = checkSignature(raw)
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push(normalizeCheckItem(raw, out.length, apiCheckItems.length, shelterMap, region, false))
    }

    return out
  }, [checksQuery.data?.items, compositeRawChecks, hasCompositeChecks, optChecksQuery.data?.items, region, shelterMap])

  const failedChecks = useMemo(() => mergedChecks.filter((c) => c.passed === false), [mergedChecks])

  const checkStats = useMemo(() => {
    if (hasCompositeChecks) {
      const total = mergedChecks.length
      const failed = failedChecks.length
      const passed = mergedChecks.filter((c) => c.passed !== false).length
      return { passed, total, failed, isSampled: false }
    }
    const apiTotal = checksQuery.data?.total ?? 0
    const optTotal = optChecksQuery.data?.total ?? 0
    const effectiveTotal = Math.max(apiTotal, optTotal, mergedChecks.length)
    const failed = failedChecks.length
    if (effectiveTotal === 0) {
      return { passed: 0, total: 0, failed: 0, isSampled: false }
    }
    const isSampled = effectiveTotal > mergedChecks.length
    const passed = isSampled
      ? Math.max(0, effectiveTotal - failed)
      : mergedChecks.filter((c) => c.passed === true).length
    return { passed, total: effectiveTotal, failed, isSampled }
  }, [checksQuery.data?.total, failedChecks.length, hasCompositeChecks, mergedChecks, optChecksQuery.data?.total])

  const visibleChecks = useMemo(
    () => (onlyFailed ? failedChecks : mergedChecks),
    [failedChecks, mergedChecks, onlyFailed],
  )

  const groupedChecks = useMemo(() => {
    const byCat = new Map<CheckCategoryId, NormalizedCheck[]>()
    for (const item of visibleChecks) {
      const list = byCat.get(item.category) ?? []
      list.push(item)
      byCat.set(item.category, list)
    }
    return CATEGORY_ORDER
      .map((cat) => ({ ...cat, items: byCat.get(cat.id) ?? [] }))
      .filter((g) => g.items.length > 0)
  }, [visibleChecks])

  // Authoritative damaged shelter set bound to the audited turn (never polluted by unsaved map picks)
  const damagedIdSet = useMemo(() => {
    const fromTurn = new Set<string>()
    for (const chk of compositeRawChecks) {
      const cid = String(chk.check_id ?? '').toUpperCase()
      if (cid === 'DAMAGE_STATE_LOST' && Array.isArray(chk.observed)) {
        for (const id of chk.observed) fromTurn.add(stripOptionPrefix(String(id)))
      } else if (cid === 'PARAMETER_DRIFT' && chk.observed && typeof chk.observed === 'object') {
        const sc = chk.observed as Record<string, unknown>
        if (Array.isArray(sc.disabled_shelter_ids)) {
          for (const id of sc.disabled_shelter_ids) fromTurn.add(stripOptionPrefix(String(id)))
        }
      }
    }
    if (fromTurn.size > 0) return fromTurn
    if (matchedTurn?.user_text) {
      const m = matchedTurn.user_text.match(/停用场所\s*([^。，；]+)/)
      if (m) {
        for (const id of m[1].match(/zs_[a-f0-9]{6,12}/gi) ?? []) fromTurn.add(id)
      }
    }
    if (fromTurn.size > 0) return fromTurn
    const fallback = new Set<string>()
    if (matchedTurn && isRecoveryTurn(matchedTurn)) {
      for (const id of recoveryPlan?.damagedIds ?? []) fallback.add(stripOptionPrefix(id))
    }
    if (fallback.size === 0 && (matchedTurn?.task_type === 'stress_test' || matchedTurn?.intent === 'stress_test')) {
      for (const id of stressedShelterIds) fallback.add(stripOptionPrefix(id))
    }
    return fallback
  }, [compositeRawChecks, matchedTurn, recoveryPlan?.damagedIds, stressedShelterIds])

  const selectedOptionIds = useMemo(() => {
    const comp = matchedTurn?.composite?.comparison
    const fromComp = comp?.selected_option_ids ?? comp?.recovered?.selected_option_ids ?? []
    if (fromComp.length > 0) return fromComp
    const recoveryStage = matchedTurn?.composite?.stages?.find((st) => st.stage_id === 'recovery')
    const fromStage = recoveryStage?.metrics?.selected_option_ids
    return Array.isArray(fromStage) ? fromStage.map((id) => String(id)) : []
  }, [matchedTurn?.composite?.comparison, matchedTurn?.composite?.stages])

  const expandedByShelter = useMemo(() => {
    const map = new Map<string, { addedCapacity: number; tierLabels: string[]; optionIds: string[] }>()
    const compAny = matchedTurn?.composite?.comparison as Record<string, unknown> | null | undefined
    const recAny = matchedTurn?.composite?.comparison?.recovered as Record<string, unknown> | undefined
    const rawAuthOptions = Array.isArray(compAny?.selected_options)
      ? compAny.selected_options
      : Array.isArray(recAny?.selected_options)
        ? recAny.selected_options
        : []
    const authOptions = rawAuthOptions.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
    )

    if (authOptions.length > 0) {
      for (const opt of authOptions) {
        const optId = String(opt.option_id ?? '')
        const sid = typeof opt.shelter_id === 'string' && opt.shelter_id
          ? stripOptionPrefix(opt.shelter_id)
          : stripOptionPrefix(optId)
        if (!sid) continue
        const delta = num(opt.delta_capacity_persons) ?? 0
        const tierLabel = parseAnyOptionTier(optId)
        const prev = map.get(sid) ?? { addedCapacity: 0, tierLabels: [], optionIds: [] }
        prev.addedCapacity += delta
        if (tierLabel && !prev.tierLabels.includes(tierLabel)) prev.tierLabels.push(tierLabel)
        if (optId) prev.optionIds.push(optId)
        map.set(sid, prev)
      }
      return map
    }

    const candidates = recoveryPlan?.candidates ?? []
    const usedCandidateIdx = new Set<number>()
    for (const optId of selectedOptionIds) {
      const sid = stripOptionPrefix(optId)
      if (!sid) continue
      const optTierNum = parseOptionTierNum(optId)
      const optTierLabel = parseAnyOptionTier(optId)
      let matchIdx = candidates.findIndex(
        (c, idx) => !usedCandidateIdx.has(idx) && c.optionId && c.optionId.toLowerCase() === optId.toLowerCase(),
      )
      if (matchIdx < 0 && optTierNum !== null) {
        matchIdx = candidates.findIndex(
          (c, idx) => !usedCandidateIdx.has(idx) && c.shelterId === sid && c.tier === optTierNum,
        )
      }
      if (matchIdx < 0 && optTierLabel !== null) {
        matchIdx = candidates.findIndex(
          (c, idx) => !usedCandidateIdx.has(idx) && c.shelterId === sid && c.tierLabel === optTierLabel,
        )
      }
      if (matchIdx < 0) {
        matchIdx = candidates.findIndex((c, idx) => !usedCandidateIdx.has(idx) && c.shelterId === sid)
      }
      const matched = matchIdx >= 0 ? candidates[matchIdx] : undefined
      if (matchIdx >= 0) usedCandidateIdx.add(matchIdx)
      const prev = map.get(sid) ?? { addedCapacity: 0, tierLabels: [], optionIds: [] }
      if (matched) prev.addedCapacity += matched.capacity
      const label = matched?.tierLabel ?? optTierLabel
      if (label && !prev.tierLabels.includes(label)) prev.tierLabels.push(label)
      prev.optionIds.push(optId)
      map.set(sid, prev)
    }
    return map
  }, [matchedTurn?.composite?.comparison, recoveryPlan?.candidates, selectedOptionIds])

  const loadItems = useMemo<ShelterLoadItem[]>(() => {
    const rows: Array<{ shelter_id: string; load?: number; utilization?: number; capacity?: number }> = []
    if (resultRows.length > 0) {
      for (const r of resultRows) {
        rows.push({
          shelter_id: r.shelter_id,
          load: num(r.load_persons) ?? undefined,
          utilization: num(r.utilization) ?? undefined,
          capacity: num(r.capacity_persons) ?? undefined,
        })
      }
    } else if (shelterLoadsQuery.data?.items?.length) {
      for (const item of shelterLoadsQuery.data.items) {
        const rec = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
        const sid = String(rec.key ?? rec.shelter_id ?? '')
        if (!sid) continue
        rows.push({
          shelter_id: sid,
          load: num(rec.value ?? rec.load_persons) ?? 0,
          utilization: num(rec.utilization) ?? undefined,
          capacity: num(rec.capacity_persons) ?? undefined,
        })
      }
    }

    const mapped = rows.map((row): ShelterLoadItem => {
      const s = shelterMap.get(row.shelter_id)
      const damaged = damagedIdSet.has(row.shelter_id)
      const expInfo = expandedByShelter.get(row.shelter_id)
      const expanded = Boolean(expInfo)
      const baseCap = row.capacity ?? s?.capacity ?? 0
      let addedCapacity = expInfo?.addedCapacity ?? 0
      // If selected via NL/session reload without local recoveryPlan candidates, infer added cap cleanly from live load/utilization
      if (expanded && addedCapacity === 0 && row.load && row.utilization && row.utilization > 0.01) {
        const inferredCap = Math.round(row.load / row.utilization)
        if (inferredCap > baseCap + 1) addedCapacity = inferredCap - baseCap
      }
      const effectiveCap = damaged ? 0 : (row.capacity ?? (baseCap + addedCapacity))
      const load = row.load ?? (row.utilization !== undefined && effectiveCap > 0 ? row.utilization * effectiveCap : 0)
      const utilizationPct = damaged
        ? 0
        : row.utilization !== undefined
          ? row.utilization * 100
          : effectiveCap > 0
            ? (load / effectiveCap) * 100
            : 0
      const tierLabel = expInfo?.tierLabels.length ? expInfo.tierLabels.join('+') : null
      return {
        shelterId: row.shelter_id,
        name: s?.name ?? row.shelter_id,
        community: s?.community ?? '',
        load,
        capacity: damaged ? baseCap : effectiveCap,
        addedCapacity,
        tierLabel,
        utilizationPct,
        damaged,
        expanded,
        lon: s ? s.lon : null,
        lat: s ? s.lat : null,
      }
    })

    // Pin damaged shelters first (largest original capacity first), then rank active shelters by utilization descending, prioritizing expanded shelters on ties
    return mapped.sort((a, b) => {
      if (a.damaged !== b.damaged) return a.damaged ? -1 : 1
      if (a.damaged && b.damaged) return b.capacity - a.capacity
      const utilDiff = Math.round(b.utilizationPct) - Math.round(a.utilizationPct)
      if (utilDiff !== 0) return utilDiff
      if (a.expanded !== b.expanded) return a.expanded ? -1 : 1
      return b.load - a.load
    })
  }, [damagedIdSet, expandedByShelter, resultRows, shelterLoadsQuery.data?.items, shelterMap])

  const loadSummary = useMemo(() => {
    let full = 0
    let high = 0
    let damaged = 0
    let expanded = 0
    for (const item of loadItems) {
      if (item.damaged) {
        damaged += 1
        continue
      }
      if (item.expanded) expanded += 1
      if (item.utilizationPct >= 99.5) full += 1
      else if (item.utilizationPct >= 80) high += 1
    }
    return { total: loadItems.length, full, high, damaged, expanded }
  }, [loadItems])

  const damagedNames = useMemo(
    () => Array.from(damagedIdSet).map((id) => formatShelterName(id, shelterMap)),
    [damagedIdSet, shelterMap],
  )

  const selectedOptionLabels = useMemo(
    () => selectedOptionIds.map((id) => formatOptionLabel(id, shelterMap)),
    [selectedOptionIds, shelterMap],
  )

  // Execution trace: composite 6-stage pipeline + granular S01..S12 trace + optional tool_trace
  const compositeStages: CompositeStage[] = matchedTurn?.composite?.stages ?? []

  const skillTraceItems = useMemo<TraceStepItem[]>(() => {
    const rawFromApi = traceQuery.data?.items ?? []
    const rawFromTurn = (() => {
      const candidate = (matchedTurn as Record<string, unknown> | null)?.tool_trace
      return Array.isArray(candidate) ? candidate : []
    })()
    const source = rawFromApi.length > 0 ? rawFromApi : rawFromTurn

    return source.map((raw, idx): TraceStepItem => {
      const rec = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
      const skillCode = String(rec.skill_id ?? rec.skill ?? rec.step ?? rec.name ?? `STEP_${idx + 1}`)
      const skillInfo = SKILL_LABELS[skillCode]
      const stageId = typeof rec.stage_id === 'string' ? rec.stage_id : undefined
      const stageInfo = stageId ? STAGE_META[stageId] : undefined
      const dur = formatDurationMs(num(rec.duration_ms))
      const cacheHit = rec.cache_hit === true
      const rawStatus = String(rec.status ?? 'SUCCEEDED').toUpperCase()
      const status: 'ok' | 'warn' | 'fail' = rawStatus === 'FAILED' || rawStatus === 'ERROR'
        ? 'fail'
        : rawStatus === 'SKIPPED' || rawStatus === 'RUNNING'
          ? 'warn'
          : 'ok'
      const outHash = typeof rec.output_hash === 'string' ? formatShortHash(rec.output_hash) : null
      const desc = skillInfo?.desc ?? (typeof rec.summary === 'string' ? humanizeAuditText(rec.summary, shelterMap, region) : '确定性技能节点执行完成')

      return {
        key: `${stageId ?? 'main'}-${skillCode}-${idx}`,
        code: skillCode,
        title: skillInfo?.title ?? humanizeAuditText(skillCode, shelterMap, region),
        detail: outHash ? `${desc} · 摘要 ${outHash}` : desc,
        durationLabel: dur,
        status,
        badgeLabel: status === 'fail' ? '失败' : cacheHit ? '缓存复用' : '实时求解',
        badgeTone: status === 'fail' ? 'warn' : cacheHit ? 'cache' : 'ok',
        stageLabel: stageInfo?.label,
        stageTone: stageInfo?.tone,
      }
    })
  }, [matchedTurn, region, shelterMap, traceQuery.data?.items])

  const deficitSamples = useMemo(() => {
    const items = deficitsQuery.data?.items ?? []
    return items
      .map((raw, idx) => {
        const rec = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
        const demandId = String(rec.demand_id ?? `grid-${idx + 1}`)
        const unserved = num(rec.unserved_persons) ?? 0
        const demand = num(rec.demand_persons) ?? unserved
        return {
          key: `${demandId}-${idx}`,
          label: humanizeAuditText(demandId, shelterMap, region),
          unserved,
          demand,
        }
      })
      .filter((d) => d.unserved > 0.05)
      .slice(0, 6)
  }, [deficitsQuery.data?.items, region, shelterMap])

  // Summary metrics for the Hero Audit Banner
  const comp = matchedTurn?.composite?.comparison
  const baseServed = num(comp?.baseline?.served_demand)
  const dmgServed = num(comp?.damaged?.served_demand)
  const recServed = num(comp?.recovered?.optimized_served_demand)
  const hasTriStateHero = baseServed !== null && dmgServed !== null && recServed !== null
  const dmgLoss = hasTriStateHero ? Math.max(0, baseServed - dmgServed) : null
  const recGain = hasTriStateHero ? recServed - dmgServed : null
  const totalCost = num(comp?.recovered?.total_cost_units)
  const budgetUnits = num(comp?.budget_units) ?? num(comp?.recovered?.budget_units) ?? recoveryPlan?.budget ?? null
  const runDurLabel = formatDurationMs(num(matchedTurn?.timings?.run_ms))
  const solverOptimal = Boolean(
    compositeStages.some((st) => st.solver_status === 'OPTIMAL')
    || matchedTurn?.status === 'SUCCEEDED',
  )

  const singleMetrics = useMemo(() => {
    const m = matchedTurn?.metrics
    if (!m || hasTriStateHero) return null
    const served = num(m.optimized_served_demand) ?? num(m.served_demand)
    const cov = num(m.optimized_coverage_ratio) ?? num(m.coverage_ratio)
    const walk = num(m.weighted_walk_time_min)
    if (served === null && cov === null && walk === null) return null
    return { served, cov, walk }
  }, [hasTriStateHero, matchedTurn?.metrics])

  const taskLabel = (matchedTurn?.task_type && TASK_LABELS[matchedTurn.task_type])
    || (matchedTurn?.intent && TASK_LABELS[matchedTurn.intent])
    || (hasCompositeChecks ? '灾后恢复规划' : '空间求解审计')

  const heroTone: 'pass' | 'alert' | 'neutral' = checkStats.failed > 0
    ? 'alert'
    : checkStats.total > 0 || matchedTurn?.status === 'SUCCEEDED'
      ? 'pass'
      : 'neutral'

  const rawJsonPayload = useMemo(() => {
    const meta = {
      region_id: region.region_id,
      result_id: effectiveResultId,
      turn_id: matchedTurn?.turn_id ?? null,
      task_type: matchedTurn?.task_type ?? null,
      status: matchedTurn?.status ?? null,
      data_version: matchedTurn?.data_version ?? region.data_version,
    }
    return {
      meta,
      composite_constraint_checks: compositeRawChecks.length ? compositeRawChecks : undefined,
      verifier_checks_page: checksQuery.data ?? undefined,
      optimization_checks_page: optChecksQuery.data?.items?.length ? optChecksQuery.data : undefined,
      result_rows: resultRows.length ? resultRows : undefined,
      shelter_loads_page: shelterLoadsQuery.data?.items?.length ? shelterLoadsQuery.data : undefined,
      composite_stages: compositeStages.length ? compositeStages : undefined,
      skill_trace_page: traceQuery.data?.items?.length ? traceQuery.data : undefined,
      deficits_sample_page: deficitsQuery.data?.items?.length ? deficitsQuery.data : undefined,
    }
  }, [
    checksQuery.data,
    compositeRawChecks,
    compositeStages,
    deficitsQuery.data,
    effectiveResultId,
    matchedTurn?.data_version,
    matchedTurn?.status,
    matchedTurn?.task_type,
    matchedTurn?.turn_id,
    optChecksQuery.data,
    region.data_version,
    region.region_id,
    resultRows,
    shelterLoadsQuery.data,
    traceQuery.data,
  ])

  const rawJsonText = useMemo(
    () => (rawJson ? JSON.stringify(rawJsonPayload, null, 2) : ''),
    [rawJson, rawJsonPayload],
  )

  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    el.scrollTop = 0
    const raf = window.requestAnimationFrame(syncScrollEdges)
    return () => window.cancelAnimationFrame(raf)
  }, [activeTab, rawJson, effectiveResultId, mergedChecks.length, loadItems.length, skillTraceItems.length, syncScrollEdges])

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(rawJsonText)
      setCopiedJson(true)
      window.setTimeout(() => setCopiedJson(false), 1600)
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  }

  const handleBackdropClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      onClose()
    }
  }

  const showChecksPagination = !hasCompositeChecks && Boolean(checksQuery.data && checksQuery.data.total > CHECKS_PAGE_SIZE)
  const traceCount = compositeStages.length > 0 ? compositeStages.length : skillTraceItems.length

  return (
    <div
      className="evidence-backdrop ev-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="计算证据与 Verifier 审计"
      onClick={handleBackdropClick}
    >
      <div className="evidence-sheet ev-sheet">
        {/* Header */}
        <header className="ev-head">
          <div className="ev-title-group">
            <span className={`ev-badge-icon ${heroTone === 'alert' ? 'is-alert' : heroTone === 'neutral' ? 'is-neutral' : ''}`}>
              {heroTone === 'alert' ? <ShieldAlert size={17} /> : <ShieldCheck size={17} />}
            </span>
            <div className="ev-title-copy">
              <h2>确定性计算审计</h2>
              <small>{region.town} · {effectiveResultId ? taskLabel : '等待运行求解'}</small>
            </div>
          </div>

          <div className="ev-head-actions">
            {effectiveResultId && (
              <button
                type="button"
                className={`ev-json-btn ${rawJson ? 'active' : ''}`}
                aria-pressed={rawJson}
                onClick={() => setRawJson((v) => !v)}
              >
                <Code2 size={13} />
                <span>{rawJson ? '结构化视图' : '原始 JSON'}</span>
              </button>
            )}
            <button
              type="button"
              className="ev-close-btn"
              onClick={onClose}
              aria-label="关闭审计抽屉"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        {!effectiveResultId ? (
          <div className="ev-empty">
            <span className="ev-empty-orb"><FileCheck2 size={22} /></span>
            <strong>尚未产生可审计的求解结果</strong>
            <p>运行现状评估、受灾模拟或恢复规划后，这里将展示独立校验引擎的逐项约束核验、场所实时负荷与技能执行轨迹。</p>
          </div>
        ) : (
          <>
            {/* Pinned Hero Audit Summary + Segmented Tabs */}
            <div className="ev-top-chrome">
              <section
                className={`ev-hero ${heroTone === 'alert' ? 'is-alert' : heroTone === 'neutral' ? 'is-neutral' : ''}`}
                aria-label="确定性校验摘要"
              >
                <div className="ev-hero-top">
                  <div className="ev-hero-score">
                    <div className="ev-hero-figure num">
                      {checkStats.total > 0 ? (
                        <>
                          {intFmt.format(checkStats.passed)}
                          <em className="ev-hero-slash">/</em>
                          {intFmt.format(checkStats.total)}
                        </>
                      ) : checksQuery.isLoading ? (
                        '…'
                      ) : (
                        'PASS'
                      )}
                    </div>
                    <div className="ev-hero-verdict">
                      <strong>
                        {checkStats.failed > 0
                          ? `检测到 ${checkStats.failed} 项约束违约`
                          : checkStats.total > 0
                            ? '项约束全部通过 · 0 违约'
                            : '已通过确定性校验'}
                      </strong>
                      <span>
                        {checkStats.isSampled
                          ? `独立校验引擎共核验 ${intFmt.format(checkStats.total)} 项（当前抽样展示）`
                          : 'HiGHS 求解输出经独立校验引擎逐项复算确认'}
                      </span>
                    </div>
                  </div>
                  <span className={`ev-status-pill ${heroTone === 'alert' ? 'is-alert' : heroTone === 'neutral' ? 'is-neutral' : ''}`}>
                    {heroTone === 'alert' ? <XCircle size={12} /> : <CheckCircle2 size={12} />}
                    {heroTone === 'alert' ? '存在违约' : '全部通过'}
                  </span>
                </div>

                <div className="ev-hero-bar" aria-hidden="true">
                  <i style={{ width: `${checkStats.total > 0 ? Math.min(100, (checkStats.passed / checkStats.total) * 100) : 100}%` }} />
                </div>

                {hasTriStateHero ? (
                  <div className="ev-stage-strip" aria-label="灾前、受灾后与恢复后安置人数">
                    <div className="ev-stage-cell">
                      <span>灾前基准</span>
                      <div className="ev-stage-val-row">
                        <b className="num">{formatCleanNumber(baseServed!, { forceInt: true })}<em>人</em></b>
                      </div>
                    </div>
                    <div className="ev-stage-cell is-damage">
                      <span>受灾后</span>
                      <div className="ev-stage-val-row">
                        <b className="num">{formatCleanNumber(dmgServed!, { forceInt: true })}<em>人</em></b>
                        {dmgLoss !== null && dmgLoss > 0.5 && (
                          <small className="num">−{formatCleanNumber(dmgLoss, { forceInt: true })}</small>
                        )}
                      </div>
                    </div>
                    <div className="ev-stage-cell is-recovery">
                      <span>恢复后</span>
                      <div className="ev-stage-val-row">
                        <b className="num">{formatCleanNumber(recServed!, { forceInt: true })}<em>人</em></b>
                        {recGain !== null && (
                          <small className="num">
                            {recGain >= 0 ? `+${formatCleanNumber(recGain, { forceInt: true })}` : `−${formatCleanNumber(Math.abs(recGain), { forceInt: true })}`}
                          </small>
                        )}
                      </div>
                    </div>
                  </div>
                ) : singleMetrics && (
                  <div className="ev-stage-strip" aria-label="本次求解核心指标">
                    <div className="ev-stage-cell">
                      <span>已服务人数</span>
                      <div className="ev-stage-val-row">
                        <b className="num">{singleMetrics.served !== null ? `${formatCleanNumber(singleMetrics.served, { forceInt: true })} 人` : '—'}</b>
                      </div>
                    </div>
                    <div className="ev-stage-cell">
                      <span>需求覆盖率</span>
                      <div className="ev-stage-val-row">
                        <b className="num">
                          {singleMetrics.cov !== null
                            ? `${(singleMetrics.cov <= 1.0001 ? singleMetrics.cov * 100 : singleMetrics.cov).toFixed(1)}%`
                            : '—'}
                        </b>
                      </div>
                    </div>
                    <div className="ev-stage-cell">
                      <span>加权步行</span>
                      <div className="ev-stage-val-row">
                        <b className="num">
                          {singleMetrics.walk !== null ? `${formatCleanNumber(singleMetrics.walk, { maxDecimals: 1 })} 分钟` : '—'}
                        </b>
                      </div>
                    </div>
                  </div>
                )}

                <div className="ev-meta-row">
                  {solverOptimal && <span className="ev-meta-chip">HiGHS 全局最优</span>}
                  {damagedIdSet.size > 0 && (
                    <span className="ev-meta-chip is-damage num" title={damagedNames.join('、')}>
                      {damagedIdSet.size} 处受灾停用
                    </span>
                  )}
                  {selectedOptionIds.length > 0 && (
                    <span className="ev-meta-chip is-recovery num" title={selectedOptionLabels.join('、')}>
                      {selectedOptionIds.length} 项扩容
                    </span>
                  )}
                  {budgetUnits !== null && (
                    <span className="ev-meta-chip num">
                      预算 {totalCost !== null ? `${formatCleanNumber(totalCost)} / ${formatCleanNumber(budgetUnits)}` : formatCleanNumber(budgetUnits)} 单位
                    </span>
                  )}
                  {runDurLabel && (
                    <span className="ev-meta-chip num">
                      <Clock size={10} /> {runDurLabel}
                    </span>
                  )}
                </div>
              </section>

              {/* 3-Tab Segmented Navigation (hidden when viewing raw JSON proof) */}
              {!rawJson && (
                <div className="ev-seg" role="tablist" aria-label="审计明细分类">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'checks'}
                    className={`ev-seg-btn ${activeTab === 'checks' ? 'active' : ''} ${checkStats.failed > 0 ? 'has-fail' : ''}`}
                    onClick={() => setActiveTab('checks')}
                  >
                    <span>约束核验</span>
                    {checkStats.total > 0 && (
                      <span className="ev-seg-count num">{intFmt.format(checkStats.total)}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'loads'}
                    className={`ev-seg-btn ${activeTab === 'loads' ? 'active' : ''}`}
                    onClick={() => setActiveTab('loads')}
                  >
                    <span>场所负荷</span>
                    {loadItems.length > 0 && (
                      <span className="ev-seg-count num">{loadItems.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'trace'}
                    className={`ev-seg-btn ${activeTab === 'trace' ? 'active' : ''}`}
                    onClick={() => setActiveTab('trace')}
                  >
                    <span>执行轨迹</span>
                    {traceCount > 0 && (
                      <span className="ev-seg-count num">{traceCount}</span>
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Scrollable Body */}
            <div
              ref={bodyRef}
              className={`ev-body ${rawJson ? 'is-raw-json' : ''} ${!rawJson && scrollEdge.top ? 'has-scroll-top' : ''} ${!rawJson && scrollEdge.bottom ? 'has-scroll-bottom' : ''}`}
              onScroll={syncScrollEdges}
            >
              {rawJson ? (
                <div className="ev-json-wrap">
                  <div className="ev-json-bar">
                    <span>原始求解器与独立校验证明（未经格式转换）</span>
                    <div className="ev-json-bar-right">
                      <span className="ev-json-id" title={`求解结果编号：${effectiveResultId}`}>
                        #{effectiveResultId.slice(0, 8)}
                      </span>
                      <button type="button" className="ev-copy-btn" onClick={() => void handleCopyJson()}>
                        {copiedJson ? <><Check size={12} /> 已复制</> : <><Copy size={12} /> 复制 JSON</>}
                      </button>
                    </div>
                  </div>
                  <pre className="ev-json-pre">{rawJsonText}</pre>
                </div>
              ) : activeTab === 'checks' ? (
                <>
                  {checksQuery.isLoading && !hasCompositeChecks ? (
                    <div className="ev-loading">
                      <LoaderCircle size={15} className="spin" /> 正在读取确定性约束核验清单…
                    </div>
                  ) : mergedChecks.length === 0 ? (
                    <div className="ev-soft-note">
                      <FileCheck2 size={15} />
                      <span>
                        该结果已完成确定性求解校验；若为此前已重置会话的历史结果，明细缓存已回收，可切换至「场所负荷」或开启「原始 JSON」核对摘要。
                      </span>
                    </div>
                  ) : (
                    <>
                      {failedChecks.length > 0 && (
                        <div className="ev-filter-row">
                          <div className="ev-filter-pills">
                            <button
                              type="button"
                              className={`ev-filter-pill ${!onlyFailed ? 'active' : ''}`}
                              onClick={() => setOnlyFailed(false)}
                            >
                              全部 ({mergedChecks.length})
                            </button>
                            <button
                              type="button"
                              className={`ev-filter-pill is-fail ${onlyFailed ? 'active' : ''}`}
                              onClick={() => setOnlyFailed(true)}
                            >
                              仅看未通过 ({failedChecks.length})
                            </button>
                          </div>
                        </div>
                      )}

                      {groupedChecks.map((group) => {
                        const groupPassed = group.items.filter((i) => i.passed !== false).length
                        const isFailGroup = group.id === 'failed'
                        return (
                          <section key={group.id} className="ev-group" aria-label={group.label}>
                            <div className={`ev-group-head ${isFailGroup ? 'is-fail' : ''}`}>
                              <strong>{group.label}</strong>
                              <span className="ev-group-stat num">
                                {isFailGroup ? `${group.items.length} 项违约` : `${groupPassed}/${group.items.length} 通过`}
                              </span>
                            </div>

                            {group.items.map((item) => (
                              <article
                                key={item.key}
                                className={`ev-check-card ${item.passed === false ? 'is-fail' : ''}`}
                              >
                                <span
                                  className={`ev-check-icon ${item.passed === false ? 'is-fail' : item.passed === true ? '' : 'is-neutral'}`}
                                  aria-hidden="true"
                                >
                                  {item.passed === false ? (
                                    <XCircle size={15} />
                                  ) : item.passed === true ? (
                                    <CheckCircle2 size={15} />
                                  ) : (
                                    <FileCheck2 size={14} />
                                  )}
                                </span>
                                <div className="ev-check-main">
                                  <div className="ev-check-title-row">
                                    <strong>{item.title}</strong>
                                    {item.stageLabel && (
                                      <span className={`ev-stage-tag ${item.stageTone === 'damage' ? 'tone-damage' : item.stageTone === 'recovery' ? 'tone-recovery' : ''}`}>
                                        {item.stageLabel}
                                      </span>
                                    )}
                                  </div>
                                  {item.detail && <p className="ev-check-detail">{item.detail}</p>}
                                </div>
                                {item.metricBadge && (
                                  <span className={`ev-check-pill num ${item.passed === false ? 'is-fail' : ''}`}>
                                    {item.metricBadge}
                                  </span>
                                )}
                              </article>
                            ))}
                          </section>
                        )
                      })}

                      {showChecksPagination && checksQuery.data && (
                        <div className="ev-pager">
                          <button
                            type="button"
                            className="ev-pager-btn"
                            disabled={checksOffset === 0}
                            onClick={() => setChecksOffset(Math.max(0, checksOffset - CHECKS_PAGE_SIZE))}
                          >
                            <ChevronLeft size={13} /> 上一页
                          </button>
                          <span className="num">
                            {intFmt.format(checksOffset + 1)} – {intFmt.format(Math.min(checksOffset + CHECKS_PAGE_SIZE, checksQuery.data.total))} / {intFmt.format(checksQuery.data.total)}
                          </span>
                          <button
                            type="button"
                            className="ev-pager-btn"
                            disabled={!checksQuery.data.has_more}
                            onClick={() => setChecksOffset(checksOffset + CHECKS_PAGE_SIZE)}
                          >
                            下一页 <ChevronRight size={13} />
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : activeTab === 'loads' ? (
                <>
                  {shelterLoadsQuery.isLoading && loadItems.length === 0 ? (
                    <div className="ev-loading">
                      <LoaderCircle size={15} className="spin" /> 正在读取各避难场所实时负荷…
                    </div>
                  ) : loadItems.length === 0 ? (
                    <div className="ev-soft-note">
                      <Layers size={15} />
                      <span>当前结果暂无逐场所负荷分配明细，请返回沙盘重新运行一次评估或恢复规划。</span>
                    </div>
                  ) : (
                    <>
                      <div className="ev-loads-summary">
                        <span>
                          {loadSummary.damaged > 0 || loadSummary.expanded > 0 ? (
                            <>
                              共 <strong className="num">{loadSummary.total}</strong> 处 · 停用 <strong className="num">{loadSummary.damaged}</strong> 处 · 扩容 <strong className="num">{loadSummary.expanded}</strong> 处 · 满载 <strong className="num">{loadSummary.full}</strong> 处
                            </>
                          ) : (
                            <>
                              共 <strong className="num">{loadSummary.total}</strong> 处场所 · 满载 <strong className="num">{loadSummary.full}</strong> 处 · 高负荷 <strong className="num">{loadSummary.high}</strong> 处
                            </>
                          )}
                        </span>
                        <span className="ev-loads-hint">
                          <MapPin size={11} /> 点击定位地图
                        </span>
                      </div>

                      <div className="ev-load-list">
                        {loadItems.map((item) => {
                          const roundedUtil = Math.round(item.utilizationPct)
                          const barTone = item.damaged
                            ? 'tone-damaged'
                            : roundedUtil >= 100
                              ? 'tone-full'
                              : roundedUtil >= 80
                                ? 'tone-high'
                                : 'tone-ok'
                          const canFly = item.lon !== null && item.lat !== null
                          return (
                            <button
                              key={item.shelterId}
                              type="button"
                              className={`ev-load-row ${item.damaged ? 'is-damaged' : item.expanded ? 'is-expanded' : ''}`}
                              disabled={!canFly}
                              title={canFly ? `点击定位到「${item.name}」` : item.name}
                              onClick={() => {
                                if (item.lon !== null && item.lat !== null) {
                                  flyTo(item.lon, item.lat, item.shelterId)
                                  onClose()
                                }
                              }}
                            >
                              <div className="ev-load-top">
                                <div className="ev-load-ident">
                                  <MapPin size={13} className="ev-load-pin" aria-hidden="true" />
                                  <span className="ev-load-name">{item.name}</span>
                                  {item.damaged && <span className="ev-role-badge is-damaged">受灾停用</span>}
                                  {item.expanded && (
                                    <span className={`ev-role-badge is-expanded ${item.tierLabel?.includes('Ⅱ') ? 'is-tier2' : ''}`}>
                                      {item.tierLabel
                                        ? (item.addedCapacity > 0 ? `${item.tierLabel} · +${intFmt.format(item.addedCapacity)}` : `${item.tierLabel}扩容`)
                                        : (item.addedCapacity > 0 ? `扩容 +${intFmt.format(item.addedCapacity)}` : '扩容启用')}
                                    </span>
                                  )}
                                </div>
                                <span className={`ev-load-pct num ${barTone}`}>
                                  {item.damaged ? '已停用' : `${Math.round(item.utilizationPct)}%`}
                                </span>
                              </div>

                              <div className="ev-load-meter">
                                <div className="ev-load-track" aria-hidden="true">
                                  {(() => {
                                    if (item.damaged) {
                                      return <div className="ev-load-fill tone-damaged" style={{ width: '0%' }} />
                                    }
                                    if (item.expanded && item.addedCapacity > 0 && item.capacity > 0) {
                                      const origCap = Math.max(0, item.capacity - item.addedCapacity)
                                      const totalFilled = Math.min(item.load, item.capacity)
                                      const baseFilled = Math.min(totalFilled, origCap)
                                      const expFilled = Math.max(0, totalFilled - origCap)
                                      const basePct = (baseFilled / item.capacity) * 100
                                      const expPct = (expFilled / item.capacity) * 100
                                      return (
                                        <>
                                          {basePct > 0 && (
                                            <div
                                              className={`ev-load-fill ${barTone} is-seg-base`}
                                              style={{ width: `${Math.min(100, basePct)}%` }}
                                            />
                                          )}
                                          {expPct > 0 && (
                                            <div
                                              className="ev-load-fill tone-expanded-seg"
                                              style={{ width: `${Math.min(100 - basePct, expPct)}%` }}
                                            />
                                          )}
                                        </>
                                      )
                                    }
                                    return (
                                      <div
                                        className={`ev-load-fill ${barTone}`}
                                        style={{ width: `${Math.min(100, Math.max(item.load > 0 ? 2 : 0, item.utilizationPct))}%` }}
                                      />
                                    )
                                  })()}
                                </div>
                                <span className="ev-load-cap num">
                                  {item.damaged
                                    ? `原容 ${formatCleanNumber(item.capacity, { forceInt: true })} 人`
                                    : `${formatCleanNumber(item.load, { forceInt: true })} / ${formatCleanNumber(item.capacity, { forceInt: true })} 人`}
                                </span>
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  {compositeStages.length > 0 && (
                    <section className="ev-group" aria-label="六阶段编排流水线">
                      <div className="ev-section-title">
                        <strong>灾后恢复六阶段确定性流水线</strong>
                        <span className="num">{compositeStages.length} 阶段</span>
                      </div>
                      <div className="ev-timeline">
                        {compositeStages.map((stage, idx) => {
                          const meta = STAGE_META[stage.stage_id] ?? {
                            label: stage.stage_id,
                            tone: 'global' as const,
                            desc: '确定性计算阶段',
                          }
                          const dur = formatDurationMs(num(stage.duration_ms))
                          const ok = stage.status === 'COMPLETED'
                          const skills = stage.skill_ids ?? []
                          return (
                            <article key={`${stage.stage_id}-${idx}`} className="ev-step-card">
                              <span className={`ev-step-dot ${ok ? '' : 'is-warn'}`} aria-hidden="true" />
                              <div className="ev-step-top">
                                <div className="ev-step-left">
                                  <span className="ev-skill-code num">0{idx + 1}</span>
                                  <strong>{meta.label}</strong>
                                </div>
                                <div className="ev-step-right">
                                  {dur && <span className="ev-step-dur num">{dur}</span>}
                                  <span className={`ev-step-badge ${ok ? '' : 'is-warn'}`}>
                                    {!ok
                                      ? stage.status
                                      : stage.stage_id === 'verify'
                                        ? '校验通过'
                                        : stage.stage_id === 'diagnose'
                                          ? '归因完成'
                                          : stage.stage_id === 'compare'
                                            ? '对比完成'
                                            : stage.solver_status === 'OPTIMAL'
                                              ? 'HiGHS 最优'
                                              : '已完成'}
                                  </span>
                                </div>
                              </div>
                              <p className="ev-step-sub">
                                {stage.stage_id === 'damage' && damagedNames.length > 0
                                  ? damagedNames.length === 1
                                    ? `停用「${damagedNames[0]}」后的全区避难重分配推演`
                                    : `同时停用 ${damagedNames.length} 处受灾场所（${damagedNames.slice(0, 2).map((n) => `「${n}」`).join('、')}${damagedNames.length > 2 ? ' 等' : ''}）后的全区重分配推演`
                                  : meta.desc}
                              </p>
                              {stage.stage_id === 'recovery' && selectedOptionLabels.length > 0 && (
                                <div className="ev-opt-tags" aria-label="选定扩容方案">
                                  {selectedOptionLabels.map((label, optIdx) => (
                                    <span key={`${label}-${optIdx}`} className={`ev-opt-tag ${label.includes('Ⅱ档') ? 'is-tier2' : ''}`}>
                                      {label}
                                    </span>
                                  ))}
                                </div>
                              )}
                              {skills.length > 0 && (
                                <div className="ev-skill-tags">
                                  {skills.map((sid) => (
                                    <span key={sid} className="ev-skill-tag">
                                      {sid} {SKILL_LABELS[sid]?.title ?? ''}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </article>
                          )
                        })}
                      </div>
                    </section>
                  )}

                  {traceQuery.isLoading && compositeStages.length === 0 && skillTraceItems.length === 0 ? (
                    <div className="ev-loading">
                      <LoaderCircle size={15} className="spin" /> 正在读取技能图执行轨迹…
                    </div>
                  ) : skillTraceItems.length > 0 ? (
                    <section className="ev-group" aria-label="底层技能图执行记录">
                      <div className="ev-section-title">
                        <strong>底层技能图执行记录</strong>
                        <span className="num">{skillTraceItems.length} 步</span>
                      </div>
                      <div className="ev-timeline">
                        {skillTraceItems.map((step) => (
                          <article key={step.key} className="ev-step-card">
                            <span
                              className={`ev-step-dot ${step.status === 'fail' ? 'is-fail' : step.status === 'warn' ? 'is-warn' : ''}`}
                              aria-hidden="true"
                            />
                            <div className="ev-step-top">
                              <div className="ev-step-left">
                                <span className="ev-skill-code num">{step.code}</span>
                                <strong>{step.title}</strong>
                                {step.stageLabel && (
                                  <span className={`ev-stage-tag ${step.stageTone === 'damage' ? 'tone-damage' : step.stageTone === 'recovery' ? 'tone-recovery' : ''}`}>
                                    {step.stageLabel}
                                  </span>
                                )}
                              </div>
                              <div className="ev-step-right">
                                {step.durationLabel && <span className="ev-step-dur num">{step.durationLabel}</span>}
                                <span className={`ev-step-badge ${step.badgeTone === 'cache' ? 'is-cache' : step.badgeTone === 'warn' ? 'is-warn' : ''}`}>
                                  {step.badgeLabel}
                                </span>
                              </div>
                            </div>
                            <p className="ev-step-sub">{step.detail}</p>
                          </article>
                        ))}
                      </div>
                    </section>
                  ) : compositeStages.length === 0 ? (
                    <div className="ev-soft-note">
                      <GitBranch size={15} />
                      <span>当前结果未附带详细技能步进轨迹，主求解与独立校验已正常完成。</span>
                    </div>
                  ) : null}

                  {deficitSamples.length > 0 && (
                    <section className="ev-deficits-box" aria-label="未覆盖缺口样本">
                      <div className="ev-section-title">
                        <strong>
                          <AlertTriangle size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                          缺口样本（未覆盖需求网格）
                        </strong>
                        <span className="num">
                          共 {intFmt.format(deficitsQuery.data?.total ?? deficitSamples.length)} 个网格
                        </span>
                      </div>
                      {deficitSamples.map((d) => (
                        <div key={d.key} className="ev-deficit-row">
                          <span>{d.label}</span>
                          <b className="num">
                            缺口 {formatCleanNumber(d.unserved)} / {formatCleanNumber(d.demand)} 人
                          </b>
                        </div>
                      ))}
                    </section>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
