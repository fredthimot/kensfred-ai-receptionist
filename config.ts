/**
 * Centralized configuration.
 *
 * ALL environment access happens here — no other module reads process.env.
 * Config is read once at startup, validated, and frozen. In production, missing
 * REQUIRED variables cause an immediate, descriptive crash (fail-fast) rather
 * than a confusing runtime error deep in a request.
 *
 * See .env.example for the full list with descriptions and placeholders.
 */

export type NodeEnv = "development" | "production" | "test";

export interface AppConfig {
  env: NodeEnv;
  isProd: boolean;
  /** Port the HTTP server binds to. Hosting platforms inject PORT. */
  port: number;
  /** Public base URL of this app (used in emails/SMS links, webhooks). */
  appBaseUrl: string;

  /** Postgres (or other) connection string. Empty => in-memory repos. */
  databaseUrl: string;

  auth: {
    /** Secret used to sign/scope sessions. MUST be set & strong in prod. */
    sessionSecret: string;
    /** Session lifetime in milliseconds. */
    sessionTtlMs: number;
  };

  /** AI phone-agent provider. Default integration is Vapi (see Step 3). */
  agentProvider: {
    kind: "vapi" | "retell";
    apiKey: string;
    /** Webhook URL the provider posts call events to (Step 6 ingestion). */
    webhookUrl: string;
  };

  /** LLM used for call summaries (Step 6) and prompt tooling. */
  anthropic: {
    apiKey: string;
    model: string;
  };

  /** Transactional email (Step 5). */
  email: {
    apiKey: string;
    from: string;
  };

  /** SMS (Step 5 + Step 7 fallback). */
  sms: {
    accountSid: string;
    authToken: string;
    from: string;
  };
}

/** Missing-variable accumulator so we report ALL problems at once. */
class ConfigError extends Error {
  constructor(missing: string[]) {
    super(
      `Missing required environment variable(s): ${missing.join(", ")}.\n` +
      `Set them in your hosting platform (see .env.example). ` +
      `The app cannot start safely without them in production.`
    );
    this.name = "ConfigError";
  }
}

function str(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback ?? "";
  return v;
}
function int(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

let _config: AppConfig | null = null;

/**
 * Build and validate config. Call once at startup.
 * In production, throws ConfigError listing every missing required var.
 * In development/test, missing vars are tolerated (features degrade to mocks).
 */
export function loadConfig(): AppConfig {
  if (_config) return _config;

  const env = (process.env.NODE_ENV as NodeEnv) || "development";
  const isProd = env === "production";

  const cfg: AppConfig = {
    env,
    isProd,
    port: int("PORT", 3000),
    appBaseUrl: str("APP_BASE_URL", "http://localhost:3000"),
    databaseUrl: str("DATABASE_URL"),
    auth: {
      sessionSecret: str("SESSION_SECRET"),
      sessionTtlMs: int("SESSION_TTL_MS", 1000 * 60 * 60 * 24 * 7),
    },
    agentProvider: {
      kind: (str("AGENT_PROVIDER", "vapi") as "vapi" | "retell"),
      apiKey: str("AGENT_PROVIDER_API_KEY") || str("VAPI_API_KEY") || str("RETELL_API_KEY"),
      webhookUrl: str("AGENT_WEBHOOK_URL", str("APP_BASE_URL", "http://localhost:3000") + "/api/webhooks/calls"),
    },
    anthropic: {
      apiKey: str("ANTHROPIC_API_KEY"),
      model: str("ANTHROPIC_MODEL", "claude-sonnet-4-20250514"),
    },
    email: {
      apiKey: str("RESEND_API_KEY"),
      from: str("EMAIL_FROM", "Receptionist <onboarding@example.com>"),
    },
    sms: {
      accountSid: str("TWILIO_ACCOUNT_SID"),
      authToken: str("TWILIO_AUTH_TOKEN"),
      from: str("TWILIO_FROM_NUMBER"),
    },
  };

  // Required only in production. In dev/test, absence falls back to mocks.
  if (isProd) {
    const missing: string[] = [];
    if (!cfg.auth.sessionSecret || cfg.auth.sessionSecret.length < 32) missing.push("SESSION_SECRET (min 32 chars)");
    if (!cfg.databaseUrl) missing.push("DATABASE_URL");
    if (!cfg.agentProvider.apiKey) missing.push("AGENT_PROVIDER_API_KEY (or VAPI_API_KEY)");
    if (!cfg.anthropic.apiKey) missing.push("ANTHROPIC_API_KEY");
    if (!cfg.email.apiKey) missing.push("RESEND_API_KEY");
    if (!cfg.sms.accountSid || !cfg.sms.authToken || !cfg.sms.from) missing.push("TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER");
    if (missing.length) throw new ConfigError(missing);
  }

  _config = Object.freeze(cfg);
  return _config;
}

/** Which optional integrations are configured (drives mock-vs-real wiring). */
export function featureFlags(cfg: AppConfig) {
  return {
    persistence: !!cfg.databaseUrl,
    agent: !!cfg.agentProvider.apiKey,
    summaries: !!cfg.anthropic.apiKey,
    email: !!cfg.email.apiKey,
    sms: !!(cfg.sms.accountSid && cfg.sms.authToken && cfg.sms.from),
  };
}
