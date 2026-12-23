# 文档导航

## StackHarbor 桌面端

- [使用、授权、测试与安装](../apps/stackharbor-desktop/README.md)
- [桌面端规划与评审资料](../apps/stackharbor-desktop/docs/README.md)
- [AI 团队与能力中心规格](../apps/stackharbor-desktop/specs/ai-team-capabilities/requirements.md)

桌面端规划归属应用自己的 `docs/`，功能规格保留在 `specs/`；它们不作为 AgentHub 的实现或验收依据。

## AgentHub 工程骨架

- [Wave 0 开发说明与当前边界](agenthub.md)
- [OpenAPI 契约](openapi.yaml)
- [Daemon 通信协议](daemon-protocol.md)

这些契约仍使用原路径，避免影响生成脚本、Go 检查与 CI。AgentHub 尚未提供真实任务执行或独立桌面构建。

## 工程入口

- [工作区说明](../README.md)
- [构建、校验与 Mock 脚本](../scripts/README.md)
