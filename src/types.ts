import { z } from "zod";

export type BrowserRunStatus =
  | "queued"
  | "running"
  | "paused_human"
  | "pending_email"
  | "submitted"
  | "already_submitted"
  | "paid_required"
  | "skipped"
  | "failed";

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserAgentStepEvent {
  stepIndex: number;
  ts: string;
  intent: string;
  action: string;
  targetNodeId?: string | null;
  targetBbox?: BBox | null;
  status: "ok" | "retry" | "paused" | "error";
  detail?: string;
  durationMs?: number;
}

export interface BrowserWsTokenPayload {
  runId: string;
  tabId: string;
  workspaceId: string;
  siteId: string;
  exp: number;
}

export interface GeneratedCredentialRecord {
  targetDomain: string;
  email: string;
  username?: string;
  password: string;
  purpose: string;
}

export interface BrowserRunWebhookPayload {
  runId: string;
  siteId: string;
  submissionId: string;
  workspaceId: string;
  tabId?: string | null;
  status: BrowserRunStatus;
  reason?: string | null;
  finalUrl?: string | null;
  liveUrl?: string | null;
  receiptVerdict?: string | null;
  steps?: BrowserAgentStepEvent[];
  filledFields?: Record<string, string>;
  screenshotBase64?: string | null;
  screenshotContentType?: string | null;
  htmlSnapshot?: string | null;
  generatedCredential?: GeneratedCredentialRecord | null;
  timestamp: string;
}

export const MaterialsSchema = z.object({
  url: z.string().url(),
  title: z.string().default(""),
  subtitle: z.string().default(""),
  slogan: z.string().default(""),
  shortDesc: z.string().default(""),
  longDesc: z.string().default(""),
  features: z.array(z.string()).default([]),
  pricingModel: z.string().default("Free"),
  contactEmail: z.string().default(""),
  founderName: z.string().optional().default(""),
  primaryCategory: z.string().optional().default("Developer Tools"),
  tags: z.array(z.string()).optional().default([]),
  ogImageUrl: z.string().optional().default(""),
  logoUrl: z.string().optional().default(""),
  screenshotUrls: z.array(z.string()).default([]),
});

export const AiConfigSchema = z
  .object({
    provider: z.enum(["openai", "anthropic", "gemini", "deepseek", "openrouter", "openai_compat"]),
    apiKey: z.string().min(6),
    baseUrl: z.string().optional(),
    model: z.string().optional(),
  })
  .optional();

export const VaultAccountSchema = z
  .object({
    email: z.string().min(3),
    password: z.string().min(1),
    username: z.string().optional(),
    purpose: z.string().optional(),
    targetDomain: z.string().optional(),
    isolated: z.boolean().optional(),
  })
  .optional();

export type CredentialPolicy = "per_domain_isolated" | "dedicated_vault" | "no_account";

export const AsyncRunRequestSchema = z.object({
  runId: z.string().min(1).optional(),
  workspaceId: z.string().min(1),
  siteId: z.string().min(1),
  submissionId: z.string().min(1),
  siteDomain: z.string().min(3),
  targetDomain: z.string().min(3),
  submitUrl: z.string().optional(),
  webhookUrl: z.string().url().optional(),
  maxSteps: z.number().int().min(3).max(20).optional().default(16),
  credentialPolicy: z.enum(["per_domain_isolated", "dedicated_vault", "no_account"]).optional().default("per_domain_isolated"),
  materials: MaterialsSchema,
  aiConfig: AiConfigSchema,
  vaultAccount: VaultAccountSchema,
});

export type MaterialsInput = z.infer<typeof MaterialsSchema>;
export type AiConfigInput = z.infer<typeof AiConfigSchema>;
export type VaultAccountInput = z.infer<typeof VaultAccountSchema>;
export type AsyncRunRequest = z.infer<typeof AsyncRunRequestSchema>;

export const WsUplinkCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("mousemove"), x: z.number(), y: z.number() }),
  z.object({ type: z.literal("mousedown"), x: z.number(), y: z.number(), button: z.enum(["left", "right", "middle"]).optional() }),
  z.object({ type: z.literal("mouseup"), x: z.number(), y: z.number(), button: z.enum(["left", "right", "middle"]).optional() }),
  z.object({ type: z.literal("click"), x: z.number(), y: z.number(), button: z.enum(["left", "right", "middle"]).optional() }),
  z.object({ type: z.literal("dblclick"), x: z.number(), y: z.number() }),
  z.object({ type: z.literal("wheel"), x: z.number().optional(), y: z.number().optional(), deltaX: z.number().optional(), deltaY: z.number() }),
  z.object({ type: z.literal("keydown"), key: z.string().min(1) }),
  z.object({ type: z.literal("keyup"), key: z.string().min(1) }),
  z.object({ type: z.literal("key"), key: z.string().min(1) }),
  z.object({ type: z.literal("type"), text: z.string() }),
  z.object({ type: z.literal("paste"), text: z.string() }),
  z.object({ type: z.literal("goto"), url: z.string().min(1) }),
  z.object({ type: z.literal("back") }),
  z.object({ type: z.literal("reload") }),
  z.object({ type: z.literal("pause"), reason: z.string().optional() }),
  z.object({
    type: z.literal("resume"),
    action: z.enum(["continue_ai", "fill_and_continue", "manual_submitted_verify", "skip"]).optional().default("continue_ai"),
    customValue: z.string().optional(),
    note: z.string().optional(),
  }),
  z.object({ type: z.literal("autofill") }),
  z.object({ type: z.literal("skip"), note: z.string().optional() }),
]);

export type WsUplinkCommand = z.infer<typeof WsUplinkCommandSchema>;

export type WsDownlinkMessage =
  | {
      type: "frame";
      dataBase64: string;
      width: number;
      height: number;
      url?: string;
      title?: string;
      fps?: number;
      ts: number;
    }
  | {
      type: "step";
      step: BrowserAgentStepEvent;
    }
  | {
      type: "status";
      runId: string;
      tabId: string;
      status: BrowserRunStatus;
      reason?: string | null;
      receiptVerdict?: string | null;
      finalUrl?: string | null;
      targetBbox?: BBox | null;
      filledFields?: Record<string, string>;
      pausedByHuman?: boolean;
      ts: number;
    }
  | {
      type: "hello";
      runId: string;
      tabId: string;
      status: BrowserRunStatus;
      url: string;
      viewportWidth: number;
      viewportHeight: number;
      steps: BrowserAgentStepEvent[];
      filledFields: Record<string, string>;
      reason?: string | null;
      targetBbox?: BBox | null;
      ts: number;
    }
  | {
      type: "error";
      message: string;
      ts: number;
    };
