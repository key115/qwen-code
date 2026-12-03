/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Hook output attachment generator.
 *
 *   drainHookOutputAttachments() — synchronous queue drain
 *
 * The queue (ctx.pendingHookOutputs) is populated by the agent loop when
 * hook results contain additionalContext or stdout for model injection.
 * Each item is emitted as a typed attachment and then normalized before the
 * next API request. Some attachment types become <system-reminder> messages;
 * others are transcript/UI-only and normalize to [].
 *
 * The `sourceType` field on PendingHookOutput determines which attachment
 * type is produced:
 *   'stdout'           → hook_success     (reaches model for SessionStart/UserPromptSubmit)
 *   'systemMessage'    → hook_system_message (UI-only, never to model)
 *   'blockingError'    → hook_blocking_error (system-reminder to model)
 *   'stoppedContinuation' → hook_stopped_continuation
 *   'additionalContext' / undefined → hook_output (default)
 *
 * Prebuilt HookAttachment entries from ctx.pendingHookAttachments are drained
 * through the same attachment pipeline. Provider visibility is decided later
 * by normalizeAttachmentForAPI() for each attachment type.
 *
 * 日本語
 * フック（hook）出力の添付ジェネレーター。
 *
 *   drainHookOutputAttachments() — 同期的にキューを空にする（drain）
 *
 * キュー（ctx.pendingHookOutputs）は、フックの結果にモデルへ注入すべき
 * additionalContext や stdout が含まれていたとき、エージェントループが積む。
 * 各項目は型付きの添付として出力され、次の API リクエストの前に正規化される。
 * 一部の添付種別は <system-reminder> メッセージになり、それ以外はトランスクリプト／UI
 * 専用で、正規化すると []（モデルには送られない）になる。
 *
 * PendingHookOutput の `sourceType` フィールドで、生成する添付の種別が決まる:
 *   'stdout'           → hook_success     （SessionStart/UserPromptSubmit ではモデルに届く）
 *   'systemMessage'    → hook_system_message （UI 専用。モデルには決して送らない）
 *   'blockingError'    → hook_blocking_error （system-reminder としてモデルへ）
 *   'stoppedContinuation' → hook_stopped_continuation
 *   'additionalContext' / undefined → hook_output （既定）
 *
 * ctx.pendingHookAttachments にある組み立て済みの HookAttachment も、同じ添付の
 * 流れで取り出される。プロバイダー（LLM API）に見せるかどうかは、後で添付種別ごとに
 * normalizeAttachmentForAPI() が決める。
 */

// 【補足】このファイルの役割:
// - フック（ユーザー定義のシェルコマンド等をイベント時に実行する仕組み）の出力を、
//   ctx 上のキューから取り出して添付に変換する。
// - drainHookOutputAttachments() は attachments/get-attachments.ts の getAttachments()（Layer 2）から、
//   enqueueHookOutput() は harness/cli 側（useLocalTuiSessionOrchestrator.ts、
//   sessionQueryRunner.ts）などから呼ばれる。
// - 生産者（enqueue）と消費者（drain）をキューで分離しているので、フックがいつ実行されても
//   次のターンの添付収集でまとめてモデルに渡せる。

import { HookSuccessAttachment } from '../models/hook-attachments.js';
import { HookSystemMessageAttachment } from '../models/hook-attachments.js';
import { HookBlockingErrorAttachment } from '../models/hook-attachments.js';
import { HookStoppedContinuationAttachment } from '../models/hook-attachments.js';
import { HookOutputAttachment } from '../models/hook-attachments.js';
import { HookEventName, type PendingHookOutput } from '../../hooks/types.js';
import { sessionStartHookOutputFingerprint } from '../restore-context-helpers.js';
import type { Attachment, AttachmentToolUseContext } from '../types.js';

/**
 * Enqueue a hook payload for the next drain.
 *
 * Owns the SessionStart de-duplication so every producer gets it: the same
 * SessionStart context can be offered by several entry points (and is already
 * present in restored transcript history), and queueing it twice would inject
 * a second copy into the model prefix.
 *
 * 日本語
 * フックのペイロードを、次の drain 用にキューへ積む。
 *
 * SessionStart の重複排除はこの関数が担うので、どの生産者からの呼び出しにも適用される。
 * 同じ SessionStart コンテキストが複数の入口から渡され得る（しかも復元された
 * トランスクリプト履歴にすでに含まれている）ため、二重にキューに積むとモデルの
 * プレフィックスに 2 つ目のコピーが注入されてしまう。
 * 【補足】出力内容のフィンガープリント（指紋）を ctx.seenSessionStartHookOutputs（Set）に
 * 記録し、既出なら何もしない。SessionStart 以外のイベントは重複排除しない。
 */
export function enqueueHookOutput(
  ctx: AttachmentToolUseContext,
  payload: PendingHookOutput,
): void {
  if (payload.hookEventName === HookEventName.SessionStart) {
    const fingerprint = sessionStartHookOutputFingerprint(payload.output);
    if (ctx.seenSessionStartHookOutputs.has(fingerprint)) return;
    ctx.seenSessionStartHookOutputs.add(fingerprint);
  }
  ctx.pendingHookOutputs.push(payload);
}

/**
 * Drain all pending hook outputs from the context queue.
 *
 * Returns the drained items as typed Attachment array and clears the queue.
 * This is a synchronous operation — no I/O involved.
 *
 * 日本語
 * コンテキストのキューに溜まっているフック出力をすべて取り出す。
 *
 * 取り出した項目を型付きの Attachment 配列として返し、キューを空にする。
 * 同期処理であり、I/O は伴わない。
 * 【補足】`splice(0)` は配列の全要素を取り除いて返す（取り出しと同時に元配列を空にする）。
 * switch 文で sourceType ごとに添付クラスを切り替える。共通項目 base はスプレッド構文
 * `...base` で各添付に展開している。
 */
export function drainHookOutputAttachments(
  ctx: AttachmentToolUseContext,
): Attachment[] {
  const result: Attachment[] = [];

  if (ctx.pendingHookOutputs.length > 0) {
    const outputs = ctx.pendingHookOutputs.splice(0);
    for (const o of outputs) {
      const base = {
        hookName: o.hookName ?? '',
        toolUseID: o.toolName ?? '',
        hookEvent: o.hookEventName,
      };

      switch (o.sourceType) {
        case 'stdout':
          result.push(
            new HookSuccessAttachment({
              type: 'hook_success' as const,
              content: o.output,
              ...base,
            }),
          );
          break;
        case 'systemMessage':
          result.push(
            new HookSystemMessageAttachment({
              type: 'hook_system_message' as const,
              content: o.output,
              ...base,
            }),
          );
          break;
        case 'blockingError':
          result.push(
            new HookBlockingErrorAttachment({
              type: 'hook_blocking_error' as const,
              blockingError: {
                blockingError: o.output,
                command: o.hookCommand ?? '',
              },
              ...base,
            }),
          );
          break;
        case 'stoppedContinuation':
          result.push(
            new HookStoppedContinuationAttachment({
              type: 'hook_stopped_continuation' as const,
              message: o.output,
              ...base,
            }),
          );
          break;
        case 'additionalContext':
        default:
          // Default: backward-compatible hook_output for external callers
          // (remotecontrol, TUI) and additionalContext entries.
          // 既定: 外部の呼び出し元（remotecontrol、TUI）や additionalContext の項目向けに、
          // 後方互換の hook_output を作る。
          result.push(
            new HookOutputAttachment({
              type: 'hook_output' as const,
              hookEventName: o.hookEventName,
              output: o.output,
              toolName: o.toolName,
            }),
          );
          break;
      }
    }
  }

  // Drain prebuilt hook attachments; normalizeAttachmentForAPI decides whether
  // each attachment type reaches the provider.
  // 組み立て済みのフック添付も取り出す。各添付種別がプロバイダーに届くかどうかは
  // normalizeAttachmentForAPI が決める。
  if (ctx.pendingHookAttachments?.length > 0) {
    const attachments = ctx.pendingHookAttachments.splice(0);
    result.push(...(attachments as Attachment[]));
  }

  return result;
}
