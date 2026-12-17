#!/bin/sh
# 本地启动（非 Docker）：拉起 Go 签名器 + Go 后端。
# 生产推荐 docker-entrypoint.sh（含 openhongguo-signer so 签名 + hongguo-fetch）。
/app/hongguo-signer/hongguo-signer &
SIGNER_PID=$!
echo "[start] hongguo-signer pid=$SIGNER_PID"

if [ -x ./veyra-backend ]; then
  exec ./veyra-backend
elif [ -x go/veyra-backend ]; then
  exec go/veyra-backend
else
  echo "[start] 未找到 veyra-backend，请先构建：cd go && go build -o veyra-backend ." >&2
  exit 1
fi
