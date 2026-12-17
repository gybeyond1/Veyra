#!/bin/sh
# 本地启动（非 Docker）：拉起签名器 + Go 后端。路径按脚本所在目录解析，不写死 /app。
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SIGNER=""
for cand in "$DIR/hongguo-signer/hongguo-signer" /opt/signer/bin/openhongguo-signer /app/hongguo-signer/hongguo-signer; do
  if [ -x "$cand" ]; then SIGNER="$cand"; break; fi
done
if [ -n "$SIGNER" ]; then
  "$SIGNER" &
  echo "[start] signer pid=$! ($SIGNER)"
else
  echo "[start] !! 未找到签名器，取流会失败" >&2
fi
for cand in "$DIR/veyra-backend" "$DIR/go/veyra-backend" /app/veyra-backend; do
  if [ -x "$cand" ]; then exec "$cand"; fi
done
echo "[start] 未找到 veyra-backend，请先构建：cd go && go build -o veyra-backend ." >&2
exit 1
