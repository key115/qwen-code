/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../config/config.js';
import type { CompletedToolCall } from '../core/coreToolScheduler.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
} from '../core/turn.js';
import {
  ToolNames,
  canonicalToolName,
  resolveRegisteredToolName,
} from '../tools/tool-names.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { MOD_MAX_BYTES, MOD_MAX_DEPTH } from './types.js';
import { jsonDepth, record, validateInput } from './dispatch.js';
import {
  MOD_TOOL_RESERVED,
  type ModToolCall,
  type ModToolCallInput,
  type ModToolCheck,
  type ModToolResult,
} from './tool-events.js';

// 【補足】このファイルの役割: モデルが要求したツール呼び出しを、Mod の tool.call フック
// （ミドルウェア）経由で実行し、その結果を通常のツール応答（ToolCallResponseInfo）に組み立て直す。
// 呼び出し元: packages/cli/src/services/interactive-mod-tool-scheduler.ts（ツールスケジューラの Mod 対応版）。
//   1. modToolRequest() で「Mod に見せてよいツール呼び出しか」を判定し、実際に実行される形に正規化する。
//   2. executeModTool() で Mod ミドルウェアを呼び、Mod が next() するたびに実ツールを実行する。
// 安全上の要点: Mod は結果の見せ方を変えられるが、拒否・キャンセルされた実行を「成功」に
// 見せかけることはできず、どの試行で出た停止要求（hookStopReason）も維持される。

// 【補足】ツール呼び出しを Mod に見せる対象か判定し、見せるなら正規化したリクエストを返す
// （undefined なら Mod を通さず通常実行）。除外されるもの:
//   - ゴール文脈（goalContext）付きの呼び出し、固定ポリシー由来（fixed_policy）の呼び出し
//   - 構造化出力・ツール検索・メモリ検索などの内部ツール
// 遅延ロードツールを呼ぶための中継ツール（ToolNames.TOOL_CALL）の場合は、引数 name/arguments から
// 実際の対象ツールを解決し（arguments が JSON 文字列ならパース）、対象が「遅延かつ非表示」の登録ツールで
// ある場合に限り、対象ツール名と引数に差し替えたリクエストを返す。
export async function modToolRequest(
  config: Config,
  request: ToolCallRequestInfo,
): Promise<ToolCallRequestInfo | undefined> {
  const name = canonicalToolName(request.name);
  if (
    request.goalContext ||
    name === ToolNames.STRUCTURED_OUTPUT ||
    name === ToolNames.TOOL_SEARCH ||
    name === ToolNames.SEARCH_MEMORY ||
    request.executionOrigin?.kind === 'fixed_policy'
  )
    return undefined;
  if (name !== ToolNames.TOOL_CALL)
    return config.getToolRegistry().getTool(name) ||
      config.getToolRegistry().getAllToolNames().includes(name)
      ? { ...request, name }
      : undefined;
  const targetName = request.args['name'];
  let args = request.args['arguments'];
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (typeof targetName !== 'string' || !record(args)) return undefined;
  const registry = config.getToolRegistry();
  const resolved = resolveRegisteredToolName(
    canonicalToolName(targetName),
    registry.getAllToolNames(),
  );
  if (
    typeof resolved !== 'string' ||
    resolved === ToolNames.TOOL_CALL ||
    resolved === ToolNames.TOOL_SEARCH ||
    resolved === ToolNames.SEARCH_MEMORY
  )
    return undefined;
  let target;
  try {
    target = await registry.ensureTool(resolved);
  } catch {
    return undefined;
  }
  if (
    !target ||
    !registry.isDeferredAndHidden(target.name) ||
    target.name === ToolNames.STRUCTURED_OUTPUT
  )
    return undefined;
  return { ...request, name: target.name, args };
}

// 【補足】Mod の tool.call ミドルウェアを通してツールを実行する。
// 引数: request = モデルが出した元の呼び出し、execution = modToolRequest() で正規化した呼び出し、
//   middleware = Mod チェーン（mod-session.ts の toolCall() が作り runtime.ts の runTool() を呼ぶ）、
//   execute = 実ツールを 1 回実行する関数（スケジューラ側）。
// 流れ:
//   1. ツール引数をトップレベルに展開した Mod 入力を作る。予約フィールドと同名の引数は $shadowed に退避。
//   2. middleware を呼ぶ。Mod が next(changed) を呼ぶたびに（最大 64 回）、予約フィールドを除いた引数に
//      $shadowed を戻して実ツールを実行し、結果を ref 番号付きで Mod に返す（refs に保存）。
//      結果 JSON が大きすぎる（MOD_MAX_BYTES の半分超）・深すぎる場合は代わりのメッセージを返す。
//   3. Mod の最終回答から、モデルに返す ToolCallResponseInfo を組み立てる（後半の分岐を参照）。
// ミドルウェア自体が例外を投げた場合は deny 扱いにする。
export async function executeModTool(
  request: ToolCallRequestInfo,
  execution: ToolCallRequestInfo,
  middleware: ModToolCall,
  execute: (
    request: ToolCallRequestInfo,
    signal: AbortSignal,
    check: ModToolCheck,
  ) => Promise<CompletedToolCall>,
  signal: AbortSignal,
): Promise<{ response: ToolCallResponseInfo; completed?: CompletedToolCall }> {
  const shadowed = Object.fromEntries(
    MOD_TOOL_RESERVED.filter((key) => Object.hasOwn(execution.args, key)).map(
      (key) => [key, execution.args[key]],
    ),
  );
  const input: ModToolCallInput = {
    ...execution.args,
    tool: execution.name,
    tool_use_id: request.callId,
  };
  for (const key of MOD_TOOL_RESERVED) delete input[key];
  input.tool = execution.name;
  input.tool_use_id = request.callId;
  if (Object.keys(shadowed).length) input['$shadowed'] = shadowed;
  const refs = new Map<
    number,
    {
      completed: CompletedToolCall;
      value: Exclude<ModToolResult, { deny: string }>;
    }
  >();
  // 【補足】latest = 最後に実行した試行、executed = 実際に「実行された」試行の代表
  // （success を優先し、success が無ければ error。not_started/cancelled は含めない）、
  // hookStopReason = いずれかの試行で最初に出たターン停止要求。
  let latest: CompletedToolCall | undefined;
  let executed: CompletedToolCall | undefined;
  let hookStopReason: string | undefined;
  let attempts = 0;
  let answer: ModToolResult;
  try {
    answer = await middleware(
      input,
      async (changed, active, check) => {
        active.throwIfAborted();
        validateInput('tool.call', changed, input);
        if (++attempts > 64)
          throw new Error('Mod tool execution limit exceeded.');
        const args = { ...changed };
        for (const key of MOD_TOOL_RESERVED) delete args[key];
        Object.assign(args, shadowed);
        const nativeRequest =
          canonicalToolName(request.name) === ToolNames.TOOL_CALL
            ? {
                ...request,
                args: { ...request.args, arguments: structuredClone(args) },
              }
            : { ...request, args: structuredClone(args) };
        const completed = await execute(nativeRequest, active, check);
        latest = completed;
        hookStopReason ??= completed.response.hookStopReason;
        if (
          completed.response.executionStatus === 'success' ||
          (completed.response.executionStatus === 'error' &&
            executed?.response.executionStatus !== 'success')
        )
          executed = completed;
        const response = completed.response;
        let result: unknown =
          response.responseParts.find((part) => part.functionResponse)
            ?.functionResponse?.response ?? {};
        let json = JSON.stringify(result);
        if (
          Buffer.byteLength(json) > MOD_MAX_BYTES / 2 ||
          jsonDepth(json) > MOD_MAX_DEPTH / 2
        ) {
          result = {
            output:
              '[Native tool result exceeds the Mod payload limit; return this reference unchanged to retain it.]',
          };
          json = JSON.stringify(result);
        }
        const value = {
          ref: attempts,
          result: JSON.parse(json) as unknown,
          text: (record(result) && typeof result['output'] === 'string'
            ? result['output']
            : json
          ).slice(0, 16_000),
          ...(response.error ? { isError: true as const } : {}),
        };
        refs.set(attempts, { completed, value });
        return value;
      },
      signal,
    );
  } catch (error) {
    answer = { deny: `Mod tool dispatch failed: ${String(error)}` };
  }
  // The Mod selects the visible result, but any native attempt can stop the turn.
  // どの結果を見せるかは Mod が選ぶが、ターンを止める要求はどのネイティブ試行から出たものでも有効にする。
  const finish = (
    response: ToolCallResponseInfo,
    completed?: CompletedToolCall,
  ) => ({
    response:
      hookStopReason === undefined ? response : { ...response, hookStopReason },
    completed,
  });
  const referenced =
    !('deny' in answer) && answer.ref !== undefined
      ? refs.get(answer.ref)
      : undefined;
  const selected = referenced?.completed ?? latest;
  const native = selected?.response;
  // A result rewrite cannot turn refusal or cancellation into successful work.
  // 結果を書き換えても、拒否やキャンセルを「成功した作業」に変えることはできない。
  // 【補足】以降の分岐:
  //   (a) 最後の試行が未開始（not_started。権限拒否など）かキャンセルなら、Mod の回答は無視する。
  //       それ以前に実行済みの試行が無ければ最後の応答をそのまま返し、あれば
  //       「前の試行は実行されたが後の試行が失敗した」というエラー応答を作る。
  //   (b) Mod が ref で参照した結果を無加工で返した場合は、元のネイティブ応答をそのまま使う。
  //   (c) それ以外（deny、または書き換えた結果）は Mod の値から新しい応答を組み立てる。
  if (
    latest?.response.error &&
    (latest.response.executionStatus === 'not_started' ||
      latest.response.executionStatus === 'cancelled')
  ) {
    if (!executed) return finish(latest.response, latest);
    const message = `An earlier Mod tool attempt ran. A later attempt failed: ${latest.response.error.message}`;
    return finish(
      {
        ...latest.response,
        executionStatus: executed.response.executionStatus,
        error: new Error(message),
        resultDisplay: message,
        contentLength: message.length,
        responseParts: [
          {
            functionResponse: {
              id: request.callId,
              name: request.name,
              response: { error: message },
            },
          },
        ],
      },
      executed,
    );
  }
  if (
    referenced &&
    !('deny' in answer) &&
    isDeepStrictEqual(answer.result, referenced.value.result)
  ) {
    return finish(
      {
        ...referenced.completed.response,
        executionStatus:
          executed?.response.executionStatus ??
          referenced.completed.response.executionStatus,
      },
      executed ?? referenced.completed,
    );
  }
  // 【補足】(c) の組み立て。deny の場合、ツールが既に実行済みかどうかで文言を変える
  // （実行済みなら「結果を Mod が差し止めた」、未実行なら「Mod が拒否した」）。
  // Mod の result が { output?, error? } の文字列だけなら関数応答としてそのまま使い、
  // それ以外は output に文字列化して包む。
  const message =
    'deny' in answer
      ? `${executed ? 'The tool ran; a Mod withheld its result. ' : 'Tool denied by Mod. '}${answer.deny}`
      : undefined;
  const result =
    'deny' in answer
      ? { error: message }
      : record(answer.result) &&
          Object.entries(answer.result).every(
            ([key, value]) =>
              (key === 'output' || key === 'error') &&
              typeof value === 'string',
          )
        ? answer.result
        : {
            output:
              typeof answer.result === 'string'
                ? answer.result
                : JSON.stringify(answer.result),
          };
  const text = JSON.stringify(result);
  const error = message
    ? new Error(message)
    : (native?.error ??
      (!('deny' in answer) && answer.isError
        ? new Error('Mod returned an error result.')
        : undefined));
  const response: ToolCallResponseInfo = {
    ...native,
    callId: request.callId,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: request.name,
          response: result,
        },
      },
    ],
    resultDisplay: text,
    contentLength: text.length,
    executionStatus:
      executed?.response.executionStatus ??
      native?.executionStatus ??
      'not_started',
    error,
    errorType:
      native?.errorType ?? (error ? ToolErrorType.EXECUTION_DENIED : undefined),
  };
  return finish(response, executed ?? selected);
}
