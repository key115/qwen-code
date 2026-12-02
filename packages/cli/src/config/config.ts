/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { registerTopLevelCommands } from '../commands/register-top-level-commands.js';
import { readSshWorkspace } from '../serve/ssh-workspace-store.js';
import type { ContentGeneratorConfig } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { isInteractiveInvocation } from '../utils/interactive-mode.js';
import { SshExecutionEnvironment } from '@qwen-code/qwen-code-core/services/ssh-execution-environment.js';
import type { SessionExecutionEngine } from '@qwen-code/qwen-code-core/services/session-execution-engine.js';
import {
  type ModelProposedGoalsMode,
  ApprovalMode,
  type AuthType,
  Config,
  DEFAULT_QWEN_EMBEDDING_MODEL,
  FileDiscoveryService,
  getAllMemoryFilenames,
  loadServerHierarchicalMemory,
  type LoadServerHierarchicalMemoryOptions,
  type LoadServerHierarchicalMemoryResponse,
  setMemoryFilename as setServerMemoryFilename,
  resolveTelemetrySettings,
  FatalConfigError,
  Storage,
  InputFormat,
  OutputFormat,
  SessionService,
  ideContextStore,
  type ResumedSessionData,
  type SessionRestoreProjection,
  type LspClient,
  type ToolName,
  type ToolInvocationGuard,
  AGENT_HOST_TOOL_NAMES,
  ToolNames,
  NativeLspClient,
  createDebugLogger,
  NativeLspService,
  isBareMode,
  isGatedMcpScope,
  isTruthy,
  parsePositiveIntegerEnv,
  isSafeModeEnv,
  isToolEnabled,
  isTlsVerificationDisabled,
  resolveUsageStatisticsEnabled,
  SchemaValidator,
  type ConfigParameters,
  type MCPServerConfig,
  type OmniPolicyToolsSettings,
  type SkillLevel,
  type WebSearchSettings,
  MAX_SUBAGENT_DEPTH_LIMIT,
  addDaemonRequestAttribute,
  BUILT_IN_OUTPUT_STYLES,
  findOutputStyle,
  loadOutputStyleCatalog,
  stripAnsiAndControl,
  type OutputStyleDefinition,
  validateModelProvidersConfig,
} from '@qwen-code/qwen-code-core';
import {
  AGENT_HOST_SESSION_SOURCE_TYPE,
  AGENT_SESSION_SOURCE_TYPE,
} from '../runtime/agent-session-source.js';
import {
  agentExecutionBackend,
  agentExecutionFactory,
} from './agent-execution.js';
import { resolveAcpChannelFallback } from './acp-channel-fallback.js';
import { normalizeDisabledToolList } from './normalizeDisabledTools.js';
import type { LoadedSettings, Settings } from './settings.js';
import { loadSettings, SettingScope } from './settings.js';
import { getSettingsSchema } from './settingsSchema.js';
import { resolveHookSettingsForConfig } from './hook-settings.js';
import { createBundledMem0Server } from './mem0-settings.js';
import { prepareBundledGeneratedUi } from './generated-ui-settings.js';
import { isLspOptedIn } from './lsp-opt-in.js';
import {
  resolveCliGenerationConfig,
  getAuthTypeFromEnv,
} from '../utils/modelConfigUtils.js';
import yargs, { type Argv } from 'yargs';
import { hideBin } from 'yargs/helpers';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import stripJsonComments from 'strip-json-comments';

import { resolvePath } from '../utils/resolvePath.js';
import {
  TOP_LEVEL_GLOBAL_OPTIONS,
  DEFAULT_COMMAND,
  DEFAULT_COMMAND_DESC,
  DEFAULT_COMMAND_OPTIONS,
  QUERY_POSITIONAL,
  TOP_LEVEL_DEPRECATED_OPTIONS,
  TOP_LEVEL_USAGE,
} from './top-level-options.js';
import { getCliVersion } from '../utils/version.js';
import { loadSandboxConfig } from './sandboxConfig.js';
import {
  BWRAP_MIGRATION_MESSAGE,
  stripUtf8Bom,
  validateExecutionSandboxSelection,
} from './execution-sandbox-settings.js';
import { createExecutionSandboxPolicy } from './execution-sandbox-config.js';
import { appEvents, AppEvent } from '../utils/events.js';
import { isValidSessionId, normalizeSessionIdForLookup } from './session-id.js';

export { isValidSessionId } from './session-id.js';

import {
  getTrustFileDecisionBelowIdeRoot,
  isWorkspaceTrusted,
} from './trustedFolders.js';
import { assembleMcpServers } from './mcpServers.js';
import { getPendingGatedMcpServers } from './mcpApprovals.js';
import {
  applyProjectHooksApproval,
  getProjectHooksApprovalState,
  summarizeProjectHooks,
  type ProjectHooksApproval,
} from './hook-approvals.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import {
  parseDurationSeconds,
  validateGoalMaxActiveMinutes,
  validateGoalMaxTurns,
  validateGoalTokenBudget,
  validateMaxToolCalls,
  validateMaxWallTimeSetting,
} from '../utils/runBudget.js';
import { detectSystemLanguage } from '../i18n/index.js';
import { normalizeSkillNames, resolveSkillSettings } from './skill-settings.js';
import { checkAdvisorModelAvailability } from './advisor-model.js';
import { parseApprovalModeValue } from './approval-mode-value.js';
import { formatAuxModelSelectorForDisplay } from '../utils/aux-model-selector.js';

export { parseApprovalModeValue };

const debugLogger = createDebugLogger('CONFIG');

function resolveLocaleForExtensions(settings: Settings): string {
  const envLang = process.env['QWEN_CODE_LANG'];
  if (envLang) return envLang;
  const settingsLang = settings.general?.language as string | undefined;
  if (settingsLang && settingsLang !== 'auto') return settingsLang;
  return detectSystemLanguage();
}

const SKILL_LEVELS: readonly SkillLevel[] = [
  'project',
  'user',
  'extension',
  'bundled',
];

function isSkillLevel(value: unknown): value is SkillLevel {
  return SKILL_LEVELS.includes(value as SkillLevel);
}

export interface CliArgs {
  query: string | undefined;
  model: string | undefined;
  advisor?: string | undefined;
  fallbackModel: string[] | undefined;
  sandbox: boolean | string | undefined;
  sandboxImage: string | undefined;
  debug: boolean | undefined;
  prompt: string | undefined;
  promptInteractive: string | undefined;
  systemPrompt: string | undefined;
  appendSystemPrompt: string | undefined;
  // Repeatable at runtime: yargs collects a repeated `--output-style` into an
  // array despite `type: 'string'`, so the declaration carries the honest
  // shape rather than leaving a reader to find out via `.trim is not a
  // function`. `resolveOutputStyle` takes `unknown` and narrows.
  //
  // 日本語
  // 実行時は繰り返し指定できる。yargs は `type: 'string'` でも、
  // 複数の `--output-style` を配列にまとめる。
  // function` で初めて分かる事態を避けるため、型宣言は実際の形に合わせる。`resolveOutputStyle` は `unknown` を絞り込む。
  outputStyle: string | string[] | undefined;
  yolo: boolean | undefined;
  bare: boolean | undefined;
  safeMode?: boolean | undefined;
  approvalMode: string | undefined;
  workflowMode?: 'on' | 'off';
  telemetry: boolean | undefined;
  telemetryTarget: string | undefined;
  telemetryOtlpEndpoint: string | undefined;
  telemetryOtlpProtocol: string | undefined;
  telemetryLogPrompts: boolean | undefined;
  telemetryOutfile: string | undefined;
  allowedMcpServerNames: string[] | undefined;
  disableMcpServer: string[] | undefined;
  mcpConfig: string | undefined;
  allowedTools: string[] | undefined;
  acp: boolean | undefined;
  experimentalAcp: boolean | undefined;
  /** Set only by the daemon's Managed engine factory; see `llm.tsx`. （デーモンの Managed エンジンの生成処理だけが設定する。`llm.tsx` を参照。） */
  acpExecutionEngine?: 'managed' | undefined;
  experimentalLsp: boolean | undefined;
  restoreAskUserQuestion: boolean | undefined;
  extensions: string[] | undefined;
  listExtensions: boolean | undefined;
  openaiLogging: boolean | undefined;
  openaiApiKey: string | undefined;
  openaiBaseUrl: string | undefined;
  openaiLoggingDir: string | undefined;
  proxy: string | undefined;
  insecure?: boolean | undefined;
  includeDirectories: string[] | undefined;
  screenReader: boolean | undefined;
  inputFormat?: string | undefined;
  outputFormat: string | undefined;
  includePartialMessages?: boolean;
  /**
   * If chat recording is disabled, the chat history would not be recorded,
   * so --continue and --resume would not take effect.
   *
   * 日本語
   * チャットの記録を無効にすると履歴が記録されないため、--continue と --resume は機能しない。
   */
  chatRecording: boolean | undefined;
  /** Resume the most recent session for the current project （現在のプロジェクトで直近のセッションを再開する。） */
  continue: boolean | undefined;
  /** Resume a specific session by its ID （セッションを ID で指定して再開する。） */
  resume: string | undefined;
  /** Specify a session ID without session resumption （セッションを再開せずに ID を指定する。） */
  sessionId: string | undefined;
  /**
   * Internal: the caller owns Session identity independently of local
   * transcript occupancy: a freshly daemon-generated UUID, or a Hosted-store
   * ID used with chatRecording disabled. Skip the local occupancy check.
   *
   * 日本語
   * 内部用。呼び出し元はローカルトランスクリプトでの ID の使用状況とは独立に、セッションの ID を管理する。
   * デーモンが新しく生成した UUID、またはチャット記録を無効にして使う Hosted ストアの ID が該当する。
   * ローカルで ID が使用済みかどうかのチェックは省く。
   */
  sessionIdGenerated?: boolean | undefined;
  /**
   * Create a new forked session from the resumed session. Must be used with
   * --resume or --continue.
   *
   * 日本語
   * 再開するセッションから、分岐した新しいセッションを作る。--resume または --continue と併用する。
   */
  forkSession?: boolean | undefined;
  /** Internal: preserve the outer session ID when relaunching in a sandbox （内部用。サンドボックス内で起動し直すときに外側のセッション ID を維持する。） */
  sandboxSessionId?: string | undefined;
  /**
   * Start the session inside a git worktree. Accepted forms:
   * - bare `--worktree` (empty string from yargs) → auto-generated slug
   * - `--worktree foo` / `--worktree=foo` → explicit slug
   * - `--worktree=#123` / `--worktree https://github.com/o/r/pull/123` → PR ref
   *
   * Consumed by `setupStartupWorktree()` before `loadCliConfig()`. When set,
   * the CLI chdirs into `<repoRoot>/.qwen/worktrees/<slug>/` and the entire
   * session runs inside that worktree.
   *
   * 日本語
   * Git ワークツリー内でセッションを開始する。対応する形式
   * - `--worktree` のみ。yargs は空文字列を返し、スラッグを自動生成する
   * - `--worktree foo` または `--worktree=foo` でスラッグを明示する
   * - `--worktree=#123` または `--worktree https://github.com/o/r/pull/123` で PR を参照する
   * `loadCliConfig()` より前に `setupStartupWorktree()` がこの値を使う。
   * 指定があれば CLI は `<repoRoot>/.qwen/worktrees/<slug>/` に作業ディレクトリを移し、セッション全体がその中で動く。
   */
  worktree?: string | undefined;
  maxSessionTurns: number | undefined;
  maxWallTime: string | undefined;
  maxToolCalls: number | undefined;
  maxSubagentDepth: number | undefined;
  coreTools: string[] | undefined;
  excludeTools: string[] | undefined;
  disabledSlashCommands: string[] | undefined;
  authType: string | undefined;
  channel: string | undefined;
  jsonFd?: number | undefined;
  jsonFile?: string | undefined;
  jsonSchema?: string | undefined;
  inputFile?: string | undefined;
}

/**
 * Returns true if the root of the given schema can accept a JSON object.
 *
 * JSON Schema applies sibling keywords conjunctively, so `type`, `anyOf`,
 * `oneOf`, and `allOf` at the same level must EACH allow an object — they
 * can't rescue one another. For example, `{type:"object", anyOf:[{type:"string"}]}`
 * is unsatisfiable for any value because `type` requires object while
 * `anyOf` requires string. Walk all four rather than returning on the
 * first hit.
 *
 * For `anyOf` / `oneOf`, at least one branch must admit object (a value
 * only has to match one branch). For `allOf`, every branch must admit
 * object (a value has to match all of them). Root `$ref` is rejected
 * unconditionally — Ajv applies `$ref` conjunctively with sibling
 * keywords, so even `{type:"object", $ref:"#/$defs/Foo"}` is
 * unsatisfiable when `Foo` resolves to a non-object schema. We don't
 * follow refs ourselves (local-only resolution would still need to
 * handle remote / recursive refs) so users wanting composition should
 * inline the schema at the root or use `allOf`.
 *
 * The `$ref` rejection is **root-only**. Sub-schemas inside `anyOf` /
 * `oneOf` / `allOf` recurse with `isRoot=false`, where a `$ref` is
 * treated as opaque (assume-object-compatible) and deferred to Ajv at
 * runtime — otherwise common composition shapes like
 * `{anyOf:[{$ref:"#/$defs/Foo"}, {type:"string"}]}` would be wrongly
 * rejected at parse time even though Ajv can resolve them.
 *
 * 日本語
 * 指定したスキーマのルートが JSON オブジェクトを受け付ける場合に true を返す。
 * JSON Schema は同じ階層のキーワードをすべて適用する。`type`、`anyOf`、`oneOf`、`allOf` の
 * どれもオブジェクトを許可する必要があり、別のキーワードでは補えない。たとえば
 * `{type:"object", anyOf:[{type:"string"}]}` は、`type` がオブジェクト、
 * `anyOf` が文字列を要求するので、どんな値も満たせない。最初に見つかったところで戻らず、4 つすべてを調べる。
 * `anyOf` と `oneOf` は、少なくとも 1 つの分岐がオブジェクトを許可する必要がある。
 * `allOf` はすべての分岐で許可する必要がある。ルートの `$ref` は必ず拒否する。Ajv は `$ref` と
 * 同じ階層のキーワードを両方適用するため、`{type:"object", $ref:"#/$defs/Foo"}` も、
 * `Foo` がオブジェクト以外のスキーマを参照する場合は満たせない。ここでは参照を解決しない。
 * ローカル参照だけを解決しても、リモート参照や再帰参照の扱いが必要になる。
 * 組み合わせが必要なら、ルートにスキーマを直接記述するか `allOf` を使う。
 * `$ref` を拒否するのは**ルートのみ**。`anyOf`、`oneOf`、`allOf` 内のサブスキーマは
 * `isRoot=false` で再帰し、`$ref` は内容を検査せずオブジェクトと互換と仮定し、
 * 実行時の Ajv に任せる。これにより、Ajv が解決できる
 * `{anyOf:[{$ref:"#/$defs/Foo"}, {type:"string"}]}` などの一般的な組み合わせを、解析時に誤って拒否しない。
 */
function schemaRootAcceptsObject(
  schema: Record<string, unknown>,
  isRoot = true,
): boolean {
  if (isRoot && typeof schema['$ref'] === 'string') {
    // Reject any root `$ref`. The previous "accept when sibling
    // `type:"object"` is present" carve-out was unsound: Ajv applies
    // both keywords, so `{type:"object", $ref:"#/$defs/Foo",
    // $defs:{Foo:{type:"array"}}}` parses fine but no object argument
    // can satisfy both at runtime — the model would loop forever on
    // validation failures.
    //
    // 日本語
    // ルートの `$ref` は常に拒否する。同じ階層に `type:"object"` があれば
    // 許可するという以前の例外は正しくなかった。Ajv は両キーワードを適用するため、
    // $defs:{Foo:{type:"array"}}}` は解析できても、
    // 実行時に両方の条件を満たすオブジェクト引数を作れず、
    // モデルが検証に失敗し続ける。
    return false;
  }

  const rawType = schema['type'];
  const typeIncludesObject =
    rawType !== undefined &&
    (Array.isArray(rawType) ? rawType : [rawType]).includes('object');

  if (rawType !== undefined && !typeIncludesObject) {
    return false;
  }

  // Root `const` / `enum` pin the value to specific literals. If those
  // literals can never be a JSON object (e.g. `{const: 1}` or
  // `{enum: ["a", "b"]}`), no object satisfies the schema — reject.
  //
  // 日本語
  // ルートの `const` や `enum` は、値を特定のリテラルに限定する。
  // `{const: 1}` や `{enum: ["a", "b"]}` のように、それらが
  // JSON オブジェクトになり得ないなら、満たせるオブジェクトがないため拒否する。
  if ('const' in schema) {
    const constVal = schema['const'];
    if (
      typeof constVal !== 'object' ||
      constVal === null ||
      Array.isArray(constVal)
    ) {
      return false;
    }
  }
  const enumVal = schema['enum'];
  if (Array.isArray(enumVal)) {
    const anyObjectMember = enumVal.some(
      (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
    );
    if (!anyObjectMember) return false;
  }

  // JSON Schema (draft-06+) treats `true` and `false` as valid subschemas
  // for any keyword that accepts a schema: `true` matches every value,
  // `false` matches nothing. Honour those alongside object subschemas so
  // shapes like `{anyOf:[true]}` or `{allOf:[true,{type:"object"}]}` pass
  // and `{anyOf:[false]}` is rejected.
  //
  // 日本語
  // JSON Schema（draft-06 以降）では、スキーマを受け取るキーワードに
  // `true` と `false` をサブスキーマとして渡せる。
  // `true` はすべての値に一致し、`false` はどの値にも一致しない。オブジェクト型のサブスキーマと同様に扱い、
  // `{anyOf:[true]}` や `{allOf:[true,{type:"object"}]}` を受け入れ、
  // `{anyOf:[false]}` を拒否する。
  const variantAcceptsObject = (v: unknown): boolean => {
    if (v === true) return true;
    if (v === false) return false;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      // isRoot=false: nested branches don't trigger the root-only `$ref`
      // rejection — the parent's keyword scope already pins the
      // sub-schema's role to "candidate value type", and Ajv will
      // resolve the ref at runtime.
      //
      // 日本語
      // isRoot=false の場合、入れ子の分岐はルート専用の `$ref` 拒否の対象外になる。
      // 親のキーワードによって、そのサブスキーマは候補値の型を表すと
      // 決まっている。参照の解決は
      // 実行時の Ajv が行う。
      return schemaRootAcceptsObject(v as Record<string, unknown>, false);
    }
    return false;
  };

  for (const key of ['anyOf', 'oneOf'] as const) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      // Empty anyOf/oneOf is unsatisfiable per JSON Schema — no value can
      // match a member of an empty union. Reject rather than treating it
      // as "no constraint".
      //
      // 日本語
      // 空の anyOf や oneOf は JSON Schema の仕様上、満たせない。
      // 空の選択肢集合には、どの値にも一致する項目がないため、
      // 制約なしと扱わず拒否する。
      if (variants.length === 0) return false;
      if (!variants.some(variantAcceptsObject)) return false;
    }
  }

  const allOf = schema['allOf'];
  if (Array.isArray(allOf) && allOf.length > 0) {
    // allOf is conjunctive — `false` in any branch makes the schema
    // unsatisfiable, `true` is neutral.
    //
    // 日本語
    // allOf はすべての分岐を要求するため、どこかが `false` なら満たせない。
    // `true` は制約を追加しない。
    if (!allOf.every(variantAcceptsObject)) return false;
  }

  // Best-effort `not` handling: when `not` directly forbids object via its
  // own `type` keyword (e.g. `{not:{type:"object"}}` or
  // `{not:{type:["object","null"]}}`), the schema can never be satisfied
  // by an object — reject. We don't try to do full satisfiability analysis
  // for arbitrary `not` schemas (e.g. `not:{const:"foo"}` is fine, but
  // `not:{anyOf:[{type:"object"},…]}` would also reject objects); those
  // fall through to Ajv at runtime.
  //
  // 日本語
  // `not` は判定できる範囲で扱う。自身の `type` でオブジェクトを直接禁止する場合
  // （`{not:{type:"object"}}` や
  // `{not:{type:["object","null"]}}`）は、そのスキーマを満たす
  // オブジェクトが存在しないため拒否する。任意の `not` スキーマについて
  // 充足可能性を完全には解析しない。`not:{const:"foo"}` はオブジェクトを許し、
  // `not:{anyOf:[{type:"object"},…]}` はオブジェクトを拒否するが、
  // このようなものは実行時の Ajv に任せる。
  const notSchema = schema['not'];
  if (
    typeof notSchema === 'object' &&
    notSchema !== null &&
    !Array.isArray(notSchema)
  ) {
    const notRecord = notSchema as Record<string, unknown>;
    const notType = notRecord['type'];
    if (notType !== undefined) {
      const types = Array.isArray(notType) ? notType : [notType];
      // If `not` is JUST `{type: "object"[…]}` (no additional keywords),
      // every object value matches the `not` subschema and so gets
      // excluded — schema is unsatisfiable for objects, reject.
      //
      // If `not` has additional constraints alongside `type` (e.g.
      // `{not:{type:"object",required:["error"]}}`), those constraints
      // NARROW what `not` excludes: only objects matching ALL of `not`'s
      // keywords are rejected, so objects that fail any of the
      // narrowing constraints survive. Example: `{}` satisfies
      // `{not:{type:"object",required:["error"]}}` because the value
      // lacks the `error` key. Rejecting at parse time would be a
      // false positive — defer to Ajv at runtime.
      //
      // 日本語
      // `not` が追加のキーワードを持たず、`{type: "object"[…]}` だけなら、
      // すべてのオブジェクトが `not` 内のサブスキーマに一致して
      // 除外される。オブジェクトでは満たせないので拒否する。
      //
      // `not` が `type` に加えて制約を持つ場合、
      // たとえば `{not:{type:"object",required:["error"]}}` なら、
      // `not` が除外する対象は狭まる。すべてのキーワードに一致するオブジェクトだけが
      // 拒否されるので、追加の制約を 1 つでも満たさないオブジェクトは
      // 許可される。例の `{}` は
      // `{not:{type:"object",required:["error"]}}` を満たす。
      // `error` キーを持たないため。解析時に拒否すると誤検出になるので、
      // 実行時の Ajv に任せる。
      if (types.includes('object') && Object.keys(notRecord).length === 1) {
        return false;
      }
    }
  }

  // Best-effort `if/then/else` handling for the decidable cases. The
  // semantics: if the value matches `if`, it must match `then`; otherwise
  // it must match `else` (defaults to `true`). For root-acceptance we can
  // only decide statically when `if` is itself a constant boolean
  // subschema:
  //   `if: true`  → every object matches `if`, so it MUST match `then`.
  //   `if: false` → no value matches `if`, so it must match `else`.
  // Other shapes for `if` (object schemas) depend on the candidate value
  // and fall through to Ajv at runtime — we can't decide acceptance
  // without seeing the value.
  //
  // 日本語
  // `if/then/else` は事前に判定できる範囲で扱う。
  // 値が `if` に一致するなら `then` を、それ以外なら
  // `else` を満たす必要がある（省略時は `true`）。ルートで許可されるかを静的に
  // 判定できるのは、`if` 自体が
  // 定数の真偽値サブスキーマの場合だけ。
  // `if: true` なら、すべてのオブジェクトが `if` に一致するため `then` を満たす必要がある。
  // `if: false` なら、どの値も `if` に一致しないため `else` を満たす必要がある。
  // `if` がオブジェクト型のスキーマなど、ほかの形なら候補値に依存する。
  // 値を見なければ許可の可否を決められないため、
  // 実行時の Ajv に任せる。
  if ('if' in schema) {
    const ifSchema = schema['if'];
    if (ifSchema === true) {
      // Object MUST match `then` (if absent, defaults to `true`, no
      // constraint on root acceptance).
      //
      // 日本語
      // オブジェクトは `then` を満たす必要がある。省略時は `true` となり、
      // ルートの値に追加の制約はない。
      const thenSchema = schema['then'];
      if (thenSchema !== undefined && !variantAcceptsObject(thenSchema)) {
        return false;
      }
    } else if (ifSchema === false) {
      // Object MUST match `else` (if absent, defaults to `true`).
      //
      // 日本語
      // オブジェクトは `else` を満たす必要がある。省略時は `true`。
      const elseSchema = schema['else'];
      if (elseSchema !== undefined && !variantAcceptsObject(elseSchema)) {
        return false;
      }
    }
    // ifSchema is an object schema — runtime Ajv decides; do nothing.
    //
    // 日本語
    // ifSchema はオブジェクト型のスキーマ。ここでは何もせず、実行時の Ajv に任せる。
  }

  // No narrowing at the root — lenient default, treated as object-compatible.
  //
  // 日本語
  // ルートで値を絞る制約がないので、既定ではオブジェクトを許可する。
  return true;
}

/** 4 MiB — well above any real schema, well below an accidental
 * gigabyte-sized file that would OOM `fs.readFileSync` + `JSON.parse`.
 *
 * 日本語
 * 4 MiB は実用的なスキーマより十分大きく、誤って渡されたギガバイト級のファイルで
 * `fs.readFileSync` と `JSON.parse` がメモリ不足になる前に拒否できる。
 */
const MAX_JSON_SCHEMA_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Resolves the `--json-schema` argument into a parsed JSON Schema object.
 *
 * Accepts either a JSON literal or `@path/to/schema.json`. Fails fast with a
 * FatalConfigError if the input can't be read/parsed/compiled — invalid
 * schemas should not silently skip validation at runtime.
 *
 * 日本語
 * `--json-schema` の引数を解析し、JSON Schema オブジェクトにする。
 * JSON リテラルと `@path/to/schema.json` を受け付ける。入力を読み取り、解析、または
 * コンパイルできなければすぐに FatalConfigError を投げる。不正なスキーマで実行時の検証を黙って省かない。
 */
export function resolveJsonSchemaArg(
  raw: string | undefined,
): Record<string, unknown> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new FatalConfigError('--json-schema cannot be empty.');
  }

  let payload: string;
  let payloadSource: 'inline' | 'file' = 'inline';
  let payloadSourcePath: string | undefined;
  if (trimmed.startsWith('@')) {
    const resolvedPath = resolvePath(trimmed.slice(1));
    payloadSource = 'file';
    payloadSourcePath = resolvedPath;
    try {
      // Stat first so we can refuse non-regular files (directories,
      // character devices like `/dev/zero`, FIFOs that would block
      // synchronously) and cap by size before pulling bytes into memory.
      // The cap (`MAX_JSON_SCHEMA_FILE_BYTES`) is set well above any real
      // schema and well below an accidental gigabyte-sized file that
      // would OOM `fs.readFileSync` + `JSON.parse`.
      //
      // 日本語
      // 最初に stat し、ディレクトリ、`/dev/zero` のようなキャラクターデバイス、
      // 同期的に待ち続ける FIFO など、通常ファイルでないものを拒否する。
      // メモリへ読み込む前にサイズ上限も適用する。
      // `MAX_JSON_SCHEMA_FILE_BYTES` は実用的なスキーマより十分大きいが、
      // 間違って指定されたギガバイト級のファイルを読み込み、
      // `fs.readFileSync` と `JSON.parse` がメモリ不足を起こすサイズよりは十分小さい。
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) {
        throw new FatalConfigError(
          `--json-schema "@${resolvedPath}" must be a regular file.`,
        );
      }
      if (stat.size > MAX_JSON_SCHEMA_FILE_BYTES) {
        throw new FatalConfigError(
          `--json-schema file "${resolvedPath}" is ${stat.size} bytes ` +
            `(>${MAX_JSON_SCHEMA_FILE_BYTES}). Refusing to read; this is ` +
            'almost certainly a wrong-path argument. Schemas should be ' +
            'small enough to fit in a few KiB; decompose with `$ref` if ' +
            'you need a large family of types.',
        );
      }
      payload = fs.readFileSync(resolvedPath, 'utf8');
    } catch (err) {
      if (err instanceof FatalConfigError) throw err;
      throw new FatalConfigError(
        `--json-schema could not read "${resolvedPath}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } else {
    payload = trimmed;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    // For inline JSON the user IS the source — echoing the SyntaxError
    // (which on Node ≥18 embeds a 10-char input snippet) is fine. For
    // @path, the error message would leak a prefix of the file's bytes
    // through stderr to whatever wrapping process surfaces it; emit a
    // generic message instead.
    //
    // 日本語
    // インライン JSON はユーザー自身の入力なので、SyntaxError をそのまま出してよい。
    // Node.js 18 以降では入力の断片が 10 文字含まれる。
    // @path の場合は、このエラーメッセージを標準エラーに出すと、
    // それを表示するラッパーにファイルの先頭部分が漏れる可能性がある。
    // 代わりに汎用のメッセージを出す。
    if (payloadSource === 'file') {
      throw new FatalConfigError(
        `--json-schema content of "${payloadSourcePath}" is not valid JSON.`,
      );
    }
    throw new FatalConfigError(
      `--json-schema is not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new FatalConfigError(
      '--json-schema must be a JSON object describing a schema.',
    );
  }

  // The schema will be installed as a TOOL PARAMETER schema. All function-
  // calling APIs (Gemini/OpenAI/Anthropic) require tool arguments to be a
  // JSON object, so a schema that cannot accept objects registers an
  // unusable synthetic tool the model could never satisfy. `schemaRootAcceptsObject`
  // walks `type`/`const`/`enum`/`anyOf`/`oneOf`/`allOf`/`not`/`if` (with
  // best-effort decidable cases for the harder shapes); the strict Ajv
  // compile below catches structural validity. The two together cover both
  // "schema can be parsed" and "schema can be satisfied by an object value".
  //
  // 日本語
  // スキーマはツール引数のスキーマとして登録される。Gemini、OpenAI、Anthropic の
  // 関数呼び出し API はいずれもツール引数に JSON オブジェクトを要求する。
  // オブジェクトを受け付けないスキーマを使うと、モデルが決して満たせない
  // 合成ツールが登録される。`schemaRootAcceptsObject` は
  // `type`、`const`、`enum`、`anyOf`、`oneOf`、`allOf`、`not`、`if` を調べ、
  // 複雑な形は判定可能な範囲で扱う。
  // 下の厳格な Ajv コンパイルで構造を検証する。両者を合わせて、
  // スキーマを解析できることと、スキーマを満たせるオブジェクト値があることを確認する。
  if (!schemaRootAcceptsObject(parsed as Record<string, unknown>)) {
    throw new FatalConfigError(
      '--json-schema root must accept object-typed values (tool parameters ' +
        'are always JSON objects). At least one branch of a root anyOf/oneOf ' +
        'must be satisfiable by an object, and a root `type` (when present) ' +
        'must include "object".',
    );
  }

  // Ajv compile-time validation. SchemaValidator.validate is deliberately
  // lenient at runtime (falls back to no-op on compile failure to support
  // exotic MCP schemas) — but `--json-schema` is explicit user intent, so
  // surface a bad schema here rather than letting it silently no-op later.
  //
  // 日本語
  // Ajv のコンパイル時に検証する。SchemaValidator.validate は実行時に
  // コンパイルできない場合も、特殊な MCP スキーマに対応するため、検証を省く。
  // `--json-schema` はユーザーの明示的な指定なので、
  // 後から黙って検証を省くのではなく、ここで不正なスキーマをエラーにする。
  const compileError = SchemaValidator.compileStrict(parsed);
  if (compileError) {
    throw new FatalConfigError(
      `--json-schema is not a valid JSON Schema: ${compileError}`,
    );
  }

  return parsed as Record<string, unknown>;
}

function normalizeOutputFormat(
  format: string | OutputFormat | undefined,
): OutputFormat | undefined {
  if (!format) {
    return undefined;
  }
  if (format === OutputFormat.STREAM_JSON) {
    return OutputFormat.STREAM_JSON;
  }
  if (format === 'json' || format === OutputFormat.JSON) {
    return OutputFormat.JSON;
  }
  return OutputFormat.TEXT;
}

export async function parseArguments(): Promise<CliArgs> {
  let rawArgv = hideBin(process.argv);

  // hack: if the first argument is the CLI entry point, remove it
  //
  // 日本語
  // 暫定対応。最初の引数が CLI のエントリーポイントなら取り除く。
  if (
    rawArgv.length > 0 &&
    (rawArgv[0].endsWith('/dist/qwen-cli/cli.js') ||
      rawArgv[0].endsWith('/dist/cli.js') ||
      rawArgv[0].endsWith('/dist/cli/cli.js'))
  ) {
    rawArgv = rawArgv.slice(1);
  }

  const yargsInstance = yargs(rawArgv)
    .locale('en')
    .scriptName('qwen')
    .usage(TOP_LEVEL_USAGE)
    .option('telemetry', TOP_LEVEL_GLOBAL_OPTIONS.telemetry)
    .option('telemetry-target', TOP_LEVEL_GLOBAL_OPTIONS['telemetry-target'])
    .option(
      'telemetry-otlp-endpoint',
      TOP_LEVEL_GLOBAL_OPTIONS['telemetry-otlp-endpoint'],
    )
    .option(
      'telemetry-otlp-protocol',
      TOP_LEVEL_GLOBAL_OPTIONS['telemetry-otlp-protocol'],
    )
    .option(
      'telemetry-log-prompts',
      TOP_LEVEL_GLOBAL_OPTIONS['telemetry-log-prompts'],
    )
    .option('telemetry-outfile', TOP_LEVEL_GLOBAL_OPTIONS['telemetry-outfile'])
    .option('debug', TOP_LEVEL_GLOBAL_OPTIONS.debug)
    .option('bare', TOP_LEVEL_GLOBAL_OPTIONS.bare)
    .option('safe-mode', TOP_LEVEL_GLOBAL_OPTIONS['safe-mode'])
    .option('proxy', TOP_LEVEL_GLOBAL_OPTIONS.proxy)
    .option('insecure', TOP_LEVEL_GLOBAL_OPTIONS.insecure)
    .option('chat-recording', TOP_LEVEL_GLOBAL_OPTIONS['chat-recording'])
    .command(DEFAULT_COMMAND, DEFAULT_COMMAND_DESC, (yargsInstance: Argv) =>
      yargsInstance
        .positional('query', QUERY_POSITIONAL)
        .option('model', DEFAULT_COMMAND_OPTIONS.model)
        .option('advisor', DEFAULT_COMMAND_OPTIONS.advisor)
        .option('workflow-mode', DEFAULT_COMMAND_OPTIONS['workflow-mode'])
        .option('fallback-model', {
          ...DEFAULT_COMMAND_OPTIONS['fallback-model'],
          string: true,
          coerce: (models: string[]) =>
            models
              .flatMap((m) => m.split(',').map((s) => s.trim()))
              .filter(Boolean),
        })
        .option('prompt', DEFAULT_COMMAND_OPTIONS.prompt)
        .option(
          'prompt-interactive',
          DEFAULT_COMMAND_OPTIONS['prompt-interactive'],
        )
        .option('system-prompt', DEFAULT_COMMAND_OPTIONS['system-prompt'])
        .option(
          'append-system-prompt',
          DEFAULT_COMMAND_OPTIONS['append-system-prompt'],
        )
        .option('output-style', DEFAULT_COMMAND_OPTIONS['output-style'])
        .option('sandbox', DEFAULT_COMMAND_OPTIONS.sandbox)
        .middleware((argv) => {
          if (argv['sandbox'] === 'bwrap')
            throw new FatalConfigError(BWRAP_MIGRATION_MESSAGE);
        }, true)
        .option('sandbox-image', DEFAULT_COMMAND_OPTIONS['sandbox-image'])
        .option('yolo', DEFAULT_COMMAND_OPTIONS.yolo)
        .option('approval-mode', DEFAULT_COMMAND_OPTIONS['approval-mode'])
        .option('acp', DEFAULT_COMMAND_OPTIONS.acp)
        .option('experimental-acp', {
          type: 'boolean' as const,
          description:
            'Starts the agent in ACP mode (deprecated, use --acp instead)',
          hidden: true,
        })
        .option('acp-execution-engine', {
          type: 'string' as const,
          choices: ['managed'] as const,
          description:
            'Private to qwen serve: the execution engine this ACP host runs',
          hidden: true,
        })
        .option('experimental-skills', {
          type: 'boolean' as const,
          description:
            'Deprecated: Skills are now enabled by default. This flag is ignored.',
          hidden: true,
        })
        .option('experimental-lsp', DEFAULT_COMMAND_OPTIONS['experimental-lsp'])
        .option(
          'restore-ask-user-question',
          DEFAULT_COMMAND_OPTIONS['restore-ask-user-question'],
        )
        .option('channel', DEFAULT_COMMAND_OPTIONS.channel)
        .option('allowed-mcp-server-names', {
          ...DEFAULT_COMMAND_OPTIONS['allowed-mcp-server-names'],
          string: true,
          coerce: (mcpServerNames: string[]) =>
            // Handle comma-separated values
            //
            // 日本語
            // カンマ区切りの値を処理する。
            mcpServerNames.flatMap((mcpServerName) =>
              mcpServerName.split(',').map((m) => m.trim()),
            ),
        })
        .option('disable-mcp-server', {
          ...DEFAULT_COMMAND_OPTIONS['disable-mcp-server'],
          string: true,
          coerce: (disabledServerNames: string[]) =>
            // Handle comma-separated values
            //
            // 日本語
            // カンマ区切りの値を処理する。
            disabledServerNames.flatMap((disabledServerName) =>
              disabledServerName.split(',').map((m) => m.trim()),
            ),
        })
        .option('mcp-config', DEFAULT_COMMAND_OPTIONS['mcp-config'])
        .option('allowed-tools', {
          ...DEFAULT_COMMAND_OPTIONS['allowed-tools'],
          string: true,
          coerce: (tools: string[]) =>
            // Handle comma-separated values
            //
            // 日本語
            // カンマ区切りの値を処理する。
            tools.flatMap((tool) => tool.split(',').map((t) => t.trim())),
        })
        .option('extensions', {
          ...DEFAULT_COMMAND_OPTIONS.extensions,
          string: true,
          coerce: (extensions: string[]) =>
            // Handle comma-separated values
            //
            // 日本語
            // カンマ区切りの値を処理する。
            extensions.flatMap((extension) =>
              extension.split(',').map((e) => e.trim()),
            ),
        })
        .option('list-extensions', DEFAULT_COMMAND_OPTIONS['list-extensions'])
        .option('include-directories', {
          ...DEFAULT_COMMAND_OPTIONS['include-directories'],
          string: true,
          coerce: (dirs: string[]) =>
            // Handle comma-separated values
            //
            // 日本語
            // カンマ区切りの値を処理する。
            dirs.flatMap((dir) => dir.split(',').map((d) => d.trim())),
        })
        .option('openai-logging', DEFAULT_COMMAND_OPTIONS['openai-logging'])
        .option(
          'openai-logging-dir',
          DEFAULT_COMMAND_OPTIONS['openai-logging-dir'],
        )
        .option('openai-api-key', DEFAULT_COMMAND_OPTIONS['openai-api-key'])
        .option('openai-base-url', DEFAULT_COMMAND_OPTIONS['openai-base-url'])
        .option('screen-reader', DEFAULT_COMMAND_OPTIONS['screen-reader'])
        .option('input-format', DEFAULT_COMMAND_OPTIONS['input-format'])
        .option('output-format', DEFAULT_COMMAND_OPTIONS['output-format'])
        .option(
          'include-partial-messages',
          DEFAULT_COMMAND_OPTIONS['include-partial-messages'],
        )
        .option('json-fd', DEFAULT_COMMAND_OPTIONS['json-fd'])
        .option('json-file', DEFAULT_COMMAND_OPTIONS['json-file'])
        .option('json-schema', DEFAULT_COMMAND_OPTIONS['json-schema'])
        .option('input-file', DEFAULT_COMMAND_OPTIONS['input-file'])
        .option('continue', DEFAULT_COMMAND_OPTIONS.continue)
        .option('resume', DEFAULT_COMMAND_OPTIONS.resume)
        .option('session-id', DEFAULT_COMMAND_OPTIONS['session-id'])
        .option('fork-session', DEFAULT_COMMAND_OPTIONS['fork-session'])
        .option('sandbox-session-id', {
          type: 'string' as const,
          hidden: true,
        })
        .option('worktree', DEFAULT_COMMAND_OPTIONS.worktree)
        .option(
          'max-session-turns',
          DEFAULT_COMMAND_OPTIONS['max-session-turns'],
        )
        .option('max-wall-time', DEFAULT_COMMAND_OPTIONS['max-wall-time'])
        .option('max-tool-calls', DEFAULT_COMMAND_OPTIONS['max-tool-calls'])
        .option(
          'max-subagent-depth',
          DEFAULT_COMMAND_OPTIONS['max-subagent-depth'],
        )
        .option('core-tools', {
          ...DEFAULT_COMMAND_OPTIONS['core-tools'],
          string: true,
          coerce: (tools: string[]) =>
            tools.flatMap((tool) => tool.split(',').map((t) => t.trim())),
        })
        .option('exclude-tools', {
          ...DEFAULT_COMMAND_OPTIONS['exclude-tools'],
          string: true,
          coerce: (tools: string[]) =>
            tools.flatMap((tool) => tool.split(',').map((t) => t.trim())),
        })
        .option('disabled-slash-commands', {
          ...DEFAULT_COMMAND_OPTIONS['disabled-slash-commands'],
          string: true,
          coerce: (names: string[]) =>
            names.flatMap((n) => n.split(',').map((t) => t.trim())),
        })
        .option('auth-type', DEFAULT_COMMAND_OPTIONS['auth-type'])
        // Ensure validation flows through .fail() for clean UX
        //
        // 日本語
        // 検証エラーは .fail() を経由し、ユーザー向けの形で表示する。
        .fail((msg: string, err: Error | undefined, yargs: Argv) => {
          if (err instanceof FatalConfigError) throw err;
          writeStderrLine(msg || err?.message || 'Unknown error');
          yargs.showHelp();
          process.exit(1);
        })
        .check((argv: { [x: string]: unknown }) => {
          // The 'query' positional can be a string (for one arg) or string[] (for multiple).
          // This guard safely checks if any positional argument was provided.
          //
          // 日本語
          // 位置引数 'query' は引数が 1 つなら string、複数なら string[] になり得る。
          // この判定で、位置引数が 1 つでも渡されたかを安全に確認する。
          const query = argv['query'] as string | string[] | undefined;
          const hasPositionalQuery = Array.isArray(query)
            ? query.length > 0
            : !!query;

          if (argv['prompt'] && hasPositionalQuery) {
            return 'Cannot use both a positional prompt and the --prompt (-p) flag together';
          }
          if (argv['prompt'] && argv['promptInteractive']) {
            return 'Cannot use both --prompt (-p) and --prompt-interactive (-i) together';
          }
          if (argv['yolo'] && argv['approvalMode']) {
            return 'Cannot use both --yolo (-y) and --approval-mode together. Use --approval-mode=yolo instead.';
          }
          if (
            argv['includePartialMessages'] &&
            argv['outputFormat'] !== OutputFormat.STREAM_JSON
          ) {
            return '--include-partial-messages requires --output-format stream-json';
          }
          if (
            argv['inputFormat'] === 'stream-json' &&
            argv['outputFormat'] !== OutputFormat.STREAM_JSON
          ) {
            return '--input-format stream-json requires --output-format stream-json';
          }
          if (argv['continue'] && argv['resume']) {
            return 'Cannot use both --continue and --resume together. Use --continue to resume the latest session, or --resume <sessionId> to resume a specific session.';
          }
          const hasResume = argv['resume'] !== undefined;
          if (argv['sessionId'] && (argv['continue'] || hasResume)) {
            return 'Cannot use --session-id with --continue or --resume. Use --session-id to start a new session with a specific ID, or use --continue/--resume to resume an existing session.';
          }
          if (argv['forkSession'] && !(argv['continue'] || hasResume)) {
            return '--fork-session must be used with --resume or --continue.';
          }
          if (
            argv['sandboxSessionId'] &&
            (argv['sessionId'] || argv['continue'] || argv['resume'])
          ) {
            return 'Cannot use internal --sandbox-session-id with --session-id, --continue, or --resume.';
          }
          if (
            argv['sessionId'] &&
            !isValidSessionId(argv['sessionId'] as string)
          ) {
            return `Invalid --session-id: "${argv['sessionId']}". Must be a valid UUID (e.g., "123e4567-e89b-12d3-a456-426614174000").`;
          }
          if (
            argv['sandboxSessionId'] &&
            !isValidSessionId(argv['sandboxSessionId'] as string)
          ) {
            return `Invalid --sandbox-session-id: "${argv['sandboxSessionId']}". Must be a valid UUID (e.g., "123e4567-e89b-12d3-a456-426614174000").`;
          }
          // --resume accepts either a session UUID or a custom title
          //
          // 日本語
          // --resume はセッション UUID または任意のタイトルを受け付ける。
          if (argv['jsonFd'] != null && argv['jsonFile'] != null) {
            return '--json-fd and --json-file are mutually exclusive. Use one or the other.';
          }
          if (argv['jsonSchema']) {
            if (argv['promptInteractive']) {
              return '--json-schema cannot be used with --prompt-interactive (-i); structured output only terminates the non-interactive flow.';
            }
            if (argv['inputFormat'] === 'stream-json') {
              // The "first valid structured_output call ends the session"
              // contract assumes a single one-shot prompt. Stream-json
              // input keeps the process open waiting for more protocol
              // messages, so terminating on the first call would silently
              // drop subsequent prompts. Refuse the combination here
              // rather than letting the run race to whichever message
              // wins.
              //
              // 日本語
              // 最初の有効な structured_output 呼び出しでセッションを終了する取り決めは、
              // 単発のプロンプトを 1 つだけ処理する前提。stream-json の入力は、
              // 後続のプロトコルメッセージを待つためにプロセスを開いたままにする。
              // そのため最初の呼び出しで終了すると、
              // 後続プロンプトが通知なしに失われる。
              // どのメッセージが先に届くかで結果が変わらないよう、
              // ここで組み合わせを拒否する。
              return '--json-schema cannot be used with --input-format stream-json; the "first structured_output call ends the session" contract is incompatible with the long-lived stream-json input protocol.';
            }
            if (argv['acp'] || argv['experimentalAcp']) {
              // ACP runs an external IDE/Zed protocol on its own turn loop
              // (runAcpAgent), which doesn't honour the synthetic
              // structured_output contract. Without this check the tool
              // would register but its "session ends now" llmContent would
              // just be relayed back into the ACP chat, leaving the run
              // open and silently ignoring --json-schema.
              //
              // 日本語
              // ACP は外部 IDE や Zed 向けのプロトコルを独自のターンループで処理する。
              // このループ（runAcpAgent）は、合成ツール structured_output の取り決めを適用しない。
              // このチェックがなければツールは登録されるが、
              // セッションを即時終了する llmContent が
              // ACP チャットにそのまま返されるだけで、実行は続き、
              // --json-schema が通知なしに無視される。
              return '--json-schema cannot be used with --acp; structured output is only honoured by the headless non-interactive flow.';
            }
            const hasPrompt = !!argv['prompt'];
            const query = argv['query'] as string | string[] | undefined;
            const hasPositionalQuery = Array.isArray(query)
              ? query.length > 0
              : !!query;
            // Allow stdin piping (`echo "..." | qwen --json-schema ...`):
            // when stdin is not a TTY, the prompt is supplied via the pipe
            // and headless mode runs normally. Only reject true interactive
            // invocations with neither flag nor positional nor pipe — the
            // synthetic tool's "session ends now" llmContent has no
            // termination handler in the TUI loop, so silently launching
            // the TUI would strand the run.
            //
            // 日本語
            // 標準入力からのパイプ（`echo "..." | qwen --json-schema ...`）は許可する。
            // 標準入力が TTY でない場合、パイプからプロンプトを得るので
            // ヘッドレスモードで通常どおり実行できる。フラグ、位置引数、パイプが
            // いずれもない実際の対話起動だけを拒否する。
            // 合成ツールが llmContent でセッション終了を通知しても、
            // TUI のループには終了ハンドラーがない。
            // 黙って TUI を起動すると、実行が終了しないままになる。
            const stdinIsPiped = !process.stdin.isTTY;
            if (!hasPrompt && !hasPositionalQuery && !stdinIsPiped) {
              return '--json-schema only applies to non-interactive mode; pass a prompt via -p, as a positional argument, or piped via stdin.';
            }
          }
          return true;
        }),
    );

  await registerTopLevelCommands(yargsInstance, rawArgv);

  // /review skill helpers (presubmit checks, cleanup). The module pulls in
  // every review subcommand, so it is only loaded when it can match.
  //
  // 日本語
  // /review スキルの補助コマンド（提出前チェック、後片付け）。モジュールは
  // レビューの全サブコマンドを読み込むので、マッチする可能性がある場合だけロードする。
  if (rawArgv.includes('review')) {
    const { reviewCommand } = await import('../commands/review.js');
    yargsInstance.command(reviewCommand);
  }
  if (rawArgv.includes('autofix-pr')) {
    const { autofixPrCommand } = await import('../commands/autofix-pr.js');
    yargsInstance.command(autofixPrCommand);
  }

  for (const [option, message] of Object.entries(
    TOP_LEVEL_DEPRECATED_OPTIONS,
  )) {
    yargsInstance.deprecateOption(option, message);
  }

  yargsInstance
    .version(await getCliVersion()) // This will enable the --version flag based on package.json（package.json のバージョンを使って --version フラグを有効にする。）
    .alias('v', 'version')
    .help()
    .alias('h', 'help')
    .strict()
    .demandCommand(0, 0)
    .fail((message, error, parser) => {
      if (error instanceof FatalConfigError) throw error;
      writeStderrLine(message || error?.message || 'Unknown argument error');
      parser.showHelp();
      process.exit(1);
    }); // Allow base command to run with no subcommands（サブコマンドなしでも基本のコマンドを実行できるようにする。）

  yargsInstance.wrap(yargsInstance.terminalWidth());
  const result = await yargsInstance.parse();

  // If yargs handled --help/--version it will have exited; nothing to do here.
  //
  // 日本語
  // yargs が --help または --version を処理した場合はすでに終了済みなので、ここで何もしない。

  // Handle case where MCP subcommands are executed - they should exit the process
  // and not return to main CLI logic
  //
  // 日本語
  // MCP のサブコマンドが実行された場合はプロセスを終了し、
  // メインの CLI 処理に戻らない。
  if (
    result._.length > 0 &&
    (result._[0] === 'mcp' ||
      result._[0] === 'memory' ||
      result._[0] === 'extensions' ||
      result._[0] === 'auth' ||
      result._[0] === 'hooks' ||
      result._[0] === 'channel' ||
      result._[0] === 'review' ||
      result._[0] === 'autofix-pr' ||
      result._[0] === 'sessions' ||
      result._[0] === 'daemon' ||
      result._[0] === 'attach' ||
      result._[0] === 'agents' ||
      result._[0] === 'board' ||
      result._[0] === 'batch' ||
      result._[0] === 'update' ||
      result._[0] === 'sandbox')
  ) {
    // Note: `serve` is intentionally NOT in this list. Its handler blocks
    // forever (after the listener is up); SIGINT/SIGTERM in runQwenServe
    // drives shutdown. Hitting `process.exit(0)` here would kill the daemon.
    // MCP/Extensions/Auth/Hooks/Channel/Review/Daemon/Batch commands handle
    // their own execution and exit. Returning here would let the main
    // interactive flow run, which would prompt for stdin input despite the
    // user having already invoked a subcommand. `batch` must be here for a
    // second reason: the main flow below relaunches the process for a larger
    // heap, and a second parse would run the subcommand handler again —
    // submitting (and billing) a duplicate batch job whose id the user never
    // sees.
    //
    // 日本語
    // `serve` は意図的にこの一覧に含めない。リスナーを起動した後もハンドラーは
    // 終了せず、runQwenServe が SIGINT または SIGTERM を受けて終了処理を行う。
    // ここで `process.exit(0)` を呼ぶとデーモンが停止してしまう。
    // MCP、Extensions、Auth、Hooks、Channel、Review、Daemon、Batch の各コマンドは
    // 自身で実行と終了を担当する。ここで戻るとメインの
    // 対話処理が進み、ユーザーがすでにサブコマンドを呼び出していても
    // 標準入力を求めてしまう。`batch` を含める理由はもう 1 つある。
    // 下のメイン処理は広いヒープを確保するためにプロセスを再起動し、
    // 2 回目の解析でサブコマンドのハンドラーも再実行する。
    // その結果、ユーザーに ID が表示されない重複バッチジョブが
    // 送信され、課金も発生する。
    process.exit(process.exitCode ?? 0);
  }

  // Normalize query args: handle both quoted "@path file" and unquoted @path file
  //
  // 日本語
  // クエリ引数を正規化し、引用符で囲んだ "@path file" と囲まない @path file の両方を扱う。
  const queryArg = (result as { query?: string | string[] | undefined }).query;
  const q: string | undefined = Array.isArray(queryArg)
    ? queryArg.join(' ')
    : queryArg;

  // Route positional args: explicit -i flag -> interactive; else -> one-shot (even for @commands)
  //
  // 日本語
  // 位置引数を振り分ける。-i を明示した場合は対話実行、それ以外は @ コマンドも含めて単発実行。
  if (q && !result['prompt']) {
    const hasExplicitInteractive =
      result['promptInteractive'] === '' || !!result['promptInteractive'];
    if (hasExplicitInteractive) {
      result['promptInteractive'] = q;
    } else {
      result['prompt'] = q;
    }
  }

  // Keep CliArgs.query as a string for downstream typing
  //
  // 日本語
  // 後続の型処理に合わせ、CliArgs.query は文字列にする。
  (result as Record<string, unknown>)['query'] = q || undefined;

  // The import format is now only controlled by settings.memoryImportFormat
  // We no longer accept it as a CLI argument
  //
  // 日本語
  // インポート形式を指定するのは settings.memoryImportFormat だけ。
  // CLI 引数では受け付けなくなった。

  // Handle deprecated --experimental-acp flag
  //
  // 日本語
  // 非推奨の --experimental-acp フラグを処理する。
  if (result['experimentalAcp']) {
    writeStderrLine(
      '\x1b[33m⚠ Warning: --experimental-acp is deprecated and will be removed in a future release. Please use --acp instead.\x1b[0m',
    );
    // Map experimental-acp to acp if acp is not explicitly set
    //
    // 日本語
    // acp が明示されていなければ、experimental-acp を acp に反映する。
    if (!result['acp']) {
      (result as Record<string, unknown>)['acp'] = true;
    }
  }

  // Apply ACP fallback: if acp or experimental-acp is present but no explicit
  // --channel, attribute the launch — daemon-spawned children carry the serve
  // marker, the Tauri desktop shell additionally sets QWEN_CODE_DESKTOP.
  //
  // 日本語
  // acp または experimental-acp があり、--channel が明示されていなければ、
  // ACP の既定チャンネルを補う。デーモンが起動する子には serve のマーカーがあり、
  // Tauri のデスクトップシェルはさらに QWEN_CODE_DESKTOP を設定する。
  if ((result['acp'] || result['experimentalAcp']) && !result['channel']) {
    (result as Record<string, unknown>)['channel'] =
      resolveAcpChannelFallback();
  }

  return result as unknown as CliArgs;
}

// This function is now a thin wrapper around the server's implementation.
// It's kept in the CLI for now as App.tsx directly calls it for memory refresh.
// TODO: Consider if App.tsx should get memory via a server call or if Config should refresh itself.
//
// 日本語
// この関数はサーバー側の実装を呼ぶだけのラッパー。
// App.tsx がメモリを更新するために直接呼ぶので、現時点では CLI に残す。
// TODO: App.tsx がサーバー呼び出しでメモリを取得するか、Config が自分で更新するか検討する。
export async function loadHierarchicalMemory(
  currentWorkingDirectory: string,
  includeDirectoriesToReadMemory: readonly string[] = [],
  fileService: FileDiscoveryService,
  extensionContextFilePaths: string[] = [],
  folderTrust: boolean,
  memoryImportFormat: 'flat' | 'tree' = 'tree',
  contextRuleExcludes: string[] = [],
  options: LoadServerHierarchicalMemoryOptions = {},
): Promise<LoadServerHierarchicalMemoryResponse> {
  // FIX: Use real, canonical paths for a reliable comparison to handle symlinks.
  //
  // 日本語
  // 修正。シンボリックリンクがあっても確実に比較できるよう、実体の正規化済みパスを使う。
  const realCwd = fs.realpathSync(path.resolve(currentWorkingDirectory));
  const realHome = fs.realpathSync(path.resolve(homedir()));
  const isHomeDirectory = realCwd === realHome;

  // If it is the home directory, pass an empty string to the core memory
  // function to signal that it should skip the workspace search.
  //
  // 日本語
  // ホームディレクトリなら core のメモリ関数に空文字列を渡し、
  // ワークスペースの検索を省くよう伝える。
  const effectiveCwd = isHomeDirectory ? '' : currentWorkingDirectory;

  // Directly call the server function with the corrected path.
  //
  // 日本語
  // 修正したパスを渡して、サーバー関数を直接呼び出す。
  return loadServerHierarchicalMemory(
    effectiveCwd,
    includeDirectoriesToReadMemory,
    fileService,
    extensionContextFilePaths,
    folderTrust,
    memoryImportFormat,
    contextRuleExcludes,
    options,
  );
}

/**
 * Merge CLI `--fallback-model` values with the `modelFallbacks` setting.
 * CLI values take precedence when provided; otherwise the setting value
 * (a comma-separated string) is split and used.
 *
 *
 * 日本語
 * CLI の `--fallback-model` と `modelFallbacks` 設定を統合する。
 * CLI の値があれば優先し、なければ設定値（カンマ区切りの文字列）を分割して使う。
 * @param cliValues  - Repeated/comma-split values from `--fallback-model`.
 *
 * `--fallback-model` の繰り返し指定やカンマ区切りから得た値
 * @param settingValue - Comma-separated string from the `modelFallbacks` setting.
 *
 * `modelFallbacks` 設定のカンマ区切り文字列
 * @returns An array of model IDs (may be empty). Core-level normalization
 *          (dedup, cap at 3) is handled by `normalizeModelFallbacks` in Config.
 *
 * モデル ID の配列。空の場合もある。重複排除と 3 件までの制限は Config の `normalizeModelFallbacks` が行う。
 */
function resolveModelFallbacks(
  cliValues: string[] | undefined,
  settingValue: string | undefined,
): string[] | undefined {
  // CLI flag takes precedence when provided
  //
  // 日本語
  // CLI フラグを指定した場合は優先する。
  if (cliValues && cliValues.length > 0) {
    return cliValues;
  }
  // Fall back to settings (comma-separated string)
  //
  // 日本語
  // 代わりに設定のカンマ区切り文字列を使う。
  if (settingValue && settingValue.trim().length > 0) {
    return settingValue
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

/**
 * Resolve the built-in WebSearch tool settings, with env overrides taking
 * precedence over `tools.webSearch` (mirroring the QWEN_SANDBOX_IMAGE
 * pattern): ENABLE_WEB_SEARCH for the flag, WEB_SEARCH_MODEL for the model
 * selector, WEB_SEARCH_EXTRACTOR for page reading, WEB_SEARCH_TIMEOUT_MS for
 * the per-search budget, WEB_SEARCH_MAX_PER_SESSION for the per-session cap.
 *
 * Env-only backend: WEB_SEARCH_BASE_URL mirrors a modelProviders entry's
 * baseUrl for environments that cannot write settings.json; the API key
 * comes from WEB_SEARCH_API_KEY, falling back to DASHSCOPE_API_KEY. When
 * set, it takes precedence over modelProviders resolution in the gate.
 *
 * 日本語
 * 組み込み WebSearch ツールの設定を解決する。QWEN_SANDBOX_IMAGE と同様に、環境変数を `tools.webSearch` より優先する。
 * ENABLE_WEB_SEARCH は有効化、WEB_SEARCH_MODEL はモデル選択、WEB_SEARCH_EXTRACTOR はページ読み取り、
 * WEB_SEARCH_TIMEOUT_MS は検索ごとの制限時間、WEB_SEARCH_MAX_PER_SESSION はセッションごとの上限を指定する。
 * 環境変数だけでバックエンドも指定できる。settings.json を書けない環境では、
 * WEB_SEARCH_BASE_URL は modelProviders の項目の baseUrl に相当する。API キーは WEB_SEARCH_API_KEY から取得し、
 * なければ DASHSCOPE_API_KEY を使う。設定されていれば、判定時に modelProviders の経路解決より優先する。
 */
function resolveWebSearchSettings(
  settings: Settings,
): WebSearchSettings | undefined {
  const webSearch = settings.tools?.webSearch;
  // A set-but-empty env var is "unset", not an override: dotenv templates and
  // CI wrappers export empty values, which must not clobber a valid
  // settings.json config (same rule as WEB_SEARCH_BASE_URL below).
  //
  // 日本語
  // 設定済みでも空の環境変数は未設定として扱う。dotenv のひな形や CI のラッパーは
  // 空の値をエクスポートすることがあるが、有効な settings.json の設定を
  // 上書きしてはいけない。下の WEB_SEARCH_BASE_URL と同じ規則。
  const envEnabled = process.env['ENABLE_WEB_SEARCH']?.trim() || undefined;
  const enabled =
    envEnabled !== undefined ? isTruthy(envEnabled) : webSearch?.enabled;
  const model = process.env['WEB_SEARCH_MODEL']?.trim() || webSearch?.model;
  const envExtractor = process.env['WEB_SEARCH_EXTRACTOR']?.trim() || undefined;
  const webExtractor =
    envExtractor !== undefined
      ? isTruthy(envExtractor)
      : webSearch?.webExtractor;
  // A non-numeric or non-positive override is ignored rather than zeroing the
  // budget; the core resolver applies the default and the cap.
  //
  // 日本語
  // 上書き指定が数値でないか正でない場合は無視し、制限を 0 にしない。
  // core の解決処理が既定値と上限を適用する。
  const envTimeoutMs = parsePositiveIntegerEnv(
    process.env['WEB_SEARCH_TIMEOUT_MS'],
    0,
  );
  const timeoutMs = envTimeoutMs > 0 ? envTimeoutMs : webSearch?.timeoutMs;
  const envMaxPerSession = parsePositiveIntegerEnv(
    process.env['WEB_SEARCH_MAX_PER_SESSION'],
    0,
  );
  const maxPerSession =
    envMaxPerSession > 0 ? envMaxPerSession : webSearch?.maxPerSession;
  // Comma-separated, like the other list-valued env overrides. Entries are
  // normalized in core (trim, lower-case, drop dotless) at classification time.
  //
  // 日本語
  // リストを指定するほかの環境変数と同様に、カンマ区切りにする。
  // core が分類時に、空白の除去、小文字化、ドットなしの項目の除外を行う。
  const envAllowedHosts = (process.env['WEB_SEARCH_ALLOWED_HOSTS'] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const allowedHosts =
    envAllowedHosts.length > 0 ? envAllowedHosts : webSearch?.allowedHosts;
  const baseUrl = process.env['WEB_SEARCH_BASE_URL']?.trim() || undefined;
  const apiKeyEnv = baseUrl
    ? process.env['WEB_SEARCH_API_KEY']?.trim()
      ? 'WEB_SEARCH_API_KEY'
      : 'DASHSCOPE_API_KEY'
    : undefined;
  if (
    enabled === undefined &&
    model === undefined &&
    webExtractor === undefined &&
    baseUrl === undefined &&
    timeoutMs === undefined &&
    maxPerSession === undefined &&
    allowedHosts === undefined
  ) {
    return undefined;
  }
  return {
    enabled,
    model,
    webExtractor,
    baseUrl,
    allowedHosts,
    apiKeyEnv,
    timeoutMs,
    maxPerSession,
  };
}

/**
 * Resolves the wall-clock budget for a run. Returns seconds (`-1` =
 * unlimited). Order of precedence: `--max-wall-time` flag, then
 * `model.maxWallTimeSeconds` from settings, else unlimited.
 *
 * The CLI flag is a duration string (`30s` / `5m` / `1h` / `90`); the
 * settings entry is a plain number of seconds (parity with
 * `model.maxSessionTurns`). Both layers reject `0` and out-of-range
 * values up front — a typo in a CI guardrail should fail loud at startup,
 * not silently disable the budget.
 *
 * 日本語
 * 実行の実時間上限を解決し、秒数を返す（`-1` は無制限）。
 * `--max-wall-time` フラグを優先し、次に設定の `model.maxWallTimeSeconds` を使う。
 * どちらもなければ無制限。
 * CLI フラグは期間の文字列（`30s`、`5m`、`1h`、`90`）、設定値は秒数の数値
 * （`model.maxSessionTurns` と同様）。各入力で `0` と範囲外の値を事前に拒否する。
 * CI の制限を入力し間違えた場合は、通知なしに無効にせず起動時に明確なエラーを返す。
 */
function resolveMaxWallTimeSeconds(argv: CliArgs, settings: Settings): number {
  if (argv.maxWallTime !== undefined && argv.maxWallTime !== null) {
    try {
      return parseDurationSeconds(String(argv.maxWallTime));
    } catch (err) {
      throw new Error(`--max-wall-time: ${(err as Error).message}`);
    }
  }
  const fromSettings = settings.model?.maxWallTimeSeconds;
  if (typeof fromSettings === 'number') {
    try {
      return validateMaxWallTimeSetting(fromSettings);
    } catch (err) {
      throw new Error(`settings.json: ${(err as Error).message}`);
    }
  }
  return -1;
}

function resolveGoalTokenBudget(settings: Settings): number | undefined {
  const fromSettings: unknown = settings.model?.goalTokenBudget;
  if (fromSettings === undefined) return undefined;
  try {
    return validateGoalTokenBudget(fromSettings);
  } catch (err) {
    throw new Error(`settings.json: ${(err as Error).message}`);
  }
}

function resolveGoalMaxTurns(settings: Settings): number | undefined {
  const fromSettings: unknown = settings.model?.goalMaxTurns;
  if (fromSettings === undefined) return undefined;
  try {
    return validateGoalMaxTurns(fromSettings);
  } catch (err) {
    throw new Error(`settings.json: ${(err as Error).message}`);
  }
}

function resolveGoalMaxActiveMinutes(settings: Settings): number | undefined {
  const fromSettings: unknown = settings.model?.goalMaxActiveMinutes;
  if (fromSettings === undefined) return undefined;
  try {
    return validateGoalMaxActiveMinutes(fromSettings);
  } catch (err) {
    throw new Error(`settings.json: ${(err as Error).message}`);
  }
}

/**
 * Resolves the tool-call budget for a run. Returns the validated count
 * (`-1` = unlimited). Order of precedence: `--max-tool-calls` flag, then
 * `model.maxToolCalls` from settings, else unlimited.
 *
 * Symmetric with `resolveMaxWallTimeSeconds`: yargs accepts `NaN` from
 * non-numeric flag values, and the enforcer's `>= 0` gate would silently
 * disable the budget for `NaN` / negatives. Validate up front so a typo
 * in a CI guardrail fails loudly.
 *
 * 日本語
 * 実行のツール呼び出し上限を解決し、検証済みの回数を返す（`-1` は無制限）。
 * `--max-tool-calls` フラグを優先し、次に設定の `model.maxToolCalls` を使う。どちらもなければ無制限。
 * `resolveMaxWallTimeSeconds` と同様に事前検証する。数値でないフラグ値を yargs は `NaN` として受け付け、
 * 実行時の `>= 0` の条件は `NaN` や負数では成立せず、上限が通知なしに無効になる。
 * CI での入力ミスを明示的にエラーにするため、手前で検証する。
 */
function resolveMaxToolCalls(argv: CliArgs, settings: Settings): number {
  if (argv.maxToolCalls !== undefined && argv.maxToolCalls !== null) {
    try {
      return validateMaxToolCalls(argv.maxToolCalls);
    } catch (err) {
      throw new Error(`--max-tool-calls: ${(err as Error).message}`);
    }
  }
  const fromSettings = settings.model?.maxToolCalls;
  if (typeof fromSettings === 'number') {
    try {
      return validateMaxToolCalls(fromSettings);
    } catch (err) {
      throw new Error(`settings.json: ${(err as Error).message}`);
    }
  }
  return -1;
}

/**
 * Resolves the sub-agent nesting cap. Order of precedence:
 * `--max-subagent-depth` flag, then `model.maxSubagentDepth` from settings,
 * else undefined (Config applies the default of 5).
 *
 * Yargs accepts `NaN` from non-numeric flag values, and Config's clamp
 * would silently fall back to the default — validate up front so a typo
 * fails loudly. Settings values stay lenient (Config clamps them) so a bad
 * settings.json cannot break startup.
 *
 * 日本語
 * サブエージェントの入れ子の上限を解決する。`--max-subagent-depth` フラグを優先し、
 * 次に設定の `model.maxSubagentDepth` を使う。どちらもなければ undefined を返す（Config が既定値の 5 を適用）。
 * 数値でないフラグ値を yargs は `NaN` として受け付け、Config は通知なしに既定値に切り替える。
 * 入力ミスを明示的にエラーにするため、フラグを事前に検証する。
 * 設定値の範囲は Config が調整するので、不正な settings.json でも起動を妨げない。
 */
function resolveMaxSubagentDepth(
  argv: CliArgs,
  settings: Settings,
): number | undefined {
  const value = argv.maxSubagentDepth;
  if (value !== undefined && value !== null) {
    if (
      !Number.isInteger(value) ||
      value < 1 ||
      value > MAX_SUBAGENT_DEPTH_LIMIT
    ) {
      throw new Error(
        `--max-subagent-depth must be an integer between 1 and ${MAX_SUBAGENT_DEPTH_LIMIT}; got ${value}.`,
      );
    }
    return value;
  }
  return settings.model?.maxSubagentDepth;
}

function resolveAdvisorModel(
  argv: CliArgs,
  settings: Settings,
): string | undefined {
  const raw = argv.advisor !== undefined ? argv.advisor : settings.advisorModel;
  const trimmed = typeof raw === 'string' ? raw.trim() : undefined;
  if (!trimmed || trimmed.toLowerCase() === 'off') return undefined;
  return trimmed;
}

function formatUnavailableAdvisorModelMessage(
  modelName: string,
  availableModelIds: string[],
): string {
  const availableModelsLine =
    availableModelIds.length === 0
      ? 'No models are configured.'
      : `Configured models: ${availableModelIds.join(', ')}.`;
  return (
    `Advisor model '${formatAuxModelSelectorForDisplay(modelName)}' is not configured.\n` +
    `${availableModelsLine}\n` +
    'Configure models in settings.modelProviders and ensure the required environment variables are set. In interactive mode, run /advisor without arguments to choose from configured models.'
  );
}

function validateCliAdvisorModel(
  config: Config,
  rawModel: string,
  startupContext: {
    fastModel?: string;
    currentModel?: string;
    currentAuthType?: AuthType;
  },
): void {
  const modelName = rawModel.trim();
  if (!modelName || modelName.toLowerCase() === 'off') return;

  const availability = checkAdvisorModelAvailability(
    config,
    modelName,
    startupContext,
  );
  if (!availability.available) {
    throw new FatalConfigError(
      formatUnavailableAdvisorModelMessage(
        modelName,
        availability.availableModelIds,
      ),
    );
  }
}

export function isDebugMode(argv: CliArgs): boolean {
  if (argv.debug) return true;
  const debugVal = process.env['DEBUG'];
  const debugModeVal = process.env['DEBUG_MODE'];
  return (
    debugVal === 'true' ||
    debugVal === '1' ||
    debugModeVal === 'true' ||
    debugModeVal === '1'
  );
}

/**
 * Validates that the provided config is a valid MCP server configuration object.
 *
 * 日本語
 * 渡された設定が有効な MCP サーバーの設定オブジェクトか検証する。
 */
function validateMcpServerConfig(
  config: unknown,
): config is Record<string, MCPServerConfig> {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return false;
  }

  // Basic validation - each entry should be an object
  //
  // 日本語
  // 基本の検証として、各項目がオブジェクトか確認する。
  return Object.values(config).every(
    (server) => typeof server === 'object' && server !== null,
  );
}

/**
 * Parses MCP configuration from command-line argument.
 * Supports both file paths and inline JSON strings.
 * Handles both {"mcpServers": {...}} and direct {...} formats.
 *
 *
 * 日本語
 * コマンドライン引数から MCP の設定を解析する。
 * ファイルパスとインライン JSON 文字列の両方に対応する。
 * {"mcpServers": {...}} と {...} を直接渡す形式のどちらも受け付ける。
 * @param mcpConfigArg - The --mcp-config value (file path or JSON string)
 *
 * --mcp-config の値（ファイルパスまたは JSON 文字列）
 * @returns Record of MCP server configurations, or null if no config provided
 *
 * MCP サーバーの設定をまとめたレコード。設定がなければ null。
 * @throws FatalConfigError if the configuration is invalid
 *
 * 設定が不正な場合は FatalConfigError。
 */
function parseMcpConfig(
  mcpConfigArg: string | undefined,
): Record<string, MCPServerConfig> | null {
  if (!mcpConfigArg) {
    return null;
  }

  try {
    let parsed: unknown;

    // Check if it's a file path
    //
    // 日本語
    // ファイルパスかどうかを確認する。
    if (fs.existsSync(mcpConfigArg)) {
      debugLogger.debug(`Reading MCP config from file: ${mcpConfigArg}`);
      const content = fs.readFileSync(mcpConfigArg, 'utf-8');
      parsed = JSON.parse(stripJsonComments(stripUtf8Bom(content)));
    } else {
      // Try parsing as JSON string
      //
      // 日本語
      // JSON 文字列として解析を試みる。
      debugLogger.debug('Parsing MCP config as JSON string');
      parsed = JSON.parse(mcpConfigArg);
    }

    // Handle both {"mcpServers": {...}} and direct {...} formats
    //
    // 日本語
    // {"mcpServers": {...}} と {...} を直接渡す形式の両方を扱う。
    let servers: unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'mcpServers' in parsed &&
      typeof (parsed as { mcpServers: unknown }).mcpServers === 'object'
    ) {
      servers = (parsed as { mcpServers: unknown }).mcpServers;
    } else {
      servers = parsed;
    }

    // Validate the structure
    //
    // 日本語
    // 構造を検証する。
    if (!validateMcpServerConfig(servers)) {
      throw new Error(
        'Invalid MCP server configuration format. Expected an object with server names as keys.',
      );
    }

    debugLogger.debug(
      `Loaded ${Object.keys(servers).length} MCP server(s) from --mcp-config`,
    );
    return servers as Record<string, MCPServerConfig>;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new FatalConfigError(
      `Invalid MCP configuration provided via --mcp-config: ${errorMessage}`,
    );
  }
}

/**
 * Builds the live-read closure for `Config.getDisabledSkillNames()`.
 *
 * The returned function reads through `loadedSettings.merged` on every
 * call, so `LoadedSettings` skill-setting mutations
 * are reflected without rebuilding `Config`. The closure is over the
 * `LoadedSettings` instance, NOT over its `.merged` snapshot — that
 * distinction matters because `LoadedSettings.setValue` replaces the
 * internal `_merged` object on every call. A closure over `.merged` would
 * stay frozen at construction time.
 *
 * Use this from every `loadCliConfig` call site (interactive entry, ACP
 * session start, etc.) so all surfaces — `<available_skills>` in the
 * model description, `/skill-name` slash commands, `/skills` listing and
 * completion — agree on which skills are currently disabled.
 *
 * 日本語
 * `Config.getDisabledSkillNames()` が最新の設定を読むためのクロージャーを構築する。
 * 返す関数は呼び出しごとに `loadedSettings.merged` を参照する。これで `LoadedSettings` の
 * スキル設定の変更が、`Config` を作り直さずに反映される。保持するのは `LoadedSettings` の
 * インスタンス自体であり、その `.merged` のスナップショットではない。
 * `LoadedSettings.setValue` は呼び出すたびに内部の `_merged` オブジェクトを置き換えるため、
 * `.merged` を保持すると関数を作った時点の値しか読めない。
 * 対話時のエントリーや ACP セッション開始など、すべての `loadCliConfig` 呼び出し元で使う。
 * これでモデル向け説明内の `<available_skills>`、`/skill-name` の各コマンド、
 * `/skills` の一覧と補完で、同じスキルを無効扱いにできる。
 */
export function buildDisabledSkillNamesProvider(
  loadedSettings: LoadedSettings,
): () => ReadonlySet<string> {
  return () => resolveSkillSettings(loadedSettings).disabledNames;
}

/**
 * Reject unknown keys directly under `omni`.
 *
 * The generic settings loader only scans TOP-LEVEL keys, and only writes a
 * debug line — so a nested typo is caught by nothing: `omni.memoryy` or
 * `omni.processingg` leaves `settings.omni?.memory` / `?.processing`
 * undefined, every downstream normalizer sees "not configured" and returns
 * defaults, and the session silently runs with the operator's entire
 * configuration discarded (probe: `omni.memoryy.recall.mode = sideQuery`
 * still registered the active-mode recall tool). The omni namespace's
 * declared stance is that a misconfiguration must fail loud, so this
 * mirrors the nested checks its own normalizers already perform.
 *
 * The allowed set is derived from the settings schema rather than
 * hardcoded, so it cannot drift as the namespace grows.
 *
 * 日本語
 * `omni` の直下にある未知のキーを拒否する。
 * 汎用の設定ローダーはトップレベルだけを走査し、ログもデバッグに出すだけ。
 * そのため入れ子の入力ミスは検出されない。たとえば `omni.memoryy` や `omni.processingg` があると、
 * `settings.omni?.memory` や `?.processing` は undefined のまま、各正規化処理は未設定とみなして
 * 既定値を返す。運用者の設定が通知なしにすべて破棄される。実際に `omni.memoryy.recall.mode = sideQuery` でも
 * active モードの検索ツールが登録された。omni では誤設定を明示的にエラーにする方針なので、
 * 各正規化処理にある入れ子のチェックと同じように扱う。
 * 許可するキーは設定スキーマから取得する。固定の一覧を持たないため、名前空間が増えてもずれない。
 */
function assertKnownOmniSettingKeys(settings: Settings): void {
  const omni = settings.omni;
  if (omni === undefined || omni === null || typeof omni !== 'object') return;
  const schemaOmni = getSettingsSchema()['omni'] as
    | { properties?: Record<string, unknown> }
    | undefined;
  // No schema properties resolved (unexpected): stay silent rather than
  // rejecting every valid key.
  //
  // 日本語
  // スキーマのプロパティを取得できないのは想定外。
  // 有効なキーをすべて拒否することを避け、何も出さずに続ける。
  if (Object.keys(schemaOmni?.properties ?? {}).length === 0) return;

  // Walk nested object settings too: the deletion-controlling knobs live
  // at `omni.storage.*`, and a typo there would silently leave the GC on
  // defaults. Free-form map nodes (fixedPolicies, policyTools — schema
  // nodes without `properties`) stop the walk: their keys are
  // user-defined.
  //
  // 日本語
  // 入れ子のオブジェクト設定もたどる。削除を制御する設定は
  // `omni.storage.*` にあり、入力ミスがあると通知なしに GC が既定値で動作するため。
  // fixedPolicies や policyTools などの自由形式のマップ（スキーマのノードに
  // `properties` がないもの）では走査を止める。
  // キーを定義するのはユーザーなので、ここでは検証しない。
  const walk = (
    value: unknown,
    schemaNode: { properties?: Record<string, unknown> } | undefined,
    label: string,
  ): void => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return;
    }
    const props = schemaNode?.properties;
    if (!props || Object.keys(props).length === 0) return;
    const allowed = new Set(Object.keys(props));
    const unknown = Object.keys(value).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `Invalid settings: unknown key(s) under "${label}": ` +
          `${unknown.map((k) => `"${k}"`).join(', ')}. ` +
          `Allowed: ${[...allowed].sort().join(', ')}. ` +
          `An unrecognized ${label} entry would be silently ignored, ` +
          `leaving the session running with defaults instead of your ` +
          `configuration.`,
      );
    }
    for (const [key, child] of Object.entries(value)) {
      walk(
        child,
        props[key] as { properties?: Record<string, unknown> } | undefined,
        `${label}.${key}`,
      );
    }
  };
  walk(omni, schemaOmni, 'omni');
}

export function buildEnabledSkillNamesProvider(
  loadedSettings: LoadedSettings,
): () => ReadonlySet<string> {
  return () => resolveSkillSettings(loadedSettings).enabledNames;
}

export function buildSkillSettingsListsProvider(merged: {
  skills?: {
    enabled?: unknown;
    defaultDisabled?: unknown;
    disabled?: unknown;
  };
}): () => {
  enabled: ReadonlySet<string>;
  defaultDisabled: ReadonlySet<string>;
  hardDisabled: ReadonlySet<string>;
} {
  return () => ({
    enabled: normalizeSkillNames(merged.skills?.enabled),
    defaultDisabled: normalizeSkillNames(merged.skills?.defaultDisabled),
    hardDisabled: normalizeSkillNames(merged.skills?.disabled),
  });
}

/**
 * Thrown (instead of `process.exit(1)`) when a caller-supplied session id
 * already exists and `throwOnSessionIdConflict` is set. The interactive CLI
 * exits the process on a duplicate id, but that would kill a shared ACP child
 * and every session on its channel — embedded callers catch this and fail the
 * single request instead.
 *
 * 日本語
 * 呼び出し元指定のセッション ID がすでに存在し、`throwOnSessionIdConflict` が設定されている場合は、
 * `process.exit(1)` の代わりにこの例外を投げる。対話 CLI は ID が重複するとプロセスを終了するが、
 * 同じことをすると共有 ACP 子プロセスと同じチャンネル上の全セッションが終了してしまう。
 * 埋め込み側は例外を捕捉し、該当のリクエストだけを失敗として扱う。
 */
export class SessionIdConflictError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, message: string) {
    super(message);
    this.name = 'SessionIdConflictError';
    this.sessionId = sessionId;
  }
}

/**
 * `goals.modelProposed` reaches core as a closed enum. Anything else in the
 * settings file (a typo, an older value) falls back to the default rather
 * than smuggling an unknown mode through.
 *
 * 日本語
 * `goals.modelProposed` は値が限定された列挙型として core に渡す。
 * 設定ファイルに入力ミスや古い値などがあれば、未知のモードを渡さず既定値を使う。
 */
export function normalizeModelProposedGoals(
  value: unknown,
): ModelProposedGoalsMode | undefined {
  return value === 'alwaysAsk' || value === 'disabled' ? value : undefined;
}

/**
 * Resolves the output style for this session. `--output-style` wins over
 * `general.outputStyle`; an unset, empty, or `default` value means no style.
 * An unknown name is reported and the session falls back to the default
 * style rather than refusing to start, so a typo in settings.json never
 * locks the user out.
 *
 * Both inputs are typed `unknown` on purpose: `loadSettings` casts parsed
 * settings.json straight to `Settings` without validating value types, and a
 * repeated `--output-style` flag makes yargs hand over an array despite
 * `type: 'string'`. A non-string value warns and falls back to the default
 * style, on the same no-lockout principle as an unknown name.
 *
 * 日本語
 * このセッションの出力スタイルを解決する。`--output-style` が `general.outputStyle` より優先。
 * 未設定、空、または `default` の場合はスタイルなし。未知の名前は通知して既定のスタイルで続け、
 * settings.json の入力ミスでユーザーが起動できなくなるのを防ぐ。
 * 両方の入力を意図的に `unknown` とする。`loadSettings` は値の型を検証せずに
 * settings.json を `Settings` にキャストする。`--output-style` を複数回指定すると、
 * yargs は `type: 'string'` でも配列を返す。文字列でない値は警告して既定のスタイルに切り替える。
 * 未知の名前の場合と同様、起動できない状態を避けるため。
 */
export function resolveOutputStyle(
  argvStyle: unknown,
  settingsStyle: unknown,
  /** The selectable styles; built-ins only unless a catalog was loaded. （選択可能なスタイル。カタログを読み込んでいない場合は組み込みだけ。） */
  available: readonly OutputStyleDefinition[] = BUILT_IN_OUTPUT_STYLES,
): OutputStyleDefinition | undefined {
  // yargs collects a repeated string flag into an array; the last value wins,
  // as it does for every other repeated flag, and the user is told so.
  //
  // 日本語
  // yargs は繰り返した文字列フラグを配列にまとめる。ほかの繰り返し可能なフラグと同様に
  // 最後の値を使い、そのことをユーザーに知らせる。
  let flagValue = argvStyle;
  if (Array.isArray(argvStyle) && argvStyle.length > 0) {
    flagValue = argvStyle[argvStyle.length - 1];
    warnAboutOutputStyle(
      `--output-style was given ${argvStyle.length} times; using the last value.`,
    );
  }
  // An empty flag (`--output-style ""`) is treated as not given, so it falls
  // through to the setting; `default` is the explicit way to select no style.
  // "Empty" is judged on the same normalization the matcher uses below: ES
  // `trim()` strips whitespace but almost no `\p{Cf}`, so a value made purely
  // of zero-width/format characters would otherwise count as given and
  // silently discard the setting, while the visually identical `""` falls
  // through.
  //
  // 日本語
  // 空のフラグ（`--output-style ""`）は未指定とみなし、設定値を使う。
  // スタイルなしを明示する場合は `default` を使う。
  // 空とみなすかは、下の照合と同じ正規化で判定する。
  // JavaScript の `trim()` は空白を除くが `\p{Cf}` のほとんどを残すため、
  // ゼロ幅文字や書式文字だけの値をそのまま扱うと指定ありになり、
  // 見た目が同じ `""` は設定値に切り替わる一方、
  // 設定が通知なしに無視される。
  const flagName =
    typeof flagValue === 'string'
      ? sanitizeOutputStyleName(flagValue)
      : undefined;
  const flagGiven =
    flagValue !== undefined && flagValue !== null && flagName !== '';
  const raw = flagGiven ? flagValue : settingsStyle;
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const source = flagGiven ? '--output-style' : 'general.outputStyle';
  if (typeof raw !== 'string') {
    warnAboutOutputStyle(
      `Invalid output style value (from ${source}): expected a string, got ${Array.isArray(raw) ? 'an array' : typeof raw}; using the default style.`,
    );
    return undefined;
  }
  // The flag path already sanitized above to decide "given"; reuse it rather
  // than normalizing the same value twice.
  //
  // 日本語
  // フラグの値は、指定の有無を判断するために上で処理済み。
  // 同じ値を二度正規化せず、その結果を再利用する。
  const name =
    flagGiven && flagName !== undefined
      ? flagName
      : sanitizeOutputStyleName(raw);
  if (!name || name.toLowerCase() === 'default') {
    return undefined;
  }
  const style = findOutputStyle(available, name);
  if (style) {
    return style;
  }
  const known = available.map((s) => s.name).join(', ');
  warnAboutOutputStyle(
    `Unknown output style "${truncateForDisplay(name)}" (from ${source}); using the default style. Available styles: ${known}.`,
  );
  return undefined;
}

/** Longest unknown-style name echoed back verbatim in the warning. （未知のスタイル名を警告へそのまま出すときの最大長。） */
const OUTPUT_STYLE_NAME_ECHO_LIMIT = 64;

/**
 * A repo-committed `.qwen/settings.json` is untrusted input. Beyond the
 * terminal escapes `stripAnsiAndControl` removes, Unicode format characters
 * (bidi overrides, zero-width joiners/spaces, BOM) can reorder or hide text
 * in the echoed name, so they are dropped here as well.
 *
 * 日本語
 * リポジトリにコミットされた `.qwen/settings.json` は信頼できない入力。
 * `stripAnsiAndControl` が除く端末のエスケープに加え、Unicode の書式文字（双方向の上書き、
 * ゼロ幅の接合子や空白、BOM）も表示する名前を並べ替えたり隠したりできるため取り除く。
 */
function sanitizeOutputStyleName(raw: string): string {
  return stripAnsiAndControl(raw)
    .replace(/\p{Cf}/gu, '')
    .trim();
}

function truncateForDisplay(name: string): string {
  return name.length > OUTPUT_STYLE_NAME_ECHO_LIMIT
    ? `${name.slice(0, OUTPUT_STYLE_NAME_ECHO_LIMIT)}…`
    : name;
}

// `loadCliConfig` runs more than once in a process (sandbox host and child,
// ACP session re-runs); a misconfigured style should be reported once, not on
// every pass.
//
// 日本語
// `loadCliConfig` は 1 プロセスで複数回実行される。サンドボックスのホストと子、
// ACP セッションの再実行などが該当する。不正なスタイルは処理のたびに出さず、
// 1 回だけ通知する。
const outputStyleWarningsShown = new Set<string>();

/** Test hook: forget which output-style warnings were already printed. （テスト用のフック。出力済みの出力スタイル警告をリセットする。） */
export function resetOutputStyleWarningsForTesting(): void {
  outputStyleWarningsShown.clear();
}

function warnAboutOutputStyle(warning: string): void {
  if (outputStyleWarningsShown.has(warning)) {
    return;
  }
  outputStyleWarningsShown.add(warning);
  debugLogger.warn(warning);
  // eslint-disable-next-line no-console
  console.error(`WARNING: ${warning}`);
}

export async function loadCliConfig(
  settings: Settings,
  argv: CliArgs,
  cwd: string = process.cwd(),
  overrideExtensions?: string[],
  /**
   * Optional separated hooks for proper source attribution.
   * If provided, these override settings.hooks for hook loading.
   *
   * 日本語
   * フックを出所ごとに指定できる。
   * 指定した場合はフックの読み込みで settings.hooks より優先する。
   */
  hooksConfig?: {
    systemHooks?: Record<string, unknown>;
    userHooks?: Record<string, unknown>;
    projectHooks?: Record<string, unknown>;
    /** Display-only raw workspace block; never feeds execution. （表示専用の未加工のワークスペース設定。実行には使わない。） */
    projectHooksDisplayOnly?: Record<string, unknown>;
    /** What the project hooks approval covers, when there is anything to gate. （承認の判定対象がある場合に、プロジェクトフックの承認が対象とする範囲。） */
    projectHooksApproval?: ProjectHooksApproval;
  },
  /**
   * Live-read provider for the set of disabled skill names. Forwarded to
   * `ConfigParameters` so that `Config.getDisabledSkillNames()` reflects
   * effective skill availability even after `setValue` mutations within the
   * same process.
   *
   * Callers MUST close over the live `LoadedSettings` instance, NOT over
   * the `settings: Settings` snapshot passed as the first argument here —
   * `LoadedSettings.setValue` replaces `_merged`, so any closure over a
   * snapshot would only see cold data and the dialog/subcommand toggles
   * would not take effect on the model side. Use
   * `buildDisabledSkillNamesProvider(loadedSettings)` to construct it
   * correctly.
   *
   * 日本語
   * 無効なスキル名の集合を、呼び出しのたびに取得するプロバイダー。`ConfigParameters` に渡すことで、
   * 同じプロセス内で `setValue` による変更を行った後も、`Config.getDisabledSkillNames()` が
   * 実際に利用可能なスキルを反映する。
   * 呼び出し元は、最初の引数の `settings: Settings` のスナップショットではなく、
   * 使用中の `LoadedSettings` インスタンスを保持する。`LoadedSettings.setValue` は `_merged` を
   * 置き換えるので、スナップショットを持つと古いデータしか見えず、ダイアログやサブコマンドで
   * 切り替えてもモデル側に反映されない。`buildDisabledSkillNamesProvider(loadedSettings)` で構築する。
   */
  disabledSkillNamesProvider?: () => ReadonlySet<string>,
  /**
   * MCP servers injected by the embedding session (e.g. ACP / IDE clients).
   * Treated as a session-level source at the TOP of the precedence stack — above
   * settings and `.mcp.json`, below `--mcp-config` — and never approval-gated:
   * they are explicit, per-session, and not checked into the repo. Routing them
   * here (rather than merging into `settings.mcpServers`) keeps them from being
   * demoted below a project `.mcp.json` by `assembleMcpServers`. See issue #4615.
   *
   * 日本語
   * 埋め込み側のセッション（ACP や IDE クライアントなど）が追加する MCP サーバー。
   * 優先順位の最上位のセッション由来として扱う。設定と `.mcp.json` より上で、`--mcp-config` より下。
   * 明示的にセッションごとに指定し、リポジトリに登録されないため、承認の対象にはしない。
   * `settings.mcpServers` にマージせずここに渡すことで、`assembleMcpServers` が
   * プロジェクトの `.mcp.json` より優先順位を下げるのを防ぐ。issue #4615 を参照。
   */
  sessionMcpServers?: Record<string, MCPServerConfig>,
  /**
   * Lifecycle handle for the settings file watcher started in `llm.tsx`
   * before `Config.initialize()`. Passed through to `Config` so it can be
   * stopped during shutdown — only `stopWatching()` is exposed here to keep
   * core decoupled from the CLI-owned `SettingsWatcher` implementation.
   *
   * 日本語
   * `llm.tsx` が `Config.initialize()` より前に起動した設定ファイルの監視を制御するハンドル。
   * 終了時に監視を止められるよう `Config` に渡す。ここでは `stopWatching()` だけを公開し、
   * core が CLI の `SettingsWatcher` の実装に依存しないようにする。
   */
  settingsWatcher?: { stopWatching(): void },
  /**
   * When true, a duplicate caller-supplied session id throws
   * `SessionIdConflictError` instead of calling `process.exit(1)`. Embedded
   * callers (ACP/daemon) set this so one conflicting `newSession` degrades a
   * single request rather than terminating the shared child process.
   *
   * 日本語
   * true なら、呼び出し元指定のセッション ID が重複した場合に `process.exit(1)` を呼ばず、
   * `SessionIdConflictError` を投げる。ACP やデーモンなどの埋め込み側では、
   * 重複した `newSession` で共有の子プロセスを終了せず、そのリクエストだけを失敗させる。
   */
  throwOnSessionIdConflict = false,
  /**
   * Runtime-only host policy. This is deliberately not sourced from argv,
   * settings, or the environment: only an embedding host that owns the Config
   * construction may install the executor-boundary callback.
   *
   * 日本語
   * 実行時にだけ使うホストポリシー。argv、設定、環境変数からは取得しない。
   * 実行環境を扱うコールバックを登録できるのは、Config の生成を担う埋め込み側のホストだけ。
   */
  hostPolicy?: {
    modelConfiguration?: ContentGeneratorConfig & { authType: AuthType };
    modelPreferences?: ConfigParameters['modelPreferences'];
    workspaceModelPreferences?: boolean;
    toolInvocationGuard?: ToolInvocationGuard;
    workflowAncestorTrustProvider?: ConfigParameters['workflowAncestorTrustProvider'];
    shellExecutionSandbox?: ConfigParameters['shellExecutionSandbox'];
    /** Host-managed session whose exact private cwd is bound after bootstrap. （ホスト管理のセッション。非公開の作業ディレクトリを起動処理の後に確定する。） */
    provisionalWorkspace?: true;
    /** Daemon-owned remote-runtime session with no ambient executable inputs. （デーモンが所有するリモートランタイムのセッション。実行可能な入力を暗黙に取り込まない。） */
    agentHostReadOnly?: true;
    /**
     * A host-owned Config that must never start language servers, whatever the
     * user's setting or the environment says. `experimentalLsp: false` in argv
     * cannot express this: the flag parser defaults it to `false`, so the two
     * are indistinguishable there.
     *
     * 日本語
     * ホストが所有する Config のうち、ユーザー設定や環境変数にかかわらず言語サーバーを起動してはいけないもの。
     * フラグの解析で `false` が既定値になるため、argv の `experimentalLsp: false` では
     * 明示的に拒否した場合とフラグ未指定を区別できない。
     */
    lspDisabled?: true;
    sessionRestore?: {
      projectionSource: (
        sessionId: string,
      ) => Promise<SessionRestoreProjection | undefined>;
    };
    /** Engine a paired host selected; the Config persists or verifies it. （対応するホストが選んだエンジン。Config が永続化または検証する。） */
    executionEngine?: SessionExecutionEngine;
    /** Where a Managed session's tools execute; see `ConfigParameters`. （Managed セッションのツールの実行先。`ConfigParameters` を参照。） */
    managedRuntimeEnvironment?: ConfigParameters['managedRuntimeEnvironment'];
    /** How the host learns an unproven worker stop; see `ConfigParameters`. （ワーカーの停止を確認できない場合に、どうホストへ伝えるか。`ConfigParameters` を参照。） */
    onManagedEngineQuarantine?: ConfigParameters['onManagedEngineQuarantine'];
  },
  enabledSkillNamesProvider?: () => ReadonlySet<string>,
  /**
   * Live-read provider for the project hooks block the approval gate covers.
   * The YOLO-exit transition re-gates against what the settings hold NOW, not
   * the startup snapshot: a `/hooks` reload while YOLO-exempt can replace the
   * block without re-gating. Like `disabledSkillNamesProvider`, callers MUST
   * close over the live `LoadedSettings` instance, not the merged snapshot.
   * Callers without one never reload settings mid-session, so the startup
   * approval stays accurate for them.
   *
   * 日本語
   * 承認対象となるプロジェクトフックのブロックを、その時点の設定から取得するプロバイダー。
   * YOLO 解除時は起動時のスナップショットではなく最新の設定に基づき、承認し直す。
   * YOLO による承認免除中の `/hooks` 再読み込みで、承認せずにブロックを置き換えられるため。
   * `disabledSkillNamesProvider` と同様、呼び出し元はマージ済みのスナップショットではなく、
   * 使用中の `LoadedSettings` インスタンスを保持する。持たない呼び出し元はセッション中に
   * 設定を再読み込みしないので、起動時の承認判定が引き続き有効。
   */
  projectHooksApprovalProvider?: () => ProjectHooksApproval | undefined,
): Promise<Config> {
  const modelConfiguration = hostPolicy?.modelConfiguration;
  if (modelConfiguration) {
    settings = {
      ...settings,
      modelProviders: {},
      providerProtocol: {},
      fastModel: undefined,
      compactionModel: undefined,
      advisorModel: undefined,
      visionModel: undefined,
      imageModel: undefined,
      modelFallbacks: undefined,
    };
  }
  assertKnownOmniSettingKeys(settings);
  const agentHostReadOnly = hostPolicy?.agentHostReadOnly === true;
  const sshWorkspace = agentHostReadOnly ? undefined : readSshWorkspace(cwd);
  const provisionalWorkspace = hostPolicy?.provisionalWorkspace === true;
  const debugMode = isDebugMode(argv);
  if (debugMode && process.env['QWEN_DEBUG_LOG_FILE'] === undefined) {
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
  }
  const bareMode = isBareMode(argv.bare);
  const modelPreferences =
    !bareMode && !sshWorkspace && !modelConfiguration
      ? hostPolicy?.modelPreferences
      : undefined;
  const executionSandboxSettings = agentHostReadOnly
    ? undefined
    : validateExecutionSandboxSelection(settings, argv);
  const sandboxEnabled = Boolean(
    executionSandboxSettings || hostPolicy?.shellExecutionSandbox,
  );
  if (executionSandboxSettings && hostPolicy?.shellExecutionSandbox) {
    throw new Error(
      'Choose operator settings or a programmatic execution sandbox policy, not both.',
    );
  }
  // Resolve LSP enablement once, here, because the execution-sandbox guard
  // below has to see the same answer the session gets: the flag, the
  // user/system-scope setting and the env pair all start the same subsystem,
  // and a sandboxed tool runner must refuse every entrance, not just the one
  // it happens to read. The host-mode terms below are the modes that refuse
  // LSP wholesale — read-only agent host, SSH workspace, provisional
  // workspace, bare and safe mode — so the guard asks the question the session
  // will actually answer rather than one it would decline anyway.
  //
  // 日本語
  // LSP の有効化はここで一度だけ判断する。下の実行サンドボックスのチェックと
  // セッションの判断を一致させる必要がある。フラグ、ユーザーとシステムの設定、
  // 環境変数の組は、いずれも同じサブシステムを起動する。
  // ツールをサンドボックスで実行する場合は、一部の経路だけでなくすべてを拒否する。
  // 下に挙げるホストのモードは LSP を一律に拒否する。読み取り専用のエージェントホスト、
  // SSH ワークスペース、仮ワークスペース、ベアモード、安全モードが該当する。
  // これらを考慮し、セッションがそもそも拒否する設定を調べるのではなく、
  // 実際のセッションが使う条件で、サンドボックスのチェックを行う。
  const safeMode =
    agentHostReadOnly ||
    (argv.safeMode !== undefined ? argv.safeMode : isSafeModeEnv());
  const lspEnabled =
    !hostPolicy?.lspDisabled &&
    !agentHostReadOnly &&
    !sshWorkspace &&
    !provisionalWorkspace &&
    !bareMode &&
    !safeMode &&
    isLspOptedIn(argv.experimentalLsp, settings);
  if (
    sandboxEnabled &&
    (argv.promptInteractive !== undefined ||
      argv.inputFormat === 'stream-json' ||
      argv.acp ||
      argv.experimentalAcp ||
      argv.worktree !== undefined ||
      lspEnabled ||
      argv.mcpConfig ||
      argv.extensions?.length ||
      argv.includeDirectories?.length ||
      overrideExtensions?.length ||
      Object.keys(sessionMcpServers ?? {}).length ||
      provisionalWorkspace)
  ) {
    const lspEntrance =
      lspEnabled && argv.experimentalLsp !== true
        ? 'LSP enabled through tools.lspEnabled or QWEN_CODE_ENABLE_LSP'
        : 'LSP';
    throw new Error(
      `tools.executionSandbox does not yet support ${lspEntrance}, ACP, worktree management, MCP, extensions or provisional workspaces.`,
    );
  }
  // Surface `--insecure` as an env var so it reaches the undici dispatcher
  // layer (which controls TLS verification) without threading a flag through
  // every content generator and the preconnect path. Resolution there ORs this
  // with QWEN_TLS_INSECURE / NODE_TLS_REJECT_UNAUTHORIZED=0.
  //
  // 日本語
  // `--insecure` を環境変数にして、TLS 検証を担当する undici のディスパッチャーまで届ける。
  // これで全コンテンツ生成器と事前接続の経路に
  // フラグを個別に渡さずに済む。ディスパッチャーではこの値を
  // QWEN_TLS_INSECURE や NODE_TLS_REJECT_UNAUTHORIZED=0 と OR で評価する。
  if (argv.insecure) {
    process.env['QWEN_TLS_INSECURE'] = '1';
  }
  // When opting out of TLS verification, also set NODE_TLS_REJECT_UNAUTHORIZED
  // process-wide. The custom undici dispatcher handles the Node path, but this
  // makes the opt-out effective on runtimes/paths it does not cover (the Bun
  // runtime, and the proxy-creation fallback that uses the built-in fetch), and
  // surfaces a single explicit warning. Skipped when the user already set it,
  // since Node emits its own warning in that case.
  //
  // 日本語
  // TLS 検証を無効にするなら、プロセス全体にも NODE_TLS_REJECT_UNAUTHORIZED を設定する。
  // カスタムの undici ディスパッチャーは Node.js の経路を処理する。
  // この環境変数で、ディスパッチャーが扱わない Bun ランタイムや、
  // プロキシを作れず組み込みの fetch に切り替える経路にも無効化が適用される。
  // 明示的な警告を 1 件表示する。ユーザーがすでに値を設定していれば、
  // Node.js 自身が警告を出すので、この設定は省く。
  if (
    isTlsVerificationDisabled() &&
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] !== '0'
  ) {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    // The setting is process-wide, so the blast radius is every outbound HTTPS
    // connection (model API, OAuth, MCP servers, and child processes that
    // inherit the env), not just model calls. Log to the debug file too, so the
    // state is discoverable after the terminal scrollback is gone.
    //
    // 日本語
    // この設定はプロセス全体に効く。モデル API への呼び出しに限らず、
    // OAuth や MCP サーバーへの通信、環境変数を継承する子プロセスが行う通信など、
    // すべての外向き HTTPS 接続に影響する。端末の履歴が消えても
    // 状態を確認できるよう、デバッグファイルにも書く。
    const tlsWarning =
      'TLS certificate verification is disabled (--insecure / QWEN_TLS_INSECURE). All HTTPS connections in this process (API calls, OAuth, MCP servers, child processes) are vulnerable to man-in-the-middle attacks.';
    debugLogger.warn(tlsWarning);
    // eslint-disable-next-line no-console
    console.error(`WARNING: ${tlsWarning}`);
  }

  // Set runtime output directory from settings (env var QWEN_RUNTIME_DIR
  // is auto-detected inside getRuntimeBaseDir() at each call site).
  // Pass cwd so that relative paths like ".qwen" resolve per-project.
  //
  // 日本語
  // 設定からランタイムの出力ディレクトリを指定する。QWEN_RUNTIME_DIR の
  // 環境変数は、各呼び出し時に getRuntimeBaseDir() が検出する。
  // ".qwen" のような相対パスをプロジェクト単位で解決するため cwd を渡す。
  if (!Storage.hasRuntimeBaseDirContext()) {
    Storage.setRuntimeBaseDir(settings.advanced?.runtimeOutputDir, cwd);
  }
  const requestedShellExecutionSandbox =
    hostPolicy?.shellExecutionSandbox ??
    (executionSandboxSettings
      ? createExecutionSandboxPolicy(executionSandboxSettings, cwd)
      : undefined);
  const shellExecutionSandbox = requestedShellExecutionSandbox;

  const ideMode = !sandboxEnabled && (settings.ide?.enabled ?? false);

  const isAcpMode = argv.acp || argv.experimentalAcp;
  const folderTrust = settings.security?.folderTrust?.enabled ?? false;
  const trustedFolder =
    isWorkspaceTrusted(settings, undefined, isAcpMode ? cwd : undefined)
      .isTrusted === true;

  // Custom style files are prompts: a project's are read only from a trusted
  // workspace, and none at all in --bare / --safe-mode, which keep built-ins.
  //
  // 日本語
  // カスタムスタイルのファイルはプロンプトなので、プロジェクトのものは信頼済みの
  // ワークスペースからだけ読み取る。--bare と --safe-mode では読み取らず、組み込みを使う。
  const outputStyleCatalog =
    bareMode || safeMode
      ? BUILT_IN_OUTPUT_STYLES
      : await loadOutputStyleCatalog({
          projectRoot: trustedFolder ? cwd : undefined,
        });

  // Set the context filename in the server's memoryTool module BEFORE loading memory
  // TODO(b/343434939): This is a bit of a hack. The contextFileName should ideally be passed
  // directly to the Config constructor in core, and have core handle setMemoryFilename.
  // However, loadHierarchicalMemory is called *before* createServerConfig.
  //
  // 日本語
  // メモリを読み込む前に、サーバーの memoryTool モジュールでコンテキストファイル名を設定する。
  // TODO(b/343434939): 暫定対応。本来は contextFileName を core の Config コンストラクターへ直接渡し、
  // core で setMemoryFilename を処理するのが望ましい。
  // ただし loadHierarchicalMemory は createServerConfig より前に呼ばれる。
  if (settings.context?.fileName) {
    setServerMemoryFilename(settings.context.fileName);
  } else {
    // Reset to default context filenames if not provided in settings.
    //
    // 日本語
    // 設定に指定がなければ既定のコンテキストファイル名に戻す。
    setServerMemoryFilename(getAllMemoryFilenames());
  }

  // Automatically load output-language.md if it exists
  //
  // 日本語
  // output-language.md があれば自動で読み込む。
  const projectStorage = new Storage(cwd);
  const projectOutputLanguagePath = path.join(
    projectStorage.getQwenDir(),
    'output-language.md',
  );
  const globalOutputLanguagePath = path.join(
    Storage.getGlobalQwenDir(),
    'output-language.md',
  );

  let outputLanguageFilePath: string | undefined;
  if (!bareMode && !safeMode) {
    if (!provisionalWorkspace && fs.existsSync(projectOutputLanguagePath)) {
      outputLanguageFilePath = projectOutputLanguagePath;
    } else if (fs.existsSync(globalOutputLanguagePath)) {
      outputLanguageFilePath = globalOutputLanguagePath;
    }
  }

  const fileService = provisionalWorkspace
    ? undefined
    : new FileDiscoveryService(
        cwd,
        settings.context?.fileFiltering?.customIgnoreFiles,
      );

  const includeDirectories =
    provisionalWorkspace || agentHostReadOnly
      ? []
      : (bareMode || safeMode
          ? []
          : (settings.context?.includeDirectories ?? [])
        )
          .map(resolvePath)
          .concat((argv.includeDirectories || []).map(resolvePath));

  // LSP configuration: `lspEnabled` above already carries the
  // `--experimental-lsp` flag, the tools.lspEnabled setting,
  // QWEN_CODE_ENABLE_LSP and the host modes that refuse it.
  //
  // 日本語
  // LSP の設定。上の `lspEnabled` に `--experimental-lsp` フラグと
  // tools.lspEnabled の設定、
  // QWEN_CODE_ENABLE_LSP、および LSP を拒否するホストモードを反映済み。
  let lspClient: LspClient | undefined;
  const question = argv.promptInteractive || argv.prompt || '';
  const inputFormat: InputFormat =
    (argv.inputFormat as InputFormat | undefined) ?? InputFormat.TEXT;
  const argvOutputFormat = normalizeOutputFormat(
    argv.outputFormat as string | OutputFormat | undefined,
  );
  const settingsOutputFormat = normalizeOutputFormat(settings.output?.format);
  const outputFormat =
    argvOutputFormat ?? settingsOutputFormat ?? OutputFormat.TEXT;
  const outputSettingsFormat: OutputFormat =
    outputFormat === OutputFormat.STREAM_JSON
      ? settingsOutputFormat &&
        settingsOutputFormat !== OutputFormat.STREAM_JSON
        ? settingsOutputFormat
        : OutputFormat.TEXT
      : (outputFormat as OutputFormat);
  const includePartialMessages = Boolean(argv.includePartialMessages);

  // Determine approval mode with backward compatibility
  //
  // 日本語
  // 旧形式との互換性を保って承認モードを決める。
  let approvalMode: ApprovalMode;
  // Whether a privileged mode was actually asked for (flag or setting). The
  // AUTO fall-through below is a built-in default, not a request, so an
  // untrusted folder must not claim it overrode something the caller never set.
  //
  // 日本語
  // 高い権限のモードを実際に要求したか確認する。フラグと設定の両方を見る。
  // 下で使う AUTO は組み込みの既定値で、明示的な要求ではない。
  // 信頼していないフォルダーで、呼び出し元が指定していない値を上書きしたと報告しないため。
  let approvalModeRequested = false;
  if (argv.approvalMode) {
    approvalMode = parseApprovalModeValue(argv.approvalMode);
    approvalModeRequested = true;
  } else if (argv.yolo) {
    approvalMode = ApprovalMode.YOLO;
    approvalModeRequested = true;
  } else if (!bareMode && !safeMode && settings.tools?.approvalMode) {
    approvalMode = parseApprovalModeValue(settings.tools.approvalMode);
    approvalModeRequested = true;
  } else if (bareMode || safeMode) {
    // Restricted modes strip permissions/allowlists and are meant to be
    // maximally restrictive, so they keep manual approval rather than the
    // AUTO default that normal sessions now get.
    //
    // 日本語
    // 制限付きのモードは権限や許可リストを取り除き、可能な限り制限する。
    // そのため、通常のセッションの既定である AUTO は使わず、
    // 手動承認を維持する。
    approvalMode = ApprovalMode.DEFAULT;
  } else {
    approvalMode = ApprovalMode.AUTO;
  }

  // Force approval mode to default if the folder is not trusted.
  //
  // 日本語
  // フォルダーが信頼されていなければ、承認モードを既定値に固定する。
  if (
    !trustedFolder &&
    approvalMode !== ApprovalMode.DEFAULT &&
    approvalMode !== ApprovalMode.PLAN
  ) {
    if (approvalModeRequested) {
      writeStderrLine(
        `Approval mode overridden to "default" because the current folder is not trusted.`,
      );
    }
    approvalMode = ApprovalMode.DEFAULT;
  }

  let telemetrySettings;
  try {
    telemetrySettings = await resolveTelemetrySettings({
      argv,
      env: process.env as unknown as Record<string, string | undefined>,
      settings: settings.telemetry,
    });
  } catch (err) {
    if (err instanceof FatalConfigError) {
      throw new FatalConfigError(
        `Invalid telemetry configuration: ${err.message}.`,
      );
    }
    throw err;
  }

  const interactive = isInteractiveInvocation(argv);
  // ── Unified permissions construction ─────────────────────────────────────
  // All permission sources are merged here, before constructing Config.
  // The resulting three arrays are the single source of truth that Config /
  // PermissionManager will use.
  //
  // Sources (in order of precedence within each list):
  //   1. settings.permissions.{allow,ask,deny}  (persistent, merged by LoadedSettings)
  //   2. argv.coreTools   → allow  (allowlist mode: only these tools are available)
  //   3. argv.allowedTools → allow  (auto-approve these tools/commands)
  //   4. argv.excludeTools → deny   (block these tools completely)
  //   5. Non-interactive mode exclusions → deny (unless explicitly allowed above)
  //
  // 日本語
  // ── 権限の統合 ─────────────────────────────────────
  // Config を構築する前に、ここですべての出所の権限を統合する。
  // Config と PermissionManager は、
  // 結果の 3 つの配列を権限の判断に使う。
  //
  // 各リスト内での出所と優先順位
  // 1. settings.permissions.{allow,ask,deny}（永続設定。LoadedSettings がマージする）
  // 2. argv.coreTools → allow（許可リストにあるツールだけを使えるモード）
  // 3. argv.allowedTools → allow（これらのツールやコマンドを自動承認）
  // 4. argv.excludeTools → deny（これらのツールを完全に拒否）
  // 5. 非対話モードの除外 → deny（上で明示的に許可されたものを除く）

  // Start from settings-level rules.
  // Read from both new `permissions` and legacy `tools` paths for compatibility.
  // Note: settings.tools.core / argv.coreTools are intentionally NOT merged into
  // mergedAllow — they have whitelist semantics (only listed tools are registered),
  // not auto-approve semantics. They are passed via the `coreTools` Config param
  // and handled by PermissionManager.coreToolsAllowList.
  //
  // 日本語
  // まず設定ファイルのルールを取り込む。
  // 互換性のため、新しい `permissions` と従来の `tools` の両方から読む。
  // settings.tools.core と argv.coreTools は、意図的に
  // mergedAllow にマージしない。指定されたツールだけを登録するための許可リストで、
  // 自動承認ではない。Config の `coreTools` 引数を通じて
  // PermissionManager.coreToolsAllowList で処理する。
  if (safeMode && argv.coreTools && argv.coreTools.length > 0) {
    writeStderrLine(
      '⚠ Safe mode: --core-tools flag is ignored (settings-sourced core tools are also disabled).\n',
    );
  }
  const resolvedCoreTools: string[] = [
    ...(bareMode || safeMode ? [] : (argv.coreTools ?? [])),
    ...(bareMode || safeMode ? [] : (settings.tools?.core ?? [])),
  ];
  const mergedAllow: string[] = [
    ...(bareMode || safeMode ? [] : (settings.permissions?.allow ?? [])),
    ...(bareMode || safeMode ? [] : (settings.tools?.allowed ?? [])),
  ];
  const mergedAsk: string[] = [
    ...(bareMode || safeMode ? [] : (settings.permissions?.ask ?? [])),
  ];
  const mergedDeny: string[] = [
    ...(bareMode || safeMode ? [] : (settings.permissions?.deny ?? [])),
    ...(bareMode || safeMode ? [] : (settings.tools?.exclude ?? [])),
  ];

  // argv.allowedTools adds allow rules (auto-approve).
  //
  // 日本語
  // argv.allowedTools は allow（自動承認）のルールを追加する。
  for (const t of argv.allowedTools ?? []) {
    if (t && !mergedAllow.includes(t)) mergedAllow.push(t);
  }

  // argv.excludeTools adds deny rules.
  //
  // 日本語
  // argv.excludeTools は deny のルールを追加する。
  for (const t of argv.excludeTools ?? []) {
    if (t && !mergedDeny.includes(t)) mergedDeny.push(t);
  }

  // Merge the slash-command denylist from settings + CLI flag + env var.
  // Settings merge (UNION across scopes) is already handled upstream; we
  // only de-duplicate while preserving case for diagnostic purposes.
  //
  // 日本語
  // 設定、CLI フラグ、環境変数にあるスラッシュコマンドの拒否リストを統合する。
  // 各スコープの設定を合わせる処理は上流で済んでいる。
  // ここでは診断に使う大文字と小文字の表記を保ち、重複排除だけを行う。
  const disabledSlashCommands: string[] = [];
  const seenDisabled = new Set<string>();
  const addDisabled = (value: string | undefined) => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!seenDisabled.has(key)) {
      seenDisabled.add(key);
      disabledSlashCommands.push(trimmed);
    }
  };
  if (!bareMode && !safeMode) {
    for (const name of settings.slashCommands?.disabled ?? [])
      addDisabled(name);
  }
  for (const name of argv.disabledSlashCommands ?? []) addDisabled(name);
  for (const name of (process.env['QWEN_DISABLED_SLASH_COMMANDS'] ?? '').split(
    ',',
  )) {
    addDisabled(name);
  }

  // Resolve the per-workspace tool denylist. De-duplicate while preserving
  // original casing; shared helper since the MCP restart refresh path
  // must agree byte-for-byte with this.
  //
  // 日本語
  // ワークスペースごとのツール拒否リストを解決する。
  // 元の大文字と小文字の表記を保って重複を除く。
  // MCP を再起動して更新する経路でもバイト単位で一致するよう、同じヘルパーを使う。
  const disabledTools =
    bareMode || safeMode
      ? []
      : normalizeDisabledToolList(settings.tools?.disabled);
  const visibleTools =
    bareMode || safeMode
      ? []
      : normalizeDisabledToolList(settings.tools?.visible);
  // `tools.eager` restricts which schemas ride in the initial model request
  // (#9827). Unlisted tools stay registered and reachable via tool_search —
  // it is a schema-size knob, not an availability knob (#10075).
  //
  // An explicitly empty array must survive as an empty array, not collapse
  // into "unset": `[]` is an active allowlist naming nothing (defer
  // everything). `tools.core` differs: its empty list is treated as unset.
  // `normalizeDisabledToolList` maps undefined to `[]`,
  // so the Array.isArray guard has to come first — without it, absent and
  // explicitly-empty would reach core as the same value, which is exactly
  // the SDK divergence #10138 reports for coreTools.
  //
  // 日本語
  // `tools.eager` はモデルへの最初のリクエストに含めるスキーマを絞る（#9827）。
  // 一覧にないツールも登録され、tool_search から利用できる。
  // 制限するのはスキーマの大きさで、ツールの利用可否ではない（#10075）。
  //
  // 明示的に空の配列は、未設定として扱わず空のまま保持する。
  // `[]` は何も指定しない有効な許可リストで、すべて後回しにする。
  // `tools.core` は異なり、空のリストを未設定として扱う。
  // `normalizeDisabledToolList` は undefined を `[]` に変換する。
  // そのため Array.isArray で先に確認する。これがなければ未指定と明示的な空配列が
  // 同じ値で core に渡る。#10138 で指摘された SDK の coreTools の挙動差と
  // 同じ問題が起きる。
  const eagerTools =
    bareMode || safeMode || !Array.isArray(settings.tools?.eager)
      ? undefined
      : normalizeDisabledToolList(settings.tools.eager);
  if (eagerTools !== undefined) {
    // `normalizeDisabledToolList` strips empty/whitespace-only and
    // non-string entries before `PermissionManager.initialize()` ever sees
    // the list, so the dropped-entries warning there can never fire for
    // that class on the real CLI path — and a degenerate list like
    // `tools.eager: [""]` would collapse to the active defer-everything
    // allowlist `[]` in silence. Warn here so the collapse always leaves a
    // signal (#10075).
    //
    // 日本語
    // `normalizeDisabledToolList` は空文字列、空白だけの文字列、文字列以外を、
    // `PermissionManager.initialize()` がリストを見るより前に取り除く。
    // したがって、CLI の実際の経路では、これらを除外したことを示す警告が
    // PermissionManager からは出ない。`tools.eager: [""]` のようなリストは、
    // すべてを後回しにする有効な許可リスト `[]` になっても、
    // 何も通知されない。ここで警告することで、
    // 項目がなくなったことを常に知らせる（#10075）。
    const droppedEagerEntries = (settings.tools?.eager ?? []).filter(
      (entry) => typeof entry !== 'string' || entry.trim() === '',
    );
    if (droppedEagerEntries.length > 0) {
      // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where this reshaping would otherwise be invisible
      console.warn(
        `tools.eager: ignoring ${droppedEagerEntries.length} unusable entr${
          droppedEagerEntries.length === 1 ? 'y' : 'ies'
        } (${droppedEagerEntries
          .map((entry) => JSON.stringify(entry))
          .join(', ')}). ` +
          `The allowlist stays active with ${eagerTools.length} entr${
            eagerTools.length === 1 ? 'y' : 'ies'
          }, so every other non-exempt tool is deferred to tool_search.`,
      );
    }
  }

  // Helper: check if a tool is explicitly covered by an allow rule OR by the
  // coreTools whitelist. Uses alias matching for coreTools (via isToolEnabled)
  // to preserve the original behaviour where "ShellTool", "Shell", and
  // "run_shell_command" are all accepted as the same tool.
  //
  // 日本語
  // ツールが allow ルールまたは coreTools 許可リストで明示的に許可されるかを確認する。
  // coreTools は isToolEnabled で別名も照合する。
  // 従来どおり "ShellTool"、"Shell"、
  // "run_shell_command" を同じツールとして受け付けられるようにする。
  const isExplicitlyAllowed = (toolName: ToolName): boolean => {
    // 1. Check permissions.allow / allowedTools rules.
    //
    // 日本語
    // 1. permissions.allow と allowedTools のルールを確認する。
    if (mergedAllow.some((rule) => isToolEnabled(toolName, [rule], []))) {
      return true;
    }
    // 2. Check coreTools whitelist (with alias matching).
    // If coreTools is non-empty and explicitly includes this tool, it is
    // considered allowed for non-interactive mode exclusion purposes.
    //
    // 日本語
    // 2. coreTools の許可リストを別名も含めて確認する。
    // coreTools が空でなく、このツールが明示的に含まれていれば、
    // 非対話モードの除外を判断する際には許可済みとして扱う。
    if (resolvedCoreTools.length > 0) {
      return isToolEnabled(toolName, resolvedCoreTools, []);
    }
    return false;
  };

  // In non-interactive mode, tools that require a user prompt are denied unless
  // the caller has explicitly allowed them. Stream-JSON input is excluded from
  // this logic because approval can be sent programmatically via JSON messages.
  //
  // 日本語
  // 非対話モードでは、ユーザーに確認を求めるツールは呼び出し元が明示的に許可しない限り拒否する。
  // stream-json 入力はこの判定の対象外。
  // JSON メッセージを通じてプログラムで承認を送れるため。
  if (
    !bareMode &&
    !interactive &&
    !isAcpMode &&
    inputFormat !== InputFormat.STREAM_JSON
  ) {
    const denyUnlessAllowed = (toolName: ToolName): void => {
      if (!isExplicitlyAllowed(toolName)) {
        const name = toolName as string;
        if (!mergedDeny.includes(name)) mergedDeny.push(name);
      }
    };

    switch (approvalMode) {
      case ApprovalMode.PLAN:
      case ApprovalMode.DEFAULT:
        // Deny all write/execute tools unless explicitly allowed.
        //
        // 日本語
        // 明示的に許可されていない書き込みや実行のツールをすべて拒否する。
        denyUnlessAllowed(ToolNames.SHELL as ToolName);
        denyUnlessAllowed(ToolNames.MONITOR as ToolName);
        denyUnlessAllowed(ToolNames.EDIT as ToolName);
        denyUnlessAllowed(ToolNames.WRITE_FILE as ToolName);
        break;
      case ApprovalMode.AUTO:
        // AUTO uses an LLM classifier to gate Shell/Monitor/Edit/WriteFile at
        // call time; but non-interactive mode has no UI for the classifier's
        // fallback path, so apply the same denylist as DEFAULT to keep parity
        // with the interactive AUTO safety guarantees (no zero-denial drift
        // toward YOLO behavior).
        //
        // 日本語
        // AUTO は Shell、Monitor、Edit、WriteFile を呼び出した時点で LLM の分類器に判定させる。
        // 非対話モードには分類器が判断できない場合の UI がないため、
        // DEFAULT と同じ拒否リストを適用し、対話モードの AUTO と同等の安全性を保つ。
        // 拒否がなくなり、
        // YOLO と同じ動作に近づくことを防ぐ。
        denyUnlessAllowed(ToolNames.SHELL as ToolName);
        denyUnlessAllowed(ToolNames.MONITOR as ToolName);
        denyUnlessAllowed(ToolNames.EDIT as ToolName);
        denyUnlessAllowed(ToolNames.WRITE_FILE as ToolName);
        break;
      case ApprovalMode.AUTO_EDIT:
        // Shell-like execute tools still require a prompt in auto-edit mode.
        //
        // 日本語
        // 自動編集モードでも、Shell のような実行ツールには確認が必要。
        denyUnlessAllowed(ToolNames.SHELL as ToolName);
        denyUnlessAllowed(ToolNames.MONITOR as ToolName);
        break;
      case ApprovalMode.YOLO:
        // No extra denials for YOLO mode.
        //
        // 日本語
        // YOLO モードでは拒否を追加しない。
        break;
      default:
        break;
    }
  }

  let allowedMcpServers: Set<string> | undefined;
  let excludedMcpServers: Set<string> | undefined;
  if (argv.allowedMcpServerNames) {
    allowedMcpServers = new Set(argv.allowedMcpServerNames.filter(Boolean));
    excludedMcpServers = undefined;
  } else if (!bareMode && !safeMode) {
    // Settings-sourced allow/exclude lists are LOCAL/ambient state, same
    // category as settings.mcpServers itself — safe mode already drops the
    // latter (getMcpServers()) but this branch used to read the former
    // unconditionally (only bareMode was guarded), so a settings.json
    // mcp.allowed narrower than the caller's own top-tier servers would
    // silently filter them back out via getMcpServers()'s allowedMcpServers
    // filter (added in this same PR, #7827, for the `--allowed-mcp-server-
    // names` case) — defeating the very guarantee this PR exists to provide.
    // The argv.allowedMcpServerNames branch above is unaffected: that's an
    // explicit per-invocation argument, not local state, so it still applies
    // under safe mode same as topTierMcpServers itself.
    //
    // 日本語
    // 設定由来の許可と除外のリストは、settings.mcpServers と同じローカルの暗黙設定。
    // 安全モードは getMcpServers() で settings.mcpServers をすでに除くが、
    // この分岐は以前、リストの方を無条件で読んでいた。
    // bareMode しか判定していなかったため、settings.json の
    // mcp.allowed が呼び出し元の最優先サーバーより狭い場合、
    // getMcpServers() の allowedMcpServers フィルターによって通知なしに除外された。
    // フィルターは、この PR（#7827）で `--allowed-mcp-server-
    // names` 用に追加したもの。この動作では、本来この PR が提供する保証が機能しない。
    // 上の argv.allowedMcpServerNames の分岐には影響しない。
    // 呼び出しごとに明示する引数であり、ローカルの暗黙設定ではないため、
    // topTierMcpServers 自体と同様に安全モードでも適用する。
    allowedMcpServers = settings.mcp?.allowed
      ? new Set(settings.mcp.allowed.filter(Boolean))
      : undefined;
    excludedMcpServers = settings.mcp?.excluded
      ? new Set(settings.mcp.excluded.filter(Boolean))
      : undefined;
  }
  // `--disable-mcp-server` is an explicit per-invocation argument, not local
  // state, so it unions into the exclude set in its OWN block after the
  // if/else-if chain above. Folding it into the `else if (!bareMode &&
  // !safeMode)` branch would silently drop it twice over: under `--safe-mode`
  // that branch does not run at all, and next to `--allowed-mcp-server-names`
  // the first branch wins and leaves the set undefined. Precedence is
  // allow-then-deny — a server named by both flags ends up disabled.
  // Boot-time only: the settings-watcher and ACP reload paths rebuild the
  // exclude set from settings alone, so a later settings.json edit drops these
  // entries. Durable fix tracked in #14009.
  //
  // 日本語
  // `--disable-mcp-server` はローカルの状態ではなく、呼び出しごとに明示する引数。
  // そのため、上の if/else-if の後に、独自のブロックで除外集合に追加する。
  // !safeMode)` に入れると、2 通りで通知なしに無視される。`--safe-mode` では
  // その分岐に入らず、`--allowed-mcp-server-names` と併用すると
  // 最初の分岐が優先され、除外集合が未設定のままになる。
  // 許可の後に拒否を適用するため、両方のフラグで指定されたサーバーは無効になる。
  // この指定が効くのは起動時だけ。設定ファイルの監視と ACP の再読み込みは
  // 設定ファイルだけから除外集合を作るため、後から settings.json を編集すると
  // これらの項目は失われる。恒久対応は #14009 で追跡中。
  if (argv.disableMcpServer) {
    excludedMcpServers = new Set([
      ...(excludedMcpServers ?? []),
      ...argv.disableMcpServer.filter(Boolean),
    ]);
  }

  const selectedAuthType =
    (argv.authType as AuthType | undefined) ||
    (bareMode ? undefined : settings.security?.auth?.selectedType) ||
    /* getAuthTypeFromEnv means no authType was explicitly provided, we infer the authType from env vars （getAuthTypeFromEnv を使うのは authType が明示されていない場合。環境変数から推定する。） */
    getAuthTypeFromEnv();

  // Validate provider protocols and per-model `wireApi` fields up front. The
  // registry resolver throws a bare Error, and every startup shape passes
  // through here, even without a selected model/auth type — classify it as a
  // FatalConfigError so the user gets the message and the "please fix the
  // configuration file(s)" hint instead of a stack trace before the TUI
  // starts.
  //
  // 日本語
  // プロバイダーのプロトコルと、モデルごとの `wireApi` を事前に検証する。
  // レジストリの解決処理は通常の Error を投げる。選択したモデルや認証種別が
  // ない場合も含め、すべての起動がここを通るため、
  // FatalConfigError として扱い、TUI の起動前にスタックトレースではなく
  // エラー本文と設定ファイルの修正を促す案内を
  // ユーザーに出す。
  try {
    validateModelProvidersConfig(
      settings.modelProviders,
      settings.providerProtocol,
    );
  } catch (err) {
    throw new FatalConfigError(
      err instanceof Error ? err.message : String(err),
    );
  }

  // Unified resolution of generation config with source attribution. Note the
  // up-front provider validation above is what classifies invalid configuration;
  // this call's own settings reads must not re-wrap a resolver
  // defect as a user config error, so it stays unwrapped.
  //
  // 日本語
  // 生成設定を統一的に解決し、各値の出所を記録する。
  // 不正な設定をユーザーの設定エラーとして扱うのは上の事前検証だけ。
  // この呼び出しで設定を読む際は、解決処理の不具合を設定エラーに
  // すり替えないよう例外をラップしない。
  const resolvedCliConfig: ReturnType<typeof resolveCliGenerationConfig> =
    modelConfiguration
      ? {
          authType: modelConfiguration.authType,
          model: modelConfiguration.model,
          apiKey: modelConfiguration.apiKey ?? '',
          baseUrl: modelConfiguration.baseUrl ?? '',
          generationConfig: {
            ...resolveCliGenerationConfig({
              argv: {
                model: modelConfiguration.model,
                openaiApiKey: modelConfiguration.apiKey ?? '',
                openaiBaseUrl: modelConfiguration.baseUrl ?? '',
                openaiLogging: argv.openaiLogging,
                openaiLoggingDir: argv.openaiLoggingDir,
              },
              settings: {
                model: {
                  enableOpenAILogging: settings.model?.enableOpenAILogging,
                  openAILoggingDir: settings.model?.openAILoggingDir,
                  reasoningEffort: settings.model?.reasoningEffort,
                },
              },
              selectedAuthType: modelConfiguration.authType,
              env: {},
            }).generationConfig,
            ...modelConfiguration,
          },
          sources: {},
          warnings: [],
        }
      : resolveCliGenerationConfig({
          argv: {
            model: argv.model,
            openaiApiKey: argv.openaiApiKey,
            openaiBaseUrl: argv.openaiBaseUrl,
            openaiLogging: argv.openaiLogging,
            openaiLoggingDir: argv.openaiLoggingDir,
          },
          settings,
          selectedAuthType,
          deferReasoningEffort:
            modelPreferences !== undefined &&
            !hostPolicy?.workspaceModelPreferences,
          env: process.env as Record<string, string | undefined>,
        });

  const { model: resolvedModel } = resolvedCliConfig;

  // The ToolSearch + ToolCall bridge keeps the model-facing declaration list
  // stable, including for prefix-cache-sensitive models. Only an explicit
  // opt-out disables both halves of the bridge and eagerly reveals deferred
  // schemas through client.ts.
  //
  // 日本語
  // ToolSearch と ToolCall の橋渡しにより、モデルに渡す宣言の一覧を
  // プリフィックスキャッシュに敏感なモデルでも安定させる。
  // 明示的に無効化した場合だけ両方を停止し、後回しにしていた
  // スキーマを client.ts が最初からモデルに渡す。
  const shouldDisableToolSearch = settings.tools?.toolSearch?.enabled === false;
  if (shouldDisableToolSearch) {
    if (!mergedDeny.includes('tool_search')) {
      mergedDeny.push('tool_search');
    }
    if (!mergedDeny.includes('tool_call')) {
      mergedDeny.push('tool_call');
    }
  }

  const sandboxConfig = agentHostReadOnly
    ? undefined
    : await loadSandboxConfig(
        bareMode || safeMode ? ({} as Settings) : settings,
        argv,
      );
  if (shellExecutionSandbox && sandboxConfig) {
    throw new Error(
      'Tool execution sandbox cannot be combined with a whole-CLI sandbox.',
    );
  }
  const screenReader =
    argv.screenReader !== undefined
      ? argv.screenReader
      : (settings.ui?.accessibility?.screenReader ?? false);

  let sessionId: string | undefined;
  let sessionData: ResumedSessionData | undefined;
  let sessionRestoreProjection: SessionRestoreProjection | undefined;
  const sessionRestoreProjectionSource =
    hostPolicy?.sessionRestore?.projectionSource;
  let deferProjectionUntilWriterLease = false;

  if (argv.continue || argv.resume) {
    const worktreeRoot = settings.worktree?.root;
    const sessionService =
      worktreeRoot !== undefined
        ? new SessionService(cwd, { worktreeRoot })
        : new SessionService(cwd);
    if (argv.continue) {
      sessionData = await sessionService.loadLastSession({
        excludeSourceTypes: [
          AGENT_HOST_SESSION_SOURCE_TYPE,
          AGENT_SESSION_SOURCE_TYPE,
        ],
      });
      if (sessionData) {
        sessionId = sessionData.conversation.sessionId;
      } else if (argv.forkSession) {
        writeStderrLine(
          'Cannot use --fork-session with --continue: no saved session found to fork.',
        );
        process.exit(1);
      }
    }

    if (argv.resume) {
      // By the time we get here, argv.resume has been resolved to a valid
      // session UUID by llm.tsx (which handles custom title lookup and
      // the interactive picker for ambiguous matches).
      //
      // 日本語
      // ここに到達すると、argv.resume は llm.tsx で有効なセッション UUID に解決済み。
      // カスタムタイトルの検索や、複数候補が一致した場合の
      // 対話型の選択 UI は llm.tsx が処理する。
      sessionId = argv.resume;
      deferProjectionUntilWriterLease =
        sessionRestoreProjectionSource !== undefined &&
        (argv.chatRecording ?? settings.general?.chatRecording ?? true) &&
        isAcpMode === true &&
        settings.experimental?.sessionWriterLease === true;
      if (sessionRestoreProjectionSource) {
        if (!deferProjectionUntilWriterLease && !argv.forkSession) {
          addDaemonRequestAttribute(
            'qwen-code.daemon.session_restore.projection_acquisition',
            'preloaded',
          );
          sessionRestoreProjection =
            await sessionRestoreProjectionSource(sessionId);
        }
      } else {
        sessionData = await sessionService.loadSession(argv.resume);
      }
      if (!sessionRestoreProjectionSource && !sessionData) {
        const message = `No saved session found with ID ${argv.resume}. Run \`qwen --resume\` without an ID to choose from existing sessions.`;
        writeStderrLine(message);
        process.exit(1);
      }
    }

    if (sessionId) {
      // A Managed host restores its own sessions; a Legacy host must not
      // execute a Managed transcript. The reverse direction is refused when
      // the Managed session writer lease sees a Legacy transcript.
      //
      // 日本語
      // Managed ホストは自身のセッションを復元する。Legacy ホストは
      // Managed のトランスクリプトを実行してはいけない。逆方向も、
      // Managed のセッション書き込みリースが Legacy のトランスクリプトを見つけた時点で拒否する。
      if (hostPolicy?.executionEngine !== 'managed') {
        sessionService.assertLegacySessionExecution(sessionId);
      }
    }

    if (argv.forkSession && sessionId) {
      const sourceSessionId = sessionId;
      const forkedSessionId = randomUUID();
      try {
        await sessionService.forkSession(sourceSessionId, forkedSessionId);
      } catch (err) {
        writeStderrLine(
          `Failed to fork session ${sourceSessionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }
      sessionId = forkedSessionId;
      if (sessionRestoreProjectionSource) {
        sessionData = undefined;
        if (!deferProjectionUntilWriterLease) {
          addDaemonRequestAttribute(
            'qwen-code.daemon.session_restore.projection_acquisition',
            'preloaded',
          );
          sessionRestoreProjection =
            await sessionRestoreProjectionSource(forkedSessionId);
        }
      } else {
        sessionData = await sessionService.loadSession(forkedSessionId);
        if (!sessionData) {
          writeStderrLine(`Failed to load forked session ${forkedSessionId}.`);
          process.exit(1);
        }
      }
    }
  } else if (argv.sandboxSessionId) {
    if (!process.env['SANDBOX']) {
      writeStderrLine('--sandbox-session-id is for internal sandbox use only.');
      process.exit(1);
    }
    sessionId = argv.sandboxSessionId;
  } else if (argv['sessionId']) {
    // Use provided session ID without session resumption
    // Check if session ID is already in use — case-insensitively: a legacy
    // mixed-case transcript still occupies the id, and creating a
    // case-only twin would make both spellings permanently unrestorable.
    // Daemon-generated fresh UUIDs and Hosted-store IDs with local recording
    // disabled (`sessionIdGenerated`) skip this local occupancy check.
    //
    // 日本語
    // 指定されたセッション ID を、セッションを再開せずに使う。
    // セッション ID が使用済みか、大文字と小文字を区別せず確認する。
    // 旧形式の大文字混じりのトランスクリプトも ID を占有する。
    // 大文字小文字だけが異なる組を作ると、どちらも復元不能になる。
    // デーモンが新たに生成した UUID と、ローカル記録を無効にして使う Hosted ストアの ID
    // （`sessionIdGenerated`）は、このローカル使用状況のチェックを省く。
    if (!argv.sessionIdGenerated) {
      const worktreeRoot = settings.worktree?.root;
      const sessionService =
        worktreeRoot !== undefined
          ? new SessionService(cwd, { worktreeRoot })
          : new SessionService(cwd);
      let occupied: boolean;
      try {
        occupied =
          (await sessionService.findSessionIdIgnoringCase(
            argv['sessionId'],
          )) !== undefined;
      } catch (error) {
        // Any read failure leaves the id unproven, and the resolver propagates
        // non-ENOENT errors. Assume occupied, as the previous existence check
        // did: startup must reach the guarded conflict message and honour
        // `throwOnSessionIdConflict` rather than die on a raw errno.
        //
        // 日本語
        // 読み取りに失敗すると、その ID が未使用とは判断できない。
        // 解決処理は ENOENT 以外のエラーを伝播する。以前の存在確認と同様に使用済みとみなし、
        // 起動が生のエラー番号で停止せず、競合時の案内に進んで
        // `throwOnSessionIdConflict` に従うようにする。
        debugLogger.debug(
          `Session id occupancy check failed for ${argv['sessionId']}: ${error}`,
        );
        occupied = true;
      }
      if (occupied) {
        const message = `Error: Session Id ${argv['sessionId']} already exists (active or archived). Delete or unarchive it first.`;
        if (throwOnSessionIdConflict) {
          throw new SessionIdConflictError(argv['sessionId'], message);
        }
        writeStderrLine(message);
        process.exit(1);
      }
    }
    sessionId = normalizeSessionIdForLookup(argv['sessionId']);
  }

  const modelProvidersConfig = settings.modelProviders;
  const providerProtocolConfig = settings.providerProtocol;
  const restoreSessionId = sessionId;
  const boundSessionRestoreProjectionSource =
    sessionRestoreProjectionSource && restoreSessionId
      ? () => sessionRestoreProjectionSource(restoreSessionId)
      : undefined;

  // Assemble MCP servers across all sources in precedence order (user/default
  // settings < project `.mcp.json` < workspace/system settings < `--mcp-config`)
  // and compute which gated (project/workspace) servers are still pending
  // approval (#4615), so the discovery layer can skip them with no connection
  // side effect. Loading `.mcp.json` is a pure read.
  // Top tier = bundled Mem0, session-injected (ACP/IDE), and `--mcp-config`.
  // CLI wins over the session source. All sit above settings/`.mcp.json`
  // and are never gated (#4615).
  //
  // 日本語
  // すべての出所の MCP サーバーを優先順にまとめる。
  // 優先度はユーザーと既定の設定 < プロジェクトの `.mcp.json` < ワークスペースとシステムの設定 < `--mcp-config`。
  // 承認が必要なプロジェクトまたはワークスペースのサーバーのうち、どれが承認待ちかを求める（#4615）。
  // 探索層はそれらに接続せずスキップできる。
  // `.mcp.json` の読み込みは参照するだけで副作用はない。
  // 最優先の層は、同梱の Mem0、ACP や IDE がセッションで追加したもの、`--mcp-config`。
  // その中では CLI がセッション由来より優先する。いずれも設定と `.mcp.json` より上位で、
  // 承認は不要（#4615）。
  const cliMcpServers = agentHostReadOnly
    ? undefined
    : parseMcpConfig(argv.mcpConfig);
  const mem0Server =
    bareMode ||
    safeMode ||
    sshWorkspace ||
    provisionalWorkspace ||
    !trustedFolder ||
    settings.memory?.mem0 == null
      ? undefined
      : createBundledMem0Server(
          settings.memory.mem0,
          cwd,
          interactive && !isAcpMode && !settings.disableAllHooks,
        );
  const topTierMcpServers =
    !agentHostReadOnly && (sessionMcpServers || cliMcpServers || mem0Server)
      ? {
          ...(mem0Server ? { 'external-context': mem0Server } : {}),
          ...sessionMcpServers,
          ...(cliMcpServers ?? {}),
        }
      : undefined;
  // Only operator-owned configuration conflicts with `memory.mem0`. An entry a
  // checked-in `.qwen/settings.json` ('workspace') or `.mcp.json` ('project')
  // contributes is not the operator's, and aborting over it would wedge every
  // operator who configured `memory.mem0` inside a folder they do not own and
  // cannot fix — before `assembleMcpServers` ever applied the approval gate that
  // would have held such a server pending anyway. Gated-scope entries are
  // overridden by the built-in binding instead (topTierMcpServers spreads last
  // below), exactly as a `.mcp.json` entry of the same name always has been.
  //
  // 日本語
  // `memory.mem0` と競合するのは運用者自身が管理する設定だけ。
  // コミット済みの `.qwen/settings.json`（'workspace'）と `.mcp.json`（'project'）の項目は
  // 運用者の管理外。その項目が理由で停止すると、自分が管理せず修正もできない
  // フォルダーで `memory.mem0` を設定した運用者が使えなくなる。
  // その時点では、`assembleMcpServers` が、いずれにせよそのサーバーを承認待ちにする
  // 判定をまだ行っていない。代わりに、承認が必要なスコープの項目は
  // 組み込みの割り当てで上書きする。下で topTierMcpServers を最後に展開するため、
  // `.mcp.json` に同名の項目がある場合と同じ動作になる。
  const settingsExternalContext = settings.mcpServers?.['external-context'];
  if (
    mem0Server &&
    ((settingsExternalContext !== undefined &&
      !isGatedMcpScope(settingsExternalContext.scope)) ||
      sessionMcpServers?.['external-context'] ||
      cliMcpServers?.['external-context'])
  ) {
    throw new Error(
      'Configure memory.mem0 or an external-context MCP server, not both.',
    );
  }
  // Bare/safe mode still drop settings.mcpServers/`.mcp.json` entirely (local,
  // ambient, file-sourced state they're meant to distrust) — but top-tier
  // session/CLI servers are explicit, per-invocation arguments from the caller
  // (ACP `session/new`, `--mcp-config`), not ambient local state, so they survive.
  // Bundled Mem0 is excluded from these modes by its gate above.
  //
  // 日本語
  // ベアモードと安全モードでは、信頼対象外であるローカルの暗黙のファイル設定
  // （settings.mcpServers と `.mcp.json`）を引き続きすべて除く。
  // 一方、最優先のセッションや CLI のサーバーは、呼び出し元がその都度
  // 明示する引数（ACP の `session/new` または `--mcp-config`）なので残す。
  // 同梱の Mem0 は、上の判定によりこれらのモードから除外する。
  const mcpServers =
    bareMode || safeMode
      ? { ...topTierMcpServers }
      : assembleMcpServers(settings.mcpServers, cwd, topTierMcpServers);
  // Top-tier servers are never gated (#4615, see the comment above), so this
  // is a no-op for them either way today. Skipped under safe mode anyway
  // (Copilot review, PR #7827): getPendingGatedMcpServers reads the local
  // mcpApprovals.json file, and safe mode shouldn't touch local/ambient
  // state at all, not even a read with no behavioral effect. Revisit if a
  // future gated top-tier source needs this to run under safe mode too.
  //
  // 日本語
  // 最優先のサーバーは承認不要なので（#4615 と上のコメントを参照）、
  // 現状ではこの処理を実行してもしなくても影響しない。ただし安全モードでは実行しない。
  // PR #7827 の Copilot の指摘のとおり、getPendingGatedMcpServers がローカルの
  // mcpApprovals.json を読むため。安全モードでは動作に影響しない読み取りでも、
  // ローカルの暗黙の状態に触れない。今後、最優先の出所に承認が必要になり、
  // 安全モードにもこの処理が必要になった段階で見直す。
  const pendingMcpServers =
    bareMode || safeMode || approvalMode === ApprovalMode.YOLO
      ? undefined
      : getPendingGatedMcpServers(mcpServers, cwd);
  // Project hooks are gated like project MCP servers (#4615): a cloned
  // repository's `.qwen/settings.json` must not run commands unreviewed. Only
  // a YOLO asked for on the command line skips it — a workspace can set
  // `tools.approvalMode` itself — and only while the session stays in YOLO.
  //
  // 日本語
  // プロジェクトフックにはプロジェクトの MCP サーバーと同様に承認が必要（#4615）。
  // クローンしたリポジトリの `.qwen/settings.json` が、未確認のコマンドを実行しないようにする。
  // ワークスペースでも `tools.approvalMode` を設定できるため、
  // 承認を省くのは CLI で YOLO を要求し、かつセッションが YOLO の間だけ。
  const commandLineYolo =
    approvalMode === ApprovalMode.YOLO &&
    (argv.approvalMode !== undefined || argv.yolo === true);
  // Core loads no hooks at all under a shell execution sandbox.
  //
  // 日本語
  // シェル実行のサンドボックス内では、core はフックを一切読み込まない。
  const gateHooks = !(
    bareMode ||
    safeMode ||
    settings.disableAllHooks ||
    shellExecutionSandbox
  );
  // The merged block cannot tell workspace hooks apart, so it can never be
  // approved: callers that load workspace hooks pass separated scopes.
  //
  // 日本語
  // マージ後のブロックではワークスペースのフックを区別できないので、承認できない。
  // ワークスペースのフックを読み込む呼び出し元は、スコープごとに分けて渡す。
  const projectHooksState =
    gateHooks && !commandLineYolo
      ? hooksConfig
        ? getProjectHooksApprovalState(hooksConfig.projectHooksApproval)
        : summarizeProjectHooks(settings.hooks ?? {}).length > 0
          ? 'pending'
          : undefined
      : undefined;
  // Explicit folder trust is the co-equal authority: a trusted folder runs
  // its project hooks without a stored approval, so the gate must not also
  // demand one. Only an explicit rejection still withholds there — the user
  // said no to this exact block, and trust does not override that decision.
  // Mirror Config.isExplicitlyTrustedFolder(): IDE-reported workspace trust
  // counts even with the feature off, as the docs promise.
  //
  // 日本語
  // 明示的なフォルダーの信頼も承認と同等の判断材料。
  // 信頼済みフォルダーのプロジェクトフックは保存済みの承認がなくても実行するため、
  // 追加の承認は求めない。ただし明示的な拒否は引き続き適用する。
  // ユーザーはこのブロックを明示的に拒否しており、信頼設定はその判断を上書きしない。
  // Config.isExplicitlyTrustedFolder() と同じ扱い。文書にあるとおり、
  // 機能が無効でも IDE が報告したワークスペースの信頼状態を考慮する。
  const ideTrust = isAcpMode
    ? ideContextStore.getWorkspaceTrust(cwd)
    : ideContextStore.get()?.workspaceState?.isTrusted;
  const explicitlyTrusted =
    (folderTrust || ideTrust !== undefined) && trustedFolder;
  const projectHooksPendingApproval = gateHooks
    ? projectHooksState !== undefined &&
      projectHooksState !== 'approved' &&
      !(explicitlyTrusted && projectHooksState !== 'rejected')
    : undefined;
  // Read the stored decision even under command-line YOLO: an approved block
  // keeps its authority while the gate is exempt, without changing the
  // exemption's pending-flag semantics.
  //
  // 日本語
  // コマンドラインで YOLO を指定した場合も保存済みの判断を読む。
  // 承認済みのブロックは承認が免除されている間も有効で、
  // 免除時の保留フラグの意味は変えない。
  const projectHooksApproved =
    gateHooks &&
    (projectHooksState === 'approved' ||
      (commandLineYolo &&
        hooksConfig?.projectHooksApproval !== undefined &&
        getProjectHooksApprovalState(hooksConfig.projectHooksApproval) ===
          'approved'));
  const advisorModel =
    bareMode || safeMode ? undefined : resolveAdvisorModel(argv, settings);

  // `undefined` is the meaningful third state here: it defers to core's
  // `shouldDefaultToNodePty()`, so only an explicit one-shot prompt gets the
  // pipe default while interactive and protocol-driven modes keep PTY.
  //
  // 日本語
  // `undefined` には 3 つ目の状態として意味があり、core の
  // `shouldDefaultToNodePty()` に判断を任せる。明示的な単発プロンプトだけが
  // パイプを既定値とし、対話モードとプロトコルで駆動するモードは PTY を維持する。
  const isExplicitOneShotPrompt =
    !interactive &&
    Boolean(argv.prompt) &&
    !isAcpMode &&
    !(argv.inputFile ?? settings.dualOutput?.inputFile) &&
    inputFormat !== InputFormat.STREAM_JSON;

  const configParams: ConfigParameters = {
    sessionId,
    modelPreferences,
    workspaceModelPreferences:
      modelPreferences !== undefined && hostPolicy?.workspaceModelPreferences,
    modelPreferenceDefaultEffort:
      modelPreferences === undefined
        ? undefined
        : settings.model?.reasoningEffort,
    sessionData,
    sessionRestoreProjection,
    sessionRestoreProjectionSource: boundSessionRestoreProjectionSource,
    sessionExecutionEngine: hostPolicy?.executionEngine,
    managedRuntimeEnvironment: hostPolicy?.managedRuntimeEnvironment,
    onManagedEngineQuarantine: hostPolicy?.onManagedEngineQuarantine,
    embeddingModel: DEFAULT_QWEN_EMBEDDING_MODEL,
    sandbox: sandboxConfig,
    targetDir: cwd,
    provisionalWorkspace,
    workflowAncestorTrustProvider:
      bareMode ||
      safeMode ||
      sshWorkspace ||
      agentHostReadOnly ||
      provisionalWorkspace
        ? undefined
        : hostPolicy?.workflowAncestorTrustProvider,
    includeDirectories,
    loadMemoryFromIncludeDirectories: provisionalWorkspace
      ? false
      : bareMode || safeMode
        ? includeDirectories.length > 0
        : (settings.context?.loadFromIncludeDirectories ?? false),
    importFormat: settings.context?.importFormat || 'tree',
    debugMode,
    question,
    systemPrompt: argv.systemPrompt,
    appendSystemPrompt: argv.appendSystemPrompt,
    // Like every other settings-sourced option, the style setting is ignored
    // in --bare and --safe-mode; the explicit flag still applies.
    //
    // 日本語
    // ほかの設定由来のオプションと同様、--bare と --safe-mode では
    // スタイルの設定値を無視する。明示的なフラグは引き続き適用する。
    outputStyle: resolveOutputStyle(
      argv.outputStyle,
      bareMode || safeMode ? undefined : settings.general?.outputStyle,
      outputStyleCatalog,
    ),
    // Legacy fields – kept for backward compatibility with getCoreTools() etc.
    //
    // 日本語
    // getCoreTools() などとの後方互換性を保つために残す旧フィールド。
    coreTools:
      bareMode || safeMode
        ? undefined
        : argv.coreTools || settings.tools?.core || undefined,
    allowedTools:
      bareMode || safeMode
        ? argv.allowedTools || undefined
        : argv.allowedTools || settings.tools?.allowed || undefined,
    excludeTools: mergedDeny,
    disabledSlashCommands:
      disabledSlashCommands.length > 0 ? disabledSlashCommands : undefined,
    disabledSkillNamesProvider:
      bareMode || safeMode ? undefined : disabledSkillNamesProvider,
    enabledSkillNamesProvider:
      bareMode || safeMode ? undefined : enabledSkillNamesProvider,
    skillSettingsListsProvider:
      bareMode || safeMode
        ? undefined
        : buildSkillSettingsListsProvider(settings),
    terminalImageRenderSupportProvider: interactive
      ? async () => {
          const { getTerminalImageRenderSupport } = await import(
            '../ui/utils/terminal-image-renderer.js'
          );
          return getTerminalImageRenderSupport();
        }
      : undefined,
    disabledSkillLevels:
      bareMode || safeMode || !Array.isArray(settings.skills?.disabledLevels)
        ? undefined
        : settings.skills.disabledLevels.filter(isSkillLevel),
    customSkillDirs:
      bareMode || safeMode
        ? undefined
        : (Array.isArray(settings.skills?.directories)
            ? settings.skills.directories
            : []
          )
            .filter(
              (d): d is string => typeof d === 'string' && d.trim().length > 0,
            )
            .map((d) => d.trim()),
    disabledTools: disabledTools.length > 0 ? disabledTools : undefined,
    visibleTools: visibleTools.length > 0 ? visibleTools : undefined,
    eagerTools,
    codeModeOnly:
      !bareMode && !safeMode && settings.tools?.codeModeOnly === true,
    freeform: settings.tools?.freeform === true,
    toolSearchThreshold:
      bareMode || safeMode ? 0 : settings.tools?.toolSearch?.threshold,
    // New unified permissions (PermissionManager source of truth).
    //
    // 日本語
    // 新しい統一権限。PermissionManager はこれを判断に使う。
    permissions: {
      allow: mergedAllow.length > 0 ? mergedAllow : undefined,
      ask: mergedAsk.length > 0 ? mergedAsk : undefined,
      deny: mergedDeny.length > 0 ? mergedDeny : undefined,
      autoMode:
        bareMode || safeMode ? undefined : settings.permissions?.autoMode,
    },
    toolInvocationGuard: hostPolicy?.toolInvocationGuard,
    shellExecutionSandbox,
    // Permission rule persistence callback (writes to settings files).
    //
    // 日本語
    // 権限ルールを設定ファイルに永続化するコールバック。
    onPersistPermissionRule: async (scope, ruleType, rule, workspaceDir) => {
      const currentSettings = loadSettings(workspaceDir, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: scope === 'user',
      });
      const settingScope =
        scope === 'project' ? SettingScope.Workspace : SettingScope.User;
      const file = currentSettings.forScope(settingScope);
      const rawRules = file.originalSettings.permissions?.[ruleType] ?? [];
      if (
        !rawRules.includes(rule) &&
        !file.settings.permissions?.[ruleType]?.includes(rule)
      ) {
        currentSettings.setValue(settingScope, `permissions.${ruleType}`, [
          ...rawRules,
          rule,
        ]);
      }
    },
    toolDiscoveryCommand:
      bareMode || safeMode ? undefined : settings.tools?.discoveryCommand,
    toolCallCommand:
      bareMode || safeMode ? undefined : settings.tools?.callCommand,
    mcpServerCommand:
      bareMode || safeMode ? undefined : settings.mcp?.serverCommand,
    mcpToolIdleTimeoutMs: settings.mcp?.toolIdleTimeoutMs,
    mcpServers,
    topTierMcpServers,
    bundledGeneratedUi: prepareBundledGeneratedUi(
      settings.experimental?.generatedUi,
      !bareMode &&
        !safeMode &&
        !sshWorkspace &&
        !agentHostReadOnly &&
        !provisionalWorkspace &&
        !sandboxEnabled &&
        !sandboxConfig &&
        hostPolicy?.executionEngine !== 'managed',
    ),
    pendingMcpServers,
    projectHooksPendingApproval,
    projectHooksRejected: projectHooksState === 'rejected',
    // The stored approval is authority even while command-line YOLO exempts
    // the gate; only a genuine approved decision sets this.
    //
    // 日本語
    // コマンドラインの YOLO で承認が免除されている間も保存済みの承認は有効。
    // 実際に承認された場合だけ設定する。
    projectHooksApproved,
    // The exact block the gate covers: mid-session decisions hash this
    // startup subject, so a decision persisted for a block that changed
    // since does not apply here.
    //
    // 日本語
    // 承認の対象になったブロックそのもの。セッション中の判断では
    // 起動時の対象をハッシュ化するので、その後に変更されたブロックに対する
    // 保存済みの判断はここには適用されない。
    projectHooksApprovalSubject: hooksConfig?.projectHooksApproval
      ? {
          hooks: hooksConfig.projectHooksApproval.hooks,
          env: hooksConfig.projectHooksApproval.env,
        }
      : undefined,
    projectHooksYoloExempt: commandLineYolo,
    allowedMcpServers: allowedMcpServers
      ? Array.from(allowedMcpServers)
      : undefined,
    // The flag ONLY (not the settings-derived list) — the hot-reload upper
    // bound. Undefined when `--allowed-mcp-server-names` was not passed.
    //
    // 日本語
    // 設定由来の一覧を含めずフラグだけを保持し、再読み込み時の上限にする。
    // `--allowed-mcp-server-names` が指定されていなければ undefined。
    cliAllowedMcpServerNames: argv.allowedMcpServerNames
      ? argv.allowedMcpServerNames.filter(Boolean)
      : undefined,
    excludedMcpServers: excludedMcpServers
      ? Array.from(excludedMcpServers)
      : undefined,
    approvalMode,
    accessibility: {
      ...settings.ui?.accessibility,
      screenReader,
    },
    showResponseTokensPerSecond:
      settings.ui?.showResponseTokensPerSecond === true,
    telemetry: telemetrySettings,
    // Ordinary interactive TUI defers telemetry until after first paint; ACP
    // defers it until after the initialize response is written. Events emitted
    // before deferred init are an accepted startup-latency tradeoff. `qwen -i
    // "prompt"` still initializes eagerly because it auto-submits after render.
    //
    // 日本語
    // 通常の対話 TUI は最初の描画後まで、ACP は initialize の応答を書き込んだ後まで
    // テレメトリの初期化を後回しにする。それより前に発行されたイベントが記録されないのは、
    // 起動時間を短縮するために許容する。`qwen -i
    // "prompt"` は描画後に自動送信するため、引き続き早期に初期化する。
    deferTelemetryInitialization: isAcpMode || (interactive && !question),
    outboundCorrelation: settings.outboundCorrelation,
    usageStatisticsEnabled: resolveUsageStatisticsEnabled(
      settings.privacy?.usageStatisticsEnabled,
    ),
    modelCatalogRefreshEnabled:
      typeof settings.model?.catalogRefresh === 'boolean'
        ? settings.model.catalogRefresh
        : undefined,
    clearContextOnIdle: settings.context?.clearContextOnIdle,
    fileFiltering: settings.context?.fileFiltering,
    plansDirectory: settings.plansDirectory,
    proxy:
      argv.proxy ||
      settings.proxy ||
      process.env['HTTPS_PROXY'] ||
      process.env['https_proxy'] ||
      process.env['HTTP_PROXY'] ||
      process.env['http_proxy'],
    cwd,
    fileDiscoveryService: fileService,
    bugCommand: settings.advanced?.bugCommand,
    model: resolvedModel,
    outputLanguageFilePath,
    sessionTokenLimit: settings.model?.sessionTokenLimit ?? -1,
    maxSessionTurns:
      argv.maxSessionTurns ?? settings.model?.maxSessionTurns ?? -1,
    goalTokenBudget: resolveGoalTokenBudget(settings),
    goalMaxTurns: resolveGoalMaxTurns(settings),
    goalMaxActiveMinutes: resolveGoalMaxActiveMinutes(settings),
    maxWallTimeSeconds: resolveMaxWallTimeSeconds(argv, settings),
    maxToolCalls: resolveMaxToolCalls(argv, settings),
    // Undefined flows through to Config's default (5) and clamp logic.
    //
    // 日本語
    // undefined はそのまま Config に届き、Config が既定値（5）と範囲の制限を適用する。
    maxSubagentDepth: resolveMaxSubagentDepth(argv, settings),
    experimentalZedIntegration: isAcpMode ?? false,
    // ACP/serve-scoped: only the spawned ACP child can re-hang a restored
    // ask_user_question. In the plain TUI the flag would skip load-time
    // orphan repair (client.ts) with nothing able to re-hang the question,
    // leaving the resumed session wedged until the next send repairs it.
    //
    // 日本語
    // ACP と serve に限定する。復元した ask_user_question を再び回答待ちにできるのは、
    // 起動された ACP 子プロセスだけ。通常の TUI でフラグを設定すると、
    // client.ts の読み込み時に孤立した質問を修復せず、質問を戻す処理もないため、
    // 次の送信で修復するまで、再開したセッションは進めなくなる。
    restoreAskUserQuestion:
      (argv.acp || argv.experimentalAcp || false) &&
      argv.restoreAskUserQuestion === true,
    sessionWriterLeaseEnabled:
      settings.experimental?.sessionWriterLease === true,
    cronEnabled: settings.experimental?.cron ?? true,
    cronRecurringMaxAgeDays: settings.experimental?.cronRecurringMaxAgeDays,
    sessionWorkflowEnabled: settings.experimental?.sessionWorkflow ?? false,
    lsToolEnabled: settings.tools?.listDirectory?.enabled === true,
    todoWriteEnabled: settings.tools?.todoWrite?.enabled === true,
    agentTeamEnabled: settings.experimental?.agentTeam ?? false,
    unifiedAgentLoopEnabled: settings.experimental?.unifiedAgentLoop,
    eventBusAgentLoopEnabled: settings.experimental?.eventBusAgentLoop,
    modelAvailabilityTracking: settings.experimental?.modelAvailabilityTracking,
    agentCollaborationEnabled:
      settings.experimental?.agentCollaboration ?? false,
    artifactEnabled: settings.experimental?.artifact ?? true,
    artifactAutoOpen: settings.artifact?.autoOpen ?? true,
    artifactPublisher: settings.artifact?.publisher ?? 'local',
    artifactHost: settings.artifact?.host
      ? {
          uploadCommand: settings.artifact?.host?.uploadCommand ?? '',
          urlTemplate: settings.artifact?.host?.urlTemplate ?? '',
          keyPrefix: settings.artifact?.host?.keyPrefix,
        }
      : undefined,
    artifactOss: settings.artifact?.oss
      ? {
          bucket: settings.artifact?.oss?.bucket ?? '',
          endpoint: settings.artifact?.oss?.endpoint ?? '',
          keyPrefix: settings.artifact?.oss?.keyPrefix,
          acl: settings.artifact?.oss?.acl,
          publicBaseUrl: settings.artifact?.oss?.publicBaseUrl,
        }
      : undefined,
    omniEnabled: settings.omni?.enabled ?? false,
    omniMaxUploadFileBytes:
      settings.omni?.processing?.transportGuard?.maxUploadFileBytes,
    omniMaxEstimatedTokens:
      settings.omni?.processing?.transportGuard?.maxEstimatedTokens,
    omniMaxDurationSeconds:
      settings.omni?.processing?.transportGuard?.maxDurationSeconds,
    omniUrlDownloadMaxFileBytes:
      settings.omni?.ingestion?.localization?.url?.maxFileBytes,
    omniUploadUrlTtlHours: settings.omni?.delivery?.upload?.urlTtlHours,
    omniUploadBaseUrl: settings.omni?.delivery?.upload?.baseUrl,
    omniUploadApiKeyEnv: settings.omni?.delivery?.upload?.apiKeyEnv,
    omniUploadModel: settings.omni?.delivery?.upload?.model,
    omniPolicyTools: settings.omni?.processing?.policyTools as
      | OmniPolicyToolsSettings
      | undefined,
    omniFixedPolicies: settings.omni?.processing?.fixedPolicies as
      | Record<string, unknown>
      | undefined,
    omniTransportGuardPolicies: settings.omni?.processing?.transportGuard
      ?.policies as Record<string, unknown> | undefined,
    omniProcessingLimits: settings.omni?.processing?.limits as
      | Record<string, unknown>
      | undefined,
    omniQuarantineRetentionDays:
      settings.omni?.storage?.quarantine?.retentionDays,
    omniQuarantineMaxBytes: settings.omni?.storage?.quarantine?.maxBytes,
    omniStorageRetentionDays: settings.omni?.storage?.retentionDays,
    omniStorageMaxTotalBytes: settings.omni?.storage?.maxTotalBytes,
    omniMemory: settings.omni?.memory as Record<string, unknown> | undefined,
    emitToolUseSummaries: settings.experimental?.emitToolUseSummaries ?? true,
    listExtensions: argv.listExtensions || false,
    locale: resolveLocaleForExtensions(settings),
    overrideExtensions: overrideExtensions || argv.extensions,
    noBrowser: !!process.env['NO_BROWSER'],
    authType: resolvedCliConfig.authType,
    inputFormat,
    outputFormat,
    includePartialMessages,
    modelProvidersConfig,
    providerProtocolConfig,
    generationConfigSources: resolvedCliConfig.sources,
    generationConfig: resolvedCliConfig.generationConfig,
    initialModelRegistryBaseUrl: resolvedCliConfig.registryBaseUrl,
    warnings: resolvedCliConfig.warnings,
    bareMode,
    safeMode,
    allowedHttpHookUrls:
      bareMode || safeMode
        ? []
        : (settings.security?.allowedHttpHookUrls ?? []),
    allowPrivateNetworkHooks:
      bareMode || safeMode
        ? false
        : (settings.security?.allowPrivateNetworkHooks ?? false),
    cliVersion: await getCliVersion(),
    ideMode,
    chatCompression: settings.model?.chatCompression,
    autoCompactThreshold: settings.context?.autoCompactThreshold,
    folderTrust,
    interactive,
    trustedFolder,
    trustFileDecisionBelowIdeRoot: (dir, ideRoot) =>
      getTrustFileDecisionBelowIdeRoot(settings, dir, ideRoot),
    useRipgrep: settings.tools?.useRipgrep,
    useBuiltinRipgrep: settings.tools?.useBuiltinRipgrep,
    workflowsEnabled: settings.tools?.workflowsEnabled,
    workflowMode:
      argv.workflowMode === undefined ? undefined : argv.workflowMode === 'on',
    workflowKeywordTriggerEnabled:
      settings.ui?.disableWorkflowKeywordTrigger !== true,
    workflowSizeGuideline: settings.tools?.workflowSizeGuideline,
    workflowNameOnly: settings.tools?.workflowNameOnly,
    modelProposedGoals: normalizeModelProposedGoals(
      settings.goals?.modelProposed,
    ),
    shouldUseNodePtyShell:
      settings.tools?.shell?.enableInteractiveShell ??
      (isExplicitOneShotPrompt ? false : undefined),
    shellDefaultTimeoutMs: settings.tools?.shell?.defaultTimeoutMs,
    shellHeartbeatIntervalMs: settings.tools?.shell?.heartbeatIntervalMs,
    preventSystemSleep: settings.general?.preventSystemSleep ?? true,
    skipNextSpeakerCheck: settings.model?.skipNextSpeakerCheck,
    skipWorkflowUsageWarning: settings.model?.skipWorkflowUsageWarning ?? false,
    maxToolCallsPerTurn: settings.model?.maxToolCallsPerTurn,
    skipStartupContext: settings.model?.skipStartupContext ?? false,
    truncateToolOutputThreshold: settings.tools?.truncateToolOutputThreshold,
    truncateToolOutputLines: settings.tools?.truncateToolOutputLines,
    toolOutputBatchBudget: settings.tools?.toolOutputBatchBudget,
    eventEmitter: appEvents,
    gitCoAuthor: settings.general?.gitCoAuthor,
    output: {
      format: outputSettingsFormat,
    },
    enableManagedAutoMemory:
      bareMode || safeMode
        ? false
        : (settings.memory?.enableManagedAutoMemory ?? true),
    enableManagedAutoDream:
      bareMode || safeMode
        ? false
        : (settings.memory?.enableManagedAutoDream ?? true),
    enableTeamMemory:
      bareMode || safeMode
        ? false
        : (settings.memory?.enableTeamMemory ?? false),
    enableTeamMemorySync:
      bareMode || safeMode
        ? false
        : (settings.memory?.enableTeamMemorySync ?? false),
    enableStructuredMemoryRecall:
      bareMode || safeMode
        ? false
        : (settings.memory?.enableStructuredRecall ?? false),
    enableAutoSkill:
      bareMode || safeMode
        ? false
        : (settings.memory?.enableAutoSkill ?? false),
    autoSkillConfirm:
      bareMode || safeMode
        ? false
        : (settings.memory?.autoSkillConfirm ?? true),
    memoryAgentTimeoutMinutes: settings.memory?.agentTimeoutMinutes,
    memoryAgentMaxTurns: settings.memory?.agentMaxTurns,
    fastModel: settings.fastModel || undefined,
    advisorModel,
    advisorMaxUses: settings.advisorMaxUses,
    // Bare and safe mode must switch the tool off explicitly: `undefined`
    // means "derive it" now that WebSearch is opt-out.
    //
    // 日本語
    // ベアモードと安全モードでは、ツールを明示的に無効にする必要がある。
    // WebSearch は既定で有効になったため、`undefined` はプロバイダーから導くことを表す。
    webSearch:
      bareMode || safeMode
        ? { enabled: false }
        : resolveWebSearchSettings(settings),
    visionModel: settings.visionModel || undefined,
    compactionModel: settings.compactionModel || undefined,
    imageModel: settings.imageModel || undefined,
    visionBridgeTimeoutMs: settings.visionBridgeTimeoutMs,
    modelFallbacks: modelConfiguration
      ? []
      : resolveModelFallbacks(argv.fallbackModel, settings.modelFallbacks),
    // Use separated hooks if provided, otherwise fall back to merged hooks
    //
    // 日本語
    // フックがスコープごとに渡されていれば使い、なければマージ済みのフックを使う。
    ...resolveHookSettingsForConfig(
      settings.hooks,
      hooksConfig,
      bareMode || safeMode,
      mem0Server,
    ),
    disableAllHooks:
      bareMode || safeMode ? true : (settings.disableAllHooks ?? false),
    stopHookBlockingCap:
      bareMode || safeMode ? undefined : settings.stopHookBlockingCap,
    // Synthesized ACP argv (the Hosted Harness per-turn configs) never passes
    // through parseArguments, so resolve the same launcher-marker fallback
    // here; an explicit --channel still wins. isAcpMode covers the deprecated
    // experimentalAcp alias exactly like the parseArguments copy.
    //
    // 日本語
    // Hosted Harness のターンごとに合成する ACP の argv は parseArguments を経由しない。
    // そのため、ここでもランチャーのマーカーから同じ既定値を解決する。
    // 明示的な --channel が引き続き優先する。isAcpMode は parseArguments と同じく、
    // 非推奨の experimentalAcp という別名も扱う。
    channel:
      argv.channel ?? (isAcpMode ? resolveAcpChannelFallback() : undefined),
    // CLI flag wins over settings.json. `--json-fd` is fd-only (no settings
    // equivalent — fd passing is a spawn-time concern). `--json-file` and
    // `--input-file` fall back to settings.dualOutput.* when the flag is
    // absent.
    //
    // 日本語
    // CLI のフラグは settings.json より優先する。`--json-fd` はファイル記述子専用で、
    // ファイル記述子は起動時に渡すため対応する設定値はない。`--json-file` と `--input-file` は
    // フラグを指定しなければ
    // settings.dualOutput.* の設定を使う。
    jsonFd: argv.jsonFd,
    jsonFile: argv.jsonFile ?? settings.dualOutput?.jsonFile,
    jsonSchema: resolveJsonSchemaArg(argv.jsonSchema),
    inputFile: argv.inputFile ?? settings.dualOutput?.inputFile,
    // Precedence: explicit CLI flag > settings file > default(true).
    // NOTE: do NOT set a yargs default for `chat-recording`, otherwise argv will
    // always be true and the settings file can never disable recording.
    //
    // 日本語
    // 優先順位は明示的な CLI フラグ > 設定ファイル > 既定値（true）。
    // yargs では `chat-recording` の既定値を指定しない。
    // 指定すると argv が常に true になり、設定ファイルから記録を無効にできなくなる。
    chatRecording:
      argv.chatRecording ?? settings.general?.chatRecording ?? true,
    defaultFileEncoding: settings.general?.defaultFileEncoding,
    lsp: {
      enabled: lspEnabled,
    },
    agents: settings.agents
      ? {
          builtin: settings.agents.builtin
            ? {
                exploreModel: settings.agents.builtin.exploreModel,
              }
            : undefined,
          modelGrades: settings.agents.modelGrades,
          allowedGrades: settings.agents.allowedGrades,
          defaultBackground: settings.agents.defaultBackground,
          maxParallelAgents: settings.agents.maxParallelAgents,
          maxParallelAgentsByModel: settings.agents.maxParallelAgentsByModel,
          displayMode: settings.agents.displayMode,
          arena: settings.agents.arena
            ? {
                worktreeBaseDir: settings.agents.arena.worktreeBaseDir,
                preserveArtifacts:
                  settings.agents.arena.preserveArtifacts ?? false,
              }
            : undefined,
        }
      : undefined,
    worktree: settings.worktree
      ? {
          root: settings.worktree.root,
          symlinkDirectories: settings.worktree.symlinkDirectories,
        }
      : undefined,
    settingsWatcher,
    agentExecutionBackend: agentExecutionBackend(),
    executionEnvironmentFactory: agentExecutionFactory(),
  };

  if (agentHostReadOnly) {
    configParams.coreTools = [...AGENT_HOST_TOOL_NAMES];
    configParams.disableAllHooks = true;
    configParams.mcpServers = {};
    configParams.topTierMcpServers = undefined;
    configParams.pendingMcpServers = undefined;
    configParams.overrideExtensions = [];
    configParams.workflowsEnabled = false;
    configParams.sessionWorkflowEnabled = false;
    configParams.fileCheckpointingEnabled = false;
    configParams.cronEnabled = false;
    configParams.artifactEnabled = false;
    configParams.omniEnabled = false;
  }

  if (sshWorkspace) {
    configParams.executionEnvironment = new SshExecutionEnvironment(
      sshWorkspace,
      cwd,
      {
        outputThreshold: configParams.truncateToolOutputThreshold,
        shellDefaultTimeoutMs: configParams.shellDefaultTimeoutMs,
        customIgnoreFiles: configParams.fileFiltering?.customIgnoreFiles,
      },
    );
    configParams.codeModeOnly = false;
    configParams.disableAllHooks = true;
    configParams.mcpServers = {};
    configParams.overrideExtensions = [];
    configParams.workflowsEnabled = false;
    configParams.enableManagedAutoMemory = false;
    configParams.enableManagedAutoDream = false;
    configParams.enableTeamMemory = false;
    configParams.enableTeamMemorySync = false;
    configParams.enableStructuredMemoryRecall = false;
    configParams.enableAutoSkill = false;
    configParams.fileCheckpointingEnabled = false;
    configParams.artifactEnabled = false;
    configParams.appendSystemPrompt = [
      argv.appendSystemPrompt,
      `This is an SSH workspace on ${sshWorkspace.host}. The project directory is ${sshWorkspace.directory}. All file, search and shell tools operate on that remote project. The local directory ${cwd} is only for session storage; it is not the project. Use remote absolute paths or paths relative to the remote project. Read QWEN.md and AGENTS.md at the remote project root before working if they exist. Remote hooks, skills, MCP, LSP, subagents, workflows and worktree management are unavailable in this session.`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const config = new Config(configParams);
  if (gateHooks && commandLineYolo) {
    // Leaving YOLO ends the exemption: gate the hooks now, not on the next
    // `/hooks` reload. Re-gate against the live block: a `/hooks` reload while
    // YOLO-exempt skips the gate, so the startup snapshot may be stale. Keep
    // listening — re-entering and leaving YOLO again must re-gate too.
    //
    // 日本語
    // YOLO を解除すると承認の免除も終わる。次の
    // `/hooks` の再読み込みまで待たず、その時点で承認の判定を行う。
    // YOLO による免除中の `/hooks` は判定なしで設定を読み直すため、起動時の記録は古いことがある。
    // 最新のブロックを使い、再び YOLO に入って解除した場合にも判定できるよう監視を続ける。
    const approval = hooksConfig?.projectHooksApproval;
    config.onApprovalModeChange((mode) => {
      if (mode === ApprovalMode.YOLO) return;
      const state = applyProjectHooksApproval(
        config,
        projectHooksApprovalProvider
          ? projectHooksApprovalProvider()
          : approval,
      );
      void config.getHookSystem()?.reload();
      if (state === 'pending') {
        appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
      }
    });
  }
  if (advisorModel) {
    validateCliAdvisorModel(config, advisorModel, {
      fastModel: settings.fastModel,
      currentModel: resolvedModel,
      currentAuthType: selectedAuthType,
    });
  }

  // Load the selected transport only when an external subagent is requested.
  //
  // 日本語
  // 外部のサブエージェントが要求された場合だけ、選択されたトランスポートを読み込む。
  config.setExternalAgentExecutor({
    create: (params) =>
      params.spec.kind === 'codex'
        ? import('../external-agents/codex-subagent-executor.js').then(
            (module) => module.codexExternalAgentExecutor.create(params),
          )
        : import('../external-agents/acp-subagent-executor.js').then((module) =>
            module.acpExternalAgentExecutor.create(params),
          ),
  });

  if (lspEnabled) {
    try {
      const lspService = new NativeLspService(
        config,
        config.getWorkspaceContext(),
        appEvents,
        fileService!,
        ideContextStore,
        {
          requireTrustedWorkspace: folderTrust,
        },
      );

      await lspService.discoverAndPrepare();
      if (config.getDebugMode()) {
        debugLogger.debug(
          'Native LSP status after discovery:',
          lspService.getStatusSnapshot(),
        );
      }
      await lspService.start();
      if (config.getDebugMode()) {
        debugLogger.debug(
          'Native LSP status after startup:',
          lspService.getStatusSnapshot(),
        );
      }
      lspClient = new NativeLspClient(lspService);
      config.setLspClient(lspClient);
      try {
        config.setLspInitializationError(undefined);
      } catch {
        debugLogger.warn(
          'Failed to clear LSP initialization error after initialization',
        );
      }
    } catch (err) {
      // Servers may already be running when a later step (e.g. a sandbox
      // policy rejecting the client install) throws; stop what we started so
      // a failed init doesn't leave orphaned language-server processes.
      //
      // 日本語
      // 後続の処理（サンドボックスのポリシーがクライアントのインストールを拒否する場合など）
      // が失敗した時点で、サーバーがすでに起動している場合がある。
      // 初期化に失敗して言語サーバーが孤立しないよう、起動したサーバーを停止する。
      try {
        await lspClient?.stop?.();
      } catch {
        debugLogger.warn('Failed to stop LSP client after init failure');
      }
      try {
        config.setLspInitializationError(
          err instanceof Error ? err : String(err),
        );
      } catch {
        debugLogger.warn('LSP init error occurred after initialization:', err);
      }
      debugLogger.warn('Failed to initialize native LSP service:', err);
    }
  }

  return config;
}
