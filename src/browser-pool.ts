import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import { proxyAwareFetch } from "./http-client.js";
import { isSafePublicUrl } from "./security.js";
import type { WsUplinkCommand } from "./types.js";

export const VIEWPORT_W = 1200;
export const VIEWPORT_H = 760;
export const UPLOAD_DIR = "/tmp/br-uploads";

export interface ScreencastFrame {
  tabId: string;
  dataBase64: string;
  width: number;
  height: number;
  url: string;
  title: string;
  fps: number;
  ts: number;
}

export interface ManagedTab {
  tabId: string;
  runId?: string;
  siteId: string;
  siteDomain: string;
  targetDomain: string;
  page: Page;
  cdpSession: CDPSession | null;
  screencastActive: boolean;
  latestFrame: ScreencastFrame | null;
  subscribers: Set<(frame: ScreencastFrame) => void>;
  createdAt: number;
  lastActivityAt: number;
  lastFrameSentAt: number;
  frameTimestamps: number[];
  tempFiles: Set<string>;
}

interface ManagedContext {
  siteId: string;
  context: BrowserContext;
  remoteBrowser?: Browser;
  isRemoteCdp: boolean;
  createdAt: number;
  lastUsedAt: number;
  activeTabIds: Set<string>;
  closed: boolean;
}

export interface BrowserPoolConfig {
  dataDir: string;
  maxActiveContexts: number;
  maxLiveTabs: number;
  contextIdleTtlMs: number;
  tabIdleTtlMs: number;
  proxyUrl?: string;
  cdpRemoteWsUrl?: string;
  executablePath?: string;
  headless: boolean;
}

function parseProxyOption(rawUrl: string | undefined) {
  if (!rawUrl?.trim()) return undefined;
  try {
    const u = new URL(rawUrl.trim());
    return {
      server: `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ""}`,
      username: u.username ? decodeURIComponent(u.username) : undefined,
      password: u.password ? decodeURIComponent(u.password) : undefined,
      bypass: process.env.NO_PROXY || "localhost,127.0.0.1,::1",
    };
  } catch {
    return undefined;
  }
}

function findFallbackExecutablePath(): string | undefined {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  }
  const candidates: string[] = [];
  const cacheDir = join(homedir(), "Library", "Caches", "ms-playwright");
  if (existsSync(cacheDir)) {
    try {
      const dirs = readdirSync(cacheDir)
        .filter((d) => d.startsWith("chromium-"))
        .sort()
        .reverse();
      for (const d of dirs) {
        candidates.push(
          join(cacheDir, d, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
          join(cacheDir, d, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium")
        );
      }
    } catch {
      // ignore
    }
  }
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome"
  );
  return candidates.find((p) => existsSync(p));
}

function buildMatchedUserAgent(chromiumVersion: string): string {
  const major = chromiumVersion.match(/^(\d+)/)?.[1] || "136";
  if (process.platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export class BrowserPool {
  readonly cfg: BrowserPoolConfig;
  private readonly contexts = new Map<string, ManagedContext>();
  private readonly contextLocks = new Map<string, Promise<ManagedContext>>();
  private readonly tabs = new Map<string, ManagedTab>();
  private detectedChromiumVersion = "136.0.0.0";
  private matchedUserAgent = buildMatchedUserAgent("136.0.0.0");
  private reaperTimer: NodeJS.Timeout | null = null;
  private versionProbed = false;

  constructor(partial?: Partial<BrowserPoolConfig>) {
    this.cfg = {
      dataDir: resolve(partial?.dataDir || process.env.DATA_DIR || "/data"),
      maxActiveContexts: Math.max(1, partial?.maxActiveContexts ?? Number(process.env.MAX_ACTIVE_CONTEXTS || 3)),
      maxLiveTabs: Math.max(1, partial?.maxLiveTabs ?? Number(process.env.MAX_LIVE_TABS || 6)),
      contextIdleTtlMs: Math.max(10_000, partial?.contextIdleTtlMs ?? Number(process.env.CONTEXT_IDLE_TTL_MS || 5 * 60 * 1000)),
      tabIdleTtlMs: Math.max(30_000, partial?.tabIdleTtlMs ?? Number(process.env.TAB_IDLE_TTL_MS || 15 * 60 * 1000)),
      proxyUrl: partial?.proxyUrl ?? (process.env.BROWSER_PROXY_URL || process.env.HTTPS_PROXY || process.env.HTTP_PROXY),
      cdpRemoteWsUrl: partial?.cdpRemoteWsUrl ?? process.env.CDP_REMOTE_WS_URL,
      executablePath: partial?.executablePath ?? process.env.PLAYWRIGHT_EXECUTABLE_PATH,
      headless: partial?.headless ?? process.env.PLAYWRIGHT_HEADLESS !== "false",
    };

    mkdirSync(join(this.cfg.dataDir, "profiles"), { recursive: true });
    mkdirSync(UPLOAD_DIR, { recursive: true });

    this.reaperTimer = setInterval(() => {
      void this.reapIdleResources();
    }, 30_000);
    this.reaperTimer.unref?.();
  }

  get userAgent(): string {
    return this.matchedUserAgent;
  }

  get chromiumVersion(): string {
    return this.detectedChromiumVersion;
  }

  getStats() {
    return {
      activeContexts: this.contexts.size,
      maxActiveContexts: this.cfg.maxActiveContexts,
      activeLiveTabs: this.tabs.size,
      maxLiveTabs: this.cfg.maxLiveTabs,
      chromiumVersion: this.detectedChromiumVersion,
      userAgent: this.matchedUserAgent,
      proxyEnabled: Boolean(this.cfg.proxyUrl),
      remoteCdpEnabled: Boolean(this.cfg.cdpRemoteWsUrl),
      dataDir: this.cfg.dataDir,
    };
  }

  private async launchPersistentWithFallback(userDataDir: string): Promise<BrowserContext> {
    const proxy = parseProxyOption(this.cfg.proxyUrl);
    const baseOpts = {
      headless: this.cfg.headless,
      viewport: { width: VIEWPORT_W, height: VIEWPORT_H },
      locale: "en-US",
      ignoreHTTPSErrors: true,
      proxy,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--no-first-run",
        "--no-default-browser-check",
      ],
    };

    let ctx: BrowserContext;
    if (this.cfg.executablePath && existsSync(this.cfg.executablePath)) {
      ctx = await chromium.launchPersistentContext(userDataDir, {
        ...baseOpts,
        executablePath: this.cfg.executablePath,
      });
    } else {
      try {
        ctx = await chromium.launchPersistentContext(userDataDir, baseOpts);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Executable doesn't exist/i.test(msg)) {
          const fallbackExe = findFallbackExecutablePath();
          if (!fallbackExe) throw err;
          ctx = await chromium.launchPersistentContext(userDataDir, {
            ...baseOpts,
            executablePath: fallbackExe,
          });
        } else {
          throw err;
        }
      }
    }

    // Dynamically inspect the ACTUAL Chromium version in this container/host to eliminate UA mismatch!
    if (!this.versionProbed) {
      try {
        const browser = ctx.browser();
        const rawVer = browser?.version() || "";
        if (rawVer) {
          this.detectedChromiumVersion = rawVer;
          this.matchedUserAgent = buildMatchedUserAgent(rawVer);
          this.versionProbed = true;
        } else {
          const probePage = ctx.pages()[0] || (await ctx.newPage());
          const navUa = await probePage.evaluate(() => navigator.userAgent).catch(() => "");
          const verMatch = navUa.match(/Chrome\/([\d.]+)/);
          if (verMatch?.[1]) {
            this.detectedChromiumVersion = verMatch[1];
            this.matchedUserAgent = buildMatchedUserAgent(verMatch[1]);
            this.versionProbed = true;
          }
        }
      } catch {
        // keep default
      }
    }

    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });

    return ctx;
  }

  /** Ensure bounded persistent BrowserContext per site with crash detection & auto-recovery */
  async getOrCreateContext(siteId: string): Promise<ManagedContext> {
    const existing = this.contexts.get(siteId);
    if (existing && !existing.closed) {
      try {
        existing.context.pages();
        existing.lastUsedAt = Date.now();
        return existing;
      } catch {
        existing.closed = true;
        this.contexts.delete(siteId);
      }
    }

    const inflight = this.contextLocks.get(siteId);
    if (inflight) return inflight;

    const creation = (async () => {
      await this.enforceMaxContexts(siteId);

      if (this.cfg.cdpRemoteWsUrl) {
        const remoteBrowser = await chromium.connectOverCDP(this.cfg.cdpRemoteWsUrl);
        this.detectedChromiumVersion = remoteBrowser.version() || this.detectedChromiumVersion;
        this.matchedUserAgent = buildMatchedUserAgent(this.detectedChromiumVersion);
        this.versionProbed = true;
        const context =
          remoteBrowser.contexts()[0] ||
          (await remoteBrowser.newContext({
            viewport: { width: VIEWPORT_W, height: VIEWPORT_H },
            userAgent: this.matchedUserAgent,
            locale: "en-US",
            ignoreHTTPSErrors: true,
          }));
        const entry: ManagedContext = {
          siteId,
          context,
          remoteBrowser,
          isRemoteCdp: true,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          activeTabIds: new Set(),
          closed: false,
        };
        context.on("close", () => {
          entry.closed = true;
          this.contexts.delete(siteId);
        });
        this.contexts.set(siteId, entry);
        return entry;
      }

      const safeId = siteId.replace(/[^a-z0-9_-]/gi, "_");
      const userDataDir = join(this.cfg.dataDir, "profiles", safeId);
      mkdirSync(userDataDir, { recursive: true });
      const context = await this.launchPersistentWithFallback(userDataDir);

      const entry: ManagedContext = {
        siteId,
        context,
        isRemoteCdp: false,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        activeTabIds: new Set(),
        closed: false,
      };
      context.on("close", () => {
        entry.closed = true;
        this.contexts.delete(siteId);
      });
      this.contexts.set(siteId, entry);
      return entry;
    })().finally(() => {
      this.contextLocks.delete(siteId);
    });

    this.contextLocks.set(siteId, creation);
    return creation;
  }

  private async enforceMaxContexts(incomingSiteId: string): Promise<void> {
    while (this.contexts.size >= this.cfg.maxActiveContexts) {
      // Prefer evicting contexts with 0 active tabs first, then least recently used
      const candidates = [...this.contexts.values()]
        .filter((c) => c.siteId !== incomingSiteId)
        .sort((a, b) => {
          if (a.activeTabIds.size !== b.activeTabIds.size) {
            return a.activeTabIds.size - b.activeTabIds.size;
          }
          return a.lastUsedAt - b.lastUsedAt;
        });
      const victim = candidates[0];
      if (!victim) break;
      await this.closeContext(victim.siteId);
    }
  }

  async closeContext(siteId: string): Promise<void> {
    const entry = this.contexts.get(siteId);
    if (!entry) return;
    entry.closed = true;
    this.contexts.delete(siteId);
    for (const tabId of [...entry.activeTabIds]) {
      await this.closeTab(tabId);
    }
    await entry.context.close().catch(() => {});
    if (entry.remoteBrowser) {
      await entry.remoteBrowser.close().catch(() => {});
    }
  }

  private async enforceMaxTabs(): Promise<void> {
    while (this.tabs.size >= this.cfg.maxLiveTabs) {
      // Prefer tabs with 0 active WS subscribers, then oldest lastActivityAt
      const victim = [...this.tabs.values()].sort((a, b) => {
        if (a.subscribers.size !== b.subscribers.size) {
          return a.subscribers.size - b.subscribers.size;
        }
        return a.lastActivityAt - b.lastActivityAt;
      })[0];
      if (!victim) break;
      await this.closeTab(victim.tabId);
    }
  }

  async openTab(input: {
    tabId: string;
    runId?: string;
    siteId: string;
    siteDomain: string;
    targetDomain: string;
  }): Promise<ManagedTab> {
    const existing = this.tabs.get(input.tabId);
    if (existing && !existing.page.isClosed()) {
      existing.lastActivityAt = Date.now();
      return existing;
    }

    await this.enforceMaxTabs();
    const ctxEntry = await this.getOrCreateContext(input.siteId);
    let page: Page;
    try {
      page = await ctxEntry.context.newPage();
    } catch {
      // Self-heal crashed context and retry once
      await this.closeContext(input.siteId);
      const freshCtx = await this.getOrCreateContext(input.siteId);
      page = await freshCtx.context.newPage();
    }

    await page.setViewportSize({ width: VIEWPORT_W, height: VIEWPORT_H }).catch(() => {});
    // Align page UA with real Chromium version (never HeadlessChrome)
    try {
      const cdpInit = await page.context().newCDPSession(page);
      await cdpInit
        .send("Network.setUserAgentOverride", {
          userAgent: this.matchedUserAgent,
          acceptLanguage: "en-US,en;q=0.9",
        })
        .catch(() => {});
      await cdpInit.detach().catch(() => {});
    } catch {
      // ignore if CDP override unavailable
    }

    const tab: ManagedTab = {
      tabId: input.tabId,
      runId: input.runId,
      siteId: input.siteId,
      siteDomain: input.siteDomain,
      targetDomain: input.targetDomain,
      page,
      cdpSession: null,
      screencastActive: false,
      latestFrame: null,
      subscribers: new Set(),
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastFrameSentAt: 0,
      frameTimestamps: [],
      tempFiles: new Set(),
    };

    this.tabs.set(input.tabId, tab);
    const activeCtx = this.contexts.get(input.siteId);
    activeCtx?.activeTabIds.add(input.tabId);
    if (activeCtx) activeCtx.lastUsedAt = Date.now();

    page.on("close", () => {
      this.cleanupTabTempFiles(tab);
      this.tabs.delete(input.tabId);
      this.contexts.get(input.siteId)?.activeTabIds.delete(input.tabId);
    });
    page.on("crash", () => {
      void this.closeTab(input.tabId);
    });

    return tab;
  }

  getTab(tabId: string): ManagedTab | null {
    const tab = this.tabs.get(tabId);
    if (!tab) return null;
    if (tab.page.isClosed()) {
      this.tabs.delete(tabId);
      return null;
    }
    return tab;
  }

  /**
   * Start native CDP Page.startScreencast with backpressure-controlled Page.screencastFrameAck.
   * Targets 8-15 FPS, JPEG quality 65, with immediate ack so Chromium never stalls.
   */
  async ensureScreencast(tabId: string): Promise<void> {
    const tab = this.getTab(tabId);
    if (!tab || tab.screencastActive) return;

    try {
      const cdp = await tab.page.context().newCDPSession(tab.page);
      tab.cdpSession = cdp;
      tab.screencastActive = true;

      const minIntervalMs = 66; // ~15 FPS ceiling for smooth interactive control without flooding bandwidth

      cdp.on(
        "Page.screencastFrame",
        async (ev: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }) => {
          const now = Date.now();
          try {
            // Backpressure-aware ACK: wait briefly only if faster than 15 FPS
            const elapsed = now - tab.lastFrameSentAt;
            if (elapsed < minIntervalMs && tab.subscribers.size > 0) {
              await new Promise((r) => setTimeout(r, Math.max(5, minIntervalMs - elapsed)));
            }
            await cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId });
          } catch {
            // ignore closed session race
            return;
          }

          const ts = Date.now();
          tab.lastFrameSentAt = ts;
          tab.frameTimestamps.push(ts);
          const cutoff = ts - 2000;
          while (tab.frameTimestamps.length > 0 && tab.frameTimestamps[0] < cutoff) {
            tab.frameTimestamps.shift();
          }
          const fps = Number((tab.frameTimestamps.length / 2).toFixed(1));

          const frame: ScreencastFrame = {
            tabId,
            dataBase64: ev.data,
            width: ev.metadata?.deviceWidth || VIEWPORT_W,
            height: ev.metadata?.deviceHeight || VIEWPORT_H,
            url: tab.page.url(),
            title: tab.latestFrame?.title || "",
            fps,
            ts,
          };
          tab.latestFrame = frame;
          tab.lastActivityAt = ts;
          const ctx = this.contexts.get(tab.siteId);
          if (ctx) ctx.lastUsedAt = ts;

          for (const cb of tab.subscribers) {
            try {
              cb(frame);
            } catch {
              // ignore broken WS listener
            }
          }
        }
      );

      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 65,
        maxWidth: VIEWPORT_W,
        maxHeight: VIEWPORT_H,
        everyNthFrame: 1,
      });
    } catch {
      tab.screencastActive = false;
    }

    // Push immediate frame so connected WS clients render on frame 0 without waiting for DOM paint
    await this.captureManualFrame(tabId);
  }

  async stopScreencastIfIdle(tabId: string): Promise<void> {
    const tab = this.getTab(tabId);
    if (!tab || !tab.screencastActive || tab.subscribers.size > 0) return;
    try {
      await tab.cdpSession?.send("Page.stopScreencast").catch(() => {});
      await tab.cdpSession?.detach().catch(() => {});
    } catch {
      // ignore
    }
    tab.cdpSession = null;
    tab.screencastActive = false;
  }

  async captureManualFrame(tabId: string, quality = 65): Promise<ScreencastFrame | null> {
    const tab = this.getTab(tabId);
    if (!tab) return null;
    try {
      const buf = await tab.page.screenshot({ type: "jpeg", quality, fullPage: false, timeout: 10_000 });
      const title = await tab.page.title().catch(() => "");
      const ts = Date.now();
      tab.frameTimestamps.push(ts);
      const cutoff = ts - 2000;
      while (tab.frameTimestamps.length > 0 && tab.frameTimestamps[0] < cutoff) {
        tab.frameTimestamps.shift();
      }
      const frame: ScreencastFrame = {
        tabId,
        dataBase64: buf.toString("base64"),
        width: VIEWPORT_W,
        height: VIEWPORT_H,
        url: tab.page.url(),
        title,
        fps: Number((tab.frameTimestamps.length / 2).toFixed(1)),
        ts,
      };
      tab.latestFrame = frame;
      tab.lastActivityAt = ts;
      for (const cb of tab.subscribers) {
        try {
          cb(frame);
        } catch {
          // ignore
        }
      }
      return frame;
    } catch {
      return tab.latestFrame;
    }
  }

  subscribeFrames(tabId: string, cb: (frame: ScreencastFrame) => void): () => void {
    const tab = this.getTab(tabId);
    if (!tab) return () => {};
    tab.subscribers.add(cb);
    void this.ensureScreencast(tabId);
    if (tab.latestFrame) {
      try {
        cb(tab.latestFrame);
      } catch {
        // ignore
      }
    }
    return () => {
      tab.subscribers.delete(cb);
      if (tab.subscribers.size === 0) {
        void this.stopScreencastIfIdle(tabId);
      }
    };
  }

  /** Low-latency forwarding of live user pointer, wheel, keyboard, paste, and navigation commands */
  async forwardInteraction(
    tabId: string,
    cmd: WsUplinkCommand,
    opts?: { allowLocalhostNav?: boolean }
  ): Promise<ScreencastFrame | null> {
    const tab = this.getTab(tabId);
    if (!tab) throw new Error(`Live tab not found or closed: ${tabId}`);
    tab.lastActivityAt = Date.now();
    const ctx = this.contexts.get(tab.siteId);
    if (ctx) ctx.lastUsedAt = tab.lastActivityAt;

    const page = tab.page;
    const clampX = (x: number) => Math.max(0, Math.min(VIEWPORT_W - 1, Math.round(x)));
    const clampY = (y: number) => Math.max(0, Math.min(VIEWPORT_H - 1, Math.round(y)));

    switch (cmd.type) {
      case "mousemove":
        await page.mouse.move(clampX(cmd.x), clampY(cmd.y));
        return tab.latestFrame;
      case "mousedown":
        await page.mouse.move(clampX(cmd.x), clampY(cmd.y));
        await page.mouse.down({ button: cmd.button || "left" });
        break;
      case "mouseup":
        await page.mouse.move(clampX(cmd.x), clampY(cmd.y));
        await page.mouse.up({ button: cmd.button || "left" });
        break;
      case "click":
        await page.mouse.click(clampX(cmd.x), clampY(cmd.y), { button: cmd.button || "left" });
        break;
      case "dblclick":
        await page.mouse.dblclick(clampX(cmd.x), clampY(cmd.y));
        break;
      case "wheel":
        if (typeof cmd.x === "number" && typeof cmd.y === "number") {
          await page.mouse.move(clampX(cmd.x), clampY(cmd.y));
        }
        await page.mouse.wheel(cmd.deltaX ?? 0, cmd.deltaY);
        break;
      case "keydown":
        await page.keyboard.down(cmd.key);
        break;
      case "keyup":
        await page.keyboard.up(cmd.key);
        return tab.latestFrame;
      case "key":
        await page.keyboard.press(cmd.key);
        break;
      case "type":
        if (cmd.text) {
          await page.keyboard.insertText(cmd.text);
        }
        break;
      case "paste":
        if (cmd.text) {
          await page.keyboard.insertText(cmd.text);
        }
        break;
      case "goto": {
        const raw = cmd.url.trim().match(/^https?:\/\//i) ? cmd.url.trim() : `https://${cmd.url.trim()}`;
        if (isSafePublicUrl(raw, { allowLocalhost: opts?.allowLocalhostNav })) {
          await page.goto(raw, { waitUntil: "domcontentloaded", timeout: 18_000 }).catch(() => {});
        }
        break;
      }
      case "back":
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
        break;
      case "reload":
        await page.reload({ waitUntil: "domcontentloaded", timeout: 16_000 }).catch(() => {});
        break;
      default:
        return tab.latestFrame;
    }

    // If screencast isn't pushing actively (e.g. static page change), push a fresh JPEG right away
    if (!tab.screencastActive || Date.now() - tab.lastFrameSentAt > 120) {
      return this.captureManualFrame(tabId, 65);
    }
    return tab.latestFrame;
  }

  /**
   * Download an asset image (logo/OG/screenshot) to /tmp/br-uploads for Playwright setInputFiles.
   * Supports signed `?sig=` URLs AND Bearer BROWSER_RUNNER_SECRET auth for BoringRank Worker assets!
   */
  async downloadTempUpload(
    tabId: string | null,
    url: string,
    prefix: string,
    opts?: { runnerSecret?: string; workspaceId?: string; allowLocalhost?: boolean }
  ): Promise<string | null> {
    const safe = isSafePublicUrl(url, { allowLocalhost: opts?.allowLocalhost });
    if (!safe) return null;
    try {
      const headers: Record<string, string> = { "User-Agent": this.matchedUserAgent };
      if (opts?.runnerSecret && safe.pathname.includes("/api/v1/sites/") && safe.pathname.includes("/assets/")) {
        headers["Authorization"] = `Bearer ${opts.runnerSecret}`;
        if (opts.workspaceId && !safe.searchParams.has("wid") && !safe.searchParams.has("sig")) {
          safe.searchParams.set("wid", opts.workspaceId);
        }
      }
      const r = await proxyAwareFetch(safe.toString(), {
        headers,
        timeoutMs: 10_000,
      });
      if (!r.ok) return null;
      const ct = (r.headers["content-type"] || "").toLowerCase();
      if (ct.includes("text/html") || ct.includes("application/json")) return null;
      const buf = r.buffer;
      if (buf.byteLength < 64 || buf.byteLength > 8_000_000) return null;
      const ext = ct.includes("png")
        ? "png"
        : ct.includes("webp")
          ? "webp"
          : ct.includes("svg")
            ? "svg"
            : ct.includes("gif")
              ? "gif"
              : "jpg";
      mkdirSync(UPLOAD_DIR, { recursive: true });
      const filePath = join(UPLOAD_DIR, `${prefix}-${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`);
      writeFileSync(filePath, buf);
      if (tabId) {
        this.tabs.get(tabId)?.tempFiles.add(filePath);
      }
      return filePath;
    } catch {
      return null;
    }
  }

  cleanupTempFile(filePath: string | null | undefined): void {
    if (!filePath) return;
    try {
      if (filePath.startsWith(UPLOAD_DIR) && existsSync(filePath)) {
        unlinkSync(filePath);
      }
    } catch {
      // ignore
    }
  }

  private cleanupTabTempFiles(tab: ManagedTab): void {
    for (const f of tab.tempFiles) {
      this.cleanupTempFile(f);
    }
    tab.tempFiles.clear();
  }

  async closeTab(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    this.contexts.get(tab.siteId)?.activeTabIds.delete(tabId);
    this.cleanupTabTempFiles(tab);
    try {
      if (tab.cdpSession && tab.screencastActive) {
        await tab.cdpSession.send("Page.stopScreencast").catch(() => {});
        await tab.cdpSession.detach().catch(() => {});
      }
    } catch {
      // ignore
    }
    await tab.page.close().catch(() => {});
  }

  /** Reap idle tabs, idle BrowserContexts (5 min TTL), and orphaned /tmp/br-uploads files */
  async reapIdleResources(now = Date.now()): Promise<{ closedTabs: number; closedContexts: number; deletedUploads: number }> {
    let closedTabs = 0;
    let closedContexts = 0;
    let deletedUploads = 0;

    for (const [id, tab] of [...this.tabs.entries()]) {
      if (tab.subscribers.size === 0 && now - tab.lastActivityAt > this.cfg.tabIdleTtlMs) {
        await this.closeTab(id);
        closedTabs++;
      }
    }

    for (const [siteId, ctx] of [...this.contexts.entries()]) {
      if (ctx.activeTabIds.size === 0 && now - ctx.lastUsedAt > this.cfg.contextIdleTtlMs) {
        await this.closeContext(siteId);
        closedContexts++;
      }
    }

    try {
      if (existsSync(UPLOAD_DIR)) {
        for (const name of readdirSync(UPLOAD_DIR)) {
          const full = join(UPLOAD_DIR, name);
          try {
            const st = statSync(full);
            if (st.isFile() && now - st.mtimeMs > 15 * 60 * 1000) {
              unlinkSync(full);
              deletedUploads++;
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }

    return { closedTabs, closedContexts, deletedUploads };
  }

  async shutdownAll(): Promise<void> {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    for (const tabId of [...this.tabs.keys()]) {
      await this.closeTab(tabId);
    }
    for (const siteId of [...this.contexts.keys()]) {
      await this.closeContext(siteId);
    }
    await this.reapIdleResources(Date.now() + 20 * 60 * 1000);
  }
}
