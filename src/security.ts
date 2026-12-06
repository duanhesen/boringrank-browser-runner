import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { BrowserWsTokenPayload } from "./types.js";

function fromBase64Url(str: string): Buffer {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Enforce BROWSER_RUNNER_SECRET in production.
 * Only local dev/test with DEV_ALLOW_EPHEMERAL_KEY=1 or NODE_ENV=test may use an ephemeral key.
 */
export function resolveRunnerSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = (env.BROWSER_RUNNER_SECRET || "").trim();
  if (secret.length >= 16) return secret;
  if (env.DEV_ALLOW_EPHEMERAL_KEY === "1" || env.NODE_ENV === "test") {
    return "dev-only-browser-runner-secret-0000";
  }
  throw new Error(
    "BROWSER_RUNNER_SECRET is required and must be at least 16 characters in production."
  );
}

export function verifyBearerSecret(authHeader: string | undefined, expectedSecret: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedSecret, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Sign a short-lived WS token using the exact HMAC-SHA256 base64url scheme shared with Cloudflare Worker */
export function signBrowserWsToken(payload: BrowserWsTokenPayload, secret: string): string {
  const body = toBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = createHmac("sha256", secret).update(body).digest();
  return `${body}.${toBase64Url(sig)}`;
}

/** Verify a short-lived WS token issued by Worker `issueBrowserWsToken` */
export function verifyBrowserWsToken(token: string | null | undefined, secret: string): BrowserWsTokenPayload | null {
  if (!token || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sigStr] = parts;
  try {
    const expected = createHmac("sha256", secret).update(body).digest();
    const provided = fromBase64Url(sigStr);
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return null;
    }
    const parsed = JSON.parse(fromBase64Url(body).toString("utf8")) as Record<string, unknown>;
    const exp = Number(parsed.exp || 0);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    if (
      typeof parsed.runId !== "string" ||
      typeof parsed.tabId !== "string" ||
      typeof parsed.workspaceId !== "string" ||
      typeof parsed.siteId !== "string"
    ) {
      return null;
    }
    return {
      runId: parsed.runId,
      tabId: parsed.tabId,
      workspaceId: parsed.workspaceId,
      siteId: parsed.siteId,
      exp,
    };
  } catch {
    return null;
  }
}

/** Compute X-BoringRank-Signature header (`sha256=<hex>`) matching Worker `verifyRunnerWebhookSignature` */
export function signWebhookBody(rawBody: string, secret: string): string {
  const hex = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${hex}`;
}

export function verifyWebhookSignature(rawBody: string, headerVal: string | undefined, secret: string): boolean {
  if (!headerVal) return false;
  const clean = headerVal.replace(/^sha256=/i, "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return false;
  const expectedHex = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return timingSafeEqual(Buffer.from(expectedHex, "utf8"), Buffer.from(clean, "utf8"));
}

/** SSRF protection for external target URLs (optionally allows localhost in test/dev when explicitly enabled) */
export function isSafePublicUrl(raw: string, opts?: { allowLocalhost?: boolean }): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const h = u.hostname.toLowerCase();
    if (opts?.allowLocalhost && (h === "localhost" || h === "127.0.0.1" || h === "::1")) {
      return u;
    }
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

export function getRootDomain(hostOrUrl: string): string {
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

/** Generate a strong unique per-domain password (never reused across unrelated directories) */
export function generateStrongPassword(length = 18): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*_-";
  const all = upper + lower + digits + symbols;
  const bytes = randomBytes(length);
  const chars = [
    upper[bytes[0] % upper.length],
    lower[bytes[1] % lower.length],
    digits[bytes[2] % digits.length],
    symbols[bytes[3] % symbols.length],
  ];
  for (let i = 4; i < length; i++) {
    chars.push(all[bytes[i] % all.length]);
  }
  return chars.join("");
}

/** Derive a deterministic per-domain email alias (if using + addressing) or keep base email cleanly */
export function buildDomainScopedEmail(baseEmail: string, targetDomain: string, usePlusAlias = false): string {
  const trimmed = baseEmail.trim().toLowerCase();
  if (!usePlusAlias || !trimmed.includes("@")) return trimmed;
  const [local, host] = trimmed.split("@");
  if (!local || !host || local.includes("+")) return trimmed;
  const slug = getRootDomain(targetDomain).replace(/[^a-z0-9]/gi, "").slice(0, 14);
  if (!slug) return trimmed;
  return `${local}+${slug}@${host}`;
}
