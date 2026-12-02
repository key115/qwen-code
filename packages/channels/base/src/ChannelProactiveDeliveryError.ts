/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネルからの「能動送信（proactive delivery）」が失敗したときに
// 投げる専用エラーと、その判定関数を定義する。
// - 投げる側: ChannelBase.deliverProactive() / pushProactiveDelivery()（packages/channels/base/src/ChannelBase.ts）、
//   各アダプター（feishu、generic-webhook、dingtalk、wecom など）の pushProactive 実装。
// - 受ける側: packages/cli/src/commands/channel/daemon-worker.ts の classifyChannelDeliveryError() が
//   disposition を見て「恒久的に拒否（rejected）」か「再試行可能な失敗（failed）」かを分類する。

// 【補足】失敗の性質を表す文字列リテラルのユニオン型（Java の enum に近いが、実体は単なる文字列）。
// 'permanent' = 再試行しても成功しない（宛先不正・未対応など）、'transient' = 一時的な失敗で再試行の余地あり。
export type ChannelProactiveDeliveryDisposition = 'permanent' | 'transient';

// 【補足】`as const` で型を string ではなくリテラル型 'channel_proactive_delivery_error' に固定する。
// 下の isChannelProactiveDeliveryError() は instanceof ではなくこの code 値で判定する。
export const CHANNEL_PROACTIVE_DELIVERY_ERROR_CODE =
  'channel_proactive_delivery_error' as const;

// 【補足】能動送信失敗を表すエラークラス。constructor 引数の `readonly disposition` は
// TypeScript の「パラメータプロパティ」構文で、フィールド宣言と代入を同時に行う（Java なら
// フィールド宣言 + this.disposition = disposition に相当）。options の cause で元例外を連鎖できる。
export class ChannelProactiveDeliveryError extends Error {
  readonly code = CHANNEL_PROACTIVE_DELIVERY_ERROR_CODE;

  constructor(
    readonly disposition: ChannelProactiveDeliveryDisposition,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ChannelProactiveDeliveryError';
  }
}

// 【補足】型ガード関数（戻り値 `error is ...`）。true を返したブロック内では error がこの型として扱われる。
// instanceof を使わず code/disposition/message の形で判定するのは、パッケージが別々にバンドル・
// 読み込みされてクラスの実体が複数存在しても正しく判定できるようにするため【推測】。
export function isChannelProactiveDeliveryError(
  error: unknown,
): error is ChannelProactiveDeliveryError {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as {
    code?: unknown;
    disposition?: unknown;
    message?: unknown;
  };
  return (
    candidate.code === CHANNEL_PROACTIVE_DELIVERY_ERROR_CODE &&
    (candidate.disposition === 'permanent' ||
      candidate.disposition === 'transient') &&
    typeof candidate.message === 'string'
  );
}
