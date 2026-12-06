/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ENV_PROGRAM_STATUS,
  getProgramStatusOverride,
  hasUnknownOscPrintingBug,
  isProgramStatusEnabled,
  resetProgramStatusForTesting,
  setProgramStatusSupported,
  shouldProbeProgramStatus,
  subscribeProgramStatus,
} from './program-status.js';
import { parseMultipleKeypresses, INITIAL_STATE } from './parse-keypress.js';
import { programStatus, TerminalQuerier } from './terminal-querier.js';

// 【補足】このファイルの役割: program-status.ts（端末独自拡張 OSC 7501 = 処理中/待機中などの
// プログラム状態を端末に通知する機能を使ってよいかの判定）と、terminal-querier.ts の programStatus() 問い合わせのテスト。
// 対応可否は「OSC 7501 ; ? を送り、続けて DA1（端末識別の問い合わせ ESC[c）を送る」方式で調べる。
// 端末は問い合わせに順番に答えるので、DA1 の応答より先に OSC 7501 の応答が来れば対応、来なければ非対応と判断できる。
// 環境変数 ENV_PROGRAM_STATUS（'1' / '0'）で強制的に有効/無効にできる。

// 【補足】program-status.ts はモジュール内の変数（対応済みフラグ・購読者）で状態を持つため、毎テスト後に初期化する。
afterEach(() => resetProgramStatusForTesting());

describe('program status gating', () => {
  // 【補足】上書き指定は '1' → 'on'、'0' → 'off' のみ。それ以外（'yes' など）や未設定は無視（undefined）。
  it('reads the program status override', () => {
    expect(getProgramStatusOverride({ [ENV_PROGRAM_STATUS]: '1' })).toBe('on');
    expect(getProgramStatusOverride({ [ENV_PROGRAM_STATUS]: '0' })).toBe('off');
    expect(
      getProgramStatusOverride({ [ENV_PROGRAM_STATUS]: 'yes' }),
    ).toBeUndefined();
    expect(getProgramStatusOverride({})).toBeUndefined();
  });

  // 【補足】上書き指定があれば問い合わせ不要。VTE 0.53 未満（VTE_VERSION < 5300）は未知の OSC を
  // 文字として画面に表示してしまうので問い合わせない。5300 ちょうどは不具合なしの扱い。
  it('only probes without an override and outside old VTE', () => {
    expect(shouldProbeProgramStatus({})).toBe(true);
    expect(shouldProbeProgramStatus({ [ENV_PROGRAM_STATUS]: '1' })).toBe(false);
    expect(shouldProbeProgramStatus({ [ENV_PROGRAM_STATUS]: '0' })).toBe(false);
    expect(shouldProbeProgramStatus({ VTE_VERSION: '5202' })).toBe(false);
    expect(shouldProbeProgramStatus({ VTE_VERSION: '7600' })).toBe(true);
    expect(hasUnknownOscPrintingBug({ VTE_VERSION: '5300' })).toBe(false);
  });

  // 【補足】問い合わせが成功するまでは無効。setProgramStatusSupported() は 2 回呼ばれても購読者への通知は 1 回だけ。
  // 上書き指定は問い合わせ結果より優先される（'0' なら対応済みでも無効、'1' なら未確認でも有効）。
  it('is off until the probe succeeds, and the override wins', () => {
    expect(isProgramStatusEnabled({})).toBe(false);
    const listener = vi.fn();
    subscribeProgramStatus(listener);
    setProgramStatusSupported();
    setProgramStatusSupported();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(isProgramStatusEnabled({})).toBe(true);
    expect(isProgramStatusEnabled({ [ENV_PROGRAM_STATUS]: '0' })).toBe(false);
    resetProgramStatusForTesting();
    expect(isProgramStatusEnabled({ [ENV_PROGRAM_STATUS]: '1' })).toBe(true);
  });
});

// 【補足】端末からの入力文字列を本番と同じキー入力パーサーで解析し、キー入力ではない「端末の応答」だけを取り出す。
function responsesFrom(input: string) {
  const [items] = parseMultipleKeypresses(INITIAL_STATE, input);
  return items.flatMap((item) => (item.kind === 'response' ? [item.response] : []));
}

describe('programStatus() probe', () => {
  // 【補足】write を vi.fn() にした出力ストリームで TerminalQuerier を作り、送信内容を記録する。
  function createQuerier() {
    const write = vi.fn();
    const querier = new TerminalQuerier({ write } as unknown as NodeJS.WriteStream);
    return { querier, write };
  }

  // 【補足】flush() すると、問い合わせ本体の後に番兵（sentinel）として DA1 を送ること。
  it('writes OSC 7501 ; ? ahead of the DA1 sentinel', () => {
    const { querier, write } = createQuerier();
    void querier.send(programStatus());
    void querier.flush();
    expect(write.mock.calls.map(([s]) => s)).toEqual(['\x1b]7501;?\x1b\\', '\x1b[c']);
  });

  // 【補足】応答の終端は ST（ESC \）と BEL（\x07）のどちらもあり得る。対応状態の一覧付きの応答でも、
  // DA1 の応答（ESC[?62;22c）より前に届けば OSC 7501 の応答として解決されること。
  it.each([
    ['ST', '\x1b]7501;?\x1b\\'],
    ['BEL', '\x1b]7501;?\x07'],
    ['capability list', '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'],
  ])('resolves on a %s reply before DA1', async (_name, reply) => {
    const { querier } = createQuerier();
    const result = querier.send(programStatus());
    const flushed = querier.flush();
    for (const r of responsesFrom(`${reply}\x1b[?62;22c`)) querier.onResponse(r);
    await flushed;
    await expect(result).resolves.toMatchObject({ type: 'osc', code: 7501 });
  });

  // 【補足】DA1 の応答だけが返る（tmux などの非対応端末）場合は undefined で解決し、待ち続けないこと。
  it('resolves undefined when DA1 arrives first (unsupported, e.g. tmux)', async () => {
    const { querier } = createQuerier();
    const result = querier.send(programStatus());
    const flushed = querier.flush();
    for (const r of responsesFrom('\x1b[?62;22c')) querier.onResponse(r);
    await flushed;
    await expect(result).resolves.toBeUndefined();
  });
});
