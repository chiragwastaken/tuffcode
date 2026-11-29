import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { AdapterDeps, PermissionMode, TurnContext } from '@tuffcode/contracts';
import { SUBAGENT_TOOL_NAME, TOOL_NAMES } from '@tuffcode/prompt';
import {
  classifyExtraTool,
  classifySubagentTool,
  type PermissionDecision,
} from '../openai/tools.js';
import { tuffcodeToolSpecs, TUFFCODE_SERVER_NAME } from '../tuffcode-tool-specs.js';

/**
 * Tuffcode's own tools for Claude sessions. The Claude CLI runs its own tool loop, so
 * the harness tools reach it as an in-process SDK MCP server named `tuffcode`. The
 * specs themselves live in `tuffcode-tool-specs.ts`, shared with the ACP adapter.
 */
const PREFIX = `mcp__${TUFFCODE_SERVER_NAME}__`;

/** Every name a profile can speak about: the harness tools and this server's tools. */
const PROFILE_TOOL_NAMES = new Set<string>([
  ...TOOL_NAMES,
  SUBAGENT_TOOL_NAME,
  'mcp',
  'memory',
  'config',
  'todo',
  'skill',
  'web_fetch',
  'web_search',
  'browser',
]);

/** The built-in Claude tools whose harness counterpart the profile governs. */
const VENDOR_TOOL_NAMES: Readonly<Record<string, string>> = {
  Read: 'read',
  Write: 'write',
  Edit: 'edit',
  NotebookEdit: 'edit',
  Bash: 'bash',
  Glob: 'glob',
  Grep: 'grep',
  WebFetch: 'web_fetch',
  WebSearch: 'web_search',
};

/**
 * The harness name behind a Claude tool call, or null when the profile has no say.
 * The built-in file tools and this server's own `mcp__tuffcode__*` tools map; vendor
 * MCP tools and tools Tuffcode does not run keep the approval path.
 */
export function claudeHarnessToolName(toolName: string): string | null {
  if (toolName.startsWith(PREFIX)) {
    const name = toolName.slice(PREFIX.length);
    return PROFILE_TOOL_NAMES.has(name) ? name : null;
  }
  return VENDOR_TOOL_NAMES[toolName] ?? null;
}

/**
 * The permission decision for a `mcp__tuffcode__*` call, or null for any other tool.
 * Mirrors the harness: status reads, todo and skill never ask; spawning, messaging,
 * stopping, config and MCP calls follow the permission ladder.
 */
export function classifyTuffcodeTool(
  toolName: string,
  input: Record<string, unknown>,
  mode: PermissionMode,
): PermissionDecision | null {
  if (!toolName.startsWith(PREFIX)) return null;
  const name = toolName.slice(PREFIX.length);
  if (name === SUBAGENT_TOOL_NAME) return classifySubagentTool(mode, input);
  if (
    name === 'todo' ||
    name === 'skill' ||
    name === 'web_fetch' ||
    name === 'web_search' ||
    name === 'browser' ||
    name === 'memory' ||
    name === 'config' ||
    name === 'mcp'
  ) {
    return classifyExtraTool(name, input, mode);
  }
  return 'deny';
}

/** The in-process server for one turn, or undefined when the turn offers none of the tools. */
export function tuffcodeServer(
  deps: AdapterDeps,
  ctx: TurnContext,
): Record<string, unknown> | undefined {
  const specs = tuffcodeToolSpecs(deps, ctx);
  if (specs.length === 0) return undefined;
  const tools = specs.map((spec) =>
    tool(spec.name, spec.description, spec.schema, (args) =>
      spec.run(args as Record<string, unknown>),
    ),
  );
  return {
    [TUFFCODE_SERVER_NAME]: createSdkMcpServer({
      name: TUFFCODE_SERVER_NAME,
      version: '1.0.0',
      tools,
    }),
  };
}
