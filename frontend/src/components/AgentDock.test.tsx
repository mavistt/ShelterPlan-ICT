import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AgentDock } from './AgentDock'
import { buildExecutiveSummary, humanizeText } from './AgentCopilot'
import { matchSheltersInText, resolveNaturalLanguageCommand } from '../utils/nlIntent'
import { api } from '../api/client'
import { useWorkspace } from '../state/workspace'
import type { RegionMetadata, ShelterRecord, TurnEnvelope } from '../api/types'

const region: RegionMetadata = {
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

const shelters: ShelterRecord[] = [
  {
    shelter_id: 'zs_a0d74bfdf1',
    name: '孙中山纪念堂前广场',
    address: '孙文中路',
    community: '石岐街道',
    capacity: 4800,
    area_sqm: 19997,
    phone: null,
    capacity_level: 'high',
    lon: 113.3834,
    lat: 22.5236,
  },
  {
    shelter_id: 'zs_7c10257791',
    name: '中山市实验小学',
    address: '永盛街32号',
    community: '市教体局',
    capacity: 8000,
    area_sqm: 37000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3858,
    lat: 22.547,
  },
  {
    shelter_id: 'zs_5418f17c8e',
    name: '石岐实验小学',
    address: '石岐街道',
    community: '石岐街道',
    capacity: 90,
    area_sqm: 900,
    phone: null,
    capacity_level: 'low',
    lon: 113.381,
    lat: 22.526,
  },
  {
    shelter_id: 'zs_9886d2ef6a',
    name: '中山市华侨中学初中部',
    address: '大沙南路13号',
    community: '市教体局',
    capacity: 100,
    area_sqm: 9000,
    phone: null,
    capacity_level: 'low',
    lon: 113.3879,
    lat: 22.5296,
  },
  {
    shelter_id: 'zs_16e73eb7d2',
    name: '石岐街道烟墩社区应急避难场所',
    address: '烟墩社区',
    community: '烟墩社区',
    capacity: 10,
    area_sqm: 300,
    phone: null,
    capacity_level: 'low',
    lon: 113.385,
    lat: 22.522,
  },
  {
    shelter_id: 'zs_ba9e4c3236',
    name: '中山市华侨中学高中部',
    address: '大沙南路',
    community: '市教体局',
    capacity: 7600,
    area_sqm: 31000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3885,
    lat: 22.5365,
  },
  {
    shelter_id: 'zs_c8867d526a',
    name: '中山市石岐中学',
    address: '石岐街道',
    community: '市教体局',
    capacity: 300,
    area_sqm: 3200,
    phone: null,
    capacity_level: 'medium',
    lon: 113.392,
    lat: 22.526,
  },
]

const shelterById = new Map(shelters.map((s) => [s.shelter_id, s]))

describe('AgentCopilot summary, silent NL commands & AgentDock floating chat', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useWorkspace.setState({
      messages: [],
      activeTurnId: null,
      activeStatus: null,
      activeResultId: null,
      agentOpen: false,
      page: 'plan',
      planTab: 'assess',
      resultsStage: 'auto',
      historyStack: [],
      sessionId: null,
      walkMin: 15,
      demandRatio: 0.2,
      budgetId: 'mid',
      stressedShelterIds: [],
      recoveryPlan: null,
      selectedShelterId: null,
      flyToTarget: null,
      mapCamera: null,
    })
  })

  it('humanizes raw shelter IDs, multi-tier RECOVERY_T1/T2 prefixes, and Python bottleneck dicts', () => {
    const raw = "【诊断证据】选中 RECOVERY_zs_9886d2ef6a_T2、RECOVERY_zs_16e73eb7d2_T1；按原因分组 {'NO_LEGAL_CONNECTION': 5293, 'CAPACITY_COMPETITION_OR_INSUFFICIENCY': 1497}。"
    const clean = humanizeText(raw, shelterById)
    expect(clean).toContain('「中山市华侨中学初中部 · Ⅱ档」')
    expect(clean).toContain('「石岐街道烟墩社区应急避难场所 · Ⅰ档」')
    expect(clean).toContain('步行距离盲区 5,293 个')
    expect(clean).toContain('场所容量不足 1,497 个')
    expect(clean).not.toMatch(/zs_[a-f0-9]+|RECOVERY_|_T[12]|NO_LEGAL_CONNECTION/)
  })

  it('extracts substantive headline and bullets for explain_result instead of bare lead-in', () => {
    const turn: TurnEnvelope = {
      turn_id: 't-exp-1',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'explain_result',
      result_id: 'r-exp-1',
      metrics: { served_demand: 7157.97, total_demand: 120343.36, coverage_ratio: 0.0595, weighted_walk_time_min: 7.57 },
      message: [
        '【结论】对上一条结果的解释如下（全部来自该结果的投影，不含推断）。',
        '【指标来源】served_demand=7,157.97、total_demand=120,343.36、weighted_walk_time_min=7.57 均由 Module B 的分配求解与业务 Verifier 计算，C 只做投影，不做二次计算。',
        '【灾后恢复解释】灾前基线已服务 11,957.97 人；受灾停用后降至 7,157.97 人（服务损失 4,800.00 人）；恢复优化后提升至 8,057.97 人（恢复新增服务 900.00 人，恢复比例 18.7%）。',
        '【恢复方案明细】选中项目：RECOVERY_zs_9886d2ef6a。实际成本 6.00 / 预算 6.00。',
        '【关键指标】已服务 7,157.97 人 / 总需求 120,343.36 人，覆盖率 5.9%；加权步行时间 7.57 分钟。',
        '【求解与验证】求解状态 OPTIMAL，且最优性已证明。 verification_status=PASS_DEMO。',
        '【数据声明】DEMO_ONLY — 基于演示数据，未经真实现场核验，仅供演示与算法评估。',
      ].join('\n'),
    }

    const summary = buildExecutiveSummary(turn, turn.message ?? '', shelterById)
    expect(summary.headline).toContain('灾前基线已服务 11,958 人')
    expect(summary.headline).not.toContain('11,957.97')
    expect(summary.headline).not.toContain('对上一条结果的解释如下')
    expect(summary.bullets.length).toBeGreaterThanOrEqual(2)
    expect(summary.bullets.join('\n')).toContain('「中山市华侨中学初中部」')
    expect(summary.bullets.join('\n')).toContain('实际成本 6 / 预算 6')
    expect(summary.selectedShelters.map((s) => s.shelter_id)).toContain('zs_9886d2ef6a')
  })

  it('fuzzy-matches colloquial single & multi-shelter names and resolves all 3 NL workflows while preserving explain passthrough', () => {
    expect(matchSheltersInText('孙中山纪念堂受损了，给个解决方案', shelters)[0]?.shelter_id).toBe('zs_a0d74bfdf1')
    expect(matchSheltersInText('实验小学坏了，预算充足给个恢复方案', shelters)[0]?.shelter_id).toBe('zs_7c10257791')
    expect(matchSheltersInText('石岐实验小学停用了怎么办', shelters)[0]?.shelter_id).toBe('zs_5418f17c8e')
    expect(
      matchSheltersInText('纪念堂、华侨高中、石岐中学同时停用怎么办', shelters).map((s) => s.shelter_id),
    ).toEqual(['zs_a0d74bfdf1', 'zs_ba9e4c3236', 'zs_c8867d526a'])

    const baseCtx = {
      town: '石岐街道',
      shelters,
      resultRows: [
        { shelter_id: 'zs_a0d74bfdf1', load_persons: 4800, utilization: 1 },
        { shelter_id: 'zs_7c10257791', load_persons: 2732, utilization: 0.34 },
        { shelter_id: 'zs_c8867d526a', load_persons: 300, utilization: 1 },
        { shelter_id: 'zs_9886d2ef6a', load_persons: 100, utilization: 1 },
        { shelter_id: 'zs_16e73eb7d2', load_persons: 10, utilization: 1 },
      ],
      walkMin: 15,
      demandRatio: 0.2,
      budgetId: 'high' as const,
      selectedShelterId: null,
      stressedShelterIds: [],
    }

    const rec = resolveNaturalLanguageCommand({ ...baseCtx, text: '实验小学坏了，预算充足给个恢复方案' })
    expect(rec.kind).toBe('recover')
    if (rec.kind === 'recover') {
      expect(rec.damagedIds).toEqual(['zs_7c10257791'])
      expect(rec.budget).toBe(12)
      expect(rec.budgetId).toBe('high')
      expect(rec.candidates.length).toBeGreaterThanOrEqual(4)
      expect(rec.displayText).toBe('实验小学坏了，预算充足给个恢复方案')
    }

    const compound2 = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '孙中山纪念堂和实验小学都受损了，预算充裕给个解决方案',
    })
    expect(compound2.kind).toBe('recover')
    if (compound2.kind === 'recover') {
      expect(compound2.damagedIds).toEqual(['zs_a0d74bfdf1', 'zs_7c10257791'])
      expect(compound2.budget).toBe(16)
      expect(compound2.budgetId).toBe('max')
      expect(compound2.prompt).toContain('停用场所 zs_a0d74bfdf1、zs_7c10257791')
      expect(compound2.candidates.some((c) => c.tier === 1)).toBe(true)
      expect(compound2.candidates.some((c) => c.tier === 2)).toBe(true)
    }

    const top3 = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '如果负载最高的三处同时停用怎么恢复',
    })
    expect(top3.kind).toBe('recover')
    if (top3.kind === 'recover') {
      expect(top3.damagedIds).toEqual(['zs_a0d74bfdf1', 'zs_7c10257791', 'zs_c8867d526a'])
    }

    const dmg = resolveNaturalLanguageCommand({ ...baseCtx, text: '把孙中山纪念堂和华侨高中同时停用看看影响' })
    expect(dmg.kind).toBe('damage')
    if (dmg.kind === 'damage') {
      expect(dmg.damagedIds).toEqual(['zs_a0d74bfdf1', 'zs_ba9e4c3236'])
      expect(dmg.prompt).toContain('压力测试：停用场所 zs_a0d74bfdf1、zs_ba9e4c3236')
    }

    const assess = resolveNaturalLanguageCommand({ ...baseCtx, text: '看看20分钟步行、25%需求能覆盖多少人' })
    expect(assess.kind).toBe('assess')
    if (assess.kind === 'assess') {
      expect(assess.walkMin).toBe(20)
      expect(assess.demandRatio).toBe(0.25)
    }

    const explain = resolveNaturalLanguageCommand({ ...baseCtx, text: '解释一下刚才的结果' })
    expect(explain.kind).toBe('passthrough')
  })

  it('toggles via Cmd/Ctrl+K, executes silent NL recovery with displayText, and opens results briefing', () => {
    const onRun = vi.fn().mockResolvedValue(null)
    render(
      <AgentDock
        region={region}
        shelters={shelters}
        ready
        submitting={false}
        localError={null}
        onRun={onRun}
      />,
    )

    // Signature AI Command Capsule with ⌘K badge
    const launcher = screen.getByRole('button', { name: '打开 ShelterPlan 智能体' })
    expect(launcher).toHaveTextContent('ShelterPlan 智能体')
    expect(launcher).toHaveTextContent('⌘K')

    // Ctrl+K opens dock
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    expect(screen.getByRole('dialog', { name: 'ShelterPlan 智能体' })).toBeInTheDocument()

    // Type natural recovery request
    const textarea = screen.getByLabelText('向 ShelterPlan 智能体提问')
    fireEvent.change(textarea, { target: { value: '孙中山纪念堂受损了，给个解决方案' } })
    fireEvent.click(screen.getByRole('button', { name: '发送问题' }))

    expect(useWorkspace.getState().planTab).toBe('recover')
    expect(useWorkspace.getState().stressedShelterIds).toEqual(['zs_a0d74bfdf1'])
    expect(useWorkspace.getState().recoveryPlan?.damagedIds).toEqual(['zs_a0d74bfdf1'])
    expect(onRun).toHaveBeenCalledWith(
      expect.stringContaining('停用场所 zs_a0d74bfdf1'),
      expect.objectContaining({ displayText: '孙中山纪念堂受损了，给个解决方案' }),
    )

    // Ctrl+K closes dock cleanly
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    expect(screen.queryByRole('dialog', { name: 'ShelterPlan 智能体' })).not.toBeInTheDocument()
  })

  it('opens from collapsed pill, renders explain_result cleanly, expands tool steps, flies to shelter, and opens results', () => {
    const onRun = vi.fn().mockResolvedValue(null)
    const recoveryTurn: TurnEnvelope = {
      turn_id: 't-rec-1',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'disaster_recovery',
      result_id: 'r-rec-1',
      timings: { run_ms: 8200 },
      composite: {
        status: 'COMPLETED',
        comparison: {
          baseline: { served_demand: 11958 },
          damaged: { served_demand: 7158 },
          recovered: { optimized_served_demand: 8058, total_cost_units: 6 },
          damage_service_loss: 4800,
          recovery_service_gain: 900,
          budget_units: 16,
          selected_option_ids: ['RECOVERY_zs_9886d2ef6a_T2', 'RECOVERY_zs_16e73eb7d2_T1'],
        },
      },
      message: [
        '【复合任务】灾后恢复流程已执行。',
        '【恢复方案】选中项目 RECOVERY_zs_9886d2ef6a_T2、RECOVERY_zs_16e73eb7d2_T1；实际成本 8.00 / 预算 16.00。',
      ].join('\n'),
    }
    const explainTurn: TurnEnvelope = {
      turn_id: 't-exp-2',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'explain_result',
      result_id: 'r-exp-2',
      timings: { run_ms: 1420 },
      metrics: { served_demand: 7158, total_demand: 120343, coverage_ratio: 0.0595, weighted_walk_time_min: 7.57 },
      message: [
        '【结论】对上一条结果的解释如下（全部来自该结果的投影，不含推断）。',
        '【灾后恢复解释】灾前基线已服务 11,957.97 人；受灾停用后降至 7,157.97 人（服务损失 4,800.00 人）；恢复优化后提升至 8,057.97 人（恢复新增服务 900.00 人，恢复比例 18.7%）。',
        '【恢复方案明细】选中项目：RECOVERY_zs_9886d2ef6a_T2、RECOVERY_zs_16e73eb7d2_T1。实际成本 8.00 / 预算 16.00。',
        '【求解与验证】求解状态 OPTIMAL，且最优性已证明。 verification_status=PASS_DEMO。',
      ].join('\n'),
    }

    useWorkspace.setState({
      agentOpen: false,
      messages: [
        { id: 'u0', role: 'user', text: '孙中山纪念堂受损了，给个解决方案', createdAt: '2026-12-05T02:00:00Z' },
        { id: 't-rec-1', role: 'assistant', text: '', createdAt: '2026-12-05T02:00:01Z', turn: recoveryTurn },
        { id: 'u1', role: 'user', text: '解释一下刚才的结果', createdAt: '2026-12-05T02:00:02Z' },
        { id: 't-exp-2', role: 'assistant', text: '', createdAt: '2026-12-05T02:00:03Z', turn: explainTurn },
      ],
    })

    render(
      <AgentDock
        region={region}
        shelters={shelters}
        ready
        submitting={false}
        localError={null}
        onRun={onRun}
      />,
    )

    const launcher = screen.getByRole('button', { name: '打开 ShelterPlan 智能体' })
    expect(launcher).toHaveClass('has-unread')
    fireEvent.click(launcher)

    const dialog = screen.getByRole('dialog', { name: 'ShelterPlan 智能体' })
    expect(dialog).toBeInTheDocument()
    expect(dialog.textContent).toContain('孙中山纪念堂受损了，给个解决方案')
    expect(dialog.textContent).toContain('中山市华侨中学初中部')
    expect(dialog.textContent).not.toMatch(/zs_[a-f0-9]+|NO_LEGAL_CONNECTION|\*\*/)

    // Tool-step chip shows real timing and expands details
    const toolChip = screen.getByRole('button', { name: /调用 结果解释 · 1\.4s/ })
    expect(toolChip).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toolChip)
    expect(toolChip).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('约束核验通过')).toBeInTheDocument()

    // Both compact expanded shelter pills appear with Ⅱ档 / Ⅰ档 tier badges and zero raw _T1/_T2 leakage
    expect(dialog.textContent).not.toMatch(/_T[12]/)
    expect(screen.getAllByRole('button', { name: '定位到 中山市华侨中学初中部 Ⅱ档' })[0]).toHaveTextContent('华侨初中Ⅱ档')
    expect(screen.getAllByRole('button', { name: '定位到 石岐街道烟墩社区应急避难场所 Ⅰ档' })[0]).toHaveTextContent('烟墩社区Ⅰ档')

    // 「显示在地图」 flies to midpoint of the two expanded shelters
    const mapBtns = screen.getAllByRole('button', { name: '显示在地图' })
    fireEvent.click(mapBtns[mapBtns.length - 1])
    expect(useWorkspace.getState().selectedShelterId).toBe('zs_9886d2ef6a')
    expect(useWorkspace.getState().flyToTarget?.lon).toBeCloseTo(113.38645, 4)

    // Clicking the compact 「华侨初中」 pill flies directly to its exact coordinates
    fireEvent.click(screen.getAllByRole('button', { name: '定位到 中山市华侨中学初中部 Ⅱ档' })[0])
    expect(useWorkspace.getState().flyToTarget?.lon).toBeCloseTo(113.3879, 4)

    // 「查看效果简报」 navigates straight to ResultsPage
    const resultBtns = screen.getAllByRole('button', { name: /查看效果简报/ })
    fireEvent.click(resultBtns[resultBtns.length - 1])
    expect(useWorkspace.getState().page).toBe('results')

    // Minimize collapses back to pill
    fireEvent.click(screen.getByRole('button', { name: '最小化助手' }))
    expect(screen.queryByRole('dialog', { name: 'ShelterPlan 智能体' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开 ShelterPlan 智能体' })).toBeInTheDocument()
  })

  it('enriches assess and stress_test summaries with real demand, gap, capacity, and verification details', () => {
    const assessTurn: TurnEnvelope = {
      turn_id: 't-assess-1',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'assess',
      result_id: 'r-assess-1',
      metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.0994, weighted_walk_time_min: 8.55 },
      message: [
        '【结论】现状评估完成。',
        '【关键指标】已服务 11,958.00 人 / 总需求 120,343.00 人，覆盖率 9.9%；加权步行时间 8.55 分钟。',
        '【参数】需求比例 20%；步行阈值 15.0 分钟；预算 未设置；停用场所 0 个',
        '【求解与验证】求解状态 OPTIMAL，且最优性已证明。 verification_status=PASS_DEMO。',
      ].join('\n'),
    }
    const assessSummary = buildExecutiveSummary(assessTurn, assessTurn.message ?? '', shelterById)
    expect(assessSummary.headline).toContain('11,958 人')
    expect(assessSummary.bullets.join('\n')).toContain('120,343 人')
    expect(assessSummary.bullets.join('\n')).toContain('108,385 人')
    expect(assessSummary.bullets.join('\n')).toContain('需求比例 20% · 步行阈值 15 分钟')
    expect(assessSummary.bullets.join('\n')).toContain('整体负荷率')

    const stressTurn: TurnEnvelope = {
      turn_id: 't-stress-1',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'stress_test',
      result_id: 'r-stress-1',
      metrics: { served_demand: 7158, total_demand: 120343, coverage_ratio: 0.0595, weighted_walk_time_min: 7.57 },
      message: [
        '【结论】停用 1 个场所的压力测试完成。',
        '【停用场所】zs_7c10257791',
        '【固定方案】已服务 6,800.00 人。',
        '【自适应重规划】已服务 7,158.00 人。',
        '【参数】需求比例 20%；步行阈值 15.0 分钟；预算 未设置；停用场所 1 个',
        '【求解与验证】求解状态 OPTIMAL，且最优性已证明。 verification_status=PASS_DEMO。',
      ].join('\n'),
    }
    const stressSummary = buildExecutiveSummary(stressTurn, stressTurn.message ?? '', shelterById)
    expect(stressSummary.headline).toContain('中山市实验小学')
    expect(stressSummary.bullets.join('\n')).toContain('挽回 +358 人')
    expect(stressSummary.bullets.join('\n')).toContain('8,000 人')
  })

  it('context-routes 「当前情况如何缓解」 across cold baseline, active stress, and post-recovery states without hijacking bypass phrases', () => {
    const baseCtx = {
      town: '石岐街道',
      shelters,
      resultRows: [
        { shelter_id: 'zs_a0d74bfdf1', load_persons: 4800, utilization: 1 },
        { shelter_id: 'zs_7c10257791', load_persons: 2732, utilization: 0.34 },
        { shelter_id: 'zs_c8867d526a', load_persons: 300, utilization: 1 },
        { shelter_id: 'zs_9886d2ef6a', load_persons: 100, utilization: 1 },
        { shelter_id: 'zs_16e73eb7d2', load_persons: 10, utilization: 1 },
      ],
      walkMin: 15,
      demandRatio: 0.2,
      budgetId: 'high' as const,
      selectedShelterId: null,
      stressedShelterIds: [] as string[],
    }

    // (1) Cold start / undamaged baseline -> diagnose_relief with 10 multi-tier options & preserveSession: false
    const cold = resolveNaturalLanguageCommand({ ...baseCtx, text: '当前情况如何缓解', lastSpatialTask: null })
    expect(cold.kind).toBe('diagnose_relief')
    if (cold.kind === 'diagnose_relief') {
      expect(cold.disabledIds).toEqual([])
      expect(cold.preserveSession).toBe(false)
      expect(cold.candidates.length).toBeGreaterThanOrEqual(8)
      expect(cold.prompt).toContain('瓶颈原因并给出扩容干预方案')
      expect(cold.displayText).toBe('当前情况如何缓解')
    }

    // (2) Active unrecovered stress_test -> recover on damaged shelter
    const stressed = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '当前情况如何缓解',
      stressedShelterIds: ['zs_a0d74bfdf1'],
      lastSpatialTask: 'stress_test',
      lastDamagedIds: ['zs_a0d74bfdf1'],
    })
    expect(stressed.kind).toBe('recover')
    if (stressed.kind === 'recover') {
      expect(stressed.damagedIds).toEqual(['zs_a0d74bfdf1'])
      expect(stressed.displayText).toBe('当前情况如何缓解')
    }

    // (3a) Post-recovery follow-up on same params -> diagnose_relief with preserveSession: true
    const postRec = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '当前情况如何缓解',
      stressedShelterIds: ['zs_a0d74bfdf1'],
      lastSpatialTask: 'disaster_recovery',
      lastDamagedIds: ['zs_a0d74bfdf1'],
      lastRecoveryBudget: 12,
    })
    expect(postRec.kind).toBe('diagnose_relief')
    if (postRec.kind === 'diagnose_relief') {
      expect(postRec.preserveSession).toBe(true)
      expect(postRec.disabledIds).toEqual(['zs_a0d74bfdf1'])
      expect(postRec.budget).toBe(12)
      expect(postRec.prompt).toContain('停用场所 zs_a0d74bfdf1')
    }

    // (3b) Post-recovery escalation ("还能怎么进一步缓解") when budget < 16 -> recover upgraded to max (16)
    const escalate = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '还能怎么进一步缓解',
      stressedShelterIds: ['zs_a0d74bfdf1'],
      lastSpatialTask: 'disaster_recovery',
      lastDamagedIds: ['zs_a0d74bfdf1'],
      lastRecoveryBudget: 12,
    })
    expect(escalate.kind).toBe('recover')
    if (escalate.kind === 'recover') {
      expect(escalate.budget).toBe(16)
      expect(escalate.budgetId).toBe('max')
    }

    // Never hijack bypass/ambiguous utterances
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '别问参数了，你随便定个预算直接跑优化。' }).kind).toBe('passthrough')
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '你看着办吧。' }).kind).toBe('passthrough')
  })

  it('synthesizes combined bottleneck breakdown and multi-tier relief plan for diagnose_intervene and surfaces relief chip after assess', () => {
    const diagTurn: TurnEnvelope = {
      turn_id: 't-diag-relief-1',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'diagnose_intervene',
      result_id: 'r-diag-1',
      metrics: {
        served_demand: 11958,
        optimized_served_demand: 14498,
        total_demand: 120343,
        coverage_ratio: 0.0994,
        optimized_coverage_ratio: 0.1205,
        weighted_walk_time_min: 8.55,
      },
      greedy_comparison: {
        status: 'available',
        greedy_served_demand: 14308,
        served_demand_gap: 190,
      },
      message: [
        '【结论】瓶颈诊断完成。',
        "【未服务节点】6,790 个；按原因分组 {'NO_LEGAL_CONNECTION': 5293, 'CAPACITY_COMPETITION_OR_INSUFFICIENCY': 1497}。",
        '【未服务人数（按原因）】NO_LEGAL_CONNECTION: 91,000.00 人；CAPACITY_COMPETITION_OR_INSUFFICIENCY: 17,385.00 人',
        '【干预优化】选中措施：RECOVERY_zs_9886d2ef6a_T2、RECOVERY_zs_16e73eb7d2_T1。总成本 8.00 / 预算 12.00。',
        '【覆盖变化】优化前基线已服务 11,958.00 人；优化后 14,498.00 人；变化 2,540.00 人。',
        '【Greedy对照】Greedy 已服务 14,308.00 人；MIP 差值 190.00 人。',
      ].join('\n'),
    }

    const summary = buildExecutiveSummary(diagTurn, diagTurn.message ?? '', shelterById)
    expect(summary.headline).toContain('108,385 人')
    expect(summary.headline).toContain('+2,540 人')
    expect(summary.headline).toContain('14,498 人')
    expect(summary.bullets.join('\n')).toContain('「中山市华侨中学初中部 · Ⅱ档」')
    expect(summary.bullets.join('\n')).toContain('「石岐街道烟墩社区应急避难场所 · Ⅰ档」')
    expect(summary.bullets.join('\n')).toContain('+190 人')
    expect(summary.bullets.join('\n')).toContain('容量满载缺口')
    expect(summary.bullets.join('\n')).toContain('步行距离盲区')
    expect(summary.bottleneck?.noConnPersons).toBe(91000)

    // Render AgentDock after an assess turn and verify featured 「当前情况如何缓解」 follow-up chip triggers diagnose_relief
    const onRun = vi.fn().mockResolvedValue(null)
    useWorkspace.setState({
      agentOpen: true,
      messages: [
        { id: 'u-a', role: 'user', text: '评估现状', createdAt: '2026-12-05T02:00:00Z' },
        {
          id: 't-a',
          role: 'assistant',
          text: '',
          createdAt: '2026-12-05T02:00:01Z',
          turn: {
            turn_id: 't-a',
            session_id: 's-1',
            status: 'SUCCEEDED',
            task_type: 'assess',
            result_id: 'r-a',
            metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.0994 },
            message: '【结论】现状评估完成。',
          },
        },
      ],
    })
    render(
      <AgentDock
        region={region}
        shelters={shelters}
        ready
        submitting={false}
        localError={null}
        onRun={onRun}
      />,
    )
    const reliefChip = screen.getByRole('button', { name: '当前情况如何缓解' })
    fireEvent.click(reliefChip)
    expect(onRun).toHaveBeenCalledWith(
      expect.stringContaining('瓶颈原因并给出扩容干预方案'),
      expect.objectContaining({ displayText: '当前情况如何缓解' }),
    )
  })

  it('resolves greenfield NL requests cleanly, renders greenfield summary/KPIs/virtual chips, and shows semantic tool-call trace', () => {
    const baseCtx = {
      town: '石岐街道',
      shelters,
      resultRows: [],
      walkMin: 15,
      demandRatio: 0.2,
      budgetId: 'high' as const,
      selectedShelterId: null,
      stressedShelterIds: [] as string[],
    }

    const hybrid = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '一键规划临时和永久避难所，让覆盖率尽可能全覆盖但别浪费资源',
    })
    expect(hybrid.kind).toBe('greenfield')
    if (hybrid.kind === 'greenfield') {
      expect(hybrid.targetCoverage).toBe(0.9)
      expect(hybrid.facilityMode).toBe('hybrid')
      expect(hybrid.demandRatio).toBe(0.2)
      expect(hybrid.prompt).toContain('新建避难所选址规划')
    }

    const temp85 = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '10分钟步行达到85%覆盖率需要新建几处临时避难所',
    })
    expect(temp85.kind).toBe('greenfield')
    if (temp85.kind === 'greenfield') {
      expect(temp85.targetCoverage).toBe(0.85)
      expect(temp85.facilityMode).toBe('temporary')
      expect(temp85.walkMin).toBe(10)
      expect(temp85.demandRatio).toBe(0.2)
    }

    const perm95 = resolveNaturalLanguageCommand({
      ...baseCtx,
      text: '新建永久避难所把20分钟覆盖率提到95%',
    })
    expect(perm95.kind).toBe('greenfield')
    if (perm95.kind === 'greenfield') {
      expect(perm95.targetCoverage).toBe(0.95)
      expect(perm95.facilityMode).toBe('permanent')
      expect(perm95.walkMin).toBe(20)
    }

    // Complex budget/site caps pass through to backend semantic tool-caller
    expect(
      resolveNaturalLanguageCommand({ ...baseCtx, text: '新建临时避难所最多建6处预算不超过15' }).kind,
    ).toBe('passthrough')

    // Render greenfield_plan turn with semantic_parse trace + virtual shelter jump chips
    const gfTurn: TurnEnvelope = {
      turn_id: 't-gf-1',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
      result_id: 'r-gf-1',
      timings: { run_ms: 920 },
      semantic_parse: {
        mode: 'llm_tool_call',
        tool_name: 'plan_new_shelters',
        arguments: { target_coverage_ratio: 0.9, facility_mode: 'hybrid', max_walk_time_min: 15 },
        summary_zh: '选址新建规划 · 目标覆盖 90% · 建制 智能混合 · 步行 15 分钟 · 需求比例 0.2',
      },
      greenfield: {
        facility_mode: 'hybrid',
        target_coverage_ratio: 0.9,
        achieved_target: true,
        max_reachable_coverage_ratio: 0.986,
        baseline_served_demand: 11958,
        final_served_demand: 108790,
        added_served_demand: 96832,
        total_demand: 120343,
        baseline_coverage_ratio: 0.0994,
        final_coverage_ratio: 0.904,
        weighted_walk_time_min: 7.4,
        walk_catchment_m: 726,
        existing_active_count: 25,
        existing_served_demand: 11958,
        existing_total_capacity: 24675,
        total_new_sites: 26,
        permanent_count: 14,
        temporary_count: 12,
        permanent_unit_capacity: 5000,
        temporary_unit_capacity: 1800,
        permanent_unit_cost: 5,
        temporary_unit_cost: 2,
        new_total_capacity: 91600,
        new_served_demand: 82440,
        new_capacity_utilization: 0.9,
        total_cost_units: 94,
        all_permanent_cost_units: 130,
        cost_saved_units: 36,
        cost_saved_ratio: 0.277,
        proposed_sites: [
          {
            site_id: 'virt_perm_01',
            name: '烟墩社区·拟建永久所01',
            facility_type: 'permanent',
            lon: 113.3812,
            lat: 22.5215,
            capacity_persons: 5000,
            served_persons: 4920,
            utilization: 0.984,
            cost_units: 5,
            covered_nodes: 320,
            catchment_radius_m: 726,
            nearest_community: '烟墩社区',
          },
          {
            site_id: 'virt_temp_02',
            name: '莲峰社区·拟建临时所02',
            facility_type: 'temporary',
            lon: 113.3914,
            lat: 22.5321,
            capacity_persons: 1800,
            served_persons: 1650,
            utilization: 0.917,
            cost_units: 2,
            covered_nodes: 110,
            catchment_radius_m: 726,
            nearest_community: '莲峰社区',
          },
        ],
        pareto_curve: [],
      },
      message: '【选址规划】已完成临时/永久混合选址。',
    }

    const onRun = vi.fn().mockResolvedValue(null)
    useWorkspace.setState({
      agentOpen: true,
      messages: [
        { id: 'u-gf', role: 'user', text: '一键规划临时和永久避难所，让覆盖率达到90%且不浪费资源', createdAt: '2026-12-05T03:00:00Z' },
        { id: 't-gf-1', role: 'assistant', text: '', createdAt: '2026-12-05T03:00:01Z', turn: gfTurn },
      ],
    })
    render(
      <AgentDock
        region={region}
        shelters={shelters}
        ready
        submitting={false}
        localError={null}
        onRun={onRun}
      />,
    )

    // Summary & KPI strip & virtual shelter chips
    const dialog = screen.getByRole('dialog', { name: 'ShelterPlan 智能体' })
    expect(dialog.textContent).toContain('90.4%')
    expect(dialog.textContent).toContain('26 处')
    expect(dialog.textContent).toContain('省 28%')
    expect(dialog.textContent).toContain('查看选址简报')

    // Expanding tool-step drawer exposes semantic tool-call decomposition trace with humanized demand ratio
    const toolChip = screen.getByRole('button', { name: /调用 新建选址规划 · 920ms/ })
    fireEvent.click(toolChip)
    expect(screen.getByText('语义拆解 → 工具调用')).toBeInTheDocument()
    expect(screen.getByText('plan_new_shelters')).toBeInTheDocument()
    expect(screen.getByText('模型原生工具调用')).toBeInTheDocument()
    expect(dialog.textContent).toContain('需求比例 20%')
    expect(dialog.textContent).not.toContain('需求比例 0.2')

    // Clicking virtual permanent shelter chip flies directly to its coordinates & site_id
    fireEvent.click(screen.getByRole('button', { name: '定位到 烟墩社区·拟建永久所01' }))
    expect(useWorkspace.getState().selectedShelterId).toBe('virt_perm_01')
    expect(useWorkspace.getState().flyToTarget?.lon).toBeCloseTo(113.3812, 4)

    // Clicking 「查看选址简报」 switches to ResultsPage
    fireEvent.click(screen.getByRole('button', { name: /查看选址简报/ }))
    expect(useWorkspace.getState().page).toBe('results')

    // Follow-up explain_result after greenfield_plan prioritizes 选址新建解释 as headline and strips noisy empty params
    const explainGfTurn: TurnEnvelope = {
      turn_id: 't-gf-exp',
      session_id: 's1',
      status: 'SUCCEEDED',
      task_type: 'explain_result',
      intent: 'explain_result',
      message: [
        '【关键指标】已服务 11,958 人 / 总需求 120,343 人，覆盖率 9.9%；加权步行时间 8.5 分钟。',
        '【选址新建解释】目标覆盖率 90.0%，规划后覆盖率由 9.9% 提升至 93.4%；共拟建 47 处（永久 6、临时 41），总成本 112.0 单位，较全永久方案节省 58.0 单位。',
        '【参数】需求比例 20%；步行阈值 15 分钟；预算 未设置。停用场所 0 个',
      ].join('\n'),
    }
    const expSummary = buildExecutiveSummary(explainGfTurn, explainGfTurn.message!, new Map(shelters.map((s) => [s.shelter_id, s])))
    expect(expSummary.headline).toContain('93.4%')
    expect(expSummary.headline).toContain('112 单位')
    expect(expSummary.headline).not.toContain('已服务 11,958 人')
    expect(expSummary.bullets.join('\n')).not.toContain('预算 未设置')
    expect(expSummary.bullets.join('\n')).not.toContain('停用场所 0 个')
  })

  it('uses canonical ShelterPlan architectural reticle emblem with zero spinning orb across launcher, header, and empty state', () => {
    const onRun = vi.fn().mockResolvedValue(null)
    useWorkspace.setState({ agentOpen: false, messages: [] })
    const { container } = render(
      <AgentDock
        region={region}
        shelters={shelters}
        ready
        submitting={false}
        localError={null}
        onRun={onRun}
      />,
    )

    // Collapsed launcher renders 30x30 canonical reticle mark and zero legacy spinning orb
    const collapsedMarks = container.querySelectorAll('svg[data-brand-mark="shelterplan-reticle"]')
    expect(collapsedMarks).toHaveLength(1)
    expect(collapsedMarks[0].getAttribute('width')).toBe('30')
    expect(container.querySelector('.ad-orb-aura')).toBeNull()

    // Open dock -> renders 26x26 header mark + 38x38 empty-state mark, zero legacy spinning orb
    fireEvent.click(screen.getByRole('button', { name: '打开 ShelterPlan 智能体' }))
    const openMarks = container.querySelectorAll('svg[data-brand-mark="shelterplan-reticle"]')
    expect(openMarks).toHaveLength(2)
    expect(Array.from(openMarks).map((el) => el.getAttribute('width'))).toEqual(['26', '38'])
    expect(container.querySelector('.ad-orb-aura')).toBeNull()
  })

  it('handles natural-language step undo, targeted stage withdraw, reset all, and stage-locked 查看效果 routing', () => {
    const baseCtx = {
      town: '石岐街道',
      shelters,
      resultRows: [],
      walkMin: 15,
      demandRatio: 0.2,
      budgetId: 'high' as const,
      selectedShelterId: null,
      stressedShelterIds: [] as string[],
    }

    // 1. NL intent parsing for undo, targeted stage rollback, and full reset
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '回退上一步' }).kind).toBe('undo_step')
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '撤销上一步' }).kind).toBe('undo_step')
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '返回上一步' }).kind).toBe('undo_step')
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '回退' }).kind).toBe('undo_step')

    const rbGf = resolveNaturalLanguageCommand({ ...baseCtx, text: '撤回选址规划' })
    expect(rbGf).toMatchObject({ kind: 'rollback_stage', stage: 'greenfield' })
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '去掉新建避难所' })).toMatchObject({ kind: 'rollback_stage', stage: 'greenfield' })
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '取消扩容' })).toMatchObject({ kind: 'rollback_stage', stage: 'recover' })
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '恢复停用场所' })).toMatchObject({ kind: 'rollback_stage', stage: 'damage' })
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '清空现状评估' })).toMatchObject({ kind: 'rollback_stage', stage: 'assess' })
    expect(resolveNaturalLanguageCommand({ ...baseCtx, text: '重置全部' }).kind).toBe('reset_all')

    // 2. Stage-locked 「查看评估效果 →」 & 「查看受灾效果 →」 + NL 「撤回选址」 + 「回退上一步」
    const rollbackSpy = vi.spyOn(api, 'rollbackSession').mockResolvedValue()
    const onRun = vi.fn().mockResolvedValue(null)
    const onReset = vi.fn()

    const assessTurn: TurnEnvelope = {
      turn_id: 't-assess-1',
      session_id: 's-r9',
      status: 'SUCCEEDED',
      task_type: 'assess',
      result_id: 'r-assess-1',
      metrics: { coverage_ratio: 0.0994, served_demand: 11958, total_demand: 120343, weighted_walk_time_min: 8.5 },
      message: '【关键指标】已服务 11,958 人，覆盖率 9.9%。',
    }
    const stressTurn: TurnEnvelope = {
      turn_id: 't-stress-1',
      session_id: 's-r9',
      status: 'SUCCEEDED',
      task_type: 'stress_test',
      result_id: 'r-stress-1',
      metrics: { coverage_ratio: 0.0595, served_demand: 7158, total_demand: 120343, weighted_walk_time_min: 7.6 },
      message: '【关键指标】停用 zs_a0d74bfdf1 后覆盖率降至 6.0%。',
    }
    const gfTurn: TurnEnvelope = {
      turn_id: 't-gf-r9',
      session_id: 's-r9',
      status: 'SUCCEEDED',
      task_type: 'greenfield_plan',
      result_id: 'r-gf-r9',
      greenfield: {
        facility_mode: 'hybrid',
        target_coverage_ratio: 0.9,
        achieved_target: true,
        max_reachable_coverage_ratio: 0.997,
        baseline_served_demand: 11958,
        final_served_demand: 112422,
        added_served_demand: 100464,
        total_demand: 120343,
        baseline_coverage_ratio: 0.0994,
        final_coverage_ratio: 0.934,
        weighted_walk_time_min: 8.7,
        walk_catchment_m: 727,
        existing_active_count: 25,
        existing_served_demand: 11958,
        existing_total_capacity: 24675,
        total_new_sites: 47,
        permanent_count: 6,
        temporary_count: 41,
        permanent_unit_capacity: 5000,
        temporary_unit_capacity: 1800,
        permanent_unit_cost: 5,
        temporary_unit_cost: 2,
        new_total_capacity: 103800,
        new_served_demand: 100464,
        new_capacity_utilization: 0.968,
        total_cost_units: 112,
        all_permanent_cost_units: 170,
        cost_saved_units: 58,
        cost_saved_ratio: 0.341,
        proposed_sites: [],
        pareto_curve: [],
      },
      message: '【选址规划】完成。',
    }

    useWorkspace.setState({
      sessionId: 's-r9',
      agentOpen: true,
      planTab: 'assess',
      messages: [
        { id: 't-assess-1-user', role: 'user', text: '现状评估', createdAt: '2026-12-05T08:00:00Z' },
        { id: 't-assess-1', role: 'assistant', text: '', createdAt: '2026-12-05T08:00:01Z', turn: assessTurn },
      ],
      activeTurnId: 't-assess-1',
      activeStatus: 'SUCCEEDED',
      activeResultId: 'r-assess-1',
    })
    // Push snapshot before stress + greenfield so undoLastStage can restore
    useWorkspace.getState().pushStageSnapshot('现状评估', 'assess')
    useWorkspace.setState({
      planTab: 'greenfield',
      messages: [
        ...useWorkspace.getState().messages,
        { id: 't-stress-1-user', role: 'user', text: '停用纪念堂', createdAt: '2026-12-05T08:01:00Z' },
        { id: 't-stress-1', role: 'assistant', text: '', createdAt: '2026-12-05T08:01:01Z', turn: stressTurn },
        { id: 't-gf-r9-user', role: 'user', text: '一键选址', createdAt: '2026-12-05T08:02:00Z' },
        { id: 't-gf-r9', role: 'assistant', text: '', createdAt: '2026-12-05T08:02:01Z', turn: gfTurn },
      ],
      activeTurnId: 't-gf-r9',
      activeResultId: 'r-gf-r9',
    })

    render(
      <AgentDock
        region={region}
        shelters={shelters}
        ready
        submitting={false}
        localError={null}
        onRun={onRun}
        onResetSession={onReset}
      />,
    )

    // Clicking stage-specific CTA on assess bubble locks resultsStage to 'assess'
    fireEvent.click(screen.getByRole('button', { name: /查看评估效果/ }))
    expect(useWorkspace.getState().resultsStage).toBe('assess')
    expect(useWorkspace.getState().page).toBe('results')

    // Clicking stage-specific CTA on damage bubble locks resultsStage to 'damage'
    fireEvent.click(screen.getByRole('button', { name: /查看受灾效果/ }))
    expect(useWorkspace.getState().resultsStage).toBe('damage')

    // Clicking 「查看选址简报」 locks resultsStage to 'greenfield'
    fireEvent.click(screen.getByRole('button', { name: /查看选址简报/ }))
    expect(useWorkspace.getState().resultsStage).toBe('greenfield')

    // Natural-language 「撤回选址」 removes greenfield turn & syncs backend rollbackSession without calling onRun
    const textarea = screen.getByLabelText('向 ShelterPlan 智能体提问')
    fireEvent.change(textarea, { target: { value: '撤回选址' } })
    fireEvent.click(screen.getByRole('button', { name: '发送问题' }))
    expect(onRun).not.toHaveBeenCalled()
    expect(useWorkspace.getState().messages.some((m) => m.turn?.turn_id === 't-gf-r9')).toBe(false)
    expect(rollbackSpy).toHaveBeenCalledWith('s-r9', ['t-assess-1', 't-stress-1'])
    expect(screen.getByRole('status').textContent).toContain('已撤回「选址新建」')

    // Natural-language 「回退上一步」 restores pre-stress snapshot & syncs backend rollbackSession
    fireEvent.change(textarea, { target: { value: '回退上一步' } })
    fireEvent.click(screen.getByRole('button', { name: '发送问题' }))
    expect(useWorkspace.getState().messages.map((m) => m.turn?.turn_id).filter(Boolean)).toEqual(['t-assess-1'])
    expect(rollbackSpy).toHaveBeenLastCalledWith('s-r9', ['t-assess-1'])
    expect(screen.getByRole('status').textContent).toContain('已回退至「现状评估」状态')

    // Natural-language 「重置全部」 triggers onResetSession
    fireEvent.change(textarea, { target: { value: '重置全部' } })
    fireEvent.click(screen.getByRole('button', { name: '发送问题' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })
})
