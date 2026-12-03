/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HYPERLINK_ENV_KEYS,
  osc8Hyperlink,
  sanitizeForOsc,
  supportsHyperlinks,
  wrapForMultiplexer,
} from './osc8.js';

// 【補足】このファイルの役割: osc8.ts（ターミナルでクリック可能なリンクを出す OSC 8 エスケープ
// シーケンスの生成ユーティリティ）の単体テスト。OSC 8 の形式は
//   ESC ] 8 ; ; <URL> BEL <表示テキスト> ESC ] 8 ; ; BEL
// で、テスト中の \x1b は ESC、\x07 は BEL。検証内容:
//   - sanitizeForOsc: 制御文字や双方向テキスト制御文字の除去（シーケンス破壊・表示偽装の防止）
//   - osc8Hyperlink: リンクの組み立て
//   - wrapForMultiplexer: tmux / screen 内では DCS パススルーで包む必要がある
//   - supportsHyperlinks: 環境変数から端末がリンクに対応しているかを判定する

// 【補足】isTTY だけを持つ偽の出力ストリーム。supportsHyperlinks() は isTTY しか見ないので十分。
// `as unknown as` は型を強制変換する二段キャスト（Java の強引なキャストに近く、型チェックを素通りさせる）。
const ttyStream = (isTTY: boolean) =>
  ({ isTTY }) as unknown as NodeJS.WriteStream;

describe('osc8 (core primitives)', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    // Clear every env var the detector reads so a developer's terminal
    // session doesn't leak into these assertions.
    // 判定処理が読む環境変数をすべて消し、開発者自身のターミナル環境がテスト結果に影響しないようにする。
    // 【補足】元の値は savedEnv に保存し、afterEach で復元する。
    for (const key of HYPERLINK_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of HYPERLINK_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  describe('sanitizeForOsc', () => {
    it('strips control characters that would break the OSC envelope', () => {
      expect(sanitizeForOsc('a\x07b\x1bc')).toBe('abc');
    });

    // 【補足】\u202e（RIGHT-TO-LEFT OVERRIDE）は以降の文字を逆順に表示させる制御文字。
    // 'attack.com' を 'kcatta.com' と書いて見た目を偽装する攻撃に使われるため除去する。
    it('strips bidi overrides used for label spoofing', () => {
      expect(sanitizeForOsc('safe\u202ekcatta.com')).toBe('safekcatta.com');
    });

    it('leaves ordinary URL text untouched', () => {
      expect(sanitizeForOsc('https://example.com/a?b=c')).toBe(
        'https://example.com/a?b=c',
      );
    });
  });

  describe('osc8Hyperlink', () => {
    it('wraps a URL in an OSC 8 envelope, defaulting the label to the URL', () => {
      const url = 'https://example.com/x';
      expect(osc8Hyperlink(url)).toBe(`\x1b]8;;${url}\x07${url}\x1b]8;;\x07`);
    });

    it('supports a distinct visible label', () => {
      expect(osc8Hyperlink('https://example.com', 'click')).toBe(
        '\x1b]8;;https://example.com\x07click\x1b]8;;\x07',
      );
    });
  });

  describe('wrapForMultiplexer', () => {
    it('passes the sequence through unchanged outside a multiplexer', () => {
      const seq = '\x1b]8;;https://x\x07';
      expect(wrapForMultiplexer(seq)).toBe(seq);
    });

    // 【補足】tmux は未知のエスケープシーケンスを外側の端末へ通さないため、
    // DCS（ESC P tmux; ... ESC \\）で包み、中の ESC を二重にして素通しさせる。
    it('DCS-wraps and doubles ESC under tmux', () => {
      process.env['TMUX'] = '/tmp/tmux-1000/default,1,0';
      expect(wrapForMultiplexer('\x1b]8;;u\x07')).toBe(
        '\x1bPtmux;\x1b\x1b]8;;u\x07\x1b\\',
      );
    });

    it('DCS-wraps under screen', () => {
      process.env['STY'] = '1234.pts-0.host';
      const seq = '\x1b]8;;u\x07';
      expect(wrapForMultiplexer(seq)).toBe(`\x1bP${seq}\x1b\\`);
    });
  });

  // 【補足】判定の優先順位: QWEN_DISABLE_HYPERLINKS=1 で強制無効 → 非 TTY（パイプ出力等）は不可 →
  // FORCE_HYPERLINK=1 で強制有効 → tmux 内は無効 → 端末固有の変数（WT_SESSION 等）で判定。
  // tmux 内で拒否するのは、外側の実際の端末が OSC 8 に対応しているか分からず、非対応端末では
  // ゴミ文字が表示されてしまうため（osc8.ts の supportsHyperlinks() の JSDoc 参照）。
  // 対応を把握している利用者は FORCE_HYPERLINK=1 で有効化できる。
  describe('supportsHyperlinks', () => {
    it('is false for a non-TTY stream even with FORCE_HYPERLINK', () => {
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks(ttyStream(false))).toBe(false);
    });

    it('honors FORCE_HYPERLINK=1 on a TTY', () => {
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks(ttyStream(true))).toBe(true);
    });

    it('is a hard opt-out under QWEN_DISABLE_HYPERLINKS=1', () => {
      process.env['QWEN_DISABLE_HYPERLINKS'] = '1';
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks(ttyStream(true))).toBe(false);
    });

    it('detects Windows Terminal via WT_SESSION', () => {
      process.env['WT_SESSION'] = 'abc';
      expect(supportsHyperlinks(ttyStream(true))).toBe(true);
    });

    it('refuses inside tmux unless the user opts in', () => {
      process.env['TMUX'] = '/tmp/tmux/default,1,0';
      process.env['WT_SESSION'] = 'abc';
      expect(supportsHyperlinks(ttyStream(true))).toBe(false);
    });
  });
});
