import type { Capabilities } from '@tuffcode/contracts';
import { Button, Card, Textarea, buttonVariants } from '@tuffcode/ui';
import { useState, type FormEvent } from 'react';
import { SaveBar } from '../../components/settings/save-bar';
import { SettingsRow } from '../../components/settings/settings-row';
import { SettingsSectionHeader } from '../../components/settings/settings-section-header';
import { useSettingsDraft } from '../../components/settings/use-settings-draft';

const KEYS = ['capabilities', 'brainEnabled', 'browser'] as const;

const ORIGIN_LINE = /^https?:\/\/[^\s/]+$/i;

/** One origin per line; blank lines, duplicates and non-http(s) entries are dropped. */
function parseOrigins(text: string): string[] {
  return [
    ...new Set(
      text
        .split('\n')
        .map((line) => line.trim().toLowerCase())
        .filter((line) => ORIGIN_LINE.test(line)),
    ),
  ];
}

const ROWS: { key: keyof Capabilities; label: string; description: string }[] = [
  {
    key: 'skills',
    label: 'Skills',
    description:
      '$name loads a skill into the message; other skills load on demand with the skill tool.',
  },
  {
    key: 'connectors',
    label: 'Connectors (MCP)',
    description: 'Enabled MCP servers and their tools are offered to agents.',
  },
  {
    key: 'subagents',
    label: 'Subagents',
    description: 'Agents may spawn, steer, wait for and stop typed subagents.',
  },
  {
    key: 'todo',
    label: 'Task list',
    description: 'Agents keep a live todo list for multi-step work.',
  },
  {
    key: 'webFetch',
    label: 'Web fetch',
    description:
      'Agents may read public web pages. Asks first in Ask mode; private hosts are refused.',
  },
  {
    key: 'webSearch',
    label: 'Web search',
    description:
      'Agents may search the web for docs and errors. Asks first outside Full auto; absent until a provider key is set.',
  },
  {
    key: 'browser',
    label: 'Browser tab',
    description:
      'The built-in browser panel for previews and docs. Agents may read the page structure (bounded, with element refs), console messages, network requests and the current URL; read-only, never clicks or types.',
  },
  {
    key: 'worktrees',
    label: 'Worktrees',
    description:
      'Adds a worktree option when you start a new chat. Disabled, every chat runs in the project folder.',
  },
];

/** Real switches for what agents may use. Council threads always keep every tool. */
export function CapabilitiesSection() {
  const { draft, dirty, saving, error, update, reset, submit } = useSettingsDraft(KEYS);
  const [cookieState, setCookieState] = useState<string | null>(null);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void submit();
  }

  const capabilities = draft?.capabilities;
  const browser = draft?.browser;
  const approvals = browser?.approvals ?? [];
  const canClearCookies =
    typeof window !== 'undefined' && window.tuffcode?.browserView?.clearCookies !== undefined;

  async function clearCookies(): Promise<void> {
    if (window.tuffcode?.browserView?.clearCookies === undefined) {
      setCookieState('Only the desktop app can clear browser cookies.');
      return;
    }
    try {
      await window.tuffcode.browserView.clearCookies();
      setCookieState('Cookies cleared.');
    } catch (error) {
      setCookieState(error instanceof Error ? error.message : 'Could not clear cookies.');
    }
  }

  return (
    <form
      className="flex flex-1 flex-col gap-4"
      onSubmit={handleSubmit}
      data-testid="capabilities-section"
    >
      <SettingsSectionHeader
        title="Capabilities"
        description="Turn features on or off for every new turn. Council goals ignore these switches so the council can coordinate with every tool."
      />
      <Card>
        <div className="divide-y divide-border">
          <SettingsRow
            label="Brain memory"
            htmlFor="cap-brain"
            description="Recall and save memories. Manage them in Your Tuffcode."
          >
            <Toggle
              id="cap-brain"
              checked={draft?.brainEnabled ?? true}
              onChange={(checked) => update({ brainEnabled: checked })}
            />
          </SettingsRow>
          {ROWS.map((row) => (
            <SettingsRow
              key={row.key}
              label={row.label}
              htmlFor={`cap-${row.key}`}
              description={row.description}
            >
              <Toggle
                id={`cap-${row.key}`}
                checked={capabilities?.[row.key] ?? true}
                onChange={(checked) => {
                  if (capabilities === undefined) return;
                  update({ capabilities: { ...capabilities, [row.key]: checked } });
                }}
              />
            </SettingsRow>
          ))}
        </div>
      </Card>
      <Card>
        <div className="flex flex-col gap-3 p-3" data-testid="browser-policy">
          <div>
            <p className="text-sm font-medium text-foreground">Browser origins</p>
            <p className="text-xs leading-5 text-muted-foreground">
              Private addresses (localhost, the LAN) need approval even in full auto, unless you
              typed that origin in the pane. The agent can read the page it opens. One origin per
              line, for example http://localhost:5173.
            </p>
          </div>
          <SettingsRow
            label="Allowed origins"
            htmlFor="browser-allowed"
            description="These origins skip the private-address approval."
          >
            <Textarea
              id="browser-allowed"
              data-testid="browser-allowed"
              rows={3}
              spellCheck={false}
              value={(browser?.allowedOrigins ?? []).join('\n')}
              onChange={(event) => {
                if (browser === undefined) return;
                update({ browser: { ...browser, allowedOrigins: parseOrigins(event.target.value) } });
              }}
            />
          </SettingsRow>
          <SettingsRow
            label="Denied origins"
            htmlFor="browser-denied"
            description="These origins are refused even when the agent asks again."
          >
            <Textarea
              id="browser-denied"
              data-testid="browser-denied"
              rows={3}
              spellCheck={false}
              value={(browser?.deniedOrigins ?? []).join('\n')}
              onChange={(event) => {
                if (browser === undefined) return;
                update({ browser: { ...browser, deniedOrigins: parseOrigins(event.target.value) } });
              }}
            />
          </SettingsRow>
          <div>
            <p className="text-sm font-medium text-foreground">Remembered approvals</p>
            {approvals.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                None yet. Approving a private address with Allow and remember adds one until it
                expires.
              </p>
            ) : (
              <ul className="mt-1 divide-y divide-border text-xs" data-testid="browser-approvals">
                {approvals.map((entry) => (
                  <li key={entry.origin} className="flex flex-wrap items-center justify-between gap-2 py-1">
                    <span className="font-mono text-foreground">{entry.origin}</span>
                    <span className="text-muted-foreground">
                      expires {new Date(entry.expiresAt).toLocaleString()}
                    </span>
                    <button
                      type="button"
                      className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                      onClick={() => {
                        if (browser === undefined) return;
                        update({
                          browser: {
                            ...browser,
                            approvals: browser.approvals.filter(
                              (approval) => approval.origin !== entry.origin,
                            ),
                          },
                        });
                      }}
                    >
                      Revoke
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              type="button"
              data-testid="browser-clear-cookies"
              disabled={!canClearCookies}
              onClick={() => void clearCookies()}
            >
              Clear cookies
            </Button>
            <span className="text-xs text-muted-foreground">
              {cookieState ?? 'Cookies live in the dedicated browser partition.'}
            </span>
          </div>
        </div>
      </Card>
      <SaveBar dirty={dirty} saving={saving} error={error} onReset={reset} />
    </form>
  );
}

export function Toggle({
  id,
  checked,
  onChange,
}: {
  id: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label htmlFor={id} className="flex h-9 items-center gap-2 text-sm text-foreground">
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-checked={checked}
        data-testid={id}
        className="size-4 accent-primary"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {checked ? 'On' : 'Off'}
    </label>
  );
}
