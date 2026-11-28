# Muse Bot 协作者与 Agent 开发及 PR 须知

本文件定义仓库内所有人类协作者、主代理（Coordinator）及子代理（Subagent / Swarm Worker）在日常开发、提交代码与发起 Pull Request（PR）时必须严格遵守的红线与工程门禁。

---

## 一、最高红线：Git 提交与 PR 密钥/隐私零泄漏铁律

**任何时候严禁将真实密钥、Token、私钥证书或个人运行时数据提交、推送或通过 PR 上传至 GitHub。**

### 1. 每次 Commit / Push / PR 前必检流程

每次执行 `git commit`、`git push` 以及创建或更新 GitHub PR 前，必须完整执行以下三步：

1. **运行全仓密钥与敏感文件扫描器**：
   ```bash
   python tools/check_secrets.py
   ```
   必须确认输出 `OK` 且退出码为 `0`（自动覆盖 `git ls-files` 全量跟踪文件与 `git diff --cached` 已暂存变更）。
2. **逐文件人工/代理复核变更集**：运行 `git status`、`git diff` 与 `git diff --cached`，逐文件核对新增与修改内容，确保无任何未授权路径、调试残留或真实配置混入。
3. **完成 PR 安全自检清单**：发起或更新 PR 时，必须按 `.github/pull_request_template.md` 逐项核实并勾选「密钥与敏感信息安全自检清单」。

### 2. 严禁入库的敏感文件与目录

- **环境变量与锁文件**：`.env`、`*.env`、`.env.*`、`.env-*`、`.env_*`、`.env.lock`、`.config.lock`（仅允许不含真实密钥的脱敏模板，如 `.env.example`、`*.example`、`*.sample`）。
- **私钥与签名证书**：`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`、`id_rsa*`、`id_ed25519*`、`keystore-password.txt` 及 `android/signing/` 目录。
- **运行时数据库与附属文件**：`*.db`、`*.sqlite`、`*.sqlite3`、`*-wal`、`*-shm`、`*.db-journal`（含 `muse.db*`、`state.db*`、`knowledge.db*`、`bookmarks.db*`、`projects.db*`）。
- **个人运行目录与会话凭证**：`muse-home/`、`hermes-home/`、`data/`、`vault/`、`auth.json`、`devices.json`、`credentials.json`、`client_secret.json` 及 `pack.sh --with-data` 生成的私用数据包。

### 3. 严禁硬编码的敏感内容与测试规范

- **模型与云厂商密钥**：OpenAI（`sk-...` / `sk-proj-...`）、Anthropic（`sk-ant-...`）、Google（`AIza...`）、AWS（`AKIA...` / `ASIA...`）及任意第三方模型 API Key。
- **平台与服务凭证**：GitHub（`ghp_...` / `gho_...` / `ghu_...` / `ghs_...` / `ghr_...` / `github_pat_...`）、GitLab（`glpat-...`）、Slack（`xoxb-...` / `xoxp-...` 等）、Telegram Bot Token、Web Push VAPID 私钥、Webhook 密钥与设备配对码。
- **私钥块与内嵌凭证 URL**：PEM 私钥块（`-----BEGIN ... PRIVATE KEY-----`）及含真实账号密码的连接串（如 `https://user:pass@host`）。
- **测试与文档假样例规范**：单测夹具与文档示例必须使用带显式假标记的占位符（如 `sk-test-placeholder`、`example.invalid`、`REDACTED`）；专门验证密钥拦截逻辑的单测必须在临时目录中通过字符串拼接动态构造高熵假密钥。

---

## 二、架构边界与 CI 门禁须知

### 1. 核心体量与架构不变量

- **`muse/` 体量预算**：顶层 `muse/*.py` 合计有效代码行数（SLOC）必须 `< 8,000`，且任意单文件 `< 1,000` SLOC；`v2.0` 原生运行时零 `hermes/` 依赖，严禁重新引入旧桥接导入。
- **服务端发布包门禁**：公开源码包（`musebot-server-*.tar.gz`）体积必须 `< 6 MB`，且通过 `node deploy/npm/bin/musebot.js check-bundle` 完整性与零密钥校验。
- **独立工具链与换行规范**：`tools/setup.py`、`tools/companion-pair.py`、`tools/check_secrets.py` 必须保持 **100% Python 标准库零第三方依赖**；仓库内 `.py`、`.sh`、`.yml`、`.yaml`、`.md` 统一使用 LF（`\n`）换行（仅 `.ps1` 使用 CRLF）。
- **GitHub Actions 安全规范**：严禁擅自新增第 6 个工作流文件（固定为 `android.yml`、`ios.yml`、`release.yml`、`server.yml`、`web.yml`）；所有 `uses:` 必须锁定 40 位 commit SHA，且所有 `actions/checkout` 必须设置 `persist-credentials: false`。

### 2. 提交前必过验证命令速查

| 涉及模块 | 本地必跑验证命令 | 关键门禁标准 |
|---|---|---|
| 全仓通用（必跑） | `python tools/check_secrets.py` | 全仓跟踪与暂存文件 0 密钥泄漏、0 违禁文件 |
| `muse/` 运行时 | `uv run python -B -W error -m unittest discover -s muse/tests -t . -p "test_*.py"` | 零告警全绿，`muse/*.py` SLOC 预算达标 |
| `companion/` 后端 | `(cd companion/tests && uv run python -B -W error -m unittest discover -s . -p "test_*.py")` | 含 `test_wire_contract.py` 路由/变更契约与 `test_secret_scanner.py` 全绿 |
| `web/` 前端 | `cd web && npm run lint && npm test && npm run build` | ESLint `--max-warnings 0` 零告警；Vite `guardWebuiEntryChunk` 守住首屏懒加载边界 |
| `ios/` 客户端 | `python ios/scripts/validate.py --require-swift` | Xcode 工程契约、资源、JSON 夹具与 Swift 语法全绿 |
| `android/` 客户端 | `python android/scripts/validate.py` | Manifest、资源、Java 语法及 `@JavascriptInterface` 桥接契约全绿 |
| `deploy/` 与工作流 | `node --test deploy/tests/deploy.test.js` | CLI、`pack.sh`、`install.sh` 升级回滚及 5 个 Actions 工作流门禁全绿 |
