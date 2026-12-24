# StackHarbor

**StackHarbor（归栈）** 是 AI 研发任务调度与交付工作台。本仓库保留可运行的 Electron 桌面端，以及独立开发中的 AgentHub Web / Go 工程骨架。

两者共享 pnpm 工作区和锁文件，但不共享执行引擎、安装包或用户数据。AgentHub 目前仍是 Wave 0 契约与 Mock，不会启动真实 Agent，也不是桌面端的运行依赖。

[查看本次功能更新、升级前备份说明和验证记录](StackHarbor-Verification.md)

使用完整源码包时，解压后在含本文件的目录中直接执行下列命令。再次从 GitHub 克隆会得到上游版本。

```bash
npx --yes pnpm@10.34.10 install --frozen-lockfile
npm start
```

## 目录与模块边界

- [`apps/stackharbor-desktop`](apps/stackharbor-desktop/README.md)：StackHarbor Electron 应用，面向 macOS 12+ Intel。
- [`apps/web`](apps/web)：AgentHub Web 工程骨架，尚未提供实际页面。
- [`packages`](packages)：AgentHub 的 `core`、`ui`、`views` 和共享 ESLint 规则。
- [`server`](server)：AgentHub Go 模块、CLI、执行接口和 PostgreSQL 迁移。
- [`docs`](docs/README.md)：工作区文档导航、AgentHub API 与 Daemon 协议。
- [`scripts`](scripts/README.md)：构建安装、契约校验和 Mock 脚本。

桌面端内部保留 `src/`、`tests/`、`build/`、`preview/`、`specs/`；规划和评审资料统一放在 [`apps/stackharbor-desktop/docs/`](apps/stackharbor-desktop/docs/README.md)。`dist/`、`node_modules/` 和生成文件不作为源码维护。

## 快速开始

克隆仓库后，在仓库根目录运行：

```bash
git clone https://github.com/xujiehui/StackHarbor.git stackharbor
cd stackharbor
npx --yes pnpm@10.34.10 install --frozen-lockfile
npm start
```

安装依赖需要 Node.js 20.19+，推荐 Node.js 22 LTS。桌面运行和打包目标为 macOS 12+ Intel；只有 AgentHub 的 Go 检查与 CLI 需要 Go 1.26，数据库集成测试另需 PostgreSQL 17。

## 桌面端构建与安装

```bash
npm run build:desktop        # 生成桌面端本地渲染资源
npm run dist:mac-intel       # 生成 DMG 和 ZIP
npm run install:mac-intel    # 安装依赖、测试、打包，再询问是否安装
```

安装包输出到 `apps/stackharbor-desktop/dist/`。构建安装脚本位于 `scripts/build-and-install-mac-intel.sh`；原 `./build-and-install-mac-intel.sh` 仍可使用，转发到同一脚本。安装前会询问，不在项目整理或普通验证时自动安装。

## 测试与开发检查

```bash
npm run test:desktop     # 桌面端单元与集成测试
npm run test:contracts   # AgentHub JS 契约及架构测试
npm test                 # 依次运行以上两组
make check               # Go、TypeScript、Lint、生成契约及测试
make mock                # AgentHub Mock：http://127.0.0.1:8787
```

真实 CLI、Electron 冒烟测试和数据库检查的前提条件分别见[桌面端说明](apps/stackharbor-desktop/README.md)和 [AgentHub 开发说明](docs/agenthub.md)。普通回归不应调用付费模型、启动真实项目任务或推送远程。

## 命名与兼容约定

- 仓库目录为 `stackharbor`，根包名为 `stackharbor-workspace`，桌面包名为 `stackharbor-desktop`。
- 桌面应用标识 `com.nightshift.desktop`、历史 `NightShift` 数据目录、状态文件、IPC 与受管理 Git 分支前缀保持不变，不因工程更名改写已有任务或凭据。
- AgentHub 的 `@multica/*` 包名、Go 模块与协议命名保持原样；它们是独立子项目的内部接口，不在本次整理中迁移。
