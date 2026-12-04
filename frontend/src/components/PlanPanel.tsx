import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowRight, Check, ChevronDown, Crosshair, LoaderCircle,
  MessageSquareText, Send, SlidersHorizontal, X,
} from 'lucide-react'
import type { AssignmentRow, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import { WALK_MIN_OPTIONS, useWorkspace } from '../state/workspace'
import { buildExecutiveSummary, humanizeText } from './AgentCopilot'
import {
  BUDGET_PRESETS, buildAssessPrompt, buildRecoveryPrompt, formatConditions,
  intFmt, isAssessTurn, isRecoveryTurn, latestTurn, num, parsePromptConditions,
  pct, pickCandidates, pickMostLoadedShelter,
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
  onRun: (prompt: string, options?: { fresh?: boolean }) => void
}

type StepId = 1 | 2 | 3

function replySummary(turn: TurnEnvelope, shelterById: Map<string, ShelterRecord>): string {
  if (turn.status === 'RUNNING') return '正在计算，请稍候…'
  if (turn.status === 'NEEDS_CLARIFICATION') return turn.clarification?.question ?? '还需要补充一些信息。'
  if (turn.status === 'FAILED') {
    const err = turn.error
    const msg = typeof err === 'string' ? err : err?.message
    return humanizeText(msg ?? turn.message ?? '这次计算没有成功，请换个说法再试。', shelterById)
  }
  if (turn.status === 'CANCELLED') return '已取消。'
  const comparison = turn.composite?.comparison
  if (comparison) {
    const damaged = num(comparison.damaged?.served_demand)
    const recovered = num(comparison.recovered?.optimized_served_demand)
    if (damaged !== null && recovered !== null) {
      return `恢复方案已生成：服务人数从 ${intFmt.format(damaged)} 人提升到 ${intFmt.format(recovered)} 人（+${intFmt.format(recovered - damaged)}）。`
    }
  }
  return buildExecutiveSummary(turn, turn.message ?? '', shelterById).headline
}

function Step({
  no, title, desc, summary, done, open, locked, onToggle, children,
}: {
  no: StepId
  title: string
  desc: string
  summary?: ReactNode
  done: boolean
  open: boolean
  locked?: boolean
  onToggle: () => void
  children: ReactNode
}) {
  const code = `0${no}`
  return (
    <section className={`dx-step ${done ? 'is-done' : ''} ${open ? 'is-open' : ''} ${locked ? 'is-locked' : ''}`}>
      <div className="dx-step-rail" aria-hidden="true">
        <span className="dx-step-no num">{code}</span>
        {no !== 3 && <span className="dx-step-line" />}
      </div>
      <div className="dx-step-main">
        <button type="button" className="dx-step-head" onClick={onToggle} aria-expanded={open}>
          <span className="dx-step-title-row">
            <h3>{title}</h3>
            {done && !open && <Check size={13} strokeWidth={2.5} className="dx-step-check" aria-hidden="true" />}
          </span>
          {!open && done && summary ? (
            <p className="dx-step-summary">{summary}</p>
          ) : (
            <p className="dx-step-desc">{desc}</p>
          )}
        </button>
        {open && <div className="dx-step-body">{children}</div>}
      </div>
    </section>
  )
}

export function PlanPanel({
  region, shelters, ready, sessionError, submitting, demoRunning = false, localError, resultRows, onRun,
}: Props) {
  const messages = useWorkspace((s) => s.messages)
  const stressedShelterIds = useWorkspace((s) => s.stressedShelterIds)
  const toggleStressedShelter = useWorkspace((s) => s.toggleStressedShelter)
  const setStressedShelterIds = useWorkspace((s) => s.setStressedShelterIds)
  const setRecoveryPlan = useWorkspace((s) => s.setRecoveryPlan)
  const recoveryPlan = useWorkspace((s) => s.recoveryPlan)
  const setPage = useWorkspace((s) => s.setPage)
  const flyTo = useWorkspace((s) => s.flyTo)
  const walkMin = useWorkspace((s) => s.walkMin)
  const setWalkMin = useWorkspace((s) => s.setWalkMin)
  const demandRatio = useWorkspace((s) => s.demandRatio)
  const setDemandRatio = useWorkspace((s) => s.setDemandRatio)
  const budgetId = useWorkspace((s) => s.budgetId)
  const setBudgetId = useWorkspace((s) => s.setBudgetId)

  const [condOpen, setCondOpen] = useState(false)
  const [question, setQuestion] = useState('')
  const [pendingAction, setPendingAction] = useState<'assess' | 'recover' | 'ask' | null>(null)

  const shelterById = useMemo(() => new Map(shelters.map((s) => [s.shelter_id, s])), [shelters])
  const totalCapacity = useMemo(() => shelters.reduce((sum, s) => sum + s.capacity, 0), [shelters])

  const assessTurn = latestTurn(messages, isAssessTurn)
  const recoveryTurn = latestTurn(messages, isRecoveryTurn)
  const lastTurn = latestTurn(messages, () => true)
  const running = submitting || lastTurn?.status === 'RUNNING'

  const budget = BUDGET_PRESETS.find((b) => b.id === budgetId)?.value ?? 6
  const candidates = useMemo(() => pickCandidates(shelters, stressedShelterIds), [shelters, stressedShelterIds])

  const served = num(assessTurn?.metrics?.served_demand)
  const total = num(assessTurn?.metrics?.total_demand)
  const coverage = num(assessTurn?.metrics?.coverage_ratio)

  const parsedAssess = useMemo(() => parsePromptConditions(assessTurn?.user_text), [assessTurn?.user_text])
  const assessWalk = parsedAssess.walkMin ?? walkMin
  const assessRatio = parsedAssess.demandRatio ?? demandRatio
  const assessConditionsChanged = Boolean(
    assessTurn && (assessWalk !== walkMin || Math.round(assessRatio * 100) !== Math.round(demandRatio * 100)),
  )

  const parsedRecovery = useMemo(() => parsePromptConditions(recoveryTurn?.user_text), [recoveryTurn?.user_text])
  const recWalk = parsedRecovery.walkMin ?? recoveryPlan?.walkMin ?? walkMin
  const recRatio = parsedRecovery.demandRatio ?? recoveryPlan?.demandRatio ?? demandRatio

  const autoStep: StepId = stressedShelterIds.length ? 3 : !assessTurn ? 1 : 2
  const [openStep, setOpenStep] = useState<StepId>(autoStep)
  useEffect(() => { setOpenStep(autoStep) }, [autoStep])

  const resultLinkRef = useRef<HTMLButtonElement>(null)
  const recoveryTurnId = recoveryTurn?.turn_id
  useEffect(() => {
    if (recoveryTurnId) resultLinkRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }, [recoveryTurnId])

  const suggestDamaged = () => {
    const target = pickMostLoadedShelter(shelters, resultRows)
    if (!target) return
    setStressedShelterIds([target.shelter_id])
    flyTo(target.lon, target.lat, target.shelter_id, 14)
  }

  const runAssess = () => {
    setPendingAction('assess')
    onRun(buildAssessPrompt(region.town, walkMin, demandRatio), { fresh: true })
  }

  const runRecovery = () => {
    if (!stressedShelterIds.length || !candidates.length) return
    setPendingAction('recover')
    setRecoveryPlan({
      budget,
      damagedIds: [...stressedShelterIds],
      candidates,
      walkMin,
      demandRatio,
    })
    onRun(buildRecoveryPrompt(region.town, stressedShelterIds, budget, candidates, walkMin, demandRatio), { fresh: true })
  }

  const ask = (text: string) => {
    const t = text.trim()
    if (!t) return
    setPendingAction('ask')
    setQuestion('')
    onRun(t)
  }

  const disabled = !ready || running || demoRunning
  const recoveryGain = recoveryTurn?.composite?.comparison
    ? (num(recoveryTurn.composite.comparison.recovered?.optimized_served_demand) ?? 0)
      - (num(recoveryTurn.composite.comparison.damaged?.served_demand) ?? 0)
    : null
  const showReply = lastTurn && (pendingAction === 'ask' || lastTurn.status === 'NEEDS_CLARIFICATION' || lastTurn.status === 'FAILED')
  const examples = useMemo(() => [
    `现在 ${walkMin} 分钟步行能覆盖多少居民？`,
    '解释一下刚才的结果',
  ], [walkMin])

  return (
    <aside className="dx-panel" aria-label="规划步骤">
      <div className="dx-panel-head">
        <div className="dx-panel-kicker">
          <span className="dx-overline">规划区域</span>
          <span className="dx-kicker-code num">{walkMin} MIN · {Math.round(demandRatio * 100)}%</span>
        </div>
        <h2>{region.town}</h2>
        <div className="dx-head-stats">
          <div>
            <b className="num">{region.shelters}</b>
            <span>避难场所</span>
          </div>
          <div>
            <b className="num">{intFmt.format(totalCapacity)}</b>
            <span>可容纳人数</span>
          </div>
        </div>
      </div>

      {sessionError && <div className="dx-alert">{sessionError}</div>}

      <div className="dx-steps">
        <Step
          no={1}
          title="看现状"
          desc={`${walkMin} 分钟步行范围内，现有场所能服务多少居民`}
          summary={served !== null ? (
            <>
              覆盖率 <b className="num">{pct(coverage)}</b> · 已服务 <span className="num">{intFmt.format(served)}</span> 人
              <em className="dx-sum-cond num">· {assessWalk}分/{Math.round(assessRatio * 100)}%</em>
            </>
          ) : undefined}
          done={Boolean(assessTurn)}
          open={openStep === 1}
          onToggle={() => setOpenStep(1)}
        >
          <div className={`dx-cond ${condOpen ? 'is-open' : ''}`}>
            <button
              type="button"
              className="dx-cond-toggle"
              onClick={() => setCondOpen((v) => !v)}
              aria-expanded={condOpen}
            >
              <span className="dx-cond-label">
                <SlidersHorizontal size={13} />
                分析条件
              </span>
              <span className="dx-cond-val num">
                {walkMin} 分钟 · {Math.round(demandRatio * 100)}%
                <ChevronDown size={13} className="dx-cond-chev" />
              </span>
            </button>
            {condOpen && (
              <div className="dx-cond-body">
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
                    <b className="num">{Math.round(demandRatio * 100)}%</b>
                  </div>
                  <input
                    type="range"
                    className="dx-range"
                    min={10}
                    max={40}
                    step={5}
                    value={Math.round(demandRatio * 100)}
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
              </div>
            )}
          </div>

          {assessTurn && served !== null && (
            <div className="dx-step-result-wrap">
              <div className="dx-step-result">
                <div>
                  <b className="num">{pct(coverage)}</b>
                  <span>覆盖率</span>
                </div>
                <div>
                  <b className="num">{intFmt.format(served)}</b>
                  <span>已服务{total !== null ? ` / 共 ${intFmt.format(total)} 人` : '人数'}</span>
                </div>
              </div>
              <p className="dx-cond-caption">
                条件：{formatConditions(assessWalk, assessRatio)}
                {assessConditionsChanged ? ' · 参数已调，可重算' : ''}
              </p>
            </div>
          )}

          <button
            type="button"
            className={`dx-btn ${!assessTurn || assessConditionsChanged ? 'primary' : 'secondary'} ${running && pendingAction === 'assess' ? 'is-busy' : ''}`}
            disabled={disabled}
            onClick={runAssess}
          >
            {running && pendingAction === 'assess'
              ? <><LoaderCircle size={14} className="spin" /> 计算中…</>
              : assessTurn ? '重新评估' : '开始评估'}
          </button>
        </Step>

        <Step
          no={2}
          title="模拟受灾"
          desc="在地图上点击场所，设为因灾停用"
          summary={stressedShelterIds.length ? (
            <>停用 <b className="is-damage">{stressedShelterIds.map((id) => shelterById.get(id)?.name ?? id).join('、')}</b></>
          ) : undefined}
          done={stressedShelterIds.length > 0}
          open={openStep === 2}
          onToggle={() => setOpenStep(2)}
        >
          {stressedShelterIds.length > 0 && (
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
                      disabled={demoRunning}
                      onClick={() => toggleStressedShelter(id)}
                    >
                      <X size={13} />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          <button
            type="button"
            className="dx-btn ghost"
            onClick={suggestDamaged}
            disabled={!shelters.length || demoRunning}
          >
            <Crosshair size={14} /> {stressedShelterIds.length ? '换成负载最高的一处' : '帮我选一处（负载最高）'}
          </button>
        </Step>

        <Step
          no={3}
          title="一键恢复"
          desc="在预算内挑选全局最优的扩容组合"
          summary={recoveryGain !== null ? (
            <>
              恢复后多服务 <b className="num">+{intFmt.format(recoveryGain)}</b> 人
              <em className="dx-sum-cond num">· {recWalk}分/{Math.round(recRatio * 100)}%</em>
            </>
          ) : undefined}
          done={Boolean(recoveryTurn)}
          open={openStep === 3}
          locked={!stressedShelterIds.length}
          onToggle={() => setOpenStep(3)}
        >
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
          {candidates.length > 0 ? (
            <div className="dx-candidates">
              <div className="dx-candidates-head">
                <span className="dx-mini-title">附近可扩容场所</span>
                <span className="dx-mini-meta num">共 {candidates.length} 处</span>
              </div>
              {candidates.map((c) => (
                <div key={c.shelterId} className="dx-cand-row">
                  <span>{shelterById.get(c.shelterId)?.name ?? c.shelterId}</span>
                  <em className="num">+{c.capacity} 人 · 成本 {c.cost}</em>
                </div>
              ))}
            </div>
          ) : (
            <p className="dx-hint">先在第 2 步选择受灾场所。</p>
          )}
          <p className="dx-cond-caption">
            分析条件：{formatConditions(walkMin, demandRatio)}
          </p>
          <button
            type="button"
            className={`dx-btn primary ${running && pendingAction === 'recover' ? 'is-busy' : ''}`}
            disabled={disabled || !stressedShelterIds.length || !candidates.length}
            onClick={runRecovery}
          >
            {running && pendingAction === 'recover'
              ? <><LoaderCircle size={14} className="spin" /> 正在生成方案…</>
              : '生成恢复方案'}
          </button>
        </Step>

        {recoveryTurn && recoveryGain !== null && (
          <button
            ref={resultLinkRef}
            type="button"
            className="dx-result-link"
            onClick={() => setPage('results')}
          >
            <div className="dx-result-link-main">
              <span>恢复后多服务 <b className="num">+{intFmt.format(recoveryGain)}</b> 人</span>
              <small>{formatConditions(recWalk, recRatio)}</small>
            </div>
            <span className="dx-result-link-cta">查看效果 <ArrowRight size={14} /></span>
          </button>
        )}
      </div>

      <div className="dx-ask">
        {showReply && lastTurn && (
          <div className={`dx-reply tone-${lastTurn.status.toLowerCase()}`}>
            <MessageSquareText size={14} />
            <p>{replySummary(lastTurn, shelterById)}</p>
          </div>
        )}
        {localError && <div className="dx-alert small">{localError}</div>}
        <div className="dx-examples">
          {examples.map((e) => (
            <button key={e} type="button" disabled={disabled} onClick={() => ask(e)}>{e}</button>
          ))}
        </div>
        <form
          className="dx-ask-form"
          onSubmit={(ev) => {
            ev.preventDefault()
            ask(question)
          }}
        >
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="也可以直接用一句话提问…"
            aria-label="用一句话提问"
            disabled={!ready || demoRunning}
          />
          <button type="submit" disabled={disabled || !question.trim()} aria-label="发送">
            {running && pendingAction === 'ask' ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />}
          </button>
        </form>
      </div>
    </aside>
  )
}
