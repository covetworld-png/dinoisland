#!/usr/bin/env bash
# 启动本地会议说话人标注服务（默认 127.0.0.1:8765）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEFAULT_PYTHON="/Users/robo/Documents/deepseek-harness/default-workspace/.venv/bin/python"
PYTHON_BIN="${PYTHON_BIN:-${DEFAULT_PYTHON}}"

if [[ ! -x "${PYTHON_BIN}" ]]; then
  echo "错误：推理 Python 不存在或不可执行：${PYTHON_BIN}" >&2
  echo "可通过环境变量 PYTHON_BIN 指定新推理 .venv 的 python 路径。" >&2
  exit 1
fi

cd "${PROJECT_DIR}"

if [[ -n "${LOG_FILE:-}" ]]; then
  mkdir -p "$(dirname "${LOG_FILE}")"
  exec >> "${LOG_FILE}" 2>&1
fi

exec "${PYTHON_BIN}" -B "${PROJECT_DIR}/server/app.py" "$@"
