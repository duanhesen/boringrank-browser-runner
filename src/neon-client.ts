import type { AiConfigInput, BBox, MaterialsInput } from "./types.js";
import { formatAxTreeForLlm, type PageObservation } from "./axtree-som.js";
import { proxyAwareFetch } from "./http-client.js";

export const DEFAULT_NEON_MODEL = process.env.GEMINI_NEON_MODEL || "gemini-4-neon";

export type OpenBotAction =
  | {
      type: "batch_fill";
      intent: string;
      fields: Array<{ id: number; value: string; semanticKey?: string }>;
    }
  | {
      type: "fill_vault_secret";
      intent: string;
      id: number;
      field: "email" | "username" | "password";
    }
  | {
      type: "click";
      intent: string;
      id?: number;
      normX?: number; // 0-999 normalized coordinate (Gemini Computer Use)
      normY?: number; // 0-999 normalized coordinate (Gemini Computer Use)
      isSubmit?: boolean;
    }
  | {
      type: "select_combobox";
      intent: string;
      id: number;
      optionText: string;
      semanticKey?: string;
    }
  | {
      type: "type_tags";
      intent: string;
      id: number;
      tags: string[];
    }
  | {
      type: "upload_file";
      intent: string;
      id: number;
      slot: "logo" | "og" | "screenshot";
    }
  | {
      type: "check_box";
      intent: string;
      id: number;
      checked: boolean;
    }
  | {
      type: "dismiss_cookie_banner";
      intent: string;
      id?: number;
      normX?: number;
      normY?: number;
    }
  | {
      type: "scroll";
      intent: string;
      direction: "down" | "up";
      pixels?: number;
    }
  | {
      type: "navigate";
      intent: string;
      url: string;
    }
  | {
      type: "pause_for_human";
      intent: string;
      pauseType: "captcha" | "login" | "otp_2fa" | "oauth_only" | "missing_field" | "paywall" | "manual_only" | "agent_stuck";
      targetId?: number;
      targetBbox?: BBox | null;
      label: string;
      missingField?: string;
      instruction: string;
    }
  | {
      type: "abort_site";
      intent: string;
      abortReason: "paywall" | "dead" | "no_form" | "already_submitted";
      detail: string;
    }
  | {
      type: "verify_submission";
      intent: string;
      claimedReceipt?: string;
    };

export interface ResolvedModelConfig {
  provider: "gemini" | "anthropic" | "openai_compat";
  apiKey: string;
  baseUrl: string;
  model: string;
  source: "byok" | "platform_neon";
}

export function resolveModelConfig(aiConfig?: AiConfigInput): ResolvedModelConfig | null {
  if (aiConfig?.apiKey && aiConfig.apiKey.trim().length >= 6) {
    if (aiConfig.provider === "gemini") {
      return {
        provider: "gemini",
        apiKey: aiConfig.apiKey.trim(),
        baseUrl: (aiConfig.baseUrl && aiConfig.baseUrl !== "default"
          ? aiConfig.baseUrl
          : "https://generativelanguage.googleapis.com"
        ).replace(/\/$/, ""),
        model: aiConfig.model && !/gemini-2\.[05]|gemini-1\.5/i.test(aiConfig.model)
          ? aiConfig.model
          : DEFAULT_NEON_MODEL,
        source: "byok",
      };
    }
    if (aiConfig.provider === "anthropic") {
      return {
        provider: "anthropic",
        apiKey: aiConfig.apiKey.trim(),
        baseUrl: (aiConfig.baseUrl && aiConfig.baseUrl !== "default"
          ? aiConfig.baseUrl
          : "https://api.anthropic.com/v1"
        ).replace(/\/$/, ""),
        model: aiConfig.model || "claude-sonnet-4-5-20250929",
        source: "byok",
      };
    }
    const baseUrl =
      aiConfig.provider === "deepseek"
        ? "https://api.deepseek.com/v1"
        : aiConfig.provider === "openrouter"
          ? "https://openrouter.ai/api/v1"
          : aiConfig.baseUrl && aiConfig.baseUrl !== "default"
            ? aiConfig.baseUrl.replace(/\/$/, "")
            : "https://api.openai.com/v1";
    const model =
      aiConfig.model ||
      (aiConfig.provider === "deepseek"
        ? "deepseek-chat"
        : aiConfig.provider === "openrouter"
          ? "google/gemini-4-neon"
          : "gpt-4o-mini");
    return {
      provider: "openai_compat",
      apiKey: aiConfig.apiKey.trim(),
      baseUrl,
      model,
      source: "byok",
    };
  }

  const platformGeminiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (platformGeminiKey.length >= 6) {
    return {
      provider: "gemini",
      apiKey: platformGeminiKey,
      baseUrl: "https://generativelanguage.googleapis.com",
      model: DEFAULT_NEON_MODEL,
      source: "platform_neon",
    };
  }

  return null;
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) return fenced[1].trim();
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  return trimmed;
}

/**
 * Call Gemini 4 Neon (or BYOK provider) for multimodal structured JSON output.
 * Uses `thinking_level: "low"` by default on Gemini 4 Neon for fast, accurate execution.
 */
export async function completeMultimodalJson<T>(input: {
  aiConfig?: AiConfigInput;
  systemPrompt: string;
  userPrompt: string;
  images?: Array<{ base64: string; mimeType?: "image/jpeg" | "image/png" }>;
  thinkingLevel?: "low" | "medium" | "high";
  timeoutMs?: number;
}): Promise<{ data: T; model: string; provider: string } | null> {
  const resolved = resolveModelConfig(input.aiConfig);
  if (!resolved) return null;

  const timeoutMs = input.timeoutMs ?? 28_000;
  const thinkingLevel = input.thinkingLevel ?? "low";
  const images = (input.images || []).filter((img) => Boolean(img.base64));

  if (resolved.provider === "gemini") {
    // 1. Primary: Modern Gemini v1 Interactions API (`gemini-4-neon` + `thinking_level` + JSON response_format)
    const interactionsInput: Array<Record<string, unknown>> = [{ type: "text", text: input.userPrompt }];
    for (const img of images) {
      interactionsInput.push({
        type: "image",
        data: img.base64,
        mime_type: img.mimeType || "image/jpeg",
      });
    }

    try {
      const iRes = await proxyAwareFetch(`${resolved.baseUrl}/v1/interactions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": resolved.apiKey,
        },
        body: JSON.stringify({
          model: resolved.model,
          system_instruction: input.systemPrompt,
          input: interactionsInput,
          generation_config: {
            temperature: 0.1,
            thinking_level: thinkingLevel,
          },
          response_format: {
            type: "text",
            mime_type: "application/json",
          },
          store: false,
        }),
        timeoutMs,
      });

      if (iRes.ok) {
        const body = iRes.json<{
          output_text?: string;
          outputs?: Array<{ type?: string; text?: string }>;
          steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
        }>();
        let rawText = body.output_text || "";
        if (!rawText && Array.isArray(body.outputs)) {
          rawText = body.outputs
            .filter((o) => o.type === "text" && typeof o.text === "string")
            .map((o) => o.text || "")
            .join("");
        }
        if (!rawText && Array.isArray(body.steps)) {
          rawText = body.steps
            .filter((s) => s.type === "model_output")
            .flatMap((s) => s.content || [])
            .filter((c) => c.type === "text")
            .map((c) => c.text || "")
            .join("");
        }
        if (rawText) {
          return {
            data: JSON.parse(stripJsonFence(rawText)) as T,
            model: resolved.model,
            provider: "gemini-interactions",
          };
        }
      }
    } catch {
      // Fall through cleanly to v1beta generateContent endpoint
    }

    // 2. Fallback: Gemini v1beta generateContent (`thinkingConfig.thinkingLevel`)
    try {
      const parts: Array<Record<string, unknown>> = [{ text: input.userPrompt }];
      for (const img of images) {
        parts.push({
          inline_data: {
            mime_type: img.mimeType || "image/jpeg",
            data: img.base64,
          },
        });
      }
      const gRes = await proxyAwareFetch(
        `${resolved.baseUrl}/v1beta/models/${encodeURIComponent(resolved.model)}:generateContent?key=${encodeURIComponent(resolved.apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: input.systemPrompt }] },
            contents: [{ role: "user", parts }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: "application/json",
              thinkingConfig: { thinkingLevel: thinkingLevel.toUpperCase() },
            },
          }),
          timeoutMs,
        }
      );
      if (gRes.ok) {
        const body = gRes.json<{
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        }>();
        const rawText = body.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
        if (rawText) {
          return {
            data: JSON.parse(stripJsonFence(rawText)) as T,
            model: resolved.model,
            provider: "gemini-generateContent",
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  if (resolved.provider === "anthropic") {
    try {
      const content: Array<Record<string, unknown>> = [];
      for (const img of images) {
        content.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType || "image/jpeg", data: img.base64 },
        });
      }
      content.push({ type: "text", text: `${input.userPrompt}\n\nRespond strictly with valid JSON only.` });
      const res = await proxyAwareFetch(`${resolved.baseUrl}/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": resolved.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: resolved.model,
          max_tokens: 1400,
          temperature: 0.1,
          system: input.systemPrompt,
          messages: [{ role: "user", content }],
        }),
        timeoutMs,
      });
      if (!res.ok) return null;
      const body = res.json<{ content?: Array<{ type: string; text?: string }> }>();
      const rawText = body.content?.filter((c) => c.type === "text").map((c) => c.text || "").join("") || "";
      if (!rawText) return null;
      return { data: JSON.parse(stripJsonFence(rawText)) as T, model: resolved.model, provider: "anthropic" };
    } catch {
      return null;
    }
  }

  // OpenAI / DeepSeek / OpenRouter / OpenAI-compatible
  try {
    const userContent: unknown =
      images.length > 0 && resolved.baseUrl.indexOf("deepseek.com") === -1
        ? [
            { type: "text", text: input.userPrompt },
            ...images.map((img) => ({
              type: "image_url",
              image_url: { url: `data:${img.mimeType || "image/jpeg"};base64,${img.base64}`, detail: "low" },
            })),
          ]
        : input.userPrompt;
    const res = await proxyAwareFetch(`${resolved.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resolved.apiKey}`,
      },
      body: JSON.stringify({
        model: resolved.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: input.systemPrompt },
          { role: "user", content: userContent },
        ],
      }),
      timeoutMs,
    });
    if (!res.ok) return null;
    const body = res.json<{ choices?: Array<{ message?: { content?: string } }> }>();
    const rawText = body.choices?.[0]?.message?.content || "";
    if (!rawText) return null;
    return { data: JSON.parse(stripJsonFence(rawText)) as T, model: resolved.model, provider: "openai_compat" };
  } catch {
    return null;
  }
}

export interface ComputerUseToolAction {
  name: string;
  intent: string;
  x?: number; // 0-999 normalized
  y?: number; // 0-999 normalized
  text?: string;
  pressEnter?: boolean;
  url?: string;
  direction?: "up" | "down";
  magnitude?: number;
}

/**
 * Native Gemini 4 Neon Computer Use (`computer_use` / `ENVIRONMENT_BROWSER`).
 * Returns normalized 0-999 coordinates + explicit `intent` directly from Neon's GUI grounding head.
 */
export async function callNeonComputerUse(input: {
  aiConfig?: AiConfigInput;
  goalPrompt: string;
  screenshotBase64: string;
  currentUrl: string;
  timeoutMs?: number;
}): Promise<{ actions: ComputerUseToolAction[]; modelText: string; model: string } | null> {
  const resolved = resolveModelConfig(input.aiConfig);
  if (!resolved || resolved.provider !== "gemini") return null;

  const timeoutMs = input.timeoutMs ?? 25_000;

  // 1. Interactions API native Computer Use (`type: "computer_use", environment: "browser"`)
  try {
    const res = await proxyAwareFetch(`${resolved.baseUrl}/v1/interactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": resolved.apiKey,
      },
      body: JSON.stringify({
        model: resolved.model,
        input: [
          {
            type: "text",
            text: `${input.goalPrompt}\nCurrent URL: ${input.currentUrl}\nNEVER attempt to solve or bypass any CAPTCHA/Turnstile/bot verification or pay money; if you see a CAPTCHA, OAuth-only login, 2FA, or paywall, do not click it — reply in text explaining why human takeover is needed.`,
          },
          {
            type: "image",
            data: input.screenshotBase64,
            mime_type: "image/jpeg",
          },
        ],
        tools: [
          {
            type: "computer_use",
            environment: "browser",
            enable_prompt_injection_detection: true,
          },
        ],
        generation_config: {
          thinking_level: "low",
        },
        store: false,
      }),
      timeoutMs,
    });

    if (res.ok) {
      const body = res.json<{
        output_text?: string;
        outputs?: Array<{
          type?: string;
          name?: string;
          arguments?: Record<string, unknown>;
          text?: string;
        }>;
        steps?: Array<{
          type?: string;
          name?: string;
          arguments?: Record<string, unknown>;
          content?: Array<{
            type?: string;
            text?: string;
            name?: string;
            arguments?: Record<string, unknown>;
          }>;
        }>;
      }>();
      const actions: ComputerUseToolAction[] = [];
      let modelText = body.output_text || "";
      const pushToolCall = (name: string, args: Record<string, unknown> = {}) => {
        actions.push({
          name,
          intent: String(args.intent || `${name} via Neon Computer Use`),
          x: typeof args.x === "number" ? args.x : undefined,
          y: typeof args.y === "number" ? args.y : undefined,
          text: typeof args.text === "string" ? args.text : undefined,
          pressEnter: Boolean(args.press_enter),
          url: typeof args.url === "string" ? args.url : undefined,
          direction: args.direction === "up" ? "up" : args.direction === "down" ? "down" : undefined,
          magnitude: typeof args.magnitude === "number" ? args.magnitude : undefined,
        });
      };

      for (const out of body.outputs || []) {
        if ((out.type === "function_call" || out.type === "tool_call") && out.name) {
          pushToolCall(out.name, out.arguments);
        } else if (out.type === "text" && out.text && !modelText) {
          modelText += out.text;
        }
      }
      for (const step of body.steps || []) {
        if ((step.type === "function_call" || step.type === "tool_call") && step.name) {
          pushToolCall(step.name, step.arguments);
        } else if (step.type === "model_output") {
          for (const c of step.content || []) {
            if ((c.type === "function_call" || c.type === "tool_call") && c.name) {
              pushToolCall(c.name, c.arguments);
            } else if (c.type === "text" && c.text && !modelText) {
              modelText += c.text;
            }
          }
        }
      }
      if (actions.length > 0 || modelText) {
        return { actions, modelText, model: resolved.model };
      }
    }
  } catch {
    // Fallback to v1beta generateContent computer_use
  }

  // 2. Fallback: v1beta generateContent with `tools: [{ computer_use: { environment: "ENVIRONMENT_BROWSER" } }]`
  try {
    const res = await proxyAwareFetch(
      `${resolved.baseUrl}/v1beta/models/${encodeURIComponent(resolved.model)}:generateContent?key=${encodeURIComponent(resolved.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { text: `${input.goalPrompt}\nCurrent URL: ${input.currentUrl}` },
                { inline_data: { mime_type: "image/jpeg", data: input.screenshotBase64 } },
              ],
            },
          ],
          tools: [{ computer_use: { environment: "ENVIRONMENT_BROWSER" } }],
          generationConfig: {
            thinkingConfig: { thinkingLevel: "LOW" },
          },
        }),
        timeoutMs,
      }
    );
    if (!res.ok) return null;
    const body = res.json<{
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name?: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    }>();
    const parts = body.candidates?.[0]?.content?.parts || [];
    const actions: ComputerUseToolAction[] = [];
    let modelText = "";
    for (const p of parts) {
      if (p.functionCall?.name) {
        const args = p.functionCall.args || {};
        actions.push({
          name: p.functionCall.name,
          intent: String(args.intent || `${p.functionCall.name} via Neon Computer Use`),
          x: typeof args.x === "number" ? args.x : undefined,
          y: typeof args.y === "number" ? args.y : undefined,
          text: typeof args.text === "string" ? args.text : undefined,
          pressEnter: Boolean(args.press_enter),
          url: typeof args.url === "string" ? args.url : undefined,
        });
      } else if (p.text) {
        modelText += p.text;
      }
    }
    return actions.length > 0 || modelText ? { actions, modelText, model: resolved.model } : null;
  } catch {
    return null;
  }
}

/**
 * Dual-Engine OpenBot Step Planner:
 * 1) Uses Gemini 4 Neon multimodal SoM + AXTree JSON planning (fast batch_fill, comboboxes, tags, file uploads, vault secrets).
 * 2) When stagnant or when the visual UI has custom unindexed widgets, invokes native Gemini 4 Neon Computer Use (0-999 coordinates)
 *    and maps coordinates onto either matching `data-br-node` ID or direct pixel click!
 */
export async function planOpenBotActionWithNeon(input: {
  aiConfig?: AiConfigInput;
  materials: MaterialsInput;
  targetDomain: string;
  obs: PageObservation;
  recentHistory: string[];
  hasVaultAccount: boolean;
  hasLogo: boolean;
  hasScreenshot: boolean;
  stagnantSteps: number;
  viewportW: number;
  viewportH: number;
}): Promise<{ action: OpenBotAction; model: string; engine: "neon_som" | "neon_computer_use" } | null> {
  const systemPrompt = `You are BoringRank OpenBot, an honest autonomous web directory submission agent powered by Gemini 4 Neon.
Your goal is to truthfully navigate to the directory's submission form, sign up/log in ONLY if authorized Vault credentials exist, fill the product materials, upload logo/screenshot if asked, and submit.

STRICT RULES:
1. Prefer "batch_fill" to fill multiple empty text/url/email/tagline/description fields in ONE step.
2. NEVER invent private details missing from materials (phone number, credit card, tax ID). Emit "pause_for_human" with pauseType="missing_field".
3. NEVER click, solve, or bypass any CAPTCHA / Cloudflare Turnstile / reCAPTCHA / hCaptcha. Emit "pause_for_human" with pauseType="captcha".
4. NEVER pay money or click checkout/Stripe pay buttons. If paid-only with no free tier, emit "abort_site" with abortReason="paywall". If a free tier/plan exists alongside paid tiers, select the FREE tier!
5. NEVER click footer/newsletter/social links as if they were form submit buttons.
6. If a cookie banner blocks the form, emit "dismiss_cookie_banner".
7. For custom dropdowns/comboboxes (Radix/MUI/HeadlessUI/select), emit "select_combobox".
8. For tag/chip inputs, emit "type_tags".
9. For file upload inputs, emit "upload_file" with slot="logo" (for logo/icon/avatar) or slot="screenshot" (for preview/screenshot/cover) or slot="og".
10. When an auth form is shown and hasVaultAccount=true, use "fill_vault_secret" (field="email"|"username"|"password") rather than writing placeholder secrets. If OAuth-only or 2FA/OTP is shown, emit "pause_for_human".
11. When all visible required fields on the current step are filled, emit "click" with isSubmit=true on the actual form Submit/Next/Continue button. You may provide node "id" AND/OR normalized 0-999 coordinates ("normX", "normY").
12. If the page clearly says submission succeeded or asks to verify email, emit "verify_submission".

Reply STRICTLY as a single JSON object matching ONE of:
- {"type":"dismiss_cookie_banner","intent":"...","id":12}
- {"type":"batch_fill","intent":"...","fields":[{"id":1,"value":"...","semanticKey":"url|name|email|tagline|shortDesc|longDesc|category|pricing"}]}
- {"type":"fill_vault_secret","intent":"...","id":3,"field":"email|username|password"}
- {"type":"select_combobox","intent":"...","id":5,"optionText":"Developer Tools","semanticKey":"category|pricing|platform"}
- {"type":"type_tags","intent":"...","id":6,"tags":["ai","saas","tools"]}
- {"type":"upload_file","intent":"...","id":7,"slot":"logo|og|screenshot"}
- {"type":"check_box","intent":"...","id":8,"checked":true}
- {"type":"click","intent":"...","id":9,"normX":500,"normY":700,"isSubmit":true}
- {"type":"scroll","intent":"...","direction":"down|up","pixels":450}
- {"type":"navigate","intent":"...","url":"https://..."}
- {"type":"pause_for_human","intent":"...","pauseType":"captcha|login|otp_2fa|oauth_only|missing_field|paywall|manual_only|agent_stuck","targetId":9,"label":"...","missingField":"...","instruction":"..."}
- {"type":"abort_site","intent":"...","abortReason":"paywall|dead|no_form|already_submitted","detail":"..."}
- {"type":"verify_submission","intent":"...","claimedReceipt":"..."}`;

  const userPrompt = JSON.stringify({
    targetDomain: input.targetDomain,
    hasVaultAccount: input.hasVaultAccount,
    hasLogoAsset: input.hasLogo,
    hasScreenshotAsset: input.hasScreenshot,
    materials: {
      url: input.materials.url,
      title: input.materials.title,
      subtitle: input.materials.subtitle,
      slogan: input.materials.slogan,
      shortDesc: input.materials.shortDesc,
      longDesc: input.materials.longDesc.slice(0, 1200),
      features: input.materials.features.slice(0, 6),
      pricingModel: input.materials.pricingModel,
      contactEmail: input.materials.contactEmail,
      founderName: input.materials.founderName || input.materials.title,
      primaryCategory: input.materials.primaryCategory || "Developer Tools",
      tags: input.materials.tags?.slice(0, 6) || [],
    },
    recentHistory: input.recentHistory.slice(-6),
    page: formatAxTreeForLlm(input.obs),
  });

  // If stagnant >= 1 or very few AXTree nodes were indexed on a visual page, try native Neon Computer Use directly!
  const needsVisualComputerUse =
    (input.stagnantSteps >= 1 || input.obs.nodes.length <= 2) && Boolean(input.obs.cleanJpegBase64);

  if (needsVisualComputerUse && input.obs.cleanJpegBase64) {
    const cu = await callNeonComputerUse({
      aiConfig: input.aiConfig,
      goalPrompt: `Submit ${input.materials.title || input.materials.url} (${input.materials.url}) to ${input.targetDomain}. Recent history: ${input.recentHistory.slice(-3).join("; ")}. Choose the next single visual browser action (click/type/scroll) to advance submission.`,
      screenshotBase64: input.obs.cleanJpegBase64,
      currentUrl: input.obs.url,
    });
    if (cu && cu.actions.length > 0) {
      const first = cu.actions[0];
      const mapCoordsToNode = (nx?: number, ny?: number) => {
        if (typeof nx !== "number" || typeof ny !== "number") return undefined;
        const px = Math.round((nx / 1000) * input.viewportW);
        const py = Math.round((ny / 1000) * input.viewportH);
        return input.obs.nodes.find(
          (n) => px >= n.bbox.x - 8 && px <= n.bbox.x + n.bbox.width + 8 && py >= n.bbox.y - 8 && py <= n.bbox.y + n.bbox.height + 8
        );
      };

      if (first.name === "click" || first.name === "double_click") {
        const hitNode = mapCoordsToNode(first.x, first.y);
        const looksSubmit = /submit|publish|launch|send|create|post|continue|next|finish/i.test(
          `${first.intent} ${hitNode?.name || ""}`
        );
        return {
          action: {
            type: "click",
            intent: first.intent,
            id: hitNode?.id,
            normX: first.x,
            normY: first.y,
            isSubmit: looksSubmit,
          },
          model: cu.model,
          engine: "neon_computer_use",
        };
      }
      if (first.name === "type" && first.text) {
        const hitNode = mapCoordsToNode(first.x, first.y);
        if (hitNode) {
          return {
            action: {
              type: "batch_fill",
              intent: first.intent,
              fields: [{ id: hitNode.id, value: first.text }],
            },
            model: cu.model,
            engine: "neon_computer_use",
          };
        }
      }
      if (first.name === "scroll") {
        return {
          action: {
            type: "scroll",
            intent: first.intent,
            direction: first.direction || "down",
            pixels: first.magnitude || 450,
          },
          model: cu.model,
          engine: "neon_computer_use",
        };
      }
      if (first.name === "navigate" && first.url) {
        return {
          action: {
            type: "navigate",
            intent: first.intent,
            url: first.url,
          },
          model: cu.model,
          engine: "neon_computer_use",
        };
      }
    }
  }

  const res = await completeMultimodalJson<OpenBotAction>({
    aiConfig: input.aiConfig,
    systemPrompt,
    userPrompt,
    images: input.obs.somJpegBase64 ? [{ base64: input.obs.somJpegBase64, mimeType: "image/jpeg" }] : [],
    thinkingLevel: input.stagnantSteps >= 1 ? "medium" : "low",
  });

  if (!res?.data?.type) return null;
  return {
    action: {
      ...res.data,
      intent: res.data.intent || `Execute ${res.data.type}`,
    } as OpenBotAction,
    model: res.model,
    engine: "neon_som",
  };
}
