/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { escapeAnsiCtrlCodes } from './sanitize.js';

// 【補足】このファイルの役割: sanitize.ts の escapeAnsiCtrlCodes()（ANSI 制御シーケンスを無害な文字列表記に変換する関数）のテスト。
// この関数はサーバー由来のエラーメッセージ等を端末ログやモデルのコンテキストに出す前に通すもので、
// 変換漏れがあると端末の表示崩れやターミナルインジェクションにつながるため、基本動作と再呼び出し時の安定性を検証する。

describe('escapeAnsiCtrlCodes', () => {
  // 【補足】ESC 文字（\u001b）が `\\u001b` という 6 文字の表記に置き換わり、端末が解釈できない形になることを確認する。
  it('escapes ANSI escape sequences into their JSON-escaped form', () => {
    expect(escapeAnsiCtrlCodes('\u001b[31mred\u001b[0m')).toBe(
      '\\u001b[31mred\\u001b[0m',
    );
  });

  it('escapes consistently on repeated calls despite the shared global regex', () => {
    // The module holds one global regex whose lastIndex must be reset
    // between uses; a stale lastIndex would skip leading matches.
    // モジュールは g フラグ付きの正規表現を 1 つだけ共有しており、使うたびに lastIndex（前回の検索位置）を
    // リセットする必要がある。古い lastIndex が残っていると、先頭付近のマッチを読み飛ばしてしまう。
    // 【補足】そのため同じ入力で 2 回呼び、どちらも同じ結果になることを確認している。
    expect(escapeAnsiCtrlCodes('\u001b[2Jcleared')).toBe('\\u001b[2Jcleared');
    expect(escapeAnsiCtrlCodes('\u001b[2Jcleared')).toBe('\\u001b[2Jcleared');
  });

  // 【補足】制御シーケンスを含まない文字列（空文字含む）は一切加工されないことを確認する。
  it('returns clean strings unchanged', () => {
    const clean = 'Realtime provider rejected the request (429).';
    expect(escapeAnsiCtrlCodes(clean)).toBe(clean);
    expect(escapeAnsiCtrlCodes('')).toBe('');
  });
});
