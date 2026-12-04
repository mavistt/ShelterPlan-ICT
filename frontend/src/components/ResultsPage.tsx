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
const INK_2 = '#383D47'
const INK_3 = '#5A5F6A'
const PINE = '#0E7A65'
const NEUTRAL_BAR = '#C7CBD3'
const HAIRLINE = 'rgba(21, 23, 28, 0.22)'

const ratioFmt = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
})

function isStressTurn(turn: TurnEnvelope): boolean {
  return turn.status === 'SUCCEEDED' && (turn.task_type === 'stress_test' || turn.intent === 'stress_test')
}

function useCountUp(target: number, duration = 600): number {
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
    animationDuration: 380,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'none' },
      backgroundColor: '#FFFFFF',
      borderColor: HAIRLINE,
      borderWidth: 1,
      extraCssText: 'box-shadow:none;border-radius:3px;',
      textStyle: { color: INK, fontSize: 12.5, fontFamily: UI_FONT },
      formatter: (params: Array<{ name: string; value: number }>) => {
        const p = params[0]
        return p ? `${p.name}：新增安置 <b>+${intFmt.format(p.value)}</b> 人` : ''
      },
    },
    grid: { left: 4, right: 82, top: 8, bottom: 6, containLabel: true },
    xAxis: {
      type: 'value',
      min: 0,
      splitNumber: 3,
      axisLine: { show: true, lineStyle: { color: HAIRLINE, width: 1 } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: {
        color: INK_3,
        fontSize: 11.5,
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
        fontSize: 13.5,
        fontWeight: 600,
        fontFamily: UI_FONT,
      },
    },
    series: [{
      type: 'bar',
      barWidth: 24,
      data: [
        { value: g, itemStyle: { color: NEUTRAL_BAR, borderRadius: [0, 2, 2, 0] } },
        { value: m, itemStyle: { color: PINE, borderRadius: [0, 2, 2, 0] } },
      ],
      label: {
        show: true,
        position: 'right',
        distance: 8,
        color: INK,
        fontSize: 14.5,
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
    <section className="rp-empty-box">
      <h2>{hasDiagnostic ? '尚未生成恢复方案' : '还没有恢复方案'}</h2>
      <p>
        {hasDiagnostic
          ? '可在「① 规划」切换到「恢复规划」，选择预算并运行，此处将展示灾前、受灾后与恢复后的完整对比。'
          : '前往「① 规划」运行「恢复规划」，即可一键生成受灾前后的安置人数对比、全局优化增益与扩容清单。'}
      </p>
      <button type="button" className="rp-cta-btn" onClick={() => setPage('plan')}>
        <ArrowLeft size={15} /> {hasDiagnostic ? '去生成恢复方案' : '去规划'}
      </button>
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
  const served = num(turn.metrics?.served_demand)
  const total = num(turn.metrics?.total_demand)
  const coverage = num(turn.metrics?.coverage_ratio)
  const walk = num(turn.metrics?.weighted_walk_time_min)

  return (
    <section className="rp-diag-section">
      <div className="rp-diag-head">
        <div>
          <h1>{isStress ? '受灾模拟结果' : '现状评估'}</h1>
          <p>{conditionsLabel} 情景</p>
        </div>
        {turn.result_id && (
          <button type="button" className="rp-audit-btn" onClick={() => onOpenEvidence(turn.result_id ?? null)}>
            <ShieldCheck size={16} />
            <span>查看校验明细</span>
            <ArrowUpRight size={14} className="rp-audit-cta" />
          </button>
        )}
      </div>

      <div className="rp-facts" style={{ borderTop: '1px solid var(--dx-line)' }}>
        <div className="rp-fact">
          <span className="rp-fact-label">可安置人数</span>
          <b className="rp-fact-figure num">{served !== null ? intFmt.format(Math.round(served)) : '—'} 人</b>
          <span className="rp-fact-sub">{total !== null ? `总避难需求 ${intFmt.format(Math.round(total))} 人` : '容量上限内分配'}</span>
        </div>
        <div className="rp-fact">
          <span className="rp-fact-label">需求覆盖率</span>
          <b className="rp-fact-figure tone-pine num">{pct(coverage)}</b>
          <span className="rp-fact-sub">{conditionsLabel}</span>
        </div>
        <div className="rp-fact">
          <span className="rp-fact-label">平均步行时间</span>
          <b className="rp-fact-figure num">{walk !== null ? `${walk.toFixed(1)} 分钟` : '—'}</b>
          <span className="rp-fact-sub">按已安置人数加权</span>
        </div>
      </div>
    </section>
  )
}

function RecoveryResults({
  turn,
  shelters,
  onOpenEvidence,
}: {
  turn: TurnEnvelope
  shelters: ShelterRecord[]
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
  const totalCost = num(comp.recovered?.total_cost_units)
  const budget = num(comp.budget_units) ?? num(comp.recovered?.budget_units) ?? recoveryPlan?.budget ?? null

  const rawGreedyIds = (greedy?.selected_option_ids ?? greedy?.greedy_selected_option_ids) as unknown
  const greedyIds = Array.isArray(rawGreedyIds)
    ? rawGreedyIds.filter((x): x is string => typeof x === 'string').map(stripOptionPrefix)
    : []
  const showOptionDiff = greedyIds.length > 0 && selected.length > 0 && greedyIds.join(',') !== selected.join(',')

  const animatedGain = useCountUp(gain)

  // Honest 0-origin axis scale for 灾前 -> 受灾后 -> 恢复后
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
      {/* (1) Headline +N 人 + 灾前→受灾后→恢复后 zero-based bars */}
      <section className="rp-lead">
        <div className="rp-lead-copy">
          <h1 className="rp-headline">
            恢复后可多安置{' '}
            <span className={`rp-headline-gain num ${gain <= 0 ? 'is-zero' : ''}`}>
              +{intFmt.format(Math.round(animatedGain))}
            </span>{' '}
            人
          </h1>

          <p className="rp-sublead">
            {loss > 0.5
              ? `受灾后服务人数减少 ${intFmt.format(Math.round(loss))} 人；扩容 ${selected.length} 处场所后，安置规模从 ${intFmt.format(Math.round(damaged))} 人提升至 ${intFmt.format(Math.round(recovered))} 人。`
              : `受灾场所周边尚有余量承接需求；扩容 ${selected.length} 处场所后，安置规模从 ${intFmt.format(Math.round(damaged))} 人进一步提升至 ${intFmt.format(Math.round(recovered))} 人。`}
          </p>
        </div>

        <div className="rp-ledger" aria-label="灾前、受灾后、恢复后服务人数对比">
          <div className="rp-ledger-head">
            <strong>灾前 → 受灾后 → 恢复后 安置人数（从 0 起算）</strong>
            <span>{total !== null ? `总需求 ${intFmt.format(Math.round(total))} 人` : '单位：人'}</span>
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

      {/* (2) Three Crisp Facts */}
      <section className="rp-facts" aria-label="关键指标">
        <div className="rp-fact">
          <span className="rp-fact-label">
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
              ? `受灾减少 ${intFmt.format(Math.round(Math.max(0, loss)))} 人，恢复新增 ${intFmt.format(Math.round(gain))} 人`
              : '恢复后安置人数占总避难需求比例'}
          </span>
        </div>

        <div className="rp-fact">
          <span className="rp-fact-label">结果校验</span>
          <button
            type="button"
            className={`rp-audit-btn ${allChecksPassed ? '' : 'has-warn'}`}
            onClick={() => onOpenEvidence(turn.result_id ?? null)}
          >
            <ShieldCheck size={16} />
            <span className="num">{checks.length ? `${passed}/${checks.length} 项校验通过` : '查看校验详情'}</span>
            <span className="rp-audit-cta">查看明细 →</span>
          </button>
          <span className="rp-fact-sub">容量上限与预算约束逐项自动核验</span>
        </div>

        <div className="rp-fact">
          <span className="rp-fact-label">计算用时</span>
          <b className="rp-fact-figure num">{runMs !== null ? `${(runMs / 1000).toFixed(1)}s` : '—'}</b>
          <span className="rp-fact-sub">自动完成评估、模拟与全局求解</span>
        </div>
      </section>

      {/* (3) 全局优化 vs 逐个挑选 + (4) 扩容清单 */}
      <div className="rp-mid-grid">
        <section className="rp-col-left">
          <div className="rp-sec-head">
            <h3>全局优化 vs 逐个挑选</h3>
            {budget !== null && <span className="rp-sec-caption num">同样 {budget} 单位预算</span>}
          </div>

          {showGreedy ? (
            <>
              <ReactECharts
                option={greedyOption(Math.max(0, greedyServed! - damaged), Math.max(0, mipServed! - damaged))}
                style={{ height: 118 }}
                notMerge
              />
              <p className="rp-conclusion">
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
            </>
          ) : (
            <p className="rp-muted-note">本次结果没有返回贪心对照数据。</p>
          )}
        </section>

        <section className="rp-col-right">
          <div className="rp-sec-head">
            <h3>扩容清单</h3>
            {totalCost !== null && (
              <span className="rp-sec-caption num">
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
        </section>
      </div>
    </>
  )
}

export function ResultsPage({ shelters, onOpenEvidence }: ResultsPageProps) {
  const messages = useWorkspace((s) => s.messages)
  const walkMin = useWorkspace((s) => s.walkMin ?? DEFAULT_WALK_MIN)
  const demandRatio = useWorkspace((s) => s.demandRatio ?? DEFAULT_DEMAND_RATIO)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])

  const recoveryTurn = latestTurn(messages, isRecoveryTurn)
  const diagTurn = latestTurn(messages, (t) => isAssessTurn(t) || isStressTurn(t))
  const activeTurn = recoveryTurn ?? diagTurn

  const parsedCond = parsePromptConditions(activeTurn?.user_text)
  const effectiveWalk = parsedCond.walkMin ?? recoveryPlan?.walkMin ?? walkMin
  const effectiveRatio = parsedCond.demandRatio ?? recoveryPlan?.demandRatio ?? demandRatio
  const conditionsLabel = formatConditions(effectiveWalk, effectiveRatio)

  const damagedNames = (recoveryPlan?.damagedIds ?? []).map((id) => shelterById.get(id)?.name ?? id)
  const budget = num(recoveryTurn?.composite?.comparison?.budget_units)
    ?? num(recoveryTurn?.composite?.comparison?.recovered?.budget_units)
    ?? recoveryPlan?.budget
    ?? null

  return (
    <main className="dx-results rp-briefing" aria-label="方案效果">
      <div className="rp-sheet">
        <div className="rp-main-stack">
          <header className="rp-masthead">
            <div className="rp-masthead-left">
              <span className="rp-doc-title">
                {recoveryTurn ? '灾后恢复方案效果' : diagTurn ? (isStressTurn(diagTurn) ? '受灾模拟结果' : '现状评估结果') : '方案效果'}
              </span>
              {recoveryTurn && damagedNames.length > 0 && (
                <>
                  <span className="rp-sep" aria-hidden="true" />
                  <span className="rp-damage-tag">{damagedNames.join('、')} 受灾停用</span>
                </>
              )}
              {recoveryTurn && budget !== null && (
                <>
                  <span className="rp-sep" aria-hidden="true" />
                  <span>预算 {budget} 单位</span>
                </>
              )}
              <span className="rp-sep" aria-hidden="true" />
              <span className="rp-doc-cond">{conditionsLabel}</span>
            </div>
            <button type="button" className="rp-back-btn" onClick={() => setPage('plan')}>
              <ArrowLeft size={13} /> 返回规划
            </button>
          </header>

          {recoveryTurn ? (
            <RecoveryResults
              turn={recoveryTurn}
              shelters={shelters}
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

        {/* Plain-Chinese slim offline evaluation strip (no chart) */}
        <footer className="rp-eval-strip" aria-label="AI 助手可靠性离线测试">
          <span className="rp-eval-title">AI 助手可靠性（离线测试）</span>
          <p className="rp-eval-sentence">
            同一个 2B 小模型做 15 道规划题：让它自由调用工具，做对 0 道；按本系统的固定流程执行，做对{' '}
            <strong className="num">13 道（86.7%）</strong>，同时少用约{' '}
            <strong className="num">70%</strong> 的 token、快 <strong className="num">2.5 倍</strong>。
          </p>
        </footer>
      </div>
    </main>
  )
}
