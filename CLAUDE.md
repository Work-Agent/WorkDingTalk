# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> **分支约束(先读这条)**:本文件只属于 `feature-lfy` 分支。合并回 `main` 前必须摘除本文件(合并前在分支上执行 `git rm CLAUDE.md && git commit -m "移除分支专用开发手册"`);不得以推送、cherry-pick 或任何方式把它带进 `main`。

## 仓库定位

WorkStudio(内部代号 Titan)的钉钉审批 + 日清工作台插件。宿主仓库在本机 `/Users/zanshishiyong/Documents/www/WorkStudio`,插件契约(引擎 `definePlugin`、页面 `window.workStudio` 桥、技能门控)定义在宿主 `packages/sdk`,本仓库锁定 `@work-studio/sdk@0.3.6`,不要假设宿主随插件升级。插件 id `dingtalk-oa`,声明资源地址前缀 `dingtalk-oa://`。

- 本仓库只含插件代码;不要改宿主。
- README.md 是对用户的产品文档,对外行为口径以它为准;改行为必须同步更新它。
- 与用户交流、代码注释、提交信息一律中文;提交信息风格 `type(scope): 描述 (版本号)`。

## 常用命令

| 场景 | 命令 |
| --- | --- |
| 安装(Node ≥ 24) | `npm ci` |
| 类型检查 | `npm run check`(`tsc --noEmit`) |
| 全部测试 | `npm test` |
| 单个测试 | `node --test scripts/test-workflow.mjs --test-name-pattern "<测试名>"` |
| 本机联调构建 | `npm run build:merged` → 产物 `build/dingtalk-oa-merged`,把绝对路径填进 WorkStudio「插件 → 手动安装」 |
| 检查 DWS 运行时 | `npm run smoke:runtime`(校验 ZIP、解包与缓存,再启动随包钉钉程序) |
| 发布包 | `npm run package:live`(四平台通用 ZIP;打包机需 `tar`、`zip`、`unzip`、`zstd`) |

提交前必须 `npm run check && npm test` 通过。测试用 mock 客户端(esbuild 打包模块后跑 `node:test`),不需要真实钉钉授权;真机验证只能 `build:merged` 后手动安装。更新插件后旧会话命令表不刷新,要开新会话。

## 构建变体与入口(改代码前先确认在哪条链路)

| 包 | 引擎入口 | 页面入口 | 用途 |
| --- | --- | --- | --- |
| 演示 | `src/engine.ts` | `src/page.ts` | 假数据演示 |
| 只读真实 | `src/live-engine.ts` | `src/readonly-page.ts` | 真实钉钉只读 |
| 联调 | `src/test-engine.ts` | `src/test-page.ts` | 写操作限 `DINGTALK_OA_TEST_SCOPE` 指定范围 |
| 真实合并(发布) | `src/merge-engine.ts` | `src/live-approval-page.ts` + `src/ledger/page/main.ts` | 审批 + 日清同一插件 |

`merge-engine.ts` 合并 `live-approval-engine.ts`(审批)与 `ledger/engine.ts`(日清);日清命令原名 `ledger.*`,合并时统一改名为 `dingtalk-oa.*`(action 部分不变)。两套引擎的命令与 resources 键不重叠。

## 架构

五层:WorkStudio 宿主契约 → 引擎(Node 主进程,持有全部状态与钉钉访问)→ 页面(渲染进程,无框架 innerHTML)→ 本地持久层(`<dataDir>/ledger.db`、`notes/`、宿主加密密钥库)→ DWS 运行时(钉钉官方 CLI 二进制)。

**引擎与页面只通过「命令 + 事件」通信**,页面不做业务判断。页面在 iframe 内运行时由 `src/shim.ts` 把宿主桥经 MessageChannel 代理进去;`src/router.ts` 按资源地址 ref(`dingtalk-oa://ledger...` 前缀)分流到日清页或审批页。

### DWS 层(最关键的外部依赖)

**所有钉钉交互都经官方 DWS CLI 二进制的子进程完成,禁止绕过它直调钉钉 HTTP API。**

- `src/dws.ts` `DingTalkReader`:共享底座——运行时环境(config/keychain/cache 目录与 `DWS_*` 环境变量)、授权态机(设备码扫码)、审批侧结构化读取、蓝凌绩效只读查询。
- `src/ledger/dws.ts` `DwsClient`:日清引擎私有的命令封装(日程、单聊、建待办、`event +listen-im` 监听 @我),由引擎在授权连上后构造,自身不管认证。
- `src/dws-runtime.ts`:首次运行从包内 zstd 归档解出当前平台二进制并校验 SHA-256,存 `dataDir` 复用。
- 本机开发需 `runtime/<platform>/dws`(不入库):用 `npm run package:live` 从钉钉官方 Release 下载,或用 `DINGTALK_OA_DWS_ASSETS_DIR` 指向已有官方包。

### 安全不变量(改动必须保持,这是本库的立身之本)

1. **两段式确认**:一切写操作 prepare → preview(短效 `confirmationSecret`)→ confirm(重新核验同一计划);用户关闭确认页即作废,「确认的即预览的、预览的即执行的」。
2. **写后证据核验**:提交后回读原单/流转记录找到证据才认成功;回执不明进入「待核对」状态,**绝不自动重试任何写操作**。
3. **账号守卫**:`withApprovalAccount` 包住审批命令;读路径前后复核 profile;有写命令在途时拒绝切换账号,切换完成后清空全部缓存。
4. **助手最小权限**:命令名必须以 `dingtalk-oa.` 开头(SDK 要求);写操作 `expose.agent: false`——AI 只能查询、起草、生成确认单,提交确认只属于插件页面上的用户本人。
5. **幂等与防漂移**:任务库按 external_ref 唯一;批量审批用 `batch-attempts.ts` 的 sha256 命名原子文件(`writeFile flag:'wx'`)预约任务;草稿带 revision、表单带 stamp 指纹,每步重拉比对防模板漂移。

### 契约与生成物

- `commands.json` / `api.json` / `api.d.ts` 由构建时 `buildPlugin` 从引擎生成,**禁止手改**。
- `skills/dingtalk-oa` 与 `skills/ledger-today` 的 SKILL.md 是教 AI 助手使用命令的说明书,构建时校验;新增 agent 可见命令必须同步写进对应 SKILL.md(含「提问建议」节)。

### 存储

- `<dataDir>/ledger.db`:`node:sqlite` 三张表(tasks/cursors/meta);钉钉任务按账号隔离,邮件/手动任务属本机;`notes/YYYY-MM-DD.md` 便签只是 db 的投影,db 是真相源。
- 凭据与考核草稿存宿主加密密钥库(键 `workNotify:<profile>`、`assessment:<binding>`),不落明文;临时草稿只在内存并带 TTL。

## 发布

1. 版本号在 `package.json`,与提交信息尾部版本号一致。
2. 合并到 main 后推对应标签 `v*.*.*`;CI(verify.yml)构建通用包并跑四平台冒烟,release.yml 出 GitHub Release(ZIP + `.sha256`,ZIP 上限 64 MiB)。
3. PluginRegistry 上架登记正式 Release 的下载地址与哈希,由项目组人工审核。

另:`deploy/workstudio-approval-nodes.service` 与 `src/approval-node-server.ts` 是独立的审批节点旁路服务,不进插件进程,非专门需求不要动。
