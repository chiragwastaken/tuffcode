import type { SearchProviderId, SearchStatus, SearchTestResult } from '@tuffcode/contracts';
import { Button, Card, Input, Select, Spinner } from '@tuffcode/ui';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { SettingsRow } from '../../components/settings/settings-row';
import { SettingsSectionHeader } from '../../components/settings/settings-section-header';
import { useSettingsDraft } from '../../components/settings/use-settings-draft';
import { useRpc } from '../../rpc/rpc-context';

const KEYS = ['searchProvider'] as const;

const PROVIDERS: { value: SearchProviderId; label: string }[] = [
  { value: 'brave', label: 'Brave Search' },
  { value: 'exa', label: 'Exa' },
];

function statusText(status: SearchStatus): string {
  if (status.source === 'env') return 'Using TUFFCODE_SEARCH_API_KEY from the environment.';
  if (status.keyConfigured) return 'A key is stored in the OS keychain.';
  return 'No key configured, so web_search is not offered.';
}

/**
 * Web search provider and key. The provider is a settings row and saves on change; the
 * key goes straight to the OS keychain and is never returned by an RPC call. A headless
 * server can skip the key field and set TUFFCODE_SEARCH_API_KEY instead.
 */
export function SearchSection() {
  const rpc = useRpc();
  const controller = useSettingsDraft(KEYS);
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [busy, setBusy] = useState<'key' | 'clear' | 'test' | null>(null);
  const [testResult, setTestResult] = useState<SearchTestResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const provider = controller.draft?.searchProvider ?? 'brave';

  useEffect(() => {
    let live = true;
    void rpc
      .request('search.status', {})
      .then((next) => {
        if (live) setStatus(next);
      })
      .catch((error: unknown) => {
        if (live) {
          setActionError(error instanceof Error ? error.message : 'Could not read the search key.');
        }
      });
    return () => {
      live = false;
    };
  }, [rpc]);

  async function changeProvider(value: string | null): Promise<void> {
    if (value === null) return;
    setActionError(null);
    setTestResult(null);
    const searchProvider = value as SearchProviderId;
    // The select is bound to the draft, so update it before the store round-trip;
    // otherwise the control snaps back to the stored value until the section remounts.
    controller.update({ searchProvider });
    await controller.save({ searchProvider });
    try {
      setStatus(await rpc.request('search.status', {}));
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not read the search key.');
    }
  }

  async function saveKey(): Promise<void> {
    const key = keyDraft.trim();
    if (key.length === 0) return;
    setBusy('key');
    setActionError(null);
    setTestResult(null);
    try {
      const next = await rpc.request('search.setKey', { provider, key });
      setStatus(next);
      setKeyDraft('');
      toast.success('Search key saved to the OS keychain.');
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not save the search key.');
    } finally {
      setBusy(null);
    }
  }

  async function clearKey(): Promise<void> {
    setBusy('clear');
    setActionError(null);
    setTestResult(null);
    try {
      const next = await rpc.request('search.clearKey', { provider });
      setStatus(next);
      toast.success('Search key cleared.');
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not clear the search key.');
    } finally {
      setBusy(null);
    }
  }

  async function test(): Promise<void> {
    setBusy('test');
    setActionError(null);
    try {
      setTestResult(await rpc.request('search.test', {}));
    } catch (error) {
      setTestResult({
        ok: false,
        hits: 0,
        detail: error instanceof Error ? error.message : 'Could not run the search test.',
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-1 flex-col gap-4" data-testid="search-section">
      <SettingsSectionHeader
        title="Web search"
        description="The provider and key behind the web_search tool. The key goes to the OS keychain and never into settings or a log."
      />
      <Card>
        <div className="divide-y divide-border">
          <SettingsRow
            label="Provider"
            htmlFor="search-provider"
            description="Brave has a free monthly query tier; Exa gives free credits each month. A search sends the query to this provider."
            error={controller.error ?? undefined}
          >
            <Select
              id="search-provider"
              aria-label="Search provider"
              options={PROVIDERS}
              value={provider}
              disabled={controller.saving}
              onValueChange={(value) => void changeProvider(value)}
            />
          </SettingsRow>
          <SettingsRow
            label="API key"
            htmlFor="search-key"
            description={status === null ? 'Checking the key.' : statusText(status)}
            error={actionError ?? undefined}
          >
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="search-key"
                type="password"
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1"
                placeholder="Paste the provider key"
                value={keyDraft}
                onChange={(event) => setKeyDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void saveKey();
                  }
                }}
              />
              <Button
                size="sm"
                variant="primary"
                data-testid="search-save-key"
                disabled={busy !== null || keyDraft.trim().length === 0}
                onClick={() => void saveKey()}
              >
                {busy === 'key' ? <Spinner size="sm" label="Saving" /> : null}
                Save key
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null || status?.source !== 'stored'}
                onClick={() => void clearKey()}
              >
                {busy === 'clear' ? <Spinner size="sm" label="Clearing" /> : null}
                Clear
              </Button>
            </div>
          </SettingsRow>
          <SettingsRow
            label="Test"
            description="Runs one search with the configured provider and reports the hit count or the error. It does not retry."
          >
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                data-testid="search-test"
                disabled={busy !== null || status?.keyConfigured !== true}
                onClick={() => void test()}
              >
                {busy === 'test' ? <Spinner size="sm" label="Searching" /> : null}
                Test search
              </Button>
              {testResult === null ? null : (
                <span
                  data-testid="search-test-result"
                  className={testResult.ok ? 'text-xs text-success' : 'text-xs text-error'}
                >
                  {testResult.detail}
                </span>
              )}
            </div>
          </SettingsRow>
        </div>
      </Card>
      <p className="px-1 text-xs leading-5 text-muted-foreground">
        Headless runs can set <code className="font-mono">TUFFCODE_SEARCH_API_KEY</code> instead of
        storing a key. A stored key wins over the environment variable.
      </p>
    </div>
  );
}
