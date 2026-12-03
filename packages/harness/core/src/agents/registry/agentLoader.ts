/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// サブエージェント定義を各種ソースから読み込み、内部表現 AgentDefinition に変換するローダー。
// - Markdown + YAML フロントマター形式のエージェントファイル（parseAgentMarkdown）
// - ディレクトリ/単一ファイル/プラグインのパス（loadAgentsFromDirectory / loadAgentFromFile /
//   loadAgentsFromPath。実体は @qwen-code/resource パッケージのローダーに委譲し、結果を変換する）
// - CLI の --agents フラグの JSON（parseAgentsFromJson）
// - SDK の initialize 制御リクエストの agents フィールド（parseAgentsFromSdkInitialize）
// 主な呼び出し元: registry/agentRegistry.ts（AgentRegistry の読み込み処理）、
// plugins/loading/pluginResourceCollector.ts、plugins/validation/validatePlugin.ts、
// packages/harness/cli/src/thread-manager/thread-session/host/sessionHostAgents.ts。
// 入力検証には zod（スキーマ定義ライブラリ。Java の Bean Validation に近い役割）を使う。

import { load } from 'js-yaml';
import * as fs from 'node:fs/promises';
import { z } from 'zod';
import { semanticBoolean } from '../../utils/semanticBoolean.js';
import { repairYamlFrontmatter } from '../../utils/yaml-repair.js';
import {
  type AgentMcpServerSpec,
  type AgentDefinition,
  AGENT_COLORS,
} from '../types.js';
import { MCPServerConfig } from '../../mcp/mcpServerConfig.js';
// Note: tool name validation is not performed at parse time.
// Tool names are resolved at runtime by the tool registry.
// 注: パース時にはツール名の妥当性検証を行わない。
// ツール名は実行時にツールレジストリ（tool registry）が解決する。
import { getErrorMessage } from '../../utils/errors.js';
import {
  FRONTMATTER_REGEX,
  parseAgentToolsFromFrontmatter,
  parseSlashCommandToolsFromFrontmatter,
  parseEffortValue,
} from '../../utils/frontmatterParsers.js';
import {
  loadAgentFromFile as loadAgentResourceFromFile,
  loadAgentsFromDirectory as loadAgentResourcesFromDirectory,
  loadAgentsFromPath as loadAgentResourcesFromPath,
  type AgentResourceDefinition,
} from '@qwen-code/resource';

/**
 * Error thrown when an agent definition is invalid or cannot be loaded.
 *
 * 日本語
 * エージェント定義が不正、または読み込めないときに投げられるエラー。
 *
 * 【補足】コンストラクタ引数の `public filePath` は TypeScript の「パラメータプロパティ」で、
 * 宣言と同時に同名の public フィールドへ代入される（Java ならフィールド宣言 + this.filePath = ... に相当）。
 */
export class AgentLoadError extends Error {
  constructor(
    public filePath: string,
    message: string,
  ) {
    super(`Failed to load agent from ${filePath}: ${message}`);
    this.name = 'AgentLoadError';
  }
}

/** Result of loading agents from a filesystem source. （ファイルシステム上のソースからエージェントを読み込んだ結果） */
// 【補足】1 ファイルの失敗で全体を止めず、成功分 agents と失敗分 errors を両方返す設計。
export interface AgentLoadResult {
  agents: AgentDefinition[];
  errors: AgentLoadError[];
}

// 【補足】loadAgentsFromPath の結果。パスが単一ファイルかディレクトリかを sourceType で示す。
export interface AgentPathLoadResult extends AgentLoadResult {
  sourceType: 'file' | 'directory';
}

// 【補足】namespace: サブディレクトリ名の連鎖（エージェント名の接頭辞に使う）。
// pluginName: プラグイン由来の場合のプラグイン名（指定時は source が 'plugin' 扱いになる）。
export interface AgentLoadOptions {
  namespace?: string[];
  pluginName?: string;
}

// 【補足】以下は zod スキーマ群。フロントマター/JSON の構造を宣言的に定義し、
// safeParse で検証と型付けを同時に行う。
const nameSchema = z.string().min(1, 'Name must be a non-empty string');

const mcpServerSchema = z.object({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
  url: z.string().optional(),
  http_url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  tcp: z.string().optional(),
  type: z.enum(['sse', 'http']).optional(),
  timeout: z.number().optional(),
  trust: z.boolean().optional(),
  description: z.string().optional(),
  include_tools: z.array(z.string()).optional(),
  exclude_tools: z.array(z.string()).optional(),
});

// 【補足】`tools: Read` のような単一文字列と `tools: [Read, Grep]` のような配列の両方を許す。
const stringOrStringArray = z.union([z.string(), z.array(z.string())]);

// 【補足】各種フック（command/http/prompt/agent）に共通するフィールド。下でスプレッドして再利用する。
const hookBaseFields = {
  timeout: z.number().optional(),
  if: z.string().optional(),
  statusMessage: z.string().optional(),
  once: z.boolean().optional(),
};

const effortSchema = z
  .union([
    z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
    z.number().int().positive(),
  ])
  .optional();

// 【補足】エージェント Markdown のフロントマターのスキーマ。末尾の .strip() は
// 未知のキーをエラーにせず黙って取り除く指定。
const localAgentSchema = z
  .object({
    kind: z.literal('local').optional().default('local'),
    name: nameSchema,
    description: z.string().min(1),
    tools: stringOrStringArray.optional(),
    disallowedTools: stringOrStringArray.optional(),
    mcpServers: z
      .union([
        z.array(
          z.union([
            z.string(), // By-name reference to an already-configured server （設定済みサーバーを名前で参照）
            z.record(z.string(), mcpServerSchema), // Inline definition （インライン定義）
          ]),
        ),
        z.record(z.string(), mcpServerSchema), // Object format （オブジェクト形式）
      ])
      .optional(),
    model: z.string().optional(),
    temperature: z.number().optional(),
    maxTurns: z.number().int().positive().optional(),
    timeoutMins: z.number().int().positive().optional(),

    skills: stringOrStringArray.optional(),
    effort: effortSchema,
    color: z.enum(AGENT_COLORS).optional(),
    initialPrompt: z.string().optional(),

    permissionMode: z.string().optional(),
    hooks: z
      .record(
        z.string(),
        z.array(
          z.object({
            matcher: z.string().optional(),
            hooks: z.array(
              z.union([
                z.object({
                  ...hookBaseFields,
                  type: z.literal('command'),
                  command: z.string(),
                  shell: z.string().optional(),
                  args: z.array(z.string()).optional(),
                  async: z.boolean().optional(),
                  asyncRewake: z.boolean().optional(),
                  rewakeMessage: z.string().optional(),
                  rewakeSummary: z.string().optional(),
                }),
                z.object({
                  ...hookBaseFields,
                  type: z.literal('http'),
                  url: z.string(),
                  headers: z.record(z.string(), z.string()).optional(),
                  allowedEnvVars: z.array(z.string()).optional(),
                }),
                z.object({
                  ...hookBaseFields,
                  type: z.literal('prompt'),
                  prompt: z.string(),
                  model: z.string().optional(),
                }),
                z.object({
                  ...hookBaseFields,
                  type: z.literal('agent'),
                  prompt: z.string(),
                  model: z.string().optional(),
                }),
              ]),
            ),
          }),
        ),
      )
      .optional(), // Per-agent frontmatter hooks （エージェントごとのフロントマター定義フック）
    memory: z.enum(['user', 'project', 'local']).optional(), // Per-agent persistent memory scope （エージェントごとの永続メモリのスコープ）
    background: semanticBoolean(z.boolean().optional()),
    isolation: z.literal('worktree').optional(),
  })
  .strip();

// 【補足】z.infer はスキーマから TypeScript 型を自動導出する。`&`（交差型）で本文由来の
// system_prompt を追加している。Java のように型を別途手書きしなくてよい。
type FrontmatterLocalAgentDefinition = z.infer<typeof localAgentSchema> & {
  system_prompt: string;
};

type FrontmatterAgentDefinition = FrontmatterLocalAgentDefinition;

const markdownFrontmatterSchema = localAgentSchema;

// 【補足】zod の検証エラー（複数の issue）を「パス: メッセージ」形式の複数行文字列に整形する。
function formatZodError(
  error: z.ZodError,
  context: string,
): string {
  const formatted = error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${path}${issue.message}`;
    })
    .join('\n');
  return `${context}:\n${formatted}`;
}

/**
 * Parses and validates an agent Markdown file with frontmatter.
 *
 * 日本語
 * フロントマター付きのエージェント Markdown ファイルをパースし、検証する。
 *
 * 【補足】処理手順:
 * 1. content が無ければファイルを読む
 * 2. FRONTMATTER_REGEX で `---` に囲まれた YAML 部と本文に分割
 * 3. YAML をパース（失敗したら repairYamlFrontmatter で修復して再試行）
 * 4. zod スキーマで検証し、本文を system_prompt として付与
 * 実際のディレクトリ読み込みは @qwen-code/resource 側の同名関数が担い、
 * この関数は CLI 互換の DTO API として残されている（src/agents/AGENTS.md 参照）。
 *
 * @param filePath Path to the Markdown file. （Markdown ファイルのパス）
 * @param content Optional pre-loaded content of the file. （読み込み済みのファイル内容。省略可）
 * @returns An array containing the single parsed agent definition. （パースしたエージェント定義 1 件を含む配列）
 * @throws AgentLoadError if parsing or validation fails. （パースまたは検証に失敗した場合）
 */
export async function parseAgentMarkdown(
  filePath: string,
  content?: string,
): Promise<FrontmatterAgentDefinition[]> {
  let fileContent: string;
  if (content !== undefined) {
    fileContent = content;
  } else {
    try {
      fileContent = await fs.readFile(filePath, 'utf-8');
    } catch (error) {
      throw new AgentLoadError(
        filePath,
        `Could not read file: ${getErrorMessage(error)}`,
      );
    }
  }

  // Split frontmatter and body
  // フロントマターと本文を分割する
  const match = fileContent.match(FRONTMATTER_REGEX);
  if (!match) {
    throw new AgentLoadError(
      filePath,
      'Invalid agent definition: Missing mandatory YAML frontmatter. Agent Markdown files MUST start with YAML frontmatter enclosed in triple-dashes "---" (e.g., ---\nname: my-agent\n---).',
    );
  }

  const frontmatterStr = match[1];
  const body = match[2] || '';

  let rawFrontmatter: unknown;
  try {
    rawFrontmatter = load(frontmatterStr);
  } catch (error) {
    // Try repairing YAML before giving up (handles common LLM formatting issues)
    // 諦める前に YAML の修復を試みる（LLM が生成しがちな書式崩れに対応する）
    // 【補足】修復しても失敗した場合は、元の（修復前の）エラーメッセージで報告する。
    try {
      const repaired = repairYamlFrontmatter(frontmatterStr ?? '');
      rawFrontmatter = load(repaired);
    } catch {
      throw new AgentLoadError(
        filePath,
        `YAML frontmatter parsing failed: ${getErrorMessage(error)}`,
      );
    }
  }

  const result = markdownFrontmatterSchema.safeParse(rawFrontmatter);

  if (!result.success) {
    throw new AgentLoadError(
      filePath,
      `Validation failed: ${formatZodError(result.error, 'Agent Definition')}`,
    );
  }

  const frontmatter = result.data;

  return [
    {
      ...frontmatter,
      kind: 'local',
      system_prompt: body.trim(),
    },
  ];
}

/**
 * Converts a FrontmatterAgentDefinition DTO to the internal AgentDefinition structure.
 *
 * 日本語
 * FrontmatterAgentDefinition（DTO）を内部の AgentDefinition 構造に変換する。
 *
 * 【補足】Markdown・resource スナップショット・--agents JSON の 3 経路すべてが最終的に
 * この関数を通るため、ここがフロントマター項目 → 実行時設定のマッピングの唯一の場所になる。
 * 主な変換: model 未指定 → 'inherit'（親モデルを継承）、mcpServers → MCPServerConfig 配列、
 * maxTurns/timeoutMins → runConfig、tools → toolConfig。
 *
 * @param markdown The parsed Markdown/Frontmatter definition. （パース済みの Markdown/フロントマター定義）
 * @param metadata Optional metadata including file path. （ファイルパスなどのメタデータ。省略可）
 * @returns The internal AgentDefinition. （内部表現の AgentDefinition）
 */
export function markdownToAgentDefinition(
  markdown: FrontmatterAgentDefinition,
  metadata?: { filePath?: string },
): AgentDefinition {
  const inputConfig = {
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The task for the agent.',
        },
      },
      // query is not required; when omitted, DEFAULT_QUERY_STRING is used as fallback
      // query は必須ではない。省略時は DEFAULT_QUERY_STRING がフォールバックとして使われる
      required: [],
    },
  };

  // If a model is specified, use it. Otherwise, inherit
  // モデルが指定されていればそれを使い、無ければ（親セッションのモデルを）継承する
  const modelName = markdown.model || 'inherit';

  const mcpServerSpecs: AgentMcpServerSpec[] = [];
  if (markdown.mcpServers) {
    // Normalize: object format → wrap in array for uniform processing
    // 正規化: オブジェクト形式なら配列で包み、同じ処理で扱えるようにする
    const rawSpecs = Array.isArray(markdown.mcpServers)
      ? markdown.mcpServers
      : [markdown.mcpServers];
    for (const spec of rawSpecs) {
      if (typeof spec === 'string') {
        // By-name reference — pass through as-is
        // 名前による参照 — そのまま渡す
        mcpServerSpecs.push(spec);
      } else {
        // Inline definition: { [name]: config }
        // インライン定義: { [名前]: 設定 }。snake_case の YAML キーを MCPServerConfig の引数に詰め替える
        const inlineRecord: Record<string, MCPServerConfig> = {};
        for (const [name, config] of Object.entries(spec)) {
          inlineRecord[name] = new MCPServerConfig(
            config.command,
            config.args,
            config.env,
            config.cwd,
            config.url,
            config.http_url,
            config.headers,
            config.tcp,
            config.type,
            config.timeout,
            config.trust,
            config.description,
            config.include_tools,
            config.exclude_tools,
          );
        }
        mcpServerSpecs.push(inlineRecord);
      }
    }
  }

  const toolNames = parseAgentToolsFromFrontmatter(markdown.tools) ?? [];

  // Agents do not synthesize per-agent sampling parameters.
  // Preserve an explicitly configured temperature as an extension; all
  // omitted generation fields are resolved from the final model at runtime.
  // エージェントはエージェント固有のサンプリングパラメータを独自に合成しない。
  // 明示的に設定された temperature だけを拡張として保持し、省略された生成パラメータは
  // すべて実行時に最終的なモデルから解決される。
  const generateContentConfig: Record<string, unknown> = {};
  if (markdown.temperature !== undefined) {
    generateContentConfig['temperature'] = markdown.temperature;
  }
  const parsedEffort = parseEffortValue(markdown.effort);

  // initialPrompt is only used when this agent runs as the main-thread
  // (session) agent — it is NOT propagated to promptConfig.query, which would
  // incorrectly inject it into subagent call paths (browser, memory, etc.).
  // initialPrompt は、このエージェントがメインスレッド（セッション）エージェントとして動くときにのみ
  // 使われる。promptConfig.query には伝搬させない — そうするとサブエージェントの呼び出し経路
  // （browser、memory など）に誤って注入されてしまうため。
  const query = undefined;

  // 【補足】`...(条件 ? {...} : {})` や `...(cond && {...})` は、条件を満たすときだけ
  // プロパティを追加する TypeScript/JavaScript の慣用句（false/undefined のスプレッドは何も追加しない）。
  return {
    kind: 'local',
    name: markdown.name,
    description: markdown.description,
    color: markdown.color,
    promptConfig: {
      systemPrompt: markdown.system_prompt,
      query,
    },
    modelConfig: {
      model: modelName,
      ...(Object.keys(generateContentConfig).length > 0
        ? { generateContentConfig }
        : {}),
    },
    ...(markdown.maxTurns != null || markdown.timeoutMins != null
      ? {
          runConfig: {
            ...(markdown.maxTurns != null && { maxTurns: markdown.maxTurns }),
            ...(markdown.timeoutMins != null && {
              maxTimeMinutes: markdown.timeoutMins,
            }),
          },
        }
      : undefined),
    toolConfig:
      toolNames.length > 0
        ? {
            tools: toolNames,
          }
        : undefined,
    mcpServers: mcpServerSpecs.length > 0 ? mcpServerSpecs : undefined,
    inputConfig,
    metadata,

    disallowedTools: parseAgentToolsFromFrontmatter(markdown.disallowedTools),
    skills: parseSlashCommandToolsFromFrontmatter(markdown.skills),
    effort: parsedEffort,
    initialPrompt: markdown.initialPrompt,

    permissionMode: markdown.permissionMode,
    hooks: markdown.hooks,
    memory: markdown.memory, // Per-agent persistent memory (user or project scope) （エージェントごとの永続メモリ。user または project スコープ）
    background: markdown.background,
    isolation: markdown.isolation,
  };
}

/**
 * Materializes a runtime-independent @qwen-code/resource Agent snapshot into the
 * existing CLI AgentDefinition. Runtime model/MCP classes and policy
 * remain owned by the CLI.
 *
 * 日本語
 * ランタイムに依存しない @qwen-code/resource の Agent スナップショットを、既存の CLI 用
 * AgentDefinition に具体化する。実行時のモデル/MCP クラスやポリシーは引き続き CLI 側が持つ。
 *
 * 【補足】resource 側のフィールド（prompt 等）をフロントマター DTO の形（system_prompt 等）に
 * 詰め替え、markdownToAgentDefinition に委譲している。
 */
export function agentResourceToAgentDefinition(
  resource: AgentResourceDefinition,
): AgentDefinition {
  return markdownToAgentDefinition(
    {
      kind: 'local',
      name: resource.name,
      description: resource.description,
      tools: resource.tools,
      disallowedTools: resource.disallowedTools,
      mcpServers: resource.mcpServers,
      model: resource.model,
      temperature: resource.temperature,
      maxTurns: resource.maxTurns,
      timeoutMins: resource.timeoutMins,
      skills: resource.skills,
      effort: resource.effort,
      color: resource.color,
      initialPrompt: resource.initialPrompt,
      permissionMode: resource.permissionMode,
      hooks: resource.hooks,
      memory: resource.memory,
      background: resource.background,
      isolation: resource.isolation,
      system_prompt: resource.prompt,
    },
    { filePath: resource.metadata.filePath },
  );
}

/**
 * Loads all agents from a specific directory.
 * Ignores files starting with _ and non-supported extensions.
 * Supported extensions: .md
 *
 * Recursively scans subdirectories, appending subdirectory names to the
 * namespace chain. When `pluginName` is provided, agent names are prefixed
 * with `pluginName:subdir:agentName` to avoid collisions across plugins.
 *
 * 日本語
 * 指定ディレクトリからすべてのエージェントを読み込む。
 * `_` で始まるファイルと、未対応の拡張子のファイルは無視する。対応拡張子: .md
 *
 * サブディレクトリも再帰的に走査し、サブディレクトリ名を名前空間の連鎖に追加する。
 * `pluginName` が指定された場合、プラグイン間の名前衝突を避けるため、エージェント名に
 * `pluginName:subdir:agentName` の形で接頭辞を付ける。
 *
 * 【補足】走査そのものは @qwen-code/resource の loadAgentsFromDirectory が行い、
 * ここでは結果を materializeAgentLoadResult で CLI 用の型に変換するだけ。
 *
 * @param dir Directory path to scan. （走査するディレクトリのパス）
 * @param options Optional namespace chain and plugin name for prefixing. （接頭辞用の名前空間連鎖とプラグイン名。省略可）
 * @returns Object containing successfully loaded agents and any errors. （読み込みに成功したエージェントとエラーを含むオブジェクト）
 */
export async function loadAgentsFromDirectory(
  dir: string,
  options?: AgentLoadOptions,
): Promise<AgentLoadResult> {
  const loaded = await loadAgentResourcesFromDirectory(dir, {
    source: options?.pluginName ? 'plugin' : 'user',
    namespace: options?.namespace,
    pluginName: options?.pluginName,
  });
  return materializeAgentLoadResult(loaded);
}

/**
 * Load a single agent markdown file. Mirrors the per-file branch of
 * `loadAgentsFromDirectory` so callers handling manifest single-file agent
 * paths get the same plugin-name namespacing.
 *
 * 日本語
 * エージェント Markdown ファイルを 1 つ読み込む。`loadAgentsFromDirectory` のファイル単位の
 * 分岐と同じ動きをするので、マニフェストで単一ファイルのエージェントパスを扱う呼び出し元も
 * 同じプラグイン名による名前空間付けを得られる。
 *
 * 【補足】`Pick<T, K>` は型 T から K のプロパティだけを取り出した型（ここでは pluginName のみ）。
 */
export async function loadAgentFromFile(
  filePath: string,
  options?: Pick<AgentLoadOptions, 'pluginName'>,
): Promise<AgentLoadResult> {
  const loaded = await loadAgentResourceFromFile(filePath, {
    source: options?.pluginName ? 'plugin' : 'user',
    pluginName: options?.pluginName,
  });
  return materializeAgentLoadResult(loaded);
}

/**
 * Load plugin agents from a manifest or convention path.
 *
 * Plugin manifests declare Markdown files while convention discovery yields
 * an agents/ directory. Keep that distinction in one place so runtime
 * registration, validation, and resource inventory cannot drift apart.
 * Missing paths are ignored because plugin loading reports path diagnostics.
 *
 * 日本語
 * マニフェスト指定のパス、または規約（convention）に基づくパスからプラグインのエージェントを読み込む。
 *
 * プラグインのマニフェストは Markdown ファイルを宣言する一方、規約ベースの探索では agents/
 * ディレクトリが得られる。この区別を 1 か所にまとめておくことで、実行時の登録・検証・リソース
 * 一覧（inventory）の挙動がずれないようにしている。
 * 存在しないパスは無視する（パスに関する診断はプラグイン読み込み側が報告するため）。
 *
 * 【補足】パスが存在しない場合は undefined を返す。呼び出し元: registry/agentRegistry.ts、
 * plugins/loading/pluginResourceCollector.ts、plugins/validation/validatePlugin.ts。
 */
export async function loadAgentsFromPath(
  sourcePath: string,
  options?: AgentLoadOptions,
): Promise<AgentPathLoadResult | undefined> {
  const loaded = await loadAgentResourcesFromPath(sourcePath, {
    source: options?.pluginName ? 'plugin' : 'user',
    namespace: options?.namespace,
    pluginName: options?.pluginName,
  });
  return loaded
    ? { ...materializeAgentLoadResult(loaded), sourceType: loaded.sourceType }
    : undefined;
}

// 【補足】resource パッケージの読み込み結果（汎用の定義とエラー情報）を、
// CLI の AgentDefinition と AgentLoadError に変換する。
function materializeAgentLoadResult(loaded: {
  agents: AgentResourceDefinition[];
  errors: Array<{ filePath: string; message: string }>;
}): AgentLoadResult {
  return {
    agents: loaded.agents.map(agentResourceToAgentDefinition),
    errors: loaded.errors.map(
      (error) =>
        new AgentLoadError(
          error.filePath,
          stripAgentLoadErrorPrefix(error.message, error.filePath),
        ),
    ),
  };
}

// 【補足】resource 側のエラーメッセージにも "Failed to load agent from <path>: " が付いているため、
// AgentLoadError のコンストラクタが再度付ける前に取り除き、接頭辞の二重化を防ぐ。
function stripAgentLoadErrorPrefix(message: string, filePath: string): string {
  const prefix = `Failed to load agent from ${filePath}: `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

/**
 * Schema for a single agent definition in JSON format (used by --agents CLI flag).
 * Maps to the same fields as the markdown frontmatter schema.
 *
 * 日本語
 * JSON 形式の単一エージェント定義のスキーマ（CLI の --agents フラグで使う）。
 * Markdown フロントマターのスキーマと同じフィールドに対応する。
 *
 * 【補足】name はキー側（agentsJsonSchema のレコードキー）、システムプロンプトは prompt で渡す。
 * フロントマター版と違い temperature・timeoutMins・hooks は受け付けない。
 */
const agentJsonSchema = z.object({
  description: z.string().min(1),
  prompt: z.string().min(1),
  tools: stringOrStringArray.optional(),
  disallowedTools: stringOrStringArray.optional(),
  mcpServers: z
    .union([
      z.array(z.union([z.string(), z.record(z.string(), mcpServerSchema)])),
      z.record(z.string(), mcpServerSchema),
    ])
    .optional(),
  model: z.string().optional(),
  effort: effortSchema,
  color: z.enum(AGENT_COLORS).optional(),
  maxTurns: z.number().int().positive().optional(),
  initialPrompt: z.string().optional(),
  skills: stringOrStringArray.optional(),
  permissionMode: z.string().optional(),
  background: z.boolean().optional(),
  memory: z.enum(['user', 'project', 'local']).optional(),
  isolation: z.literal('worktree').optional(),
});

/**
 * Schema for the --agents JSON: a record of agent name → definition.
 *
 * 日本語
 * --agents に渡す JSON のスキーマ: エージェント名 → 定義 のレコード（Map 相当）。
 */
const agentsJsonSchema = z.record(nameSchema, agentJsonSchema);

/**
 * Parses a JSON string into agent definitions.
 * Used by the --agents CLI flag for inline agent definitions.
 *
 * 日本語
 * JSON 文字列をエージェント定義にパースする。
 * CLI の --agents フラグによるインラインのエージェント定義で使われる。
 *
 * 【補足】呼び出し元: registry/agentRegistry.ts（--agents の読み込み）と、
 * 下の parseAgentsFromSdkInitialize。JSON 不正・スキーマ違反は AgentLoadError を投げる。
 *
 * @param jsonString The raw JSON string from --agents flag. （--agents フラグに渡された生の JSON 文字列）
 * @returns Array of parsed AgentDefinitions. （パースされた AgentDefinition の配列）
 */
export function parseAgentsFromJson(jsonString: string): AgentDefinition[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    throw new AgentLoadError('--agents', 'Invalid JSON in --agents flag');
  }

  const result = agentsJsonSchema.safeParse(parsed);
  if (!result.success) {
    throw new AgentLoadError(
      '--agents',
      `Validation failed: ${result.error.message}`,
    );
  }

  const agents: AgentDefinition[] = [];
  for (const [name, def] of Object.entries(result.data)) {
    const frontmatter: FrontmatterLocalAgentDefinition = {
      kind: 'local',
      name,
      description: def.description,
      tools: def.tools,
      disallowedTools: def.disallowedTools,
      mcpServers: def.mcpServers,
      model: def.model,
      effort: def.effort,
      color: def.color,
      maxTurns: def.maxTurns,
      initialPrompt: def.initialPrompt,
      skills: def.skills,
      permissionMode: def.permissionMode,
      background: def.background,
      memory: def.memory,
      isolation: def.isolation,
      system_prompt: def.prompt,
    };
    agents.push(
      markdownToAgentDefinition(
        { ...frontmatter, kind: 'local' },
        { filePath: `--agents:${name}` },
      ),
    );
  }

  return agents;
}

/**
 * Converts SDK wire-format agent definitions (from the initialize
 * control_request's `agents` field) to internal AgentDefinition objects.
 *
 * The wire format (protocol/src/agents.ts AgentDefinition) is:
 *   Record<string, { description, prompt, tools?, model?, maxTurns?, mcpServers?, ... }>
 *
 * This is structurally compatible with the --agents JSON schema
 * (agentJsonSchema), so we serialize and delegate to parseAgentsFromJson().
 *
 * The wire format is validated by the same schema as --agents so SDK and CLI
 * definitions have identical runtime behavior.
 *
 * 日本語
 * SDK のワイヤー形式（initialize の control_request の `agents` フィールド）のエージェント定義を
 * 内部の AgentDefinition オブジェクトに変換する。
 *
 * ワイヤー形式（protocol/src/agents.ts の AgentDefinition）は次のとおり:
 *   Record<string, { description, prompt, tools?, model?, maxTurns?, mcpServers?, ... }>
 *
 * これは --agents の JSON スキーマ（agentJsonSchema）と構造的に互換なので、
 * いったん JSON 文字列にシリアライズして parseAgentsFromJson() に委譲する。
 *
 * ワイヤー形式は --agents と同じスキーマで検証されるため、SDK と CLI の定義は実行時に同一の挙動になる。
 *
 * 【補足】呼び出し元: packages/harness/cli/src/thread-manager/thread-session/host/sessionHostAgents.ts。
 */
export function parseAgentsFromSdkInitialize(
  agents: Record<string, unknown>,
): AgentDefinition[] {
  return parseAgentsFromJson(JSON.stringify(agents));
}
