# ShelterPlan ECS 与 AgentArts 实际部署报告

更新时间：2026-12-09（Asia/Shanghai）  
工作目录：`F:\ShelterPlan-ICT-main\worktrees\agentarts-deployment`  
部署分支：`deployment/agentarts-minimal`，基于 `feat/defense-ui` 的 `44517be761d0ff3ea105b4f5179b62b443ad2466`。代码适配已推送到该新分支；没有向原分支推送。上一次报告版本为 `e25a999`。

> **真实部署状态：尚未登录 ECS，未安装或启动云端服务，未创建 AgentArts 智能体，未取得云端 Trace。** `1.95.74.95` 是用户提供的地址，尚未通过 ECS 元数据或控制台核实主机身份。以下明确区分本机通过项、代码准备项和云端阻塞项。本报告不把本机测试说成云端成功。

## 1. 部署总览

| 项目 | 当前状态 / 证据 |
|---|---|
| ECS 公网 IP | `1.95.74.95`（用户提供，尚未认证登录或核实为华为云 ECS） |
| ECS OS / CPU / RAM / 磁盘 | 未取得；需成功 SSH 登录后只读检查 |
| Git 部署分支 | `deployment/agentarts-minimal`，远端分支已发布；当前报告基于提交 `97204392d6f44d2f9b4a11609ca7c57ba1b2a96a` |
| 部署目录 | 目标为 `/opt/shelterplan`；ECS 上尚未创建 |
| 内部服务 | 计划 B `127.0.0.1:8000`、C `127.0.0.1:8080`、MCP `127.0.0.1:8010/mcp`；当前仅在本机完成协议与健康检查 |
| 前端 | 本地开发地址 `http://127.0.0.1:5173/`；未部署。生产目标是有效域名的 HTTPS URL，尚无域名/DNS/证书信息 |
| 公网访问 | 未开放；Nginx、HTTPS、认证与限流配置仅已提交为模板，未安装到 ECS |
| AgentArts | 尚未注册 MCP、创建/发布智能体或调用 API；应用 ID、运行时名称、API URL、云端 Trace 均未取得 |
| 数据资产 | 两个 LFS 大文件在本机已物化（人口栅格 922,251,437 字节、广东 OSM PBF 175,917,900 字节）；区域处理数据和评测资产未修改。ECS 尚未拉取 LFS |

部署架构为单机 systemd + Nginx：外网仅应开放 80/443；B/C/MCP 只绑定 loopback；Nginx 给浏览器站点做 Basic Auth，为 MCP 入口校验独立 `X-API-Key` 并限流；不反向代理公开 B Solver。

## 2. 任务状态与验证证据

| ID | 任务 | 状态 | 验证方法 / 证据 |
|---|---|---|---|
| A1 | 依赖、Linux 兼容性、LFS 与数据检查 | PARTIAL | 本机 `pip check` 无依赖冲突；Ubuntu 24.04/Python 3.12 部署依赖与锁版本风险已核对。LFS 大文件在本机存在。尚未登录目标 ECS 核实 Linux、硬件、磁盘、Git/LFS 或防火墙。 |
| A2 | B/C/MCP 环境变量、端口与健康检查 | DONE（本机） | 本机 B `8000`、C `8080`、MCP Streamable HTTP `8010/mcp` 启动检查通过；`scripts/healthcheck_stack.py` 通过。不能代表 ECS 正在监听。 |
| A3 | MCP Streamable HTTP 与工具清单 | DONE（本机） | 官方 MCP SDK 客户端完成 initialize、`tools/list`、`get_capabilities`；本机发现 4 个核心工具。`submit_task`、`get_job`、`get_result` 可在端到端链路调用。MCP 外网/AgentArts 兼容性尚未实测。`SHELTERPLAN_MCP_STRUCTURED=0`，可选 `handle_request` 路径未启用/测试。 |
| A4 | `agent/api.py` / `backend/app.py` 生产风险 | DONE（代码审查） | B 与 C API 本身没有公网用户认证，含开发文档/调试面；systemd 仅绑定 `127.0.0.1`，Nginx 不暴露 B，浏览器路由经受保护的 Nginx。生产安全边界仍须在 ECS 上验证。 |
| B1 | systemd 服务、自启动、日志 | PARTIAL | 三个 service 文件已提交；定义单 worker、loopback、自动重启、非 root `shelterplan` 运行和文件系统限制。ECS 未安装/启用。计划日志命令：`journalctl -u shelterplan-b -u shelterplan-c -u shelterplan-mcp`。 |
| B2 | HTTPS、认证与限流 | PARTIAL | Nginx 模板含 TLS、Basic Auth、MCP Header Key、请求限流和 `/api/c/*`、`/__a/v2/*` 生产路由。没有已核实域名或 CA 证书，也未在 ECS 安装；不可将公网 IP 的 HTTP 地址当作 AgentArts 可用的 HTTPS MCP。 |
| B3 | 环境变量与密钥管理 | DONE（模板） | `.env.production.example` 只有占位符；MCP、站点 Basic Auth 与模型密钥相互分离。真实密钥未读取、未提交、未输出。用户本机 `.env` 中 `ssh-key` 键存在；其值没有被读取。 |
| C1 | AgentArts MCP/智能体/API 接入 | BLOCKED | AgentArts 需要公网可达的 MCP URL。ECS 尚未部署且域名、证书、AgentArts 项目/模型尚未配置。没有 app ID/API URL 或云端 Trace。控制台步骤按当前华为云文档列于第 5 节。 |
| D1 | Vite 中间件依赖的生产路由 | DONE（代码/本机） | C 的只读 `/__a/v2/*` 路由、Nginx `/api/c/*` 与 GIS 路由已补齐；本机 `GET /__a/v2/layers/shiqi/boundary` 返回 200，GeoJSON 3,551 字节，附 manifest SHA-256。尚未对部署后真实浏览器验收。 |
| D2 | 保留现有前端 | DONE（代码审查） | 没有修改前端视觉、地图交互或业务布局；生产由 Nginx 托管既有 `frontend/dist`。 |
| E1 | 自动回归 | PARTIAL | 结果详见第 6 节；前端通过，后端模块 B/C 有 55 项失败，不能宣称全量通过。 |
| E2 | 灾前→受损→恢复及 Verifier | DONE（本机） | 已通过本机 MCP SDK→C Harness→B Solver→Verifier 的真实本地服务调用；不是 AgentArts、不是云端验收。详情见第 7 节。 |
| E3 | ECS/公网浏览器/AgentArts 端到端 | BLOCKED | 用户曾确认在本机可见终端成功登录 SSH，但该进程之后已退出；远端只读核查输出尚未收到，因此未核实主机身份/环境，也未进行任何 ECS 写操作。 |

## 3. 本地改动清单

相对 `feat/defense-ui` 的最小部署适配文件：

- `.env.production.example`：仅含环境变量名和占位符。
- `agent/a_v2_api.py`、`agent/api.py`：补充 A v2 只读数据路由并纳入 C API。
- `agent/mcp_server.py`：能力响应包含固定区域/数据版本信息，复用现有 B 工具。
- `deploy/systemd/shelterplan-{b,c,mcp}.service`：三项自启动服务配置。
- `deploy/nginx/shelterplan.conf.template`、`scripts/install_nginx_config.sh`：HTTPS 网关模板、路由、站点认证和限流安装脚本。
- `scripts/healthcheck_stack.py`：检查 B/C/A 区域版本，并以官方 MCP SDK 探测 MCP。
- `docs/deployment/AGENTARTS_ECS_DEPLOYMENT.md`：本机与 Ubuntu 部署、控制台接入及 API 调用说明。
- `docs/module_c/AGENTARTS_INTEGRATION.md`、`.gitignore`：状态说明及忽略本地密钥文件。

未改 Module B 的 MIP、Greedy、Verifier、Skill Graph；未重写 Module C Harness、Session、参数继承或数值审计；未改前端视觉和地图交互；未清理、重建或覆盖 GIS/评测资产。

## 4. ECS 登录与安全边界

已检查本机 SSH Agent（无已加载密钥）、SSH 客户端、现有 `known_hosts` 项。使用已记录主机密钥的严格校验做了一次无密码只读连接尝试，服务器返回 `Permission denied (publickey,password)`。这只说明原有密钥未能认证；没有读取 `.env` 中的密码、没有绕过主机校验。

本机可见 Windows Terminal 中曾打开交互连接 `ssh -o StrictHostKeyChecking=yes root@1.95.74.95`；用户确认当时已成功登录。后续检查发现该 `ssh.exe` 进程已退出，目前没有可复用会话；原有密钥的无交互认证仍返回 `Permission denied (publickey,password)`。没有远端 shell 命令输出，故无法确认登录主体、实例是否确为华为云 ECS、系统版本/资源/防火墙或已有服务。尚未对 ECS 做任何写操作。需重新建立交互登录并取得第 4 节只读核查结果；若 SSH 显示主机密钥变化，先在华为云控制台核对指纹，不要接受未知变更。

推荐登录后的只读检查：

```bash
whoami; hostname; cat /etc/os-release; uname -m; nproc
free -h; df -h; lsblk; ss -lntp; systemctl --failed
command -v python3; python3 --version; command -v node; node --version
command -v git; git --version; command -v git-lfs; git lfs version
```

目标 ECS 身份需再通过华为云控制台实例记录核实，或在 SSH 登录后查看官方 ECS metadata endpoint `http://169.254.169.254/openstack/latest/meta_data.json`（勿把完整 metadata/随机种子贴入报告）。成功登录后，再按第 7 节配置专用部署用户和密钥，避免把 root 密码交给自动化流程。

## 5. AgentArts 控制台操作（按 2026-12-09 官方文档）

前提：已部署的 MCP 必须有 AgentArts 能访问的公网 HTTPS 地址；平台无法访问本机或内网服务。现有 MCP 地址模板应为 `https://<已核实域名>/mcp`。具体 UI 字段以当前租户页面为准，本文不预填未生成的 URL、ID 或凭证。

1. **开通/确认服务及模型。** 登录华为云 AgentArts。进入“开发中心 > 智能体管理 > 单智能体”，创建新单智能体，选择已开通且模型卡片带有“工具”标签（表示支持调用 MCP）的模型；先完成模型鉴权与校验。具体可选模型取决于当前租户已开通资产，不预设某个不可见型号。
2. **创建远程 MCP。** 进入“我的资产 > MCP > 创建 MCP > 空白创建”；填写服务名 `ShelterPlan`、用途描述，选择 HTTP 下的 **Streamable HTTP**。按页面提供的表单编辑方式填写 MCP 地址 `https://<域名>/mcp`，认证方式选 **API Key**，位置选 **Header**，参数名 `X-API-Key`，值填写 ECS `/etc/shelterplan/shelterplan.env` 中生成的 MCP key。不要选“无需鉴权”，不要使用公网 IP HTTP 地址。
3. **连通性检查。** 在 MCP 页面使用页面支持的连接/部署/工具查看操作，确认 `get_capabilities`、`submit_task`、`get_job`、`get_result` 等工具成功发现。若平台只在“添加 MCP”窗口暴露工具选择，则添加前逐项查看并勾选这些工具；当前文档的 MCP 添加流程是“开发中心 > 智能体管理 > 单智能体 > 技能 > MCP服务”，选工具后“确定”。
4. **配置提示词。** 指示智能体先调用 `get_capabilities` 选择区域并核对 `region_id/data_version`，禁止跨区域混用；先做现状评估，再对明确损毁情景提交灾后恢复请求；预算/受损设施/候选措施缺失时先追问；所有 DEMO 数据和 `PASS_DEMO` 必须如实标注；最终需引用 B 返回的 result、Verifier 与执行 trace 字段。不得把推理文本伪装成 solver 数据。
5. **调试工具链。** 在 AgentArts 调试面板提交第 7 节自然语言任务；保留平台真实 Trace，确认轨迹中出现 `get_capabilities → submit_task → get_job → get_result`，而非仅见最终语言回复。记录 AgentArts Trace ID 和 MCP 原始工具输出。
6. **提交并部署 API。** 按单智能体页面右上角“提交版本/发布部署”流程提交版本并部署。部署时根据当前支持选项启用入站认证；若选 API Key，单独保存 AgentArts 应用 API Key（它不同于 MCP `X-API-Key`）。在“渠道管理 > 查看 API”复制真实 API URL/runtime name。部署完成后再通过 AgentArts API 调用，不能仅凭调试成功称为 API 已发布。
7. **真实调用与证据留档。** 控制台运行时 API 当前文档为 `POST /runtimes/{runtime_name}/invocations`，需要该租户显示的真实 endpoint/runtime name、其实际选择的 Authorization 凭证、`x-hw-agentarts-session-id` 和 JSON `query`。保留 HTTP 状态、脱敏响应、AgentArts Trace、同一 `result_id` 下 B 原始结果和 C trace，逐项对比 `data_version`、solver、Verifier、6 个 composite stage 与 metrics。只有真实运行时调用后才填写 app ID、runtime、URL、Trace。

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

Ubuntu ECS 目标启动流程摘要（实际执行需先登录、只读检查、确认 ECS 身份和资源）：

```bash
sudo apt-get update
sudo apt-get install -y git git-lfs python3.12-venv nginx apache2-utils certbot python3-certbot-nginx gettext-base
sudo adduser --system --group --no-create-home shelterplan
sudo install -d -o shelterplan -g shelterplan /opt/shelterplan /var/lib/shelterplan/trace /opt/shelterplan/outputs
sudo git lfs install --system
sudo -u shelterplan git clone --depth 1 --branch deployment/agentarts-minimal https://github.com/mavistt/ShelterPlan-ICT.git /opt/shelterplan
sudo -u shelterplan git -C /opt/shelterplan lfs pull
sudo -u shelterplan python3.12 -m venv /opt/shelterplan/.venv
sudo -u shelterplan /opt/shelterplan/.venv/bin/pip install -r /opt/shelterplan/requirements-b.txt -r /opt/shelterplan/requirements-c.txt
sudo install -m 0644 /opt/shelterplan/deploy/systemd/shelterplan-{b,c,mcp}.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now shelterplan-b.service shelterplan-c.service shelterplan-mcp.service
sudo systemctl status shelterplan-b shelterplan-c shelterplan-mcp --no-pager
sudo journalctl -u shelterplan-b -u shelterplan-c -u shelterplan-mcp -n 100 --no-pager
```

随后在 `/etc/shelterplan/shelterplan.env` 设置区域/数据版本和新生成的密钥，安装三个 systemd 单元并 `systemctl enable --now shelterplan-b shelterplan-c shelterplan-mcp`；只有取得有效域名/DNS/证书后安装 Nginx 模板并对外开放 80/443。按完整部署指南构建并传输 `frontend/dist`，执行 `scripts/healthcheck_stack.py`、服务健康检查和浏览器验收。**以上 Ubuntu 命令目前尚未在 ECS 执行，不是部署成功记录。**

## 9. 真实访问信息与尚未完成事项

| 输出 | 实际值 / 状态 |
|---|---|
| 前端本地开发 URL | `http://127.0.0.1:5173/`（非生产、此刻未确认在运行） |
| ECS 前端 HTTPS URL | BLOCKED：尚无域名/DNS/证书，未部署 |
| B/C/MCP 目标监听 | `127.0.0.1:8000` / `127.0.0.1:8080` / `127.0.0.1:8010/mcp`（配置目标；ECS 实际监听未知） |
| AgentArts MCP HTTPS URL | BLOCKED：未部署和签发 TLS |
| AgentArts 应用 ID / runtime name / API URL | 未生成；没有真实值 |
| AgentArts API 调用 / 调用结果 / Trace | NOT_STARTED；没有真实云端证据 |

人工或外部阻塞项，按顺序：

1. **重新登录并提供只读检查输出**：此前交互登录成功，但会话已退出，密码未提供给 Codex。请在本机运行 `ssh -o StrictHostKeyChecking=yes root@1.95.74.95`，在 SSH 提示符输入密码，然后粘贴第 4 节命令并把输出贴回；当前工具不能直接读取用户交互终端的滚屏。若用户能提供一个已授权的专用 SSH key/部署账号，后续 ECS 检查与部署即可自动继续；否则需要在 root 登录 shell 配合只读检查和受控账号/密钥初始化。
2. **确认 ECS 资源和身份**：通过华为云控制台或安全 metadata 核实主机、系统、CPU/RAM/磁盘、安全组和当前服务；没有身份/资源确认前不做安装或改动。
3. **准备公网 TLS 名称**：提供一个已指向该 ECS 的域名（DNS A/AAAA）和可签发证书的 HTTP 验证条件，或现有受信 CA 证书。没有域名/证书不能安全发布 AgentArts 远程 MCP。
4. **AgentArts 租户人工操作**：登录并确认 AgentArts 已开通、可使用一个支持工具调用的模型以及 API 调用额度；创建远程 MCP、配置 ECS MCP key、创建智能体、调试工具、部署 API。人工创建后把 app/runtime ID、API URL（不含 key）、Trace ID 提供给后续联调；所有 API Key 留在控制台/本地安全凭据，不发聊天、不提交 Git。
5. **云端验收**：部署后运行跨区域/version 冒烟、真实浏览器 D 验收、MCP SDK/AgentArts 工具链任务和 B Solver 同 result_id 数值对照；保留脱敏 AgentArts 原始 Trace 与 B/C 记录，并重新评估当前 55 项 B/C 失败。

## 10. 安全、费用与最终结论

- **SSH**：主机严格校验已启用；密钥认证失败后未读取密码。用户密码只允许在本机 SSH 提示符键入。
- **Token**：仓库只含占位值。ECS MCP key、站点 Basic Auth、AgentArts 入站 API key、模型授权分别管理，不能互换；勿启用命令跟踪或把密钥放浏览器 `VITE_*`。
- **网络**：上线仅允许公网入口 80/443；B 不经 Nginx 暴露；B/C/MCP loopback；MCP key Header；站点 Basic Auth 与限流。尚未在 ECS 检查安全组/防火墙。
- **日志**：systemd journald 记录服务日志，C trace 输出到 `/var/lib/shelterplan/trace`；需检查 Trace 和错误日志不带凭据，并设置磁盘保留策略。
- **费用**：未创建或修改 ECS、DNS、AgentArts 模型/应用、LTS/APM/AOM 等云资源。部署前在控制台核对 ECS 计费、数据盘、流量、模型调用、DEW/KMS、日志/指标/调用链费用；AgentArts 的模型/MCP/API 调用可能计费。未发现可关闭的新增服务，因为没有开通任何云资源。
- **原始数据/资产**：本次部署改动没有删除或重建 GIS 数据、LFS 文件或评测结果；旧测试数据校验差异保留并报告。

| 结论项 | 状态 | 依据 |
|---|---|---|
| ECS 部署 | **PARTIAL / 当前未部署** | 配置和服务单元已准备；SSH 未认证，无远端写操作 |
| 网页访问 | **PARTIAL / 仅本机开发预览配置** | Vite 本机地址已知；ECS HTTPS/浏览器验收未做 |
| MCP 服务 | **PARTIAL / 本机协议检查通过** | Streamable HTTP SDK 检查通过；公网 TLS/AgentArts 未验收 |
| AgentArts 接入 | **PARTIAL / BLOCKED（尚未建立）** | 无 MCP 注册、app ID、API 或 AgentArts Trace |
| 端到端任务 | **PARTIAL（仅本机链路）** | MCP→C→B→Verifier 本机通过；AgentArts/ECS 未执行 |
| 可否作为真实云端比赛演示 | **NO（目前证据不足）** | 未部署 ECS、未发布 AgentArts API、无真实 AgentArts Trace，且后端回归存在 55 项失败 |

**真实 AgentArts Trace 证据：目前无。** 本机 `RuleLLM`/MCP 证据不能代替 AgentArts 工具调用记录。达到比赛演示条件前，至少完成 ECS 登录和身份核实、有效域名 HTTPS、AgentArts MCP 注册/工具调用、部署 API、浏览器检查和跨组件结果对照，并处理或解释已知回归失败。
