/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode ツールと CodeModeWait ツールを定義する。
// CodeMode は、モデルが JavaScript の非同期関数本体を書き、その中から tools.<name>(...) で
// 他のツール（Read/Edit/Bash 等）をプログラム的に呼び出せる仕組み。複数ツール呼び出しを 1 回の
// スクリプトにまとめられるので、往復回数とトークンを削減できる。
// 基本の流れ:
//   1. CodeMode: スクリプトを「セル（cell）」として起動し、yield_time_ms だけ待って途中経過を返す。
//   2. まだ終わっていなければ、モデルは CodeModeWait に cell_id を渡して続きを待つ（cancel:true で中止）。
//   3. 完了したらセルを退役（retire）させ、結果（出力・画像・変更点）をモデルへ返す。
// 実体は codemode/ ディレクトリ（session.ts=セル管理、runtime.ts=スクリプト実行環境、
// scope.ts=子ツール実行スコープ、host.ts=スクリプトとホストの橋渡し、result.ts=結果整形）にある。

import {
  CODE_MODE_DESCRIPTION,
  CODE_MODE_WAIT_DESCRIPTION,
} from '../codemode/description.js';
import { createCodeModeCell, getCodeModeCell } from '../codemode/session.js';
import {
  MODEL_ONLY_HINTS,
  SCRIPT_LIMITS,
  type ScriptResult,
} from '../codemode/types.js';
import { buildCodeModeResult } from '../codemode/result.js';
import type { CodeModeCell } from '../codemode/cells.js';
import type { CodeModeHost, CodeModeSummary } from '../codemode/host.js';
import { getErrorMessage } from '../utils/errors.js';
import { runLogger } from '../utils/runLogger.js';
import { defineDeclarativeTool } from './define-tool.js';
import { Kind, type ToolResult } from './tools.js';
import type { ToolUseContext } from './tool-types.js';
import type { Config } from '../config/config.js';
import { CODE_MODE_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME } from './tool-names.js';

interface CodeModeParams {
  code: string;
  description?: string;
  yield_time_ms?: number;
  max_output_tokens?: number;
}

interface CodeModeWaitParams {
  cell_id: string;
  cancel?: boolean;
  yield_time_ms?: number;
  max_output_tokens?: number;
}

// 【補足】両ツール共通の引数スキーマ部品。yield_time_ms は「結果を返すまで待つ時間」で、スクリプト自体の
// 実行時間上限は変えない。max_output_tokens は 1 回の応答で返す出力のトークン上限。
const yieldTime = {
  type: 'integer',
  minimum: 0,
  description: `Milliseconds to wait before returning the current status; default ${SCRIPT_LIMITS.defaultYieldMs}, capped at ${SCRIPT_LIMITS.maxYieldMs}. Does not change the script's execution budget.`,
};
const maxOutputTokens = {
  type: 'integer',
  minimum: 1,
  description: `Token budget for each response, clamped to ${SCRIPT_LIMITS.minOutputTokens}-${SCRIPT_LIMITS.maxOutputTokens}; default ${SCRIPT_LIMITS.defaultOutputTokens}. Oversized output keeps head and tail, favouring the return value; the full-report path is included when saving succeeds.`,
};

// 【補足】`satisfies Record<keyof CodeModeParams, unknown>` で、スキーマのキーが CodeModeParams の
// プロパティと過不足なく一致することをコンパイル時に検査している。
// String.raw はバックスラッシュをエスケープとして解釈しないテンプレートリテラル（Windows パスの例示のため）。
const CODE_MODE_PARAMETER_PROPERTIES = {
  code: {
    type: 'string',
    description: String.raw`JavaScript async function body with top-level await and return, without a wrapper or Markdown fences. When writing raw JSON arguments, encode the source once as the code string.
For the literal path C:\tmp, JS source: return 'C:\\tmp'
Raw JSON arguments: {"code":"return 'C:\\\\tmp'"}`,
  },
  description: {
    type: 'string',
    description:
      "A short, user-visible title for this call. Use the user's language and name the action and its target.",
  },
  yield_time_ms: yieldTime,
  max_output_tokens: maxOutputTokens,
} satisfies Record<keyof CodeModeParams, unknown>;

const CODE_MODE_WAIT_PARAMETER_PROPERTIES = {
  cell_id: {
    type: 'string',
    description: 'The cell_id CodeMode returned for the running script.',
  },
  cancel: {
    type: 'boolean',
    description: 'Stop the script and its child calls instead of waiting.',
  },
  yield_time_ms: yieldTime,
  max_output_tokens: maxOutputTokens,
} satisfies Record<keyof CodeModeWaitParams, unknown>;

const CODE_MODE_PARAM_NAMES = Object.keys(CODE_MODE_PARAMETER_PROPERTIES);

const errorResult = (message: string): ToolResult => ({
  llmContent: message,
  returnDisplay: message,
  isError: true,
});

/** Undefined when the caller has no agent loop context to own the cell. （セルの所有者となるエージェントループのコンテキストが無ければ undefined）
 * 【補足】セルは (config, sessionId, agentId) の組で識別されるため、その 3 つを取り出す。 */
function identity(ctx: ToolUseContext) {
  const loop = ctx.agentLoopContext;
  if (!loop) return undefined;
  return {
    config: loop.config,
    sessionId: ctx.sessionId ?? loop.config.getSessionId(),
    agentId: ctx.agentId ?? loop.agentId,
  };
}

const NO_CONTEXT =
  'CodeMode requires an agent loop context that owns permissions and hooks.';

/** One poll of a cell, shared by exec, wait and cancel. （セルを 1 回ポーリングする処理。実行・待機・キャンセルで共用） */
async function pollCell(
  ctx: ToolUseContext,
  cell: CodeModeCell,
  params: { yield_time_ms?: number; max_output_tokens?: number },
  cancel: boolean,
): Promise<ToolResult> {
  // 【補足】手順:
  //   1. 待ち時間を上限内に丸め、セルの進捗を yieldMs だけ待って取得（cancel なら中止を指示）。
  //   2. スクリプト中の子ツールが生んだフック出力を ctx に引き渡す。
  //   3. 完了していればセルを退役させ、結果を整形する。
  const yieldMs = Math.min(
    params.yield_time_ms ?? SCRIPT_LIMITS.defaultYieldMs,
    SCRIPT_LIMITS.maxYieldMs,
  );
  const slice = await cell.poll({
    yieldMs,
    signal: ctx.signal,
    onUpdate: ctx.updateOutput,
    cancel,
  });
  cell.deliverHooks(ctx);
  if (slice.completion) await cell.retire();
  const result = await buildCodeModeResult(
    ctx,
    cell,
    slice,
    params.max_output_tokens,
  );
  // A zero-yield spin on a silent cell must still trip the doom-loop guard.
  // 出力のないセルを待ち時間 0 で空回しするポーリングは、無限ループ防止（doom-loop guard）に検知させる必要がある。
  // 【補足】進捗があったポーリングだけ repeatNeutral=true にして、繰り返し呼び出し検知の対象から外す。
  const progressed =
    yieldMs >= SCRIPT_LIMITS.defaultYieldMs ||
    slice.output.length > 0 ||
    slice.images.length > 0;
  if (!slice.completion && !cancel && progressed) result.repeatNeutral = true;
  return result;
}

/**
 * A failed close must not erase the call receipt: child side effects have landed
 * and the report's `changes:` list is how a retry knows which steps to skip.
 *
 * 日本語
 * スコープのクローズに失敗しても、呼び出しの記録（レシート）を消してはならない。子ツールの副作用は
 * 既に発生しており、レポートの `changes:` 一覧こそが、再試行時にどの手順を飛ばすべきかを知る手段だから。
 * 【補足】そのため例外を握りつぶし、進捗情報を残したまま「ターン終了」扱いのサマリーを返す。
 */
async function closeScope(
  host: CodeModeHost,
  result: ScriptResult,
): Promise<CodeModeSummary> {
  try {
    return await host.close(result.status, result.storeWrites);
  } catch (error) {
    runLogger.warn('[CodeMode] Scope close failed', error);
    return {
      ...host.progress(),
      endsTurn: true,
      newMessages: [],
      stopReason: `CodeMode could not finalize its tool scope: ${getErrorMessage(error)}`,
    };
  }
}

// 【補足】defineDeclarativeTool（tools/define-tool.ts）はクラスを書かずに設定オブジェクトからツールを作るヘルパー。
export const CodeModeTool = defineDeclarativeTool<
  CodeModeParams,
  ToolResult,
  Config
>({
  name: CODE_MODE_TOOL_NAME,
  displayName: CODE_MODE_TOOL_NAME,
  description: CODE_MODE_DESCRIPTION,
  kind: Kind.Other,
  canUpdateOutput: true,
  // CodeMode applies its own token budget and persists the complete report.
  // CodeMode は独自のトークン予算を適用し、完全なレポートを保存するので、汎用の結果サイズ上限は掛けない。
  maxResultSizeChars: Infinity,
  // 【補足】他ツールとの並列実行は不可（スクリプト内で任意のツールを呼ぶため）。
  isConcurrencySafe: () => false,
  exposureHints: MODEL_ONLY_HINTS,
  parameterSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['code'],
    properties: CODE_MODE_PARAMETER_PROPERTIES,
  },
  formatParameterValidationError: (error, params) => {
    if (params === null || typeof params !== 'object' || Array.isArray(params))
      return error;
    // Derive correction from the declared schema, independent of validator wording.
    // 検証器のエラー文言に依存せず、宣言済みスキーマから修正案を導く。
    // 【補足】モデルが子ツールの引数（file_path 等）をトップレベルに書く誤りが多いため、正しい書き方を案内する。
    const unexpected = Object.keys(params).filter(
      (name) => !CODE_MODE_PARAM_NAMES.includes(name),
    );
    if (!unexpected.length) return error;
    return (
      `Unexpected CodeMode top-level field${unexpected.length === 1 ? '' : 's'}: ${unexpected.join(', ')}. ` +
      `Only ${CODE_MODE_PARAM_NAMES.join(', ')} are accepted. ` +
      (unexpected.includes('cell_id')
        ? `Continue or cancel a running script with ${CODE_MODE_WAIT_TOOL_NAME}.`
        : 'Put child tool arguments such as file_path, old_string and new_string inside the tools.<name>(...) call in code.')
    );
  },
  validateParams: (params) =>
    Buffer.byteLength(params.code) > SCRIPT_LIMITS.codeBytes
      ? `Code exceeds ${SCRIPT_LIMITS.codeBytes / 1024} KiB`
      : null,
  getDescription: ({ description }) => description?.trim() || 'exec CodeMode script',
  // 【補足】CodeMode の実行:
  //   1. 同じセッション/エージェントで実行中のセルがあれば拒否（同時に 1 セルのみ）。
  //   2. セルを作成し、cell.start() に「スクリプトを実際に走らせる非同期関数」を渡してバックグラウンド起動。
  //      - 実行環境モジュールは動的 import で遅延ロード（使わないセッションの起動を軽くするため）。
  //      - スクリプトが使う MCP サーバーの接続を待ち、子ツール実行スコープとホストを作る。
  //      - ScriptRuntime で実行。実行基盤自体の失敗は status:'error' の結果に変換する。
  //      - 最後にスコープを閉じてサマリーを作る。
  //   3. 起動直後に pollCell で yield_time_ms だけ待ち、途中経過または完了結果を返す。
  execute: async (params, ctx) => {
    const identified = identity(ctx);
    if (!identified) return errorResult(NO_CONTEXT);
    const { config, sessionId, agentId } = identified;
    const existing = getCodeModeCell(config, sessionId, agentId);
    if (existing)
      return errorResult(
        `CodeMode cell ${existing.id} is still running. Call ${CODE_MODE_WAIT_TOOL_NAME} with this cell_id to wait for it, or with cancel: true to stop it, before starting another script.`,
      );
    if (!ctx.queryLifecycle)
      return errorResult(
        'CodeMode requires a query lifecycle to cancel and retire its cells.',
      );
    const cell = createCodeModeCell(
      config,
      sessionId,
      agentId,
      ctx.queryLifecycle,
    );
    cell.rootToolUseId = ctx.callId;
    cell.start(async (running) => {
      const [
        { ScriptRuntime },
        { ToolExecutionScope },
        { CodeModeHost, waitForScriptMcpServers },
      ] = await Promise.all([
        import('../codemode/runtime.js'),
        import('../codemode/scope.js'),
        import('../codemode/host.js'),
      ]);
      // The scope binds the callable tools when it is created.
      // スコープは生成時に呼び出し可能なツールを確定させるので、先に MCP サーバーの準備を待つ。
      await waitForScriptMcpServers(
        config,
        params.code,
        running.controller.signal,
      );
      const host = new CodeModeHost(
        ctx,
        new ToolExecutionScope(
          {
            ...ctx,
            signal: running.controller.signal,
            pendingHookOutputs: running.hookOutputs,
            pendingHookAttachments: running.hookAttachments,
            updateOutput: (output) => running.publish(output),
          },
          running.toolCallScopeId,
        ),
        sessionId,
        agentId,
      );
      running.getProgress = () => host.progress();
      let result: ScriptResult;
      try {
        result = await ScriptRuntime.shared().execute(
          {
            code: params.code,
            ...host.describeTools(),
            signal: host.signal,
            timeoutMs: SCRIPT_LIMITS.cellTimeoutMs,
            onOutput: (text) => running.output.push(text),
            onImage: (image) => running.images.push(image),
          },
          host,
        );
      } catch (error) {
        result = {
          status: 'error',
          output: running.output,
          errorKind: 'runtime_transport',
          error:
            error instanceof Error
              ? error.message.slice(0, 4000)
              : 'Script runtime failed',
        };
      }
      return {
        result,
        summary: await closeScope(host, result),
      };
    });
    return pollCell(ctx, cell, params, false);
  },
});

/** Always registered, removed and declared together with CodeMode. （常に CodeMode と一緒に登録・削除・宣言されるコンパニオンツール。実行中セルの待機/中止に使う） */
export const CodeModeWaitTool = defineDeclarativeTool<
  CodeModeWaitParams,
  ToolResult,
  Config
>({
  name: CODE_MODE_WAIT_TOOL_NAME,
  displayName: CODE_MODE_WAIT_TOOL_NAME,
  description: CODE_MODE_WAIT_DESCRIPTION,
  kind: Kind.Other,
  canUpdateOutput: true,
  maxResultSizeChars: Infinity,
  isConcurrencySafe: () => false,
  exposureHints: { companionOf: CODE_MODE_TOOL_NAME, modelOnly: true },
  parameterSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['cell_id'],
    properties: CODE_MODE_WAIT_PARAMETER_PROPERTIES,
  },
  validateParams: (params) =>
    params.cell_id ? null : 'cell_id must be the cell_id CodeMode returned',
  getDescription: (params) =>
    `${params.cancel ? 'cancel' : 'wait'} CodeMode script`,
  execute: async (params, ctx) => {
    const identified = identity(ctx);
    if (!identified) return errorResult(NO_CONTEXT);
    const { config, sessionId, agentId } = identified;
    const cell = getCodeModeCell(config, sessionId, agentId);
    // 【補足】cell?.id はオプショナルチェーン（cell が undefined なら undefined）。セルが無い、または ID 不一致ならエラー。
    if (cell?.id !== params.cell_id)
      return errorResult(
        cell
          ? `Unknown CodeMode cell. This session/agent has cell ${cell.id}; pass that cell_id instead.`
          : 'Unknown CodeMode cell for this session/agent. Cells do not survive a completed query, session reset or process restart.',
      );
    return pollCell(ctx, cell, params, params.cancel === true);
  },
});
