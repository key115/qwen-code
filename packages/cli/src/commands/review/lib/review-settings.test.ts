/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: review-settings.ts の operatorReviewSettings()（settings.json の `review` セクションから
// 運用者の方針 = attribution / comment / effort / severityFloor / reverseAuditRounds / approachRounds を読む関数）のテスト。
// 検証の柱:
//   1. ワークスペース（リポジトリ）スコープの設定を読まないこと（レビュー対象のリポジトリが方針を書き換えられないように）
//   2. 手で編集された不正な型の値は既定値に戻すこと（特に公開投稿を有効にする comment は本物の true のみ）
//   3. 設定の読み込みや stderr への通知が失敗してもレビューを止めないこと
// 本体の利用元: fetch-pr.ts、capture-local.ts、submit.ts、compose-review.ts、parse-args.ts、lib/sandboxed-exec.ts など。
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() で作った関数は、ファイル先頭へ巻き上げ（hoist）られる vi.mock() のファクトリーからも参照できる。
// 通常の const はモジュール読み込み時点では未初期化のため、vi.mock 内で使うと参照エラーになる。
const loadSettingsMock = vi.hoisted(() => vi.fn());
const stderr = vi.hoisted(() => vi.fn());
// The two writers are NOT interchangeable, so the mock must not make them so:
// `writeStderrLine` throws what the underlying write throws, and
// `writeStderrLineSafe` swallows it. Mapping both to one non-throwing spy
// would mock away the exact distinction the degrade path depends on.
// 二つの出力関数の違いをモックでも保つ。
// `writeStderrLine` は書き込みエラーを伝播し、`writeStderrLineSafe` は捕捉する。
// 両方を例外のない同じスパイにすると、代替処理が依存するこの違いを検証できない。
const stderrSafe = vi.hoisted(() =>
  vi.fn((message: string) => {
    try {
      stderr(message);
    } catch {
      /* the real safe writer swallows a failed write */
      // 実際の安全な出力関数は書き込み失敗を捕捉する。
    }
  }),
);
// 【補足】importOriginal で本物のモジュールを読み、stderr 出力関数だけをスパイに差し替える部分モック。
// settings.js も同様に loadSettings だけを差し替え、テストごとに返す設定を setReview() で切り替える。
vi.mock('../../../utils/stdioHelpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../utils/stdioHelpers.js')>();
  return {
    ...actual,
    writeStderrLine: stderr,
    writeStderrLineSafe: stderrSafe,
  };
});
vi.mock('../../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../config/settings.js')>();
  return { ...actual, loadSettings: loadSettingsMock };
});
import { operatorReviewSettings } from './review-settings.js';
import { getDialogSettingKeys } from '../../../config/settingsUtils.js';

// 【補足】loadSettings() が返す LoadedSettings のうち、テスト対象が読む `merged.review` だけを持つ値を返させる。
// unknown 型にしているのは、型として不正な値（文字列の "false" など）もわざと渡すため。
function setReview(review: unknown): void {
  loadSettingsMock.mockReturnValue({ merged: { review } });
}

describe('operatorReviewSettings', () => {
  beforeEach(() => {
    loadSettingsMock.mockReset();
    stderr.mockReset();
    stderrSafe.mockClear();
  });

  // 【補足】loadSettings に skipWorkspaceSettings: true が渡ることを確認する。レビュー対象のリポジトリ内の
  // .qwen/settings.json が自動投稿などの方針を決められると、外部 PR が運用者の設定を乗っ取れてしまうため。
  it('resolves from operator scopes only — a repository must not set review policy', () => {
    setReview({});
    operatorReviewSettings();
    expect(loadSettingsMock).toHaveBeenCalledWith(undefined, {
      skipWorkspaceSettings: true,
    });
  });

  it('defaults to attribution on, comment off, and no effort when no review section exists', () => {
    setReview(undefined);
    expect(operatorReviewSettings()).toEqual({
      attribution: true,
      comment: false,
      effort: undefined,
    });
  });

  it('the same defaults hold for a review object missing the fields', () => {
    // The miss path the defaults live for: an operator who never touched
    // these settings still gets attribution on and no auto-posting.
    // 設定のない運用者にも適用する既定の動作。
    // モデル名の表示は有効で、自動投稿は無効。
    setReview({});
    expect(operatorReviewSettings()).toEqual({
      attribution: true,
      comment: false,
      effort: undefined,
    });
  });

  it('explicit values pass through unchanged', () => {
    setReview({
      attribution: false,
      comment: true,
      effort: 'low',
      severityFloor: 'critical',
    });
    expect(operatorReviewSettings()).toEqual({
      attribution: false,
      comment: true,
      effort: 'low',
      severityFloor: 'critical',
    });
  });

  // 【補足】effort / severityFloor は文字列ならそのまま渡し（大文字小文字や 'auto' の解決は呼び出し側の責務）、
  // 文字列以外は undefined にして呼び出し側へ漏らさないことを検証する。
  it('effort passes through raw — callers resolve auto and case variants', () => {
    setReview({ effort: 'Low' });
    expect(operatorReviewSettings().effort).toBe('Low');
  });

  it('drops a non-string effort instead of leaking it to callers', () => {
    setReview({ effort: 42 });
    expect(operatorReviewSettings().effort).toBeUndefined();
  });

  it('severityFloor rides the same raw-passthrough contract as effort', () => {
    setReview({ severityFloor: 'Auto' });
    expect(operatorReviewSettings().severityFloor).toBe('Auto');
    setReview({ severityFloor: 42 });
    expect(operatorReviewSettings().severityFloor).toBeUndefined();
  });

  it('a hand-edited non-boolean attribution falls back to the schema default', () => {
    // The quoted-JSON classic: `"attribution": "false"` is a truthy string
    // — `?? true` once handed it straight to the truthiness checks and the
    // disabled footer kept posting. Only a real boolean counts.
    // JSON でよくある型の誤り。
    // `"attribution": "false"` は真と評価される文字列で、以前は `?? true` がそのまま渡した結果、無効にしたはずのフッターが投稿され続けた。
    // 真偽値だけを有効な指定とする。
    for (const attribution of ['false', 'true', 0, 1, null]) {
      setReview({ attribution });
      expect(operatorReviewSettings().attribution).toBe(true);
    }
  });

  it('a hand-edited non-boolean comment never enables auto-posting', () => {
    // A public write must open only on a real `true`; any other shape stays
    // off, whatever its truthiness.
    // 公開先への書き込みを許すのは真偽値の `true` だけ。
    // それ以外は真と評価される値であっても無効のまま。
    for (const comment of ['true', 1, 'yes', null]) {
      setReview({ comment });
      expect(operatorReviewSettings().comment).toBe(false);
    }
  });

  // 【補足】以下 2 つは設定読み込みが例外を投げたときの縮退（degrade）動作の検証。2 つ目は通知用の stderr まで
  // EPIPE で失敗するケースで、writeStderrLineSafe を使っていれば例外が外に出ないことを確認する。
  // 縮退時の戻り値に reverseAuditRounds / approachRounds: undefined が明示的に含まれる点が正常時と異なる。
  it('degrades to the safe defaults when the settings cannot be loaded', () => {
    // `loadSettings` throws a FatalConfigError when any settings file fails to
    // read or parse, and this is now read while the plan is being captured —
    // the review's first step. A stray comma must not end the review.
    // 設定ファイルの読み取りや解析に失敗すると `loadSettings` は FatalConfigError を投げる。
    // この設定はレビュー最初の計画取得時に読むが、余分なカンマ一つでレビュー全体を終了させてはいけない。
    loadSettingsMock.mockImplementation(() => {
      throw new Error('Error in /home/u/.qwen/settings.json: Unexpected token');
    });
    expect(operatorReviewSettings()).toEqual({
      attribution: true,
      comment: false,
      effort: undefined,
      reverseAuditRounds: undefined,
      approachRounds: undefined,
    });
    // Every default is the conservative side: a review that loses its operator
    // policy loses it toward doing more work and writing nothing public.
    // すべての既定値は保守的。
    // 運用者の方針が読めなくなったときは、作業を多めに行い、公開先へは何も書かない方向に戻る。
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('review settings could not be loaded'),
    );
  });

  it('survives a stderr that throws while announcing the degrade', () => {
    // The degrade exists so a broken settings file cannot end a review. If it
    // announces itself with the THROWING writer, the announcement can end the
    // review instead — `process.stderr.write` throws on EPIPE or a closed fd,
    // which is reachable whenever the reader goes away (`qwen … | head`) or a
    // daemon redirects its stderr. Both failures at once is exactly the case
    // this path was written for.
    // 代替処理は壊れた設定ファイルでレビューを終了させないためにある。
    // それを知らせる際に例外を投げる書き込み関数を使うと、通知自体で終わりかねない。
    // `process.stderr.write` は EPIPE や閉じたファイル記述子で例外を投げ、`qwen … | head` の読み手が終了した場合やデーモンが stderr を転送している場合にも起き得る。
    // 二つの失敗が重なった場合こそ、この経路の対象。
    loadSettingsMock.mockImplementation(() => {
      throw new Error('Error in /home/u/.qwen/settings.json: Unexpected token');
    });
    stderr.mockImplementation(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });
    expect(() => operatorReviewSettings()).not.toThrow();
    expect(operatorReviewSettings()).toEqual({
      attribution: true,
      comment: false,
      effort: undefined,
      reverseAuditRounds: undefined,
      approachRounds: undefined,
    });
  });

  // Same re-validation as the ceiling above: a settings file is hand-edited,
  // and a threshold that is not a positive integer must read as absent so the
  // built-in default applies rather than a nonsense number silencing or
  // spamming the signal.
  // 上の回数上限と同じく値を再検査する。
  // 手で編集した設定でしきい値が正の整数でない場合は未指定とし、無意味な値で通知が消えたり頻発したりしないよう組み込みの既定値を使う。
  it('passes a real approach-round threshold through as a number', () => {
    for (const rounds of [1, 5, 8, 40]) {
      setReview({ approachRounds: rounds });
      expect(operatorReviewSettings().approachRounds).toBe(rounds);
    }
  });

  it.each([0, -1, 1.5, '5', NaN, null, true])(
    'reads a non-positive-integer approach threshold as absent (%p)',
    (bad) => {
      setReview({ approachRounds: bad });
      expect(operatorReviewSettings().approachRounds).toBeUndefined();
    },
  );

  it('passes a real reverse-audit ceiling through as a number', () => {
    for (const rounds of [3, 4, 9, 100]) {
      setReview({ reverseAuditRounds: rounds });
      expect(operatorReviewSettings().reverseAuditRounds).toBe(rounds);
    }
    // Whether the number is USABLE is not this module's ruling — 100 is passed
    // through here and refused by `cappedRoundTier`, which is the only place
    // that knows the plan's tier.
    // その数値が実際に使えるかはここでは決めない。
    // 100 もそのまま渡し、計画の区分を知る唯一の場所である `cappedRoundTier` が拒否する。
  });

  it('reads a garbled or unset ceiling as absent, never as a request for zero', () => {
    // The schema default is 0, meaning "not set". A 0 that reached the budget
    // as a real request would be a request for a zero-round reverse audit —
    // which is why "the operator chose nothing" must not be representable as
    // a number at all.
    // スキーマの既定値 0 は「指定なし」。
    // 0 を実際の要求として予算に渡せば、逆監査をゼロ回にする指示になってしまう。
    // 「運用者が何も選ばなかった」状態は数値として表現しない。
    for (const rounds of [
      undefined,
      0,
      -1,
      3.5,
      '5',
      true,
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      setReview({ reverseAuditRounds: rounds });
      expect(operatorReviewSettings().reverseAuditRounds).toBeUndefined();
    }
    setReview({});
    expect(operatorReviewSettings().reverseAuditRounds).toBeUndefined();
  });
});

// 【補足】getDialogSettingKeys() は設定スキーマで showInDialog: true の項目のキー一覧を返す（config/settingsUtils.ts）。
// review.* の 6 項目すべてが /settings ダイアログに表示されることを固定する。
describe('review settings in the /settings dialog', () => {
  it('exposes every review setting for toggling', () => {
    // Maintainer A/B verification of this PR caught the description claiming
    // dialog membership while the schema shipped showInDialog: false. Pin the
    // membership so the claim and the schema cannot drift again.
    // この PR のメンテナーによる A/B 検証で、説明に設定ダイアログの項目とあるのにスキーマでは showInDialog: false になっていた。
    // 掲載の有無も検証し、説明とスキーマの再度の食い違いを防ぐ。
    const dialogKeys = getDialogSettingKeys();
    expect(dialogKeys).toContain('review.attribution');
    expect(dialogKeys).toContain('review.effort');
    expect(dialogKeys).toContain('review.comment');
    expect(dialogKeys).toContain('review.severityFloor');
    expect(dialogKeys).toContain('review.reverseAuditRounds');
    expect(dialogKeys).toContain('review.approachRounds');
  });
});
