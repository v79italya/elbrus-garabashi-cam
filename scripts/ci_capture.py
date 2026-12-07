#!/usr/bin/env python3
"""
Скрипт для GitHub Actions (бесплатный планировщик 24/7 без VPS):
  --capture       : захватывает 10-сек MP4 + JPG с камеры №4 (Гарабаши 3847 м) и загружает в GitHub Release staging-YYYY-MM-DD
  --compile-daily : скачивает все файлы за день, собирает 2 суточных MP4 (видео из клипов + видео из фото по 2с),
                    публикует в Release daily-YYYY-MM-DD, удаляет релизы старше 4 суток (макс. 8 видео)
                    и обновляет public/data/daily-manifest.json для сайта на Cloudflare Pages.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

MSK = ZoneInfo("Europe/Moscow")

BROADCAST_URL = "https://140868.edgevideo.ru/broadcasts/140868_372702"
FALLBACK_M3U8 = "https://140868.edgevideo.ru/streams/140868_735597/playlist.m3u8"
REFERER_HEADER = "https://140868.edgevideo.ru/"
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

CLIP_DURATION_SEC = 10
PHOTO_SLIDE_SEC = 2
RETENTION_DAYS = 4


def run(cmd: list[str], check: bool = True, capture: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=check, text=True, capture_output=capture)


def resolve_stream_url() -> str:
    req = urllib.request.Request(
        BROADCAST_URL,
        headers={"User-Agent": USER_AGENT, "Referer": "https://resort-elbrus.ru/"},
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            html = resp.read().decode("utf-8", errors="ignore")
        match = re.search(r"options\.multisources\s*=\s*(\[.*?\]);?", html, re.S)
        if match:
            sources = json.loads(match.group(1))
            if sources and isinstance(sources, list) and sources[0].get("source"):
                return sources[0]["source"]
    except Exception as exc:
        print(f"Предупреждение: использую резервный URL потока ({exc})", file=sys.stderr)
    return FALLBACK_M3U8


def ensure_release(tag: str, title: str, notes: str, prerelease: bool = False) -> None:
    res = run(["gh", "release", "view", tag], check=False, capture=True)
    if res.returncode != 0:
        cmd = ["gh", "release", "create", tag, "--title", title, "--notes", notes]
        if prerelease:
            cmd.append("--prerelease")
        run(cmd)


def do_capture(duration_sec: int) -> None:
    now_msk = datetime.now(MSK)
    date_str = now_msk.strftime("%Y-%m-%d")
    stamp = now_msk.strftime("%Y%m%d_%H%M%S")

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        video_path = tmp_dir / f"garabashi_{stamp}.mp4"
        photo_path = tmp_dir / f"garabashi_{stamp}.jpg"
        stream_url = resolve_stream_url()

        cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-user_agent", USER_AGENT,
            "-referer", REFERER_HEADER,
            "-rw_timeout", "15000000",
            "-i", stream_url,
            "-t", str(duration_sec), "-c:v", "copy", "-an", "-movflags", "+faststart", str(video_path),
            "-frames:v", "1", "-q:v", "2", str(photo_path),
        ]

        ok = False
        for attempt in range(1, 4):
            try:
                print(f"[{now_msk.strftime('%F %T')} MSK] Попытка {attempt}/3 захвата {duration_sec}с...")
                subprocess.run(cmd, check=True, timeout=duration_sec + 45)
                ok = True
                break
            except Exception as exc:
                print(f"Ошибка ffmpeg (попытка {attempt}): {exc}", file=sys.stderr)
                time.sleep(3)

        if not ok:
            sys.exit(1)

        staging_tag = f"staging-{date_str}"
        ensure_release(
            staging_tag,
            f"Черновик захватов за {date_str}",
            "Временные 10-секундные фрагменты и скриншоты до суточной сборки.",
            prerelease=True,
        )
        run(["gh", "release", "upload", staging_tag, str(video_path), str(photo_path), "--clobber"])
        print(f"Загружено в релиз {staging_tag}: {video_path.name}, {photo_path.name}")


def compile_for_date(date_str: str, manifest_path: Path) -> None:
    staging_tag = f"staging-{date_str}"
    view = run(["gh", "release", "view", staging_tag], check=False, capture=True)
    if view.returncode != 0:
        print(f"Релиз {staging_tag} не найден — пропускаю сборку за {date_str}.")
        update_manifest(manifest_path)
        return

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        run(["gh", "release", "download", staging_tag, "--dir", str(tmp_dir)])

        clips = sorted(tmp_dir.glob("garabashi_*.mp4"))
        photos = sorted(tmp_dir.glob("garabashi_*.jpg"))

        if not clips and not photos:
            print(f"В {staging_tag} нет файлов для сборки.")
            return

        out_files: list[Path] = []

        if clips:
            list_file = tmp_dir / "_concat_videos.txt"
            list_file.write_text("\n".join(f"file '{c.resolve()}'" for c in clips), encoding="utf-8")
            out_video = tmp_dir / f"elbrus_video_{date_str}.mp4"
            run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-f", "concat", "-safe", "0", "-i", str(list_file),
                "-c", "copy", "-movflags", "+faststart", str(out_video),
            ])
            out_files.append(out_video)
            print(f"Собрано видео из клипов ({len(clips)} шт): {out_video.name}")

        if photos:
            list_file = tmp_dir / "_concat_photos.txt"
            lines = []
            for p in photos:
                lines.append(f"file '{p.resolve()}'")
                lines.append(f"duration {PHOTO_SLIDE_SEC}")
            lines.append(f"file '{photos[-1].resolve()}'")
            list_file.write_text("\n".join(lines), encoding="utf-8")

            out_photos = tmp_dir / f"elbrus_photos_{date_str}.mp4"
            total_photo_sec = len(photos) * PHOTO_SLIDE_SEC
            run([
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-f", "concat", "-safe", "0", "-i", str(list_file),
                "-vf", "fps=10,scale=1272:720:force_original_aspect_ratio=decrease,pad=1272:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p",
                "-t", str(total_photo_sec),
                "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-crf", "22",
                "-movflags", "+faststart", str(out_photos),
            ])
            out_files.append(out_photos)
            print(f"Собрано видео из фото ({len(photos)} шт x {PHOTO_SLIDE_SEC}с = {total_photo_sec}с): {out_photos.name}")

        daily_tag = f"daily-{date_str}"
        meta = {
            "date": date_str,
            "videoClipCount": len(clips),
            "videoDurationSeconds": len(clips) * CLIP_DURATION_SEC,
            "photoCount": len(photos),
            "photoDurationSeconds": len(photos) * PHOTO_SLIDE_SEC,
            "compiledAt": datetime.now(MSK).isoformat(),
        }
        meta_path = tmp_dir / f"meta_{date_str}.json"
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        out_files.append(meta_path)

        ensure_release(
            daily_tag,
            f"Эльбрус · Гарабаши 3847 м — Сутки {date_str}",
            f"Автосборка за {date_str}: {len(clips)} клипов (видео) и {len(photos)} фото (по {PHOTO_SLIDE_SEC}с).",
            prerelease=False,
        )
        run(["gh", "release", "upload", daily_tag, *[str(f) for f in out_files], "--clobber"])

        # Удаляем черновой staging-релиз за завершённый день (если это прошлый день)
        today_msk = datetime.now(MSK).strftime("%Y-%m-%d")
        if date_str < today_msk:
            run(["gh", "release", "delete", staging_tag, "--yes", "--cleanup-tag"], check=False)

    cleanup_old_releases()
    update_manifest(manifest_path)


def cleanup_old_releases() -> None:
    res = run(["gh", "release", "list", "--limit", "50", "--json", "tagName"], capture=True)
    releases = json.loads(res.stdout or "[]")

    daily_tags = sorted(
        [r["tagName"] for r in releases if re.match(r"^daily-\d{4}-\d{2}-\d{2}$", r["tagName"])],
        reverse=True,
    )
    for old_tag in daily_tags[RETENTION_DAYS:]:
        print(f"Удаляю устаревший суточный релиз (> {RETENTION_DAYS} суток): {old_tag}")
        run(["gh", "release", "delete", old_tag, "--yes", "--cleanup-tag"], check=False)

    today_msk = datetime.now(MSK).strftime("%Y-%m-%d")
    for r in releases:
        tag = r["tagName"]
        if re.match(r"^staging-\d{4}-\d{2}-\d{2}$", tag):
            tag_date = tag.replace("staging-", "")
            if tag_date < (datetime.now(MSK) - timedelta(days=1)).strftime("%Y-%m-%d") and tag_date != today_msk:
                print(f"Удаляю старый черновой релиз: {tag}")
                run(["gh", "release", "delete", tag, "--yes", "--cleanup-tag"], check=False)


def update_manifest(manifest_path: Path) -> None:
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    res = run(["gh", "release", "list", "--limit", "30", "--json", "tagName"], capture=True)
    releases = json.loads(res.stdout or "[]")

    daily_tags = sorted(
        [r["tagName"] for r in releases if re.match(r"^daily-\d{4}-\d{2}-\d{2}$", r["tagName"])],
        reverse=True,
    )[:RETENTION_DAYS]

    days = []
    for tag in daily_tags:
        date_str = tag.replace("daily-", "")
        info_res = run(["gh", "release", "view", tag, "--json", "assets,publishedAt"], capture=True)
        info = json.loads(info_res.stdout or "{}")
        assets = {a["name"]: a for a in info.get("assets", [])}

        v_asset = assets.get(f"elbrus_video_{date_str}.mp4")
        p_asset = assets.get(f"elbrus_photos_{date_str}.mp4")
        m_asset = assets.get(f"meta_{date_str}.json")

        meta: dict = {}
        if m_asset and m_asset.get("url"):
            try:
                with urllib.request.urlopen(m_asset["url"], timeout=10) as resp:
                    meta = json.loads(resp.read().decode("utf-8"))
            except Exception:
                pass

        days.append({
            "date": date_str,
            "videoCompilationUrl": v_asset["url"] if v_asset else None,
            "videoCompilationSizeBytes": v_asset["size"] if v_asset else 0,
            "videoClipCount": meta.get("videoClipCount", 0),
            "videoDurationSeconds": meta.get("videoDurationSeconds", 0),
            "photoCompilationUrl": p_asset["url"] if p_asset else None,
            "photoCompilationSizeBytes": p_asset["size"] if p_asset else 0,
            "photoCount": meta.get("photoCount", 0),
            "photoDurationSeconds": meta.get("photoDurationSeconds", 0),
            "compiledAt": meta.get("compiledAt") or info.get("publishedAt"),
        })

    manifest = {
        "repo": repo,
        "retentionDays": RETENTION_DAYS,
        "maxVideos": RETENTION_DAYS * 2,
        "updatedAt": datetime.now(MSK).isoformat(),
        "days": days,
    }
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Обновлён манифест {manifest_path} ({len(days)} сут.)")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--capture", action="store_true")
    parser.add_argument("--compile-daily", action="store_true")
    parser.add_argument("--date", default="", help="YYYY-MM-DD (по умолчанию вчерашний день по МСК)")
    parser.add_argument("--duration", type=int, default=CLIP_DURATION_SEC)
    parser.add_argument("--manifest", default="public/data/daily-manifest.json")
    args = parser.parse_args()

    if args.capture:
        do_capture(args.duration)
        return

    if args.compile_daily:
        target_date = args.date.strip()
        if not target_date:
            target_date = (datetime.now(MSK) - timedelta(days=1)).strftime("%Y-%m-%d")
        compile_for_date(target_date, Path(args.manifest))
        return

    parser.print_help()
    sys.exit(1)


if __name__ == "__main__":
    main()
