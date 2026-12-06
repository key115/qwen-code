/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it, vi } from 'vitest';
import { oscColor, TerminalQuerier, xtversion } from './terminal-querier.js';

// 【補足】このファイルの役割: terminal-querier.ts の TerminalQuerier.expectsResponsePrefix() のテスト。
// 端末への問い合わせ（色の問い合わせ OSC 10/11、端末名の問い合わせ XTVERSION など）の応答は、stdin の 1 回の読み取りで
// 途中までしか届かないことがある。その断片を「応答待ちの問い合わせの続き」として保留するか、キー入力として扱うかの
// 判定を、components/App.tsx の入力処理がこの関数で行っている。誤判定すると応答の断片が入力欄に文字として混入する。

// 【補足】出力先は write だけを持つモック。send() は応答待ちの Promise を返すが、ここでは解決を待たないので void で捨てる。
function createQuerier() {
  const stdout = { write: vi.fn() } as unknown as NodeJS.WriteStream;
  return new TerminalQuerier(stdout);
}

describe('TerminalQuerier response prefixes', () => {
  // 【補足】背景色の問い合わせ（OSC 11）を送った状態で、'ESC ]' だけの短い断片は判定せず false、
  // 'ESC ]1'・'ESC ]11'・'ESC ]11;rgb:' のように応答の先頭と矛盾しない断片は true、
  // 別のコード（OSC 10 = 前景色）は false になること。
  it('matches only the OSC response code of an outstanding color query', () => {
    const querier = createQuerier();
    void querier.send(oscColor(11));

    expect(querier.expectsResponsePrefix('\x1b]')).toBe(false);
    expect(querier.expectsResponsePrefix('\x1b]1')).toBe(true);
    expect(querier.expectsResponsePrefix('\x1b]11')).toBe(true);
    expect(querier.expectsResponsePrefix('\x1b]11;rgb:')).toBe(true);
    expect(querier.expectsResponsePrefix('\x1b]10')).toBe(false);
  });

  // 【補足】XTVERSION の応答（DCS: ESC P >| 端末名 ...）は、問い合わせを送る前は false、送った後は
  // 途中までの断片（'ESC P>'・'ESC P>|ghostty'）でも true になること。
  it('matches a split XTVERSION response only while its query is pending', () => {
    const querier = createQuerier();
    expect(querier.expectsResponsePrefix('\x1bP>')).toBe(false);

    void querier.send(xtversion());
    expect(querier.expectsResponsePrefix('\x1bP>')).toBe(true);
    expect(querier.expectsResponsePrefix('\x1bP>|ghostty')).toBe(true);
  });
});
