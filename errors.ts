/**
 * Production error handling for critical flows (auth, onboarding, calls,
 * dashboard).
 *
 * Provides:
 *  - asyncRoute(): wraps an async Express handler so rejected promises are
 *    caught and forwarded (otherwise they'd crash the process or hang).
 *  - errorMiddleware(): final Express handler that logs and returns a safe,
 *    structured JSON error. Never leaks stack traces to clients in prod.
 *  - instrument(): wraps a critical async flow with timing + structured
 *    success/failure logs, so onboarding/call/auth issues are observable.
 *  - notFoundMiddleware() and installProcessGuards() for completeness.
 */

import { logger } from "./logger";

/** Known operational error with an HTTP status the client may see. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly expose: boolean;
  constructor(status: number, code: string, message: string, expose = true) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.expose = expose;
  }
}

/** Wrap an async Express handler to funnel rejections into next(err). */
export function asyncRoute(fn: (req: any, res: any, next: any) => Promise<any>) {
  return (req: any, res: any, next: any) => Promise.resolve(fn(req, res, next)).catch(next);
}

/** 404 for unmatched routes. */
export function notFoundMiddleware(req: any, res: any) {
  res.status(404).json({ ok: false, error: "Not found.", code: "not_found" });
}

/** Final error middleware. MUST be registered last (4 args). */
export function errorMiddleware(isProd: boolean) {
  return (err: any, req: any, res: any, _next: any) => {
    const log = logger().child({ reqId: req.id, path: req.originalUrl, method: req.method });
    const status = err instanceof AppError ? err.status : (typeof err?.status === "number" ? err.status : 500);

    if (status >= 500) {
      log.error("Unhandled error in request", { code: err?.code, message: err?.message, stack: isProd ? undefined : err?.stack });
    } else {
      log.warn("Request error", { code: err?.code, status, message: err?.message });
    }

    const expose = err instanceof AppError ? err.expose : status < 500;
    res.status(status).json({
      ok: false,
      error: expose ? (err?.message || "Request failed.") : "Internal server error.",
      code: err?.code || (status >= 500 ? "internal_error" : "error"),
      reqId: req.id,
    });
  };
}

/**
 * Wrap a critical async flow with structured timing + outcome logging.
 * Re-throws so callers still handle the error; this only adds observability.
 *
 *   await instrument("onboarding.bootstrap", { businessId }, () => doWork());
 */
export async function instrument<T>(
  flow: string,
  context: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  const log = logger().child({ flow, ...context });
  const start = Date.now();
  try {
    const result = await fn();
    log.info(`${flow} ok`, { ms: Date.now() - start });
    return result;
  } catch (e: any) {
    log.error(`${flow} failed`, { ms: Date.now() - start, code: e?.code, message: e?.message });
    throw e;
  }
}

/** Catch otherwise-fatal process errors so a single bad promise can't silently kill the app. */
export function installProcessGuards() {
  const log = logger();
  process.on("unhandledRejection", (reason: any) => {
    log.error("unhandledRejection", { message: reason?.message ?? String(reason) });
  });
  process.on("uncaughtException", (err: any) => {
    log.error("uncaughtException", { message: err?.message, stack: err?.stack });
    // Give logs a tick to flush, then exit so the platform restarts us cleanly.
    setTimeout(() => process.exit(1), 100);
  });
}

/** Tiny request-id + access-log middleware. */
export function requestLogging() {
  let n = 0;
  return (req: any, res: any, next: any) => {
    req.id = `req_${Date.now().toString(36)}_${(n++).toString(36)}`;
    const start = Date.now();
    res.on("finish", () => {
      const log = logger();
      const meta = { reqId: req.id, method: req.method, path: req.originalUrl, status: res.statusCode, ms: Date.now() - start };
      if (res.statusCode >= 500) log.error("request", meta);
      else log.info("request", meta);
    });
    next();
  };
}
