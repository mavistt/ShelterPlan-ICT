# ShelterPlan AgentArts / Ubuntu ECS 部署指南

适用基线：`feat/defense-ui`，提交 `44517be761d0ff3ea105b4f5179b62b443ad2466`；部署适配分支：`deployment/agentarts-minimal`。

> 当前工作只完成了代码与本地部署准备。此仓库没有华为云 ECS、域名或 AgentArts 控制台会话，因此未创建云主机/智能体、未发布 API，也没有真实云端 Trace。以下步骤是部署操作说明，不代表云端已经成功。

## 1. 检查结论

- Module B、C、MCP 分别使用 `127.0.0.1:8000`、`127.0.0.1:8080`、`127.0.0.1:8010`；MCP Streamable HTTP 单端点是 `/mcp`。MCP 没有独立 `/healthz`，本仓库的 `scripts/healthcheck_stack.py` 会用官方 MCP SDK 执行 initialize、tools/list 和 get_capabilities。
- B 的 job 表、idempotency 表、结果访问所需的部分状态在进程内；C 会话文件和 Trace 可落盘。三个服务都必须单 worker，服务重启后 B 正在执行的 job 不可恢复。
- D 使用 `/api/c/*` 和 `/__a/v2/*`。之前 C API 代理由 Vite dev/preview 提供，A v2 数据路由由 Vite 插件提供，静态 `vite build` 不包含这些 HTTP 路由。新增 C 只读路由和 Nginx 路由后，正式静态站点沿用相同 URL/JSON 契约。
- `agent/mcp_server.py` 使用官方 `mcp` Python SDK 的 `streamable-http`，路径为 `/mcp`；现有 `tests/module_c/test_mcp_http.py` 用同一 SDK 的 HTTP 客户端覆盖 initialize、工具发现和调用。AgentArts 公网端仍须按本文实测。
- `backend/app.py` 与 C API 本身不做用户认证；B API 也有 OpenAPI/Swagger。生产只让三者绑定 loopback，公网只开放 Nginx 443/80。页面使用 Nginx Basic Auth，MCP 使用单独的 `X-API-Key`。
- Git LFS 跟踪 `data/raw/chn_pop_2025_CN_100m_R2025A_v1.tif`（约 880 MB）和 `data/raw/guangdong-latest.osm.pbf`（约 168 MB）。`data/processed/regions` 还有多个 25–45 MB 的 GeoJSON/Parquet/GraphML 文件。部署须执行 `git lfs pull`，不得清理或重建这些数据及评测报告。
- 生产仅安装 B/C 运行依赖：`requirements-b.txt` + `requirements-c.txt`。不要用当前 `requirements-lock.txt` 部署 B/C：其中锁定的 NumPy 2.x、PyArrow 26 与 B 的 `<2`、`<19` 约束不一致。完整 GIS/A 数据生产依赖在运行时并非必需。
- Linux 部署建议 Ubuntu 24.04 LTS + Python 3.12。前端用 Vite 7，构建机需要 Node.js 20.19+ 或 22.12+；Linux 运行站点只需要 Nginx。服务不运行 Windows 专用启动逻辑。

## 2. Windows 本地启动与检查

在部署工作树根目录执行。若当前 Python 已有完整 B/C 依赖，可跳过新建虚拟环境。

```powershell
git status --short --branch
git lfs install
git lfs pull
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements-b.txt -r requirements-c.txt
```

终端 1 启动 B：

```powershell
.\.venv\Scripts\python.exe -m uvicorn backend.app:app --host 127.0.0.1 --port 8000 --workers 1
```

终端 2 启动 C：

```powershell
$env:SHELTERPLAN_PROJECT_ROOT = (Get-Location).Path
$env:SHELTERPLAN_PILOT_CONFIG = 'configs/module_a_v2_b/shiqi.yaml'
$env:SHELTERPLAN_REGION_ID = 'shiqi'
$env:SHELTERPLAN_DATA_VERSION = 'shelterplan_module_a_v2.0-demo__shiqi'
$env:SHELTERPLAN_B_SEND_REGION_ID = 'true'
$env:SHELTERPLAN_B_BASE_URL = 'http://127.0.0.1:8000'
$env:SHELTERPLAN_TRACE_DIR = (Join-Path (Get-Location).Path 'outputs/module_c/trace')
.\.venv\Scripts\python.exe -m uvicorn agent.api:app --host 127.0.0.1 --port 8080 --workers 1
```

终端 3 启动 MCP：

```powershell
$env:SHELTERPLAN_B_BASE_URL = 'http://127.0.0.1:8000'
.\.venv\Scripts\python.exe -m agent.mcp_server --transport http --host 127.0.0.1 --port 8010
```

终端 4 启动本地 D 开发页：

```powershell
cd frontend
npm ci
npm run dev -- --host 127.0.0.1 --port 5173
```

本地地址：D `http://127.0.0.1:5173/`；B `http://127.0.0.1:8000`；C `http://127.0.0.1:8080`；MCP `http://127.0.0.1:8010/mcp`。AgentArts 公有云无法访问 `127.0.0.1`；本地服务只能做 SDK/协议回归，不能注册为云端 MCP。

用第五个终端检查服务与全部区域版本：

```powershell
.\.venv\Scripts\python.exe scripts/healthcheck_stack.py
```

检查前端已有回归和构建：

```powershell
cd frontend
npm run test
npm run build
```

后端回归（在新的 PowerShell 窗口、当前目录为仓库根目录时执行）：

```powershell
.\.venv\Scripts\python.exe -m pytest tests/module_b -q
.\.venv\Scripts\python.exe -m pytest tests/module_c -q
.\.venv\Scripts\python.exe -m pytest tests/ -q
```

上述命令中的本地测试不构成 AgentArts 云端验收。

## 3. Ubuntu ECS 部署

以下按 Ubuntu 24.04、部署工作树已发布到可访问的 `deployment/agentarts-minimal` 分支、DNS 已指向 ECS 公网 IP 编写。安全组只开放 TCP 80/443；不要开放 8000/8080/8010。

### 3.1 系统依赖、代码和 LFS 数据

```bash
sudo apt-get update
sudo apt-get install -y git git-lfs python3.12-venv nginx apache2-utils certbot python3-certbot-nginx gettext-base
sudo adduser --system --group --no-create-home shelterplan
sudo install -d -o shelterplan -g shelterplan /opt/shelterplan /var/lib/shelterplan /var/lib/shelterplan/trace /opt/shelterplan/outputs
sudo git lfs install --system
# Publish the local deployment branch to an authorized remote before this clone step.
sudo -u shelterplan git clone --depth 1 --branch deployment/agentarts-minimal https://github.com/mavistt/ShelterPlan-ICT.git /opt/shelterplan
sudo -u shelterplan git -C /opt/shelterplan lfs pull
sudo -u shelterplan python3.12 -m venv /opt/shelterplan/.venv
sudo -u shelterplan /opt/shelterplan/.venv/bin/python -m pip install --upgrade pip
sudo -u shelterplan /opt/shelterplan/.venv/bin/python -m pip install -r /opt/shelterplan/requirements-b.txt -r /opt/shelterplan/requirements-c.txt
sudo -u shelterplan /opt/shelterplan/.venv/bin/python -m pip check
```

在 Windows 构建机完成上一节的 `npm ci`、前端测试和 `npm run build` 后，把静态产物传到 ECS（无需在 ECS 安装 Node.js）：

```powershell
tar -czf frontend-dist.tgz -C frontend dist
scp frontend-dist.tgz ubuntu@<ECS公网IP>:/tmp/frontend-dist.tgz
```

ECS 上解包到 Nginx 使用的目录：

```bash
sudo tar -xzf /tmp/frontend-dist.tgz -C /opt/shelterplan/frontend
sudo chown -R shelterplan:shelterplan /opt/shelterplan/frontend/dist
```

### 3.2 环境文件与 systemd

```bash
sudo install -d -m 0750 -o root -g shelterplan /etc/shelterplan
sudo install -m 0600 /opt/shelterplan/.env.production.example /etc/shelterplan/shelterplan.env
sudoedit /etc/shelterplan/shelterplan.env
```

把 `SHELTERPLAN_DOMAIN` 改成真实域名；将 `SHELTERPLAN_MCP_API_KEY` 改为 `openssl rand -hex 32` 生成的 64 位十六进制值。密钥只写入 ECS `/etc/shelterplan/shelterplan.env`，不可写入仓库。若要用 D 内的 C 自然语言入口，另行配置真实 OpenAI-compatible 模型的 URL、模型名和 Key；否则只调用 D 的结构化 API/查看页，不要将 RuleLLM 结果称为 AgentArts 结果。

```bash
sudo install -m 0644 /opt/shelterplan/deploy/systemd/shelterplan-b.service /etc/systemd/system/
sudo install -m 0644 /opt/shelterplan/deploy/systemd/shelterplan-c.service /etc/systemd/system/
sudo install -m 0644 /opt/shelterplan/deploy/systemd/shelterplan-mcp.service /etc/systemd/system/
sudo chown -R shelterplan:shelterplan /opt/shelterplan/outputs /var/lib/shelterplan
sudo systemctl daemon-reload
sudo systemctl enable --now shelterplan-b.service shelterplan-c.service shelterplan-mcp.service
sudo systemctl status shelterplan-b shelterplan-c shelterplan-mcp --no-pager
sudo journalctl -u shelterplan-b -u shelterplan-c -u shelterplan-mcp -n 100 --no-pager
sudo -u shelterplan /opt/shelterplan/.venv/bin/python /opt/shelterplan/scripts/healthcheck_stack.py
```

服务重启策略是 `Restart=on-failure`，并在系统启动时由 systemd 拉起。B 的结果文件写入 `/opt/shelterplan/outputs/module_b/runs`；C 的 Trace 与会话文件写入 `/var/lib/shelterplan`。日志进入 journald，可用 `journalctl -fu shelterplan-mcp` 跟踪。

### 3.3 TLS、站点认证与 Nginx

先为域名配置 A 记录并开放 80/443，申请证书并创建页面 Basic Auth：

```bash
sudo certbot certonly --nginx -d planning.example.com
sudo htpasswd -c /etc/nginx/shelterplan.htpasswd shelterplan
sudo chown root:www-data /etc/nginx/shelterplan.htpasswd
sudo chmod 0640 /etc/nginx/shelterplan.htpasswd
```

在环境文件中设置相同的真实 `SHELTERPLAN_DOMAIN`，然后渲染密钥映射和站点配置：

```bash
sudo bash /opt/shelterplan/scripts/install_nginx_config.sh
```

若默认站点占用 80 端口，先确认无其他站点依赖，再禁用默认配置后重试。Nginx 对页面和 C/A 数据 API 开 Basic Auth；MCP `/mcp` 关闭 Basic Auth、只接受 `X-API-Key`，并使用独立的请求体上限和按 IP 限流。TLS 终止于 Nginx，后端只绑定回环。部署后首页为 `https://<你的域名>/`，MCP 为 `https://<你的域名>/mcp`。

健康检查与版本一致性：

```bash
curl -fsS http://127.0.0.1:8000/healthz
curl -fsS http://127.0.0.1:8080/healthz
sudo -u shelterplan /opt/shelterplan/.venv/bin/python /opt/shelterplan/scripts/healthcheck_stack.py
curl -fsS -u shelterplan https://planning.example.com/__a/v2/regions
curl -fsS -u shelterplan https://planning.example.com/api/c/healthz
```

`healthcheck_stack.py` 会比较 B capabilities、C regions、A v2 regions 的每个 `region_id -> data_version` 映射，并检查 MCP `get_capabilities` 的固定区域/版本确实属于 B 的来源目录；它还会通过 Streamable HTTP MCP 完成初始化与核心工具发现。Nginx 不代理 B；不要配置公网 B 路由。

## 4. AgentArts 控制台配置

官方当前流程：先在 AgentArts 自定义接入远程 HTTP MCP，再将该 MCP 添加为单智能体技能，选用带工具调用能力的模型，调试后提交版本并部署为 API。

1. 登录 AgentArts，选择目标空间；在“我的资产 > MCP”选择“创建 MCP > 空白创建”。服务名填 `ShelterPlan`，描述为“调用 Module B 执行 ShelterPlan 灾前评估、灾损、恢复及独立验证；数据状态为 DEMO_ONLY”。
2. 选择 HTTP，安装方式选 `Streamable HTTP`，服务 URL 填 `https://<你的域名>/mcp`。选择 API Key 鉴权，位置选 Header，参数名为 `X-API-Key`，值粘贴 ECS `SHELTERPLAN_MCP_API_KEY`。安装后等 MCP 状态为“已部署”。AgentArts 访问自建 MCP 要求公网可达，不能填 localhost/私网地址。
3. 在“开发中心 > 智能体管理 > 单智能体”新建应用，例如“ShelterPlan 规划助手”。选择能调用外部工具的模型（模型卡片需有“工具”能力）；模型须已接入且鉴权状态成功。计费以所选模型、平台/API Key 托管配置为准。
4. 在单智能体配置提示词中加入以下约束：

   ```text
   规划工具只有 ShelterPlan MCP。每次新任务先调用 get_capabilities，严格使用返回的 region_id 和 data_version；当前 MCP 实例固定到环境文件配置的默认区域，submit_task 不支持切换其他区域。用户要求其他区域时须说明当前实例范围，不得跨区域混用或改写版本。缺少预算、受损避难所 ID、恢复候选或其他必填参数时先追问，不得编造。submit_task 内部会提交并等待 B job；返回后可调用 get_job 核对终态，再调用 get_result。只引用工具返回的数据，明确写 DEMO_ONLY / PASS_DEMO 不代表现场核验；仅当 optimality_proven=true 时才可称“已证明最优”。
   ```

5. 在“为应用添加技能”中添加刚部署的 `ShelterPlan` MCP，保存配置；在调试区先发起缺少预算的任务，确认 AgentArts 会追问而不是编造，再输入明确参数的任务，确认执行链里出现 `get_capabilities`、`submit_task`、`get_job`、`get_result`。
6. 调试成功后单击“提交版本”，勾选部署至实例，在“部署智能体”中选择版本与运行时名称。首次部署选择入站身份认证；按平台发布窗口的实际选项配置 API Key（用于调用 AgentArts 应用 API，与 MCP 的 `X-API-Key` 是两把不同密钥）。按需决定日志、指标、调用链，注意它们可能产生云资源费用。
7. 发布并部署成功后，在应用卡片复制应用 ID；进入“渠道管理/查看 API”或“调用路径”复制该应用真实 API URL。记录实际 `app_id`、`runtime_name`、URL 与 Trace ID；不要把密钥写入仓库或前端。

以上菜单与 MCP 安装类型依据华为云当前官方文档：[自定义接入 MCP](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0136.html)、[为应用添加 MCP 服务](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0021.html)、[选择并配置模型](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0017.html)、[发布并部署应用为 API 服务](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0031.html)。若控制台对租户显示不同的菜单/认证选项，以该账户当前界面和官方链接为准，不要照搬其他版本的字段名。

## 5. AgentArts 应用 API 调用

发布的低代码单智能体应用 API 使用控制台复制的调用路径；当前官方示例路径形态为 `POST /runtimes/{runtime_name}/invocations`。以 AgentArts 实际复制的完整 URL 为准。API Key 鉴权的请求包含 `Authorization: Bearer <AgentArts 应用 API Key>`、`x-hw-agentarts-session-id` 和 JSON `query`。下面只给出环境变量占位符，不是可直接调用的云端 API：

```bash
export AGENTARTS_APP_URL='从 AgentArts 控制台复制的完整 API URL'
export AGENTARTS_APP_API_KEY='从 AgentArts 控制台取得的应用 API Key'
curl -sS -X POST "$AGENTARTS_APP_URL" \
  -H "Authorization: Bearer $AGENTARTS_APP_API_KEY" \
  -H 'x-hw-agentarts-session-id: shelterplan-acceptance-2026' \
  -H 'Content-Type: application/json' \
  -H 'X-Invoke-Mode: published' \
  -d '{"query":"请调用 ShelterPlan 工具，先读取可用区域和数据版本；对石岐街道执行一次灾前评估、避难点受损后的灾后恢复。若恢复预算、受损场所或候选措施缺失，请先逐项追问，不得假设。所有数值注明 DEMO_ONLY。"}'
```

官方步骤见[通过 API 调用单/多智能体](https://support.huaweicloud.com/bestpractice-agentarts/agentarts_06_0021.html)。该 API Key 属于 AgentArts 应用；不要把它填入 D 浏览器代码，也不要与 MCP `X-API-Key` 混用。

## 6. 一次真实调用与证据归档

云端验收必须由已发布 AgentArts 应用真实发起，不能用 RuleLLM、mock、固定 JSON 或本机 SDK 调用代替。完成第 5 节后：

1. 在 AgentArts 应用调试区输入明确的灾前→受损→恢复请求。先让智能体对缺失预算/候选措施追问，再由操作者输入明确的示例假设；恢复措施的 `source_status=hypothetical`、`human_confirmed=false`，不能宣称为工程报价。重用本次会话 ID。
2. 在 AgentArts 调用链/Trace 中保存原始 Trace 下载或截图，至少显示 AgentArts Trace ID、模型、MCP 工具调用名、工具输入/输出、时间戳和最终回复。必须看到真实 `get_capabilities`、`submit_task`、`get_job`、`get_result` 工具节点，不能引用本地的 `reports/integration/eval_run_v1` 作为云端 Trace。
3. 从 `get_result` 记录结果中的 `result_id`、`execution_trace_id`、`region_id`、`data_version`、`solver_status`、`verification_status`、`optimality_proven` 和 `summary.metrics`。保存 AgentArts 侧原始 MCP tool output。
4. 在 ECS 上按同一 `result_id` 读取 B 原始结果，对比 `data_version`、`solver_status`、`verification_status`、`result_summary` 和复合任务 `result_detail.composite.contract.stage_results`。六阶段应有 baseline、damage、diagnose、recovery、compare、verify；验证结果状态须为 PASS_DEMO。AgentArts 中引用的数字必须逐项存在于 B/C 的真实返回对象。
5. 归档 AgentArts Trace 文件、MCP tool output、B 原始结果摘要、Git SHA、地区与数据版本、调用时间和认证模式；遮盖两把 API Key。以 `result_id` 或 `execution_trace_id` 关联 AgentArts Trace 与 C/MCP、B Trace。只有这些线上原始证据拿到后，才填写应用 ID、API URL、结果和 Trace ID。

本工作区当前没有上述云端证据，故 AgentArts 应用 ID、发布 API URL、真实调用结果和 AgentArts Trace ID 均为空；不得把本地 MCP 测试报告标记为 AgentArts 调用。

## 7. 前端与生产 API 边界

- 页面继续由 `frontend/dist` 静态托管，URL 是 `https://<你的域名>/`。`/api/c/*` 由 Nginx 转到 C（端口 8080），`/__a/v2/*` 由 Nginx 转到新增的 C 只读地图适配路由；MapLibre worker 由 Nginx 用原有 `__module_d` URL 指向 Vite 构建产物。Vite 5173 仅供开发，不做生产入口。
- C 对 `/__a/v2/layers/{region}/{layer}` 继续严格限制区域和 manifest 文件路径，并校验 SHA-256；接口不允许切换区域后复用其他区域资产。
- 未把 D 前端自然语言入口改成 AgentArts。D 仍调用 C 的 `/api/c/v1/...` 接口；若后续要让 D 调用 AgentArts，应由 C 增加服务端代理，API Key 只放 ECS EnvironmentFile/密钥服务，浏览器只访问同源 `/api/...`，禁止把 AgentArts Key 放在 `VITE_*`。

## 8. 尚需人工操作 / 阻塞项

- 提供/创建 Ubuntu ECS、固定公网 IP、安全组、防火墙和域名 DNS；申请有效 HTTPS 证书。
- 部署分支 `deployment/agentarts-minimal` 已推送至 `origin`；ECS 可按 3.1 节直接克隆。尚未在 ECS 拉取 LFS 数据、安装依赖或启动服务。
- 在 ECS 安装运行依赖、拉取 LFS 文件、配置私有环境文件与 Basic Auth、启动 systemd 并验收版本健康检查。
- 开通 AgentArts 租户/空间，接入可用且支持工具调用的付费模型，创建 MCP/智能体、配置两种不同密钥、调试并发布 API。
- 运行真实云端灾前→受损→恢复请求，保存 AgentArts Trace，读取同一 B `result_id` 并完成数字对照。
- 当前尚无真实 AgentArts `app_id`、API URL、公网站点 URL或云端端口状态。部署后 ECS 内部端口仍应为 B 8000、C 8080、MCP 8010；公网仅有 HTTPS 443（80 重定向）。
