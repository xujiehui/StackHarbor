# StackHarbor 桌面端更新与验证记录

2026-12-24 · 基于 [xujiehui/StackHarbor 的 main 快照](https://github.com/xujiehui/StackHarbor/tree/0acff5df24d3989a70d1c92a7ac1189ac98c3a54) · 目标为 macOS 12+ Intel x64

本次交付包含完整源码、测试与构建脚本。桌面应用仍使用仓库原有版本号。AgentHub Web 与 Go 工程仍处在契约和模拟服务阶段，未增加独立 Web 客户端或远程执行服务。

## 使用前

**升级前请先退出旧应用，备份整个 `~/Library/Application Support/NightShift/` 目录。** 首次在空闲状态保存变更时，旧版项目状态会转换到 v2 磁盘布局。三个滚动备份会逐渐被新版本覆盖。回退旧程序时需退出新程序并还原完整的升级前副本。

使用源码 ZIP 时，解压后在含根目录 `package.json` 的目录中执行以下命令。推荐使用 Node.js 22，安装依赖时需要联网。

```bash
npx --yes pnpm@10.34.10 install --frozen-lockfile
npm start
```

已有该 Git 快照的开发者可在干净分支上使用增量补丁，不必重复应用到完整 ZIP。先把补丁放到仓库上级目录。

```bash
git status --short
git apply --check ../StackHarbor-0acff5d.patch
git apply ../StackHarbor-0acff5d.patch
```

## 主要操作与变化

| 入口 | 可验证的行为 |
|---|---|
| 任务中心 | 单条和批量入队等待本地保存。写盘被拒绝时恢复队列、编号和输入，避免误报成功或重复建单。 |
| AI 对话 | 回归验证中文输入法候选确认、发送、模拟答复、逐轮转任务和显式确认，保留原会话关联。 |
| 需求中心 → 导入需求 → 导入外部任务 | 六种来源支持授权导出内容。可编辑后保存草稿，另行确认入队，导入不会自动执行或写回平台。 |
| 工作流 | 七个预设流程，支持调整指令、角色与前置步骤、拖动排序、并行与汇合、按项目保存及复用。模板中的 `{{任务目标}}` 在建单时替换为具体指令。 |
| 交付中心 | 区分“验收打回”和“受阻后人工重试”。前者记录所属批次和执行轮次。写盘失败保留原提交和打回意见。 |
| 需求详情 | 可按版本导出 Markdown，汇总验收条目、任务、各次执行、提交、变更文件、门禁、风险和人工意见。保留联合验收与本次结果的关联。 |
| 清理历史任务 | 关联需求保留已结束任务的交付摘要，移除排队中的任务不会产生虚构结论。清理失败同步回滚摘要。完整差异和截图仍需对应批次的证据包。 |
| 更多工具 → 历史与统计 | 支持当前仓库或全部已登记仓库汇总。跨仓库视图为只读，可按日、月、项目路径、模型和任务类别统计。 |
| 本地状态 | 配置索引、队列、日志、Diff、运行记录和末次报告分片保存，校验索引和分片，复用相同内容。旧版运行中批次延后迁移。 |

### 导入规则

- GitHub Issue 可粘贴 `https://github.com/owner/repository/issues/123`。公开条目可留空令牌。私有条目使用已有读取权限的个人令牌。
- Figma 使用带 `node-id` 的节点分享链接，需对文件内容有读取权限的个人访问令牌。导入节点名、文本或直接子节点摘要，完整设计文件和渲染截图不包含在内。
- 两个在线入口都要求本机确认，仅对指定 API 主机发送 GET，请求超时 15 秒，响应上限 2 MB，不跟随重定向。令牌不会写入项目或保存到设置。请在真实使用前检查账户权限。
- 禅道、企业微信、蓝湖和 Moonvy 使用本地导出或粘贴内容，暂未直连账户。支持 UTF-8 JSON、CSV、TSV 和首行标题加正文的 TXT。表格建议使用 `标题,描述,验收标准` 三列。单次最多 100 条，文件上限 400 KB，解析前文本上限 10 万字符。
- 对同一项目内完全相同的标题与指令、相同的在线来源链接进行导入去重。编辑原需求可另存新版本。导入项不会接收外部指定的执行器、工具授权或门禁命令。外部正文仍可能含有错误指令或敏感信息，请在入队前检查。
- 接口参考 [GitHub Issues](https://docs.github.com/en/rest/issues/issues#get-an-issue)、[Figma 文件节点](https://developers.figma.com/docs/rest-api/file-endpoints/#get-file-nodes) 和 [Figma 个人令牌](https://developers.figma.com/docs/rest-api/personal-access-tokens/)。

### 历史与恢复

批次耗时累计各轮运行时间，不含排队。首次通过按本批首次非纯验证运行计算。自愈只纳入实际发生自动修复的样本，人工重试和备用模型反馈不会被当成人工打回。打回率以有验收决定的记录为准。最终验收率的分母为已验收、已合入、已创建 PR 或已丢弃的记录。早期缺少证据的字段保留未知。

`nightshift-state.json` 是索引文件，`nightshift-state.json.parts/` 保存分片。`.bak1` 到 `.bak3` 按新到旧排列，和当前索引共享分片。复制或恢复时需要连同分片目录一起处理。损坏分片会阻止静默覆盖，有损坏现场保留时暂停自动回收。备份共用已损坏分片时也可能不可用，请保留独立备份。

## 验证结果

验证环境为 Linux x86_64、Node.js 24.24.0、pnpm 10.34.10、Go 1.26.0。应用测试使用临时仓库、测试 CLI 和模拟服务。没有推送远端、调用付费模型或修改真实第三方任务。

| 检查 | 结果 |
|---|---|
| 桌面渲染构建 | 通过 |
| 桌面 Node 测试 | 331 项，296 通过，35 跳过，0 失败 |
| 工作区契约 | 3 项通过 |
| ESLint、TypeScript、OpenAPI 和 SQL 迁移对检查 | 通过，4 个类型检查任务和 3 对迁移 |
| Go | `go vet ./...` 及 `go test -race ./...` 通过。未提供一次性 PostgreSQL 17 实例，迁移往返测试跳过。 |
| 渲染流程 | jsdom 加载正式构建的本地脚本，15 个页面导航、导入、人工确认、保存回滚、批量建单、跨仓统计、工作流、打回重试、对话转单通过。桌面桥接和模型回复使用测试替身。 |
| 1000 项快速压测 | 通过，1000 次分发中含 998 项正常完成、1 项模拟离线和 1 项模拟中断，峰值并发 4。最终一次实测 56.056 秒，进程峰值 RSS 约 85.3 MiB，子进程残留 0。另覆盖写盘失败、备份、恢复、重复派发和并发控制。 |

基线在 Linux 上有 21 项团队 Git 集成测试因缺少 macOS `sandbox-exec` 失败。已把这些用例限定为在 macOS 执行，保留原断言，并新增非 macOS 拒绝写入的测试。没有放宽运行时沙箱。35 项跳过的测试包含这些用例和上游已有的 14 项平台相关测试。Linux 无法启动本机图形会话，原生 Electron 窗口测试和 Intel Mac 打包未完成。macOS 构建工作流已加入 4 组原生窗口测试，尚未在远程触发。

### 复现

在根目录安装依赖后执行下列命令。渲染流程的 jsdom 依赖隔离在测试目录中，不参与桌面应用打包。

```bash
npm run build:desktop
npm test
make check
npm ci --ignore-scripts --prefix apps/stackharbor-desktop/tests/renderer-journey
npm --prefix apps/stackharbor-desktop/tests/renderer-journey test
node apps/stackharbor-desktop/tests/soak.cjs --tasks 1000
```

### 发布前仍需验证

1. 在 Intel Mac 的图形桌面上运行以下四组测试，再构建安装包。在临时用户数据目录演练旧队列升级、重启和备份恢复。
2. 用可丢弃的测试仓库验证已授权的 Codex、Claude、角色协作、门禁、截图与手工验收。真实模型账号、GitHub PR 发布、Figma 和 GitHub 在线读取均未实连验证。
3. 用一次性 PostgreSQL 17 数据库运行 `make test-db`。稳定性长测另行运行 `node apps/stackharbor-desktop/tests/soak.cjs --tasks 1000 --8h`。本次只完成快速版。

```bash
npm --prefix apps/stackharbor-desktop run test:ui
npm --prefix apps/stackharbor-desktop run test:chat-ui
npm --prefix apps/stackharbor-desktop run test:task-cleanup
npm --prefix apps/stackharbor-desktop run test:electron
npm run dist:mac-intel
```
