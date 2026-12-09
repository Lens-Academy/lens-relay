import { Hono } from 'hono';
import type { Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFile } from 'node:fs/promises';
import { createAuthHandler, AuthError } from './auth-middleware.ts';
import { discordRoutes } from './discord/routes.ts';
import { createAddArticleRoutes } from './add-article/routes.ts';
import { createAttachmentRoutes } from './attachments/routes.ts';
import { ArticleJobQueue } from './add-article/queue.ts';
import { processArticle } from './add-article/pipeline.ts';
import { loadPromotionConfig, promotionConfigReady } from './promotion/config.ts';
import { createGitPromotionService } from './promotion/git.ts';
import { createGitHubPromotionService } from './promotion/github.ts';
import { validatePromotionPaths } from './promotion/path-validation.ts';
import { createPromotionRoutes, type PromotionRouteService } from './promotion/routes.ts';
import { createContentStatusRoutes } from './content-status/routes.ts';
import { createMeetingDocRoutes } from './meeting-doc/routes.ts';
import { createTtsRoutes } from './tts/routes.ts';
import { createJevRoutes } from './jev/routes.ts';
import { createHistoryRoutes } from './history/routes.ts';
import {
  PromotionError,
  type PromotionBranch,
  type PromotionChangesResponse,
  type PromotionPrResponse,
} from './promotion/types.ts';

export interface AppConfig {
  relayUrl: string;
  relayServerToken?: string;
}

interface PromotionGitService {
  getChanges(): Promise<PromotionChangesResponse>;
  getStatus(path: string): Promise<unknown>;
  getDiff(path: string): Promise<unknown>;
  createPromotionBranch(input: { paths: string[] }): Promise<PromotionBranch>;
  /** Drop the cached branch heads, so the next read fetches production again. */
  forgetFetched(): void;
}

interface PromotionGitHubService {
  createPullRequest(input: PromotionBranch & { paths: string[]; title?: string }): Promise<PromotionPrResponse>;
}

export function createPromotionRouteService(
  gitPromotion: PromotionGitService,
  githubPromotion: PromotionGitHubService,
): PromotionRouteService {
  async function promote(input: { paths: string[]; title?: string }): Promise<PromotionPrResponse> {
    const changes = await gitPromotion.getChanges();
    const paths = validatePromotionPaths(input.paths, changes.files);
    const branch = await gitPromotion.createPromotionBranch({ paths });
    const pr = await githubPromotion.createPullRequest({
      ...branch,
      paths: branch.paths ?? paths,
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
    // An open tab's poll during the merge may have cached production as it was.
    if (pr.merge === 'merged') gitPromotion.forgetFetched();
    return pr;
  }

  // One promotion at a time, each branching from production as the last one
  // left it: two that overlapped would branch from the same production, and
  // merging the older one second could leave a file mixing both versions. A
  // second request is refused rather than queued, because a queued one could
  // outlast the tunnel's 100 s and then merge with nobody watching.
  let promoting = false;

  return {
    getChanges: () => gitPromotion.getChanges(),
    getStatus: path => gitPromotion.getStatus(path),
    getDiff: path => gitPromotion.getDiff(path),
    async createPromotionPr(input) {
      if (promoting) {
        throw new PromotionError(
          409,
          'Another promotion is under way. Try again when it has finished, in a few seconds.',
          'promotion_running',
        );
      }
      promoting = true;
      try {
        return await promote(input);
      } finally {
        promoting = false;
      }
    },
  };
}

/**
 * Build the production Hono app: auth, discord, add-article, blob
 * proxies, and static files. Extracted from prod-server.ts so integration
 * tests can exercise the real production route composition without starting
 * the HTTP server / relay proxy.
 */
export function createApp(config: AppConfig): Hono {
  const authHandler = createAuthHandler({
    relayServerUrl: config.relayUrl,
    relayServerToken: config.relayServerToken,
  });

  const app = new Hono();

  app.post('/api/auth/token', async (c) => {
    try {
      const body = await c.req.json();
      const result = await authHandler(body);
      return c.json(result);
    } catch (error) {
      if (error instanceof AuthError) {
        return c.json({ error: error.message }, error.status as 400);
      }
      return c.json({ error: 'Internal server error' }, 500);
    }
  });

  // Mount discord routes under /api/discord
  app.route('/api/discord', discordRoutes);

  // Article + YouTube-video import pipeline. YouTube URLs sent here import the
  // video's transcript (server-side fetch + Claude formatting); article URLs
  // import the page. Both are also reachable via the relay MCP import_source.
  const addArticleQueue = new ArticleJobQueue({ processJob: processArticle });
  app.route('/api/add-article', createAddArticleRoutes(addArticleQueue));

  // Image attachments (server side of the relay MCP import_attachment tool):
  // fetch or decode, sniff, dedup by sha256, upload with the server token.
  app.route('/api/attachments', createAttachmentRoutes());

  // Blob content proxy — fetches presigned R2 URLs server-side to avoid CORS
  app.get('/api/blob-fetch', async (c) => {
    const url = c.req.query('url');
    if (!url) return c.json({ error: 'url parameter required' }, 400);
    try {
      const resp = await fetch(url);
      if (!resp.ok) return c.text(`Upstream error: ${resp.status}`, 502);
      const contentType = resp.headers.get('content-type') ?? 'application/octet-stream';
      const body = await resp.arrayBuffer();
      // Served from the editor's origin: never let a fetched file (an SVG, an
      // HTML page) run script here. <img> and fetch() are unaffected.
      return c.body(body, 200, {
        'Content-Type': contentType,
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'X-Content-Type-Options': 'nosniff',
      });
    } catch (err) {
      return c.text(`Fetch failed: ${err}`, 502);
    }
  });

  // Blob upload proxy — PUTs to presigned R2 URLs server-side to avoid CORS
  app.post('/api/blob-upload', async (c) => {
    const url = c.req.query('url');
    if (!url) return c.json({ error: 'url parameter required' }, 400);
    let parsed: URL;
    try { parsed = new URL(url); } catch { return c.json({ error: 'invalid url' }, 400); }
    if (!parsed.hostname.endsWith('.r2.cloudflarestorage.com'))
      return c.json({ error: 'url not allowed' }, 400);
    const body = await c.req.arrayBuffer();
    const contentType = c.req.header('content-type') ?? 'application/octet-stream';
    try {
      const resp = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': contentType, 'Content-Length': String(body.byteLength) },
        body,
      });
      if (!resp.ok) return c.text(`Upstream error: ${resp.status}`, 502);
      return c.text('', 200);
    } catch (err) {
      return c.text(`Upload failed: ${err}`, 502);
    }
  });

  const promotionConfig = loadPromotionConfig();
  if (!promotionConfig.enabled) {
    app.all('/api/promotion/*', c => c.json({ error: 'Promotion is disabled' }, 404));
  } else if (!promotionConfigReady(promotionConfig)) {
    app.all('/api/promotion/*', c => c.json({ error: 'Promotion is enabled but not fully configured' }, 503));
  } else {
    const gitPromotion = createGitPromotionService(promotionConfig);
    const githubPromotion = createGitHubPromotionService(promotionConfig);
    app.route('/api/promotion', createPromotionRoutes(createPromotionRouteService(gitPromotion, githubPromotion)));
  }

  // The content status panel's proxy to the platform. It answers 404 to
  // everything unless CONTENT_STATUS_ENABLED=true, and the panel then hides.
  app.route('/api/content-status', createContentStatusRoutes());

  // "Create Google Doc" on meeting docs: the platform renders the text (edit links).
  app.route('/api/meeting-doc-preview', createMeetingDocRoutes());

  // Read-aloud: a Speechify proxy for any share link (503 without a key).
  app.route('/api/tts', createTtsRoutes());

  // Jev for the check workbench, for edit links (503 without JEV_API_KEY).
  app.route('/api/jev', createJevRoutes());

  // A Lens Edu file's past versions, from the promote feature's git copy (503 without one).
  app.route('/api/history', createHistoryRoutes());

  // The SPA shell (index.html) references content-hashed asset filenames that
  // change on every deploy, so it must never be cached hard. Serving it
  // `no-cache` forces clients to revalidate and pick up the new hashes instead
  // of requesting a stale hash that no longer exists (which rendered blank).
  const serveSpaShell = async (c: Context) =>
    c.html(await readFile('./dist/index.html', 'utf8'), 200, { 'Cache-Control': 'no-cache' });

  app.get('/', serveSpaShell);
  app.get('/index.html', serveSpaShell);

  // Real static files from the Vite build (hashed assets, favicons, etc.).
  app.use('/*', serveStatic({ root: './dist' }));

  // A missing hashed asset must 404 rather than fall through to the SPA shell:
  // otherwise a client holding a stale index.html requests an old asset hash,
  // receives index.html as its JS/CSS, and renders blank — and CDNs cache the
  // wrong reply for hours. A clean 404 lets the client recover on reload.
  app.get('/assets/*', c => {
    c.header('Cache-Control', 'no-store');
    return c.notFound();
  });

  // SPA fallback for client-side routes → the same always-revalidated shell.
  app.get('/*', serveSpaShell);

  return app;
}
