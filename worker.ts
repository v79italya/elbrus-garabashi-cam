interface Env {
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
}

const DEFAULT_REPO = 'v79italya/elbrus-garabashi-cam';
const ALLOWED_ASSET_PREFIX = `https://github.com/${DEFAULT_REPO}/releases/download/`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/status') {
      return Response.json(
        { staticMode: true, repo: DEFAULT_REPO },
        { status: 404, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    if (url.pathname === '/api/gh/releases') {
      const repoParam = url.searchParams.get('repo') || DEFAULT_REPO;
      if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repoParam)) {
        return Response.json({ error: 'Invalid repo' }, { status: 400 });
      }

      const ghRes = await fetch(
        `https://api.github.com/repos/${repoParam}/releases?per_page=15`,
        {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'elbrus-garabashi-cam-worker',
          },
          cf: { cacheTtl: 60, cacheEverything: true },
        } as RequestInit,
      );

      return new Response(ghRes.body, {
        status: ghRes.status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
        },
      });
    }

    if (url.pathname === '/api/gh/asset') {
      const targetUrl = url.searchParams.get('url') || '';
      const isDownload = url.searchParams.get('download') === '1';

      if (
        !targetUrl.startsWith(ALLOWED_ASSET_PREFIX) &&
        !/^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/releases\/download\//.test(
          targetUrl,
        )
      ) {
        return new Response('Forbidden asset URL', { status: 403 });
      }

      const forwardHeaders = new Headers();
      const range = request.headers.get('Range');
      if (range) forwardHeaders.set('Range', range);
      forwardHeaders.set('User-Agent', 'elbrus-garabashi-cam-worker');

      const upstream = await fetch(targetUrl, {
        headers: forwardHeaders,
        redirect: 'follow',
      });

      const headers = new Headers(upstream.headers);
      const lower = targetUrl.toLowerCase();
      if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
        headers.set('Content-Type', 'image/jpeg');
      } else if (lower.endsWith('.mp4')) {
        headers.set('Content-Type', 'video/mp4');
      }

      if (isDownload) {
        const filename = targetUrl.split('/').pop() || 'elbrus.mp4';
        headers.set('Content-Disposition', `attachment; filename="${filename}"`);
      } else {
        headers.delete('Content-Disposition');
      }

      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Cache-Control', 'public, max-age=3600');

      return new Response(upstream.body, {
        status: upstream.status,
        headers,
      });
    }

    return env.ASSETS.fetch(request);
  },
};
