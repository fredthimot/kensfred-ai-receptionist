/**
 * Structured logger.
 *
 * Emits single-line JSON in production (so platforms like Render/Railway/Fly
 * and log aggregators parse it cleanly) and readable text in development.
 * Never logs secrets — callers pass structured fields, and we redact common
 * sensitive keys defensively.
 */

import { loadConfig } from "./config";

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const REDACT_KEYS = /^(password|token|apikey|api_key|authorization|secret|authtoken|sessionsecret)$/i;

function redact(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    out[k] = REDACT_KEYS.test(k) ? "[redacted]" : v;
  }
  return out;
}

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

function make(minLevel: LogLevel, pretty: boolean, bindings: Record<string, unknown>): Logger {
  const emit = (level: LogLevel, msg: string, meta?: Record<string, unknown>) => {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return;
    const record = { level, time: new Date().toISOString(), msg, ...bindings, ...(meta ? redact(meta) : {}) };
    if (pretty) {
      const tag = { debug: "·", info: "•", warn: "▲", error: "✖" }[level];
      const extra = Object.keys(record).filter((k) => !["level", "time", "msg"].includes(k));
      const suffix = extra.length ? "  " + extra.map((k) => `${k}=${JSON.stringify((record as any)[k])}`).join(" ") : "";
      const line = `${tag} ${msg}${suffix}`;
      (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(line);
    } else {
      const line = JSON.stringify(record);
      (level === "error" ? console.error : console.log)(line);
    }
  };
  return {
    debug: (m, meta) => emit("debug", m, meta),
    info: (m, meta) => emit("info", m, meta),
    warn: (m, meta) => emit("warn", m, meta),
    error: (m, meta) => emit("error", m, meta),
    child: (extra) => make(minLevel, pretty, { ...bindings, ...extra }),
  };
}

let _root: Logger | null = null;
export function logger(): Logger {
  if (_root) return _root;
  const cfg = loadConfig();
  const minLevel: LogLevel = (process.env.LOG_LEVEL as LogLevel) || (cfg.isProd ? "info" : "debug");
  _root = make(minLevel, !cfg.isProd, {});
  return _root;
}
