# ShelterPlan ECS 与 AgentArts 实际部署报告

更新：2026-12-09（Asia/Shanghai）
工作树：`F:\ShelterPlan-ICT-main\worktrees\agentarts-deployment`
分支：`deployment/agentarts-minimal`，基于 `feat/defense-ui`。未向原分支推送。

## 当前真实状态

| 项目 | 实际状态 |
|---|---|
| ECS | 华为云 `ecs-4856.novalocal`，Ubuntu 22.04.5 / x86_64，2 vCPU、7.4 GiB RAM、40 GiB 根盘；私网 `192.168.0.79`，EIP `1.95.74.95`，可用区 `cn-southwest-2e` |
| B / C / MCP | `shelterplan-b/c/mcp` 三个 systemd 单元已启用且 active；实际监听 `127.0.0.1:8000` / `127.0.0.1:8080` / `127.0.0.1:8010`，均未绑定公网网卡 |
| Python 依赖 | Ubuntu Python 3.10 venv；`pip check`：No broken requirements found |
| 堆栈健康检查 | ECS `scripts/healthcheck_stack.py` 返回 `status=ok`；MCP Streamable HTTP initialize 成功，发现 `get_capabilities`、`submit_task`、`get_job`、`get_result` |
| 地区版本 | `east_district -> shelterplan_module_a_v2.0-demo__east_district`；`shiqi -> shelterplan_module_a_v2.0-demo__shiqi`；`xiaolan -> shelterplan_module_a_v2.0-demo__xiaolan`。B/C/A-v2 列表一致；MCP 当前绑定 `shiqi` 版本 |
| 前端静态文件 | 原设计的 Vite `dist` 已上传到 `/opt/shelterplan/frontend/dist`（11 文件，4.3 MiB）；尚无 Nginx/TLS，因此尚无已生效的公网页面 URL |
| 公网网络 | 初始 TCP/80、443 不可达；本次没有改 ECS 安全组或安装公网监听器。待明确批准 80/443 入方向后，才能做 IP TLS 与 AgentArts 远程 MCP |
| AgentArts | 尚未创建远程 MCP、智能体或 API 部署；没有 app ID、runtime name、调用 URL 或 AgentArts Trace。不能把下述 MCP 实测称为 AgentArts Trace |

## 实际部署来源与数据保留

ECS 源码由 codeload 固定归档部署：应用归档 commit `02ec25571b9d5c825320ad791dde56025e61a380`，归档 SHA-256 `cbfde2653af561fbb4fa80455565070d938717d07e7fc2ca83ea6a40c717b8d8`。Git clone 曾发生 GitHub RPC early EOF；之后改为固定 commit 归档，并以 HTTPS 清华 PyPI 镜像安装同一组 `requirements-b.txt` / `requirements-c.txt` 约束。部署脚本可从同一分支安全续跑，并等待 HTTP 健康端点启动。

本机 Git LFS 原件完整且未被改写：人口栅格 922,251,437 字节，广东 OSM PBF 175,917,900 字节。服务实际读取 `data/processed/regions` 下的区域资产，不读取 `data/raw`；归档部署没有把两个 LFS 大文件复制到 ECS。评测文件、GIS 原件和历史评测记录均保留在本机工作树。

## ECS 上真实 MCP → C → B → Verifier 验收

2026-12-09 15:32 UTC 由远端 MCP Streamable HTTP 服务执行，任务明确使用 `shiqi` 当前版本、关闭 `zs_eb8b69df7b`、预算 20、在 `zs_7c10257791` 提供 100 人的假设扩容候选且成本为 3。此调用是直连 ECS MCP 客户端验收，不是 AgentArts 调用。

- MCP session：`ecs-acceptance-9b785bf9d553`
- C task：`c-046ebbcf-6b7f-4b7f-86b0-908aa1e872a6`
- B job：`225283fd-f4e5-467f-a049-1773fca401ee`
- B result：`c3cda9fe-1004-4857-87bc-7b829a9034ac`
- B execution trace：`a7492280-5cf0-440b-8e8f-17988034fcee`
- 六阶段：`baseline`、`damage`、`diagnose`、`recovery`、`compare`、`verify`
- 结果：Solver `OPTIMAL`，`optimality_proven=true`，Verifier `PASS_DEMO`，数据状态 `DEMO_ONLY`
- Harness 内部 B 工具调用：`submit_task`、`get_job`、`get_result` 均成功；MCP `get_result` 与 B 的同一 `result_id` 匹配
- MCP 摘要与 B 原始结果六项数值均逐项相等：served `11757.966963123275`、total `120343.36288926548`、weighted walk `8.637821366456162`、baseline served `11957.966963123272`、damaged served `11757.966963123275`、recovered served `11757.966963123275`
- 脱敏结果证据：`reports/deployment/evidence/ecs_direct_mcp_acceptance_20261209.json`

此结果是 `DEMO_ONLY` / `PASS_DEMO`，只能作为算法与连通性演示，不是现场核实的应急建议。

## 修改文件与部署适配

部署分支中最小适配涵盖：

- `.env.production.example`：生产环境配置样例，不含真实 key/token。
- `scripts/deploy/bootstrap_ecs_services.sh`：固定来源归档、受限用户、venv、运行依赖、私有 MCP key、systemd、自启、等待健康检查。
- `deploy/systemd/shelterplan-{b,c,mcp}.service`：三个单 worker、loopback 服务和 journald 日志。
- `deploy/nginx/shelterplan.conf.template` 与 `scripts/install_nginx_config.sh`：待 HTTPS 许可后使用的 Basic Auth、MCP Header key、请求体大小限制、按 IP 限流、`/api/c/*` 和 `/__a/v2/*` 正式路由。
- `reports/deployment/evidence/ecs_direct_mcp_acceptance_20261209.json`：本次远端 MCP 直连验收，不标为 AgentArts Trace。

未重写 Module B 的 MIP/Greedy/Verifier/Skill Graph；未重写 Module C Harness/Session/参数继承/数值审计；未改前端视觉、地图交互与业务布局。Vite 代理在生产由 Nginx 模板接管；静态文件由现有 `dist` 提供。

## 回归结果与已知差异

- 前端已有回归：单 worker 运行 `npm run test -- --maxWorkers=1`，57 passed；`npm run build` 成功（有大 chunk 提示）。
- 本机 MCP HTTP + composite recovery 精简回归通过。
- 本机 `pytest tests/module_b tests/module_c -q`：27 passed、55 failed。已知差异包括 pilot manifest 对 `demand_nodes.geojson` 字节数/SHA 的期望与工作树实际文件不一致，以及一项 Shiqi MIP 期望 `OPTIMAL`、实际 `FEASIBLE`。数据/manifest 未被本部署修改。
- 根目录全量 pytest 曾因本机环境缺少 `pandas` / `geopandas` 无法完成收集；未记为通过。
- ECS 远端 `pip check` 与 `healthcheck_stack.py` 通过；未在 ECS 重跑全量 pytest。

## 尚待人工配置及阻塞

1. **公网入口审批**：确认是否为 EIP `1.95.74.95` 所在 ECS 安全组增加 TCP 80 和 443 入方向规则。AgentArts 公有云无法访问 `127.0.0.1`/私网 MCP；MCP 必须经 HTTPS `https://1.95.74.95/mcp` 暴露并由 `X-API-Key` 保护，D 页面目标地址为 `https://1.95.74.95/`。只有获批后才安装/启用公网 Nginx 入口并签发 IP 证书。
2. **AgentArts 租户操作**：确认服务开通、选用可调用工具的模型并完成模型鉴权；创建自定义 HTTP Streamable MCP，地址填公网 HTTPS，Header 名 `X-API-Key`，在平台安全表单中录入 ECS MCP key；将 MCP 工具加到单智能体，调试、提交版本、部署为 API。
3. **真实云端证据**：需要创建后的 AgentArts app/runtime ID、实际 API URL、一次发布 API 调用响应和平台 Trace ID；目前这些值均不存在，不填假值。AgentArts 入站 API key、MCP key 均不得发到聊天或提交到仓库。

AgentArts 文档中确认：自定义远程 MCP 必须公网可达，HTTP 下支持 Streamable HTTP 与 Header API Key；单智能体可添加 MCP 工具，模型需支持工具；部署 API 运行时路径为 `POST /runtimes/{runtime_name}/invocations`，需 `x-hw-agentarts-session-id` 和平台部署认证。详细页面及步骤见 `docs/deployment/AGENTARTS_ECS_DEPLOYMENT.md`。
