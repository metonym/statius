// Keys as Playwright names them ("Enter", "Shift", "a", "ArrowLeft"),
// with the codes a browser's key events carry.

export interface KeyDefinition {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  /** The text the key inserts; absent for a key that inserts none. */
  readonly text?: string;
  /** 1 for the left modifier keys, else 0. */
  readonly location: number;
  /** What a character key gives with Shift held, which types it too. */
  readonly shifted?: string;
}

function named(
  key: string,
  code: string,
  keyCode: number,
  extra: {
    readonly text?: string;
    readonly location?: number;
    readonly shifted?: string;
  } = {},
): KeyDefinition {
  return {
    key,
    code,
    keyCode,
    location: extra.location ?? 0,
    ...(extra.text === undefined ? {} : { text: extra.text }),
    ...(extra.shifted === undefined ? {} : { shifted: extra.shifted }),
  };
}

function toNamedKeys(): ReadonlyMap<string, KeyDefinition> {
  const enter = named("Enter", "Enter", 13, { text: "\r" });
  const entries: [string, KeyDefinition][] = [
    ["Backspace", named("Backspace", "Backspace", 8)],
    ["Tab", named("Tab", "Tab", 9)],
    ["Enter", enter],
    // compat: Playwright's names for it too, so typed text can hold them.
    ["\n", enter],
    ["\r", enter],
    ["Shift", named("Shift", "ShiftLeft", 16, { location: 1 })],
    ["Control", named("Control", "ControlLeft", 17, { location: 1 })],
    ["Alt", named("Alt", "AltLeft", 18, { location: 1 })],
    ["Meta", named("Meta", "MetaLeft", 91, { location: 1 })],
    ["Escape", named("Escape", "Escape", 27)],
    ["Space", named(" ", "Space", 32, { text: " " })],
    [" ", named(" ", "Space", 32, { text: " " })],
    ["PageUp", named("PageUp", "PageUp", 33)],
    ["PageDown", named("PageDown", "PageDown", 34)],
    ["End", named("End", "End", 35)],
    ["Home", named("Home", "Home", 36)],
    ["ArrowLeft", named("ArrowLeft", "ArrowLeft", 37)],
    ["ArrowUp", named("ArrowUp", "ArrowUp", 38)],
    ["ArrowRight", named("ArrowRight", "ArrowRight", 39)],
    ["ArrowDown", named("ArrowDown", "ArrowDown", 40)],
    ["Insert", named("Insert", "Insert", 45)],
    ["Delete", named("Delete", "Delete", 46)],
  ];
  for (let i = 1; i <= 12; i++)
    entries.push([`F${i}`, named(`F${i}`, `F${i}`, 111 + i)]);
  return new Map(entries);
}

const NAMED_KEYS = toNamedKeys();

// Keyed by the unshifted character, with its code, key code and the
// character with Shift, so a shifted character finds its physical
// key too.
const PUNCTUATION: ReadonlyMap<string, readonly [string, number, string]> =
  new Map([
    ["-", ["Minus", 189, "_"]],
    ["=", ["Equal", 187, "+"]],
    ["[", ["BracketLeft", 219, "{"]],
    ["]", ["BracketRight", 221, "}"]],
    ["\\", ["Backslash", 220, "|"]],
    [";", ["Semicolon", 186, ":"]],
    ["'", ["Quote", 222, '"']],
    [",", ["Comma", 188, "<"]],
    [".", ["Period", 190, ">"]],
    ["/", ["Slash", 191, "?"]],
    ["`", ["Backquote", 192, "~"]],
  ]);
const DIGIT_SHIFT = ")!@#$%^&*(";

// A single character always resolves, to text with no physical key when
// no key types it; only an unknown multi-character name is null.
export function findKey(name: string): KeyDefinition | null {
  const known = NAMED_KEYS.get(name);
  if (known) return known;
  if (name.length !== 1) return null;
  const upper = name.toUpperCase();
  if (upper >= "A" && upper <= "Z")
    return named(name, `Key${upper}`, upper.charCodeAt(0), {
      text: name,
      shifted: upper,
    });
  if (name >= "0" && name <= "9")
    return named(name, `Digit${name}`, name.charCodeAt(0), {
      text: name,
      shifted: DIGIT_SHIFT.charAt(Number(name)),
    });
  const shifted = DIGIT_SHIFT.indexOf(name);
  if (shifted >= 0)
    return named(name, `Digit${shifted}`, 48 + shifted, { text: name });
  for (const [base, [code, keyCode, shift]] of PUNCTUATION)
    if (name === base || name === shift)
      return named(name, code, keyCode, { text: name, shifted: shift });
  // Any other character types as text with no physical key.
  return named(name, "", 0, { text: name });
}

// spec: CDP's modifier bit field, Alt 1, Control 2, Meta 4, Shift 8.
export const MODIFIER_BITS: ReadonlyMap<string, number> = new Map([
  ["Alt", 1],
  ["Control", 2],
  ["Meta", 4],
  ["Shift", 8],
]);

// Must match the order `MAC_COMMANDS` names modifiers in, since a
// shortcut's lookup key joins them in this order.
export const MODIFIER_ORDER: readonly string[] = [
  "Shift",
  "Control",
  "Alt",
  "Meta",
];

// compat: Chrome on macOS runs editing keys through Cocoa commands, which
// synthesized events skip, so Playwright sends the command along.
export const MAC_COMMANDS: ReadonlyMap<string, string> = new Map([
  ["Backspace", "deleteBackward"],
  ["Delete", "deleteForward"],
  ["ArrowLeft", "moveLeft"],
  ["ArrowRight", "moveRight"],
  ["ArrowUp", "moveUp"],
  ["ArrowDown", "moveDown"],
  ["Shift+ArrowLeft", "moveLeftAndModifySelection"],
  ["Shift+ArrowRight", "moveRightAndModifySelection"],
  ["Shift+ArrowUp", "moveUpAndModifySelection"],
  ["Shift+ArrowDown", "moveDownAndModifySelection"],
  ["Meta+ArrowLeft", "moveToLeftEndOfLine"],
  ["Meta+ArrowRight", "moveToRightEndOfLine"],
  ["Shift+Meta+ArrowLeft", "moveToLeftEndOfLineAndModifySelection"],
  ["Shift+Meta+ArrowRight", "moveToRightEndOfLineAndModifySelection"],
  ["Alt+Backspace", "deleteWordBackward"],
  ["Meta+Backspace", "deleteToBeginningOfLine"],
  ["Meta+a", "selectAll"],
  ["Meta+A", "selectAll"],
  ["Meta+z", "undo"],
  ["Shift+Meta+z", "redo"],
  ["Shift+Meta+Z", "redo"],
  ["Meta+x", "cut"],
  ["Meta+c", "copy"],
  ["Meta+v", "paste"],
  ["Meta+V", "paste"],
  ["Home", "scrollToBeginningOfDocument"],
  ["End", "scrollToEndOfDocument"],
  ["Shift+Home", "moveToBeginningOfDocumentAndModifySelection"],
  ["Shift+End", "moveToEndOfDocumentAndModifySelection"],
]);
