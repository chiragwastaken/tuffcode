import { describe, expect, it } from 'vitest';
import { CliUsageError, parseCliArgs } from './args.js';

describe('cli argument parser', () => {
  it('parses a connect command', () => {
    expect(
      parseCliArgs([
        'connect',
        '--host',
        'http://192.168.1.20:4310/',
        '--code',
        'abcd2345',
        '--device-name',
        'laptop',
        '--json',
      ]),
    ).toEqual({
      name: 'connect',
      host: 'http://192.168.1.20:4310',
      code: 'ABCD2345',
      deviceName: 'laptop',
      json: true,
    });
  });

  it('parses a serve command', () => {
    expect(
      parseCliArgs([
        'serve',
        '--port',
        '4310',
        '--bind',
        '0.0.0.0',
        '--public-url',
        'https://box.ts.net',
        '--allow-insecure-lan',
      ]),
    ).toEqual({
      name: 'serve',
      port: 4310,
      bind: '0.0.0.0',
      publicUrl: 'https://box.ts.net',
      allowInsecureLan: true,
      json: false,
    });
  });

  it('accepts the --flag=value form', () => {
    const parsed = parseCliArgs(['connect', '--host=http://127.0.0.1:4310', '--code=ABCD2345']);
    expect(parsed).toMatchObject({
      name: 'connect',
      host: 'http://127.0.0.1:4310',
      code: 'ABCD2345',
    });
  });

  it('rejects an unknown flag', () => {
    expect(() => parseCliArgs(['connect', '--host', 'http://127.0.0.1:4310', '--bogus'])).toThrow(
      /unknown flag: --bogus/,
    );
  });

  it('refuses a session credential on the command line', () => {
    for (const flag of ['--token', '--session', '--password', '--credential']) {
      expect(() =>
        parseCliArgs(['connect', '--host', 'http://127.0.0.1:4310', flag, 'abc']),
      ).toThrow(/never read from the command line/);
    }
  });

  it('rejects a flag with no value', () => {
    expect(() => parseCliArgs(['connect', '--host'])).toThrow(CliUsageError);
    expect(() => parseCliArgs(['connect', '--host', '--code', 'ABCD2345'])).toThrow(
      /--host needs a value/,
    );
  });

  it('rejects a boolean flag given a value', () => {
    expect(() => parseCliArgs(['connect', '--host', 'http://x.test', '--json=1'])).toThrow(
      /--json takes no value/,
    );
  });

  it('rejects a repeated flag', () => {
    expect(() =>
      parseCliArgs(['connect', '--host', 'http://a.test', '--host', 'http://b.test']),
    ).toThrow(/--host was given twice/);
  });

  it('rejects a pairing code that cannot be read off a screen', () => {
    expect(() =>
      parseCliArgs(['connect', '--host', 'http://x.test', '--code', 'ABCD-234']),
    ).toThrow(/--code must be the 8 character code/);
  });

  it('rejects a host that is not an origin', () => {
    expect(() => parseCliArgs(['connect', '--host', 'http://x.test/threads'])).toThrow(
      /must be an origin/,
    );
    expect(() => parseCliArgs(['connect', '--host', 'ftp://x.test'])).toThrow(/http or https/);
  });

  it('rejects an out of range port', () => {
    expect(() => parseCliArgs(['serve', '--port', '0', '--bind', '127.0.0.1'])).toThrow(
      /between 1 and 65535/,
    );
    expect(() => parseCliArgs(['serve', '--port', '70000', '--bind', '127.0.0.1'])).toThrow(
      /between 1 and 65535/,
    );
  });

  it('rejects a positional argument', () => {
    expect(() => parseCliArgs(['connect', 'http://x.test'])).toThrow(/unexpected argument/);
  });

  it('prints help for no command or --help', () => {
    expect(parseCliArgs([])).toEqual({ name: 'help' });
    expect(parseCliArgs(['--help'])).toEqual({ name: 'help' });
    expect(parseCliArgs(['connect', '--help'])).toEqual({ name: 'help' });
  });

  it('rejects an unknown command', () => {
    expect(() => parseCliArgs(['pair'])).toThrow(/unknown command: pair/);
  });
});
