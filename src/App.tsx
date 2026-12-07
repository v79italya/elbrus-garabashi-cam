import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Camera,
  Check,
  Clock,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  GitBranch,
  Images,
  Layers,
  Play,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  CAMERA_INFO,
  generateBashScript,
  generateNodeScript,
  generatePowerShellScript,
  generatePythonScript,
} from '../lib/scripts';

interface StatusResponse {
  camera: typeof CAMERA_INFO;
  timezone: string;
  stream: {
    streamUrl: string;
    posterUrl: string | null;
    title: string;
    status: string;
    resolvedAt: string;
  };
  scheduler: {
    enabled: boolean;
    intervalMinutes: number;
    durationSeconds: number;
    photoSlideSeconds: number;
    retentionDays: number;
    nextRunAt: string | null;
  };
  captureState: {
    isCapturing: boolean;
    isCompiling: boolean;
    captureStartedAt: string | null;
    lastError: string | null;
  };
  stats: {
    totalCaptures: number;
    todayCaptures: number;
    todayDate: string;
    totalBytes: number;
    dailyCompiledCount: number;
    maxDailyVideos: number;
  };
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

interface StaticManifest {
  repo?: string;
  retentionDays?: number;
  maxVideos?: number;
  updatedAt?: string | null;
  days?: Array<{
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
  }>;
}

interface GitHubReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
  created_at?: string;
}

interface GitHubRelease {
  tag_name: string;
  published_at: string;
  assets: GitHubReleaseAsset[];
}

type ScriptLang = 'python' | 'bash' | 'node' | 'powershell';

const STORAGE_REPO_KEY = 'elbrus_github_repo';

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 КБ';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function formatDurationMMSS(totalSec: number): string {
  if (totalSec <= 0) return '0 мин 00 с';
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m} мин ${String(s).padStart(2, '0')} с`;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatTimeOnly(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('ru-RU', {
    timeZone: 'Europe/Moscow',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function parseStampToIso(stamp: string): string {
  const isoLocal = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(
    9,
    11,
  )}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}+03:00`;
  const d = new Date(isoLocal);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

export default function App() {
  const [staticMode, setStaticMode] = useState(false);
  const [githubRepo, setGithubRepo] = useState<string>(() => {
    const envRepo = import.meta.env.VITE_GITHUB_REPO as string | undefined;
    if (envRepo && envRepo.includes('/')) return envRepo.trim();
    try {
      return localStorage.getItem(STORAGE_REPO_KEY) || '';
    } catch {
      return '';
    }
  });
  const [repoInput, setRepoInput] = useState(githubRepo);

  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [captures, setCaptures] = useState<CaptureItem[]>([]);
  const [dailyList, setDailyList] = useState<DailyCompilation[]>([]);
  const [loading, setLoading] = useState(true);
  const [capturingNow, setCapturingNow] = useState(false);
  const [compilingDate, setCompilingDate] = useState<string | null>(null);
  const [savingScheduler, setSavingScheduler] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [snapshotUrl, setSnapshotUrl] = useState<string>('');
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const [refreshingSnapshot, setRefreshingSnapshot] = useState(false);
  const [useWorkerProxy, setUseWorkerProxy] = useState(false);

  const [intervalMinutes, setIntervalMinutes] = useState(20);
  const [durationSeconds, setDurationSeconds] = useState(10);
  const [photoSlideSeconds, setPhotoSlideSeconds] = useState(2);
  const [outputDir, setOutputDir] = useState('./elbrus_captures');

  const [scriptLang, setScriptLang] = useState<ScriptLang>('python');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [activePlayer, setActivePlayer] = useState<{
    title: string;
    url: string;
    poster?: string;
  } | null>(null);

  const loadFromGitHubReleases = useCallback(async (repoSlug: string) => {
    const manifestDays = new Map<string, DailyCompilation>();

    try {
      const mRes = await fetch('/data/daily-manifest.json', { cache: 'no-store' });
      if (mRes.ok) {
        const mData = (await mRes.json()) as StaticManifest;
        if (!repoSlug && mData.repo && mData.repo.includes('/')) {
          repoSlug = mData.repo;
          setGithubRepo(mData.repo);
          setRepoInput(mData.repo);
        }
        for (const d of mData.days ?? []) {
          manifestDays.set(d.date, {
            ...d,
            rawClipCount: d.videoClipCount,
            rawPhotoCount: d.photoCount,
          });
        }
      }
    } catch {
      // ignore missing manifest
    }

    const stagingItems: CaptureItem[] = [];
    let workerProxyActive = false;

    const toAssetUrl = (rawUrl: string | null | undefined, proxy: boolean): string | null => {
      if (!rawUrl) return null;
      return proxy ? `/api/gh/asset?url=${encodeURIComponent(rawUrl)}` : rawUrl;
    };

    if (repoSlug && /^[^/\s]+\/[^/\s]+$/.test(repoSlug)) {
      try {
        let relRes = await fetch(`/api/gh/releases?repo=${encodeURIComponent(repoSlug)}`);
        if (relRes.ok && (relRes.headers.get('content-type') || '').includes('application/json')) {
          workerProxyActive = true;
        } else {
          relRes = await fetch(
            `https://api.github.com/repos/${repoSlug}/releases?per_page=15`,
            { headers: { Accept: 'application/vnd.github+json' } },
          );
        }
        setUseWorkerProxy(workerProxyActive);

        if (relRes.ok) {
          const releases = (await relRes.json()) as GitHubRelease[];
          const dailyTags = releases
            .filter((r) => /^daily-\d{4}-\d{2}-\d{2}$/.test(r.tag_name))
            .sort((a, b) => b.tag_name.localeCompare(a.tag_name))
            .slice(0, 4);

          for (const rel of dailyTags) {
            const dateStr = rel.tag_name.replace('daily-', '');
            const vAsset = rel.assets.find((a) => a.name === `elbrus_video_${dateStr}.mp4`);
            const pAsset = rel.assets.find((a) => a.name === `elbrus_photos_${dateStr}.mp4`);
            const existing = manifestDays.get(dateStr);
            manifestDays.set(dateStr, {
              date: dateStr,
              videoCompilationUrl:
                toAssetUrl(vAsset?.browser_download_url, workerProxyActive) ??
                existing?.videoCompilationUrl ??
                null,
              videoCompilationSizeBytes:
                vAsset?.size ?? existing?.videoCompilationSizeBytes ?? 0,
              videoClipCount: existing?.videoClipCount ?? 0,
              videoDurationSeconds: existing?.videoDurationSeconds ?? 0,
              photoCompilationUrl:
                toAssetUrl(pAsset?.browser_download_url, workerProxyActive) ??
                existing?.photoCompilationUrl ??
                null,
              photoCompilationSizeBytes:
                pAsset?.size ?? existing?.photoCompilationSizeBytes ?? 0,
              photoCount: existing?.photoCount ?? 0,
              photoDurationSeconds: existing?.photoDurationSeconds ?? 0,
              compiledAt: existing?.compiledAt ?? rel.published_at,
              rawClipCount: existing?.rawClipCount ?? 0,
              rawPhotoCount: existing?.rawPhotoCount ?? 0,
            });
          }

          const stagingReleases = releases.filter((r) =>
            /^staging-\d{4}-\d{2}-\d{2}$/.test(r.tag_name),
          );
          for (const stRel of stagingReleases) {
            const dateStr = stRel.tag_name.replace('staging-', '');
            const byId = new Map<string, { mp4?: GitHubReleaseAsset; jpg?: GitHubReleaseAsset }>();
            for (const asset of stRel.assets) {
              const m = asset.name.match(/^(garabashi_\d{8}_\d{6})\.(mp4|jpg)$/);
              if (!m) continue;
              const [, id, ext] = m;
              const rec = byId.get(id) ?? {};
              if (ext === 'mp4') rec.mp4 = asset;
              if (ext === 'jpg') rec.jpg = asset;
              byId.set(id, rec);
            }
            for (const [id, rec] of byId.entries()) {
              const stamp = id.replace('garabashi_', '');
              stagingItems.push({
                id,
                date: dateStr,
                timestamp: stamp,
                isoTime: parseStampToIso(stamp),
                videoUrl: toAssetUrl(rec.mp4?.browser_download_url, workerProxyActive),
                photoUrl: toAssetUrl(rec.jpg?.browser_download_url, workerProxyActive),
                videoSizeBytes: rec.mp4?.size ?? 0,
                photoSizeBytes: rec.jpg?.size ?? 0,
                durationSeconds: 10,
              });
            }
          }
        }
      } catch {
        // GitHub API temporarily unreachable
      }
    }

    const sortedDaily = Array.from(manifestDays.values())
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 4);
    stagingItems.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    setDailyList(sortedDaily);
    setCaptures(stagingItems);
    if (stagingItems[0]?.photoUrl) {
      setSnapshotUrl(stagingItems[0].photoUrl);
      setSnapshotFailed(false);
    } else {
      setSnapshotFailed(true);
    }
  }, []);

  const fetchAll = useCallback(async () => {
    try {
      const stRes = await fetch('/api/status');
      const contentType = stRes.headers.get('content-type') || '';
      if (!stRes.ok || !contentType.includes('application/json')) {
        setStaticMode(true);
        await loadFromGitHubReleases(githubRepo);
        return;
      }

      setStaticMode(false);
      setSnapshotUrl((prev) => prev || `/api/live-snapshot?t=${Date.now()}`);
      const [capRes, dailyRes] = await Promise.all([
        fetch('/api/captures'),
        fetch('/api/daily'),
      ]);

      const stData = (await stRes.json()) as StatusResponse;
      setStatus(stData);
      setIntervalMinutes(stData.scheduler.intervalMinutes);
      setDurationSeconds(stData.scheduler.durationSeconds);
      setPhotoSlideSeconds(stData.scheduler.photoSlideSeconds);

      if (capRes.ok) {
        const capData = (await capRes.json()) as { captures: CaptureItem[] };
        setCaptures(capData.captures);
      }
      if (dailyRes.ok) {
        const dailyData = (await dailyRes.json()) as { daily: DailyCompilation[] };
        setDailyList(dailyData.daily);
      }
    } catch {
      setStaticMode(true);
      await loadFromGitHubReleases(githubRepo);
    } finally {
      setLoading(false);
    }
  }, [githubRepo, loadFromGitHubReleases]);

  useEffect(() => {
    fetchAll();
    const timer = setInterval(() => {
      if (!staticMode) fetchAll();
    }, 10000);
    return () => clearInterval(timer);
  }, [fetchAll, staticMode]);

  const dailyMath = useMemo(() => {
    const safeInterval = Math.max(1, intervalMinutes);
    const safeDuration = Math.max(2, durationSeconds);
    const safeSlide = Math.max(1, photoSlideSeconds);
    const perHour = 60 / safeInterval;
    const perDay = Math.floor((24 * 60) / safeInterval);
    const totalVideoSec = perDay * safeDuration;
    const totalPhotoVideoSec = perDay * safeSlide;
    return {
      perHour: Number.isInteger(perHour) ? String(perHour) : perHour.toFixed(1),
      perDay,
      totalVideoSec,
      totalPhotoVideoSec,
    };
  }, [intervalMinutes, durationSeconds, photoSlideSeconds]);

  const currentScript = useMemo(() => {
    const cfg = {
      intervalMinutes,
      durationSeconds,
      outputDir,
      photoSlideSeconds,
      retentionDays: 4,
    };
    switch (scriptLang) {
      case 'python':
        return {
          filename: 'garabashi_capture.py',
          code: generatePythonScript(cfg),
          runHint: `python3 garabashi_capture.py --daemon`,
          cronHint: `python3 garabashi_capture.py --compile-day 2026-12-07`,
        };
      case 'bash':
        return {
          filename: 'garabashi_capture.sh',
          code: generateBashScript(cfg),
          runHint: `chmod +x garabashi_capture.sh && ./garabashi_capture.sh`,
          cronHint: `*/${intervalMinutes} * * * * /путь/garabashi_capture.sh >> /путь/garabashi.log 2>&1`,
        };
      case 'node':
        return {
          filename: 'garabashi_capture.mjs',
          code: generateNodeScript(cfg),
          runHint: `node garabashi_capture.mjs`,
          cronHint: `node garabashi_capture.mjs --once`,
        };
      case 'powershell':
        return {
          filename: 'garabashi_capture.ps1',
          code: generatePowerShellScript(cfg),
          runHint: `powershell -ExecutionPolicy Bypass -File .\\garabashi_capture.ps1`,
          cronHint: `Планировщик заданий Windows: каждые ${intervalMinutes} мин`,
        };
    }
  }, [scriptLang, intervalMinutes, durationSeconds, photoSlideSeconds, outputDir]);

  const handleRefreshSnapshot = () => {
    setRefreshingSnapshot(true);
    setSnapshotFailed(false);
    if (staticMode) {
      loadFromGitHubReleases(githubRepo).finally(() => setRefreshingSnapshot(false));
    } else {
      setSnapshotUrl(`/api/live-snapshot?t=${Date.now()}`);
    }
  };

  const handleCaptureNow = async () => {
    if (capturingNow || staticMode) return;
    setCapturingNow(true);
    setActionError(null);
    try {
      const res = await fetch('/api/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ durationSeconds }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Не удалось выполнить захват');
      }
      await fetchAll();
      handleRefreshSnapshot();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Ошибка захвата');
    } finally {
      setCapturingNow(false);
    }
  };

  const handleCompileDay = async (dateStr: string) => {
    if (compilingDate || staticMode) return;
    setCompilingDate(dateStr);
    setActionError(null);
    try {
      const res = await fetch(`/api/daily/${dateStr}/compile`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Не удалось собрать суточные видео');
      }
      await fetchAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Ошибка сборки');
    } finally {
      setCompilingDate(null);
    }
  };

  const handleDeleteDaily = async (dateStr: string) => {
    if (staticMode) return;
    try {
      const res = await fetch(`/api/daily/${dateStr}`, { method: 'DELETE' });
      if (res.ok) await fetchAll();
    } catch {
      // ignore
    }
  };

  const handleToggleScheduler = async (nextEnabled: boolean) => {
    if (staticMode) return;
    setSavingScheduler(true);
    setActionError(null);
    try {
      const res = await fetch('/api/scheduler', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: nextEnabled,
          intervalMinutes,
          durationSeconds,
          photoSlideSeconds,
        }),
      });
      if (!res.ok) throw new Error('Не удалось обновить расписание');
      await fetchAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Ошибка настройки');
    } finally {
      setSavingScheduler(false);
    }
  };

  const handleApplyScheduleParams = async () => {
    if (staticMode) return;
    setSavingScheduler(true);
    setActionError(null);
    try {
      const res = await fetch('/api/scheduler', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: status?.scheduler.enabled ?? true,
          intervalMinutes,
          durationSeconds,
          photoSlideSeconds,
        }),
      });
      if (!res.ok) throw new Error('Не удалось сохранить параметры');
      await fetchAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Ошибка сохранения');
    } finally {
      setSavingScheduler(false);
    }
  };

  const handleDeleteCapture = async (id: string) => {
    if (staticMode) return;
    try {
      const res = await fetch(`/api/captures/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setCaptures((prev) => prev.filter((item) => item.id !== id));
        await fetchAll();
      }
    } catch {
      // ignore
    }
  };

  const handleSaveGithubRepo = async () => {
    const cleaned = repoInput.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, '');
    setGithubRepo(cleaned);
    try {
      localStorage.setItem(STORAGE_REPO_KEY, cleaned);
    } catch {
      // ignore
    }
    setLoading(true);
    await loadFromGitHubReleases(cleaned);
    setLoading(false);
  };

  const handleDownloadClientScript = () => {
    const blob = new Blob([currentScript.code], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = currentScript.filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      // ignore
    }
  };

  const schedulerActive = status?.scheduler.enabled ?? true;
  const staticCompiledCount = dailyList.reduce(
    (acc, d) => acc + (d.videoCompilationUrl ? 1 : 0) + (d.photoCompilationUrl ? 1 : 0),
    0,
  );
  const staticTotalBytes =
    dailyList.reduce(
      (acc, d) => acc + d.videoCompilationSizeBytes + d.photoCompilationSizeBytes,
      0,
    ) + captures.reduce((acc, c) => acc + c.videoSizeBytes + c.photoSizeBytes, 0);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Top Bar Contract: exactly 3 zones separated by gap-8 */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1240px] items-center justify-between gap-8 px-6 py-3.5">
          <a
            href="#overview"
            className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            Эльбрус · Гарабаши 3847
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <a
              href="#overview"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Камера
            </a>
            <a
              href="#daily"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Суточные видео
            </a>
            <a
              href="#cloudflare"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              GitHub + Cloudflare
            </a>
            <a
              href="#scripts"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Скрипты
            </a>
            <a
              href="#archive"
              className="hover:text-slate-900 transition-colors whitespace-nowrap shrink-0"
            >
              Фрагменты
            </a>
          </nav>

          <div className="flex items-center shrink-0">
            {staticMode ? (
              <button
                type="button"
                onClick={handleRefreshSnapshot}
                disabled={refreshingSnapshot}
                className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-sky-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`h-4 w-4 ${refreshingSnapshot ? 'animate-spin' : ''}`} />
                <span>Обновить из GitHub</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleCaptureNow}
                disabled={capturingNow}
                className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-sky-700 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Camera className="h-4 w-4" />
                <span>{capturingNow ? `Запись ${durationSeconds}с...` : 'Захватить сейчас'}</span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1240px] px-6 py-8 space-y-14">
        {/* Section 1: Camera Overview + Scheduler */}
        <section id="overview" className="space-y-6">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
              <span>Камера №4</span>
              <span aria-hidden="true">·</span>
              <span>Станция «Гарабаши», 3847 м</span>
              <span aria-hidden="true">·</span>
              <span>Часовой пояс: Europe/Moscow (МСК)</span>
              <span aria-hidden="true">·</span>
              <span>Ротация: не дольше 4 суток (макс. 8 суточных видео)</span>
            </div>
            <h1 className="max-w-3xl text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl [text-wrap:balance]">
              Круглосуточная запись и суточная склейка видео и фото со станции «Гарабаши»
            </h1>
          </div>

          {actionError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
              Ошибка: {actionError}
            </div>
          )}

          {/* 2-Column Hero Split */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
            <div className="lg:col-span-7 flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white">
              <div className="relative aspect-video w-full bg-slate-900 overflow-hidden">
                {snapshotUrl && !snapshotFailed ? (
                  <img
                    src={snapshotUrl}
                    alt="Станция Гарабаши 3847 м — вид на Эльбрус"
                    referrerPolicy="no-referrer"
                    onLoad={() => setRefreshingSnapshot(false)}
                    onError={() => {
                      setSnapshotFailed(true);
                      setRefreshingSnapshot(false);
                    }}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center text-slate-300">
                    <Camera className="h-8 w-8 text-slate-400" />
                    <div className="text-sm font-medium text-white">
                      {staticMode
                        ? 'Последний кадр появится после первого запуска GitHub Actions'
                        : 'Живой кадр временно недоступен'}
                    </div>
                    <p className="max-w-md text-xs text-slate-400">
                      {staticMode
                        ? 'Подключите ваш GitHub-репозиторий ниже, и каждые 20 минут здесь будет обновляться последний снимок.'
                        : 'Нажмите «Обновить кадр», чтобы запросить свежий снимок напрямую с HLS-потока камеры №4.'}
                    </p>
                  </div>
                )}

                <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-4">
                  <div className="text-white">
                    <div className="text-sm font-semibold">
                      Станция «Гарабаши» · Вид на Эльбрус
                    </div>
                    <div className="text-xs text-slate-200 font-mono truncate">
                      {status?.stream.streamUrl ?? CAMERA_INFO.fallbackStreamUrl}
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 bg-white">
                <a
                  href={CAMERA_INFO.sourcePageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs text-sky-700 hover:underline"
                >
                  Источник: resort-elbrus.ru/webcams
                </a>
                <button
                  type="button"
                  onClick={handleRefreshSnapshot}
                  disabled={refreshingSnapshot}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshingSnapshot ? 'animate-spin' : ''}`} />
                  <span>{staticMode ? 'Обновить ленту' : 'Обновить кадр'}</span>
                </button>
              </div>
            </div>

            {/* Right: Scheduler Control or Cloudflare Pages + GitHub Repo Binding */}
            <div className="lg:col-span-5 flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6">
              {staticMode ? (
                <div className="space-y-4">
                  <div>
                    <h2 className="text-lg font-semibold text-slate-900">
                      Режим Cloudflare Pages + GitHub Actions
                    </h2>
                    <p className="mt-1 text-sm text-slate-500">
                      Сайт размещён на Cloudflare Pages. Скрипт в вашем GitHub-репозитории каждые 20
                      минут снимает 10с видео и фото, а в 00:10 МСК публикует 2 суточных видео.
                    </p>
                  </div>

                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-slate-700">
                      GitHub-репозиторий (формат: username/repo)
                    </span>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        placeholder="например: ivan/elbrus-camera"
                        value={repoInput}
                        onChange={(e) => setRepoInput(e.target.value)}
                        className="flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-mono text-slate-900 focus:border-sky-600 focus:bg-white focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={handleSaveGithubRepo}
                        className="rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Загрузить
                      </button>
                    </div>
                  </label>

                  <div className="border-t border-slate-100 pt-4 text-xs text-slate-600 space-y-2">
                    <div className="flex items-center justify-between">
                      <span>Планировщик записи:</span>
                      <span className="font-mono font-medium text-slate-900">
                        GitHub Actions (*/20 * * * *)
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>Суточная склейка:</span>
                      <span className="font-mono font-medium text-slate-900">00:10 МСК</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>Хранение релизов:</span>
                      <span className="font-mono font-medium text-slate-900">
                        4 суток (макс. 8 видео)
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <h2 className="text-lg font-semibold text-slate-900">
                        Автоматический режим 24/7
                      </h2>
                      <p className="mt-0.5 text-sm text-slate-500">
                        Захват в :00, :20, :40 и суточная сборка в 00:01 МСК.
                      </p>
                    </div>
                    <span
                      className={`text-xs font-medium whitespace-nowrap shrink-0 ${
                        schedulerActive ? 'text-emerald-700' : 'text-slate-500'
                      }`}
                    >
                      {schedulerActive ? 'Активен 24/7' : 'Пауза'}
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-3">
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700">Интервал (мин)</span>
                      <input
                        type="number"
                        min={1}
                        max={1440}
                        value={intervalMinutes}
                        onChange={(e) =>
                          setIntervalMinutes(Math.max(1, Number(e.target.value) || 20))
                        }
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-sky-600 focus:bg-white focus:outline-none"
                      />
                    </label>

                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700">Клип (сек)</span>
                      <input
                        type="number"
                        min={2}
                        max={60}
                        value={durationSeconds}
                        onChange={(e) =>
                          setDurationSeconds(Math.max(2, Number(e.target.value) || 10))
                        }
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-sky-600 focus:bg-white focus:outline-none"
                      />
                    </label>

                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700">Фото (сек)</span>
                      <input
                        type="number"
                        min={1}
                        max={15}
                        value={photoSlideSeconds}
                        onChange={(e) =>
                          setPhotoSlideSeconds(Math.max(1, Number(e.target.value) || 2))
                        }
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-sky-600 focus:bg-white focus:outline-none"
                      />
                    </label>
                  </div>

                  <div className="border-t border-slate-100 pt-4 text-xs text-slate-600 space-y-2">
                    <div className="flex items-center justify-between">
                      <span>Следующий захват (МСК):</span>
                      <span className="font-mono tabular-nums font-medium text-slate-900">
                        {schedulerActive
                          ? formatTimeOnly(status?.scheduler.nextRunAt ?? null)
                          : 'Остановлен'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>Суточная сборка (видео + фото):</span>
                      <span className="font-mono font-medium text-slate-900">00:01 МСК</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>Лимит хранения на сайте:</span>
                      <span className="font-mono font-medium text-slate-900">
                        4 суток (макс. 8 видео)
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {staticMode ? (
                <div className="mt-6 flex items-center gap-3">
                  {githubRepo && (
                    <a
                      href={`https://github.com/${githubRepo}/actions`}
                      target="_blank"
                      rel="noreferrer"
                      className="flex-1 inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors whitespace-nowrap"
                    >
                      <GitBranch className="h-4 w-4" />
                      <span>Открыть GitHub Actions</span>
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </div>
              ) : (
                <div className="mt-6 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={savingScheduler}
                    onClick={() => handleToggleScheduler(!schedulerActive)}
                    className={`flex-1 inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      schedulerActive
                        ? 'border border-slate-300 bg-white text-slate-900 hover:bg-slate-50'
                        : 'bg-slate-900 text-white hover:bg-slate-800'
                    }`}
                  >
                    <Clock className="h-4 w-4" />
                    <span>
                      {schedulerActive ? 'Остановить цикл 24/7' : 'Запустить цикл 24/7'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={savingScheduler}
                    onClick={handleApplyScheduleParams}
                    className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Применить
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* 4-Column KPI Strip */}
          <div className="grid grid-cols-2 divide-y sm:grid-cols-4 sm:divide-y-0 sm:divide-x divide-slate-200 rounded-xl border border-slate-200 bg-white">
            <div className="p-5">
              <div className="text-xs text-slate-500">Цикл захвата</div>
              <div className="mt-1 text-2xl font-bold tracking-tight text-slate-950 tabular-nums">
                {dailyMath.perHour} раза / час
              </div>
              <div className="mt-1 text-xs text-slate-500 tabular-nums">
                {dailyMath.perDay} клипов + {dailyMath.perDay} фото/сут
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs text-slate-500">Суточное видео из клипов</div>
              <div className="mt-1 text-2xl font-bold tracking-tight text-slate-950 tabular-nums">
                {formatDurationMMSS(dailyMath.totalVideoSec)}
              </div>
              <div className="mt-1 text-xs text-slate-500 tabular-nums">
                {dailyMath.perDay} видео × {durationSeconds} сек
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs text-slate-500">Суточное видео из фото</div>
              <div className="mt-1 text-2xl font-bold tracking-tight text-slate-950 tabular-nums">
                {formatDurationMMSS(dailyMath.totalPhotoVideoSec)}
              </div>
              <div className="mt-1 text-xs text-slate-500 tabular-nums">
                {dailyMath.perDay} фото × {photoSlideSeconds} сек
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs text-slate-500">Суточных видео на сайте</div>
              <div className="mt-1 text-2xl font-bold tracking-tight text-slate-950 tabular-nums">
                {staticMode ? staticCompiledCount : status?.stats.dailyCompiledCount ?? 0} /{' '}
                {status?.stats.maxDailyVideos ?? 8}
              </div>
              <div className="mt-1 text-xs text-slate-500 tabular-nums">
                Хранение: 4 дня ·{' '}
                {formatBytes(staticMode ? staticTotalBytes : status?.stats.totalBytes ?? 0)}
              </div>
            </div>
          </div>
        </section>

        {/* Section 2: Daily Compiled Videos (Max 4 days / 8 videos) */}
        <section id="daily" className="space-y-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="text-2xl font-bold tracking-tight text-slate-950">
                Суточные видео для скачивания (архив за 4 суток)
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Каждые сутки формируются ровно два файла: склейка всех 10-секундных роликов (до
                12 мин) и видеоряд из всех фото по {photoSlideSeconds} сек на кадр (до 2 мин 24 с).
                Хранятся не дольше 4 суток (максимум 8 итоговых файлов).
              </p>
            </div>

            {!staticMode && status?.stats.todayDate && (
              <button
                type="button"
                disabled={Boolean(compilingDate)}
                onClick={() => handleCompileDay(status.stats.todayDate)}
                className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 transition-colors disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Layers className="h-4 w-4" />
                <span>
                  {compilingDate === status.stats.todayDate
                    ? 'Идёт сборка...'
                    : `Собрать за сегодня (${status.stats.todayCaptures})`}
                </span>
              </button>
            )}
          </div>

          {loading ? (
            <div className="h-48 animate-pulse rounded-xl border border-slate-200 bg-white" />
          ) : dailyList.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-white px-6 py-12 text-center">
              <Layers className="h-8 w-8 text-slate-400" />
              <h3 className="mt-3 text-base font-semibold text-slate-900">
                Суточных сборок пока нет
              </h3>
              <p className="mt-1 max-w-lg text-sm text-slate-500">
                {staticMode
                  ? 'После подключения GitHub Actions и первого суточного запуска в 00:10 МСК (или ручного запуска Compile Daily Videos) здесь появятся оба файла за каждые сутки.'
                  : 'Автосборка запускается ежедневно в 00:01 МСК, а также вы можете сделать пару тестовых захватов кнопкой «Захватить сейчас» и нажать «Собрать за сегодня».'}
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {dailyList.map((day) => (
                <div
                  key={day.date}
                  className="overflow-hidden rounded-xl border border-slate-200 bg-white"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/70 px-5 py-3">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-semibold text-slate-950 font-mono tabular-nums">
                        {day.date}
                      </span>
                      <span className="text-slate-400" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-xs text-slate-600 tabular-nums">
                        Исходников за день: {day.rawClipCount || day.videoClipCount} клипов и{' '}
                        {day.rawPhotoCount || day.photoCount} фото
                      </span>
                      {day.compiledAt && (
                        <>
                          <span className="text-slate-400" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-xs text-slate-500 tabular-nums">
                            Собрано: {formatDateTime(day.compiledAt)}
                          </span>
                        </>
                      )}
                    </div>

                    {!staticMode && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={
                            Boolean(compilingDate) ||
                            (day.rawClipCount === 0 && day.rawPhotoCount === 0)
                          }
                          onClick={() => handleCompileDay(day.date)}
                          className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 ${
                              compilingDate === day.date ? 'animate-spin' : ''
                            }`}
                          />
                          <span>
                            {compilingDate === day.date ? 'Сборка...' : 'Пересобрать'}
                          </span>
                        </button>

                        {(day.videoCompilationUrl || day.photoCompilationUrl) && (
                          <button
                            type="button"
                            onClick={() => handleDeleteDaily(day.date)}
                            aria-label={`Удалить суточные видео за ${day.date}`}
                            className="inline-flex items-center justify-center rounded-md p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 transition-colors cursor-pointer"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 divide-y divide-slate-200 md:grid-cols-2 md:divide-y-0 md:divide-x">
                    <div className="flex items-center justify-between gap-4 p-5">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                          <Film className="h-4 w-4 text-sky-600" />
                          <span>Видео из видеоклипов (12 мин при 72 шт.)</span>
                        </div>
                        {day.videoCompilationUrl ? (
                          <div className="text-xs text-slate-500 tabular-nums">
                            {day.videoClipCount > 0 ? `${day.videoClipCount} клипов · ` : ''}
                            {day.videoDurationSeconds > 0
                              ? `${formatDurationMMSS(day.videoDurationSeconds)} · `
                              : ''}
                            {formatBytes(day.videoCompilationSizeBytes)}
                          </div>
                        ) : (
                          <div className="text-xs text-slate-400">Ещё не собрано</div>
                        )}
                      </div>

                      {day.videoCompilationUrl && (
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setActivePlayer({
                                title: `${day.date} · Суточное видео из клипов`,
                                url: day.videoCompilationUrl!,
                              })
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                          >
                            <Play className="h-3.5 w-3.5" />
                            <span>Смотреть</span>
                          </button>
                          <a
                            href={
                              staticMode
                                ? useWorkerProxy
                                  ? `${day.videoCompilationUrl}&download=1`
                                  : day.videoCompilationUrl
                                : `${day.videoCompilationUrl}?download=1`
                            }
                            download={`elbrus_video_${day.date}.mp4`}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700 whitespace-nowrap"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>Скачать MP4</span>
                          </a>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-4 p-5">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                          <Images className="h-4 w-4 text-sky-600" />
                          <span>Видео из фото по {photoSlideSeconds}с (2 мин 24 с при 72 шт.)</span>
                        </div>
                        {day.photoCompilationUrl ? (
                          <div className="text-xs text-slate-500 tabular-nums">
                            {day.photoCount > 0 ? `${day.photoCount} фото · ` : ''}
                            {day.photoDurationSeconds > 0
                              ? `${formatDurationMMSS(day.photoDurationSeconds)} · `
                              : ''}
                            {formatBytes(day.photoCompilationSizeBytes)}
                          </div>
                        ) : (
                          <div className="text-xs text-slate-400">Ещё не собрано</div>
                        )}
                      </div>

                      {day.photoCompilationUrl && (
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setActivePlayer({
                                title: `${day.date} · Суточное видео из фото`,
                                url: day.photoCompilationUrl!,
                              })
                            }
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                          >
                            <Play className="h-3.5 w-3.5" />
                            <span>Смотреть</span>
                          </button>
                          <a
                            href={
                              staticMode
                                ? useWorkerProxy
                                  ? `${day.photoCompilationUrl}&download=1`
                                  : day.photoCompilationUrl
                                : `${day.photoCompilationUrl}?download=1`
                            }
                            download={`elbrus_photos_${day.date}.mp4`}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700 whitespace-nowrap"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>Скачать MP4</span>
                          </a>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Section 3: Free GitHub Actions + Cloudflare Pages Setup Guide */}
        <section id="cloudflare" className="space-y-5">
          <div>
            <h2 className="text-2xl font-bold tracking-tight text-slate-950">
              Бесплатный запуск 24/7: GitHub Actions + Cloudflare Pages (без VPS)
            </h2>
            <p className="mt-1 max-w-3xl text-sm text-slate-600">
              Всё уже настроено в проекте: два workflow в{' '}
              <span className="font-mono">.github/workflows/</span> и скрипт{' '}
              <span className="font-mono">scripts/ci_capture.py</span>. Банковская карта не
              требуется ни на GitHub, ни в Cloudflare Pages.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
              <div className="flex items-center gap-2 text-base font-semibold text-slate-900">
                <GitBranch className="h-5 w-5 text-sky-600" />
                <span>Шаг 1. Выложите проект на GitHub (бесплатный планировщик)</span>
              </div>
              <ol className="list-decimal pl-5 space-y-2 text-sm text-slate-600">
                <li>
                  Нажмите кнопку <strong>GitHub</strong> вверху в AI Studio (или загрузите код в
                  новый репозиторий на <span className="font-mono">github.com</span> — для
                  безлимитных минут Actions лучше выбрать <strong>Public</strong> репозиторий).
                </li>
                <li>
                  Откройте вкладку <strong>Actions</strong> в репозитории и разрешите запуск
                  workflow:
                  <ul className="mt-1 list-disc pl-5 text-xs text-slate-500 space-y-1">
                    <li>
                      <span className="font-mono">capture-20min.yml</span> — каждые 20 минут
                      снимает 10с MP4 + JPG и сохраняет в черновой релиз{' '}
                      <span className="font-mono">staging-YYYY-MM-DD</span>.
                    </li>
                    <li>
                      <span className="font-mono">compile-daily.yml</span> — в 00:10 МСК склеивает
                      два суточных видео (12 мин и 2 мин 24 с), удаляет релизы старше 4 суток
                      (максимум 8 видео) и обновляет{' '}
                      <span className="font-mono">public/data/daily-manifest.json</span>.
                    </li>
                  </ul>
                </li>
                <li>
                  В настройках репозитория (<strong>Settings → Actions → General → Workflow
                  permissions</strong>) выберите <strong>Read and write permissions</strong>.
                </li>
              </ol>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
              <div className="flex items-center gap-2 text-base font-semibold text-slate-900">
                <Cloud className="h-5 w-5 text-sky-600" />
                <span>Шаг 2. Подключите репозиторий в dash.cloudflare.com</span>
              </div>
              <ol className="list-decimal pl-5 space-y-2 text-sm text-slate-600">
                <li>
                  Откройте <span className="font-mono">dash.cloudflare.com</span> →{' '}
                  <strong>Workers &amp; Pages → Create → Pages → Connect to Git</strong> и выберите
                  ваш GitHub-репозиторий.
                </li>
                <li>
                  Укажите настройки сборки:
                  <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs font-mono space-y-1 text-slate-800">
                    <div>
                      Build command: <span className="font-semibold">npm run build</span>
                    </div>
                    <div>
                      Build output directory: <span className="font-semibold">dist</span>
                    </div>
                    <div>
                      Environment variable (опц.):{' '}
                      <span className="font-semibold">VITE_GITHUB_REPO=ваш_ник/репозиторий</span>
                    </div>
                  </div>
                </li>
                <li>
                  Готово! Каждые сутки после сборки видео Cloudflare Pages автоматически обновит
                  страницу с актуальными ссылками на скачивание за последние 4 дня.
                </li>
              </ol>
            </div>
          </div>
        </section>

        {/* Section 4: Standalone Scripts */}
        <section id="scripts" className="space-y-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h2 className="text-2xl font-bold tracking-tight text-slate-950">
                Автономные скрипты (для ПК, сервера или Termux)
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Python-скрипт также включает суточную сборку (видео 12 мин + фото-слайдшоу 2 мин
                24 с) и очистку старше 4 суток.
              </p>
            </div>

            <div className="inline-flex items-center gap-1 rounded-lg bg-slate-200/75 p-1 shrink-0 self-start sm:self-auto">
              {(
                [
                  { id: 'python', label: 'Python 3' },
                  { id: 'bash', label: 'Bash + Cron' },
                  { id: 'node', label: 'Node.js' },
                  { id: 'powershell', label: 'PowerShell' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setScriptLang(tab.id)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    scriptLang === tab.id
                      ? 'bg-white text-slate-950 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <label className="flex flex-col sm:flex-row sm:items-center gap-3">
              <span className="text-xs font-medium text-slate-700 whitespace-nowrap">
                Папка сохранения в скрипте:
              </span>
              <div className="relative flex-1 max-w-md">
                <FolderOpen className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                <input
                  type="text"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 py-1.5 text-sm font-mono text-slate-900 focus:border-sky-600 focus:bg-white focus:outline-none"
                />
              </div>
            </label>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-950 text-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-3 bg-slate-900">
              <div className="flex items-center gap-2 text-xs font-mono text-slate-300">
                <Terminal className="h-4 w-4 text-sky-400" />
                <span>{currentScript.filename}</span>
                <span className="text-slate-500">·</span>
                <span className="text-slate-400">
                  {intervalMinutes} мин / {durationSeconds} сек · {photoSlideSeconds}с на фото · 4 сут
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => copyText('script', currentScript.code)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {copiedKey === 'script' ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Скопировано</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Копировать</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleDownloadClientScript}
                  className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Скачать файл</span>
                </button>
              </div>
            </div>

            <pre className="max-h-[400px] overflow-auto p-5 text-xs leading-relaxed font-mono text-slate-200">
              <code>{currentScript.code}</code>
            </pre>

            <div className="grid grid-cols-1 divide-y divide-slate-800 border-t border-slate-800 bg-slate-900/70 md:grid-cols-2 md:divide-y-0 md:divide-x">
              <div className="px-4 py-3 text-xs">
                <div className="text-slate-400">Постоянный запуск 24/7</div>
                <div className="mt-1 font-mono text-sky-300 select-all">{currentScript.runHint}</div>
              </div>
              <div className="px-4 py-3 text-xs">
                <div className="text-slate-400">Дополнительно / Cron</div>
                <div className="mt-1 font-mono text-slate-200 select-all">
                  {currentScript.cronHint}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Section 5: Individual 10s Clips & Photos */}
        <section id="archive" className="space-y-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="text-2xl font-bold tracking-tight text-slate-950">
                Отдельные 10-секундные фрагменты и скриншоты
              </h2>
              <p className="mt-1 text-sm text-slate-600">
                Свежие захваты каждые 20 минут, из которых в конце суток собираются два итоговых
                файла.
              </p>
            </div>

            {!staticMode && (
              <button
                type="button"
                onClick={handleCaptureNow}
                disabled={capturingNow}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-900 hover:bg-slate-50 transition-colors disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Film className="h-4 w-4 text-sky-600" />
                <span>{capturingNow ? 'Идёт запись...' : `Снять тестовые ${durationSeconds} сек`}</span>
              </button>
            )}
          </div>

          {loading ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {[1, 2, 3].map((n) => (
                <div
                  key={n}
                  className="h-64 animate-pulse rounded-xl border border-slate-200 bg-white"
                />
              ))}
            </div>
          ) : captures.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-white px-6 py-12 text-center">
              <Film className="h-8 w-8 text-slate-400" />
              <h3 className="mt-3 text-base font-semibold text-slate-900">Фрагментов пока нет</h3>
              <p className="mt-1 max-w-md text-sm text-slate-500">
                {staticMode
                  ? 'После запуска workflow «Capture Garabashi 3847m» в GitHub Actions здесь будут отображаться все сегодняшние 10-секундные фрагменты и фото.'
                  : 'Планировщик уже включён и сработает в ближайшие :00, :20 или :40 минут, либо нажмите кнопку ниже для мгновенного тестового захвата.'}
              </p>
              {!staticMode && (
                <button
                  type="button"
                  onClick={handleCaptureNow}
                  disabled={capturingNow}
                  className="mt-5 inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-700 transition-colors cursor-pointer"
                >
                  <Camera className="h-4 w-4" />
                  <span>{capturingNow ? 'Запись...' : 'Сделать первый захват'}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {captures.map((item) => (
                <article
                  key={item.id}
                  className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white"
                >
                  <div className="relative aspect-video bg-slate-900 overflow-hidden">
                    {item.photoUrl ? (
                      <img
                        src={item.photoUrl}
                        alt={`Гарабаши ${item.timestamp}`}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full items-center justify-center text-xs text-slate-400">
                        Нет превью
                      </div>
                    )}
                    {item.videoUrl && (
                      <button
                        type="button"
                        onClick={() =>
                          setActivePlayer({
                            title: `Гарабаши 3847 м · ${formatDateTime(item.isoTime)}`,
                            url: item.videoUrl!,
                            poster: item.photoUrl ?? undefined,
                          })
                        }
                        aria-label={`Воспроизвести ${item.id}`}
                        className="absolute inset-0 flex items-center justify-center bg-black/20 hover:bg-black/35 transition-colors cursor-pointer"
                      >
                        <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/95 text-slate-950 shadow-sm">
                          <Play className="h-5 w-5 ml-0.5" />
                        </span>
                      </button>
                    )}
                  </div>

                  <div className="flex flex-1 flex-col justify-between p-4 space-y-3">
                    <div>
                      <div className="text-sm font-semibold text-slate-900 tabular-nums">
                        {formatDateTime(item.isoTime)} (МСК)
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
                        <span>MP4 · {formatBytes(item.videoSizeBytes)}</span>
                        <span aria-hidden="true">·</span>
                        <span>JPG · {formatBytes(item.photoSizeBytes)}</span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-slate-100 pt-3">
                      <div className="flex items-center gap-2">
                        {item.videoUrl && (
                          <a
                            href={
                              staticMode
                                ? useWorkerProxy
                                  ? `${item.videoUrl}&download=1`
                                  : item.videoUrl
                                : `${item.videoUrl}?download=1`
                            }
                            download={`${item.id}.mp4`}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>MP4</span>
                          </a>
                        )}
                        {item.photoUrl && (
                          <a
                            href={
                              staticMode
                                ? useWorkerProxy
                                  ? `${item.photoUrl}&download=1`
                                  : item.photoUrl
                                : `${item.photoUrl}?download=1`
                            }
                            download={`${item.id}.jpg`}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>JPG</span>
                          </a>
                        )}
                      </div>

                      {!staticMode && (
                        <button
                          type="button"
                          onClick={() => handleDeleteCapture(item.id)}
                          aria-label={`Удалить ${item.id}`}
                          className="inline-flex items-center justify-center rounded-md p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600 transition-colors cursor-pointer"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </main>

      {/* Video Playback Modal */}
      {activePlayer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setActivePlayer(null)}
        >
          <div
            className="w-full max-w-4xl overflow-hidden rounded-xl border border-slate-700 bg-slate-950"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3 text-white">
              <div className="text-sm font-medium tabular-nums">{activePlayer.title}</div>
              <button
                type="button"
                onClick={() => setActivePlayer(null)}
                aria-label="Закрыть видео"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-white cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <video
              src={activePlayer.url}
              poster={activePlayer.poster}
              controls
              autoPlay
              className="aspect-video w-full bg-black"
            />
          </div>
        </div>
      )}
    </div>
  );
}
