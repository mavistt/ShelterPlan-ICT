import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactECharts from 'echarts-for-react'
import { ArrowLeft, ArrowUpRight, Box, Clock, ShieldCheck, Undo2 } from 'lucide-react'
import { api } from '../api/client'
import type {
  GreenfieldSummary,
  ProposedShelterSite,
  RegionMetadata,
  ResultLayer,
  ShelterRecord,
  TurnEnvelope,
} from '../api/types'
import {
  DEFAULT_DEMAND_RATIO,
  DEFAULT_WALK_MIN,
  turnStage,
  useWorkspace,
  type CandidatePolicy,
  type PlanningStage,
  type RecoveryCandidate,
} from '../state/workspace'
import {
  formatConditions,
  intFmt,
  isRecoveryTurn,
  num,
  parseOptionTier,
  parseOptionTierNum,
  parsePromptConditions,
  stripOptionPrefix,
} from '../utils/plan'
import {
  DiagnosticVisualDashboard,
  ExpansionLeapChart,
  GreenfieldPlanDashboard,
  RegionalBaselineDashboard,
  ShelterSystemStructureChart,
  StrategyMechanismChart,
  type ExpansionLeapItem,
  type StrategyOptionCost,
} from './ResultsCharts'

export type ResultsPageProps = {
  region?: RegionMetadata
  shelters: ShelterRecord[]
  layers?: ResultLayer[]
  onOpenEvidence: (resultId: string | null) => void
  onQuickStartRecovery?: () => void
}

const NUM_FONT = "'Bahnschrift', 'DIN Alternate', 'SF Pro Display', 'Segoe UI', sans-serif"
const UI_FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'HarmonyOS Sans SC', 'Microsoft YaHei UI', sans-serif"
const INK = '#111827'
const INK_2 = '#334155'
const INK_3 = '#5A6474'
const PINE = '#0E7A65'
const PINE_DEEP = '#0A5E4D'
const VERMILION = '#D9472B'
const SLATE_BAR = '#64748B'
const HAIRLINE = 'rgba(15, 23, 42, 0.16)'

const ratioFmt = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

function compactShelterLabel(name: string, maxLen = 6): string {
  const trimmed = name
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/^石岐街道|^石岐区|^东区街道|^东区|^小榄镇/, '')
    .replace(/室内应急避护场所$|应急避难场所$|应急避护场所$|避护中心$/, '')
    .replace(/华侨中学初中部/, '华侨初中')
    .replace(/华侨中学高中部/, '华侨高中')
    .replace(/孙中山纪念堂前广场/, '纪念堂广场')
    .replace(/^石岐实验小学$/, '石岐实验')
    .replace(/^石岐(第一城小学|张溪郑二小学|厚兴郑伟权学校|中心小学)/, '$1')
    .trim()
  const base = trimmed || name
  return base.length > maxLen ? `${base.slice(0, maxLen - 1)}…` : base
}

function compactDamageHeroName(name: string): string {
  const cleaned = name
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/室内应急避护场所$|应急避难场所$|应急避护场所$|避护中心$/, '')
    .trim()
  const base = cleaned || name
  return base.length > 10 ? compactShelterLabel(name, 8) : base
}

let cachedGlPromise: Promise<boolean> | null = null

function canUseWebGL(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
    return Boolean(gl)
  } catch {
    return false
  }
}

function ensureEChartsGL(): Promise<boolean> {
  if (!canUseWebGL()) return Promise.resolve(false)
  if (!cachedGlPromise) {
    // @ts-expect-error echarts-gl ships ESM JS modules without bundled .d.ts files
    cachedGlPromise = import('echarts-gl')
      .then(() => true)
      .catch(() => false)
  }
  return cachedGlPromise
}

function useCountUp(target: number, duration = 620): number {
  const [value, setValue] = useState(0)
  useEffect(() => {
    if (
      typeof window === 'undefined'
      || !window.requestAnimationFrame
      || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    ) {
      setValue(target)
      return
    }
    let frame = 0
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration)
      const eased = 1 - Math.pow(1 - t, 3)
      setValue(target * eased)
      if (t < 1) frame = window.requestAnimationFrame(tick)
    }
    frame = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(frame)
  }, [target, duration])
  return value
}

function AnimatedGain({ gain }: { gain: number }) {
  const animatedGain = useCountUp(gain)
  return (
    <span className={`rp-headline-gain num ${gain <= 0 ? 'is-zero' : ''}`}>
      +{intFmt.format(Math.round(animatedGain))}
    </span>
  )
}

type BackendSelectedOption = {
  option_id: string
  shelter_id: string
  delta_capacity_persons: number
  cost_units: number
  combination_policy?: CandidatePolicy
  exclusive_group?: string | null
}

function normalizePolicy(raw: unknown): CandidatePolicy | undefined {
  if (raw === 'standalone' || raw === 'stackable' || raw === 'exclusive_group') return raw
  return undefined
}

function parseBackendSelectedOptions(raw: unknown): BackendSelectedOption[] {
  if (!Array.isArray(raw)) return []
  const out: BackendSelectedOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const optionId = typeof rec.option_id === 'string' ? rec.option_id : ''
    const shelterId = typeof rec.shelter_id === 'string'
      ? rec.shelter_id
      : optionId ? stripOptionPrefix(optionId) : ''
    const deltaCap = num(rec.delta_capacity_persons) ?? num(rec.capacity_persons) ?? num(rec.capacity)
    const costUnits = num(rec.cost_units) ?? num(rec.cost)
    if (!optionId || !shelterId || deltaCap === null || costUnits === null) continue
    out.push({
      option_id: optionId,
      shelter_id: shelterId,
      delta_capacity_persons: deltaCap,
      cost_units: costUnits,
      combination_policy: normalizePolicy(rec.combination_policy),
      exclusive_group: typeof rec.exclusive_group === 'string' ? rec.exclusive_group : null,
    })
  }
  return out
}

function parsePromptRecoveryDetails(text?: string | null): {
  damagedIds: string[]
  candidates: RecoveryCandidate[]
} {
  if (!text) return { damagedIds: [], candidates: [] }
  const damagedIds: string[] = []
  const dmgMatch = text.match(/停用场所\s*([^。；;\n]+)/)
  if (dmgMatch) {
    const tokens = dmgMatch[1].match(/[a-zA-Z]+_[a-zA-Z0-9]+/g)
    if (tokens) {
      for (const token of tokens) {
        if (!damagedIds.includes(token)) damagedIds.push(token)
      }
    }
  }
  const candidates: RecoveryCandidate[] = []
  // Supports both Round 5 multi-tier syntax (`方案 RECOVERY_zs_xxx_T1：zs_xxx（Ⅰ档）扩容680人，成本为3，不可叠加`)
  // and legacy single-tier syntax (`zs_xxx 扩容450人，成本为3`)
  const candPattern = /(?:(?:方案|项目)\s+([a-zA-Z0-9_-]+)\s*[：:]\s*)?([a-zA-Z]+_[a-zA-Z0-9]+)(?:\s*[（(]\s*(Ⅰ档|Ⅱ档|I档|II档|T[12])[^）)]*[）)])?\s*扩容\s*(\d+(?:\.\d+)?)\s*人[，,]?\s*成本为\s*(\d+(?:\.\d+)?)(?:[，,]\s*(不可叠加|可叠加|互斥组\s*[a-zA-Z0-9_-]+))?/g
  let m: RegExpExecArray | null
  while ((m = candPattern.exec(text)) !== null) {
    const optionId = m[1] || undefined
    const shelterId = m[2]
    const tierToken = m[3] || ''
    const cap = Number(m[4])
    const cost = Number(m[5])
    const policyToken = m[6] || ''
    if (!Number.isFinite(cap) || !Number.isFinite(cost)) continue
    let tier: 1 | 2 | undefined = optionId ? parseOptionTierNum(optionId) ?? undefined : undefined
    if (!tier && /Ⅰ|I(?!I)|T1/i.test(tierToken)) tier = 1
    else if (!tier && /Ⅱ|II|T2/i.test(tierToken)) tier = 2
    const tierLabel = tier === 1 ? 'Ⅰ档' : tier === 2 ? 'Ⅱ档' : optionId ? parseOptionTier(optionId) ?? undefined : undefined
    let policy: CandidatePolicy | undefined
    let exclusiveGroup: string | undefined
    if (policyToken.includes('可叠加')) policy = 'stackable'
    else if (policyToken.includes('不可叠加')) policy = 'standalone'
    else if (policyToken.includes('互斥组')) {
      policy = 'exclusive_group'
      const gm = policyToken.match(/互斥组\s*([a-zA-Z0-9_-]+)/)
      if (gm) exclusiveGroup = gm[1]
    }
    candidates.push({
      optionId,
      shelterId,
      capacity: Math.round(cap),
      cost,
      tier,
      tierLabel,
      policy,
      exclusiveGroup,
    })
  }
  return { damagedIds, candidates }
}

type ShelterShiftItem = {
  id: string
  fullName: string
  shortName: string
  damagedLoad: number
  recoveredLoad: number
}

function extractShelterShifts(
  layers: ResultLayer[] | undefined,
  shelterById: Map<string, ShelterRecord>,
  selectedShelterIds: string[],
): ShelterShiftItem[] {
  if (!layers?.length) return []
  const damagedRows = layers.find((l) => l.layer_id === 'shelter_utilization_damaged')?.rows ?? []
  const recoveredRows = layers.find((l) => l.layer_id === 'shelter_utilization_recovered')?.rows ?? []
  if (!damagedRows.length || !recoveredRows.length) return []

  const dmgMap = new Map(damagedRows.map((r) => [r.shelter_id, r]))
  const recMap = new Map(recoveredRows.map((r) => [r.shelter_id, r]))
  const selectedOrder = new Map(selectedShelterIds.map((id, idx) => [id, idx]))
  const ids = new Set<string>([...selectedShelterIds, ...dmgMap.keys(), ...recMap.keys()])

  const items: Array<ShelterShiftItem & { absDelta: number; selRank: number }> = []
  for (const id of ids) {
    const dmg = num(dmgMap.get(id)?.load_persons) ?? 0
    const rec = num(recMap.get(id)?.load_persons) ?? 0
    const absDelta = Math.abs(rec - dmg)
    if (absDelta < 1 && !selectedOrder.has(id)) continue
    const fullName = shelterById.get(id)?.name ?? id
    items.push({
      id,
      fullName,
      shortName: compactShelterLabel(fullName),
      damagedLoad: Math.round(dmg),
      recoveredLoad: Math.round(rec),
      absDelta,
      selRank: selectedOrder.get(id) ?? 99,
    })
  }

  const top = items
    .sort((a, b) => (a.selRank - b.selRank) || (b.absDelta - a.absDelta))
    .slice(0, 5)
  const labelLimit = top.length >= 4 ? 5 : 6
  return top.map(({ id, fullName, damagedLoad, recoveredLoad }) => ({
    id,
    fullName,
    shortName: compactShelterLabel(fullName, labelLimit),
    damagedLoad,
    recoveredLoad,
  }))
}

function build3DBarOption(
  shifts: ShelterShiftItem[],
  stages: [number, number, number],
) {
  if (shifts.length > 0) {
    const n = shifts.length
    const isDense = n >= 4
    const isMedium = n === 3
    const xNames = shifts.map((s) => s.shortName)
    const yStages = ['受灾后', '恢复后']
    const data: Array<{
      value: [number, number, number]
      fullName: string
      stageName: string
      itemStyle: { color: string; opacity: number }
      label?: Record<string, unknown>
    }> = []

    shifts.forEach((s, xi) => {
      data.push({
        value: [xi, 0, s.damagedLoad],
        fullName: s.fullName,
        stageName: '受灾后',
        itemStyle: { color: SLATE_BAR, opacity: 0.96 },
        label: {
          show: true,
          distance: isDense ? 3 : 5,
          formatter: () => `${intFmt.format(s.damagedLoad)}`,
          textStyle: {
            color: '#0F172A',
            fontSize: isDense ? 10 : 11,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            backgroundColor: 'rgba(255,255,255,0.90)',
            borderRadius: 4,
            padding: isDense ? [1, 4] : [2, 5],
          },
        },
      })
      data.push({
        value: [xi, 1, s.recoveredLoad],
        fullName: s.fullName,
        stageName: '恢复后',
        itemStyle: { color: s.recoveredLoad >= s.damagedLoad ? PINE : VERMILION, opacity: 0.98 },
        label: {
          show: true,
          distance: isDense ? 4 : 5,
          formatter: () => (isDense ? `${intFmt.format(s.recoveredLoad)}` : `${intFmt.format(s.recoveredLoad)}人`),
          textStyle: {
            color: PINE_DEEP,
            fontSize: isDense ? 10.5 : isMedium ? 11.5 : 12,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            backgroundColor: 'rgba(255,255,255,0.94)',
            borderRadius: 4,
            padding: isDense ? [2, 4] : [2, 6],
          },
        },
      })
    })

    return {
      tooltip: {
        backgroundColor: 'rgba(255, 255, 255, 0.96)',
        borderColor: HAIRLINE,
        borderWidth: 1,
        extraCssText: 'box-shadow:0 8px 24px rgba(15,23,42,0.12);border-radius:10px;',
        textStyle: { color: INK, fontSize: 12, fontFamily: UI_FONT },
        formatter: (p: { data: { fullName: string; stageName: string; value: [number, number, number] } }) => {
          const d = p.data
          return d ? `<strong>${d.fullName}</strong><br/>${d.stageName}安置：<b>${intFmt.format(d.value[2])}</b> 人` : ''
        },
      },
      xAxis3D: {
        type: 'category',
        name: '',
        data: xNames,
        axisLine: { show: true, lineStyle: { color: 'rgba(15, 23, 42, 0.24)', width: 1.3 } },
        axisTick: { show: false },
        axisLabel: {
          show: true,
          margin: isDense ? 22 : 13,
          interval: 0,
          textStyle: { color: INK_2, fontSize: isDense ? 10.5 : 11.5, fontWeight: 600, fontFamily: UI_FONT },
        },
        splitLine: { lineStyle: { color: 'rgba(15, 23, 42, 0.08)' } },
      },
      yAxis3D: {
        type: 'category',
        name: '',
        data: yStages,
        axisLine: { show: true, lineStyle: { color: 'rgba(15, 23, 42, 0.24)', width: 1.3 } },
        axisTick: { show: false },
        axisLabel: {
          show: true,
          margin: 10,
          interval: 0,
          textStyle: { color: INK_2, fontSize: isDense ? 10.5 : 11.5, fontWeight: 600, fontFamily: UI_FONT },
        },
        splitLine: { lineStyle: { color: 'rgba(15, 23, 42, 0.08)' } },
      },
      zAxis3D: {
        type: 'value',
        name: '',
        min: 0,
        splitNumber: 3,
        axisLine: { show: true, lineStyle: { color: 'rgba(15, 23, 42, 0.18)', width: 1.1 } },
        axisTick: { show: false },
        axisLabel: {
          show: true,
          margin: 8,
          formatter: (v: number) => intFmt.format(v),
          textStyle: { color: INK_3, fontSize: 10.5, fontFamily: NUM_FONT },
        },
        splitLine: { lineStyle: { color: 'rgba(15, 23, 42, 0.08)' } },
      },
      grid3D: {
        boxWidth: isDense ? 144 : isMedium ? 132 : 114,
        boxDepth: isDense ? 54 : 58,
        boxHeight: isDense ? 66 : 70,
        top: -26,
        bottom: 18,
        left: 0,
        right: 0,
        environment: 'none',
        axisPointer: { show: false },
        splitArea: {
          show: true,
          areaStyle: { color: ['rgba(241, 245, 249, 0.74)', 'rgba(255, 255, 255, 0.44)'] },
        },
        light: {
          main: { color: '#FFFFFF', intensity: 1.08, shadow: true, shadowQuality: 'high', alpha: 38, beta: 40 },
          ambient: { color: '#F8FAFC', intensity: 0.48 },
        },
        viewControl: {
          projection: 'perspective',
          alpha: isDense ? 25 : 22,
          beta: isDense ? 28 : isMedium ? 27 : 30,
          distance: isDense ? 188 : isMedium ? 164 : 158,
          center: [0, isDense ? -3 : -2, 0],
          minAlpha: 8,
          maxAlpha: 52,
          damping: 0.86,
          rotateSensitivity: 1.2,
          zoomSensitivity: 0,
          panSensitivity: 0,
        },
      },
      series: [{
        type: 'bar3D',
        shading: 'lambert',
        barSize: isDense ? 14 : isMedium ? 18 : 23,
        bevelSize: isDense ? 0.14 : 0.18,
        bevelSmoothness: 2,
        data,
      }],
    }
  }

  // Fallback 3D dataset when layer rows are empty: 3-stage system totals
  const stageLabels = ['灾前', '受灾后', '恢复后']
  const stageColors = ['#475569', VERMILION, PINE]
  return {
    tooltip: {
      backgroundColor: 'rgba(255, 255, 255, 0.96)',
      borderColor: HAIRLINE,
      borderWidth: 1,
      extraCssText: 'box-shadow:0 8px 24px rgba(15,23,42,0.12);border-radius:10px;',
      textStyle: { color: INK, fontSize: 12, fontFamily: UI_FONT },
      formatter: (p: { data: { stageName: string; value: [number, number, number] } }) => {
        const d = p.data
        return d ? `${d.stageName}安置：<b>${intFmt.format(d.value[2])}</b> 人` : ''
      },
    },
    xAxis3D: {
      type: 'category',
      name: '',
      data: stageLabels,
      axisLine: { show: true, lineStyle: { color: 'rgba(15, 23, 42, 0.24)', width: 1.3 } },
      axisTick: { show: false },
      axisLabel: {
        show: true,
        margin: 12,
        interval: 0,
        textStyle: { color: INK_2, fontSize: 11.5, fontWeight: 600, fontFamily: UI_FONT },
      },
      splitLine: { lineStyle: { color: 'rgba(15, 23, 42, 0.08)' } },
    },
    yAxis3D: {
      type: 'category',
      name: '',
      data: ['安置人数'],
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { show: false },
      splitLine: { show: false },
    },
    zAxis3D: {
      type: 'value',
      name: '',
      min: 0,
      splitNumber: 3,
      axisLine: { show: true, lineStyle: { color: 'rgba(15, 23, 42, 0.18)', width: 1.1 } },
      axisTick: { show: false },
      axisLabel: {
        show: true,
        margin: 8,
        formatter: (v: number) => intFmt.format(v),
        textStyle: { color: INK_3, fontSize: 10.5, fontFamily: NUM_FONT },
      },
      splitLine: { lineStyle: { color: 'rgba(15, 23, 42, 0.08)' } },
    },
    grid3D: {
      boxWidth: 124,
      boxDepth: 48,
      boxHeight: 74,
      top: -22,
      bottom: 4,
      environment: 'none',
      axisPointer: { show: false },
      splitArea: {
        show: true,
        areaStyle: { color: ['rgba(241, 245, 249, 0.74)', 'rgba(255, 255, 255, 0.44)'] },
      },
      light: {
        main: { color: '#FFFFFF', intensity: 1.08, shadow: true, shadowQuality: 'high', alpha: 36, beta: 36 },
        ambient: { color: '#F8FAFC', intensity: 0.48 },
      },
      viewControl: {
        projection: 'perspective',
        alpha: 20,
        beta: 26,
        distance: 134,
        zoomSensitivity: 0,
        panSensitivity: 0,
      },
    },
    series: [{
      type: 'bar3D',
      shading: 'lambert',
      barSize: 22,
      bevelSize: 0.18,
      bevelSmoothness: 2,
      data: stages.map((val, idx) => ({
        value: [idx, 0, Math.round(val)],
        stageName: stageLabels[idx],
        itemStyle: { color: stageColors[idx], opacity: 0.95 },
        label: {
          show: true,
          distance: 3,
          formatter: () => intFmt.format(Math.round(val)),
          textStyle: {
            color: INK,
            fontSize: 11.5,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            backgroundColor: 'rgba(255,255,255,0.90)',
            borderRadius: 4,
            padding: [2, 5],
          },
        },
      })),
    }],
  }
}

function build25DFallbackOption(
  shifts: ShelterShiftItem[],
  stages: [number, number, number],
) {
  if (shifts.length > 0) {
    const barW = shifts.length >= 4 ? 13 : 18
    return {
      animationDuration: 360,
      grid: { left: 8, right: 12, top: 24, bottom: 6, containLabel: true },
      xAxis: {
        type: 'category',
        data: shifts.map((s) => s.shortName),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisLabel: { color: INK_2, fontSize: 11, fontWeight: 600, fontFamily: UI_FONT },
      },
      yAxis: {
        type: 'value',
        min: 0,
        splitNumber: 3,
        splitLine: { lineStyle: { color: 'rgba(15, 23, 42, 0.07)', type: 'dashed' } },
        axisLabel: { color: INK_3, fontSize: 10.5, fontFamily: NUM_FONT, formatter: (v: number) => intFmt.format(v) },
      },
      series: [
        {
          name: '受灾后',
          type: 'bar',
          barWidth: barW,
          data: shifts.map((s) => s.damagedLoad),
          itemStyle: {
            color: SLATE_BAR,
            borderRadius: [5, 5, 0, 0],
            shadowColor: 'rgba(15, 23, 42, 0.12)',
            shadowBlur: 8,
            shadowOffsetY: 3,
          },
        },
        {
          name: '恢复后',
          type: 'bar',
          barWidth: barW,
          data: shifts.map((s) => s.recoveredLoad),
          itemStyle: {
            color: PINE,
            borderRadius: [5, 5, 0, 0],
            shadowColor: 'rgba(14, 122, 101, 0.22)',
            shadowBlur: 10,
            shadowOffsetY: 4,
          },
          label: {
            show: true,
            position: 'top',
            color: INK,
            fontSize: 11,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            formatter: (p: { value: number }) => intFmt.format(p.value),
          },
        },
      ],
    }
  }

  const colors = ['#475569', VERMILION, PINE]
  return {
    animationDuration: 360,
    grid: { left: 8, right: 12, top: 24, bottom: 6, containLabel: true },
    xAxis: {
      type: 'category',
      data: ['灾前', '受灾后', '恢复后'],
      axisTick: { show: false },
      axisLine: { lineStyle: { color: HAIRLINE } },
      axisLabel: { color: INK_2, fontSize: 12, fontWeight: 600, fontFamily: UI_FONT },
    },
    yAxis: {
      type: 'value',
      min: 0,
      splitNumber: 3,
      splitLine: { lineStyle: { color: 'rgba(15, 23, 42, 0.07)', type: 'dashed' } },
      axisLabel: { color: INK_3, fontSize: 10.5, fontFamily: NUM_FONT, formatter: (v: number) => intFmt.format(v) },
    },
    series: [{
      type: 'bar',
      barWidth: 28,
      data: stages.map((v, i) => ({
        value: Math.round(v),
        itemStyle: {
          color: colors[i],
          borderRadius: [6, 6, 0, 0],
          shadowColor: 'rgba(15, 23, 42, 0.14)',
          shadowBlur: 10,
          shadowOffsetY: 4,
        },
      })),
      label: {
        show: true,
        position: 'top',
        color: INK,
        fontSize: 11.5,
        fontWeight: 700,
        fontFamily: NUM_FONT,
        formatter: (p: { value: number }) => intFmt.format(p.value),
      },
    }],
  }
}

function ThreeDPrismCard({
  shifts,
  stages,
}: {
  shifts: ShelterShiftItem[]
  stages: [number, number, number]
}) {
  const [glReady, setGlReady] = useState<boolean | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const chartInstRef = useRef<{ resize: () => void; getZr?: () => { refresh?: () => void } } | null>(null)

  useEffect(() => {
    let active = true
    void ensureEChartsGL().then((ok) => {
      if (active) setGlReady(ok)
    })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (glReady === null) return
    const flush = () => {
      try {
        chartInstRef.current?.resize()
        chartInstRef.current?.getZr?.()?.refresh?.()
      } catch {
        // ignore disposed chart during unmount
      }
    }
    const raf = window.requestAnimationFrame(flush)
    const t1 = window.setTimeout(flush, 120)
    const t2 = window.setTimeout(flush, 360)
    const el = stageRef.current
    const ro = typeof ResizeObserver !== 'undefined' && el
      ? new ResizeObserver(() => flush())
      : null
    if (ro && el) ro.observe(el)
    return () => {
      window.cancelAnimationFrame(raf)
      window.clearTimeout(t1)
      window.clearTimeout(t2)
      ro?.disconnect()
    }
  }, [glReady, shifts, stages])

  const option = useMemo(
    () => (glReady ? build3DBarOption(shifts, stages) : build25DFallbackOption(shifts, stages)),
    [glReady, shifts, stages],
  )

  const netShiftGain = useMemo(
    () => shifts.reduce((sum, s) => sum + (s.recoveredLoad - s.damagedLoad), 0),
    [shifts],
  )

  return (
    <section className="rp-card rp-3d-card" aria-label="三维安置负荷柱状图">
      <div className="rp-3d-head">
        <div>
          <h3>{shifts.length > 0 ? '扩容场所负荷立体对比' : '三阶段安置能力立体视图'}</h3>
          <p>{shifts.length > 0 ? '受灾后 vs 恢复后实际分配人数（从 0 起算）' : '灾前 · 受灾后 · 恢复后安置规模（从 0 起算）'}</p>
        </div>
        <div className="rp-3d-badges">
          {shifts.length > 0 && netShiftGain > 0 && (
            <span className="rp-pill tone-pine num">净增 +{intFmt.format(netShiftGain)} 人</span>
          )}
          <span className="rp-pill tone-blue">
            <Box size={12} />
            {glReady ? '3D · 可旋转' : '立体视图'}
          </span>
        </div>
      </div>

      <div ref={stageRef} className="rp-3d-stage" data-chart-mode={glReady ? 'webgl-3d' : '2.5d-fallback'}>
        {glReady !== null && (
          <ReactECharts
            key={glReady ? 'gl-3d' : 'fallback-25d'}
            option={option}
            style={{ width: '100%', height: '100%', minHeight: 204 }}
            notMerge
            onChartReady={(instance) => {
              chartInstRef.current = instance
              window.requestAnimationFrame(() => {
                try {
                  instance.resize()
                  instance.getZr?.()?.refresh?.()
                } catch {
                  // noop
                }
              })
            }}
          />
        )}
      </div>

      <div className="rp-3d-legend">
        <div className="rp-3d-swatches">
          {shifts.length > 0 ? (
            <>
              <span><i className="slate" />受灾后负荷</span>
              <span><i className="pine" />恢复后负荷</span>
            </>
          ) : (
            <>
              <span><i className="slate" />灾前基准</span>
              <span><i className="vermilion" />受灾后</span>
              <span><i className="pine" />恢复后</span>
            </>
          )}
        </div>
        <span>零基线比例高度</span>
      </div>
    </section>
  )
}

function RadialProgressRing({ percent }: { percent: number }) {
  const clamped = Math.min(100, Math.max(0, percent))
  const r = 17
  const c = 2 * Math.PI * r
  const dashOffset = c * (1 - clamped / 100)
  return (
    <svg className="rp-radial-svg" width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">
      <circle cx="22" cy="22" r={r} className="rp-radial-track" />
      <circle
        cx="22"
        cy="22"
        r={r}
        className="rp-radial-arc"
        strokeDasharray={c}
        strokeDashoffset={dashOffset}
      />
    </svg>
  )
}

function RecoveryResults({
  turn,
  shelters,
  layers,
  conditionsLabel,
  onOpenEvidence,
  headerExtra,
  compactPillsLevel = 0,
  onRollbackStage,
}: {
  turn: TurnEnvelope
  shelters: ShelterRecord[]
  layers?: ResultLayer[]
  conditionsLabel: string
  onOpenEvidence: ResultsPageProps['onOpenEvidence']
  headerExtra?: ReactNode
  compactPillsLevel?: 0 | 1 | 2
  onRollbackStage?: () => void
}) {
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)
  const flyTo = useWorkspace((s) => s.flyTo)

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])
  const comp = turn.composite?.comparison ?? {}
  const compRec = comp as Record<string, unknown>
  const recoveredRec = (comp.recovered ?? {}) as Record<string, unknown>

  const baseline = num(comp.baseline?.served_demand) ?? 0
  const damaged = num(comp.damaged?.served_demand) ?? 0
  const recovered = num(comp.recovered?.optimized_served_demand) ?? 0
  const total = num(comp.recovered?.total_demand) ?? num(comp.baseline?.total_demand)
  const gain = recovered - damaged
  const loss = baseline - damaged

  const checks = turn.composite?.constraint_checks ?? []
  const passed = checks.filter((c) => c.passed).length
  const allChecksPassed = checks.length === 0 || passed === checks.length
  const runMs = num(turn.timings?.run_ms)

  const greedy = comp.greedy_comparison ?? turn.greedy_comparison
  const greedyServed = num(greedy?.greedy_served_demand) ?? num(greedy?.served_demand)
  const mipServed = num(greedy?.mip_served_demand) ?? (greedy ? recovered : null)
  const showGreedy = greedy?.status !== 'unavailable' && greedyServed !== null && mipServed !== null
  const recoveryRatio = num(comp.recovery_ratio?.value)

  const mipWalkMin = num(recoveredRec.optimized_weighted_walk_time_min) ?? num(recoveredRec.weighted_walk_time_min)
  const greedyWalkMin = num(greedy?.weighted_walk_time_min)

  const promptParsed = useMemo(() => parsePromptRecoveryDetails(turn.user_text), [turn.user_text])

  const effectiveCandidates = useMemo<RecoveryCandidate[]>(
    () => (recoveryPlan?.candidates?.length ? recoveryPlan.candidates : promptParsed.candidates),
    [promptParsed.candidates, recoveryPlan?.candidates],
  )
  const candidateByOptionId = useMemo(() => {
    const m = new Map<string, RecoveryCandidate>()
    for (const c of effectiveCandidates) {
      if (c.optionId) m.set(c.optionId, c)
    }
    return m
  }, [effectiveCandidates])
  const candidateByShelterId = useMemo(() => {
    const m = new Map<string, RecoveryCandidate>()
    for (const c of effectiveCandidates) {
      if (!m.has(c.shelterId)) m.set(c.shelterId, c)
    }
    return m
  }, [effectiveCandidates])

  const backendMipOptions = useMemo(
    () => parseBackendSelectedOptions(compRec.selected_options),
    [compRec.selected_options],
  )
  const backendMipByOptionId = useMemo(
    () => new Map(backendMipOptions.map((o) => [o.option_id, o])),
    [backendMipOptions],
  )

  const rawSelectedOptionIds = useMemo(
    () => (comp.selected_option_ids ?? comp.recovered?.selected_option_ids ?? []),
    [comp.recovered?.selected_option_ids, comp.selected_option_ids],
  )
  const selectedShelterIds = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const optId of rawSelectedOptionIds) {
      const sid = backendMipByOptionId.get(optId)?.shelter_id ?? stripOptionPrefix(optId)
      if (!seen.has(sid)) {
        seen.add(sid)
        out.push(sid)
      }
    }
    return out
  }, [backendMipByOptionId, rawSelectedOptionIds])

  const damagedIds = useMemo(() => {
    if (recoveryPlan?.damagedIds?.length) return recoveryPlan.damagedIds
    if (promptParsed.damagedIds.length) return promptParsed.damagedIds
    for (const chk of checks) {
      if (chk.check_id === 'DAMAGE_STATE_LOST' && Array.isArray(chk.expected)) {
        const list = chk.expected.filter((x): x is string => typeof x === 'string')
        if (list.length) return list
      }
    }
    const baseRows = layers?.find((l) => l.layer_id === 'shelter_utilization_baseline')?.rows ?? []
    const dmgRows = layers?.find((l) => l.layer_id === 'shelter_utilization_damaged')?.rows ?? []
    if (baseRows.length && dmgRows.length) {
      const dmgIds = new Set(dmgRows.filter((r) => (num(r.capacity_persons) ?? 1) > 0).map((r) => r.shelter_id))
      return baseRows.map((r) => r.shelter_id).filter((id) => !dmgIds.has(id))
    }
    return []
  }, [checks, layers, promptParsed.damagedIds, recoveryPlan?.damagedIds])

  const damagedNames = useMemo(
    () => damagedIds.map((id) => shelterById.get(id)?.name ?? id),
    [damagedIds, shelterById],
  )
  const damagedPillText = useMemo(() => {
    if (!damagedNames.length) return ''
    if (compactPillsLevel >= 2) {
      if (damagedNames.length === 1) return `${compactShelterLabel(damagedNames[0], 4)} 停用`
      return `${damagedNames.length} 处停用`
    }
    if (compactPillsLevel === 1 || headerExtra) {
      const shortLead = compactShelterLabel(damagedNames[0], 5)
      return damagedNames.length === 1 ? `${shortLead} 停用` : `${shortLead} 等 ${damagedNames.length} 处停用`
    }
    const lead = compactDamageHeroName(damagedNames[0])
    if (damagedNames.length === 1) return `${lead} 受灾停用`
    return `${lead} 等 ${damagedNames.length} 处受灾停用`
  }, [compactPillsLevel, damagedNames, headerExtra])

  const pillConditionsText = useMemo(
    () => (compactPillsLevel >= 2
      ? conditionsLabel.replace(/\s*分钟步行\s*·\s*/, '分·').replace(/\s*需求$/, '')
      : compactPillsLevel === 1 || headerExtra
        ? conditionsLabel.replace(/\s*分钟步行\s*·\s*/, '分 · ').replace(/\s*需求$/, '')
        : conditionsLabel),
    [compactPillsLevel, conditionsLabel, headerExtra],
  )

  const totalCost = num(comp.recovered?.total_cost_units)
  const budget = num(comp.budget_units) ?? num(comp.recovered?.budget_units) ?? recoveryPlan?.budget ?? null

  const backendGreedyOptions = useMemo(
    () => parseBackendSelectedOptions(greedy?.selected_options),
    [greedy?.selected_options],
  )
  const rawGreedyIdsField = (greedy?.selected_option_ids ?? greedy?.greedy_selected_option_ids) as unknown
  const rawGreedyOptionIds = useMemo(
    () => (Array.isArray(rawGreedyIdsField)
      ? rawGreedyIdsField.filter((x): x is string => typeof x === 'string')
      : backendGreedyOptions.map((o) => o.option_id)),
    [backendGreedyOptions, rawGreedyIdsField],
  )

  const resolveCandidateForOption = useCallback(
    (optId: string, shelterId: string): RecoveryCandidate | undefined => {
      const byOpt = candidateByOptionId.get(optId)
      if (byOpt) return byOpt
      const tierNum = parseOptionTierNum(optId)
      if (tierNum) {
        const byTier = effectiveCandidates.find((c) => c.shelterId === shelterId && c.tier === tierNum)
        if (byTier) return byTier
      }
      return candidateByShelterId.get(shelterId)
    },
    [candidateByOptionId, candidateByShelterId, effectiveCandidates],
  )

  const mipSelectedNames = useMemo(
    () => rawSelectedOptionIds.map((optId) => {
      const sid = backendMipByOptionId.get(optId)?.shelter_id ?? stripOptionPrefix(optId)
      return shelterById.get(sid)?.name ?? sid
    }),
    [backendMipByOptionId, rawSelectedOptionIds, shelterById],
  )
  const greedySelectedNames = useMemo(
    () => (backendGreedyOptions.length > 0
      ? backendGreedyOptions.map((o) => shelterById.get(o.shelter_id)?.name ?? o.shelter_id)
      : rawGreedyOptionIds.map((optId) => {
          const sid = stripOptionPrefix(optId)
          return shelterById.get(sid)?.name ?? sid
        })),
    [backendGreedyOptions, rawGreedyOptionIds, shelterById],
  )

  const mipOptionCosts = useMemo<StrategyOptionCost[] | undefined>(() => {
    if (!rawSelectedOptionIds.length) return undefined
    const items: StrategyOptionCost[] = []
    for (const optId of rawSelectedOptionIds) {
      const bOpt = backendMipByOptionId.get(optId)
      const sid = bOpt?.shelter_id ?? stripOptionPrefix(optId)
      const cand = resolveCandidateForOption(optId, sid)
      const cost = bOpt?.cost_units ?? cand?.cost
      const gainVal = bOpt ? Math.round(bOpt.delta_capacity_persons) : cand?.capacity
      if (cost === undefined || gainVal === undefined) return undefined
      const tierLabel = cand?.tierLabel ?? parseOptionTier(optId)
      items.push({
        optionId: optId,
        name: shelterById.get(sid)?.name ?? sid,
        cost,
        gain: gainVal,
        tierLabel,
      })
    }
    return items
  }, [backendMipByOptionId, rawSelectedOptionIds, resolveCandidateForOption, shelterById])

  const greedyOptionCosts = useMemo<StrategyOptionCost[] | undefined>(() => {
    if (backendGreedyOptions.length > 0) {
      return backendGreedyOptions.map((o) => {
        const cand = resolveCandidateForOption(o.option_id, o.shelter_id)
        const tierLabel = cand?.tierLabel ?? parseOptionTier(o.option_id)
        return {
          optionId: o.option_id,
          name: shelterById.get(o.shelter_id)?.name ?? o.shelter_id,
          cost: o.cost_units,
          gain: Math.round(o.delta_capacity_persons),
          tierLabel,
        }
      })
    }
    if (!rawGreedyOptionIds.length) return undefined
    const items: StrategyOptionCost[] = []
    for (const optId of rawGreedyOptionIds) {
      const sid = stripOptionPrefix(optId)
      const cand = resolveCandidateForOption(optId, sid)
      if (!cand) return undefined
      items.push({
        optionId: optId,
        name: shelterById.get(sid)?.name ?? sid,
        cost: cand.cost,
        gain: cand.capacity,
        tierLabel: cand.tierLabel ?? parseOptionTier(optId),
      })
    }
    return items
  }, [backendGreedyOptions, rawGreedyOptionIds, resolveCandidateForOption, shelterById])

  const greedyCost = useMemo(() => {
    const direct = num(greedy?.cost_units)
      ?? num(greedy?.greedy_total_cost_units)
      ?? num(greedy?.total_cost_units)
    if (direct !== null) return direct
    if (greedyOptionCosts?.length) {
      return greedyOptionCosts.reduce((sum, item) => sum + item.cost, 0)
    }
    return null
  }, [greedy?.cost_units, greedy?.greedy_total_cost_units, greedy?.total_cost_units, greedyOptionCosts])

  const shiftItems = useMemo(
    () => extractShelterShifts(layers, shelterById, selectedShelterIds),
    [layers, shelterById, selectedShelterIds],
  )
  const stages = useMemo<[number, number, number]>(
    () => [baseline, damaged, recovered],
    [baseline, damaged, recovered],
  )

  const selectedExpansionItems = useMemo<ExpansionLeapItem[]>(
    () => rawSelectedOptionIds.map((optId) => {
      const bOpt = backendMipByOptionId.get(optId)
      const sid = bOpt?.shelter_id ?? stripOptionPrefix(optId)
      const shelter = shelterById.get(sid)
      const cand = resolveCandidateForOption(optId, sid)
      const tier = cand?.tier ?? parseOptionTierNum(optId) ?? undefined
      const tierLabel = cand?.tierLabel ?? parseOptionTier(optId)
      return {
        optionId: optId,
        id: sid,
        name: shelter?.name ?? sid,
        baseCap: shelter?.capacity ?? 0,
        addedCap: bOpt ? Math.round(bOpt.delta_capacity_persons) : (cand?.capacity ?? 0),
        cost: bOpt?.cost_units ?? (cand?.cost ?? 0),
        tier,
        tierLabel,
        policy: bOpt?.combination_policy ?? cand?.policy,
        shelter,
      }
    }),
    [backendMipByOptionId, rawSelectedOptionIds, resolveCandidateForOption, shelterById],
  )

  const unselectedExpansionItems = useMemo<ExpansionLeapItem[]>(() => {
    const selectedOptSet = new Set(rawSelectedOptionIds)
    const selectedPairKeys = new Set(
      selectedExpansionItems.map((item) => `${item.id}:${item.tier ?? 0}:${item.addedCap}:${item.cost}`),
    )
    return effectiveCandidates
      .filter((c) => {
        if (c.optionId && selectedOptSet.has(c.optionId)) return false
        const pairKey = `${c.shelterId}:${c.tier ?? 0}:${c.capacity}:${c.cost}`
        if (selectedPairKeys.has(pairKey)) return false
        // Legacy fallback without optionId/tier: exclude if shelter itself was selected
        if (!c.optionId && !c.tier && selectedShelterIds.includes(c.shelterId)) return false
        return true
      })
      .map((c) => {
        const shelter = shelterById.get(c.shelterId)
        return {
          optionId: c.optionId,
          id: c.shelterId,
          name: shelter?.name ?? c.shelterId,
          baseCap: shelter?.capacity ?? 0,
          addedCap: c.capacity,
          cost: c.cost,
          tier: c.tier,
          tierLabel: c.tierLabel ?? (c.optionId ? parseOptionTier(c.optionId) : null),
          policy: c.policy,
          shelter,
        }
      })
  }, [effectiveCandidates, rawSelectedOptionIds, selectedExpansionItems, selectedShelterIds, shelterById])

  // Honest 0-origin axis scale for 灾前 -> 受灾后 -> 恢复后
  const rawMax = Math.max(baseline, damaged, recovered, 1)
  const axisMax = Math.ceil((rawMax * 1.06) / 100) * 100
  const baselinePct = Math.min(100, Math.max(0, (baseline / axisMax) * 100))
  const damagedPct = Math.min(100, Math.max(0, (damaged / axisMax) * 100))
  const recoveredPct = Math.min(100, Math.max(0, (recovered / axisMax) * 100))
  const lossPct = Math.max(0, baselinePct - damagedPct)
  const gainPct = Math.max(0, recoveredPct - damagedPct)

  const ringPct = recoveryRatio !== null
    ? Math.min(100, Math.max(0, recoveryRatio * 100))
    : total !== null && total > 0
      ? Math.min(100, Math.max(0, (recovered / total) * 100))
      : 0

  const ringDisplay = recoveryRatio !== null
    ? ratioFmt.format(recoveryRatio * 100)
    : total !== null && total > 0
      ? ((recovered / total) * 100).toFixed(1)
      : null

  const jumpToShelter = useCallback((id: string) => {
    const s = shelterById.get(id)
    if (!s) return
    setPage('plan')
    flyTo(s.lon, s.lat, s.shelter_id, 14.5)
  }, [flyTo, setPage, shelterById])

  return (
    <>
      {/* Row 1: Hero Impact + Inline Proof Ring/Audit/Time + 3-Stage Flow | WebGL 3D Prism Chart */}
      <div className="rp-hero-grid">
        <section className="rp-card rp-hero-card">
          <div className="rp-pill-bar">
            <div className="rp-pills-left">
              {damagedNames.length > 0 && (
                <span className={`rp-pill tone-damage ${compactPillsLevel >= 1 || headerExtra ? 'is-compact' : ''}`} title={damagedNames.join('、')}>
                  <i aria-hidden="true" />
                  <span className="rp-pill-ellipsis">{damagedPillText}</span>
                </span>
              )}
              {budget !== null && (
                <span className="rp-pill num" title={`预算 ${budget} 单位`}>
                  {compactPillsLevel >= 2 ? `预算 ${budget}` : `预算 ${budget} 单位`}
                </span>
              )}
              <span className="rp-pill" title={conditionsLabel}>{pillConditionsText}</span>
            </div>
            <div className="rp-pill-bar-right">
              {headerExtra}
              {onRollbackStage && (
                <button
                  type="button"
                  className="rp-rollback-btn"
                  onClick={onRollbackStage}
                  title="撤回灾后恢复阶段结果"
                >
                  <Undo2 size={12} aria-hidden="true" /> 撤回本阶段
                </button>
              )}
              <button type="button" className="rp-back-btn" onClick={() => setPage('plan')}>
                <ArrowLeft size={13} /> 返回沙盘
              </button>
            </div>
          </div>

          <div className="rp-hero-main">
            <div className="rp-hero-copy">
              <h1 className="rp-headline">
                <span className="rp-headline-lead">恢复后可多安置</span>
                <AnimatedGain gain={gain} />
                <span className="rp-headline-unit">人</span>
              </h1>
              <p className="rp-sublead">
                {loss > 0.5
                  ? damagedNames.length >= 2
                    ? `共 ${damagedNames.length} 处场所停用致减员 ${intFmt.format(Math.round(loss))} 人；优选 ${selectedExpansionItems.length} 项扩容后，安置规模由 ${intFmt.format(Math.round(damaged))} 人回升至 ${intFmt.format(Math.round(recovered))} 人。`
                    : `受灾减员 ${intFmt.format(Math.round(loss))} 人；扩容 ${selectedExpansionItems.length} 处场所后，安置规模由 ${intFmt.format(Math.round(damaged))} 人回升至 ${intFmt.format(Math.round(recovered))} 人。`
                  : `扩容 ${selectedExpansionItems.length} 处场所后，安置规模由 ${intFmt.format(Math.round(damaged))} 人提升至 ${intFmt.format(Math.round(recovered))} 人。`}
              </p>
            </div>

            <div className="rp-proof-strip" aria-label="核心核验指标">
              <div className="rp-proof-pill is-ring-pill">
                <RadialProgressRing percent={ringPct} />
                <div className="rp-proof-text">
                  <span className="rp-proof-label">
                    {recoveryRatio !== null
                      ? recoveryRatio > 1 + 1e-6
                        ? '超额挽回损失'
                        : '挽回受灾损失'
                      : '恢复后覆盖率'}
                  </span>
                  <strong className="rp-proof-val tone-pine num">
                    {ringDisplay !== null ? (
                      <>
                        {ringDisplay}
                        <em>%</em>
                      </>
                    ) : '—'}
                  </strong>
                </div>
                {recoveryRatio !== null && loss > 0.5 && (
                  <span className="rp-proof-hint num">
                    {intFmt.format(Math.round(gain))} / {intFmt.format(Math.round(loss))}
                  </span>
                )}
              </div>

              <button
                type="button"
                className={`rp-proof-pill is-audit-pill ${allChecksPassed ? '' : 'has-warn'}`}
                onClick={() => onOpenEvidence(turn.result_id ?? null)}
              >
                <span className="rp-sr-only">
                  {checks.length ? `${passed}/${checks.length} 项校验通过` : '查看校验详情'}
                </span>
                <span className="rp-audit-icon" aria-hidden="true">
                  <ShieldCheck size={17} />
                </span>
                <div className="rp-proof-text" aria-hidden="true">
                  <span className="rp-proof-label">约束核验</span>
                  <strong className="rp-proof-val tone-pine num">
                    {checks.length ? `${passed}/${checks.length}` : '核验'}
                  </strong>
                </div>
                <span className="rp-proof-cta" aria-hidden="true">
                  明细 <ArrowUpRight size={11} />
                </span>
              </button>

              <div className="rp-proof-pill is-time-pill">
                <span className="rp-time-icon" aria-hidden="true">
                  <Clock size={15} />
                </span>
                <div className="rp-proof-text">
                  <span className="rp-proof-label">计算用时</span>
                  <strong className="rp-proof-val num">
                    {runMs !== null ? (
                      <>
                        {(runMs / 1000).toFixed(1)}
                        <em>s</em>
                      </>
                    ) : '—'}
                  </strong>
                </div>
                <span className="rp-proof-hint">全流程</span>
              </div>
            </div>
          </div>

          <div className="rp-ledger-well" aria-label="灾前、受灾后、恢复后服务人数对比">
            <div className="rp-ledger-head">
              <strong>灾前 → 受灾后 → 恢复后 安置演变（零基线）</strong>
              <div className="rp-ledger-legend">
                <span><i className="seg-base" />存量</span>
                <span><i className="seg-loss" />受灾减员</span>
                <span><i className="seg-gain" />扩容新增</span>
                {total !== null && <em className="num">总需求 {intFmt.format(Math.round(total))} 人</em>}
              </div>
            </div>

            <div className="rp-ledger-rows">
              <div className="rp-ledger-row">
                <span className="rp-stage-label">灾前</span>
                <div className="rp-track">
                  <div className="rp-bar-seg baseline" style={{ width: `${baselinePct}%` }} />
                  <i className="rp-ref-line" style={{ left: `${baselinePct}%` }} />
                </div>
                <div className="rp-row-figures">
                  <b className="num">{intFmt.format(Math.round(baseline))}</b>
                  <em className="rp-delta base">基准</em>
                </div>
              </div>

              <div className="rp-ledger-row">
                <span className="rp-stage-label">受灾后</span>
                <div className="rp-track">
                  <div className="rp-bar-seg damaged" style={{ width: `${damagedPct}%` }} />
                  {loss > 0.5 && (
                    <div
                      className="rp-bar-seg loss-hatch"
                      style={{ left: `${damagedPct}%`, width: `${Math.max(0.8, lossPct)}%` }}
                      title={`受灾减少 −${intFmt.format(Math.round(loss))} 人`}
                    />
                  )}
                  <i className="rp-ref-line" style={{ left: `${baselinePct}%` }} />
                </div>
                <div className="rp-row-figures">
                  <b className="num">{intFmt.format(Math.round(damaged))}</b>
                  <em className="rp-delta loss num">{loss > 0.5 ? `−${intFmt.format(Math.round(loss))}` : '0'}</em>
                </div>
              </div>

              <div className="rp-ledger-row is-recovered">
                <span className="rp-stage-label">恢复后</span>
                <div className="rp-track">
                  <div className="rp-bar-seg kept" style={{ width: `${Math.min(damagedPct, recoveredPct)}%` }} />
                  {gain > 0.5 && (
                    <div
                      className="rp-bar-seg gain"
                      style={{ left: `${damagedPct}%`, width: `${Math.max(0.9, gainPct)}%` }}
                      title={`恢复新增 +${intFmt.format(Math.round(gain))} 人`}
                    />
                  )}
                  <i className="rp-ref-line" style={{ left: `${baselinePct}%` }} />
                </div>
                <div className="rp-row-figures">
                  <b className="num">{intFmt.format(Math.round(recovered))}</b>
                  <em className="rp-delta gain num">
                    {gain >= 0 ? `+${intFmt.format(Math.round(gain))}` : `−${intFmt.format(Math.round(Math.abs(gain)))}`}
                  </em>
                </div>
              </div>
            </div>

            <div className="rp-ledger-axis" aria-hidden="true">
              <span />
              <div className="rp-axis-ticks num">
                <span>0</span>
                <span>{intFmt.format(Math.round(axisMax / 2))}</span>
                <span>{intFmt.format(axisMax)}</span>
              </div>
              <span />
            </div>
          </div>
        </section>

        <ThreeDPrismCard shifts={shiftItems} stages={stages} />
      </div>

      {/* Row 2: 3-Column Multi-Chart Executive Showcase (1.02fr 1.28fr 1.02fr) */}
      <div className="rp-charts-grid" aria-label="多维恢复统计图表">
        <StrategyMechanismChart
          mipGain={showGreedy ? Math.max(0, mipServed! - damaged) : Math.max(0, gain)}
          greedyGain={showGreedy ? Math.max(0, greedyServed! - damaged) : 0}
          greedyAvailable={showGreedy}
          budget={budget}
          mipCost={totalCost}
          greedyCost={greedyCost}
          mipSelectedNames={mipSelectedNames}
          greedySelectedNames={greedySelectedNames}
          mipOptionCosts={mipOptionCosts}
          greedyOptionCosts={greedyOptionCosts}
          mipWalkMin={mipWalkMin}
          greedyWalkMin={greedyWalkMin}
        />

        <ShelterSystemStructureChart
          baselineServed={baseline}
          damagedServed={damaged}
          recoveredServed={recovered}
          recoveryRatio={recoveryRatio}
          layers={layers}
          shelters={shelters}
          damagedIds={damagedIds}
          expandedIds={selectedShelterIds}
          onLocateShelter={jumpToShelter}
        />

        <ExpansionLeapChart
          selected={selectedExpansionItems}
          unselectedCandidates={unselectedExpansionItems}
          totalCost={totalCost}
          budget={budget}
          onLocateShelter={jumpToShelter}
        />
      </div>
    </>
  )
}

function MinimalRegionFallback({ onGoPlan }: { onGoPlan: () => void }) {
  return (
    <section className="rp-card rp-fallback-empty">
      <div>
        <span className="rp-pill tone-blue">等待运行恢复规划</span>
        <h2>还没有恢复方案</h2>
        <p>前往「① 规划」运行灾后恢复推演，此处将自动呈现多维统计图表、三维负荷对比与全区承载结构。</p>
      </div>
      <button type="button" className="rp-cta-btn" onClick={onGoPlan}>
        <ArrowLeft size={15} /> 返回规划沙盘
      </button>
    </section>
  )
}

function extractProposedSitesFromLayers(layers: ResultLayer[] | undefined): ProposedShelterSite[] {
  if (!layers?.length) return []
  const layer = layers.find((l) => l.layer_id === 'proposed_shelters')
  if (!layer) return []
  const raw = Array.isArray(layer.sites) && layer.sites.length > 0
    ? layer.sites
    : Array.isArray(layer.rows)
      ? (layer.rows as unknown[])
      : []
  return raw.filter((item): item is ProposedShelterSite => Boolean(
    item
    && typeof item === 'object'
    && typeof (item as ProposedShelterSite).site_id === 'string'
    && typeof (item as ProposedShelterSite).lon === 'number'
    && typeof (item as ProposedShelterSite).lat === 'number',
  ))
}

const STAGE_ORDER: readonly PlanningStage[] = ['assess', 'damage', 'recover', 'greenfield'] as const

const STAGE_META: Record<PlanningStage, { label: string; toneClass: string }> = {
  assess: { label: '现状评估', toneClass: 'tone-blue' },
  damage: { label: '受灾模拟', toneClass: 'tone-damage' },
  recover: { label: '灾后恢复', toneClass: 'tone-pine' },
  greenfield: { label: '选址新建', toneClass: 'tone-vperm' },
}

type StageEntry = {
  turn: TurnEnvelope
  idx: number
}

export function ResultsPage({ region, shelters, layers, onOpenEvidence, onQuickStartRecovery }: ResultsPageProps) {
  const messages = useWorkspace((s) => s.messages)
  const sessionId = useWorkspace((s) => s.sessionId)
  const resultsStage = useWorkspace((s) => s.resultsStage)
  const setResultsStage = useWorkspace((s) => s.setResultsStage)
  const rollbackStage = useWorkspace((s) => s.rollbackStage)
  const walkMin = useWorkspace((s) => s.walkMin ?? DEFAULT_WALK_MIN)
  const demandRatio = useWorkspace((s) => s.demandRatio ?? DEFAULT_DEMAND_RATIO)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)
  const flyTo = useWorkspace((s) => s.flyTo)

  const { stageEntries, availableStages, latestStage } = useMemo(() => {
    const entries: Partial<Record<PlanningStage, StageEntry>> = {}
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const turn = messages[i].turn
      if (!turn) continue
      const stage = turnStage(turn)
      if (!stage) continue
      if (stage === 'greenfield' && !turn.greenfield) continue
      if (!entries[stage]) {
        entries[stage] = { turn, idx: i }
      }
    }
    const available = STAGE_ORDER.filter((st) => Boolean(entries[st]))
    let latest: PlanningStage | null = null
    let maxIdx = -1
    for (const st of available) {
      const entry = entries[st]!
      if (entry.idx > maxIdx) {
        maxIdx = entry.idx
        latest = st
      }
    }
    return { stageEntries: entries, availableStages: available, latestStage: latest }
  }, [messages])

  const activeStage: PlanningStage | null =
    resultsStage !== 'auto' && stageEntries[resultsStage]
      ? resultsStage
      : latestStage

  const activeTurn = activeStage ? (stageEntries[activeStage]?.turn ?? null) : null
  const activeResultId = activeTurn?.result_id ?? null

  const activeStageLayersQuery = useQuery({
    queryKey: ['result-layers', sessionId, activeResultId],
    queryFn: () => api.resultLayers(sessionId!, activeResultId!),
    enabled: Boolean(sessionId && activeResultId),
    retry: false,
  })
  const activeStageLayers = activeStageLayersQuery.data?.layers ?? (!sessionId ? layers : undefined)

  const parsedCond = parsePromptConditions(activeTurn?.user_text)
  const effectiveWalk = parsedCond.walkMin ?? (activeStage === 'recover' ? recoveryPlan?.walkMin : undefined) ?? walkMin
  const effectiveRatio = parsedCond.demandRatio ?? (activeStage === 'recover' ? recoveryPlan?.demandRatio : undefined) ?? demandRatio
  const conditionsLabel = formatConditions(effectiveWalk, effectiveRatio)

  const effectiveGreenfield = useMemo<GreenfieldSummary | null>(() => {
    if (activeStage !== 'greenfield') return null
    const gf = activeTurn?.greenfield
    if (!gf) return null
    const layerSites = extractProposedSitesFromLayers(activeStageLayers)
    if (layerSites.length > (gf.proposed_sites?.length ?? 0)) {
      return { ...gf, proposed_sites: layerSites }
    }
    return gf
  }, [activeStage, activeStageLayers, activeTurn?.greenfield])

  const greenfieldRegion = useMemo<RegionMetadata>(() => {
    if (region) return region
    return {
      region_id: activeTurn?.region_id ?? 'shiqi',
      town: '当前区域',
      role: 'primary',
      data_version: activeTurn?.data_version ?? '',
      release_status: 'PASS_DEMO',
      data_status: 'DEMO_ONLY',
      demand_nodes: 0,
      shelters: shelters.length,
      od_rows: 0,
      reachable_pairs: 0,
      population_estimate: 0,
      coverage: {},
      quality: { real_pilot_accepted: false, verdict: 'DEMO_ONLY', unresolved_shelters: 0, blockers: [] },
      layers: [],
    }
  }, [activeTurn?.data_version, activeTurn?.region_id, region, shelters.length])

  const goPlan = useCallback(() => setPage('plan'), [setPage])
  const locateShelter = useCallback((s: ShelterRecord) => {
    setPage('plan')
    flyTo(s.lon, s.lat, s.shelter_id, 14.5)
  }, [flyTo, setPage])
  const locateProposedSite = useCallback((site: ProposedShelterSite) => {
    setPage('plan')
    flyTo(site.lon, site.lat, site.site_id, 14.8, { pitch: 52, bearing: -18, duration: 950 })
  }, [flyTo, setPage])

  const handleRollbackActiveStage = useCallback(() => {
    if (!activeStage) return
    const { survivingTurnIds } = rollbackStage(activeStage)
    if (sessionId) {
      void api.rollbackSession(sessionId, survivingTurnIds)
    }
  }, [activeStage, rollbackStage, sessionId])

  const canQuickStart = region?.enabled !== false ? onQuickStartRecovery : undefined

  const briefingSwitch = availableStages.length >= 2 ? (
    <div
      className={`rp-briefing-switch ${availableStages.length >= 3 ? 'is-dense' : ''}`}
      role="tablist"
      aria-label="切换规划阶段简报"
    >
      {availableStages.map((stage) => {
        const meta = STAGE_META[stage]
        const isActive = activeStage === stage
        return (
          <button
            key={stage}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={isActive ? `is-active ${meta.toneClass}` : ''}
            onClick={() => setResultsStage(stage)}
          >
            <i aria-hidden="true" />
            {meta.label}
          </button>
        )
      })}
    </div>
  ) : null

  const isRecoveryView = activeStage === 'recover' && Boolean(activeTurn && isRecoveryTurn(activeTurn))
  const recoveryCompactLevel: 0 | 1 | 2 = availableStages.length >= 3 ? 2 : availableStages.length === 2 ? 1 : 0

  return (
    <main className="dx-results rp-briefing" aria-label="方案效果">
      <div className="rp-sheet">
        <div className="rp-bento">
          {activeStage === 'greenfield' && activeTurn && effectiveGreenfield ? (
            <GreenfieldPlanDashboard
              region={greenfieldRegion}
              turn={activeTurn}
              greenfield={effectiveGreenfield}
              conditionsLabel={conditionsLabel}
              onOpenEvidence={(rid) => onOpenEvidence(rid)}
              onGoPlan={goPlan}
              onLocateSite={locateProposedSite}
              headerExtra={briefingSwitch}
              onRollbackStage={handleRollbackActiveStage}
            />
          ) : isRecoveryView && activeTurn ? (
            <RecoveryResults
              turn={activeTurn}
              shelters={shelters}
              layers={activeStageLayers}
              conditionsLabel={conditionsLabel}
              onOpenEvidence={onOpenEvidence}
              headerExtra={briefingSwitch}
              compactPillsLevel={recoveryCompactLevel}
              onRollbackStage={handleRollbackActiveStage}
            />
          ) : activeTurn ? (
            <DiagnosticVisualDashboard
              turn={activeTurn}
              isStress={activeStage === 'damage'}
              shelters={shelters}
              layers={activeStageLayers}
              conditionsLabel={conditionsLabel}
              onOpenEvidence={onOpenEvidence}
              onStartRecovery={canQuickStart}
              onGoPlan={goPlan}
              onLocateShelter={locateShelter}
              headerExtra={briefingSwitch}
              onRollbackStage={handleRollbackActiveStage}
            />
          ) : region ? (
            <RegionalBaselineDashboard
              region={region}
              shelters={shelters}
              walkMin={effectiveWalk}
              demandRatio={effectiveRatio}
              onStartRecovery={canQuickStart}
              onGoPlan={goPlan}
              onLocateShelter={locateShelter}
            />
          ) : (
            <MinimalRegionFallback onGoPlan={goPlan} />
          )}
        </div>

        {/* Row 3: Offline Evaluation Glass Strip with Crisp Dual-Track Micro-Bar Visuals */}
        <footer
          className={`rp-card rp-eval-strip ${isRecoveryView ? 'is-recovery-mode' : 'is-flush-mode'}`}
          aria-label="AI 助手可靠性离线测试"
        >
          <div className="rp-eval-left">
            <span className="rp-eval-badge">AI 助手可靠性（离线测试）</span>
            <p className="rp-eval-sentence">
              同一个 2B 小模型做 15 道规划题：让它自由调用工具，做对 0 道；按本系统的固定流程执行，做对{' '}
              <strong className="num">13 道（86.7%）</strong>，同时少用约{' '}
              <strong className="num">70%</strong> 的 token、快 <strong className="num">2.5 倍</strong>。
            </p>
          </div>

          <div className="rp-eval-visuals" aria-hidden="true">
            <div className="rp-eval-metric">
              <div className="rp-eval-metric-top">
                <span>通过率</span>
                <b className="tone-pine num">0% → 86.7%</b>
              </div>
              <div className="rp-eval-microbars">
                <div className="rp-eval-track is-base-track"><i className="is-base is-zero-mark" /></div>
                <div className="rp-eval-track is-pine-track"><i className="is-pine" style={{ width: '86.7%' }} /></div>
              </div>
            </div>

            <div className="rp-eval-metric">
              <div className="rp-eval-metric-top">
                <span>Token</span>
                <b className="tone-blue num">−70%</b>
              </div>
              <div className="rp-eval-microbars">
                <div className="rp-eval-track is-base-track"><i className="is-base" style={{ width: '100%' }} /></div>
                <div className="rp-eval-track is-blue-track"><i className="is-blue" style={{ width: '30.3%' }} /></div>
              </div>
            </div>

            <div className="rp-eval-metric">
              <div className="rp-eval-metric-top">
                <span>速度</span>
                <b className="tone-pine num">1× → 2.5×</b>
              </div>
              <div className="rp-eval-microbars">
                <div className="rp-eval-track is-base-track"><i className="is-base" style={{ width: '40%' }} /></div>
                <div className="rp-eval-track is-pine-track"><i className="is-pine" style={{ width: '100%' }} /></div>
              </div>
            </div>
          </div>
        </footer>
      </div>
    </main>
  )
}
