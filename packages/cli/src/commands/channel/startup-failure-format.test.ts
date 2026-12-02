/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  channelStartupFailureBody,
  formatChannelStartupFailures,
  safeChannelCommandErrorMessage,
  sanitizeChannelCommandValue,
} from './startup-failure-format.js';

// 【補足】このファイルの役割: startup-failure-format.ts（デーモンから返るチャネル起動失敗の診断情報を
// 端末表示用の 1 行メッセージに整形するヘルパー）のテスト。
// 整形結果は set.ts / status.ts / reload.ts のコマンド出力に使われる。デーモンから届く値は信用できない入力として扱い、
//   - 秘密情報（Bearer トークン、URL 内のユーザー名:パスワード）の伏せ字化
//   - 端末を操作する制御文字・不可視文字の除去
//   - 件数・長さの上限
//   - 不正な形や例外を投げるプロパティへの耐性
// が守られることを検証する。

describe('channel startup failure formatting', () => {
  // 【補足】ゼロ幅スペース（​）や NEL（\u0085）を "Bearer" の途中に挟んで伏せ字化をすり抜けようとする入力でも、
  // 先に正規化（不可視文字の除去）してから伏せ字化するので、トークン・URL の認証情報・端末制御シーケンス
  // （\u001b]0;... はウィンドウタイトル変更）が出力に残らないことを検証する。順序が逆だとすり抜けられてしまう。
  it('normalizes before redacting and truncating daemon diagnostics', () => {
    const lines = formatChannelStartupFailures({
      startupFailures: [
        {
          workspaceCwd: '/work',
          channel: 'telegram',
          phase: 'connect',
          code: 'ECONNREFUSED',
          message:
            'Authorization: Bea\u200b\u0085rer secret-token; Bearer \u001b]0;window-title\u0007 runtime-secret https://user:pass@example.com/path',
        },
      ],
    });

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('secret-token');
    expect(lines[0]).not.toContain('runtime-secret');
    expect(lines[0]).not.toContain('user:pass');
    expect(lines[0]).not.toContain('\u200b');
    expect(lines[0]).not.toContain('\u0085');
  });

  // 【補足】失敗が 65 件あっても表示は先頭 64 件（MAX_CHANNEL_STARTUP_FAILURES）までに抑え、
  // 末尾に「省略された」旨の 1 行を追加することを検証する。大量出力で端末が埋まるのを防ぐ。
  it('caps output at 64 failures and appends one truncation line', () => {
    const startupFailures = Array.from({ length: 65 }, (_, index) => ({
      workspaceCwd: '/work',
      channel: `channel-${index}`,
      phase: 'connect',
      message: `failure-${index}`,
    }));

    const lines = formatChannelStartupFailures({ startupFailures });

    expect(lines).toHaveLength(65);
    expect(lines[63]).toContain('channel-63');
    expect(lines[64]).toBe(
      '[Channel] Additional startup failures were truncated.',
    );
    expect(lines.join('\n')).not.toContain('channel-64');
  });

  // 【補足】不正なエントリーを黙って読み飛ばすことを検証する:
  //   - 読むと例外を投げる getter（Object.defineProperty で定義）を持つオブジェクト
  //   - phase が 'connect' 以外（'create'）のもの
  //   - channel が空文字のもの
  // さらに、配列そのものへのアクセスが例外を投げる Proxy を渡しても、例外を外へ漏らさず空配列を返すことを確認する。
  // 例外メッセージに秘密が入っている可能性もあるため、値を表示せずに捨てることが重要。
  it('ignores malformed entries and throwing getters without exposing values', () => {
    const throwing = {};
    Object.defineProperty(throwing, 'message', {
      get() {
        throw new Error('secret getter value');
      },
    });
    const lines = formatChannelStartupFailures({
      startupFailures: [
        throwing,
        { channel: 'bad', phase: 'create', message: 'must not render' },
        { channel: '', phase: 'connect', message: 'must not render' },
      ],
    });

    expect(lines).toEqual([]);

    const throwingArray = new Proxy([], {
      get() {
        throw new Error('array getter failed');
      },
    });
    expect(
      formatChannelStartupFailures({ startupFailures: throwingArray }),
    ).toEqual([]);
  });

  // 【補足】channelStartupFailureBody は code が 'channel_worker_start_failed' のエラー本文だけを取り出し、
  // 無関係なエラーや body の getter が例外を投げる場合は undefined を返すことを検証する。
  // あわせて、エラーメッセージや任意の値の表示用整形でも Bearer トークンや URL の認証情報が伏せられることを確認する。
  it('reads only channel worker start error bodies and safely formats errors', () => {
    expect(
      channelStartupFailureBody({
        body: { code: 'channel_worker_start_failed' },
      }),
    ).toEqual({ code: 'channel_worker_start_failed' });
    expect(
      channelStartupFailureBody({ body: { code: 'unrelated_error' } }),
    ).toBeUndefined();
    expect(
      safeChannelCommandErrorMessage(
        new Error('Authorization: Bearer command-secret'),
      ),
    ).not.toContain('command-secret');
    expect(
      sanitizeChannelCommandValue('https://user:pass@example.com'),
    ).not.toContain('user:pass');

    const throwingBody = {};
    Object.defineProperty(throwingBody, 'body', {
      get() {
        throw new Error('body getter failed');
      },
    });
    expect(channelStartupFailureBody(throwingBody)).toBeUndefined();
  });
});
