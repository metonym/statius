// Values crossing from the page: the driver returns JSON, which drops
// what only `toJSON` exposes (a DOMRect reads `{}`) and the numbers JSON
// can't carry. The page wraps a value in SERIALIZE; `deserialize` undoes
// its tags, as Playwright's serializer would have kept them.

export const SERIALIZE = `(function ser(v) {
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { __statius: "NaN" };
    if (v === Infinity) return { __statius: "Infinity" };
    if (v === -Infinity) return { __statius: "-Infinity" };
    if (Object.is(v, -0)) return { __statius: "-0" };
    return v;
  }
  if (v === undefined) return { __statius: "undefined" };
  if (v === null || typeof v !== "object") return v;
  if (typeof v.nodeType === "number") return {};
  if (typeof v.toJSON === "function" && !(v instanceof Date)) return ser(v.toJSON());
  if (Array.isArray(v)) return v.map(ser);
  const out = {};
  for (const k of Object.keys(v)) out[k] = ser(v[k]);
  return out;
})`;

const SPECIAL: ReadonlyMap<string, number | undefined> = new Map([
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["-Infinity", Number.NEGATIVE_INFINITY],
  ["-0", -0],
  ["undefined", undefined],
]);

export function deserialize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deserialize);
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    const [only] = entries;
    if (entries.length === 1 && only?.[0] === "__statius")
      return SPECIAL.get(String(only[1]));
    return Object.fromEntries(
      entries.map(([key, field]) => [key, deserialize(field)]),
    );
  }
  return value;
}

export function fromPage<T>(value: unknown): T {
  // eslint-disable-next-line typescript/consistent-type-assertions -- the one place a page's value meets the type its function declared
  return value as T;
}

// compat: as in Playwright, `evaluate` takes an expression string as
// well as a function, so a string becomes a function returning it.
export function toFunctionSource(fn: unknown): string {
  return typeof fn === "function"
    ? fn.toString()
    : `() => (${typeof fn === "string" ? fn : ""})`;
}
