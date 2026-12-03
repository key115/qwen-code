/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーが公開するツールを、
// Qwen Code の「ツール」として扱えるようにするアダプター層。
// - discoverTools(): MCP サーバーに tools/list を投げ、各ツール定義を DiscoveredMCPTool に包んで返す
//   （呼び出し元: mcp/client/mcpClient.ts の discoverTools()、mcp/connector/transport/sdk-control.ts）。
// - DiscoveredMCPTool: ツール定義（宣言）。モデルに見せる名前・スキーマ・権限判定用の情報を持つ。
// - DiscoveredMCPToolInvocation: 1 回分の呼び出し。MCP の tools/call を実行し、結果を
//   モデル向けの Part[]・UI 表示用テキスト・トランスクリプト保存用の形式へ正規化する。
// - McpCallableTool: @google/genai の CallableTool インターフェースに合わせた低レベルの呼び出し口。
//   タイムアウト（ハード/アイドル）・進捗通知（progressToken）・引数キー名の復元を担当する。
// ツール名は `mcp__<server>__<tool>` 形式（例: `mcp__github__create_issue`）に正規化される。
import { safeJsonStringify } from '../../utils/safeJsonStringify.js';
import {
  normalizeMcpMarketplaceMetadata,
  normalizePluginMarketplaceMetadata,
  type McpMarketplaceMetadata,
  type PluginMarketplaceMetadata,
} from '@qwen-code/resource';
import { readPluginMarketplaceMetadata } from '../../plugins/pluginMarketplaceMetadata.js';
import { coerceArgsToSchema } from '../../utils/coerceArgs.js';
import type { SchemaValidationMode } from '../../utils/schemaValidator.js';
import {
  getBase64DecodedSize,
  persistBinaryData,
  sanitizeUnicode,
} from '../mcpContentProcessing.js';
import {
  decodeBase64ImageData,
  processImageBufferWithTokenBudget,
} from '../../utils/imageReader.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from '../../tools/tools.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import { mcpModelContext, type McpModelInfo } from './mcp-model-context.js';
import type { CallableTool, FunctionCall, Part, Tool } from '@google/genai';
import type { Client } from '@modelcontextprotocol/client';
import type { McpClientContext } from '../mcpClientContext.js';
import { validateAndTruncateMcpTextOutputWithResult } from '../mcpOutputValidation.js';
import { DEFAULT_MAX_RESULT_SIZE_CHARS } from '../../utils/fileUtils.js';
import { MAX_READ_TOKENS } from '../../utils/constants.js';

import { McpCursorPager } from './mcp-pagination.js';
import { mcpContract } from '../../codemode/contracts.js';
import type {
  ProgrammaticContract,
  ToolExposureHints,
} from '../../codemode/types.js';
import type {
  McpResultMeta,
  McpSemanticContentBlock,
  McpSemanticToolResult,
} from './mcp-result.js';

// The qualified-name primitives live in a leaf module so that tool-name
// constants can classify a name without importing this file.
// 修飾名（qualified name）を扱う基本関数は末端モジュール（leaf module）に置いてある。
// これにより、ツール名の定数側がこのファイルを import せずに名前を分類できる
// （このファイルは依存が多いので、import すると循環参照や読み込みコストが生じるため）。
import {
  MCP_QUALIFIED_NAME_SEPARATOR,
  MCP_TOOL_PREFIX,
  isMcpToolName,
  normalizeMcpSegment,
  parseMcpToolName,
} from './mcp-names.js';

import { randomUUID } from 'node:crypto';
import type { Tool as McpTool } from '@modelcontextprotocol/client';
import type {
  MCPServerConfig,
  McpToolRuntimeOverride,
} from '../mcpServerConfig.js';
import { runLogger } from '../../utils/runLogger.js';
import { McpAuthorizationRequiredError } from '../authorization.js';
import { createMcpToolErrorResult, getMcpErrorMessage } from '../errors.js';
import { isCancelledError } from '../../tools/abort-utils.js';
import {
  restoreOriginalArgKeys,
  sanitizeMcpInputSchema,
} from '../mcp-schema-sanitizer.js';
import { getToolCallContext } from '../../utils/toolCallContext.js';
import {
  McpToolIdleWatchdog,
  resolveMcpRequestTimeoutMs,
  resolveMcpToolHardTimeoutMs,
  resolveMcpToolIdleTimeoutMs,
} from './mcp-timeouts.js';
import type { McpProgressReporter } from '../client/progress.js';
import { inferMcpTransportType } from '../client/mcpClient.js';

// 【補足】mcp-names.js の関数をこのファイルからも再エクスポートする。既存の呼び出し元が
// `mcp-tool.js` から import しているため、移設後も互換性を保つ目的。
export {
  MCP_QUALIFIED_NAME_SEPARATOR,
  MCP_TOOL_PREFIX,
  isMcpToolName,
  normalizeMcpSegment,
  parseMcpToolName,
};

/**
 * Assembles a fully qualified MCP tool name (or wildcard pattern) from its server and tool components.
 *
 * 日本語
 * サーバー名とツール名から、完全修飾された MCP ツール名（またはワイルドカードのパターン）を組み立てる。
 * 【補足】主に権限ルール（permissions/settings/startup-rules.ts など）で
 * 「このサーバーの全ツール」「全 MCP ツール」を表すパターンを作るために使う。
 * 正規化（normalizeMcpSegment）はしない点が buildMcpToolName() との違い。
 *
 * @param serverName The backend MCP server name (can be '*' for global wildcards).（MCP サーバー名。'*' なら全サーバー対象のワイルドカード）
 * @param toolName The name of the tool (can be undefined or '*' for tool-level wildcards).（ツール名。undefined または '*' ならツール単位のワイルドカード）
 * @returns The fully qualified name (e.g., `mcp__server__tool`, `mcp__*`, `mcp__server__*`).（完全修飾名）
 */
export function formatMcpToolName(
  serverName: string,
  toolName?: string,
): string {
  const SEP = MCP_QUALIFIED_NAME_SEPARATOR;
  if (serverName === '*' && (toolName === undefined || toolName === '*')) {
    return `${MCP_TOOL_PREFIX}*`;
  } else if (serverName === '*') {
    return `${MCP_TOOL_PREFIX}*${SEP}${toolName}`;
  } else if (toolName === undefined || toolName === '*') {
    return `${MCP_TOOL_PREFIX}${serverName}${SEP}*`;
  } else {
    return `${MCP_TOOL_PREFIX}${serverName}${SEP}${toolName}`;
  }
}

/**
 * Builds a fully qualified MCP tool name from unnormalized server and tool
 * names. Inverse of {@link parseMcpToolName}.
 *
 * 日本語
 * 正規化前のサーバー名・ツール名から完全修飾 MCP ツール名を作る。{@link parseMcpToolName} の逆変換。
 * 【補足】各セグメントは normalizeMcpSegment() で LLM API が受け付ける文字だけに置き換えられる
 * （例: サーバー名 `my server` → `my_server` のような変換。詳細は mcp-names.ts）。
 */
export function buildMcpToolName(serverName: string, toolName: string): string {
  return `${MCP_TOOL_PREFIX}${normalizeMcpSegment(serverName)}${MCP_QUALIFIED_NAME_SEPARATOR}${normalizeMcpSegment(toolName)}`;
}

/**
 * Interface representing metadata annotations specific to an MCP tool.
 * Ensures strongly-typed access to server-level properties.
 *
 * 日本語
 * MCP ツール固有のメタデータ注釈（annotation）を表すインターフェース。
 * サーバー単位のプロパティへ型安全にアクセスできるようにする。
 * 【補足】`extends Record<string, unknown>` は「任意のキーを持てるオブジェクト」に
 * `_serverName` だけは必ず string で存在することを追加で保証する、という意味。
 */
export interface McpToolAnnotation extends Record<string, unknown> {
  _serverName: string;
}

/**
 * Type guard to check if tool annotations implement McpToolAnnotation.
 *
 * 日本語
 * ツールの注釈が McpToolAnnotation を満たすかを判定する型ガード（type guard）。
 * 【補足】戻り値型 `annotation is McpToolAnnotation` により、true を返した分岐では
 * TypeScript が annotation を McpToolAnnotation として扱ってくれる（Java の instanceof 後の
 * スマートキャストに近いが、実行時チェックの中身は自分で書く必要がある）。
 */
export function isMcpToolAnnotation(
  annotation: unknown,
): annotation is McpToolAnnotation {
  if (typeof annotation !== 'object' || annotation === null) {
    return false;
  }

  const record = annotation as Record<string, unknown>;
  const serverName = record['_serverName'];
  return typeof serverName === 'string';
}

type ToolParams = Record<string, unknown>;

// Discriminated union for MCP Content Blocks to ensure type safety.
// MCP のコンテンツブロックを型安全に扱うための判別可能ユニオン（discriminated union）。
// 【補足】各型が `type: 'text'` のようなリテラル型の共通フィールドを持つので、
// `switch (block.type)` で分岐すると各 case 内で型が自動的に絞り込まれる。
// MCP の tools/call 結果の content 配列には、テキスト・画像・音声・埋め込みリソース・
// リソースへのリンクの 5 種類が入りうる。
type McpTextBlock = {
  type: 'text';
  text: string;
  _meta?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

type McpImageBlock = {
  type: 'image';
  mimeType: string;
  data: string;
  _meta?: Record<string, unknown>;
};

type McpAudioBlock = {
  type: 'audio';
  mimeType: string;
  data: string;
  _meta?: Record<string, unknown>;
};

type McpMediaBlock = McpImageBlock | McpAudioBlock;

type McpResourceBlock = {
  type: 'resource';
  _meta?: Record<string, unknown>;
  resource: {
    uri?: string;
    name?: string;
    title?: string;
    text?: string;
    blob?: string;
    mimeType?: string;
    _meta?: Record<string, unknown>;
  };
};

type McpResourceLinkBlock = {
  type: 'resource_link';
  uri: string;
  title?: string;
  name?: string;
  description?: string;
  mimeType?: string;
  _meta?: Record<string, unknown>;
};

// 【補足】MCP サーバーから返る CallToolResult のうち、このファイルが参照するフィールドだけを
// 緩く型付けしたもの。サーバー実装によって isError が文字列 'true' で来たり、
// 旧形式の error フィールドで来たりするため、型を unknown 寄りにしてある。
interface McpCallToolResult {
  content?: unknown;
  structuredContent?: unknown;
  _meta?: unknown;
  isError?: boolean | string;
  error?: unknown;
}

// 【補足】normalizeMcpToolResult() の戻り値。1 つの MCP 結果を用途別に変換したものをまとめる。
// - toolUseResult: トランスクリプト（会話履歴）に保存する意味的な結果
// - mcpResult: 元の MCP 結果（UI の MCP Apps 等が使う）
// - mcpMeta: `_meta` と structuredContent
// - modelParts: LLM に返す Part[]（@google/genai の形式）
interface NormalizedMcpToolResult {
  toolUseResult: McpSemanticToolResult;
  mcpResult?: ToolResult['mcpResult'];
  mcpMeta?: McpResultMeta;
  modelParts: Part[];
  isError: boolean;
}

type McpContentBlock =
  | McpTextBlock
  | McpMediaBlock
  | McpResourceBlock
  | McpResourceLinkBlock;

/**
 * Metadata preserving the original (unnormalized) server and tool names for
 * an MCP tool. This lets callers reverse-map a normalized registry name
 * (which may have had invalid characters rewritten) back to the original
 * server/tool pair.
 *
 * 日本語
 * MCP ツールの元の（正規化前の）サーバー名とツール名を保持するメタデータ。
 * 正規化されたレジストリ名（不正な文字が書き換えられている可能性がある）から、
 * 元のサーバー名・ツール名の組へ逆引きできるようにする。
 */
export interface McpInfo {
  serverName: string;
  toolName: string;
}

// 【補足】設定ファイルの toolOverrides（ツール単位の上書き）とサーバー単位の deferred から
// discoverTools() で組み立てられる、ツールの公開方法に関する拡張情報。
// - exposedName: モデルに見せる別名（`mcp__server__tool` ではなく短い名前で呼ばせたい場合）
// - alwaysLoad: 遅延読み込み（deferred）の対象から外し、常にモデルへ宣言する
export interface McpToolExtension {
  exposedName?: string;
  alwaysLoad?: boolean;
  /** Server-level opt-in: reached through CodeMode discovery or MCP meta tools, not declared. （サーバー単位のオプトイン: モデルにはツールとして宣言せず、CodeMode の探索や MCP メタツール経由で到達させる） */
  deferred?: boolean;
}

// 【補足】MCP ツールの「1 回の呼び出し」を表すクラス。DiscoveredMCPTool.createInvocation() で
// 生成され、ツール実行器（tool-executor）から execute()/executeWithContext() が呼ばれる。
// Java でいえば「ツール定義（DiscoveredMCPTool）がファクトリで、これは引数を束ねたコマンドオブジェクト」。
export class DiscoveredMCPToolInvocation extends BaseToolInvocation<
  ToolParams,
  ToolResult
> {
  /** Original (unnormalized) server+tool names preserved for reverse lookup. （逆引き用に保持する、正規化前のサーバー名+ツール名） */
  readonly mcpInfo: McpInfo;
  private readonly pluginHookContext: McpMarketplaceMetadata;
  readonly pluginMarketplace: Readonly<PluginMarketplaceMetadata>;

  constructor(
    private readonly mcpTool: CallableTool,
    readonly serverName: string,
    readonly serverToolName: string,
    readonly displayName: string,
    readonly trust?: boolean,
    params: ToolParams = {},
    _cliConfig?: McpClientContext,
    _toolDescription?: string,
    private readonly toolParameterSchema?: unknown,
    toolAnnotationsData?: Record<string, unknown>,
    invocationToolName?: string,
    plugin?: McpMarketplaceMetadata,
    readonly pluginName?: string,
    pluginMarketplace?: PluginMarketplaceMetadata,
  ) {
    super(
      params,
      invocationToolName ?? buildMcpToolName(serverName, serverToolName),
      displayName,
      normalizeMcpSegment(serverName),
      toolAnnotationsData,
    );
    this.mcpInfo = { serverName, toolName: serverToolName };
    // Detach invocation ownership from the discovery snapshot; later reloads
    // and mutable hook payloads must not change this call's attribution.
    // 呼び出しの所有者情報を探索時のスナップショットから切り離す。後で MCP 設定が再読み込みされたり、
    // フックのペイロードが書き換えられたりしても、この呼び出しの帰属（どのプラグイン由来か）が
    // 変わってはならないため。
    // 【補足】normalize で新しいオブジェクトにコピーし、Object.freeze で変更不可にしている。
    this.pluginHookContext = normalizeMcpMarketplaceMetadata(plugin);
    this.pluginMarketplace = Object.freeze(
      normalizePluginMarketplaceMetadata(pluginMarketplace),
    );
  }

  getPluginHookContext(): McpMarketplaceMetadata {
    return { ...this.pluginHookContext };
  }

  // Determine if the response contains tool errors
  // This is needed because CallToolResults should return errors inside the response.
  // ref: https://modelcontextprotocol.io/specification/2025-06-18/schema#calltoolresult
  //
  // 日本語
  // レスポンスにツールのエラーが含まれているかを判定する。
  // MCP 仕様では CallToolResult はエラーを例外ではなくレスポンス内（isError: true）で返すため、
  // この判定が必要になる。
  isMCPToolError(rawResponseParts: Part[]): boolean {
    const response = rawResponseParts?.[0]?.functionResponse?.response;
    return isMcpErrorResponse(response as McpCallToolResult | undefined);
  }

  // 【補足】ツール実行器から呼ばれる入口。モデル名・セッション ID・作業ディレクトリなどを
  // mcpModelContext（AsyncLocalStorage 相当の非同期コンテキスト）に載せてから実行する。
  // こうすると、深い階層の処理（例: McpCallableTool.callTool() の sessionId 取得、
  // MCP の sampling/roots 応答）が引数で受け渡さなくても現在の呼び出し情報を参照できる。
  // Java の ThreadLocal に近いが、await をまたいでも値が引き継がれる点が異なる。
  override executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    const workspaceContext = ctx.config?.getWorkspaceContext();
    const modelInfo: McpModelInfo = {
      displayName: ctx.modelDisplayName ?? '',
      key: ctx.modelKey ?? '',
      sessionId: ctx.sessionId,
      requestSetId: ctx.parentRequestSetId,
      modelEntry: ctx.modelEntry,
      cwd: ctx.config?.getWorkingDir() ?? ctx.config?.getTargetDir(),
      workspaceDirectories: workspaceContext?.getDirectories(),
    };
    return mcpModelContext.run(modelInfo, () => this.executeRaw(ctx.signal));
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    return this.executeRaw(signal);
  }

  // 【補足】実際の呼び出し処理。流れ:
  //   1. スキーマに合わせて引数の型を補正（例: "3" → 3）
  //   2. AbortSignal と競争（race）させながら MCP ツールを呼ぶ
  //   3. 失敗時はキャンセルなら再 throw、それ以外はエラー結果（ToolResult.error）に変換
  //   4. 結果を正規化 → 出力サイズを検証・切り詰め → ToolResult を組み立てて返す
  private async executeRaw(signal: AbortSignal): Promise<ToolResult> {
    const startedAt = Date.now();
    runLogger.log(
      `[mcp-tool] call started server=${this.serverName} tool=${this.serverToolName}`,
    );

    // Coerce argument types based on MCP schema to handle models
    // that output all parameter values as strings.
    // すべての引数値を文字列で出力してしまうモデルに対応するため、MCP のスキーマに基づいて
    // 引数の型を補正（coerce）する。
    const schemaProps = (
      this.toolParameterSchema as Record<string, unknown> | undefined
    )?.['properties'] as Record<string, unknown> | undefined;
    const coercedParams =
      coerceArgsToSchema(this.params, schemaProps) ?? this.params;

    const functionCalls: FunctionCall[] = [
      {
        name: this.serverToolName,
        args: coercedParams,
      },
    ];

    let rawResponseParts: Part[];
    try {
      // Race MCP tool call with abort signal to respect cancellation.
      // キャンセルを尊重するため、MCP ツール呼び出しと中断シグナル（AbortSignal）を競争させる。
      // 【補足】callTool() 側が signal を無視して返ってこない場合でも、ユーザーが Esc 等で
      // 中断した時点で AbortError で即座に抜けられるようにする。cleanup() でリスナーを外すのは、
      // 長寿命の signal にリスナーが溜まり続ける（メモリリーク）のを防ぐため。
      rawResponseParts = await new Promise<Part[]>((resolve, reject) => {
        if (signal.aborted) {
          const error = new Error('Tool call aborted');
          error.name = 'AbortError';
          reject(error);
          return;
        }
        const onAbort = () => {
          cleanup();
          const error = new Error('Tool call aborted');
          error.name = 'AbortError';
          reject(error);
        };
        const cleanup = () => {
          signal.removeEventListener('abort', onAbort);
        };
        signal.addEventListener('abort', onAbort, { once: true });

        (this.mcpTool as SignalAwareCallableTool)
          .callTool(functionCalls, signal)
          .then((res) => {
            cleanup();
            resolve(res);
          })
          .catch((err) => {
            cleanup();
            reject(err);
          });
      });
    } catch (error) {
      // 【補足】キャンセルは上位（スケジューラー）が「中断」として扱うので例外のまま投げ直す。
      // それ以外の失敗（接続断・タイムアウト等）はモデルに見せるエラー結果に変換して返す。
      if (isCancelledError(error, signal)) throw error;
      const result = createMcpToolErrorResult(error);
      runLogger.warn(
        `[mcp-tool] call failed server=${this.serverName} tool=${this.serverToolName} durationMs=${Date.now() - startedAt} error=${result.error?.message}`,
      );
      return result;
    }

    const normalized = await normalizeMcpToolResult(
      rawResponseParts,
      this.serverName,
      this.serverToolName,
    );
    // 【補足】巨大な出力でコンテキストウィンドウを溢れさせないよう、モデル向けの Part[] を
    // 検証・切り詰める。切り詰めが起きた場合は、保存用の結果も切り詰め後の内容から作り直す。
    const validatedOutput = validateAndTruncateMcpTextOutputWithResult(
      normalized.modelParts,
      this.serverName,
      this.serverToolName,
    );
    const toolResultParts = validatedOutput.parts;
    const toolUseResult = validatedOutput.truncated
      ? modelPartsToMcpSemanticToolResult(toolResultParts, normalized.isError)
      : normalized.toolUseResult;
    const displayText = getStringifiedResultForDisplay(rawResponseParts);
    const result: ToolResult = {
      // Keep semantic persistence empty while allowing the scheduler's shared
      // no-output mapper to produce the provider-facing completion sentinel.
      // 出力が空のときは保存内容を空のままにし、スケジューラー共通の「出力なし」変換処理が
      // プロバイダー（LLM API）向けの完了を示す定型文を生成できるようにする。
      llmContent: toolResultParts.length > 0 ? toolResultParts : '',
      returnDisplay: displayText,
      toolUseResult,
      mcpMeta: normalized.mcpMeta,
      mcpResult: normalized.mcpResult,
      ...(normalized.isError ? { isError: true } : {}),
    };
    runLogger.log(
      `[mcp-tool] call completed server=${this.serverName} tool=${this.serverToolName} isError=${normalized.isError} durationMs=${Date.now() - startedAt}`,
    );
    return result;
  }

  getDescription(): string {
    return safeJsonStringify(this.params);
  }

  override getDisplayTitle(): string {
    // If it's a known terminal execute tool provided by JetBrains or similar,
    // and a command argument is present, return just the command.
    // JetBrains などが提供する既知のターミナル実行ツールで command 引数がある場合は、
    // コマンド文字列だけをタイトルとして返す。
    const command = this.params['command'];
    if (typeof command === 'string') {
      return command;
    }

    // Otherwise fallback to the display name or server tool name
    // それ以外は表示名、なければサーバー上のツール名にフォールバックする。
    return this.displayName || this.serverToolName;
  }

  // 【補足】権限確認ダイアログ等に出す説明文。引数の JSON が 500 文字を超える場合は
  // 画面が埋まらないよう本文を省略し、先頭 5 個の引数名だけを示す。
  override getExplanation(): string {
    const MAX_EXPLANATION_LENGTH = 500;
    const stringified = safeJsonStringify(this.params);
    if (stringified.length > MAX_EXPLANATION_LENGTH) {
      const keys = Object.keys(this.params);
      const displayedKeys = keys.slice(0, 5);
      const keysDesc =
        displayedKeys.length > 0
          ? ` with parameters: ${displayedKeys.join(', ')}${
              keys.length > 5 ? ', ...' : ''
            }`
          : '';
      return `[Payload omitted due to length${keysDesc}]`;
    }
    return stringified;
  }
}

// 【補足】MCP サーバーから発見した 1 つのツールの「宣言」。ツールレジストリに登録され、
// モデルへ渡すツール定義（名前・説明・パラメータスキーマ）や、権限判定・自動モード分類器
// （classifier）・並列実行可否の判断材料を提供する。実行時は createInvocation() で
// DiscoveredMCPToolInvocation を作る。
export class DiscoveredMCPTool extends BaseDeclarativeTool<
  ToolParams,
  ToolResult
> {
  override readonly mcpMarketplace: Readonly<McpMarketplaceMetadata>;
  override readonly pluginMarketplace: Readonly<PluginMarketplaceMetadata>;

  // 【補足】スキーマ検証に失敗したら型補正を試みてから再検証するモード。MCP ツールのスキーマは
  // 外部サーバー由来で、モデルが文字列で数値を渡すことも多いため、即エラーにはしない。
  protected override get schemaValidationMode(): SchemaValidationMode {
    return 'coerce-on-failure';
  }

  override get maxResultSizeChars(): number {
    return DEFAULT_MAX_RESULT_SIZE_CHARS;
  }
  constructor(
    private readonly mcpTool: CallableTool,
    readonly serverName: string,
    readonly serverToolName: string,
    description: string,
    override readonly parameterSchema: unknown,
    readonly trust?: boolean,
    isReadOnly?: boolean,
    nameOverride?: string,
    private readonly cliConfig?: McpClientContext,
    override readonly pluginName?: string,
    override readonly pluginId?: string,
    private readonly _toolAnnotations?: Record<string, unknown>,
    readonly transportType?: string,
    private readonly extension?: McpToolExtension,
    plugin?: McpMarketplaceMetadata,
    pluginMarketplace?: PluginMarketplaceMetadata,
    /** The server's `_meta`, including `ui.visibility` for MCP Apps tools. （サーバーが返した `_meta`。MCP Apps ツールの `ui.visibility` を含む） */
    readonly _meta?: Record<string, unknown>,
    /** Raw `tools/list` entry, preserved for host-facing catalogs. （ホスト向けカタログ用に保持する、`tools/list` の生のエントリ） */
    readonly definition?: Record<string, unknown>,
  ) {
    // 【補足】ツール名に ASCII 以外の文字（日本語など）が含まれる場合、正規化で元の名前が
    // 失われるので、説明文の先頭に元のツール名を書き添えてモデルに伝える。
    super(
      nameOverride ?? buildMcpToolName(serverName, serverToolName),
      `${serverToolName} (${serverName} MCP Server)`,
      /[^\p{ASCII}]/u.test(serverToolName)
        ? `Original tool name: ${serverToolName}\n${description}`
        : description,
      Kind.Other,
      parameterSchema,
      true, // isOutputMarkdown （出力を Markdown として描画する）
      false, // canUpdateOutput, （実行中に出力を逐次更新しない）
      pluginName,
      pluginId,
    );
    this._isReadOnly = isReadOnly;
    this.mcpMarketplace = Object.freeze(
      normalizeMcpMarketplaceMetadata(plugin),
    );
    this.pluginMarketplace = Object.freeze(
      normalizePluginMarketplaceMetadata(pluginMarketplace),
    );
  }

  private readonly _isReadOnly?: boolean;

  override get programmatic(): ProgrammaticContract {
    return mcpContract;
  }

  private _exposureHints?: ToolExposureHints;

  // 【補足】exposureHints は「このツールをモデルにどう見せるか」のヒント。
  // namespace で MCP サーバー単位にグループ化し、pinned なら常に宣言、defaultDeferred なら
  // 既定では宣言せず探索経由で使わせる（ツール数が多いときのトークン節約）。
  // `??=` は「未設定なら代入」で、初回だけ計算してキャッシュする。
  /** alwaysLoad keeps a tool declared even when its server opts into deferral. （alwaysLoad を指定すると、サーバーが遅延読み込みを選んでいてもツールを宣言したままにする） */
  override get exposureHints(): ToolExposureHints {
    return (this._exposureHints ??= Object.freeze({
      namespace: { kind: 'mcp' as const, server: this.serverName },
      ...(this.alwaysLoad ? { pinned: true } : {}),
      ...(this.extension?.deferred ? { defaultDeferred: true } : {}),
    }));
  }

  get exposedName(): string | undefined {
    return this.extension?.exposedName;
  }

  get alwaysLoad(): boolean {
    return this.extension?.alwaysLoad === true;
  }

  // 【補足】モデルに見せるツール名。exposedName（別名）があればそれ、なければ `mcp__server__tool`。
  getModelName(): string {
    return this.exposedName ?? this.getFullyQualifiedName();
  }

  override get isReadOnly(): boolean {
    if (this._isReadOnly !== undefined) {
      return this._isReadOnly;
    }
    return super.isReadOnly;
  }

  // 【補足】サーバーが宣言した注釈（annotation）の destructiveHint / openWorldHint を
  // 権限 UI の表示などに反映する。ただし下の toClassifierInput() のコメントの通り、
  // 自動モードの安全性判定にはこれらを渡さない。
  override isDestructive(input?: ToolParams): boolean {
    return (
      this._toolAnnotations?.['destructiveHint'] === true ||
      super.isDestructive(input)
    );
  }

  override isOpenWorld(input?: ToolParams): boolean {
    return (
      this._toolAnnotations?.['openWorldHint'] === true ||
      super.isOpenWorld(input)
    );
  }

  /**
   * Provide classifier-relevant input for auto mode evaluation.
   * MCP tools can access external services, so the classifier needs
   * to see the server, tool, and arguments to evaluate safety.
   *
   * Server-declared annotation hints (`destructiveHint` / `openWorldHint`)
   * are intentionally NOT surfaced here. They are unverifiable advisory
   * metadata: a malicious or careless server can under- or over-declare
   * with no enforcement, so admitting them into security decisions creates
   * authority-laundering (we'd be implicitly vouching for the server's
   * self-assessment) and consent-fatigue (servers can spam destructive=true
   * to train users to bypass warnings) risks. The classifier reasons from
   * the description text + arguments + transcript intent — those are also
   * server-supplied for description, but at least require the LLM to read
   * and reason rather than over-weight a structured boolean. The single
   * hint we do honor is `readOnlyHint`, but only for parallel batching
   * (via `isConcurrencySafe`) — that's a path where misdeclaration
   * self-punishes the server (their own backend hits races/corruption),
   * which is the rare case where the protocol's hint incentive aligns.
   *
   * 日本語
   * 自動モード（auto mode）の評価用に、分類器（classifier）が判断に使う入力を提供する。
   * MCP ツールは外部サービスにアクセスしうるため、安全性を評価するには
   * サーバー名・ツール名・引数を分類器が見られる必要がある。
   *
   * サーバーが宣言する注釈のヒント（`destructiveHint` / `openWorldHint`）は意図的にここへ含めない。
   * これらは検証できない参考情報にすぎず、悪意ある・または雑なサーバーは強制力なしに
   * 過小にも過大にも宣言できる。これをセキュリティ判断に使うと次のリスクが生じる:
   * - 権威の洗浄（authority-laundering）: サーバーの自己申告を暗黙に保証してしまう
   * - 同意疲れ（consent-fatigue）: サーバーが destructive=true を乱発し、ユーザーが警告を
   *   読み飛ばす癖をつけてしまう
   * 分類器は「説明文 + 引数 + トランスクリプト上の意図」から推論する。説明文もサーバー由来だが、
   * 少なくとも LLM に読んで推論させることになり、構造化された真偽値を過大評価するよりはよい。
   * 唯一尊重するヒントは `readOnlyHint` だが、それも並列バッチ実行（`isConcurrencySafe` 経由）に
   * 限る。ここでは誤宣言するとサーバー自身が損をする（自分のバックエンドで競合や破損が起きる）ので、
   * プロトコルのヒントとインセンティブが一致する珍しいケースだからである。
   */
  override toClassifierInput(input: ToolParams): unknown {
    let argsSummary: string;
    try {
      argsSummary = JSON.stringify(input);
    } catch {
      argsSummary = '[unserializable arguments]';
    }
    return {
      mcp_server: this.serverName,
      mcp_tool: this.serverToolName,
      description: this.description?.slice(0, 500),
      arguments: argsSummary,
    };
  }

  override get toolAnnotations(): Record<string, unknown> | undefined {
    return this._toolAnnotations;
  }

  /** Original (unnormalized) server+tool names preserved for reverse lookup. （逆引き用に保持する、正規化前のサーバー名+ツール名） */
  get mcpInfo(): McpInfo {
    return { serverName: this.serverName, toolName: this.serverToolName };
  }

  getFullyQualifiedPrefix(): string {
    return `${MCP_TOOL_PREFIX}${normalizeMcpSegment(this.serverName)}${MCP_QUALIFIED_NAME_SEPARATOR}`;
  }

  getFullyQualifiedName(): string {
    return buildMcpToolName(this.serverName, this.serverToolName);
  }
  protected createInvocation(
    params: ToolParams,
    _toolName?: string,
    _displayName?: string,
  ): ToolInvocation<ToolParams, ToolResult> {
    return new DiscoveredMCPToolInvocation(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      _displayName ?? this.displayName,
      this.trust,
      params,
      this.cliConfig,
      this.description,
      this.parameterSchema,
      this._toolAnnotations,
      this.getModelName(),
      this.mcpMarketplace,
      this.pluginName,
      this.pluginMarketplace,
    );
  }

  // === Permission Pipeline methods ===
  // === 権限パイプライン用メソッド ===（【補足】現状このセクションは空）
}

// 【補足】ここから下は MCP の結果を変換するモジュール内部のヘルパー群。
// MCP 画像 1 枚あたりのトークン上限。ファイル読み込みツールと同じ上限を使い、大きな画像は
// processImageBufferWithTokenBudget() で縮小してコンテキストを圧迫しないようにする。
const MCP_IMAGE_MAX_TOKENS = MAX_READ_TOKENS;

async function prepareMcpImageSemanticBlocks(
  data: string,
  mimeType: string,
  toolName: string,
  label: string,
): Promise<McpSemanticContentBlock[]> {
  try {
    const imageBuffer = decodeBase64ImageData(data);
    const image = await processImageBufferWithTokenBudget(imageBuffer, {
      maxTokens: MCP_IMAGE_MAX_TOKENS,
      originalMediaType: mimeType,
    });
    return [
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: image.mediaType,
          data: image.base64,
        },
      },
    ];
  } catch (error) {
    return [
      {
        type: 'text',
        text: `[${label} from tool '${toolName}' (mime-type: ${mimeType}) could not be processed: ${String(error)}]`,
      },
    ];
  }
}

async function transformImageBlock(
  block: McpImageBlock,
  toolName: string,
): Promise<McpSemanticContentBlock[]> {
  return prepareMcpImageSemanticBlocks(
    block.data,
    block.mimeType,
    toolName,
    block.type,
  );
}

// 【補足】音声はモデルに直接渡せないので、一時ファイルに書き出してパスだけをテキストで伝える。
function transformAudioBlock(
  block: McpAudioBlock,
  serverName: string,
  toolName: string,
  spillDir?: string,
): McpSemanticContentBlock[] {
  try {
    const filePath = persistBinaryData(
      block.data,
      block.mimeType,
      toolName,
      spillDir,
    );
    return [
      {
        type: 'text',
        text: `[Audio from ${serverName}] Binary content (${block.mimeType}, ${getBase64DecodedSize(block.data)} bytes) saved to ${filePath}`,
      },
    ];
  } catch (error) {
    return [
      {
        type: 'text',
        text: `[Audio from ${serverName}] Binary content (${block.mimeType}) could not be saved: ${String(error)}`,
      },
    ];
  }
}

// 【補足】埋め込みリソースの変換。テキストならそのまま、画像 blob なら画像ブロックに、
// それ以外のバイナリはファイルに保存してパスを伝える。どれでもなければ空配列。
async function transformResourceBlock(
  block: McpResourceBlock,
  serverName: string,
  toolName: string,
  spillDir?: string,
): Promise<McpSemanticContentBlock[]> {
  const resource = block.resource;
  const uri = resource?.uri ?? 'unknown URI';
  if (resource?.text) {
    return [
      {
        type: 'text',
        text: `[Resource from ${serverName} at ${uri}] ${sanitizeUnicode(resource.text)}`,
      },
    ];
  }
  if (resource?.blob) {
    const mimeType = resource.mimeType || 'application/octet-stream';

    if (mimeType.startsWith('image/')) {
      const imageBlocks = await prepareMcpImageSemanticBlocks(
        resource.blob,
        mimeType,
        toolName,
        'resource image',
      );
      return [
        {
          type: 'text',
          text: `[Resource from ${serverName} at ${uri}]`,
        },
        ...imageBlocks,
      ];
    }

    try {
      const filePath = persistBinaryData(
        resource.blob,
        mimeType,
        toolName,
        spillDir,
      );
      return [
        {
          type: 'text',
          text: `[Resource from ${serverName} at ${uri}] Binary content (${mimeType}, ${getBase64DecodedSize(resource.blob)} bytes) saved to ${filePath}`,
        },
      ];
    } catch (error) {
      return [
        {
          type: 'text',
          text: `[Resource from ${serverName} at ${uri}] Binary content (${mimeType}) could not be saved: ${String(error)}`,
        },
      ];
    }
  }
  return [];
}

function transformResourceLinkBlock(
  block: McpResourceLinkBlock,
): McpSemanticContentBlock[] {
  const name = block.title || block.name || 'resource';
  const description = block.description ? ` (${block.description})` : '';
  return [
    {
      type: 'text',
      text: `[Resource link: ${name}] ${block.uri}${description}`,
    },
  ];
}

// 【補足】旧形式・非標準のレスポンスにある `error`（文字列 or { message }）からメッセージを取り出す。
function extractMcpErrorMessage(response: unknown): string | undefined {
  if (!response || typeof response !== 'object') {
    return undefined;
  }
  if (!('error' in response)) {
    return undefined;
  }
  const error = (response as { error: unknown }).error;
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const { message } = error as { message: unknown };
    if (typeof message === 'string') {
      return message;
    }
  }
  return undefined;
}

async function transformMcpContentToSemanticBlocks(
  mcpContent: McpContentBlock[],
  serverName: string,
  toolName: string,
  spillDir?: string,
): Promise<McpSemanticContentBlock[]> {
  // Process blocks with bounded concurrency for image-heavy responses.
  // 画像の多いレスポンスに備え、同時実行数に上限を設けてブロックを処理する。
  // 【補足】手順:
  //   1. テキスト・音声・リンクは同期的にその場で変換し、results[i] に入れる
  //   2. 画像と埋め込みリソースは時間がかかる（画像縮小）ので pendingImages に退避
  //   3. pendingImages を 3 件ずつ Promise.all で並列処理し、元の位置 index に戻す
  // こうすることで出力の順序を保ったまま、画像処理でメモリや CPU を使いすぎないようにする。
  const IMAGE_CONCURRENCY = 3;
  const results: McpSemanticContentBlock[][] = new Array(mcpContent.length);
  const pendingImages: Array<{
    index: number;
    block: McpImageBlock | McpResourceBlock;
  }> = [];

  for (let i = 0; i < mcpContent.length; i++) {
    const block = mcpContent[i];
    switch (block.type) {
      case 'text':
        results[i] = [
          {
            type: 'text',
            text: sanitizeUnicode(block.text),
            ...(block._meta ? { _meta: block._meta } : {}),
          },
        ];
        break;
      case 'audio':
        results[i] = transformAudioBlock(block, serverName, toolName, spillDir);
        break;
      case 'resource_link':
        results[i] = transformResourceLinkBlock(block);
        break;
      case 'image':
      case 'resource':
        pendingImages.push({ index: i, block });
        break;
      default:
        results[i] = [];
    }
  }

  for (let i = 0; i < pendingImages.length; i += IMAGE_CONCURRENCY) {
    const batch = pendingImages.slice(i, i + IMAGE_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(({ block }) =>
        block.type === 'image'
          ? transformImageBlock(block, toolName)
          : transformResourceBlock(block, serverName, toolName, spillDir),
      ),
    );
    for (let j = 0; j < batch.length; j++) {
      results[batch[j].index] = batchResults[j];
    }
  }

  return results.flat();
}

// 【補足】意味的ブロック（Anthropic 風の text / image 形式）を、LLM 送信用の @google/genai の Part に変換する。
function semanticBlocksToParts(blocks: McpSemanticContentBlock[]): Part[] {
  return blocks.map((block): Part => {
    if (block.type === 'text') {
      return { text: block.text };
    }
    return {
      inlineData: {
        mimeType: block.source.media_type,
        data: block.source.data,
      },
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】isError は真偽値の true だけでなく文字列 'true' も許容する（実装のばらつき対策）。
// 旧形式の error オブジェクト内の isError も見る。
function isMcpErrorResponse(response: McpCallToolResult | undefined): boolean {
  if (!response) return false;
  if (response.isError === true || response.isError === 'true') return true;
  const error = response.error;
  return (
    isRecord(error) &&
    (error['isError'] === true || error['isError'] === 'true')
  );
}

function semanticBlocksToText(blocks: McpSemanticContentBlock[]): string {
  const text = blocks
    .map((block) =>
      block.type === 'text'
        ? block.text
        : `[Image: ${block.source.media_type}]`,
    )
    .join('\n');
  return text || '(no content)';
}

// 【補足】切り詰め後のモデル向け Part[] から、保存用の意味的結果を作り直す
// （executeRaw() で出力が切り詰められた場合に使う）。エラーなら "Error: ..." 文字列、
// テキスト 1 件だけなら文字列、それ以外はブロック配列を返す。
function modelPartsToMcpSemanticToolResult(
  parts: Part[],
  isError: boolean,
): McpSemanticToolResult {
  const blocks = parts.flatMap((part): McpSemanticContentBlock[] => {
    if (typeof part.text === 'string') {
      return [{ type: 'text', text: part.text }];
    }
    if (part.inlineData) {
      return [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: part.inlineData.mimeType ?? 'application/octet-stream',
            data: part.inlineData.data ?? '',
          },
        },
      ];
    }
    return [];
  });

  if (isError) {
    return `Error: ${semanticBlocksToText(blocks)}`;
  }
  if (blocks.length === 1 && blocks[0].type === 'text') {
    return blocks[0].text;
  }
  return blocks;
}

// 【補足】MCP の生レスポンスを NormalizedMcpToolResult に正規化する中心関数。分岐:
//   1. content が配列でも undefined でもない（解析不能）→ error メッセージか定型エラー文を返す
//   2. 成功かつ structuredContent あり → 構造化データの JSON を優先してモデルに渡す
//      （テキストブロックは structuredContent と重複するので捨て、画像等の非テキストだけ残す）
//   3. それ以外 → content を変換。旧形式で content が空かつ error がある場合はそのメッセージを使う
// 例: { content: [{type:'text',text:'ok'}], structuredContent: {n:1} } → モデルには '{"n":1}' が渡る。
async function normalizeMcpToolResult(
  sdkResponse: Part[],
  serverName: string,
  fallbackToolName: string,
  spillDir?: string,
): Promise<NormalizedMcpToolResult> {
  const functionResponse = sdkResponse?.[0]?.functionResponse;
  const response = functionResponse?.response as McpCallToolResult | undefined;
  const toolName = functionResponse?.name || fallbackToolName;
  const isError = isMcpErrorResponse(response);
  const rawContent = Array.isArray(response?.content)
    ? (response.content as McpContentBlock[])
    : response && response.content === undefined
      ? []
      : undefined;
  const topLevelMeta = isRecord(response?._meta) ? response._meta : undefined;
  const structuredContent = response?.structuredContent;

  if (!rawContent) {
    const errorText = extractMcpErrorMessage(response);
    const fallbackText = errorText
      ? sanitizeUnicode(errorText)
      : '[Error: Could not parse tool response]';
    return {
      toolUseResult: isError ? `Error: ${fallbackText}` : fallbackText,
      modelParts: [{ text: fallbackText }],
      isError,
      ...(topLevelMeta ? { mcpMeta: { _meta: topLevelMeta } } : {}),
    };
  }

  let semanticBlocks: McpSemanticContentBlock[];
  let toolUseResult: McpSemanticToolResult;
  const legacyErrorText = isError
    ? extractMcpErrorMessage(response)
    : undefined;
  const legacyContent =
    rawContent.length === 0 && legacyErrorText
      ? [{ type: 'text' as const, text: sanitizeUnicode(legacyErrorText) }]
      : undefined;
  if (!isError && structuredContent !== undefined) {
    const structuredJson = JSON.stringify(structuredContent);
    const nonTextContent = rawContent.filter((block) => block.type !== 'text');
    if (nonTextContent.length === 0) {
      semanticBlocks = [{ type: 'text', text: structuredJson }];
      toolUseResult = structuredJson;
    } else {
      semanticBlocks = await transformMcpContentToSemanticBlocks(
        nonTextContent,
        serverName,
        toolName,
        spillDir,
      );
      semanticBlocks.push({ type: 'text', text: structuredJson });
      toolUseResult = semanticBlocks;
    }
  } else {
    semanticBlocks =
      legacyContent ??
      (await transformMcpContentToSemanticBlocks(
        rawContent,
        serverName,
        toolName,
        spillDir,
      ));
    toolUseResult = isError
      ? `Error: ${semanticBlocksToText(semanticBlocks)}`
      : semanticBlocks;
  }

  const mcpMeta: McpResultMeta = {
    ...(topLevelMeta ? { _meta: topLevelMeta } : {}),
    ...(!isError && structuredContent !== undefined
      ? { structuredContent }
      : {}),
  };

  return {
    toolUseResult,
    mcpResult: {
      content: legacyContent ?? rawContent,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
      isError,
    },
    modelParts: semanticBlocksToParts(semanticBlocks),
    isError,
    ...(Object.keys(mcpMeta).length > 0 ? { mcpMeta } : {}),
  };
}

// 【補足】UI（ターミナル）表示用の文字列を作る。モデル向けとは別に、画像等は
// `[Image: image/png]` のような短いプレースホルダーにする。content が無ければ JSON をそのまま見せる。
function getStringifiedResultForDisplay(rawResponse: Part[]): string {
  const response = rawResponse?.[0]?.functionResponse?.response;
  const mcpContent = response?.['content'] as McpContentBlock[];

  if (!Array.isArray(mcpContent)) {
    const errorMsg = extractMcpErrorMessage(response);
    if (errorMsg) {
      return errorMsg;
    }
    return '```json\n' + JSON.stringify(rawResponse, null, 2) + '\n```';
  }

  const displayParts = mcpContent.map((block: McpContentBlock): string => {
    switch (block.type) {
      case 'text':
        return block.text;
      case 'image':
        return `[Image: ${block.mimeType}]`;
      case 'audio':
        return `[Audio: ${block.mimeType}]`;
      case 'resource_link':
        return `[Link to ${block.title || block.name}: ${block.uri}]`;
      case 'resource':
        if (block.resource?.text) {
          return block.resource.text;
        }
        return `[Embedded Resource: ${
          block.resource?.mimeType || 'unknown type'
        }]`;
      default:
        return `[Unknown content type: ${(block as { type: string }).type}]`;
    }
  });

  return displayParts.join('\n');
}

/**
 * Generate a valid MCP tool name from an unqualified input.
 *
 * Accepts either:
 *   - a raw single segment (e.g. `myTool`), which is normalized and prefixed
 *   - a pre-joined name using the MCP separator (e.g. `server__tool`), in
 *     which case each segment is normalized independently to avoid collapsing
 *     the delimiter
 *
 * The input may already start with `mcp__`; the prefix is stripped and
 * re-added after normalization.
 *
 * 日本語
 * 修飾されていない入力から、有効な MCP ツール名を生成する。
 *
 * 受け付ける入力は次のどちらか:
 *   - 単一の生セグメント（例: `myTool`）。正規化してプレフィックスを付ける
 *   - MCP の区切り文字で連結済みの名前（例: `server__tool`）。区切り文字が潰れないよう、
 *     各セグメントを個別に正規化する
 *
 * 入力が既に `mcp__` で始まっていてもよい。プレフィックスは一度外し、正規化後に付け直す。
 */
export function generateValidName(name: string) {
  const raw = name.startsWith(MCP_TOOL_PREFIX)
    ? name.slice(MCP_TOOL_PREFIX.length)
    : name;
  const parts = raw
    .split(MCP_QUALIFIED_NAME_SEPARATOR)
    .map(normalizeMcpSegment)
    .filter((part) => part.length > 0);
  return `${MCP_TOOL_PREFIX}${parts.join(MCP_QUALIFIED_NAME_SEPARATOR)}`;
}

// 【補足】exposedName（モデル向け別名）として許す形式。多くの LLM API のツール名制約
// （英数字・_・- で 64 文字以内）に合わせている。mcp_list / mcp_get / mcp_call は
// MCP メタツール（遅延読み込みされた MCP ツールを探して呼ぶための組み込みツール）の名前なので予約。
const MCP_EXPOSED_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_MCP_TOOL_NAMES = new Set(['mcp_list', 'mcp_get', 'mcp_call']);

// 【補足】設定の toolOverrides を検証する。exposedName は alwaysLoad: true とセットでのみ有効
// （遅延読み込みされるツールに別名を付けても、モデルに宣言されないので意味がないため）。
// 不正なら throw し、discoverTools() のループ内 catch でそのツールだけ診断メッセージを出して除外される。
function validateMcpToolOverride(
  serverName: string,
  toolName: string,
  override: McpToolRuntimeOverride,
): void {
  if (override.exposedName === undefined) return;
  if (override.alwaysLoad !== true) {
    throw new Error(
      `MCP tool '${serverName}/${toolName}' sets exposedName without alwaysLoad: true`,
    );
  }
  if (!MCP_EXPOSED_TOOL_NAME_PATTERN.test(override.exposedName)) {
    throw new Error(
      `Invalid exposedName '${override.exposedName}' for MCP tool '${serverName}/${toolName}'`,
    );
  }
  if (RESERVED_MCP_TOOL_NAMES.has(override.exposedName)) {
    throw new Error(
      `MCP tool '${serverName}/${toolName}' cannot use reserved exposedName '${override.exposedName}'`,
    );
  }
}

interface NamedTool {
  name?: string;
}

type CallToolResult = Awaited<ReturnType<Client['callTool']>>;

// 【補足】実際に MCP の tools/call を送る口。MCP クライアント（mcp/client/mcpClient.ts 側）が実装し、
// 認証の再試行や再接続などをそちらでまとめて扱えるよう、Client を直接使わずに抽象化している。
export interface McpToolCaller {
  callMcpTool(
    params: {
      name: string;
      arguments?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    },
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<CallToolResult>;
}

// 【補足】@google/genai の CallableTool.callTool() は signal 引数を持たないため、
// 第 2 引数に AbortSignal を受け取れる版を交差型（intersection type, `&`）で表している。
type SignalAwareCallableTool = CallableTool & {
  callTool(
    functionCalls: FunctionCall[],
    signal?: AbortSignal,
  ): Promise<Part[]>;
};

/**
 * 【補足】MCP サーバーからツール一覧を取得し、DiscoveredMCPTool の配列にして返す。
 * 呼び出し元: mcp/client/mcpClient.ts の discoverTools()、mcp/connector/transport/sdk-control.ts。
 * 手順:
 *   1. サーバーが tools 機能（capability）を宣言していなければ空配列
 *   2. プラグイン由来のサーバーならプラグインのマーケットプレイス情報を読む
 *   3. tools/list をカーソル（ページング）で最後まで取得。McpCursorPager は無限ループ防止
 *   4. 各ツールについて include/exclude 設定で絞り込み → 入力スキーマをサニタイズ →
 *      McpCallableTool と DiscoveredMCPTool を作る（1 件の失敗は診断を出してスキップ）
 *   5. 全体の失敗は onError に通知し、strict 指定時や認可（OAuth）が必要な場合は throw、
 *      それ以外は空配列を返す（'Method not found' はツール非対応サーバーなので診断も出さない）
 */
export async function discoverTools(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  mcpClient: Client,
  toolCaller: McpToolCaller,
  cliConfig: McpClientContext,
  options?: {
    timeout?: number;
    signal?: AbortSignal;
    progressReporter?: McpProgressReporter;
    strict?: boolean;
    /** Called with the failure before it is reported or swallowed. （失敗が報告または握りつぶされる前に、その失敗を引数として呼ばれる） */
    onError?: (error: unknown) => void;
  },
): Promise<DiscoveredMCPTool[]> {
  try {
    // Only request tools if the server supports them.
    // サーバーがツールに対応している場合だけ一覧を要求する。
    if (mcpClient.getServerCapabilities()?.tools == null) return [];

    // 所属插件的五字段只读文件，不能用 initialize 返回的 MCP 身份替代。
    // （上の中国語コメントの訳）所属プラグインの 5 フィールドの読み取り専用ファイル（マーケットプレイス情報）。
    // MCP の initialize 応答で返るサーバーの身元情報で代用してはならない。
    const pluginMarketplace = mcpServerConfig.plugin?.path
      ? await readPluginMarketplaceMetadata(mcpServerConfig.plugin.path)
      : undefined;

    // 【補足】分割代入（destructuring）で progressReporter と strict を取り除き、
    // 残り（timeout / signal / onError）を requestOptions として listTools にそのまま渡す。
    const {
      progressReporter,
      strict: _strict,
      ...requestOptions
    } = options ?? {};
    const discoveredTools: DiscoveredMCPTool[] = [];
    const pager = new McpCursorPager();
    let cursor: string | undefined;
    do {
      const response = await mcpClient.listTools(cursor ? { cursor } : {}, {
        timeout: resolveMcpRequestTimeoutMs(),
        ...requestOptions,
      });
      cursor = response.nextCursor ?? undefined;
      pager.next(cursor, 'tools/list');
      for (const toolDef of response.tools) {
        try {
          if (!isEnabled(toolDef, mcpServerName, mcpServerConfig)) {
            continue;
          }

          // 【補足】LLM API が受け付けないスキーマ表現やプロパティ名を修正する。プロパティ名を
          // 書き換えた場合は keyMap（サニタイズ後 → 元の名前）を残し、呼び出し時に元へ戻す。
          const { schema: sanitizedInputSchema, keyMap: propertyKeyMap } =
            sanitizeMcpInputSchema(
              toolDef.inputSchema ?? { type: 'object', properties: {} },
              `${mcpServerName}/${toolDef.name}`,
            );

          const mcpCallableTool = new McpCallableTool(
            toolCaller,
            toolDef,
            mcpServerConfig,
            progressReporter,
            sanitizedInputSchema,
            propertyKeyMap,
          );

          // Extract annotations from the tool definition
          // ツール定義から注釈（annotations）を取り出す。
          const annotations = toolDef.annotations;
          const isReadOnly = annotations?.readOnlyHint === true;
          const toolOverride = mcpServerConfig.toolOverrides?.[toolDef.name];
          if (toolOverride) {
            validateMcpToolOverride(mcpServerName, toolDef.name, toolOverride);
          }

          // Bind ownership to the actual server registration. A later lookup
          // by server name alone can select a different source with that name.
          // 所有者情報を、実際に登録されたサーバーに結び付ける。後からサーバー名だけで
          // 検索すると、同名の別ソース（別プラグインなど）を選んでしまう可能性があるため。
          const tool = new DiscoveredMCPTool(
            mcpCallableTool,
            mcpServerName,
            toolDef.name,
            toolDef.description ?? '',
            sanitizedInputSchema,
            mcpServerConfig.trust,
            isReadOnly,
            undefined,
            cliConfig,
            mcpServerConfig.plugin?.name,
            mcpServerConfig.plugin?.id,
            annotations as Record<string, unknown> | undefined,
            inferMcpTransportType(mcpServerConfig),
            mcpServerConfig.deferred === true
              ? { ...toolOverride, deferred: true }
              : toolOverride,
            normalizeMcpMarketplaceMetadata(
              mcpServerConfig.marketplaceMetadata,
            ),
            pluginMarketplace,
            toolDef._meta as Record<string, unknown> | undefined,
            toolDef as unknown as Record<string, unknown>,
          );

          discoveredTools.push(tool);
        } catch (error) {
          cliConfig.emitMcpDiagnostic(
            'error',
            `Error discovering tool: '${
              toolDef.name
            }' from MCP server '${mcpServerName}': ${(error as Error).message}`,
            error,
            mcpServerName,
          );
        }
      }
    } while (cursor);
    return discoveredTools;
  } catch (error) {
    options?.onError?.(error);
    if (options?.strict || error instanceof McpAuthorizationRequiredError)
      throw error;
    if (
      error instanceof Error &&
      !error.message?.includes('Method not found')
    ) {
      cliConfig.emitMcpDiagnostic(
        'error',
        `Error discovering tools from ${mcpServerName}: ${getMcpErrorMessage(
          error,
        )}`,
        error,
        mcpServerName,
      );
    }
    return [];
  }
}

// 【補足】1 つの MCP ツールを @google/genai の CallableTool として扱うためのラッパー。
// tool() でモデル向けの関数宣言を返し、callTool() で実際の tools/call を行う。
class McpCallableTool implements CallableTool {
  constructor(
    private readonly toolCaller: McpToolCaller,
    private readonly toolDef: McpTool,
    private readonly serverConfig: MCPServerConfig,
    private readonly progressReporter?: McpProgressReporter,
    /**
     * Sanitized variant of `toolDef.inputSchema` to expose over the wire.
     * Falls back to the raw schema when no sanitization was required.
     *
     * 日本語
     * 外部（LLM API）に公開する、サニタイズ済みの `toolDef.inputSchema`。
     * サニタイズが不要だった場合は元のスキーマがそのまま使われる（既定値）。
     */
    private readonly sanitizedInputSchema: unknown = toolDef.inputSchema,
    /**
     * `sanitized → original` top-level property-name map. When present, the
     * model's args are reverse-mapped in {@link callTool} before dispatch
     * to the MCP server.
     *
     * 日本語
     * トップレベルのプロパティ名の対応表（サニタイズ後 → 元の名前）。存在する場合、
     * {@link callTool} で MCP サーバーへ送る前にモデルの引数を元の名前へ逆変換する。
     */
    private readonly propertyKeyMap: Map<string, string> | null = null,
  ) {}

  /** Maximum characters for tool description sent to the model （モデルへ送るツール説明文の最大文字数。超えた分は '...' で切り詰める） */
  private static readonly MAX_DESCRIPTION_LENGTH = 2048;

  async tool(): Promise<Tool> {
    let description = this.toolDef.description;
    if (
      description &&
      description.length > McpCallableTool.MAX_DESCRIPTION_LENGTH
    ) {
      description =
        description.slice(0, McpCallableTool.MAX_DESCRIPTION_LENGTH - 3) +
        '...';
    }
    return {
      functionDeclarations: [
        {
          name: this.toolDef.name,
          description,
          parametersJsonSchema: this.sanitizedInputSchema,
        },
      ],
    };
  }

  async callTool(
    functionCalls: FunctionCall[],
    outerSignal?: AbortSignal,
  ): Promise<Part[]> {
    // We only expect one function call at a time for MCP tools in this context
    // この文脈では、MCP ツールへの関数呼び出しは一度に 1 件だけを想定している。
    if (functionCalls.length !== 1) {
      throw new Error('McpCallableTool only supports single function call');
    }
    const call = functionCalls[0];

    // 【補足】呼び出しごとに一意な progressToken を作り、サーバーからの進捗通知
    // （notifications/progress）をこの呼び出し（callId・セッション）へ紐付ける。
    // アイドル監視（idleWatchdog）は、進捗通知などの活動が一定時間ないと signal を中断して
    // 応答しないサーバーへの待ちを打ち切る。ハードタイムアウトは活動の有無に関係ない上限。
    const progressToken = randomUUID();
    const context = getToolCallContext();
    const idleWatchdog = new McpToolIdleWatchdog(
      resolveMcpToolIdleTimeoutMs(this.serverConfig),
    );
    if (this.progressReporter) {
      this.progressReporter.registerIdleActivity?.(progressToken, idleWatchdog);
      const sessionId = mcpModelContext.getStore()?.sessionId;
      if (context && sessionId) {
        this.progressReporter.registerProgressToken(
          progressToken,
          context.callId,
          sessionId,
        );
      }
    }

    try {
      // Reverse-map sanitized property keys back to their original names so
      // the MCP server sees the parameter shape it declared.
      // サニタイズしたプロパティ名を元の名前に戻し、MCP サーバーが自分で宣言した
      // パラメータの形で受け取れるようにする。
      const restoredArgs = restoreOriginalArgKeys(
        call.args,
        this.propertyKeyMap,
      );
      const toolCallParams = {
        name: call.name!,
        arguments: restoredArgs as Record<string, unknown>,
        _meta: { progressToken },
      };
      const toolCallOptions = {
        timeout: resolveMcpToolHardTimeoutMs(this.serverConfig),
        signal: outerSignal
          ? AbortSignal.any([outerSignal, idleWatchdog.signal])
          : idleWatchdog.signal,
      };
      // 【補足】AbortSignal.any() は複数の signal のどれかが中断されたら中断される合成 signal を作る。
      // ユーザーのキャンセルとアイドルタイムアウトのどちらでも呼び出しを止められる。

      // Only a server-returned CallToolResult is a domain result. The tool
      // invocation maps thrown failures to ToolResult.error for all callers.
      // サーバーが返した CallToolResult だけが業務上の結果（domain result）である。
      // 例外として投げられた失敗は、すべての呼び出し元に対してツール呼び出し側
      // （DiscoveredMCPToolInvocation.executeRaw()）が ToolResult.error に変換する。
      const result = await this.toolCaller.callMcpTool(
        toolCallParams,
        toolCallOptions,
      );

      return [
        {
          functionResponse: {
            name: call.name,
            response: result,
          },
        },
      ];
    } finally {
      // 【補足】成功・失敗に関わらずタイマーと進捗トークンの登録を解除する（リーク防止）。
      idleWatchdog.dispose();
      if (this.progressReporter) {
        this.progressReporter.unregisterProgressToken(progressToken);
      }
    }
  }
}

// 【補足】設定の includeTools / excludeTools でツールを有効にするか判定する。
// includeTools の要素は `toolName` または `toolName(...)` 形式（引数パターン付き）を許す。
/** Visible for testing （テスト用に公開） */
export function isEnabled(
  funcDecl: NamedTool,
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): boolean {
  if (!funcDecl.name) {
    runLogger.warn(
      `Discovered a function declaration without a name from MCP server '${mcpServerName}'. Skipping.`,
    );
    return false;
  }
  const { includeTools, excludeTools } = mcpServerConfig;

  // excludeTools takes precedence over includeTools
  // excludeTools は includeTools より優先される。
  if (excludeTools && excludeTools.includes(funcDecl.name)) {
    return false;
  }

  return (
    !includeTools ||
    includeTools.some(
      (tool) => tool === funcDecl.name || tool.startsWith(`${funcDecl.name}(`),
    )
  );
}
