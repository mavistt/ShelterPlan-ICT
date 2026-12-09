# ShelterPlan ECS 与 AgentArts 实际部署报告

更新时间：2026-12-09（Asia/Shanghai）  
工作目录：`F:\ShelterPlan-ICT-main\worktrees\agentarts-deployment`  
部署分支：`deployment/agentarts-minimal`，基于 `feat/defense-ui` 的 `44517be761d0ff3ea105b4f5179b62b443ad2466`。代码适配已推送到该新分支；没有向原分支推送。上一次报告版本为 `e25a999`。

> **ECS 主机身份和系统已由成功 SSH 会话核实；云端应用尚未部署。** 该主机展示 Huawei Cloud 欢迎信息，metadata 只读取 UUID、hostname 和 AZ，避免回传完整 metadata。当前仍未安装 B/C/MCP、Nginx/HTTPS，也未创建 AgentArts 智能体/API/真实 Trace。

## 1. 部署总览

| 项目 | 当前状态 / 证据 |
|---|---|
| ECS 公网连接地址 | `1.95.74.95`（SSH 登录成功；外网 TCP/22 可达。ECS metadata 不返回公网 EIP 字段） |
| ECS 标识 / OS / AZ | `ecs-4856.novalocal`；Ubuntu 22.04.5 LTS (jammy)，x86_64；`cn-southwest-2e`；metadata UUID `f77355e6-8332-4daa-a7db-71b748cc2f42` |
| ECS 资源 | 2 vCPU，7.4 GiB RAM，无 swap，40 GiB ext4 根盘，约 34 GiB 可用；私网 eth0 `192.168.0.79` |
| Git 部署分支 | `deployment/agentarts-minimal`，远端已有前序适配；当前工作树尚有 ECS 适配脚本/文档未提交 |
| 部署目录 | `/opt/shelterplan` 尚未创建 |
| 内部服务 | 计划 B `127.0.0.1:8000`、C `127.0.0.1:8080`、MCP `127.0.0.1:8010/mcp`；ECS 检查时没有这些监听。公网 80/443 也没有监听 |
| 前端 | 本地开发地址 `http://127.0.0.1:5173/`；尚未部署。可先使用 IP HTTPS `https://1.95.74.95/`，但 80/443 入方向规则、证书和 Nginx 尚未配置 |
| 公网访问 | Nginx、HTTPS、认证和限流仅有模板。外部探测时 22 可达，80/443 不可达；云安全组规则尚未读取 |
| AgentArts | 尚未注册 MCP、创建/发布智能体或调用 API；应用 ID、运行时名称、API URL、云端 Trace 均未取得 |
| 数据资产 | 两个 LFS 大文件在本机已物化（人口栅格 922,251,437 字节、广东 OSM PBF 175,917,900 字节）；区域处理数据和评测资产未修改。ECS 尚未拉取 LFS |

部署架构为单机 systemd + Nginx：外网仅应开放 80/443；B/C/MCP 只绑定 loopback；Nginx 给浏览器站点做 Basic Auth，为 MCP 入口校验独立 `X-API-Key` 并限流；不反向代理公开 B Solver。

## 2. 任务状态与验证证据

| ID | 任务 | 状态 | 验证方法 / 证据 |
|---|---|---|---|
| A1 | 依赖、Linux 兼容性、LFS 与数据检查 | PARTIAL | 本机 `pip check` 无依赖冲突；ECS 核实为 Ubuntu 22.04.5/Python 3.10-compatible、x86_64、40 GiB；根分区约 34 GiB 可用，足以容纳约 1.1 GiB 的两个 raw LFS 文件和 Python 运行时。ECS git/LFS 版本、LFS 下载和防火墙尚未检查。 |
| A2 | B/C/MCP 环境变量、端口与健康检查 | DONE（本机） | 本机 B `8000`、C `8080`、MCP Streamable HTTP `8010/mcp` 启动检查通过；`scripts/healthcheck_stack.py` 通过。不能代表 ECS 正在监听。 |
| A3 | MCP Streamable HTTP 与工具清单 | DONE（本机） | 官方 MCP SDK 客户端完成 initialize、`tools/list`、`get_capabilities`；本机发现 4 个核心工具。`submit_task`、`get_job`、`get_result` 可在端到端链路调用。MCP 外网/AgentArts 兼容性尚未实测。`SHELTERPLAN_MCP_STRUCTURED=0`，可选 `handle_request` 路径未启用/测试。 |
| A4 | `agent/api.py` / `backend/app.py` 生产风险 | DONE（代码审查） | B 与 C API 本身没有公网用户认证，含开发文档/调试面；systemd 仅绑定 `127.0.0.1`，Nginx 不暴露 B，浏览器路由经受保护的 Nginx。生产安全边界仍须在 ECS 上验证。 |
| B1 | systemd 服务、自启动、日志 | PARTIAL | 三个 service 文件已准备，定义单 worker、loopback、自动重启、非 root `shelterplan` 和文件系统限制。新增 Ubuntu 22.04 内部服务 bootstrap 脚本，尚未提交/执行；部署后日志使用 journald。 |
| B2 | HTTPS、认证与限流 | PARTIAL | Nginx 模板含 TLS、Basic Auth、MCP Header Key、请求限流和 `/api/c/*`、`/__a/v2/*` 生产路由。方案改用 Let’s Encrypt 短期 IP 证书 `1.95.74.95`；80/443 安全组规则、证书、Nginx 均未创建/安装。 |
| B3 | 环境变量与密钥管理 | DONE（模板） | `.env.production.example` 只有占位符；MCP、站点 Basic Auth 与模型密钥相互分离。真实密钥未读取、未提交、未输出。用户本机 `.env` 中 `ssh-key` 键存在；其值没有被读取。 |
| C1 | AgentArts MCP/智能体/API 接入 | BLOCKED | AgentArts 需要公网可达的 MCP URL。ECS 尚未部署且域名、证书、AgentArts 项目/模型尚未配置。没有 app ID/API URL 或云端 Trace。控制台步骤按当前华为云文档列于第 5 节。 |
| D1 | Vite 中间件依赖的生产路由 | DONE（代码/本机） | C 的只读 `/__a/v2/*` 路由、Nginx `/api/c/*` 与 GIS 路由已补齐；本机 `GET /__a/v2/layers/shiqi/boundary` 返回 200，GeoJSON 3,551 字节，附 manifest SHA-256。尚未对部署后真实浏览器验收。 |
| D2 | 保留现有前端 | DONE（代码审查） | 没有修改前端视觉、地图交互或业务布局；生产由 Nginx 托管既有 `frontend/dist`。 |
| E1 | 自动回归 | PARTIAL | 结果详见第 6 节；前端通过，后端模块 B/C 有 55 项失败，不能宣称全量通过。 |
| E2 | 灾前→受损→恢复及 Verifier | DONE（本机） | 已通过本机 MCP SDK→C Harness→B Solver→Verifier 的真实本地服务调用；不是 AgentArts、不是云端验收。详情见第 7 节。 |
| E3 | ECS/公网浏览器/AgentArts 端到端 | BLOCKED（待部署及公网规则） | SSH 只读输出已核实 ECS/OS/资源；服务尚未安装。ECS 当前无 80/443 listener，外部探测也不通。公网安全组访问范围变更需用户审批后执行。 |

## 3. 本地改动清单

相对 `feat/defense-ui` 的最小部署适配文件：

- `.env.production.example`：仅含环境变量名和占位符。
- `agent/a_v2_api.py`、`agent/api.py`：补充 A v2 只读数据路由并纳入 C API。
- `agent/mcp_server.py`：能力响应包含固定区域/数据版本信息，复用现有 B 工具。
- `deploy/systemd/shelterplan-{b,c,mcp}.service`：三项自启动服务配置。
- `deploy/nginx/shelterplan.conf.template`、`scripts/install_nginx_config.sh`：HTTPS 网关模板、路由、站点认证和限流安装脚本。
- `scripts/healthcheck_stack.py`：检查 B/C/A 区域版本，并以官方 MCP SDK 探测 MCP。
- `scripts/deploy/bootstrap_ecs_services.sh`：Ubuntu 22.04 内部部署脚本，安装 B/C/MCP、拉 Git LFS、生成私有 MCP Key、启用 systemd 并执行健康检查；明确不安装公网 Nginx或改安全组。
- `docs/deployment/AGENTARTS_ECS_DEPLOYMENT.md`：本机与 Ubuntu 部署、控制台接入及 API 调用说明。
- `docs/module_c/AGENTARTS_INTEGRATION.md`、`.gitignore`：状态说明及忽略本地密钥文件。

未改 Module B 的 MIP、Greedy、Verifier、Skill Graph；未重写 Module C Harness、Session、参数继承或数值审计；未改前端视觉和地图交互；未清理、重建或覆盖 GIS/评测资产。

## 4. ECS 实际只读检查与部署边界

通过本机 Windows Terminal 使用 `ssh -o StrictHostKeyChecking=yes root@1.95.74.95` 成功登录，用户仅在 SSH 密码提示中输入口令。执行的只读检查确认 Huawei Cloud 欢迎信息，metadata hostname `ecs-4856.novalocal`、AZ `cn-southwest-2e`、UUID `f77355e6-8332-4daa-a7db-71b748cc2f42`。`whoami` 命令被粘贴时截断为 `hoami`，因此没有独立的用户身份回显；SSH 目标账号为 root。

ECS 核查结果：Ubuntu 22.04.5 LTS / jammy、x86_64、2 vCPU、7.4 GiB RAM、无 swap、40 GiB ext4 根盘（检查时约 34 GiB 可用），私网 eth0 `192.168.0.79`。只读 `ss -lntp` 仅见 SSH 22、systemd-resolved 与 Huawei `uniagentd`；B/C/MCP/HTTP/HTTPS 无监听。`systemctl --failed` 为 0。没有读取安全组规则；之前从本机对公网 IP 检查结果是 TCP/22 可达、80/443 不可达。metadata UUID 与地域可核验为 ECS metadata，但公网 EIP 仍是根据 SSH 地址 `1.95.74.95` 关联，metadata 未返回公网 IP。

当前只授权/执行内部服务准备：在新分支加入 Ubuntu 22.04 bootstrap 脚本。其预期安装依赖、Git LFS 数据、B/C/MCP 服务、自启动与日志并进行版本检查；**尚未在 ECS 执行**。该脚本不安装 Nginx、不开放安全组端口、不修改 ECS 网络。公网 TLS/IP 证书需要 80/443；入方向规则将改变云资源访问范围，须在当前配置准备完成后得到用户明确批准才能更改。Let’s Encrypt IP 证书为 `shortlived`、160 小时有效期，必须维持自动续期。

## 5. AgentArts 控制台操作（按 2026-12-09 官方文档）

前提：部署并启用公网 HTTPS 后，MCP 地址为 `https://1.95.74.95/mcp`；AgentArts 不能连接本机/私网地址。目前入方向端口、TLS、服务尚未部署。以下按 2026-12-09 华为云官方低代码 AgentArts 文档编写。

1. **开通/确认服务及模型。** 登录华为云 AgentArts。进入“开发中心 > 智能体管理 > 单智能体”，创建新单智能体，选择已开通且模型卡片带有“工具”标签（表示支持调用 MCP）的模型；先完成模型鉴权与校验。具体可选模型取决于当前租户已开通资产，不预设某个不可见型号。
2. **创建远程 MCP。** 进入“我的资产 > MCP > 创建 MCP > 空白创建”；服务名 `ShelterPlan`、填写用途描述，类型选 HTTP 下的 **Streamable HTTP**，使用表单编辑填写 URL `https://1.95.74.95/mcp`。鉴权选择 API Key，位置 Header，参数名 `X-API-Key`，值从 ECS 环境文件安全地复制到控制台密钥框。确认“安装”后状态部署成功；不要选“无需鉴权”，不要用 HTTP 明文或私网地址。
3. **添加 MCP 工具。** 进入“开发中心 > 智能体管理 > 单智能体”，打开智能体的技能区域和 MCP 添加窗口，添加 `get_capabilities`、`submit_task`、`get_job`、`get_result`，确认。当前文档支持添加全部或逐项添加。
4. **配置提示词。** 指示智能体先调用 `get_capabilities` 选择区域并核对 `region_id/data_version`，禁止跨区域混用；先做现状评估，再对明确损毁情景提交灾后恢复请求；预算/受损设施/候选措施缺失时先追问；所有 DEMO 数据和 `PASS_DEMO` 必须如实标注；最终需引用 B 返回的 result、Verifier 与执行 trace 字段。不得把推理文本伪装成 solver 数据。
5. **调试工具链。** 在 AgentArts 调试面板用第 7 节任务测试缺参追问与带明确参数的灾前→受损→恢复任务。保留平台真实 Trace，确认出现四个 MCP 工具调用，而非只看最终回复。
6. **提交并部署 API。** 提交单智能体版本并勾选部署至实例。按首次部署时页面列出的入站身份认证选项设置认证；若选 API Key，另存 AgentArts 应用 API Key（不同于 MCP key）。可按需开启日志、指标、调用链；平台说明这些关联 LTS/AOM/APM 费用。进入“发布部署 > 分享 > 渠道管理 > 查看API”复制发布 URL/runtime 信息。
7. **真实 API 调用和证据留档。** 官方调用地址形态 `POST /runtimes/{runtime_name}/invocations`，API body 对单智能体是 `inputs: {"query":"..."}`。Authorization 必须按部署认证配置；header 还需 `x-hw-agentarts-session-id`。保留脱敏 HTTP 响应、AgentArts Trace、同一 `result_id` 下 B 结果和 C trace，对照 `data_version`、solver、Verifier、六阶段和 metrics。应用 ID、runtime、URL 和 Trace 只在实际创建/调用后记录。

官方页面（页面时间/版本可能随租户更新）：[自定义接入 MCP](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0136.html)、[为单智能体添加 MCP](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0021.html)、[选择并配置模型](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0017.html)、[发布并部署应用为 API](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0031.html)、[调用工作流/智能体 API](https://support.huaweicloud.com/api-agentarts/InvokeRuntime.html)。

## 6. 自动测试与本机结果

以下全是本机结果，不是 ECS 或 AgentArts 结果：

- `npm run test`：57 passed。
- `npm run build`：成功；Vite 提示若干 chunk 大于 500 KB。
- `pip check`：无 broken requirements。
- Python 编译检查和 `git diff --check`：通过。
- `pytest tests/module_c/test_mcp_http.py tests/module_b/test_composite_recovery.py`：6 passed，1 个 SDK 弃用提示。
- `scripts/healthcheck_stack.py`：B/C/A 的 `east_district`、`shiqi`、`xiaolan` 区域/版本目录匹配；MCP 完成 Streamable HTTP initialize 和工具列表；MCP `shiqi` 与 B 的 `shelterplan_module_a_v2.0-demo__shiqi` 匹配。
- `GET /__a/v2/layers/shiqi/boundary`：HTTP 200，3,551 字节，返回 manifest SHA-256 响应头。
- `pytest tests/module_b tests/module_c -q`：327 passed、55 failed、3 warnings。主要失败来自 pilot manifest 期望 `data/processed/demand_nodes.geojson` 为 2,633,782 字节/SHA `b313e037…`，而当前跟踪文件为 2,641,754 字节/SHA `4762fb2…`（文件与 manifest 均未被本次改动，工作区干净）；另有一项 Shiqi MIP 测试期望 `OPTIMAL`、实际为 `FEASIBLE`。未改数据或基准来掩盖该差异。
- 根目录全量 `pytest tests/` 曾在收集阶段失败：FastAPI 返回类型标注问题已修复；当前环境仍缺 `pandas`/`geopandas`，全量根测试之后未重跑。不得把此项计为通过。

## 7. 端到端本机验收及下一步对照

完成过一次本机官方 MCP SDK → MCP → Module C Harness → Module B → Verifier 的灾前→受损→恢复任务；这不是 AgentArts Trace，也不是 ECS 验收：

- B job：`b197f669-e6bd-4f99-9ff9-31c1d389fae7`
- result：`741e31e9-1e25-4974-9347-9cbba07eaf80`
- C/B execution trace：`4e84fbec-a464-4bae-a7fb-468b086416e0`
- stage：`baseline, damage, diagnose, recovery, compare, verify`
- solver：`OPTIMAL`；Verifier：`PASS_DEMO`；`optimality_proven=true`；数据状态 `DEMO_ONLY`
- 比较 MCP 返回 projection 与 B 同一 result 原始结果，8 个指标相同，包括 served demand `11757.966963123275`、total demand `120343.36288926564`、weighted walk `8.637821366456157`、baseline served `11957.966963123272`、diagnosed unserved nodes `6797`。

AgentArts 的同一任务验收请求（在智能体调试页输入；缺失预算/候选措施时按提示补充，不让模型猜测）：

> 请调用 ShelterPlan 工具，先读取可用区域和数据版本；对石岐街道执行一次灾前评估，再按用户明确提供的受损场所和恢复预算执行受损后恢复。预算、受损场所或候选措施缺失时逐项追问，不得假设。引用工具实际返回的 result_id、region_id、data_version、solver_status、verification_status、optimality_proven、六阶段结果及 metrics；将 DEMO_ONLY 和 PASS_DEMO 明确标示为演示数据/演示验证。

真实云端验收时，以同一输入条件和同一个 AgentArts 创建的 `result_id` 对比 B 原始结果；不能拿上面本机 ID 冒充云端结果。现无不同于本机 RuleLLM 的 AgentArts Trace 证据；AgentArts 调试/发布调用尚未发生。

## 8. Windows 本地与 Ubuntu ECS 命令

细节配置见同分支 `docs/deployment/AGENTARTS_ECS_DEPLOYMENT.md`。本地命令需在部署 worktree 根目录执行；如已有完整依赖环境可跳过 venv 安装：

```powershell
git switch deployment/agentarts-minimal
git lfs install
git lfs pull
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-b.txt -r requirements-c.txt
```

分别打开三个 PowerShell 窗口运行：

```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.app:app --host 127.0.0.1 --port 8000 --workers 1
```

```powershell
$env:SHELTERPLAN_PROJECT_ROOT=(Get-Location).Path
$env:SHELTERPLAN_PILOT_CONFIG='configs/module_a_v2_b/shiqi.yaml'
$env:SHELTERPLAN_REGION_ID='shiqi'
$env:SHELTERPLAN_DATA_VERSION='shelterplan_module_a_v2.0-demo__shiqi'
$env:SHELTERPLAN_B_SEND_REGION_ID='true'
$env:SHELTERPLAN_B_BASE_URL='http://127.0.0.1:8000'
$env:SHELTERPLAN_TRACE_DIR=(Join-Path (Get-Location).Path 'outputs/module_c/trace')
.\.venv\Scripts\python.exe -m uvicorn agent.api:app --host 127.0.0.1 --port 8080 --workers 1
```

```powershell
$env:SHELTERPLAN_B_BASE_URL='http://127.0.0.1:8000'
.\.venv\Scripts\python.exe -m agent.mcp_server --transport http --host 127.0.0.1 --port 8010
```

前端开发预览窗口：`cd frontend; npm ci; npm run dev -- --host 127.0.0.1 --port 5173`。本机 D URL 为 `http://127.0.0.1:5173/`；该 Vite URL 是开发服务器，不是生产站点。真实本机 API 地址为 B `http://127.0.0.1:8000`、C `http://127.0.0.1:8080`、MCP `http://127.0.0.1:8010/mcp`。当前这些服务未承诺仍在运行。

Ubuntu ECS 真实 SSH 核查已确认系统为 22.04.5。部署分支提交并推送后，可在现有 root SSH 会话执行内部部署：

```bash
curl -fsSL https://raw.githubusercontent.com/mavistt/ShelterPlan-ICT/deployment/agentarts-minimal/scripts/deploy/bootstrap_ecs_services.sh -o /tmp/bootstrap_ecs_services.sh
sudo env SHELTERPLAN_PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple bash /tmp/bootstrap_ecs_services.sh
```

脚本运行将从 Git LFS 拉下原始数据，安装 Python 3.10 兼容依赖并启用三个 systemd 服务；MCP 随机 key 只保存在 `/etc/shelterplan/shelterplan.env`，输出中不展示。脚本最终执行全地区版本目录检查和 MCP Streamable HTTP SDK 探测。当前命令尚未在 ECS 执行，不能写作部署成功。前端 `dist`、Nginx HTTPS 安装和公网 AgentArts 联调后续进行。

## 9. 真实访问信息与尚未完成事项

| 输出 | 实际值 / 状态 |
|---|---|
| 前端本地开发 URL | `http://127.0.0.1:5173/`（非生产、此刻未确认在运行） |
| ECS 前端 HTTPS URL | 目标 `https://1.95.74.95/`；80/443 规则、证书和 Nginx 尚未部署 |
| B/C/MCP 监听 | 目标 `127.0.0.1:8000` / `127.0.0.1:8080` / `127.0.0.1:8010/mcp`；ECS 初始检查确认尚无监听 |
| AgentArts MCP HTTPS URL | 目标 `https://1.95.74.95/mcp`；须先部署服务/TLS 并开放安全组 80/443 |
| AgentArts 应用 ID / runtime name / API URL | 未生成；没有真实值 |
| AgentArts API 调用 / 调用结果 / Trace | NOT_STARTED；没有真实云端证据 |

人工或外部阻塞项，按顺序：

1. **执行已准备的内网服务部署**：在已登录 SSH 会话中运行报告第 8 节的 bootstrap 命令。脚本通过后，把脱敏的服务状态、健康检查结果和 LFS 文件校验信息粘贴回来，不要回传 MCP key。
2. **授权公网访问规则**：为 `1.95.74.95` 所在 ECS 安全组添加 TCP 80、443 入方向规则（对公网 AgentArts MCP 通常需来源 `0.0.0.0/0`；443 API Key 保护 MCP、Basic Auth 保护站点）。此项会扩大云实例公网访问范围，需要用户确认后再执行；规则当前未读取/未修改。
3. **安装 Nginx/TLS 与前端 dist**：开放 80/443 后通过 Let’s Encrypt IP `shortlived` 证书完成 HTTP-01，配置 160 小时证书自动更新；从 Windows 上传已构建的 `frontend/dist`，安装 Basic Auth、HTTPS Nginx 站点并验证。
4. **AgentArts 租户人工操作**：登录 AgentArts，确认服务/模型和调用额度；创建远程 MCP、添加工具、配置提示词、调试并提交部署 API。平台 MCP/API 密钥只输入相应控制台表单，不回传聊天；把 app/runtime ID、API URL（不含 key）、Trace ID提供联调即可。
5. **真实云端验收**：运行跨区域/version 冒烟、D 浏览器验收、AgentArts 真实工具链任务和 B Solver 同 `result_id` 数值对照；保留脱敏 Trace 与 B/C 记录，并处理/解释已知 B/C 55 项失败。

## 10. 安全、费用与最终结论

- **SSH**：主机严格校验已启用；密钥认证失败后未读取密码。用户密码只允许在本机 SSH 提示符键入。
- **Token**：仓库只含占位值。ECS MCP key、站点 Basic Auth、AgentArts 入站 API key、模型授权分别管理，不能互换；勿启用命令跟踪或把密钥放浏览器 `VITE_*`。
- **网络**：上线仅允许公网入口 80/443；B 不经 Nginx 暴露；B/C/MCP loopback；MCP key Header；站点 Basic Auth 与限流。尚未在 ECS 检查安全组/防火墙。
- **日志**：systemd journald 记录服务日志，C trace 输出到 `/var/lib/shelterplan/trace`；需检查 Trace 和错误日志不带凭据，并设置磁盘保留策略。
- **费用**：未创建或修改 ECS、DNS、AgentArts 模型/应用、LTS/APM/AOM 等云资源。部署前在控制台核对 ECS 计费、数据盘、流量、模型调用、DEW/KMS、日志/指标/调用链费用；AgentArts 的模型/MCP/API 调用可能计费。未发现可关闭的新增服务，因为没有开通任何云资源。
- **原始数据/资产**：本次部署改动没有删除或重建 GIS 数据、LFS 文件或评测结果；旧测试数据校验差异保留并报告。

| 结论项 | 状态 | 依据 |
|---|---|---|
| ECS 部署 | **PARTIAL / 已核实主机，尚未安装应用** | ECS metadata/OS/硬件/当前 listeners 已只读核实；部署脚本尚未运行 |
| 网页访问 | **PARTIAL / 仅本机开发预览配置** | ECS 80/443 无监听且公网探测不通；HTTPS/浏览器验收未做 |
| MCP 服务 | **PARTIAL / 本机协议检查通过** | Streamable HTTP SDK 检查通过；公网 TLS/AgentArts 未验收 |
| AgentArts 接入 | **PARTIAL / BLOCKED（尚未建立）** | 无 MCP 注册、app ID、API 或 AgentArts Trace |
| 端到端任务 | **PARTIAL（仅本机链路）** | MCP→C→B→Verifier 本机通过；AgentArts/ECS 未执行 |
| 可否作为真实云端比赛演示 | **NO（目前证据不足）** | 未部署 ECS、未发布 AgentArts API、无真实 AgentArts Trace，且后端回归存在 55 项失败 |

**真实 AgentArts Trace 证据：目前无。** 本机 `RuleLLM`/MCP 证据不能代替 AgentArts 工具调用记录。接下来先完成 ECS 内部部署；公网部署还需用户确认开放 80/443，再完成 IP HTTPS、AgentArts MCP 注册/工具调用、发布 API、浏览器检查和跨组件结果对照，并处理/解释已知回归失败。
