import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle, ArrowRight, ChevronDown, Crosshair, LoaderCircle, X,
} from 'lucide-react'
import type { AssignmentRow, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import { WALK_MIN_OPTIONS, useWorkspace, type PlanTab } from '../state/workspace'
import { humanizeText } from './AgentCopilot'
import {
  BUDGET_PRESETS, buildAssessPrompt, buildRecoveryPrompt, buildStressPrompt,
  intFmt, isAssessTurn, isRecoveryTurn, isStressTurn, latestTurn, num,
  parsePromptConditions, pct, pickCandidates, pickMostLoadedShelter,
} from '../utils/plan'

type Props = {
  region: RegionMetadata
  shelters: ShelterRecord[]
  ready: boolean
  sessionError: string | null
  submitting: boolean
  demoRunning?: boolean
  localError: string | null
  resultRows: AssignmentRow[]
  onRun: (prompt: string, options?: { fresh?: boolean }) => Promise<TurnEnvelope | null>
  onFetchResultRows: (resultId: string) => Promise<AssignmentRow[]>
}

const TABS: Array<{ id: PlanTab; label: string }> = [
  { id: 'assess', label: '现状评估' },
  { id: 'damage', label: '受灾模拟' },
  { id: 'recover', label: '恢复规划' },
]

function turnNotice(turn: TurnEnvelope | null, shelterById: Map<string, ShelterRecord>): string | null {
  if (!turn) return null
  if (turn.status === 'NEEDS_CLARIFICATION') {
    return turn.clarification?.question ?? '还需要补充一些条件才能继续计算。'
  }
  if (turn.status === 'FAILED') {
    const err = turn.error
    const msg = typeof err === 'string' ? err : err?.message
    return humanizeText(msg ?? turn.message ?? '计算未成功，请调整条件后重试。', shelterById)
  }
  return null
}

export function PlanPanel({
  region, shelters, ready, sessionError, submitting, demoRunning = false,
  localError, resultRows, onRun, onFetchResultRows,
}: Props) {
  const messages = useWorkspace((s) => s.messages)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const toggleStressedShelter = useWorkspace((s) => s.toggleStressedShelter)
  const setStressedShelterIds = useWorkspace((s) => s.setStressedShelterIds)
  const setRecoveryPlan = useWorkspace((s) => s.setRecoveryPlan)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)
  const flyTo = useWorkspace((s) => s.flyTo)
  const is3D = useWorkspace((s) => s.is3D)
  const walkMin = useWorkspace((s) => s.walkMin)
  const setWalkMin = useWorkspace((s) => s.setWalkMin)
  const demandRatio = useWorkspace((s) => s.demandRatio)
  const setDemandRatio = useWorkspace((s) => s.setDemandRatio)
  const budgetId = useWorkspace((s) => s.budgetId)
  const setBudgetId = useWorkspace((s) => s.setBudgetId)
  const planTab = useWorkspace((s) => s.planTab)
  const setPlanTab = useWorkspace((s) => s.setPlanTab)
  const candsOpen = useWorkspace((s) => s.candidatesExpanded)
  const setCandidatesExpanded = useWorkspace((s) => s.setCandidatesExpanded)

  const [pendingAction, setPendingAction] = useState<'assess' | 'damage' | 'recover' | 'pick' | null>(null)
  const [busyLabel, setBusyLabel] = useState<string | null>(null)

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])

  const assessTurn = latestTurn(messages, isAssessTurn)
  const stressTurn = latestTurn(messages, isStressTurn)
  const recoveryTurn = latestTurn(messages, isRecoveryTurn)
  const lastTurn = latestTurn(messages, () => true)
  const running = submitting || Boolean(busyLabel) || lastTurn?.status === 'RUNNING'

  const budget = BUDGET_PRESETS.find((b) => b.id === budgetId)?.value ?? 6
  const candidates = useMemo(() => pickCandidates(shelters, stressedShelterIds), [shelters, stressedShelterIds])

  // Assess metrics
  const assessServed = num(assessTurn?.metrics?.served_demand)
  const assessCoverage = num(assessTurn?.metrics?.coverage_ratio)
  const parsedAssess = useMemo(() => parsePromptConditions(assessTurn?.user_text), [assessTurn?.user_text])
  const assessWalk = parsedAssess.walkMin ?? walkMin
  const assessRatio = parsedAssess.demandRatio ?? demandRatio
  const assessParamsDirty = Boolean(
    assessTurn && (assessWalk !== walkMin || Math.round(assessRatio * 100) !== Math.round(demandRatio * 100)),
  )

  // Stress simulation metrics
  const stressServed = num(stressTurn?.metrics?.served_demand)
  const stressCoverage = num(stressTurn?.metrics?.coverage_ratio)
  const parsedStress = useMemo(() => parsePromptConditions(stressTurn?.user_text), [stressTurn?.user_text])
  const stressWalk = parsedStress.walkMin ?? walkMin
  const stressRatio = parsedStress.demandRatio ?? demandRatio
  const baselineForLoss = assessServed ?? num(recoveryTurn?.composite?.comparison?.baseline?.served_demand)
  const damageLoss = baselineForLoss !== null && stressServed !== null
    ? Math.max(0, baselineForLoss - stressServed)
    : null

  // Recovery metrics
  const recoveryGain = recoveryTurn?.composite?.comparison
    ? (num(recoveryTurn.composite.comparison.recovered?.optimized_served_demand) ?? 0)
      - (num(recoveryTurn.composite.comparison.damaged?.served_demand) ?? 0)
    : null
  const parsedRecovery = useMemo(() => parsePromptConditions(recoveryTurn?.user_text), [recoveryTurn?.user_text])
  const recWalk = parsedRecovery.walkMin ?? recoveryPlan?.walkMin ?? walkMin
  const recRatio = parsedRecovery.demandRatio ?? recoveryPlan?.demandRatio ?? demandRatio
  const recBudget = num(recoveryTurn?.composite?.comparison?.budget_units)
    ?? num(recoveryTurn?.composite?.comparison?.recovered?.budget_units)
    ?? recoveryPlan?.budget
    ?? budget

  const resultLinkRef = useRef<HTMLButtonElement>(null)
  const recoveryTurnId = recoveryTurn?.turn_id
  useEffect(() => {
    if (recoveryTurnId && planTab === 'recover') {
      resultLinkRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    }
  }, [planTab, recoveryTurnId])

  const computeBaselineIfMissing = async (): Promise<{ turn: TurnEnvelope | null; rows: AssignmentRow[] }> => {
    const existing = latestTurn(useWorkspace.getState().messages, isAssessTurn)
    const parsed = parsePromptConditions(existing?.user_text)
    const matchesParams = Boolean(
      existing
      && (parsed.walkMin ?? walkMin) === walkMin
      && Math.round((parsed.demandRatio ?? demandRatio) * 100) === Math.round(demandRatio * 100),
    )
    if (matchesParams && existing) {
      if (resultRows.length > 0) return { turn: existing, rows: resultRows }
      const rows = existing.result_id ? await onFetchResultRows(existing.result_id) : []
      return { turn: existing, rows }
    }
    setBusyLabel('先计算现状基线…')
    const baseTurn = await onRun(buildAssessPrompt(region.town, walkMin, demandRatio), { fresh: true })
    if (!baseTurn || baseTurn.status !== 'SUCCEEDED') return { turn: baseTurn, rows: [] }
    const rows = baseTurn.result_id ? await onFetchResultRows(baseTurn.result_id) : []
    return { turn: baseTurn, rows }
  }

  const focusShelter = (target: ShelterRecord) => {
    flyTo(target.lon, target.lat, target.shelter_id, 14.4, is3D ? { pitch: 52, bearing: -22, duration: 900 } : undefined)
  }

  const pickMostLoaded = async () => {
    if (!shelters.length || demoRunning || running) return
    if (resultRows.length > 0 || !ready) {
      const target = pickMostLoadedShelter(shelters, resultRows)
      if (!target) return
      setStressedShelterIds([target.shelter_id])
      focusShelter(target)
      return
    }
    setPendingAction('pick')
    setBusyLabel('正在识别高负载场所…')
    try {
      const { rows } = await computeBaselineIfMissing()
      const target = pickMostLoadedShelter(shelters, rows)
      if (!target) return
      setStressedShelterIds([target.shelter_id])
      focusShelter(target)
    } finally {
      setBusyLabel(null)
    }
  }

  const runAssess = async () => {
    if (disabled) return
    setPendingAction('assess')
    setBusyLabel('正在评估覆盖现状…')
    try {
      await onRun(buildAssessPrompt(region.town, walkMin, demandRatio), { fresh: true })
    } finally {
      setBusyLabel(null)
    }
  }

  const runStress = async () => {
    if (disabled || !shelters.length) return
    setPendingAction('damage')
    try {
      const { turn: baseTurn, rows } = await computeBaselineIfMissing()
      if (baseTurn && baseTurn.status !== 'SUCCEEDED') return

      let damagedIds = useWorkspace.getState().stressedShelterIds
      if (!damagedIds.length) {
        const target = pickMostLoadedShelter(shelters, rows.length ? rows : resultRows)
        if (!target) return
        damagedIds = [target.shelter_id]
        setStressedShelterIds(damagedIds)
        focusShelter(target)
      }

      setBusyLabel('正在模拟受灾影响…')
      await onRun(buildStressPrompt(region.town, damagedIds, walkMin, demandRatio), { fresh: true })
    } finally {
      setBusyLabel(null)
    }
  }

  const runRecovery = async () => {
    if (disabled || !shelters.length) return
    setPendingAction('recover')
    try {
      let damagedIds = useWorkspace.getState().stressedShelterIds
      if (!damagedIds.length) {
        const { turn: baseTurn, rows } = await computeBaselineIfMissing()
        if (baseTurn && baseTurn.status !== 'SUCCEEDED') return
        const target = pickMostLoadedShelter(shelters, rows.length ? rows : resultRows)
        if (!target) return
        damagedIds = [target.shelter_id]
        setStressedShelterIds(damagedIds)
        focusShelter(target)
      }

      const nextCandidates = pickCandidates(shelters, damagedIds)
      if (!nextCandidates.length) return
      setRecoveryPlan({
        budget,
        damagedIds: [...damagedIds],
        candidates: nextCandidates,
        walkMin,
        demandRatio,
      })
      setBusyLabel('正在生成恢复方案…')
      await onRun(
        buildRecoveryPrompt(region.town, damagedIds, budget, nextCandidates, walkMin, demandRatio),
        { fresh: true },
      )
    } finally {
      setBusyLabel(null)
    }
  }

  const disabled = !ready || running || demoRunning
  const notice = pendingAction !== null ? turnNotice(lastTurn, shelterById) : null
  const ratioPct = Math.round(demandRatio * 100)
  const sliderFillPct = ((ratioPct - 10) / 30) * 100

  const renderDamagePicker = () => (
    <div className="dx-field">
      <div className="dx-field-head">
        <span>受灾停用场所</span>
        <button
          type="button"
          className="dx-inline-pick"
          disabled={!shelters.length || demoRunning || running}
          onClick={() => void pickMostLoaded()}
        >
          {pendingAction === 'pick' && running
            ? <><LoaderCircle size={12} className="spin" /> 识别中…</>
            : <><Crosshair size={12} /> 选负载最高的一处</>}
        </button>
      </div>
      {stressedShelterIds.length > 0 ? (
        <ul className="dx-damage-list">
          {stressedShelterIds.map((id) => {
            const s = shelterById.get(id)
            return (
              <li key={id}>
                <div className="dx-damage-copy">
                  <span>{s?.name ?? id}</span>
                  {s && <small className="num">容量 {intFmt.format(s.capacity)} 人</small>}
                </div>
                <button
                  type="button"
                  aria-label="移除"
                  disabled={demoRunning || running}
                  onClick={() => toggleStressedShelter(id)}
                >
                  <X size={13} />
                </button>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="dx-picker-empty">
          在地图点选停用场所，或直接运行自动选取最高负载点。
        </p>
      )}
    </div>
  )

  return (
    <aside className="dx-panel" aria-label="规划工作台">
      <div className="dx-fn-tabs-wrap">
        <div className="dx-fn-tabs" role="tablist" aria-label="规划功能">
          {TABS.map((t) => {
            const active = planTab === t.id
            const hasDone = (t.id === 'assess' && Boolean(assessTurn))
              || (t.id === 'damage' && Boolean(stressTurn))
              || (t.id === 'recover' && Boolean(recoveryTurn))
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`dx-fn-tab ${active ? 'active' : ''}`}
                disabled={demoRunning}
                onClick={() => setPlanTab(t.id)}
              >
                <span>{t.label}</span>
                {hasDone && <i className={`dx-fn-dot tone-${t.id}`} aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      </div>

      {sessionError && (
        <div className="dx-alert">
          <AlertCircle size={14} />
          <span>{sessionError}</span>
        </div>
      )}

      <div className="dx-fn-body" role="tabpanel">
        {planTab === 'assess' && (
          <div className="dx-tab-pane">
            <div className="dx-field">
              <div className="dx-field-head">
                <span>步行时间</span>
                <b className="num">{walkMin} 分钟</b>
              </div>
              <div className="dx-walk-seg" role="radiogroup" aria-label="步行时间">
                {WALK_MIN_OPTIONS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={walkMin === m}
                    className={walkMin === m ? 'active' : ''}
                    disabled={demoRunning}
                    onClick={() => setWalkMin(m)}
                  >
                    <span className="num">{m}</span> 分钟
                  </button>
                ))}
              </div>
            </div>

            <div className="dx-field">
              <div className="dx-field-head">
                <span>需求比例</span>
                <b className="num">{ratioPct}%</b>
              </div>
              <input
                type="range"
                className="dx-range"
                style={{ '--dx-fill': `${sliderFillPct}%` } as React.CSSProperties}
                min={10}
                max={40}
                step={5}
                value={ratioPct}
                aria-label="需求比例"
                disabled={demoRunning}
                onChange={(e) => setDemandRatio(Number(e.target.value) / 100)}
              />
              <div className="dx-range-ticks num" aria-hidden="true">
                <span>10%</span>
                <span>20%</span>
                <span>30%</span>
                <span>40%</span>
              </div>
            </div>

            <button
              type="button"
              className={`dx-btn primary tone-assess ${running && pendingAction === 'assess' ? 'is-busy' : ''} ${demoRunning ? 'is-demo-active' : ''}`}
              disabled={disabled}
              onClick={() => void runAssess()}
            >
              {running && pendingAction === 'assess'
                ? <><LoaderCircle size={15} className="spin" /> {busyLabel ?? '计算中…'}</>
                : demoRunning
                  ? (submitting ? <><LoaderCircle size={15} className="spin" /> 演示评估中…</> : '自动演示中')
                  : assessTurn ? '重新评估' : '开始评估'}
            </button>

            {assessTurn && assessServed !== null && (
              <div className="dx-kpi-line is-assess">
                <b className="num">{pct(assessCoverage)}</b>
                <span>
                  已服务 <em className="num">{intFmt.format(assessServed)}</em> 人 · {assessWalk}分/{Math.round(assessRatio * 100)}%
                  {assessParamsDirty ? '（条件已调）' : ''}
                </span>
              </div>
            )}
          </div>
        )}

        {planTab === 'damage' && (
          <div className="dx-tab-pane">
            {renderDamagePicker()}

            <button
              type="button"
              className={`dx-btn primary tone-damage ${running && pendingAction === 'damage' ? 'is-busy' : ''} ${demoRunning ? 'is-demo-active' : ''}`}
              disabled={disabled || !shelters.length}
              onClick={() => void runStress()}
            >
              {running && pendingAction === 'damage'
                ? <><LoaderCircle size={15} className="spin" /> {busyLabel ?? '模拟中…'}</>
                : demoRunning
                  ? (submitting ? <><LoaderCircle size={15} className="spin" /> 演示推演中…</> : '自动演示中')
                  : '开始受灾模拟'}
            </button>

            {stressTurn && stressServed !== null && (
              <div className="dx-kpi-line is-damage">
                <b className="num">
                  {damageLoss !== null ? `−${intFmt.format(damageLoss)} 人` : `${intFmt.format(stressServed)} 人`}
                </b>
                <span>
                  受灾后服务 <em className="num">{intFmt.format(stressServed)}</em> 人（{pct(stressCoverage)}）· {stressWalk}分/{Math.round(stressRatio * 100)}%
                </span>
              </div>
            )}
          </div>
        )}

        {planTab === 'recover' && (
          <div className="dx-tab-pane">
            {renderDamagePicker()}

            <div className="dx-field">
              <div className="dx-field-head">
                <span>恢复预算</span>
                <b className="num">{budget} 单位</b>
              </div>
              <div className="dx-segment" role="radiogroup" aria-label="恢复预算">
                {BUDGET_PRESETS.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    role="radio"
                    aria-checked={budgetId === b.id}
                    className={budgetId === b.id ? 'active' : ''}
                    disabled={demoRunning}
                    onClick={() => setBudgetId(b.id)}
                  >
                    <span>{b.label}</span>
                    <small className="num">{b.value} 单位</small>
                  </button>
                ))}
              </div>
            </div>

            <div className={`dx-collapse ${candsOpen ? 'is-open' : ''}`}>
              <button
                type="button"
                className="dx-collapse-toggle"
                aria-expanded={candsOpen}
                onClick={() => setCandidatesExpanded(!candsOpen)}
              >
                <span>查看候选场所</span>
                <span className="dx-collapse-meta num">
                  {candidates.length ? `${candidates.length} 处` : '自动匹配'}
                  <ChevronDown size={13} className="dx-collapse-chev" />
                </span>
              </button>
              {candsOpen && (
                <div className="dx-collapse-body">
                  {candidates.length > 0 ? (
                    candidates.map((c) => (
                      <div key={c.shelterId} className="dx-cand-row">
                        <span>{shelterById.get(c.shelterId)?.name ?? c.shelterId}</span>
                        <em className="num">+{c.capacity} 人 · 成本 {c.cost}</em>
                      </div>
                    ))
                  ) : (
                    <p className="dx-hint">选定受灾场所后，自动匹配最近 3 处可扩容点。</p>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              className={`dx-btn primary tone-recover ${running && pendingAction === 'recover' ? 'is-busy' : ''} ${demoRunning ? 'is-demo-active' : ''}`}
              disabled={disabled || !shelters.length}
              onClick={() => void runRecovery()}
            >
              {running && pendingAction === 'recover'
                ? <><LoaderCircle size={15} className="spin" /> {busyLabel ?? '正在生成方案…'}</>
                : demoRunning
                  ? (submitting ? <><LoaderCircle size={15} className="spin" /> 演示优化中…</> : '自动演示中')
                  : '生成恢复方案'}
            </button>

            {recoveryTurn && recoveryGain !== null && (
              <div className="dx-kpi-line is-recovery">
                <div className="dx-kpi-copy">
                  <b className="num">+{intFmt.format(recoveryGain)} 人</b>
                  <span>预算 {recBudget} 单位 · {recWalk}分/{Math.round(recRatio * 100)}%</span>
                </div>
                <button
                  ref={resultLinkRef}
                  type="button"
                  className="dx-kpi-cta"
                  onClick={() => setPage('results')}
                >
                  查看效果 <ArrowRight size={13} />
                </button>
              </div>
            )}
          </div>
        )}

        {(notice || localError) && (
          <div className={`dx-inline-notice ${lastTurn?.status === 'FAILED' || localError ? 'is-error' : ''}`}>
            <AlertCircle size={14} />
            <p>{localError ?? notice}</p>
          </div>
        )}
      </div>
    </aside>
  )
}
