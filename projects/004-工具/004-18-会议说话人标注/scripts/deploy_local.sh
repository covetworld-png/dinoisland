#!/usr/bin/env bash
# 将妙计（会议说话人标注）正式服务部署到 mini 内置盘并注册 LaunchAgent。
#
# 为什么不用 /Volumes/TQP4000 直接运行：
# macOS 隐私权限（TCC）会拦截 launchd 启动的进程访问外置卷（Operation not permitted）。
# 因此源码仍在仓库 projects/004-工具/004-18-会议说话人标注/ 维护，正式运行目录放在内置盘。
#
# 用法：
#   bash scripts/deploy_local.sh
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="/Users/robo/services/meeting-speaker"
PLIST_NAME="com.dinoisland.meeting-speaker.plist"
PLIST_DST="/Users/robo/Library/LaunchAgents/${PLIST_NAME}"
SRC_WORKSPACE="/Users/robo/Documents/deepseek-harness/default-workspace"
VENV_PYTHON="${TARGET_DIR}/.venv/bin/python"

if [[ ! -x "${VENV_PYTHON}" ]]; then
  echo "[准备] 克隆推理 venv 到内置盘（避免 launchd 访问 ~/Documents 被 TCC 拦截）"
  cp -Rc "${SRC_WORKSPACE}/.venv" "${TARGET_DIR}/.venv" 2>/dev/null || cp -R "${SRC_WORKSPACE}/.venv" "${TARGET_DIR}/.venv"
fi
if [[ ! -d "${TARGET_DIR}/ms_cache/models" ]]; then
  echo "[准备] 克隆模型缓存到内置盘"
  cp -Rc "${SRC_WORKSPACE}/work/ms_cache" "${TARGET_DIR}/ms_cache" 2>/dev/null || cp -R "${SRC_WORKSPACE}/work/ms_cache" "${TARGET_DIR}/ms_cache"
fi
if [[ ! -x "${VENV_PYTHON}" ]]; then
  echo "错误：推理 Python 不存在：${VENV_PYTHON}" >&2
  exit 1
fi

echo "[1/5] 同步运行代码 -> ${TARGET_DIR}"
mkdir -p "${TARGET_DIR}/deploy" "${TARGET_DIR}/data/runtime"
rsync -a --delete \
  --exclude='__pycache__/' \
  "${PROJECT_DIR}/index.html" \
  "${PROJECT_DIR}/css" \
  "${PROJECT_DIR}/js" \
  "${PROJECT_DIR}/web" \
  "${PROJECT_DIR}/server" \
  "${TARGET_DIR}/"
mkdir -p "${TARGET_DIR}/scripts"
rsync -a "${PROJECT_DIR}/scripts/start.sh" "${PROJECT_DIR}/scripts/preload_job.py" "${TARGET_DIR}/scripts/"

echo "[2/5] 生成正式配置"
"${VENV_PYTHON}" - "${PROJECT_DIR}/config.example.json" "${TARGET_DIR}/deploy/prod.local.json" "${TARGET_DIR}" <<'PY'
import json, sys
src, dst, target = sys.argv[1], sys.argv[2], sys.argv[3]
cfg = json.load(open(src, encoding="utf-8"))
cfg["host"] = "127.0.0.1"
cfg["extraHosts"] = ["10.241.11.11"]
cfg["port"] = 8765
cfg["runtimeDir"] = target + "/data/runtime"
cfg["pythonBin"] = target + "/.venv/bin/python"
cfg["modelscopeCache"] = target + "/ms_cache"
with open(dst, "w", encoding="utf-8") as f:
    json.dump(cfg, f, ensure_ascii=False, indent=2)
    f.write("\n")
PY
chmod 600 "${TARGET_DIR}/deploy/prod.local.json"

echo "[3/5] 安装 LaunchAgent -> ${PLIST_DST}"
cp "${PROJECT_DIR}/deploy/${PLIST_NAME}" "${PLIST_DST}"
plutil -lint "${PLIST_DST}" >/dev/null
launchctl bootout "gui/$(id -u)/com.dinoisland.meeting-speaker" 2>/dev/null || true

echo "[4/5] 启动常驻服务"
launchctl bootstrap "gui/$(id -u)" "${PLIST_DST}"
sleep 3

echo "[5/5] 健康检查"
curl -fsS --max-time 10 http://127.0.0.1:8765/api/health | "${VENV_PYTHON}" -c 'import json,sys; d=json.load(sys.stdin); assert d["ok"], d; print("loopback health: OK")'
if lsof -nP -iTCP:8765 -sTCP:LISTEN | grep -q "10.241.11.11:8765"; then
  curl -fsS --max-time 10 http://10.241.11.11:8765/api/health | "${VENV_PYTHON}" -c 'import json,sys; d=json.load(sys.stdin); assert d["ok"], d; print("easytier health: OK")'
else
  echo "警告：未检测到 10.241.11.11:8765 监听（EasyTier 未连接？）" >&2
fi
echo "本地常驻部署完成。"
