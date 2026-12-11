import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { createAddArticleRoutes, EDU_FOLDER } from "./routes";
import { signShareToken } from "../share-token";
import type { ShareTokenPayload } from "../share-token";

/** The queue's read-side methods the routes call besides add/status/findActive. */
function queueViewMocks() {
  return {
    get: vi.fn(() => undefined),
    view: vi.fn((job: object) => job),
    summary: vi.fn(() => ({ workers: 3, processing: 0, queued: 0, message: "The import queue is empty.", unreviewed: [] })),
  };
}

const OTHER_FOLDER = "fbd5eb54-73cc-41b0-ac28-2b93d3b4244e";

function makeToken(overrides: Partial<ShareTokenPayload> = {}): string {
  return signShareToken({
    purpose: "share",
    role: "edit",
    folder: EDU_FOLDER,
    expiry: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  });
}

describe("POST /api/add-article", () => {
  let app: Hono;
  let mockQueue: {
    add: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
    findActive: ReturnType<typeof vi.fn>;
  } & ReturnType<typeof queueViewMocks>;

  beforeEach(() => {
    let counter = 0;
    mockQueue = {
      add: vi.fn((url: string) => ({
        id: `job${++counter}`,
        url,
        status: "queued",
      })),
      status: vi.fn(() => []),
      findActive: vi.fn(() => undefined),
      ...queueViewMocks(),
    };
    app = new Hono();
    app.route("/api/add-article", createAddArticleRoutes(mockQueue as never));
  });

  function post(body: unknown, token = makeToken()) {
    return app.request("/api/add-article", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
  }

  it("queues valid urls and returns job ids", async () => {
    const resp = await post({
      urls: ["https://example.com/article"],
      importMode: "article-and-lens",
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(data.results).toEqual([
      { url: "https://example.com/article", status: "queued", id: "job1" },
    ]);
    expect(mockQueue.add).toHaveBeenCalledWith(
      "https://example.com/article",
      "article-and-lens",
      undefined,
      { replaceExisting: false },
    );
  });

  it("rejects the removed createLens option", async () => {
    const resp = await post({
      urls: ["https://example.com/article"],
      createLens: false,
    });
    expect(resp.status).toBe(400);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it("rejects requests without an import mode", async () => {
    const resp = await post({ urls: ["https://example.com/article"] });
    expect(resp.status).toBe(400);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it.each(["stub", "article", "article-and-lens"] as const)(
    "passes the %s import mode through to the queue",
    async (importMode) => {
      await post({ urls: ["https://example.com/article"], importMode });
      expect(mockQueue.add).toHaveBeenCalledWith(
        "https://example.com/article",
        importMode,
        undefined,
        { replaceExisting: false },
      );
    },
  );

  it("rejects unknown import modes", async () => {
    const resp = await post({
      urls: ["https://example.com/article"],
      importMode: "surprise",
    });
    expect(resp.status).toBe(400);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it("rejects request with no auth header", async () => {
    const resp = await app.request("/api/add-article", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: ["https://example.com"] }),
    });
    expect(resp.status).toBe(401);
  });

  // Prevents: leaked add-video tokens (held by bookmarklets on youtube.com)
  // being usable for server-side fetches of arbitrary URLs
  it("rejects add-video purpose tokens", async () => {
    const resp = await post(
      { urls: ["https://example.com"] },
      makeToken({ purpose: "add-video" }),
    );
    expect(resp.status).toBe(403);
  });

  it("rejects view-role tokens", async () => {
    const resp = await post(
      { urls: ["https://example.com"] },
      makeToken({ role: "view" }),
    );
    expect(resp.status).toBe(403);
  });

  it("rejects tokens scoped to a non-Edu folder", async () => {
    const resp = await post(
      { urls: ["https://example.com"] },
      makeToken({ folder: OTHER_FOLDER }),
    );
    expect(resp.status).toBe(403);
  });

  it("rejects empty body", async () => {
    const resp = await post({ urls: [] });
    expect(resp.status).toBe(400);
  });

  it("rejects more than 20 urls", async () => {
    const urls = Array.from(
      { length: 21 },
      (_, i) => `https://example.com/${i}`,
    );
    const resp = await post({ urls });
    expect(resp.status).toBe(400);
  });

  // Prevents: server-side fetch of file:// or other non-http schemes (SSRF vector)
  it("marks non-http(s) urls invalid without queueing them", async () => {
    const resp = await post({
      urls: ["file:///etc/passwd", "ftp://x", "not a url"],
      importMode: "article",
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(
      data.results.every((r: { status: string }) => r.status === "invalid"),
    ).toBe(true);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it("queues youtube video urls like any other import", async () => {
    const resp = await post({
      urls: ["https://www.youtube.com/watch?v=Nl7-bRFSZBs"],
      importMode: "article-and-lens",
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(data.results[0].status).toBe("queued");
    expect(mockQueue.add).toHaveBeenCalledWith(
      "https://www.youtube.com/watch?v=Nl7-bRFSZBs",
      "article-and-lens",
      undefined,
      { replaceExisting: false },
    );
  });

  it("passes replaceExisting through for a video", async () => {
    const resp = await post({
      urls: ["https://www.youtube.com/watch?v=Nl7-bRFSZBs"],
      importMode: "article",
      replaceExisting: true,
    });
    expect(resp.status).toBe(200);
    expect((await resp.json()).results[0].status).toBe("queued");
    expect(mockQueue.add).toHaveBeenCalledWith(
      "https://www.youtube.com/watch?v=Nl7-bRFSZBs",
      "article",
      undefined,
      { replaceExisting: true },
    );
  });

  it("refuses replaceExisting for an article url, and a non-boolean flag", async () => {
    const article = await post({
      urls: ["https://example.com/article"],
      importMode: "article",
      replaceExisting: true,
    });
    expect(article.status).toBe(200);
    const data = await article.json();
    expect(data.results[0].status).toBe("invalid");
    expect(data.results[0].error).toMatch(/YouTube videos only/);

    const bad = await post({
      urls: ["https://www.youtube.com/watch?v=Nl7-bRFSZBs"],
      importMode: "article",
      replaceExisting: "yes",
    });
    expect(bad.status).toBe(400);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  // Prevents: a video licensed to course participants only being queued (or
  // joined to a job) that writes it public, or an article silently imported
  // public when the caller asked for private.
  describe("private", () => {
    const video = "https://www.youtube.com/watch?v=Nl7-bRFSZBs";

    it("passes private through for a video, and leaves it out otherwise", async () => {
      const resp = await post({ urls: [video], importMode: "article-and-lens", private: true });
      expect((await resp.json()).results[0].status).toBe("queued");
      expect(mockQueue.add).toHaveBeenCalledWith(video, "article-and-lens", undefined, {
        replaceExisting: false,
        private: true,
      });

      await post({ urls: [video], importMode: "article-and-lens", private: false });
      expect(mockQueue.add).toHaveBeenLastCalledWith(video, "article-and-lens", undefined, {
        replaceExisting: false,
      });
    });

    it("refuses it for an article, a non-boolean flag and a link-back", async () => {
      const article = await (
        await post({ urls: ["https://example.com/article", video], importMode: "article", private: true })
      ).json();
      expect(article.results[0]).toMatchObject({ status: "invalid", error: expect.stringMatching(/Only YouTube videos can be private/) });
      expect(article.results[1].status).toBe("queued");
      expect(mockQueue.add).toHaveBeenCalledTimes(1);

      expect((await post({ urls: [video], importMode: "article", private: "yes" })).status).toBe(400);
      const linked = await post({
        urls: [video],
        importMode: "article",
        private: true,
        linkBack: { path: "Lens/Reading list.md" },
      });
      expect(linked.status).toBe(400);
      expect((await linked.json()).error).toMatch(/link-back/);
      expect(mockQueue.add).toHaveBeenCalledTimes(1);
    });

    it("won't join a job that imports the video public, but joins a private one", async () => {
      mockQueue.findActive.mockReturnValue({ id: "open", url: video, status: "processing" });
      const open = (await (await post({ urls: [video], importMode: "article", private: true })).json()).results[0];
      expect(open).toMatchObject({ status: "invalid", id: "open", error: expect.stringMatching(/not as private/) });

      mockQueue.findActive.mockReturnValue({ id: "closed", url: video, status: "queued", private: true });
      const closed = (await (await post({ urls: [video], importMode: "article", private: true })).json()).results[0];
      expect(closed).toEqual({ url: video, status: "already_queued", id: "closed" });
      expect(mockQueue.add).not.toHaveBeenCalled();
    });
  });

  it("dedupes different spellings of the same video within one request", async () => {
    const resp = await post({
      urls: [
        "https://www.youtube.com/watch?v=Nl7-bRFSZBs",
        "https://youtu.be/Nl7-bRFSZBs",
      ],
      importMode: "article",
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(data.results.map((r: { status: string }) => r.status)).toEqual([
      "queued",
      "already_queued",
    ]);
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
  });

  it("marks non-video youtube urls invalid without queueing them", async () => {
    const resp = await post({
      urls: ["https://www.youtube.com/@somechannel"],
      importMode: "article",
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(data.results[0].status).toBe("invalid");
    expect(data.results[0].error).toContain("single video");
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it("queues youtube stub imports", async () => {
    const resp = await post({
      urls: ["https://youtu.be/Nl7-bRFSZBs"],
      importMode: "stub",
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(data.results[0].status).toBe("queued");
    expect(mockQueue.add).toHaveBeenCalledWith(
      "https://youtu.be/Nl7-bRFSZBs",
      "stub",
      undefined,
      { replaceExisting: false },
    );
  });

  it("dedupes urls within one request", async () => {
    const resp = await post({
      urls: ["https://example.com/a", "https://example.com/a"],
      importMode: "article",
    });
    const data = await resp.json();
    // One queued row + one honest already_queued row for the duplicate line.
    expect(data.results).toHaveLength(2);
    expect(data.results[1].status).toBe("already_queued");
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
  });

  // Prevents: double submits spawning duplicate Claude runs for the same URL
  it("reports already_queued for urls with an active job", async () => {
    mockQueue.findActive.mockReturnValue({
      id: "existing",
      url: "https://example.com/a",
      status: "processing",
    });
    const resp = await post({
      urls: ["https://example.com/a"],
      importMode: "article",
    });
    const data = await resp.json();
    expect(data.results[0]).toEqual({
      url: "https://example.com/a",
      status: "already_queued",
      id: "existing",
    });
    expect(mockQueue.add).not.toHaveBeenCalled();
  });
});

describe("GET /api/add-article/status", () => {
  it("returns jobs for a valid share token", async () => {
    const mockQueue = {
      add: vi.fn(),
      findActive: vi.fn(),
      status: vi.fn(() => [
        { id: "j1", url: "https://example.com", status: "done" },
      ]),
      ...queueViewMocks(),
    };
    const app = new Hono();
    app.route("/api/add-article", createAddArticleRoutes(mockQueue as never));

    const resp = await app.request("/api/add-article/status", {
      headers: { Authorization: `Bearer ${makeToken()}` },
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    expect(data.jobs).toHaveLength(1);
  });
});

describe("GET /api/add-article/status filters", () => {
  const jobs = [
    { id: "j1", url: "https://example.com/a", status: "done" },
    { id: "j2", url: "https://example.com/b/", status: "processing" },
    { id: "j3", url: "https://www.youtube.com/watch?v=abc123def45", status: "queued" },
  ];
  async function statusIds(query: string) {
    const app = new Hono();
    app.route(
      "/api/add-article",
      createAddArticleRoutes({ add: vi.fn(), findActive: vi.fn(), status: vi.fn(() => jobs), ...queueViewMocks() } as never),
    );
    const resp = await app.request(`/api/add-article/status${query}`, {
      headers: { Authorization: `Bearer ${makeToken()}` },
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    return data.jobs.map((j: { id: string }) => j.id);
  }

  // Prevents: an agent polling one import having to read every job on the server
  it("returns only the jobs named by id or url", async () => {
    expect(await statusIds("")).toEqual(["j1", "j2", "j3"]);
    expect(await statusIds("?id=j2")).toEqual(["j2"]);
    expect(await statusIds("?id=j1&id=j3")).toEqual(["j1", "j3"]);
    expect(await statusIds("?id=j1&url=" + encodeURIComponent("https://example.com/b"))).toEqual(["j1", "j2"]);
    expect(await statusIds("?id=nope")).toEqual([]);
    expect(await statusIds("?url=not-a-url")).toEqual([]);
    expect(await statusIds("?url=" + encodeURIComponent("yt:abc123def45"))).toEqual([]);
  });

  // Prevents: a url filter missing the job because the agent passed a
  // variant spelling of the url it submitted
  it("matches url variants the way submissions are deduped", async () => {
    expect(await statusIds("?url=" + encodeURIComponent("https://youtu.be/abc123def45"))).toEqual(["j3"]);
    expect(await statusIds("?url=" + encodeURIComponent("https://example.com/a?utm_source=x"))).toEqual(["j1"]);
  });
});

describe("DELETE /api/add-article/:id and POST /:id/retry", () => {
  let app: Hono;
  let mockQueue: {
    add: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
    findActive: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockQueue = {
      add: vi.fn((url: string) => ({ id: "new1", url, status: "queued" })),
      status: vi.fn(() => []),
      findActive: vi.fn(() => undefined),
      cancel: vi.fn(() => true),
      get: vi.fn(() => ({
        id: "job1",
        url: "https://example.com/a",
        status: "failed",
        importMode: "stub",
      })),
    };
    app = new Hono();
    app.route("/api/add-article", createAddArticleRoutes(mockQueue as never));
  });

  const auth = { Authorization: `Bearer ${makeToken()}` };

  it("cancels an active job", async () => {
    const res = await app.request("/api/add-article/job1", {
      method: "DELETE",
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect(mockQueue.cancel).toHaveBeenCalledWith("job1");
  });

  it("404s when the job is unknown or already finished", async () => {
    mockQueue.cancel.mockReturnValueOnce(false);
    const res = await app.request("/api/add-article/nope", {
      method: "DELETE",
      headers: auth,
    });
    expect(res.status).toBe(404);
  });

  it("retries a failed job as a fresh job", async () => {
    const res = await app.request("/api/add-article/job1/retry", {
      method: "POST",
      headers: auth,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe("new1");
    expect(mockQueue.add).toHaveBeenCalledWith(
      "https://example.com/a",
      "stub",
      "job1",
      { replaceExisting: undefined },
    );
  });

  it("retries a private video as private", async () => {
    mockQueue.get.mockReturnValueOnce({
      id: "job1",
      url: "https://www.youtube.com/watch?v=Nl7-bRFSZBs",
      status: "failed",
      importMode: "article",
      private: true,
    });
    const res = await app.request("/api/add-article/job1/retry", { method: "POST", headers: auth });
    expect(res.status).toBe(200);
    expect(mockQueue.add).toHaveBeenCalledWith("https://www.youtube.com/watch?v=Nl7-bRFSZBs", "article", "job1", {
      replaceExisting: undefined,
      private: true,
    });
  });

  // Prevents: Retry of a private import joining a public one started since,
  // which writes the transcript without the flag; and the refusal dropping
  // the pages waiting on the job.
  it("won't retry a private video into a public import that is running, and keeps its link-backs", async () => {
    const url = "https://www.youtube.com/watch?v=Nl7-bRFSZBs";
    const takeLinkBacks = vi.fn(() => []);
    Object.assign(mockQueue, { takeLinkBacks });
    mockQueue.get.mockReturnValueOnce({
      id: "job1", url, status: "failed", importMode: "article", private: true,
      link_back: [{ doc_id: "d", urls: [url] }],
    });
    mockQueue.findActive.mockImplementationOnce(
      (_url: string, _normalize: unknown, accept: (job: object) => boolean) => {
        const running = { id: "open", url, status: "processing" };
        return accept(running) ? running : undefined;
      },
    );
    const res = await app.request("/api/add-article/job1/retry", { method: "POST", headers: auth });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ id: "open", error: expect.stringMatching(/not as private/) });
    expect(mockQueue.add).not.toHaveBeenCalled();
    expect(takeLinkBacks).not.toHaveBeenCalled();
  });

  it("refuses to retry a job that is not failed", async () => {
    mockQueue.get.mockReturnValueOnce({
      id: "job1",
      url: "https://example.com/a",
      status: "processing",
    });
    const res = await app.request("/api/add-article/job1/retry", {
      method: "POST",
      headers: auth,
    });
    expect(res.status).toBe(400);
  });

  it("requires auth like every other route", async () => {
    const res = await app.request("/api/add-article/job1", { method: "DELETE" });
    expect(res.status).toBe(401);
  });
});

describe("the import queue through the routes", () => {
  // A real queue, one worker, jobs that never finish: everything after the
  // first waits in the queue.
  async function setup() {
    const { ArticleJobQueue } = await import("./queue");
    const queue = new ArticleJobQueue({
      workers: 1,
      stateFile: null,
      processJob: () => new Promise<void>(() => {}),
    });
    const app = new Hono();
    app.route("/api/add-article", createAddArticleRoutes(queue));
    const auth = { Authorization: `Bearer ${makeToken()}`, "Content-Type": "application/json" };
    return { queue, app, auth };
  }

  // Prevents: an agent seeing "queued" for 60 jobs with no hint that they
  // will take hours, and resubmitting or giving up.
  it("answers a submission with each job's position and the queue's size", async () => {
    const { app, auth } = await setup();
    const urls = ["a", "b", "c", "d"].map((x) => `https://example.com/${x}`);
    const resp = await app.request("/api/add-article", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ urls, importMode: "article" }),
    });
    expect(resp.status).toBe(200);
    const data = await resp.json();
    // One worker: the first starts on the next tick, the rest wait.
    expect(data.results.map((r: { queue_position?: number }) => r.queue_position)).toEqual([0, 1, 2, 3]);
    expect(data.results.every((r: { eta_minutes?: number }) => typeof r.eta_minutes === "number")).toBe(true);
    expect(data.queue).toMatchObject({ workers: 1, processing: 1, queued: 3 });
    expect(data.queue.message).toMatch(/1 importing now, 3 waiting in the queue/);
  });

  it("shows positions and the summary in status, and cancels in bulk", async () => {
    const { app, auth } = await setup();
    const submit = await app.request("/api/add-article", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ urls: ["https://example.com/a", "https://example.com/b", "https://example.com/c"], importMode: "article" }),
    });
    const ids: string[] = (await submit.json()).results.map((r: { id: string }) => r.id);
    await new Promise((r) => setTimeout(r, 0));

    const status = await (await app.request("/api/add-article/status", { headers: auth })).json();
    expect(status.queue).toMatchObject({ processing: 1, queued: 2 });
    const byId = new Map(status.jobs.map((j: { id: string }) => [j.id, j]));
    expect(byId.get(ids[0])).toMatchObject({ status: "processing" });
    expect(byId.get(ids[2])).toMatchObject({ status: "queued", queue_position: 2 });

    const cancel = await app.request("/api/add-article/cancel", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ids: [ids[1], "nope"] }),
    });
    expect(cancel.status).toBe(200);
    const cancelled = await cancel.json();
    expect(cancelled.results).toEqual([
      { id: ids[1], cancelled: true, was: "queued" },
      { id: "nope", cancelled: false, error: "No such job" },
    ]);
    expect(cancelled.queue.queued).toBe(1);

    const again = await (await app.request("/api/add-article/cancel", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ids: [ids[1]] }),
    })).json();
    expect(again.results[0]).toEqual({ id: ids[1], cancelled: false, error: "Already finished (cancelled)" });

    // A cancelled job can be queued again.
    const retry = await app.request(`/api/add-article/${ids[1]}/retry`, { method: "POST", headers: auth });
    expect(retry.status).toBe(200);
  });

  it("rejects a cancel without ids", async () => {
    const { app, auth } = await setup();
    for (const body of [{}, { ids: [] }, { ids: [1] }]) {
      const resp = await app.request("/api/add-article/cancel", {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body),
      });
      expect(resp.status).toBe(400);
    }
  });
});
