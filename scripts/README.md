# 工作区脚本

所有命令均从仓库根目录运行。脚本不依赖外层文件夹的旧名称。

## StackHarbor 桌面端

- `npm run build:desktop`：调用桌面端自己的 `build/renderer.cjs`，生成离线渲染资源。
- `npm run dist:desktop`：调用 Electron Builder，为当前系统 / 架构打包，不安装或发布应用；例如 `npm run dist:desktop -- --win --arm64` 可指定目标。
- `npm run dist:mac` / `npm run dist:win` / `npm run dist:linux`：分别生成该系统 x64 / ARM64 的安装包与归档。请在对应系统运行，详细前提见[平台说明](../apps/stackharbor-desktop/docs/platforms.md)。
- `npm run dist:mac-intel` / `npm run dist:mac-arm64`：分别只打包 Intel Mac / Apple Silicon。
- `npm run test:platform`：不调用真实模型的进程、系统凭据、防休眠及临时 Git 闭环回归，可在三个桌面系统运行。
- `npm run install:mac-intel`：运行本目录的 `build-and-install-mac-intel.sh`，依次安装锁定依赖、测试、打包，最后询问是否复制到 `/Applications/StackHarbor.app`。
- 根目录 `build-and-install-mac-intel.sh` 仅保留为旧入口，转发到同一实现。

安装脚本也可通过 `bash scripts/build-and-install-mac-intel.sh` 调用。不要在普通检查中调用安装入口；完整打包和安装应由用户主动执行。

GitHub Actions 的 `.github/workflows/build-desktop.yml` 使用同一套打包命令，上传安装包到 Artifacts，不自动安装应用、签名或创建 Release。

## AgentHub 契约与 Mock

- `npm run check:api`：校验 `docs/openapi.yaml` 与 Go admission 词汇。
- `npm run check:migrations`：检查数据库迁移文件约定。
- `npm run test:contracts`：运行本目录的 `*.test.mjs`，包含架构边界和 Mock 行为检查。
- `npm run mock` 或 `make mock`：使用 `mock-server.mjs` 和 `mock-fixtures.mjs`，仅监听 `127.0.0.1:8787`，不启动真实 Agent。

Go、数据库与生成契约的命令集中在根目录 `Makefile`；详细前提见 [AgentHub 开发说明](../docs/agenthub.md)。
