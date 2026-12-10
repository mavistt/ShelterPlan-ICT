# ShelterPlan AgentArts / Ubuntu ECS 部署指南

适用基线：`feat/defense-ui`，提交 `44517be761d0ff3ea105b4f5179b62b443ad2466`；部署适配分支：`deployment/agentarts-minimal`。

> 已通过 SSH 元数据和系统信息核实目标为华为云 ECS `ecs-4856.novalocal`（Ubuntu 22.04.5、x86_64、2 vCPU、7.4 GiB RAM、40 GiB 根盘），私网地址 `192.168.0.79`，可用区 `cn-southwest-2e`。只读检查时没有 B/C/MCP、Nginx 或 80/443 监听。内部服务尚未安装，AgentArts 应用和 Trace 也未创建。

## 当前真实部署状态（2026-12-09）

- ECS 上 B、C、MCP 的 systemd 服务已启用并运行，分别仅监听 `127.0.0.1:8000`、`127.0.0.1:8080`、`127.0.0.1:8010`；官方 MCP SDK 初始化、四个工具发现、全部地区 `region_id -> data_version` 一致性检查均已通过。
- 已通过真实 ECS MCP → C Harness → B Solver → Verifier 完成一次灾前/受损/恢复验收；结果为 `OPTIMAL` / `PASS_DEMO`，证据文件见 `reports/deployment/evidence/ecs_direct_mcp_acceptance_20261209.json`。它不是 AgentArts Trace。
- 前端原有 `dist` 已传到 `/opt/shelterplan/frontend/dist`；Nginx、TLS 和公网 80/443 尚未配置，所以当前没有可访问的 ECS 页面网址。
- AgentArts MCP 注册、智能体、应用 API 和 AgentArts Trace 尚未创建；待 80/443 入方向规则获批准并开通公网 HTTPS 后联调。

## 1. 检查结论

- Module B、C、MCP 分别使用 `127.0.0.1:8000`、`127.0.0.1:8080`、`127.0.0.1:8010`；MCP Streamable HTTP 单端点是 `/mcp`。MCP 没有独立 `/healthz`，本仓库的 `scripts/healthcheck_stack.py` 会用官方 MCP SDK 执行 initialize、tools/list 和 get_capabilities。
- B 的 job 表、idempotency 表、结果访问所需的部分状态在进程内；C 会话文件和 Trace 可落盘。三个服务都必须单 worker，服务重启后 B 正在执行的 job 不可恢复。
- D 使用 `/api/c/*` 和 `/__a/v2/*`。之前 C API 代理由 Vite dev/preview 提供，A v2 数据路由由 Vite 插件提供，静态 `vite build` 不包含这些 HTTP 路由。新增 C 只读路由和 Nginx 路由后，正式静态站点沿用相同 URL/JSON 契约。
- `agent/mcp_server.py` 使用官方 `mcp` Python SDK 的 `streamable-http`，路径为 `/mcp`；现有 `tests/module_c/test_mcp_http.py` 用同一 SDK 的 HTTP 客户端覆盖 initialize、工具发现和调用。AgentArts 公网端仍须按本文实测。
- `backend/app.py` 与 C API 本身不做用户认证；B API 也有 OpenAPI/Swagger。生产只让三者绑定 loopback，公网只开放 Nginx 443/80。页面使用 Nginx Basic Auth，MCP 使用单独的 `X-API-Key`。
- Git LFS 跟踪 `data/raw/chn_pop_2025_CN_100m_R2025A_v1.tif`（922,251,437 字节）和 `data/raw/guangdong-latest.osm.pbf`（175,917,900 字节）。本地完整 LFS 原件及评测资产均保留；Ubuntu 源码通过固定 commit 的 codeload 归档部署（包含服务使用的 processed 区域数据，不包含 LFS 原件）。运行时不读取 `data/raw`，本次没有删除、覆盖或重建这些文件。
- 生产仅安装 B/C 运行依赖：`requirements-b.txt` + `requirements-c.txt`。不要用当前 `requirements-lock.txt` 部署 B/C：其中锁定的 NumPy 2.x、PyArrow 26 与 B 的 `<2`、`<19` 约束不一致。完整 GIS/A 数据生产依赖在运行时并非必需。
- 已核实 ECS 为 Ubuntu 22.04.5 + Python 3.10；Module B 的依赖约束支持 Python 3.10，部署使用系统 `python3-venv`，不要求升级系统 Python。前端用 Vite 7，构建机需要 Node.js 20.19+ 或 22.12+；Linux 运行站点只需要 Nginx。服务不运行 Windows 专用启动逻辑。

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

已核实 ECS Ubuntu 22.04.5。以下命令先部署内部 B/C/MCP；B/C/MCP 只绑定 loopback，安全组不开放 8000/8080/8010。脚本生成 MCP Key 到 `/etc/shelterplan/shelterplan.env` 且不回显，不覆盖现有部署目录或环境文件。

### 3.1 系统依赖、代码和 LFS 数据

```bash
curl -fsSL https://raw.githubusercontent.com/mavistt/ShelterPlan-ICT/deployment/agentarts-minimal/scripts/deploy/bootstrap_ecs_services.sh -o /tmp/bootstrap_ecs_services.sh
sudo env SHELTERPLAN_PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple bash /tmp/bootstrap_ecs_services.sh
```

脚本验证系统与剩余磁盘空间，安装 B/C/MCP 依赖并拉取 Git LFS 文件，使用受限系统账号创建 Python 环境和 systemd 服务，最后执行 `/healthz`、跨区域版本和 MCP SDK 健康检查。安装中断时先查看报错与日志；脚本不会删除或重置已存在的 `/opt/shelterplan` 数据。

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

脚本初次部署时创建权限为 `0640 root:shelterplan` 的 `/etc/shelterplan/shelterplan.env`，并生成 MCP Key。管理员要将该 Key 填入 AgentArts 控制台时，可在本机 SSH shell 单独读取；不要把包含 Key 的输出粘贴到聊天、截图或提交到 Git：

```bash
sudo grep -E '^(SHELTERPLAN_REGION_ID|SHELTERPLAN_DATA_VERSION|SHELTERPLAN_MCP_API_KEY)=' /etc/shelterplan/shelterplan.env
```

默认区域为 `shiqi`，数据状态为 `DEMO_ONLY`。切换区域时须同步 `SHELTERPLAN_REGION_ID`、`SHELTERPLAN_DATA_VERSION` 和 `SHELTERPLAN_PILOT_CONFIG`，重启服务并重新跑完整版本一致性检查。密钥只保存在 ECS 环境文件和 AgentArts 加密鉴权配置中。若要用 D 内的 C 自然语言入口，另行配置真实 OpenAI-compatible 模型的 URL、模型名和 Key；否则只使用 D 的结构化 API/查看页，不要把 RuleLLM 结果称为 AgentArts 结果。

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

ECS 已核实的公网访问地址为 `1.95.74.95`，可使用 Let’s Encrypt IP 地址证书，无需先配置域名。该证书须用 `shortlived` profile，寿命 160 小时（约 6.7 天），必须确保自动续期。Certbot 5.4+ 的 webroot 模式支持 IP 证书。申请证书和 AgentArts 公网回连都需要安全组 TCP 80/443 入方向规则；该云资源访问范围变更还未获准或执行。获得批准后执行：

```bash
sudo apt-get install -y snapd nginx apache2-utils gettext-base
sudo snap install --classic certbot
sudo ln -sf /snap/bin/certbot /usr/local/bin/certbot
sudo install -d -m 0755 /var/www/letsencrypt/.well-known/acme-challenge
sudo tee /etc/nginx/conf.d/shelterplan-acme.conf >/dev/null <<'NGINX'
server {
    listen 80;
    server_name 1.95.74.95;
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/letsencrypt;
        default_type text/plain;
        auth_basic off;
    }
    location / { return 404; }
}
NGINX
sudo nginx -t && sudo systemctl enable --now nginx
sudo certbot certonly --webroot -w /var/www/letsencrypt --ip-address 1.95.74.95 \
  --cert-name 1.95.74.95 --preferred-profile shortlived --preferred-challenges http \
  --non-interactive --agree-tos --register-unsafely-without-email
sudo rm /etc/nginx/conf.d/shelterplan-acme.conf
sudo sed -i 's/^SHELTERPLAN_DOMAIN=.*/SHELTERPLAN_DOMAIN=1.95.74.95/' /etc/shelterplan/shelterplan.env
sudo htpasswd -c /etc/nginx/shelterplan.htpasswd shelterplan
sudo chown root:www-data /etc/nginx/shelterplan.htpasswd
sudo chmod 0640 /etc/nginx/shelterplan.htpasswd
sudo install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
sudo tee /etc/letsencrypt/renewal-hooks/deploy/50-shelterplan-reload-nginx >/dev/null <<'HOOK'
#!/bin/sh
systemctl reload nginx
HOOK
sudo chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/50-shelterplan-reload-nginx
sudo certbot renew --dry-run
```

确认续期 dry-run 成功后，证书路径为 `/etc/letsencrypt/live/1.95.74.95/`。检查 snap/systemd 自动续期 timer 正常运行，然后渲染 HTTPS 站点配置：

```bash
sudo bash /opt/shelterplan/scripts/install_nginx_config.sh
```

若默认站点占用 80 端口，先确认无其他站点依赖，再禁用默认配置后重试。Nginx 对页面和 C/A 数据 API 开 Basic Auth；MCP `/mcp` 关闭 Basic Auth、只接受 `X-API-Key`，并使用独立的请求体上限和按 IP 限流。TLS 终止于 Nginx，后端只绑定回环。部署后首页为 `https://<你的域名>/`，MCP 为 `https://<你的域名>/mcp`。

健康检查与版本一致性：

```bash
curl -fsS http://127.0.0.1:8000/healthz
curl -fsS http://127.0.0.1:8080/healthz
sudo -u shelterplan /opt/shelterplan/.venv/bin/python /opt/shelterplan/scripts/healthcheck_stack.py
curl -fsS -u shelterplan https://1.95.74.95/__a/v2/regions
curl -fsS -u shelterplan https://1.95.74.95/api/c/healthz
```

`healthcheck_stack.py` 会比较 B capabilities、C regions、A v2 regions 的每个 `region_id -> data_version` 映射，并检查 MCP `get_capabilities` 的固定区域/版本确实属于 B 的来源目录；它还会通过 Streamable HTTP MCP 完成初始化与核心工具发现。Nginx 不代理 B；不要配置公网 B 路由。

## 4. AgentArts 控制台配置

官方当前流程：先在 AgentArts 自定义接入远程 HTTP MCP，再将该 MCP 添加为单智能体技能，选用带工具调用能力的模型，调试后提交版本并部署为 API。

1. 登录 AgentArts，选择目标空间；在“我的资产 > MCP”选择“创建 MCP > 空白创建”。服务名填 `ShelterPlan`，描述为“调用 Module B 执行 ShelterPlan 灾前评估、灾损、恢复及独立验证；数据状态为 DEMO_ONLY”。
2. 选择 HTTP 下的 `Streamable HTTP`，以表单模式填写服务 URL `https://1.95.74.95/mcp`。鉴权配置选择 API Key，位置 Header、参数名 `X-API-Key`，值从 ECS 环境文件本地复制到控制台密钥框。单击“安装”，在 MCP 列表确认部署成功。AgentArts 需要访问公网 URL，不能填 localhost/私网地址。
3. 在“开发中心 > 智能体管理 > 单智能体”新建应用，例如“ShelterPlan 规划助手”。选择能调用外部工具的模型（模型卡片需有“工具”能力）；模型须已接入且鉴权状态成功。计费以所选模型、平台/API Key 托管配置为准。
4. 在单智能体配置提示词中加入以下约束：

   ```text
   规划工具只有 ShelterPlan MCP。每次新任务先调用 get_capabilities，严格使用返回的 region_id 和 data_version；当前 MCP 实例固定到环境文件配置的默认区域，submit_task 不支持切换其他区域。用户要求其他区域时须说明当前实例范围，不得跨区域混用或改写版本。缺少预算、受损避难所 ID、恢复候选或其他必填参数时先追问，不得编造。submit_task 内部会提交并等待 B job；返回后可调用 get_job 核对终态，再调用 get_result。只引用工具返回的数据，明确写 DEMO_ONLY / PASS_DEMO 不代表现场核验；仅当 optimality_proven=true 时才可称“已证明最优”。
   ```

5. 在单智能体配置页的“技能”区域，单击 MCP 服务的添加图标，找到已部署的 `ShelterPlan`，选择“添加全部”或逐项添加四个工具，再单击“确定”。调试时先发起缺少预算的任务，确认 AgentArts 会追问而不是编造，再输入明确参数的任务，确认调用详情出现 `get_capabilities`、`submit_task`、`get_job`、`get_result`。
6. 调试成功后单击“提交版本”，勾选部署至实例。在“部署智能体”中选择版本与运行时名称。首次部署时入站身份认证只能选择一次；如果当前租户提供 API Key 认证，可用于轻量 API 集成，其密钥用于 AgentArts 应用 API，与 MCP 的 `X-API-Key` 是两把不同密钥。日志、指标和调用链可能产生 LTS/AOM/APM 费用，按需决定是否开启。
7. 发布并部署成功后，在“发布部署”页单击“分享”进入“渠道管理”，再单击“查看API”复制实际 URL；应用卡片“调用路径”可复制 `agent-arts-...` 格式的运行时名称。记录实际应用 ID、runtime name、URL 与 Trace ID；不要把密钥写入仓库或前端。

以上菜单与 MCP 安装类型依据华为云当前官方文档：[自定义接入 MCP](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0136.html)、[为单智能体添加 MCP 服务](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0021.html)、[选择并配置模型](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0017.html)、[发布并部署应用为 API 服务](https://support.huaweicloud.com/lowcode-agentarts/agentarts_05_0031.html)。如租户界面提供不同鉴权选项，以当前页面和官方文档为准。

## 5. AgentArts 应用 API 调用

发布的低代码单智能体应用 API 路径为 `POST /runtimes/{runtime_name}/invocations`。以 AgentArts 实际复制的完整 URL 为准；认证方式必须与部署时所选入站身份认证一致。单智能体请求体使用 `inputs: {"query": "..."}`；下面只给出环境变量占位符，不是可直接调用的云端 API：

```bash
export AGENTARTS_APP_URL='从 AgentArts 控制台复制的完整 API URL'
export AGENTARTS_APP_API_KEY='从 AgentArts 控制台取得的应用 API Key'
curl -sS -X POST "$AGENTARTS_APP_URL" \
  -H "Authorization: Bearer $AGENTARTS_APP_API_KEY" \
  -H 'x-hw-agentarts-session-id: shelterplan-acceptance-2026' \
  -H 'Content-Type: application/json' \
  -H 'X-Invoke-Mode: published' \
  -d '{"inputs":{"query":"请调用 ShelterPlan 工具，先读取可用区域和数据版本；对石岐街道执行一次灾前评估、避难点受损后的灾后恢复。若恢复预算、受损场所或候选措施缺失，请先逐项追问，不得假设。所有数值注明 DEMO_ONLY。"}}'
```

官方接口说明见[调用工作流/智能体](https://support.huaweicloud.com/api-agentarts/InvokeRuntime.html)。AgentArts API 密钥不要放入 D 浏览器代码，也不要与 MCP `X-API-Key` 混用。

## 6. 一次真实调用与证据归档

云端验收必须由已发布 AgentArts 应用真实发起，不能用 RuleLLM、mock、固定 JSON 或本机 SDK 调用代替。完成第 5 节后：

1. 在 AgentArts 应用调试区输入明确的灾前→受损→恢复请求。先让智能体对缺失预算/候选措施追问，再由操作者输入明确的示例假设；恢复措施的 `source_status=hypothetical`、`human_confirmed=false`，不能宣称为工程报价。重用本次会话 ID。
2. 在 AgentArts 调用链/Trace 中保存原始 Trace 下载或截图，至少显示 AgentArts Trace ID、模型、MCP 工具调用名、工具输入/输出、时间戳和最终回复。必须看到真实 `get_capabilities`、`submit_task`、`get_job`、`get_result` 工具节点，不能引用本地的 `reports/integration/eval_run_v1` 作为云端 Trace。
3. 从 `get_result` 记录结果中的 `result_id`、`execution_trace_id`、`region_id`、`data_version`、`solver_status`、`verification_status`、`optimality_proven` 和 `summary.metrics`。保存 AgentArts 侧原始 MCP tool output。
4. 在 ECS 上按同一 `result_id` 读取 B 原始结果，对比 `data_version`、`solver_status`、`verification_status`、`result_summary` 和复合任务 `result_detail.composite.contract.stage_results`。六阶段应有 baseline、damage、diagnose、recovery、compare、verify；验证结果状态须为 PASS_DEMO。AgentArts 中引用的数字必须逐项存在于 B/C 的真实返回对象。
5. 归档 AgentArts Trace 文件、MCP tool output、B 原始结果摘要、Git SHA、地区与数据版本、调用时间和认证模式；遮盖两把 API Key。以 `result_id` 或 `execution_trace_id` 关联 AgentArts Trace 与 C/MCP、B Trace。只有这些线上原始证据拿到后，才填写应用 ID、API URL、结果和 Trace ID。

本工作区当前没有上述云端证据，故 AgentArts 应用 ID、发布 API URL、真实调用结果和 AgentArts Trace ID 均为空；不得把本地 MCP 测试报告标记为 AgentArts 调用。

## 7. 前端与生产 API 边界

- 页面继续由 `frontend/dist` 静态托管，目标 URL 是 `https://1.95.74.95/`。`/api/c/*` 由 Nginx 转到 C（端口 8080），`/__a/v2/*` 由 Nginx 转到新增的 C 只读地图适配路由；MapLibre worker 由 Nginx 用原有 `__module_d` URL 指向 Vite 构建产物。Vite 5173 仅供开发，不做生产入口。
- C 对 `/__a/v2/layers/{region}/{layer}` 继续严格限制区域和 manifest 文件路径，并校验 SHA-256；接口不允许切换区域后复用其他区域资产。
- 未把 D 前端自然语言入口改成 AgentArts。D 仍调用 C 的 `/api/c/v1/...` 接口；若后续要让 D 调用 AgentArts，应由 C 增加服务端代理，API Key 只放 ECS EnvironmentFile/密钥服务，浏览器只访问同源 `/api/...`，禁止把 AgentArts Key 放在 `VITE_*`。

## 8. 尚需人工操作 / 阻塞项

- 目标 ECS 已确认 Ubuntu 22.04.5，SSH 地址 `1.95.74.95`；公网 80/443 尚未监听/外部不通，安全组规则还未读取。
- 部署分支 `deployment/agentarts-minimal` 已推送至 `origin`；提交并推送 bootstrap 更新后，在 ECS 执行 3.1 节命令。当前尚未拉取 LFS 数据、安装依赖或启动服务。
- 先完成内网 B/C/MCP 服务、systemd 和全地区版本检查，再构建并上传 D 静态文件。
- 开放 TCP 80/443 需单独获批；随后用 IP `shortlived` 证书配置自动续期，再安装 Nginx Basic Auth 与 MCP Key 认证。
- 开通 AgentArts 租户/空间，接入可用且支持工具调用的付费模型，创建 MCP/智能体、配置两种不同密钥、调试并发布 API。
- 运行真实云端灾前→受损→恢复请求，保存 AgentArts Trace，读取同一 B `result_id` 并完成数字对照。
- 当前尚无真实 AgentArts `app_id`、API URL或运行中的公网站点。部署后 ECS 内部端口应为 B 8000、C 8080、MCP 8010；公网只开放 HTTPS 443 与证书验证/跳转所需 HTTP 80，不开放内部端口。


## 2026-12-10: actual ECS status

The live site is `https://1.95.74.95/` (Basic Auth; local credentials are in the ignored workspace `.env`). The public MCP endpoint is `https://1.95.74.95/mcp` with the separate `X-API-Key` value from that `.env`. B/C/MCP remain loopback-only at 8000/8080/8010; Nginx listens on 80/443. A trusted Let's Encrypt IP certificate is installed with a six-day lifetime, Certbot 5.11.0, a passing renewal dry run, and an enabled twice-daily timer.

Public HTTPS checks returned 200 for the authenticated D page, `/api/c/healthz`, and `/__a/v2/regions`; the unauthenticated page and MCP returned 401. The public Streamable HTTP MCP path completed a six-stage disaster-recovery request through B and Verifier, with all six key numeric values matching the B result and all three region-version mappings matching. Its evidence is `reports/deployment/evidence/ecs_public_mcp_recovery_acceptance_20261210.json` and is explicitly not an AgentArts Trace.

AgentArts app/runtime/API identifiers and a platform Trace remain unavailable until the user completes the authenticated AgentArts console configuration described above; no values are fabricated.
