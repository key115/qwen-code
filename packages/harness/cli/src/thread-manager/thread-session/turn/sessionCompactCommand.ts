/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话链的手动 `/compact` 执行器。帧序：`status('compacting')` → 压缩 → `status(null)` →
 * 新历史投影 → `Compacted` 本地命令回显 → `num_turns: 0` 的合成 `result`。帧构造器在
 * `compactWireFrames.ts`；执行体是中立端口 `SessionManualCompactor`，本模块不 import
 * 执行内核，也不产 `command_lifecycle` 帧、不碰 turn 记账。
 *
 * 日本語
 * セッションチェーン用の手動 `/compact` 実行器。フレームの送出順:
 * `status('compacting')` → 圧縮 → `status(null)` → 新しい履歴の投影 → `Compacted` という
 * ローカルコマンドのエコー → `num_turns: 0` の合成 `result`。フレームの組み立ては
 * `compactWireFrames.ts` が担う。実際の圧縮処理は中立的なポート `SessionManualCompactor` 経由で
 * 呼ぶ。このモジュールは実行カーネルを import せず、`command_lifecycle` フレームも出さず、
 * ターンの集計にも触れない。
 */

// 【補足】このファイルの役割:
// - ユーザーが `/compact` と入力したとき、会話履歴を LLM に要約させてコンテキストウィンドウを
//   空ける「手動圧縮」を実行し、その経過をホストへ送るフレーム列として生成する。
// - 呼び出し元: thread-manager/thread-session/threadSession.ts（モデル呼び出し前に `/compact` を
//   横取りして runSessionCompactCommand を呼ぶ）。実際の圧縮は query/sessionQueryRunner.ts の
//   compressNow() が担う。
// - 「ポート」（インターフェース）越しに呼ぶことで、このモジュールを実行カーネルから切り離し、
//   テストでは compressNow を持つ任意のオブジェクトを差し込める（Java のインターフェース DI と同じ発想）。

import {
  getCompactionReplayMessages,
  runLogger,
  sessionStatsService,
  type ModelStreamUserContent,
  type SDKMessage,
} from '@qwen-code/core';
import {
  buildCompactionStatusMessage,
  buildCompactResultMessage,
  buildCompactThrownErrorResultMessage,
  buildLocalCommandOutputMessage,
  projectPostCompactMessages,
  type CompactTurnResult,
} from './compactWireFrames.js';

/** 手动压缩的入参，`compressNow` 共用的最小子集。 （手動圧縮の引数。`compressNow` と共有する最小限の項目） */
export interface SessionManualCompactOptions {
  force?: boolean;
  customInstructions?: string;
  /** SDK 用户消息带来的不透明上下文，随压缩请求透传。 （SDK のユーザーメッセージに付いてきた不透明なコンテキスト。圧縮リクエストにそのまま渡す） */
  customContext?: Readonly<Record<string, string>>;
}

/**
 * 压缩执行端口：`SessionQueryRunner.compressNow` 满足这个结构类型，本模块不认执行内核类。
 *
 * 日本語
 * 圧縮を実行するポート。`SessionQueryRunner.compressNow` がこの構造型を満たす。
 * このモジュールは実行カーネルのクラスを直接知らない。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、`implements` 宣言がなくても
 * 同じ形のメソッドを持つオブジェクトなら代入できる（Java の名前的型付けとの違い）。
 */
export interface SessionManualCompactor {
  compressNow(
    options?: SessionManualCompactOptions,
  ): Promise<CompactTurnResult>;
}

export interface SessionCompactCommandDeps {
  sessionId: string;
  compactor: SessionManualCompactor;
  /** 触发本次 `/compact` 的用户消息上的 custom_context（若有）。 （今回の `/compact` を発火したユーザーメッセージの custom_context。あれば） */
  customContext?: Readonly<Record<string, string>>;
}

/**
 * 执行一次手动压缩并产出本轮的全部 wire 帧：成功产边界时先清零 UI 统计的上次 prompt
 * token 计数（压缩后旧计数已失真），再逐条投影新历史；`newHistory` 为空（NOOP / 失败）
 * 时只发合成 result。生成器永不抛：终态帧就是正常返回路径，调用方据此结算命令生命周期。
 *
 * 日本語
 * 手動圧縮を 1 回実行し、このターンのワイヤーフレームをすべて生成する。圧縮境界ができた
 * （成功した）場合は、まず UI 統計の「直近プロンプトのトークン数」を 0 に戻し（圧縮後は古い値が
 * 実態と合わないため）、続いて新しい履歴を 1 件ずつ投影する。`newHistory` が空（NOOP や失敗）の
 * ときは合成 result だけを送る。このジェネレーターは決して例外を投げない。終端フレームが
 * 正常な戻り経路であり、呼び出し側はそれを見てコマンドのライフサイクルを締める。
 * 【補足】`async function*` は非同期ジェネレーター。`yield` するたびに呼び出し側の
 * `for await (const m of ...)` に 1 メッセージずつ渡る（ストリーミング送出に使う）。
 */
export async function* runSessionCompactCommand(
  customInstructions: string | undefined,
  deps: SessionCompactCommandDeps,
): AsyncGenerator<SDKMessage> {
  const { sessionId, compactor, customContext } = deps;

  // 压缩指令正文刻意不打，只记有没有自定义指令。
  // （圧縮指示の本文は意図的にログへ出さず、カスタム指示の有無だけを記録する）
  runLogger.log('[session-compact] manual compact started', {
    sessionId,
    hasCustomInstructions: customInstructions !== undefined,
  });

  yield buildCompactionStatusMessage(sessionId, 'compacting');

  const startedAt = Date.now();
  try {
    const result = await compactor.compressNow({
      force: true,
      customInstructions,
      ...(customContext !== undefined ? { customContext } : {}),
    });

    yield buildCompactionStatusMessage(sessionId, null);

    // 【補足】成功時: トークン数をリセット → 圧縮後の履歴（要約など）をワイヤー形式へ変換して順に送る
    // → 「Compacted」エコー → 合成 result。失敗/NOOP 時: 理由をログに残して result だけを送る。
    if (result.newHistory) {
      runLogger.log('[session-compact] manual compact completed', {
        sessionId,
        compressionStatus: result.info.compressionStatus,
        newHistoryMessages: result.newHistory.length,
        durationMs: Date.now() - startedAt,
      });
      sessionStatsService.setLastPromptTokenCount(0);
      for (const message of getCompactionReplayMessages(result.newHistory)) {
        for (const projected of projectPostCompactMessages(
          message,
          sessionId,
        )) {
          yield projected;
        }
      }
      yield buildLocalCommandOutputMessage(sessionId);
      yield buildCompactResultMessage(sessionId, result, startedAt);
    } else {
      runLogger.log(
        `[session-compact] compact produced no boundary (status=${result.info.compressionStatus}${result.info.blockReason ? `, blockReason=${result.info.blockReason}` : ''})`,
        { sessionId },
      );
      yield buildCompactResultMessage(sessionId, result, startedAt);
    }
  } catch (err) {
    // 【補足】例外時も status を null に戻してから、エラー内容を含む result を送る。
    // ここで throw しないことで、ホスト側の「圧縮中」表示が残り続けるのを防ぐ。
    runLogger.log('[session-compact] compact error', {
      sessionId,
      durationMs: Date.now() - startedAt,
      error: err,
    });
    yield buildCompactionStatusMessage(sessionId, null);
    yield buildCompactThrownErrorResultMessage(sessionId, err, startedAt);
  }
}

/**
 * 取内容里最后一个 text 块的文本作为 slash 判定视图。不能拼接全部 text 块——
 * 多块消息里前块的正文会让 `/compact` 匹配不上行首锚点。
 *
 * 日本語
 * コンテンツ内の最後の text ブロックの文字列を、スラッシュコマンド判定用のビューとして取り出す。
 * すべての text ブロックを連結してはいけない。複数ブロックのメッセージでは前のブロックの本文が
 * 先頭に来てしまい、`/compact` が行頭アンカー（`^`）にマッチしなくなるため。
 * 【補足】content は文字列か、ブロック配列（text / 画像など）のどちらか（ユニオン型）。
 */
export function extractTrailingTextBlock(
  content: ModelStreamUserContent,
): string {
  if (typeof content === 'string') {
    return content;
  }
  const lastBlock = content[content.length - 1];
  if (lastBlock?.type === 'text' && typeof lastBlock.text === 'string') {
    return lastBlock.text;
  }
  return '';
}
