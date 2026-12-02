import { z } from 'zod';
import type { CanUseTool } from './types.js';
import type { SubagentConfig } from './protocol.js';
import { PERMISSION_MODES } from './permission-mode.js';

const RESERVED_CLI_FLAGS = new Set([
  '--input-format',
  '--output-format',
  '-o',
  '--channel',
  '--model',
  '-m',
  '--auth-type',
  '--fallback-model',
  '--approval-mode',
  '--yolo',
  '-y',
  '--insecure',
  '--no-insecure',
  '--core-tools',
  '--exclude-tools',
  '--allowed-tools',
  '--max-tool-calls',
  '--max-subagent-depth',
  '--resume',
  '-r',
  '--continue',
  '-c',
  '--session-id',
  '--fork-session',
  '--max-session-turns',
  '--system-prompt',
  '--append-system-prompt',
  '--include-directories',
  '--add-dir',
  '--allowed-mcp-server-names',
  '--extensions',
  '-e',
  '--proxy',
  '--sandbox',
  '--no-sandbox',
  '-s',
  '--sandbox-image',
  '--sandbox-session-id',
  '--safe-mode',
  '--no-safe-mode',
  '--worktree',
  '--disabled-slash-commands',
  '--include-partial-messages',
  '--chat-recording',
  '--openai-logging',
  '--openai-logging-dir',
  '--openai-base-url',
  '--openai-api-key',
  '--mcp-config',
  '--prompt',
  '-p',
  '--prompt-interactive',
  '-i',
  '--json-schema',
  '--json-fd',
  '--json-file',
  '--input-file',
]);

/**
 * OAuth configuration for MCP servers
 *
 * 日本語
 * MCP サーバーの OAuth 設定。
 */
export const McpOAuthConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    clientId: z
      .string()
      .min(1, 'clientId must be a non-empty string')
      .optional(),
    clientSecret: z.string().optional(),
    scopes: z.array(z.string()).optional(),
    redirectUri: z.string().optional(),
    authorizationUrl: z.string().optional(),
    tokenUrl: z.string().optional(),
    audiences: z.array(z.string()).optional(),
    tokenParamName: z.string().optional(),
    registrationUrl: z.string().optional(),
  })
  .strict();

/**
 * CLI MCP Server configuration schema
 *
 * Supports multiple transport types:
 * - stdio: command, args, env, cwd
 * - SSE: url
 * - Streamable HTTP: httpUrl, headers
 * - WebSocket: tcp
 *
 * 日本語
 * CLI の MCP サーバー設定のスキーマ。通信方式ごとに次の項目を使う。
 * - 標準入出力（stdio）では command、args、env、cwd。
 * - SSE では url。
 * - Streamable HTTP では httpUrl、headers。
 * - WebSocket では tcp。
 */
export const CLIMcpServerConfigSchema = z.object({
  // For stdio transport
  //
  // 日本語
  // 標準入出力（stdio）の設定
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  // For SSE transport
  //
  // 日本語
  // SSE の設定
  url: z.string().optional(),
  // For streamable HTTP transport
  //
  // 日本語
  // Streamable HTTP の設定
  httpUrl: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  // For WebSocket transport
  //
  // 日本語
  // WebSocket の設定
  tcp: z.string().optional(),
  // Common
  //
  // 日本語
  // 各方式に共通する設定
  timeout: z.number().optional(),
  versionNegotiation: z.enum(['auto', 'legacy']).optional(),
  appResourceMaxBytes: z.number().optional(),
  appResourceTimeoutMs: z.number().optional(),
  trust: z.boolean().optional(),
  // Metadata
  //
  // 日本語
  // メタデータ
  description: z.string().optional(),
  includeTools: z.array(z.string()).optional(),
  excludeTools: z.array(z.string()).optional(),
  extensionName: z.string().optional(),
  // OAuth configuration
  //
  // 日本語
  // OAuth の設定
  oauth: McpOAuthConfigSchema.optional(),
  authProviderType: z
    .enum([
      'dynamic_discovery',
      'google_credentials',
      'service_account_impersonation',
    ])
    .optional(),
  // Service Account Configuration
  //
  // 日本語
  // サービスアカウントの設定
  targetAudience: z.string().optional(),
  targetServiceAccount: z.string().optional(),
});

/**
 * SDK MCP Server configuration schema
 *
 * 日本語
 * SDK に組み込んだ MCP サーバーの設定スキーマ。
 */
export const SdkMcpServerConfigSchema = z.object({
  type: z.literal('sdk'),
  name: z.string().min(1, 'name must be a non-empty string'),
  instance: z.custom<{
    connect(transport: unknown): Promise<void>;
    close(): Promise<void>;
  }>(
    (val) =>
      val &&
      typeof val === 'object' &&
      'connect' in val &&
      typeof val.connect === 'function',
    { message: 'instance must be an MCP Server with connect method' },
  ),
});

/**
 * Unified MCP Server configuration schema
 *
 * 日本語
 * MCP サーバーの共通設定スキーマ。
 */
export const McpServerConfigSchema = z.union([
  CLIMcpServerConfigSchema,
  SdkMcpServerConfigSchema,
]);

export const RunConfigSchema = z.object({
  max_time_minutes: z.number().optional(),
  max_turns: z.number().optional(),
});

export const SubagentConfigSchema = z.object({
  name: z.string().min(1, 'Name must be a non-empty string'),
  description: z.string().min(1, 'Description must be a non-empty string'),
  tools: z.array(z.string()).optional(),
  systemPrompt: z.string().min(1, 'System prompt must be a non-empty string'),
  model: z.string().optional(),
  runConfig: RunConfigSchema.partial().optional(),
  color: z.string().optional(),
  isBuiltin: z.boolean().optional(),
});

export const TimeoutConfigSchema = z.object({
  canUseTool: z.number().positive().optional(),
  mcpRequest: z.number().positive().optional(),
  controlRequest: z.number().positive().optional(),
  streamClose: z.number().positive().optional(),
});

const QuerySystemPromptPresetSchema = z
  .object({
    type: z.literal('preset'),
    preset: z.literal('qwen_code'),
    append: z
      .string()
      .min(1, 'systemPrompt.append must be a non-empty string')
      .optional(),
  })
  .strict();

export const QueryOptionsSchema = z
  .object({
    cwd: z.string().optional(),
    model: z.string().optional(),
    pathToQwenExecutable: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    systemPrompt: z
      .union([
        z.string().min(1, 'systemPrompt must be a non-empty string'),
        QuerySystemPromptPresetSchema,
      ])
      .optional(),
    permissionMode: z.enum(PERMISSION_MODES).optional(),
    canUseTool: z
      .custom<CanUseTool>((val) => typeof val === 'function', {
        message: 'canUseTool must be a function',
      })
      .optional(),
    mcpServers: z.record(z.string(), McpServerConfigSchema).optional(),
    abortController: z.instanceof(AbortController).optional(),
    debug: z.boolean().optional(),
    stderr: z
      .custom<
        (message: string) => void
      >((val) => typeof val === 'function', { message: 'stderr must be a function' })
      .optional(),
    logLevel: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    maxSessionTurns: z.number().int().optional(),
    coreTools: z.array(z.string()).optional(),
    excludeTools: z.array(z.string()).optional(),
    allowedTools: z.array(z.string()).optional(),
    authType: z
      .enum([
        'openai',
        'openai-responses',
        'anthropic',
        'qwen-oauth',
        'qwen-subscription',
        'gemini',
        'vertex-ai',
      ])
      .optional(),
    agents: z
      .array(
        z.custom<SubagentConfig>(
          (val) =>
            !!(
              val &&
              typeof val === 'object' &&
              'name' in val &&
              val.name &&
              'description' in val &&
              val.description &&
              'systemPrompt' in val &&
              val.systemPrompt
            ),
          {
            message:
              'agents must be an array of SubagentConfig objects with non-empty name, description, and systemPrompt',
          },
        ),
      )
      .optional(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    workflowMode: z.boolean().optional(),
    includePartialMessages: z.boolean().optional(),
    continue: z.boolean().optional(),
    resume: z.string().optional(),
    sessionId: z.string().optional(),
    forkSession: z.boolean().optional(),
    maxToolCalls: z.number().int().min(-1).optional(),
    maxSubagentDepth: z.number().int().min(1).max(100).optional(),
    includeDirectories: z
      .array(
        z.string().refine((s) => !s.includes(','), {
          message: 'includeDirectories items cannot contain commas',
        }),
      )
      .optional(),
    extraArgs: z
      .array(z.string().min(1, 'extraArgs items cannot be empty'))
      .superRefine((args, ctx) => {
        const blocked = args.find((arg) =>
          RESERVED_CLI_FLAGS.has(arg.split('=')[0] ?? ''),
        );
        if (blocked) {
          ctx.addIssue({
            code: 'custom',
            message: `extraArgs cannot contain reserved flag: ${blocked}`,
          });
        }
      })
      .optional(),
    extensions: z
      .array(
        z.string().refine((s) => !s.includes(','), {
          message: 'extensions items cannot contain commas',
        }),
      )
      .optional(),
    allowedMcpServerNames: z
      .array(
        z.string().refine((s) => !s.includes(','), {
          message: 'allowedMcpServerNames items cannot contain commas',
        }),
      )
      .optional(),
    fallbackModel: z
      .array(
        z.string().refine((s) => !s.includes(','), {
          message: 'fallbackModel items cannot contain commas',
        }),
      )
      .max(3, 'fallbackModel supports a maximum of 3 models')
      .optional(),
    proxy: z.string().trim().min(1, 'proxy cannot be empty').optional(),
    sandbox: z.boolean().optional(),
    safeMode: z.boolean().optional(),
    insecure: z.boolean().optional(),
    worktree: z.boolean().optional(),
    disabledSlashCommands: z
      .array(
        z.string().refine((s) => !s.includes(','), {
          message: 'disabledSlashCommands items cannot contain commas',
        }),
      )
      .optional(),
    timeout: TimeoutConfigSchema.optional(),
  })
  .strict()
  .refine((data) => !data.forkSession || data.resume || data.continue, {
    message: 'forkSession requires resume or continue to be set',
  });
