/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { createLogger, isLogLevel, logger, resetLoggerSink } from './logger.js';

// 【補足】このファイルの役割:
// - logger.ts（拡張全体で使う簡易ロガー）の検証。主な観点は次のとおり。
//   1. エラー・オブジェクト・BigInt・循環参照を安全に文字列化し、apiKey などの機密値を伏せ字にすること
//   2. 最終的な出力行から Authorization ヘッダー等の認証情報を除去する（redactLogCredentials）こと
//   3. OutputChannel が使えなくなった後（破棄済み・書き込み失敗）でも console にフォールバックし、
//      その際も機密情報を漏らさないこと
//   4. Webview から送られるログレベル文字列を検証できること
// - ログは「出力」パネル経由で利用者がそのまま Issue に貼ることがあるため、秘密情報の漏洩防止は特に重要。

// 【補足】VS Code の OutputChannel（「出力」パネルのチャンネル）の偽物を作る。
// appendLine だけを vi.fn() にして、書き込まれた行をテストで取り出せるようにする。
// `as unknown as vscode.OutputChannel` は、本物の型とメソッドが足りなくても型チェックを通すための二段キャスト。
function createOutputChannel() {
  const appendLine = vi.fn();
  return {
    appendLine,
    outputChannel: { appendLine } as unknown as vscode.OutputChannel,
  };
}

describe('logger', () => {
  // 【補足】ロガーの出力先（sink）はモジュール内のグローバル状態なので、各テスト後に初期状態（console）に戻す。
  afterEach(() => {
    resetLoggerSink();
  });

  // 【補足】Error は "Error: boom" 形式、BigInt（2n）は JSON.stringify で例外になるので "2n" に、
  // 自分自身を参照する循環参照は "[Circular]" に変換されること、apiKey の値が "<redacted>" になることを確認する。
  // `details['self'] = details` で意図的に循環参照を作っている。
  it('formats errors and objects without exposing sensitive fields', () => {
    const { appendLine, outputChannel } = createOutputChannel();
    createLogger(outputChannel);
    const details: Record<string, unknown> = {
      apiKey: 'secret',
      count: 2n,
    };
    details['self'] = details;

    logger.error('Request failed:', new Error('boom'), details);

    const line = vi.mocked(appendLine).mock.calls[0][0] as string;
    expect(line).toContain('[ERROR] Request failed: Error: boom');
    expect(line).toContain('"apiKey":"<redacted>"');
    expect(line).toContain('"count":"2n"');
    expect(line).toContain('"self":"[Circular]"');
    expect(line).not.toContain('secret');
  });

  // 【補足】キー名ではなく文字列の中身（エラーメッセージに含まれる "Authorization: Bearer <トークン>"）も、
  // createLogger に渡した redactLogCredentials によって最終行の段階で伏せ字になることを確認する。
  // ACP の子プロセス（qwen CLI）の stderr をログに流す場面を想定している。
  it('redacts credentials from the final rendered line', () => {
    const { appendLine, outputChannel } = createOutputChannel();
    createLogger(outputChannel, redactLogCredentials);

    logger.info(
      'ACP stderr:',
      new Error('Authorization: Bearer live-token-1234567890'),
    );

    const line = vi.mocked(appendLine).mock.calls[0][0] as string;
    expect(line).toContain('Authorization: <redacted>');
    expect(line).not.toContain('live-token-1234567890');
  });

  // 【補足】拡張の終了処理で OutputChannel が破棄された（resetLoggerSink が呼ばれた）後のログは、
  // 捨てられずに console へ出ることを確認する。vi.spyOn で console.warn を監視し、実際の出力は抑止している。
  it('restores console logging when the output channel is disposed', () => {
    const { outputChannel } = createOutputChannel();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    createLogger(outputChannel);

    resetLoggerSink();
    logger.warn('late shutdown warning');

    expect(warn).toHaveBeenCalledWith('late shutdown warning');
    warn.mockRestore();
  });

  // 【補足】isLogLevel() は Webview から届いた任意の値が既知のログレベルかを判定する型ガード。
  // 不正な値で logger[level] を呼んで落ちることを防ぐ。
  it('guards log levels from webview messages', () => {
    expect(isLogLevel('error')).toBe(true);
    expect(isLogLevel('trace')).toBe(false);
    expect(isLogLevel(undefined)).toBe(false);
  });

  // 【補足】appendLine が例外を投げる（チャンネル破棄済み等）場合、console.error にフォールバックすること、
  // そしてフォールバック先でもキー名による伏せ字と認証情報の除去の両方が効いていることを確認する。
  it('falls back to sanitized console output when the channel write fails', () => {
    const outputChannel = {
      appendLine: vi.fn(() => {
        throw new Error('disposed');
      }),
    } as unknown as vscode.OutputChannel;
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    createLogger(outputChannel, redactLogCredentials);

    logger.error('late failure', {
      apiKey: 'secret',
      error: new Error('Authorization: Bearer live-token-1234567890'),
    });

    const line = vi.mocked(error).mock.calls[0][0] as string;
    expect(line).toContain('[ERROR] late failure');
    expect(line).toContain('"apiKey":"<redacted>"');
    expect(line).toContain('Authorization: <redacted>');
    expect(line).not.toContain('secret');
    expect(line).not.toContain('live-token-1234567890');
  });
});
