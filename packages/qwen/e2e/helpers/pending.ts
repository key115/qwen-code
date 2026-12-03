/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { runs } from './run-qwen.js';

// 【補足】このファイルの役割: E2E 互換性テストで「まだ実装されていない互換項目」を書くための it() の代替。
// e2e/*.e2e.test.ts から pending(名前, 今日の失敗パターン, 契約) の形で使う（使い方は e2e/README.md）。

/**
 * A compatibility item that is not implemented yet.
 *
 * Unlike `it.fails`, which accepts any failure, the case passes only while
 * `contract` fails the way it fails today: every pattern in `today` must
 * match the assertion message or the last run's stderr / stdout. A changed
 * failure goes red as a diff, and so does the item landing; then turn the
 * case into a plain `it`.
 *
 * 日本語
 * まだ実装されていない互換性項目を表す。
 *
 * どんな失敗でも受け入れる `it.fails` と違い、このケースが通るのは `contract`（守るべき契約を検証する関数）が
 * 「今日と同じ失敗の仕方」をしている間だけである。`today` のすべての正規表現が、アサーションのメッセージか
 * 直近の実行の stderr / stdout に一致しなければならない。失敗の内容が変わったら差分として赤（失敗）になり、
 * 項目が実装されて契約が通るようになった場合も赤になる。そうなったら普通の `it` に書き換える。
 *
 * 【補足】処理の流れ:
 * 1. 実行前の runs（run-qwen.ts が記録する全実行結果）の件数を覚える。
 * 2. contract() を実行し、成功なら undefined、失敗ならそのエラーを failure に入れる（.then の 2 引数形式）。
 * 3. failure が無い（契約が成立した）なら「普通の it にせよ」というメッセージで失敗させる。
 * 4. 今回の contract 中に行われた最後の実行の出力とエラーメッセージを連結し、today の全パターンに一致するか検査する。
 */
export function pending(
  name: string,
  today: RegExp[],
  contract: () => Promise<void>,
): void {
  it(name, async () => {
    const start = runs.length;
    const failure = await contract().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(
      failure,
      'the contract holds now; make this case a plain it',
    ).toBeDefined();
    const run = runs.slice(start).at(-1);
    const seen = [
      failure instanceof Error ? failure.message : String(failure),
      run?.stderr ?? '',
      run?.stdout ?? '',
    ].join('\n');
    for (const pattern of today) expect(seen).toMatch(pattern);
  });
}
