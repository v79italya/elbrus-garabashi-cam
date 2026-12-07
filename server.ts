import express from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CAMERA_INFO,
  generateBashScript,
  generateNodeScript,
  generatePowerShellScript,
  generatePythonScript,
} from './lib/scripts.ts';

const PORT = 3000;
const CAPTURE_TZ = process.env.CAPTURE_TZ || 'Europe/Moscow';
const MAX_RETENTION_DAYS = 4; // Максимум 4 суток = до 8 итоговых видео (4 видео из видео + 4 видео из фото)
const PHOTO_SLIDE_SECONDS = 2;

const CAPTURES_ROOT = path.resolve(process.cwd(), 'captures');
const DAILY_ROOT = path.join(CAPTURES_ROOT, 'daily');
const CONFIG_PATH = path.join(CAPTURES_ROOT, 'config.json');
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface SchedulerConfig {
  enabled: boolean;
  intervalMinutes: number;
  durationSeconds: number;
  photoSlideSeconds: number;
  retentionDays: number;
}

interface CaptureItem {
  id: string;
  date: string;
  timestamp: string;
  isoTime: string;
  videoUrl: string | null;
  photoUrl: string | null;
  videoSizeBytes: number;
  photoSizeBytes: number;
  durationSeconds: number;
}

interface DailyCompilation {
  date: string;
  videoCompilationUrl: string | null;
  videoCompilationSizeBytes: number;
  videoClipCount: number;
  videoDurationSeconds: number;
  photoCompilationUrl: string | null;
  photoCompilationSizeBytes: number;
  photoCount: number;
  photoDurationSeconds: number;
  compiledAt: string | null;
  rawClipCount: number;
  rawPhotoCount: number;
}

interface StreamMeta {
  streamUrl: string;
  posterUrl: string | null;
  title: string;
  status: string;
  resolvedAt: string;
}

let config: SchedulerConfig = {
  enabled: process.env.CAPTURE_AUTO_START !== 'false',
  intervalMinutes: 20,
  durationSeconds: 10,
  photoSlideSeconds: PHOTO_SLIDE_SECONDS,
  retentionDays: MAX_RETENTION_DAYS,
};

let isCapturing = false;
let isCompiling = false;
let captureStartedAt: string | null = null;
let lastError: string | null = null;
let schedulerTimer: NodeJS.Timeout | null = null;
let midnightTimer: NodeJS.Timeout | null = null;
let nextRunAt: string | null = null;
let cachedStreamMeta: StreamMeta | null = null;

function getTzParts(date = new Date()): {
  dateStr: string;
  stamp: string;
  hour: number;
  minute: number;
  second: number;
  isoTime: string;
} {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: CAPTURE_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const y = parts.year;
  const mo = parts.month;
  const d = parts.day;
  const h = parts.hour === '24' ? '00' : parts.hour;
  const mi = parts.minute;
  const s = parts.second;
  return {
    dateStr: `${y}-${mo}-${d}`,
    stamp: `${y}${mo}${d}_${h}${mi}${s}`,
    hour: Number(h),
    minute: Number(mi),
    second: Number(s),
    isoTime: date.toISOString(),
  };
}

function getYesterdayDateStr(): string {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return getTzParts(d).dateStr;
}

async function ensureDirs(): Promise<void> {
  await fsp.mkdir(CAPTURES_ROOT, { recursive: true });
  await fsp.mkdir(DAILY_ROOT, { recursive: true });
}

async function loadConfig(): Promise<void> {
  try {
    const raw = await fsp.readFile(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SchedulerConfig>;
    config = {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      intervalMinutes:
        typeof parsed.intervalMinutes === 'number' && parsed.intervalMinutes >= 1
          ? Math.min(1440, Math.round(parsed.intervalMinutes))
          : 20,
      durationSeconds:
        typeof parsed.durationSeconds === 'number' && parsed.durationSeconds >= 2
          ? Math.min(120, Math.round(parsed.durationSeconds))
          : 10,
      photoSlideSeconds:
        typeof parsed.photoSlideSeconds === 'number' && parsed.photoSlideSeconds >= 1
          ? Math.min(30, Math.round(parsed.photoSlideSeconds))
          : PHOTO_SLIDE_SECONDS,
      retentionDays: MAX_RETENTION_DAYS,
    };
  } catch {
    await saveConfig();
  }
}

async function saveConfig(): Promise<void> {
  await ensureDirs();
  await fsp.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
}

async function resolveStreamMeta(force = false): Promise<StreamMeta> {
  if (!force && cachedStreamMeta) {
    const ageMs = Date.now() - new Date(cachedStreamMeta.resolvedAt).getTime();
    if (ageMs < 5 * 60 * 1000) return cachedStreamMeta;
  }

  let streamUrl = CAMERA_INFO.fallbackStreamUrl;
  let posterUrl: string | null = null;
  let title = `${CAMERA_INFO.title} ${CAMERA_INFO.elevation}`;
  let status = 'live';

  try {
    const resp = await fetch(CAMERA_INFO.broadcastUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Referer: 'https://resort-elbrus.ru/',
      },
      signal: AbortSignal.timeout(10000),
    });
    const html = await resp.text();
    const sourcesMatch = html.match(/options\.multisources\s*=\s*(\[.*?\]);?/s);
    if (sourcesMatch) {
      const sources = JSON.parse(sourcesMatch[1]) as Array<{
        source?: string;
        title?: string;
      }>;
      if (sources[0]?.source) streamUrl = sources[0].source;
      if (sources[0]?.title) title = `${sources[0].title} (${CAMERA_INFO.elevation})`;
    }
    const posterMatch = html.match(/data-poster=['"]([^'"]+)['"]/);
    if (posterMatch) posterUrl = posterMatch[1];

    const statusMatch = html.match(/options\.broadcast\s*=\s*\{"status":"([^"]+)"\}/);
    if (statusMatch) status = statusMatch[1];
  } catch {
    // Keep fallback stream URL if broadcast page temporarily fails
  }

  cachedStreamMeta = {
    streamUrl,
    posterUrl,
    title,
    status,
    resolvedAt: new Date().toISOString(),
  };
  return cachedStreamMeta;
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Таймаут ffmpeg (${Math.round(timeoutMs / 1000)}с)`));
    }, timeoutMs);

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg завершился с кодом ${code}`));
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function performCapture(durationSeconds: number): Promise<CaptureItem> {
  if (isCapturing) {
    throw new Error('Захват уже выполняется');
  }
  isCapturing = true;
  captureStartedAt = new Date().toISOString();
  lastError = null;

  try {
    const meta = await resolveStreamMeta(true);
    const nowParts = getTzParts(new Date());
    const dayDir = path.join(CAPTURES_ROOT, nowParts.dateStr);
    await fsp.mkdir(dayDir, { recursive: true });

    const id = `garabashi_${nowParts.stamp}`;
    const videoFile = `${id}.mp4`;
    const photoFile = `${id}.jpg`;
    const videoPath = path.join(dayDir, videoFile);
    const photoPath = path.join(dayDir, photoFile);

    await runFfmpeg(
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-user_agent',
        USER_AGENT,
        '-referer',
        CAMERA_INFO.refererHeader,
        '-rw_timeout',
        '15000000',
        '-i',
        meta.streamUrl,
        '-t',
        String(durationSeconds),
        '-c:v',
        'copy',
        '-an',
        '-movflags',
        '+faststart',
        videoPath,
        '-frames:v',
        '1',
        '-q:v',
        '2',
        photoPath,
      ],
      (durationSeconds + 45) * 1000,
    );

    const vStat = await fsp.stat(videoPath).catch(() => null);
    const pStat = await fsp.stat(photoPath).catch(() => null);

    return {
      id,
      date: nowParts.dateStr,
      timestamp: nowParts.stamp,
      isoTime: nowParts.isoTime,
      videoUrl: vStat ? `/media/${nowParts.dateStr}/${videoFile}` : null,
      photoUrl: pStat ? `/media/${nowParts.dateStr}/${photoFile}` : null,
      videoSizeBytes: vStat?.size ?? 0,
      photoSizeBytes: pStat?.size ?? 0,
      durationSeconds,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lastError = message;
    throw err;
  } finally {
    isCapturing = false;
    captureStartedAt = null;
  }
}

async function compileDailyVideos(dateStr: string): Promise<DailyCompilation> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error('Некорректная дата');
  }
  if (isCompiling) {
    throw new Error('Сборка суточных видео уже выполняется');
  }
  isCompiling = true;

  try {
    await ensureDirs();
    const dayDir = path.join(CAPTURES_ROOT, dateStr);
    const exists = fs.existsSync(dayDir);
    if (!exists) {
      throw new Error(`За дату ${dateStr} нет захватов`);
    }

    const files = (await fsp.readdir(dayDir)).sort();
    const clips = files.filter((f) => /^garabashi_\d{8}_\d{6}\.mp4$/.test(f));
    const photos = files.filter((f) => /^garabashi_\d{8}_\d{6}\.jpg$/.test(f));

    if (clips.length === 0 && photos.length === 0) {
      throw new Error(`За дату ${dateStr} не найдены видео или фото`);
    }

    const outVideoFile = `elbrus_video_${dateStr}.mp4`;
    const outPhotosFile = `elbrus_photos_${dateStr}.mp4`;
    const outVideoPath = path.join(DAILY_ROOT, outVideoFile);
    const outPhotosPath = path.join(DAILY_ROOT, outPhotosFile);
    const metaPath = path.join(DAILY_ROOT, `elbrus_${dateStr}.json`);

    if (clips.length > 0) {
      const listPath = path.join(dayDir, '_concat_videos.txt');
      const lines = clips.map((c) => `file '${path.join(dayDir, c).replace(/'/g, "'\\''")}'`);
      await fsp.writeFile(listPath, lines.join('\n'), 'utf-8');
      try {
        await runFfmpeg(
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            listPath,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            outVideoPath,
          ],
          180000,
        );
      } finally {
        await fsp.unlink(listPath).catch(() => undefined);
      }
    }

    if (photos.length > 0) {
      const listPath = path.join(dayDir, '_concat_photos.txt');
      const slideSec = config.photoSlideSeconds || PHOTO_SLIDE_SECONDS;
      const lines: string[] = [];
      for (const p of photos) {
        const safePath = path.join(dayDir, p).replace(/'/g, "'\\''");
        lines.push(`file '${safePath}'`);
        lines.push(`duration ${slideSec}`);
      }
      const lastSafe = path.join(dayDir, photos[photos.length - 1]).replace(/'/g, "'\\''");
      lines.push(`file '${lastSafe}'`);
      await fsp.writeFile(listPath, lines.join('\n'), 'utf-8');

      const totalPhotoDuration = photos.length * slideSec;
      try {
        await runFfmpeg(
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            listPath,
            '-vf',
            'fps=10,scale=1272:720:force_original_aspect_ratio=decrease,pad=1272:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p',
            '-t',
            String(totalPhotoDuration),
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-tune',
            'stillimage',
            '-crf',
            '22',
            '-movflags',
            '+faststart',
            outPhotosPath,
          ],
          180000,
        );
      } finally {
        await fsp.unlink(listPath).catch(() => undefined);
      }
    }

    const compiledAt = new Date().toISOString();
    const metaRecord = {
      date: dateStr,
      videoClipCount: clips.length,
      videoDurationSeconds: clips.length * config.durationSeconds,
      photoCount: photos.length,
      photoDurationSeconds: photos.length * (config.photoSlideSeconds || PHOTO_SLIDE_SECONDS),
      compiledAt,
    };
    await fsp.writeFile(metaPath, JSON.stringify(metaRecord, null, 2), 'utf-8');

    await enforceRetentionLimit(config.retentionDays);

    const vStat = await fsp.stat(outVideoPath).catch(() => null);
    const pStat = await fsp.stat(outPhotosPath).catch(() => null);

    return {
      date: dateStr,
      videoCompilationUrl: vStat ? `/media/daily/${outVideoFile}` : null,
      videoCompilationSizeBytes: vStat?.size ?? 0,
      videoClipCount: clips.length,
      videoDurationSeconds: metaRecord.videoDurationSeconds,
      photoCompilationUrl: pStat ? `/media/daily/${outPhotosFile}` : null,
      photoCompilationSizeBytes: pStat?.size ?? 0,
      photoCount: photos.length,
      photoDurationSeconds: metaRecord.photoDurationSeconds,
      compiledAt,
      rawClipCount: clips.length,
      rawPhotoCount: photos.length,
    };
  } finally {
    isCompiling = false;
  }
}

async function enforceRetentionLimit(keepDays = MAX_RETENTION_DAYS): Promise<void> {
  await ensureDirs();

  // 1. Храним не больше 4 суток в captures/daily/ (максимум 8 видео: 4 видео из видео + 4 видео из фото)
  const dailyFiles = await fsp.readdir(DAILY_ROOT);
  const dateSet = new Set<string>();
  for (const f of dailyFiles) {
    const m = f.match(/^elbrus_(?:video|photos)_(\d{4}-\d{2}-\d{2})\.mp4$/);
    if (m) dateSet.add(m[1]);
  }
  const sortedDailyDates = Array.from(dateSet).sort((a, b) => b.localeCompare(a));
  const oldDailyDates = sortedDailyDates.slice(keepDays);

  for (const oldDate of oldDailyDates) {
    await Promise.all([
      fsp.unlink(path.join(DAILY_ROOT, `elbrus_video_${oldDate}.mp4`)).catch(() => undefined),
      fsp.unlink(path.join(DAILY_ROOT, `elbrus_photos_${oldDate}.mp4`)).catch(() => undefined),
      fsp.unlink(path.join(DAILY_ROOT, `elbrus_${oldDate}.json`)).catch(() => undefined),
    ]);
  }

  // 2. Очищаем папки исходников старше 4 суток, чтобы диск сервера не переполнялся
  const rootEntries = await fsp.readdir(CAPTURES_ROOT, { withFileTypes: true });
  const rawDates = rootEntries
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));

  for (const oldRawDate of rawDates.slice(keepDays)) {
    await fsp.rm(path.join(CAPTURES_ROOT, oldRawDate), { recursive: true, force: true }).catch(() => undefined);
  }
}

async function listDailyCompilations(): Promise<DailyCompilation[]> {
  await ensureDirs();

  const dailyFiles = await fsp.readdir(DAILY_ROOT);
  const rootEntries = await fsp.readdir(CAPTURES_ROOT, { withFileTypes: true });

  const allDates = new Set<string>();
  for (const f of dailyFiles) {
    const m = f.match(/^elbrus_(?:video|photos)_(\d{4}-\d{2}-\d{2})\.mp4$/);
    if (m) allDates.add(m[1]);
  }
  for (const e of rootEntries) {
    if (e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name)) {
      allDates.add(e.name);
    }
  }

  const sortedDates = Array.from(allDates).sort((a, b) => b.localeCompare(a)).slice(0, MAX_RETENTION_DAYS);
  const result: DailyCompilation[] = [];

  for (const dateStr of sortedDates) {
    const outVideoFile = `elbrus_video_${dateStr}.mp4`;
    const outPhotosFile = `elbrus_photos_${dateStr}.mp4`;
    const metaPath = path.join(DAILY_ROOT, `elbrus_${dateStr}.json`);
    const dayDir = path.join(CAPTURES_ROOT, dateStr);

    const vStat = await fsp.stat(path.join(DAILY_ROOT, outVideoFile)).catch(() => null);
    const pStat = await fsp.stat(path.join(DAILY_ROOT, outPhotosFile)).catch(() => null);

    let meta: Partial<{
      videoClipCount: number;
      videoDurationSeconds: number;
      photoCount: number;
      photoDurationSeconds: number;
      compiledAt: string;
    }> = {};
    try {
      meta = JSON.parse(await fsp.readFile(metaPath, 'utf-8'));
    } catch {
      // No meta yet
    }

    let rawClipCount = 0;
    let rawPhotoCount = 0;
    if (fs.existsSync(dayDir)) {
      const rawFiles = await fsp.readdir(dayDir);
      rawClipCount = rawFiles.filter((f) => /^garabashi_\d{8}_\d{6}\.mp4$/.test(f)).length;
      rawPhotoCount = rawFiles.filter((f) => /^garabashi_\d{8}_\d{6}\.jpg$/.test(f)).length;
    }

    result.push({
      date: dateStr,
      videoCompilationUrl: vStat ? `/media/daily/${outVideoFile}` : null,
      videoCompilationSizeBytes: vStat?.size ?? 0,
      videoClipCount: meta.videoClipCount ?? 0,
      videoDurationSeconds: meta.videoDurationSeconds ?? 0,
      photoCompilationUrl: pStat ? `/media/daily/${outPhotosFile}` : null,
      photoCompilationSizeBytes: pStat?.size ?? 0,
      photoCount: meta.photoCount ?? 0,
      photoDurationSeconds: meta.photoDurationSeconds ?? 0,
      compiledAt: meta.compiledAt ?? null,
      rawClipCount,
      rawPhotoCount,
    });
  }

  return result;
}

async function listCaptures(): Promise<CaptureItem[]> {
  await ensureDirs();
  const entries = await fsp.readdir(CAPTURES_ROOT, { withFileTypes: true });
  const items: CaptureItem[] = [];

  for (const dirEntry of entries) {
    if (!dirEntry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(dirEntry.name)) continue;
    const dateStr = dirEntry.name;
    const dayDir = path.join(CAPTURES_ROOT, dateStr);
    const files = await fsp.readdir(dayDir);
    const byId = new Map<string, { mp4?: string; jpg?: string }>();

    for (const f of files) {
      const m = f.match(/^(garabashi_\d{8}_\d{6})\.(mp4|jpg)$/);
      if (!m) continue;
      const [, id, ext] = m;
      const rec = byId.get(id) ?? {};
      if (ext === 'mp4') rec.mp4 = f;
      if (ext === 'jpg') rec.jpg = f;
      byId.set(id, rec);
    }

    for (const [id, rec] of byId.entries()) {
      const stamp = id.replace('garabashi_', '');
      const isoLocal = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(
        9,
        11,
      )}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}+03:00`;
      const dt = new Date(isoLocal);

      const vStat = rec.mp4
        ? await fsp.stat(path.join(dayDir, rec.mp4)).catch(() => null)
        : null;
      const pStat = rec.jpg
        ? await fsp.stat(path.join(dayDir, rec.jpg)).catch(() => null)
        : null;

      items.push({
        id,
        date: dateStr,
        timestamp: stamp,
        isoTime: Number.isNaN(dt.getTime()) ? new Date().toISOString() : dt.toISOString(),
        videoUrl: rec.mp4 ? `/media/${dateStr}/${rec.mp4}` : null,
        photoUrl: rec.jpg ? `/media/${dateStr}/${rec.jpg}` : null,
        videoSizeBytes: vStat?.size ?? 0,
        photoSizeBytes: pStat?.size ?? 0,
        durationSeconds: config.durationSeconds,
      });
    }
  }

  items.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return items;
}

function msUntilNextAlignedSlot(intervalMinutes: number): number {
  const parts = getTzParts(new Date());
  const totalSecToday = parts.hour * 3600 + parts.minute * 60 + parts.second;
  const intervalSec = intervalMinutes * 60;
  const remainder = totalSecToday % intervalSec;
  const waitSec = remainder === 0 ? intervalSec : intervalSec - remainder;
  return Math.max(1000, waitSec * 1000);
}

function msUntilNextMidnightCompile(): number {
  const parts = getTzParts(new Date());
  const secSinceMidnight = parts.hour * 3600 + parts.minute * 60 + parts.second;
  // Запускаем в 00:01:00 по времени Эльбруса (МСК), чтобы захват в 23:40 точно успел сохраниться
  const targetSec = 60;
  const waitSec =
    secSinceMidnight < targetSec
      ? targetSec - secSinceMidnight
      : 24 * 3600 - secSinceMidnight + targetSec;
  return Math.max(5000, waitSec * 1000);
}

async function compileMissingPastDays(): Promise<void> {
  try {
    const todayStr = getTzParts(new Date()).dateStr;
    const entries = await fsp.readdir(CAPTURES_ROOT, { withFileTypes: true });
    const pastDirs = entries
      .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name) && e.name < todayStr)
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a))
      .slice(0, MAX_RETENTION_DAYS);

    for (const dateStr of pastDirs) {
      const hasVideo = fs.existsSync(path.join(DAILY_ROOT, `elbrus_video_${dateStr}.mp4`));
      const hasPhoto = fs.existsSync(path.join(DAILY_ROOT, `elbrus_photos_${dateStr}.mp4`));
      if (!hasVideo || !hasPhoto) {
        await compileDailyVideos(dateStr).catch(() => undefined);
      }
    }
    await enforceRetentionLimit(config.retentionDays);
  } catch {
    // Ignore startup compilation errors
  }
}

function scheduleNextRun(): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  if (!config.enabled) {
    nextRunAt = null;
    return;
  }
  const waitMs = msUntilNextAlignedSlot(config.intervalMinutes);
  nextRunAt = new Date(Date.now() + waitMs).toISOString();
  schedulerTimer = setTimeout(async () => {
    try {
      if (!isCapturing) {
        await performCapture(config.durationSeconds);
      }
    } catch (err) {
      console.error('Ошибка планового захвата:', err);
    } finally {
      scheduleNextRun();
    }
  }, waitMs);
}

function scheduleMidnightRollover(): void {
  if (midnightTimer) {
    clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  const waitMs = msUntilNextMidnightCompile();
  midnightTimer = setTimeout(async () => {
    const yesterday = getYesterdayDateStr();
    try {
      await compileDailyVideos(yesterday);
    } catch (err) {
      console.error(`Ошибка суточной склейки за ${yesterday}:`, err);
    } finally {
      await enforceRetentionLimit(config.retentionDays).catch(() => undefined);
      scheduleMidnightRollover();
    }
  }, waitMs);
}

async function startServer(): Promise<void> {
  await ensureDirs();
  await loadConfig();
  await compileMissingPastDays();
  scheduleMidnightRollover();
  if (config.enabled) {
    scheduleNextRun();
  }

  const app = express();
  app.use(express.json());

  app.get('/api/status', async (_req: Request, res: Response) => {
    try {
      const [meta, captures, daily] = await Promise.all([
        resolveStreamMeta(),
        listCaptures(),
        listDailyCompilations(),
      ]);
      const todayStr = getTzParts(new Date()).dateStr;
      const todayCount = captures.filter((c) => c.date === todayStr).length;
      const rawBytes = captures.reduce(
        (acc, c) => acc + c.videoSizeBytes + c.photoSizeBytes,
        0,
      );
      const dailyBytes = daily.reduce(
        (acc, d) => acc + d.videoCompilationSizeBytes + d.photoCompilationSizeBytes,
        0,
      );
      const dailyCompiledCount = daily.reduce(
        (acc, d) => acc + (d.videoCompilationUrl ? 1 : 0) + (d.photoCompilationUrl ? 1 : 0),
        0,
      );

      res.json({
        camera: CAMERA_INFO,
        timezone: CAPTURE_TZ,
        stream: meta,
        scheduler: {
          enabled: config.enabled,
          intervalMinutes: config.intervalMinutes,
          durationSeconds: config.durationSeconds,
          photoSlideSeconds: config.photoSlideSeconds,
          retentionDays: config.retentionDays,
          nextRunAt,
        },
        captureState: {
          isCapturing,
          isCompiling,
          captureStartedAt,
          lastError,
        },
        stats: {
          totalCaptures: captures.length,
          todayCaptures: todayCount,
          todayDate: todayStr,
          totalBytes: rawBytes + dailyBytes,
          dailyCompiledCount,
          maxDailyVideos: config.retentionDays * 2,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Status error' });
    }
  });

  app.get('/api/live-snapshot', async (_req: Request, res: Response) => {
    try {
      const meta = await resolveStreamMeta();
      const tmpFrame = path.join(CAPTURES_ROOT, '_live_preview.jpg');
      await runFfmpeg(
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-user_agent',
          USER_AGENT,
          '-referer',
          CAMERA_INFO.refererHeader,
          '-rw_timeout',
          '10000000',
          '-i',
          meta.streamUrl,
          '-frames:v',
          '1',
          '-q:v',
          '2',
          tmpFrame,
        ],
        20000,
      );
      const buf = await fsp.readFile(tmpFrame);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(buf);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Не удалось получить живой кадр',
      });
    }
  });

  app.get('/api/captures', async (_req: Request, res: Response) => {
    try {
      const captures = await listCaptures();
      res.json({ captures });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'List error' });
    }
  });

  app.get('/api/daily', async (_req: Request, res: Response) => {
    try {
      const daily = await listDailyCompilations();
      res.json({ daily, retentionDays: config.retentionDays, maxVideos: config.retentionDays * 2 });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Daily list error' });
    }
  });

  app.post('/api/daily/:date/compile', async (req: Request, res: Response) => {
    const dateParam = String(req.params.date || '');
    const dateStr = dateParam === 'today' ? getTzParts(new Date()).dateStr : dateParam;
    try {
      const compiled = await compileDailyVideos(dateStr);
      res.json({ compiled });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Compile error' });
    }
  });

  app.delete('/api/daily/:date', async (req: Request, res: Response) => {
    const dateStr = String(req.params.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      res.status(400).json({ error: 'Некорректная дата' });
      return;
    }
    await Promise.all([
      fsp.unlink(path.join(DAILY_ROOT, `elbrus_video_${dateStr}.mp4`)).catch(() => undefined),
      fsp.unlink(path.join(DAILY_ROOT, `elbrus_photos_${dateStr}.mp4`)).catch(() => undefined),
      fsp.unlink(path.join(DAILY_ROOT, `elbrus_${dateStr}.json`)).catch(() => undefined),
    ]);
    res.json({ ok: true });
  });

  app.post('/api/capture', async (req: Request, res: Response) => {
    const requestedDuration = Number(req.body?.durationSeconds);
    const duration =
      Number.isFinite(requestedDuration) && requestedDuration >= 2 && requestedDuration <= 60
        ? Math.round(requestedDuration)
        : config.durationSeconds;

    try {
      const item = await performCapture(duration);
      res.json({ capture: item });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Capture failed' });
    }
  });

  app.post('/api/scheduler', async (req: Request, res: Response) => {
    const { enabled, intervalMinutes, durationSeconds, photoSlideSeconds } = req.body ?? {};
    if (typeof enabled === 'boolean') config.enabled = enabled;
    if (typeof intervalMinutes === 'number' && intervalMinutes >= 1 && intervalMinutes <= 1440) {
      config.intervalMinutes = Math.round(intervalMinutes);
    }
    if (typeof durationSeconds === 'number' && durationSeconds >= 2 && durationSeconds <= 120) {
      config.durationSeconds = Math.round(durationSeconds);
    }
    if (typeof photoSlideSeconds === 'number' && photoSlideSeconds >= 1 && photoSlideSeconds <= 15) {
      config.photoSlideSeconds = Math.round(photoSlideSeconds);
    }
    await saveConfig();
    scheduleNextRun();
    res.json({
      scheduler: {
        ...config,
        nextRunAt,
      },
    });
  });

  app.delete('/api/captures/:id', async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!/^garabashi_\d{8}_\d{6}$/.test(id)) {
      res.status(400).json({ error: 'Некорректный ID' });
      return;
    }
    const stamp = id.replace('garabashi_', '');
    const dateStr = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
    const dayDir = path.join(CAPTURES_ROOT, dateStr);
    await Promise.all([
      fsp.unlink(path.join(dayDir, `${id}.mp4`)).catch(() => undefined),
      fsp.unlink(path.join(dayDir, `${id}.jpg`)).catch(() => undefined),
    ]);
    res.json({ ok: true });
  });

  app.get('/api/scripts/:type/download', (req: Request, res: Response) => {
    const type = String(req.params.type || 'python');
    const intervalMinutes = Math.max(1, Number(req.query.interval) || config.intervalMinutes);
    const durationSeconds = Math.max(2, Number(req.query.duration) || config.durationSeconds);
    const outputDir = String(req.query.outputDir || './elbrus_captures');

    const scriptCfg = {
      intervalMinutes,
      durationSeconds,
      outputDir,
      photoSlideSeconds: config.photoSlideSeconds,
      retentionDays: config.retentionDays,
    };

    const map: Record<string, { filename: string; content: string }> = {
      python: { filename: 'garabashi_capture.py', content: generatePythonScript(scriptCfg) },
      bash: { filename: 'garabashi_capture.sh', content: generateBashScript(scriptCfg) },
      node: { filename: 'garabashi_capture.mjs', content: generateNodeScript(scriptCfg) },
      powershell: { filename: 'garabashi_capture.ps1', content: generatePowerShellScript(scriptCfg) },
    };

    const selected = map[type] ?? map.python;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${selected.filename}"`);
    res.send(selected.content);
  });

  app.use('/media', (req: Request, res: Response, next) => {
    const safeRel = path.normalize(req.path).replace(/^(\.\.[/\\])+/, '');
    const target = path.join(CAPTURES_ROOT, safeRel);
    if (!target.startsWith(CAPTURES_ROOT)) {
      res.status(403).end();
      return;
    }
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      if (req.query.download === '1') {
        res.download(target, path.basename(target));
        return;
      }
      res.sendFile(target);
      return;
    }
    next();
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Garabashi capture studio listening on http://localhost:${PORT} (TZ=${CAPTURE_TZ})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
