/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseLiveCliArgs } from './cli-args.js';
import { displayLiveMessage } from './i18n/messages.js';

// 【補足】このファイルの役割: cli-args.ts の parseLiveCliArgs()（qwen-live コマンドの引数解析）のテスト。

describe('parseLiveCliArgs', () => {
  // 【補足】--debug（長い形式）と -d（短い形式）のどちらでも debug=true になり、コマンドと併用できることを確認する。
  it('enables debug logging for either debug spelling', () => {
    expect(parseLiveCliArgs(['--debug'])).toEqual({
      command: 'start',
      debug: true,
    });
    expect(parseLiveCliArgs(['init', '-d'])).toEqual({
      command: 'init',
      debug: true,
    });
  });

  // 【補足】--help が 'help' コマンドになること、未知の引数（--verbose）で例外が投げられることを確認する。
  // 例外メッセージは多言語化用のキー付き文字列なので、displayLiveMessage('en', ...) で英語表示に変換してから比較する。
  // try の中で例外が出なかった場合は 'Expected rejection' を投げてテストを失敗させる（ただし catch に捕まり、
  // 表示文字列の比較で失敗する）。
  it('parses help and rejects unknown arguments', () => {
    expect(parseLiveCliArgs(['--help'])).toEqual({
      command: 'help',
      debug: false,
    });
    try {
      parseLiveCliArgs(['--verbose']);
      throw new Error('Expected rejection');
    } catch (error) {
      expect(displayLiveMessage('en', (error as Error).message)).toBe(
        'Unknown qwen-live argument: --verbose',
      );
    }
  });
});
