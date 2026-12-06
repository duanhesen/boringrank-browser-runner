import { completeMultimodalJson } from "./neon-client.js";
import type { AiConfigInput } from "./types.js";

export type HonestReceiptVerdict =
  | "confirmed_submitted"
  | "pending_email"
  | "already_submitted"
  | "wizard_next_step"
  | "validation_error"
  | "paid_required"
  | "uncertain_needs_human";

export interface NetworkRequestRecord {
  url: string;
  method: string;
  status: number;
}

export interface ReceiptJudgeInput {
  targetDomain: string;
  beforeUrl: string;
  afterUrl: string;
  beforeText: string;
  afterText: string;
  sentOkText: string;
  visibleErrors: string[];
  invalidFormFieldCount: number;
  remainingRequiredEmptyCount: number;
  remainingEmptyFormFieldCount?: number;
  hasVisibleSubmitButton?: boolean;
  beforeSubmitButtonLabel?: string;
  networkRequests: NetworkRequestRecord[];
  beforeScreenshotBase64?: string | null;
  afterScreenshotBase64?: string | null;
  aiConfig?: AiConfigInput;
}

export interface ReceiptJudgeResult {
  verdict: HonestReceiptVerdict;
  confidence: number;
  receiptText: string;
  usedVisionJudge: boolean;
  modelUsed?: string;
  filteredSubmitPosts: NetworkRequestRecord[];
}

/**
 * Analytics / telemetry / tracking / beacon endpoints that MUST NEVER be mistaken
 * for a genuine directory form submission POST!
 */
const ANALYTICS_TELEMETRY_RE =
  /google-analytics\.com|googletagmanager\.com|analytics\.google\.com|\/g\/collect|\/j\/collect|doubleclick\.net|facebook\.com\/tr|connect\.facebook\.net|clarity\.ms|posthog\.com|\/e\/\?|\/capture|api\.segment\.io|segment\.com|plausible\.io\/api\/event|sentry\.io\/api|ingest\.sentry\.io|cloudflareinsights\.com|\/cdn-cgi\/rum|\/cdn-cgi\/beacon|hotjar\.com|mixpanel\.com|amplitude\.com|intercom\.io|crisp\.chat|hs-analytics\.net|hubspot\.com\/__ptq|datadoghq\.com|logrocket|fullstory\.com|umami\.is|vercel-insights|vitals\.vercel|\/_vercel\/insights|bing\.com\/action|px\.ads\.linkedin\.com|analytics\.tiktok\.com|t\.co\/i\/adsct|stats\.wp\.com|mc\.yandex\.ru|matomo|piwik|beacon/i;

const PENDING_EMAIL_RE =
  /verify your email|confirm your email|check your (email|inbox)|verification (email|link|code) (has been )?sent|sent (you )?(a |an )?(confirmation|verification|activation) (email|link)|please confirm your (email|address)|click the link in your email|activate your (account|submission|listing)|email verification required|验证您的邮箱|查收验证邮件|请先验证邮箱/i;

const ALREADY_SUBMITTED_RE =
  /already in the directory|already submitted|already exists|already listed|duplicate submission|product already|tool already|website already|domain already|awaiting review/i;

const PAID_REQUIRED_RE =
  /checkout\.stripe\.com|buy\.stripe\.com|lemonsqueezy\.com|paddle\.com|complete payment|credit card number|enter payment details|pay \$?\d+ to submit|payment required to publish/i;

const VALIDATION_ERROR_RE =
  /the field is required|please enter a valid|please enter a value|is required|required field|invalid email|invalid url|one or more fields have an error|captcha failed|verification failed|failed to submit|something went wrong|error submitting|too short|too long|must be a valid/i;

const CONFIRMED_SUBMIT_RE =
  /thank(s| you)[\s!.,]*(for submitting|for your submission|we['’]?ve received)?|merci[\s!.,]*(your submission|pour)?|successfully submitted|submission (has been )?(received|submitted|recorded)|we['’]?ve got it|under review|pending (editorial )?review|in (the )?(review )?queue|added to (the )?(directory|queue|list)|will review (your|it)|submitted successfully|your (tool|product|startup|site|listing) has been (submitted|added|received)|已收录|提交成功|感谢提交/i;

const WIZARD_STEP_TEXT_RE =
  /\b(step\s*[2-9]|optional\s+fields?|additional\s+details|discovery\s+details|almost\s+done|final\s+step|last\s+step|review\s+(your\s+)?(submission|listing|details|profile)|add\s+(tags|categories|images|media|details|links|discovery))\b/i;

export function filterRealSubmissionPosts(requests: NetworkRequestRecord[]): NetworkRequestRecord[] {
  return requests.filter((r) => {
    const m = r.method.toUpperCase();
    if (m !== "POST" && m !== "PUT" && m !== "PATCH") return false;
    if (ANALYTICS_TELEMETRY_RE.test(r.url)) return false;
    return true;
  });
}

export function computeNewlyAppearedText(beforeText: string, afterText: string): string {
  const prevLines = new Set(
    beforeText
      .split(/\r?\n/)
      .map((l) => l.trim().toLowerCase())
      .filter(Boolean)
  );
  return afterText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !prevLines.has(l.toLowerCase()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Honest Dual-Signal Multimodal Receipt Judge (Gemini 4 Neon `LOW` thinking + deterministic guardrails):
 * - NEVER misreports `pending_email` as `confirmed_submitted`!
 * - NEVER counts analytics/telemetry/beacon POSTs as real submissions!
 * - NEVER fakes success on footer clicks, static text, or validation errors!
 */
export async function judgeSubmissionReceipt(input: ReceiptJudgeInput): Promise<ReceiptJudgeResult> {
  const newlyAppearedText = computeNewlyAppearedText(input.beforeText, input.afterText);
  const errorBlob = input.visibleErrors.join(" | ");
  const combinedNew = `${input.sentOkText} ${newlyAppearedText} ${errorBlob}`.trim();
  const filteredSubmitPosts = filterRealSubmissionPosts(input.networkRequests);
  const hasRealOkPost = filteredSubmitPosts.some((r) => r.status >= 200 && r.status < 400);

  // 1. HARD RULE: Paid checkout redirect / payment wall
  if (
    PAID_REQUIRED_RE.test(input.afterUrl) ||
    (PAID_REQUIRED_RE.test(newlyAppearedText) && !/\bfree\b|\$0\b/i.test(newlyAppearedText))
  ) {
    return {
      verdict: "paid_required",
      confidence: 0.96,
      receiptText: `Payment / checkout required (${input.afterUrl}): ${newlyAppearedText.slice(0, 140)}`,
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  // 2. HARD RULE: Email verification gate MUST be `pending_email` (NEVER `confirmed_submitted`!)
  if (PENDING_EMAIL_RE.test(newlyAppearedText) || PENDING_EMAIL_RE.test(input.sentOkText)) {
    return {
      verdict: "pending_email",
      confidence: 0.97,
      receiptText: (newlyAppearedText || input.sentOkText || "Verification email sent — check inbox to confirm").slice(0, 220),
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  // 3. Deterministic duplicate / already-submitted detection
  if (ALREADY_SUBMITTED_RE.test(combinedNew)) {
    return {
      verdict: "already_submitted",
      confidence: 0.96,
      receiptText: (errorBlob || newlyAppearedText || "Directory indicates this site is already submitted/listed").slice(0, 220),
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  // 4. Hard deterministic validation error check
  const hasExplicitErrorText =
    VALIDATION_ERROR_RE.test(newlyAppearedText) || VALIDATION_ERROR_RE.test(errorBlob);
  const hasHardValidationErr =
    hasExplicitErrorText || (input.invalidFormFieldCount > 0 && !CONFIRMED_SUBMIT_RE.test(newlyAppearedText));

  // 5. Explicit success node (Webflow .w-form-done, CF7 sent-ok, etc. — after checking pending_email!)
  if (input.sentOkText && !hasExplicitErrorText && !VALIDATION_ERROR_RE.test(input.sentOkText)) {
    return {
      verdict: "confirmed_submitted",
      confidence: 0.98,
      receiptText: input.sentOkText.slice(0, 220),
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  // 6. Multimodal Vision Judge via Gemini 4 Neon (`LOW` thinking) with before & after screenshots
  if (input.afterScreenshotBase64) {
    const images: Array<{ base64: string; mimeType?: "image/jpeg" | "image/png" }> = [];
    if (input.beforeScreenshotBase64) {
      images.push({ base64: input.beforeScreenshotBase64, mimeType: "image/jpeg" });
    }
    images.push({ base64: input.afterScreenshotBase64, mimeType: "image/jpeg" });

    const vision = await completeMultimodalJson<{
      verdict: HonestReceiptVerdict;
      confidence: number;
      receiptText: string;
    }>({
      aiConfig: input.aiConfig,
      thinkingLevel: "low",
      images,
      systemPrompt: `You are BoringRank's strict anti-hallucination submission Receipt Judge.
You are shown ${input.beforeScreenshotBase64 ? "TWO screenshots (1: BEFORE clicking submit, 2: AFTER clicking submit)" : "the AFTER-submit screenshot"}, plus newly appeared DOM text, visible errors, and non-analytics POST network responses.

Pick EXACTLY ONE honest verdict:
- "confirmed_submitted": ONLY when clear NEW post-submit proof confirms submission succeeded (e.g. "Thank you for submitting", "Submitted for review", confirmation receipt page) AND it does NOT require clicking an email verification link first.
- "pending_email": Whenever the page says "Verify your email", "Check your inbox", "Confirm your email", or "We sent you a verification link/code". NEVER call this confirmed_submitted!
- "already_submitted": The directory says this URL/product is already listed or pending review.
- "wizard_next_step": The form moved to Step 2/3 of a multi-step submission wizard and still has fields to fill.
- "validation_error": The form rejected submission due to missing/invalid fields or visible errors.
- "paid_required": The directory requires paying money / Stripe checkout with no free submission option.
- "uncertain_needs_human": No clear confirmation appeared (e.g., clicked wrong/footer button, page unchanged, or ambiguous state). NEVER guess confirmed_submitted!

Reply strictly as JSON: {"verdict":"...","confidence":0.0,"receiptText":"exact short quote or reason"}`,
      userPrompt: JSON.stringify({
        targetDomain: input.targetDomain,
        beforeUrl: input.beforeUrl,
        afterUrl: input.afterUrl,
        newlyAppearedText: newlyAppearedText.slice(0, 1000),
        visibleErrors: input.visibleErrors,
        invalidFormFieldCount: input.invalidFormFieldCount,
        remainingRequiredEmptyCount: input.remainingRequiredEmptyCount,
        remainingEmptyFormFieldCount: input.remainingEmptyFormFieldCount ?? input.remainingRequiredEmptyCount,
        hasVisibleSubmitButton: Boolean(input.hasVisibleSubmitButton),
        beforeSubmitButtonLabel: input.beforeSubmitButtonLabel || "",
        realSubmitPosts: filteredSubmitPosts.slice(-6),
      }),
    });

    if (vision?.data?.verdict) {
      let verdict = vision.data.verdict;
      const quote = (vision.data.receiptText || newlyAppearedText || "").slice(0, 220);

      // Hard safety overrides over LLM output:
      if (PENDING_EMAIL_RE.test(`${quote} ${newlyAppearedText}`)) {
        verdict = "pending_email";
      } else if (verdict === "confirmed_submitted" && hasHardValidationErr) {
        verdict = "validation_error";
      } else if (
        verdict === "confirmed_submitted" &&
        !CONFIRMED_SUBMIT_RE.test(`${quote} ${newlyAppearedText}`) &&
        input.afterUrl === input.beforeUrl &&
        !hasRealOkPost
      ) {
        // Prevent hallucinated success when URL didn't change, no real POST succeeded, and no new success text appeared
        verdict = "uncertain_needs_human";
      }

      return {
        verdict,
        confidence: Math.max(0, Math.min(1, Number(vision.data.confidence) || 0.82)),
        receiptText: quote || `Vision judge verdict: ${verdict}`,
        usedVisionJudge: true,
        modelUsed: vision.model,
        filteredSubmitPosts,
      };
    }
  }

  // 7. Deterministic fallback when Vision LLM is unavailable
  const urlChangedCleanly =
    input.afterUrl !== input.beforeUrl &&
    !/error|fail|login|signin|sign-in|register|signup|checkout|stripe|pricing|privacy|terms|about|blog/i.test(input.afterUrl);
  const hasNewSuccessText = CONFIRMED_SUBMIT_RE.test(newlyAppearedText);

  const remainingEmptyAll = input.remainingEmptyFormFieldCount ?? input.remainingRequiredEmptyCount;
  const clickedNextLike = /\b(next|continue|proceed|step\s*\d)\b/i.test(input.beforeSubmitButtonLabel || "");
  const looksLikeWizardStep =
    input.remainingRequiredEmptyCount > 0 ||
    (remainingEmptyAll > 0 &&
      (Boolean(input.hasVisibleSubmitButton) || WIZARD_STEP_TEXT_RE.test(newlyAppearedText) || clickedNextLike)) ||
    (WIZARD_STEP_TEXT_RE.test(newlyAppearedText) && Boolean(input.hasVisibleSubmitButton));

  if (
    !hasExplicitErrorText &&
    looksLikeWizardStep &&
    !hasNewSuccessText &&
    (newlyAppearedText.length > 15 || urlChangedCleanly)
  ) {
    return {
      verdict: "wizard_next_step",
      confidence: 0.85,
      receiptText:
        input.remainingRequiredEmptyCount > 0
          ? `Advanced to next form step (${input.remainingRequiredEmptyCount} required fields remaining)`
          : `Advanced to next form step (${remainingEmptyAll} optional/remaining fields, ready for final submit)`,
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  if (hasHardValidationErr) {
    return {
      verdict: "validation_error",
      confidence: 0.93,
      receiptText: (errorBlob || newlyAppearedText || "Form validation errors remain visible").slice(0, 220),
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  // Require strong real evidence for confirmed_submitted (never just a footer navigation or analytics POST!)
  if (hasNewSuccessText) {
    return {
      verdict: "confirmed_submitted",
      confidence: hasRealOkPost ? 0.95 : 0.88,
      receiptText: newlyAppearedText.slice(0, 220),
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  if (urlChangedCleanly && hasRealOkPost && input.remainingRequiredEmptyCount === 0 && /thank|success|confirm|submitted|done|received/i.test(input.afterUrl)) {
    return {
      verdict: "confirmed_submitted",
      confidence: 0.9,
      receiptText: `Confirmed redirect to ${input.afterUrl}`,
      usedVisionJudge: false,
      filteredSubmitPosts,
    };
  }

  return {
    verdict: "uncertain_needs_human",
    confidence: 0.86,
    receiptText: `Anti-hallucination guard: no clear confirmation receipt detected after submit (${(newlyAppearedText || "page unchanged").slice(0, 120)})`,
    usedVisionJudge: false,
    filteredSubmitPosts,
  };
}
