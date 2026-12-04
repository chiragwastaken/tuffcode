import type {
  BrowserActOutcome,
  BrowserActRequest,
  BrowserSnapshotNode,
  BrowserState,
  BrowserWaitOutcome,
  BrowserWaitRequest,
} from './bridge';

/**
 * Chrome DevTools Protocol automation for the browser dock.
 *
 * The page is a normal Chromium renderer inside a `WebContentsView`, so the protocol
 * Playwright and Puppeteer speak is available through `webContents.debugger.sendCommand`
 * without exposing Node to the page. Every call sits behind the narrow `Cdp` interface,
 * so the snapshot builder, the input layer and the wait loop are unit tested against a
 * fake and Electron main only has to supply `sendCommand`.
 */

/** The subset of `webContents.debugger` this module uses. */
export interface Cdp {
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** Bounds keep a pathological page from turning a snapshot into a megabyte of text. */
export const SNAPSHOT_NODE_LIMIT = 120;
export const SNAPSHOT_NAME_LIMIT = 120;
const FLATTENED_NODE_LIMIT = 4_000;

/** Roles that describe structure rather than something a model can act on. */
const SKIPPED_ROLES: Record<string, true> = {
  none: true,
  generic: true,
  presentation: true,
  InlineTextBox: true,
  StaticText: true,
  LineBreak: true,
  RootWebArea: true,
  WebArea: true,
  paragraph: true,
  blockquote: true,
  list: true,
  group: true,
  Section: true,
  LabelText: true,
  Legend: true,
};

/** Roles worth keeping even when they carry no accessible name. */
const NAMELESS_ROLES: Record<string, true> = {
  textbox: true,
  searchbox: true,
  combobox: true,
  checkbox: true,
  radio: true,
  switch: true,
  slider: true,
  spinbutton: true,
  tab: true,
  listbox: true,
  option: true,
  menuitem: true,
  menuitemcheckbox: true,
  menuitemradio: true,
  progressbar: true,
  alert: true,
  alertdialog: true,
  dialog: true,
};

/** Roles whose AX `value` is the live field content the model needs to read. */
const VALUE_ROLES: Record<string, true> = {
  textbox: true,
  searchbox: true,
  combobox: true,
  spinbutton: true,
  slider: true,
};

/** State keywords the harness needs; anything else is dropped before it reaches the wire. */
const KEPT_STATES = [
  'disabled',
  'checked',
  'selected',
  'expanded',
  'pressed',
  'required',
  'readonly',
  'invalid',
  'focused',
  'busy',
  'modal',
] as const;

export type BrowserNodeState = (typeof KEPT_STATES)[number];

export interface AxProperty {
  name?: string;
  value?: unknown;
}

export interface AxNode {
  nodeId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  description?: { value?: string };
  properties?: AxProperty[];
}

export interface SnapshotOptions {
  /** Nodes to keep; the caller may ask for fewer than the protocol maximum. */
  limit?: number;
}

export interface SnapshotResult {
  nodes: BrowserSnapshotNode[];
  truncated: boolean;
  /**
   * True when the DOM tree could not be read, so no node carries the submit, password
   * or form flag. The classifier treats every ref in an unclassified snapshot as risky:
   * an unreadable tree must never grade a submit button safe.
   */
  unclassified: boolean;
  /** Backend node ids in ref order, so an action resolves the exact node again. */
  backendIds: number[];
  /** The main frame's id, so a ref inside a child frame can be refused. */
  mainFrameId?: string;
}

interface DomFlags {
  submit: boolean;
  password: boolean;
  form: boolean;
}

interface FlattenedNode {
  backendNodeId?: number;
  nodeId?: number;
  nodeName?: string;
  attributes?: string[];
  parentId?: number;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** Roles and names are the model's whole view of the page, so both are bounded here. */
function cleanName(value: unknown): string {
  return text(value).slice(0, SNAPSHOT_NAME_LIMIT);
}

function propertyValue(node: AxNode, name: string): unknown {
  const entry = (node.properties ?? []).find((candidate) => candidate.name === name);
  if (entry === undefined) return undefined;
  const value: unknown = entry.value;
  if (typeof value !== 'object' || value === null || !('value' in value)) return value;
  return value.value;
}

/** CDP answers are `unknown`; each domain read narrows the field it needs. */
function readNodes<T>(value: unknown): T[] {
  if (typeof value !== 'object' || value === null || !('nodes' in value)) return [];
  const nodes: unknown = value.nodes;
  return Array.isArray(nodes) ? (nodes as T[]) : [];
}

function readQuad(value: unknown): number[] | null {
  if (typeof value !== 'object' || value === null || !('model' in value)) return null;
  const model: unknown = value.model;
  if (typeof model !== 'object' || model === null || !('content' in model)) return null;
  const content: unknown = model.content;
  if (!Array.isArray(content)) return null;
  return content.every((entry) => typeof entry === 'number') ? content : null;
}

function readResultValue(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('result' in value)) return undefined;
  const result: unknown = value.result;
  if (typeof result !== 'object' || result === null || !('value' in result)) return undefined;
  return result.value;
}

/** Attributes arrive as a flat `[name, value, name, value]` array from CDP. */
function attributeMap(node: FlattenedNode): Map<string, string> {
  const map = new Map<string, string>();
  const attributes = node.attributes ?? [];
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    const key = attributes[index];
    const value = attributes[index + 1];
    if (key !== undefined && value !== undefined) map.set(key.toLowerCase(), value);
  }
  return map;
}

/**
 * One `DOM.getFlattenedDocument` call describes the whole tree, including open shadow
 * roots, so the risky-element flags cost one round trip instead of one per node. A form
 * member is any node whose ancestor chain reaches a `FORM`, which is what the approval
 * classifier needs to know.
 */
function domFlags(flattened: readonly FlattenedNode[]): Map<number, DomFlags> {
  const byId = new Map<number, FlattenedNode>();
  for (const node of flattened) {
    if (typeof node.nodeId === 'number') byId.set(node.nodeId, node);
  }
  const insideForm = new Map<number, boolean>();
  const inForm = (node: FlattenedNode): boolean => {
    if (typeof node.nodeId === 'number') {
      const cached = insideForm.get(node.nodeId);
      if (cached !== undefined) return cached;
    }
    const name = (node.nodeName ?? '').toUpperCase();
    if (name === 'FORM') return true;
    const parentId = node.parentId;
    if (typeof parentId !== 'number') return false;
    const parent = byId.get(parentId);
    if (parent === undefined) return false;
    const result = inForm(parent);
    if (typeof node.nodeId === 'number') insideForm.set(node.nodeId, result);
    return result;
  };
  const flags = new Map<number, DomFlags>();
  for (const node of flattened) {
    if (typeof node.backendNodeId !== 'number') continue;
    const name = (node.nodeName ?? '').toUpperCase();
    if (name === 'FORM') continue;
    const attributes = attributeMap(node);
    const type = (attributes.get('type') ?? '').toLowerCase();
    const submit =
      (name === 'BUTTON' && (type === 'submit' || type === '')) ||
      (name === 'INPUT' && (type === 'submit' || type === 'image'));
    const password = name === 'INPUT' && type === 'password';
    const form = inForm(node);
    if (!submit && !password && !form) continue;
    flags.set(node.backendNodeId, { submit, password, form });
  }
  return flags;
}

/**
 * A fresh, consistent view of the page's semantic controls in document order. The
 * accessibility tree supplies role, name, state and the live value; one DOM walk
 * supplies the submit, password and form flags the approval classifier reads.
 */
export async function snapshotAccessibility(
  cdp: Cdp,
  options: SnapshotOptions = {},
): Promise<SnapshotResult> {
  const limit = options.limit ?? SNAPSHOT_NODE_LIMIT;
  await cdp.sendCommand('Accessibility.enable');
  let flattened: FlattenedNode[] = [];
  let unclassified = false;
  try {
    // `DOM.enable` is mandatory before `getFlattenedDocument`, which otherwise rejects
    // with "DOM agent hasn't been enabled".
    await cdp.sendCommand('DOM.enable');
    flattened = readNodes<FlattenedNode>(
      await cdp.sendCommand('DOM.getFlattenedDocument', { depth: -1, pierce: true }),
    ).slice(0, FLATTENED_NODE_LIMIT);
  } catch {
    // The DOM domain can refuse a document that is being replaced. The AX tree alone
    // still describes the page, but without the risky-element flags, so the whole
    // snapshot fails closed instead of grading every control safe.
    flattened = [];
    unclassified = true;
  }
  const flags = domFlags(flattened);
  const raw = readNodes<AxNode>(await cdp.sendCommand('Accessibility.getFullAXTree'));
  const mainFrameId = await mainFrameIdOf(cdp);
  const nodes: BrowserSnapshotNode[] = [];
  const backendIds: number[] = [];
  let truncated = false;
  for (const node of raw) {
    if (nodes.length >= limit) {
      truncated = true;
      break;
    }
    if (node.ignored === true) continue;
    const role = text(node.role?.value);
    if (role.length === 0 || SKIPPED_ROLES[role] === true) continue;
    const name = cleanName(node.name?.value);
    if (name.length === 0 && NAMELESS_ROLES[role] !== true) continue;
    const nodeFlags =
      typeof node.backendDOMNodeId === 'number' ? flags.get(node.backendDOMNodeId) : undefined;
    const password = nodeFlags?.password === true || propertyValue(node, 'protected') === true;
    const state: Partial<Record<BrowserNodeState, boolean>> = {};
    for (const key of KEPT_STATES) {
      const value = propertyValue(node, key);
      if (typeof value === 'boolean') state[key] = value;
      else if (key === 'invalid' && typeof value === 'string' && value !== 'false') {
        state.invalid = true;
      }
    }
    const rawValue = VALUE_ROLES[role] === true && !password ? text(node.value?.value) : '';
    nodes.push({
      role,
      name,
      ...(typeof node.backendDOMNodeId === 'number' ? { backendId: node.backendDOMNodeId } : {}),
      ...(typeof node.frameId === 'string' ? { frameId: node.frameId } : {}),
      ...(nodeFlags?.submit === true ? { submit: true } : {}),
      ...(password ? { password: true } : {}),
      ...(nodeFlags?.form === true ? { form: true } : {}),
      ...(rawValue.length > 0 ? { value: rawValue } : {}),
      ...(Object.keys(state).length > 0 ? { state } : {}),
    });
    backendIds.push(typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : 0);
  }
  return {
    nodes,
    truncated,
    unclassified,
    backendIds,
    ...(mainFrameId === undefined ? {} : { mainFrameId }),
  };
}


/**
 * The page's own frame id. A node whose `frameId` is anything else lives in a child frame,
 * where `DOM.getBoxModel` answers coordinates that a top-level mouse event cannot use.
 */
async function mainFrameIdOf(cdp: Cdp): Promise<string | undefined> {
  try {
    const tree = await cdp.sendCommand('Page.getFrameTree');
    if (typeof tree !== 'object' || tree === null || !('frameTree' in tree)) return undefined;
    const frameTree: unknown = tree.frameTree;
    if (typeof frameTree !== 'object' || frameTree === null || !('frame' in frameTree)) {
      return undefined;
    }
    const frame: unknown = frameTree.frame;
    if (typeof frame !== 'object' || frame === null || !('id' in frame)) return undefined;
    return typeof frame.id === 'string' ? frame.id : undefined;
  } catch {
    return undefined;
  }
}

/** The node a `@eN` ref names, re-resolved against the page as it is now. */
export async function resolveRef(
  cdp: Cdp,
  request: Pick<BrowserActRequest, 'ref' | 'role' | 'name' | 'frameId' | 'action'>,
): Promise<{ node: BrowserSnapshotNode; backendId: number } | { error: string }> {
  const snapshot = await snapshotAccessibility(cdp);
  const index = request.ref - 1;
  const node = snapshot.nodes[index];
  if (node === undefined) {
    return { error: `ref @e${request.ref} is not on the page; take a new snapshot` };
  }
  if (node.role !== request.role || node.name !== request.name) {
    return { error: `ref @e${request.ref} is stale; take a new snapshot` };
  }
  if (
    request.frameId !== undefined &&
    node.frameId !== undefined &&
    node.frameId !== request.frameId
  ) {
    return { error: `ref @e${request.ref} belongs to another frame; take a new snapshot` };
  }
  // A node inside a child frame reports that frame's own viewport coordinates, and a
  // top-level `Input.dispatchMouseEvent` would land somewhere else on the page. Acting
  // across frame boundaries is not implemented, so it fails closed instead of clicking
  // the wrong element.
  if (node.frameId !== undefined && node.frameId !== snapshot.mainFrameId) {
    return {
      error: `ref @e${request.ref} is inside an iframe; acting inside a frame is not supported yet`,
    };
  }
  const backendId = snapshot.backendIds[index] ?? 0;
  if (backendId === 0) {
    return { error: `ref @e${request.ref} has no node the browser can act on` };
  }
  // Scrolling to a disabled control is harmless; every other action would be swallowed
  // by it, so it is refused before any input is dispatched.
  if (node.state?.['disabled'] === true && request.action !== 'scroll') {
    return { error: `ref @e${request.ref} is disabled and ignores input` };
  }
  return { node, backendId };
}

/** The centre of a node in viewport coordinates, scrolled into view when needed. */
async function centerOf(cdp: Cdp, backendId: number): Promise<{ x: number; y: number } | null> {
  try {
    await cdp.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendId });
  } catch {
    // A node inside a hidden container cannot be scrolled to; the box read decides.
  }
  const quad = readQuad(await cdp.sendCommand('DOM.getBoxModel', { backendNodeId: backendId }));
  if (quad === null || quad.length < 8) return null;
  const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
  const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** Keys the browser understands as real input, with the virtual key code it expects. */
const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
};

/** Modifier bits as the protocol defines them. */
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

function parseKey(raw: string): { key: string; modifiers: number } {
  const parts = raw
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const key = parts.pop() ?? 'Enter';
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part] ?? MODIFIERS[part.charAt(0).toUpperCase() + part.slice(1)];
    if (bit !== undefined) modifiers |= bit;
  }
  return { key, modifiers };
}

/**
 * A click at one point. A double click is two press/release pairs with an incrementing
 * `clickCount`, which is what Chromium uses to synthesise `dblclick`; a single pair with
 * `clickCount: 2` never fires it.
 */
async function clickAt(
  cdp: Cdp,
  point: { x: number; y: number },
  button: 'left' | 'right',
  clicks = 1,
): Promise<void> {
  await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  for (let clickCount = 1; clickCount <= clicks; clickCount += 1) {
    const common = { x: point.x, y: point.y, button, clickCount };
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...common });
    await cdp.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...common });
  }
}

/**
 * Real browser input. Every action re-resolves the ref, refuses a stale or disabled
 * target, and then drives Chromium's own input pipeline: a click is a mouse event at the
 * node's centre, typing is `Input.insertText` into the focused field, and a key is a
 * keydown, char and keyup sequence. Only `<select>` uses the browser's own value setter,
 * because a native dropdown is not a coordinate target a model can see.
 */
export async function performAction(
  cdp: Cdp,
  request: BrowserActRequest,
): Promise<BrowserActOutcome> {
  const resolved = await resolveRef(cdp, request);
  if ('error' in resolved) return { ok: false, reason: resolved.error };
  const { node, backendId } = resolved;
  const outcome: BrowserActOutcome = {
    ok: true,
    role: node.role,
    name: node.name,
    ...(node.frameId === undefined ? {} : { frameId: node.frameId }),
  };
  try {
    switch (request.action) {
      case 'scroll': {
        await cdp.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendId });
        return outcome;
      }
      case 'hover': {
        const point = await centerOf(cdp, backendId);
        if (point === null) return { ok: false, reason: 'the target has no box on screen' };
        await cdp.sendCommand('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: point.x,
          y: point.y,
        });
        return outcome;
      }
      case 'click':
      case 'doubleClick':
      case 'rightClick': {
        const point = await centerOf(cdp, backendId);
        if (point === null) return { ok: false, reason: 'the target has no box on screen' };
        if (request.action === 'doubleClick') await clickAt(cdp, point, 'left', 2);
        else await clickAt(cdp, point, request.action === 'rightClick' ? 'right' : 'left');
        return outcome;
      }
      case 'type': {
        await cdp.sendCommand('DOM.focus', { backendNodeId: backendId });
        if (request.replace !== false) {
          // Select the field's content so typing replaces it, through the browser's own
          // selection model rather than a synthetic value assignment.
          const modifier = process.platform === 'darwin' ? MODIFIERS['Meta']! : MODIFIERS['Control']!;
          await cdp.sendCommand('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            modifiers: modifier,
          });
          await cdp.sendCommand('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'a',
            code: 'KeyA',
            windowsVirtualKeyCode: 65,
            modifiers: modifier,
          });
        }
        await cdp.sendCommand('Input.insertText', { text: request.text ?? '' });
        return outcome;
      }
      case 'press': {
        await cdp.sendCommand('DOM.focus', { backendNodeId: backendId });
        const { key, modifiers } = parseKey(request.key ?? 'Enter');
        const mapping = KEY_CODES[key];
        if (mapping === undefined) return { ok: false, reason: `unsupported key: ${key}` };
        const base = {
          key,
          code: mapping.code,
          windowsVirtualKeyCode: mapping.keyCode,
          nativeVirtualKeyCode: mapping.keyCode,
          modifiers,
        };
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
        if (mapping.text !== undefined) {
          await cdp.sendCommand('Input.dispatchKeyEvent', {
            type: 'char',
            ...base,
            text: mapping.text,
          });
        }
        await cdp.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        return outcome;
      }
      case 'select': {
        const value = request.text ?? '';
        const resolvedNode = await cdp.sendCommand('DOM.resolveNode', { backendNodeId: backendId });
        if (
          typeof resolvedNode !== 'object' ||
          resolvedNode === null ||
          !('object' in resolvedNode)
        ) {
          return { ok: false, reason: 'the target cannot be resolved' };
        }
        const object: unknown = resolvedNode.object;
        if (typeof object !== 'object' || object === null || !('objectId' in object)) {
          return { ok: false, reason: 'the target cannot be resolved' };
        }
        const objectId: unknown = object.objectId;
        if (typeof objectId !== 'string') {
          return { ok: false, reason: 'the target cannot be resolved' };
        }
        const applied = readResultValue(
          await cdp.sendCommand('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration:
              'function (value) { const el = this; if (!el || el.tagName !== "SELECT") return false;' +
              ' const options = Array.from(el.options || []);' +
              ' const match = options.find((option) => option.value === value)' +
              ' || options.find((option) => option.text.trim() === value);' +
              ' if (!match) return false;' +
              ' el.value = match.value;' +
              ' el.dispatchEvent(new Event("input", { bubbles: true }));' +
              ' el.dispatchEvent(new Event("change", { bubbles: true }));' +
              ' return true; }',
            arguments: [{ value }],
            returnByValue: true,
          }),
        );
        if (applied !== true) return { ok: false, reason: `no option matches "${value}"` };
        return outcome;
      }
      default:
        return { ok: false, reason: `unsupported action: ${String(request.action)}` };
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

/**
 * Bounded waiting. The protocol has no "wait for the page to be ready" verb, so this
 * polls the state the caller named and returns as soon as it holds, with the observed
 * value either way. It never runs past the timeout it was given.
 */
export async function waitFor(
  cdp: Cdp,
  request: BrowserWaitRequest,
  state: () => BrowserState,
): Promise<BrowserWaitOutcome> {
  // The bridge rejects a call after its own 15s timeout, so a longer wait here could only
  // fail with a timeout the model never asked for. Stay below that shared deadline.
  const timeoutMs = Math.min(Math.max(request.timeoutMs ?? 8_000, 100), 10_000);
  const deadline = Date.now() + timeoutMs;
  const value = request.value ?? '';
  for (;;) {
    const current = state();
    let matched = false;
    switch (request.for) {
      case 'url': {
        try {
          matched = new RegExp(value).test(current.url);
        } catch {
          matched = current.url.includes(value);
        }
        break;
      }
      case 'title':
        matched = current.title.includes(value);
        break;
      case 'text': {
        const wanted = value.trim();
        if (wanted.length === 0) {
          matched = true;
          break;
        }
        // A navigation destroys the execution context mid-poll, so an evaluate failure is
        // "not yet", not a failed wait: the next poll runs against the new document.
        try {
          matched =
            readResultValue(
              await cdp.sendCommand('Runtime.evaluate', {
                expression:
                  '(() => { const text = document.body ? document.body.innerText : "";' +
                  ` return text.includes(${JSON.stringify(wanted)}); })()`,
                returnByValue: true,
              }),
            ) === true;
        } catch {
          matched = false;
        }
        break;
      }
      default:
        // A page that is not loading has reached whatever state it will reach.
        matched = !current.loading;
        break;
    }
    if (matched) return { ok: true, state: current };
    if (Date.now() >= deadline) {
      return {
        ok: false,
        state: current,
        reason: `timed out after ${timeoutMs}ms waiting for ${request.for}`,
      };
    }
    await sleep(120);
  }
}

/** The page's own viewport, so a screenshot can be described honestly. */
export async function viewport(cdp: Cdp): Promise<{ width: number; height: number } | null> {
  const layout = await cdp.sendCommand('Page.getLayoutMetrics');
  if (typeof layout !== 'object' || layout === null || !('cssLayoutViewport' in layout)) return null;
  const box: unknown = layout.cssLayoutViewport;
  if (typeof box !== 'object' || box === null) return null;
  const width: unknown = 'clientWidth' in box ? box.clientWidth : undefined;
  const height: unknown = 'clientHeight' in box ? box.clientHeight : undefined;
  if (typeof width !== 'number' || typeof height !== 'number') return null;
  return { width, height };
}
