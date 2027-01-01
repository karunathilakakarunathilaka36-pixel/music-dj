import 'dotenv/config';
import express, {type Request, type Response} from 'express';
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function isBadPlaceholderTitle(title: string, videoId: string): boolean {
  const clean = title.trim();
  if (!clean) return true;
  if (clean.toLowerCase() === videoId.toLowerCase()) return true;
  if (/^youtube track\s*\(/i.test(clean)) return true;
  if (/^youtube$/i.test(clean)) return true;
  if (/^untitled/i.test(clean)) return true;
  return false;
}

function parseIsoDurationToSeconds(iso: string): number {
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return 0;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  return hours * 3600 + minutes * 60 + seconds;
}

function parseClockDurationToSeconds(raw: string): number {
  const clean = raw.trim();
  if (!clean) return 0;
  const parts = clean.split(/[:.]/).map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

interface ParsedSearchTrack {
  id: string;
  videoId: string;
  title: string;
  artist: string;
  source: 'youtube';
  duration: number;
  artwork: string;
  publishedAt: string;
}

async function searchYouTubePublic(
  query: string,
  maxResults: number,
  signal: AbortSignal,
): Promise<ParsedSearchTrack[]> {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const resp = await fetch(url, {
    signal,
    headers: {
      'Accept-Language': 'si,en;q=0.9',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    },
  });

  if (!resp.ok) {
    throw new Error(`YouTube search responded with ${resp.status}`);
  }

  const html = await resp.text();
  const markerMatch = html.match(/var ytInitialData = (\{.+?\});<\/script>/s);
  if (!markerMatch) {
    return [];
  }

  const data = JSON.parse(markerMatch[1]) as {
    contents?: {
      twoColumnSearchResultsRenderer?: {
        primaryContents?: {
          sectionListRenderer?: {
            contents?: Array<{
              itemSectionRenderer?: {
                contents?: Array<{
                  videoRenderer?: {
                    videoId?: string;
                    title?: {runs?: Array<{text?: string}>; simpleText?: string};
                    ownerText?: {runs?: Array<{text?: string}>};
                    longBylineText?: {runs?: Array<{text?: string}>};
                    shortBylineText?: {runs?: Array<{text?: string}>};
                    lengthText?: {simpleText?: string};
                    publishedTimeText?: {simpleText?: string};
                    thumbnail?: {thumbnails?: Array<{url?: string}>};
                  };
                }>;
              };
            }>;
          };
        };
      };
    };
  };

  const sections =
    data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ??
    [];
  const results: ParsedSearchTrack[] = [];
  const seen = new Set<string>();

  for (const section of sections) {
    for (const item of section.itemSectionRenderer?.contents ?? []) {
      const v = item.videoRenderer;
      if (!v?.videoId || !/^[a-zA-Z0-9_-]{11}$/.test(v.videoId)) continue;
      if (seen.has(v.videoId)) continue;

      const rawTitle =
        v.title?.runs?.map((r) => r.text || '').join('') || v.title?.simpleText || '';
      const title = decodeHtmlEntities(rawTitle).trim();
      if (!title || isBadPlaceholderTitle(title, v.videoId)) continue;

      const rawArtist =
        v.ownerText?.runs?.map((r) => r.text || '').join('') ||
        v.longBylineText?.runs?.map((r) => r.text || '').join('') ||
        v.shortBylineText?.runs?.map((r) => r.text || '').join('') ||
        'YouTube';

      const thumb =
        v.thumbnail?.thumbnails?.slice(-1)?.[0]?.url ||
        `https://i.ytimg.com/vi/${encodeURIComponent(v.videoId)}/hqdefault.jpg`;

      seen.add(v.videoId);
      results.push({
        id: `yt-${v.videoId}`,
        videoId: v.videoId,
        title,
        artist: decodeHtmlEntities(rawArtist).trim() || 'YouTube',
        source: 'youtube',
        duration: v.lengthText?.simpleText
          ? parseClockDurationToSeconds(v.lengthText.simpleText)
          : 0,
        artwork: thumb,
        publishedAt: v.publishedTimeText?.simpleText || '',
      });

      if (results.length >= maxResults) {
        return results;
      }
    }
  }

  return results;
}

interface YouTubeSearchItem {
  id?: {videoId?: string};
  snippet?: {
    title?: string;
    channelTitle?: string;
    publishedAt?: string;
    thumbnails?: {
      high?: {url?: string};
      medium?: {url?: string};
      default?: {url?: string};
    };
  };
}

interface YouTubeVideoDetailItem {
  id?: string;
  contentDetails?: {duration?: string};
}

async function createServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({limit: '100kb'}));

  app.get('/api/status', (_req: Request, res: Response) => {
    const apiKey = process.env.YOUTUBE_API_KEY?.trim();
    const hasApiKey = Boolean(apiKey && apiKey !== 'MY_YOUTUBE_API_KEY');
    res.json({
      youtubeConfigured: true,
      searchMode: hasApiKey ? 'api' : 'live',
    });
  });

  app.get('/api/youtube/oembed', async (req: Request, res: Response) => {
    const rawId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!/^[a-zA-Z0-9_-]{11}$/.test(rawId)) {
      res.status(400).json({error: 'Invalid YouTube video ID.'});
      return;
    }

    const targetUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(rawId)}`;
    const defaultArtwork = `https://i.ytimg.com/vi/${encodeURIComponent(rawId)}/hqdefault.jpg`;
    const fetchHeaders = {
      'Accept-Language': 'si,en;q=0.9',
      'User-Agent':
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    };

    const tryJsonEndpoint = async (endpointUrl: string) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6500);
      try {
        const resp = await fetch(endpointUrl, {signal: controller.signal, headers: fetchHeaders});
        if (!resp.ok) return null;
        const data = (await resp.json()) as {
          title?: string;
          author_name?: string;
          thumbnail_url?: string;
          error?: string;
        };
        if (data.error) return null;
        const title = data.title ? decodeHtmlEntities(data.title).trim() : '';
        if (isBadPlaceholderTitle(title, rawId)) return null;
        return {
          videoId: rawId,
          title,
          artist: data.author_name ? decodeHtmlEntities(data.author_name).trim() : 'YouTube',
          artwork: data.thumbnail_url || defaultArtwork,
          resolved: true,
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timeout);
      }
    };

    // 1. Official YouTube oEmbed
    const primary = await tryJsonEndpoint(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(targetUrl)}&format=json`,
    );
    if (primary) {
      res.json(primary);
      return;
    }

    // 2. Public noembed.com fallback
    const fallback = await tryJsonEndpoint(
      `https://noembed.com/embed?url=${encodeURIComponent(targetUrl)}`,
    );
    if (fallback) {
      res.json(fallback);
      return;
    }

    // 3. YouTube watch page HTML meta tags fallback
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    try {
      const pageResp = await fetch(targetUrl, {signal: controller.signal, headers: fetchHeaders});
      if (pageResp.ok) {
        const html = await pageResp.text();
        const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1];
        const metaTitle = html.match(/<meta[^>]+name=["']title["'][^>]+content=["']([^"']+)["']/i)?.[1];
        const docTitle = html
          .match(/<title>([^<]+)<\/title>/i)?.[1]
          ?.replace(/\s*-\s*YouTube\s*$/i, '');
        const rawAuthor =
          html.match(/<link[^>]+itemprop=["']name["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
          html.match(/"author"\s*:\s*"([^"]+)"/)?.[1];
        const rawThumb =
          html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1];

        const resolvedTitle = decodeHtmlEntities(ogTitle || metaTitle || docTitle || '').trim();
        if (!isBadPlaceholderTitle(resolvedTitle, rawId)) {
          res.json({
            videoId: rawId,
            title: resolvedTitle,
            artist: rawAuthor ? decodeHtmlEntities(rawAuthor).trim() : 'YouTube',
            artwork: rawThumb ? decodeHtmlEntities(rawThumb).trim() : defaultArtwork,
            resolved: true,
          });
          return;
        }
      }
    } catch {
      // Fall through to 502 below
    } finally {
      clearTimeout(timeout);
    }

    res.status(502).json({
      error: 'Could not load metadata for this YouTube video.',
      videoId: rawId,
      resolved: false,
    });
  });

  app.get('/api/youtube/search', async (req: Request, res: Response) => {
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawQuery || rawQuery.length > 120) {
      res.status(400).json({error: 'Provide a search query between 1 and 120 characters.'});
      return;
    }

    const rawLimit = Number(req.query.maxResults);
    const maxResults = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.round(rawLimit), 1), 20)
      : 16;

    const apiKey = process.env.YOUTUBE_API_KEY?.trim();
    const hasApiKey = Boolean(apiKey && apiKey !== 'MY_YOUTUBE_API_KEY');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      // 1. Official YouTube Data API v3 when YOUTUBE_API_KEY is configured
      if (hasApiKey && apiKey) {
        try {
          const searchParams = new URLSearchParams({
            part: 'snippet',
            type: 'video',
            videoEmbeddable: 'true',
            maxResults: String(maxResults),
            q: rawQuery,
            key: apiKey,
          });

          const searchResp = await fetch(
            `https://www.googleapis.com/youtube/v3/search?${searchParams.toString()}`,
            {signal: controller.signal},
          );

          if (searchResp.ok) {
            const searchData = (await searchResp.json()) as {items?: YouTubeSearchItem[]};
            const rawItems = (searchData.items ?? []).filter(
              (item) => typeof item.id?.videoId === 'string' && item.id.videoId.length > 0,
            );

            const ids = rawItems.map((item) => item.id!.videoId!).join(',');
            const durationMap = new Map<string, number>();

            if (ids) {
              const detailParams = new URLSearchParams({
                part: 'contentDetails',
                id: ids,
                key: apiKey,
              });
              const detailResp = await fetch(
                `https://www.googleapis.com/youtube/v3/videos?${detailParams.toString()}`,
                {signal: controller.signal},
              );
              if (detailResp.ok) {
                const detailData = (await detailResp.json()) as {items?: YouTubeVideoDetailItem[]};
                for (const d of detailData.items ?? []) {
                  if (d.id && d.contentDetails?.duration) {
                    durationMap.set(d.id, parseIsoDurationToSeconds(d.contentDetails.duration));
                  }
                }
              }
            }

            const tracks = rawItems.map((item) => {
              const videoId = item.id!.videoId!;
              const thumb =
                item.snippet?.thumbnails?.high?.url ||
                item.snippet?.thumbnails?.medium?.url ||
                item.snippet?.thumbnails?.default?.url ||
                `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;

              return {
                id: `yt-${videoId}`,
                videoId,
                title: decodeHtmlEntities(item.snippet?.title || 'Untitled Track'),
                artist: decodeHtmlEntities(item.snippet?.channelTitle || 'YouTube'),
                source: 'youtube' as const,
                duration: durationMap.get(videoId) || 0,
                artwork: thumb,
                publishedAt: item.snippet?.publishedAt || '',
              };
            });

            res.json({tracks});
            return;
          }
        } catch {
          // Fall back to public YouTube search results below
        }
      }

      // 2. Keyless real YouTube search results (supports Sinhala, English, Tamil, Hindi)
      const tracks = await searchYouTubePublic(rawQuery, maxResults, controller.signal);
      res.json({tracks});
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        res.status(504).json({error: 'YouTube search timed out.'});
      } else {
        res.status(502).json({error: 'Unable to reach YouTube search right now.'});
      }
    } finally {
      clearTimeout(timeout);
    }
  });

  if (!isProd) {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    // Vite 8 injects /@vite/client which still attempts a WebSocket connect
    // even when hmr:false / ws:false in middlewareMode. Keep all style/module
    // helpers intact and make WS connect() and send() safe no-ops.
    app.get('/@vite/client', async (_req: Request, res: Response, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) return next();
        const patched = result.code
          .replace(
            'async connect(handlers) {',
            'async connect() { return; }, async _unusedConnect(handlers) {',
          )
          .replace('ws.send(JSON.stringify(data));', 'ws?.send(JSON.stringify(data));')
          .replace('wsTransport.send(data);', 'return;');
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(patched);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({error: 'API route not found.'});
        return;
      }
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Ishan Music listening on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start Ishan Music server:', err);
  process.exit(1);
});
