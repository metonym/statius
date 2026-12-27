// Playwright's `page.keyboard` and `page.mouse`: native input through the
// driver. Without a delay, a press or click goes out as one batch, since
// the browser runs input events in the order they were sent.

import type { MouseButton, PageDriver } from "./driver.ts";
import { StatiusError } from "./errors.ts";
import {
  findKey,
  type KeyDefinition,
  MAC_COMMANDS,
  MODIFIER_BITS,
  MODIFIER_ORDER,
} from "./keys.ts";

const IS_MAC = process.platform === "darwin";
// "Shift++" names the plus key: split on a plus that isn't the last.
const COMBO_SPLIT = /\+(?!$)/;
// The engine's frame, since a test's page.clock may hold the page's. The
// blank page a context opens has no engine, and no clock either.
export const NEXT_FRAME = `function () {
  const frame = window.__statius?.nextFrame() ?? new Promise(requestAnimationFrame);
  return frame.then(() => null);
}`;

export interface Keyboard {
  down(name: string): Promise<void>;
  up(name: string): Promise<void>;
  press(combo: string, options?: { readonly delay?: number }): Promise<void>;
  type(text: string, options?: { readonly delay?: number }): Promise<void>;
  insertText(text: string): Promise<void>;
}

export interface Mouse {
  move(
    x: number,
    y: number,
    options?: { readonly steps?: number },
  ): Promise<void>;
  down(options?: MouseButtonOptions): Promise<void>;
  up(options?: MouseButtonOptions): Promise<void>;
  click(x: number, y: number, options?: ClickInput): Promise<void>;
  dblclick(x: number, y: number, options?: MouseButtonOptions): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

export interface MouseButtonOptions {
  readonly button?: MouseButton;
  readonly clickCount?: number;
}

export interface ClickInput extends MouseButtonOptions {
  readonly delay?: number;
}

export interface Touchscreen {
  tap(x: number, y: number): Promise<void>;
}

interface Input {
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly touchscreen: Touchscreen;
}

function resolveKey(name: string): KeyDefinition {
  const key = findKey(
    name === "ControlOrMeta" ? (IS_MAC ? "Meta" : "Control") : name,
  );
  if (!key)
    throw new StatiusError("ST_INVALID_ARGUMENT", `Unknown key: "${name}"`);
  return key;
}

export function createInput(driver: PageDriver): Input {
  // By code, since releasing Shift changes a held key's character.
  const pressed = new Set<string>();
  const heldModifiers = new Set<string>();
  const buttons = new Set<MouseButton>();
  let pointerX = 0;
  let pointerY = 0;

  const modifiers = (): number => {
    let bits = 0;
    for (const key of heldModifiers) bits |= MODIFIER_BITS.get(key) ?? 0;
    return bits;
  };
  const buttonBits = (): number =>
    (buttons.has("left") ? 1 : 0) |
    (buttons.has("right") ? 2 : 0) |
    (buttons.has("middle") ? 4 : 0);

  // compat: as in Playwright, a character key gives its shifted character
  // while Shift is down.
  const resolveHeld = (name: string): KeyDefinition => {
    const key = resolveKey(name);
    return key.shifted === undefined || !heldModifiers.has("Shift")
      ? key
      : { ...key, key: key.shifted, text: key.shifted };
  };

  const keyboard: Keyboard = {
    async down(name) {
      const key = resolveHeld(name);
      const autoRepeat = pressed.has(key.code || key.key);
      pressed.add(key.code || key.key);
      if (MODIFIER_BITS.has(key.key)) heldModifiers.add(key.key);
      const shortcut = MODIFIER_ORDER.filter(
        (held) => heldModifiers.has(held) && held !== key.key,
      );
      const command = IS_MAC
        ? MAC_COMMANDS.get([...shortcut, key.key].join("+"))
        : undefined;
      // A modifier other than Shift turns a printable key into a
      // shortcut, so the key sends no text.
      const shortcutHeld =
        (modifiers() & ~(MODIFIER_BITS.get("Shift") ?? 0)) !== 0;
      const text = shortcutHeld ? undefined : key.text;
      await driver.key({
        type: "down",
        key: key.key,
        code: key.code,
        keyCode: key.keyCode,
        ...(text === undefined ? {} : { text }),
        location: key.location,
        modifiers: modifiers(),
        autoRepeat,
        commands: command ? [command] : [],
      });
    },
    async up(name) {
      const key = resolveHeld(name);
      pressed.delete(key.code || key.key);
      heldModifiers.delete(key.key);
      await driver.key({
        type: "up",
        key: key.key,
        code: key.code,
        keyCode: key.keyCode,
        location: key.location,
        modifiers: modifiers(),
        autoRepeat: false,
        commands: [],
      });
    },
    async press(combo, options = {}) {
      const parts = combo.length > 1 ? combo.split(COMBO_SPLIT) : [combo];
      const key = parts.pop() ?? combo;
      if (!options.delay) {
        await Promise.all([
          ...parts.map((held) => keyboard.down(held)),
          keyboard.down(key),
          keyboard.up(key),
          ...parts.reverse().map((held) => keyboard.up(held)),
        ]);
        return;
      }
      for (const held of parts) await keyboard.down(held);
      await keyboard.down(key);
      await Bun.sleep(options.delay);
      await keyboard.up(key);
      for (const held of parts.reverse()) await keyboard.up(held);
    },
    async type(text, options = {}) {
      for (const char of text) {
        if (findKey(char)) await keyboard.press(char);
        else await keyboard.insertText(char);
        if (options.delay) await Bun.sleep(options.delay);
      }
    },
    insertText: (text) => driver.insertText(text),
  };

  const mouse: Mouse = {
    async move(x, y, options = {}) {
      const steps = options.steps ?? 1;
      const fromX = pointerX;
      const fromY = pointerY;
      for (let i = 1; i <= steps; i++) {
        pointerX = fromX + ((x - fromX) * i) / steps;
        pointerY = fromY + ((y - fromY) * i) / steps;
        await driver.mouse({
          type: "move",
          x: pointerX,
          y: pointerY,
          button: [...buttons][0] ?? "none",
          buttons: buttonBits(),
          clickCount: 0,
          modifiers: modifiers(),
        });
      }
    },
    async down(options = {}) {
      const button = options.button ?? "left";
      buttons.add(button);
      await driver.mouse({
        type: "down",
        x: pointerX,
        y: pointerY,
        button,
        buttons: buttonBits(),
        clickCount: options.clickCount ?? 1,
        modifiers: modifiers(),
      });
    },
    async up(options = {}) {
      const button = options.button ?? "left";
      buttons.delete(button);
      await driver.mouse({
        type: "up",
        x: pointerX,
        y: pointerY,
        button,
        buttons: buttonBits(),
        clickCount: options.clickCount ?? 1,
        modifiers: modifiers(),
      });
    },
    async click(x, y, options = {}) {
      const count = options.clickCount ?? 1;
      const button = options.button ?? "left";
      if (!options.delay) {
        // Each call reads the pointer state before it awaits, so the
        // batch keeps its order.
        const sent: Promise<void>[] = [mouse.move(x, y)];
        for (let i = 1; i <= count; i++) {
          sent.push(mouse.down({ button, clickCount: i }));
          sent.push(mouse.up({ button, clickCount: i }));
        }
        await Promise.all(sent);
        return;
      }
      await mouse.move(x, y);
      for (let i = 1; i <= count; i++) {
        await mouse.down({ button, clickCount: i });
        await Bun.sleep(options.delay);
        await mouse.up({ button, clickCount: i });
      }
    },
    dblclick: (x, y, options = {}) =>
      mouse.click(x, y, { ...options, clickCount: 2 }),
    async wheel(deltaX, deltaY) {
      await driver.mouse({
        type: "wheel",
        x: pointerX,
        y: pointerY,
        deltaX,
        deltaY,
        modifiers: modifiers(),
      });
      // Playwright waits for the scroll to land; a frame is enough here.
      await driver.call(NEXT_FRAME, []);
    },
  };

  const touchscreen: Touchscreen = {
    tap: (x, y) => driver.tap(x, y, modifiers()),
  };

  return { keyboard, mouse, touchscreen };
}
