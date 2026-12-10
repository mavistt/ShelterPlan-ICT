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


# ShelterPlan ECS / AgentArts live deployment update ? 2026-12-10

This supplement records the actual ECS deployment after the 2026-12-09 report. It supersedes that report's statements that ports 80/443 were unreachable and Nginx/TLS were not installed. No AgentArts console result is inferred from the MCP checks below.

## Live ECS state

- ECS: Huawei Cloud `ecs-4856.novalocal`, Ubuntu 22.04.5, public EIP `1.95.74.95`, private address `192.168.0.79`.
- systemd services `shelterplan-b`, `shelterplan-c`, `shelterplan-mcp`, `nginx`, and `shelterplan-certbot-renew.timer` are all `active` and `enabled`.
- B: `127.0.0.1:8000`; C: `127.0.0.1:8080`; MCP: `127.0.0.1:8010/mcp`. These three ports fail public TCP connection tests. Nginx is the only public HTTP listener on ports 80/443.
- Public TCP/80 and TCP/443 are reachable from the deployment workstation. HTTP redirects to HTTPS; HTTPS serves the D static build with Basic Auth. The MCP path uses a distinct `X-API-Key` header and Nginx rate limiting. B is not reverse-proxied.
- Public page: `https://1.95.74.95/`. C routes: `/api/c/*` and `/__a/v2/*`. MCP endpoint: `https://1.95.74.95/mcp`.
- Authenticated requests returned: `/` 200, `/api/c/healthz` 200, `/__a/v2/regions` 200 with 3 regions. Unauthenticated `/` and `/mcp` returned 401. TLS verification succeeded from the deployment workstation.
- The verified certificate issuer is Let's Encrypt (not staging), valid 2026-12-10 through 2026-12-16 UTC. Certbot 5.11.0's `renew --dry-run` succeeded. A twice-daily systemd timer runs renewal checks and reloads Nginx through a deploy hook. IP certificates use the short-lived six-day profile; renewal must remain enabled.
- Static build permissions are read-only for `www-data`. The Nginx MCP upstream `Host` is pinned to `127.0.0.1:8010` to satisfy the MCP SDK's loopback Host validation. The former public Host forwarding produced HTTP 421 and is fixed in the template.

## Public MCP ? B ? Verifier acceptance

A genuine HTTPS Streamable HTTP client initialized MCP with protocol `2025-03-26`, discovered `get_capabilities`, `submit_task`, `get_job`, and `get_result`, submitted a disaster-recovery task, polled the job, and retrieved the result. The MCP server reported version `1.30.0`.

Effective recovery run:

- Task `c-e5104b47-b0ac-42ee-ada3-1ff74ca6579b`; job `f3b264c3-79ec-4c66-a3fd-36b4768b33e0`; result `77ed8f3e-da83-4499-9ede-63c8e8764709`; execution trace `0702a4f4-4512-455d-b01f-741c5a6ee061`.
- Region `shiqi`; data version `shelterplan_module_a_v2.0-demo__shiqi`; data status `DEMO_ONLY`; solver `OPTIMAL`, `optimality_proven=true`, verifier `PASS_DEMO`.
- All six stages completed: `baseline`, `damage`, `diagnose`, `recovery`, `compare`, `verify`.
- Baseline served demand: 11,957.966963; damaged: 11,757.966963; recovered: 12,693.718949; recovery gain: 935.751986. The solver selected `HYPOTHETICAL_CAP_01`, `_02`, and `_04`.
- The acceptance used the repository's declared HYPOTHETICAL assumptions from `configs/module_b_hypothetical.yaml`: eight high-utilization candidate sites, +25% registered capacity per site, one abstract cost unit per site, budget 3, no human confirmation. These are demo assumptions, not construction estimates or field guidance.
- Six returned numeric fields (served demand, total demand, weighted walk time, baseline, damaged, and recovered served demand) matched the authoritative B result for the same `result_id`. The public map API and B `supported_sources` returned identical region-to-data-version mappings for east_district, shiqi, and xiaolan.
- Evidence: `reports/deployment/evidence/ecs_public_mcp_recovery_acceptance_20261210.json`. The earlier one-candidate run is retained as `ecs_public_mcp_acceptance_20261210.json`; it completed all stages but selected no option and had zero recovery gain.

This is real public MCP-to-B traffic, **not an AgentArts Trace**. `agentarts_trace` is explicitly `false` in both evidence files.

## AgentArts remains unconfigured

No AgentArts app/agent/runtime was created or published from this workspace. Application ID, runtime name, published API URL, API call result, and AgentArts Trace ID are therefore not available and are intentionally blank. The workspace has no authenticated AgentArts console connector; the ECS only has the SSH credential, and its IAM agency metadata endpoint returned 401. The backend and MCP are ready for the official remote-MCP setup once the account console and a tool-capable model are available:

1. In AgentArts, create a custom remote MCP service using Streamable HTTP URL `https://1.95.74.95/mcp` and Header API Key authentication. Enter the ECS MCP key from the local ignored `.env` as `X-API-Key`; do not reuse it as the AgentArts published-API key.
2. Test and add the four discovered tools to a single agent; select a model enabled for tool calls.
3. Create/submit a version and deploy/publish it as an API using the current console workflow. Only then record the console-issued app/runtime/API identifiers and call the published runtime API.
4. Save the platform's actual Trace and compare its `get_result` output with the same B `result_id`. Do not label this direct MCP acceptance as an AgentArts Trace.

Official references: [remote custom MCP](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0136.html), [add MCP tools to an agent](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0021.html), [tool-capable models](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0017.html), [publish an API](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0031.html), and [invoke a published runtime](https://support.huaweicloud.com/api-agentarts/InvokeRuntime.html).

## Local secret handling and regression state

The existing local `F:\ShelterPlan-ICT-main\.env` now also contains `SHELTERPLAN_MCP_API_KEY`, `SHELTERPLAN_WEB_USER`, and `SHELTERPLAN_WEB_PASSWORD`; values were not printed or committed. The ECS copy remains in `/etc/shelterplan/shelterplan.env` with root-only permissions. No AgentArts API key or cloud credential was added.

Latest ECS `scripts/healthcheck_stack.py`: `status=ok`; B/C/MCP versions agree for all three regions. Earlier regression run on this workstation: frontend 57 tests passed and Vite build succeeded; targeted Module B/C pytest had 27 passed and 55 known failures (manifest/hash expectation mismatch and a Shiqi `OPTIMAL`/`FEASIBLE` expectation); full pytest collection was blocked by missing local pandas/geopandas. The current ECS healthcheck and public HTTP/MCP acceptance pass; the full backend suite was not represented as passing.
