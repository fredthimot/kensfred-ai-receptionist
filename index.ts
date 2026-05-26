/**
 * Server entry point. Single start command: `node dist/server/index.js`
 * (or `npm start`). Binds to 0.0.0.0:$PORT — no hard-coded localhost.
 *
 * Wiring is driven by config feature flags: when a provider's keys are present
 * the real adapter is used; otherwise the in-memory / heuristic fallback keeps
 * the app bootable (useful for staging and first deploys).
 */

import express from "express";
import { loadConfig, featureFlags } from "../config/config";
import { logger } from "../config/logger";
import {
  asyncRoute, errorMiddleware, notFoundMiddleware, requestLogging,
  installProcessGuards, instrument,
} from "../config/errors";

// Domain modules (Steps 2–9)
import { AccountService, SessionService, PermissionService, SessionTokenVerifier, AuthController, mountAuth,
  InMemoryUserRepository, InMemoryMembershipRepository, InMemorySessionRepository, InMemoryPasswordResetRepository } from "../auth";
import { CallLogService, InMemoryCallLogRepository, HeuristicSummarizer, ClaudeSummarizer, mountCallLogs } from "../calls";
import { CallHistoryController, mountCallHistoryApi } from "../api";
import { ResendEmailTransport, TwilioSmsTransport, ConsoleEmailTransport, ConsoleSmsTransport } from "../notify";

export function buildApp() {
  const cfg = loadConfig();
  const flags = featureFlags(cfg);
  const log = logger();
  log.info("Booting AI Receptionist API", { env: cfg.env, features: flags });

  // --- wiring: real services when configured, fallbacks otherwise ---------
  const summarizer = flags.summaries
    ? new ClaudeSummarizer({ apiKey: cfg.anthropic.apiKey, model: cfg.anthropic.model })
    : new HeuristicSummarizer();

  const emailTransport = flags.email
    ? new ResendEmailTransport({ apiKey: cfg.email.apiKey, from: cfg.email.from })
    : new ConsoleEmailTransport();
  const smsTransport = flags.sms
    ? new TwilioSmsTransport({ accountSid: cfg.sms.accountSid, authToken: cfg.sms.authToken, from: cfg.sms.from })
    : new ConsoleSmsTransport();

  // NOTE: in-memory repos are used until DATABASE_URL-backed repos are wired.
  // They implement the same interfaces, so swapping is local to this block.
  const users = new InMemoryUserRepository();
  const memberships = new InMemoryMembershipRepository();
  const sessionsRepo = new InMemorySessionRepository();
  const resets = new InMemoryPasswordResetRepository();
  const callRepo = new InMemoryCallLogRepository();
  if (!flags.persistence) log.warn("No DATABASE_URL set — using in-memory storage (data is NOT durable).");

  const accounts = new AccountService(users, resets, sessionsRepo);
  const sessions = new SessionService(sessionsRepo, cfg.auth.sessionTtlMs);
  const permissions = new PermissionService(memberships);
  const verifier = new SessionTokenVerifier(sessions, permissions);
  const callSvc = new CallLogService(callRepo, summarizer);

  const authController = new AuthController(accounts, sessions, permissions, {
    sendResetEmail: async (email, token) => {
      await instrument("auth.send_reset_email", { email }, async () => {
        const link = `${cfg.appBaseUrl}/reset?token=${encodeURIComponent(token)}`;
        await emailTransport.send({ to: email, subject: "Reset your password", text: `Reset your password: ${link}` });
      });
    },
  });
  const callHistory = new CallHistoryController(callSvc, verifier);

  // --- express app --------------------------------------------------------
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true); // correct client IPs behind a platform proxy
  app.use(express.json({ limit: "1mb" }));
  app.use(requestLogging());

  // Health & readiness (platforms ping these).
  app.get("/healthz", (_req, res) => res.json({ ok: true, status: "healthy" }));
  app.get("/readyz", (_req, res) => res.json({ ok: true, features: flags }));

  // Auth (Step 9)
  mountAuth(app, authController);

  // Call ingestion webhook (Step 6). Provider posts here; we instrument it.
  app.post("/api/webhooks/calls/:businessId", asyncRoute(async (req, res) => {
    const out = await instrument("calls.ingest", { businessId: req.params.businessId }, async () => {
      const { parseProviderWebhook } = await import("../calls/routes");
      const raw = parseProviderWebhook(req.body);
      return callSvc.ingest(req.params.businessId, raw);
    });
    res.status(out.deduped ? 200 : 201).json({ ok: true, deduped: out.deduped, id: out.log.id });
  }));

  // Secured call-history read API (Step 8)
  mountCallHistoryApi(app, callSvc, verifier);

  // NOTE: dashboard settings routes (Step 4) mount here once its service is
  // instantiated with a persistence-backed business repository:
  //   mountDashboard(app, dashboardService);

  app.use(notFoundMiddleware);
  app.use(errorMiddleware(cfg.isProd));
  return { app, cfg, log };
}

export function start() {
  installProcessGuards();
  const { app, cfg, log } = buildApp();
  // Bind to 0.0.0.0 so the container/platform can route to us.
  const server = app.listen(cfg.port, "0.0.0.0", () => {
    log.info(`Listening`, { port: cfg.port, url: cfg.appBaseUrl });
  });
  // Graceful shutdown on platform signals.
  const shutdown = (sig: string) => {
    log.info("Shutting down", { signal: sig });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  return server;
}

// Start when run directly (node dist/server/index.js).
// Using require.main works under CommonJS output.
declare const require: any;
declare const module: any;
if (typeof require !== "undefined" && require.main === module) {
  start();
}
