// Reads fields from protocol messages, which arrive untyped: the one
// boundary where a browser's JSON becomes typed values (testing.md,
// Parse at the boundary).

import { StatiusError } from "./errors.ts";

export type JsonRecord = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function record(value: unknown, key: string): JsonRecord {
  const field = isRecord(value) ? value[key] : undefined;
  return isRecord(field) ? field : {};
}

export function text(value: unknown, key: string): string | undefined {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === "string" ? field : undefined;
}

export function number(value: unknown, key: string): number | undefined {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === "number" ? field : undefined;
}

export function flag(value: unknown, key: string): boolean | undefined {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === "boolean" ? field : undefined;
}

export function list(value: unknown, key: string): readonly unknown[] {
  const field = isRecord(value) ? value[key] : undefined;
  return Array.isArray(field) ? field : [];
}

export function requireText(value: unknown, key: string, from: string): string {
  const field = text(value, key);
  if (field === undefined)
    throw new StatiusError("ST_INTERNAL", `${from}: no ${key} in the reply`);
  return field;
}

// Headers arrive as an object whose values a protocol promises are
// strings; anything else is dropped rather than trusted.
export function texts(value: unknown, key: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, field] of Object.entries(record(value, key)))
    if (typeof field === "string") out[name] = field;
  return out;
}
