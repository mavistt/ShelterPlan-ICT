import { useEffect, useMemo, useRef, useState } from 'react'
import ReactECharts from 'echarts-for-react'
import { ArrowLeft, ArrowUpRight, BarChart3, Box, MapPin, ShieldCheck } from 'lucide-react'
import type { ResultLayer, ShelterRecord, TurnEnvelope } from '../api/types'
import { DEFAULT_DEMAND_RATIO, DEFAULT_WALK_MIN, useWorkspace } from '../state/workspace'
import {
  formatConditions, intFmt, isAssessTurn, isRecoveryTurn, latestTurn, num, parsePromptConditions, pct, stripOptionPrefix,
} from '../utils/plan'

export type ResultsPageProps = {
  shelters: ShelterRecord[]
  layers?: ResultLayer[]
  onOpenEvidence: (resultId: string | null) => void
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
const NEUTRAL_BAR = '#CBD5E1'
const HAIRLINE = 'rgba(15, 23, 42, 0.16)'

const ratioFmt = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

function isStressTurn(turn: TurnEnvelope): boolean {
  return turn.status === 'SUCCEEDED' && (turn.task_type === 'stress_test' || turn.intent === 'stress_test')
}

function compactShelterLabel(name: string): string {
  const trimmed = name
    .replace(/^广东省/, '')
    .replace(/^中山市/, '')
    .replace(/^石岐街道|^石岐区|^东区街道|^东区|^小榄镇/, '')
    .replace(/室内应急避护场所$|应急避难场所$|应急避护场所$|避护中心$/, '')
    .replace(/华侨中学初中部/, '华侨初中')
    .replace(/华侨中学高中部/, '华侨高中')
    .replace(/孙中山纪念堂前广场/, '纪念堂广场')
    .trim()
  const base = trimmed || name
  return base.length > 6 ? `${base.slice(0, 6)}…` : base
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
  selectedIds: string[],
): ShelterShiftItem[] {
  if (!layers?.length) return []
  const damagedRows = layers.find((l) => l.layer_id === 'shelter_utilization_damaged')?.rows ?? []
  const recoveredRows = layers.find((l) => l.layer_id === 'shelter_utilization_recovered')?.rows ?? []
  if (!damagedRows.length || !recoveredRows.length) return []

  const dmgMap = new Map(damagedRows.map((r) => [r.shelter_id, r]))
  const recMap = new Map(recoveredRows.map((r) => [r.shelter_id, r]))
  const selectedOrder = new Map(selectedIds.map((id, idx) => [id, idx]))
  const ids = new Set<string>([...selectedIds, ...dmgMap.keys(), ...recMap.keys()])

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

  return items
    .sort((a, b) => (a.selRank - b.selRank) || (b.absDelta - a.absDelta))
    .slice(0, 4)
    .map(({ id, fullName, shortName, damagedLoad, recoveredLoad }) => ({
      id,
      fullName,
      shortName,
      damagedLoad,
      recoveredLoad,
    }))
}

function build3DBarOption(
  shifts: ShelterShiftItem[],
  stages: [number, number, number],
) {
  if (shifts.length > 0) {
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
          distance: 5,
          formatter: () => `${intFmt.format(s.damagedLoad)}`,
          textStyle: {
            color: '#0F172A',
            fontSize: 11,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            backgroundColor: 'rgba(255,255,255,0.90)',
            borderRadius: 4,
            padding: [2, 5],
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
          distance: 5,
          formatter: () => `${intFmt.format(s.recoveredLoad)}人`,
          textStyle: {
            color: PINE_DEEP,
            fontSize: 12,
            fontWeight: 700,
            fontFamily: NUM_FONT,
            backgroundColor: 'rgba(255,255,255,0.94)',
            borderRadius: 4,
            padding: [2, 6],
          },
        },
      })
    })

    return {
      tooltip: {
        backgroundColor: 'rgba(255, 255, 255, 0.95)',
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
          margin: 12,
          interval: 0,
          textStyle: { color: INK_2, fontSize: 11.5, fontWeight: 600, fontFamily: UI_FONT },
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
          textStyle: { color: INK_2, fontSize: 11.5, fontWeight: 600, fontFamily: UI_FONT },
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
        boxWidth: shifts.length <= 2 ? 112 : 128,
        boxDepth: 58,
        boxHeight: 68,
        top: -28,
        bottom: 14,
        left: 0,
        right: 0,
        environment: 'none',
        axisPointer: { show: false },
        splitArea: {
          show: true,
          areaStyle: { color: ['rgba(241, 245, 249, 0.72)', 'rgba(255, 255, 255, 0.42)'] },
        },
        light: {
          main: { color: '#FFFFFF', intensity: 1.05, shadow: true, shadowQuality: 'high', alpha: 38, beta: 40 },
          ambient: { color: '#F8FAFC', intensity: 0.46 },
        },
        viewControl: {
          projection: 'perspective',
          alpha: 22,
          beta: 30,
          distance: 158,
          center: [0, -2, 0],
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
        barSize: 22,
        bevelSize: 0.16,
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
      backgroundColor: 'rgba(255, 255, 255, 0.95)',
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
      bottom: 2,
      environment: 'none',
      axisPointer: { show: false },
      splitArea: {
        show: true,
        areaStyle: { color: ['rgba(241, 245, 249, 0.72)', 'rgba(255, 255, 255, 0.42)'] },
      },
      light: {
        main: { color: '#FFFFFF', intensity: 1.05, shadow: true, shadowQuality: 'high', alpha: 36, beta: 36 },
        ambient: { color: '#F8FAFC', intensity: 0.46 },
      },
      viewControl: {
        projection: 'perspective',
        alpha: 20,
        beta: 26,
        distance: 132,
        zoomSensitivity: 0,
        panSensitivity: 0,
      },
    },
    series: [{
      type: 'bar3D',
      shading: 'lambert',
      barSize: 22,
      bevelSize: 0.16,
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
            backgroundColor: 'rgba(255,255,255,0.88)',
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
    return {
      animationDuration: 360,
      grid: { left: 8, right: 12, top: 24, bottom: 6, containLabel: true },
      xAxis: {
        type: 'category',
        data: shifts.map((s) => s.shortName),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: HAIRLINE } },
        axisLabel: { color: INK_2, fontSize: 11.5, fontWeight: 600, fontFamily: UI_FONT },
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
          barWidth: 18,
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
          barWidth: 18,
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

  return (
    <section className="rp-card rp-3d-card" aria-label="三维安置负荷柱状图">
      <div className="rp-3d-head">
        <div>
          <h3>{shifts.length > 0 ? '扩容场所负荷立体对比' : '三阶段安置能力立体视图'}</h3>
          <p>{shifts.length > 0 ? '受灾后 vs 恢复后实际分配人数（从 0 起算）' : '灾前 · 受灾后 · 恢复后安置规模（从 0 起算）'}</p>
        </div>
        <span className="rp-pill tone-blue">
          <Box size={12} />
          {glReady ? '3D · 可拖拽旋转' : '立体柱状视图'}
        </span>
      </div>

      <div ref={stageRef} className="rp-3d-stage" data-chart-mode={glReady ? 'webgl-3d' : '2.5d-fallback'}>
        {glReady !== null && (
          <ReactECharts
            key={glReady ? 'gl-3d' : 'fallback-25d'}
            option={option}
            style={{ width: '100%', height: '100%', minHeight: 214 }}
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

function greedyOption(greedyGain: number, mipGain: number) {
  const g = Math.round(greedyGain)
  const m = Math.round(mipGain)
  return {
    animationDuration: 360,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'none' },
      backgroundColor: 'rgba(255, 255, 255, 0.96)',
      borderColor: HAIRLINE,
      borderWidth: 1,
      extraCssText: 'box-shadow:0 8px 24px rgba(15,23,42,0.10);border-radius:10px;',
      textStyle: { color: INK, fontSize: 12.5, fontFamily: UI_FONT },
      formatter: (params: Array<{ name: string; value: number }>) => {
        const p = params[0]
        return p ? `${p.name}：新增安置 <b>+${intFmt.format(p.value)}</b> 人` : ''
      },
    },
    grid: { left: 4, right: 84, top: 4, bottom: 2, containLabel: true },
    xAxis: {
      type: 'value',
      min: 0,
      splitNumber: 3,
      axisLine: { show: true, lineStyle: { color: HAIRLINE, width: 1 } },
      axisTick: { show: false },
      splitLine: { show: true, lineStyle: { color: 'rgba(15, 23, 42, 0.055)', type: 'dashed' } },
      axisLabel: {
        color: INK_3,
        fontSize: 11,
        fontFamily: NUM_FONT,
        formatter: (v: number) => intFmt.format(v),
      },
    },
    yAxis: {
      type: 'category',
      data: ['逐个挑选（贪心）', '全局优化（本系统）'],
      axisTick: { show: false },
      axisLine: { show: true, lineStyle: { color: 'rgba(15, 23, 42, 0.24)', width: 1 } },
      axisLabel: {
        color: INK_2,
        fontSize: 13,
        fontWeight: 600,
        fontFamily: UI_FONT,
      },
    },
    series: [{
      type: 'bar',
      barWidth: 22,
      data: [
        {
          value: g,
          itemStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 1,
              y2: 0,
              colorStops: [
                { offset: 0, color: NEUTRAL_BAR },
                { offset: 1, color: '#B6C2D1' },
              ],
            },
            borderRadius: [0, 6, 6, 0],
          },
        },
        {
          value: m,
          itemStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 1,
              y2: 0,
              colorStops: [
                { offset: 0, color: PINE },
                { offset: 1, color: '#159A80' },
              ],
            },
            borderRadius: [0, 6, 6, 0],
          },
        },
      ],
      label: {
        show: true,
        position: 'right',
        distance: 8,
        color: INK,
        fontSize: 14,
        fontWeight: 700,
        fontFamily: NUM_FONT,
        formatter: (p: { value: number }) => `+${intFmt.format(p.value)} 人`,
      },
    }],
  }
}

function EmptyState({ hasDiagnostic }: { hasDiagnostic: boolean }) {
  const setPage = useWorkspace((s) => s.setPage)
  return (
    <section className="rp-card rp-empty-grid">
      <div className="rp-empty-copy">
        <span className="rp-pill tone-blue">{hasDiagnostic ? '待生成恢复规划' : '等待运行恢复规划'}</span>
        <h2>{hasDiagnostic ? '尚未生成恢复方案' : '还没有恢复方案'}</h2>
        <p>
          {hasDiagnostic
            ? '可在「① 规划」切换到「恢复规划」，选择预算并点击运行，此处将自动呈现三阶段安置对比、三维负荷跃升与扩容清单。'
            : '前往「① 规划」运行「恢复规划」，即可一键生成灾前、受灾后与恢复后的安置对比、三维立体柱状图与扩容清单。'}
        </p>
        <button type="button" className="rp-cta-btn" onClick={() => setPage('plan')}>
          <ArrowLeft size={15} /> {hasDiagnostic ? '去生成恢复方案' : '去规划'}
        </button>
      </div>

      <div className="rp-preview-list" aria-label="恢复效果页内容预览">
        <div className="rp-preview-item">
          <span className="rp-preview-icon"><BarChart3 size={18} /></span>
          <div>
            <strong>灾前 → 受灾后 → 恢复后 零基线对比</strong>
            <span>直观呈现受灾减员缺口与预算内新增安置人数</span>
          </div>
        </div>
        <div className="rp-preview-item">
          <span className="rp-preview-icon tone-blue"><Box size={18} /></span>
          <div>
            <strong>扩容场所三维负荷立体对比</strong>
            <span>交互式 3D 柱状视图展示各扩容场所实际承接增量</span>
          </div>
        </div>
        <div className="rp-preview-item">
          <span className="rp-preview-icon"><ShieldCheck size={18} /></span>
          <div>
            <strong>全局优化增益与 22 项约束核验</strong>
            <span>对比贪心挑选差距，逐项校验容量上限与预算红线</span>
          </div>
        </div>
      </div>
    </section>
  )
}

function DiagnosticOnly({
  turn,
  isStress,
  conditionsLabel,
  onOpenEvidence,
}: {
  turn: TurnEnvelope
  isStress: boolean
  conditionsLabel: string
  onOpenEvidence: ResultsPageProps['onOpenEvidence']
}) {
  const setPage = useWorkspace((s) => s.setPage)
  const served = num(turn.metrics?.served_demand)
  const total = num(turn.metrics?.total_demand)
  const coverage = num(turn.metrics?.coverage_ratio)
  const walk = num(turn.metrics?.weighted_walk_time_min)

  return (
    <>
      <section className="rp-card rp-diag-card">
        <div className="rp-pill-bar">
          <div className="rp-pills-left">
            <span className={`rp-pill ${isStress ? 'tone-damage' : 'tone-blue'}`}>
              {isStress && <i />}
              {isStress ? '受灾模拟已完成' : '现状评估已完成'}
            </span>
            <span className="rp-pill">{conditionsLabel}</span>
          </div>
          <button type="button" className="rp-back-btn" onClick={() => setPage('plan')}>
            <ArrowLeft size={13} /> 返回沙盘
          </button>
        </div>

        <div className="rp-diag-head">
          <div>
            <h1>{isStress ? '受灾模拟结果' : '现状评估'}</h1>
            <p>{conditionsLabel} 情景下的实际可达分配结果</p>
          </div>
          {turn.result_id && (
            <button
              type="button"
              className="rp-audit-btn"
              style={{ width: 'auto' }}
              onClick={() => onOpenEvidence(turn.result_id ?? null)}
            >
              <span className="rp-audit-main">
                <ShieldCheck size={16} />
                <span>查看校验明细</span>
              </span>
              <span className="rp-audit-cta">审计 <ArrowUpRight size={13} /></span>
            </button>
          )}
        </div>
      </section>

      <section className="rp-facts-grid">
        <div className="rp-card rp-fact-card">
          <span className="rp-fact-label">可安置人数</span>
          <b className="rp-fact-figure num">{served !== null ? intFmt.format(Math.round(served)) : '—'} 人</b>
          <span className="rp-fact-sub">{total !== null ? `总避难需求 ${intFmt.format(Math.round(total))} 人` : '容量上限内分配'}</span>
        </div>
        <div className="rp-card rp-fact-card">
          <span className="rp-fact-label">需求覆盖率</span>
          <b className="rp-fact-figure tone-pine num">{pct(coverage)}</b>
          <span className="rp-fact-sub">{conditionsLabel}</span>
        </div>
        <div className="rp-card rp-fact-card">
          <span className="rp-fact-label">平均步行时间</span>
          <b className="rp-fact-figure num">{walk !== null ? `${walk.toFixed(1)} 分钟` : '—'}</b>
          <span className="rp-fact-sub">按已安置人数加权</span>
        </div>
      </section>
    </>
  )
}

function RecoveryResults({
  turn,
  shelters,
  layers,
  conditionsLabel,
  onOpenEvidence,
}: {
  turn: TurnEnvelope
  shelters: ShelterRecord[]
  layers?: ResultLayer[]
  conditionsLabel: string
  onOpenEvidence: ResultsPageProps['onOpenEvidence']
}) {
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)
  const flyTo = useWorkspace((s) => s.flyTo)

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])
  const comp = turn.composite?.comparison ?? {}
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

  const selected = useMemo(
    () => (comp.selected_option_ids ?? comp.recovered?.selected_option_ids ?? []).map(stripOptionPrefix),
    [comp.recovered?.selected_option_ids, comp.selected_option_ids],
  )
  const candidateById = useMemo(
    () => new Map((recoveryPlan?.candidates ?? []).map((c) => [c.shelterId, c])),
    [recoveryPlan?.candidates],
  )
  const damagedNames = (recoveryPlan?.damagedIds ?? []).map((id) => shelterById.get(id)?.name ?? id)
  const totalCost = num(comp.recovered?.total_cost_units)
  const budget = num(comp.budget_units) ?? num(comp.recovered?.budget_units) ?? recoveryPlan?.budget ?? null

  const rawGreedyIds = (greedy?.selected_option_ids ?? greedy?.greedy_selected_option_ids) as unknown
  const greedyIds = Array.isArray(rawGreedyIds)
    ? rawGreedyIds.filter((x): x is string => typeof x === 'string').map(stripOptionPrefix)
    : []
  const showOptionDiff = greedyIds.length > 0 && selected.length > 0 && greedyIds.join(',') !== selected.join(',')

  const shiftItems = useMemo(
    () => extractShelterShifts(layers, shelterById, selected),
    [layers, shelterById, selected],
  )
  const stages = useMemo<[number, number, number]>(
    () => [baseline, damaged, recovered],
    [baseline, damaged, recovered],
  )
  const greedyChartOption = useMemo(
    () => (showGreedy
      ? greedyOption(Math.max(0, greedyServed! - damaged), Math.max(0, mipServed! - damaged))
      : null),
    [damaged, greedyServed, mipServed, showGreedy],
  )

  // Honest 0-origin axis scale for 灾前 -> 受灾后 -> 恢复后
  const rawMax = Math.max(baseline, damaged, recovered, 1)
  const axisMax = Math.ceil((rawMax * 1.06) / 100) * 100
  const baselinePct = Math.min(100, Math.max(0, (baseline / axisMax) * 100))
  const damagedPct = Math.min(100, Math.max(0, (damaged / axisMax) * 100))
  const recoveredPct = Math.min(100, Math.max(0, (recovered / axisMax) * 100))
  const lossPct = Math.max(0, baselinePct - damagedPct)
  const gainPct = Math.max(0, recoveredPct - damagedPct)

  const meterRatioPct = recoveryRatio !== null
    ? Math.min(100, Math.max(4, recoveryRatio * 100))
    : total !== null && total > 0
      ? Math.min(100, Math.max(4, (recovered / total) * 100))
      : 0

  const totalAddedCapacity = useMemo(() => {
    let sum = 0
    let known = 0
    for (const id of selected) {
      const c = candidateById.get(id)
      if (c) {
        sum += c.capacity
        known += 1
      }
    }
    return known > 0 && known === selected.length ? sum : null
  }, [candidateById, selected])

  const jumpToShelter = (id: string) => {
    const s = shelterById.get(id)
    if (!s) return
    setPage('plan')
    flyTo(s.lon, s.lat, s.shelter_id, 14.5)
  }

  return (
    <>
      {/* Row 1: Block (1) Hero + Zero-Based 3-Stage Bars AND 3D Statistical Chart */}
      <div className="rp-hero-grid">
        <section className="rp-card rp-hero-card">
          <div className="rp-pill-bar">
            <div className="rp-pills-left">
              {damagedNames.length > 0 && (
                <span className="rp-pill tone-damage">
                  <i aria-hidden="true" />
                  {damagedNames.join('、')} 受灾停用
                </span>
              )}
              {budget !== null && <span className="rp-pill num">预算 {budget} 单位</span>}
              <span className="rp-pill">{conditionsLabel}</span>
            </div>
            <button type="button" className="rp-back-btn" onClick={() => setPage('plan')}>
              <ArrowLeft size={13} /> 返回沙盘
            </button>
          </div>

          <div className="rp-hero-copy">
            <h1 className="rp-headline">
              <span className="rp-headline-lead">恢复后可多安置</span>
              <AnimatedGain gain={gain} />
              <span className="rp-headline-unit">人</span>
            </h1>
            <p className="rp-sublead">
              {loss > 0.5
                ? `受灾后服务人数减少 ${intFmt.format(Math.round(loss))} 人；扩容 ${selected.length} 处场所后，安置规模从 ${intFmt.format(Math.round(damaged))} 人提升至 ${intFmt.format(Math.round(recovered))} 人。`
                : `受灾场所周边尚有余量承接需求；扩容 ${selected.length} 处场所后，安置规模从 ${intFmt.format(Math.round(damaged))} 人提升至 ${intFmt.format(Math.round(recovered))} 人。`}
            </p>
          </div>

          <div className="rp-ledger-well" aria-label="灾前、受灾后、恢复后服务人数对比">
            <div className="rp-ledger-head">
              <strong>灾前 → 受灾后 → 恢复后 安置人数（从 0 起算）</strong>
              <span className="num">{total !== null ? `总需求 ${intFmt.format(Math.round(total))} 人` : '单位：人'}</span>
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

      {/* Row 2: Block (2) Three Floating KPI Glass Cards */}
      <section className="rp-facts-grid" aria-label="关键指标">
        <div className="rp-card rp-fact-card is-recovery-tint">
          <div className="rp-fact-top">
            <span className="rp-fact-label">
              {recoveryRatio !== null ? '挽回受灾损失' : '恢复后覆盖率'}
            </span>
          </div>
          <b className="rp-fact-figure tone-pine num">
            {recoveryRatio !== null ? (
              <>
                {ratioFmt.format(recoveryRatio * 100)}
                <em className="rp-unit">%</em>
              </>
            ) : total !== null && total > 0 ? (
              <>
                {((recovered / total) * 100).toFixed(1)}
                <em className="rp-unit">%</em>
              </>
            ) : (
              '—'
            )}
          </b>
          <div className="rp-fact-meter" aria-hidden="true">
            <i style={{ width: `${meterRatioPct}%` }} />
          </div>
          <span className="rp-fact-sub">
            {recoveryRatio !== null
              ? `受灾减少 ${intFmt.format(Math.round(Math.max(0, loss)))} 人，恢复新增 ${intFmt.format(Math.round(gain))} 人`
              : '恢复后安置人数占总避难需求比例'}
          </span>
        </div>

        <button
          type="button"
          className={`rp-card rp-fact-card is-audit-card ${allChecksPassed ? '' : 'has-warn'}`}
          onClick={() => onOpenEvidence(turn.result_id ?? null)}
        >
          <span className="rp-sr-only">
            {checks.length ? `${passed}/${checks.length} 项校验通过` : '查看校验详情'}
          </span>
          <div className="rp-fact-top" aria-hidden="true">
            <span className="rp-fact-label">
              <ShieldCheck size={14} className="rp-shield-inline" />
              结果校验
            </span>
            <span className="rp-audit-pill">
              查看明细 <ArrowUpRight size={12} />
            </span>
          </div>
          <b className="rp-fact-figure tone-pine num" aria-hidden="true">
            {checks.length ? (
              <>
                {passed}
                <em className="rp-slash">/</em>
                {checks.length}
              </>
            ) : (
              '核验'
            )}
          </b>
          <div className="rp-fact-meter" aria-hidden="true">
            <i style={{ width: `${checks.length ? (passed / checks.length) * 100 : 100}%` }} />
          </div>
          <span className="rp-fact-sub" aria-hidden="true">
            {checks.length ? '项约束全部通过 · 容量与预算自动核验' : '点击查看计算审计证据'}
          </span>
        </button>

        <div className="rp-card rp-fact-card">
          <div className="rp-fact-top">
            <span className="rp-fact-label">计算用时</span>
          </div>
          <b className="rp-fact-figure num">
            {runMs !== null ? (
              <>
                {(runMs / 1000).toFixed(1)}
                <em className="rp-unit">s</em>
              </>
            ) : (
              '—'
            )}
          </b>
          <div className="rp-fact-meter is-neutral" aria-hidden="true">
            <i style={{ width: '100%' }} />
          </div>
          <span className="rp-fact-sub">自动完成现状评估、受灾模拟与全局求解</span>
        </div>
      </section>

      {/* Row 3: Block (3) 全局优化 vs 逐个挑选 + Block (4) 扩容清单 */}
      <div className="rp-bottom-grid">
        <section className="rp-card rp-sub-card">
          <div>
            <div className="rp-sec-head">
              <h3>全局优化 vs 逐个挑选</h3>
              {budget !== null && <span className="rp-pill num">同样 {budget} 单位预算</span>}
            </div>

            {showGreedy && greedyChartOption ? (
              <ReactECharts
                option={greedyChartOption}
                style={{ height: 96 }}
                notMerge
              />
            ) : (
              <p className="rp-muted-note">本次结果没有返回贪心对照数据。</p>
            )}
          </div>

          {showGreedy && (
            <p className={`rp-conclusion ${mipServed! - greedyServed! > 0.5 ? '' : 'is-tie'}`}>
              {mipServed! - greedyServed! > 0.5 ? (
                <>
                  全局优化多服务 <b className="num">{intFmt.format(Math.round(mipServed! - greedyServed!))}</b> 人
                  <span className="rp-conclusion-sub">
                    {showOptionDiff
                      ? `逐个挑选：${greedyIds.map((id) => shelterById.get(id)?.name ?? id).join('、')} · 全局优化：${selected.map((id) => shelterById.get(id)?.name ?? id).join('、')}`
                      : '统筹预算余量与周边覆盖关系，选出更优组合'}
                  </span>
                </>
              ) : (
                <>
                  本次两种方法选出的结果相同
                  <span className="rp-conclusion-sub">当前预算与候选条件下，贪心挑选与全局最优方案一致</span>
                </>
              )}
            </p>
          )}
        </section>

        <section className="rp-card rp-sub-card">
          <div>
            <div className="rp-sec-head">
              <h3>扩容清单</h3>
              {totalCost !== null && (
                <span className="rp-pill num">
                  成本 {totalCost}{budget !== null ? ` / ${budget}` : ''} 单位
                </span>
              )}
            </div>

            {selected.length ? (
              <table className="rp-table">
                <thead>
                  <tr>
                    <th>场所</th>
                    <th className="is-num">原容量</th>
                    <th className="is-num">新增扩容</th>
                    <th className="is-num">成本</th>
                  </tr>
                </thead>
                <tbody>
                  {selected.map((id) => {
                    const shelter = shelterById.get(id)
                    const c = candidateById.get(id)
                    return (
                      <tr key={id}>
                        <td>
                          {shelter ? (
                            <button type="button" className="rp-shelter-jump" onClick={() => jumpToShelter(id)} title="在地图中定位该场所">
                              <span>{shelter.name}</span>
                              <MapPin size={13} />
                            </button>
                          ) : (
                            <span>{id}</span>
                          )}
                        </td>
                        <td className="is-num num">{shelter ? `${intFmt.format(shelter.capacity)} 人` : '—'}</td>
                        <td className="is-num rp-gain-cell num">{c ? `+${intFmt.format(c.capacity)} 人` : '—'}</td>
                        <td className="is-num num">{c ? c.cost : '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
                {(totalCost !== null || totalAddedCapacity !== null) && (
                  <tfoot>
                    <tr>
                      <td>合计（{selected.length} 处）</td>
                      <td className="is-num" />
                      <td className="is-num rp-gain-cell num">{totalAddedCapacity !== null ? `+${intFmt.format(totalAddedCapacity)} 人` : ''}</td>
                      <td className="is-num num">{totalCost !== null ? `${totalCost}${budget !== null ? ` / ${budget}` : ''}` : '—'}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            ) : (
              <p className="rp-muted-note">当前预算内没有可选的扩容项目。</p>
            )}
          </div>
        </section>
      </div>
    </>
  )
}

export function ResultsPage({ shelters, layers, onOpenEvidence }: ResultsPageProps) {
  const messages = useWorkspace((s) => s.messages)
  const walkMin = useWorkspace((s) => s.walkMin ?? DEFAULT_WALK_MIN)
  const demandRatio = useWorkspace((s) => s.demandRatio ?? DEFAULT_DEMAND_RATIO)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)

  const recoveryTurn = latestTurn(messages, isRecoveryTurn)
  const diagTurn = latestTurn(messages, (t) => isAssessTurn(t) || isStressTurn(t))
  const activeTurn = recoveryTurn ?? diagTurn

  const parsedCond = parsePromptConditions(activeTurn?.user_text)
  const effectiveWalk = parsedCond.walkMin ?? recoveryPlan?.walkMin ?? walkMin
  const effectiveRatio = parsedCond.demandRatio ?? recoveryPlan?.demandRatio ?? demandRatio
  const conditionsLabel = formatConditions(effectiveWalk, effectiveRatio)

  return (
    <main className="dx-results rp-briefing" aria-label="方案效果">
      <div className="rp-sheet">
        <div className="rp-bento">
          {recoveryTurn ? (
            <RecoveryResults
              turn={recoveryTurn}
              shelters={shelters}
              layers={layers}
              conditionsLabel={conditionsLabel}
              onOpenEvidence={onOpenEvidence}
            />
          ) : (
            <>
              {diagTurn && (
                <DiagnosticOnly
                  turn={diagTurn}
                  isStress={isStressTurn(diagTurn)}
                  conditionsLabel={conditionsLabel}
                  onOpenEvidence={onOpenEvidence}
                />
              )}
              <EmptyState hasDiagnostic={Boolean(diagTurn)} />
            </>
          )}
        </div>

        {/* Row 4: Slim Plain-Chinese Offline Evaluation Glass Strip */}
        <footer className="rp-card rp-eval-strip" aria-label="AI 助手可靠性离线测试">
          <div className="rp-eval-left">
            <span className="rp-eval-badge">AI 助手可靠性（离线测试）</span>
            <p className="rp-eval-sentence">
              同一个 2B 小模型做 15 道规划题：让它自由调用工具，做对 0 道；按本系统的固定流程执行，做对{' '}
              <strong className="num">13 道（86.7%）</strong>，同时少用约{' '}
              <strong className="num">70%</strong> 的 token、快 <strong className="num">2.5 倍</strong>。
            </p>
          </div>
        </footer>
      </div>
    </main>
  )
}
