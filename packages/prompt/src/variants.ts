/**
 * Small per-model deltas over the shared core.
 *
 * Research across reference agents converged on one short universal core plus a few
 * model-specific habits. Each variant is at most three lines, and the default is the
 * one habit every tool-calling model benefits from.
 */
const PARALLEL_CALLS = 'Batch independent tool calls in one message.';

const CLAUDE_VARIANT = `Act first, then report what you observed. Do not restate the request; the user sees the tool calls.`;

const GPT_VARIANT = `${PARALLEL_CALLS}
Keep prose terse.`;

const GEMINI_VARIANT = `State the next step in one line before each tool call.
${PARALLEL_CALLS}`;

const TERSER_VARIANT = 'Prefer fewer, larger tool calls over many small ones.';

export function modelVariant(providerId: string, modelId: string): string {
  const provider = providerId.toLowerCase();
  const model = modelId.toLowerCase();
  const both = `${provider} ${model}`;
  if (/claude|anthropic|sonnet|opus|haiku/.test(both)) return CLAUDE_VARIANT;
  if (/gemini|google/.test(both)) return GEMINI_VARIANT;
  if (/gpt|openai|codex/.test(both) || /(^|[-_/])o[13]($|[-_/])/.test(model)) return GPT_VARIANT;
  if (/qwen|kimi|moonshot|deepseek/.test(both)) return TERSER_VARIANT;
  return PARALLEL_CALLS;
}
