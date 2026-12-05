import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  GreenfieldSummary,
  RegionMetadata,
  ResultLayer,
  ShelterRecord,
  TurnEnvelope,
} from '../api/types'
import { useWorkspace } from '../state/workspace'
import {
  compactLabel,
  compactSiteLabel,
  DiagnosticVisualDashboard,
  ExpansionLeapChart,
  GreenfieldPlanDashboard,
  mergeSheltersWithProposed,
  RegionalBaselineDashboard,
  ShelterSystemStructureChart,
  StrategyMechanismChart,
} from './ResultsCharts'
import { BriefingStageSwitch, ResultsPage, type SwitchThumbRect } from './ResultsPage'

type CapturedChartProps = {
  option: Record<string, unknown>
  onEvents?: { click?: (params: Record<string, unknown>) => void }
}

const capturedCharts: CapturedChartProps[] = []

vi.mock('echarts-for-react', () => ({
  default: ({ option, onEvents }: CapturedChartProps) => {
    const index = capturedCharts.length
    capturedCharts.push({ option, onEvents })
    return (
      <div
        data-testid={`mock-echart-${index}`}
        data-has-click={onEvents?.click ? 'true' : 'false'}
        onClick={() => onEvents?.click?.({ dataIndex: 0 })}
      />
    )
  },
}))

const sampleShelters: ShelterRecord[] = [
  {
    shelter_id: 'zs_hub_1',
    name: '中山市实验小学',
    address: '中山市石岐区永盛街32号',
    community: '市教体局',
    capacity: 8000,
    area_sqm: 37000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3858,
    lat: 22.547,
  },
  {
    shelter_id: 'zs_hub_2',
    name: '中山市华侨中学高中部',
    address: '中山市石岐街道大沙南路13号',
    community: '市教体局',
    capacity: 7600,
    area_sqm: 19000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3879,
    lat: 22.5496,
  },
  {
    shelter_id: 'zs_hub_3',
    name: '孙中山纪念堂前广场',
    address: '孙文中路',
    community: '石岐街道',
    capacity: 4800,
    area_sqm: 12000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3821,
    lat: 22.5234,
  },
  {
    shelter_id: 'zs_mid_1',
    name: '中山市石岐中心小学室内应急避护场所',
    address: '东文路2号',
    community: '市教体局',
    capacity: 1400,
    area_sqm: 2850,
    phone: null,
    capacity_level: 'high',
    lon: 113.4051,
    lat: 22.5201,
  },
  {
    shelter_id: 'zs_mid_2',
    name: '中山漫画馆',
    address: '逸仙湖公园',
    community: '石岐街道',
    capacity: 720,
    area_sqm: 1500,
    phone: null,
    capacity_level: 'medium',
    lon: 113.381,
    lat: 22.529,
  },
  {
    shelter_id: 'zs_small_1',
    name: '中山市华侨中学初中部',
    address: '民族东路',
    community: '市教体局',
    capacity: 100,
    area_sqm: 400,
    phone: null,
    capacity_level: 'medium',
    lon: 113.386,
    lat: 22.531,
  },
  {
    shelter_id: 'zs_small_2',
    name: '石岐实验小学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 90,
    area_sqm: 300,
    phone: null,
    capacity_level: 'medium',
    lon: 113.389,
    lat: 22.527,
  },
  {
    shelter_id: 'zs_small_3',
    name: '石岐街道烟墩社区应急避难场所',
    address: '烟墩社区',
    community: '烟墩社区',
    capacity: 10,
    area_sqm: 80,
    phone: null,
    capacity_level: 'low',
    lon: 113.379,
    lat: 22.522,
  },
]

const sampleRegion: RegionMetadata = {
  region_id: 'shiqi',
  town: '石岐街道',
  role: 'supplementary',
  data_version: 'v2.0',
  release_status: 'PASS_DEMO',
  data_status: 'DEMO_ONLY',
  enabled: true,
  demand_nodes: 7336,
  shelters: 8,
  od_rows: 183400,
  reachable_pairs: 178000,
  population_estimate: 601716.8,
  coverage: {
    '10': {
      threshold_min: 10,
      demand_nodes: 7336,
      covered_nodes: 1064,
      uncovered_nodes: 6272,
      population_with_candidate: 129834.8,
      population_total: 601716.8,
      population_share: 0.2158,
      interpretation: 'network candidate reachability only',
    },
    '15': {
      threshold_min: 15,
      demand_nodes: 7336,
      covered_nodes: 2043,
      uncovered_nodes: 5293,
      population_with_candidate: 231618.8,
      population_total: 601716.8,
      population_share: 0.3849,
      interpretation: 'network candidate reachability only',
    },
    '20': {
      threshold_min: 20,
      demand_nodes: 7336,
      covered_nodes: 2781,
      uncovered_nodes: 4555,
      population_with_candidate: 296110.4,
      population_total: 601716.8,
      population_share: 0.4921,
      interpretation: 'network candidate reachability only',
    },
    '30': {
      threshold_min: 30,
      demand_nodes: 7336,
      covered_nodes: 4333,
      uncovered_nodes: 3003,
      population_with_candidate: 418777.8,
      population_total: 601716.8,
      population_share: 0.696,
      interpretation: 'network candidate reachability only',
    },
  },
  quality: {
    real_pilot_accepted: false,
    verdict: 'DEMO_ONLY',
    unresolved_shelters: 0,
    blockers: [],
  },
  layers: [],
}

describe('ResultsCharts visualization suite', () => {
  afterEach(() => {
    cleanup()
    capturedCharts.length = 0
    vi.unstubAllGlobals()
    useWorkspace.setState({
      sessionId: null,
      messages: [],
      resultsStage: 'auto',
      historyStack: [],
      recoveryPlan: null,
      stressedShelterIds: [],
    })
  })

  it('sanitizes shelter names and never leaks raw zs_ identifiers in compactLabel', () => {
    expect(compactLabel('孙中山纪念堂前广场')).toBe('纪念堂广场')
    expect(compactLabel('中山市华侨中学初中部')).toBe('华侨初中')
    expect(compactLabel('石岐街道烟墩社区应急避难场所')).toBe('烟墩社区')
    expect(compactLabel('石岐街道民权路应急避护中心')).toBe('民权路')
    expect(compactLabel('zs_7c10257791')).toBe('避难场所')
  })

  it('renders RegionalBaselineDashboard with real KPIs, 3 live charts, and clickable bar locate', () => {
    const onStartRecovery = vi.fn()
    const onGoPlan = vi.fn()
    const onLocateShelter = vi.fn()

    render(
      <RegionalBaselineDashboard
        region={sampleRegion}
        shelters={sampleShelters}
        walkMin={15}
        demandRatio={0.2}
        onStartRecovery={onStartRecovery}
        onGoPlan={onGoPlan}
        onLocateShelter={onLocateShelter}
      />,
    )

    expect(screen.getByText('石岐街道 应急避难空间基线')).toBeInTheDocument()
    expect(screen.getByText('22,720')).toBeInTheDocument()
    expect(screen.getByText('60.2')).toBeInTheDocument()
    expect(screen.getByText('万人')).toBeInTheDocument()
    expect(screen.getByText('7,336')).toBeInTheDocument()
    expect(screen.getByText('步行网络可达特征')).toBeInTheDocument()
    expect(screen.getByText('按场所规模统计数量占比与容纳人数占比')).toBeInTheDocument()
    expect(screen.queryByText(/双环结构/)).not.toBeInTheDocument()
    expect(screen.queryByText(/双环/)).not.toBeInTheDocument()
    expect(capturedCharts).toHaveLength(3)

    // Chart A: reversed Top-8, so dataIndex 0 is the 8th shelter (烟墩社区)
    fireEvent.click(screen.getByTestId('mock-echart-0'))
    expect(onLocateShelter).toHaveBeenCalledWith(expect.objectContaining({ shelter_id: 'zs_small_3' }))

    fireEvent.click(screen.getByRole('button', { name: /一键运行灾后恢复演示/ }))
    expect(onStartRecovery).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /返回沙盘/ }))
    expect(onGoPlan).toHaveBeenCalledTimes(1)
  })

  it('falls back to Pareto capacity concentration curve when coverage has < 2 thresholds and omits CTA on disabled region', () => {
    const singleCovRegion: RegionMetadata = {
      ...sampleRegion,
      enabled: false,
      coverage: { '15': sampleRegion.coverage['15'] },
    }
    render(
      <RegionalBaselineDashboard
        region={singleCovRegion}
        shelters={sampleShelters}
        walkMin={15}
        demandRatio={0.2}
        onStartRecovery={vi.fn()}
      />,
    )

    expect(screen.getByText('避难容量集中度曲线')).toBeInTheDocument()
    expect(screen.getByText('数据核验中 · 暂不支持规划')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /一键运行灾后恢复演示/ })).not.toBeInTheDocument()
  })

  it('renders DiagnosticVisualDashboard with coverage ring, real 4-bucket utilization breakdown, headerExtra, rollback, and evidence action', () => {
    const onOpenEvidence = vi.fn()
    const onLocateShelter = vi.fn()
    const onRollbackStage = vi.fn()
    const turn: TurnEnvelope = {
      turn_id: 't-stress',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'stress_test',
      result_id: 'res-stress-1',
      metrics: {
        served_demand: 7158,
        total_demand: 120343,
        coverage_ratio: 0.0595,
        weighted_walk_time_min: 8.7,
      },
    }
    const layers: ResultLayer[] = [{
      layer_id: 'shelter_utilization',
      variant: 'auto',
      kind: 'table',
      rows: [
        { shelter_id: 'zs_hub_1', load_persons: 4200, utilization: 1.0, capacity_persons: 4200 },
        { shelter_id: 'zs_hub_2', load_persons: 2200, utilization: 0.88, capacity_persons: 2500 },
        { shelter_id: 'zs_hub_3', load_persons: 0, utilization: 0, capacity_persons: 0 },
        { shelter_id: 'zs_mid_1', load_persons: 758, utilization: 0.54, capacity_persons: 1400 },
      ],
    }]

    render(
      <DiagnosticVisualDashboard
        turn={turn}
        isStress
        shelters={sampleShelters.slice(0, 4)}
        layers={layers}
        conditionsLabel="15 分钟步行 · 20% 需求"
        onOpenEvidence={onOpenEvidence}
        onLocateShelter={onLocateShelter}
        onRollbackStage={onRollbackStage}
        headerExtra={<span data-testid="diag-switcher">阶段切换</span>}
      />,
    )

    expect(screen.getByText('受灾模拟结果')).toBeInTheDocument()
    expect(screen.getByTestId('diag-switcher')).toBeInTheDocument()
    expect(screen.getByText('7,158')).toBeInTheDocument()
    expect(screen.getByText('避难需求覆盖与缺口构成')).toBeInTheDocument()
    expect(screen.getByText('全区避难场所负荷分布')).toBeInTheDocument()
    expect(capturedCharts).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: /撤回本阶段/ }))
    expect(onRollbackStage).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /校验明细/ }))
    expect(onOpenEvidence).toHaveBeenCalledWith('res-stress-1')

    // Click top-loaded bar chart (index 0 in reversed top-3 = zs_mid_1)
    fireEvent.click(screen.getByTestId('mock-echart-1'))
    expect(onLocateShelter).toHaveBeenCalledWith(expect.objectContaining({ shelter_id: 'zs_mid_1' }))
  })

  it('renders StrategyMechanismChart with budget slot utilization, preserves conclusion copy, and memoizes options', () => {
    const props = {
      mipGain: 900,
      greedyGain: 640,
      budget: 6,
      mipCost: 6,
      greedyCost: 4,
      mipSelectedNames: ['中山市华侨中学初中部', '石岐街道烟墩社区应急避难场所'],
      greedySelectedNames: ['石岐实验小学'],
      mipOptionCosts: [
        { name: '中山市华侨中学初中部', cost: 3, gain: 450 },
        { name: '石岐街道烟墩社区应急避难场所', cost: 3, gain: 450 },
      ],
      greedyOptionCosts: [
        { name: '石岐实验小学', cost: 4, gain: 640 },
      ],
    }

    const { rerender } = render(<StrategyMechanismChart {...props} />)

    expect(screen.getByText('全局优化 vs 逐个挑选')).toBeInTheDocument()
    expect(screen.getByText('多安置 +260 人')).toBeInTheDocument()
    expect(screen.getByText(/全局优化多服务/)).toBeInTheDocument()
    expect(screen.getByText('6/6 (100%)')).toBeInTheDocument()
    expect(screen.getByText('4/6 (67%)')).toBeInTheDocument()
    expect(screen.getByText('闲置 2')).toBeInTheDocument()

    const firstOptionRef = capturedCharts[0].option
    // Re-render with cloned arrays holding identical values: option reference MUST remain identical
    rerender(
      <StrategyMechanismChart
        {...props}
        mipSelectedNames={[...props.mipSelectedNames]}
        greedySelectedNames={[...props.greedySelectedNames]}
        mipOptionCosts={props.mipOptionCosts.map((o) => ({ ...o }))}
        greedyOptionCosts={props.greedyOptionCosts.map((o) => ({ ...o }))}
      />,
    )
    expect(capturedCharts[1].option).toBe(firstOptionRef)
  })

  it('handles StrategyMechanismChart when greedy comparison is unavailable', () => {
    render(
      <StrategyMechanismChart
        mipGain={900}
        greedyGain={0}
        greedyAvailable={false}
        budget={6}
        mipCost={6}
        greedyCost={null}
        mipSelectedNames={['中山市华侨中学初中部']}
        greedySelectedNames={[]}
      />,
    )

    expect(screen.getByText('本次结果未返回贪心对照数据。')).toBeInTheDocument()
    expect(capturedCharts).toHaveLength(0)
  })

  it('renders ShelterSystemStructureChart with left concentric donut, right multi-site impact chart, and clickable site locate', () => {
    const onLocateShelter = vi.fn()
    const layers: ResultLayer[] = [
      {
        layer_id: 'shelter_utilization_baseline',
        variant: 'auto',
        kind: 'table',
        rows: [
          { shelter_id: 'zs_hub_1', load_persons: 2732, utilization: 0.34, capacity_persons: 8000 },
          { shelter_id: 'zs_hub_2', load_persons: 7000, utilization: 0.92, capacity_persons: 7600 },
          { shelter_id: 'zs_hub_3', load_persons: 4800, utilization: 1.0, capacity_persons: 4800 },
          { shelter_id: 'zs_small_1', load_persons: 100, utilization: 1.0, capacity_persons: 100 },
          { shelter_id: 'zs_small_3', load_persons: 10, utilization: 1.0, capacity_persons: 10 },
        ],
      },
      {
        layer_id: 'shelter_utilization_damaged',
        variant: 'auto',
        kind: 'table',
        rows: [
          { shelter_id: 'zs_hub_1', load_persons: 0, utilization: 0, capacity_persons: 0 },
          { shelter_id: 'zs_hub_2', load_persons: 7000, utilization: 0.92, capacity_persons: 7600 },
          { shelter_id: 'zs_hub_3', load_persons: 0, utilization: 0, capacity_persons: 0 },
          { shelter_id: 'zs_small_1', load_persons: 100, utilization: 1.0, capacity_persons: 100 },
          { shelter_id: 'zs_small_3', load_persons: 10, utilization: 1.0, capacity_persons: 10 },
        ],
      },
      {
        layer_id: 'shelter_utilization_recovered',
        variant: 'auto',
        kind: 'table',
        rows: [
          { shelter_id: 'zs_hub_1', load_persons: 0, utilization: 0, capacity_persons: 0 },
          { shelter_id: 'zs_hub_2', load_persons: 7000, utilization: 0.92, capacity_persons: 7600 },
          { shelter_id: 'zs_hub_3', load_persons: 0, utilization: 0, capacity_persons: 0 },
          { shelter_id: 'zs_small_1', load_persons: 550, utilization: 1.0, capacity_persons: 550 },
          { shelter_id: 'zs_small_3', load_persons: 460, utilization: 1.0, capacity_persons: 460 },
          { shelter_id: 'zs_mid_1', load_persons: 400, utilization: 0.28, capacity_persons: 1400 },
        ],
      },
    ]

    render(
      <ShelterSystemStructureChart
        baselineServed={11958}
        damagedServed={7158}
        recoveredServed={8058}
        recoveryRatio={0.1874}
        layers={layers}
        shelters={sampleShelters.slice(0, 8)}
        damagedIds={['zs_hub_3', 'zs_hub_1']}
        expandedIds={['zs_small_1', 'zs_small_3']}
        onLocateShelter={onLocateShelter}
      />,
    )

    expect(screen.getByText('全区承载与恢复结构')).toBeInTheDocument()
    expect(screen.getByText('恢复后安置构成与重点场所负荷增减')).toBeInTheDocument()
    expect(screen.queryByText(/双环/)).not.toBeInTheDocument()
    expect(screen.getByText('停用缺口 vs 扩容承接')).toBeInTheDocument()
    expect(screen.getByText('18.7%')).toBeInTheDocument()
    expect(screen.getByText('7,158')).toBeInTheDocument()
    expect(screen.getByText('+900')).toBeInTheDocument()
    expect(screen.getByText('3,900')).toBeInTheDocument()
    // Left concentric donut + right multi-site impact bar chart
    expect(capturedCharts).toHaveLength(2)

    // Clicking the right impact chart locates a real shelter from the multi-site rows (reversed bottom row = zs_mid_1 +400 reallocated)
    fireEvent.click(screen.getByTestId('mock-echart-1'))
    expect(onLocateShelter).toHaveBeenCalledWith('zs_mid_1')
  })

  it('renders multi-tier multi-site StrategyMechanismChart and ExpansionLeapChart with 2-col jump grid and unique optionId keys', () => {
    const onLocateShelter = vi.fn()
    render(
      <>
        <StrategyMechanismChart
          mipGain={1650}
          greedyGain={1250}
          budget={12}
          mipCost={12}
          greedyCost={9}
          mipWalkMin={8.1}
          greedyWalkMin={8.9}
          mipSelectedNames={['中山市华侨中学初中部', '石岐街道烟墩社区应急避难场所', '中山漫画馆']}
          greedySelectedNames={['石岐实验小学', '中山漫画馆']}
          mipOptionCosts={[
            { optionId: 'RECOVERY_zs_small_1_T2', name: '中山市华侨中学初中部', cost: 4, gain: 650, tierLabel: 'Ⅱ档' },
            { optionId: 'RECOVERY_zs_small_3_T1', name: '石岐街道烟墩社区应急避难场所', cost: 4, gain: 500, tierLabel: 'Ⅰ档' },
            { optionId: 'RECOVERY_zs_mid_2_T1', name: '中山漫画馆', cost: 4, gain: 500, tierLabel: 'Ⅰ档' },
          ]}
          greedyOptionCosts={[
            { optionId: 'RECOVERY_zs_small_2_T2', name: '石岐实验小学', cost: 5, gain: 750, tierLabel: 'Ⅱ档' },
            { optionId: 'RECOVERY_zs_mid_2_T1', name: '中山漫画馆', cost: 4, gain: 500, tierLabel: 'Ⅰ档' },
          ]}
        />
        <ExpansionLeapChart
          selected={[
            { optionId: 'RECOVERY_zs_small_1_T2', id: 'zs_small_1', name: '中山市华侨中学初中部', baseCap: 100, addedCap: 650, cost: 4, tier: 2, tierLabel: 'Ⅱ档' },
            { optionId: 'RECOVERY_zs_small_3_T1', id: 'zs_small_3', name: '石岐街道烟墩社区应急避难场所', baseCap: 10, addedCap: 500, cost: 4, tier: 1, tierLabel: 'Ⅰ档' },
            { optionId: 'RECOVERY_zs_mid_2_T1', id: 'zs_mid_2', name: '中山漫画馆', baseCap: 720, addedCap: 500, cost: 4, tier: 1, tierLabel: 'Ⅰ档' },
          ]}
          unselectedCandidates={[
            // Alternative tier on the SAME shelter_id (mutually exclusive)
            { optionId: 'RECOVERY_zs_small_1_T1', id: 'zs_small_1', name: '中山市华侨中学初中部', baseCap: 100, addedCap: 350, cost: 2, tier: 1, tierLabel: 'Ⅰ档' },
            { optionId: 'RECOVERY_zs_small_2_T2', id: 'zs_small_2', name: '石岐实验小学', baseCap: 90, addedCap: 750, cost: 5, tier: 2, tierLabel: 'Ⅱ档' },
          ]}
          totalCost={12}
          budget={12}
          onLocateShelter={onLocateShelter}
        />
      </>,
    )

    expect(screen.getByText('同预算多档位组合寻优 vs 单点贪心')).toBeInTheDocument()
    expect(screen.getByText('12/12 (100%)')).toBeInTheDocument()
    expect(screen.getByText('9/12 (75%)')).toBeInTheDocument()
    expect(screen.getByText('闲置 3')).toBeInTheDocument()
    expect(screen.getByText('成本 12 / 12 单位')).toBeInTheDocument()
    expect(screen.getByText('合计 +1,650 人')).toBeInTheDocument()
    expect(screen.getByLabelText('选中扩容场所快捷定位')).toHaveClass('is-multi')
    expect(screen.getAllByText('Ⅰ档').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('Ⅱ档').length).toBeGreaterThanOrEqual(1)

    fireEvent.click(screen.getByRole('button', { name: /中山漫画馆/ }))
    expect(onLocateShelter).toHaveBeenCalledWith('zs_mid_2')
  })

  it('renders ExpansionLeapChart with selected + unselected ghost candidates and clickable full-name jump chips', () => {
    const onLocateShelter = vi.fn()
    render(
      <ExpansionLeapChart
        selected={[
          { id: 'zs_small_1', name: '中山市华侨中学初中部', baseCap: 100, addedCap: 450, cost: 3 },
          { id: 'zs_small_3', name: '石岐街道烟墩社区应急避难场所', baseCap: 10, addedCap: 450, cost: 3 },
        ]}
        unselectedCandidates={[
          { id: 'zs_small_2', name: '石岐实验小学', baseCap: 90, addedCap: 640, cost: 4 },
        ]}
        totalCost={6}
        budget={6}
        onLocateShelter={onLocateShelter}
      />,
    )

    expect(screen.getByText('扩容容量跃升')).toBeInTheDocument()
    expect(screen.getByText('成本 6 / 6 单位')).toBeInTheDocument()
    expect(screen.getByText('合计 +900 人')).toBeInTheDocument()
    // Full shelter names preserved in DOM for App.test.tsx compatibility
    const chip = screen.getByRole('button', { name: /中山市华侨中学初中部/ })
    expect(chip).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /石岐街道烟墩社区应急避难场所/ })).toBeInTheDocument()

    fireEvent.click(chip)
    expect(onLocateShelter).toHaveBeenCalledWith('zs_small_1')

    // Chart click on dataIndex 0 (reversed list -> unselected zs_small_2)
    fireEvent.click(screen.getByTestId('mock-echart-0'))
    expect(onLocateShelter).toHaveBeenCalledWith('zs_small_2')
  })

  it('sanitizes proposed virtual site names and never leaks raw identifiers in compactSiteLabel', () => {
    expect(compactSiteLabel('烟墩社区·拟建永久所01')).toBe('烟墩·永01')
    expect(compactSiteLabel('石岐街道宏基社区·拟建临时所02')).toBe('宏基·临02')
    expect(compactSiteLabel('杨仙逸小学片区·拟建永久所01')).toBe('杨仙逸·永01')
    expect(compactSiteLabel('中心小学片区·拟建永久所04')).toBe('中心小学·永04')
    expect(compactSiteLabel('石岐东南片区·拟建永久所06')).toBe('石岐东南·永06')
    expect(compactSiteLabel('孙中山纪念堂周边·拟建永久所03')).toBe('纪念堂·永03')
    expect(compactSiteLabel('GF_TEMP_001')).toBe('拟建场所')
    expect(compactSiteLabel('zs_7c10257791')).toBe('拟建场所')
  })

  it('renders GreenfieldPlanDashboard with hero KPIs, 3 memoized charts, clickable virtual site locate, and headerExtra', () => {
    const onOpenEvidence = vi.fn()
    const onGoPlan = vi.fn()
    const onLocateSite = vi.fn()
    const onRollbackStage = vi.fn()

    const greenfield: GreenfieldSummary = {
      facility_mode: 'hybrid',
      target_coverage_ratio: 0.9,
      achieved_target: true,
      max_reachable_coverage_ratio: 0.986,
      baseline_served_demand: 11958,
      final_served_demand: 108458,
      added_served_demand: 96500,
      total_demand: 120343,
      baseline_coverage_ratio: 0.0994,
      final_coverage_ratio: 0.9012,
      weighted_walk_time_min: 7.8,
      walk_catchment_m: 726,
      existing_active_count: 25,
      existing_served_demand: 18458,
      existing_total_capacity: 24675,
      total_new_sites: 24,
      permanent_count: 14,
      temporary_count: 10,
      permanent_unit_capacity: 5000,
      temporary_unit_capacity: 1800,
      permanent_unit_cost: 5,
      temporary_unit_cost: 2,
      new_total_capacity: 88000,
      new_served_demand: 90000,
      new_capacity_utilization: 0.914,
      total_cost_units: 90,
      all_permanent_cost_units: 120,
      cost_saved_units: 30,
      cost_saved_ratio: 0.25,
      proposed_sites: [
        {
          site_id: 'gf_perm_01',
          name: '烟墩社区·拟建永久所01',
          facility_type: 'permanent',
          lon: 113.381,
          lat: 22.521,
          capacity_persons: 5000,
          served_persons: 4920,
          utilization: 0.984,
          cost_units: 5,
          covered_nodes: 312,
          catchment_radius_m: 726,
          nearest_community: '烟墩社区',
        },
        {
          site_id: 'gf_temp_02',
          name: '宏基社区·拟建临时所02',
          facility_type: 'temporary',
          lon: 113.392,
          lat: 22.533,
          capacity_persons: 1800,
          served_persons: 1640,
          utilization: 0.911,
          cost_units: 2,
          covered_nodes: 148,
          catchment_radius_m: 726,
          nearest_community: '宏基社区',
        },
      ],
      pareto_curve: [
        { target_ratio: 0.0994, coverage_ratio: 0.0994, served_demand: 11958, cost_units: 0, new_sites: 0, permanent_count: 0, temporary_count: 0 },
        { target_ratio: 0.75, coverage_ratio: 0.752, served_demand: 90500, cost_units: 62, new_sites: 16, permanent_count: 10, temporary_count: 6 },
        { target_ratio: 0.9, coverage_ratio: 0.9012, served_demand: 108458, cost_units: 90, new_sites: 24, permanent_count: 14, temporary_count: 10 },
        { target_ratio: 0.96, coverage_ratio: 0.961, served_demand: 115650, cost_units: 124, new_sites: 34, permanent_count: 18, temporary_count: 16 },
      ],
    }

    const turn: TurnEnvelope = {
      turn_id: 't-gf-1',
      session_id: 's-gf-1',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
      result_id: 'res-gf-1',
      greenfield,
    }

    const { rerender } = render(
      <GreenfieldPlanDashboard
        region={sampleRegion}
        turn={turn}
        greenfield={greenfield}
        conditionsLabel="15 分钟步行 · 20% 需求"
        onOpenEvidence={onOpenEvidence}
        onGoPlan={onGoPlan}
        onLocateSite={onLocateSite}
        onRollbackStage={onRollbackStage}
        headerExtra={<span data-testid="briefing-switcher">选址新建简报</span>}
      />,
    )

    expect(screen.getByText('全域选址新建规划')).toBeInTheDocument()
    expect(screen.queryByText(/虚拟未建/)).not.toBeInTheDocument()
    expect(screen.getByText('智能混合 · 省资源')).toBeInTheDocument()
    expect(screen.getByTestId('briefing-switcher')).toBeInTheDocument()
    expect(screen.getByText('+96,500 人')).toBeInTheDocument()
    expect(screen.getByText('108,458')).toBeInTheDocument()
    expect(screen.getByText('永久 14 · 临时 10')).toBeInTheDocument()
    expect(screen.getByText('较纯永久省 30 单位 / 25.0%')).toBeInTheDocument()
    expect(screen.getByText('覆盖率 vs 建设成本帕累托曲线')).toBeInTheDocument()
    expect(screen.getByText('三类设施容量与实际承接')).toBeInTheDocument()
    expect(screen.queryByText(/双环/)).not.toBeInTheDocument()
    expect(capturedCharts).toHaveLength(3)

    // Verify Round 8 Cool Blueprint Palette (#6D28D9 permanent + #0284C7 temporary, zero warm amber)
    const mixJson = JSON.stringify(capturedCharts[1].option)
    const topJson = JSON.stringify(capturedCharts[2].option)
    expect(mixJson).toContain('#6D28D9')
    expect(mixJson).toContain('#A78BFA')
    expect(mixJson).toContain('#0284C7')
    expect(mixJson).toContain('#38BDF8')
    expect(mixJson).not.toMatch(/#D97706|#F59E0B|#FBBF24|#B45309/i)
    expect(topJson).toContain('#6D28D9')
    expect(topJson).toContain('#5B21B6')
    expect(topJson).toContain('#0284C7')
    expect(topJson).toContain('#0369A1')
    expect(topJson).not.toMatch(/#D97706|#F59E0B|#FBBF24|#B45309/i)

    // Chart C: reversed topSites -> index 0 is gf_temp_02 (smaller served_persons)
    fireEvent.click(screen.getByTestId('mock-echart-2'))
    expect(onLocateSite).toHaveBeenCalledWith(expect.objectContaining({ site_id: 'gf_temp_02' }))

    fireEvent.click(screen.getByRole('button', { name: /撤回本阶段/ }))
    expect(onRollbackStage).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /返回沙盘/ }))
    expect(onGoPlan).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /校验明细/ }))
    expect(onOpenEvidence).toHaveBeenCalledWith('res-gf-1')

    // Memoization check: cloned greenfield object with identical data keeps identical ECharts option refs
    const [opt0, opt1, opt2] = capturedCharts.map((c) => c.option)
    rerender(
      <GreenfieldPlanDashboard
        region={sampleRegion}
        turn={turn}
        greenfield={{
          ...greenfield,
          proposed_sites: greenfield.proposed_sites.map((s) => ({ ...s })),
          pareto_curve: greenfield.pareto_curve.map((p) => ({ ...p })),
        }}
        conditionsLabel="15 分钟步行 · 20% 需求"
        onOpenEvidence={onOpenEvidence}
        onGoPlan={onGoPlan}
        onLocateSite={onLocateSite}
        onRollbackStage={onRollbackStage}
        headerExtra={<span data-testid="briefing-switcher">选址新建简报</span>}
      />,
    )
    expect(capturedCharts[3].option).toBe(opt0)
    expect(capturedCharts[4].option).toBe(opt1)
    expect(capturedCharts[5].option).toBe(opt2)
  })

  it('handles GreenfieldPlanDashboard temporary-only mode and empty proposed_sites/pareto_curve cleanly', () => {
    const emptyGf: GreenfieldSummary = {
      facility_mode: 'temporary',
      target_coverage_ratio: 0.75,
      achieved_target: true,
      max_reachable_coverage_ratio: 0.986,
      baseline_served_demand: 11958,
      final_served_demand: 11958,
      added_served_demand: 0,
      total_demand: 15000,
      baseline_coverage_ratio: 0.7972,
      final_coverage_ratio: 0.7972,
      weighted_walk_time_min: null,
      walk_catchment_m: 726,
      existing_active_count: 25,
      existing_served_demand: 11958,
      existing_total_capacity: 24675,
      total_new_sites: 0,
      permanent_count: 0,
      temporary_count: 0,
      permanent_unit_capacity: 5000,
      temporary_unit_capacity: 1800,
      permanent_unit_cost: 5,
      temporary_unit_cost: 2,
      new_total_capacity: 0,
      new_served_demand: 0,
      new_capacity_utilization: 0,
      total_cost_units: 0,
      all_permanent_cost_units: 0,
      cost_saved_units: 0,
      cost_saved_ratio: 0,
      proposed_sites: [],
      pareto_curve: [],
    }
    const turn: TurnEnvelope = {
      turn_id: 't-gf-empty',
      session_id: 's-gf-empty',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
      result_id: 'res-gf-empty',
      greenfield: emptyGf,
    }

    render(
      <GreenfieldPlanDashboard
        region={sampleRegion}
        turn={turn}
        greenfield={emptyGf}
        conditionsLabel="15 分钟步行 · 10% 需求"
        onOpenEvidence={vi.fn()}
      />,
    )

    expect(screen.getByText('仅临时避难所')).toBeInTheDocument()
    expect(screen.getByText('当前方案未新增拟建虚拟避难所。')).toBeInTheDocument()
    expect(capturedCharts).toHaveLength(2)
  })

  it('prevents sticky capstone hijack in ResultsPage, isolates per-turn layers, switches all 4 stages, and rolls back cleanly', async () => {
    const requestedLayerUrls: string[] = []
    const rollbackPayloads: Array<{ url: string; keep_turn_ids: string[] }> = []

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/rollback') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { keep_turn_ids: string[] }
        rollbackPayloads.push({ url, keep_turn_ids: body.keep_turn_ids })
        return new Response(JSON.stringify({ session_id: 's-r9', turns: [] }), { status: 200 })
      }
      if (url.includes('/v1/results/')) {
        requestedLayerUrls.push(url)
        if (url.includes('res-assess')) {
          return new Response(JSON.stringify({
            result_id: 'res-assess',
            variant: 'auto',
            layers: [{
              layer_id: 'shelter_utilization',
              variant: 'auto',
              kind: 'table',
              rows: [{ shelter_id: 'zs_hub_1', load_persons: 4200, utilization: 0.525, capacity_persons: 8000 }],
            }],
          }), { status: 200 })
        }
        if (url.includes('res-damage')) {
          return new Response(JSON.stringify({
            result_id: 'res-damage',
            variant: 'auto',
            layers: [{
              layer_id: 'shelter_utilization_damaged',
              variant: 'auto',
              kind: 'table',
              rows: [{ shelter_id: 'zs_hub_1', load_persons: 0, utilization: 0, capacity_persons: 0, status: 'disabled' }],
            }],
          }), { status: 200 })
        }
        if (url.includes('res-gf')) {
          return new Response(JSON.stringify({
            result_id: 'res-gf',
            variant: 'auto',
            layers: [{
              layer_id: 'proposed_shelters',
              variant: 'auto',
              kind: 'sites',
              sites: [{
                site_id: 'gf_perm_01',
                name: '烟墩社区·拟建永久所01',
                facility_type: 'permanent',
                lon: 113.381,
                lat: 22.521,
                capacity_persons: 5000,
                served_persons: 4920,
                utilization: 0.984,
                cost_units: 5,
                covered_nodes: 312,
                catchment_radius_m: 726,
                nearest_community: '烟墩社区',
              }],
            }],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ result_id: 'res-other', variant: 'auto', layers: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const gfSummary: GreenfieldSummary = {
      facility_mode: 'hybrid',
      target_coverage_ratio: 0.9,
      achieved_target: true,
      max_reachable_coverage_ratio: 0.997,
      baseline_served_demand: 11958,
      final_served_demand: 112422,
      added_served_demand: 100464,
      total_demand: 120343,
      baseline_coverage_ratio: 0.0994,
      final_coverage_ratio: 0.9342,
      weighted_walk_time_min: 8.7,
      walk_catchment_m: 726,
      existing_active_count: 25,
      existing_served_demand: 11958,
      existing_total_capacity: 24675,
      total_new_sites: 1,
      permanent_count: 1,
      temporary_count: 0,
      permanent_unit_capacity: 5000,
      temporary_unit_capacity: 1800,
      permanent_unit_cost: 5,
      temporary_unit_cost: 2,
      new_total_capacity: 5000,
      new_served_demand: 4920,
      new_capacity_utilization: 0.984,
      total_cost_units: 5,
      all_permanent_cost_units: 5,
      cost_saved_units: 0,
      cost_saved_ratio: 0,
      proposed_sites: [],
      pareto_curve: [],
    }

    const gfTurn: TurnEnvelope = {
      turn_id: 't-gf',
      session_id: 's-r9',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
      result_id: 'res-gf',
      user_text: '请对石岐街道执行新建避难所选址规划，需求比例为0.2，步行时间为15分钟。',
      greenfield: gfSummary,
    }
    const assessTurn: TurnEnvelope = {
      turn_id: 't-assess',
      session_id: 's-r9',
      status: 'SUCCEEDED',
      task_type: 'assess',
      result_id: 'res-assess',
      user_text: '评估石岐街道当前避难服务覆盖情况，需求比例为0.2，步行时间为15分钟。',
      metrics: {
        served_demand: 11958,
        total_demand: 120343,
        coverage_ratio: 0.0994,
        weighted_walk_time_min: 9.2,
      },
    }

    useWorkspace.setState({
      sessionId: 's-r9',
      resultsStage: 'auto',
      messages: [
        { id: 't-gf-user', role: 'user', text: gfTurn.user_text!, createdAt: '2026-12-05T00:00:00Z' },
        { id: 't-gf', role: 'assistant', text: '', createdAt: '2026-12-05T00:00:01Z', turn: gfTurn },
        { id: 't-assess-user', role: 'user', text: assessTurn.user_text!, createdAt: '2026-12-05T00:01:00Z' },
        { id: 't-assess', role: 'assistant', text: '', createdAt: '2026-12-05T00:01:01Z', turn: assessTurn },
      ],
    })

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <ResultsPage
          region={sampleRegion}
          shelters={sampleShelters}
          onOpenEvidence={vi.fn()}
        />
      </QueryClientProvider>,
    )

    // Latest stage is 现状评估 (idx 3 > idx 1) -> MUST render 现状评估, NOT hijacked by older 选址新建
    expect(screen.getByRole('heading', { name: '现状评估' })).toBeInTheDocument()
    expect(screen.getByText('11,958')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '现状评估' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '选址新建' })).toHaveAttribute('aria-selected', 'false')

    // Round 11: BriefingStageSwitch renders persistent gliding .rp-briefing-thumb & pre-warms all available stage layers while keeping 现状评估 isolated to built shelters
    const switchEl = screen.getByRole('tablist', { name: '切换规划阶段简报' })
    expect(switchEl.querySelector('.rp-briefing-thumb')).not.toBeNull()
    await waitFor(() => expect(requestedLayerUrls.some((u) => u.includes('res-assess'))).toBe(true))
    await waitFor(() => expect(requestedLayerUrls.some((u) => u.includes('res-gf'))).toBe(true))
    expect(screen.getByText(/全区 8 处场所负荷状态/)).toBeInTheDocument()

    // Switch to 选址新建 via switcher -> directional transition mounts outgoing/incoming and settles cleanly
    fireEvent.click(screen.getByRole('tab', { name: '选址新建' }))
    expect(await screen.findByText('全域选址新建规划')).toBeInTheDocument()
    expect(screen.queryByText(/虚拟未建/)).not.toBeInTheDocument()
    const gridEl = document.querySelector('.rp-stage-transition-grid')
    expect(gridEl).toHaveAttribute('data-transitioning', 'true')
    expect(gridEl?.querySelector('.rp-stage-pane.is-outgoing.dir-forward')).not.toBeNull()
    expect(gridEl?.querySelector('.rp-stage-pane.is-incoming.dir-forward')).not.toBeNull()
    await waitFor(() => expect(gridEl).toHaveAttribute('data-transitioning', 'false'), { timeout: 1000 })
    expect(gridEl?.querySelector('.rp-stage-pane.is-outgoing')).toBeNull()

    // Switch back to 现状评估 (backward direction) and click 撤回本阶段 -> removes t-assess, keeps t-gf, reverts smoothly to 选址新建
    fireEvent.click(screen.getByRole('tab', { name: '现状评估' }))
    expect(screen.getByRole('heading', { name: '现状评估' })).toBeInTheDocument()
    expect(gridEl?.querySelector('.rp-stage-pane.is-incoming.dir-backward')).not.toBeNull()
    await waitFor(() => expect(gridEl).toHaveAttribute('data-transitioning', 'false'), { timeout: 1000 })
    fireEvent.click(screen.getByRole('button', { name: /撤回本阶段/ }))

    expect(await screen.findByText('全域选址新建规划')).toBeInTheDocument()
    await waitFor(() => expect(rollbackPayloads).toHaveLength(1))
    expect(rollbackPayloads[0].keep_turn_ids).toEqual(['t-gf'])

    // Click 撤回本阶段 again on 选址新建 -> reverts smoothly to RegionalBaselineDashboard
    fireEvent.click(screen.getByRole('button', { name: /撤回本阶段/ }))
    expect(await screen.findByRole('heading', { name: /石岐街道\s*应急避难空间基线/ })).toBeInTheDocument()
    await waitFor(() => expect(rollbackPayloads).toHaveLength(2))
    expect(rollbackPayloads[1].keep_turn_ids).toEqual([])
  })

  it('resolves virtual GF_PERM_*/GF_TEMP_* labels to Chinese with real capacities (never / 0 人) across DiagnosticVisualDashboard and ShelterSystemStructureChart', () => {
    expect(compactLabel('杨仙逸小学片区·拟建永久所02')).toBe('杨仙逸·永02')
    expect(compactLabel('民权路片区·拟建临时所05')).toBe('民权路·临05')
    expect(compactLabel('拟建永久避难所02')).toBe('拟建永02')
    expect(compactLabel('拟建临时避难所05')).toBe('拟建临05')
    expect(compactLabel('GF_PERM_02')).toBe('拟建永02')
    expect(compactLabel('GF_TEMP_05')).toBe('拟建临05')

    const layers: ResultLayer[] = [
      {
        layer_id: 'shelter_utilization_damaged',
        variant: 'damaged',
        kind: 'table',
        rows: [
          { shelter_id: 'GF_PERM_02', load_persons: 4907, utilization: 0.9814 },
          { shelter_id: 'GF_TEMP_05', load_persons: 1620, utilization: 0.9 },
          { shelter_id: 'zs_hub_1', load_persons: 0, utilization: 0, capacity_persons: 0, status: 'disabled' },
        ],
      },
      {
        layer_id: 'proposed_shelters',
        variant: 'auto',
        kind: 'sites',
        sites: [
          {
            site_id: 'GF_PERM_02',
            name: '杨仙逸小学片区·拟建永久所02',
            facility_type: 'permanent',
            lon: 113.3845,
            lat: 22.5261,
            capacity_persons: 5000,
            served_persons: 4907,
            utilization: 0.9814,
            cost_units: 5,
            covered_nodes: 210,
            catchment_radius_m: 726,
            nearest_community: '杨仙逸小学片区',
          },
        ],
      },
    ]

    const merged = mergeSheltersWithProposed(sampleShelters.slice(0, 2), layers)
    const permRec = merged.find((s) => s.shelter_id === 'GF_PERM_02')
    const tempRec = merged.find((s) => s.shelter_id === 'GF_TEMP_05')
    expect(permRec).toMatchObject({ name: '杨仙逸小学片区·拟建永久所02', capacity: 5000, lon: 113.3845, lat: 22.5261 })
    expect(tempRec).toMatchObject({ name: '拟建临时避难所05', capacity: 1800 })

    // Built-only stage layers (e.g. plain 现状评估) exclude unreferenced virtual shelters even if passed via allKnownShelters
    const builtOnlyLayers: ResultLayer[] = [{
      layer_id: 'shelter_utilization',
      variant: 'auto',
      kind: 'table',
      rows: [{ shelter_id: 'zs_hub_1', load_persons: 4200, utilization: 0.525, capacity_persons: 8000 }],
    }]
    const isolatedBuilt = mergeSheltersWithProposed(merged, builtOnlyLayers)
    expect(isolatedBuilt.map((s) => s.shelter_id)).toEqual(['zs_hub_1', 'zs_hub_2'])

    const onLocateShelter = vi.fn()
    const stressTurn: TurnEnvelope = {
      turn_id: 't-stress-gf',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'stress_test',
      result_id: 'res-stress-gf',
      metrics: {
        served_demand: 6527,
        total_demand: 120343,
        coverage_ratio: 0.0542,
        weighted_walk_time_min: 8.4,
      },
    }

    render(
      <DiagnosticVisualDashboard
        turn={stressTurn}
        isStress
        shelters={sampleShelters.slice(0, 2)}
        layers={layers}
        conditionsLabel="15 分钟步行 · 20% 需求"
        onOpenEvidence={vi.fn()}
        onLocateShelter={onLocateShelter}
      />,
    )

    // Chart index 1 is the horizontal top-loaded bar chart
    const barOption = capturedCharts[1].option as {
      yAxis: { data: string[] }
      tooltip: { formatter: (params: Array<{ dataIndex: number }>) => string }
    }
    expect(barOption.yAxis.data).toEqual(['拟建临05', '杨仙逸·永02'])
    expect(JSON.stringify(barOption.yAxis.data)).not.toMatch(/GF_PERM|GF_TEMP/i)

    const permTip = barOption.tooltip.formatter([{ dataIndex: 1 }])
    const tempTip = barOption.tooltip.formatter([{ dataIndex: 0 }])
    expect(permTip).toContain('杨仙逸小学片区·拟建永久所02')
    expect(permTip).toContain('4,907')
    expect(permTip).toContain('/ 5,000 人')
    expect(permTip).not.toContain('/ 0 人')
    expect(tempTip).toContain('拟建临时避难所05')
    expect(tempTip).toContain('1,620')
    expect(tempTip).toContain('/ 1,800 人')
    expect(tempTip).not.toContain('/ 0 人')

    // Click top-loaded bar (mock clicks dataIndex 0 -> GF_TEMP_05 has NaN lon/lat, so safely ignored; GF_PERM_02 has real coords)
    capturedCharts[1].onEvents?.click?.({ dataIndex: 0 })
    expect(onLocateShelter).not.toHaveBeenCalled()
    capturedCharts[1].onEvents?.click?.({ dataIndex: 1 })
    expect(onLocateShelter).toHaveBeenCalledWith(expect.objectContaining({
      shelter_id: 'GF_PERM_02',
      lon: 113.3845,
      lat: 22.5261,
    }))

    // Verify BriefingStageSwitch standalone mounts .rp-briefing-thumb and invokes onSelect
    const thumbRef = { current: null as SwitchThumbRect | null }
    const onSelect = vi.fn()
    const { container } = render(
      <BriefingStageSwitch
        availableStages={['assess', 'damage', 'recover', 'greenfield']}
        activeStage="damage"
        onSelect={onSelect}
        lastThumbRef={thumbRef}
      />,
    )
    expect(container.querySelector('.rp-briefing-thumb')).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '选址新建' }))
    expect(onSelect).toHaveBeenCalledWith('greenfield')
  })
})
