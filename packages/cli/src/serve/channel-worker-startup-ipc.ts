/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネルワーカー子プロセスが起動中（ready を送る前）に、
// 各チャネル（Telegram・Slack 等のアダプター）の接続失敗を親（デーモン）へ IPC で報告するための
// メッセージ型・上限値・型ガードを定義する。
// 流れ:
//   1. 子（commands/channel/daemon-worker.ts）が失敗ごとに `channel_startup_failure` を送り、
//      上限を超えたら `channel_startup_failures_truncated` を 1 回だけ送る。
//   2. 親（channel-worker-supervisor.ts の handleStartupReport）が検証して snapshot に蓄積し、
//      1 件ごとに `channel_startup_report_ack` を返す。子は ack を待ってから次を送る（逐次の流量制御）。
//   3. 蓄積結果は daemon-status.ts / `qwen channel status` / routes/workspace-channel-control.ts で表示される。
// 子プロセスは信頼境界の外側とみなし、届いた値は長さ・形を厳格に検証してから使う。
//
// 【補足】以下の上限値は、異常な子プロセスが巨大・大量の報告を送ってデーモンのメモリや
// ログを圧迫するのを防ぐためのもの（件数・チャネル名長・コード長・メッセージ長）。
export const MAX_CHANNEL_STARTUP_FAILURES = 64;
export const MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH = 128;
export const MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH = 64;
export const MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH = 512;

// 【補足】1 件の起動失敗。phase は現状 'connect'（接続段階）のみ。code は任意のエラーコード。
export interface ChannelStartupFailure {
  channel: string;
  phase: 'connect';
  code?: string;
  message: string;
}

// 【補足】各チャネルアダプターの状態スナップショット。channel-worker-supervisor.ts の
// ワーカー状態（adapters フィールド）に使われ、状態表示 API で公開される。
export interface ChannelAdapterSnapshot {
  name: string;
  state: 'starting' | 'connected' | 'error';
  error?: string;
}

export interface ChannelStartupFailureMessage {
  type: 'channel_startup_failure';
  failure: ChannelStartupFailure;
}

export interface ChannelStartupFailuresTruncatedMessage {
  type: 'channel_startup_failures_truncated';
}

// 【補足】子 → 親 の起動レポートメッセージ。type フィールドで区別される判別可能ユニオン
// （discriminated union）なので、`message.type === '...'` で分岐すると TypeScript が型を自動で絞り込む。
export type ChannelStartupReportMessage =
  | ChannelStartupFailureMessage
  | ChannelStartupFailuresTruncatedMessage;

// 【補足】親 → 子 の受領確認（ack）。
export interface ChannelStartupReportAckMessage {
  type: 'channel_startup_report_ack';
}

// 【補足】空でない文字列で、かつ長さが maxLength 以下かを判定する。
// `value.length` は UTF-16 コード単位数なので、絵文字などのサロゲートペアを 2 と数えてしまう。
// ここでは for...of（文字列をコードポイント単位で反復する）で数え、上限を超えた時点で打ち切る。
function isBoundedNonEmptyString(
  value: unknown,
  maxLength: number,
): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  let length = 0;
  for (const _codePoint of value) {
    length += 1;
    if (length > maxLength) return false;
  }
  return true;
}

// 【補足】未検証の値が ChannelStartupFailure の形を満たすかを検証する型ガード。
// try/catch で囲んでいるのは、プロパティアクセスで例外を投げるような異常オブジェクト
// （getter や Proxy）を受け取っても、例外を漏らさず false にするための防御。
export function isChannelStartupFailure(
  value: unknown,
): value is ChannelStartupFailure {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const failure = value as Record<string, unknown>;
    return (
      isBoundedNonEmptyString(
        failure['channel'],
        MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
      ) &&
      failure['phase'] === 'connect' &&
      (failure['code'] === undefined ||
        isBoundedNonEmptyString(
          failure['code'],
          MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
        )) &&
      isBoundedNonEmptyString(
        failure['message'],
        MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
      )
    );
  } catch {
    return false;
  }
}

// 【補足】起動レポートメッセージ全体の厳格な検証。親の handleStartupReport() で使い、
// false なら起動プロトコル違反としてワーカー起動を失敗扱いにする。
export function isChannelStartupReportMessage(
  value: unknown,
): value is ChannelStartupReportMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const message = value as Record<string, unknown>;
    if (message['type'] === 'channel_startup_failures_truncated') {
      return true;
    }
    return (
      message['type'] === 'channel_startup_failure' &&
      isChannelStartupFailure(message['failure'])
    );
  } catch {
    return false;
  }
}

// 【補足】子側で ack を受け取ったかを判定する（daemon-worker.ts で使用）。
export function isChannelStartupReportAckMessage(
  value: unknown,
): value is ChannelStartupReportAckMessage {
  try {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      (value as { type?: unknown }).type === 'channel_startup_report_ack'
    );
  } catch {
    return false;
  }
}

// 【補足】type だけを見る緩い判定。親の IPC 受信ハンドラで「起動レポート系メッセージかどうか」を
// 振り分けるために使い、中身の厳格な検証は isChannelStartupReportMessage() に任せる。
// こうすることで、type は正しいが中身が不正なメッセージを「無視」ではなく「プロトコル違反」として扱える。
export function isChannelStartupReportType(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  try {
    const type = (value as { type?: unknown }).type;
    return (
      type === 'channel_startup_failure' ||
      type === 'channel_startup_failures_truncated'
    );
  } catch {
    return false;
  }
}
