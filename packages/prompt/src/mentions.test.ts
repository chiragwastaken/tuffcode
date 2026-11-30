import { describe, expect, it } from 'vitest';
import { assemblePrompt, type PromptAssemblyInput } from './assemble.js';

const base: PromptAssemblyInput = {
  turnContext: {
    date: '2026-01-01',
    mode: 'work',
    cwd: '/work',
    projectName: 'project',
    brainSlice: '',
  },
  userMessage: 'hello',
};

describe('mentions section', () => {
  it('renders after review comments and after the cache breakpoint', () => {
    const mentions = '## Mentioned files\n### notes.txt:1-2\n1 | alpha\n2 | beta';
    const assembly = assemblePrompt({ ...base, reviewComments: '- src/a.ts:3: check', mentions });
    const names = assembly.sections.map((entry) => entry.name);
    expect(names).toContain('mentions');
    expect(names.indexOf('mentions')).toBeGreaterThan(names.indexOf('review-comments'));
    expect(names.indexOf('mentions')).toBeLessThan(names.indexOf('turn-context'));
    expect(assembly.staticPrefix).not.toContain('## Mentioned files');
    expect(assembly.dynamicPrompt).toContain('## Mentioned files');
    expect(assembly.sections.at(-1)?.text).toBe('hello');
  });

  it('omits the section when the message had no valid mention', () => {
    const assembly = assemblePrompt(base);
    expect(assembly.sections.map((entry) => entry.name)).not.toContain('mentions');
    expect(assembly.systemPrompt).not.toContain('## Mentioned files');
  });
});
