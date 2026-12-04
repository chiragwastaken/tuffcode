import { describe, expect, it } from 'vitest';
import { performAction, snapshotAccessibility, waitFor, type Cdp } from './browser-cdp';

/** A protocol fake that answers each domain read from the given tables. */
function fakeCdp(options: {
  ax?: unknown[];
  flattened?: unknown;
  flatError?: string;
  calls?: string[];
}): Cdp {
  return {
    sendCommand: async (method) => {
      options.calls?.push(method);
      if (method === 'DOM.getFlattenedDocument') {
        if (options.flatError !== undefined) throw new Error(options.flatError);
        return { nodes: options.flattened ?? [] };
      }
      if (method === 'Accessibility.getFullAXTree') return { nodes: options.ax ?? [] };
      return {};
    },
  };
}

const button = {
  role: { value: 'button' },
  name: { value: 'Send' },
  backendDOMNodeId: 9,
};

describe('snapshotAccessibility', () => {
  it('enables the DOM domain before reading the flattened document', async () => {
    const calls: string[] = [];
    await snapshotAccessibility(
      fakeCdp({ ax: [button], flatError: 'nope', calls }),
    );
    // Reading the DOM without enabling it rejects with "DOM agent hasn't been enabled",
    // so the enable must precede the read on every snapshot.
    expect(calls).toEqual([
      'Accessibility.enable',
      'DOM.enable',
      'DOM.getFlattenedDocument',
      'Accessibility.getFullAXTree',
      // The frame tree is read last, so a ref inside a child frame can be refused.
      'Page.getFrameTree',
    ]);
  });

  it('marks a snapshot unclassified when the DOM tree cannot be read', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({ ax: [button], flatError: 'DOM agent has not been enabled' }),
    );
    // The fail-closed half: a lost DOM read must never grade a submit button safe.
    expect(result.unclassified).toBe(true);
    expect(result.nodes[0]).toEqual({ role: 'button', name: 'Send', backendId: 9 });
    expect(result.nodes[0]?.submit).toBeUndefined();
  });

  it('flags a submit button and a password field from the DOM tree', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          button,
          {
            role: { value: 'textbox' },
            name: { value: 'Password' },
            backendDOMNodeId: 10,
            value: { value: 'secret' },
          },
        ],
        flattened: [
          { nodeId: 1, nodeName: 'FORM', backendNodeId: 1 },
          { nodeId: 2, nodeName: 'BUTTON', parentId: 1, backendNodeId: 9, attributes: ['type', 'submit'] },
          { nodeId: 3, nodeName: 'INPUT', parentId: 1, backendNodeId: 10, attributes: ['type', 'password'] },
        ],
      }),
    );
    expect(result.unclassified).toBe(false);
    expect(result.nodes[0]).toMatchObject({ submit: true, form: true });
    expect(result.nodes[1]).toMatchObject({ password: true, form: true });
    // A password value never reaches the model.
    expect(result.nodes[1]?.value).toBeUndefined();
  });

  it('drops structural nodes so an unnamed form cannot shift every ref', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          { role: { value: 'RootWebArea' }, name: { value: 'Form' } },
          { role: { value: 'form' }, name: { value: '' } },
          { role: { value: 'link' }, name: { value: 'More' }, backendDOMNodeId: 4 },
        ],
        flattened: [],
      }),
    );
    expect(result.nodes.map((node) => `${node.role}:${node.name}`)).toEqual(['link:More']);
  });

  it('keeps the live value of a text field and the checked state of a control', async () => {
    const result = await snapshotAccessibility(
      fakeCdp({
        ax: [
          {
            role: { value: 'checkbox' },
            name: { value: 'Remember me' },
            backendDOMNodeId: 11,
            properties: [{ name: 'checked', value: { value: true } }],
          },
          {
            role: { value: 'textbox' },
            name: { value: 'Email' },
            backendDOMNodeId: 12,
            value: { value: 'a@b.test' },
          },
        ],
        flattened: [],
      }),
    );
    expect(result.nodes[0]?.state).toEqual({ checked: true });
    expect(result.nodes[1]?.value).toBe('a@b.test');
  });
});

describe('frame safety', () => {
  it('refuses a ref inside a child frame instead of clicking top-level coordinates', async () => {
    const cdp: Cdp = {
      sendCommand: async (method) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' } } };
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              {
                role: { value: 'button' },
                name: { value: 'Pay' },
                backendDOMNodeId: 21,
                frameId: 'CHILD',
              },
            ],
          };
        }
        return {};
      },
    };
    const outcome = await performAction(cdp, { action: 'click', ref: 1, role: 'button', name: 'Pay' });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('iframe');
  });

  it('still acts on a node in the main frame', async () => {
    const methods: string[] = [];
    const cdp: Cdp = {
      sendCommand: async (method) => {
        methods.push(method);
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' } } };
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { role: { value: 'button' }, name: { value: 'Pay' }, backendDOMNodeId: 21, frameId: 'MAIN' },
            ],
          };
        }
        if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
        return {};
      },
    };
    const outcome = await performAction(cdp, { action: 'click', ref: 1, role: 'button', name: 'Pay' });
    expect(outcome.ok).toBe(true);
    expect(methods).toContain('Input.dispatchMouseEvent');
  });
});

describe('performAction', () => {
  const ax = [
    { role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 9 },
    {
      role: { value: 'button' },
      name: { value: 'Off' },
      backendDOMNodeId: 12,
      properties: [{ name: 'disabled', value: { value: true } }],
    },
  ];

  function recordingCdp(): { cdp: Cdp; calls: Array<{ method: string; params?: Record<string, unknown> }> } {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    return {
      calls,
      cdp: {
        sendCommand: async (method, params) => {
          calls.push({ method, params });
          if (method === 'Accessibility.getFullAXTree') return { nodes: ax };
          if (method === 'DOM.getBoxModel') return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } };
          return {};
        },
      },
    };
  }

  it('refuses a stale ref instead of acting on whatever moved into that slot', async () => {
    const { cdp, calls } = recordingCdp();
    const outcome = await performAction(cdp, {
      action: 'click',
      ref: 1,
      role: 'button',
      name: 'Different label',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('stale');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);
  });

  it('refuses input on a disabled control but still scrolls to it', async () => {
    const { cdp, calls } = recordingCdp();
    const refused = await performAction(cdp, { action: 'click', ref: 2, role: 'button', name: 'Off' });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('disabled');
    expect(calls.some((call) => call.method === 'Input.dispatchMouseEvent')).toBe(false);

    const skipped = await performAction(cdp, { action: 'scroll', ref: 2, role: 'button', name: 'Off' });
    expect(skipped.ok).toBe(true);
  });

  it('clicks at the box centre with real mouse events', async () => {
    const { cdp, calls } = recordingCdp();
    const outcome = await performAction(cdp, { action: 'click', ref: 1, role: 'button', name: 'Send' });
    expect(outcome.ok).toBe(true);
    const pressed = calls.find(
      (call) => call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
    );
    // The quad [10,20 30,20 30,40 10,40] centres on x 20, y 30.
    expect(pressed?.params).toMatchObject({ x: 20, y: 30, button: 'left', clickCount: 1 });
  });

  it('sends two press/release pairs for a double click', async () => {
    const { cdp, calls } = recordingCdp();
    await performAction(cdp, { action: 'doubleClick', ref: 1, role: 'button', name: 'Send' });
    const presses = calls.filter(
      (call) => call.method === 'Input.dispatchMouseEvent' && call.params?.['type'] === 'mousePressed',
    );
    expect(presses.map((call) => call.params?.['clickCount'])).toEqual([1, 2]);
  });
});

describe('waitFor', () => {
  it('treats a navigation mid-poll as not-yet instead of failing the wait', async () => {
    let polls = 0;
    const cdp: Cdp = {
      sendCommand: async (method) => {
        if (method === 'Runtime.evaluate') {
          polls += 1;
          // The first evaluate lands in a destroyed execution context, as a navigation does.
          if (polls === 1) throw new Error('Execution context was destroyed');
          return { result: { value: true } };
        }
        return {};
      },
    };
    const outcome = await waitFor(cdp, { for: 'text', value: 'Loaded', timeoutMs: 2_000 }, () => ({
      url: 'https://example.test/',
      title: 'Example',
      loading: false,
      canGoBack: false,
      canGoForward: false,
    }));
    expect(outcome.ok).toBe(true);
    expect(polls).toBeGreaterThan(1);
  });

  it('reports the observed state when the timeout expires', async () => {
    const cdp: Cdp = { sendCommand: async () => ({}) };
    const outcome = await waitFor(cdp, { for: 'title', value: 'Never', timeoutMs: 120 }, () => ({
      url: 'https://example.test/',
      title: 'Example',
      loading: false,
      canGoBack: false,
      canGoForward: false,
    }));
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('timed out');
    expect(outcome.state.title).toBe('Example');
  });
});
