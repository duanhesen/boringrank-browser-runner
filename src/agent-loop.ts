import { randomBytes } from "node:crypto";
import type { Page } from "playwright";
import {
  clearLiveTakeoverZone,
  highlightLiveTakeoverZone,
  observePage,
  resolveFrameForNode,
  type AxInteractiveNode,
  type PageObservation,
} from "./axtree-som.js";
import { BrowserPool, VIEWPORT_H, VIEWPORT_W } from "./browser-pool.js";
import { planOpenBotActionWithNeon, type OpenBotAction } from "./neon-client.js";
import { judgeSubmissionReceipt, type NetworkRequestRecord } from "./receipt-judge.js";
import {
  generateStrongPassword,
  getRootDomain,
  isSafePublicUrl,
  signWebhookBody,
} from "./security.js";
import type {
  AsyncRunRequest,
  BBox,
  BrowserAgentStepEvent,
  BrowserRunStatus,
  BrowserRunWebhookPayload,
  GeneratedCredentialRecord,
  MaterialsInput,
  VaultAccountInput,
  WsDownlinkMessage,
} from "./types.js";

export interface ResumeDecision {
  action: "continue_ai" | "fill_and_continue" | "manual_submitted_verify" | "skip";
  customValue?: string;
  note?: string;
}

interface PendingResume {
  resolve: (decision: ResumeDecision) => void;
  timeout: NodeJS.Timeout;
  missingNodeId?: number;
}

export interface ActiveRunState {
  runId: string;
  tabId: string;
  request: AsyncRunRequest;
  status: BrowserRunStatus;
  reason: string | null;
  receiptVerdict: string | null;
  finalUrl: string;
  targetBbox: BBox | null;
  steps: BrowserAgentStepEvent[];
  filledFields: Record<string, string>;
  subscribers: Set<(msg: WsDownlinkMessage) => void>;
  pendingResume: PendingResume | null;
  humanPauseRequested: boolean;
  humanPauseReason: string | null;
  skipRequested: boolean;
  skipNote: string | null;
  generatedCredential: GeneratedCredentialRecord | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

const PAUSE_TTL_MS = 20 * 60 * 1000;
const RUN_HISTORY_TTL_MS = 60 * 60 * 1000;

export class OpenBotRunController {
  private readonly runs = new Map<string, ActiveRunState>();
  private readonly tabToRun = new Map<string, string>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly pool: BrowserPool,
    private readonly runnerSecret: string,
    private readonly opts?: { allowLocalhost?: boolean }
  ) {
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, run] of this.runs.entries()) {
        if (run.finishedAt && now - run.finishedAt > RUN_HISTORY_TTL_MS && run.subscribers.size === 0) {
          this.runs.delete(id);
          this.tabToRun.delete(run.tabId);
        }
      }
    }, 60_000);
    this.cleanupTimer.unref?.();
  }

  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const run of this.runs.values()) {
      if (run.pendingResume) {
        clearTimeout(run.pendingResume.timeout);
        run.pendingResume.resolve({ action: "skip", note: "Runner shutting down" });
        run.pendingResume = null;
      }
    }
  }

  getRun(runId: string): ActiveRunState | null {
    return this.runs.get(runId) || null;
  }

  getRunByTabId(tabId: string): ActiveRunState | null {
    const rid = this.tabToRun.get(tabId);
    return rid ? this.runs.get(rid) || null : null;
  }

  subscribeRun(runId: string, cb: (msg: WsDownlinkMessage) => void): () => void {
    const run = this.runs.get(runId);
    if (!run) return () => {};
    run.subscribers.add(cb);
    return () => {
      run.subscribers.delete(cb);
    };
  }

  private emitWs(run: ActiveRunState, msg: WsDownlinkMessage): void {
    for (const cb of run.subscribers) {
      try {
        cb(msg);
      } catch {
        // ignore broken socket
      }
    }
  }

  private pushStep(
    run: ActiveRunState,
    input: Omit<BrowserAgentStepEvent, "stepIndex" | "ts">
  ): BrowserAgentStepEvent {
    const step: BrowserAgentStepEvent = {
      stepIndex: run.steps.length + 1,
      ts: new Date().toISOString(),
      ...input,
    };
    run.steps.push(step);
    run.updatedAt = Date.now();
    this.emitWs(run, { type: "step", step });
    return step;
  }

  private broadcastStatus(run: ActiveRunState, pausedByHuman = false): void {
    run.updatedAt = Date.now();
    this.emitWs(run, {
      type: "status",
      runId: run.runId,
      tabId: run.tabId,
      status: run.status,
      reason: run.reason,
      receiptVerdict: run.receiptVerdict,
      finalUrl: run.finalUrl,
      targetBbox: run.targetBbox,
      filledFields: { ...run.filledFields },
      pausedByHuman,
      ts: Date.now(),
    });
  }

  private async sendSignedWebhook(
    run: ActiveRunState,
    extra?: {
      screenshotBase64?: string | null;
      htmlSnapshot?: string | null;
      liveUrl?: string | null;
      includeCredential?: boolean;
    }
  ): Promise<void> {
    const url = run.request.webhookUrl;
    if (!url) return;
    if (!isSafePublicUrl(url, { allowLocalhost: this.opts?.allowLocalhost })) return;

    const payload: BrowserRunWebhookPayload = {
      runId: run.runId,
      siteId: run.request.siteId,
      submissionId: run.request.submissionId,
      workspaceId: run.request.workspaceId,
      tabId: run.tabId,
      status: run.status,
      reason: run.reason,
      finalUrl: run.finalUrl,
      liveUrl: extra?.liveUrl ?? null,
      receiptVerdict: run.receiptVerdict,
      steps: run.steps.slice(-30),
      filledFields: { ...run.filledFields },
      screenshotBase64: extra?.screenshotBase64 ?? null,
      screenshotContentType: extra?.screenshotBase64 ? "image/jpeg" : null,
      htmlSnapshot: extra?.htmlSnapshot ? extra.htmlSnapshot.slice(0, 60_000) : null,
      generatedCredential: extra?.includeCredential ? run.generatedCredential : null,
      timestamp: new Date().toISOString(),
    };

    const rawBody = JSON.stringify(payload);
    const sig = signWebhookBody(rawBody, this.runnerSecret);

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-BoringRank-Signature": sig,
          },
          body: rawBody,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok || res.status < 500) return;
      } catch {
        // retry once on transient network blip
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  /**
   * Start an asynchronous OpenBot browser submission run.
   * Returns IMMEDIATELY (< 50ms) so Worker never blocks!
   */
  startAsyncRun(req: AsyncRunRequest): { runId: string; tabId: string; status: BrowserRunStatus } {
    const runId = req.runId || `run_${randomBytes(8).toString("hex")}`;
    const tabId = `tab_${randomBytes(8).toString("hex")}`;
    const startUrl =
      req.submitUrl && isSafePublicUrl(req.submitUrl, { allowLocalhost: this.opts?.allowLocalhost })
        ? req.submitUrl
        : `https://${req.targetDomain}/`;

    const state: ActiveRunState = {
      runId,
      tabId,
      request: { ...req, runId },
      status: "running",
      reason: `Opening ${startUrl} in cloud Chromium…`,
      receiptVerdict: null,
      finalUrl: startUrl,
      targetBbox: null,
      steps: [],
      filledFields: {},
      subscribers: new Set(),
      pendingResume: null,
      humanPauseRequested: false,
      humanPauseReason: null,
      skipRequested: false,
      skipNote: null,
      generatedCredential: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      finishedAt: null,
    };

    this.runs.set(runId, state);
    this.tabToRun.set(tabId, runId);

    // Kick off bounded autonomous agent loop asynchronously without blocking HTTP response
    setImmediate(() => {
      void this.executeRunLoop(state, startUrl);
    });

    return { runId, tabId, status: "running" };
  }

  /** User clicks "Take Over" while AI is running */
  requestHumanPause(runId: string, reason = "User took over live browser"): boolean {
    const run = this.runs.get(runId);
    if (!run || run.finishedAt) return false;
    run.humanPauseRequested = true;
    run.humanPauseReason = reason;
    if (run.status === "running") {
      run.status = "paused_human";
      run.reason = reason;
      this.broadcastStatus(run, true);
    }
    return true;
  }

  /** User clicks "Resume AI" after solving CAPTCHA / logging in / manually editing */
  resumeRun(runId: string, decision: ResumeDecision = { action: "continue_ai" }): { accepted: boolean; status: BrowserRunStatus } {
    const run = this.runs.get(runId);
    if (!run) return { accepted: false, status: "failed" };
    run.humanPauseRequested = false;
    run.humanPauseReason = null;

    if (run.pendingResume) {
      const p = run.pendingResume;
      clearTimeout(p.timeout);
      run.pendingResume = null;
      p.resolve(decision);
      return { accepted: true, status: decision.action === "skip" ? "skipped" : "running" };
    }

    if (decision.action === "skip") {
      return this.skipRun(runId, decision.note);
    }

    return { accepted: false, status: run.status };
  }

  /** User explicitly clicks "Skip" — NEVER marks submitted! */
  skipRun(runId: string, note = "Skipped by user (not submitted)"): { accepted: boolean; status: BrowserRunStatus } {
    const run = this.runs.get(runId);
    if (!run) return { accepted: false, status: "failed" };
    run.skipRequested = true;
    run.skipNote = note;
    if (run.pendingResume) {
      const p = run.pendingResume;
      clearTimeout(p.timeout);
      run.pendingResume = null;
      p.resolve({ action: "skip", note });
      return { accepted: true, status: "skipped" };
    }
    if (!run.finishedAt) {
      run.status = "skipped";
      run.reason = note;
      run.receiptVerdict = "skipped";
      run.finishedAt = Date.now();
      this.broadcastStatus(run, false);
      void this.sendSignedWebhook(run);
      void this.pool.closeTab(run.tabId);
    }
    return { accepted: true, status: "skipped" };
  }

  /** Trigger on-demand semantic autofill on current live page while paused */
  async autofillCurrentPage(runId: string): Promise<{ filledCount: number; filledFields: Record<string, string> }> {
    const run = this.runs.get(runId);
    if (!run) throw new Error("Run not found");
    const tab = this.pool.getTab(run.tabId);
    if (!tab) throw new Error("Live tab not active");

    const targetRoot = getRootDomain(run.request.targetDomain);
    const obs = await observePage(tab.page, { captureSomScreenshot: false, targetRootDomain: targetRoot });
    const cred = this.resolveEffectiveCredential(run);
    const action = this.planWithDeterministicFallback(obs, run.request.materials, cred, 0, new Set(), new Set(), new Set(), false, true);
    let filledCount = 0;

    if (action.type === "batch_fill") {
      await this.executeAction(run, tab.page, action, obs.nodes, cred);
      filledCount = action.fields.length;
    } else if (action.type === "fill_vault_secret") {
      await this.executeAction(run, tab.page, action, obs.nodes, cred);
      filledCount = 1;
    }

    await this.pool.captureManualFrame(run.tabId, 65);
    return { filledCount, filledFields: { ...run.filledFields } };
  }

  /**
   * Resolve per-domain isolated credentials respecting user authorization policy.
   * Never leaks credentials across unrelated domains when policy is `per_domain_isolated` or `no_account`.
   */
  private resolveEffectiveCredential(run: ActiveRunState): VaultAccountInput | undefined {
    const { credentialPolicy, vaultAccount, targetDomain } = run.request;
    if (credentialPolicy === "no_account") return undefined;
    if (!vaultAccount?.email || !vaultAccount?.password) return undefined;

    const targetRoot = getRootDomain(targetDomain);
    const vaultRoot = vaultAccount.targetDomain ? getRootDomain(vaultAccount.targetDomain) : "";

    if (vaultRoot && vaultRoot === targetRoot) {
      return vaultAccount;
    }

    if (credentialPolicy === "dedicated_vault") {
      return vaultAccount;
    }

    // Default `per_domain_isolated`: generate a strong unique password per target directory
    // and return it in webhook so Worker encrypts & persists it scoped to `targetRoot`!
    if (!run.generatedCredential) {
      run.generatedCredential = {
        targetDomain: targetRoot,
        email: vaultAccount.email,
        username: vaultAccount.username,
        password: generateStrongPassword(18),
        purpose: `Per-domain isolated account for ${targetRoot}`,
      };
    }

    return {
      email: run.generatedCredential.email,
      username: run.generatedCredential.username,
      password: run.generatedCredential.password,
      targetDomain: targetRoot,
      isolated: true,
      purpose: run.generatedCredential.purpose,
    };
  }

  private waitForResume(run: ActiveRunState, missingNodeId?: number): Promise<ResumeDecision> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        run.pendingResume = null;
        resolve({ action: "skip", note: "Human takeover session timed out after 20 minutes" });
      }, PAUSE_TTL_MS);
      timeout.unref?.();
      run.pendingResume = { resolve, timeout, missingNodeId };
    });
  }

  private async pauseAndAwaitHuman(
    run: ActiveRunState,
    page: Page,
    input: {
      pauseReason: string;
      label: string;
      bbox: BBox | null;
      missingNodeId?: number;
    }
  ): Promise<ResumeDecision> {
    run.status = "paused_human";
    run.reason = input.pauseReason;
    run.targetBbox = input.bbox;

    await highlightLiveTakeoverZone(page, input.bbox, input.label);
    const frame = await this.pool.captureManualFrame(run.tabId, 68);
    this.pushStep(run, {
      intent: input.label,
      action: "pause_for_human",
      targetBbox: input.bbox,
      status: "paused",
      detail: input.pauseReason,
    });
    this.broadcastStatus(run, true);
    await this.sendSignedWebhook(run, { screenshotBase64: frame?.dataBase64 || null });

    const decision = await this.waitForResume(run, input.missingNodeId);
    await clearLiveTakeoverZone(page);

    if (decision.action !== "skip") {
      run.status = "running";
      run.reason = `Resumed by human (${decision.action}) — continuing on live page`;
      run.targetBbox = null;
      this.pushStep(run, {
        intent: "Human handed control back to OpenBot",
        action: "resumed",
        status: "ok",
        detail: decision.note || decision.action,
      });
      this.broadcastStatus(run, false);
      await this.sendSignedWebhook(run);
    }

    return decision;
  }

  private async navigateInitial(page: Page, startUrl: string, targetDomain: string, run: ActiveRunState): Promise<boolean> {
    const candidates: string[] = [startUrl];
    const cleanDom = targetDomain.toLowerCase().replace(/^www\./, "");
    if (!this.opts?.allowLocalhost || !/localhost|127\.0\.0\.1/i.test(startUrl)) {
      const altWww = `https://www.${cleanDom}/`;
      const altApex = `https://${cleanDom}/`;
      if (!candidates.includes(altWww)) candidates.push(altWww);
      if (!candidates.includes(altApex)) candidates.push(altApex);
    }

    for (const url of candidates) {
      const t0 = Date.now();
      try {
        const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 22_000 });
        await page.waitForTimeout(1000);
        const cur = page.url();
        if (!cur || cur.startsWith("chrome-error://") || cur === "about:blank") {
          continue;
        }
        run.finalUrl = cur;
        this.pushStep(run, {
          intent: `Open ${url}`,
          action: "navigate",
          status: "ok",
          detail: `Loaded ${cur} (HTTP ${resp?.status() ?? "OK"})`,
          durationMs: Date.now() - t0,
        });
        return true;
      } catch (err) {
        this.pushStep(run, {
          intent: `Navigate to ${url}`,
          action: "navigate",
          status: "retry",
          detail: err instanceof Error ? err.message.split("\n")[0] : String(err),
          durationMs: Date.now() - t0,
        });
      }
    }
    return false;
  }

  private async executeRunLoop(run: ActiveRunState, startUrl: string): Promise<void> {
    const targetRoot = getRootDomain(run.request.targetDomain);
    const maxSteps = Math.max(3, Math.min(20, run.request.maxSteps ?? 16));
    let keepTabBriefly = false;

    try {
      const tab = await this.pool.openTab({
        tabId: run.tabId,
        runId: run.runId,
        siteId: run.request.siteId,
        siteDomain: run.request.siteDomain,
        targetDomain: run.request.targetDomain,
      });

      const page = tab.page;
      await this.pool.ensureScreencast(run.tabId);
      await this.sendSignedWebhook(run);

      // Capture POST/PUT/PATCH network responses for honest receipt verification (analytics filtered later!)
      let stepNetworkRequests: NetworkRequestRecord[] = [];
      page.on("response", (res) => {
        try {
          const m = res.request().method().toUpperCase();
          if (m === "POST" || m === "PUT" || m === "PATCH") {
            stepNetworkRequests.push({
              url: res.url().slice(0, 260),
              method: m,
              status: res.status(),
            });
          }
        } catch {
          // ignore
        }
      });

      const loaded = await this.navigateInitial(page, startUrl, run.request.targetDomain, run);
      if (!loaded) {
        await this.finishRun(run, page, "failed", "unreachable", `Could not load ${run.request.targetDomain} in Chromium`);
        return;
      }

      await this.pool.captureManualFrame(run.tabId, 65);

      const recentHistory: string[] = [];
      let lastDomHash = "";
      let stagnantSteps = 0;
      let lastActionKey = "";
      let lastStepMutated = false;
      let submittedOnce = false;
      let beforeSubmitUrl = page.url();
      let beforeSubmitText = "";
      let beforeSubmitShot: string | null = null;
      let beforeSubmitButtonLabel = "";
      let wizardAdvances = 0;
      let uploadedFilesCount = 0;
      const uploadedNodeSignatures = new Set<string>();
      const selectedComboSignatures = new Set<string>();
      const filledNodeSignatures = new Set<string>();
      let cookieDismissed = false;
      let navigatedToSubmitLink = false;
      let authAttemptedCount = 0;

      for (let iter = 1; iter <= maxSteps; iter++) {
        if (run.skipRequested) {
          await this.finishRun(run, page, "skipped", "skipped", run.skipNote || "Skipped by user (not submitted)");
          return;
        }

        // Honor manual "Take Over" pause request cleanly
        if (run.humanPauseRequested) {
          run.humanPauseRequested = false;
          const decision = await this.pauseAndAwaitHuman(run, page, {
            pauseReason: run.humanPauseReason || "User took over live browser — click Resume AI when ready",
            label: "Manual Takeover Active",
            bbox: null,
          });
          if (decision.action === "skip") {
            await this.finishRun(run, page, "skipped", "skipped", decision.note || "Skipped by user (not submitted)");
            return;
          }
          if (decision.action === "manual_submitted_verify") {
            submittedOnce = true;
          }
          lastDomHash = "";
          stagnantSteps = 0;
        }

        const stepT0 = Date.now();
        const obs = await observePage(page, {
          captureSomScreenshot: true,
          targetRootDomain: targetRoot,
        });
        run.finalUrl = obs.url;
        await this.pool.captureManualFrame(run.tabId, 65);

        if (iter === 1) {
          beforeSubmitUrl = obs.url;
          beforeSubmitText = obs.bodyText;
          beforeSubmitShot = obs.cleanJpegBase64;
        }

        // 1. HONEST RECEIPT JUDGE after any submit click or manual submit verification
        //    If clicking Next/Submit triggered a CAPTCHA or login/OTP gate (with no success confirmation),
        //    reset submittedOnce and let the hard compliance gate pause cleanly for human takeover.
        if (submittedOnce && (obs.captcha.detected || (obs.loginGate.detected && !obs.sentOkText))) {
          submittedOnce = false;
        }
        if (submittedOnce) {
          const remainingReqEmpty = obs.nodes.filter(
            (n) => n.required && !n.disabled && !n.inHeader && ["textbox", "combobox"].includes(n.role) && !n.value.trim()
          ).length;
          const remainingEmptyAll = obs.nodes.filter(
            (n) => !n.disabled && !n.inHeader && ["textbox", "combobox", "file"].includes(n.role) && !n.value.trim()
          ).length;
          const hasVisibleSubmitBtn = obs.nodes.some(
            (n) =>
              !n.disabled &&
              !n.inHeader &&
              (n.role === "button" || n.type === "submit") &&
              !/search|cancel|back|previous|cookie|decline|subscribe|newsletter|sponsor|advertise|auto[- ]?fill|import|upload|choose file|browse|add tag|add link|add image|add photo|add screenshot|add more/i.test(n.name) &&
              (n.type === "submit" ||
                /\b(submit|publish|launch|finish|complete|continue|next|send|post|create|save|add tool|add product|add site|add startup)\b/i.test(n.name))
          );

          const verdict = await judgeSubmissionReceipt({
            targetDomain: run.request.targetDomain,
            beforeUrl: beforeSubmitUrl,
            afterUrl: obs.url,
            beforeText: beforeSubmitText,
            afterText: obs.bodyText,
            sentOkText: obs.sentOkText,
            visibleErrors: obs.visibleErrors,
            invalidFormFieldCount: obs.invalidFormFieldCount,
            remainingRequiredEmptyCount: remainingReqEmpty,
            remainingEmptyFormFieldCount: remainingEmptyAll,
            hasVisibleSubmitButton: hasVisibleSubmitBtn,
            beforeSubmitButtonLabel,
            networkRequests: stepNetworkRequests,
            beforeScreenshotBase64: beforeSubmitShot,
            afterScreenshotBase64: obs.cleanJpegBase64,
            aiConfig: run.request.aiConfig,
          });

          this.pushStep(run, {
            intent: `Verify submission receipt (${verdict.usedVisionJudge ? verdict.modelUsed || "gemini-4-neon" : "deterministic"})`,
            action: `receipt_judge:${verdict.verdict}`,
            status: verdict.verdict === "validation_error" || verdict.verdict === "uncertain_needs_human" ? "retry" : "ok",
            detail: verdict.receiptText,
            durationMs: Date.now() - stepT0,
          });

          if (verdict.verdict === "confirmed_submitted") {
            await this.finishRun(run, page, "submitted", verdict.verdict, verdict.receiptText, true);
            return;
          }
          if (verdict.verdict === "pending_email") {
            // HARD INVARIANT: NEVER report pending_email as submitted!
            keepTabBriefly = true;
            await this.finishRun(run, page, "pending_email", verdict.verdict, verdict.receiptText, true);
            return;
          }
          if (verdict.verdict === "already_submitted") {
            await this.finishRun(run, page, "already_submitted", verdict.verdict, verdict.receiptText, true);
            return;
          }
          if (verdict.verdict === "paid_required") {
            await this.finishRun(run, page, "paid_required", verdict.verdict, verdict.receiptText);
            return;
          }
          if (verdict.verdict === "wizard_next_step" && wizardAdvances < 5) {
            wizardAdvances++;
            submittedOnce = false;
            lastDomHash = "";
            stagnantSteps = 0;
            lastActionKey = "";
            lastStepMutated = false;
            uploadedNodeSignatures.clear();
            selectedComboSignatures.clear();
            filledNodeSignatures.clear();
            recentHistory.push(`Step ${iter}: Wizard moved to next step (${verdict.receiptText.slice(0, 80)})`);
            // Continue immediately into filling next step!
          } else if (verdict.verdict === "validation_error") {
            submittedOnce = false;
            recentHistory.push(`Step ${iter}: Validation error (${verdict.receiptText.slice(0, 120)}) — fix fields and retry`);
            // Let planner fix validation error on next pass
          } else {
            // `uncertain_needs_human` — NEVER hallucinate success! Pause for human verification.
            submittedOnce = false;
            const decision = await this.pauseAndAwaitHuman(run, page, {
              pauseReason: verdict.receiptText,
              label: "Confirm Submission Result",
              bbox: null,
            });
            if (decision.action === "skip") {
              await this.finishRun(run, page, "skipped", "skipped", decision.note || "Skipped by user (not submitted)");
              return;
            }
            if (decision.action === "manual_submitted_verify") {
              submittedOnce = true;
            }
            lastDomHash = "";
            stagnantSteps = 0;
            continue;
          }
        }

        // 2. HARD COMPLIANCE GATES (NEVER bypass CAPTCHA/Turnstile, 2FA, OAuth-only, or paywalls!)
        if (obs.captcha.detected) {
          const decision = await this.pauseAndAwaitHuman(run, page, {
            pauseReason: `${obs.captcha.vendor || "Human verification"} detected — complete verification in the live browser, then click Resume AI`,
            label: obs.captcha.vendor || "CAPTCHA / Human Check",
            bbox: obs.captcha.bbox,
          });
          if (decision.action === "skip") {
            await this.finishRun(run, page, "skipped", "skipped", decision.note || "Skipped CAPTCHA target (not submitted)");
            return;
          }
          if (decision.action === "manual_submitted_verify") {
            submittedOnce = true;
          }
          lastDomHash = "";
          stagnantSteps = 0;
          continue;
        }

        if (obs.paywall.detected) {
          await highlightLiveTakeoverZone(
            page,
            obs.paywall.bbox,
            `Paid Wall (${obs.paywall.pricesUsd.map((p) => `$${p}`).join("/") || "Checkout"})`
          );
          await this.finishRun(
            run,
            page,
            "paid_required",
            "paid_required",
            `Paid-only listing detected (${obs.paywall.pricesUsd.map((p) => `$${p}`).join(", ") || "checkout required"}) with no free tier`
          );
          return;
        }

        const effectiveCred = this.resolveEffectiveCredential(run);
        if (obs.loginGate.detected) {
          const mustPauseAuth =
            obs.loginGate.hasOtpField ||
            obs.loginGate.oauthOnly ||
            !effectiveCred ||
            authAttemptedCount >= 2;

          if (mustPauseAuth) {
            const label = obs.loginGate.hasOtpField
              ? "2FA / OTP Required"
              : obs.loginGate.oauthOnly
                ? "OAuth Sign-In Required"
                : "Sign-In Required";
            const reason = !effectiveCred
              ? `${obs.loginGate.reason || "Account login required"} (no Vault account authorized for ${targetRoot}) — sign in manually then click Resume AI`
              : `${obs.loginGate.reason || "Complete sign-in / verification"} in the live browser then click Resume AI`;
            const decision = await this.pauseAndAwaitHuman(run, page, {
              pauseReason: reason,
              label,
              bbox: obs.loginGate.bbox,
            });
            if (decision.action === "skip") {
              await this.finishRun(run, page, "skipped", "skipped", decision.note || "Skipped login target (not submitted)");
              return;
            }
            if (decision.action === "manual_submitted_verify") {
              submittedOnce = true;
            }
            authAttemptedCount = 0;
            lastDomHash = "";
            stagnantSteps = 0;
            continue;
          }
        }

        // 3. Stagnation detection (2 steps with identical DOM hash AND no distinct forward form mutation -> pause for human)
        if (obs.domHash === lastDomHash) {
          if (!lastStepMutated) {
            stagnantSteps++;
          }
        } else {
          stagnantSteps = 0;
          lastDomHash = obs.domHash;
        }
        lastStepMutated = false;

        if (stagnantSteps >= 2) {
          const decision = await this.pauseAndAwaitHuman(run, page, {
            pauseReason: "Page made no progress across 2 steps — please inspect/complete in the live browser and click Resume AI or Skip",
            label: "Stagnation — Human Help Needed",
            bbox: null,
          });
          if (decision.action === "skip") {
            await this.finishRun(run, page, "skipped", "skipped", decision.note || "Skipped after stagnation (not submitted)");
            return;
          }
          if (decision.action === "manual_submitted_verify") {
            submittedOnce = true;
          }
          lastDomHash = "";
          stagnantSteps = 0;
          lastActionKey = "";
          filledNodeSignatures.clear();
          continue;
        }

        // 4. Plan Next Action (Cookie dismiss -> Submit link discovery -> Gemini 4 Neon Dual-Engine -> Deterministic Fallback)
        let action: OpenBotAction;
        let planSource = "deterministic";

        const visibleFormFields = obs.nodes.filter(
          (n) => !n.disabled && ["textbox", "combobox", "file"].includes(n.role)
        );
        const curUrlKey = this.normalizeUrlKey(obs.url);
        const nextSubmitLink = obs.sameDomainSubmitLinks.find((l) => this.normalizeUrlKey(l.href) !== curUrlKey);

        if (!cookieDismissed && obs.cookieBannerNodeId !== null) {
          cookieDismissed = true;
          action = {
            type: "dismiss_cookie_banner",
            intent: "Dismiss cookie consent banner blocking the page",
            id: obs.cookieBannerNodeId,
          };
          planSource = "cookie_guard";
        } else if (
          !navigatedToSubmitLink &&
          visibleFormFields.length < 1 &&
          !obs.loginGate.detected &&
          nextSubmitLink
        ) {
          navigatedToSubmitLink = true;
          action = {
            type: "navigate",
            intent: `Navigate to same-domain submit page "${nextSubmitLink.text || nextSubmitLink.href}"`,
            url: nextSubmitLink.href,
          };
          planSource = "submit_link_discovery";
        } else {
          const neonPlanned = await planOpenBotActionWithNeon({
            aiConfig: run.request.aiConfig,
            materials: run.request.materials,
            targetDomain: run.request.targetDomain,
            obs,
            recentHistory,
            hasVaultAccount: Boolean(effectiveCred),
            hasLogo: Boolean(run.request.materials.logoUrl),
            hasScreenshot: Boolean(run.request.materials.screenshotUrls.length || run.request.materials.ogImageUrl),
            stagnantSteps,
            viewportW: VIEWPORT_W,
            viewportH: VIEWPORT_H,
          });

          if (neonPlanned) {
            action = neonPlanned.action;
            planSource = `${neonPlanned.engine}:${neonPlanned.model}`;
          } else {
            action = this.planWithDeterministicFallback(
              obs,
              run.request.materials,
              effectiveCred,
              uploadedFilesCount,
              uploadedNodeSignatures,
              selectedComboSignatures,
              filledNodeSignatures,
              obs.loginGate.detected,
              false
            );
          }
        }

        // 5. Handle control-flow actions
        if (action.type === "pause_for_human") {
          const targetNode = action.targetId ? obs.nodes.find((n) => n.id === action.targetId) : undefined;
          const decision = await this.pauseAndAwaitHuman(run, page, {
            pauseReason: action.instruction || action.label,
            label: action.label,
            bbox: action.targetBbox ?? targetNode?.bbox ?? null,
            missingNodeId: action.targetId,
          });
          if (decision.action === "skip") {
            await this.finishRun(run, page, "skipped", "skipped", decision.note || "Skipped by user (not submitted)");
            return;
          }
          if (decision.action === "fill_and_continue" && decision.customValue && action.targetId) {
            const node = obs.nodes.find((n) => n.id === action.targetId);
            const frame = resolveFrameForNode(page, node);
            await frame.locator(`[data-br-node="${action.targetId}"]`).first().fill(decision.customValue).catch(() => {});
            run.filledFields[action.missingField || `field_${action.targetId}`] = decision.customValue.slice(0, 60);
          } else if (decision.action === "manual_submitted_verify") {
            submittedOnce = true;
          }
          lastDomHash = "";
          stagnantSteps = 0;
          continue;
        }

        if (action.type === "abort_site") {
          const termStatus: BrowserRunStatus =
            action.abortReason === "paywall"
              ? "paid_required"
              : action.abortReason === "already_submitted"
                ? "already_submitted"
                : "failed";
          await this.finishRun(run, page, termStatus, action.abortReason, action.detail);
          return;
        }

        if (action.type === "verify_submission") {
          submittedOnce = true;
          continue;
        }

        // 6. Execute concrete browser action
        const actionKey = this.buildActionKey(action, obs.nodes);
        if (action.type === "upload_file") {
          uploadedFilesCount++;
          const uNode = obs.nodes.find((n) => n.id === action.id);
          // Key by stable frame + slot (NOT mutable Dropzone label text that changes to "Uploaded ✓" after upload!)
          uploadedNodeSignatures.add(`${uNode?.frameIndex ?? 0}:slot:${action.slot}`);
        }
        if (action.type === "select_combobox") {
          const cNode = obs.nodes.find((n) => n.id === action.id);
          selectedComboSignatures.add(`${cNode?.frameIndex ?? 0}:${cNode?.name || cNode?.placeholder || action.id}`);
        }
        if (action.type === "batch_fill") {
          for (const f of action.fields) {
            const fNode = obs.nodes.find((n) => n.id === f.id);
            if (fNode) filledNodeSignatures.add(this.stableFieldSignature(fNode));
          }
        }
        if (action.type === "type_tags" || action.type === "check_box") {
          const tNode = obs.nodes.find((n) => n.id === action.id);
          if (tNode) filledNodeSignatures.add(this.stableFieldSignature(tNode));
        }
        if (action.type === "click" && action.isSubmit) {
          beforeSubmitUrl = obs.url;
          beforeSubmitText = obs.bodyText;
          beforeSubmitShot = obs.cleanJpegBase64;
          beforeSubmitButtonLabel = obs.nodes.find((n) => n.id === action.id)?.name || action.intent || "";
          stepNetworkRequests = [];
          if (obs.loginGate.detected) authAttemptedCount++;
        }

        const execResult = await this.executeAction(run, page, action, obs.nodes, effectiveCred);
        recentHistory.push(`Step ${iter} [${planSource}]: ${action.type} -> ${execResult.detail}`);
        if (recentHistory.length > 10) recentHistory.shift();

        const mutatingTypes = new Set([
          "upload_file",
          "batch_fill",
          "fill_vault_secret",
          "select_combobox",
          "type_tags",
          "check_box",
          "dismiss_cookie_banner",
          "navigate",
        ]);
        lastStepMutated = execResult.ok && mutatingTypes.has(action.type) && actionKey !== lastActionKey;
        lastActionKey = actionKey;
        if (action.type === "navigate" && execResult.ok) {
          filledNodeSignatures.clear();
          uploadedNodeSignatures.clear();
          selectedComboSignatures.clear();
          lastDomHash = "";
          stagnantSteps = 0;
        }

        this.pushStep(run, {
          intent: action.intent,
          action: action.type,
          targetNodeId: execResult.nodeId ? String(execResult.nodeId) : null,
          targetBbox: execResult.bbox ?? null,
          status: execResult.ok ? "ok" : "error",
          detail: `${execResult.detail} (${planSource})`,
          durationMs: Date.now() - stepT0,
        });

        if (action.type === "click" && action.isSubmit && !obs.loginGate.detected) {
          submittedOnce = true;
          await page.waitForTimeout(3000);
        } else if (action.type === "click" && action.isSubmit && obs.loginGate.detected) {
          // Submitted auth form -> check if email verification popped up or if we're logged in!
          await page.waitForTimeout(2500);
          const afterAuthText = await page.evaluate(() => (document.body?.innerText || "").slice(0, 4000)).catch(() => "");
          if (/verify your email|check your (email|inbox)|confirm your email|verification (email|link|code)/i.test(afterAuthText)) {
            await this.finishRun(
              run,
              page,
              "pending_email",
              "pending_email",
              "Account signup requires email verification — check your inbox and verify before resuming submission",
              true
            );
            return;
          }
        } else {
          await page.waitForTimeout(550);
        }

        await this.pool.captureManualFrame(run.tabId, 65);
      }

      // Max steps reached -> pause cleanly for human instead of discarding work!
      const decision = await this.pauseAndAwaitHuman(run, page, {
        pauseReason: `Reached maxSteps (${maxSteps}) without confirmed receipt — complete remaining step in the live browser and click Resume AI or Skip`,
        label: "Max Steps Reached — Human Review",
        bbox: null,
      });

      if (decision.action === "manual_submitted_verify") {
        const finalObs = await observePage(page, { captureSomScreenshot: true, targetRootDomain: targetRoot });
        const verdict = await judgeSubmissionReceipt({
          targetDomain: run.request.targetDomain,
          beforeUrl: beforeSubmitUrl,
          afterUrl: finalObs.url,
          beforeText: beforeSubmitText,
          afterText: finalObs.bodyText,
          sentOkText: finalObs.sentOkText,
          visibleErrors: finalObs.visibleErrors,
          invalidFormFieldCount: finalObs.invalidFormFieldCount,
          remainingRequiredEmptyCount: 0,
          networkRequests: stepNetworkRequests,
          beforeScreenshotBase64: beforeSubmitShot,
          afterScreenshotBase64: finalObs.cleanJpegBase64,
          aiConfig: run.request.aiConfig,
        });
        const statusMap: Record<string, BrowserRunStatus> = {
          confirmed_submitted: "submitted",
          pending_email: "pending_email",
          already_submitted: "already_submitted",
          paid_required: "paid_required",
        };
        await this.finishRun(
          run,
          page,
          statusMap[verdict.verdict] || "failed",
          verdict.verdict,
          verdict.receiptText,
          verdict.verdict === "confirmed_submitted" || verdict.verdict === "pending_email"
        );
        return;
      }

      await this.finishRun(run, page, "skipped", "skipped", decision.note || "Session ended without submission");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const tab = this.pool.getTab(run.tabId);
      await this.finishRun(run, tab?.page || null, "failed", "runner_error", msg);
    } finally {
      if (!keepTabBriefly) {
        await this.pool.closeTab(run.tabId).catch(() => {});
      } else {
        // Keep tab open briefly for inspection, then close automatically after 2 minutes if no WS clients
        setTimeout(() => {
          const t = this.pool.getTab(run.tabId);
          if (t && t.subscribers.size === 0) {
            void this.pool.closeTab(run.tabId);
          }
        }, 120_000).unref?.();
      }
    }
  }

  private async finishRun(
    run: ActiveRunState,
    page: Page | null,
    status: BrowserRunStatus,
    verdict: string,
    reason: string,
    includeCredential = false
  ): Promise<void> {
    let screenshotBase64: string | null = null;
    let htmlSnapshot: string | null = null;
    if (page && !page.isClosed()) {
      run.finalUrl = page.url() || run.finalUrl;
      const frame = await this.pool.captureManualFrame(run.tabId, 72);
      screenshotBase64 = frame?.dataBase64 || null;
      htmlSnapshot = await page.content().catch(() => null);
    }

    run.status = status;
    run.receiptVerdict = verdict;
    run.reason = reason;
    run.targetBbox = null;
    run.finishedAt = Date.now();

    this.broadcastStatus(run, false);
    await this.sendSignedWebhook(run, {
      screenshotBase64,
      htmlSnapshot,
      includeCredential,
    });
  }

  private async executeAction(
    run: ActiveRunState,
    page: Page,
    action: OpenBotAction,
    nodes: AxInteractiveNode[],
    cred: VaultAccountInput | undefined
  ): Promise<{ ok: boolean; detail: string; nodeId?: number; bbox?: BBox | null }> {
    const findNode = (id?: number) => (typeof id === "number" ? nodes.find((n) => n.id === id) : undefined);

    switch (action.type) {
      case "dismiss_cookie_banner": {
        const node = findNode(action.id);
        if (node) {
          const frame = resolveFrameForNode(page, node);
          await frame.locator(`[data-br-node="${node.id}"]`).first().click({ timeout: 4000 }).catch(() => {});
          return { ok: true, detail: `Dismissed cookie banner ("${node.name}")`, nodeId: node.id, bbox: node.bbox };
        }
        if (typeof action.normX === "number" && typeof action.normY === "number") {
          const px = Math.round((action.normX / 1000) * VIEWPORT_W);
          const py = Math.round((action.normY / 1000) * VIEWPORT_H);
          await page.mouse.click(px, py);
          return { ok: true, detail: `Dismissed cookie banner at (${px},${py})` };
        }
        return { ok: false, detail: "Cookie banner button not found" };
      }

      case "navigate": {
        const safe = isSafePublicUrl(action.url, { allowLocalhost: this.opts?.allowLocalhost });
        if (!safe) return { ok: false, detail: `Blocked unsafe navigation URL: ${action.url}` };
        await page.goto(safe.toString(), { waitUntil: "domcontentloaded", timeout: 20_000 });
        run.finalUrl = page.url();
        return { ok: true, detail: `Navigated to ${run.finalUrl}` };
      }

      case "batch_fill": {
        const filled: string[] = [];
        let lastBbox: BBox | null = null;
        for (const f of action.fields) {
          const node = findNode(f.id);
          if (!node) continue;
          const frame = resolveFrameForNode(page, node);
          const loc = frame.locator(`[data-br-node="${f.id}"]`).first();
          try {
            await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
            const clipped = node.maxLength && f.value.length > node.maxLength
              ? f.value.slice(0, node.maxLength).trim()
              : f.value;
            if (node.tag === "select") {
              await loc.selectOption({ label: clipped }).catch(() => loc.selectOption(clipped));
            } else {
              try {
                await loc.fill(clipped, { timeout: 4000 });
              } catch {
                // Fallback for contenteditable / custom rich-text editors where Playwright .fill() rejects
                await loc.click({ timeout: 3000 });
                await page.keyboard.press("ControlOrMeta+A").catch(() => {});
                await page.keyboard.insertText(clipped);
              }
            }
            const key = node.name || f.semanticKey || `field_${f.id}`;
            run.filledFields[key] = clipped.slice(0, 80);
            filled.push(key);
            lastBbox = node.bbox;
          } catch {
            // continue filling remaining fields
          }
        }
        return {
          ok: filled.length > 0,
          detail: filled.length > 0 ? `Filled ${filled.length} fields: ${filled.join(", ")}` : "No fields could be filled",
          bbox: lastBbox,
        };
      }

      case "fill_vault_secret": {
        if (!cred) return { ok: false, detail: "No authorized vault credential available" };
        const node = findNode(action.id);
        if (!node) return { ok: false, detail: `Vault target node #${action.id} not found` };
        const val =
          action.field === "password"
            ? cred.password
            : action.field === "username"
              ? cred.username || cred.email.split("@")[0]
              : cred.email;
        const frame = resolveFrameForNode(page, node);
        const loc = frame.locator(`[data-br-node="${action.id}"]`).first();
        await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        await loc.fill(val, { timeout: 4000 });
        run.filledFields[node.name || action.field] = action.field === "password" ? "••••••" : val;
        return {
          ok: true,
          detail: `Injected authorized Vault ${action.field} (${cred.isolated ? "per-domain isolated" : "dedicated"})`,
          nodeId: node.id,
          bbox: node.bbox,
        };
      }

      case "upload_file": {
        const node = findNode(action.id);
        if (!node) return { ok: false, detail: `File input #${action.id} not found` };
        const mats = run.request.materials;
        const candidates =
          action.slot === "logo"
            ? [mats.logoUrl, mats.ogImageUrl, mats.screenshotUrls[0]]
            : action.slot === "og"
              ? [mats.ogImageUrl, mats.screenshotUrls[0], mats.logoUrl]
              : [mats.screenshotUrls[0], mats.ogImageUrl, mats.logoUrl];

        let downloadedPath: string | null = null;
        for (const u of candidates) {
          if (!u) continue;
          downloadedPath = await this.pool.downloadTempUpload(run.tabId, u, action.slot, {
            runnerSecret: this.runnerSecret,
            workspaceId: run.request.workspaceId,
            allowLocalhost: this.opts?.allowLocalhost,
          });
          if (downloadedPath) break;
        }
        if (!downloadedPath) {
          return { ok: false, detail: `Could not download ${action.slot} image asset for upload` };
        }
        try {
          const frame = resolveFrameForNode(page, node);
          const loc = frame.locator(`[data-br-node="${node.id}"]`).first();
          await loc.setInputFiles(downloadedPath, { timeout: 6000 });
          run.filledFields[node.name || `upload_${action.slot}`] = `uploaded ${action.slot}`;
          return {
            ok: true,
            detail: `Uploaded ${action.slot} asset to "${node.name || "file input"}"`,
            nodeId: node.id,
            bbox: node.bbox,
          };
        } finally {
          // Clean up temp upload file immediately after Playwright copies it into Chromium!
          this.pool.cleanupTempFile(downloadedPath);
        }
      }

      case "select_combobox": {
        const node = findNode(action.id);
        if (!node) return { ok: false, detail: `Combobox #${action.id} not found` };
        const frame = resolveFrameForNode(page, node);
        const loc = frame.locator(`[data-br-node="${node.id}"]`).first();
        if (node.tag === "select") {
          const picked = await loc
            .evaluate((sel: HTMLSelectElement, desired: string) => {
              const opts = Array.from(sel.options).filter(
                (o) => o.value && !o.disabled && !/^select|^choose|^--/i.test(o.text.trim())
              );
              const tokens = desired.toLowerCase().split(/[\s,&/]+/).filter(Boolean);
              const hit =
                opts.find((o) => o.text.toLowerCase().includes(desired.toLowerCase())) ||
                opts.find((o) => tokens.some((t) => o.text.toLowerCase().includes(t))) ||
                opts.find((o) => /developer|tool|saas|ai|web|productivity|software|free|other/i.test(o.text)) ||
                opts[0];
              if (hit) {
                sel.value = hit.value;
                sel.dispatchEvent(new Event("change", { bubbles: true }));
                return hit.text.trim() || hit.value;
              }
              return null;
            }, action.optionText)
            .catch(() => null);
          if (picked) {
            run.filledFields[node.name || "select"] = picked;
            return { ok: true, detail: `Selected "${picked}" in "${node.name || "select"}"`, nodeId: node.id, bbox: node.bbox };
          }
          return { ok: false, detail: `No selectable option matched "${action.optionText}"`, nodeId: node.id };
        }

        // Custom Radix / MUI / HeadlessUI combobox
        await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        await loc.click({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(450);
        const pickedText = (await frame
          .evaluate(
            `((desired) => {
              const opts = Array.from(document.querySelectorAll('[data-radix-popper-content-wrapper] [role="option"], [cmdk-item], [role="listbox"] [role="option"], [role="option"], [role="menuitem"]'))
                .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
              if (!opts.length) return null;
              const tokens = desired.toLowerCase().split(/[\\s,&/]+/).filter(Boolean);
              const hit =
                opts.find(el => (el.textContent || "").toLowerCase().includes(desired.toLowerCase())) ||
                opts.find(el => tokens.some(t => (el.textContent || "").toLowerCase().includes(t))) ||
                opts.find(el => /developer|tool|saas|ai|web|free|software|productivity|other/i.test(el.textContent || "")) ||
                opts[0];
              if (hit) {
                hit.click();
                return (hit.textContent || "").replace(/\\s+/g, " ").trim();
              }
              return null;
            })(${JSON.stringify(action.optionText)})`
          )
          .catch(() => null)) as string | null;

        if (pickedText) {
          run.filledFields[node.name || "combobox"] = pickedText;
          // Close multi-select popovers cleanly so they never cover the Next/Submit button
          await page.keyboard.press("Escape").catch(() => {});
          await page.waitForTimeout(150);
        }
        return {
          ok: Boolean(pickedText),
          detail: pickedText ? `Selected custom option "${pickedText}"` : `Opened combobox "${node.name || node.id}"`,
          nodeId: node.id,
          bbox: node.bbox,
        };
      }

      case "type_tags": {
        const node = findNode(action.id);
        if (!node) return { ok: false, detail: `Tag input #${action.id} not found` };
        const frame = resolveFrameForNode(page, node);
        const loc = frame.locator(`[data-br-node="${node.id}"]`).first();
        await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        await loc.click({ timeout: 4000 }).catch(() => {});
        const tags = action.tags.slice(0, 5);
        for (const tag of tags) {
          await page.keyboard.insertText(tag);
          await page.keyboard.press("Enter");
          await page.waitForTimeout(140);
        }
        run.filledFields[node.name || "tags"] = tags.join(", ");
        return { ok: true, detail: `Entered tags: ${tags.join(", ")}`, nodeId: node.id, bbox: node.bbox };
      }

      case "check_box": {
        const node = findNode(action.id);
        if (!node) return { ok: false, detail: `Checkbox #${action.id} not found` };
        const frame = resolveFrameForNode(page, node);
        const loc = frame.locator(`[data-br-node="${node.id}"]`).first();
        await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        if (action.checked) {
          await loc.check({ timeout: 3000 }).catch(() => loc.click({ timeout: 3000 }));
        } else {
          await loc.uncheck({ timeout: 3000 }).catch(() => loc.click({ timeout: 3000 }));
        }
        run.filledFields[node.name || "checkbox"] = action.checked ? "checked" : "unchecked";
        return { ok: true, detail: `${action.checked ? "Checked" : "Unchecked"} "${node.name || node.id}"`, nodeId: node.id, bbox: node.bbox };
      }

      case "scroll": {
        const delta = (action.pixels ?? 460) * (action.direction === "up" ? -1 : 1);
        await page.mouse.wheel(0, delta);
        return { ok: true, detail: `Scrolled ${action.direction} by ${Math.abs(delta)}px` };
      }

      case "click": {
        const node = findNode(action.id);
        if (node) {
          const frame = resolveFrameForNode(page, node);
          const loc = frame.locator(`[data-br-node="${node.id}"]`).first();
          await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
          try {
            await loc.click({ timeout: 5000 });
            return {
              ok: true,
              detail: `Clicked "${node.name || `#${node.id}`}"${action.isSubmit ? " [SUBMIT]" : ""}`,
              nodeId: node.id,
              bbox: node.bbox,
            };
          } catch {
            // Fallback to coordinate click if overlay intercepted Playwright click
            if (node.bbox.width > 0 && node.bbox.height > 0) {
              const cx = node.bbox.x + Math.round(node.bbox.width / 2);
              const cy = node.bbox.y + Math.round(node.bbox.height / 2);
              await page.mouse.click(cx, cy);
              return { ok: true, detail: `Clicked "${node.name || `#${node.id}`}" at (${cx},${cy})`, nodeId: node.id, bbox: node.bbox };
            }
          }
        }
        if (typeof action.normX === "number" && typeof action.normY === "number") {
          const px = Math.max(1, Math.min(VIEWPORT_W - 1, Math.round((action.normX / 1000) * VIEWPORT_W)));
          const py = Math.max(1, Math.min(VIEWPORT_H - 1, Math.round((action.normY / 1000) * VIEWPORT_H)));
          await page.mouse.click(px, py);
          return {
            ok: true,
            detail: `Clicked normalized (${action.normX},${action.normY}) -> (${px},${py})`,
            bbox: { x: px - 12, y: py - 12, width: 24, height: 24 },
          };
        }
        return { ok: false, detail: "Click target missing both valid nodeId and coordinates" };
      }

      default:
        return { ok: false, detail: `Unhandled action ${action.type}` };
    }
  }

  private normalizeUrlKey(rawUrl: string): string {
    try {
      const u = new URL(rawUrl);
      return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.toLowerCase().replace(/\/+$/, "")}`;
    } catch {
      return rawUrl.trim().toLowerCase().replace(/\/+$/, "");
    }
  }

  private stableFieldSignature(n: AxInteractiveNode): string {
    const label = (n.name || "").toLowerCase().trim();
    const ph = (n.placeholder || "").toLowerCase().trim();
    const pos = !label && !ph ? `:y${Math.round(n.bbox.y / 20)}` : "";
    return `${n.frameIndex}:${n.tag}:${n.type}:${label}:${ph}${pos}`;
  }

  private buildActionKey(action: OpenBotAction, nodes: AxInteractiveNode[]): string {
    switch (action.type) {
      case "upload_file": {
        const n = nodes.find((x) => x.id === action.id);
        return `upload:${n?.frameIndex ?? 0}:${action.slot}`;
      }
      case "batch_fill":
        return `fill:${action.fields.map((f) => {
          const n = nodes.find((x) => x.id === f.id);
          return n ? this.stableFieldSignature(n) : String(f.id);
        }).join("|")}`;
      case "select_combobox": {
        const n = nodes.find((x) => x.id === action.id);
        return `combo:${n ? this.stableFieldSignature(n) : action.id}:${action.optionText}`;
      }
      case "type_tags": {
        const n = nodes.find((x) => x.id === action.id);
        return `tags:${n ? this.stableFieldSignature(n) : action.id}`;
      }
      case "check_box": {
        const n = nodes.find((x) => x.id === action.id);
        return `check:${n ? this.stableFieldSignature(n) : action.id}:${action.checked}`;
      }
      case "navigate":
        return `nav:${this.normalizeUrlKey(action.url)}`;
      case "click":
        return `click:${action.id ?? `${action.normX},${action.normY}`}:${Boolean(action.isSubmit)}`;
      default:
        return `${action.type}:${action.intent.slice(0, 40)}`;
    }
  }

  /**
   * Upgraded deterministic AXTree + Materials planner used when no LLM key is configured
   * or if an LLM call times out transiently.
   */
  private planWithDeterministicFallback(
    obs: PageObservation,
    materials: MaterialsInput,
    cred: VaultAccountInput | undefined,
    uploadedFilesCount: number,
    uploadedNodeSignatures: Set<string>,
    selectedComboSignatures: Set<string>,
    filledNodeSignatures: Set<string>,
    isAuthPage: boolean,
    fillOnly: boolean
  ): OpenBotAction {
    const inputNodes = obs.nodes.filter(
      (n) => !n.disabled && ["textbox", "combobox", "file", "checkbox"].includes(n.role)
    );

    // Handle auth form with authorized Vault credential
    if (isAuthPage && cred) {
      const pwNode = inputNodes.find((n) => n.type === "password" && !n.value);
      const emailNode = inputNodes.find(
        (n) => !n.value && (n.type === "email" || /e-?mail/i.test(`${n.name} ${n.placeholder}`))
      );
      const userNode = inputNodes.find(
        (n) => !n.value && n.type === "text" && /user|handle|nick|name/i.test(`${n.name} ${n.placeholder}`)
      );
      if (emailNode) {
        return { type: "fill_vault_secret", intent: "Fill authorized Vault email", id: emailNode.id, field: "email" };
      }
      if (userNode) {
        return { type: "fill_vault_secret", intent: "Fill authorized Vault username", id: userNode.id, field: "username" };
      }
      if (pwNode) {
        return { type: "fill_vault_secret", intent: "Fill authorized Vault password", id: pwNode.id, field: "password" };
      }
    }

    if (inputNodes.length === 0) {
      return {
        type: "abort_site",
        intent: "No submission form found",
        abortReason: "no_form",
        detail: "No interactive submission form detected on this page",
      };
    }

    // 1. File uploads (logo / screenshot — key stably by frame + slot so Dropzone label changes never trigger retries)
    const fileNode =
      uploadedFilesCount < 3
        ? inputNodes.find((n) => {
            if (n.role !== "file" || n.value) return false;
            if (/uploaded|success|✓|✔|remove file|replace (image|file)/i.test(n.name)) return false;
            const sig = `${n.name} ${n.placeholder}`.toLowerCase();
            const slot = /logo|icon|avatar|brand|favicon/i.test(sig) ? "logo" : "screenshot";
            const fileSig = `${n.frameIndex}:slot:${slot}`;
            return !uploadedNodeSignatures.has(fileSig);
          })
        : undefined;
    if (fileNode && (materials.logoUrl || materials.ogImageUrl || materials.screenshotUrls.length > 0)) {
      const sig = `${fileNode.name} ${fileNode.placeholder}`.toLowerCase();
      const slot = /logo|icon|avatar|brand|favicon/i.test(sig) ? "logo" : "screenshot";
      return {
        type: "upload_file",
        intent: `Upload ${slot} asset to "${fileNode.name || "file input"}"`,
        id: fileNode.id,
        slot,
      };
    }

    // 2. Batch-fill text/url/email/description fields (skip any field already attempted on this step!)
    const cleanTitle = materials.title.split(/\s+[—–|\-:]\s+/)[0]?.trim() || materials.title;
    const tagline = materials.slogan || materials.subtitle || cleanTitle;
    const shortDesc = materials.shortDesc || materials.subtitle || cleanTitle;
    const longDesc = materials.longDesc || shortDesc;
    const email = cred?.email || materials.contactEmail || "";

    const fields: Array<{ id: number; value: string; semanticKey?: string }> = [];
    for (const n of inputNodes) {
      if (n.role !== "textbox" || n.type === "password" || n.value.trim().length > 0) continue;
      if (filledNodeSignatures.has(this.stableFieldSignature(n))) continue;
      const sig = `${n.name} ${n.placeholder}`.toLowerCase();
      if (
        /\b(phone|mobile|whatsapp|telephone|credit card|coupon|promo|discount|affiliate|twitter|x\.com|github|youtube|linkedin|facebook|instagram|demo\s*video|app\s*store|play\s*store|apps\.apple\.com|fill this form faster|autofill|import from)\b/.test(sig) ||
        n.type === "tel"
      ) {
        continue;
      }
      if (/\b(logo\s*url|image\s*url|icon\s*url|screenshot\s*url|og\s*image)\b/.test(sig)) {
        const imgUrl = /logo|icon/.test(sig) ? materials.logoUrl || materials.ogImageUrl : materials.ogImageUrl || materials.screenshotUrls[0];
        if (imgUrl) fields.push({ id: n.id, value: imgUrl, semanticKey: "imageUrl" });
      } else if (n.type === "email" || /\b(e-?mail|contact mail)\b/.test(sig)) {
        if (email) fields.push({ id: n.id, value: email, semanticKey: "email" });
      } else if (
        (n.type === "url" || /\b(url|website|homepage|site link|product link|domain)\b|https?:\/\//.test(sig)) &&
        !/\b(twitter|x\.com|linkedin|github|youtube|facebook|instagram|video|demo)\b/.test(sig)
      ) {
        fields.push({ id: n.id, value: materials.url, semanticKey: "url" });
      } else if (/\b(tagline|slogan|headline|subtitle|one[- ]?liner|pitch)\b/.test(sig)) {
        fields.push({ id: n.id, value: tagline.slice(0, n.maxLength || 120), semanticKey: "tagline" });
      } else if (/\b(short|summary|brief|excerpt|intro)\b/.test(sig)) {
        fields.push({ id: n.id, value: shortDesc.slice(0, n.maxLength || 260), semanticKey: "shortDesc" });
      } else if (n.tag === "textarea" || /\b(desc|description|about|detail|overview|body|features|what does)\b/.test(sig)) {
        let text = n.maxLength && n.maxLength < 300 ? shortDesc : longDesc;
        const minLenMatch = sig.match(/\(\s*(\d{2,4})\s*[-–to]+\s*\d{2,5}\s*char|min(?:imum)?\s*(\d{2,4})\s*char|at\s+least\s*(\d{2,4})\s*char/i);
        const minChars = minLenMatch ? Number(minLenMatch[1] || minLenMatch[2] || minLenMatch[3]) : 0;
        if (minChars > 0 && text.length < minChars && (!n.maxLength || n.maxLength >= minChars)) {
          // Honestly compose fuller copy strictly from confirmed site materials (never invent claims)
          const sections = [
            text,
            tagline && !text.includes(tagline) ? `${cleanTitle} — ${tagline}.` : "",
            shortDesc && !text.includes(shortDesc) ? shortDesc : "",
            materials.features?.length ? `Key highlights: ${materials.features.join("; ")}.` : "",
            materials.primaryCategory ? `Category: ${materials.primaryCategory}.` : "",
            materials.pricingModel ? `Pricing: ${materials.pricingModel}.` : "",
            `Official website: ${materials.url}`,
          ].filter(Boolean);
          text = sections.join("\n\n");
        }
        fields.push({ id: n.id, value: text.slice(0, n.maxLength || 2800), semanticKey: "longDesc" });
      } else if (/\b(founder|your name|full name|author|submitter)\b/.test(sig)) {
        fields.push({ id: n.id, value: materials.founderName || cleanTitle, semanticKey: "founder" });
      } else if (/\b(categor|niche|industry)\b/.test(sig)) {
        fields.push({ id: n.id, value: materials.primaryCategory || "Developer Tools", semanticKey: "category" });
      } else if (/\b(pricing|price model)\b/.test(sig)) {
        fields.push({ id: n.id, value: materials.pricingModel || "Free", semanticKey: "pricing" });
      } else if (/\b(name|title|product|tool|app|site|brand|startup|project)\b/.test(sig)) {
        fields.push({ id: n.id, value: cleanTitle.slice(0, n.maxLength || 80), semanticKey: "name" });
      }
    }

    if (fields.length > 0) {
      return {
        type: "batch_fill",
        intent: `Fill ${fields.length} form fields from confirmed site materials`,
        fields,
      };
    }

    if (fillOnly) {
      return { type: "scroll", intent: "No empty fields left on screen", direction: "down", pixels: 0 };
    }

    // 3. Tag chips (skip already-filled tag inputs since Enter clears input text into chips)
    const tagNode = inputNodes.find(
      (n) =>
        n.role === "textbox" &&
        !n.value &&
        !filledNodeSignatures.has(this.stableFieldSignature(n)) &&
        /\b(tag|tags|keyword)\b/i.test(`${n.name} ${n.placeholder}`)
    );
    if (tagNode) {
      const tags = materials.tags?.length
        ? materials.tags.slice(0, 4)
        : cleanTitle.toLowerCase().split(/\s+/).filter((w) => w.length >= 3).slice(0, 3);
      if (tags.length > 0) {
        return { type: "type_tags", intent: `Enter product tags (${tags.join(", ")})`, id: tagNode.id, tags };
      }
    }

    // 4. Dropdowns / comboboxes (skip already interacted & optional metadata like Country/Year)
    const comboNode = inputNodes.find((n) => {
      if (n.role !== "combobox") return false;
      if (selectedComboSignatures.has(`${n.frameIndex}:${n.name || n.placeholder || n.id}`)) return false;
      if (n.value && !/^select|^choose|^pick|^--/i.test(n.value.trim())) return false;
      const sig = `${n.name} ${n.placeholder}`;
      if (/founded\s*year|\byear\b/i.test(sig)) return false;
      if (!n.required && /\b(country|state|city|region|location|employee|team\s*size|funding|revenue|stage)\b/i.test(sig)) {
        return false;
      }
      return true;
    });
    if (comboNode) {
      const sig = `${comboNode.name} ${comboNode.placeholder}`.toLowerCase();
      const optionText = /pric/i.test(sig)
        ? materials.pricingModel || "Free"
        : /platform/i.test(sig)
          ? "Web"
          : /country/i.test(sig)
            ? "United States"
            : materials.primaryCategory || "Developer Tools";
      return {
        type: "select_combobox",
        intent: `Select "${optionText}" in "${comboNode.name || "dropdown"}"`,
        id: comboNode.id,
        optionText,
      };
    }

    // 5. Consent checkboxes
    const box = inputNodes.find(
      (n) =>
        n.role === "checkbox" &&
        n.checked === false &&
        !filledNodeSignatures.has(this.stableFieldSignature(n)) &&
        /agree|terms|policy|confirm|accept|own|represent/i.test(n.name)
    );
    if (box) {
      return { type: "check_box", intent: `Check consent box "${box.name.slice(0, 50)}"`, id: box.id, checked: true };
    }

    // 6. Missing required private field (never fabricate!)
    const missingPrivate = inputNodes.find(
      (n) =>
        n.role === "textbox" &&
        !n.value &&
        n.required &&
        (n.type === "tel" || /\b(phone|mobile|whatsapp|telephone)\b/i.test(`${n.name} ${n.placeholder}`))
    );
    if (missingPrivate) {
      return {
        type: "pause_for_human",
        intent: `Pause for missing private required field "${missingPrivate.name || "Phone"}"`,
        pauseType: "missing_field",
        targetId: missingPrivate.id,
        label: `Missing required field: ${missingPrivate.name || "Phone"}`,
        missingField: missingPrivate.name || "Phone",
        instruction: `Form pre-filled, but "${missingPrivate.name || "Phone"}" is required and not in site materials. Enter it in the live browser and click Resume AI.`,
      };
    }

    // 7. Submit button (strictly inside form or explicitly submit-labeled, NEVER header nav/footer/newsletter/cancel/add-tag)
    const buttons = obs.nodes.filter(
      (n) =>
        (n.role === "button" || n.type === "submit") &&
        !n.disabled &&
        (isAuthPage || !n.inHeader) &&
        !/search|cancel|back|previous|cookie|decline|subscribe|newsletter|sponsor|advertise|auto[- ]?fill|import|upload|choose file|browse|add tag|add link|add image|add photo|add screenshot|add feature|add more|add another|add option/i.test(n.name)
    );
    const strongSubmitRe = isAuthPage
      ? /\b(submit|send|continue|next|sign up|register|log in|sign in|create account)\b/i
      : /\b(submit|publish|launch|finish|complete|continue|next|send|post|list your|add tool|add product|add site|add startup)\b/i;
    const submitLabelRe = isAuthPage
      ? strongSubmitRe
      : /\b(submit|send|publish|launch|create|post|continue|next|save|add|list|finish|complete|review)\b/i;
    const inFormPrimary = buttons.find(
      (b) => b.inForm && (b.type === "submit" || strongSubmitRe.test(b.name))
    );
    const inFormSubmit = inFormPrimary || buttons.find(
      (b) => b.inForm && submitLabelRe.test(b.name)
    );
    const fallbackSubmit = buttons.find((b) => strongSubmitRe.test(b.name));
    const submitBtn = inFormSubmit || fallbackSubmit;

    if (submitBtn) {
      return {
        type: "click",
        intent: `Submit form via "${submitBtn.name || "Submit"}"`,
        id: submitBtn.id,
        isSubmit: true,
      };
    }

    return {
      type: "pause_for_human",
      intent: "No clear submit button detected — pause for human",
      pauseType: "agent_stuck",
      label: "Submit button not found",
      instruction: "Form fields have been pre-filled. Inspect the live page and click Submit or Skip.",
    };
  }
}
