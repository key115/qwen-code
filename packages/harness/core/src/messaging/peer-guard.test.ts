/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DROP_REPORT_WINDOW_MS,
  MAX_DROP_REPORTS_PER_WINDOW,
  createPeerDropReporter,
} from './peer-guard.js';

// 【補足】このファイルの役割: peer-guard.ts の createPeerDropReporter()（他セッションからのメッセージを破棄 drop したときの
// デバッグログを間引くレポーター）を検証する。間引きは 2 段階:
//   1. 同じ（送信者, 理由）の組は DROP_REPORT_WINDOW_MS（60 秒）の窓の中では 1 回だけ報告
//   2. 1 つの窓で報告する件数は MAX_DROP_REPORTS_PER_WINDOW（20 件）まで
// report() の第 2 引数は現在時刻（ミリ秒）で、テストから時刻を直接渡せるので偽タイマーが不要になっている。

// 【補足】ログ出力（runLogger.debug）をモックに差し替え、呼ばれた回数＝実際に報告した回数として数える。
// vi.hoisted() は vi.mock() のファクトリより先に変数を初期化するための仕組み（vi.mock はファイル先頭へ巻き上げられるため）。
const debugMock = vi.hoisted(() => vi.fn());
vi.mock('../utils/runLogger.js', () => ({
  runLogger: { debug: debugMock, warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

describe('peer drop reporter', () => {
  beforeEach(() => debugMock.mockClear());

  // 【補足】最初の破棄は必ず報告される。
  it('reports the first drop', () => {
    createPeerDropReporter().report(
      { from: 'uds:/tmp/a.sock', reason: 'loop-detected' },
      1_000,
    );
    expect(debugMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】同じ送信者・同じ理由の破棄が窓の中で繰り返されても、ログは 1 回だけ。
  it('suppresses an identical drop inside the window', () => {
    const reporter = createPeerDropReporter();
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'loop-detected' }, 1_000);
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'loop-detected' }, 2_000);
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'loop-detected' }, 3_000);
    expect(debugMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】抑制のキーは（送信者, 理由）の組なので、理由が違えば同じ送信者でも別に報告される。
  it('reports the same sender again for a different reason', () => {
    const reporter = createPeerDropReporter();
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'loop-detected' }, 1_000);
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'refused' }, 1_000);
    expect(debugMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】窓（60 秒）を 1 ミリ秒でも過ぎれば、同じ組でも再び報告される。
  it('reports again once the window has passed', () => {
    const reporter = createPeerDropReporter();
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'loop-detected' }, 1_000);
    reporter.report(
      { from: 'uds:/tmp/a.sock', reason: 'loop-detected' },
      1_000 + DROP_REPORT_WINDOW_MS + 1,
    );
    expect(debugMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】送信者がすべて異なっていても、1 つの窓で報告されるのは上限件数まで。大量の偽送信者によるログ洪水を防ぐ。
  it('caps distinct reports per window', () => {
    const reporter = createPeerDropReporter();
    for (let i = 0; i < MAX_DROP_REPORTS_PER_WINDOW + 10; i++) {
      reporter.report({ from: `uds:/tmp/${i}.sock`, reason: 'refused' }, 1_000);
    }
    expect(debugMock).toHaveBeenCalledTimes(MAX_DROP_REPORTS_PER_WINDOW);
  });

  // 【補足】reset() で記憶をクリアすると、窓の中でも同じ組を再び報告する。
  it('resets its state', () => {
    const reporter = createPeerDropReporter();
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'refused' }, 1_000);
    reporter.reset();
    reporter.report({ from: 'uds:/tmp/a.sock', reason: 'refused' }, 1_500);
    expect(debugMock).toHaveBeenCalledTimes(2);
  });

  // [RA19] The return value is how a caller hangs its own per-drop work off this
  // suppression — the drop counter does, because a looping peer would otherwise
  // report as fast as it can write to a socket.
  //
  // 日本語
  // [RA19] 戻り値は、呼び出し側が「破棄ごとの自前の処理」をこの抑制に連動させるための手段。
  // 破棄カウンタ（drop counter）がまさにそうしている。そうしないと、ループに陥ったピアが
  // ソケットに書ける速さで報告してしまうからだ。
  // 【補足】[RA19] はレビュー指摘などの管理番号と思われる【推測】。report() は実際にログを出したら true、抑制したら false を返す。
  it('[RA19] says whether it actually reported', () => {
    const reporter = createPeerDropReporter();
    const drop = { from: 'uds:/tmp/a.sock', reason: 'loop-detected' } as const;

    expect(reporter.report(drop, 1_000)).toBe(true);
    expect(reporter.report(drop, 2_000)).toBe(false);
    expect(reporter.report(drop, 1_000 + DROP_REPORT_WINDOW_MS + 1)).toBe(true);
  });

  // 【補足】窓あたりの上限に達した後の報告は、新しい送信者でも false（報告していない）を返す。
  it('[RA19] says nothing was reported once the window cap is reached', () => {
    const reporter = createPeerDropReporter();
    for (let i = 0; i < MAX_DROP_REPORTS_PER_WINDOW; i++) {
      expect(
        reporter.report({ from: `uds:/tmp/${i}.sock`, reason: 'refused' }, 1_000),
      ).toBe(true);
    }
    expect(
      reporter.report({ from: 'uds:/tmp/last.sock', reason: 'refused' }, 1_000),
    ).toBe(false);
  });
});
