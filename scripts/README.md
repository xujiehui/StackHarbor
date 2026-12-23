# 工作区脚本

所有命令均从仓库根目录运行。脚本不依赖外层文件夹的旧名称。

## StackHarbor 桌面端

- `npm run build:desktop`：调用桌面端自己的 `build/renderer.cjs`，生成离线渲染资源。
- `npm run dist:mac-intel`：调用桌面端 Electron 打包，不安装应用。
- `npm run install:mac-intel`：运行本目录的 `build-and-install-mac-intel.sh`，依次安装锁定依赖、测试、打包，最后询问是否复制到 `/Applications/StackHarbor.app`。
- 根目录 `build-and-install-mac-intel.sh` 仅保留为旧入口，转发到同一实现。

安装脚本也可通过 `bash scripts/build-and-install-mac-intel.sh` 调用。不要在普通检查中调用安装入口；完整打包和安装应由用户主动执行。

## AgentHub 契约与 Mock

- `npm run check:api`：校验 `docs/openapi.yaml` 与 Go admission 词汇。
- `npm run check:migrations`：检查数据库迁移文件约定。
- `npm run test:contracts`：运行本目录的 `*.test.mjs`，包含架构边界和 Mock 行为检查。
- `npm run mock` 或 `make mock`：使用 `mock-server.mjs` 和 `mock-fixtures.mjs`，仅监听 `127.0.0.1:8787`，不启动真实 Agent。

Go、数据库与生成契约的命令集中在根目录 `Makefile`；详细前提见 [AgentHub 开发说明](../docs/agenthub.md)。
