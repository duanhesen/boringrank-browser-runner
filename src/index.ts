import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { z } from "zod";

const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = resolve(process.env.DATA_DIR || "/data");
const RUNNER_SECRET = (process.env.BROWSER_RUNNER_SECRET || "").trim();
const VIEWPORT_W = 1200;
const VIEWPORT_H = 760;
const TAB_TTL_MS = 20 * 60 * 1000;
const MAX_LIVE_TABS = 8;

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

mkdirSync(join(DATA_DIR, "profiles"), { recursive: true });
mkdirSync("/tmp/br-uploads", { recursive: true });

/* ==================== TYPES & SCHEMAS ==================== */

const MaterialsSchema = z.object({
  url: z.string().url(),
  title: z.string().default(""),
  subtitle: z.string().default(""),
  slogan: z.string().default(""),
  shortDesc: z.string().default(""),
  longDesc: z.string().default(""),
  features: z.array(z.string()).default([]),
  pricingModel: z.string().default("Free"),
  contactEmail: z.string().default(""),
  ogImageUrl: z.string().optional().default(""),
  logoUrl: z.string().optional().default(""),
  screenshotUrls: z.array(z.string()).default([]),
});

const AiConfigSchema = z
  .object({
    provider: z.enum(["openai", "anthropic", "gemini", "deepseek", "openrouter", "openai_compat"]),
    apiKey: z.string().min(6),
    baseUrl: z.string().optional(),
  })
  .optional();

const VaultAccountSchema = z
  .object({
    email: z.string().min(3),
    password: z.string().min(1),
    username: z.string().optional(),
    purpose: z.string().optional(),
  })
  .optional();

const RunSubmitSchema = z.object({
  siteId: z.string().min(1),
  siteDomain: z.string().min(3),
  targetDomain: z.string().min(3),
  submitUrl: z.string().optional(),
  materials: MaterialsSchema,
  aiConfig: AiConfigSchema,
  vaultAccount: VaultAccountSchema,
});

const InteractSchema = z.object({
  type: z.enum(["click", "dblclick", "wheel", "type", "key", "goto", "back", "reload"]),
  x: z.number().optional(),
  y: z.number().optional(),
  deltaY: z.number().optional(),
  text: z.string().optional(),
  key: z.string().optional(),
  url: z.string().optional(),
});

type MaterialsInput = z.infer<typeof MaterialsSchema>;
type AiConfigInput = z.infer<typeof AiConfigSchema>;
type VaultAccountInput = z.infer<typeof VaultAccountSchema>;

interface LiveTab {
  tabId: string;
  siteId: string;
  siteDomain: string;
  targetDomain: string;
  page: Page;
  materials: MaterialsInput;
  aiConfig?: AiConfigInput;
  vaultAccount?: VaultAccountInput;
  filledFields: Record<string, string>;
  logs: string[];
  createdAt: number;
  lastActivityAt: number;
}

/* ==================== SAFETY & DOMAIN HELPERS ==================== */

function isSafePublicUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const h = u.hostname.toLowerCase();
    if (
      !h ||
      h === "localhost" ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      h === "::1" ||
      h.startsWith("127.") ||
      h.startsWith("10.") ||
      h.startsWith("0.") ||
      h.startsWith("169.254.") ||
      h.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
    ) {
      return null;
    }
    return u;
  } catch {
    return null;
  }
}

function getRootDomain(hostOrUrl: string): string {
  try {
    const h = hostOrUrl.includes("://") ? new URL(hostOrUrl).hostname.toLowerCase() : hostOrUrl.toLowerCase();
    const clean = h.replace(/^www\./, "");
    const parts = clean.split(".").filter(Boolean);
    if (parts.length <= 2) return clean;
    const lastTwo = parts.slice(-2).join(".");
    if (/^(co|com|org|net|gov|edu)\.(uk|jp|au|in|br|cn|nz)$/i.test(lastTwo) && parts.length >= 3) {
      return parts.slice(-3).join(".");
    }
    return lastTwo;
  } catch {
    return hostOrUrl.toLowerCase().replace(/^www\./, "");
  }
}

function makeTabId(): string {
  return `tab_${randomBytes(8).toString("hex")}`;
}

/* ==================== PERSISTENT CHROMIUM CONTEXT POOL ==================== */

const siteContexts = new Map<string, BrowserContext>();
const contextLocks = new Map<string, Promise<BrowserContext>>();
const liveTabs = new Map<string, LiveTab>();

async function getOrCreateSiteContext(siteId: string): Promise<BrowserContext> {
  const existing = siteContexts.get(siteId);
  if (existing) {
    try {
      existing.pages();
      return existing;
    } catch {
      siteContexts.delete(siteId);
    }
  }
  const inflight = contextLocks.get(siteId);
  if (inflight) return inflight;

  const safeId = siteId.replace(/[^a-z0-9_-]/gi, "_");
  const userDataDir = join(DATA_DIR, "profiles", safeId);
  mkdirSync(userDataDir, { recursive: true });

  const p = chromium
    .launchPersistentContext(userDataDir, {
      headless: true,
      viewport: { width: VIEWPORT_W, height: VIEWPORT_H },
      userAgent: BROWSER_UA,
      locale: "en-US",
      ignoreHTTPSErrors: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--disable-http2",
      ],
    })
    .then(async (ctx) => {
      await ctx.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => undefined });
      });
      siteContexts.set(siteId, ctx);
      contextLocks.delete(siteId);
      return ctx;
    })
    .catch((err) => {
      contextLocks.delete(siteId);
      throw err;
    });

  contextLocks.set(siteId, p);
  return p;
}

async function captureJpegFrame(page: Page, quality = 54): Promise<string> {
  const buf = await page.screenshot({ type: "jpeg", quality, fullPage: false, timeout: 10000 });
  return buf.toString("base64");
}

async function closeTab(tabId: string) {
  const tab = liveTabs.get(tabId);
  if (!tab) return;
  liveTabs.delete(tabId);
  await tab.page.close().catch(() => {});
}

// Reap idle tabs every 60s
setInterval(() => {
  const now = Date.now();
  for (const [id, tab] of liveTabs.entries()) {
    if (now - tab.lastActivityAt > TAB_TTL_MS) {
      void closeTab(id);
    }
  }
}, 60_000).unref();

async function enforceMaxTabs() {
  if (liveTabs.size < MAX_LIVE_TABS) return;
  const oldest = Array.from(liveTabs.values()).sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
  if (oldest) await closeTab(oldest.tabId);
}

/* ==================== OPTIONAL BYOK AI HELPER (CATEGORY / FIELD DISAMBIGUATION) ==================== */

async function askByokAiJson(ai: AiConfigInput, systemPrompt: string, userPrompt: string): Promise<string | null> {
  if (!ai?.apiKey) return null;
  try {
    if (ai.provider === "anthropic") {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": ai.apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-20250514",
          max_tokens: 400,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (!r.ok) return null;
      const j = (await r.json()) as { content?: Array<{ text?: string }> };
      return j.content?.map((c) => c.text || "").join("") || null;
    }
    if (ai.provider === "gemini") {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(ai.apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          }),
          signal: AbortSignal.timeout(12000),
        }
      );
      if (!r.ok) return null;
      const j = (await r.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      return j.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || null;
    }
    const base =
      ai.provider === "deepseek"
        ? "https://api.deepseek.com/v1"
        : ai.provider === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : ai.baseUrl && ai.baseUrl !== "default"
            ? ai.baseUrl.replace(/\/$/, "")
            : "https://api.openai.com/v1";
    const model =
      ai.provider === "deepseek"
        ? "deepseek-chat"
        : ai.provider === "openrouter"
          ? "openai/gpt-4o-mini"
          : "gpt-4o-mini";
    const r = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ai.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return j.choices?.[0]?.message?.content || null;
  } catch {
    return null;
  }
}

/* ==================== DOM INSPECTOR, FORM FILLER & RECEIPT JUDGE ==================== */

interface PageInspection {
  url: string;
  title: string;
  hasCaptcha: boolean;
  captchaVendor: string | null;
  requiresLogin: boolean;
  hasPaidOnlyWall: boolean;
  detectedPrices: string[];
  formFieldCount: number;
  fields: Array<{
    idx: number;
    tag: string;
    type: string;
    name: string;
    id: string;
    placeholder: string;
    label: string;
    required: boolean;
    maxLength: number;
    value: string;
    options: Array<{ value: string; text: string }>;
  }>;
  submitButtons: Array<{ idx: number; text: string }>;
  sameDomainSubmitLinks: Array<{ href: string; text: string; score: number }>;
  sameDomainAuthLinks: Array<{ href: string; text: string; kind: "signup" | "login"; score: number }>;
  visibleText: string;
}

async function inspectCurrentPage(page: Page, targetRootDomain: string): Promise<PageInspection> {
  return await page.evaluate((rootDom) => {
    const bodyText = (document.body?.innerText || "").slice(0, 12000);
    const lowerText = bodyText.toLowerCase();
    const urlLower = window.location.href.toLowerCase();

    // 1. CAPTCHA detection
    let captchaVendor: string | null = null;
    if (
      document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, input[name="cf-turnstile-response"]') ||
      /just a moment\.\.\.|verify you are human|checking your browser/i.test(bodyText)
    ) {
      captchaVendor = "Cloudflare Turnstile / Challenge";
    } else if (document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, #g-recaptcha')) {
      captchaVendor = "reCAPTCHA";
    } else if (document.querySelector('iframe[src*="hcaptcha"], .h-captcha')) {
      captchaVendor = "hCaptcha";
    }

    // 2. Visible fillable form fields (exclude search bars & hidden fields)
    const isVisible = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const st = window.getComputedStyle(el);
      return st.visibility !== "hidden" && st.display !== "none" && st.opacity !== "0";
    };

    const rawControls = Array.from(document.querySelectorAll("input, textarea, select")).filter((el) => {
      if (!isVisible(el)) return false;
      const inp = el as HTMLInputElement;
      const t = (inp.type || "").toLowerCase();
      if (["hidden", "submit", "button", "reset", "image", "search"].includes(t)) return false;
      const meta = `${inp.name || ""} ${inp.id || ""} ${inp.placeholder || ""} ${inp.getAttribute("aria-label") || ""}`.toLowerCase();
      if (/^(q|query|search|s|keyword)$/.test((inp.name || "").toLowerCase()) || /search\b/i.test(inp.placeholder || "")) {
        return false;
      }
      if (inp.disabled || inp.readOnly) return false;
      return !meta.includes("newsletter");
    });

    const getLabel = (el: Element): string => {
      const id = el.getAttribute("id");
      if (id) {
        try {
          const lbl = document.querySelector(`label[for="${CSS.escape(id)}"]`);
          if (lbl?.textContent?.trim()) return lbl.textContent.trim().slice(0, 80);
        } catch {}
      }
      const parentLabel = el.closest("label");
      if (parentLabel?.textContent?.trim()) return parentLabel.textContent.trim().slice(0, 80);
      const prev = el.previousElementSibling;
      if (prev && /label|span|div|p/i.test(prev.tagName) && (prev.textContent?.trim().length || 0) <= 60) {
        return prev.textContent!.trim();
      }
      return el.getAttribute("aria-label") || "";
    };

    // Tag visible controls with data-br-idx for reliable Playwright targeting
    document.querySelectorAll("[data-br-idx]").forEach((n) => n.removeAttribute("data-br-idx"));
    const fields = rawControls.map((el, idx) => {
      el.setAttribute("data-br-idx", String(idx));
      const inp = el as HTMLInputElement;
      const tag = el.tagName.toLowerCase();
      const options =
        tag === "select"
          ? Array.from((el as HTMLSelectElement).options)
              .slice(0, 40)
              .map((o) => ({ value: o.value, text: (o.textContent || "").trim() }))
          : [];
      return {
        idx,
        tag,
        type: (inp.type || tag).toLowerCase(),
        name: inp.name || "",
        id: inp.id || "",
        placeholder: inp.placeholder || "",
        label: getLabel(el),
        required: Boolean(inp.required || el.getAttribute("aria-required") === "true"),
        maxLength: typeof inp.maxLength === "number" && inp.maxLength > 0 ? inp.maxLength : 0,
        value: inp.value || "",
        options,
      };
    });

    // 3. Submit buttons
    document.querySelectorAll("[data-br-btn]").forEach((n) => n.removeAttribute("data-br-btn"));
    const rawButtons = Array.from(
      document.querySelectorAll('button, input[type="submit"], [role="button"]')
    ).filter((el) => {
      if (!isVisible(el)) return false;
      const text = ((el as HTMLInputElement).value || el.textContent || "").trim();
      if (!text || text.length > 60) return false;
      const type = (el.getAttribute("type") || "").toLowerCase();
      return (
        type === "submit" ||
        /\b(submit|add|launch|publish|send|create|post|continue|next|save|list)\b/i.test(text)
      );
    });
    const submitButtons = rawButtons.map((el, idx) => {
      el.setAttribute("data-br-btn", String(idx));
      const text = ((el as HTMLInputElement).value || el.textContent || "").trim();
      return { idx, text };
    });

    // 4. Login / Account-required wall detection
    const hasPasswordInput = fields.some((f) => f.type === "password");
    const nonAuthFields = fields.filter((f) => !["password", "checkbox", "radio"].includes(f.type));
    const isAuthUrl = /\/(login|signin|sign-in|auth|oauth|register|signup|sign-up|sso)\b|accounts\.google\.com|github\.com\/login/i.test(urlLower);
    const requiresLogin =
      isAuthUrl ||
      (hasPasswordInput && nonAuthFields.length <= 3) ||
      (/sign in to submit|log in to submit|login required|account is required|create an account|go to our sign up|please sign in|continue with google|continue with github/i.test(lowerText) &&
        nonAuthFields.length < 2);

    // 5. Paid-only wall detection
    const priceMatches = Array.from(bodyText.matchAll(/\$\s?\d{1,4}(?:\.\d{2})?(?:\s*\/\s*(?:mo|month|yr|year|one[- ]time))?/gi))
      .map((m) => m[0].replace(/\s+/g, ""))
      .filter((v, i, a) => a.indexOf(v) === i)
      .slice(0, 6);
    const hasFreeOption = /\bfree\b|\$0|standard submission|free tier|free listing|free queue/i.test(lowerText);
    const hasCheckout = /checkout\.stripe\.com|buy\.stripe\.com|lemonsqueezy\.com|paddle\.com|pay now|credit card|card number/i.test(
      `${urlLower} ${lowerText}`
    );
    const hasPaidOnlyWall = (hasCheckout || (priceMatches.length > 0 && /skip the queue|paid submission|listing fee|featured listing/i.test(lowerText))) && !hasFreeOption;

    // 6. Strict SAME-ROOT-DOMAIN submit link discovery (NEVER external links or news./blog. subdomains!)
    const badSubdomain = /^(news|blog|docs|help|support|status|careers|jobs|investor|ir|press|shop|store)\./i;
    const links: Array<{ href: string; text: string; score: number }> = [];
    const seen = new Set<string>();
    for (const a of Array.from(document.querySelectorAll("a[href]"))) {
      const hrefAttr = a.getAttribute("href") || "";
      if (!hrefAttr || hrefAttr.startsWith("#") || hrefAttr.startsWith("mailto:") || hrefAttr.startsWith("javascript:")) continue;
      let abs = "";
      try {
        abs = new URL(hrefAttr, window.location.href).toString();
      } catch {
        continue;
      }
      let host = "";
      let pathname = "";
      try {
        const u = new URL(abs);
        host = u.hostname.toLowerCase().replace(/^www\./, "");
        pathname = u.pathname.toLowerCase();
      } catch {
        continue;
      }
      if (host !== rootDom && !host.endsWith(`.${rootDom}`)) continue;
      if (badSubdomain.test(host)) continue;
      if (seen.has(abs)) continue;
      seen.add(abs);

      const text = (a.textContent || "").replace(/\s+/g, " ").trim();
      let score = 0;
      if (/\/(submit|submit-tool|submit-site|submit-product|add-tool|add-site|add-product|add-listing|list-your|launch|suggest|new-listing)/i.test(pathname)) {
        score += 60;
      }
      if (/^(submit|submit a|submit your|add tool|add product|add site|add listing|list your|launch|suggest a|get listed)/i.test(text)) {
        score += 50;
      } else if (/(submit|list your|add your|get listed|launch your)/i.test(text) && text.length <= 40) {
        score += 30;
      }
      if (/login|signin|pricing|privacy|terms|contact|advertise|sponsor/i.test(pathname)) {
        score -= 25;
      }
      if (score >= 30) {
        links.push({ href: abs, text: text.slice(0, 50), score });
      }
    }
    links.sort((a, b) => b.score - a.score);

    // 7. Strict SAME-ROOT-DOMAIN Sign-Up / Login link discovery (for autonomous Vault registration/login!)
    const authLinks: Array<{ href: string; text: string; kind: "signup" | "login"; score: number }> = [];
    const seenAuth = new Set<string>();
    for (const a of Array.from(document.querySelectorAll("a[href]"))) {
      const hrefAttr = a.getAttribute("href") || "";
      if (!hrefAttr || hrefAttr.startsWith("#") || hrefAttr.startsWith("mailto:") || hrefAttr.startsWith("javascript:")) continue;
      let abs = "";
      try {
        abs = new URL(hrefAttr, window.location.href).toString();
      } catch {
        continue;
      }
      let host = "";
      let pathname = "";
      try {
        const u = new URL(abs);
        host = u.hostname.toLowerCase().replace(/^www\./, "");
        pathname = u.pathname.toLowerCase();
      } catch {
        continue;
      }
      if (host !== rootDom && !host.endsWith(`.${rootDom}`)) continue;
      if (badSubdomain.test(host)) continue;
      if (seenAuth.has(abs)) continue;
      const text = (a.textContent || "").replace(/\s+/g, " ").trim();
      const textLow = text.toLowerCase();

      let kind: "signup" | "login" | null = null;
      let score = 0;
      if (/\/(signup|sign-up|register|join|create-account)\b/i.test(pathname) || /^(sign up|register|create account|join|get started)$/i.test(textLow)) {
        kind = "signup";
        score = 80 + (/\/(signup|sign-up|register)\b/i.test(pathname) ? 20 : 0);
      } else if (/\/(login|signin|sign-in|auth)\b/i.test(pathname) || /^(log in|login|sign in|signin)$/i.test(textLow)) {
        kind = "login";
        score = 60 + (/\/(login|signin|sign-in)\b/i.test(pathname) ? 20 : 0);
      }
      if (kind && score >= 60) {
        seenAuth.add(abs);
        authLinks.push({ href: abs, text: text.slice(0, 40), kind, score });
      }
    }
    authLinks.sort((a, b) => b.score - a.score);

    return {
      url: window.location.href,
      title: document.title || "",
      hasCaptcha: Boolean(captchaVendor),
      captchaVendor,
      requiresLogin,
      hasPaidOnlyWall,
      detectedPrices: priceMatches,
      formFieldCount: nonAuthFields.length,
      fields,
      submitButtons,
      sameDomainSubmitLinks: links.slice(0, 6),
      sameDomainAuthLinks: authLinks.slice(0, 6),
      visibleText: bodyText,
    };
  }, targetRootDomain);
}

/** Wait briefly for transient JS-only Cloudflare checks ("Performing security verification" / "Just a moment...") to auto-pass */
async function waitOutTransientChallenge(page: Page, targetRoot: string, logs: string[]): Promise<PageInspection> {
  let insp = await inspectCurrentPage(page, targetRoot);
  for (let attempt = 0; attempt < 2; attempt++) {
    const isTransientJs =
      insp.hasCaptcha &&
      /performing security verification|just a moment|checking your browser/i.test(`${insp.title} ${insp.visibleText}`) &&
      insp.fields.length === 0;
    if (!isTransientJs) break;
    logs.push(`Waiting for automatic security check to finish (${attempt + 1}/2)…`);
    await page.waitForTimeout(2600);
    insp = await inspectCurrentPage(page, targetRoot);
    if (!insp.hasCaptcha) {
      logs.push(`Security verification passed automatically → ${insp.url}`);
      break;
    }
  }
  return insp;
}

/** Autonomously fill & submit Sign-Up or Login forms using the user's authorized Vault account */
async function tryAutoAuthWithVault(
  page: Page,
  targetRoot: string,
  vault: VaultAccountInput | undefined,
  materials: MaterialsInput,
  logs: string[]
): Promise<{ attempted: boolean; authenticated: boolean; pausedReason?: string }> {
  if (!vault?.email || !vault?.password) return { attempted: false, authenticated: false };

  let insp = await inspectCurrentPage(page, targetRoot);
  const hasPasswordNow = insp.fields.some((f) => f.type === "password");
  const needsAuthNav = !hasPasswordNow && (insp.requiresLogin || insp.sameDomainAuthLinks.length > 0);

  if (!hasPasswordNow && !needsAuthNav) return { attempted: false, authenticated: false };

  // Prefer signup first (for new directories), fallback to login
  const signupLink = insp.sameDomainAuthLinks.find((l) => l.kind === "signup");
  const loginLink = insp.sameDomainAuthLinks.find((l) => l.kind === "login");

  const fillAndSubmitAuthForm = async (mode: "signup" | "login"): Promise<"ok" | "already_exists" | "captcha" | "no_form"> => {
    insp = await waitOutTransientChallenge(page, targetRoot, logs);
    const pwFields = insp.fields.filter((f) => f.type === "password");
    if (pwFields.length === 0) return "no_form";

    const cleanUser =
      (vault.username || materials.title || vault.email.split("@")[0])
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
        .slice(0, 18) || "founder";

    let filled = 0;
    for (const f of insp.fields) {
      const meta = `${f.name} ${f.id} ${f.placeholder} ${f.label}`.toLowerCase();
      const loc = page.locator(`[data-br-idx="${f.idx}"]`).first();
      try {
        if (f.type === "password") {
          await loc.fill(vault.password, { timeout: 3000 });
          filled++;
        } else if (f.type === "email" || /e-?mail/i.test(meta)) {
          await loc.fill(vault.email, { timeout: 3000 });
          filled++;
        } else if (f.type === "checkbox" && /agree|terms|privacy|accept|policy/i.test(meta)) {
          await loc.check({ timeout: 2000 }).catch(() => loc.click({ timeout: 2000 }));
          filled++;
        } else if (f.type === "text" && /user|handle|nick|login/i.test(meta)) {
          await loc.fill(mode === "login" ? vault.email : cleanUser, { timeout: 3000 });
          filled++;
        } else if (f.type === "text" && /name|full/i.test(meta)) {
          await loc.fill(materials.title || cleanUser, { timeout: 3000 });
          filled++;
        }
      } catch {}
    }

    if (filled > 0) {
      logs.push(`Auto-filled ${mode} credentials (${vault.email}) across ${filled} fields`);
    }

    insp = await inspectCurrentPage(page, targetRoot);
    if (insp.hasCaptcha) {
      return "captcha";
    }

    // Click auth submit button
    const authBtn =
      insp.submitButtons.find((b) =>
        mode === "signup"
          ? /sign up|register|create|join|continue|submit/i.test(b.text)
          : /log in|login|sign in|continue|submit/i.test(b.text)
      ) || insp.submitButtons[0];

    if (!authBtn) return "no_form";

    const beforeText = insp.visibleText;
    logs.push(`Submitting ${mode} form ("${authBtn.text}") using authorized Vault account`);
    await page.locator(`[data-br-btn="${authBtn.idx}"]`).first().click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(2600);

    const after = await waitOutTransientChallenge(page, targetRoot, logs);
    const diff = computeNewText(beforeText, after.visibleText);
    if (/already exists|already registered|already taken|email is in use|account already/i.test(diff)) {
      logs.push(`Account already exists on ${targetRoot} — switching to Login`);
      return "already_exists";
    }
    if (after.hasCaptcha || /verify your email|verification code|check your inbox|confirm your email/i.test(diff)) {
      return "captcha";
    }
    const stillOnAuth = /\/(login|signin|sign-in|register|signup|sign-up)\b/i.test(after.url) && after.fields.some((f) => f.type === "password");
    return stillOnAuth ? "captcha" : "ok";
  };

  if (hasPasswordNow) {
    const mode: "signup" | "login" = /signup|sign-up|register/i.test(insp.url) ? "signup" : "login";
    const r = await fillAndSubmitAuthForm(mode);
    if (r === "ok") return { attempted: true, authenticated: true };
    if (r === "already_exists" && loginLink) {
      await page.goto(loginLink.href, { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1000);
      const r2 = await fillAndSubmitAuthForm("login");
      return {
        attempted: true,
        authenticated: r2 === "ok",
        pausedReason:
          r2 === "ok"
            ? undefined
            : `Pre-filled login with ${vault.email} — complete verification below then click Resume`,
      };
    }
    return {
      attempted: true,
      authenticated: false,
      pausedReason: `Pre-filled ${mode} with authorized Vault account (${vault.email}) — complete CAPTCHA / email check below then click Resume`,
    };
  }

  // Navigate to Sign Up first (or Login if no Sign Up link)
  const targetLink = signupLink || loginLink;
  if (!targetLink) return { attempted: false, authenticated: false };

  logs.push(`Account required — navigating to ${targetLink.kind} page (${targetLink.href}) with Vault account ${vault.email}`);
  await page.goto(targetLink.href, { waitUntil: "domcontentloaded", timeout: 16000 }).catch(() => {});
  await page.waitForTimeout(1100);
  const res1 = await fillAndSubmitAuthForm(targetLink.kind);
  if (res1 === "ok") return { attempted: true, authenticated: true };

  if (res1 === "already_exists" && loginLink && loginLink.href !== targetLink.href) {
    await page.goto(loginLink.href, { waitUntil: "domcontentloaded", timeout: 16000 }).catch(() => {});
    await page.waitForTimeout(1000);
    const res2 = await fillAndSubmitAuthForm("login");
    return {
      attempted: true,
      authenticated: res2 === "ok",
      pausedReason:
        res2 === "ok"
          ? undefined
          : `Pre-filled login with ${vault.email} — complete verification below then click Resume`,
    };
  }

  return {
    attempted: true,
    authenticated: false,
    pausedReason:
      res1 === "no_form"
        ? `Opened ${targetLink.href} — complete account login/signup below (Vault: ${vault.email}) then click Resume`
        : `Pre-filled ${targetLink.kind} with Vault account (${vault.email}) — complete CAPTCHA or email confirmation below then click Resume`,
  };
}

async function downloadTempImage(url: string, prefix: string): Promise<string | null> {
  const safe = isSafePublicUrl(url);
  if (!safe) return null;
  try {
    const r = await fetch(safe.toString(), {
      headers: { "User-Agent": BROWSER_UA },
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.byteLength < 100 || buf.byteLength > 5_000_000) return null;
    const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : ct.includes("svg") ? "svg" : "jpg";
    const filePath = join("/tmp/br-uploads", `${prefix}-${Date.now()}-${randomBytes(3).toString("hex")}.${ext}`);
    writeFileSync(filePath, buf);
    return filePath;
  } catch {
    return null;
  }
}

async function fillFormSemantically(
  page: Page,
  inspection: PageInspection,
  materials: MaterialsInput,
  aiConfig: AiConfigInput | undefined,
  logs: string[]
): Promise<Record<string, string>> {
  const filled: Record<string, string> = {};
  const cleanTitle = materials.title.split(/\s+[—–|\-:]\s+/)[0]?.trim() || materials.title;
  const tagline = materials.slogan || materials.subtitle || materials.title;
  const shortDesc = materials.shortDesc || materials.subtitle || materials.title;
  const longDesc = materials.longDesc || shortDesc;
  const email = materials.contactEmail || "";

  const clip = (val: string, maxLen: number) => (maxLen > 0 && val.length > maxLen ? val.slice(0, maxLen - 1).trim() : val);

  for (const f of inspection.fields) {
    if (f.value && f.value.trim().length > 0 && f.type !== "select-one") continue;
    const sig = `${f.name} ${f.id} ${f.placeholder} ${f.label} ${f.type}`.toLowerCase();
    const loc = page.locator(`[data-br-idx="${f.idx}"]`).first();

    try {
      if (f.type === "file") {
        const wantLogo = /logo|icon|avatar|thumb|brand/i.test(sig);
        const imgUrl = wantLogo
          ? materials.logoUrl || materials.ogImageUrl || materials.screenshotUrls[0]
          : materials.screenshotUrls[0] || materials.ogImageUrl || materials.logoUrl;
        if (imgUrl) {
          const tmp = await downloadTempImage(imgUrl, wantLogo ? "logo" : "shot");
          if (tmp) {
            await loc.setInputFiles(tmp, { timeout: 5000 });
            filled[f.label || f.name || "file"] = wantLogo ? "uploaded logo" : "uploaded screenshot";
            logs.push(`Uploaded ${wantLogo ? "logo" : "screenshot"} to ${f.name || "file input"}`);
          }
        }
        continue;
      }

      if (f.tag === "select" && f.options.length > 1) {
        const validOpts = f.options.filter((o) => o.value && !/select|choose|--/i.test(o.text));
        if (validOpts.length === 0) continue;

        let chosen: { value: string; text: string } | undefined;
        if (/pric|plan|model|cost/i.test(sig)) {
          chosen = validOpts.find((o) => o.text.toLowerCase().includes(materials.pricingModel.toLowerCase())) || validOpts.find((o) => /free/i.test(o.text));
        } else {
          const siteCorpus = `${materials.title} ${materials.subtitle} ${materials.features.join(" ")}`.toLowerCase();
          // Deterministic keyword overlap first
          let bestScore = 0;
          for (const opt of validOpts) {
            const words = opt.text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
            const score = words.reduce((a, w) => a + (siteCorpus.includes(w) ? 1 : 0), 0);
            if (score > bestScore) {
              bestScore = score;
              chosen = opt;
            }
          }
          // Optional BYOK AI pick when no keyword matched directly
          if (!chosen && aiConfig) {
            const aiResp = await askByokAiJson(
              aiConfig,
              'Pick the single best matching option value. Reply ONLY JSON: {"value":"..."}',
              `Product: ${materials.title} — ${shortDesc}\nSelect field: ${f.label || f.name}\nOptions: ${JSON.stringify(validOpts.slice(0, 25))}`
            );
            const m = aiResp?.match(/\{[\s\S]*\}/);
            if (m) {
              try {
                const parsed = JSON.parse(m[0]) as { value?: string };
                chosen = validOpts.find((o) => o.value === parsed.value || o.text === parsed.value);
              } catch {}
            }
          }
          if (!chosen) {
            chosen = validOpts.find((o) => /other|tool|web|productivity|design|software|utility/i.test(o.text)) || validOpts[0];
          }
        }
        if (chosen) {
          await loc.selectOption(chosen.value, { timeout: 4000 });
          filled[f.label || f.name || "select"] = chosen.text;
          logs.push(`Selected "${chosen.text}" in ${f.label || f.name || "dropdown"}`);
        }
        continue;
      }

      if (f.type === "checkbox") {
        if (/agree|terms|policy|confirm|consent/i.test(sig)) {
          await loc.check({ timeout: 3000 });
          filled[f.label || f.name || "terms"] = "checked";
        }
        continue;
      }

      if (f.type === "password") continue;

      let valueToFill = "";
      if (f.type === "url" || /\b(url|website|site|homepage|link|domain)\b/i.test(sig)) {
        valueToFill = materials.url;
      } else if (f.type === "email" || /\b(email|e-mail|mail)\b/i.test(sig)) {
        valueToFill = email;
      } else if (/\b(tagline|slogan|headline|subtitle|one[- ]?liner|pitch)\b/i.test(sig)) {
        valueToFill = clip(tagline, f.maxLength || 120);
      } else if (/\b(short|summary|brief|excerpt|intro)\b/i.test(sig)) {
        valueToFill = clip(shortDesc, f.maxLength || 260);
      } else if (f.tag === "textarea" || /\b(desc|description|about|detail|overview|body|comment|notes|features)\b/i.test(sig)) {
        valueToFill = clip(f.maxLength > 0 && f.maxLength < 300 ? shortDesc : longDesc, f.maxLength || 1400);
      } else if (/\b(name|title|product|tool|app|brand|company|project)\b/i.test(sig)) {
        valueToFill = clip(cleanTitle, f.maxLength || 80);
      } else if (/\b(tag|tags|keyword|category)\b/i.test(sig)) {
        valueToFill = clip(cleanTitle.toLowerCase().split(/\s+/).slice(0, 3).join(", "), f.maxLength || 80);
      }

      if (valueToFill) {
        await loc.fill(valueToFill, { timeout: 4000 });
        filled[f.label || f.name || f.placeholder || `field_${f.idx}`] = valueToFill.slice(0, 80);
      }
    } catch {
      // Skip non-interactable control safely
    }
  }

  return filled;
}

const ALREADY_SUBMITTED_RE =
  /already in the directory|already submitted|already exists|already listed|duplicate submission|awaiting review/i;
const NEW_RECEIPT_SUCCESS_RE =
  /thank(s| you)|successfully submitted|submission (has been )?(received|submitted)|we['’]?ve got it|under review|pending review|in (the )?queue|added to|will review|check your (email|inbox) to confirm|verify your email|submitted successfully|已收录|提交成功|感谢提交/i;
const VALIDATION_ERROR_RE =
  /the field is required|please enter a valid|please enter a value|is required|required field|invalid email|invalid url|one or more fields have an error|captcha failed|verification failed|failed to submit|something went wrong|error submitting/i;

function computeNewText(beforeText: string, afterText: string): string {
  const prev = new Set(beforeText.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter(Boolean));
  return afterText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !prev.has(l.toLowerCase()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

async function tryAutonomousSubmitOnCurrentPage(
  page: Page,
  targetRootDomain: string,
  materials: MaterialsInput,
  aiConfig: AiConfigInput | undefined,
  logs: string[],
  existingFilled: Record<string, string>
): Promise<{
  outcome: "submitted" | "needs_human" | "needs_payment";
  reason: string;
  receiptText?: string;
  finalUrl: string;
  filledFields: Record<string, string>;
  frameBase64: string;
}> {
  let insp = await inspectCurrentPage(page, targetRootDomain);

  // Fill fields first (even if CAPTCHA is present, pre-staging the form saves the user 90% of effort!)
  const newlyFilled = await fillFormSemantically(page, insp, materials, aiConfig, logs);
  const filledFields = { ...existingFilled, ...newlyFilled };
  if (Object.keys(newlyFilled).length > 0) {
    logs.push(`Filled ${Object.keys(newlyFilled).length} fields automatically`);
  }

  // Re-inspect after filling
  insp = await inspectCurrentPage(page, targetRootDomain);

  if (insp.hasPaidOnlyWall) {
    const frameBase64 = await captureJpegFrame(page);
    return {
      outcome: "needs_payment",
      reason: `Paid-only wall detected (${insp.detectedPrices.join(", ") || "checkout required"}) — review before paying`,
      finalUrl: insp.url,
      filledFields,
      frameBase64,
    };
  }

  if (insp.requiresLogin) {
    const frameBase64 = await captureJpegFrame(page);
    return {
      outcome: "needs_human",
      reason: "Login required — sign in once in the live browser below (cookies stay saved on persistent volume)",
      finalUrl: insp.url,
      filledFields,
      frameBase64,
    };
  }

  if (insp.hasCaptcha) {
    const frameBase64 = await captureJpegFrame(page);
    return {
      outcome: "needs_human",
      reason: `${insp.captchaVendor || "Human verification"} detected — form pre-filled (${Object.keys(filledFields).length} fields), complete verification below then click Resume`,
      finalUrl: insp.url,
      filledFields,
      frameBase64,
    };
  }

  if (insp.formFieldCount < 1 || insp.submitButtons.length === 0) {
    const frameBase64 = await captureJpegFrame(page);
    return {
      outcome: "needs_human",
      reason:
        insp.formFieldCount < 1
          ? "No public submission form found on this page — navigate to the submit page in the live browser below and click Auto-fill"
          : "Form filled, but no clear Submit button detected — click Submit in the live browser below",
      finalUrl: insp.url,
      filledFields,
      frameBase64,
    };
  }

  // Check if any required visible field is still empty (e.g. site requires contact email or custom field)
  const missingReq = insp.fields.filter(
    (f) => f.required && f.type !== "checkbox" && f.type !== "file" && (!f.value || !f.value.trim())
  );
  if (missingReq.length > 0) {
    const frameBase64 = await captureJpegFrame(page);
    const names = missingReq.map((m) => m.label || m.placeholder || m.name || m.type).slice(0, 3).join(", ");
    return {
      outcome: "needs_human",
      reason: `Filled ${Object.keys(filledFields).length} fields; missing required field(s): ${names}. Complete below and click Resume.`,
      finalUrl: insp.url,
      filledFields,
      frameBase64,
    };
  }

  // REAL AUTONOMOUS CLICK SUBMIT + DUAL-SIGNAL RECEIPT JUDGE!
  const beforeUrl = page.url();
  const beforeText = insp.visibleText;
  const postStatuses: Array<{ url: string; status: number }> = [];
  const onResp = (res: { request: () => { method: () => string }; url: () => string; status: () => number }) => {
    if (res.request().method() === "POST") {
      postStatuses.push({ url: res.url(), status: res.status() });
    }
  };
  page.on("response", onResp);

  const btn = insp.submitButtons[insp.submitButtons.length - 1];
  logs.push(`Clicking submit button "${btn.text}"`);
  try {
    await page.locator(`[data-br-btn="${btn.idx}"]`).first().click({ timeout: 6000 });
    await page.waitForTimeout(3200);
  } catch (err) {
    page.off("response", onResp);
    const frameBase64 = await captureJpegFrame(page);
    return {
      outcome: "needs_human",
      reason: `Could not click submit button (${err instanceof Error ? err.message : "blocked"}) — complete in live browser`,
      finalUrl: page.url(),
      filledFields,
      frameBase64,
    };
  }
  page.off("response", onResp);

  const afterInsp = await inspectCurrentPage(page, targetRootDomain);
  const newText = computeNewText(beforeText, afterInsp.visibleText);
  const frameBase64 = await captureJpegFrame(page);

  if (ALREADY_SUBMITTED_RE.test(newText)) {
    logs.push(`Already submitted: ${newText.slice(0, 120)}`);
    return {
      outcome: "submitted",
      reason: "Already listed or pending review",
      receiptText: newText.slice(0, 220),
      finalUrl: afterInsp.url,
      filledFields,
      frameBase64,
    };
  }

  if (afterInsp.hasCaptcha) {
    return {
      outcome: "needs_human",
      reason: `${afterInsp.captchaVendor || "Human verification"} appeared on submit — pass it below then click Resume`,
      finalUrl: afterInsp.url,
      filledFields,
      frameBase64,
    };
  }

  const hasValidationErr = VALIDATION_ERROR_RE.test(newText);
  const hasSuccessText = NEW_RECEIPT_SUCCESS_RE.test(newText);
  const urlChangedCleanly =
    afterInsp.url !== beforeUrl && !/login|signin|error|fail|checkout|stripe/i.test(afterInsp.url);
  const okPost = postStatuses.some((p) => p.status >= 200 && p.status < 400);

  if (!hasValidationErr && (hasSuccessText || (urlChangedCleanly && okPost))) {
    const receiptText = (newText || `Confirmed navigation to ${afterInsp.url}`).slice(0, 220);
    logs.push(`Receipt confirmed: ${receiptText.slice(0, 100)}`);
    return {
      outcome: "submitted",
      reason: "Autonomously submitted & receipt verified",
      receiptText,
      finalUrl: afterInsp.url,
      filledFields,
      frameBase64,
    };
  }

  return {
    outcome: "needs_human",
    reason: hasValidationErr
      ? `Form validation error: ${newText.slice(0, 150)}`
      : `Clicked "${btn.text}" but no clear confirmation receipt appeared yet — check live browser below`,
    finalUrl: afterInsp.url,
    filledFields,
    frameBase64,
  };
}

/* ==================== HTTP API SERVER ==================== */

const app = new Hono();

// Auth middleware (except /health)
app.use("/api/*", async (c, next) => {
  if (RUNNER_SECRET) {
    const auth = c.req.header("authorization") || "";
    if (auth !== `Bearer ${RUNNER_SECRET}`) {
      return c.json({ error: "Unauthorized browser runner request" }, 401);
    }
  }
  await next();
});

app.get("/health", async (c) => {
  return c.json({
    ok: true,
    service: "boringrank-browser-runner",
    playwright: "chromium",
    activeLiveTabs: liveTabs.size,
    persistentContexts: siteContexts.size,
    dataDir: DATA_DIR,
  });
});

/** Real Playwright Chromium 1200x737 desktop screenshot endpoint */
app.post("/api/browser/screenshot", async (c) => {
  const body = z
    .object({
      url: z.string().url(),
      width: z.number().int().min(320).max(1920).default(1200),
      height: z.number().int().min(320).max(1400).default(737),
    })
    .parse(await c.req.json());

  if (!isSafePublicUrl(body.url)) return c.json({ error: "Invalid public URL" }, 400);
  const ctx = await getOrCreateSiteContext("_screenshots");
  const page = await ctx.newPage();
  try {
    await page.setViewportSize({ width: body.width, height: body.height });
    await page.goto(body.url, { waitUntil: "domcontentloaded", timeout: 18000 });
    await page.waitForTimeout(1200);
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

async function navigateWithFallback(
  page: Page,
  startUrl: string,
  targetDomain: string,
  logs: string[]
): Promise<{ ok: boolean; httpStatus: number; finalUrl: string; errorMsg?: string }> {
  const candidates: string[] = [startUrl];
  const cleanDom = targetDomain.toLowerCase().replace(/^www\./, "");
  const altWww = `https://www.${cleanDom}/`;
  const altApex = `https://${cleanDom}/`;
  if (!candidates.includes(altWww)) candidates.push(altWww);
  if (!candidates.includes(altApex)) candidates.push(altApex);

  let lastErr = "Navigation failed";
  let lastStatus = 0;

  for (const url of candidates) {
    logs.push(`Navigating to ${url}`);
    try {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
      await page.waitForTimeout(1400);
      const curUrl = page.url();
      const status = resp?.status() ?? 0;
      lastStatus = status;
      if (!curUrl || curUrl.startsWith("chrome-error://") || curUrl === "about:blank") {
        lastErr = `Chromium error page (${curUrl || "blank"})`;
        logs.push(`Loaded error page on ${url}, trying fallback…`);
        continue;
      }
      logs.push(`Loaded ${curUrl} (HTTP ${status || "OK"})`);
      return { ok: true, httpStatus: status, finalUrl: curUrl };
    } catch (err) {
      lastErr = err instanceof Error ? err.message.split("\n")[0] : String(err);
      logs.push(`Navigation error on ${url}: ${lastErr}`);
    }
  }
  return { ok: false, httpStatus: lastStatus, finalUrl: page.url(), errorMsg: lastErr };
}

/** Real Chromium rendered site audit endpoint (for Competitors & deep site inspection) */
app.post("/api/browser/audit-site", async (c) => {
  const body = z
    .object({
      domain: z.string().min(3),
    })
    .parse(await c.req.json());

  const cleanDom = body.domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0];

  const startUrl = `https://${cleanDom}/`;
  if (!isSafePublicUrl(startUrl)) return c.json({ error: "Invalid domain" }, 400);

  const ctx = await getOrCreateSiteContext("_audits");
  const page = await ctx.newPage();
  const logs: string[] = [];

  try {
    const nav = await navigateWithFallback(page, startUrl, cleanDom, logs);
    if (!nav.ok) {
      return c.json({
        ok: false,
        domain: cleanDom,
        httpStatus: nav.httpStatus,
        error: nav.errorMsg || "Could not load site in Chromium",
        logs,
      });
    }

    await page.waitForTimeout(900);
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

      const seenInternal = new Map<string, string>();
      const socialLinks: Array<{ platform: string; url: string }> = [];
      const seenSocial = new Set<string>();
      const platforms: Array<[string, RegExp]> = [
        ["Product Hunt", /producthunt\.com/i],
        ["G2", /(?:^|\.)g2\.com/i],
        ["Capterra", /capterra\.com/i],
        ["Trustpilot", /trustpilot\.com/i],
        ["GitHub", /github\.com/i],
        ["X / Twitter", /(?:twitter\.com|x\.com)/i],
        ["LinkedIn", /linkedin\.com/i],
        ["YouTube", /youtube\.com/i],
        ["Reddit", /reddit\.com/i],
        ["Indie Hackers", /indiehackers\.com/i],
        ["Crunchbase", /crunchbase\.com/i],
        ["AlternativeTo", /alternativeto\.net/i],
        ["SaaSHub", /saashub\.com/i],
      ];

      for (const a of Array.from(document.querySelectorAll("a[href]"))) {
        const rawHref = (a as HTMLAnchorElement).href || "";
        if (!rawHref.startsWith("http")) continue;
        try {
          const u = new URL(rawHref);
          const host = u.hostname.toLowerCase().replace(/^www\./, "");
          if (host === rootDom || host.endsWith(`.${rootDom}`)) {
            const path = u.pathname.replace(/\/+$/, "") || "/";
            if (path !== "/" && !seenInternal.has(path) && !/\.(png|jpg|jpeg|svg|ico|pdf|css|js)$/i.test(path)) {
              const label = ((a.textContent || "").replace(/\s+/g, " ").trim() || path).slice(0, 60);
              seenInternal.set(path, label);
            }
          } else {
            for (const [plat, re] of platforms) {
              if (re.test(host) && !seenSocial.has(rawHref)) {
                seenSocial.add(rawHref);
                socialLinks.push({ platform: plat, url: rawHref });
                break;
              }
            }
          }
        } catch {}
      }

      const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const wordCount = bodyText ? bodyText.split(/\s+/).length : 0;
      const html = document.documentElement.outerHTML.slice(0, 50000).toLowerCase();
      const techSignals: string[] = [];
      if (html.includes("__next") || html.includes("/_next/")) techSignals.push("Next.js");
      if (html.includes("wp-content")) techSignals.push("WordPress");
      if (html.includes("webflow")) techSignals.push("Webflow");
      if (html.includes("shopify")) techSignals.push("Shopify");
      if (html.includes("framer")) techSignals.push("Framer");
      if (html.includes("stripe.com")) techSignals.push("Stripe");

      return {
        title,
        metaDescription: metaDesc,
        h1s,
        wordCount,
        internalLinkCount: seenInternal.size,
        topPages: Array.from(seenInternal.entries())
          .slice(0, 8)
          .map(([path, label]) => ({ path, label })),
        socialAndDirectoryLinks: socialLinks.slice(0, 12),
        techSignals,
      };
    }, cleanDom);

    // Count real sitemap URLs (fast direct fetch from Railway)
    let sitemapUrlCount = 0;
    try {
      const origin = new URL(nav.finalUrl).origin;
      const smRes = await fetch(`${origin}/sitemap.xml`, {
        headers: { "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(6000),
      });
      if (smRes.ok) {
        const xml = await smRes.text();
        const locs = xml.match(/<loc>/gi);
        sitemapUrlCount = locs ? locs.length : 0;
      }
    } catch {}

    return c.json({
      ok: true,
      domain: cleanDom,
      finalUrl: nav.finalUrl,
      httpStatus: nav.httpStatus,
      sitemapUrlCount,
      ...extracted,
    });
  } catch (err) {
    return c.json(
      {
        ok: false,
        domain: cleanDom,
        error: err instanceof Error ? err.message : "Audit failed",
      },
      500
    );
  } finally {
    await page.close().catch(() => {});
  }
});

/** Autonomous Playwright Chromium Submission with live-tab handoff on CAPTCHA / Login / Paywall */
app.post("/api/browser/run-submit", async (c) => {
  const body = RunSubmitSchema.parse(await c.req.json());
  const targetRoot = getRootDomain(body.targetDomain);
  const startUrl = body.submitUrl && isSafePublicUrl(body.submitUrl)
    ? body.submitUrl
    : `https://${body.targetDomain}/`;

  await enforceMaxTabs();
  const ctx = await getOrCreateSiteContext(body.siteId);
  const page = await ctx.newPage();
  const logs: string[] = [`Launched persistent Chromium context for ${body.siteDomain}`];

  try {
    const nav = await navigateWithFallback(page, startUrl, body.targetDomain, logs);
    if (!nav.ok) {
      await page.close().catch(() => {});
      return c.json({
        ok: true,
        status: "error",
        reason: `Could not open ${body.targetDomain} in cloud Chromium (${nav.errorMsg || "connection reset / WAF block"}). Open externally or skip this domain.`,
        finalUrl: startUrl,
        filledFields: {},
        logs,
      });
    }

    let insp = await waitOutTransientChallenge(page, targetRoot, logs);

    // If not already on a form page (and not blocked by CAPTCHA/login), locate SAME-DOMAIN submit page!
    if (insp.formFieldCount < 2 && !insp.hasCaptcha && !insp.requiresLogin) {
      if (insp.sameDomainSubmitLinks.length > 0) {
        const best = insp.sameDomainSubmitLinks[0];
        logs.push(`Found same-domain submit link "${best.text || best.href}" → ${best.href}`);
        const subResp = await page.goto(best.href, { waitUntil: "domcontentloaded", timeout: 18000 }).catch(() => null);
        await page.waitForTimeout(1100);
        if (subResp && !page.url().startsWith("chrome-error://")) {
          insp = await waitOutTransientChallenge(page, targetRoot, logs);
        } else {
          await page.goto(nav.finalUrl, { waitUntil: "domcontentloaded", timeout: 12000 }).catch(() => {});
        }
      } else {
        // Try standard /submit on same origin
        try {
          const origin = new URL(page.url()).origin;
          const cand = `${origin}/submit`;
          const res = await page.goto(cand, { waitUntil: "domcontentloaded", timeout: 12000 }).catch(() => null);
          if (res && res.status() < 400 && !page.url().startsWith("chrome-error://")) {
            await page.waitForTimeout(1000);
            const subInsp = await waitOutTransientChallenge(page, targetRoot, logs);
            if (subInsp.formFieldCount >= 1 || subInsp.hasCaptcha || subInsp.requiresLogin) {
              logs.push(`Located form at ${cand}`);
              insp = subInsp;
            } else {
              await page.goto(nav.finalUrl, { waitUntil: "domcontentloaded", timeout: 12000 }).catch(() => {});
              await page.waitForTimeout(600);
            }
          } else {
            await page.goto(nav.finalUrl, { waitUntil: "domcontentloaded", timeout: 12000 }).catch(() => {});
            await page.waitForTimeout(600);
          }
        } catch {}
      }
    }

    // If site requires login/signup (e.g. alternative.me "Step 1: Create an Account") AND user authorized a Vault account, auto-register/login!
    if ((insp.requiresLogin || (insp.formFieldCount < 1 && insp.sameDomainAuthLinks.length > 0)) && body.vaultAccount) {
      const authOutcome = await tryAutoAuthWithVault(page, targetRoot, body.vaultAccount, body.materials, logs);
      if (authOutcome.authenticated) {
        logs.push("Vault signup/login succeeded — returning to locate submit form");
        await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 16000 }).catch(() => {});
        await page.waitForTimeout(1000);
        insp = await waitOutTransientChallenge(page, targetRoot, logs);
        if (insp.formFieldCount < 1 && insp.sameDomainSubmitLinks.length > 0) {
          await page.goto(insp.sameDomainSubmitLinks[0].href, { waitUntil: "domcontentloaded", timeout: 16000 }).catch(() => {});
          await page.waitForTimeout(1000);
        }
      } else if (authOutcome.pausedReason) {
        const frameBase64 = await captureJpegFrame(page);
        const tabId = makeTabId();
        liveTabs.set(tabId, {
          tabId,
          siteId: body.siteId,
          siteDomain: body.siteDomain,
          targetDomain: body.targetDomain,
          page,
          materials: body.materials,
          aiConfig: body.aiConfig,
          vaultAccount: body.vaultAccount,
          filledFields: {},
          logs,
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
        });
        return c.json({
          ok: true,
          status: "needs_human",
          tabId,
          reason: authOutcome.pausedReason,
          finalUrl: page.url(),
          filledFields: {},
          frameBase64,
          viewportWidth: VIEWPORT_W,
          viewportHeight: VIEWPORT_H,
          logs,
        });
      }
    }

    const result = await tryAutonomousSubmitOnCurrentPage(
      page,
      targetRoot,
      body.materials,
      body.aiConfig,
      logs,
      {}
    );

    if (result.outcome === "submitted") {
      await page.close().catch(() => {});
      return c.json({
        ok: true,
        status: "submitted",
        reason: result.reason,
        receiptText: result.receiptText,
        finalUrl: result.finalUrl,
        filledFields: result.filledFields,
        frameBase64: result.frameBase64,
        logs,
      });
    }

    // Keep REAL live Chromium tab open so user can interact directly in BoringRank UI!
    const tabId = makeTabId();
    liveTabs.set(tabId, {
      tabId,
      siteId: body.siteId,
      siteDomain: body.siteDomain,
      targetDomain: body.targetDomain,
      page,
      materials: body.materials,
      aiConfig: body.aiConfig,
      vaultAccount: body.vaultAccount,
      filledFields: result.filledFields,
      logs,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    });

    return c.json({
      ok: true,
      status: result.outcome,
      tabId,
      reason: result.reason,
      finalUrl: result.finalUrl,
      filledFields: result.filledFields,
      frameBase64: result.frameBase64,
      viewportWidth: VIEWPORT_W,
      viewportHeight: VIEWPORT_H,
      logs,
    });
  } catch (err) {
    await page.close().catch(() => {});
    return c.json(
      {
        ok: false,
        status: "error",
        reason: err instanceof Error ? err.message : "Browser run failed",
        logs,
      },
      500
    );
  }
});

/** Live JPEG frame polling for interactive hosted browser takeover */
app.get("/api/browser/tabs/:tabId/frame", async (c) => {
  const tab = liveTabs.get(c.req.param("tabId"));
  if (!tab) return c.json({ error: "Live browser session expired or closed" }, 404);
  tab.lastActivityAt = Date.now();
  try {
    const [frameBase64, title, quickStatus] = await Promise.all([
      captureJpegFrame(tab.page, 52),
      tab.page.title().catch(() => ""),
      tab.page
        .evaluate(() => {
          const txt = (document.body?.innerText || "").slice(0, 4000);
          const hasChallenge =
            Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, iframe[src*="recaptcha"], iframe[src*="hcaptcha"]')) ||
            /just a moment\.\.\.|verify you are human|performing security verification/i.test(txt);
          return { hasChallenge };
        })
        .catch(() => ({ hasChallenge: false })),
    ]);
    return c.json({
      ok: true,
      tabId: tab.tabId,
      url: tab.page.url(),
      title,
      hasChallenge: quickStatus.hasChallenge,
      viewportWidth: VIEWPORT_W,
      viewportHeight: VIEWPORT_H,
      frameBase64,
      filledFields: tab.filledFields,
      logs: tab.logs.slice(-15),
    });
  } catch (err) {
    await closeTab(tab.tabId);
    return c.json({ error: err instanceof Error ? err.message : "Tab closed" }, 410);
  }
});

/** Forward real user mouse clicks, scroll, typing, keys, and URL navigation directly into Railway Chromium */
app.post("/api/browser/tabs/:tabId/interact", async (c) => {
  const tab = liveTabs.get(c.req.param("tabId"));
  if (!tab) return c.json({ error: "Live browser session expired or closed" }, 404);
  const body = InteractSchema.parse(await c.req.json());
  tab.lastActivityAt = Date.now();

  try {
    if (body.type === "click" && body.x != null && body.y != null) {
      await tab.page.mouse.click(body.x, body.y);
      await tab.page.waitForTimeout(160);
    } else if (body.type === "dblclick" && body.x != null && body.y != null) {
      await tab.page.mouse.dblclick(body.x, body.y);
      await tab.page.waitForTimeout(160);
    } else if (body.type === "wheel") {
      await tab.page.mouse.wheel(0, body.deltaY ?? 360);
      await tab.page.waitForTimeout(70);
    } else if (body.type === "type" && body.text) {
      await tab.page.keyboard.type(body.text, { delay: 10 });
      await tab.page.waitForTimeout(80);
    } else if (body.type === "key" && body.key) {
      await tab.page.keyboard.press(body.key);
      await tab.page.waitForTimeout(130);
    } else if (body.type === "goto" && body.url && isSafePublicUrl(body.url)) {
      await tab.page.goto(body.url, { waitUntil: "domcontentloaded", timeout: 16000 }).catch(() => {});
      await tab.page.waitForTimeout(450);
    } else if (body.type === "back") {
      await tab.page.goBack({ timeout: 8000 }).catch(() => {});
      await tab.page.waitForTimeout(250);
    } else if (body.type === "reload") {
      await tab.page.reload({ waitUntil: "domcontentloaded", timeout: 14000 }).catch(() => {});
      await tab.page.waitForTimeout(450);
    }

    const frameBase64 = await captureJpegFrame(tab.page, 52);
    const title = await tab.page.title().catch(() => "");
    return c.json({
      ok: true,
      tabId: tab.tabId,
      url: tab.page.url(),
      title,
      viewportWidth: VIEWPORT_W,
      viewportHeight: VIEWPORT_H,
      frameBase64,
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "Interaction failed" }, 500);
  }
});

/** Re-run semantic auto-fill on the current live page (e.g. right after user signs in or opens the submit form) */
app.post("/api/browser/tabs/:tabId/autofill", async (c) => {
  const tab = liveTabs.get(c.req.param("tabId"));
  if (!tab) return c.json({ error: "Live browser session expired or closed" }, 404);
  tab.lastActivityAt = Date.now();
  const root = getRootDomain(tab.targetDomain);
  const insp = await inspectCurrentPage(tab.page, root);
  let newlyFilled: Record<string, string> = {};
  if (insp.fields.some((f) => f.type === "password") && tab.vaultAccount?.email && tab.vaultAccount?.password) {
    // Auto-fill login/signup credentials on auth pages!
    for (const f of insp.fields) {
      const meta = `${f.name} ${f.id} ${f.placeholder} ${f.label}`.toLowerCase();
      const loc = tab.page.locator(`[data-br-idx="${f.idx}"]`).first();
      try {
        if (f.type === "password") {
          await loc.fill(tab.vaultAccount.password, { timeout: 2500 });
          newlyFilled[f.label || f.name || "password"] = "••••••";
        } else if (f.type === "email" || /e-?mail/i.test(meta)) {
          await loc.fill(tab.vaultAccount.email, { timeout: 2500 });
          newlyFilled[f.label || f.name || "email"] = tab.vaultAccount.email;
        }
      } catch {}
    }
  } else {
    newlyFilled = await fillFormSemantically(tab.page, insp, tab.materials, tab.aiConfig, tab.logs);
  }
  tab.filledFields = { ...tab.filledFields, ...newlyFilled };
  const frameBase64 = await captureJpegFrame(tab.page, 52);
  return c.json({
    ok: true,
    filledCount: Object.keys(newlyFilled).length,
    filledFields: tab.filledFields,
    url: tab.page.url(),
    frameBase64,
    logs: tab.logs.slice(-15),
  });
});

/** Resume autonomous submission in-place after user passes CAPTCHA or logs in */
app.post("/api/browser/tabs/:tabId/resume", async (c) => {
  const tab = liveTabs.get(c.req.param("tabId"));
  if (!tab) return c.json({ error: "Live browser session expired or closed" }, 404);
  tab.lastActivityAt = Date.now();
  tab.logs.push("User resumed autonomous submission in-place");
  const root = getRootDomain(tab.targetDomain);

  // If user just solved CAPTCHA on an auth page and Vault account exists, finish auth first!
  const preInsp = await waitOutTransientChallenge(tab.page, root, tab.logs);
  if ((preInsp.requiresLogin || preInsp.fields.some((f) => f.type === "password")) && tab.vaultAccount) {
    const authRes = await tryAutoAuthWithVault(tab.page, root, tab.vaultAccount, tab.materials, tab.logs);
    if (authRes.authenticated) {
      const afterAuth = await inspectCurrentPage(tab.page, root);
      if (afterAuth.formFieldCount < 1 && afterAuth.sameDomainSubmitLinks.length > 0) {
        await tab.page.goto(afterAuth.sameDomainSubmitLinks[0].href, { waitUntil: "domcontentloaded", timeout: 15000 }).catch(() => {});
        await tab.page.waitForTimeout(900);
      }
    }
  }

  const result = await tryAutonomousSubmitOnCurrentPage(
    tab.page,
    root,
    tab.materials,
    tab.aiConfig,
    tab.logs,
    tab.filledFields
  );
  tab.filledFields = result.filledFields;

  if (result.outcome === "submitted") {
    await closeTab(tab.tabId);
    return c.json({
      ok: true,
      status: "submitted",
      reason: result.reason,
      receiptText: result.receiptText,
      finalUrl: result.finalUrl,
      filledFields: result.filledFields,
      frameBase64: result.frameBase64,
      logs: tab.logs.slice(-20),
    });
  }

  return c.json({
    ok: true,
    status: result.outcome,
    tabId: tab.tabId,
    reason: result.reason,
    finalUrl: result.finalUrl,
    filledFields: result.filledFields,
    frameBase64: result.frameBase64,
    logs: tab.logs.slice(-20),
  });
});

app.post("/api/browser/tabs/:tabId/close", async (c) => {
  await closeTab(c.req.param("tabId"));
  return c.json({ ok: true });
});

serve({ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" }, (info) => {
  console.log(`[boringrank-browser-runner] listening on http://0.0.0.0:${info.port}`);
});
