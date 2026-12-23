#!/usr/bin/env bash
set -euo pipefail

workspace_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$workspace_root"
desktop_dist="apps/stackharbor-desktop/dist"

echo "=== StackHarbor（归栈）构建脚本 (macOS 12+ Intel x64) ==="

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "提示: 当前不是 macOS 系统。请在目标 Intel Mac 上运行本脚本生成 .dmg 安装包。"
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未检测到 Node.js，请先安装 Node.js 20.19+ (https://nodejs.org/ 或 brew install node)"
  exit 1
fi

echo "[1/4] 安装依赖 (Electron 35.7.5 - 完整支持 macOS 12 Monterey Intel)..."
npx --yes pnpm@10.34.10 install --frozen-lockfile

echo "[2/4] 运行核心守护进程与五道防线单元测试..."
npm run test:desktop

echo "[3/4] 打包 macOS Intel (x64) .dmg 与 .zip 安装包..."
npm run dist:mac-intel

echo "[4/4] 构建完成！安装包位于:"
ls -lh "$desktop_dist"/StackHarbor-*-mac-intel-x64.dmg "$desktop_dist"/StackHarbor-*-mac.zip

read -r -p "是否立即安装 StackHarbor.app 到 /Applications 并解除首次隔离提示? [y/N] " REPLY
if [[ "${REPLY:-n}" =~ ^[Yy]$ ]]; then
  rm -rf "/Applications/StackHarbor.app"
  cp -R "$desktop_dist/mac/StackHarbor.app" "/Applications/StackHarbor.app"
  xattr -cr "/Applications/StackHarbor.app" || true
  echo "已安装到 /Applications/StackHarbor.app，正在启动..."
  open "/Applications/StackHarbor.app"
fi
