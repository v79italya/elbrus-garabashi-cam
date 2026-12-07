export interface ScriptConfig {
  intervalMinutes: number;
  durationSeconds: number;
  outputDir: string;
  photoSlideSeconds?: number;
  retentionDays?: number;
}

export const CAMERA_INFO = {
  number: 4,
  title: 'Станция «Гарабаши». Вид на Эльбрус',
  elevation: '3847 м',
  sourcePageUrl: 'https://resort-elbrus.ru/webcams',
  broadcastUrl: 'https://140868.edgevideo.ru/broadcasts/140868_372702',
  fallbackStreamUrl: 'https://140868.edgevideo.ru/streams/140868_735597/playlist.m3u8',
  refererHeader: 'https://140868.edgevideo.ru/',
};

export function generatePythonScript(cfg: ScriptConfig): string {
  const slideSec = cfg.photoSlideSeconds ?? 2;
  const retentionDays = cfg.retentionDays ?? 4;
  return `#!/usr/bin/env python3
"""
Круглосуточный автозахват камеры №4 курорта Эльбрус:
«Станция «Гарабаши». Вид на Эльбрус 3847 м»

Функции:
  1. Каждые ${cfg.intervalMinutes} мин (:00, :20, :40) сохраняет ${cfg.durationSeconds}-секундное MP4-видео и JPG-скриншот
  2. Раз в сутки (после 00:00) собирает 2 итоговых суточных файла:
     - elbrus_video_YYYY-MM-DD.mp4  (склейка всех видео за сутки -> 12 мин)
     - elbrus_photos_YYYY-MM-DD.mp4 (слайд-шоу из всех фото по ${slideSec} сек на кадр -> 2 мин 24 сек)
  3. Хранит суточные видео не дольше ${retentionDays} суток (максимум ${retentionDays * 2} итоговых видео)

Примеры запуска:
  python3 garabashi_capture.py --daemon              # Работает 24/7: захват + суточная склейка + очистка >${retentionDays} сут
  python3 garabashi_capture.py --once                # Одиночный захват
  python3 garabashi_capture.py --compile-day 2026-12-07 # Собрать оба суточных видео за дату вручную
"""

import argparse
import json
import logging
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path

BROADCAST_URL = "${CAMERA_INFO.broadcastUrl}"
FALLBACK_M3U8 = "${CAMERA_INFO.fallbackStreamUrl}"
REFERER_HEADER = "${CAMERA_INFO.refererHeader}"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

DEFAULT_INTERVAL_MIN = ${cfg.intervalMinutes}
DEFAULT_DURATION_SEC = ${cfg.durationSeconds}
DEFAULT_PHOTO_SLIDE_SEC = ${slideSec}
DEFAULT_RETENTION_DAYS = ${retentionDays}
DEFAULT_OUTPUT_DIR = "${cfg.outputDir}"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("garabashi")


def resolve_stream_url() -> str:
    """Получает актуальную ссылку .m3u8 со страницы трансляции EdgeVideo."""
    req = urllib.request.Request(
        BROADCAST_URL,
        headers={
            "User-Agent": USER_AGENT,
            "Referer": "https://resort-elbrus.ru/",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            html = resp.read().decode("utf-8", errors="ignore")
        match = re.search(r"options\\.multisources\\s*=\\s*(\\[.*?\\]);?", html, re.S)
        if match:
            sources = json.loads(match.group(1))
            if sources and isinstance(sources, list) and sources[0].get("source"):
                return sources[0]["source"]
    except Exception as exc:
        log.warning("Не удалось динамически прочитать m3u8 (%s), использую резервный URL", exc)
    return FALLBACK_M3U8


def capture_once(output_dir: Path, duration_sec: int) -> bool:
    """Сохраняет 10-секундное MP4-видео и JPG-скриншот за один проход ffmpeg."""
    now = datetime.now()
    day_dir = output_dir / now.strftime("%Y-%m-%d")
    day_dir.mkdir(parents=True, exist_ok=True)

    stamp = now.strftime("%Y%m%d_%H%M%S")
    video_path = day_dir / f"garabashi_{stamp}.mp4"
    photo_path = day_dir / f"garabashi_{stamp}.jpg"
    stream_url = resolve_stream_url()

    # Важно: сервер edgevideo.ru возвращает 403 Forbidden без заголовка Referer
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-user_agent", USER_AGENT,
        "-referer", REFERER_HEADER,
        "-rw_timeout", "15000000",
        "-i", stream_url,
        "-t", str(duration_sec), "-c:v", "copy", "-an", "-movflags", "+faststart", str(video_path),
        "-frames:v", "1", "-q:v", "2", str(photo_path),
    ]

    for attempt in range(1, 4):
        try:
            log.info("Попытка %d/3: захват %d сек + фото -> %s", attempt, duration_sec, stamp)
            subprocess.run(cmd, check=True, timeout=duration_sec + 45)
            return True
        except Exception as exc:
            log.error("Ошибка ffmpeg (попытка %d): %s", attempt, exc)
            time.sleep(3)
    return False


def compile_daily_videos(output_dir: Path, date_str: str, slide_sec: int) -> None:
    """Собирает 2 суточных видео за дату: склейку всех видео и слайд-шоу из всех фото."""
    day_dir = output_dir / date_str
    daily_dir = output_dir / "daily"
    daily_dir.mkdir(parents=True, exist_ok=True)

    clips = sorted(day_dir.glob("garabashi_*.mp4"))
    if clips:
        list_file = day_dir / "_concat_videos.txt"
        list_file.write_text("\\n".join(f"file '{c.resolve()}'" for c in clips), encoding="utf-8")
        out_video = daily_dir / f"elbrus_video_{date_str}.mp4"
        subprocess.run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "concat", "-safe", "0", "-i", str(list_file),
            "-c", "copy", "-movflags", "+faststart", str(out_video),
        ], check=True)
        list_file.unlink(missing_ok=True)
        log.info("Собрано суточное видео из клипов (%d шт): %s", len(clips), out_video)

    photos = sorted(day_dir.glob("garabashi_*.jpg"))
    if photos:
        list_file = day_dir / "_concat_photos.txt"
        lines = []
        for p in photos:
            lines.append(f"file '{p.resolve()}'")
            lines.append(f"duration {slide_sec}")
        lines.append(f"file '{photos[-1].resolve()}'")
        list_file.write_text("\\n".join(lines), encoding="utf-8")
        out_photos = daily_dir / f"elbrus_photos_{date_str}.mp4"
        total_photo_sec = len(photos) * slide_sec
        subprocess.run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "concat", "-safe", "0", "-i", str(list_file),
            "-vf", "fps=10,scale=1272:720:force_original_aspect_ratio=decrease,pad=1272:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p",
            "-t", str(total_photo_sec),
            "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-crf", "22",
            "-movflags", "+faststart", str(out_photos),
        ], check=True)
        list_file.unlink(missing_ok=True)
        log.info("Собрано суточное видео из фото (%d кадр. x %dс): %s", len(photos), slide_sec, out_photos)


def cleanup_old_days(output_dir: Path, keep_days: int) -> None:
    """Хранит не больше keep_days суток (максимум keep_days * 2 суточных видео)."""
    daily_dir = output_dir / "daily"
    if daily_dir.exists():
        dates = sorted(
            {
                m.group(1)
                for f in daily_dir.glob("elbrus_*_*.mp4")
                if (m := re.search(r"(\\d{4}-\\d{2}-\\d{2})\\.mp4$", f.name))
            },
            reverse=True,
        )
        for old_date in dates[keep_days:]:
            for f in daily_dir.glob(f"*_{old_date}.mp4"):
                f.unlink(missing_ok=True)
                log.info("Удалено устаревшее суточное видео: %s", f.name)

    raw_dirs = sorted(
        [d for d in output_dir.iterdir() if d.is_dir() and re.match(r"^\\d{4}-\\d{2}-\\d{2}$", d.name)],
        key=lambda d: d.name,
        reverse=True,
    )
    for old_dir in raw_dirs[keep_days:]:
        shutil.rmtree(old_dir, ignore_errors=True)
        log.info("Удалена устаревшая папка исходников: %s", old_dir.name)


def seconds_until_next_slot(interval_min: int) -> float:
    now = datetime.now()
    total_minutes = now.hour * 60 + now.minute
    next_slot_min = ((total_minutes // interval_min) + 1) * interval_min
    base = now.replace(hour=0, minute=0, second=0, microsecond=0)
    next_dt = base + timedelta(minutes=next_slot_min)
    return max(1.0, (next_dt - now).total_seconds())


def main() -> None:
    parser = argparse.ArgumentParser(description="Автозахват камеры №4 Эльбрус (Гарабаши 3847 м)")
    parser.add_argument("--output", default=DEFAULT_OUTPUT_DIR, help="Папка сохранения")
    parser.add_argument("--duration", type=int, default=DEFAULT_DURATION_SEC, help="Длительность видео в сек")
    parser.add_argument("--interval", type=int, default=DEFAULT_INTERVAL_MIN, help="Интервал в минутах")
    parser.add_argument("--slide", type=int, default=DEFAULT_PHOTO_SLIDE_SEC, help="Секунд на каждое фото")
    parser.add_argument("--keep-days", type=int, default=DEFAULT_RETENTION_DAYS, help="Срок хранения в сутках")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Сделать 1 захват и выйти")
    mode.add_argument("--daemon", action="store_true", help="Работать 24/7 по расписанию")
    mode.add_argument("--compile-day", metavar="YYYY-MM-DD", help="Собрать оба суточных видео за дату")
    args = parser.parse_args()

    out_dir = Path(args.output).expanduser().resolve()

    if args.compile_day:
        compile_daily_videos(out_dir, args.compile_day, args.slide)
        cleanup_old_days(out_dir, args.keep_days)
        return

    if args.once or not args.daemon:
        ok = capture_once(out_dir, args.duration)
        sys.exit(0 if ok else 1)

    last_day = datetime.now().strftime("%Y-%m-%d")
    capture_once(out_dir, args.duration)
    while True:
        wait_sec = seconds_until_next_slot(args.interval)
        time.sleep(wait_sec)
        today = datetime.now().strftime("%Y-%m-%d")
        if today != last_day:
            try:
                compile_daily_videos(out_dir, last_day, args.slide)
                cleanup_old_days(out_dir, args.keep_days)
            except Exception as exc:
                log.error("Ошибка суточной сборки за %s: %s", last_day, exc)
            last_day = today
        capture_once(out_dir, args.duration)


if __name__ == "__main__":
    main()
`;
}

export function generateBashScript(cfg: ScriptConfig): string {
  return `#!/usr/bin/env bash
# Автозахват камеры №4 «Станция Гарабаши · Вид на Эльбрус 3847 м»
# Для запуска каждые ${cfg.intervalMinutes} минут добавьте в crontab (crontab -e):
# */${cfg.intervalMinutes} * * * * /полный/путь/garabashi_capture.sh >> /полный/путь/garabashi.log 2>&1

set -euo pipefail

BROADCAST_URL="${CAMERA_INFO.broadcastUrl}"
FALLBACK_M3U8="${CAMERA_INFO.fallbackStreamUrl}"
REFERER="${CAMERA_INFO.refererHeader}"
UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

DURATION="${cfg.durationSeconds}"
OUT_ROOT="\${1:-${cfg.outputDir}}"
DATE_DIR="$OUT_ROOT/$(date +%Y-%m-%d)"
STAMP="$(date +%Y%m%d_%H%M%S)"

mkdir -p "$DATE_DIR"

STREAM_URL="$(curl -sL --max-time 15 -A "$UA" -H "Referer: https://resort-elbrus.ru/" "$BROADCAST_URL" \\
  | grep -oE 'https://[^"]+\\.m3u8' | head -n 1 || true)"

if [[ -z "$STREAM_URL" ]]; then
  STREAM_URL="$FALLBACK_M3U8"
fi

VIDEO_FILE="$DATE_DIR/garabashi_\${STAMP}.mp4"
PHOTO_FILE="$DATE_DIR/garabashi_\${STAMP}.jpg"

echo "[$(date '+%F %T')] Старт захвата ($DURATION сек): $STREAM_URL"

ffmpeg -y -hide_banner -loglevel error \\
  -user_agent "$UA" \\
  -referer "$REFERER" \\
  -rw_timeout 15000000 \\
  -i "$STREAM_URL" \\
  -t "$DURATION" -c:v copy -an -movflags +faststart "$VIDEO_FILE" \\
  -frames:v 1 -q:v 2 "$PHOTO_FILE"

echo "[$(date '+%F %T')] Сохранено: $VIDEO_FILE и $PHOTO_FILE"
`;
}

export function generateNodeScript(cfg: ScriptConfig): string {
  return `#!/usr/bin/env node
/**
 * Автозахват камеры №4 «Станция Гарабаши · Вид на Эльбрус 3847 м»
 * Зависимости: Node.js 18+ и ffmpeg в PATH (npm install не требуется).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const BROADCAST_URL = '${CAMERA_INFO.broadcastUrl}';
const FALLBACK_M3U8 = '${CAMERA_INFO.fallbackStreamUrl}';
const REFERER = '${CAMERA_INFO.refererHeader}';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

const INTERVAL_MIN = ${cfg.intervalMinutes};
const DURATION_SEC = ${cfg.durationSeconds};
const OUT_ROOT = path.resolve('${cfg.outputDir}');

async function resolveStreamUrl() {
  try {
    const res = await fetch(BROADCAST_URL, {
      headers: { 'User-Agent': UA, Referer: 'https://resort-elbrus.ru/' },
    });
    const html = await res.text();
    const match = html.match(/https:\\/\\/[^"']+\\.m3u8/);
    if (match) return match[0];
  } catch (err) {
    console.warn('Использую резервный URL потока:', err.message);
  }
  return FALLBACK_M3U8;
}

function formatParts(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = \`\${d.getFullYear()}-\${pad(d.getMonth() + 1)}-\${pad(d.getDate())}\`;
  const stamp = \`\${d.getFullYear()}\${pad(d.getMonth() + 1)}\${pad(d.getDate())}_\${pad(d.getHours())}\${pad(d.getMinutes())}\${pad(d.getSeconds())}\`;
  return { dateStr, stamp };
}

async function captureOnce() {
  const { dateStr, stamp } = formatParts();
  const dir = path.join(OUT_ROOT, dateStr);
  await fs.mkdir(dir, { recursive: true });

  const videoPath = path.join(dir, \`garabashi_\${stamp}.mp4\`);
  const photoPath = path.join(dir, \`garabashi_\${stamp}.jpg\`);
  const streamUrl = await resolveStreamUrl();

  await new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-user_agent', UA,
      '-referer', REFERER,
      '-rw_timeout', '15000000',
      '-i', streamUrl,
      '-t', String(DURATION_SEC), '-c:v', 'copy', '-an', '-movflags', '+faststart', videoPath,
      '-frames:v', '1', '-q:v', '2', photoPath,
    ]);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(\`ffmpeg exit \${code}\`))));
    proc.on('error', reject);
  });

  console.log(\`Готово: \${videoPath} и \${photoPath}\`);
}

function msUntilNextSlot(intervalMin) {
  const now = new Date();
  const totalMin = now.getHours() * 60 + now.getMinutes();
  const nextMin = (Math.floor(totalMin / intervalMin) + 1) * intervalMin;
  const target = new Date(now);
  target.setHours(0, nextMin, 0, 0);
  return Math.max(1000, target.getTime() - now.getTime());
}

const isOnce = process.argv.includes('--once');
if (isOnce) {
  await captureOnce();
} else {
  await captureOnce();
  const loop = async () => {
    const waitMs = msUntilNextSlot(INTERVAL_MIN);
    setTimeout(async () => {
      try {
        await captureOnce();
      } catch (e) {
        console.error('Ошибка захвата:', e.message);
      }
      loop();
    }, waitMs);
  };
  loop();
}
`;
}

export function generatePowerShellScript(cfg: ScriptConfig): string {
  return `# Автозахват камеры №4 «Станция Гарабаши · Вид на Эльбрус 3847 м» (Windows PowerShell)
# Добавьте в «Планировщик заданий» Windows: запуск каждые ${cfg.intervalMinutes} минут.

$ErrorActionPreference = "Stop"

$BroadcastUrl = "${CAMERA_INFO.broadcastUrl}"
$FallbackM3u8 = "${CAMERA_INFO.fallbackStreamUrl}"
$Referer      = "${CAMERA_INFO.refererHeader}"
$UserAgent    = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
$Duration     = ${cfg.durationSeconds}
$OutputRoot   = "${cfg.outputDir}"

$Now      = Get-Date
$DateDir  = Join-Path $OutputRoot ($Now.ToString("yyyy-MM-dd"))
$Stamp    = $Now.ToString("yyyyMMdd_HHmmss")
New-Item -ItemType Directory -Force -Path $DateDir | Out-Null

$StreamUrl = $FallbackM3u8
try {
    $Resp = Invoke-WebRequest -Uri $BroadcastUrl -Headers @{ "Referer" = "https://resort-elbrus.ru/" } -UserAgent $UserAgent -TimeoutSec 15
    if ($Resp.Content -match 'https://[^"'']+\\.m3u8') {
        $StreamUrl = $Matches[0]
    }
} catch {
    Write-Warning "Используется резервный URL потока: $_"
}

$VideoPath = Join-Path $DateDir "garabashi_$Stamp.mp4"
$PhotoPath = Join-Path $DateDir "garabashi_$Stamp.jpg"

& ffmpeg -y -hide_banner -loglevel error \`
    -user_agent $UserAgent \`
    -referer $Referer \`
    -rw_timeout 15000000 \`
    -i $StreamUrl \`
    -t $Duration -c:v copy -an -movflags +faststart $VideoPath \`
    -frames:v 1 -q:v 2 $PhotoPath

Write-Host "Сохранено: $VideoPath и $PhotoPath"
`;
}
