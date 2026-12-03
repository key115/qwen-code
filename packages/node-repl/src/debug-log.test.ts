/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDebugLogger } from './debug-log.js';

// 【補足】このファイルの役割: debug-log.ts の createDebugLogger()（node-repl MCP サーバー用の最小デバッグロガー）の単体テスト。
// 環境変数 QWEN_NODE_REPL_DEBUG による有効/無効の判定と、出力先が stderr だけであること
// （stdout は MCP の JSON-RPC 通信に使うので、ログが混ざるとプロトコルが壊れる）を確認する。
// テスト開始前の環境変数の値を退避し、各テスト後に復元＋モック解除する。
const previous = process.env['QWEN_NODE_REPL_DEBUG'];

afterEach(() => {
  if (previous === undefined) delete process.env['QWEN_NODE_REPL_DEBUG'];
  else process.env['QWEN_NODE_REPL_DEBUG'] = previous;
  vi.restoreAllMocks();
});

describe('createDebugLogger', () => {
  // 【補足】空文字・0・false・off・no（大小文字や前後空白の揺れを含む）や未設定は無効、'1' なら有効。logger 生成後に環境変数を変えても毎回読み直されることも同時に確認している。
  it('is disabled unless the env var is set to a truthy value', () => {
    const logger = createDebugLogger('T');
    for (const value of ['', '0', 'false', 'off', 'no', 'FALSE', ' Off ']) {
      process.env['QWEN_NODE_REPL_DEBUG'] = value;
      expect(logger.isEnabled()).toBe(false);
    }
    delete process.env['QWEN_NODE_REPL_DEBUG'];
    expect(logger.isEnabled()).toBe(false);

    process.env['QWEN_NODE_REPL_DEBUG'] = '1';
    expect(logger.isEnabled()).toBe(true);
  });

  // 【補足】process.stderr.write / stdout.write / console.* をすべてモックし、4 レベルとも stderr に '[名前空間] メッセージ\n' 形式で書かれ、stdout と console は使われないことを確認。
  it('writes to stderr only — stdout is the MCP JSON-RPC channel', () => {
    process.env['QWEN_NODE_REPL_DEBUG'] = '1';
    const err = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const out = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    const logger = createDebugLogger('NS');
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');

    expect(err).toHaveBeenCalledTimes(4);
    expect(out).not.toHaveBeenCalled();
    // Written directly, not routed through console.* (which a host could rebind).
    // console.* を経由せず直接書き込む（ホスト側が console を差し替えている可能性があるため）。
    expect(consoleErr).not.toHaveBeenCalled();
    expect(consoleLog).not.toHaveBeenCalled();
    expect(String(err.mock.calls[0]?.[0])).toMatch(/^\[NS\] d\n$/);
  });

  // 【補足】無効時は一切出力しない（文字列整形のコストも含め何もしない）こと。
  it('emits nothing at all when disabled', () => {
    delete process.env['QWEN_NODE_REPL_DEBUG'];
    const err = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const logger = createDebugLogger('NS');
    logger.debug('d');
    logger.warn('w');
    expect(err).not.toHaveBeenCalled();
  });
});
