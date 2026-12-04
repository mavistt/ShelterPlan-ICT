import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AgentDock } from './AgentDock'
import { buildExecutiveSummary, humanizeText } from './AgentCopilot'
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
    name: '中山市实验小学',
    address: '永盛街32号',
    community: '市教体局',
    capacity: 4800,
    area_sqm: 12000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3858,
    lat: 22.547,
  },
  {
    shelter_id: 'zs_9886d2ef6a',
    name: '中山市华侨中学高中部',
    address: '大沙南路13号',
    community: '市教体局',
    capacity: 3200,
    area_sqm: 9000,
    phone: null,
    capacity_level: 'high',
    lon: 113.3879,
    lat: 22.5496,
  },
]

const shelterById = new Map(shelters.map((s) => [s.shelter_id, s]))

describe('AgentCopilot summary & AgentDock floating chat', () => {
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
      selectedShelterId: null,
      flyToTarget: null,
      mapCamera: null,
    })
  })

  it('humanizes raw shelter IDs, RECOVERY prefixes, and Python bottleneck dicts', () => {
    const raw = "【诊断证据】选中 RECOVERY_zs_9886d2ef6a；按原因分组 {'NO_LEGAL_CONNECTION': 5293, 'CAPACITY_COMPETITION_OR_INSUFFICIENCY': 1497}。"
    const clean = humanizeText(raw, shelterById)
    expect(clean).toContain('「中山市华侨中学高中部」')
    expect(clean).toContain('步行距离盲区 5,293 个')
    expect(clean).toContain('场所容量不足 1,497 个')
    expect(clean).not.toMatch(/zs_[a-f0-9]+|RECOVERY_|NO_LEGAL_CONNECTION/)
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
    expect(summary.bullets.join('\n')).toContain('「中山市华侨中学高中部」')
    expect(summary.bullets.join('\n')).toContain('实际成本 6 / 预算 6')
    expect(summary.selectedShelters.map((s) => s.shelter_id)).toContain('zs_9886d2ef6a')
  })

  it('opens from collapsed pill, renders explain_result cleanly, expands tool steps, and flies to shelter', () => {
    const onRun = vi.fn().mockResolvedValue(null)
    const explainTurn: TurnEnvelope = {
      turn_id: 't-exp-2',
      session_id: 's-1',
      status: 'SUCCEEDED',
      task_type: 'explain_result',
      result_id: 'r-exp-2',
      timings: { run_ms: 1420 },
      metrics: { served_demand: 11958, total_demand: 120343, coverage_ratio: 0.0994, weighted_walk_time_min: 8.55 },
      message: [
        '【结论】对上一条结果的解释如下（全部来自该结果的投影，不含推断）。',
        "【诊断证据】未服务节点 6,790 个；按原因分组 {'NO_LEGAL_CONNECTION': 5293, 'CAPACITY_COMPETITION_OR_INSUFFICIENCY': 1497}。",
        '【关键指标】已服务 11,957.97 人 / 总需求 120,343.36 人，覆盖率 9.9%；加权步行时间 8.55 分钟。',
        '【恢复方案明细】选中项目：RECOVERY_zs_9886d2ef6a。实际成本 3.00 / 预算 6.00。',
        '【求解与验证】求解状态 OPTIMAL，且最优性已证明。 verification_status=PASS_DEMO。',
      ].join('\n'),
    }

    useWorkspace.setState({
      agentOpen: false,
      messages: [
        { id: 'u1', role: 'user', text: '解释一下刚才的结果', createdAt: '2026-12-05T02:00:00Z' },
        { id: 't-exp-2', role: 'assistant', text: '', createdAt: '2026-12-05T02:00:02Z', turn: explainTurn },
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

    // Collapsed pill shows unread dot and opens floating window on click
    const launcher = screen.getByRole('button', { name: '打开 ShelterPlan 助手' })
    expect(launcher).toHaveClass('has-unread')
    fireEvent.click(launcher)

    const dialog = screen.getByRole('dialog', { name: 'ShelterPlan 助手' })
    expect(dialog).toBeInTheDocument()
    expect(dialog.textContent).toContain('已服务')
    expect(dialog.textContent).toContain('中山市华侨中学高中部')
    expect(dialog.textContent).not.toMatch(/zs_[a-f0-9]+|NO_LEGAL_CONNECTION|\*\*/)

    // Tool-step chip shows real timing and expands details
    const toolChip = screen.getByRole('button', { name: /调用 结果解释 · 1\.4s/ })
    expect(toolChip).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toolChip)
    expect(toolChip).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('约束核验通过')).toBeInTheDocument()

    // 「显示在地图」 flies to mentioned shelter
    fireEvent.click(screen.getByRole('button', { name: '显示在地图' }))
    expect(useWorkspace.getState().selectedShelterId).toBe('zs_9886d2ef6a')
    expect(useWorkspace.getState().flyToTarget?.lon).toBeCloseTo(113.3879, 4)

    // Minimize collapses back to pill
    fireEvent.click(screen.getByRole('button', { name: '最小化助手' }))
    expect(screen.queryByRole('dialog', { name: 'ShelterPlan 助手' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开 ShelterPlan 助手' })).toBeInTheDocument()
  })
})
