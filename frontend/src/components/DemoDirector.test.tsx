import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AssignmentRow, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import { useWorkspace } from '../state/workspace'
import {
  BASE_LAYERS,
  DemoDirectorBar,
  useDemoDirector,
  type DemoDirectorController,
  type SnapshotView,
} from './DemoDirector'

const MOCK_REGION: RegionMetadata = {
  region_id: 'shiqi',
  town: '石岐街道',
  role: 'supplementary',
  data_version: 'shelterplan_module_a_v2.0-demo__shiqi',
  release_status: 'PASS_DEMO',
  data_status: 'DEMO_ONLY',
  demand_nodes: 7336,
  shelters: 25,
  od_rows: 183400,
  reachable_pairs: 178000,
  population_estimate: 601716.8,
  coverage: {},
  quality: { real_pilot_accepted: false, verdict: 'DEMO_ONLY', unresolved_shelters: 0, blockers: [] },
  layers: [
    { layer_id: 'boundary', description: '', geometry_type: 'Polygon', format: 'GeoJSON', fields: [], available: true },
    { layer_id: 'population_heatmap', description: '', geometry_type: 'Point', format: 'GeoJSON', fields: [], available: true },
    { layer_id: 'shelter_capacity', description: '', geometry_type: 'Point', format: 'GeoJSON', fields: [], available: true },
    { layer_id: 'coverage_15min', description: '', geometry_type: 'Point', format: 'GeoJSON', fields: [], available: true },
    { layer_id: 'access_gaps_15min', description: '', geometry_type: 'Point', format: 'GeoJSON', fields: [], available: true },
  ],
}

const MOCK_SHELTERS: ShelterRecord[] = [
  {
    shelter_id: 'zs_hub_1',
    name: '孙中山纪念堂前广场',
    address: '石岐街道',
    community: '石岐',
    capacity: 4800,
    area_sqm: 18000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3841,
    lat: 22.5451,
  },
  {
    shelter_id: 'zs_hub_2',
    name: '中山市实验小学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 3000,
    area_sqm: 12000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3858,
    lat: 22.547,
  },
  {
    shelter_id: 'zs_exp_1',
    name: '中山市石岐中心小学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 1400,
    area_sqm: 5600,
    phone: null,
    capacity_level: 'medium',
    lon: 113.3892,
    lat: 22.5442,
  },
  {
    shelter_id: 'zs_exp_2',
    name: '中山市石岐第一小学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 1200,
    area_sqm: 4800,
    phone: null,
    capacity_level: 'medium',
    lon: 113.3822,
    lat: 22.5484,
  },
  {
    shelter_id: 'zs_exp_3',
    name: '中山市石岐启发中学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 1100,
    area_sqm: 4400,
    phone: null,
    capacity_level: 'medium',
    lon: 113.3879,
    lat: 22.5496,
  },
  {
    shelter_id: 'zs_exp_4',
    name: '中山市石岐太平小学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 1000,
    area_sqm: 4000,
    phone: null,
    capacity_level: 'medium',
    lon: 113.3805,
    lat: 22.5435,
  },
  {
    shelter_id: 'zs_exp_5',
    name: '中山市石岐杨仙逸小学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 950,
    area_sqm: 3800,
    phone: null,
    capacity_level: 'medium',
    lon: 113.3911,
    lat: 22.5468,
  },
]

const MOCK_ASSESS_ROWS: AssignmentRow[] = [
  { shelter_id: 'zs_hub_1', load_persons: 4800, utilization: 1 },
  { shelter_id: 'zs_hub_2', load_persons: 2732, utilization: 0.91 },
  { shelter_id: 'zs_exp_1', load_persons: 1400, utilization: 1 },
  { shelter_id: 'zs_exp_2', load_persons: 1200, utilization: 1 },
  { shelter_id: 'zs_exp_3', load_persons: 1100, utilization: 1 },
  { shelter_id: 'zs_exp_4', load_persons: 1000, utilization: 1 },
  { shelter_id: 'zs_exp_5', load_persons: 950, utilization: 1 },
]

const ASSESS_TURN: TurnEnvelope = {
  turn_id: 't-assess',
  session_id: 'sess-1',
  status: 'SUCCEEDED',
  task_type: 'assess',
  result_id: 'res-assess',
  metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.0994 },
}

const STRESS_TURN: TurnEnvelope = {
  turn_id: 't-stress',
  session_id: 'sess-1',
  status: 'SUCCEEDED',
  task_type: 'stress_test',
  result_id: 'res-stress',
  metrics: { served_demand: 4539, total_demand: 120343, coverage_ratio: 0.0377 },
}

const RECOVERY_TURN: TurnEnvelope = {
  turn_id: 't-recovery',
  session_id: 'sess-1',
  status: 'SUCCEEDED',
  task_type: 'disaster_recovery',
  result_id: 'res-recovery',
  composite: {
    status: 'COMPLETED',
    constraint_checks: Array.from({ length: 22 }, (_, i) => ({ check_id: `chk_${i + 1}`, passed: true })),
    comparison: {
      baseline: { served_demand: 11958, total_demand: 120343 },
      damaged: { served_demand: 4539, total_demand: 120343 },
      recovered: {
        optimized_served_demand: 8099,
        total_demand: 120343,
        total_cost_units: 16,
        budget_units: 16,
        selected_option_ids: [
          'RECOVERY_zs_exp_1_T2',
          'RECOVERY_zs_exp_2_T2',
          'RECOVERY_zs_exp_3_T1',
          'RECOVERY_zs_exp_4_T1',
        ],
      },
      budget_units: 16,
      selected_option_ids: [
        'RECOVERY_zs_exp_1_T2',
        'RECOVERY_zs_exp_2_T2',
        'RECOVERY_zs_exp_3_T1',
        'RECOVERY_zs_exp_4_T1',
      ],
      greedy_comparison: {
        status: 'available',
        served_demand: 7989,
        greedy_served_demand: 7989,
        mip_served_demand: 8099,
        served_demand_gap: 110,
      },
    },
  },
}

const EXPLAIN_TURN: TurnEnvelope = {
  turn_id: 't-explain',
  session_id: 'sess-1',
  status: 'SUCCEEDED',
  task_type: 'explain_result',
  message: '恢复方案通过 2×Ⅱ档 + 2×Ⅰ档 跨片区组合净增安置 3,560 人，较贪心多服务 110 人。',
  timings: { run_ms: 920 },
}

type HarnessProps = {
  onRun: (prompt: string, options?: { fresh?: boolean; signal?: AbortSignal }) => Promise<TurnEnvelope | null>
  onFetchResultRows?: (resultId: string) => Promise<AssignmentRow[]>
  setActiveLayers?: (layers: string[]) => void
  setSnapshotView?: (view: SnapshotView) => void
  setEvidenceResultId?: (id: string | null) => void
  timingScale?: number
  submitting?: boolean
  onController?: (ctrl: DemoDirectorController) => void
}

function Harness({
  onRun,
  onFetchResultRows = async () => MOCK_ASSESS_ROWS,
  setActiveLayers = () => {},
  setSnapshotView = () => {},
  setEvidenceResultId = () => {},
  timingScale = 0.015,
  submitting = false,
  onController,
}: HarnessProps) {
  const controller = useDemoDirector({
    region: MOCK_REGION,
    shelters: MOCK_SHELTERS,
    sessionId: 'sess-1',
    ready: true,
    submitting,
    onRun,
    onFetchResultRows,
    setActiveLayers,
    setSnapshotView,
    setEvidenceResultId,
    timingScale,
  })
  onController?.(controller)

  return (
    <div>
      <button type="button" onClick={controller.toggle}>
        {controller.active ? '停止演示' : '演示模式'}
      </button>
      <input aria-label="测试输入框" />
      <DemoDirectorBar controller={controller} hasThreeState />
    </div>
  )
}

function resetWorkspace() {
  useWorkspace.setState({
    regionId: 'shiqi',
    sessionId: 'sess-1',
    messages: [],
    page: 'plan',
    planTab: 'assess',
    walkMin: 15,
    demandRatio: 0.2,
    budgetId: 'mid',
    is3D: true,
    mapCamera: null,
    flyToTarget: null,
    agentOpen: false,
    evidenceOpen: false,
    selectedShelterId: null,
    stressedShelterIds: [],
    recoveryPlan: null,
    activeResultId: null,
  })
}

describe('DemoDirector 6-Act Roadshow Director', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    resetWorkspace()
  })

  it('orchestrates all 6 real-data acts end-to-end and lands in replayable completed state', async () => {
    const layerHistory: string[][] = []
    const snapshotHistory: SnapshotView[] = []
    const evidenceIds: Array<string | null> = []
    const runCalls: Array<{ prompt: string; fresh?: boolean }> = []
    const agentOpenTrace: boolean[] = []
    const evidenceOpenTrace: boolean[] = []
    const candidatesTrace: boolean[] = []
    let latestCtrl!: DemoDirectorController

    const unsub = useWorkspace.subscribe((next, prev) => {
      if (next.agentOpen !== prev.agentOpen) agentOpenTrace.push(next.agentOpen)
      if (next.evidenceOpen !== prev.evidenceOpen) evidenceOpenTrace.push(next.evidenceOpen)
      if (next.candidatesExpanded !== prev.candidatesExpanded) candidatesTrace.push(next.candidatesExpanded)
    })

    const onRun = vi.fn(async (prompt: string, opts?: { fresh?: boolean }) => {
      runCalls.push({ prompt, fresh: opts?.fresh })
      let turn: TurnEnvelope
      if (prompt.includes('覆盖情况')) turn = ASSESS_TURN
      else if (prompt.includes('压力测试')) turn = STRESS_TURN
      else if (prompt.includes('灾后恢复规划')) turn = RECOVERY_TURN
      else turn = EXPLAIN_TURN

      useWorkspace.getState().addMessage({
        id: turn.turn_id,
        role: 'assistant',
        text: turn.message ?? '',
        createdAt: new Date().toISOString(),
        turn,
      })
      return turn
    })

    render(
      <Harness
        onRun={onRun}
        setActiveLayers={(layers) => layerHistory.push([...layers])}
        setSnapshotView={(v) => snapshotHistory.push(v)}
        setEvidenceResultId={(id) => evidenceIds.push(id)}
        onController={(c) => { latestCtrl = c }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '演示模式' }))

    // Act 01 starts immediately with role="status" containing 现状评估
    expect(await screen.findByRole('status')).toHaveTextContent(/现状评估/)

    // Wait for all 6 acts to finish cleanly
    await waitFor(
      () => expect(screen.getByRole('status')).toHaveTextContent('路演完成 · 可点任意章节回看或自由探索'),
      { timeout: 6000 },
    )

    unsub()

    // 4 real backend turns in order: assess (fresh), dual-hub stress (fresh), multi-tier recovery (fresh), explain (fresh: false!)
    expect(runCalls).toHaveLength(4)
    expect(runCalls[0]).toEqual(expect.objectContaining({ fresh: true }))
    expect(runCalls[0].prompt).toContain('覆盖情况')
    expect(runCalls[1]).toEqual(expect.objectContaining({ fresh: true }))
    expect(runCalls[1].prompt).toContain('停用场所 zs_hub_1、zs_hub_2')
    expect(runCalls[2]).toEqual(expect.objectContaining({ fresh: true }))
    expect(runCalls[2].prompt).toContain('灾后恢复规划')
    expect(runCalls[2].prompt).toContain('停用场所 zs_hub_1、zs_hub_2')
    expect(runCalls[2].prompt).toContain('恢复预算为16个单位')
    expect(runCalls[2].prompt).toContain('Ⅰ档')
    expect(runCalls[2].prompt).toContain('Ⅱ档')
    expect(runCalls[3]).toEqual({ prompt: '解释一下刚才的结果', fresh: false })
    expect(useWorkspace.getState().stressedShelterIds).toEqual(['zs_hub_1', 'zs_hub_2'])
    expect(useWorkspace.getState().budgetId).toBe('max')
    expect(useWorkspace.getState().recoveryPlan?.candidates).toHaveLength(10)

    // Act 01 revealed coverage_15min + access_gaps_15min and restored BASE_LAYERS on exit
    expect(layerHistory.some((l) => l.includes('coverage_15min') && l.includes('access_gaps_15min'))).toBe(true)
    expect(layerHistory[layerHistory.length - 1]).toEqual([...BASE_LAYERS])

    // Act 03 expanded candidates disclosure in left panel
    expect(candidatesTrace).toContain(true)

    // Act 04 visibly stepped snapshotView through baseline -> damaged -> recovered
    const triIdx = snapshotHistory.indexOf('baseline')
    expect(triIdx).toBeGreaterThanOrEqual(0)
    expect(snapshotHistory.slice(triIdx, triIdx + 3)).toEqual(['baseline', 'damaged', 'recovered'])

    // Act 05 opened then cleanly minimized AgentDock
    expect(agentOpenTrace).toEqual([true, false])

    // Act 06 opened then closed EvidenceDrawer with recovery result_id and stayed on results page
    expect(evidenceOpenTrace).toEqual([true, false])
    expect(evidenceIds).toContain('res-recovery')
    expect(useWorkspace.getState().page).toBe('results')
    expect(useWorkspace.getState().selectedShelterId).toBeNull()

    // Completed state allows free exploration (demoRunning=false) while keeping replay HUD mounted (active=true)
    expect(latestCtrl.phase).toBe('completed')
    expect(latestCtrl.active).toBe(true)
    expect(latestCtrl.demoRunning).toBe(false)
    expect(screen.getByRole('button', { name: '重播' })).toBeInTheDocument()

    // Compact top-right capsule on Results page opens 6-chapter replay popover
    const replayChaptersBtn = screen.getByRole('button', { name: /回看章节/ })
    expect(replayChaptersBtn).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(replayChaptersBtn)
    expect(replayChaptersBtn).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('menuitem', { name: /04.*三态演进/ })).toBeInTheDocument()
  })

  it('supports Pause/Resume via button and Spacebar (ignoring inputs), and speed toggle 1× / 1.6×', async () => {
    let latestCtrl!: DemoDirectorController
    const onRun = vi.fn(async (prompt: string) => {
      const turn = prompt.includes('覆盖情况') ? ASSESS_TURN
        : prompt.includes('压力测试') ? STRESS_TURN
          : prompt.includes('灾后恢复规划') ? RECOVERY_TURN
            : EXPLAIN_TURN
      useWorkspace.getState().addMessage({
        id: turn.turn_id,
        role: 'assistant',
        text: '',
        createdAt: new Date().toISOString(),
        turn,
      })
      return turn
    })

    render(
      <Harness
        onRun={onRun}
        timingScale={0.25}
        onController={(c) => { latestCtrl = c }}
      />,
    )

    // Simulate real browser click on topbar 演示模式 button (leaves focus on button unless blurred on start)
    const triggerBtn = screen.getByRole('button', { name: '演示模式' })
    triggerBtn.focus()
    fireEvent.click(triggerBtn)
    expect(document.activeElement).not.toBe(triggerBtn)
    await waitFor(() => expect(latestCtrl.solving).toBe(false))

    // Pause via Spacebar — must pause (not click 停止演示!)
    fireEvent.keyDown(window, { key: ' ', code: 'Space' })
    expect(screen.getByText('已暂停')).toBeInTheDocument()
    expect(latestCtrl.active).toBe(true)
    expect(latestCtrl.paused).toBe(true)
    const pausedAct = latestCtrl.act

    // Typing Space inside an input must NOT toggle pause
    const input = screen.getByLabelText('测试输入框')
    input.focus()
    fireEvent.keyDown(input, { key: ' ', code: 'Space' })
    expect(latestCtrl.paused).toBe(true)
    input.blur()

    // Dwell remains frozen while paused
    await act(async () => {
      await new Promise((r) => setTimeout(r, 140))
    })
    expect(latestCtrl.act).toBe(pausedAct)
    expect(latestCtrl.paused).toBe(true)

    // Toggle speed 1× -> 1.6×
    const speedBtn = screen.getByRole('button', { name: '1×' })
    fireEvent.click(speedBtn)
    expect(screen.getByRole('button', { name: '1.6×' })).toBeInTheDocument()
    expect(latestCtrl.speed).toBe(1.6)

    // Resume via button
    fireEvent.click(screen.getByRole('button', { name: '继续' }))
    expect(latestCtrl.paused).toBe(false)
    expect(screen.queryByText('已暂停')).not.toBeInTheDocument()

    // Cleanly stop via Escape
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
  })

  it('auto-runs recovery seamlessly when jumping directly to Act 04 before recovery exists', async () => {
    const prompts: string[] = []
    const snapshots: SnapshotView[] = []
    let latestCtrl!: DemoDirectorController

    const onRun = vi.fn(async (prompt: string) => {
      prompts.push(prompt)
      const turn = prompt.includes('覆盖情况') ? ASSESS_TURN
        : prompt.includes('灾后恢复规划') ? RECOVERY_TURN
          : EXPLAIN_TURN
      useWorkspace.getState().addMessage({
        id: `${turn.turn_id}-${prompts.length}`,
        role: 'assistant',
        text: '',
        createdAt: new Date().toISOString(),
        turn,
      })
      return turn
    })

    render(
      <Harness
        onRun={onRun}
        setSnapshotView={(v) => snapshots.push(v)}
        timingScale={0.012}
        onController={(c) => { latestCtrl = c }}
      />,
    )

    // Jump straight to Act 04 from idle (no recovery turn yet!)
    act(() => {
      latestCtrl.jumpToAct(4)
    })

    await waitFor(
      () => expect(screen.getByRole('status')).toHaveTextContent('路演完成 · 可点任意章节回看或自由探索'),
      { timeout: 6000 },
    )

    // Automatically computed baseline + dual-hub multi-tier recovery before stepping tri-state, then ran Act 05 & 06
    expect(prompts.some((p) => p.includes('覆盖情况'))).toBe(true)
    expect(prompts.some((p) => p.includes('灾后恢复规划') && p.includes('zs_hub_1、zs_hub_2') && p.includes('恢复预算为16个单位'))).toBe(true)
    expect(prompts.some((p) => p === '解释一下刚才的结果')).toBe(true)
    expect(snapshots).toContain('baseline')
    expect(snapshots).toContain('damaged')
    expect(snapshots).toContain('recovered')
  })

  it('restores BASE_LAYERS and closes overlays cleanly when aborted mid-Act 01 via Escape', async () => {
    const layerHistory: string[][] = []
    let latestCtrl!: DemoDirectorController

    const onRun = vi.fn(async () => ASSESS_TURN)

    render(
      <Harness
        onRun={onRun}
        setActiveLayers={(layers) => layerHistory.push([...layers])}
        timingScale={0.5}
        onController={(c) => { latestCtrl = c }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '演示模式' }))

    // Wait until Act 01 finishes assess and reveals coverage_15min + access_gaps_15min
    await waitFor(() => expect(
      layerHistory.some((l) => l.includes('coverage_15min') && l.includes('access_gaps_15min')),
    ).toBe(true))

    // Abort mid-dwell via Escape
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())

    expect(layerHistory[layerHistory.length - 1]).toEqual([...BASE_LAYERS])
    expect(latestCtrl.active).toBe(false)
    expect(useWorkspace.getState().agentOpen).toBe(false)
    expect(useWorkspace.getState().evidenceOpen).toBe(false)
  })

  it('disables 下一幕 while solving and applies collision-free layout classes for AgentDock & EvidenceDrawer', async () => {
    let resolveTurn!: (turn: TurnEnvelope) => void
    const onRun = vi.fn(() => new Promise<TurnEnvelope>((resolve) => { resolveTurn = resolve }))

    render(<Harness onRun={onRun} timingScale={0.01} />)

    fireEvent.click(screen.getByRole('button', { name: '演示模式' }))
    const hud = await screen.findByRole('status')
    const nextBtn = screen.getByRole('button', { name: /下一幕/ })

    await waitFor(() => expect(onRun).toHaveBeenCalled())
    expect(nextBtn).toBeDisabled()
    expect(hud).toHaveClass('is-plan')

    act(() => {
      useWorkspace.setState({ agentOpen: true })
    })
    expect(hud).toHaveClass('is-agent-open')

    act(() => {
      useWorkspace.setState({ agentOpen: false, evidenceOpen: true, page: 'results' })
    })
    expect(hud).toHaveClass('is-evidence-open')
    expect(hud).toHaveClass('is-results')

    // Clean up pending promise
    act(() => { resolveTurn?.(ASSESS_TURN) })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
  })
})
