import { useEffect, useMemo, useState } from 'react'
import ReactECharts from 'echarts-for-react'
import { ArrowLeft, ArrowUpRight, MapPin, ShieldCheck } from 'lucide-react'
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

const NUM_FONT = "'Bahnschrift', 'DIN Alternate', 'Segoe UI', sans-serif"
const UI_FONT = "'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif"
const INK = '#15171C'
const INK_2 = '#3F434D'
const INK_3 = '#636771'
const PINE = '#0F6B5A'
const STONE = '#B7B2A6'
const STONE_MID = '#8E8A7F'
const HAIRLINE = 'rgba(21, 23, 28, 0.24)'
const FAINT_SPLIT = 'rgba(21, 23, 28, 0.09)'

const ratioFmt = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

function useCountUp(target: number, duration = 650): number {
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

function greedyOption(greedyGain: number, mipGain: number) {
  const g = Math.round(greedyGain)
  const m = Math.round(mipGain)
  return {
    animationDuration: 420,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'none' },
      backgroundColor: '#FAF8F4',
      borderColor: HAIRLINE,
      borderWidth: 1,
      extraCssText: 'box-shadow:none;border-radius:2px;',
      textStyle: { color: INK, fontSize: 12, fontFamily: UI_FONT },
      formatter: (params: Array<{ name: string; value: number }>) => {
        const p = params[0]
        return p ? `${p.name}：新增 <b>+${intFmt.format(p.value)}</b> 人` : ''
      },
    },
    grid: { left: 4, right: 74, top: 6, bottom: 4, containLabel: true },
    xAxis: {
      type: 'value',
      min: 0,
      splitNumber: 3,
      axisLine: { show: true, lineStyle: { color: HAIRLINE, width: 1 } },
      axisTick: { show: false },
      splitLine: { show: false },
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
      axisLine: { show: true, lineStyle: { color: INK, width: 1 } },
      axisLabel: {
        color: INK_2,
        fontSize: 12.5,
        fontWeight: 600,
        fontFamily: UI_FONT,
      },
    },
    series: [{
      type: 'bar',
      barWidth: 20,
      data: [
        { value: g, itemStyle: { color: STONE, borderRadius: 0 } },
        { value: m, itemStyle: { color: PINE, borderRadius: 0 } },
      ],
      label: {
        show: true,
        position: 'right',
        distance: 8,
        color: INK,
        fontSize: 13.5,
        fontWeight: 700,
        fontFamily: NUM_FONT,
        formatter: (p: { value: number }) => `+${intFmt.format(p.value)} 人`,
      },
    }],
  }
}

const OFFLINE_EVAL = {
  arms: ['自由调用工具', '基础流程', '本系统流程'],
  pass: [0, 53.3, 86.7],
}

function offlineOption() {
  return {
    animationDuration: 420,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'none' },
      backgroundColor: '#FAF8F4',
      borderColor: HAIRLINE,
      borderWidth: 1,
      extraCssText: 'box-shadow:none;border-radius:2px;',
      textStyle: { color: INK, fontSize: 12, fontFamily: UI_FONT },
      formatter: (params: Array<{ name: string; value: number }>) => {
        const p = params[0]
        return p ? `${p.name}：通过率 <b>${p.value}%</b>` : ''
      },
    },
    grid: { left: 6, right: 12, top: 24, bottom: 4, containLabel: true },
    xAxis: {
      type: 'category',
      data: OFFLINE_EVAL.arms,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: INK, width: 1 } },
      axisLabel: { color: INK_2, fontSize: 12, fontWeight: 600, fontFamily: UI_FONT },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 100,
      interval: 50,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: FAINT_SPLIT, type: 'dashed' } },
      axisLabel: { color: INK_3, fontSize: 11, fontFamily: NUM_FONT, formatter: '{value}%' },
    },
    series: [{
      type: 'bar',
      barWidth: 36,
      data: OFFLINE_EVAL.pass.map((v, i) => ({
        value: v,
        itemStyle: {
          color: i === 2 ? PINE : i === 1 ? STONE_MID : STONE,
          borderRadius: 0,
        },
      })),
      label: {
        show: true,
        position: 'top',
        distance: 5,
        color: INK,
        fontSize: 13,
        fontWeight: 700,
        fontFamily: NUM_FONT,
        formatter: '{c}%',
      },
    }],
  }
}

type ShelterShift = {
  shelterId: string
  name: string
  damagedLoad: number
  recoveredLoad: number
  delta: number
  utilization: number | null
  expanded: boolean
}

function computeTopShifts(
  layers: ResultLayer[] | undefined,
  shelterById: Map<string, ShelterRecord>,
  selectedSet: Set<string>,
): ShelterShift[] {
  if (!layers?.length) return []
  const damagedRows = layers.find((l) => l.layer_id === 'shelter_utilization_damaged')?.rows ?? []
  const recoveredRows = layers.find((l) => l.layer_id === 'shelter_utilization_recovered')?.rows ?? []
  if (!damagedRows.length || !recoveredRows.length) return []

  const dmgMap = new Map(damagedRows.map((r) => [r.shelter_id, r]))
  const recMap = new Map(recoveredRows.map((r) => [r.shelter_id, r]))
  const ids = new Set<string>([...dmgMap.keys(), ...recMap.keys()])

  const shifts: ShelterShift[] = []
  for (const id of ids) {
    const dmg = dmgMap.get(id)
    const rec = recMap.get(id)
    const damagedLoad = num(dmg?.load_persons) ?? 0
    const recoveredLoad = num(rec?.load_persons) ?? 0
    const delta = recoveredLoad - damagedLoad
    if (Math.abs(delta) < 1) continue
    shifts.push({
      shelterId: id,
      name: shelterById.get(id)?.name ?? id,
      damagedLoad,
      recoveredLoad,
      delta,
      utilization: num(rec?.utilization),
      expanded: selectedSet.has(id),
    })
  }
  return shifts.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 6)
}

function EmptyState({ hasAssess }: { hasAssess: boolean }) {
  const setPage = useWorkspace((s) => s.setPage)
  return (
    <section className="rp-empty-dossier">
      <div className="rp-empty-copy">
        <span className="rp-kicker">{hasAssess ? '02 / 待执行受灾恢复推演' : '待生成规划简报'}</span>
        <h2>{hasAssess ? '已完成基线评估，尚未生成恢复方案' : '还没有恢复方案'}</h2>
        <p>
          {hasAssess
            ? '现状覆盖诊断已就绪。请返回「① 规划」在地图上指定因灾停用的避难场所，并点击「生成恢复方案」，此处将自动汇编三阶段对比与全局优化审计简报。'
            : '请先前往「① 规划」沙盘，依次完成看现状、模拟受灾与一键恢复推演；求解完成后，此处将生成完整规划效果简报。'}
        </p>
        <button type="button" className="rp-cta-btn" onClick={() => setPage('plan')}>
          <ArrowLeft size={14} /> {hasAssess ? '返回规划完成恢复推演' : '去规划'}
        </button>
      </div>
      <ol className="rp-step-guide" aria-label="推演流程说明">
        <li className={hasAssess ? 'is-done' : ''}>
          <span className="step-num num">01</span>
          <div>
            <strong>看现状 · 步行可达诊断</strong>
            <span>计算指定步行阈值与需求比例下的现状覆盖基线</span>
          </div>
        </li>
        <li>
          <span className="step-num num">02</span>
          <div>
            <strong>模拟受灾 · 标记停用点位</strong>
            <span>在地图点选或自动选取高负荷避难场所模拟中断</span>
          </div>
        </li>
        <li>
          <span className="step-num num">03</span>
          <div>
            <strong>一键恢复 · 预算内全局优化</strong>
            <span>HiGHS 求解器在候选扩容组合中求取全局最优方案</span>
          </div>
        </li>
      </ol>
    </section>
  )
}

function AssessOnly({
  turn,
  conditionsLabel,
  onOpenEvidence,
}: {
  turn: TurnEnvelope
  conditionsLabel: string
  onOpenEvidence: ResultsPageProps['onOpenEvidence']
}) {
  const served = num(turn.metrics?.served_demand)
  const total = num(turn.metrics?.total_demand)
  const coverage = num(turn.metrics?.coverage_ratio)
  const walk = num(turn.metrics?.weighted_walk_time_min)

  return (
    <section className="rp-assess-section">
      <div className="rp-assess-head">
        <div>
          <span className="rp-kicker">01 / 辖区现状覆盖诊断</span>
          <h1>现状评估</h1>
          <p>{conditionsLabel} 情景下的路网可达分配基线</p>
        </div>
        {turn.result_id && (
          <button type="button" className="rp-audit-btn" onClick={() => onOpenEvidence(turn.result_id ?? null)}>
            <ShieldCheck size={15} />
            <span>查看求解审计证据</span>
            <ArrowUpRight size={13} className="rp-audit-cta" />
          </button>
        )}
      </div>

      <div className="rp-facts" style={{ borderTop: '1px solid var(--dx-line)' }}>
        <div className="rp-fact">
          <span className="rp-fact-overline">当前已服务人数</span>
          <b className="rp-fact-figure num">{served !== null ? intFmt.format(Math.round(served)) : '—'} 人</b>
          <span className="rp-fact-sub">{total !== null ? `辖区总避难需求 ${intFmt.format(Math.round(total))} 人` : '路网可达容量上限内分配'}</span>
        </div>
        <div className="rp-fact">
          <span className="rp-fact-overline">需求覆盖率</span>
          <b className="rp-fact-figure tone-pine num">{pct(coverage)}</b>
          <span className="rp-fact-sub">{conditionsLabel}</span>
        </div>
        <div className="rp-fact">
          <span className="rp-fact-overline">加权平均步行用时</span>
          <b className="rp-fact-figure num">{walk !== null ? `${walk.toFixed(1)} 分钟` : '—'}</b>
          <span className="rp-fact-sub">按实际获配避难居民人数加权</span>
        </div>
      </div>
    </section>
  )
}

function RecoveryResults({
  turn,
  shelters,
  layers,
  onOpenEvidence,
}: {
  turn: TurnEnvelope
  shelters: ShelterRecord[]
  layers?: ResultLayer[]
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
  const stageCount = turn.composite?.stages?.length ?? 6

  const greedy = comp.greedy_comparison ?? turn.greedy_comparison
  const greedyServed = num(greedy?.greedy_served_demand) ?? num(greedy?.served_demand)
  const mipServed = num(greedy?.mip_served_demand) ?? (greedy ? recovered : null)
  const showGreedy = greedy?.status !== 'unavailable' && greedyServed !== null && mipServed !== null
  const recoveryRatio = num(comp.recovery_ratio?.value)

  const selected = useMemo(
    () => (comp.selected_option_ids ?? comp.recovered?.selected_option_ids ?? []).map(stripOptionPrefix),
    [comp.recovered?.selected_option_ids, comp.selected_option_ids],
  )
  const selectedSet = useMemo(() => new Set(selected), [selected])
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

  const topShifts = useMemo(
    () => computeTopShifts(layers, shelterById, selectedSet),
    [layers, shelterById, selectedSet],
  )
  const maxShiftAbs = useMemo(
    () => Math.max(...topShifts.map((s) => Math.abs(s.delta)), 1),
    [topShifts],
  )

  const animatedGain = useCountUp(gain)

  // Honest 0-origin axis scale for the horizontal service ledger
  const rawMax = Math.max(baseline, damaged, recovered, 1)
  const axisMax = Math.ceil((rawMax * 1.06) / 100) * 100
  const baselinePct = Math.min(100, Math.max(0, (baseline / axisMax) * 100))
  const damagedPct = Math.min(100, Math.max(0, (damaged / axisMax) * 100))
  const recoveredPct = Math.min(100, Math.max(0, (recovered / axisMax) * 100))
  const lossPct = Math.max(0, baselinePct - damagedPct)
  const gainPct = Math.max(0, recoveredPct - damagedPct)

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
      {/* (1) Headline statement + 0-origin 3-state Service Ledger */}
      <section className="rp-lead">
        <div className="rp-lead-copy">
          <div className="rp-kicker">
            <span>01 / 核心安置成效</span>
            {damagedNames.length > 0 && (
              <span className="rp-kicker-damage">· {damagedNames.join('、')} 受灾停用</span>
            )}
            {budget !== null && (
              <span className="rp-kicker-meta">· 预算 {budget} 单位</span>
            )}
          </div>

          <h1 className="rp-headline">
            恢复后可多安置{' '}
            <span className={`rp-headline-gain num ${gain <= 0 ? 'is-zero' : ''}`}>
              +{intFmt.format(Math.round(animatedGain))}
            </span>{' '}
            人
          </h1>

          <p className="rp-sublead">
            {loss > 0.5
              ? `受灾停用造成服务能力下降 ${intFmt.format(Math.round(loss))} 人；经全局优化选中 ${selected.length} 处扩容项目后，总安置规模由 ${intFmt.format(Math.round(damaged))} 人恢复至 ${intFmt.format(Math.round(recovered))} 人。`
              : `受灾点位周边尚有余量承接转移需求；经预算内全局优化扩容 ${selected.length} 处场所后，总安置规模由 ${intFmt.format(Math.round(damaged))} 人提升至 ${intFmt.format(Math.round(recovered))} 人。`}
          </p>
        </div>

        <div className="rp-ledger" aria-label="灾前、受灾后、恢复后服务人数账本">
          <div className="rp-ledger-head">
            <strong>三阶段服务能力账本（0 起算标尺）</strong>
            <span>{total !== null ? `辖区总避难需求 ${intFmt.format(Math.round(total))} 人` : '单位：人'}</span>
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
                    title={`受灾减员 −${intFmt.format(Math.round(loss))} 人`}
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

      {/* (2) Three Precise Facts Strip */}
      <section className="rp-facts" aria-label="关键核验指标">
        <div className="rp-fact">
          <span className="rp-fact-overline">
            {recoveryRatio !== null ? '挽回受灾损失' : '恢复后覆盖率'}
          </span>
          <b className="rp-fact-figure tone-pine num">
            {recoveryRatio !== null
              ? `${ratioFmt.format(recoveryRatio * 100)}%`
              : total !== null && total > 0
                ? pct(recovered / total)
                : '—'}
          </b>
          <span className="rp-fact-sub">
            {recoveryRatio !== null
              ? `受灾减员 ${intFmt.format(Math.round(Math.max(0, loss)))} 人 → 恢复新增 +${intFmt.format(Math.round(gain))} 人`
              : comp.recovery_ratio?.reason_code === 'NO_DAMAGE_SERVICE_LOSS'
                ? '受灾后无净减员，按辖区总需求折算覆盖比例'
                : '恢复后已服务人数占总避难需求比例'}
          </span>
        </div>

        <div className="rp-fact">
          <span className="rp-fact-overline">确定性约束核验</span>
          <button
            type="button"
            className={`rp-audit-btn ${allChecksPassed ? '' : 'has-warn'}`}
            onClick={() => onOpenEvidence(turn.result_id ?? null)}
          >
            <ShieldCheck size={16} />
            <span className="num">{checks.length ? `${passed}/${checks.length} 项校验通过` : '查看校验详情'}</span>
            <span className="rp-audit-cta">审计明细 →</span>
          </button>
          <span className="rp-fact-sub">容量上界 · 预算红线 · 阶段一致性逐项核验</span>
        </div>

        <div className="rp-fact">
          <span className="rp-fact-overline">计算用时</span>
          <b className="rp-fact-figure num">{runMs !== null ? `${(runMs / 1000).toFixed(1)}s` : '—'}</b>
          <span className="rp-fact-sub">{stageCount} 步确定性恢复流程 · HiGHS 精确求解</span>
        </div>
      </section>

      {/* (3) Global MIP vs Greedy + (5) Selected Expansion Table */}
      <div className={`rp-mid-grid ${topShifts.length === 0 ? 'is-last-main' : ''}`}>
        <section className="rp-col-left">
          <span className="rp-kicker">02 / 预算分配策略对照</span>
          <div className="rp-sec-head">
            <h3>同样预算，两种挑选方法新增安置人数</h3>
            {budget !== null && <span className="rp-sec-caption num">预算上限 {budget} 单位</span>}
          </div>

          {showGreedy ? (
            <>
              <ReactECharts
                option={greedyOption(Math.max(0, greedyServed! - damaged), Math.max(0, mipServed! - damaged))}
                style={{ height: 108 }}
                notMerge
              />
              <p className="rp-conclusion">
                {mipServed! - greedyServed! > 0.5 ? (
                  <>
                    全局优化多服务 <b className="num">{intFmt.format(Math.round(mipServed! - greedyServed!))}</b> 人
                    <span className="rp-conclusion-sub">
                      {showOptionDiff
                        ? `逐个挑选：${greedyIds.map((id) => shelterById.get(id)?.name ?? id).join('、')} · 全局组合：${selected.map((id) => shelterById.get(id)?.name ?? id).join('、')}`
                        : '联合权衡空间覆盖重叠与预算余量，避免单项高性价比项目挤占组合空间'}
                    </span>
                  </>
                ) : (
                  <>
                    本次两种方法选出的结果相同
                    <span className="rp-conclusion-sub">
                      当前预算与候选规模下，逐个挑选的贪心解恰与全局整数规划最优解一致
                    </span>
                  </>
                )}
              </p>
            </>
          ) : (
            <p className="rp-muted-note">本次结果没有返回贪心对照数据。</p>
          )}
        </section>

        <section className="rp-col-right">
          <span className="rp-kicker">03 / 扩容工程清单</span>
          <div className="rp-sec-head">
            <h3>本次选中的扩容场所</h3>
            {totalCost !== null && (
              <span className="rp-sec-caption num">
                动用成本 {totalCost}{budget !== null ? ` / ${budget}` : ''} 单位
              </span>
            )}
          </div>

          {selected.length ? (
            <table className="rp-table">
              <thead>
                <tr>
                  <th>场所</th>
                  <th className="is-num">原容量</th>
                  <th className="is-num">扩容</th>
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
                            <MapPin size={12} />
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
            <p className="rp-muted-note">当前预算约束下无满足条件的扩容项目。</p>
          )}
        </section>
      </div>

      {/* (4) Per-Shelter Load Shifts (only when result layers are available) */}
      {topShifts.length > 0 && (
        <section className="rp-shifts">
          <span className="rp-kicker">04 / 场所负荷重分配明细</span>
          <div className="rp-sec-head">
            <h3>受灾后 → 恢复后 负载变化最大的场所</h3>
            <div className="rp-shift-legend">
              <span><i className="up" />扩容或承接新增</span>
              <span><i className="down" />分流减压</span>
            </div>
          </div>

          <table className="rp-table rp-shifts-table">
            <thead>
              <tr>
                <th>避难场所</th>
                <th className="is-num">受灾后 → 恢复后（人）</th>
                <th className="rp-shift-bar-cell">变化幅度</th>
                <th className="is-num">净变化</th>
                <th className="is-num">恢复后负载率</th>
              </tr>
            </thead>
            <tbody>
              {topShifts.map((row) => {
                const up = row.delta >= 0
                const barW = Math.max(3, (Math.abs(row.delta) / maxShiftAbs) * 100)
                const hasShelter = shelterById.has(row.shelterId)
                return (
                  <tr key={row.shelterId}>
                    <td>
                      {hasShelter ? (
                        <button type="button" className="rp-shelter-jump" onClick={() => jumpToShelter(row.shelterId)} title="在地图中定位该场所">
                          <span>{row.name}</span>
                          <MapPin size={12} />
                        </button>
                      ) : (
                        <span>{row.name}</span>
                      )}
                      {row.expanded && <span className="rp-tag-exp">扩容</span>}
                    </td>
                    <td className="is-num num">
                      {intFmt.format(Math.round(row.damagedLoad))} → {intFmt.format(Math.round(row.recoveredLoad))}
                    </td>
                    <td className="rp-shift-bar-cell">
                      <div className="rp-shift-track">
                        <div className={`rp-shift-fill ${up ? 'up' : 'down'}`} style={{ width: `${barW}%` }} />
                      </div>
                    </td>
                    <td className={`is-num num rp-delta-text ${up ? 'up' : 'down'}`}>
                      {up ? `+${intFmt.format(Math.round(row.delta))}` : `−${intFmt.format(Math.round(Math.abs(row.delta)))}`}
                    </td>
                    <td className="is-num num">
                      {row.utilization !== null ? pct(row.utilization, 0) : '—'}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      )}
    </>
  )
}

export function ResultsPage({ shelters, layers, onOpenEvidence }: ResultsPageProps) {
  const messages = useWorkspace((s) => s.messages)
  const walkMin = useWorkspace((s) => s.walkMin ?? DEFAULT_WALK_MIN)
  const demandRatio = useWorkspace((s) => s.demandRatio ?? DEFAULT_DEMAND_RATIO)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)

  const recoveryTurn = latestTurn(messages, isRecoveryTurn)
  const assessTurn = latestTurn(messages, isAssessTurn)
  const activeTurn = recoveryTurn ?? assessTurn

  const parsedCond = parsePromptConditions(activeTurn?.user_text)
  const effectiveWalk = parsedCond.walkMin ?? recoveryPlan?.walkMin ?? walkMin
  const effectiveRatio = parsedCond.demandRatio ?? recoveryPlan?.demandRatio ?? demandRatio
  const conditionsLabel = formatConditions(effectiveWalk, effectiveRatio)

  return (
    <main className="dx-results rp-briefing" aria-label="方案效果">
      <div className="rp-sheet">
        <header className="rp-masthead">
          <div className="rp-masthead-left">
            <span className="rp-doc-code">
              {recoveryTurn ? 'ShelterPlan · 灾后恢复规划简报' : assessTurn ? 'ShelterPlan · 现状覆盖诊断简报' : 'ShelterPlan · 方案效果简报'}
            </span>
            <span className="rp-sep" aria-hidden="true" />
            <span className="rp-doc-meta">{conditionsLabel}</span>
          </div>
          <button type="button" className="rp-back-btn" onClick={() => setPage('plan')}>
            <ArrowLeft size={13} /> 返回规划沙盘
          </button>
        </header>

        {recoveryTurn ? (
          <RecoveryResults
            turn={recoveryTurn}
            shelters={shelters}
            layers={layers}
            onOpenEvidence={onOpenEvidence}
          />
        ) : (
          <>
            {assessTurn && (
              <AssessOnly
                turn={assessTurn}
                conditionsLabel={conditionsLabel}
                onOpenEvidence={onOpenEvidence}
              />
            )}
            <EmptyState hasAssess={Boolean(assessTurn)} />
          </>
        )}

        {/* (6) Clearly labelled Offline Evaluation appendix */}
        <section className="rp-offline" aria-label="离线评测对照">
          <div className="rp-offline-head">
            <div className="rp-offline-title">
              <span className="rp-stamp">离线评测</span>
              <h3>为什么要用结构化流程？</h3>
            </div>
            <span className="rp-offline-meta">离线评测 · 15 道规划题 · 同一个 2B 本地模型（固定基准实验）</span>
          </div>
          <div className="rp-offline-body">
            <ReactECharts option={offlineOption()} style={{ height: 150 }} notMerge />
            <ul className="rp-offline-stats">
              <li>
                <b className="num">0% → 86.7%</b>
                <div>
                  <strong>任务通过率</strong>
                  <span>确定性图编排与约束守卫消除工具误调</span>
                </div>
              </li>
              <li>
                <b className="num">−69.7%</b>
                <div>
                  <strong>Token 消耗</strong>
                  <span>仅在语义抽取与简报生成阶段调用模型</span>
                </div>
              </li>
              <li>
                <b className="num">2.5×</b>
                <div>
                  <strong>响应速度</strong>
                  <span>省去多轮无效试错与重复工具往返</span>
                </div>
              </li>
            </ul>
          </div>
        </section>
      </div>
    </main>
  )
}
