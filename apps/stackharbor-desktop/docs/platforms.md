# 桌面平台与构建

本页只描述 StackHarbor Electron 桌面端，不为 AgentHub Web / Go 骨架增加桌面运行依赖，也不包含 Android、iOS 或浏览器版。

## 平台与安装包

- macOS 12+，Intel x64 / Apple Silicon ARM64：DMG、ZIP。
- Windows 10+，x64 / ARM64：NSIS 安装程序、ZIP。安装程序默认按用户安装，卸载不主动删除应用数据。
- Linux 图形桌面，x64 / ARM64：AppImage、DEB、tar.gz；建议 Ubuntu 22.04+ 或兼容发行版。不保证覆盖所有发行版、窗口管理器或无桌面的服务器。

以上是构建目标，不等于所有系统、硬件和 CLI 组合均已真机验收。Electron 保持 35.7.5，macOS 最低版本保持 12.0；不为扩平台升级或迁移既有数据格式。

## 运行前提与功能边界

安装并登录与宿主系统匹配的 Git、Codex / Claude CLI。应用不内置这些 CLI；Windows 支持原生可执行文件与 npm `.cmd` 启动器，不自动使用 WSL，也不跨 WSL 和 Windows 转换仓库、登录或会话路径。

Windows 的任务提示词通过标准输入发送，不把多行任务拼进批处理命令行；Claude 文本请求还要求 CLI 支持 `--system-prompt-file`，用独立临时文件传入系统指令，并在请求结束后清理。其他普通参数仍按原样转义，多行批处理参数会拒绝执行而非尝试不安全转义。

普通对话、需求拆解、未选择角色的任务与人工验收继续使用原流程。质量门禁在 Windows 使用 `cmd.exe`，在 macOS / Linux 使用 `/bin/sh`，请按宿主系统配置命令。Windows 没有与 `sh -n` 等价的纯语法检查，预检只提示，绝不提前执行门禁。停止 Windows 任务使用系统 `taskkill /t /f` 结束进程树；进程可能被强制终止，请核对保留的 Worktree 后再重试。

**普通任务的 Worktree 不是安全沙箱。** macOS 保留原有 `sandbox-exec` 写入约束；Windows / Linux 的普通 agent 仍保留 CLI 自身的安全策略，不添加关闭其内层沙箱的参数。门禁、角色获准命令另走原生写入隔离。仅执行可信仓库、任务和门禁。

### 受控执行实现与验收状态

macOS 保留现有 Seatbelt 实现。新平台已新增角色 CLI、获准命令及受限团队 Git 的适配入口，不再以“非 macOS”作为唯一拒绝条件；但原生后端、权限探测或回收校验不通过时仍明确拒绝。**新增实现不等于已完成所有系统的真机验收。** macOS 上的单测、模拟回执或 Go 交叉编译不能证明 Windows / Linux 的内核边界已通过。

- **Linux**：使用锁定的 `@anthropic-ai/sandbox-runtime`，由 bubblewrap、seccomp 和宿主网络代理执行隔离，并附加私有 IPC / UTS 命名空间。需要系统 `bubblewrap`、`socat`、`ripgrep`、可用用户命名空间以及随包分发的对应架构 seccomp helper。缺少 seccomp 时不接受“仍可运行但不限制 Unix socket”的降级。源码运行需要 Node.js 22.12+；安装包使用 Electron 内置 Node。应用不会自动安装系统包或改内核策略。
- **Windows**：随包分发同架构 Go 原生助手，使用 LPAC AppContainer 与不可 breakaway 的 Job Object；在恢复子进程前检查真实 token、读写权限和后代约束。应用须以普通用户权限运行。仅支持能核验的本机固定 NTFS 路径及同架构原生 CLI；不自动提权、建立 loopback 豁免或改用 WSL。CLI、Node 和 Git 应位于可安全管理的独立用户级目录，不开放整个用户目录、磁盘根目录或所有应用包权限来兼容安装。重解析点、硬链接、非标准运行布局等可能明确拒绝，实际范围以原生测试为准。
- **Windows 私有存储**：团队配置及加密凭据文件通过原生 owner / DACL、句柄身份、独占锁、CAS 和原子替换处理，不再把 POSIX `0600` 当作 Windows 安全证明。已有不安全 ACL 不会被静默修复。若收到提交或耐久性不确定的结果，应先重新读取核对，不可自动重放保存。

新平台受限 Git 不直接把共享 `.git` 设为可写。Git 和 hooks 在私有元数据中执行，原对象作为只读输入；宿主校验对象内容、任务 refs、索引、Worktree 指针和原始快照后，只发布明确获准的新对象与本任务元数据。Windows 使用原生 ACL 回执衔接合法的权限变更时间戳，不能跳过源文件身份、内容、权限或并发检查；无有效回执、后代未清理、回收中断或源权限变化时保留现场并阻止发布。初期建议 Windows 同仓库受控流程使用并发 1，避免并发 ACL 变更触发严格的冲突保护；不把这种拒绝描述为并行能力已验收。

受限 Git 首版会拒绝无法等价保留的复杂配置，包括 config include / conditional include、相对 hooksPath、reftable、split / sparse / v4 index、submodule index、既存 alternates、grafts / replace refs、浅仓库写入和未知元数据布局。hooks 不被跳过；访问未授权运行时、签名工具或本机服务时可能失败。失败及部分发布日志保留，不自动重新执行 hook。详细协议与 Windows 限制见 [`native/windows-helper/README.md`](../native/windows-helper/README.md)。

Windows 的隔离参数和回执输入列表仍受原生命令行长度限制；超过上限时在启动前明确拒绝，不把逻辑上的文件数上限当作可保证装入命令行的容量。初版没有大请求分块传输。源码布局、pnpm 链接目录、后台遗留的无效 SID ACE、CLI 认证方式及本机代理等均须按原生限制核验，不以减少保护来兼容。

受控 Claude 需要声明支持 `--system-prompt-file`；长指令放入临时文件，Codex 长指令写入其独立临时配置，避免依赖原生命令行承载完整指令。不会因此改写用户原 CLI 配置。Linux 模型网络仅允许内置模型服务及当前已核验路由的域名；未声明的重定向会失败，不自动扩大权限。Windows AppContainer 不保证本机 HTTP / SOCKS 模型或代理可用；不以广泛 loopback 豁免解决兼容问题。

桌面应用的防休眠使用 Electron `powerSaveBlocker`；关闭主窗口后保留托盘后台运行，可通过托盘恢复或退出。Linux 需要桌面环境支持系统托盘；GNOME 等环境可能需要 AppIndicator 扩展。合盖、手动休眠和退出应用不保证继续执行。

系统凭据使用 Electron `safeStorage`：macOS 钥匙串、Windows 用户级 DPAPI、Linux 的系统密钥服务。Linux 需要已解锁的 Secret Service / KWallet 等后端；`basic_text` 或不可用的加密后端会拒绝保存，不退回明文。应用加密文件不用于跨系统迁移，请在新系统重新登录或配置凭据。

历史应用标识 `com.nightshift.desktop`、`NightShift` 用户数据目录、IPC 和分支命名保持不变。默认数据目录：

- macOS：`~/Library/Application Support/NightShift/`。
- Windows：`%APPDATA%\NightShift\`。
- Linux：`$XDG_CONFIG_HOME/NightShift/`，未配置时为 `~/.config/NightShift/`。

迁移或升级前退出应用并备份整个目录，包括 `nightshift-state.json.parts/` 和备份文件。自定义 profile 不被重定向。

## 本地打包

从仓库根目录安装依赖；推荐 Node.js 22 LTS：

```sh
npx --yes pnpm@10.34.10 install --frozen-lockfile
npm run test:platform
npm run test:isolation
npm run dist:desktop
```

`dist:desktop` 默认仅生成当前宿主系统 / 架构的包。也可以明确选择目标，推荐在对应操作系统执行：

```sh
npm run dist:mac             # macOS x64 与 ARM64
npm run dist:mac-intel       # 仅 Intel；保留原入口
npm run dist:mac-arm64       # 仅 Apple Silicon
npm run dist:win             # Windows x64 与 ARM64
npm run dist:linux           # Linux x64 与 ARM64
npm run dist:desktop -- --win --arm64
npm run dist:desktop -- --linux --x64
```

所有命令都会先生成离线渲染资源，再执行 Electron Builder，并显式禁止自动发布。产物位于 `apps/stackharbor-desktop/dist/`，文件名统一为 `StackHarbor-版本-系统-架构.扩展名`，不同架构不相互覆盖。Intel Mac 的一键安装脚本同步使用新文件名；它仍仅用于 macOS，不会自动在其他平台安装。

Windows 从源码启动或打包需要 Go 1.26+；`npm --prefix apps/stackharbor-desktop run build:native` 构建 x64 / ARM64 助手，打包自动包含对应架构。成品不需要额外安装 Go。Linux 的 seccomp 可执行文件从 ASAR 外部读取，不能把仅存在于虚拟 ASAR 文件系统中的路径交给内核执行。

## GitHub Actions

工作流：根目录 [`.github/workflows/build-desktop.yml`](../../../.github/workflows/build-desktop.yml)。原单平台 `build-mac-intel.yml` 已由它替代，AgentHub 的 `contracts.yml` 不受影响。

触发方式：推送 `main`、推送 `v*` 标签、提交 PR，或在 Actions 页面选择 **Build StackHarbor Desktop → Run workflow**。不需要构建签名密钥，也不需要付费模型或真实 CLI 登录。

构建矩阵包含 macOS / Windows / Linux 的 x64 与 ARM64 六个任务。macOS 使用 Intel 与 ARM64 runner 分别构建；Windows、Linux 的 ARM64 安装包在 x64 runner 上交叉生成，执行的测试仍是 runner 本机架构，须另做 ARM64 真机验收。

每组先安装锁定依赖、运行 `test:platform`，覆盖原样 CLI 参数、超时、输出上限、进程树停止、防休眠、系统凭据及临时 Git 任务到快进验收的闭环。Windows 还实际验证 `.cmd` 启动器。macOS / Linux 另运行现有完整桌面单测；旧测试中依赖 POSIX shell、权限位和链接的部分不作为 Windows 回归。

新增 `test:isolation` 包含实际内核允许 / 拒绝访问、后代写入拒绝、真实恶意 Git hook 与验收闭环，以及 Linux abstract Unix socket 探测。macOS 运行时只执行平台无关的策略、回执协议及暂存发布单测，跳过的新平台内核案例不计为通过。Windows CI 只在一次性标准用户和工具副本中运行原生测试，随后删除测试账号；该 CI 脚本禁止在普通本机直接运行，不修改开发者现有账号或系统安装的工具权限。

三个系统均运行隔离的 `test:ui`、`test:chat-ui`、`test:task-cleanup`，Linux 使用 Xvfb。测试不连接用户 profile，也不启动付费模型。完整 `test:electron` 仍保留为独立命令；其现有主题对比度限制见桌面 README，本次未修改颜色或降低阈值，不把它列为已通过的 CI 检查。

成功后在对应运行底部的 **Artifacts** 下载 `StackHarbor-mac-x64`、`StackHarbor-mac-arm64`、`StackHarbor-win-x64`、`StackHarbor-win-arm64`、`StackHarbor-linux-x64` 或 `StackHarbor-linux-arm64`；保留 14 天。缺少产物会使任务失败。工作流仅有仓库只读权限，不发布 Release、不自动安装、不签名或公证；正式对外发行前需要另行配置并验证 Apple / Windows 代码签名。

未签名包可能被 Gatekeeper 或 SmartScreen 提醒。只运行来源可确认的产物；macOS 上的首次打开说明仍见桌面 README。AppImage 需执行权限及发行版要求的 FUSE 运行库，也可选择 DEB 或 tar.gz。不要为启动应用关闭 Electron 沙箱或系统安全策略。
