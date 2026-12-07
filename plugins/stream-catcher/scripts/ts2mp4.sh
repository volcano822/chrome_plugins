#!/usr/bin/env bash
# 把保存下来的 .ts 转封装成可直接双击播放的 .mp4，并清除 macOS 下载隔离标记。
#
# 用法：
#   ./ts2mp4.sh                     # 处理 ~/Downloads 下所有 .ts
#   ./ts2mp4.sh 文件.ts             # 处理指定文件
#   ./ts2mp4.sh 目录1 目录2         # 处理指定目录下的 .ts
#
# 转封装用 -c copy，不重新编码，画质无损，速度取决于磁盘。
# 需要 ffmpeg：brew install ffmpeg

set -euo pipefail

need_ffmpeg() {
  command -v ffmpeg >/dev/null 2>&1 || {
    echo "✗ 未找到 ffmpeg，先安装：brew install ffmpeg" >&2
    return 1
  }
}

targets=()
if [ "$#" -eq 0 ]; then
  targets+=("$HOME/Downloads")
else
  targets=("$@")
fi

files=()
for t in "${targets[@]}"; do
  if [ -d "$t" ]; then
    while IFS= read -r -d '' f; do files+=("$f"); done < <(find "$t" -maxdepth 1 -type f -name '*.ts' -print0)
  elif [ -f "$t" ]; then
    files+=("$t")
  else
    echo "跳过不存在的路径：$t" >&2
  fi
done

if [ "${#files[@]}" -eq 0 ]; then
  echo "没有找到 .ts 文件"
  exit 0
fi

need_ffmpeg || {
  echo "先清理隔离标记，转码等你装好 ffmpeg 再跑一次。"
  for f in "${files[@]}"; do xattr -d com.apple.quarantine "$f" 2>/dev/null || true; done
  exit 1
}

ok=0
fail=0
for f in "${files[@]}"; do
  # 清掉隔离标记，避免 macOS 弹「无法验证是否包含恶意软件」
  xattr -d com.apple.quarantine "$f" 2>/dev/null || true

  out="${f%.ts}.mp4"
  if [ -e "$out" ]; then
    echo "已存在，跳过：$(basename "$out")"
    continue
  fi

  printf '转封装 %s ... ' "$(basename "$f")"
  if ffmpeg -nostdin -loglevel error -i "$f" -c copy -bsf:a aac_adtstoasc -movflags +faststart "$out"; then
    echo "完成 → $(basename "$out")"
    ok=$((ok + 1))
  else
    echo "失败"
    fail=$((fail + 1))
    rm -f "$out"
  fi
done

echo "----"
echo "成功 ${ok} 个，失败 ${fail} 个"
[ "$fail" -eq 0 ]