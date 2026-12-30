#!/bin/bash
# 双击启动 WikiReader 离线转换服务（Calibre 引擎），并在浏览器打开 http://127.0.0.1:8788。
#
# 为什么不能只写 `exec python3 calibre_server.py`：
#   Finder 双击 .command 时 Shell 的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，
#   `python3` 是系统自带的 3.9（没有 beautifulsoup4 / lxml），服务会在 import
#   阶段直接退出——看起来就是「Mac 端不能用了」。
#   这里显式挑选一个装好依赖的 Python；都没有就自动建 .venv 并安装依赖。
set -u
cd "$(dirname "$0")" || exit 1

export PATH="/Applications/calibre.app/Contents/MacOS:/opt/homebrew/bin:/usr/local/bin:$HOME/.pyenv/shims:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
LOG_DIR="$HOME/Library/Logs/WikiReader"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/server.log"

has_deps() { [ -n "${1:-}" ] && [ -x "$1" ] && "$1" -c "import bs4, lxml" >/dev/null 2>&1; }

# 找「已经装了 beautifulsoup4 + lxml」的 Python（同时绕开需要图形会话的 pyenv shim）
find_python() {
  local cand
  for cand in "${WIKI_READER_PYTHON:-}" "$PWD/.venv/bin/python3" "$HOME"/.pyenv/versions/*/bin/python3; do
    if has_deps "$cand"; then echo "$cand"; return 0; fi
  done
  for cand in "$(command -v python3 2>/dev/null)" /opt/homebrew/bin/python3 /usr/local/bin/python3; do
    if has_deps "$cand"; then echo "$cand"; return 0; fi
  done
  return 1
}

PY="$(find_python || true)"
if [ -z "$PY" ]; then
  # 没有任何解释器带依赖：在项目内建 .venv 并安装（只有这一步需要联网）
  BASE="$(command -v python3 2>/dev/null || echo /usr/bin/python3)"
  echo "未找到已安装 beautifulsoup4/lxml 的 Python，正在创建 .venv（${BASE}）…"
  if "$BASE" -m venv .venv >/dev/null 2>&1 \
     && ./.venv/bin/python3 -m pip install -q --upgrade pip >/dev/null 2>&1 \
     && ./.venv/bin/python3 -m pip install -q beautifulsoup4 lxml >/dev/null 2>&1; then
    PY="$(find_python || true)"
  fi
fi

if [ -z "$PY" ]; then
  {
    echo "WikiReader 启动失败：没有可用的 Python（需要 beautifulsoup4 与 lxml）。"
    echo "请安装依赖：pip3 install beautifulsoup4 lxml   或安装 pyenv 后 pip install beautifulsoup4 lxml"
    echo "然后重新双击本文件。日志：$LOG_FILE"
  } | tee -a "$LOG_FILE"
  if [ -t 0 ]; then read -r -n 1 -p "按任意键关闭…"; echo; fi
  exit 1
fi

echo "使用 Python：$PY"
echo "日志：$LOG_FILE"

# 8788 上已有本服务在跑？先停掉旧实例，避免「Address already in use」
# （只杀真正监听 8788 的 calibre_server.py，不影响其它端口的进程）
if [ -z "${WIKI_READER_KEEP_OLD:-}" ]; then
  OLD_PID="$(lsof -ti tcp:8788 -sTCP:LISTEN 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && ps -p "$OLD_PID" -o command= 2>/dev/null | grep -q "calibre_server.py"; then
    echo "检测到旧服务（PID ${OLD_PID}），正在重启…"
    kill $OLD_PID 2>/dev/null || true
    sleep 1
  fi
fi

echo "===== $(date '+%Y-%m-%d %H:%M:%S') 启动 WikiReader（${PY}） =====" >> "$LOG_FILE"
nohup "$PY" -u calibre_server.py "$@" >> "$LOG_FILE" 2>&1 &
SERVER_PID=$!
disown "$SERVER_PID" 2>/dev/null || true
echo "$SERVER_PID" > "$LOG_DIR/server.pid"
# 等服务真正开始监听后再打开浏览器，避免双击后打开的是「无法连接」页面。
# 端口从参数里解析（默认 8788）。
PORT=8788
prev=""
for arg in "$@"; do
  case "$prev" in --port) PORT="$arg" ;; esac
  case "$arg" in --port=*) PORT="${arg#--port=}" ;; esac
  prev="$arg"
done
for _ in $(seq 1 40); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
  if lsof -ti tcp:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then break; fi
  sleep 0.25
done
if ! kill -0 "$SERVER_PID" 2>/dev/null; then
  echo "WikiReader 启动失败，最近日志："
  tail -n 25 "$LOG_FILE"
  if [ -t 0 ]; then read -r -n 1 -p "按任意键关闭…"; echo; fi
  exit 1
fi
tail -n 8 "$LOG_FILE"
echo "WikiReader 已在后台运行（PID ${SERVER_PID}）。关闭：kill $(cat "$LOG_DIR/server.pid")"
