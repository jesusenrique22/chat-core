#!/usr/bin/env bash
set -euo pipefail

# Convierte los audios .m4a del panel a PCM 48 kHz estéreo 16-bit LE y los sube a R2
# bajo el prefijo `llamadas-sounds/*.pcm` para que `call-media-engine` los inyecte al SFU.

SOUNDS_DIR="${1:-/Users/smart/dev/ticketsotravez/public/sounds}"
BUCKET="${2:-maracaibo}"
ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-f284cf099d76922cf6981a8425350f7b}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

CLIPS=(
  "aviso-llamada-manana"
  "aviso-llamada-tarde"
  "aviso-llamada-noche"
  "aviso-llamada-polimaracaibo"
  "despedida-llamada-manana"
  "despedida-llamada-tarde"
  "despedida-llamada-noche"
  "espera-llamada-polimaracaibo"
)

for clip in "${CLIPS[@]}"; do
  src="${SOUNDS_DIR}/${clip}.m4a"
  dst="${TMP_DIR}/${clip}.pcm"
  if [[ ! -f "$src" ]]; then
    echo "⚠️  Omitido (no existe): $src"
    continue
  fi
  if command -v ffmpeg >/dev/null 2>&1; then
    ffmpeg -y -v error -i "$src" -f s16le -acodec pcm_s16le -ar 48000 -ac 2 "$dst"
  elif command -v afconvert >/dev/null 2>&1; then
    afconvert -f caff -d LEI16@48000 -c 2 "$src" "${TMP_DIR}/${clip}.caf"
    # Extraer PCM crudo vía python/afconvert a WAVE y quitar header de 44 bytes
    afconvert -f WAVE -d LEI16@48000 -c 2 "$src" "${TMP_DIR}/${clip}.wav"
    python3 -c "
import wave, sys
with wave.open(sys.argv[1], 'rb') as w:
    data = w.readframes(w.getnframes())
with open(sys.argv[2], 'wb') as f:
    f.write(data)
" "${TMP_DIR}/${clip}.wav" "$dst"
  else
    echo "❌ Requiere ffmpeg o afconvert"
    exit 1
  fi
  size=$(wc -c < "$dst" | tr -d ' ')
  echo "⬆️  Subiendo llamadas-sounds/${clip}.pcm (${size} bytes) -> R2:${BUCKET}"
  CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID" npx wrangler r2 object put "${BUCKET}/llamadas-sounds/${clip}.pcm" --file "$dst" --content-type "application/octet-stream" --remote
done

echo "✅ Audios PCM 48 kHz subidos correctamente a R2:${BUCKET}/llamadas-sounds/"
