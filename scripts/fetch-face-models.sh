#!/usr/bin/env bash
# Downloads the InsightFace buffalo_l pack and keeps only the two models the
# face-verification engine needs (SCRFD detector + ArcFace R50 recognizer).
#
#   backend/scripts/fetch-face-models.sh /srv/luma/models/buffalo_l
#
# Then set FACE_MODELS_DIR to that directory. Idempotent: does nothing when
# both files already exist.
set -euo pipefail

URL="https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip"
FILES="det_10g.onnx w600k_r50.onnx"

if [ $# -ne 1 ]; then
  echo "usage: $0 <models-dir>" >&2
  exit 2
fi
DIR="$1"
mkdir -p "$DIR"

sha() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi
}

report() {
  for f in $FILES; do
    sha "$DIR/$f"
    ls -l "$DIR/$f" | awk '{ printf "  size: %s bytes\n", $5 }'
  done
}

if [ -s "$DIR/det_10g.onnx" ] && [ -s "$DIR/w600k_r50.onnx" ]; then
  echo "models already present in $DIR"
  report
  exit 0
fi

command -v curl >/dev/null 2>&1 || { echo "curl is required" >&2; exit 1; }
command -v unzip >/dev/null 2>&1 || { echo "unzip is required" >&2; exit 1; }

ZIP="$DIR/buffalo_l.zip.part"
trap 'rm -f "$ZIP"' EXIT

echo "downloading $URL"
curl -fsSL --retry 3 --connect-timeout 30 -o "$ZIP" "$URL"

for f in $FILES; do
  # -j: drop any folder inside the zip; -o: overwrite a stale partial file.
  unzip -j -o "$ZIP" "*$f" -d "$DIR" >/dev/null
  [ -s "$DIR/$f" ] || { echo "missing $f in archive" >&2; exit 1; }
done

rm -f "$ZIP"
echo "models in $DIR:"
report
