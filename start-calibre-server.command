#!/bin/bash
# 双击启动 WikiReader 离线转换服务（Calibre 引擎），然后自动打开 Chrome。
cd "$(dirname "$0")" || exit 1
export PATH="/Applications/calibre.app/Contents/MacOS:$PATH"
exec python3 calibre_server.py "$@"
