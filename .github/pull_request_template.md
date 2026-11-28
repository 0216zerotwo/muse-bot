## 变更摘要

<!-- 简述本次 PR 解决的问题、核心改动模块与影响范围 -->

- 

## 测试验证

<!-- 勾选本次变更涉及并已在本地跑通的测试门禁 -->

- [ ] `python tools/check_secrets.py`
- [ ] `muse/tests` / `companion/tests`（含 `companion/tests/test_wire_contract.py`）
- [ ] `web`（`npm run lint && npm test && npm run build`）
- [ ] `ios/scripts/validate.py --require-swift` / `android/scripts/validate.py`
- [ ] `node --test deploy/tests/deploy.test.js`

## 🔒 密钥与敏感信息安全自检清单（必填）

> 每次发起或更新 PR 前必须逐项核查并勾选（详见仓库根目录 `AGENTS.md`）：

- [ ] 已在本地运行 `python tools/check_secrets.py` 并确认 **0 告警通过**（退出码为 `0`）
- [ ] 已逐文件核查 `git status` 与 `git diff`，确认无 `.env` / `.env.*`（不含脱敏模板 `.env.example`）、`.env.lock`、`.config.lock` 入库
- [ ] 确认无私钥与签名证书（`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.jks`、`*.keystore`、`id_rsa*`、`id_ed25519*`）入库
- [ ] 确认无运行时数据库与个人凭证（`*.db`、`*.sqlite*`、`*-wal`、`*-shm`、`muse-home/`、`hermes-home/`、`data/`、`auth.json`、`devices.json`）入库
- [ ] 确认源码、脚本、配置与文档中无任何硬编码真实 API Key、Token、PEM 私钥块或含真实密码的 URL，单测均使用显式安全假占位符（如 `sk-test-placeholder`、`example.invalid`、`REDACTED`）
