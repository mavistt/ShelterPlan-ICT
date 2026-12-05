# ShelterPlan 竞赛答辩素材摘要

> 所有真实地理数据结果均为 `DEMO_ONLY`；以下数字来自实际程序运行或已核验历史报告。

## 可直接放进 PPT 的核心数字

- 石岐五次完整运行：`5/5 OPTIMAL / PASS_DEMO`。
- 路线可达但忽略容量：`43,108.5` scenario-demand persons；ShelterPlan 容量约束服务：`6,456.1`。
- 真实缺口人口：`67,097.287` 为 `NO_LEGAL_CONNECTION`，`36,652.351` 为 `CAPACITY_COMPETITION_OR_INSUFFICIENCY`。
- 灾损后预算 6 的恢复比较：ShelterPlan MIP 新增服务人数见 `tables/task3_budget_effectiveness.csv`，不可将 abstract unit 写成 RMB。
- 40 个确定性合成案例：历史报告为 40/40 验证任务成功、40/40 可行；不是现场验证，也不是 Agent 成绩。
- 历史 Module C 本地模型 Holdout：Baseline 3/14，Harness 6/14；不是本轮新跑的正式 Agent 三臂公平对照。

## 五组素材

1. `figures/group1/group1_ppt_composite.png`：哪里有缺口；
2. `figures/group2/group2_ppt_composite.png`：缺口为什么出现；
3. `figures/group3/group3_ppt_composite.png`：预算恢复效果；
4. `figures/group4/group4_ppt_composite.png`：资源、竞品和 Harness；
5. `figures/group5/group5_ppt_composite.png`：综合成果面板。

## 使用提醒

- 地图是 Module A 当前 GeoJSON 的空间表达，不是实时地图截图。
- 竞品矩阵使用官方功能/定价证据和明确的“未实测”状态；不要在答辩中说 ShelterPlan 已经实测击败高德、Google 或 ArcGIS。
- 正式 LLM/Agent 三臂公平对照仍需真实模型配置和同条件运行；Smoke Test、Solver 和回归测试不能替代它。
