import { serve } from "@hono/node-server";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Hono } from "hono";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import { OpenBotRunController } from "./agent-loop.js";
import { BrowserPool, VIEWPORT_H, VIEWPORT_W } from "./browser-pool.js";
import { DEFAULT_NEON_MODEL, resolveModelConfig } from "./neon-client.js";
import {
  isSafePublicUrl,
  resolveRunnerSecret,
  verifyBearerSecret,
  verifyBrowserWsToken,
} from "./security.js";
import {
  AsyncRunRequestSchema,
  WsUplinkCommandSchema,
  type WsDownlinkMessage,
} from "./types.js";

const PORT = Number(process.env.PORT || 8787);
const ALLOW_LOCALHOST = process.env.ALLOW_LOCALHOST_TARGETS === "1" || process.env.NODE_ENV === "test";

export function createRunnerApp(opts?: {
  runnerSecret?: string;
  dataDir?: string;
  allowLocalhost?: boolean;
}) {
  const runnerSecret = opts?.runnerSecret ?? resolveRunnerSecret();
  const allowLocalhost = opts?.allowLocalhost ?? ALLOW_LOCALHOST;

  const pool = new BrowserPool({
    dataDir: opts?.dataDir,
  });
  const controller = new OpenBotRunController(pool, runnerSecret, { allowLocalhost });
  const app = new Hono();

  // Strict Bearer authentication on all /api/* endpoints
  app.use("/api/*", async (c, next) => {
    const auth = c.req.header("authorization");
    if (!verifyBearerSecret(auth, runnerSecret)) {
      return c.json({ error: "Unauthorized browser runner request" }, 401);
    }
    await next();
  });

  app.get("/health", (c) => {
    const neonCfg = resolveModelConfig();
    return c.json({
      ok: true,
      service: "boringrank-browser-runner",
      version: "2.0.0",
      playwright: "chromium",
      neonModel: DEFAULT_NEON_MODEL,
      neonConfigured: Boolean(neonCfg),
      ...pool.getStats(),
    });
  });

  /**
   * Async OpenBot Submission Run Endpoint (replaces 55s sync blocking call!).
   * Returns 202 Accepted in < 50ms and drives Chromium autonomously in background,
   * pushing CDP Screencast frames + step trace over WebSocket and signed HMAC webhooks on milestones.
   */
  app.post("/api/runs", async (c) => {
    const body = AsyncRunRequestSchema.parse(await c.req.json());
    const started = controller.startAsyncRun(body);
    return c.json(
      {
        ok: true,
        runId: started.runId,
        tabId: started.tabId,
        status: started.status,
      },
      202
    );
  });

  app.get("/api/runs/:runId/status", (c) => {
    const run = controller.getRun(c.req.param("runId"));
    if (!run) return c.json({ error: "Run not found" }, 404);
    const tab = pool.getTab(run.tabId);
    return c.json({
      ok: true,
      runId: run.runId,
      tabId: run.tabId,
      status: run.status,
      reason: run.reason,
      receiptVerdict: run.receiptVerdict,
      finalUrl: tab?.page.url() || run.finalUrl,
      targetBbox: run.targetBbox,
      filledFields: run.filledFields,
      steps: run.steps,
      liveTabActive: Boolean(tab),
    });
  });

  app.post("/api/runs/:runId/pause", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const ok = controller.requestHumanPause(c.req.param("runId"), body.reason);
    if (!ok) return c.json({ error: "Run not active" }, 404);
    return c.json({ ok: true, status: "paused_human" });
  });

  app.post("/api/runs/:runId/resume", async (c) => {
    const body = z
      .object({
        action: z.enum(["continue_ai", "fill_and_continue", "manual_submitted_verify", "skip"]).default("continue_ai"),
        customValue: z.string().optional(),
        note: z.string().optional(),
      })
      .parse(await c.req.json().catch(() => ({})));
    const res = controller.resumeRun(c.req.param("runId"), body);
    if (!res.accepted) return c.json({ error: "Run is not paused or not found", status: res.status }, 409);
    return c.json({ ok: true, ...res });
  });

  app.post("/api/runs/:runId/skip", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { note?: string };
    const res = controller.skipRun(c.req.param("runId"), body.note);
    return c.json({ ok: res.accepted, status: res.status });
  });

  app.post("/api/runs/:runId/autofill", async (c) => {
    try {
      const res = await controller.autofillCurrentPage(c.req.param("runId"));
      return c.json({ ok: true, ...res });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Autofill failed" }, 404);
    }
  });

  app.post("/api/runs/:runId/close", async (c) => {
    const run = controller.getRun(c.req.param("runId"));
    if (run) {
      await pool.closeTab(run.tabId);
    }
    return c.json({ ok: true });
  });

  /** Real Playwright Chromium desktop screenshot endpoint */
  app.post("/api/browser/screenshot", async (c) => {
    const body = z
      .object({
        url: z.string().url(),
        width: z.number().int().min(320).max(1920).default(1200),
        height: z.number().int().min(320).max(1400).default(737),
      })
      .parse(await c.req.json());

    if (!isSafePublicUrl(body.url, { allowLocalhost })) return c.json({ error: "Invalid public URL" }, 400);
    const ctxEntry = await pool.getOrCreateContext("_screenshots");
    const page = await ctxEntry.context.newPage();
    try {
      await page.setViewportSize({ width: body.width, height: body.height });
      await page.goto(body.url, { waitUntil: "domcontentloaded", timeout: 18_000 });
      await page.waitForTimeout(1000);
      const png = await page.screenshot({ type: "png", fullPage: false });
      return c.json({
        ok: true,
        widthPx: body.width,
        heightPx: body.height,
        contentType: "image/png",
        base64: png.toString("base64"),
        finalUrl: page.url(),
      });
    } finally {
      await page.close().catch(() => {});
    }
  });

  /** Real Chromium rendered site audit endpoint */
  app.post("/api/browser/audit-site", async (c) => {
    const body = z.object({ domain: z.string().min(3) }).parse(await c.req.json());
    const cleanDom = body.domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    const startUrl = `https://${cleanDom}/`;
    if (!isSafePublicUrl(startUrl, { allowLocalhost })) return c.json({ error: "Invalid domain" }, 400);

    const ctxEntry = await pool.getOrCreateContext("_audits");
    const page = await ctxEntry.context.newPage();
    try {
      const resp = await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(900);
      const finalUrl = page.url();
      const extracted = await page.evaluate((rootDom: string) => {
        const title = (document.title || "").trim();
        const metaDesc =
          document.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() ||
          document.querySelector('meta[property="og:description"]')?.getAttribute("content")?.trim() ||
          "";
        const h1s = Array.from(document.querySelectorAll("h1, h2"))
          .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
          .filter((t) => t.length >= 4 && t.length <= 140)
          .slice(0, 8);
        const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
        const wordCount = bodyText ? bodyText.split(/\s+/).length : 0;
        const internalPaths = new Map<string, string>();
        for (const a of Array.from(document.querySelectorAll("a[href]"))) {
          const href = (a as HTMLAnchorElement).href || "";
          if (!href.startsWith("http")) continue;
          try {
            const u = new URL(href);
            const h = u.hostname.toLowerCase().replace(/^www\./, "");
            if (h === rootDom || h.endsWith(`.${rootDom}`)) {
              const p = u.pathname.replace(/\/+$/, "") || "/";
              if (p !== "/" && !internalPaths.has(p)) {
                internalPaths.set(p, ((a.textContent || "").replace(/\s+/g, " ").trim() || p).slice(0, 60));
              }
            }
          } catch {}
        }
        return {
          title,
          metaDescription: metaDesc,
          h1s,
          wordCount,
          internalLinkCount: internalPaths.size,
          topPages: Array.from(internalPaths.entries()).slice(0, 8).map(([path, label]) => ({ path, label })),
          socialAndDirectoryLinks: [] as Array<{ platform: string; url: string }>,
          techSignals: [] as string[],
        };
      }, cleanDom);

      return c.json({
        ok: true,
        domain: cleanDom,
        finalUrl,
        httpStatus: resp?.status() ?? 200,
        sitemapUrlCount: 0,
        ...extracted,
      });
    } catch (err) {
      return c.json({ ok: false, domain: cleanDom, error: err instanceof Error ? err.message : "Audit failed" }, 500);
    } finally {
      await page.close().catch(() => {});
    }
  });

  /**
   * Cross-track (Track B) rendered live-backlink verification endpoint.
   * Uses a temporary Playwright page from the bounded BrowserPool to render JS/SPA pages,
   * capture final HTTP status, x-robots-tag header, final redirected URL, and rendered DOM HTML,
   * then closes the temporary page in `finally` to guarantee zero memory leaks.
   */
  app.post("/api/browser/verify-backlink", async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        url: z.string().url(),
        targetDomain: z.string().trim().min(1),
      })
      .safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ ok: false, error: "Invalid request body: expected { url, targetDomain }" }, 400);
    }

    const safeUrl = isSafePublicUrl(parsed.data.url, { allowLocalhost });
    if (!safeUrl) {
      return c.json({ ok: false, error: "Invalid or disallowed target URL" }, 400);
    }

    const cleanTarget = parsed.data.targetDomain
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0];

    let page: Awaited<ReturnType<Awaited<ReturnType<typeof pool.getOrCreateContext>>["context"]["newPage"]>> | null = null;
    try {
      const ctxEntry = await pool.getOrCreateContext("_verify_backlinks");
      page = await ctxEntry.context.newPage();

      let latestNavStatus = 0;
      let latestXRobotsTag = "";
      page.on("response", (res) => {
        try {
          if (res.request().isNavigationRequest() && res.frame() === page?.mainFrame()) {
            latestNavStatus = res.status();
            const hdrs = res.headers();
            latestXRobotsTag = hdrs["x-robots-tag"] || "";
          }
        } catch {
          // ignore transient response inspection errors
        }
      });

      const resp = await page.goto(safeUrl.toString(), {
        waitUntil: "domcontentloaded",
        timeout: 22_000,
      });
      await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});

      // Give late client-side hydration up to 500ms if targetDomain hasn't rendered yet
      if (cleanTarget) {
        const hasTarget = await page
          .evaluate((needle: string) => (document.documentElement?.innerHTML || "").toLowerCase().includes(needle), cleanTarget)
          .catch(() => true);
        if (!hasTarget) {
          await page.waitForTimeout(500);
        }
      }

      const httpStatus = latestNavStatus || resp?.status() || 0;
      const xRobotsTag = latestXRobotsTag || (resp ? resp.headers()["x-robots-tag"] || "" : "");
      const finalUrl = page.url();
      const rawHtml = await page.content();
      const html = rawHtml.length > 1_000_000 ? rawHtml.slice(0, 1_000_000) : rawHtml;

      return c.json({
        ok: true,
        httpStatus,
        finalUrl,
        html,
        xRobotsTag,
      });
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to render backlink page",
        },
        502
      );
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
    }
  });

  /** Tab fallback routes (for backward compatibility & emergency snapshots) */
  app.get("/api/browser/tabs/:tabId/frame", async (c) => {
    const tabId = c.req.param("tabId");
    const tab = pool.getTab(tabId);
    if (!tab) return c.json({ error: "Live browser session expired or closed" }, 404);
    const frame = await pool.captureManualFrame(tabId, 60);
    const run = controller.getRunByTabId(tabId);
    return c.json({
      ok: true,
      tabId,
      runId: run?.runId || null,
      url: frame?.url || tab.page.url(),
      title: frame?.title || "",
      viewportWidth: VIEWPORT_W,
      viewportHeight: VIEWPORT_H,
      frameBase64: frame?.dataBase64 || null,
      filledFields: run?.filledFields || {},
      steps: run?.steps || [],
    });
  });

  app.post("/api/browser/tabs/:tabId/interact", async (c) => {
    const tabId = c.req.param("tabId");
    const cmd = WsUplinkCommandSchema.parse(await c.req.json());
    try {
      const frame = await pool.forwardInteraction(tabId, cmd, { allowLocalhostNav: allowLocalhost });
      return c.json({
        ok: true,
        tabId,
        url: frame?.url || "",
        title: frame?.title || "",
        viewportWidth: VIEWPORT_W,
        viewportHeight: VIEWPORT_H,
        frameBase64: frame?.dataBase64 || null,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Interaction failed" }, 404);
    }
  });

  app.post("/api/browser/tabs/:tabId/autofill", async (c) => {
    const run = controller.getRunByTabId(c.req.param("tabId"));
    if (!run) return c.json({ error: "Run not found for tab" }, 404);
    const res = await controller.autofillCurrentPage(run.runId);
    const frame = await pool.captureManualFrame(run.tabId, 65);
    return c.json({ ok: true, ...res, url: frame?.url || "", frameBase64: frame?.dataBase64 || null });
  });

  app.post("/api/browser/tabs/:tabId/resume", async (c) => {
    const run = controller.getRunByTabId(c.req.param("tabId"));
    if (!run) return c.json({ error: "Run not found for tab" }, 404);
    const res = controller.resumeRun(run.runId, { action: "continue_ai" });
    return c.json({ ok: res.accepted, runId: run.runId, tabId: run.tabId, status: res.status });
  });

  app.post("/api/browser/tabs/:tabId/close", async (c) => {
    const tabId = c.req.param("tabId");
    const run = controller.getRunByTabId(tabId);
    if (run && !run.finishedAt) {
      controller.skipRun(run.runId, "Browser tab closed by user");
    } else {
      await pool.closeTab(tabId);
    }
    return c.json({ ok: true });
  });

  /**
   * Attach Native WebSocket Server (`ws`) for bidirectional CDP Screencast (8-15 FPS)
   * + real-time Agent step events + mouse/wheel/keyboard/paste/pause/resume/skip commands.
   */
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_048_576 });

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const match = url.pathname.match(/^\/ws\/runs\/([^/]+)$/);
    if (!match) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const runId = decodeURIComponent(match[1]);
    const token = url.searchParams.get("token");
    const verified = verifyBrowserWsToken(token, runnerSecret);
    if (!verified || verified.runId !== runId) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    const run = controller.getRun(runId);
    if (!run) {
      socket.write("HTTP/1.1 404 Run Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const send = (msg: WsDownlinkMessage) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      };

      // Send initial state snapshot
      send({
        type: "hello",
        runId: run.runId,
        tabId: run.tabId,
        status: run.status,
        url: run.finalUrl,
        viewportWidth: VIEWPORT_W,
        viewportHeight: VIEWPORT_H,
        steps: run.steps,
        filledFields: run.filledFields,
        reason: run.reason,
        targetBbox: run.targetBbox,
        ts: Date.now(),
      });

      const unsubRun = controller.subscribeRun(runId, send);
      let unsubFrames: (() => void) | null = null;

      // Tab may still be opening right after 202 Accepted; attach screencast as soon as tab exists!
      const attachFrames = () => {
        if (unsubFrames || ws.readyState !== ws.OPEN) return;
        const tab = pool.getTab(run.tabId);
        if (tab) {
          unsubFrames = pool.subscribeFrames(run.tabId, (frame) => {
            send({
              type: "frame",
              dataBase64: frame.dataBase64,
              width: frame.width,
              height: frame.height,
              url: frame.url,
              title: frame.title,
              fps: frame.fps,
              ts: frame.ts,
            });
          });
        }
      };

      attachFrames();
      const attachPoll = setInterval(() => {
        attachFrames();
        if (unsubFrames || run.finishedAt || ws.readyState !== ws.OPEN) {
          clearInterval(attachPoll);
        }
      }, 150);

      ws.on("message", async (raw) => {
        try {
          const parsed = WsUplinkCommandSchema.parse(JSON.parse(raw.toString("utf8")));
          if (parsed.type === "pause") {
            controller.requestHumanPause(runId, parsed.reason || "Human took over control");
            return;
          }
          if (parsed.type === "resume") {
            controller.resumeRun(runId, {
              action: parsed.action,
              customValue: parsed.customValue,
              note: parsed.note,
            });
            return;
          }
          if (parsed.type === "skip") {
            controller.skipRun(runId, parsed.note || "Skipped by user (not submitted)");
            return;
          }
          if (parsed.type === "autofill") {
            await controller.autofillCurrentPage(runId);
            return;
          }
          await pool.forwardInteraction(run.tabId, parsed, { allowLocalhostNav: allowLocalhost });
        } catch (err) {
          send({
            type: "error",
            message: err instanceof Error ? err.message : "Invalid WS command",
            ts: Date.now(),
          });
        }
      });

      ws.on("close", () => {
        clearInterval(attachPoll);
        unsubRun();
        if (unsubFrames) unsubFrames();
      });
    });
  }

  return { app, pool, controller, wss, handleUpgrade, runnerSecret };
}

// Start standalone HTTP + WS server when run as main entrypoint
const isDirectMain =
  process.argv[1] &&
  (process.argv[1].endsWith("/dist/index.js") || process.argv[1].endsWith("/src/index.ts"));

if (isDirectMain) {
  const { app, pool, controller, handleUpgrade } = createRunnerApp();
  const server = serve({
    fetch: app.fetch,
    port: PORT,
    hostname: "0.0.0.0",
  });
  server.on("upgrade", handleUpgrade);

  const shutdown = async () => {
    controller.shutdown();
    await pool.shutdownAll();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  console.log(`[boringrank-browser-runner] OpenBot v2 HTTP+WS server listening on 0.0.0.0:${PORT}`);
}
