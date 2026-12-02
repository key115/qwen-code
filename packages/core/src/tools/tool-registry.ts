/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, FunctionDeclaration } from '@google/genai';
import type {
  AnyDeclarativeTool,
  ToolResult,
  ToolResultDisplay,
  ToolInvocation,
} from './tools.js';
import { Kind, BaseDeclarativeTool, BaseToolInvocation } from './tools.js';
import { type Config, matchesAnyServerPattern } from '../config/config.js';
import { isMediaPolicyToolHiddenFromModel } from '../omni/policy/model-access.js';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { SendSdkMcpMessage } from './mcp-client.js';
import { removeMCPServerStatus } from './mcp-client.js';
import { McpClientManager } from './mcp-client-manager.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { parse } from 'shell-quote';
import { ToolErrorType } from './tool-error.js';
import { AGENT_HOST_TOOL_NAMES, ToolNames } from './tool-names.js';
import {
  MANAGED_RUNTIME_TOOL_NAMES,
  type ExecutionEnvironment,
} from '../services/execution-environment.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import type { EventEmitter } from 'node:events';
import { createDebugLogger } from '../utils/debugLogger.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { normalizePathEnvForWindows } from '../utils/windowsPath.js';
import type { ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import { normalizeMcpToolName } from '../utils/tool-name-utils.js';
import { CHARS_PER_TOKEN } from '../services/tokenEstimation.js';
import { getCurrentAgentChat } from '../agents/runtime/agent-context.js';
import type { LlmChat } from '../core/llm-chat.js';
import {
  buildExecDeclaration,
  getToolExposure,
  planCodeModeBindings,
  ToolMode,
  type CodeModeBindingPlan,
} from './code-mode.js';

// 【補足】このファイルの役割: セッションで使えるツールを一元管理する「ツールレジストリ」。
// - 組み込みツール、遅延生成（factory）ツール、外部コマンドで発見する DiscoveredTool、
//   MCP サーバーから発見する DiscoveredMCPTool を登録・取得・削除する。
// - モデルへ送る関数宣言（FunctionDeclaration）の一覧を作る（getFunctionDeclarations 系）。
//   その際、遅延ツール（shouldDefer）を隠す／表示する（reveal）状態や、tool_search で
//   スキーマ確認済みかどうか（reviewed declaration）を管理する。
// - Code Mode（exec ツールから JavaScript で各ツールを呼ぶモード）用の binding 計画も作る。
// 主な生成元は packages/core/src/config/config.ts の createToolRegistry()。
// 参照元は core/client.ts（宣言の送信）、core/coreToolScheduler.ts（実行時のツール取得）、
// tools/tool-search.ts・tools/tool-call.ts（遅延ツールの橋渡し）など多数。
// Java でいえば、DI コンテナのうち「ツール」部分を管理する Registry クラスに相当する。

// 【補足】外部発見ツールのパラメーター型（任意のキーと値を持つオブジェクト）。
type ToolParams = Record<string, unknown>;

/** Factory function for lazy tool instantiation via dynamic import. （動的 import によってツールを遅延生成するファクトリー関数。） */
export type ToolFactory = () => Promise<AnyDeclarativeTool>;

// 【補足】遅延ツールの一覧表示用の要約（起動時のリマインダー等で使う）。serverName は MCP ツールのみ。
export interface DeferredToolSummary {
  name: string;
  description: string;
  serverName?: string;
}

const debugLogger = createDebugLogger('TOOL_REGISTRY');

/**
 * What a deferred tool looked like when tool_search returned it: the parameter
 * contract its arguments were written against plus, for an MCP tool, the server
 * it belongs to. `tool_call` recomputes it and refuses a bridged call whose
 * live value differs (#11321); a direct call never reaches that comparison.
 *
 * The free-text `description` is deliberately excluded. Shipped deferred tools
 * rebuild it from mutable state on every `schema` access — `WebSearchTool`
 * interpolates the current month/year and `ReadFileTool` the effective input
 * modalities — intentionally, so a long-lived `qwen serve`/ACP process is not
 * stale across a month boundary or a mid-session `/model` switch. Hashing that
 * prose made an unchanged tool's fingerprint drift and refuse a legitimate call
 * whose parameters still matched the reviewed schema.
 *
 * 日本語
 * tool_search が返した時点での遅延ツールの姿: 引数が書かれた根拠であるパラメーター契約と、
 * MCP ツールであれば所属するサーバー。`tool_call` はこれを再計算し、現在値が異なる橋渡し呼び出しを
 * 拒否する（#11321）。直接呼び出しはこの比較に到達しない。
 *
 * 自由記述の `description` は意図的に除外している。出荷済みの遅延ツールは `schema` にアクセスする
 * たびに可変の状態から説明文を作り直す — `WebSearchTool` は現在の年月を、`ReadFileTool` は有効な
 * 入力モダリティを埋め込む — これは意図的で、長時間動く `qwen serve`/ACP プロセスが月をまたいだり
 * セッション途中で `/model` を切り替えたりしても古くならないようにするため。その文章をハッシュに
 * 含めていたときは、変化していないツールの指紋がずれ、パラメーターが確認済みスキーマと一致したままの
 * 正当な呼び出しを拒否してしまっていた。
 *
 * 【補足】指紋の形式は「サーバー名 NUL 宣言名 NUL パラメーター JSON Schema の JSON 文字列」。
 * tool-call.ts の resolveDeferredToolCall() と、下の recordReviewedDeclaration() で使われる。
 */
export function deferredDeclarationFingerprint(
  tool: AnyDeclarativeTool,
): string {
  const server = tool instanceof DiscoveredMCPTool ? tool.serverName : '';
  const schema = tool.schema;
  return `${server}\u0000${schema.name ?? tool.name}\u0000${JSON.stringify(
    schema.parametersJsonSchema,
  )}`;
}

// 【補足】外部コマンドで発見したツール（DiscoveredTool）の 1 回分の実行。
// 設定の toolCallCommand を子プロセスとして起動し、引数をツール名として渡し、
// パラメーターを JSON で標準入力に書き込む。標準出力を結果として返す。
class DiscoveredToolInvocation extends BaseToolInvocation<
  ToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    private readonly toolName: string,
    params: ToolParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return safeJsonStringify(this.params);
  }

  async execute(
    _signal: AbortSignal,
    _updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    const callCommand = this.config.getToolCallCommand()!;
    // The user-configured tool-call command is a child process launched on the
    // agent's behalf, so it must not inherit Qwen-internal daemon secrets.
    // Passing `env` explicitly loses the native inheritance that resolved
    // Windows' case-insensitive PATH keys, so normalize as the shell and MCP
    // spawn sites do (a no-op off win32).
    //
    // 日本語
    // ユーザーが設定したツール呼び出しコマンドはエージェントに代わって起動される子プロセスなので、
    // Qwen 内部の daemon 用の秘密情報を引き継いではならない。`env` を明示的に渡すと、Windows の
    // 大文字小文字を区別しない PATH キーを解決してくれていたネイティブの継承が失われるので、
    // シェルや MCP の起動箇所と同じく正規化する（win32 以外では何もしない）。
    // 【補足】`getToolCallCommand()!` の `!` は非 null アサーションで、「ここでは undefined でない」と
    // コンパイラーに伝える（実行時チェックはしない）。DiscoveredTool はこのコマンドが設定されている
    // 場合にだけ登録されるため。
    const child = spawn(callCommand, [this.toolName], {
      env: normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
    });
    child.stdin.write(JSON.stringify(this.params));
    child.stdin.end();

    let stdout = '';
    let stderr = '';
    let error: Error | null = null;
    let code: number | null = null;
    let signal: NodeJS.Signals | null = null;

    // 【補足】子プロセスの 'close' イベント（stdout/stderr も閉じた後に発火）まで待つ。
    // イベントリスナー方式のコールバック API を Promise で包んで await できるようにしている。
    // 'error' では resolve せず、close を待ってから error を見て判定する。
    await new Promise<void>((resolve) => {
      const onStdout = (data: Buffer) => {
        stdout += data?.toString();
      };

      const onStderr = (data: Buffer) => {
        stderr += data?.toString();
      };

      const onError = (err: Error) => {
        error = err;
      };

      const onClose = (
        _code: number | null,
        _signal: NodeJS.Signals | null,
      ) => {
        code = _code;
        signal = _signal;
        cleanup();
        resolve();
      };

      const cleanup = () => {
        child.stdout.removeListener('data', onStdout);
        child.stderr.removeListener('data', onStderr);
        child.removeListener('error', onError);
        child.removeListener('close', onClose);
        if (child.connected) {
          child.disconnect();
        }
      };

      child.stdout.on('data', onStdout);
      child.stderr.on('data', onStderr);
      child.on('error', onError);
      child.on('close', onClose);
    });

    // if there is any error, non-zero exit code, signal, or stderr, return error details instead of stdout
    // エラー、0 以外の終了コード、シグナル、stderr 出力のいずれかがあれば、stdout の代わりにエラー詳細を返す。
    if (error || code !== 0 || signal || stderr) {
      const llmContent = [
        `Stdout: ${stdout || '(empty)'}`,
        `Stderr: ${stderr || '(empty)'}`,
        `Error: ${error ?? '(none)'}`,
        `Exit Code: ${code ?? '(none)'}`,
        `Signal: ${signal ?? '(none)'}`,
      ].join('\n');
      return {
        llmContent,
        returnDisplay: llmContent,
        error: {
          message: llmContent,
          type: ToolErrorType.DISCOVERED_TOOL_EXECUTION_ERROR,
        },
      };
    }

    return {
      llmContent: stdout,
      returnDisplay: stdout,
    };
  }
}

// 【補足】設定の toolDiscoveryCommand をプロジェクトルートで実行して見つかったツール。
// 説明文に「どのコマンドで発見・実行されるか」を追記してモデルに伝える（文字列はプロンプトの一部）。
// 発見処理は下の ToolRegistry.discoverAndRegisterToolsFromCommand() で行う。
export class DiscoveredTool extends BaseDeclarativeTool<
  ToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    name: string,
    override readonly description: string,
    override readonly parameterSchema: Record<string, unknown>,
  ) {
    const discoveryCmd = config.getToolDiscoveryCommand()!;
    const callCommand = config.getToolCallCommand()!;
    description += `

This tool was discovered from the project by executing the command \`${discoveryCmd}\` on project root.
When called, this tool will execute the command \`${callCommand} ${name}\` on project root.
Tool discovery and call commands can be configured in project or user settings.

When called, the tool call command is executed as a subprocess.
On success, tool output is returned as a json string.
Otherwise, the following information is returned:

Stdout: Output on stdout stream. Can be \`(empty)\` or partial.
Stderr: Output on stderr stream. Can be \`(empty)\` or partial.
Error: Error or \`(none)\` if no error was reported for the subprocess.
Exit Code: Exit code or \`(none)\` if terminated by signal.
Signal: Signal number or \`(none)\` if no signal was received.
`;
    super(
      name,
      name,
      description,
      Kind.Other,
      parameterSchema,
      false, // isOutputMarkdown （出力を Markdown として表示しない）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
    );
  }

  protected createInvocation(
    params: ToolParams,
  ): ToolInvocation<ToolParams, ToolResult> {
    return new DiscoveredToolInvocation(this.config, this.name, params);
  }
}

// 【補足】ツールレジストリ本体。1 セッション（またはサブエージェント）ごとに 1 つ作られる。
// 内部状態:
// - tools: 実体化済みツール（名前 → ツール）
// - factories / inflight: 遅延生成用のファクトリーと、生成中の Promise（二重生成防止）
// - revealedDeferred / pinnedDeferredReveals / permissionDeferred: 遅延ツールの表示状態
// - reviewedDeferredDeclarations / reviewedDeclarationsByChat: tool_search で確認済みのスキーマ指紋
// - mcpClientManager: MCP サーバーとの接続・ツール発見を担当
export class ToolRegistry {
  // The tools keyed by tool name as seen by the LLM.
  // LLM から見えるツール名をキーにしたツール一覧。
  private tools: Map<string, AnyDeclarativeTool> = new Map();
  private mcpAppTools = new Map<string, DiscoveredMCPTool>();
  // Lazy tool factories keyed by tool name — resolved on first use.
  // ツール名をキーにした遅延生成ファクトリー — 初回使用時に解決される。
  private factories: Map<string, ToolFactory> = new Map();
  // In-flight factory promises — ensures concurrent ensureTool() calls for the
  // same name share one promise instead of running the factory multiple times.
  // 実行中のファクトリーの Promise — 同じ名前に対する ensureTool() の同時呼び出しが、
  // ファクトリーを複数回実行せずに 1 つの Promise を共有するようにする。
  private inflight: Map<string, Promise<AnyDeclarativeTool | undefined>> =
    new Map();
  // Deferred tools promoted into the declaration list by session setup,
  // compatibility replay, or an explicit runtime flow.
  // セッションのセットアップ、互換性のための再生（replay）、または明示的な実行時フローによって
  // 宣言リストへ昇格させた遅延ツール。
  private revealedDeferred: Set<string> = new Set();
  // Reveals that are session setup rather than transient runtime state (see
  // pinDeferredToolReveal): they survive the `/clear` reset that
  // intentionally drops transient reveals so the new session starts clean.
  // 一時的な実行時状態ではなく、セッションのセットアップとしての表示（pinDeferredToolReveal を参照）。
  // これらは `/clear` のリセットを生き残る。`/clear` は新しいセッションをきれいに始めるため、
  // 一時的な表示を意図的に捨てる。
  private pinnedDeferredReveals: Set<string> = new Set();
  // Fingerprint of each tool as tool_search last returned it into the current
  // history. tool_call refuses a hidden tool with no entry, so an entry is the
  // claim "the model has this schema in context": history replacement rebuilds
  // it from surviving tool_search results (#12569). It survives tool
  // removal: a disconnect does not take the schema out of history, and a
  // reconnect is compared by fingerprint, so an identical republish still
  // matches while a changed one asks for a fresh review.
  //
  // 日本語
  // tool_search が現在の履歴に最後に返したときの各ツールの指紋。tool_call は項目の無い隠れた
  // ツールを拒否するので、項目があることは「モデルはこのスキーマをコンテキストに持っている」という
  // 主張になる: 履歴の置き換え時には、残っている tool_search の結果からこれを再構築する（#12569）。
  // ツールが削除されても項目は残る: 切断しても履歴からスキーマは消えず、再接続時は指紋で比較される
  // ので、同一内容の再公開はそのまま一致し、変更されたものは改めての確認を求める。
  // 【補足】reviewedDeclarationsByChat は、チャット（サブエージェントごとの LlmChat）単位で
  // 確認状態を分けて持つための WeakMap（チャットが破棄されれば自動で消える）。
  private reviewedDeferredDeclarations: Map<string, string> = new Map();
  private reviewedDeclarationsByChat = new WeakMap<
    LlmChat,
    Map<string, string>
  >();
  private codeModeCollisionWarnings = new Set<string>();
  // Built-in tools demoted to deferred by an active `settings.tools.eager`
  // allowlist (#9827, #10075). They are fully registered — listed
  // in `/tools`, discoverable via ToolSearch, callable through ToolCall and
  // the normal approval flow — but their schemas are kept out of the eager
  // model request exactly like `shouldDefer=true` tools. Unlike ordinary
  // deferred tools they are never auto-revealed by the budget preload:
  // re-adding their schemas at startup would defeat the allowlist's
  // schema-shrink purpose (#9827).
  //
  // 日本語
  // 有効な `settings.tools.eager` 許可リストによって遅延ツールへ格下げされた組み込みツール
  // （#9827、#10075）。完全に登録されており — `/tools` に表示され、ToolSearch で発見でき、
  // ToolCall と通常の承認フローで呼び出せる — が、スキーマは `shouldDefer=true` のツールと全く同じく
  // 最初のモデルリクエストから外される。通常の遅延ツールと違い、予算による事前読み込み（preload）で
  // 自動表示されることは決してない: 起動時にスキーマを再追加すると、スキーマを小さくするという
  // 許可リストの目的が損なわれるため（#9827）。
  private permissionDeferred: Set<string> = new Set();
  private config: Config;
  private mcpClientManager: McpClientManager;

  constructor(
    config: Config,
    eventEmitter?: EventEmitter,
    sendSdkMcpMessage?: SendSdkMcpMessage,
  ) {
    this.config = config;
    // options-bag
    // ctor; previously 7 positional args with `undefined, undefined`
    // sentinels for `healthConfig` / `budgetConfig`. `pool` is
    // forwarded from Config (set by daemon-mode QwenAgent in
    // `newSessionConfig`); when undefined the manager keeps its previous
    // per-session spawn behavior, when defined non-SDK MCP discovery
    // goes through `pool.acquire` so N sessions in the same workspace
    // share one transport per unique server config.
    //
    // 日本語
    // オプションオブジェクト形式のコンストラクター。以前は位置引数 7 個で、`healthConfig` /
    // `budgetConfig` に `undefined, undefined` という番兵値を渡していた。`pool` は Config から
    // 転送される（daemon モードの QwenAgent が `newSessionConfig` で設定する）。undefined なら
    // マネージャーは従来どおりセッションごとにプロセスを起動し、定義されていれば SDK 以外の MCP
    // 発見は `pool.acquire` を経由するので、同じワークスペースの N 個のセッションが、一意な
    // サーバー設定ごとに 1 つのトランスポートを共有する。
    this.mcpClientManager = new McpClientManager(this.config, this, {
      eventEmitter,
      sendSdkMcpMessage,
      pool: this.config.getMcpTransportPool(),
    });
  }

  // Stable declaration order keeps the serialized tools block independent of
  // async registration history (MCP discovery, reconnects, deferred reveals).
  // 安定した宣言順序にすることで、シリアライズしたツールブロックが非同期の登録履歴
  // （MCP 発見、再接続、遅延ツールの表示）に左右されなくなる。
  // 【補足】ツールブロックが毎回同じ順序になると、プロンプトキャッシュ（prefix cache）が効きやすい。
  private static compareToolsByDeclarationName(
    a: AnyDeclarativeTool,
    b: AnyDeclarativeTool,
  ): number {
    const aName = a.schema.name ?? a.name;
    const bName = b.schema.name ?? b.name;
    const byName = aName.localeCompare(bName);
    if (byName !== 0) return byName;
    return a.displayName.localeCompare(b.displayName);
  }

  // 【補足】Code Mode 用の比較関数。localeCompare（ロケール依存）ではなく、コード単位の
  // 単純な大小比較で順序を決める（環境のロケールに左右されない決定的な順序にするため）。
  private static compareCodeModeTools(
    a: AnyDeclarativeTool,
    b: AnyDeclarativeTool,
  ): number {
    const aName = a.schema.name ?? a.name;
    const bName = b.schema.name ?? b.name;
    if (aName !== bName) return aName < bName ? -1 : 1;
    return a.displayName < b.displayName
      ? -1
      : a.displayName > b.displayName
        ? 1
        : 0;
  }

  /**
   * Returns true when Config disables `name` or the Host profile withholds it,
   * in which case tool registration will skip it. This is
   * the chokepoint for the daemon mutation route at `POST /workspace/
   * tools/:name/enable {enabled:false}`; both
   * built-ins and MCP-discovered tools flow through `registerTool`, so
   * gating here covers every registration path.
   *
   * 日本語
   * Config が `name` を無効化しているか、ホスト（Host）プロファイルがそれを提供しない場合に true を
   * 返し、その場合ツール登録はそれをスキップする。ここは daemon の変更ルート
   * `POST /workspace/tools/:name/enable {enabled:false}` の関所（chokepoint）である。組み込みツールも
   * MCP で発見したツールも `registerTool` を通るので、ここでゲートすればすべての登録経路をカバーできる。
   *
   * 【補足】判定順: (1) agent-host セッションでは AGENT_HOST_TOOL_NAMES 以外を無効、
   * (2) 無効化リストに名前または別名が完全一致すれば無効、(3) MCP ツール（mcp__ で始まる）なら
   * 無効化リスト側の名前を normalizeMcpToolName で正規化してから比較する。
   */
  private isToolDisabled(
    name: string,
    aliases: readonly string[] = [],
  ): boolean {
    if (
      this.config.getSessionSourceType?.() === 'agent-host' &&
      !AGENT_HOST_TOOL_NAMES.includes(name)
    ) {
      return true;
    }
    const disabledTools = this.config.getDisabledTools();
    const hasExactMatch =
      disabledTools.has(name) ||
      aliases.some((alias) => disabledTools.has(alias));
    if (hasExactMatch || !name.startsWith('mcp__')) {
      return hasExactMatch;
    }

    for (const disabledName of disabledTools) {
      if (normalizeMcpToolName(disabledName) === name) {
        return true;
      }
    }
    return false;
  }

  /**
   * The permission aliases a registered tool advertises (the exact raw
   * identity followed by the MCP legacy spelling, as
   * `DiscoveredMCPTool.permissionAliases` publishes), or `undefined` for
   * tools that advertise none. Permission matchers thread these so a rule
   * written in a legacy spelling still reaches the tool it names (#10199).
   *
   * 日本語
   * 登録済みツールが公開している権限用の別名（`DiscoveredMCPTool.permissionAliases` が公開するとおり、
   * 正確な生の識別名の後に MCP の旧綴りが続く）。何も公開しないツールでは `undefined`。
   * 権限の照合処理はこれを受け渡し、旧綴りで書かれたルールでも対象のツールに届くようにする（#10199）。
   */
  getPermissionAliases(name: string): readonly string[] | undefined {
    const tool = this.tools.get(name);
    if (!(tool instanceof DiscoveredMCPTool)) return undefined;
    const aliases = tool.permissionAliases;
    return aliases.length ? aliases : undefined;
  }

  /**
   * A Managed session never runs a tool's side effect in the host process,
   * so its registry takes no tool from any path, including tools registered
   * after the session starts (image generation, workflows, advisor).
   *
   * 日本語
   * Managed セッションはツールの副作用をホストプロセスで決して実行しないので、そのレジストリは
   * どの経路からもツールを受け付けない。セッション開始後に登録されるツール（画像生成、
   * ワークフロー、advisor）も同様。
   * 【補足】Managed セッションでは、ツールは別の Runtime ワーカー側で実行される
   * （registerRuntimeBackedFactory で登録されたものだけが例外）。
   */
  private refusesHostTools(): boolean {
    return this.config.getSessionExecutionEngine?.() === 'managed';
  }

  // 【補足】Managed セッションでホストのツールを拒否すべきなら、ログを出して true を返す。
  private refusesHostTool(name: string): boolean {
    if (!this.refusesHostTools()) return false;
    debugLogger.info(
      `Tool "${name}" skipped: a Managed session has no host tools.`,
    );
    return true;
  }

  /**
   * The producer-carried identity of an MCP tool (`serverName` /
   * `serverToolName`), or `undefined` for non-MCP tools. Permission matchers
   * prefer this over re-deriving the boundary from a flattened
   * `mcp__<server>__<tool>` rendering, which cannot tell `foo` from `foo_`.
   *
   * 日本語
   * MCP ツールが生成元から持ち運んでいる識別情報（`serverName` / `serverToolName`）。MCP 以外の
   * ツールでは `undefined`。権限の照合処理は、平坦化した `mcp__<server>__<tool>` 表記から境界を
   * 導き直すよりもこちらを優先する。平坦化した表記では `foo` と `foo_` を区別できないため。
   */
  getMcpToolIdentity(
    name: string,
  ): { serverName: string; serverToolName: string } | undefined {
    const tool = this.tools.get(name);
    if (tool instanceof DiscoveredMCPTool) {
      return {
        serverName: tool.serverName,
        serverToolName: tool.serverToolName,
      };
    }
    return undefined;
  }

  // 【補足】登録済みのすべての MCP ツールの識別情報。モデルに見えないアプリ専用ツール
  // （mcpAppTools）も含め、[サーバー名, ツール名] の JSON 文字列をキーに重複を除く。
  getMcpToolIdentities(): Array<{
    serverName: string;
    serverToolName: string;
  }> {
    const tools = new Map(this.mcpAppTools);
    for (const tool of this.tools.values()) {
      if (tool instanceof DiscoveredMCPTool) {
        tools.set(JSON.stringify([tool.serverName, tool.serverToolName]), tool);
      }
    }
    return Array.from(tools.values(), ({ serverName, serverToolName }) => ({
      serverName,
      serverToolName,
    }));
  }

  /**
   * Registers a tool definition.
   *
   * 日本語
   * ツール定義を登録する。
   * 【補足】処理の流れ: Managed セッションの拒否 → 無効化チェック → 名前衝突の処理（MCP なら
   * サーバー名で修飾した名前に改名）→ 改名後の名前で再度無効化チェック → 同梱 UI サーバーなら
   * このセッションの Config で作り直す → アプリ向け可視なら mcpAppTools に記録 →
   * モデル向け可視なら tools に登録。
   * @param tool - The tool object containing schema and execution logic. （スキーマと実行ロジックを持つツールオブジェクト。）
   */
  registerTool(tool: AnyDeclarativeTool): void {
    if (this.refusesHostTool(tool.name)) return;
    if (
      this.isToolDisabled(
        tool.name,
        tool instanceof DiscoveredMCPTool ? tool.disabledToolAliases : [],
      )
    ) {
      debugLogger.info(
        `Tool "${tool.name}" skipped: disabled for this session.`,
      );
      return;
    }
    // A name collision can happen against either the eager `tools` map
    // (already-instantiated tools) or the lazy `factories` map (registered
    // but not yet constructed — `structured_output` lives here when
    // `--json-schema` is set, but the same is true for every other lazy
    // built-in). Without considering factories, an MCP server registering
    // a tool with a name that shadows a built-in factory would silently
    // win: `tools.has(name)` returns false, no rename happens, then the
    // first `ensureTool(name)` resolves from `tools` and the factory is
    // discarded. For MCP tools we resolve this by appending the server-
    // qualified suffix; for other internal callers we keep the existing
    // overwrite-with-warning behaviour for parity with the eager-only
    // path.
    //
    // 日本語
    // 名前の衝突は、即時の `tools` マップ（生成済みのツール）と遅延の `factories` マップ
    // （登録済みだがまだ生成されていない — `--json-schema` 指定時の `structured_output` はここにあるが、
    // 他のすべての遅延組み込みツールも同じ）のどちらに対しても起こりうる。factories を考慮しないと、
    // 組み込みのファクトリーを覆い隠す名前のツールを MCP サーバーが登録したとき、黙ってそちらが勝つ:
    // `tools.has(name)` が false を返すので改名されず、最初の `ensureTool(name)` が `tools` から
    // 解決してファクトリーは捨てられる。MCP ツールはサーバーで修飾した接尾辞を付けて解決し、
    // それ以外の内部の呼び出し側では、即時のみの経路と揃えるため、既存の「警告して上書き」の
    // 振る舞いを保つ。
    const collidesWithEager = this.tools.has(tool.name);
    const collidesWithFactory = this.factories.has(tool.name);
    if (collidesWithEager || collidesWithFactory) {
      if (tool instanceof DiscoveredMCPTool) {
        tool = tool.asFullyQualifiedTool();
      } else {
        debugLogger.warn(
          `Tool with name "${tool.name}" is already registered. Overwriting.`,
        );
      }
    }
    // Re-check the disabled set against
    // the FINAL registration name. Without this, an MCP tool that
    // collides with a lazy factory and gets renamed via
    // `asFullyQualifiedTool()` (e.g. `structured_output` →
    // `mcp__server__structured_output`) would slip past the up-front
    // `isToolDisabled(tool.name)` gate above when the operator
    // disabled the renamed-and-exposed name. Re-evaluating after the
    // rename closes that hole.
    //
    // 日本語
    // 「最終的な」登録名で無効化集合を再確認する。これが無いと、遅延ファクトリーと衝突して
    // `asFullyQualifiedTool()` で改名された MCP ツール（例: `structured_output` →
    // `mcp__server__structured_output`）は、運用者が改名後に公開される名前を無効化していても、
    // 上の事前の `isToolDisabled(tool.name)` ゲートをすり抜けてしまう。改名後に再評価することで
    // その穴を塞ぐ。
    if (
      this.isToolDisabled(
        tool.name,
        tool instanceof DiscoveredMCPTool ? tool.disabledToolAliases : [],
      )
    ) {
      debugLogger.info(
        `Tool "${tool.name}" skipped (post-rename): present in disabledTools set.`,
      );
      return;
    }
    // Pool discovery uses a bootstrap Config; admission belongs to this owner.
    // プールによる発見は起動用の（bootstrap）Config を使うが、受け入れの判断はこの所有者が行う。
    if (
      tool instanceof DiscoveredMCPTool &&
      this.config.isBundledGeneratedUiServer?.(tool.serverName)
    ) {
      tool = tool.withSessionConfig(tool.trust, tool.alwaysLoad, this.config);
    }
    if (tool instanceof DiscoveredMCPTool) {
      if (tool.isAppVisible) {
        this.mcpAppTools.set(
          JSON.stringify([tool.serverName, tool.serverToolName]),
          tool,
        );
      }
      // 【補足】アプリ（UI）専用でモデルに見せない MCP ツールは、tools には登録しない。
      if (!tool.isModelVisible) return;
    }
    this.tools.set(tool.name, tool);
  }

  /**
   * Registers a lazy tool factory. The tool module is not imported and the tool
   * is not instantiated until {@link ensureTool} or {@link warmAll} is called.
   *
   * 日本語
   * 遅延生成のツールファクトリーを登録する。{@link ensureTool} か {@link warmAll} が呼ばれるまで、
   * ツールのモジュールは import されず、ツールも生成されない（起動時間の短縮のため）。
   */
  registerFactory(name: string, factory: ToolFactory): void {
    if (this.refusesHostTool(name)) return;
    if (this.isToolDisabled(name)) {
      debugLogger.info(
        `Tool factory "${name}" skipped: disabled for this session.`,
      );
      return;
    }
    this.factories.set(name, factory);
  }

  /**
   * Registers one of the tools a Managed session runs in its Runtime worker.
   * Only these pass the Managed refusal, and only as the tool built for the
   * session's own environment: any other name, environment, or tool under the
   * name, is refused.
   *
   * 日本語
   * Managed セッションが自分の Runtime ワーカーで実行するツールの 1 つを登録する。Managed の拒否を
   * 通過できるのはこれらだけで、しかもそのセッション自身の環境用に作られたツールとしてのみ: それ以外の
   * 名前・環境、あるいはその名前の下の別のツールは拒否される。
   * 【補足】ファクトリーを包み、生成されたツールの名前と environment が登録時の値と一致しなければ
   * 例外を投げる。deferred が true なら permissionDeferred にも加える。
   */
  registerRuntimeBackedFactory(
    name: string,
    factory: ToolFactory,
    environment: ExecutionEnvironment,
    deferred: boolean,
  ): void {
    if (
      !this.refusesHostTools() ||
      !MANAGED_RUNTIME_TOOL_NAMES.has(name) ||
      environment !== this.config.getManagedRuntimeEnvironment?.()
    ) {
      debugLogger.info(`Tool "${name}" skipped: it is not Runtime-backed.`);
      return;
    }
    if (this.isToolDisabled(name)) {
      debugLogger.info(
        `Tool factory "${name}" skipped: present in disabledTools set.`,
      );
      return;
    }
    this.factories.set(name, async () => {
      const tool = await factory();
      if (
        tool.name !== name ||
        (tool as { environment?: unknown }).environment !== environment
      ) {
        throw new Error(`Tool "${name}" is not Runtime-backed.`);
      }
      return tool;
    });
    if (deferred) this.permissionDeferred.add(name);
  }

  // 【補足】実体化済みツールを削除する（ファクトリーや確認済み記録には触れない）。
  unregisterTool(name: string): void {
    this.tools.delete(name);
  }

  /**
   * Registers a lazy tool factory for a tool that an active
   * `settings.tools.eager` allowlist demoted to deferred (#9827,
   * #10075). Registration is identical to {@link registerFactory}; the name
   * is additionally tracked so every deferred-hiding decision
   * ({@link getFunctionDeclarations}, {@link isDeferredAndHidden},
   * {@link getDeferredToolSummary}) treats it like a `shouldDefer=true`
   * tool while {@link preloadDeferredToolsWithinBudget} skips it.
   *
   * 日本語
   * 有効な `settings.tools.eager` 許可リストによって遅延ツールに格下げされたツールの、遅延生成
   * ファクトリーを登録する（#9827、#10075）。登録自体は {@link registerFactory} と同一で、加えて
   * 名前を記録しておく。これにより、遅延ツールを隠すかどうかのすべての判断
   * （{@link getFunctionDeclarations}、{@link isDeferredAndHidden}、{@link getDeferredToolSummary}）が
   * これを `shouldDefer=true` のツールと同様に扱い、一方で {@link preloadDeferredToolsWithinBudget} は
   * これをスキップする。
   */
  registerPermissionDeferredFactory(name: string, factory: ToolFactory): void {
    if (this.refusesHostTool(name)) return;
    if (this.isToolDisabled(name)) {
      debugLogger.info(
        `Tool factory "${name}" skipped: disabled for this session.`,
      );
      return;
    }
    this.factories.set(name, factory);
    this.permissionDeferred.add(name);
  }

  /**
   * Whether a registered tool instance is permission-deferred (see
   * {@link registerPermissionDeferredFactory}).
   *
   * 日本語
   * 登録済みのツールが権限による遅延（permission-deferred）かどうか
   * （{@link registerPermissionDeferredFactory} を参照）。
   */
  isPermissionDeferred(name: string): boolean {
    return this.permissionDeferred.has(name);
  }

  /**
   * Whether a tool is deferred for hiding purposes: either the tool class
   * opted in via `shouldDefer=true`, or an active `settings.tools.eager`
   * allowlist demoted it (#10075).
   *
   * 日本語
   * ツールが「隠す」目的において遅延扱いかどうか: ツールクラスが `shouldDefer=true` で
   * 自ら選択したか、有効な `settings.tools.eager` 許可リストが格下げしたか（#10075）。
   */
  private isEffectivelyDeferred(tool: AnyDeclarativeTool): boolean {
    return tool.shouldDefer || this.permissionDeferred.has(tool.name);
  }

  // 【補足】登録はされていても現在利用できないツールを除外する。現状は画像生成ツールだけが対象で、
  // 画像生成が設定で有効なときだけ利用可能とする。
  private isToolAvailable(name: string): boolean {
    return (
      name !== ToolNames.IMAGE_GEN || this.config.isImageGenerationEnabled()
    );
  }

  /**
   * Ensures a specific tool is loaded. Returns the cached instance if already
   * loaded, otherwise invokes the factory, caches the result, and returns it.
   * Concurrent calls for the same name share a single in-flight promise so the
   * factory is never executed more than once.
   *
   * 日本語
   * 指定したツールが読み込まれていることを保証する。読み込み済みならキャッシュしたインスタンスを返し、
   * そうでなければファクトリーを呼び出し、結果をキャッシュして返す。同じ名前への同時呼び出しは
   * 実行中の 1 つの Promise を共有するので、ファクトリーが 2 回以上実行されることはない。
   * 【補足】ファクトリーが失敗（reject）した場合は inflight から消して例外を再送出するので、
   * 次回の呼び出しで再試行される（factories には残る）。
   */
  async ensureTool(name: string): Promise<AnyDeclarativeTool | undefined> {
    if (!this.isToolAvailable(name)) return undefined;
    const cached = this.tools.get(name);
    if (cached) {
      // Clean up any stale factory for this name so warmAll() and bulk
      // accessors don't treat it as still pending.
      // この名前の古いファクトリーを片付け、warmAll() や一括取得系のメソッドが
      // まだ未解決のものとして扱わないようにする。
      this.factories.delete(name);
      return cached;
    }

    const existing = this.inflight.get(name);
    if (existing) return existing;

    const factory = this.factories.get(name);
    if (!factory) return undefined;

    const load = factory()
      .then((tool) => {
        this.tools.set(name, tool);
        this.factories.delete(name);
        this.inflight.delete(name);
        return this.isToolAvailable(name) ? tool : undefined;
      })
      .catch((err: unknown) => {
        this.inflight.delete(name);
        throw err;
      });

    this.inflight.set(name, load);
    return load;
  }

  /**
   * Loads all pending tool factories in parallel. Safe to call multiple times
   * (no-op when all factories have been resolved). Call this before any bulk
   * access such as {@link getAllTools} or {@link getFunctionDeclarations}.
   *
   * @param options.strict - When `true`, re-throws the first factory failure
   *   instead of swallowing it. Use this during startup (e.g. in
   *   `Config.initialize`) so a broken built-in tool surfaces immediately
   *   rather than leaving the session partially initialised.
   *
   * 日本語
   * 未解決のツールファクトリーをすべて並列に読み込む。何度呼んでも安全（すべて解決済みなら何もしない）。
   * {@link getAllTools} や {@link getFunctionDeclarations} のような一括アクセスの前に呼ぶこと。
   * （@param options.strict の訳）`true` のとき、最初のファクトリー失敗を握りつぶさずに再送出する。
   * 起動時（例: `Config.initialize`）に使い、壊れた組み込みツールが、セッションを中途半端に
   * 初期化したままにせず即座に表面化するようにする。
   * 【補足】Promise.allSettled は、全 Promise の完了（成功・失敗の両方）を待つ。1 つが失敗しても
   * 他を待たずに中断する Promise.all とは異なる。
   */
  async warmAll(options?: { strict?: boolean }): Promise<void> {
    const pending = Array.from(this.factories.keys());
    if (pending.length === 0) return;
    const results = await Promise.allSettled(
      pending.map((name) => this.ensureTool(name)),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        if (options?.strict) throw result.reason as Error;
        debugLogger.warn('Failed to warm tool factory:', result.reason);
      }
    }
  }

  /**
   * Copies discovered (non-core) tools from another registry into this one.
   * Used to share MCP/command-discovered tools with per-agent registries
   * that were built with skipDiscovery.
   *
   * 日本語
   * 別のレジストリから、発見された（コアではない）ツールをこのレジストリへコピーする。
   * skipDiscovery 付きで構築されたエージェントごとのレジストリと、MCP／コマンドで発見したツールを
   * 共有するために使う。
   * 【補足】コピー先にすでに同名のツールがあれば上書きしない。権限による遅延の状態も引き継ぐ。
   */
  copyDiscoveredToolsFrom(source: ToolRegistry): void {
    // The writes below bypass registerTool, so this refusal covers them all.
    // 以下の書き込みは registerTool を経由しないので、ここでの拒否がそれらすべてをカバーする。
    if (this.refusesHostTools()) {
      debugLogger.info(
        'Discovered tools skipped: a Managed session has no host tools.',
      );
      return;
    }
    for (const [key, tool] of source.mcpAppTools) {
      if (
        !this.mcpAppTools.has(key) &&
        !this.isToolDisabled(tool.name, tool.disabledToolAliases)
      ) {
        this.mcpAppTools.set(key, tool);
      }
    }
    for (const tool of source.tools.values()) {
      if (
        (tool instanceof DiscoveredTool || tool instanceof DiscoveredMCPTool) &&
        !this.tools.has(tool.name)
      ) {
        this.tools.set(tool.name, tool);
        if (source.isPermissionDeferred(tool.name)) {
          this.permissionDeferred.add(tool.name);
        }
      }
    }
  }

  // 【補足】発見済みのツール（DiscoveredTool と DiscoveredMCPTool）をすべて削除する。
  // 再発見の前に呼ばれる。
  private removeDiscoveredTools(): void {
    this.mcpAppTools.clear();
    for (const tool of this.tools.values()) {
      if (tool instanceof DiscoveredTool || tool instanceof DiscoveredMCPTool) {
        this.tools.delete(tool.name);
        // Drop reveal state too — see `removeMcpToolsByServer`. Without
        // this a re-discovered tool of the same name would inherit
        // stale "revealed" state across the disconnect/reconnect.
        // 表示状態も捨てる — `removeMcpToolsByServer` を参照。これが無いと、同じ名前で再発見された
        // ツールが、切断／再接続をまたいで古い「表示済み」状態を引き継いでしまう。
        this.revealedDeferred.delete(tool.name);
      }
    }
  }

  /**
   * Removes all tools from a specific MCP server.
   *
   * 日本語
   * 特定の MCP サーバーのツールをすべて削除する。
   * @param serverName The name of the server to remove tools from. （ツールを削除する対象のサーバー名。）
   */
  removeMcpToolsByServer(serverName: string): void {
    for (const [key, tool] of this.mcpAppTools) {
      if (tool.serverName === serverName) this.mcpAppTools.delete(key);
    }
    for (const [name, tool] of this.tools.entries()) {
      if (tool instanceof DiscoveredMCPTool && tool.serverName === serverName) {
        this.tools.delete(name);
        // Drop reveal state for the removed tool. Otherwise a server
        // disconnect → reconnect cycle that re-registers a tool of
        // the same name would inherit `revealed: true` from the prior
        // session — `getFunctionDeclarations` would emit it (since it
        // checks reveal state) before the model has any way to know
        // the tool exists this session. The reviewed-declaration record
        // is deliberately left alone: see `reviewedDeferredDeclarations`.
        //
        // 日本語
        // 削除したツールの表示状態を捨てる。そうしないと、サーバーの切断 → 再接続のサイクルで
        // 同じ名前のツールが再登録されたとき、以前のセッションから `revealed: true` を引き継いでしまう
        // — `getFunctionDeclarations` は表示状態を確認するので、このセッションでツールが存在すると
        // モデルが知る手段を持つ前にそれを出力してしまう。確認済み宣言の記録は意図的にそのままにする:
        // `reviewedDeferredDeclarations` を参照。
        this.revealedDeferred.delete(name);
      }
    }
  }

  /**
   * Disconnects an MCP server by removing its tools, prompts, and disconnecting the client.
   * Unlike disableMcpServer, this does NOT add the server to the exclusion list.
   *
   * 日本語
   * MCP サーバーのツール・プロンプトを削除し、クライアントを切断することで、そのサーバーとの接続を断つ。
   * disableMcpServer と違い、サーバーを除外リストには追加しない（後で再接続できる）。
   * @param serverName The name of the server to disconnect. （切断するサーバー名。）
   */
  async disconnectServer(serverName: string): Promise<void> {
    // Remove tools from registry
    // レジストリからツールを削除
    this.removeMcpToolsByServer(serverName);

    // Remove prompts
    // プロンプトを削除
    this.config.getPromptRegistry().removePromptsByServer(serverName);

    // Remove resources
    // リソースを削除
    this.config.getResourceRegistry().removeResourcesByServer(serverName);

    // Disconnect the MCP client
    // MCP クライアントを切断
    await this.mcpClientManager.disconnectServer(serverName);
  }

  /**
   * Disables an MCP server by removing its tools, prompts, and disconnecting the client.
   * Also updates the config's exclusion list.
   *
   * 日本語
   * MCP サーバーのツール・プロンプトを削除し、クライアントを切断することで、そのサーバーを無効化する。
   * あわせて設定の除外リストも更新する。
   * @param serverName The name of the server to disable. （無効化するサーバー名。）
   */
  async disableMcpServer(serverName: string): Promise<void> {
    // Remove tools from registry
    // レジストリからツールを削除
    this.removeMcpToolsByServer(serverName);

    // Remove prompts
    // プロンプトを削除
    this.config.getPromptRegistry().removePromptsByServer(serverName);

    // Remove resources
    // リソースを削除
    this.config.getResourceRegistry().removeResourcesByServer(serverName);

    // 【補足】try/finally を二重にして、切断が失敗しても除外リストの更新とステータス削除を、
    // さらに除外リスト更新が失敗してもステータス削除を、必ず実行する。
    try {
      // Disconnect the MCP client
      // MCP クライアントを切断
      await this.mcpClientManager.disconnectServer(serverName);
    } finally {
      try {
        // Update the exclusion list before dropping the status entry,
        // so a server is already marked as disabled by the time it
        // disappears from the registry. Otherwise there's a (currently
        // synchronous, but easy to widen) window where doctorChecks
        // would observe a missing status (falling back to DISCONNECTED)
        // while isMcpServerDisabled still returns false, mis-reporting
        // an intentional disable as a connectivity failure.
        //
        // 日本語
        // ステータスの項目を捨てる前に除外リストを更新し、サーバーがレジストリから消える時点では
        // すでに無効化済みとしてマークされているようにする。そうしないと、doctorChecks が
        // ステータスの欠落（DISCONNECTED へのフォールバック）を観測する一方で isMcpServerDisabled は
        // まだ false を返す、という（現状は同期的だが、広がりやすい）時間窓ができ、意図的な無効化を
        // 接続障害として誤報告してしまう。
        const currentExcluded = this.config.getExcludedMcpServers() || [];
        if (!matchesAnyServerPattern(serverName, currentExcluded)) {
          this.config.setExcludedMcpServers([...currentExcluded, serverName]);
        }
      } finally {
        // Always drop the server from the global status registry — even
        // if disconnect or the exclusion-list update throws — so the
        // Footer's MCP health pill stops counting it as "offline". A
        // leftover entry would resurrect the bug.
        //
        // 日本語
        // 切断や除外リストの更新が例外を投げても、必ずグローバルなステータスレジストリから
        // サーバーを削除し、フッターの MCP ヘルス表示が「offline」として数えないようにする。
        // 項目が残っているとそのバグが再発する。
        removeMCPServerStatus(serverName);
      }
    }
  }

  /**
   * Returns the manager that owns MCP client lifecycles. Exposed so
   * `Config.initialize()`'s background discovery path can call
   * `discoverAllMcpToolsIncremental` directly without going through
   * `discoverMcpTools` (which would wipe already-registered tools).
   *
   * 日本語
   * MCP クライアントのライフサイクルを所有するマネージャーを返す。`Config.initialize()` の
   * バックグラウンド発見経路が、`discoverMcpTools`（登録済みのツールを消してしまう）を経由せずに
   * `discoverAllMcpToolsIncremental` を直接呼べるように公開している。
   */
  getMcpClientManager(): McpClientManager {
    return this.mcpClientManager;
  }

  /**
   * Discovers tools from project (if available and configured).
   * Can be called multiple times to update discovered tools.
   * This will discover tools from the command line and from MCP servers.
   *
   * 日本語
   * プロジェクトからツールを発見する（利用可能かつ設定されている場合）。
   * 発見済みのツールを更新するために何度でも呼べる。
   * コマンドラインと MCP サーバーの両方からツールを発見する。
   */
  async discoverAllTools(): Promise<void> {
    // remove any previously discovered tools
    // 以前に発見したツールをすべて削除
    this.removeDiscoveredTools();

    this.config.getPromptRegistry().clear();
    this.config.getResourceRegistry().clear();

    await this.discoverAndRegisterToolsFromCommand();

    // discover tools using MCP servers, if configured
    // MCP サーバーが設定されていれば、それを使ってツールを発見
    await this.mcpClientManager.discoverAllMcpTools(this.config);
  }

  /**
   * Discovers tools from project (if available and configured).
   * Can be called multiple times to update discovered tools.
   * This will NOT discover tools from the command line, only from MCP servers.
   *
   * 日本語
   * プロジェクトからツールを発見する（利用可能かつ設定されている場合）。
   * 発見済みのツールを更新するために何度でも呼べる。
   * コマンドラインからは発見せず、MCP サーバーからだけ発見する。
   * 【補足】removeDiscoveredTools() はコマンドで発見したツールも消すので、この呼び出し後は
   * コマンド発見ツールは失われる点に注意。
   */
  async discoverMcpTools(): Promise<void> {
    // remove any previously discovered tools
    // 以前に発見したツールをすべて削除
    this.removeDiscoveredTools();

    this.config.getPromptRegistry().clear();
    this.config.getResourceRegistry().clear();

    // discover tools using MCP servers, if configured
    // MCP サーバーが設定されていれば、それを使ってツールを発見
    await this.mcpClientManager.discoverAllMcpTools(this.config);
  }

  /**
   * Restarts all MCP servers and re-discovers tools.
   * （すべての MCP サーバーを再起動し、ツールを再発見する。）
   */
  async restartMcpServers(): Promise<void> {
    await this.discoverMcpTools();
  }

  /**
   * Discover or re-discover tools for a single MCP server.
   *
   * 日本語
   * 単一の MCP サーバーについてツールを発見（または再発見）する。
   * 【補足】reconnect が true なら、既存の接続を張り直してから発見する（mcp-client-manager.ts 側の処理）。
   * @param serverName - The name of the server to discover tools from. （ツールを発見する対象のサーバー名。）
   */
  async discoverToolsForServer(
    serverName: string,
    reconnect = false,
  ): Promise<void> {
    this.removeMcpToolsByServer(serverName);

    this.config.getPromptRegistry().removePromptsByServer(serverName);
    this.config.getResourceRegistry().removeResourcesByServer(serverName);

    await this.mcpClientManager.discoverMcpToolsForServer(
      serverName,
      this.config,
      reconnect,
    );
  }

  // 【補足】設定の toolDiscoveryCommand を実行し、標準出力の JSON からツール宣言を読み取って
  // DiscoveredTool として登録する。処理の流れ:
  // 1. コマンド文字列を shell-quote の parse で引数配列に分解し、子プロセスとして起動する。
  // 2. stdout/stderr を UTF-8 で読み取る（StringDecoder はマルチバイト文字がチャンク境界で
  //    分断されても正しく復号する）。どちらかが 10MB を超えたらプロセスを kill して失敗にする。
  // 3. 終了コード 0 なら stdout を JSON 配列として解析し、`function_declarations` /
  //    `functionDeclarations` の入れ子形式と、宣言そのものの形式の両方を受け付ける。
  // 4. 各宣言について PermissionManager に登録状態を問い合わせ、'disabled' なら登録しない、
  //    'deferred' なら登録後に permissionDeferred に加える。
  private async discoverAndRegisterToolsFromCommand(): Promise<void> {
    const discoveryCmd = this.config.getToolDiscoveryCommand();
    if (!discoveryCmd) {
      return;
    }

    try {
      const cmdParts = parse(discoveryCmd);
      if (cmdParts.length === 0) {
        throw new Error(
          'Tool discovery command is empty or contains only whitespace.',
        );
      }
      // Same as the tool-call command above: the discovery command is
      // agent-launched, must not inherit Qwen-internal daemon secrets, and
      // needs the Windows PATH normalization that comes with an explicit env.
      // 上のツール呼び出しコマンドと同じ: 発見コマンドはエージェントが起動するものなので、
      // Qwen 内部の daemon 用秘密情報を引き継いではならず、明示的な env に伴う Windows の
      // PATH 正規化が必要。
      const proc = spawn(cmdParts[0] as string, cmdParts.slice(1) as string[], {
        env: normalizePathEnvForWindows(sanitizeChildEnv(process.env)),
      });
      let stdout = '';
      const stdoutDecoder = new StringDecoder('utf8');
      let stderr = '';
      const stderrDecoder = new StringDecoder('utf8');
      let sizeLimitExceeded = false;
      const MAX_STDOUT_SIZE = 10 * 1024 * 1024; // 10MB limit （10MB の上限）
      const MAX_STDERR_SIZE = 10 * 1024 * 1024; // 10MB limit （10MB の上限）

      let stdoutByteLength = 0;
      let stderrByteLength = 0;

      proc.stdout.on('data', (data) => {
        if (sizeLimitExceeded) return;
        if (stdoutByteLength + data.length > MAX_STDOUT_SIZE) {
          sizeLimitExceeded = true;
          proc.kill();
          return;
        }
        stdoutByteLength += data.length;
        stdout += stdoutDecoder.write(data);
      });

      proc.stderr.on('data', (data) => {
        if (sizeLimitExceeded) return;
        if (stderrByteLength + data.length > MAX_STDERR_SIZE) {
          sizeLimitExceeded = true;
          proc.kill();
          return;
        }
        stderrByteLength += data.length;
        stderr += stderrDecoder.write(data);
      });

      await new Promise<void>((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code) => {
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();

          if (sizeLimitExceeded) {
            return reject(
              new Error(
                `Tool discovery command output exceeded size limit of ${MAX_STDOUT_SIZE} bytes.`,
              ),
            );
          }

          if (code !== 0) {
            debugLogger.error(
              `Tool discovery command failed with code ${code}`,
            );
            debugLogger.error(stderr);
            return reject(
              new Error(`Tool discovery command failed with exit code ${code}`),
            );
          }
          resolve();
        });
      });

      // execute discovery command and extract function declarations (w/ or w/o "tool" wrappers)
      // 発見コマンドを実行し、関数宣言を取り出す（"tool" ラッパーの有無どちらにも対応）
      const functions: FunctionDeclaration[] = [];
      const discoveredItems = JSON.parse(stdout.trim());

      if (!discoveredItems || !Array.isArray(discoveredItems)) {
        throw new Error(
          'Tool discovery command did not return a JSON array of tools.',
        );
      }

      for (const tool of discoveredItems) {
        if (tool && typeof tool === 'object') {
          if (Array.isArray(tool['function_declarations'])) {
            functions.push(...tool['function_declarations']);
          } else if (Array.isArray(tool['functionDeclarations'])) {
            functions.push(...tool['functionDeclarations']);
          } else if (tool['name']) {
            functions.push(tool as FunctionDeclaration);
          }
        }
      }
      // register each function as a tool
      //
      // The same PermissionManager gate that createToolRegistry applies to
      // built-ins (via registerLazy) applies here too, with the same
      // three-state outcome. A discovered tool the `tools.eager` allowlist
      // omits is DEFERRED, not dropped: its schema stays out of the eager
      // model request (the #9827 guarantee) while the tool remains listed
      // in `/tools` and reachable on demand through the stable ToolSearch +
      // ToolCall bridge. Dropping it instead would recreate exactly the
      // silent-disappearance bug that #10075 reported for built-ins, just
      // under a different knob. Whole-tool deny rules still remove the tool
      // outright ("a whole-tool deny rule also removes the tool from the
      // registry", settings.md), and deny rules still apply at runtime
      // regardless.
      //
      // 日本語
      // 各関数をツールとして登録する。
      //
      // createToolRegistry が組み込みツールに（registerLazy 経由で）適用するのと同じ
      // PermissionManager のゲートを、同じ 3 状態の結果でここにも適用する。`tools.eager` 許可リストが
      // 含めていない発見ツールは、捨てられるのではなく「遅延」される: そのスキーマは最初のモデル
      // リクエストから外れたまま（#9827 の保証）で、ツールは `/tools` に表示され、安定した
      // ToolSearch + ToolCall ブリッジを通じて必要に応じて到達できる。代わりに捨ててしまうと、
      // #10075 が組み込みツールについて報告した「黙って消える」バグを、別の設定項目の下でまさに
      // 再現することになる。ツール全体を拒否するルールは引き続きツールを完全に取り除き
      // （settings.md:「ツール全体の拒否ルールはツールをレジストリからも取り除く」）、拒否ルールは
      // いずれにせよ実行時にも適用される。
      const permissionManager = this.config.getPermissionManager?.();
      for (const func of functions) {
        if (!func.name) {
          debugLogger.warn('Discovered a tool with no name. Skipping.');
          continue;
        }
        let deferred = false;
        if (permissionManager) {
          const status = await permissionManager.getToolRegistrationStatus(
            func.name,
          );
          if (status === 'disabled') {
            debugLogger.info(
              `Discovered tool "${func.name}" skipped: removed by a whole-tool deny rule or the legacy coreTools allowlist.`,
            );
            continue;
          }
          deferred = status === 'deferred';
        }
        const parameters =
          func.parametersJsonSchema &&
          typeof func.parametersJsonSchema === 'object' &&
          !Array.isArray(func.parametersJsonSchema)
            ? func.parametersJsonSchema
            : {};
        this.registerTool(
          new DiscoveredTool(
            this.config,
            func.name,
            func.description ?? '',
            parameters as Record<string, unknown>,
          ),
        );
        // Mark AFTER registerTool so every deferred-hiding decision
        // (getFunctionDeclarations / isDeferredAndHidden /
        // getDeferredToolSummary) treats it like a `shouldDefer` tool.
        // registerTool の「後で」マークし、遅延ツールを隠すかどうかのすべての判断
        // （getFunctionDeclarations / isDeferredAndHidden / getDeferredToolSummary）が
        // これを `shouldDefer` のツールと同様に扱うようにする。
        if (deferred) {
          this.permissionDeferred.add(func.name);
        }
      }
    } catch (e) {
      debugLogger.error(`Tool discovery command "${discoveryCmd}" failed:`, e);
      throw e;
    }
  }

  /**
   * Retrieves the list of tool schemas (FunctionDeclaration array).
   * Extracts the declarations from the ToolListUnion structure.
   * Includes discovered (vs registered) tools if configured.
   *
   * By default, tools marked `shouldDefer=true` are excluded (they are
   * discovered and invoked by the model through the stable bridge). Pass
   * `{ includeDeferred: true }` to include them, e.g. for diagnostics.
   *
   * Tools marked `alwaysLoad=true` are always included regardless of
   * `shouldDefer`.
   *
   * 日本語
   * ツールスキーマの一覧（FunctionDeclaration の配列）を取得する。
   * ToolListUnion 構造から宣言を取り出す。
   * 設定されていれば、（登録ツールに加えて）発見されたツールも含める。
   *
   * 既定では `shouldDefer=true` のツールは除外される（モデルが安定したブリッジを通じて発見・呼び出しする）。
   * それらも含めるには `{ includeDeferred: true }` を渡す（例: 診断用）。
   *
   * `alwaysLoad=true` のツールは、`shouldDefer` に関係なく常に含まれる。
   *
   * 【補足】CodeModeOnly では exec ツールの宣言（getCodeModeFunctionDeclarations）に置き換わる。
   * 通常は、利用可能（isToolAvailable）・宣言可能（isToolDeclared: メディアポリシーやゴール提案の可否）・
   * メモリ想起プロトコル（isMemoryRecallToolDeclared）のフィルターを通した上で、
   * 遅延ツールのうち表示済み（revealed）または alwaysLoad のものだけを残し、名前順に並べる。
   * core/client.ts がこれをモデルへのリクエストのツール一覧として使う。
   *
   * @returns An array of FunctionDeclarations. （FunctionDeclaration の配列。）
   */
  getFunctionDeclarations(options?: {
    includeDeferred?: boolean;
  }): FunctionDeclaration[] {
    if (this.config.getToolMode?.() === ToolMode.CodeModeOnly) {
      return this.getCodeModeFunctionDeclarations();
    }
    const includeDeferred = options?.includeDeferred === true;
    return Array.from(this.tools.values())
      .filter((tool) => this.isToolAvailable(tool.name))
      .filter((tool) => this.isToolDeclared(tool.name))
      .filter((tool) => this.isMemoryRecallToolDeclared(tool.name))
      .filter(
        (tool) =>
          includeDeferred ||
          !this.isEffectivelyDeferred(tool) ||
          tool.alwaysLoad ||
          !this.isDeferredAndHidden(tool.name),
      )
      .sort(ToolRegistry.compareToolsByDeclarationName)
      .map((tool) => tool.schema);
  }

  /**
   * `search_memory` / `manage_memory` only work under the structured recall
   * protocol; under the legacy protocol both deny every call. Advertising them
   * anyway hands the model tools that can only fail, so they are withheld.
   * Shared by both declaration paths — the direct one and the code-mode exec
   * bindings — because a code-mode session reaches them through the binding
   * plan rather than through `getFunctionDeclarations`.
   *
   * 日本語
   * `search_memory` / `manage_memory` は構造化された想起（structured recall）プロトコルの下でしか
   * 動かず、旧来（legacy）のプロトコルではどちらもすべての呼び出しを拒否する。それでも提示すると、
   * 失敗しかしないツールをモデルに渡すことになるので、宣言から外す。両方の宣言経路 — 直接の経路と
   * Code Mode の exec の binding — で共有する。Code Mode のセッションは `getFunctionDeclarations` では
   * なく binding 計画を通じてそれらに到達するため。
   */
  private isMemoryRecallToolDeclared(name: string): boolean {
    if (name !== ToolNames.SEARCH_MEMORY && name !== ToolNames.MANAGE_MEMORY) {
      return true;
    }
    return (this.config.getMemoryRecallMode?.() ?? 'legacy') === 'structured';
  }

  // 【補足】CodeModeOnly 用の宣言一覧。exec 経由で呼ぶツール（exposure 'exec'）は exec ツール自体の
  // 宣言に binding として埋め込まれ、直接だけ公開するツール（'direct-only'）はそのまま宣言する。
  // allowedNames は、サブエージェント等で許可されたツール名に絞り込むための集合。
  private getCodeModeFunctionDeclarations(
    allowedNames?: ReadonlySet<string>,
  ): FunctionDeclaration[] {
    const plan = this.getCodeModeBindingPlan(allowedNames);
    const searchAvailable =
      !!this.getTool(ToolNames.TOOL_SEARCH) &&
      (!allowedNames || allowedNames.has(ToolNames.TOOL_SEARCH));
    return Array.from(this.tools.values())
      .filter((tool) => {
        const exposure = getToolExposure(tool.name);
        if (exposure === 'exec') return true;
        return (
          exposure === 'direct-only' &&
          (!allowedNames || allowedNames.has(tool.name))
        );
      })
      .sort(ToolRegistry.compareCodeModeTools)
      .map((tool) =>
        tool.name === ToolNames.EXEC
          ? buildExecDeclaration(tool, plan, searchAvailable)
          : tool.schema,
      );
  }

  // 【補足】Code Mode で exec の中から `tools.<jsName>()` として呼べるツールの binding 計画を作る
  // （JavaScript 名への変換と名前衝突の解決は code-mode.ts の planCodeModeBindings が行う）。
  // tool-search.ts も Code Mode の検索対象を決めるためにこれを呼ぶ。
  getCodeModeBindingPlan(
    allowedNames?: ReadonlySet<string>,
  ): CodeModeBindingPlan {
    const plan = planCodeModeBindings(
      Array.from(this.tools.values()).filter(
        (tool) =>
          this.isToolAvailable(tool.name) &&
          this.isToolDeclared(tool.name) &&
          this.isMemoryRecallToolDeclared(tool.name),
      ),
      (name) => this.isDeferredAndHidden(name),
      allowedNames,
    );
    this.warnCodeModeCollisions(plan);
    return plan;
  }

  // 【補足】JavaScript 名が衝突して使えなくなったツールを警告する（同じ組み合わせは 1 回だけ）。
  private warnCodeModeCollisions(plan: CodeModeBindingPlan): void {
    for (const collision of plan.collisions) {
      const key = `${collision.jsName}:${collision.kept}:${collision.omitted}`;
      if (this.codeModeCollisionWarnings.has(key)) continue;
      this.codeModeCollisionWarnings.add(key);
      debugLogger.warn(
        `Code mode tool "${collision.omitted}" is unavailable because its JavaScript name ` +
          `tools.${collision.jsName} collides with "${collision.kept}".`,
      );
    }
  }

  /**
   * Marks a deferred tool as revealed. Revealed tools are included in
   * {@link getFunctionDeclarations} output for the rest of the session, even
   * though they are normally hidden. Used by startup preload, plan lifecycle
   * setup, and compatibility replay for histories with direct deferred calls.
   *
   * 日本語
   * 遅延ツールを「表示済み（revealed）」としてマークする。表示済みのツールは、通常は隠されるにも
   * かかわらず、セッションの残りの間 {@link getFunctionDeclarations} の出力に含まれる。起動時の事前読み込み、
   * plan ライフサイクルのセットアップ、遅延ツールを直接呼び出した履歴の互換性のための再生で使われる。
   */
  revealDeferredTool(name: string): void {
    this.revealedDeferred.add(name);
  }

  /**
   * Marks a deferred tool's reveal as session-setup state that must survive
   * `/clear` resets: {@link clearRevealedDeferredTools} re-reveals pinned
   * tools (while still registered and deferred) so the fresh session's
   * `startChat` → `setTools()` re-declares them. Without a pin, a tool
   * revealed at session creation silently drops out of the declaration list
   * on the first `/clear` whenever the budget-based startup preload
   * withholds it — that preload is all-or-nothing on a schema-size budget
   * and returns early when preloading is disabled.
   *
   * 日本語
   * 遅延ツールの表示を、`/clear` によるリセットを生き残らなければならないセッションセットアップの状態と
   * してマークする: {@link clearRevealedDeferredTools} は固定（pin）されたツールを（まだ登録済みかつ
   * 遅延である間は）再表示するので、新しいセッションの `startChat` → `setTools()` がそれらを再宣言する。
   * 固定しないと、セッション作成時に表示したツールは、予算ベースの起動時事前読み込みがそれを
   * 見送るたびに、最初の `/clear` で宣言リストから黙って消えてしまう — その事前読み込みはスキーマサイズの
   * 予算に対して全か無かであり、事前読み込みが無効なときは早期に return するため。
   */
  pinDeferredToolReveal(name: string): void {
    this.pinnedDeferredReveals.add(name);
  }

  /**
   * Removes a single tool from the revealed-deferred set. Used to roll back an
   * explicit reveal when the corresponding declaration refresh fails.
   *
   * 日本語
   * 表示済み遅延ツールの集合から 1 つのツールを取り除く。対応する宣言の更新が失敗したときに、
   * 明示的な表示を巻き戻すために使う。
   */
  unrevealDeferredTool(name: string): void {
    this.revealedDeferred.delete(name);
  }

  // 【補足】スキーマ確認の記録をどのチャットに紐づけるかを決める。サブエージェント実行中なら
  // その LlmChat（AsyncLocalStorage 経由の getCurrentAgentChat）、そうでなければメインの
  // クライアントのチャット。どちらも無ければ undefined（チャットに紐づかない共通の記録を使う）。
  private getReviewedChat(): LlmChat | undefined {
    const chat = getCurrentAgentChat();
    if (chat) return chat;
    const client = this.config.getLlmClient?.();
    return client?.isInitialized?.() ? client.getChat?.() : undefined;
  }

  /** Records the declaration tool_search just returned. （tool_search が今返した宣言を記録する。） */
  recordReviewedDeclaration(tool: AnyDeclarativeTool): void {
    const chat = this.getReviewedChat();
    const reviewed = chat
      ? (this.reviewedDeclarationsByChat.get(chat) ?? new Map<string, string>())
      : this.reviewedDeferredDeclarations;
    reviewed.set(tool.name, deferredDeclarationFingerprint(tool));
    if (chat) this.reviewedDeclarationsByChat.set(chat, reviewed);
    // Unscoped callers must not mutate a chat's review map through an alias.
    // チャットに紐づかない呼び出し側が、別名（同じ Map への参照）を通じてチャットの確認記録を
    // 書き換えてはならない。【補足】そのため、チャットがある場合は共通の記録にはコピーを入れる。
    this.reviewedDeferredDeclarations = chat ? new Map(reviewed) : reviewed;
  }

  /** Forgets every review when starting a different session. （別のセッションを開始するときに、すべての確認記録を忘れる。） */
  clearReviewedDeclarations(): void {
    this.reviewedDeferredDeclarations.clear();
    this.reviewedDeclarationsByChat = new WeakMap();
  }

  /**
   * Rebuilds reviews from schemas actually retained in the primary history.
   *
   * Replacement is the contract for history-replacement events: when a
   * compaction or truncation removes the tool_search block entirely, the
   * model can no longer see the schema, so the review must be forgotten.
   * The one exception is a block that is still present but unreadable —
   * model-facing truncation can cut a tool_search response mid-JSON, which
   * fails the parse without meaning the review never happened: the model
   * did receive the full schema when the response arrived. Such a name is
   * recovered from the block's intact head and its in-memory review carries
   * over only for that same chat; another chat cannot supply it. A name
   * absent from every tool_search block in history is still
   * forgotten.
   *
   * 日本語
   * メインの履歴に実際に残っているスキーマから、確認記録を再構築する。
   *
   * 履歴置き換えイベントに対する契約は「置き換え」である: 圧縮（compaction）や切り詰めが tool_search の
   * ブロックを完全に取り除いた場合、モデルはもうそのスキーマを見られないので、確認記録は忘れなければ
   * ならない。唯一の例外は、ブロックがまだ存在するが読めない場合 — モデル向けの切り詰めは tool_search の
   * 応答を JSON の途中で切ることがあり、その場合は解析に失敗するが、確認が無かったことを意味するわけでは
   * ない: 応答が届いた時点でモデルは完全なスキーマを受け取っていた。そうした名前はブロックの無傷の先頭部分
   * から回復し、メモリ上の確認記録は同じチャットについてのみ引き継がれる。別のチャットがそれを供給する
   * ことはできない。履歴中のどの tool_search ブロックにも現れない名前は、やはり忘れられる。
   *
   * 【補足】処理の流れ:
   * 1. 履歴中の tool_search の functionResponse の output から、`<function>{"name":"..."` の先頭部分で
   *    言及されている名前（mentioned）を集める。
   * 2. `<function>...</function>` の中身を JSON として解析し、指紋を作り直す（derived）。
   *    serverName があればそれを使い、無い旧形式なら、以前の記録や現在登録されているツールから補う。
   * 3. 解析できなかったが言及されている名前は、以前の記録があればそれを引き継ぐ。
   * 4. derived を新しい確認記録として置き換える。
   */
  syncReviewedDeclarations(
    history: readonly Content[],
    chat = this.getReviewedChat(),
  ): void {
    const previousReviews = chat
      ? this.reviewedDeclarationsByChat.get(chat)
      : this.reviewedDeferredDeclarations;
    const derived = new Map<string, string>();
    // Names mentioned by a tool_search block, recoverable from the block's
    // head even when truncation cut the JSON tail.
    // tool_search のブロックが言及している名前。切り詰めで JSON の末尾が切られていても、
    // ブロックの先頭部分から回復できる。
    const mentioned = new Set<string>();
    for (const entry of history) {
      for (const part of entry.parts ?? []) {
        const response = part.functionResponse;
        if (response?.name !== ToolNames.TOOL_SEARCH) continue;
        const output = response.response?.['output'];
        if (typeof output !== 'string') continue;
        for (const mention of output.matchAll(
          /<function>\s*\{\s*"name"\s*:\s*"([^"]+)"/gs,
        )) {
          mentioned.add(mention[1]!);
        }
        for (const match of output.matchAll(/<function>(.*?)<\/function>/gs)) {
          try {
            const { name, parametersJsonSchema, serverName } = JSON.parse(
              match[1]!,
            ) as Record<string, unknown>;
            if (typeof name !== 'string') continue;
            const suffix = `\u0000${name}\u0000${JSON.stringify(parametersJsonSchema)}`;
            const previous = previousReviews?.get(name);
            if (typeof serverName === 'string') {
              derived.set(name, `${serverName}${suffix}`);
            } else if (previous?.endsWith(suffix)) {
              // Old transcripts did not serialize the MCP server identity.
              // 古いトランスクリプトは MCP サーバーの識別情報をシリアライズしていなかった。
              derived.set(name, previous);
            } else {
              // Legacy block without server provenance, and no in-memory
              // review to re-adopt (fresh process, or a cleared map).
              // サーバーの出自情報を持たない旧形式のブロックで、再採用できるメモリ上の確認記録も無い
              // （新しいプロセス、または消去済みのマップ）。
              const live = this.getTool(name);
              if (live === undefined) {
                // Progressive MCP discovery may not have registered the tool
                // yet: recording the bare suffix now would refuse the call as
                // "changed since tool_search" once the real server-prefixed
                // fingerprint exists. Leave it unreviewed — one fresh
                // `select:` re-arms it honestly.
                // 段階的な MCP 発見がまだツールを登録していないかもしれない: ここで接尾辞だけを
                // 記録すると、本物のサーバー接頭辞付きの指紋ができた時点で、呼び出しを
                // 「tool_search 以降に変更された」として拒否してしまう。未確認のままにしておく —
                // 新たに 1 回 `select:` すれば正直に再び有効化できる。
                continue;
              }
              if (live instanceof DiscoveredMCPTool) {
                // Re-arm from the live tool's server identity, but only when
                // the legacy schema is still byte-identical; a genuinely
                // changed schema must keep refusing.
                // 現在のツールのサーバー識別情報から再び有効化する。ただし旧形式のスキーマが
                // バイト単位でまだ同一の場合だけ。本当に変更されたスキーマは拒否し続けなければならない。
                const liveFingerprint = deferredDeclarationFingerprint(live);
                if (liveFingerprint === `${live.serverName}${suffix}`) {
                  derived.set(name, liveFingerprint);
                }
              } else {
                derived.set(name, suffix);
              }
            }
          } catch {
            // Truncated or malformed results do not establish a reviewed schema.
            // 切り詰められた、または不正な形式の結果は、確認済みスキーマの根拠にならない。
          }
        }
      }
    }
    for (const name of mentioned) {
      if (derived.has(name)) continue;
      // Present but unreadable (truncated mid-block): keep the review the
      // model genuinely received rather than disarming the tool.
      // 存在するが読めない（ブロックの途中で切り詰められた）: ツールを無効化するのではなく、
      // モデルが実際に受け取った確認記録を保つ。
      const existing = previousReviews?.get(name);
      if (existing !== undefined) {
        derived.set(name, existing);
      }
    }
    if (chat) this.reviewedDeclarationsByChat.set(chat, derived);
    this.reviewedDeferredDeclarations = chat ? new Map(derived) : derived;
  }

  /**
   * The fingerprint recorded by {@link recordReviewedDeclaration}, or
   * `undefined` when tool_search has not returned this tool into the current
   * history.
   *
   * 日本語
   * {@link recordReviewedDeclaration} が記録した指紋。tool_search がこのツールを現在の履歴に
   * 返していなければ `undefined`。
   * 【補足】呼ぶたびに現在の履歴で syncReviewedDeclarations() を実行してから引くので、圧縮や
   * 巻き戻しで tool_search の結果が履歴から消えていれば、ここで未確認に戻る。
   * tool-call.ts の resolveDeferredToolCall() から呼ばれる。
   */
  getReviewedDeclaration(name: string): string | undefined {
    const chat = this.getReviewedChat();
    const client = chat ? undefined : this.config.getLlmClient?.();
    const history =
      chat?.getHistoryShallow(true) ??
      (client?.isInitialized?.() ? client.getHistoryShallow(true) : undefined);
    if (history !== undefined) this.syncReviewedDeclarations(history, chat);
    return (
      chat
        ? this.reviewedDeclarationsByChat.get(chat)
        : this.reviewedDeferredDeclarations
    )?.get(name);
  }

  /** Whether a given tool has been revealed via {@link revealDeferredTool}. （指定ツールが {@link revealDeferredTool} で表示済みかどうか。） */
  isDeferredToolRevealed(name: string): boolean {
    return this.revealedDeferred.has(name);
  }

  /**
   * Whether a deferred tool is currently hidden from the model's
   * function-declaration list. Returns `true` when the tool:
   * - is deferred (`shouldDefer=true`, or demoted by an active
   *   `settings.tools.eager` allowlist, #10075),
   * - is not always-loaded,
   * - has not been revealed this session, AND
   * - is not in the visibleTools config list.
   *
   * 日本語
   * 遅延ツールが現在モデルの関数宣言リストから隠れているかどうか。次のすべてを満たすとき `true`:
   * - 遅延である（`shouldDefer=true`、または有効な `settings.tools.eager` 許可リストで格下げされた、#10075）
   * - 常時読み込み（alwaysLoad）ではない
   * - このセッションでまだ表示されていない
   * - 設定の visibleTools 一覧に含まれていない
   * 【補足】未登録（tools に無い。ファクトリーのみの場合も含む）なら false を返す。
   */
  isDeferredAndHidden(name: string): boolean {
    const tool = this.tools.get(name);
    if (!tool) return false;
    return (
      this.isEffectivelyDeferred(tool) &&
      !tool.alwaysLoad &&
      !this.revealedDeferred.has(name) &&
      !this.config.getVisibleTools().has(name)
    );
  }

  /**
   * Clears the set of revealed deferred tools. Called by {@link LlmClient}
   * when a chat session is reset (e.g. `/clear`) so the new session starts
   * with no transient deferred reveals — the same state as any fresh
   * session. Session-setup reveals pinned via {@link pinDeferredToolReveal}
   * survive the reset (while still registered and deferred): they are part
   * of that fresh session's setup, not of the dropped session's discovery.
   *
   * 日本語
   * 表示済み遅延ツールの集合を消去する。チャットセッションがリセットされたとき（例: `/clear`）に
   * {@link LlmClient} から呼ばれ、新しいセッションが一時的な遅延ツールの表示を何も持たない — どの
   * 新規セッションとも同じ — 状態で始まるようにする。{@link pinDeferredToolReveal} で固定された
   * セッションセットアップの表示は（まだ登録済みかつ遅延である間は）リセットを生き残る: それらは
   * 捨てられたセッションの発見の一部ではなく、その新しいセッションのセットアップの一部だから。
   */
  clearRevealedDeferredTools(): void {
    this.revealedDeferred.clear();
    for (const name of this.pinnedDeferredReveals) {
      const tool = this.tools.get(name);
      if (tool && this.isEffectivelyDeferred(tool) && !tool.alwaysLoad) {
        this.revealedDeferred.add(name);
      }
    }
  }

  /**
   * Returns a lightweight summary of tools that are
   * deferred from the initial function-declaration list. Used to describe the
   * set of on-demand tools in the startup reminder so the model knows what is
   * reachable via ToolSearch + ToolCall. `alwaysLoad` tools and tools listed in
   * {@link Config.getVisibleTools} are excluded.
   *
   * Empty in CodeModeOnly: exec describes on-demand discovery without a full
   * startup catalog or the Direct-mode reminders' tool_call instructions.
   * The empty result also keeps the client's incomplete-bridge fallback, which
   * reveals ordinary deferred tools, from rewriting the exec declaration and
   * breaking the prompt cache when a deny rule removes tool_call.
   *
   * 日本語
   * 最初の関数宣言リストから遅延されているツールの軽量な要約を返す。起動時のリマインダーで
   * オンデマンドのツール群を説明し、ToolSearch + ToolCall で何に到達できるかをモデルに知らせるために使う。
   * `alwaysLoad` のツールと {@link Config.getVisibleTools} に列挙されたツールは除外する。
   *
   * CodeModeOnly では空: exec は完全な起動時カタログや Direct モードのリマインダーの tool_call 指示を
   * 使わずに、オンデマンドの発見を説明する。空の結果にすることで、拒否ルールが tool_call を取り除いた
   * ときに、通常の遅延ツールを表示するクライアントの「橋渡し不完全」フォールバックが exec の宣言を
   * 書き換えてプロンプトキャッシュを壊すことも防ぐ。
   * 【補足】表示済み（revealed）のツールもこの要約には含まれる（revealedDeferred は判定に使っていない）。
   */
  getDeferredToolSummary(): DeferredToolSummary[] {
    if (this.config.getToolMode?.() === ToolMode.CodeModeOnly) {
      return [];
    }
    const summary: DeferredToolSummary[] = [];
    this.tools.forEach((tool) => {
      if (
        this.isToolAvailable(tool.name) &&
        this.isEffectivelyDeferred(tool) &&
        !tool.alwaysLoad &&
        this.isToolDeclared(tool.name) &&
        !this.config.getVisibleTools().has(tool.name)
      ) {
        summary.push({
          name: tool.name,
          description: tool.description,
          ...(tool instanceof DiscoveredMCPTool
            ? { serverName: tool.serverName }
            : {}),
        });
      }
    });
    // Stable order so the startup reminder text is deterministic across runs.
    // 安定した順序にして、起動時リマインダーの文面が実行ごとに決定的になるようにする。
    summary.sort((a, b) => a.name.localeCompare(b.name));
    return summary;
  }

  /**
   * Reveals every deferred tool — bundled built-ins and MCP alike — when
   * the combined estimated token footprint of their schemas fits within
   * `budgetTokens`. A small deferred set can be cheaper to declare upfront
   * than to pay for bridge round trips. All-or-nothing on purpose — a partial
   * reveal would leave an arbitrary subset behind the bridge.
   *
   * Already-revealed tools count toward the total (reveal is
   * idempotent), so repeated calls cannot ratchet past the budget as MCP
   * servers come and go. Returns the number of newly revealed tools.
   *
   * 日本語
   * 遅延ツール — 同梱の組み込みも MCP も — のスキーマの推定トークン量の合計が `budgetTokens` に
   * 収まるとき、そのすべてを表示する。遅延ツールの集合が小さければ、橋渡しの往復コストを払うより
   * 最初から宣言した方が安く済むことがある。意図的に全か無か — 部分的に表示すると、任意の一部だけが
   * 橋渡しの後ろに残ってしまう。
   *
   * 表示済みのツールも合計に数える（表示は冪等）ので、MCP サーバーが出入りしても、繰り返しの呼び出しで
   * 予算を超えて少しずつ増えていくことはない。戻り値は新たに表示したツールの数。
   * 【補足】トークン数はスキーマの JSON 文字数を CHARS_PER_TOKEN で割った概算。
   */
  preloadDeferredToolsWithinBudget(budgetTokens: number): number {
    const candidates: string[] = [];
    let totalChars = 0;
    for (const tool of this.tools.values()) {
      if (!this.isToolAvailable(tool.name)) continue;
      if (!this.isEffectivelyDeferred(tool) || tool.alwaysLoad) continue;
      // Permission-deferred tools (#10075) are deliberately excluded: the
      // budget preload exists to stabilise the prompt cache for ordinary
      // deferred tools, but auto-revealing a demoted tool would re-add
      // exactly the schema the `settings.tools.eager` allowlist keeps out
      // of the eager request (#9827). Such tools stay reachable on demand
      // via ToolSearch + ToolCall.
      //
      // 日本語
      // 権限による遅延のツール（#10075）は意図的に除外する: 予算による事前読み込みは通常の遅延ツールに
      // ついてプロンプトキャッシュを安定させるためのものだが、格下げされたツールを自動表示すると、
      // `settings.tools.eager` 許可リストが最初のリクエストから外しているまさにそのスキーマを再追加
      // してしまう（#9827）。そうしたツールは ToolSearch + ToolCall で必要に応じて到達できるまま。
      if (this.permissionDeferred.has(tool.name)) continue;
      if (this.config.getVisibleTools().has(tool.name)) continue;
      candidates.push(tool.name);
      totalChars += JSON.stringify(tool.schema).length;
    }
    const estimatedTokens = Math.ceil(totalChars / CHARS_PER_TOKEN);
    if (candidates.length === 0) {
      debugLogger.debug(
        `preloadDeferredToolsWithinBudget: no deferrable tools to preload (budget=${budgetTokens} tokens).`,
      );
      return 0;
    }
    if (estimatedTokens > budgetTokens) {
      debugLogger.debug(
        `preloadDeferredToolsWithinBudget: keeping ${candidates.length} deferred tool(s) behind ToolSearch + ToolCall ` +
          `(estimated ${estimatedTokens} tokens > budget ${budgetTokens} tokens).`,
      );
      return 0;
    }
    let revealed = 0;
    for (const name of candidates) {
      if (!this.revealedDeferred.has(name)) {
        this.revealDeferredTool(name);
        revealed++;
      }
    }
    debugLogger.debug(
      `preloadDeferredToolsWithinBudget: preloading ${candidates.length} deferred tool(s) ` +
        `(estimated ${estimatedTokens} tokens <= budget ${budgetTokens} tokens); ${revealed} newly revealed.`,
    );
    return revealed;
  }

  // 【補足】MCP サーバーが初期化時に返した利用上の指示（instructions）をサーバー名ごとに返す。
  getMcpServerInstructions(): Map<string, string> {
    return this.mcpClientManager.getServerInstructions();
  }

  /**
   * Retrieves a filtered list of tool schemas based on a list of tool names.
   *
   * 日本語
   * ツール名の一覧に基づいて絞り込んだツールスキーマの一覧を取得する。
   * すべてのツールファクトリーが先に解決されている必要がある（@remarks の訳）。このメソッドを呼ぶ前に
   * {@link warmAll} を呼ぶこと。そうしないと、ファクトリーで登録されまだ読み込まれていないツールは
   * 黙って省かれる。
   * 【補足】使えるツールを限定したい場面（サブエージェント等）向け。遅延ツールの表示状態は見ず、
   * 指定された名前で登録済みかつ宣言可能なものはそのまま宣言に含める。
   * @param toolNames - An array of tool names to include.
   * @returns An array of FunctionDeclarations for the specified tools.
   * @remarks Requires all tool factories to be resolved first. Call
   * {@link warmAll} before invoking this method, otherwise factory-registered
   * tools that have not yet been loaded will be silently omitted.
   */
  getFunctionDeclarationsFiltered(toolNames: string[]): FunctionDeclaration[] {
    if (toolNames.length === 0) return [];
    if (this.factories.size > 0) {
      debugLogger.warn(
        `getFunctionDeclarationsFiltered() called with ${this.factories.size} unloaded ` +
          `tool factories. Call warmAll() first to avoid incomplete results.`,
      );
    }
    if (this.config.getToolMode?.() === ToolMode.CodeModeOnly) {
      return this.getCodeModeFunctionDeclarations(new Set(toolNames));
    }
    const declarations: FunctionDeclaration[] = [];
    for (const name of toolNames) {
      const tool = this.getTool(name);
      if (tool && this.isToolDeclared(tool.name)) {
        declarations.push(tool.schema);
      }
    }
    return declarations;
  }

  // 【補足】ツールをモデルへ宣言してよいか（能力ゲート）。modelAccess で公開されていない
  // メディアポリシー系ツールと、ゴール提案が利用できないときの propose_goal は宣言しない。
  // tool-search.ts・tool-call.ts も発見／呼び出し時にこれを確認する。
  isToolDeclared(name: string): boolean {
    const tool = this.tools.get(name);
    if (tool && isMediaPolicyToolHiddenFromModel(this.config, tool)) {
      return false;
    }
    return (
      name !== ToolNames.PROPOSE_GOAL || this.config.isGoalProposalAvailable()
    );
  }

  /** True under `ToolMode.CodeModeOnly`, where `tool_call` is hidden and refused. （`tool_call` が隠され拒否される `ToolMode.CodeModeOnly` のとき true。） */
  isCodeModeOnly(): boolean {
    return this.config.getToolMode?.() === ToolMode.CodeModeOnly;
  }

  /**
   * Returns an array of all registered and discovered tool names,
   * including tools that are registered via factory but not yet loaded.
   *
   * 日本語
   * 登録済みおよび発見済みのすべてのツール名の配列を返す。ファクトリーで登録され、
   * まだ読み込まれていないツールも含む。
   */
  getAllToolNames(): string[] {
    const names = new Set([...this.tools.keys(), ...this.factories.keys()]);
    return Array.from(names).filter((name) => this.isToolAvailable(name));
  }

  /**
   * Returns an array of all registered and discovered tool instances.
   * @remarks Requires all tool factories to be resolved first. Call
   * {@link warmAll} before invoking this method, otherwise factory-registered
   * tools that have not yet been loaded will be absent from the result.
   *
   * 日本語
   * 登録済みおよび発見済みのすべてのツールインスタンスの配列を返す。
   * すべてのツールファクトリーが先に解決されている必要がある（@remarks の訳）。このメソッドを呼ぶ前に
   * {@link warmAll} を呼ぶこと。そうしないと、ファクトリーで登録されまだ読み込まれていないツールは
   * 結果に含まれない。
   */
  getAllTools(): AnyDeclarativeTool[] {
    if (this.factories.size > 0) {
      debugLogger.warn(
        `getAllTools() called with ${this.factories.size} unloaded tool factories. ` +
          `Call warmAll() first to avoid incomplete results.`,
      );
    }
    return Array.from(this.tools.values())
      .filter((tool) => this.isToolAvailable(tool.name))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  /**
   * Returns an array of tools registered from a specific MCP server.
   * （特定の MCP サーバーから登録されたツールの配列を返す。）
   */
  getToolsByServer(serverName: string): AnyDeclarativeTool[] {
    const serverTools: AnyDeclarativeTool[] = [];
    for (const tool of this.tools.values()) {
      if ((tool as DiscoveredMCPTool)?.serverName === serverName) {
        serverTools.push(tool);
      }
    }
    return serverTools.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get the definition of a specific tool.
   * （特定のツールの定義を取得する。）
   * 【補足】実体化済みのツールだけを返す。遅延生成のツールも必要なら ensureTool() を使う。
   */
  getTool(name: string): AnyDeclarativeTool | undefined {
    return this.isToolAvailable(name) ? this.tools.get(name) : undefined;
  }

  // 【補足】アプリ（MCP Apps の UI）から呼ぶための MCP ツールを、サーバー名と元のツール名で取得する。
  // 無効化されていれば undefined。
  getMcpAppTool(
    serverName: string,
    rawName: string,
  ): DiscoveredMCPTool | undefined {
    const tool = this.mcpAppTools.get(JSON.stringify([serverName, rawName]));
    return tool && !this.isToolDisabled(tool.name, tool.disabledToolAliases)
      ? tool
      : undefined;
  }

  // 【補足】指定サーバーのいずれかの有効なツールが、その URI を UI リソースとして宣言しているか。
  hasMcpAppResource(serverName: string, uri: string): boolean {
    return [...this.tools.values(), ...this.mcpAppTools.values()].some(
      (tool) =>
        tool instanceof DiscoveredMCPTool &&
        tool.serverName === serverName &&
        tool.appResourceUri === uri &&
        !this.isToolDisabled(tool.name, tool.disabledToolAliases),
    );
  }

  // 【補足】MCP サーバーのリソースを読む。信頼されていないフォルダーでは安全のため拒否する。
  async readMcpResource(
    serverName: string,
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadResourceResult> {
    if (!this.config.isTrustedFolder()) {
      throw new Error('MCP resources are unavailable in untrusted folders.');
    }

    return this.mcpClientManager.readResource(serverName, uri, options);
  }

  /**
   * Stops all MCP clients, disposes tools, and cleans up resources.
   * This method is idempotent and safe to call multiple times.
   *
   * 日本語
   * すべての MCP クライアントを停止し、ツールを破棄し、リソースを片付ける。
   * このメソッドは冪等で、何度呼んでも安全。
   */
  async stop(): Promise<void> {
    this.mcpAppTools.clear();
    // Wait for any in-flight factory promises to settle before disposing, so
    // that tools which finish loading after stop() is called are still cleaned
    // up rather than leaking their listeners and resources.
    // 破棄する前に、実行中のファクトリーの Promise がすべて決着するのを待つ。そうすれば stop() の
    // 呼び出し後に読み込みを終えたツールも、リスナーやリソースを漏らさずに片付けられる。
    if (this.inflight.size > 0) {
      await Promise.allSettled(this.inflight.values());
    }

    for (const tool of this.tools.values()) {
      if ('dispose' in tool && typeof tool.dispose === 'function') {
        try {
          tool.dispose();
        } catch (error) {
          debugLogger.error(`Error disposing tool ${tool.name}:`, error);
        }
      }
    }

    try {
      await this.mcpClientManager.stop();
    } catch (error) {
      // Log but don't throw - cleanup should be best-effort
      // ログに出すが例外は投げない — 後片付けはベストエフォートであるべき
      debugLogger.error('Error stopping MCP clients:', error);
    }
  }
}
