/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: channel-worker-startup-ipc.ts の型ガード関数の単体テスト。
// チャネルワーカー子プロセスは起動中に、各チャネルの接続失敗を IPC（プロセス間通信）で親のデーモンへ報告する
// （子: commands/channel/daemon-worker.ts → 親: channel-worker-supervisor.ts）。子プロセスから届く値は
// 信頼できないため、親は型ガード（`x is T` を返す関数。実行時に形を検査し、TypeScript の型も絞り込む）で
// 形・長さを厳格に検証する。ここではその検証が正しい値を通し、不正な値を確実に弾くことを確認する。
import { describe, expect, it } from 'vitest';
import {
  isChannelStartupFailure,
  isChannelStartupReportAckMessage,
  isChannelStartupReportMessage,
  isChannelStartupReportType,
  MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
} from './channel-worker-startup-ipc.js';

describe('channel worker startup IPC', () => {
  // 【補足】正常系: 上限内の接続失敗（failure）と、3 種類のプロトコルメッセージ
  // （失敗報告・件数上限で打ち切った旨の通知・親からの受領確認 ack）がすべて受理されることを確認する。
  // `'connect' as const` は文字列をリテラル型 'connect' として扱わせる指定（string 型に広がるのを防ぐ）。
  it('accepts bounded connect failures and protocol messages', () => {
    const failure = {
      channel: 'telegram',
      phase: 'connect' as const,
      code: 'ECONNREFUSED',
      message: 'connection refused',
    };

    expect(isChannelStartupFailure(failure)).toBe(true);
    expect(
      isChannelStartupReportMessage({
        type: 'channel_startup_failure',
        failure,
      }),
    ).toBe(true);
    expect(
      isChannelStartupReportMessage({
        type: 'channel_startup_failures_truncated',
      }),
    ).toBe(true);
    expect(
      isChannelStartupReportAckMessage({
        type: 'channel_startup_report_ack',
      }),
    ).toBe(true);
  });

  // 【補足】異常系: 次の不正な値がすべて拒否されることを確認する。
  //   - 空のチャネル名 / failure を欠いたメッセージ / 未知の phase（'create'）
  //   - チャネル名・コード・メッセージが上限長 + 1 文字
  // 実装は長さを UTF-16 の単位（string.length。絵文字は 2）ではなくコードポイント（1 文字 = 1）で数える。
  // チャネル名に絵文字（'😀'）を「上限 + 1 個」並べ、コードポイント数で上限を超える値が拒否されることを見ている。
  // 【補足】ただしこのケースは length 単位で数える実装でも拒否されるため、「上限ちょうどの絵文字は
  // 受理される」ことまでは検証していない（テスト名の by code point を完全には裏付けていない）。
  it('rejects malformed and overlong failure fields by code point', () => {
    expect(
      isChannelStartupFailure({
        channel: '',
        phase: 'connect',
        message: 'failed',
      }),
    ).toBe(false);
    expect(
      isChannelStartupReportMessage({
        type: 'channel_startup_failure',
      }),
    ).toBe(false);
    expect(
      isChannelStartupFailure({
        channel: 'telegram',
        phase: 'create',
        message: 'failed',
      }),
    ).toBe(false);
    expect(
      isChannelStartupFailure({
        channel: '😀'.repeat(MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH + 1),
        phase: 'connect',
        message: 'failed',
      }),
    ).toBe(false);
    expect(
      isChannelStartupFailure({
        channel: 'telegram',
        phase: 'connect',
        code: 'x'.repeat(MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH + 1),
        message: 'failed',
      }),
    ).toBe(false);
    expect(
      isChannelStartupFailure({
        channel: 'telegram',
        phase: 'connect',
        message: 'x'.repeat(MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH + 1),
      }),
    ).toBe(false);
  });

  // 【補足】isChannelStartupReportType は、同じ IPC チャネルを流れる他のメッセージ（例: 'ready'）や null と
  // 起動レポートを区別できることを確認する。
  // さらに、プロパティを読むだけで例外を投げる Proxy（Java の動的プロキシに近い仕組み）を渡しても、
  // どの型ガードも例外を外へ漏らさず false を返すことを確認する（悪意ある・壊れた入力でデーモンが落ちないため）。
  it('distinguishes known startup report types from unrelated IPC', () => {
    expect(
      isChannelStartupReportType({ type: 'channel_startup_failure' }),
    ).toBe(true);
    expect(isChannelStartupReportType({ type: 'ready' })).toBe(false);
    expect(isChannelStartupReportType(null)).toBe(false);

    const throwing = new Proxy(
      {},
      {
        get() {
          throw new Error('malformed IPC getter');
        },
      },
    );
    expect(isChannelStartupFailure(throwing)).toBe(false);
    expect(isChannelStartupReportMessage(throwing)).toBe(false);
    expect(isChannelStartupReportAckMessage(throwing)).toBe(false);
    expect(isChannelStartupReportType(throwing)).toBe(false);
  });
});
