import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import App from './App'
import { isDisasterCoveredByGreenfield, useWorkspace } from './state/workspace'
import { humanizeText } from './components/AgentCopilot'
import { EvidenceDrawer, humanizeAuditText } from './components/EvidenceDrawer'
import {
  buildDiagnoseReliefPrompt, buildGreenfieldPrompt, buildRecoveryPrompt, buildStressPrompt,
  isGreenfieldTurn, isOptimizeOrInterveneTurn,
  parseOptionTier, pickCandidates, stripOptionPrefix,
} from './utils/plan'

vi.mock('./components/MapView', () => ({
  MapView: ({
    region,
    shelters,
    expandedShelterIds,
    proposedShelters,
  }: {
    region: { town: string }
    shelters: Array<{ name: string }>
    expandedShelterIds?: string[]
    proposedShelters?: Array<{ site_id: string; served_persons?: number }>
  }) => (
    <div
      data-testid="map-view"
      data-expanded={(expandedShelterIds ?? []).join(',')}
      data-proposed={(proposedShelters ?? []).map((s) => s.site_id).join(',')}
      data-proposed-served={(proposedShelters ?? []).map((s) => `${s.site_id}:${s.served_persons ?? ''}`).join(',')}
    >
      真实底图与热力图 · {region.town} · {shelters.length} 处场所
    </div>
  ),
}))
vi.mock('echarts-for-react', () => ({ default: () => <div data-testid="coverage-chart" /> }))

const regionMetadata = {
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
  coverage: {
    '15': {
      threshold_min: 15,
      demand_nodes: 7336,
      covered_nodes: 2043,
      uncovered_nodes: 5293,
      population_with_candidate: 231618,
      population_total: 601716,
      population_share: 0.385,
      interpretation: 'network candidate reachability only',
    },
  },
  quality: {
    real_pilot_accepted: false,
    verdict: 'DEMO_ONLY',
    unresolved_shelters: 0,
    blockers: [],
  },
  layers: [
    { layer_id: 'shelter_capacity', description: 'Shelter points', geometry_type: 'Point', format: 'GeoJSON', fields: ['shelter_id'], available: true },
    { layer_id: 'population_heatmap', description: 'Heatmap', geometry_type: 'Point', format: 'GeoJSON', fields: ['pop_est'], available: true },
  ],
}

const shelterGeoJson = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: {
        shelter_id: 'zs_7c10257791',
        shelter_name_demo: '中山市实验小学',
        address_demo: '中山市石岐区永盛街32号',
        community_name: '市教体局',
        capacity_persons_effective: 8000,
        area_sqm: 37000,
      },
      geometry: { type: 'Point', coordinates: [113.3858, 22.547] },
    },
    {
      type: 'Feature',
      properties: {
        shelter_id: 'zs_ba9e4c3236',
        shelter_name_demo: '中山市华侨中学高中部',
        address_demo: '中山市石岐街道大沙南路13号',
        community_name: '市教体局',
        capacity_persons_effective: 7600,
        area_sqm: 19000,
      },
      geometry: { type: 'Point', coordinates: [113.3879, 22.5496] },
    },
    {
      type: 'Feature',
      properties: {
        shelter_id: 'zs_f1e6d13f73',
        shelter_name_demo: '中山市石岐中心小学室内应急避护场所',
        address_demo: '广东省中山市东区东文路2号',
        community_name: '市教体局',
        capacity_persons_effective: 1400,
        area_sqm: 2850,
      },
      geometry: { type: 'Point', coordinates: [113.4051, 22.5201] },
    },
  ],
}

function mockFetch(url: string, init?: RequestInit) {
  if (url === '/__a/v2/regions') return { regions: [regionMetadata] }
  if (url === '/__a/v2/layers/shiqi/shelter_capacity') return shelterGeoJson
  if (url === '/api/c/healthz') return { status: 'ok', service: 'shelterplan-module-c', data_status: 'DEMO_ONLY', data_version: regionMetadata.data_version }
  if (url === '/api/c/v1/regions') {
    return {
      source_mode: 'module_a_v2',
      regions: [{ region_id: 'shiqi', town: '石岐街道', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY', release_status: 'PASS_DEMO', demand_nodes: 7336, shelters: 25, od_available: true, warnings: [] }],
    }
  }
  if (url === '/api/c/v1/capabilities') return { statuses: ['NEEDS_CLARIFICATION', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'], task_types: ['assess', 'optimize_budget'], b_service_status: 'ok', limits: { turn_timeout_s: 180, poll_interval_hint_ms: 500, max_text_chars: 4000 } }
  if (url === '/api/c/v1/evaluation/summary') return {
    report_version: 'eval_run_v1', frozen_task_count: 24, data_status: 'DEMO_ONLY',
    arms: [{ id: 'A', name: '普通 Tool Agent', status: 'NOT_RUN', note: '无真实 LLM' }],
    admission: {
      shiqi: { demo_eligible: 25, verified: 0, enabled: true },
      east_district: { demo_eligible: 31, verified: 0, enabled: true },
      xiaolan: { demo_eligible: 0, needs_review: 30, excluded: 1, verified: 0, enabled: false },
    },
    b_structured: { status: 'PARTIAL', result_count: 8, pass_count: 6, fail_count: 0, unscorable_count: 2, success_rate: 0.75, trace_count: 6, oracle_status: 'CONDITIONAL_SUBSET_OPTIMUM', note: '6 PASS · 2 UNSCORABLE' },
    agent_evaluation: { status: 'NOT_RUN', note: '真实 LLM 不可用，各 Agent 组没有计分。' },
  }
  if (url === '/api/c/v1/sessions' && init?.method === 'POST') return { session_id: 'session-test', status: 'READY', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }
  throw new Error(`Unhandled mocked request ${url}`)
}

describe('ShelterPlan defense UI (plan + results pages)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    sessionStorage.clear()
    useWorkspace.setState({
      regionId: 'shiqi',
      sessionId: null,
      messages: [],
      page: 'plan',
      planTab: 'assess',
      resultsStage: 'auto',
      historyStack: [],
      evidenceOpen: false,
      stressedShelterIds: [],
      recoveryPlan: null,
      activeResultId: null,
      walkMin: 15,
      demandRatio: 0.2,
      budgetId: 'high',
      targetCoverage: 0.90,
      facilityMode: 'hybrid',
      greenfieldIncludeDamage: true,
      useGreenfieldBase: false,
      greenfieldBaseManual: false,
      is3D: true,
      mapCamera: null,
      agentOpen: false,
      candidatesExpanded: false,
    })
  })

  const renderApp = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={queryClient}><MemoryRouter><App /></MemoryRouter></QueryClientProvider>)
  }

  it('shows a clean two-page layout with three standalone function tabs and no developer clutter', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = mockFetch(String(input), init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    renderApp()

    expect(await screen.findByRole('tab', { name: '① 规划' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '② 效果' })).toBeInTheDocument()
    expect(screen.getByTestId('map-view')).toHaveTextContent('石岐街道')
    expect(screen.getByRole('tab', { name: '现状评估' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '受灾模拟' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '恢复规划' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '选址新建' })).toBeInTheDocument()
    // Top-right 3 floating KPI glass cards render cleanly with '—' before any run
    expect(screen.getByLabelText('关键规划指标')).toBeInTheDocument()
    expect(screen.getByText('覆盖率')).toBeInTheDocument()
    expect(screen.getByText('已服务人数')).toBeInTheDocument()
    expect(screen.getByText('受灾 / 恢复变化')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /打开 ShelterPlan/ })).toBeInTheDocument()
    expect(screen.queryByText('DEMO ONLY')).not.toBeInTheDocument()
    expect(screen.queryByText(/敏感性/)).not.toBeInTheDocument()
    expect(screen.queryByText(/data_version|shelterplan_module_a/)).not.toBeInTheDocument()
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/c/v1/sessions', expect.objectContaining({ method: 'POST' })))
  })

  it('runs standalone recovery directly from the 恢复规划 tab with collapsible candidates', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/reset' && init?.method === 'POST') {
        return new Response(JSON.stringify({ session_id: 'session-test', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }), { status: 200 })
      }
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string }
        if (body.text.includes('覆盖情况')) {
          return new Response(JSON.stringify({
            turn_id: 't-base',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'assess',
            result_id: 'res-base',
            user_text: body.text,
            metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.099 },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ turn_id: 't-1', session_id: 'session-test', status: 'RUNNING' }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/res-base/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-base',
          variant: 'auto',
          layers: [{ layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_7c10257791', load_persons: 4800, utilization: 0.6 }] }],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      if (url === '/api/c/v1/turns/t-1') {
        return new Response(JSON.stringify({ turn_id: 't-1', session_id: 'session-test', status: 'NEEDS_CLARIFICATION', clarification: { question: '请补充预算' } }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderApp()

    fireEvent.click(await screen.findByRole('tab', { name: '恢复规划' }))
    const pickBtn = screen.getByRole('button', { name: /选负载最高/ })
    await waitFor(() => expect(pickBtn).not.toBeDisabled())
    fireEvent.click(pickBtn)
    expect(await screen.findByText('中山市实验小学')).toBeInTheDocument()

    // Candidates stay collapsed until expanded
    const candToggle = screen.getByRole('button', { name: /查看候选扩容方案/ })
    expect(candToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(candToggle)
    expect(candToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('中山市华侨中学高中部')).toBeInTheDocument()

    const runButton = screen.getByRole('button', { name: '生成恢复方案' })
    await waitFor(() => expect(runButton).not.toBeDisabled())
    fireEvent.click(runButton)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/c/v1/sessions/session-test/turns',
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('停用场所 zs_7c10257791') }),
    ))
    expect(await screen.findByText('请补充预算')).toBeInTheDocument()
  })

  it('runs standalone damage simulation from a fresh load by auto-computing baseline first', async () => {
    const submitted: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/reset' && init?.method === 'POST') {
        return new Response(JSON.stringify({ session_id: 'session-test', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }), { status: 200 })
      }
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string }
        submitted.push(body.text)
        if (body.text.includes('压力测试')) {
          return new Response(JSON.stringify({
            turn_id: 't-stress',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'stress_test',
            user_text: body.text,
            metrics: { served_demand: 9339, total_demand: 120343, coverage_ratio: 0.078 },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          turn_id: 't-base',
          session_id: 'session-test',
          status: 'SUCCEEDED',
          task_type: 'assess',
          result_id: 'res-base',
          user_text: body.text,
          metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.099 },
        }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/')) {
        return new Response(JSON.stringify({
          result_id: 'res-base',
          variant: 'auto',
          layers: [{ layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_7c10257791', load_persons: 4800, utilization: 0.6 }] }],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderApp()

    fireEvent.click(await screen.findByRole('tab', { name: '受灾模拟' }))
    const simBtn = screen.getByRole('button', { name: '开始受灾模拟' })
    await waitFor(() => expect(simBtn).not.toBeDisabled())
    fireEvent.click(simBtn)

    await waitFor(() => expect(submitted.length).toBe(2))
    expect(submitted[0]).toContain('评估石岐街道当前避难服务覆盖情况')
    expect(submitted[1]).toContain('压力测试：停用场所 zs_7c10257791')
    expect(await screen.findByText('−2,619 人')).toBeInTheDocument()
  })

  it('lets the user customize walk time and demand ratio and passes them in the assessment prompt', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/reset' && init?.method === 'POST') {
        return new Response(JSON.stringify({ session_id: 'session-test', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }), { status: 200 })
      }
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string }
        return new Response(JSON.stringify({
          turn_id: 't-assess',
          session_id: 'session-test',
          status: 'SUCCEEDED',
          task_type: 'assess',
          user_text: body.text,
          metrics: { served_demand: 18500, total_demand: 150000, coverage_ratio: 0.123 },
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderApp()

    fireEvent.click(await screen.findByRole('radio', { name: /20 分钟/ }))
    fireEvent.change(screen.getByRole('slider', { name: '需求比例' }), { target: { value: '25' } })

    const startBtn = screen.getByRole('button', { name: '开始评估' })
    await waitFor(() => expect(startBtn).not.toBeDisabled())
    fireEvent.click(startBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/c/v1/sessions/session-test/turns',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('需求比例为0.25，步行时间为20分钟'),
      }),
    ))
    expect(useWorkspace.getState().walkMin).toBe(20)
    expect(useWorkspace.getState().demandRatio).toBe(0.25)
    expect(await screen.findAllByText('12.3%')).not.toHaveLength(0)

    // Verify explain_result turns never overwrite activeResultId
    useWorkspace.setState({ activeResultId: 'res-recovery-keep' })
    useWorkspace.getState().updateTurn({
      turn_id: 't-explain',
      session_id: 'session-test',
      status: 'SUCCEEDED',
      task_type: 'explain_result',
      result_id: 'res-explain-ignore',
    })
    expect(useWorkspace.getState().activeResultId).toBe('res-recovery-keep')
  })

  it('starts demo mode from the top bar and cancels cleanly on Escape', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/reset' && init?.method === 'POST') {
        return new Response(JSON.stringify({ session_id: 'session-test', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }), { status: 200 })
      }
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        return new Response(JSON.stringify({ turn_id: 't-demo', session_id: 'session-test', status: 'RUNNING' }), { status: 200 })
      }
      if (url === '/api/c/v1/turns/t-demo/cancel' && init?.method === 'POST') {
        return new Response(JSON.stringify({ turn_id: 't-demo', session_id: 'session-test', status: 'CANCELLED' }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderApp()

    const demoBtn = await screen.findByRole('button', { name: /演示模式/ })
    await waitFor(() => expect(demoBtn).not.toBeDisabled())
    fireEvent.click(demoBtn)

    expect(await screen.findByRole('status')).toHaveTextContent(/现状评估/)
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
  })

  it('renders the results page from a real composite recovery turn', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/c/v1/results/')) return new Response(JSON.stringify({ result_id: 'res-1', variant: 'auto', layers: [], deficits: { count: 0, sample: [] }, data_version: '', data_status: '' }), { status: 200 })
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    useWorkspace.setState({
      sessionId: 'session-test',
      page: 'results',
      recoveryPlan: {
        budget: 5,
        damagedIds: ['zs_7c10257791'],
        candidates: [{ shelterId: 'zs_ba9e4c3236', capacity: 400, cost: 3 }],
      },
      messages: [{
        id: 't-rec',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-05T00:00:00Z',
        turn: {
          turn_id: 't-rec',
          session_id: 'session-test',
          status: 'SUCCEEDED',
          task_type: 'disaster_recovery',
          result_id: 'res-1',
          timings: { run_ms: 8535 },
          composite: {
            status: 'COMPLETED',
            constraint_checks: [{ check_id: 'a', passed: true }, { check_id: 'b', passed: true }],
            comparison: {
              baseline: { served_demand: 11957.97, total_demand: 120343 },
              damaged: { served_demand: 11947.97 },
              recovered: { optimized_served_demand: 12647.97, total_demand: 120343, total_cost_units: 3 },
              budget_units: 5,
              selected_option_ids: ['RECOVERY_zs_ba9e4c3236'],
              greedy_comparison: { status: 'available', greedy_served_demand: 12607.97, mip_served_demand: 12647.97 },
            },
          },
        },
      }],
    })
    renderApp()

    expect(await screen.findByRole('heading', { name: /恢复后可多安置/ })).toBeInTheDocument()
    expect(screen.getAllByText('+700').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('2/2 项校验通过')).toBeInTheDocument()
    expect(screen.getByText('中山市华侨中学高中部')).toBeInTheDocument()
    expect(screen.getByText(/全局优化多服务/)).toBeInTheDocument()
    expect(screen.getByText('AI 助手可靠性（离线测试）')).toBeInTheDocument()
  })

  it('keeps Xiaolan viewable but does not open a planning session when admission is disabled', async () => {
    const xiaolan = {
      ...regionMetadata,
      region_id: 'xiaolan',
      town: '小榄镇',
      data_version: 'shelterplan_module_a_v2.0-demo__xiaolan',
      enabled: false,
      exclusion_reason: 'EXCLUDED_GEO_DRIFT: 当前区域尚未通过数据准入。',
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/__a/v2/regions') return new Response(JSON.stringify({ regions: [regionMetadata, xiaolan] }), { status: 200 })
      if (url === '/__a/v2/layers/xiaolan/shelter_capacity') return new Response(JSON.stringify(shelterGeoJson), { status: 200 })
      if (url === '/api/c/v1/regions') return new Response(JSON.stringify({
        source_mode: 'module_a_v2',
        regions: [
          { region_id: 'shiqi', town: '石岐街道', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY', release_status: 'PASS_DEMO', demand_nodes: 7336, shelters: 25, od_available: true, enabled: true, warnings: [] },
          { region_id: 'xiaolan', town: '小榄镇', data_version: xiaolan.data_version, data_status: 'DEMO_ONLY', release_status: 'PASS_DEMO', demand_nodes: 60406, shelters: 31, od_available: true, enabled: false, exclusion_reason: xiaolan.exclusion_reason, warnings: [] },
        ],
      }), { status: 200 })
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    useWorkspace.setState({ regionId: 'xiaolan', sessionId: null })
    renderApp()

    expect(await screen.findByTestId('map-view')).toHaveTextContent('小榄镇')
    expect(screen.getByText('暂不支持规划')).toBeInTheDocument()
    expect(await screen.findByText(/部分避难场所与步行路网偏差超 200 米/)).toBeInTheDocument()
    expect(screen.queryByText(/EXCLUDED_GEO_DRIFT/)).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalledWith('/api/c/v1/sessions', expect.anything())
  })

  it('supports multi-select damaged shelters via preset chips and inline searchable checklist', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = mockFetch(String(input), init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    renderApp()

    fireEvent.click(await screen.findByRole('tab', { name: '受灾模拟' }))
    const multiToggle = await screen.findByRole('button', { name: /多选添加场所/ })
    await waitFor(() => expect(multiToggle).not.toBeDisabled())
    fireEvent.click(multiToggle)

    const searchInput = screen.getByRole('textbox', { name: '筛选避难场所' })
    fireEvent.change(searchInput, { target: { value: '华侨' } })
    const huaqiaoCheck = screen.getByRole('checkbox', { name: /中山市华侨中学高中部/ })
    fireEvent.click(huaqiaoCheck)
    expect(huaqiaoCheck).toHaveAttribute('aria-checked', 'true')

    fireEvent.change(searchInput, { target: { value: '' } })
    const shiyanCheck = screen.getByRole('checkbox', { name: /中山市实验小学/ })
    fireEvent.click(shiyanCheck)

    expect(useWorkspace.getState().stressedShelterIds).toEqual(['zs_ba9e4c3236', 'zs_7c10257791'])
    expect(screen.getAllByText(/已选 2 处/).length).toBeGreaterThanOrEqual(1)

    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    expect(useWorkspace.getState().stressedShelterIds).toEqual([])

    // Verify multi-tier option ID helpers & calibrated multi-tier prompt format
    expect(stripOptionPrefix('RECOVERY_zs_7c10257791_T1')).toBe('zs_7c10257791')
    expect(stripOptionPrefix('OPT_zs_ba9e4c3236_T2')).toBe('zs_ba9e4c3236')
    expect(parseOptionTier('RECOVERY_zs_7c10257791_T1')).toBe('Ⅰ档')
    expect(parseOptionTier('RECOVERY_zs_7c10257791_T2')).toBe('Ⅱ档')
    expect(parseOptionTier('RECOVERY_zs_7c10257791')).toBeNull()

    const mockShelters = shelterGeoJson.features.map((f) => ({
      shelter_id: f.properties.shelter_id,
      name: f.properties.shelter_name_demo,
      address: f.properties.address_demo,
      community: f.properties.community_name,
      capacity: f.properties.capacity_persons_effective,
      area_sqm: f.properties.area_sqm,
      phone: null,
      capacity_level: 'high',
      lon: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
    }))
    const cands = pickCandidates(mockShelters, ['zs_7c10257791'], [
      { shelter_id: 'zs_ba9e4c3236', utilization: 0.02, load_persons: 152 },
      { shelter_id: 'zs_f1e6d13f73', utilization: 1.0, load_persons: 1400 },
    ])
    // Saturated site (zs_f1e6d13f73) ranked ahead of spare site (zs_ba9e4c3236), emitting T1 & T2 tiers each
    expect(cands.length).toBe(4)
    expect(cands[0]).toMatchObject({ optionId: 'RECOVERY_zs_f1e6d13f73_T1', tier: 1, tierLabel: 'Ⅰ档', capacity: 680, cost: 3, policy: 'standalone' })
    expect(cands[1]).toMatchObject({ optionId: 'RECOVERY_zs_f1e6d13f73_T2', tier: 2, tierLabel: 'Ⅱ档', capacity: 1200, cost: 5, policy: 'standalone' })
    const prompt = buildRecoveryPrompt('石岐街道', ['zs_7c10257791', 'zs_ba9e4c3236'], 12, cands, 15, 0.2)
    expect(prompt).toContain('停用场所 zs_7c10257791、zs_ba9e4c3236')
    expect(prompt).toContain('方案 RECOVERY_zs_f1e6d13f73_T1：zs_f1e6d13f73（Ⅰ档）扩容680人，成本为3，不可叠加')
    expect(prompt).toContain('方案 RECOVERY_zs_f1e6d13f73_T2：zs_f1e6d13f73（Ⅱ档）扩容1200人，成本为5，不可叠加')
  })

  it('builds diagnose-relief prompts, supports baseline candidates, and detects optimize/intervene turns', () => {
    const mockShelters = shelterGeoJson.features.map((f) => ({
      shelter_id: f.properties.shelter_id,
      name: f.properties.shelter_name_demo,
      address: f.properties.address_demo,
      community: f.properties.community_name,
      capacity: f.properties.capacity_persons_effective,
      area_sqm: f.properties.area_sqm,
      phone: null,
      capacity_level: 'high',
      lon: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
    }))

    // Cold-start baseline (no damaged shelters) prioritizes urban hubs <= 5000 over spare mega-campuses
    const coldCands = pickCandidates(mockShelters, [])
    expect(coldCands.length).toBe(6)
    expect(coldCands[0]).toMatchObject({ optionId: 'RECOVERY_zs_f1e6d13f73_T1', tier: 1, capacity: 680, cost: 3 })

    const basePrompt = buildDiagnoseReliefPrompt('石岐街道', 12, coldCands.slice(0, 2), 15, 0.2)
    expect(basePrompt).toBe(
      '请诊断石岐街道当前避难未覆盖需求的瓶颈原因并给出扩容干预方案，预算为 12，需求比例为 0.2，步行时间为 15 分钟。候选项目：方案 RECOVERY_zs_f1e6d13f73_T1：zs_f1e6d13f73（Ⅰ档）扩容680人，成本为3，不可叠加；方案 RECOVERY_zs_f1e6d13f73_T2：zs_f1e6d13f73（Ⅱ档）扩容1200人，成本为5，不可叠加。',
    )

    const disabledPrompt = buildDiagnoseReliefPrompt('石岐街道', 16, coldCands.slice(0, 1), 20, 0.25, ['zs_7c10257791', 'zs_ba9e4c3236'])
    expect(disabledPrompt).toContain('停用场所 zs_7c10257791、zs_ba9e4c3236，预算为 16，需求比例为 0.25，步行时间为 20 分钟。')

    expect(stripOptionPrefix('CAP_zs_f1e6d13f73_T2')).toBe('zs_f1e6d13f73')
    expect(isOptimizeOrInterveneTurn({
      turn_id: 't-opt',
      session_id: 's',
      status: 'SUCCEEDED',
      task_type: 'diagnose_intervene',
      metrics: { served_demand: 11958, optimized_served_demand: 14498 },
    })).toBe(true)
    expect(isOptimizeOrInterveneTurn({
      turn_id: 't-diag-only',
      session_id: 's',
      status: 'SUCCEEDED',
      task_type: 'diagnose_intervene',
      metrics: { served_demand: 11958 },
    })).toBe(false)
    expect(isOptimizeOrInterveneTurn({
      turn_id: 't-opt2',
      session_id: 's',
      status: 'SUCCEEDED',
      task_type: 'optimize_budget',
    })).toBe(true)
  })

  it('preserves recovery 3-state layers and map/KPI state across follow-up diagnose_intervene on the same damaged state', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/c/v1/results/res-rec/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-rec',
          variant: 'auto',
          layers: [
            { layer_id: 'shelter_utilization_baseline', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_7c10257791', load_persons: 4800, utilization: 0.6 }] },
            { layer_id: 'shelter_utilization_damaged', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_7c10257791', load_persons: 0, utilization: 0 }] },
            { layer_id: 'shelter_utilization_recovered', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_ba9e4c3236', load_persons: 550, utilization: 1 }] },
          ],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/res-diag/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-diag',
          variant: 'auto',
          layers: [
            { layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_ba9e4c3236', load_persons: 550, utilization: 1 }] },
          ],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    useWorkspace.setState({
      sessionId: 'session-test',
      page: 'plan',
      stressedShelterIds: ['zs_7c10257791'],
      activeResultId: 'res-diag',
      messages: [
        {
          id: 't-rec',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-05T00:00:00Z',
          turn: {
            turn_id: 't-rec',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'disaster_recovery',
            result_id: 'res-rec',
            composite: {
              status: 'COMPLETED',
              constraint_checks: [{ check_id: 'a', passed: true }],
              comparison: {
                baseline: { served_demand: 11958, total_demand: 120343 },
                damaged: { served_demand: 7158 },
                recovered: { optimized_served_demand: 10718, total_demand: 120343, total_cost_units: 16 },
                budget_units: 16,
                selected_option_ids: ['RECOVERY_zs_ba9e4c3236_T2'],
              },
            },
          },
        },
        {
          id: 't-diag',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-05T00:01:00Z',
          turn: {
            turn_id: 't-diag',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'diagnose_intervene',
            result_id: 'res-diag',
            user_text: '请诊断石岐街道当前避难未覆盖需求的瓶颈原因并给出扩容干预方案，停用场所 zs_7c10257791，预算为 16。',
            message: '【干预优化】选中措施：RECOVERY_zs_f1e6d13f73_T1。',
            metrics: { served_demand: 7158, optimized_served_demand: 10718, total_demand: 120343 },
          },
        },
      ],
    })

    renderApp()

    // Tri-state switcher remains active via recoveryLayersQuery despite activeResultId pointing to res-diag
    expect(await screen.findByRole('group', { name: '地图状态切换' })).toBeInTheDocument()
    expect(screen.getByTestId('map-view')).toHaveAttribute('data-expanded', 'RECOVERY_zs_ba9e4c3236_T2')
    expect(screen.getByText('恢复新增')).toBeInTheDocument()
  })

  it('syncs FloatingKpiCards and 3D expandedShelterIds for baseline diagnose_intervene turns without recovery', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/c/v1/results/res-int/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-int',
          variant: 'auto',
          layers: [{ layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [] }],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    useWorkspace.setState({
      sessionId: 'session-test',
      page: 'plan',
      stressedShelterIds: [],
      activeResultId: 'res-int',
      messages: [
        {
          id: 't-int',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-05T00:00:00Z',
          turn: {
            turn_id: 't-int',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'diagnose_intervene',
            result_id: 'res-int',
            message: [
              '【结论】瓶颈诊断完成。',
              '【干预优化】选中措施：RECOVERY_zs_f1e6d13f73_T2、RECOVERY_zs_ba9e4c3236_T1。总成本 8.00 / 预算 12.00。',
              '【Greedy对照】Greedy 已服务 14200 人（RECOVERY_zs_7c10257791_T2）；MIP 差值 298 人。',
            ].join('\n'),
            metrics: {
              served_demand: 11958,
              optimized_served_demand: 14498,
              total_demand: 120343,
              optimized_coverage_ratio: 0.12047,
            },
          },
        },
      ],
    })

    renderApp()

    const mapView = await screen.findByTestId('map-view')
    // Extracts ONLY MIP selected options (never Greedy options)
    expect(mapView).toHaveAttribute('data-expanded', 'RECOVERY_zs_f1e6d13f73_T2,RECOVERY_zs_ba9e4c3236_T1')
    expect(screen.getByText('扩容新增')).toBeInTheDocument()
    expect(screen.getByText('瓶颈干预净增')).toBeInTheDocument()
    expect(screen.getByText('扩容后 · 15分钟')).toBeInTheDocument()
    expect(screen.getByText('+2,540')).toBeInTheDocument()
    expect(screen.getByText('14,498')).toBeInTheDocument()
  })

  it('runs greenfield siting from the 选址新建 tab, syncs KPI cards and proposedShelters, and clears them on newer assess', async () => {
    expect(buildGreenfieldPrompt('石岐街道', 0.90, 'hybrid', 15, 0.2)).toBe(
      '请对石岐街道执行新建避难所选址规划（全部现状场所正常开放），目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源。',
    )
    expect(buildGreenfieldPrompt('石岐街道', 0.85, 'permanent', 20, 0.25)).toBe(
      '请对石岐街道执行新建避难所选址规划（全部现状场所正常开放），目标覆盖率为85%，建制模式为永久避难所，需求比例为0.25，步行时间为20分钟，在达标前提下尽量节省建设资源。',
    )
    expect(isGreenfieldTurn({
      turn_id: 't-gf',
      session_id: 's',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
    })).toBe(true)
    expect(isGreenfieldTurn({
      turn_id: 't-assess',
      session_id: 's',
      status: 'SUCCEEDED',
      task_type: 'assess',
    })).toBe(false)

    const proposedSites = [
      {
        site_id: 'NEW_PERM_01',
        name: '莲塘北新建永久避难所',
        facility_type: 'permanent' as const,
        lon: 113.381,
        lat: 22.541,
        capacity_persons: 5000,
        served_persons: 4650,
        utilization: 0.93,
        cost_units: 5,
        covered_nodes: 210,
        catchment_radius_m: 1200,
        nearest_community: '莲塘社区',
      },
      {
        site_id: 'NEW_TEMP_02',
        name: '康华路应急临时避难所',
        facility_type: 'temporary' as const,
        lon: 113.394,
        lat: 22.552,
        capacity_persons: 1800,
        served_persons: 1620,
        utilization: 0.90,
        cost_units: 2,
        covered_nodes: 86,
        catchment_radius_m: 1200,
        nearest_community: '康华社区',
      },
    ]

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/reset' && init?.method === 'POST') {
        return new Response(JSON.stringify({ session_id: 'session-test', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }), { status: 200 })
      }
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string }
        return new Response(JSON.stringify({
          turn_id: 't-gf-1',
          session_id: 'session-test',
          status: 'SUCCEEDED',
          task_type: 'greenfield_plan',
          result_id: 'res-gf-1',
          user_text: body.text,
          greenfield: {
            facility_mode: 'permanent',
            target_coverage_ratio: 0.85,
            achieved_target: true,
            max_reachable_coverage_ratio: 0.97,
            baseline_served_demand: 64000,
            final_served_demand: 103600,
            added_served_demand: 39600,
            total_demand: 120343,
            baseline_coverage_ratio: 0.532,
            final_coverage_ratio: 0.861,
            weighted_walk_time_min: 11.4,
            walk_catchment_m: 1600,
            existing_active_count: 25,
            existing_served_demand: 64000,
            existing_total_capacity: 75000,
            total_new_sites: 5,
            permanent_count: 4,
            temporary_count: 1,
            permanent_unit_capacity: 5000,
            temporary_unit_capacity: 1800,
            permanent_unit_cost: 5,
            temporary_unit_cost: 2,
            new_total_capacity: 21800,
            new_served_demand: 19838,
            new_capacity_utilization: 0.91,
            total_cost_units: 22,
            all_permanent_cost_units: 25,
            cost_saved_units: 3,
            cost_saved_ratio: 0.12,
            proposed_sites: proposedSites,
            pareto_curve: [],
          },
        }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/res-gf-1/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-gf-1',
          variant: 'auto',
          layers: [
            { layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [] },
            { layer_id: 'proposed_shelters', variant: 'auto', kind: 'sites', sites: proposedSites },
          ],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderApp()

    fireEvent.click(await screen.findByRole('tab', { name: '选址新建' }))
    fireEvent.click(screen.getByRole('radio', { name: /85%/ }))
    fireEvent.click(screen.getByRole('radio', { name: /永久避难所/ }))
    fireEvent.click(screen.getByRole('radio', { name: /20 分钟/ }))
    fireEvent.change(screen.getByRole('slider', { name: '需求比例' }), { target: { value: '25' } })

    const runBtn = screen.getByRole('button', { name: '一键规划新建选址' })
    await waitFor(() => expect(runBtn).not.toBeDisabled())
    fireEvent.click(runBtn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/c/v1/sessions/session-test/turns',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('请对石岐街道执行新建避难所选址规划（全部现状场所正常开放），目标覆盖率为85%，建制模式为永久避难所，需求比例为0.25，步行时间为20分钟，在达标前提下尽量节省建设资源。'),
      }),
    ))

    expect(await screen.findByText('53.2% → 86.1%')).toBeInTheDocument()
    expect(screen.getByText('选址新增')).toBeInTheDocument()
    expect(screen.getAllByText('永久 4').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('临时 1').length).toBeGreaterThanOrEqual(1)
    expect(document.querySelector('.dx-spec-diamond.is-vperm')).not.toBeNull()
    expect(document.querySelector('.dx-spec-diamond.is-vtemp')).not.toBeNull()
    expect(document.querySelector('.dx-mix-dot.is-vperm')).not.toBeNull()
    expect(document.querySelector('.dx-mix-dot.is-vtemp')).not.toBeNull()
    expect(screen.getByText('规划后 · 20分钟')).toBeInTheDocument()
    expect(await screen.findByText('+39,600', undefined, { timeout: 2500 })).toBeInTheDocument()
    expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed', 'NEW_PERM_01,NEW_TEMP_02')
    expect(screen.getByRole('button', { name: /查看效果/ })).toBeInTheDocument()
    // Top bar ② 效果 tab gains green dot when greenfieldTurn exists
    expect(screen.getByRole('tab', { name: '② 效果' }).querySelector('.dx-tab-dot')).not.toBeNull()

    // Non-spatial explain_result preserves proposedShelters on MapView
    useWorkspace.getState().addMessage({
      id: 't-explain-gf',
      role: 'assistant',
      text: '',
      createdAt: '2026-12-05T00:02:00Z',
      turn: {
        turn_id: 't-explain-gf',
        session_id: 'session-test',
        status: 'SUCCEEDED',
        task_type: 'explain_result',
      },
    })
    await waitFor(() => expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed', 'NEW_PERM_01,NEW_TEMP_02'))

    // A newer spatial assess turn clears proposedShelters cleanly
    useWorkspace.getState().addMessage({
      id: 't-assess-after-gf',
      role: 'assistant',
      text: '',
      createdAt: '2026-12-05T00:03:00Z',
      turn: {
        turn_id: 't-assess-after-gf',
        session_id: 'session-test',
        status: 'SUCCEEDED',
        task_type: 'assess',
        metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.099 },
      },
    })
    await waitFor(() => expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed', ''))
  })

  it('isolates assess after greenfield without session reset and supports step undo (↶ 回退) + per-tab withdraw (撤回)', async () => {
    const rollbackPayloads: Array<{ keep_turn_ids: string[] }> = []
    let resetCount = 0
    const proposedSites = [
      {
        site_id: 'NEW_PERM_01',
        name: '莲塘北新建永久避难所',
        facility_type: 'permanent' as const,
        lon: 113.381,
        lat: 22.541,
        capacity_persons: 5000,
        served_persons: 4650,
        utilization: 0.93,
        cost_units: 5,
        covered_nodes: 210,
        catchment_radius_m: 1200,
        nearest_community: '莲塘社区',
      },
    ]

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/reset' && init?.method === 'POST') {
        resetCount += 1
        return new Response(JSON.stringify({ session_id: 'session-test', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }), { status: 200 })
      }
      if (url === '/api/c/v1/sessions/session-test/rollback' && init?.method === 'POST') {
        rollbackPayloads.push(JSON.parse(String(init.body)) as { keep_turn_ids: string[] })
        return new Response(JSON.stringify({ session_id: 'session-test', region_id: 'shiqi', data_version: regionMetadata.data_version, data_status: 'DEMO_ONLY' }), { status: 200 })
      }
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string }
        if (body.text.includes('新建避难所选址规划')) {
          return new Response(JSON.stringify({
            turn_id: 't-gf-r9',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'greenfield_plan',
            result_id: 'res-gf-r9',
            user_text: body.text,
            greenfield: {
              facility_mode: 'hybrid',
              target_coverage_ratio: 0.9,
              achieved_target: true,
              max_reachable_coverage_ratio: 0.997,
              baseline_served_demand: 11958,
              final_served_demand: 112422,
              added_served_demand: 100464,
              total_demand: 120343,
              baseline_coverage_ratio: 0.099,
              final_coverage_ratio: 0.934,
              weighted_walk_time_min: 8.7,
              walk_catchment_m: 1200,
              existing_active_count: 25,
              existing_served_demand: 11958,
              existing_total_capacity: 25000,
              total_new_sites: 1,
              permanent_count: 1,
              temporary_count: 0,
              permanent_unit_capacity: 5000,
              temporary_unit_capacity: 1800,
              permanent_unit_cost: 5,
              temporary_unit_cost: 2,
              new_total_capacity: 5000,
              new_served_demand: 4650,
              new_capacity_utilization: 0.93,
              total_cost_units: 5,
              all_permanent_cost_units: 5,
              cost_saved_units: 0,
              cost_saved_ratio: 0,
              proposed_sites: proposedSites,
              pareto_curve: [],
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          turn_id: 't-assess-r9',
          session_id: 'session-test',
          status: 'SUCCEEDED',
          task_type: 'assess',
          result_id: 'res-assess-r9',
          user_text: body.text,
          metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.099 },
        }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/res-gf-r9/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-gf-r9',
          variant: 'auto',
          layers: [
            { layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [] },
            { layer_id: 'proposed_shelters', variant: 'auto', kind: 'sites', sites: proposedSites },
          ],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/res-assess-r9/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-assess-r9',
          variant: 'auto',
          layers: [{ layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_7c10257791', load_persons: 4800, utilization: 0.6 }] }],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderApp()

    // 1. Run greenfield first
    fireEvent.click(await screen.findByRole('tab', { name: '选址新建' }))
    const gfBtn = screen.getByRole('button', { name: '一键规划新建选址' })
    await waitFor(() => expect(gfBtn).not.toBeDisabled())
    fireEvent.click(gfBtn)

    expect(await screen.findByText('9.9% → 93.4%')).toBeInTheDocument()
    expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed', 'NEW_PERM_01')
    expect(screen.getByRole('region', { name: '规划阶段与回退' })).toHaveTextContent('当前生效：选址新建')

    // Pre-mark a damaged shelter, then run pure 现状评估 -> clears damaged + virtuals without calling resetSession
    useWorkspace.getState().setStressedShelterIds(['zs_7c10257791'])
    fireEvent.click(screen.getByRole('tab', { name: '现状评估' }))
    const assessBtn = screen.getByRole('button', { name: '开始评估' })
    await waitFor(() => expect(assessBtn).not.toBeDisabled())
    fireEvent.click(assessBtn)

    await waitFor(() => expect(screen.getByRole('region', { name: '规划阶段与回退' })).toHaveTextContent('当前生效：现状评估'))
    expect(resetCount).toBe(0)
    expect(useWorkspace.getState().stressedShelterIds).toEqual([])
    expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed', '')
    expect(screen.getByText('现状 · 15分钟')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '② 效果' }).querySelector('.dx-tab-dot')).not.toBeNull()
    expect(screen.getByRole('button', { name: /查看效果/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤回' })).toBeInTheDocument()

    // 2. Global step undo (↶ 回退) restores prior greenfield stage + prior stressedShelterIds + calls /rollback
    fireEvent.click(screen.getByRole('button', { name: /回退/ }))
    await waitFor(() => expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed', 'NEW_PERM_01'))
    expect(useWorkspace.getState().stressedShelterIds).toEqual(['zs_7c10257791'])
    expect(rollbackPayloads[0]).toEqual({ keep_turn_ids: ['t-gf-r9'] })

    // 3. Per-tab withdraw (撤回) inside 选址新建 clears virtuals cleanly
    fireEvent.click(screen.getByRole('button', { name: '撤回' }))
    await waitFor(() => expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed', ''))
    expect(useWorkspace.getState().messages).toEqual([])
    expect(rollbackPayloads[1]).toEqual({ keep_turn_ids: [] })

    // 4. Direct workspace test: withdrawing 'damage' cascades dependent disaster_recovery + orphan explain_result
    useWorkspace.setState({
      stressedShelterIds: ['zs_7c10257791'],
      recoveryPlan: { budget: 12, damagedIds: ['zs_7c10257791'], candidates: [] },
      messages: [
        { id: 't-a-user', role: 'user', text: '评估', createdAt: '2026-12-05T00:00:00Z' },
        { id: 't-a', role: 'assistant', text: '', createdAt: '2026-12-05T00:00:00Z', turn: { turn_id: 't-a', session_id: 'session-test', status: 'SUCCEEDED', task_type: 'assess', result_id: 'r-a' } },
        { id: 't-d-user', role: 'user', text: '受灾', createdAt: '2026-12-05T00:01:00Z' },
        { id: 't-d', role: 'assistant', text: '', createdAt: '2026-12-05T00:01:00Z', turn: { turn_id: 't-d', session_id: 'session-test', status: 'SUCCEEDED', task_type: 'stress_test', result_id: 'r-d' } },
        { id: 't-r-user', role: 'user', text: '恢复', createdAt: '2026-12-05T00:02:00Z' },
        { id: 't-r', role: 'assistant', text: '', createdAt: '2026-12-05T00:02:00Z', turn: { turn_id: 't-r', session_id: 'session-test', status: 'SUCCEEDED', task_type: 'disaster_recovery', result_id: 'r-r' } },
        { id: 't-e-user', role: 'user', text: '解释', createdAt: '2026-12-05T00:03:00Z' },
        { id: 't-e', role: 'assistant', text: '', createdAt: '2026-12-05T00:03:00Z', turn: { turn_id: 't-e', session_id: 'session-test', status: 'SUCCEEDED', task_type: 'explain_result' } },
      ],
    })
    const cascade = useWorkspace.getState().rollbackStage('damage')
    expect(cascade.removedCount).toBe(3)
    expect(cascade.survivingTurnIds).toEqual(['t-a'])
    expect(useWorkspace.getState().stressedShelterIds).toEqual([])
    expect(useWorkspace.getState().recoveryPlan).toBeNull()
    expect(useWorkspace.getState().activeResultId).toBe('r-a')
  })

  it('supports Round 10 cross-stage composability prompts, NL disabled sync, dynamic greenfield_base overlay, and cascade rollback', async () => {
    // 1. Prompt builders: disaster-aware greenfield & greenfield_base stress/recovery
    expect(
      buildGreenfieldPrompt('石岐街道', 0.9, 'hybrid', 15, 0.2, ['zs_7c10257791', 'zs_ba9e4c3236']),
    ).toBe(
      '请对石岐街道执行新建避难所选址规划（当前受灾停用场所：zs_7c10257791、zs_ba9e4c3236），目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源。',
    )
    expect(
      buildStressPrompt('石岐街道', ['zs_7c10257791'], 15, 0.2, 'res-gf-12345678'),
    ).toBe(
      '请对石岐街道执行受灾压力测试：停用场所 zs_7c10257791，需求比例为0.2，步行时间为15分钟，基于选址新建方案 res-gf-12345678。',
    )
    expect(
      buildRecoveryPrompt(
        '石岐街道',
        ['zs_7c10257791'],
        12,
        [{ optionId: 'RECOVERY_zs_ba9e4c3236_T1', shelterId: 'zs_ba9e4c3236', capacity: 680, cost: 3, tier: 1, tierLabel: 'Ⅰ档', policy: 'standalone' }],
        15,
        0.2,
        'res-gf-12345678',
      ),
    ).toContain('步行时间为15分钟，基于选址新建方案 res-gf-12345678。候选项目：')

    // 2. NL-triggered stress_test syncs stressedShelterIds when empty
    useWorkspace.setState({
      stressedShelterIds: [],
      messages: [
        {
          id: 't-nl-stress',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-05T00:00:00Z',
          turn: { turn_id: 't-nl-stress', session_id: 'session-test', status: 'RUNNING' },
        },
      ],
    })
    useWorkspace.getState().updateTurn({
      turn_id: 't-nl-stress',
      session_id: 'session-test',
      status: 'SUCCEEDED',
      task_type: 'stress_test',
      scenario_params: { disabled_shelter_ids: ['zs_7c10257791', 'zs_ba9e4c3236'] },
      user_text: '模拟停用实验小学和华侨高中',
    })
    expect(useWorkspace.getState().stressedShelterIds).toEqual(['zs_7c10257791', 'zs_ba9e4c3236'])

    // 3. UI composability flow: disaster-aware greenfield -> greenfield-base stress with live virtual load projection
    const submitted: string[] = []
    const gfSite = {
      site_id: 'GF_PERM_01',
      name: '杨仙逸拟建永久避难所',
      facility_type: 'permanent' as const,
      lon: 113.381,
      lat: 22.541,
      capacity_persons: 5000,
      served_persons: 4200,
      utilization: 0.84,
      cost_units: 5,
      covered_nodes: 180,
      catchment_radius_m: 1200,
      nearest_community: '莲塘社区',
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string }
        submitted.push(body.text)
        if (body.text.includes('新建避难所选址规划')) {
          return new Response(JSON.stringify({
            turn_id: 't-gf-r10',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'greenfield_plan',
            result_id: 'res-gf-r10',
            user_text: body.text,
            greenfield: {
              facility_mode: 'hybrid',
              target_coverage_ratio: 0.9,
              achieved_target: true,
              max_reachable_coverage_ratio: 0.99,
              baseline_served_demand: 7158,
              final_served_demand: 112000,
              added_served_demand: 104842,
              total_demand: 120343,
              baseline_coverage_ratio: 0.059,
              final_coverage_ratio: 0.931,
              weighted_walk_time_min: 8.9,
              walk_catchment_m: 1200,
              existing_active_count: 23,
              existing_served_demand: 7158,
              existing_total_capacity: 19000,
              total_new_sites: 1,
              permanent_count: 1,
              temporary_count: 0,
              permanent_unit_capacity: 5000,
              temporary_unit_capacity: 1800,
              permanent_unit_cost: 5,
              temporary_unit_cost: 2,
              new_total_capacity: 5000,
              new_served_demand: 4200,
              new_capacity_utilization: 0.84,
              total_cost_units: 5,
              all_permanent_cost_units: 5,
              cost_saved_units: 0,
              cost_saved_ratio: 0,
              disabled_shelter_ids: ['zs_7c10257791', 'zs_ba9e4c3236'],
              disabled_shelter_count: 2,
              proposed_sites: [gfSite],
              pareto_curve: [],
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          turn_id: 't-stress-r10',
          session_id: 'session-test',
          status: 'SUCCEEDED',
          task_type: 'stress_test',
          result_id: 'res-stress-r10',
          user_text: body.text,
          greenfield_base: { result_id: 'res-gf-r10', total_new_sites: 1 },
          metrics: { served_demand: 108200, total_demand: 120343, coverage_ratio: 0.899 },
        }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/res-gf-r10/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-gf-r10',
          variant: 'auto',
          layers: [
            { layer_id: 'shelter_utilization', variant: 'auto', kind: 'table', rows: [{ shelter_id: 'zs_f1e6d13f73', load_persons: 1400, utilization: 1.0 }] },
            { layer_id: 'proposed_shelters', variant: 'auto', kind: 'point_table', sites: [gfSite] },
          ],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      if (url.startsWith('/api/c/v1/results/res-stress-r10/layers')) {
        return new Response(JSON.stringify({
          result_id: 'res-stress-r10',
          variant: 'auto',
          layers: [
            {
              layer_id: 'shelter_utilization',
              variant: 'auto',
              kind: 'table',
              rows: [
                { shelter_id: 'zs_f1e6d13f73', load_persons: 1400, utilization: 1.0 },
                { shelter_id: 'GF_PERM_01', load_persons: 4950, utilization: 0.99 },
              ],
            },
            { layer_id: 'proposed_shelters', variant: 'greenfield_base', kind: 'point_table', sites: [gfSite] },
          ],
          deficits: { count: 0, sample: [] },
          data_version: '',
          data_status: '',
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    renderApp()

    // On 选址新建 tab, damaged context toggle appears because 2 shelters are stressed
    fireEvent.click(await screen.findByRole('tab', { name: '选址新建' }))
    expect(screen.getByRole('group', { name: '选址受灾基底切换' })).toHaveTextContent('受灾状态：停用 2 处')
    const gfBtn = screen.getByRole('button', { name: '一键规划新建选址' })
    await waitFor(() => expect(gfBtn).not.toBeDisabled())
    fireEvent.click(gfBtn)

    await waitFor(() => expect(submitted[0]).toContain('当前受灾停用场所：zs_7c10257791、zs_ba9e4c3236'))
    // Round 11 Hazard 1 smart default: disaster-aware greenfield defaults useGreenfieldBase=false to avoid same-disaster double cover
    expect(useWorkspace.getState().useGreenfieldBase).toBe(false)
    expect(useWorkspace.getState().greenfieldBaseManual).toBe(false)

    // Switch to 受灾模拟 tab -> defaults to 仅现状已建; manual override to 含选址新建(+1处) reveals covered hint & sends base_greenfield_result_id
    fireEvent.click(screen.getByRole('tab', { name: '受灾模拟' }))
    expect(screen.getByRole('radio', { name: '仅现状已建' })).toHaveAttribute('aria-checked', 'true')
    expect(document.querySelector('.dx-base-covered-hint')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: '含选址新建(+1处)' }))
    expect(useWorkspace.getState().greenfieldBaseManual).toBe(true)
    expect(screen.getByText('当前选址已兜底所选停用点；测抗灾请增选停用点或切「仅现状」')).toBeInTheDocument()

    const stressBtn = screen.getByRole('button', { name: '开始受灾模拟' })
    await waitFor(() => expect(stressBtn).not.toBeDisabled())
    fireEvent.click(stressBtn)

    await waitFor(() => expect(submitted[1]).toContain('基于选址新建方案 res-gf-r10'))
    // Virtual column remains visible on MapView during greenfield_base stress_test with dynamically updated load 4950!
    await waitFor(() => expect(screen.getByTestId('map-view')).toHaveAttribute('data-proposed-served', 'GF_PERM_01:4950'))

    // 4. rollbackStage('greenfield') cascades dependent greenfield_base damage/recover turns while keeping independent assess turn
    const prevMsgs = useWorkspace.getState().messages
    useWorkspace.setState({
      messages: [
        { id: 't-base-keep-user', role: 'user', text: '现状评估', createdAt: '2026-12-05T00:00:00Z' },
        {
          id: 't-base-keep',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-05T00:00:00Z',
          turn: { turn_id: 't-base-keep', session_id: 'session-test', status: 'SUCCEEDED', task_type: 'assess', result_id: 'res-base-keep' },
        },
        ...prevMsgs,
        { id: 't-rec-gf-base-user', role: 'user', text: '恢复规划', createdAt: '2026-12-05T00:05:00Z' },
        {
          id: 't-rec-gf-base',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-05T00:05:00Z',
          turn: {
            turn_id: 't-rec-gf-base',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'disaster_recovery',
            result_id: 'res-rec-gf',
            greenfield_base: { result_id: 'res-gf-r10', total_new_sites: 1 },
          },
        },
      ],
    })
    const gfRollback = useWorkspace.getState().rollbackStage('greenfield')
    expect(gfRollback.removedCount).toBe(3)
    expect(gfRollback.survivingTurnIds).toEqual(['t-base-keep'])
    expect(useWorkspace.getState().useGreenfieldBase).toBe(false)
    expect(useWorkspace.getState().greenfieldBaseManual).toBe(false)
  })

  it('validates Round 11 smart greenfield-base default, virtual shelter Chinese humanization, and gliding PlanPanel tab thumb', async () => {
    // 1. isDisasterCoveredByGreenfield logic
    const disasterGfTurn = {
      turn_id: 't-gf-d',
      session_id: 'session-test',
      status: 'SUCCEEDED' as const,
      task_type: 'greenfield_plan',
      result_id: 'res-gf-d',
      greenfield: {
        facility_mode: 'hybrid' as const,
        target_coverage_ratio: 0.9,
        achieved_target: true,
        max_reachable_coverage_ratio: 0.99,
        baseline_served_demand: 7158,
        final_served_demand: 111919,
        added_served_demand: 104761,
        total_demand: 120343,
        baseline_coverage_ratio: 0.059,
        final_coverage_ratio: 0.93,
        weighted_walk_time_min: 8.8,
        walk_catchment_m: 1200,
        existing_active_count: 24,
        existing_served_demand: 7158,
        existing_total_capacity: 20200,
        total_new_sites: 48,
        permanent_count: 7,
        temporary_count: 41,
        permanent_unit_capacity: 5000,
        temporary_unit_capacity: 1800,
        permanent_unit_cost: 5,
        temporary_unit_cost: 2,
        new_total_capacity: 108800,
        new_served_demand: 104761,
        new_capacity_utilization: 0.96,
        total_cost_units: 117,
        all_permanent_cost_units: 175,
        cost_saved_units: 58,
        cost_saved_ratio: 0.33,
        disabled_shelter_ids: ['zs_7c10257791'],
        disabled_shelter_count: 1,
        proposed_sites: [],
        pareto_curve: [],
      },
    }
    expect(isDisasterCoveredByGreenfield(disasterGfTurn, ['zs_7c10257791'])).toBe(true)
    expect(isDisasterCoveredByGreenfield(disasterGfTurn, ['zs_7c10257791', 'zs_ba9e4c3236'])).toBe(false)
    expect(isDisasterCoveredByGreenfield(disasterGfTurn, [])).toBe(false)
    expect(isDisasterCoveredByGreenfield({ ...disasterGfTurn, greenfield: { ...disasterGfTurn.greenfield, disabled_shelter_ids: [] } }, ['zs_7c10257791'])).toBe(false)

    // 2. humanizeText & humanizeAuditText resolve GF_PERM_02 / GF_TEMP_05 via map first and fallback cleanly to Chinese
    const knownMap = new Map([
      ['GF_PERM_02', {
        shelter_id: 'GF_PERM_02',
        name: '杨仙逸小学片区·拟建永久所02',
        address: '杨仙逸片区',
        community: '杨仙逸社区',
        capacity: 5000,
        area_sqm: null,
        phone: null,
        capacity_level: 'high',
        lon: 113.38,
        lat: 22.54,
      }],
    ])
    expect(humanizeText('新增点位 GF_PERM_02 与 GF_TEMP_05 已承接需求', knownMap)).toBe(
      '新增点位 「杨仙逸小学片区·拟建永久所02」 与 「拟建临时避难所05」 已承接需求',
    )
    expect(humanizeText('备用点 GF_PERM_02 与 GF_TEMP_05', new Map())).toBe(
      '备用点 「拟建永久避难所02」 与 「拟建临时避难所05」',
    )
    expect(humanizeAuditText('核验点 GF_PERM_02 与 GF_TEMP_05 零超载', knownMap, regionMetadata)).toBe(
      '核验点 「杨仙逸小学片区·拟建永久所02」 与 「拟建临时避难所05」 零超载',
    )
    expect(humanizeAuditText('核验点 GF_PERM_02 与 GF_TEMP_05 零超载', new Map(), regionMetadata)).toBe(
      '核验点 「拟建永久避难所02」 与 「拟建临时避难所05」 零超载',
    )

    // 3. PlanPanel renders .dx-fn-thumb, sends explicit built-only negation after greenfield, and flips smart default on uncovered shelter
    const r11Submitted: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/c/v1/sessions/session-test/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string }
        r11Submitted.push(body.text)
        if (body.text.includes('灾后恢复规划')) {
          return new Response(JSON.stringify({
            turn_id: 't-rec-built-r11',
            session_id: 'session-test',
            status: 'SUCCEEDED',
            task_type: 'disaster_recovery',
            result_id: 'res-rec-built-r11',
            user_text: body.text,
            metrics: { served_demand: 9200, total_demand: 120343, coverage_ratio: 0.076 },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          turn_id: 't-stress-built-r11',
          session_id: 'session-test',
          status: 'SUCCEEDED',
          task_type: 'stress_test',
          result_id: 'res-stress-built-r11',
          user_text: body.text,
          metrics: { served_demand: 7158, total_demand: 120343, coverage_ratio: 0.059 },
        }), { status: 200 })
      }
      const result = mockFetch(url, init)
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    useWorkspace.setState({
      sessionId: 'session-test',
      stressedShelterIds: ['zs_7c10257791'],
      useGreenfieldBase: false,
      greenfieldBaseManual: false,
      messages: [
        { id: 't-gf-d', role: 'assistant', text: '', createdAt: '2026-12-06T00:00:00Z', turn: disasterGfTurn },
      ],
    })
    renderApp()

    const tabList = await screen.findByRole('tablist', { name: '规划功能' })
    expect(tabList.querySelector('.dx-fn-thumb')).not.toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: '受灾模拟' }))
    // Same disabled shelter -> auto-defaults to 仅现状已建, and submitting injects built-only negation clause
    expect(screen.getByRole('radio', { name: '仅现状已建' })).toHaveAttribute('aria-checked', 'true')
    const builtStressBtn = screen.getByRole('button', { name: '开始受灾模拟' })
    await waitFor(() => expect(builtStressBtn).not.toBeDisabled())
    fireEvent.click(builtStressBtn)
    await waitFor(() => {
      const stressReq = r11Submitted.find((t) => t.includes('执行受灾压力测试'))
      expect(stressReq).toBeDefined()
      expect(stressReq).toContain('步行时间为15分钟，仅现状已建，不含新建。')
      expect(stressReq).not.toContain('基于选址新建方案')
    })

    // Recovery tab on same covered disaster -> defaults to 仅现状已建 & injects negation clause before 候选项目
    fireEvent.click(screen.getByRole('tab', { name: '恢复规划' }))
    expect(screen.getByRole('radio', { name: '仅现状已建' })).toHaveAttribute('aria-checked', 'true')
    const builtRecBtn = screen.getByRole('button', { name: '生成恢复方案' })
    await waitFor(() => expect(builtRecBtn).not.toBeDisabled())
    fireEvent.click(builtRecBtn)
    await waitFor(() => {
      const recReq = r11Submitted.find((t) => t.includes('灾后恢复规划'))
      expect(recReq).toBeDefined()
      expect(recReq).toContain('步行时间为15分钟，仅现状已建，不含新建。候选项目：')
      expect(recReq).not.toContain('基于选址新建方案')
    })

    // Adding a 2nd uncovered shelter automatically flips smart default to 含选址新建(+48处) without showing covered hint
    useWorkspace.getState().setStressedShelterIds(['zs_7c10257791', 'zs_ba9e4c3236'])
    await waitFor(() => expect(screen.getByRole('radio', { name: '含选址新建(+48处)' })).toHaveAttribute('aria-checked', 'true'))
    expect(document.querySelector('.dx-base-covered-hint')).toBeNull()

    // 4. EvidenceDrawer strictly separates virtual GF_* rows from built shelter counts on greenfield-based turns
    cleanup()
    const evQc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const gfBaseStressTurn = {
      turn_id: 't-gf-base-ev',
      session_id: 'session-test',
      status: 'SUCCEEDED' as const,
      task_type: 'stress_test',
      result_id: 'res-gf-base-ev',
      greenfield_base: { result_id: 'res-gf-d', total_new_sites: 2 },
      metrics: { served_demand: 10800, total_demand: 120343, coverage_ratio: 0.09 },
    }
    const mixedShelters = [
      {
        shelter_id: 'zs_7c10257791', name: '中山市实验小学', address: '石岐街道', community: '民生社区',
        capacity: 2732, area_sqm: 5000, phone: null, capacity_level: 'high', lon: 113.38, lat: 22.54,
      },
      {
        shelter_id: 'zs_ba9e4c3236', name: '石岐第一城小学', address: '石岐街道', community: '凤鸣社区',
        capacity: 1400, area_sqm: 3000, phone: null, capacity_level: 'mid', lon: 113.37, lat: 22.53,
      },
      {
        shelter_id: 'GF_PERM_01', name: '杨仙逸小学片区·拟建永久所01', address: '杨仙逸片区', community: '杨仙逸社区',
        capacity: 5000, area_sqm: null, phone: null, capacity_level: 'high', lon: 113.381, lat: 22.541,
      },
      {
        shelter_id: 'GF_TEMP_02', name: '莲塘片区·拟建临时点02', address: '莲塘片区', community: '莲塘社区',
        capacity: 1800, area_sqm: null, phone: null, capacity_level: 'mid', lon: 113.385, lat: 22.545,
      },
    ]
    const mixedRows = [
      { shelter_id: 'zs_7c10257791', load_persons: 2100, utilization: 0.77 },
      { shelter_id: 'zs_ba9e4c3236', load_persons: 1400, utilization: 1.0 },
      { shelter_id: 'GF_PERM_01', load_persons: 5000, utilization: 1.0 },
      { shelter_id: 'GF_TEMP_02', load_persons: 1800, utilization: 1.0 },
    ]
    useWorkspace.setState({
      messages: [
        { id: 't-gf-base-ev', role: 'assistant', text: '', createdAt: '2026-12-06T00:00:00Z', turn: gfBaseStressTurn },
      ],
    })
    render(
      <QueryClientProvider client={evQc}>
        <EvidenceDrawer
          onClose={() => {}}
          sessionId="session-test"
          resultId="res-gf-base-ev"
          region={regionMetadata}
          shelters={mixedShelters}
          resultRows={mixedRows}
        />
      </QueryClientProvider>,
    )
    fireEvent.click(await screen.findByRole('tab', { name: /场所负荷/ }))
    await waitFor(() => {
      const summary = document.querySelector('.ev-loads-summary')
      expect(summary?.textContent).toContain('拟建 2 处（永久 1 · 临时 1）')
      expect(summary?.textContent).toContain('现状 2 处')
      expect(summary?.textContent).not.toContain('现状 4 处')
    })
    expect(screen.getByText('杨仙逸小学片区·拟建永久所01')).toBeInTheDocument()
    expect(screen.getByText('莲塘片区·拟建临时点02')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('GF_PERM_01')
    expect(document.body.textContent).not.toContain('GF_TEMP_02')
  })
})
