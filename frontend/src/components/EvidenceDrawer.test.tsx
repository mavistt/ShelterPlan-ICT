import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AssignmentRow, GreenfieldSummary, RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'
import { useWorkspace } from '../state/workspace'
import { EvidenceDrawer, cleanNumericNoise, formatCleanNumber, formatOptionLabel, humanizeAuditText, humanizeSemanticSummary } from './EvidenceDrawer'

const mockRegion: RegionMetadata = {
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
  layers: [],
}

const mockShelters: ShelterRecord[] = [
  {
    shelter_id: 'zs_a0d74bfdf1',
    name: '中山市实验小学',
    address: '中山市石岐区永盛街32号',
    community: '市教体局',
    capacity: 8000,
    area_sqm: 37000,
    phone: null,
    capacity_level: 'large',
    lon: 113.3858,
    lat: 22.547,
  },
  {
    shelter_id: 'zs_9886d2ef6a',
    name: '中山市华侨中学高中部',
    address: '中山市石岐街道大沙南路13号',
    community: '市教体局',
    capacity: 7600,
    area_sqm: 19000,
    phone: null,
    capacity_level: 'large',
    lon: 113.3879,
    lat: 22.5496,
  },
  {
    shelter_id: 'zs_16e73eb7d2',
    name: '中山市石岐中心小学室内应急避护场所',
    address: '广东省中山市东区东文路2号',
    community: '市教体局',
    capacity: 1400,
    area_sqm: 2850,
    phone: null,
    capacity_level: 'medium',
    lon: 113.4051,
    lat: 22.5201,
  },
  {
    shelter_id: 'zs_eb8b69df7b',
    name: '中山市石岐第一小学',
    address: '中山市石岐街道民权路',
    community: '市教体局',
    capacity: 200,
    area_sqm: 600,
    phone: null,
    capacity_level: 'small',
    lon: 113.3792,
    lat: 22.5311,
  },
]

function build22CompositeChecks() {
  const mkStageChecks = (stage: 'baseline' | 'damage' | 'recovery', budget: number | null, disabled: string[]) => [
    { check_id: 'DATA_VERSION_MISMATCH', passed: true, observed: 'shelterplan_module_a_v2.0-demo__shiqi', expected: 'shelterplan_module_a_v2.0-demo__shiqi' },
    { check_id: 'REGION_MISMATCH', passed: true, observed: 'shiqi', expected: 'shiqi' },
    {
      check_id: 'PARAMETER_DRIFT',
      passed: true,
      observed: {
        scenario_id: `c-123-${stage === 'damage' ? 'damaged' : stage === 'recovery' ? 'recovered' : 'baseline'}`,
        region_id: 'shiqi',
        population_demand_ratio: 0.2,
        max_walk_time_min: 15.0,
        budget_units: budget,
        disabled_shelter_ids: disabled,
      },
      expected: {
        scenario_id: `c-123-${stage === 'damage' ? 'damaged' : stage === 'recovery' ? 'recovered' : 'baseline'}`,
        region_id: 'shiqi',
        population_demand_ratio: 0.2,
        max_walk_time_min: 15.0,
        budget_units: budget,
        disabled_shelter_ids: disabled,
      },
    },
    { check_id: 'RESULT_BINDING_MISMATCH', passed: true, observed: `11f3736d2a87041081b7982832b1f55242888855bbc6a5c1aabee15770f2d6${stage.slice(0, 2)}`, expected: `11f3736d2a87041081b7982832b1f55242888855bbc6a5c1aabee15770f2d6${stage.slice(0, 2)}` },
    { check_id: 'RESULT_BINDING_MISMATCH', passed: true, observed: { result_id: `res-${stage}-uuid`, task_id: `c-123:${stage}` }, expected: { result_id: 'non-empty', task_id: `c-123:${stage}` } },
  ]
  return [
    { check_id: 'REGION_MISMATCH', passed: true, observed: 'shiqi', expected: 'shiqi' },
    ...mkStageChecks('baseline', null, []),
    ...mkStageChecks('damage', null, ['zs_a0d74bfdf1']),
    ...mkStageChecks('recovery', 6.0, ['zs_a0d74bfdf1']),
    { check_id: 'DAMAGE_STATE_LOST', passed: true, observed: ['zs_a0d74bfdf1'], expected: ['zs_a0d74bfdf1'] },
    { check_id: 'DAMAGE_STATE_LOST', passed: true, observed: ['zs_a0d74bfdf1'], expected: ['zs_a0d74bfdf1'] },
    { check_id: 'INVALID_RECOVERY_OPTIONS', passed: true, observed: 6.0, expected: 6.0 },
    { check_id: 'STAGE_VERIFICATION_FAILED', passed: true, observed: 'PASS_DEMO', expected: ['PASS_DEMO', 'PASS_VERIFIED'] },
    { check_id: 'STAGE_VERIFICATION_FAILED', passed: true, observed: 'PASS_DEMO', expected: ['PASS_DEMO', 'PASS_VERIFIED'] },
    { check_id: 'STAGE_VERIFICATION_FAILED', passed: true, observed: 'PASS_DEMO', expected: ['PASS_DEMO', 'PASS_VERIFIED'] },
  ]
}

const compositeTurn: TurnEnvelope = {
  turn_id: 't-rec-1',
  session_id: 's-1',
  status: 'SUCCEEDED',
  task_type: 'disaster_recovery',
  result_id: '749a248e-b7a3-42fa-b762-c51078812a56',
  data_version: 'shelterplan_module_a_v2.0-demo__shiqi',
  timings: { run_ms: 8540 },
  composite: {
    status: 'COMPLETED',
    constraint_checks: build22CompositeChecks(),
    stages: [
      { stage_id: 'baseline', status: 'COMPLETED', solver_status: 'OPTIMAL', duration_ms: 120, skill_ids: ['S01', 'S02', 'S03', 'S04'] },
      { stage_id: 'damage', status: 'COMPLETED', solver_status: 'OPTIMAL', duration_ms: 110, skill_ids: ['S01', 'S02', 'S03', 'S04'] },
      { stage_id: 'diagnose', status: 'COMPLETED', duration_ms: 42, skill_ids: ['S05'] },
      { stage_id: 'recovery', status: 'COMPLETED', solver_status: 'OPTIMAL', duration_ms: 360, skill_ids: ['S06', 'S07', 'S08', 'S12'] },
      { stage_id: 'compare', status: 'COMPLETED', duration_ms: 5 },
      { stage_id: 'verify', status: 'COMPLETED', duration_ms: 8 },
    ],
    comparison: {
      baseline: { served_demand: 11957.96696, total_demand: 120343.36 },
      damaged: { served_demand: 7157.96696 },
      recovered: {
        optimized_served_demand: 8057.96696,
        total_demand: 120343.36,
        total_cost_units: 6,
        budget_units: 6,
        selected_option_ids: ['RECOVERY_zs_9886d2ef6a'],
      },
      budget_units: 6,
      selected_option_ids: ['RECOVERY_zs_9886d2ef6a'],
    },
  },
}

const sampleRows: AssignmentRow[] = [
  { shelter_id: 'zs_a0d74bfdf1', load_persons: 0, utilization: 0 },
  { shelter_id: 'zs_9886d2ef6a', load_persons: 8049.999999, utilization: 0.9999998 },
  { shelter_id: 'zs_16e73eb7d2', load_persons: 1204, utilization: 0.86 },
  { shelter_id: 'zs_eb8b69df7b', load_persons: 90.0000015, utilization: 0.45 },
]

function renderDrawer(props: Partial<React.ComponentProps<typeof EvidenceDrawer>> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onClose = props.onClose ?? vi.fn()
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <EvidenceDrawer
        region={mockRegion}
        shelters={mockShelters}
        sessionId="s-1"
        resultId={compositeTurn.result_id!}
        resultRows={sampleRows}
        onClose={onClose}
        {...props}
      />
    </QueryClientProvider>,
  )
  return { ...utils, onClose }
}

describe('EvidenceDrawer (visionOS Deterministic Audit Sheet)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useWorkspace.setState({
      messages: [],
      recoveryPlan: null,
      stressedShelterIds: [],
      flyToTarget: null,
      selectedShelterId: null,
    })
  })

  it('cleans floating-point noise while keeping version strings intact', () => {
    expect(formatCleanNumber(90.0000015)).toBe('90')
    expect(formatCleanNumber(11957.97)).toBe('11,958')
    expect(cleanNumericNoise('负载 90.0000015 人，总安置 11957.97 人，版本 v2.0 (1.0.0)')).toBe(
      '负载 90 人，总安置 11,958 人，版本 v2.0 (1.0.0)',
    )
  })

  it('renders 22/22 composite checks in humanized Chinese with zero raw IDs, deduplicates API checks, and shows 3-stage hero', async () => {
    const checks22 = build22CompositeChecks()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/evidence/checks')) {
        return new Response(JSON.stringify({ section: 'checks', offset: 0, limit: 50, total: 22, has_more: false, items: checks22 }), { status: 200 })
      }
      if (url.includes('/evidence/optimization_checks')) {
        return new Response(JSON.stringify({ section: 'optimization_checks', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ section: 'other', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })
    }))

    useWorkspace.setState({
      recoveryPlan: {
        budget: 6,
        damagedIds: ['zs_a0d74bfdf1'],
        candidates: [{ shelterId: 'zs_9886d2ef6a', capacity: 450, cost: 3 }],
      },
      messages: [{ id: compositeTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: compositeTurn }],
    })

    renderDrawer()

    const dialog = screen.getByRole('dialog', { name: '计算证据与 Verifier 审计' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    // Hero displays exact 22 / 22 count and 3-stage summary with clean rounded integers
    expect(screen.getByText('项约束全部通过 · 0 违约')).toBeInTheDocument()
    const stageStrip = screen.getByLabelText('灾前、受灾后与恢复后安置人数')
    expect(stageStrip.textContent).toContain('11,958人')
    expect(stageStrip.textContent).toContain('7,158人')
    expect(stageStrip.textContent).toContain('8,058人')
    expect(screen.getByText('预算 6 / 6 单位')).toBeInTheDocument()

    // Only 3 clean segmented tabs; legacy 敏感性扫描点 is gone
    expect(screen.getByRole('tab', { name: /约束核验/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /场所负荷/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /执行轨迹/ })).toBeInTheDocument()
    expect(screen.queryByText(/敏感性扫描点/)).not.toBeInTheDocument()

    // Humanized check titles & Chinese shelter names (no raw zs_ IDs or raw English enums)
    await waitFor(() => {
      expect(screen.getAllByText('受灾停用状态保持').length).toBeGreaterThanOrEqual(2)
    })
    expect(screen.getAllByText('绑定一致').length).toBeGreaterThanOrEqual(3)
    expect(screen.getAllByText(/中山市实验小学/).length).toBeGreaterThanOrEqual(2)
    expect(dialog.textContent).not.toContain('zs_a0d74bfdf1')
    expect(dialog.textContent).not.toContain('RECOVERY_zs_')
    expect(dialog.textContent).not.toContain('DAMAGE_STATE_LOST')
    expect(dialog.textContent).not.toContain('门控')
    expect(dialog.textContent).not.toContain('749a248e-b7a3-42fa-b762-c51078812a56')
  })

  it('renders shelter load bars with exact semantic tones and flies to map + closes on row click', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ section: 'checks', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })))

    useWorkspace.setState({
      recoveryPlan: {
        budget: 6,
        damagedIds: ['zs_a0d74bfdf1'],
        candidates: [{ shelterId: 'zs_9886d2ef6a', capacity: 450, cost: 3 }],
      },
      messages: [{ id: compositeTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: compositeTurn }],
    })

    const { container, onClose } = renderDrawer()
    fireEvent.click(screen.getByRole('tab', { name: /场所负荷/ }))

    expect(screen.getByText('受灾停用')).toBeInTheDocument()
    expect(screen.getByText('扩容 +450')).toBeInTheDocument()
    expect(container.querySelector('.ev-load-fill.tone-full')).toBeInTheDocument()
    expect(container.querySelector('.ev-load-fill.tone-expanded-seg')).toBeInTheDocument()
    expect(container.querySelector('.ev-load-fill.tone-high')).toBeInTheDocument()
    expect(container.querySelector('.ev-load-fill.tone-ok')).toBeInTheDocument()
    expect(screen.getByText('90 / 200 人')).toBeInTheDocument()

    // Click an expanded shelter row -> flies map & closes drawer
    fireEvent.click(screen.getByRole('button', { name: /中山市华侨中学高中部/ }))
    expect(onClose).toHaveBeenCalledTimes(1)
    const state = useWorkspace.getState()
    expect(state.selectedShelterId).toBe('zs_9886d2ef6a')
    expect(state.flyToTarget?.lon).toBeCloseTo(113.3879, 4)
    expect(state.flyToTarget?.lat).toBeCloseTo(22.5496, 4)
  })

  it('renders execution trace pipeline, skill steps, and deficit samples without harsh error boxes when sub-endpoints fail', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/evidence/trace')) {
        return new Response(JSON.stringify({
          section: 'trace',
          offset: 0,
          limit: 100,
          total: 2,
          has_more: false,
          items: [
            { stage_id: 'baseline', skill_id: 'S04', duration_ms: 71.55, status: 'SUCCEEDED', cache_hit: true, output_hash: '8c937b0e881f63ea88b243ebdcf8a755ff73f5114c7cc2283889e332d60b696f' },
            { stage_id: 'recovery', skill_id: 'S07', duration_ms: 142.3, status: 'SUCCEEDED', cache_hit: false },
          ],
        }), { status: 200 })
      }
      if (url.includes('/evidence/deficits')) {
        return new Response(JSON.stringify({
          section: 'deficits',
          offset: 0,
          limit: 10,
          total: 2,
          has_more: false,
          items: [{ demand_id: 'shiqi__d_00000_00052', demand_persons: 24.5768, unserved_persons: 24.5768 }],
        }), { status: 200 })
      }
      // Simulate 403 error on checks/opt_checks to verify graceful zero-red-error degradation
      return new Response(JSON.stringify({ detail: 'result not available to this session' }), { status: 403 })
    }))

    useWorkspace.setState({
      messages: [{ id: compositeTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: compositeTurn }],
    })

    renderDrawer()

    // Even when API returns 403, composite checks still display with zero error text
    await waitFor(() => {
      expect(screen.queryByText(/读取失败/)).not.toBeInTheDocument()
    })
    expect(screen.getByText('项约束全部通过 · 0 违约')).toBeInTheDocument()

    // Switch to 执行轨迹 tab
    fireEvent.click(screen.getByRole('tab', { name: /执行轨迹/ }))
    expect(screen.getByText('灾后恢复六阶段确定性流水线')).toBeInTheDocument()
    expect(await screen.findByText('容量约束需求分配')).toBeInTheDocument()
    expect(screen.getByText('预算约束全局寻优')).toBeInTheDocument()
    expect(await screen.findByText('网格 #00000-00052')).toBeInTheDocument()
    expect(screen.getByText('缺口 24.6 / 24.6 人')).toBeInTheDocument()
  })

  it('toggles unmodified raw JSON proof, shows vermilion alert on failed checks, and closes on Escape / backdrop click', async () => {
    const failedTurn: TurnEnvelope = {
      ...compositeTurn,
      composite: {
        ...compositeTurn.composite!,
        constraint_checks: [
          { check_id: 'SHELTER_CAPACITY', passed: false, observed: 90.0000015, expected: 80.0 },
          { check_id: 'BUDGET', passed: true, observed: 6.0, expected: 6.0 },
        ],
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ section: 'checks', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })))
    useWorkspace.setState({
      messages: [{ id: failedTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: failedTurn }],
    })

    const { container, onClose } = renderDrawer()
    expect(screen.getByText('检测到 1 项约束违约')).toBeInTheDocument()
    expect(container.querySelector('.ev-hero.is-alert')).toBeInTheDocument()
    expect(screen.getByText('未通过项告警')).toBeInTheDocument()

    // Raw JSON toggle exposes unmodified raw fields and hides the 3-tab segmented bar
    const jsonBtn = screen.getByRole('button', { name: '原始 JSON' })
    fireEvent.click(jsonBtn)
    expect(screen.queryByRole('tablist', { name: '审计明细分类' })).not.toBeInTheDocument()
    expect(screen.getByText('#749a248e')).toBeInTheDocument()
    expect(screen.getByText(/90\.0000015/)).toBeInTheDocument()
    expect(screen.getByText(/SHELTER_CAPACITY/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '结构化视图' }))
    expect(screen.getByRole('tablist', { name: '审计明细分类' })).toBeInTheDocument()
    expect(screen.getByText('避难场所容量上限')).toBeInTheDocument()

    // Clicking inside sheet does not close; clicking backdrop closes; Escape closes
    fireEvent.click(container.querySelector('.ev-sheet')!)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(container.querySelector('.ev-backdrop')!)
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('shows clean empty state when no result exists', () => {
    renderDrawer({ resultId: null, resultRows: [] })
    expect(screen.getByText('尚未产生可审计的求解结果')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '关闭审计抽屉' })).toBeInTheDocument()
  })

  it('humanizes multi-shelter disabled lists and multi-tier _T1/_T2 options cleanly across all 3 tabs without double-summing tier capacity', async () => {
    const shelterMap = new Map(mockShelters.map((s) => [s.shelter_id, s]))
    expect(formatOptionLabel('RECOVERY_zs_9886d2ef6a_T2', shelterMap)).toBe('中山市华侨中学高中部 · Ⅱ档')
    expect(formatOptionLabel('OPT_zs_16e73eb7d2_T1', shelterMap)).toBe('中山市石岐中心小学室内应急避护场所 · Ⅰ档')
    expect(humanizeAuditText('选中 RECOVERY_zs_9886d2ef6a_T2 与 RECOVERY_zs_16e73eb7d2_T1', shelterMap, mockRegion)).toBe(
      '选中 「中山市华侨中学高中部 · Ⅱ档」 与 「中山市石岐中心小学室内应急避护场所 · Ⅰ档」',
    )

    const multiDisabled = ['zs_a0d74bfdf1', 'zs_eb8b69df7b']
    const multiTierChecks = [
      { check_id: 'DAMAGE_STATE_LOST', passed: true, observed: multiDisabled, expected: multiDisabled },
      {
        check_id: 'PARAMETER_DRIFT',
        passed: true,
        observed: {
          scenario_id: 'c-multi-recovered',
          region_id: 'shiqi',
          population_demand_ratio: 0.2,
          max_walk_time_min: 15.0,
          budget_units: 8.0,
          disabled_shelter_ids: multiDisabled,
        },
        expected: {
          scenario_id: 'c-multi-recovered',
          region_id: 'shiqi',
          population_demand_ratio: 0.2,
          max_walk_time_min: 15.0,
          budget_units: 8.0,
          disabled_shelter_ids: multiDisabled,
        },
      },
      { check_id: 'OPTION_IDS', passed: true, observed: ['RECOVERY_zs_9886d2ef6a_T2', 'RECOVERY_zs_16e73eb7d2_T1'], expected: 'known unique options' },
      { check_id: 'COMBINATION_POLICY', passed: true, observed: ['RECOVERY_zs_9886d2ef6a_T2', 'RECOVERY_zs_16e73eb7d2_T1'], expected: 'standalone/stackable' },
    ]
    const multiTurn: TurnEnvelope = {
      ...compositeTurn,
      turn_id: 't-multi-tier',
      result_id: 'res-multi-tier-9999',
      composite: {
        ...compositeTurn.composite!,
        constraint_checks: multiTierChecks,
        comparison: {
          ...compositeTurn.composite!.comparison!,
          budget_units: 8,
          selected_option_ids: ['RECOVERY_zs_9886d2ef6a_T2', 'RECOVERY_zs_16e73eb7d2_T1'],
          recovered: {
            optimized_served_demand: 9250,
            total_demand: 120343.36,
            total_cost_units: 8,
            budget_units: 8,
            selected_option_ids: ['RECOVERY_zs_9886d2ef6a_T2', 'RECOVERY_zs_16e73eb7d2_T1'],
          },
        },
      },
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ section: 'checks', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })))

    // Two mutually-exclusive tiers (T1 +450 AND T2 +900) exist for zs_9886d2ef6a; ONLY T2 (+900) was selected!
    useWorkspace.setState({
      recoveryPlan: {
        budget: 8,
        damagedIds: multiDisabled,
        candidates: [
          { optionId: 'RECOVERY_zs_9886d2ef6a_T1', shelterId: 'zs_9886d2ef6a', capacity: 450, cost: 3, tier: 1, tierLabel: 'Ⅰ档', policy: 'standalone' },
          { optionId: 'RECOVERY_zs_9886d2ef6a_T2', shelterId: 'zs_9886d2ef6a', capacity: 900, cost: 5, tier: 2, tierLabel: 'Ⅱ档', policy: 'standalone' },
          { optionId: 'RECOVERY_zs_16e73eb7d2_T1', shelterId: 'zs_16e73eb7d2', capacity: 450, cost: 3, tier: 1, tierLabel: 'Ⅰ档', policy: 'standalone' },
        ],
      },
      messages: [{ id: multiTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: multiTurn }],
    })

    const multiRows: AssignmentRow[] = [
      { shelter_id: 'zs_a0d74bfdf1', load_persons: 0, utilization: 0 },
      { shelter_id: 'zs_eb8b69df7b', load_persons: 0, utilization: 0 },
      { shelter_id: 'zs_9886d2ef6a', load_persons: 8500, utilization: 1.0 },
      { shelter_id: 'zs_16e73eb7d2', load_persons: 1850, utilization: 1.0 },
    ]

    renderDrawer({ resultId: multiTurn.result_id!, resultRows: multiRows })

    const dialog = screen.getByRole('dialog', { name: '计算证据与 Verifier 审计' })
    // Hero meta chips reflect 2 disabled hubs & 2 expansion options
    expect(screen.getByText('2 处受灾停用')).toBeInTheDocument()
    expect(screen.getByText('2 项扩容')).toBeInTheDocument()

    // Checks tab shows humanized multi-shelter + multi-tier labels with zero raw _T1/_T2/zs_ leaks
    expect(screen.getByText('锁定 2 处')).toBeInTheDocument()
    expect(screen.getAllByText(/中山市华侨中学高中部 · Ⅱ档/).length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText(/中山市石岐中心小学室内应急避护场所 · Ⅰ档/).length).toBeGreaterThanOrEqual(2)
    expect(dialog.textContent).not.toMatch(/_T[12]\b/i)
    expect(dialog.textContent).not.toMatch(/\bzs_[a-f0-9]{6,12}\b/i)

    // Loads tab: ONLY T2 (+900, NOT 450+900=1350!) is applied to zs_9886d2ef6a; 2 damaged rows pinned at top
    fireEvent.click(screen.getByRole('tab', { name: /场所负荷/ }))
    expect(screen.getAllByText('受灾停用')).toHaveLength(2)
    expect(screen.getByText('Ⅱ档 · +900')).toBeInTheDocument()
    expect(screen.getByText('Ⅰ档 · +450')).toBeInTheDocument()
    expect(screen.getByText('8,500 / 8,500 人')).toBeInTheDocument()
    expect(screen.queryByText(/1,350/)).not.toBeInTheDocument()
    expect(dialog.textContent).not.toMatch(/_T[12]\b/i)

    // Trace tab: multi-shelter damage description + selected tier chips under recovery stage
    fireEvent.click(screen.getByRole('tab', { name: /执行轨迹/ }))
    expect(screen.getByText(/同时停用 2 处受灾场所/)).toBeInTheDocument()
    expect(screen.getByText('中山市华侨中学高中部 · Ⅱ档')).toBeInTheDocument()
    expect(screen.getByText('中山市石岐中心小学室内应急避护场所 · Ⅰ档')).toBeInTheDocument()
    expect(dialog.textContent).not.toMatch(/_T[12]\b/i)
    expect(dialog.textContent).not.toMatch(/\bzs_[a-f0-9]{6,12}\b/i)
  })

  it('uses authoritative composite.comparison.selected_options even when local recoveryPlan is absent', () => {
    const authTurn: TurnEnvelope = {
      ...compositeTurn,
      turn_id: 't-auth-opt',
      result_id: 'res-auth-opt',
      composite: {
        ...compositeTurn.composite!,
        constraint_checks: [
          { check_id: 'DAMAGE_STATE_LOST', passed: true, observed: ['zs_a0d74bfdf1', 'zs_eb8b69df7b'], expected: ['zs_a0d74bfdf1', 'zs_eb8b69df7b'] },
        ],
        comparison: {
          ...compositeTurn.composite!.comparison!,
          selected_option_ids: ['RECOVERY_zs_9886d2ef6a_T2'],
          // Authoritative MIP selected_options from Round 5 Module B/C backend
          selected_options: [
            {
              option_id: 'RECOVERY_zs_9886d2ef6a_T2',
              shelter_id: 'zs_9886d2ef6a',
              delta_capacity_persons: 1200,
              cost_units: 5,
              combination_policy: 'standalone',
            },
          ],
        } as TurnEnvelope['composite'] extends { comparison?: infer C } ? C : never,
      },
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ section: 'checks', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })))
    useWorkspace.setState({
      recoveryPlan: null,
      messages: [{ id: authTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: authTurn }],
    })
    renderDrawer({
      resultId: 'res-auth-opt',
      resultRows: [
        { shelter_id: 'zs_a0d74bfdf1', load_persons: 0, utilization: 0 },
        { shelter_id: 'zs_eb8b69df7b', load_persons: 0, utilization: 0 },
        { shelter_id: 'zs_9886d2ef6a', load_persons: 8800, utilization: 1.0 },
      ],
    })
    fireEvent.click(screen.getByRole('tab', { name: /场所负荷/ }))
    expect(screen.getByText('Ⅱ档 · +1,200')).toBeInTheDocument()
    expect(screen.getByText('8,800 / 8,800 人')).toBeInTheDocument()
  })

  it('renders greenfield_plan header, 3-tile summary strip, humanized checks, virtual loads with click-to-fly, G01-G03 trace, and semantic_parse provenance', async () => {
    const mockGreenfield: GreenfieldSummary = {
      facility_mode: 'hybrid',
      target_coverage_ratio: 0.9,
      achieved_target: true,
      max_reachable_coverage_ratio: 0.986,
      baseline_served_demand: 11957.96,
      final_served_demand: 108558.12,
      added_served_demand: 96600.16,
      total_demand: 120343.36,
      baseline_coverage_ratio: 0.0994,
      final_coverage_ratio: 0.9021,
      weighted_walk_time_min: 7.4,
      walk_catchment_m: 726.5,
      existing_active_count: 25,
      existing_served_demand: 11957.96,
      existing_total_capacity: 25000,
      total_new_sites: 25,
      permanent_count: 14,
      temporary_count: 11,
      permanent_unit_capacity: 5000,
      temporary_unit_capacity: 1800,
      permanent_unit_cost: 5,
      temporary_unit_cost: 2,
      new_total_capacity: 89800,
      new_served_demand: 96600.16,
      new_capacity_utilization: 0.892,
      total_cost_units: 92,
      all_permanent_cost_units: 125,
      cost_saved_units: 33,
      cost_saved_ratio: 0.264,
      proposed_sites: [
        {
          site_id: 'GF_PERM_01',
          name: '莲塘社区·拟建永久所01',
          facility_type: 'permanent',
          lon: 113.3812,
          lat: 22.5364,
          capacity_persons: 5000,
          served_persons: 4650,
          utilization: 0.93,
          cost_units: 5,
          covered_nodes: 245,
          catchment_radius_m: 726.5,
          nearest_community: '莲塘社区',
        },
        {
          site_id: 'GF_TEMP_02',
          name: '民生社区·拟建临时所02',
          facility_type: 'temporary',
          lon: 113.3741,
          lat: 22.5289,
          capacity_persons: 1800,
          served_persons: 1530,
          utilization: 0.85,
          cost_units: 2,
          covered_nodes: 112,
          catchment_radius_m: 726.5,
          nearest_community: '民生社区',
        },
      ],
      pareto_curve: [
        { target_ratio: 0.75, coverage_ratio: 0.752, served_demand: 90498, cost_units: 66, new_sites: 18, permanent_count: 10, temporary_count: 8 },
        { target_ratio: 0.90, coverage_ratio: 0.902, served_demand: 108558, cost_units: 92, new_sites: 25, permanent_count: 14, temporary_count: 11 },
      ],
    }

    const greenfieldTurn: TurnEnvelope = {
      turn_id: 't-gf-1',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
      result_id: 'gf-res-88442211',
      data_version: 'shelterplan_module_a_v2.0-demo__shiqi',
      timings: { run_ms: 640 },
      greenfield: mockGreenfield,
      semantic_parse: {
        mode: 'llm_tool_call',
        tool_name: 'plan_new_shelters',
        arguments: {
          target_coverage_ratio: 0.9,
          facility_mode: 'hybrid',
          max_walk_time_min: 15,
          population_demand_ratio: 0.2,
        },
        summary_zh: '选址新建规划 · 目标覆盖 0.9 · 建制 智能混合 · 步行 15 分钟 · 需求比例 0.2',
      },
    }

    const gfChecks = [
      {
        check_id: 'SERVED_DEMAND_ADDITIVITY',
        passed: true,
        observed: { existing_served_demand: 11958, new_served_demand: 96600, final_served_demand: 108558 },
        expected: 108558,
      },
      { check_id: 'ZERO_OVERLOAD', passed: true, observed: 0, expected: 0 },
      { check_id: 'GREENFIELD_CAPACITY', passed: true, object_id: 'GF_PERM_01', observed: 4650, expected: 5000 },
      { check_id: 'FACILITY_MUTUAL_EXCLUSION', passed: true, observed: 'hybrid', expected: 'mutually_exclusive' },
      { check_id: 'WALK_TIME_THRESHOLD', passed: true, observed: 14.6, expected: 15.0 },
      { check_id: 'ZERO_WASTE_POSTPASS', passed: true, observed: 0, expected: 0 },
      { check_id: 'TARGET_COVERAGE', passed: true, observed: 0.9021, expected: 0.9 },
    ]

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/evidence/checks')) {
        return new Response(JSON.stringify({ section: 'checks', offset: 0, limit: 50, total: gfChecks.length, has_more: false, items: gfChecks }), { status: 200 })
      }
      if (url.includes('/evidence/trace')) {
        return new Response(JSON.stringify({
          section: 'trace',
          offset: 0,
          limit: 100,
          total: 4,
          has_more: false,
          items: [
            { skill_id: 'G01', duration_ms: 85, status: 'SUCCEEDED', cache_hit: false },
            { skill_id: 'G02', duration_ms: 340, status: 'SUCCEEDED', cache_hit: false },
            { skill_id: 'G03', duration_ms: 170, status: 'SUCCEEDED', cache_hit: false },
            { skill_id: 'S12', duration_ms: 12, status: 'SUCCEEDED', cache_hit: false },
          ],
        }), { status: 200 })
      }
      if (url.includes('/layers')) {
        return new Response(JSON.stringify({
          result_id: greenfieldTurn.result_id,
          variant: 'auto',
          layers: [
            { layer_id: 'proposed_shelters', variant: 'auto', kind: 'point_table', sites: mockGreenfield.proposed_sites },
            { layer_id: 'shelter_utilization', variant: 'auto', kind: 'point_table', rows: sampleRows },
          ],
          deficits: { count: 0, sample: [] },
          data_version: mockRegion.data_version,
          data_status: 'DEMO_ONLY',
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ section: 'other', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })
    }))

    // Seed stale recoveryPlan to ensure prior disaster recovery state never bleeds onto greenfield_plan audit
    useWorkspace.setState({
      recoveryPlan: {
        budget: 16,
        damagedIds: ['zs_a0d74bfdf1'],
        candidates: [{ shelterId: 'zs_9886d2ef6a', capacity: 1200, cost: 5 }],
      },
      messages: [{ id: greenfieldTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: greenfieldTurn }],
    })

    const { container, onClose } = renderDrawer({ resultId: greenfieldTurn.result_id!, resultRows: sampleRows })
    const dialog = screen.getByRole('dialog', { name: '计算证据与 Verifier 审计' })

    // Header & 3-tile Greenfield Summary Strip
    expect(screen.getByText('石岐街道 · 临时/永久选址新建规划')).toBeInTheDocument()
    const gfStrip = screen.getByLabelText('现状覆盖、规划后覆盖与拟建规模')
    expect(gfStrip.textContent).toContain('9.9%')
    expect(gfStrip.textContent).toContain('11,958 人')
    expect(gfStrip.textContent).toContain('90.2%')
    expect(gfStrip.textContent).toContain('+96,600')
    expect(gfStrip.textContent).toContain('108,558 人')
    expect(gfStrip.textContent).toContain('永久 14 · 临时 11')
    expect(gfStrip.textContent).toContain('成本 92 单位')
    expect(screen.getByText('HiGHS 选址最优')).toBeInTheDocument()
    expect(screen.getByText('新建利用率 89%')).toBeInTheDocument()
    expect(screen.getByText('较纯永久省 26%')).toBeInTheDocument()
    expect(screen.queryByText(/预算 16/)).not.toBeInTheDocument()

    // Tab 1: Humanized greenfield checks with zero raw site IDs or raw English codes
    expect(await screen.findByText('现状与拟建服务量守恒')).toBeInTheDocument()
    expect(screen.getByText('全区避难所零超载校验')).toBeInTheDocument()
    expect(screen.getByText('临时/永久建制互斥约束')).toBeInTheDocument()
    expect(screen.getByText('步行可达时间阈值')).toBeInTheDocument()
    expect(screen.getByText('资源集约与零闲置校验')).toBeInTheDocument()
    expect(screen.getByText(/「莲塘社区·拟建永久所01」 分配 4,650 人/)).toBeInTheDocument()
    expect(dialog.textContent).not.toContain('GF_PERM_01')
    expect(dialog.textContent).not.toContain('GF_TEMP_02')
    expect(dialog.textContent).not.toContain('ZERO_OVERLOAD')
    expect(dialog.textContent).not.toContain('门控')

    // Tab 2: Virtual planned shelters pinned at top with cyan/amber pills + click-to-fly
    fireEvent.click(screen.getByRole('tab', { name: /场所负荷/ }))
    expect(screen.getByText('拟建虚拟避难所（尚未建设）')).toBeInTheDocument()
    expect(screen.getByText('现状已建避难场所')).toBeInTheDocument()
    expect(screen.getByText('拟建永久')).toBeInTheDocument()
    expect(screen.getByText('拟建临时')).toBeInTheDocument()
    expect(container.querySelector('.ev-role-badge.is-virtual-perm')).toBeInTheDocument()
    expect(container.querySelector('.ev-role-badge.is-virtual-temp')).toBeInTheDocument()
    expect(container.querySelector('.ev-load-fill.tone-virtual-perm')).toBeInTheDocument()
    expect(container.querySelector('.ev-load-fill.tone-virtual-temp')).toBeInTheDocument()
    expect(screen.getByText('4,650 / 5,000 人')).toBeInTheDocument()
    expect(screen.getByText('1,530 / 1,800 人')).toBeInTheDocument()
    expect(screen.queryByText('受灾停用')).not.toBeInTheDocument()

    // Tab 3: G01-G03 skills + semantic_parse tool-call provenance
    fireEvent.click(screen.getByRole('tab', { name: /执行轨迹/ }))
    expect(screen.getByText('语义拆解与工具调用溯源')).toBeInTheDocument()
    expect(screen.getByText('模型原生工具调用')).toBeInTheDocument()
    expect(screen.getByText('新建避难所选址规划')).toBeInTheDocument()
    expect(screen.getByText('plan_new_shelters')).toBeInTheDocument()
    expect(screen.getByText('目标覆盖 90%')).toBeInTheDocument()
    expect(screen.getByText('建制 智能混合')).toBeInTheDocument()
    expect(screen.getByText(/需求比例 20%/)).toBeInTheDocument()
    expect(screen.queryByText(/需求比例 0\.2\b/)).not.toBeInTheDocument()
    expect(humanizeSemanticSummary('选址新建规划 · 需求比例 0.25 · 目标覆盖率 0.9', new Map(), mockRegion)).toBe(
      '选址新建规划 · 需求比例 25% · 目标覆盖率 90%',
    )
    expect(await screen.findByText('盲区空间聚类与候选选址')).toBeInTheDocument()
    expect(screen.getByText('临时/永久混合选址 MILP')).toBeInTheDocument()
    expect(screen.getByText('帕累托边际效用扫描')).toBeInTheDocument()
    expect(screen.getByText('证据链与证书封装')).toBeInTheDocument()

    // Raw JSON includes unmodified greenfield_summary and semantic_parse
    fireEvent.click(screen.getByRole('button', { name: '原始 JSON' }))
    expect(screen.getByText(/greenfield_summary/)).toBeInTheDocument()
    expect(screen.getByText(/plan_new_shelters/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '结构化视图' }))

    // Switch back to loads and click virtual shelter row -> flies to virtual coordinates & closes
    fireEvent.click(screen.getByRole('tab', { name: /场所负荷/ }))
    fireEvent.click(screen.getByRole('button', { name: /莲塘社区·拟建永久所01/ }))
    expect(onClose).toHaveBeenCalledTimes(1)
    const state = useWorkspace.getState()
    expect(state.selectedShelterId).toBe('GF_PERM_01')
    expect(state.flyToTarget?.lon).toBeCloseTo(113.3812, 4)
    expect(state.flyToTarget?.lat).toBeCloseTo(22.5364, 4)
  })

  it('fetches and humanizes all 6 backend GF_* verifier checks from tail slice when baseline checks exceed page size', async () => {
    const gfTailChecks = [
      {
        check_id: 'GF_DEMAND_CONSERVATION',
        passed: true,
        observed: { existing_served: 11957.96, new_served: 96600.16, final_served: 108558.12 },
        limit: 120343.36,
        message: 'Existing + new served demand matches total allocation and stays within total regional demand.',
      },
      {
        check_id: 'GF_SNAP_AND_NODE_BOUNDS',
        passed: true,
        observed: { max_node_excess: 0.0, all_snap_ok: true },
        limit: 0.0,
        message: 'All fine-grid allocations respect residual node demand and road snap_ok admission.',
      },
      {
        check_id: 'GF_SITE_CAPACITY_BOUND',
        passed: true,
        observed: 0.0,
        limit: 0.0,
        message: 'Every proposed virtual shelter respects its temporary/permanent capacity ceiling.',
      },
      {
        check_id: 'GF_WALK_CATCHMENT_BOUND',
        passed: true,
        observed: 718.42,
        limit: 726.56,
        message: 'All assigned fine demand nodes lie within the Module A equivalent walking catchment radius.',
      },
      {
        check_id: 'GF_FACILITY_MODE_AND_GEO',
        passed: true,
        observed: { facility_mode: 'hybrid', permanent: 14, temporary: 11 },
        limit: 'hybrid',
        message: 'Proposed sites conform to facility_mode policy, unique IDs, and WGS84 coordinates.',
      },
      {
        check_id: 'GF_COST_AND_LIMITS',
        passed: true,
        observed: { total_cost_units: 92, total_new_sites: 25 },
        limit: { budget_units: null, max_new_sites: null },
        message: 'Total cost equals 5*permanent + 2*temporary and obeys optional budget/site caps.',
      },
    ]

    const gfTurn: TurnEnvelope = {
      turn_id: 't-gf-tail',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
      result_id: 'gf-res-tail-7766',
      greenfield: {
        facility_mode: 'hybrid',
        target_coverage_ratio: 0.9,
        achieved_target: true,
        max_reachable_coverage_ratio: 0.986,
        baseline_served_demand: 11957.96,
        final_served_demand: 108558.12,
        added_served_demand: 96600.16,
        total_demand: 120343.36,
        baseline_coverage_ratio: 0.0994,
        final_coverage_ratio: 0.9021,
        weighted_walk_time_min: 7.4,
        walk_catchment_m: 726.56,
        existing_active_count: 25,
        existing_served_demand: 11957.96,
        existing_total_capacity: 25000,
        total_new_sites: 25,
        permanent_count: 14,
        temporary_count: 11,
        permanent_unit_capacity: 5000,
        temporary_unit_capacity: 1800,
        permanent_unit_cost: 5,
        temporary_unit_cost: 2,
        new_total_capacity: 89800,
        new_served_demand: 96600.16,
        new_capacity_utilization: 0.892,
        total_cost_units: 92,
        all_permanent_cost_units: 125,
        cost_saved_units: 33,
        cost_saved_ratio: 0.264,
        proposed_sites: [],
        pareto_curve: [],
      },
    }

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/evidence/checks') && url.includes('offset=0')) {
        return new Response(JSON.stringify({
          section: 'checks',
          offset: 0,
          limit: 50,
          total: 7766,
          has_more: true,
          items: [
            { check_id: 'REGION_ID', passed: true, observed: 'shiqi', limit: 'shiqi' },
            { check_id: 'DEMAND_CONSERVATION', passed: true, object_id: 'shiqi__d_00000_00001', observed: { served: 12, deficit: 0, demand: 12 } },
          ],
        }), { status: 200 })
      }
      if (url.includes('/evidence/checks') && url.includes('offset=7754')) {
        return new Response(JSON.stringify({
          section: 'checks',
          offset: 7754,
          limit: 12,
          total: 7766,
          has_more: false,
          items: gfTailChecks,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ section: 'other', offset: 0, limit: 50, total: 0, has_more: false, items: [] }), { status: 200 })
    }))

    useWorkspace.setState({
      messages: [{ id: gfTurn.turn_id, role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: gfTurn }],
    })

    renderDrawer({ resultId: gfTurn.result_id!, resultRows: [] })
    const dialog = screen.getByRole('dialog', { name: '计算证据与 Verifier 审计' })

    expect(await screen.findByText('现状与拟建服务量守恒')).toBeInTheDocument()
    expect(screen.getByText('路网吸附准入与网格需求边界')).toBeInTheDocument()
    expect(screen.getByText('拟建场所零超载校验')).toBeInTheDocument()
    expect(screen.getByText('步行可达服务半径校验')).toBeInTheDocument()
    expect(screen.getByText('临时/永久建制互斥与坐标合规')).toBeInTheDocument()
    expect(screen.getByText('建设成本核算与规模约束')).toBeInTheDocument()
    expect(screen.getByText(/最远需求网格分配路网距离 718 米/)).toBeInTheDocument()
    expect(screen.getByText(/按 5×永久 \+ 2×临时 精确核算总成本 92 单位/)).toBeInTheDocument()
    expect(dialog.textContent).not.toContain('GF_DEMAND_CONSERVATION')
    expect(dialog.textContent).not.toContain('Existing + new served demand')
    expect(dialog.textContent).not.toContain('snap_ok')
  })
})
