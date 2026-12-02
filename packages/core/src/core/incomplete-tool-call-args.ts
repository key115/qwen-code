/**
 * Marker for tool calls whose arguments arrived unterminated and were repaired
 * into shape by the streaming parser.
 *
 * The scheduler's reject-incomplete-file-writes guard keys on
 * `wasOutputTruncated`, which `turn.ts` derives solely from
 * `finishReason === MAX_TOKENS`. That derivation conflates two different
 * facts: that the arguments were incomplete, and that the output token limit
 * is what cut them. QwenLM/qwen-code#12970 fixed the second half — a provider
 * reporting usage far below the ceiling was not cut off, so rewriting its
 * finish reason to `length` misdiagnosed malformed generation as truncation —
 * but suppressing the rewrite also cleared `wasOutputTruncated`, silently
 * disarming the guard on exactly the responses whose arguments really were
 * incomplete. A repaired half-written `write_file` then executed where the
 * previous behaviour rejected it.
 *
 * This marker carries the fact the guard needs separately from the diagnosis
 * the user-visible message needs, so correcting one cannot withdraw the other.
 * It follows the `PROVIDER_TOOL_CALL_ID` precedent in `toolCallIdUtils.ts`:
 * a non-enumerable symbol on the `FunctionCall`, which survives
 * `GenerateContentResponse.functionCalls` because that getter returns the same
 * object references the converter assigned, and never reaches the wire, a log,
 * or `Object.keys`. Being non-enumerable also means it does not survive an
 * object spread, so every layer that rebuilds a call into a fresh literal must
 * carry it across explicitly (`carryIncompleteArgumentsMarker`).
 *
 * 日本語
 * 引数が途中で途切れた状態で届き、ストリーミングパーサーが形だけ修復したツール呼び出しに付けるマーカー。
 *
 * スケジューラーの「不完全なファイル書き込みを拒否する」ガードは `wasOutputTruncated` を見て判断するが、
 * `turn.ts` はこれを `finishReason === MAX_TOKENS` だけから導出している。この導出は 2 つの別々の事実、
 * すなわち「引数が不完全だった」ことと「出力トークン上限がそれを切った」ことを混同している。
 * QwenLM/qwen-code#12970 は後者を修正した — 使用量が上限よりはるかに少ないと報告するプロバイダーは
 * 上限で切られたのではないので、その終了理由を `length` に書き換えると、壊れた生成を「切り詰め」と
 * 誤診してしまう — しかし書き換えを抑止したことで `wasOutputTruncated` も消え、引数が本当に不完全だった
 * まさにその応答でガードが黙って無効化された。その結果、修復された書きかけの `write_file` が、
 * 以前なら拒否されていたのに実行されてしまった。
 *
 * このマーカーは、ガードが必要とする事実を、ユーザー向けメッセージが必要とする診断とは別に運ぶ。
 * そのため一方を修正しても、もう一方が取り消されることはない。
 * `toolCallIdUtils.ts` の `PROVIDER_TOOL_CALL_ID` の前例に倣い、`FunctionCall` 上の列挙不可（non-enumerable）な
 * シンボルとして持たせる。`GenerateContentResponse.functionCalls` のゲッターはコンバーターが代入したのと同じ
 * オブジェクト参照を返すのでマーカーは保持され、しかも送信データ・ログ・`Object.keys` には決して現れない。
 * 列挙不可であることは、オブジェクトスプレッドでは引き継がれないことも意味する。したがって呼び出しを
 * 新しいリテラルに作り直す層はどれも、明示的にマーカーを引き継がなければならない
 * （`carryIncompleteArgumentsMarker`）。
 *
 * 【補足】このファイルの役割と流れ:
 *   1. 付与: openaiContentGenerator/pipeline.ts と openaiContentGenerator/converter.ts が、修復した引数を持つ
 *      パーツに markToolCallArgumentsIncomplete() を呼ぶ。
 *   2. 引き継ぎ: toolCallIdUtils.ts の正規化処理が carryIncompleteArgumentsMarker() でコピー先へ移す。
 *   3. 参照: core/turn.ts と agents/runtime/agent-core.ts（および packages/cli の acp-integration/session/Session.ts）が
 *      toolCallArgumentsWereIncomplete() で判定し、ツール呼び出し要求に `hadIncompleteArguments: true` を付ける。
 *      スケジューラー側のガードがこれを見て、不完全な書き込み系ツールの実行を拒否する。
 * Symbol は一意なキーを作る JavaScript の仕組みで、文字列キーと衝突せず、JSON.stringify にも出ない。
 */
import type { FunctionCall, Part } from '@google/genai';

// 【補足】マーカー用の一意なシンボルキー。モジュール外には公開せず、下の関数経由でのみ読み書きする。
const INCOMPLETE_TOOL_CALL_ARGS = Symbol('incompleteToolCallArgs');

// 【補足】交差型（intersection type）`A & B` で、FunctionCall にシンボルキーのプロパティを足した型を表す。
// 実行時の型ではなく、下の読み取り時に型エラーを避けるためだけの型。
type FunctionCallWithIncompleteArgs = FunctionCall & {
  [INCOMPLETE_TOOL_CALL_ARGS]?: true;
};

/** Marks every function call in `parts` as having arrived unterminated. （`parts` 内のすべての関数呼び出しに「途中で途切れて届いた」印を付ける） */
// 【補足】Object.defineProperty で enumerable: false を指定するのが要点。通常代入だと列挙可能になり、
// ログやシリアライズ、送信ペイロードに漏れてしまう。
export function markToolCallArgumentsIncomplete(
  parts: readonly Part[] | undefined,
): void {
  for (const part of parts ?? []) {
    const functionCall = part?.functionCall;
    if (!functionCall) continue;
    Object.defineProperty(functionCall, INCOMPLETE_TOOL_CALL_ARGS, {
      value: true,
      enumerable: false,
    });
  }
}

// 【補足】マーカーが付いているか（＝引数が修復済みの不完全なものか）を返す。turn.ts / agent-core.ts /
// cli の Session.ts、および本ファイルの carryIncompleteArgumentsMarker() から呼ばれる。
export function toolCallArgumentsWereIncomplete(
  functionCall: FunctionCall,
): boolean {
  return (
    (functionCall as FunctionCallWithIncompleteArgs)[
      INCOMPLETE_TOOL_CALL_ARGS
    ] === true
  );
}

/**
 * Carries the marker from `source` onto `target`, a rebuilt copy of the same
 * call. Object spread copies only *enumerable* own properties, so any layer
 * that normalizes a `FunctionCall` into a fresh literal would silently drop
 * the marker and disarm the guard — exactly the failure this module exists to
 * prevent. `normalizeModelToolCallIds` calls this the same way it re-attaches
 * `PROVIDER_TOOL_CALL_ID`.
 *
 * 日本語
 * 同じ呼び出しを作り直したコピーである `target` に、`source` のマーカーを引き継ぐ。オブジェクトスプレッドは
 * *列挙可能な* 自身のプロパティしかコピーしないため、`FunctionCall` を新しいリテラルに正規化する層は
 * どれもマーカーを黙って落とし、ガードを無効化してしまう — まさにこのモジュールが防ぐために存在する失敗である。
 * `normalizeModelToolCallIds` は `PROVIDER_TOOL_CALL_ID` を付け直すのと同じやり方でこれを呼ぶ。
 */
export function carryIncompleteArgumentsMarker(
  source: FunctionCall,
  target: FunctionCall,
): void {
  if (!toolCallArgumentsWereIncomplete(source)) return;
  Object.defineProperty(target, INCOMPLETE_TOOL_CALL_ARGS, {
    value: true,
    enumerable: false,
  });
}
