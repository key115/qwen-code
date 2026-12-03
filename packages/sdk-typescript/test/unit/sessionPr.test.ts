/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// デーモンがセッションに紐づけて返す PR（Pull Request）情報の型ガード
// isDaemonSessionPrInfo（src/daemon/session-pr.ts）を検証する。
// 型ガードとは `value is DaemonSessionPrInfo` を返す関数で、true のとき TypeScript が
// 引数をその型として扱えるようになる（実行時の instanceof チェック + キャストに近い）。
// DaemonClient は受信した `body.prs` をこの関数で filter し、events.ts でもイベントの `prs` を
// 検証するので、判定が甘いと不正な URL（javascript: など）が UI のリンクとして描画され、
// 厳しすぎると正常な紐づけが SDK 利用者から消えてしまう。
import { describe, expect, it } from 'vitest';
import { isDaemonSessionPrInfo } from '../../src/daemon/session-pr.js';

describe('isDaemonSessionPrInfo', () => {
  const valid = {
    number: 9517,
    url: 'https://github.com/o/r/pull/9517',
  };

  // 【補足】state は省略可能で、指定する場合は 'open' / 'merged' / 'closed' のいずれか。
  it('accepts a binding with no state and each enum state', () => {
    expect(isDaemonSessionPrInfo(valid)).toBe(true);
    for (const state of ['open', 'merged', 'closed'] as const) {
      expect(isDaemonSessionPrInfo({ ...valid, state })).toBe(true);
    }
  });

  it('rejects a state outside the enum', () => {
    // A dropped or inverted state clause would change what
    // DaemonClient's `body.prs.filter(isDaemonSessionPrInfo)` and the
    // events.ts `prs` payload check accept — bindings would silently
    // vanish for SDK consumers.
    //
    // 日本語
    // state の条件が抜け落ちたり反転したりすると、DaemonClient の
    // `body.prs.filter(isDaemonSessionPrInfo)` や events.ts の `prs` ペイロード検査が受け入れる
    // 範囲が変わり、SDK 利用者から紐づけが黙って消えてしまう。
    expect(isDaemonSessionPrInfo({ ...valid, state: 'draft' })).toBe(false);
  });

  // 【補足】PR に紐づく Issue 一覧（issues）の検証。最大 10 件、number は正の整数、
  // url は安全な http(s) のみ、Issue の state は 'open' / 'completed' / 'not_planned'
  // （PR の 'closed' は Issue では不正）であることを確認する。
  it('accepts an issue snapshot and rejects malformed issues', () => {
    const issue = { number: 7, url: 'https://github.com/o/r/issues/7' };
    expect(isDaemonSessionPrInfo({ ...valid, issues: [] })).toBe(true);
    // A state-less issue (older sidecar) is served by the daemon and must
    // not drop the whole binding here.
    // （訳）state を持たない Issue（古いサイドカーファイル由来）もデーモンは返すので、
    // ここで紐づけ全体を不正扱いにしてはならない。
    expect(isDaemonSessionPrInfo({ ...valid, issues: [issue] })).toBe(true);
    const issues = (length: number) =>
      Array.from({ length }, (_, index) => ({ ...issue, number: index + 1 }));
    expect(isDaemonSessionPrInfo({ ...valid, issues: issues(10) })).toBe(true);
    expect(isDaemonSessionPrInfo({ ...valid, issues: issues(11) })).toBe(false);
    // Control characters would forge the daemon's audit line.
    // （訳）制御文字を含む URL を許すと、デーモンの監査ログ行を偽造できてしまう。
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        issues: [{ ...issue, url: `${issue.url}\u0007` }],
      }),
    ).toBe(false);
    for (const state of ['open', 'completed', 'not_planned'] as const) {
      expect(
        isDaemonSessionPrInfo({ ...valid, issues: [{ ...issue, state }] }),
      ).toBe(true);
    }
    // Issue urls render as links too, so the same url gate applies.
    // （訳）Issue の URL もリンクとして描画されるので、PR と同じ URL 検査を適用する。
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        issues: [{ ...issue, url: 'javascript:alert(1)' }],
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        issues: [{ ...issue, state: 'closed' }],
      }),
    ).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, issues: [{ number: 7 }] })).toBe(
      false,
    );
    expect(
      isDaemonSessionPrInfo({ ...valid, issues: [{ ...issue, number: 0 }] }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({ ...valid, issues: [{ ...issue, number: 1.5 }] }),
    ).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, issues: [null] })).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, issues: {} })).toBe(false);
  });

  // 【補足】PR 番号が 0 や小数、URL が javascript: スキーム（XSS の典型）、値そのものが null の
  // 場合はすべて拒否されることを確認する。
  it('rejects malformed numbers and urls', () => {
    expect(isDaemonSessionPrInfo({ ...valid, number: 0 })).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, number: 1.5 })).toBe(false);
    expect(
      isDaemonSessionPrInfo({ ...valid, url: 'javascript:alert(1)' }),
    ).toBe(false);
    expect(isDaemonSessionPrInfo(null)).toBe(false);
  });
});
