// Roles, accessible names and descriptions as dom-accessibility-api 0.6.3
// computes them, without the dependency: a test that matched a name under
// it matches the same name here, quirks included (no pseudo-element
// content, `section` and `header` mapped without context). A field it
// leaves nameless takes its placeholder, as HTML-AAM and Playwright say.

type Compute = "name" | "description";

interface Context {
  readonly embeddedInLabel: boolean;
  readonly referenced: boolean;
  readonly recursion: boolean;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const SPACE_RUNS = /\s\s+/g;

// The spec tables below are frozen at dom-accessibility-api 0.6.3, so they
// are space-separated words rather than one entry per line.
function words(list: string): Set<string> {
  return new Set(list.split(" "));
}

const LOCAL_NAMES_BY_ROLE: readonly (readonly [string, string])[] = [
  ["article", "article"],
  ["banner", "header"],
  ["button", "button summary"],
  ["cell", "td"],
  ["columnheader", "th"],
  ["complementary", "aside"],
  ["contentinfo", "footer"],
  ["definition", "dd"],
  ["dialog", "dialog"],
  ["document", "html"],
  ["figure", "figure"],
  ["form", "form"],
  ["group", "details fieldset optgroup"],
  ["heading", "h1 h2 h3 h4 h5 h6"],
  ["legend", "legend"],
  ["list", "menu ol ul"],
  ["listbox", "datalist"],
  ["listitem", "li"],
  ["main", "main"],
  ["math", "math"],
  ["navigation", "nav"],
  ["option", "option"],
  ["progressbar", "progress"],
  ["region", "section"],
  ["row", "tr"],
  ["rowgroup", "tbody tfoot thead"],
  ["separator", "hr"],
  ["status", "output"],
  ["table", "table"],
  ["term", "dt"],
  ["textbox", "textarea"],
];
const ROLE_BY_LOCAL_NAME: ReadonlyMap<string, string> = new Map(
  LOCAL_NAMES_BY_ROLE.flatMap(([role, names]) =>
    names.split(" ").map((name): [string, string] => [name, role]),
  ),
);

const PRESENTATION = words("presentation none");
const NO_LABEL = words("aria-label aria-labelledby");
const NO_LABEL_OR_ROLEDESCRIPTION = words(
  "aria-label aria-labelledby aria-roledescription",
);
// spec: ARIA's naming-prohibited roles, which also make these attributes
// too weak to override a presentational role.
const NAMING_PROHIBITED = words(
  "caption code deletion emphasis generic insertion none paragraph " +
    "presentation strong subscript superscript",
);
const GLOBAL_ARIA = [
  ...words(
    "aria-atomic aria-busy aria-controls aria-current aria-description " +
      "aria-describedby aria-details aria-dropeffect aria-flowto " +
      "aria-grabbed aria-hidden aria-keyshortcuts aria-label " +
      "aria-labelledby aria-live aria-owns aria-relevant aria-roledescription",
  ),
];
const NAME_FROM_CONTENT = words(
  "button cell checkbox columnheader gridcell heading label legend link " +
    "menuitem menuitemcheckbox menuitemradio option radio row rowheader " +
    "switch tab tooltip treeitem",
);
const RANGE = words("meter progressbar scrollbar slider spinbutton");
// spec: accname step 2C, the embedded controls whose value names them.
const CONTROL = new Set(["button", "combobox", "listbox", "textbox", ...RANGE]);
const BUTTON = words("button");
const CHOICE = words("combobox listbox");
const MENU = words("menu");
const TEXTBOX = words("textbox");
// spec: the input types HTML-AAM names by their placeholder.
const PLACEHOLDER_TYPES = words("text password number search tel email url");

// Elements in an iframe come from its window, so `instanceof` against this
// window's classes fails for them: compare node types and local names.
function isElement(node: unknown): node is Element {
  return (
    typeof node === "object" &&
    node !== null &&
    "nodeType" in node &&
    node.nodeType === Node.ELEMENT_NODE
  );
}

function isLocal<T extends Element>(node: unknown, name: string): node is T {
  return isElement(node) && node.localName === name;
}

function isIdScope(node: Node): node is Document | DocumentFragment {
  return (
    node.nodeType === Node.DOCUMENT_NODE ||
    node.nodeType === Node.DOCUMENT_FRAGMENT_NODE
  );
}

function hasLabels(
  el: Element,
): el is Element & { readonly labels: NodeListOf<HTMLLabelElement> | null } {
  return "labels" in el && typeof el.labels === "object";
}

function windowOf(el: Element): Window {
  const view = el.ownerDocument.defaultView;
  if (view === null) throw new TypeError("no window available");
  return view;
}

function explicitRole(el: Element): string | null {
  const first = el.getAttribute("role")?.trim().split(" ")[0];
  return first ? first : null;
}

function hasGlobalAria(el: Element, role: string): boolean {
  const prohibited =
    role === "generic"
      ? NO_LABEL_OR_ROLEDESCRIPTION
      : NAMING_PROHIBITED.has(role)
        ? NO_LABEL
        : null;
  return GLOBAL_ARIA.some(
    (name) => el.hasAttribute(name) && !prohibited?.has(name),
  );
}

function implicitRole(el: Element): string | null {
  const mapped = ROLE_BY_LOCAL_NAME.get(el.localName);
  if (mapped !== undefined) return mapped;
  switch (el.localName) {
    case "a":
    case "area":
    case "link":
      return el.hasAttribute("href") ? "link" : null;
    case "img":
      return el.getAttribute("alt") === "" && !hasGlobalAria(el, "img")
        ? "presentation"
        : "img";
    case "select":
      return el.hasAttribute("multiple") ||
        (isLocal<HTMLSelectElement>(el, "select") && el.size > 1)
        ? "listbox"
        : "combobox";
    default:
      return isLocal<HTMLInputElement>(el, "input") ? inputRole(el) : null;
  }
}

function inputRole(input: HTMLInputElement): string | null {
  const list = input.hasAttribute("list");
  switch (input.type) {
    case "button":
    case "image":
    case "reset":
    case "submit":
      return "button";
    case "checkbox":
    case "radio":
      return input.type;
    case "range":
      return "slider";
    case "email":
    case "tel":
    case "text":
    case "url":
      return list ? "combobox" : "textbox";
    case "search":
      return list ? "combobox" : "searchbox";
    case "number":
      return "spinbutton";
    default:
      return null;
  }
}

export function getRole(element: Element): string | null {
  const explicit = explicitRole(element);
  if (explicit !== null && !PRESENTATION.has(explicit)) return explicit;
  const implicit = implicitRole(element);
  // spec: a global ARIA attribute overrides a presentational role.
  if (explicit === null || hasGlobalAria(element, implicit ?? ""))
    return implicit;
  return explicit;
}

function hasRoleIn(node: Node, roles: ReadonlySet<string>): boolean {
  if (!isElement(node)) return false;
  const role = getRole(node);
  return role !== null && roles.has(role);
}

export function isInaccessible(element: Element): boolean {
  const view = windowOf(element);
  // Visibility inherits, so only the element's own counts.
  if (view.getComputedStyle(element).visibility === "hidden") return true;
  for (let el: Element | null = element; el; el = el.parentElement)
    if (
      ("hidden" in el && el.hidden === true) ||
      el.getAttribute("aria-hidden") === "true" ||
      view.getComputedStyle(el).display === "none"
    )
      return true;
  return false;
}

function idRefs(node: Node, attribute: string): Element[] {
  if (!isElement(node)) return [];
  const ids = node.getAttribute(attribute);
  if (ids === null) return [];
  const root = node.getRootNode();
  if (!isIdScope(root)) return [];
  const out: Element[] = [];
  for (const id of ids.split(" ")) {
    const el = root.getElementById(id);
    if (el) out.push(el);
  }
  return out;
}

function selectedOptions(listbox: Element): Element[] {
  if (isLocal<HTMLSelectElement>(listbox, "select"))
    return [...listbox.selectedOptions];
  const selector = '[aria-selected="true"]';
  const out = [...listbox.querySelectorAll(selector)];
  for (const owned of idRefs(listbox, "aria-owns"))
    out.push(...owned.querySelectorAll(selector));
  return out;
}

function childrenForName(node: Node): Node[] {
  if (isLocal<HTMLSlotElement>(node, "slot")) {
    const assigned = node.assignedNodes();
    return assigned.length === 0 ? [...node.childNodes] : assigned;
  }
  return [...node.childNodes, ...idRefs(node, "aria-owns")];
}

function toFlat(text: string): string {
  return text.trim().replace(SPACE_RUNS, " ");
}

// spec: accname 1.2's text alternative, with dom-accessibility-api's
// order of steps; `consulted` keeps each node and attribute from being
// used twice, which is what ends a cycle of aria-labelledby references.
function textAlternative(root: Element, compute: Compute): string {
  const view = windowOf(root);
  const consulted = new Set<Node>();

  function isHidden(node: Node): boolean {
    if (!isElement(node)) return false;
    if (
      node.hasAttribute("hidden") ||
      node.getAttribute("aria-hidden") === "true"
    )
      return true;
    const style = view.getComputedStyle(node);
    return (
      style.getPropertyValue("display") === "none" ||
      style.getPropertyValue("visibility") === "hidden"
    );
  }

  function useAttribute(el: Element, name: string): string | null {
    const attr = el.getAttributeNode(name);
    if (attr === null || consulted.has(attr) || attr.value.trim() === "")
      return null;
    consulted.add(attr);
    return attr.value;
  }

  function placeholder(el: Element): string | null {
    const takesOne =
      isLocal<HTMLTextAreaElement>(el, "textarea") ||
      (isLocal<HTMLInputElement>(el, "input") &&
        PLACEHOLDER_TYPES.has(el.type));
    return takesOne ? useAttribute(el, "placeholder") : null;
  }

  function fromContent(node: Node, embeddedInLabel: boolean): string {
    let text = "";
    for (const child of childrenForName(node)) {
      const result = visit(child, {
        embeddedInLabel,
        referenced: false,
        recursion: true,
      });
      // compat: block children are space-separated, inline ones touch.
      const display = isElement(child)
        ? view.getComputedStyle(child).getPropertyValue("display")
        : "inline";
      const separator = display === "inline" ? "" : " ";
      text += `${separator}${result}${separator}`;
    }
    return text.trim();
  }

  function firstChildName(node: Element, local: string): string | null {
    consulted.add(node);
    for (const child of node.childNodes)
      if (isLocal(child, local))
        return visit(child, {
          embeddedInLabel: false,
          referenced: false,
          recursion: false,
        });
    return null;
  }

  // spec: HTML-AAM's native names (step 2D).
  function nativeName(node: Node): string | null {
    if (!isElement(node)) return null;
    const local = node.localName;
    if (local === "fieldset" || local === "table") {
      const name = firstChildName(
        node,
        local === "table" ? "caption" : "legend",
      );
      if (name !== null) return name;
    } else if (local === "svg") {
      consulted.add(node);
      for (const child of node.childNodes)
        if (isLocal(child, "title") && child.namespaceURI === SVG_NS)
          return child.textContent;
      return null;
    } else if (local === "img" || local === "area") {
      const alt = useAttribute(node, "alt");
      if (alt !== null) return alt;
    } else if (local === "optgroup") {
      const label = useAttribute(node, "label");
      if (label !== null) return label;
    }
    const type = isLocal<HTMLInputElement>(node, "input") ? node.type : null;
    if (type === "button" || type === "submit" || type === "reset") {
      const value = useAttribute(node, "value");
      if (value !== null) return value;
      if (type === "submit") return "Submit";
      if (type === "reset") return "Reset";
    }
    const labels = hasLabels(node) ? node.labels : null;
    if (labels !== null && labels.length > 0) {
      consulted.add(node);
      const context = {
        embeddedInLabel: true,
        referenced: false,
        recursion: true,
      };
      return [...labels]
        .map((label) => visit(label, context))
        .filter((text) => text.length > 0)
        .join(" ");
    }
    if (type === "image")
      return (
        useAttribute(node, "alt") ??
        useAttribute(node, "title") ??
        "Submit Query"
      );
    if (hasRoleIn(node, BUTTON)) {
      const text = fromContent(node, false);
      if (text !== "") return text;
    }
    return null;
  }

  // spec: the value of a control embedded in a label (step 2E).
  function embeddedValue(el: Element, context: Context): string | null {
    if (hasRoleIn(el, CHOICE)) {
      consulted.add(el);
      const options = selectedOptions(el);
      if (options.length === 0)
        return isLocal<HTMLInputElement>(el, "input") ? el.value : "";
      const optionContext = { ...context, referenced: false, recursion: true };
      return options.map((option) => visit(option, optionContext)).join(" ");
    }
    if (hasRoleIn(el, RANGE)) {
      consulted.add(el);
      return (
        el.getAttribute("aria-valuetext") ??
        el.getAttribute("aria-valuenow") ??
        (el.getAttribute("value") || "")
      );
    }
    if (hasRoleIn(el, TEXTBOX)) {
      consulted.add(el);
      return isLocal<HTMLInputElement>(el, "input") ||
        isLocal<HTMLTextAreaElement>(el, "textarea")
        ? el.value
        : el.textContent || "";
    }
    return null;
  }

  function visit(current: Node, context: Context): string {
    if (consulted.has(current)) return "";
    if (isHidden(current) && !context.referenced) {
      consulted.add(current);
      return "";
    }
    const labelledBy = isElement(current)
      ? current.getAttributeNode("aria-labelledby")
      : null;
    if (
      labelledBy !== null &&
      !consulted.has(labelledBy) &&
      compute === "name" &&
      !context.referenced
    ) {
      const refs = idRefs(current, "aria-labelledby");
      if (refs.length > 0) {
        consulted.add(labelledBy);
        const refContext = {
          embeddedInLabel: context.embeddedInLabel,
          referenced: true,
          // Not recursion, so `aria-label` on a self-reference still counts.
          recursion: false,
        };
        return refs.map((el) => visit(el, refContext)).join(" ");
      }
    }
    // compat: an embedded control skips to its value even without a label,
    // in anticipation of w3c/accname#64.
    const skipToValue =
      context.recursion && hasRoleIn(current, CONTROL) && compute === "name";
    if (!skipToValue) {
      const ariaLabel = (
        (isElement(current) && current.getAttribute("aria-label")) ||
        ""
      ).trim();
      if (ariaLabel !== "" && compute === "name") {
        consulted.add(current);
        return ariaLabel;
      }
      if (!hasRoleIn(current, PRESENTATION)) {
        const native = nativeName(current);
        if (native !== null) {
          consulted.add(current);
          return native;
        }
      }
    }
    // compat: w3c/accname#67, a menu never takes its items' names.
    if (hasRoleIn(current, MENU)) {
      consulted.add(current);
      return "";
    }
    if (
      isElement(current) &&
      (skipToValue || context.embeddedInLabel || context.referenced)
    ) {
      const value = embeddedValue(current, context);
      if (value !== null) return value;
    }
    if (
      hasRoleIn(current, NAME_FROM_CONTENT) ||
      (isElement(current) && context.referenced) ||
      isLocal(current, "caption")
    ) {
      const text = fromContent(current, context.embeddedInLabel);
      if (text !== "") {
        consulted.add(current);
        return text;
      }
    }
    consulted.add(current);
    if (current.nodeType === Node.TEXT_NODE) return current.textContent || "";
    if (context.recursion) return fromContent(current, context.embeddedInLabel);
    if (!isElement(current)) return "";
    return useAttribute(current, "title") ?? placeholder(current) ?? "";
  }

  return toFlat(
    visit(root, {
      embeddedInLabel: false,
      // spec: a description starts from the referenced elements.
      referenced: compute === "description",
      recursion: false,
    }),
  );
}

export function computeAccessibleName(element: Element): string {
  if (hasRoleIn(element, NAMING_PROHIBITED)) return "";
  return textAlternative(element, "name");
}

export function computeAccessibleDescription(element: Element): string {
  const described = idRefs(element, "aria-describedby")
    .map((el) => textAlternative(el, "description"))
    .join(" ");
  if (described !== "") return described;
  return (
    element.getAttribute("aria-description") ||
    element.getAttribute("title") ||
    ""
  );
}
