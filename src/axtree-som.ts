import { createHash } from "node:crypto";
import type { Frame, Page } from "playwright";
import type { BBox } from "./types.js";

export interface AxInteractiveNode {
  id: number;
  frameIndex: number;
  frameUrl: string;
  inShadowDom: boolean;
  role: string;
  tag: string;
  type: string;
  name: string;
  placeholder: string;
  value: string;
  required: boolean;
  disabled: boolean;
  checked?: boolean;
  expanded?: boolean;
  inForm: boolean;
  inHeader?: boolean;
  maxLength?: number;
  options?: string[];
  bbox: BBox;
}

export interface PageObservation {
  url: string;
  title: string;
  bodyText: string;
  domHash: string;
  nodes: AxInteractiveNode[];
  visibleErrors: string[];
  invalidFormFieldCount: number;
  sentOkText: string;
  cookieBannerNodeId: number | null;
  sameDomainSubmitLinks: Array<{ href: string; text: string; score: number }>;
  sameDomainAuthLinks: Array<{ href: string; text: string; kind: "signup" | "login"; score: number }>;
  captcha: {
    detected: boolean;
    vendor: string | null;
    bbox: BBox | null;
  };
  loginGate: {
    detected: boolean;
    reason: string | null;
    oauthOnly: boolean;
    hasPasswordField: boolean;
    hasOtpField: boolean;
    bbox: BBox | null;
  };
  paywall: {
    detected: boolean;
    pricesUsd: number[];
    mentionsFree: boolean;
    bbox: BBox | null;
  };
  manualOnlyNotice: boolean;
  embeddedFormFrames: string[];
  somJpegBase64: string | null;
  cleanJpegBase64: string | null;
}

const EMBEDDED_FORM_FRAME_RE =
  /tally\.so|typeform\.com|airtable\.com|docs\.google\.com\/forms|jotform\.com|paperform\.co|fillout\.com|hubspot|formspree|convertkit|submittable|feathery|formstack/i;

const FRAME_EXTRACT_SCRIPT = `((startId, maxNodes, frameIndex, frameUrl, offsetX, offsetY, rootDom) => {
  const INTERACTIVE_SELECTOR = [
    'input:not([type="hidden"])',
    'textarea',
    'select',
    'button',
    '[role="button"]',
    '[role="combobox"]',
    '[role="listbox"]',
    '[role="option"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[contenteditable="true"]',
    'a[href]'
  ].join(', ');

  // Recursively collect elements across Document + open Shadow DOM roots
  function collectDeep(root, inShadow, out) {
    if (!root || !root.querySelectorAll) return;
    // Clear old tags in this root
    try {
      root.querySelectorAll('[data-br-node]').forEach(el => el.removeAttribute('data-br-node'));
    } catch {}
    const matches = root.querySelectorAll(INTERACTIVE_SELECTOR);
    for (const el of matches) {
      out.push({ el, inShadow });
    }
    const all = root.querySelectorAll('*');
    for (const el of all) {
      if (el.shadowRoot) {
        collectDeep(el.shadowRoot, true, out);
      }
    }
  }

  function isVisible(el) {
    try {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && parseFloat(s.opacity || "1") > 0.05;
    } catch {
      return false;
    }
  }

  function getAccessibleName(el) {
    const tag = el.tagName.toLowerCase();
    const elType = (el.getAttribute("type") || "").toLowerCase();
    const elRole = (el.getAttribute("role") || "").toLowerCase();
    const aria = (el.getAttribute("aria-label") || "").trim();
    if (aria) return aria;
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const rootNode = el.getRootNode && el.getRootNode().getElementById ? el.getRootNode() : document;
      const txt = labelledBy.split(/\\s+/).map(id => rootNode.getElementById(id)?.textContent || "").join(" ").trim();
      if (txt) return txt;
    }
    // Buttons, links, options, and submit inputs MUST use their own text/value — NEVER a preceding sibling label/div!
    if (tag === "button" || tag === "a" || elRole === "button" || elRole === "option") {
      return (el.textContent || el.getAttribute("value") || el.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
    }
    if (tag === "input" && (elType === "submit" || elType === "button")) {
      return (el.getAttribute("value") || el.getAttribute("title") || "").trim();
    }
    const id = el.getAttribute("id");
    if (id) {
      try {
        const rootNode = el.getRootNode && el.getRootNode().querySelector ? el.getRootNode() : document;
        const lbl = rootNode.querySelector('label[for="' + id.replace(/["\\\\]/g, '\\\\$&') + '"]');
        if (lbl && lbl.textContent) return lbl.textContent.replace(/\\s+/g, " ").trim();
      } catch {}
    }
    const parentLabel = el.closest ? el.closest("label") : null;
    if (parentLabel && parentLabel.textContent) {
      return parentLabel.textContent.replace(/\\s+/g, " ").trim();
    }
    const prev = el.previousElementSibling;
    if (prev && ["label", "p", "span", "div", "h2", "h3", "h4", "strong"].includes(prev.tagName.toLowerCase())) {
      const t = (prev.textContent || "").replace(/\\s+/g, " ").trim();
      if (t && t.length <= 100) return t;
    }
    const isFile = tag === "input" && elType === "file";
    if (isFile) {
      let cur = el.parentElement;
      for (let d = 0; d < 4 && cur && cur.tagName.toLowerCase() !== "form"; d++) {
        if (cur.querySelectorAll('input[type="file"]').length === 1) {
          const lblNode = cur.querySelector("label, h2, h3, h4, strong");
          if (lblNode && lblNode !== el && lblNode.textContent) {
            const t = lblNode.textContent.replace(/\\s+/g, " ").trim();
            if (t && t.length <= 80 && !/^drag/i.test(t)) return t;
          }
        }
        cur = cur.parentElement;
      }
    }
    const parent = el.parentElement;
    if (parent && parent.tagName.toLowerCase() !== "form" && parent.querySelectorAll("input, textarea, select, [role='combobox']").length === 1) {
      const lblNode = parent.querySelector("label, h2, h3, h4, strong, p");
      if (lblNode && lblNode !== el && lblNode.textContent) {
        const t = lblNode.textContent.replace(/\\s+/g, " ").trim();
        if (t && t.length <= 120) return t;
      }
    }
    return (el.getAttribute("placeholder") || el.getAttribute("name") || "").trim();
  }

  const collected = [];
  collectDeep(document, false, collected);

  const nodes = [];
  let nextId = startId;
  let cookieBannerNodeId = null;

  for (const item of collected) {
    if (nodes.length >= maxNodes) break;
    const el = item.el;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || tag).toLowerCase();
    const textContent = (el.textContent || "").replace(/\\s+/g, " ").trim();

    if (tag === "a") {
      const inForm = Boolean(el.closest && el.closest("form"));
      const relevant = /google|github|submit|add|sign|log|register|create|continue|free|launch|list your|suggest|next|skip/i.test(textContent + " " + (el.getAttribute("href") || ""));
      if (!inForm && !relevant) continue;
    }
    if (el.closest && el.closest("footer") && !el.closest("form")) {
      // Never mistakenly prioritize footer nav/social buttons unless it is a clear submit link
      if (tag !== "a" || !/submit|add-tool|add-product|launch/i.test((el.getAttribute("href") || "") + " " + textContent)) {
        continue;
      }
    }
    if (el.closest && el.closest("header, nav") && !/submit|add|sign|log|register|launch|cookie|accept/i.test(textContent)) {
      continue;
    }
    const form = el.closest ? el.closest("form") : null;
    if (form && (form.getAttribute("role") === "search" || /search/i.test(form.className || ""))) {
      continue;
    }
    if (type === "search") continue;
    const rawName = (el.getAttribute("name") || "").toLowerCase();
    const rawPh = (el.getAttribute("placeholder") || "").toLowerCase();
    if (/^(q|query|search|s|keyword)$/.test(rawName) || /^search\\b/i.test(rawPh)) continue;

    const isFileInput = tag === "input" && type === "file";
    function isAncestorHidden(el) {
      let cur = el.parentElement;
      let depth = 0;
      while (cur && depth < 12) {
        const st = window.getComputedStyle(cur);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") <= 0.05) return true;
        cur = cur.parentElement;
        depth++;
      }
      return false;
    }
    if (isFileInput) {
      if (isAncestorHidden(el)) continue;
      const isBodyDropzone =
        el.parentElement === document.body ||
        (el.classList && el.classList.contains("dz-hidden-input"));
      if (isBodyDropzone) {
        const dzVisible = Array.from(
          document.querySelectorAll('.dropzone, [class*="dropzone" i], [id*="dropzone" i]')
        ).some((d) => isVisible(d));
        if (!dzVisible) continue;
      }
      const pr = el.parentElement ? el.parentElement.getBoundingClientRect() : el.getBoundingClientRect();
      if (pr.width < 10 || pr.height < 10) continue;
    } else if (!isVisible(el)) {
      continue;
    }

    let rect = el.getBoundingClientRect();
    if (isFileInput && (rect.width < 2 || rect.height < 2) && el.parentElement) {
      rect = el.parentElement.getBoundingClientRect();
    }
    if (!isFileInput && (rect.width < 1 || rect.height < 1)) continue;

    const role = el.getAttribute("role") || (
      tag === "a" ? "link"
      : tag === "textarea" ? "textbox"
      : tag === "select" ? "combobox"
      : tag === "button" || type === "submit" ? "button"
      : type === "checkbox" ? "checkbox"
      : type === "radio" ? "radio"
      : type === "file" ? "file"
      : "textbox"
    );
    const name = getAccessibleName(el).slice(0, 120);
    const placeholder = (el.getAttribute("placeholder") || "").slice(0, 100);
    const value = (
      (tag === "input" || tag === "textarea" || tag === "select")
        ? (el.value || "")
        : textContent
    ).trim().slice(0, 140);
    const required = Boolean(el.required || el.getAttribute("aria-required") === "true" || /\\*/.test(name));
    const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
    const expanded = el.hasAttribute("aria-expanded") ? el.getAttribute("aria-expanded") === "true" : undefined;
    const checked = (type === "checkbox" || type === "radio" || role === "checkbox" || role === "switch")
      ? Boolean(el.checked || el.getAttribute("aria-checked") === "true")
      : undefined;
    const maxLength = typeof el.maxLength === "number" && el.maxLength > 0 ? el.maxLength : undefined;

    let options = undefined;
    if (tag === "select") {
      options = Array.from(el.options).filter(o => o.value && !o.disabled).map(o => (o.text || o.value).trim()).slice(0, 25);
    }

    const id = nextId++;
    el.setAttribute("data-br-node", String(id));

    // Detect cookie consent accept button
    if (cookieBannerNodeId === null && (role === "button" || tag === "button") && !disabled) {
      const containerText = (el.closest('[class*="cookie" i], [id*="cookie" i], [class*="consent" i], [id*="consent" i], [role="dialog"]')?.textContent || "").toLowerCase();
      if (containerText.includes("cookie") && /accept|allow|agree|got it|ok|continue|同意|接受/i.test(name)) {
        cookieBannerNodeId = id;
      }
    }

    nodes.push({
      id,
      frameIndex,
      frameUrl,
      inShadowDom: item.inShadow,
      role,
      tag,
      type,
      name,
      placeholder,
      value: tag === "input" && type === "password" ? (value ? "***" : "") : value,
      required,
      disabled,
      checked,
      expanded,
      inForm: Boolean(form) || frameIndex > 0,
      inHeader: Boolean(el.closest && el.closest("header, nav")),
      maxLength,
      options,
      bbox: {
        x: Math.round(rect.x + offsetX),
        y: Math.round(rect.y + offsetY),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    });
  }

  // Form errors & explicit success nodes (supports CF7, Webflow .w-form-done, etc.)
  const primaryForm = document.querySelector("main form, form:not([role='search'])");
  const errScope = primaryForm || document;
  const invalidFormFieldCount = Array.from(errScope.querySelectorAll(':invalid, [aria-invalid="true"]')).filter(isVisible).length;
  const SUCCESS_ALERT_RE = /thank(s| you)|merci|successfully submitted|submission (has been )?(received|submitted)|under review|pending review/i;
  const visibleErrors = Array.from(
    errScope.querySelectorAll('.wpcf7-not-valid-tip, .wpcf7-validation-errors, .w-form-fail, .invalid-feedback, .field-error, .error-message, [role="alert"], .wpcf7-response-output, .text-red-500, .text-red-600, .text-destructive')
  )
    .filter(el => {
      if (!isVisible(el)) return false;
      if (el.classList && el.classList.contains("w-form-done")) return false;
      const t = (el.textContent || "").trim();
      if (!t) return false;
      if (SUCCESS_ALERT_RE.test(t) && !/error|invalid|required|failed/i.test(t)) return false;
      return true;
    })
    .map(el => (el.textContent || "").replace(/\\s+/g, " ").trim())
    .filter((v, i, a) => a.indexOf(v) === i)
    .slice(0, 8);

  const sentOkCandidates = [
    ...Array.from(document.querySelectorAll('.w-form-done, .wpcf7-mail-sent-ok, form[data-status="sent"] .wpcf7-response-output, [role="status"], [role="alert"]'))
  ].filter(el => isVisible(el) && SUCCESS_ALERT_RE.test((el.textContent || "").trim()) && !/error|invalid|required|failed/i.test(el.textContent || ""));
  const sentOkEl = sentOkCandidates[0] || null;
  const sentOkText = sentOkEl ? (sentOkEl.textContent || "").replace(/\\s+/g, " ").trim() : "";

  const htmlLower = (document.documentElement?.innerHTML || "").slice(0, 120000).toLowerCase();
  const bodyText = (document.body?.innerText || "").slice(0, 8000);

  function firstVisibleBbox(sels) {
    for (const s of sels) {
      try {
        const el = document.querySelector(s);
        if (el && isVisible(el)) {
          const r = el.getBoundingClientRect();
          return {
            x: Math.round(r.x + offsetX),
            y: Math.round(r.y + offsetY),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        }
      } catch {}
    }
    return null;
  }

  let captchaVendor = null;
  let captchaBbox = null;
  const hasVisibleCf = Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, input[name="cf-turnstile-response"]'));
  const hasVisibleRecaptcha = Boolean(document.querySelector('.g-recaptcha, iframe[src*="google.com/recaptcha/api2/anchor"], iframe[src*="recaptcha.net/recaptcha/api2/anchor"]'));
  const hasVisibleHcaptcha = Boolean(document.querySelector('.h-captcha, iframe[src*="hcaptcha.com"]'));

  if (hasVisibleCf || /performing security verification|just a moment\\.\\.\\.|verify you are human|checking your browser/i.test(bodyText)) {
    captchaVendor = "Cloudflare Turnstile";
    captchaBbox = firstVisibleBbox([".cf-turnstile", 'iframe[src*="turnstile"]', 'iframe[src*="challenges.cloudflare.com"]', "form"]);
  } else if (hasVisibleRecaptcha) {
    captchaVendor = "Google reCAPTCHA";
    captchaBbox = firstVisibleBbox([".g-recaptcha", 'iframe[src*="recaptcha"]', "form"]);
  } else if (hasVisibleHcaptcha) {
    captchaVendor = "hCaptcha";
    captchaBbox = firstVisibleBbox([".h-captcha", 'iframe[src*="hcaptcha"]', "form"]);
  } else {
    const mathNode = nodes.find(n => /\\b(math|captcha|antispam|human_check|security_code)\\b/i.test(n.name + " " + n.placeholder));
    if (mathNode) {
      captchaVendor = "CAPTCHA / Human Check (" + (mathNode.name || mathNode.placeholder) + ")";
      captchaBbox = mathNode.bbox;
    }
  }

  // Same-domain submit & auth link discovery (top frame only)
  const sameDomainSubmitLinks = [];
  const sameDomainAuthLinks = [];
  if (frameIndex === 0 && rootDom) {
    const badSubdomain = /^(news|blog|docs|help|support|status|careers|jobs|investor|ir|press|shop|store)\\./i;
    const seenSub = new Set();
    const seenAuth = new Set();
    let curNormKey = "";
    try {
      const cu = new URL(window.location.href);
      curNormKey = cu.hostname.toLowerCase().replace(/^www\\./, "") + cu.pathname.toLowerCase().replace(/\\/+$/, "");
    } catch {}
    for (const a of Array.from(document.querySelectorAll("a[href]"))) {
      const hrefAttr = a.getAttribute("href") || "";
      if (!hrefAttr || hrefAttr.startsWith("#") || hrefAttr.startsWith("mailto:") || hrefAttr.startsWith("javascript:")) continue;
      let abs = "";
      try { abs = new URL(hrefAttr, window.location.href).toString(); } catch { continue; }
      let host = "", pathname = "";
      try {
        const u = new URL(abs);
        host = u.hostname.toLowerCase().replace(/^www\\./, "");
        pathname = u.pathname.toLowerCase();
      } catch { continue; }
      if (host !== rootDom && !host.endsWith("." + rootDom)) continue;
      if (badSubdomain.test(host)) continue;

      const normKey = host + pathname.replace(/\\/+$/, "");
      const text = (a.textContent || "").replace(/\\s+/g, " ").trim();
      const textLow = text.toLowerCase();

      if (!seenSub.has(abs) && normKey !== curNormKey) {
        let score = 0;
        if (/\\/(submit|submit-tool|submit-site|submit-product|submit-startup|add-tool|add-site|add-product|add-listing|add-app|list-your|launch|suggest|new-listing)/i.test(pathname)) score += 60;
        if (/^(submit|submit a|submit your|add tool|add product|add site|add listing|add app|list your|launch|suggest a|get listed)/i.test(textLow)) score += 50;
        else if (/(submit|list your|add your|get listed|launch your)/i.test(textLow) && text.length <= 40) score += 30;
        if (/login|signin|pricing|privacy|terms|contact|advertise|sponsor|how-to|guide/i.test(pathname)) score -= 30;
        if (score >= 30) {
          seenSub.add(abs);
          sameDomainSubmitLinks.push({ href: abs, text: text.slice(0, 50), score });
        }
      }

      if (!seenAuth.has(abs)) {
        let kind = null;
        let score = 0;
        if (/\\/(signup|sign-up|register|join|create-account)\\b/i.test(pathname) || /^(sign up|register|create account|join)$/i.test(textLow)) {
          kind = "signup";
          score = 80 + (/\\/(signup|sign-up|register)\\b/i.test(pathname) ? 20 : 0);
        } else if (/\\/(login|signin|sign-in|auth)\\b/i.test(pathname) || /^(log in|login|sign in|signin)$/i.test(textLow)) {
          kind = "login";
          score = 60 + (/\\/(login|signin|sign-in)\\b/i.test(pathname) ? 20 : 0);
        }
        if (kind && score >= 60) {
          seenAuth.add(abs);
          sameDomainAuthLinks.push({ href: abs, text: text.slice(0, 40), kind, score });
        }
      }
    }
    sameDomainSubmitLinks.sort((a, b) => b.score - a.score);
    sameDomainAuthLinks.sort((a, b) => b.score - a.score);
  }

  // Login / OTP / OAuth-only detection (including post-submit login modals over form inputs)
  const urlNow = window.location.href;
  const hasPasswordField = nodes.some(n => n.type === "password");
  const hasOtpField = nodes.some(n => /\\b(otp|2fa|two[- ]?factor|verification[- ]?code|authenticator|one[- ]?time)\\b/i.test(n.name + " " + n.placeholder));
  const nonAuthInputs = nodes.filter(n => ["textbox", "combobox", "file"].includes(n.role) && n.type !== "password");
  const isLoginUrl = /\\/(login|signin|sign-in|auth|oauth|register|signup|sign-up|sso)(\\/|\\?|$)|accounts\\.google\\.com|github\\.com\\/login/i.test(urlNow);
  const mentionsLogin = /sign in to (submit|continue|add|list)|log in to (submit|continue|add|list)|please continue by logging in|continue by logging in|please (log|sign) in|login required|must be logged in|create an account to submit|continue with google|continue with github/i.test(bodyText);
  const hasOauthButtons = nodes.some(n => /(continue|sign in|log in) with (google|github|x|twitter|apple|discord)/i.test(n.name));
  const hasSignInToSubmitBtn = nodes.some(n => (n.role === "button" || n.type === "submit") && /\\b(sign|log)[- ]?in\\s+to\\s+(submit|publish|list|continue)\\b/i.test(n.name));
  const loginModalEl = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, [class*="modal" i]'))
    .find(m => isVisible(m) && /(please continue by logging in|continue with google|continue with github|sign in to|log in to|login required|create an account)/i.test(m.textContent || "")) || null;
  const hasVisibleLoginModal = Boolean(loginModalEl);
  const hasOauthOverlay = hasOauthButtons && /please continue by logging in|continue by logging in|log in to continue|sign in to continue|please sign in|please log in|login required|sign in to submit|log in to submit/i.test(bodyText);
  const loginDetected = isLoginUrl || (hasPasswordField && nonAuthInputs.length <= 3) || hasOtpField || hasVisibleLoginModal || hasOauthOverlay || hasSignInToSubmitBtn || (mentionsLogin && nonAuthInputs.length < 2);
  const modalHasPassword = Boolean(loginModalEl && loginModalEl.querySelector('input[type="password"]'));
  const oauthOnly = loginDetected && hasOauthButtons && !hasPasswordField && (hasVisibleLoginModal || hasOauthOverlay ? !modalHasPassword : !nodes.some(n => n.type === "email"));
  const loginBbox = loginDetected
    ? firstVisibleBbox(['[role="dialog"]', '[aria-modal="true"]', 'a[href*="google"]', 'button[class*="google" i]', 'a[href*="github"]', 'input[type="password"]', "form"])
    : null;

  // Paid-only wall detection (supports "One Time Fee" with space, pricing cards with 0 form inputs, and avoids incidental "free" text in navbar/footer)
  const pricesUsd = Array.from(new Set(
    Array.from(bodyText.matchAll(/\\$\\s?(\\d{1,4}(?:\\.\\d{1,2})?)/g))
      .map(m => Number(m[1]))
      .filter(n => Number.isFinite(n) && n > 0 && n <= 2000)
  )).sort((a, b) => a - b);
  const mentionsFree = /\\$0\\b|free listing|free submission|free tier|free plan|submit for free|list for free|standard (free )?queue|standard submission|no fee|免费提交|免费收录/i.test(bodyText);
  const hasCheckoutUrl = /checkout\\.stripe\\.com|buy\\.stripe\\.com|lemonsqueezy\\.com|paddle\\.com/i.test(urlNow);
  const hasHardCheckout = hasCheckoutUrl || /credit card|card number|complete payment|review and pay|pay now to submit/i.test(bodyText);
  const mentionsPaid = hasHardCheckout || /submission fee|paid listing|one[- ]?time fee|pay now|basic plan|pro plan|featured plan|sponsored listing|fast[- ]?track fee|proceed to (checkout|payment)/i.test(bodyText);
  const paywallDetected = hasHardCheckout || (pricesUsd.length > 0 && !mentionsFree && nonAuthInputs.length < 2 && (mentionsPaid || /\\b(plan|pricing|fee|checkout|pay)\\b/i.test(bodyText)));
  const paywallBbox = paywallDetected
    ? firstVisibleBbox(['a[href*="stripe"]', 'button[class*="pay" i]', 'button[class*="checkout" i]', '[class*="pricing" i]', '[class*="plan" i]', "form"])
    : null;

  const manualOnlyNotice = /manual submission only|no automated submission|human submissions only/i.test(bodyText);

  return {
    url: urlNow,
    title: document.title || "",
    bodyText,
    nodes,
    visibleErrors,
    invalidFormFieldCount,
    sentOkText,
    cookieBannerNodeId,
    sameDomainSubmitLinks: sameDomainSubmitLinks.slice(0, 6),
    sameDomainAuthLinks: sameDomainAuthLinks.slice(0, 6),
    captcha: { detected: Boolean(captchaVendor), vendor: captchaVendor, bbox: captchaBbox },
    loginGate: {
      detected: loginDetected,
      reason: hasOtpField
        ? "2FA / OTP verification required"
        : oauthOnly
          ? "OAuth-only sign-in (Google / GitHub)"
          : isLoginUrl
            ? "Redirected to login/signup page"
            : hasPasswordField
              ? "Password login/signup form detected"
              : mentionsLogin
                ? "Page requires sign-in to submit"
                : null,
      oauthOnly,
      hasPasswordField,
      hasOtpField,
      bbox: loginBbox,
    },
    paywall: { detected: paywallDetected, pricesUsd, mentionsFree, bbox: paywallBbox },
    manualOnlyNotice,
  };
})`;

interface FrameExtractRaw {
  url: string;
  title: string;
  bodyText: string;
  nodes: AxInteractiveNode[];
  visibleErrors: string[];
  invalidFormFieldCount: number;
  sentOkText: string;
  cookieBannerNodeId: number | null;
  sameDomainSubmitLinks: Array<{ href: string; text: string; score: number }>;
  sameDomainAuthLinks: Array<{ href: string; text: string; kind: "signup" | "login"; score: number }>;
  captcha: { detected: boolean; vendor: string | null; bbox: BBox | null };
  loginGate: {
    detected: boolean;
    reason: string | null;
    oauthOnly: boolean;
    hasPasswordField: boolean;
    hasOtpField: boolean;
    bbox: BBox | null;
  };
  paywall: { detected: boolean; pricesUsd: number[]; mentionsFree: boolean; bbox: BBox | null };
  manualOnlyNotice: boolean;
}

/**
 * Observe a live Playwright Page recursively across:
 * 1) Top document + open Shadow DOM
 * 2) Same-origin AND embedded third-party form iframes (Tally, Typeform, Airtable, Google Forms, etc.)
 * Returns unified AXTree nodes + clean screenshot + optional Set-of-Marks (SoM) numbered JPEG.
 */
export async function observePage(
  page: Page,
  opts?: { captureSomScreenshot?: boolean; maxNodes?: number; targetRootDomain?: string }
): Promise<PageObservation> {
  const maxNodes = opts?.maxNodes ?? 85;
  const captureSom = opts?.captureSomScreenshot ?? true;
  const rootDom = opts?.targetRootDomain || "";

  // Remove any leftover SoM badges before extracting
  await page.evaluate(`(() => { document.querySelectorAll('[data-br-som="1"]').forEach(el => el.remove()); })()`).catch(() => {});

  const mainRaw = (await page.evaluate(
    `${FRAME_EXTRACT_SCRIPT}(1, ${maxNodes}, 0, ${JSON.stringify(page.url())}, 0, 0, ${JSON.stringify(rootDom)})`
  )) as FrameExtractRaw;

  const allNodes: AxInteractiveNode[] = [...mainRaw.nodes];
  const allErrors: string[] = [...mainRaw.visibleErrors];
  let invalidFormFieldCount = mainRaw.invalidFormFieldCount;
  let sentOkText = mainRaw.sentOkText;
  let cookieBannerNodeId = mainRaw.cookieBannerNodeId;
  let captcha = mainRaw.captcha;
  let loginGate = mainRaw.loginGate;
  let paywall = mainRaw.paywall;
  let manualOnlyNotice = mainRaw.manualOnlyNotice;
  let combinedBodyText = mainRaw.bodyText;
  const embeddedFormFrames: string[] = [];

  // Recursively traverse child frames (same-origin & embedded form iframes like Tally/Typeform/Airtable)
  const frames = page.frames();
  let nextId = allNodes.length + 1;

  for (let i = 1; i < frames.length; i++) {
    if (allNodes.length >= maxNodes) break;
    const frame = frames[i];
    if (frame.isDetached()) continue;
    const fUrl = frame.url();
    if (!fUrl || fUrl === "about:blank" || fUrl.startsWith("javascript:")) continue;

    // Skip known CAPTCHA challenge frames (we detect them, never interact/bypass!)
    if (/challenges\.cloudflare\.com|recaptcha|hcaptcha/i.test(fUrl)) {
      if (!captcha.detected) {
        let bbox: BBox | null = null;
        try {
          const el = await frame.frameElement();
          const box = await el.boundingBox();
          if (box) {
            bbox = { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
          }
        } catch {}
        captcha = {
          detected: true,
          vendor: /cloudflare/i.test(fUrl) ? "Cloudflare Turnstile" : /hcaptcha/i.test(fUrl) ? "hCaptcha" : "Google reCAPTCHA",
          bbox,
        };
      }
      continue;
    }

    // Include same-origin frames OR known embedded form providers (Tally, Typeform, Airtable, etc.)
    let sameOrigin = false;
    try {
      sameOrigin = new URL(fUrl).origin === new URL(page.url()).origin;
    } catch {}
    const isFormEmbed = EMBEDDED_FORM_FRAME_RE.test(fUrl);
    if (!sameOrigin && !isFormEmbed) continue;

    let offsetX = 0;
    let offsetY = 0;
    try {
      const frameEl = await frame.frameElement();
      const box = await frameEl.boundingBox();
      if (!box || box.width < 20 || box.height < 20) continue;
      offsetX = box.x;
      offsetY = box.y;
    } catch {
      continue;
    }

    try {
      const remaining = Math.max(5, maxNodes - allNodes.length);
      const subRaw = (await frame.evaluate(
        `${FRAME_EXTRACT_SCRIPT}(${nextId}, ${remaining}, ${i}, ${JSON.stringify(fUrl)}, ${Math.round(offsetX)}, ${Math.round(offsetY)}, "")`
      )) as FrameExtractRaw;

      if (subRaw.nodes.length > 0 || subRaw.bodyText.trim().length > 20) {
        embeddedFormFrames.push(fUrl);
      }
      allNodes.push(...subRaw.nodes);
      nextId += subRaw.nodes.length;
      invalidFormFieldCount += subRaw.invalidFormFieldCount;
      for (const e of subRaw.visibleErrors) {
        if (!allErrors.includes(e)) allErrors.push(e);
      }
      if (!sentOkText && subRaw.sentOkText) sentOkText = subRaw.sentOkText;
      if (cookieBannerNodeId === null && subRaw.cookieBannerNodeId !== null) {
        cookieBannerNodeId = subRaw.cookieBannerNodeId;
      }
      if (!captcha.detected && subRaw.captcha.detected) captcha = subRaw.captcha;
      if (!loginGate.detected && subRaw.loginGate.detected) loginGate = subRaw.loginGate;
      if (!paywall.detected && subRaw.paywall.detected) paywall = subRaw.paywall;
      if (subRaw.manualOnlyNotice) manualOnlyNotice = true;
      if (subRaw.bodyText.trim()) {
        combinedBodyText += `\n[Embedded Frame ${i} (${fUrl.slice(0, 60)})]\n${subRaw.bodyText.slice(0, 2500)}`;
      }
    } catch {
      // Cross-origin frame evaluation failed safely
    }
  }

  let cleanJpegBase64: string | null = null;
  let somJpegBase64: string | null = null;

  if (captureSom) {
    try {
      const cleanBuf = await page.screenshot({ type: "jpeg", quality: 68, fullPage: false, timeout: 10_000 });
      cleanJpegBase64 = cleanBuf.toString("base64");
    } catch {
      cleanJpegBase64 = null;
    }

    // Draw crisp temporary Set-of-Marks numbered badges on top viewport (covers both main & iframe nodes!)
    const badgeData = allNodes
      .filter((n) => n.bbox.width > 0 && n.bbox.height > 0 && n.bbox.y >= -20 && n.bbox.y <= 820)
      .map((n) => ({ id: n.id, x: n.bbox.x, y: n.bbox.y }));

    await page
      .evaluate(
        `((badges) => {
          document.querySelectorAll('[data-br-som="1"]').forEach(el => el.remove());
          const container = document.createElement("div");
          container.setAttribute("data-br-som", "1");
          container.style.position = "fixed";
          container.style.inset = "0";
          container.style.pointerEvents = "none";
          container.style.zIndex = "2147483646";
          for (const b of badges) {
            const el = document.createElement("div");
            el.textContent = String(b.id);
            el.style.position = "fixed";
            el.style.left = Math.max(2, Math.min(window.innerWidth - 26, b.x)) + "px";
            el.style.top = Math.max(2, Math.min(window.innerHeight - 18, b.y - 10)) + "px";
            el.style.background = "#DC2626";
            el.style.color = "#FFFFFF";
            el.style.fontSize = "11px";
            el.style.fontWeight = "700";
            el.style.fontFamily = "monospace";
            el.style.padding = "1px 4px";
            el.style.borderRadius = "3px";
            el.style.boxShadow = "0 1px 2px rgba(0,0,0,0.45)";
            container.appendChild(el);
          }
          document.body.appendChild(container);
        })(${JSON.stringify(badgeData)})`
      )
      .catch(() => {});

    try {
      const somBuf = await page.screenshot({ type: "jpeg", quality: 70, fullPage: false, timeout: 10_000 });
      somJpegBase64 = somBuf.toString("base64");
    } catch {
      somJpegBase64 = cleanJpegBase64;
    }

    await page.evaluate(`(() => { document.querySelectorAll('[data-br-som="1"]').forEach(el => el.remove()); })()`).catch(() => {});
  }

  const hashPayload = `${mainRaw.url}|${allNodes.map((n) => `${n.frameIndex}:${n.role}:${n.name}:${n.value}:${n.checked}:${n.disabled}`).join(";")}|${allErrors.join("|")}|${combinedBodyText.slice(0, 600)}`;
  const domHash = createHash("sha1").update(hashPayload).digest("hex").slice(0, 16);

  return {
    url: mainRaw.url,
    title: mainRaw.title,
    bodyText: combinedBodyText.slice(0, 9000),
    domHash,
    nodes: allNodes,
    visibleErrors: allErrors.slice(0, 10),
    invalidFormFieldCount,
    sentOkText,
    cookieBannerNodeId,
    sameDomainSubmitLinks: mainRaw.sameDomainSubmitLinks,
    sameDomainAuthLinks: mainRaw.sameDomainAuthLinks,
    captcha,
    loginGate,
    paywall,
    manualOnlyNotice,
    embeddedFormFrames,
    somJpegBase64,
    cleanJpegBase64,
  };
}

/** Resolve the owning Playwright Frame for a node (main frame or embedded iframe) */
export function resolveFrameForNode(page: Page, node: AxInteractiveNode | undefined): Frame {
  if (!node || node.frameIndex === 0) return page.mainFrame();
  const frames = page.frames();
  const byIdx = frames[node.frameIndex];
  if (byIdx && !byIdx.isDetached()) return byIdx;
  const byUrl = frames.find((f) => !f.isDetached() && f.url() === node.frameUrl);
  return byUrl || page.mainFrame();
}

/** Compact AXTree representation for Gemini 4 Neon / multimodal vision planning */
export function formatAxTreeForLlm(obs: PageObservation): string {
  const lines = [
    `URL: ${obs.url}`,
    `Title: ${obs.title}`,
    obs.embeddedFormFrames.length ? `Embedded Form Iframes: ${obs.embeddedFormFrames.join(", ")}` : "",
    obs.cookieBannerNodeId ? `Cookie Banner Accept Button: [${obs.cookieBannerNodeId}]` : "",
    obs.visibleErrors.length ? `Visible Form Errors: ${obs.visibleErrors.join(" | ")}` : "",
    obs.invalidFormFieldCount > 0 ? `Invalid HTML5 fields: ${obs.invalidFormFieldCount}` : "",
    obs.sameDomainSubmitLinks.length
      ? `Same-domain submit links: ${obs.sameDomainSubmitLinks.slice(0, 3).map((l) => `"${l.text}" -> ${l.href}`).join(" | ")}`
      : "",
    `Interactive Elements (${obs.nodes.length}):`,
  ].filter(Boolean);

  for (const n of obs.nodes) {
    const flags = [
      n.frameIndex > 0 ? `IFRAME#${n.frameIndex}` : "",
      n.inShadowDom ? "SHADOW" : "",
      n.required ? "REQUIRED" : "",
      n.disabled ? "DISABLED" : "",
      n.checked !== undefined ? (n.checked ? "CHECKED" : "UNCHECKED") : "",
      n.expanded !== undefined ? (n.expanded ? "EXPANDED" : "COLLAPSED") : "",
    ].filter(Boolean);
    const valPart = n.value ? ` val="${n.value.slice(0, 60)}"` : "";
    const phPart = n.placeholder && n.placeholder !== n.name ? ` ph="${n.placeholder.slice(0, 50)}"` : "";
    const optPart = n.options?.length ? ` opts=[${n.options.slice(0, 12).join(", ")}]` : "";
    const boxPart = ` @(${n.bbox.x},${n.bbox.y},${n.bbox.width}x${n.bbox.height})`;
    lines.push(
      `[${n.id}] ${n.role}(${n.type}) "${n.name || n.placeholder || n.tag}"${valPart}${phPart}${optPart}${boxPart}${flags.length ? " " + flags.join(" ") : ""}`
    );
  }
  return lines.join("\n");
}

/** Non-blocking visual callout box drawn on top of the paused live viewport */
export async function highlightLiveTakeoverZone(page: Page, bbox: BBox | null, label: string): Promise<void> {
  await page
    .evaluate(
      `((bbox, label) => {
        document.querySelectorAll('[data-br-takeover="1"]').forEach(el => el.remove());
        const box = document.createElement("div");
        box.setAttribute("data-br-takeover", "1");
        box.style.position = "fixed";
        box.style.pointerEvents = "none";
        box.style.zIndex = "2147483647";
        if (bbox && bbox.width > 0 && bbox.height > 0) {
          box.style.left = Math.max(4, bbox.x - 6) + "px";
          box.style.top = Math.max(4, bbox.y - 6) + "px";
          box.style.width = (bbox.width + 12) + "px";
          box.style.height = (bbox.height + 12) + "px";
          box.style.border = "3px solid #D93025";
          box.style.background = "rgba(217, 48, 37, 0.08)";
          box.style.borderRadius = "8px";
        } else {
          box.style.top = "10px";
          box.style.left = "50%";
          box.style.transform = "translateX(-50%)";
        }
        const tag = document.createElement("div");
        tag.textContent = "Human Takeover: " + label;
        tag.style.position = bbox ? "absolute" : "relative";
        if (bbox) { tag.style.top = "-26px"; tag.style.left = "0"; }
        tag.style.background = "#D93025";
        tag.style.color = "#FFFFFF";
        tag.style.fontSize = "12px";
        tag.style.fontWeight = "700";
        tag.style.padding = "3px 10px";
        tag.style.borderRadius = "6px";
        tag.style.whiteSpace = "nowrap";
        tag.style.boxShadow = "0 2px 8px rgba(0,0,0,0.28)";
        box.appendChild(tag);
        document.body.appendChild(box);
      })(${JSON.stringify(bbox)}, ${JSON.stringify(label)})`
    )
    .catch(() => {});
}

export async function clearLiveTakeoverZone(page: Page): Promise<void> {
  await page
    .evaluate(`(() => { document.querySelectorAll('[data-br-takeover="1"]').forEach(el => el.remove()); })()`)
    .catch(() => {});
}
