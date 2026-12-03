/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 手动压缩（`/compact`）的 wire 帧构造器：压缩状态帧、压缩后历史投影、本地命令回显与
 * 合成的 `result` 终态帧。帧形状（subtype、字段、`num_turns`）是对宿主的契约。
 *
 * 日本語
 * 手動圧縮（`/compact`）用のワイヤーフレーム（wire frame）の組み立て関数群: 圧縮状態フレーム、
 * 圧縮後の履歴の投影（projection）、ローカルコマンドのエコー、合成した `result` 終端フレーム。
 * フレームの形（subtype、フィールド、`num_turns`）はホストとの契約（contract）である。
 */
// 【補足】このファイルの役割: `/compact` 実行時に SDK/stream-json の消費者（ホスト）へ送る
// SDKMessage を組み立てる純粋関数を集めたもの。副作用（送信）は呼び出し側が行う。
// - 主な呼び出し元: turn/sessionCompactCommand.ts（/compact の実行全体）、
//   turn/sessionCompressionStatus.ts（自動圧縮中の status フレーム）。
// - 各関数は `uuid`（randomUUID）と `session_id` を必ず付け、ホスト側で重複排除・セッション振り分けができるようにする。

import { randomUUID } from 'node:crypto';
import {
  cloneUsage,
  CompressionStatus,
  FatalCancellationError,
  getResultErrorCode,
  isCancellationError,
  projectCompactBoundaryForSdk,
  splitAssistantForSdk,
  splitUserForSdk,
  type ChatCompressionInfo,
  type Message,
  type SDKMessage,
  type SDKStatus,
} from '@qwen-code/core';
import {
  COMPACT_NOOP_TEXT,
  getCompactErrorText,
} from '../../../utils/compressionFailureText.js';

/**
 * 一次手动压缩的结构化结果，即执行端口 `compressNow` 的返回形状；用结构类型以免依赖
 * 任何执行内核类。
 *
 * 日本語
 * 1 回の手動圧縮の構造化された結果。実行ポート `compressNow` の戻り値の形でもある。
 * 実行カーネルのクラスに依存しないよう、構造的型付け（structural typing）で定義している。
 * 【補足】TypeScript は Java と違い、インターフェースを implements していなくても形が合えば代入できる。
 * newHistory が null なら圧縮は行われなかった（NOOP または失敗）ことを示す。
 */
export interface CompactTurnResult {
  newHistory: readonly Message[] | null;
  info: ChatCompressionInfo;
}

/** 压缩过程用的瞬时 `system/status` 帧：进入压缩发 `'compacting'`，结束发 `null`。 （圧縮中に使う一時的な `system/status` フレーム。圧縮開始で `'compacting'`、終了で `null` を送る。） */
export function buildCompactionStatusMessage(
  sessionId: string,
  status: SDKStatus,
): SDKMessage {
  // 【補足】`satisfies SDKMessage` はオブジェクトが SDKMessage 型に適合するかをコンパイル時に検査しつつ、
  // 式の型自体は広げない TypeScript の構文（`as` のような強制キャストではない）。
  return {
    type: 'system',
    subtype: 'status',
    status,
    uuid: randomUUID(),
    session_id: sessionId,
  } satisfies SDKMessage;
}

/**
 * 把压缩后的新历史逐条投成 SDK 帧：`compact_boundary` 用 manual 兜底 trigger，
 * user / assistant 走与其它入口相同的拆分投影，其余类型不产帧。
 *
 * 日本語
 * 圧縮後の新しい履歴を 1 件ずつ SDK フレームへ投影する: `compact_boundary` は trigger を
 * manual として補い、user / assistant は他の入口と同じ分割投影を使う。それ以外の種類はフレームを生成しない。
 */
export function projectPostCompactMessages(
  message: Message,
  sessionId: string,
): SDKMessage[] {
  if (message.type === 'system' && message.subtype === 'compact_boundary') {
    return [projectCompactBoundaryForSdk(message, sessionId, 'manual')];
  }

  if (message.type === 'user') {
    return splitUserForSdk(message, sessionId);
  }

  if (message.type === 'assistant') {
    return splitAssistantForSdk(message, sessionId);
  }

  return [];
}

/** 压缩成功后回显的本地命令输出帧，与 TUI 的 `/compact` 输出文案一致。 （圧縮成功後にエコーするローカルコマンド出力のフレーム。TUI の `/compact` の出力文言と一致させる。） */
export function buildLocalCommandOutputMessage(sessionId: string): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: '<local-command-stdout>Compacted </local-command-stdout>',
    },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: sessionId,
    // 【補足】timestamp を 100ms 先にずらしているのは、直前に送る圧縮後の履歴フレームより後に並ぶようにするため【推測】。
    timestamp: new Date(Date.now() + 100).toISOString(),
    isReplay: true,
  } as SDKMessage;
}

/**
 * 压缩轮自己的合成 `result` 终态帧。`num_turns: 0` 是契约：这一轮没有模型对话轮，
 * 混进 `num_turns >= 1` 的真实轮形状会让宿主的轮次记账错位。
 *
 * 日本語
 * 圧縮ターン自身の合成 `result` 終端フレーム。`num_turns: 0` は契約である: このターンには
 * モデルとの対話ターンが無いので、`num_turns >= 1` の本物のターンの形を混ぜると、ホスト側の
 * ターン数の集計がずれてしまう。
 * 【補足】結果の判定: newHistory が非 null なら成功（result は空文字）、NOOP（圧縮不要）も成功扱いで
 * COMPACT_NOOP_TEXT を返し、それ以外は失敗として getCompactErrorText() の文言とエラーコードを付ける。
 * usage には圧縮前後のトークン数を input/output として流用して載せる。
 */
export function buildCompactResultMessage(
  sessionId: string,
  result: CompactTurnResult,
  startedAt: number,
): SDKMessage {
  const noOp = result.info.compressionStatus === CompressionStatus.NOOP;
  const success = result.newHistory !== null || noOp;
  let resultText: string;
  if (result.newHistory !== null) {
    resultText = '';
  } else if (noOp) {
    resultText = COMPACT_NOOP_TEXT;
  } else {
    resultText = getCompactErrorText(
      result.info.compressionStatus,
      result.info,
    );
  }
  const usage = cloneUsage();
  usage.input_tokens = result.info.originalTokenCount ?? 0;
  usage.output_tokens = result.info.newTokenCount ?? 0;
  const errorCode = success
    ? undefined
    : (result.info.errorCode ?? result.info.providerCode);
  return {
    type: 'result',
    subtype: success ? 'success' : 'error_during_execution',
    duration_ms: Date.now() - startedAt,
    duration_api_ms: 0,
    is_error: !success,
    num_turns: 0,
    result: resultText,
    stop_reason: null,
    total_cost_usd: 0,
    total_credits: 0,
    usage,
    modelUsage: {},
    permission_denials: [],
    // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
    ...(success ? {} : { errors: [resultText] }),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

/** `compressNow` 本体抛错时的合成 `result` 终态帧；中止不携带业务错误码。 （`compressNow` 本体が例外を投げた時の合成 `result` 終端フレーム。中断（abort）の場合は業務エラーコードを付けない。） */
export function buildCompactThrownErrorResultMessage(
  sessionId: string,
  error: unknown,
  startedAt: number,
): SDKMessage {
  const aborted =
    error instanceof FatalCancellationError || isCancellationError(error);
  const message = aborted
    ? 'Operation aborted'
    : error instanceof Error
      ? error.message
      : String(error);
  const errorCode = aborted ? undefined : getResultErrorCode(error);
  return {
    type: 'result',
    subtype: 'error_during_execution',
    duration_ms: Date.now() - startedAt,
    duration_api_ms: 0,
    is_error: true,
    num_turns: 0,
    stop_reason: null,
    total_cost_usd: 0,
    total_credits: 0,
    usage: cloneUsage(),
    modelUsage: {},
    permission_denials: [],
    errors: [message],
    ...(aborted ? { terminal_reason: 'aborted_streaming' } : {}),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}
