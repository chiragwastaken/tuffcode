import { describe, expect, it } from 'vitest';
import { benchInspectArgv, benchInspectOptions } from './bench-inspect';

describe('benchInspectOptions', () => {
  it('adds no execArgv when the benchmark did not ask for an inspector', () => {
    const options = benchInspectOptions({});
    expect(options).toEqual({});
    expect('execArgv' in options).toBe(false);
  });

  it('adds a loopback inspector when the benchmark sets the port', () => {
    expect(benchInspectOptions({ TUFFCODE_BENCH_INSPECT_PORT: '9250' })).toEqual({
      execArgv: ['--inspect=127.0.0.1:9250'],
    });
  });

  it('never binds to a wildcard address', () => {
    for (const argv of [
      benchInspectArgv({ TUFFCODE_BENCH_INSPECT_PORT: '9250' }),
      benchInspectArgv({ TUFFCODE_BENCH_INSPECT_PORT: '1' }),
      benchInspectArgv({ TUFFCODE_BENCH_INSPECT_PORT: '65535' }),
    ]) {
      expect(argv.join(' ')).not.toContain('0.0.0.0');
      expect(argv.join(' ')).toContain('127.0.0.1');
    }
  });

  it('ignores an absent or invalid port', () => {
    for (const raw of [undefined, '', '0', '65536', '-1', '92 50', 'nine', '9250.5']) {
      const options = benchInspectOptions({ TUFFCODE_BENCH_INSPECT_PORT: raw });
      expect(options).toEqual({});
      expect('execArgv' in options).toBe(false);
    }
  });
});
