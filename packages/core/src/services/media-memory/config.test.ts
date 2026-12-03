/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OMNI_MEMORY_CONFIG,
  OMNI_MEMORY_RECALL_KINDS,
  OmniMemoryConfigError,
  normalizeOmniMemoryConfig,
} from './config.js';

// 【補足】このファイルの役割:
// media-memory/config.ts の normalizeOmniMemoryConfig() のテスト。これは
// settings.json の `omni.memory`（メディアメモリ: 画像・音声・動画などについて
// 既に分かったことを記録・想起する機能の設定）を起動時に検証し、既定値を補完する。
// 呼び出し元は packages/core/src/config/config.ts。不正な設定は
// OmniMemoryConfigError で起動を中止させる方針（黙って既定値に戻さない）なので、
// 「何を受け入れ、何を拒否するか」を細かく固定している。
// 主な設定: collection（収集）、recall（想起: mode は 'active'＝モデルがツールで
// 取りに行く / 'sideQuery'＝別の小さなモデル呼び出しで選ぶ、件数・文字数の予算など）。

describe('normalizeOmniMemoryConfig', () => {
  it('returns the full defaults for undefined / empty input', () => {
    expect(normalizeOmniMemoryConfig(undefined)).toEqual(
      DEFAULT_OMNI_MEMORY_CONFIG,
    );
    expect(normalizeOmniMemoryConfig({})).toEqual(DEFAULT_OMNI_MEMORY_CONFIG);
  });

  // 【補足】既定値オブジェクトをそのまま（参照共有で）返すと、呼び出し側の変更が
  // 既定値自体を汚染する。toBe（参照の同一性）で「別オブジェクトであること」を確認し、
  // さらに実際に書き換えても既定値が変わらないことを確かめる。
  it('never returns the shared default object references', () => {
    const normalized = normalizeOmniMemoryConfig(undefined);
    expect(normalized.recall.kinds).not.toBe(
      DEFAULT_OMNI_MEMORY_CONFIG.recall.kinds,
    );
    expect(normalized.recall.sideQuery).not.toBe(
      DEFAULT_OMNI_MEMORY_CONFIG.recall.sideQuery,
    );
    expect(normalized.recall.active).not.toBe(
      DEFAULT_OMNI_MEMORY_CONFIG.recall.active,
    );

    // The defaults are a module-global that every later normalization in
    // the process reads: an aliased nested object turns one session's
    // override into the baseline for the next config load (and for the
    // Config accessors already holding the object), which is how a
    // per-session budget becomes a permanent one nobody configured.
    // 既定値はモジュールのグローバル変数で、同じプロセス内の以後の正規化すべてが
    // 読む。ネストしたオブジェクトを共有（エイリアス）してしまうと、あるセッションの
    // 上書きが次の設定読み込み（および既にそのオブジェクトを保持している Config の
    // アクセサ）の基準値になる。こうして、セッション単位のつもりの予算が、誰も
    // 設定していない恒久的な値になってしまう。
    normalized.recall.active.maxFilesPerCall = 99;
    normalized.recall.sideQuery.maxAttempts = 99;
    normalized.recall.kinds.length = 0;
    expect(DEFAULT_OMNI_MEMORY_CONFIG.recall.active.maxFilesPerCall).toBe(8);
    expect(DEFAULT_OMNI_MEMORY_CONFIG.recall.sideQuery.maxAttempts).toBe(1);
    expect(DEFAULT_OMNI_MEMORY_CONFIG.recall.kinds).toEqual([
      ...OMNI_MEMORY_RECALL_KINDS,
    ]);
  });

  // 【補足】指定したキーだけを既定値に上書き（深いマージ）し、指定していない
  // キーは既定値のまま残ることを確認する。
  it('merges per-key overrides over the defaults', () => {
    const normalized = normalizeOmniMemoryConfig({
      collection: { maxInlineTextBytes: 1024 },
      recall: {
        mode: 'sideQuery',
        maxEntries: 6,
        kinds: ['derived_media'],
        includeHistoricalVersions: true,
        active: { maxFilesPerCall: 2 },
        sideQuery: { model: 'qwen3.5-omni-plus', maxSelectedEntries: 3 },
      },
    });
    expect(normalized.collection.maxInlineTextBytes).toBe(1024);
    expect(normalized.recall).toMatchObject({
      mode: 'sideQuery',
      maxEntries: 6,
      kinds: ['derived_media'],
      includeHistoricalVersions: true,
      active: { maxFilesPerCall: 2 },
    });
    expect(normalized.recall.sideQuery).toMatchObject({
      model: 'qwen3.5-omni-plus',
      maxSelectedEntries: 3,
      // Untouched keys keep their defaults.
      // 触れていないキーは既定値のまま。
      timeoutMs: 30000,
      maxAttempts: 1,
    });
    // Unset scalar keeps its default.
    // 指定していないスカラー値も既定値のまま。
    expect(normalized.recall.maxTextChars).toBe(24000);
  });

  it('rejects unknown keys at every level', () => {
    for (const raw of [
      // Root level too: a typo'd section would otherwise silently discard
      // the WHOLE configuration and run defaults (active mode) while the
      // operator believes sideQuery is configured.
      // ルート階層も対象: セクション名のタイプミス（recalll）を許すと、設定
      // 「全体」が黙って捨てられて既定値（active モード）で動き、運用者は
      // sideQuery を設定したつもりのままになってしまう。
      { recalll: { mode: 'sideQuery' } },
      { collection: {}, memory: {} },
      { collection: { maxInlineBytes: 1 } },
      { recall: { maxEntry: 1 } },
      { recall: { active: { maxFiles: 1 } } },
      { recall: { sideQuery: { timeout: 1 } } },
    ]) {
      expect(() => normalizeOmniMemoryConfig(raw)).toThrow(
        OmniMemoryConfigError,
      );
    }
  });

  // 【補足】`5 as never` は型チェックをすり抜けて不正な値を渡すためのキャスト。
  // 設定ファイルは JSON なので、型どおりでない値が来る可能性を検証している。
  it('rejects a non-object root', () => {
    expect(() => normalizeOmniMemoryConfig(5 as never)).toThrow(
      OmniMemoryConfigError,
    );
  });

  it('rejects non-object sections', () => {
    expect(() => normalizeOmniMemoryConfig({ collection: 5 })).toThrow(
      OmniMemoryConfigError,
    );
    expect(() => normalizeOmniMemoryConfig({ recall: [] })).toThrow(
      OmniMemoryConfigError,
    );
  });

  // 【補足】0 以下・小数・文字列の数値・未知の列挙値・空文字のモデル名など、
  // 型や範囲が不正なスカラー値はすべて拒否する。
  it('rejects invalid scalar values', () => {
    for (const raw of [
      { collection: { maxInlineTextBytes: 0 } },
      { collection: { maxInlineTextBytes: 1.5 } },
      { recall: { maxEntries: -1 } },
      { recall: { maxTextChars: '24000' } },
      { recall: { mode: 'passive' } },
      { recall: { includeHistoricalVersions: 'yes' } },
      { recall: { active: { maxFilesPerCall: 0 } } },
      { recall: { sideQuery: { maxAttempts: 0 } } },
      { recall: { sideQuery: { model: '' } } },
      { recall: { sideQuery: { model: 42 } } },
    ]) {
      expect(() => normalizeOmniMemoryConfig(raw)).toThrow(
        OmniMemoryConfigError,
      );
    }
  });

  // 【補足】sideQuery.model の null は「エラー」ではなく「セッションのモデルを使う」
  // という意味のある値として受け入れる（空文字は拒否されるのと対照的）。
  it('accepts model: null as "use the session model"', () => {
    const normalized = normalizeOmniMemoryConfig({
      recall: { sideQuery: { model: null } },
    });
    expect(normalized.recall.sideQuery.model).toBeNull();
  });

  it('accepts an explicit mode: "active" override', () => {
    // Every accepted value of a startup-fatal enum needs its own witness:
    // writing the default out explicitly is the most common thing an
    // operator does when documenting a settings file, and rejecting it
    // would abort the session over configuration that changes nothing.
    // 起動を止める（startup-fatal）列挙型は、受け入れる値それぞれに専用の証拠
    // （テスト）が必要。既定値を明示的に書くのは、運用者が設定ファイルを文書化する
    // ときに最もよくやることであり、それを拒否すると何も変えない設定のせいで
    // セッションが中止されてしまう。
    const normalized = normalizeOmniMemoryConfig({
      recall: { mode: 'active' },
    });
    expect(normalized.recall.mode).toBe('active');
  });

  // 【補足】recall.kinds（想起対象の種類: metadata / derived_media / execution 等）は
  // 空配列・未知の値・重複を拒否し、指定時は既定配列とマージせず丸ごと置き換える。
  it('validates the kinds array: non-empty, known, no duplicates, wholesale replace', () => {
    expect(() => normalizeOmniMemoryConfig({ recall: { kinds: [] } })).toThrow(
      OmniMemoryConfigError,
    );
    expect(() =>
      normalizeOmniMemoryConfig({ recall: { kinds: ['nonsense'] } }),
    ).toThrow(OmniMemoryConfigError);
    expect(() =>
      normalizeOmniMemoryConfig({
        recall: { kinds: ['metadata', 'metadata'] },
      }),
    ).toThrow(OmniMemoryConfigError);
    const normalized = normalizeOmniMemoryConfig({
      recall: { kinds: ['execution'] },
    });
    expect(normalized.recall.kinds).toEqual(['execution']);
    expect(OMNI_MEMORY_RECALL_KINDS).toContain('execution');
  });

  // 【補足】3 つの予算の大小関係を検証する:
  //   maxSelectedEntries（サイドクエリが選べる件数）
  //     ≤ maxEntries（想起で返す件数）
  //     ≤ maxCandidateEntries（サイドクエリに候補として見せる件数）
  // 順序が崩れると、選ばれたのに返されない・見せていないのに返す、といった矛盾が起きる。
  it('enforces cross-field budget ordering', () => {
    // maxSelectedEntries must not exceed maxEntries.
    // maxSelectedEntries は maxEntries を超えてはならない。
    expect(() =>
      normalizeOmniMemoryConfig({
        recall: { maxEntries: 4, sideQuery: { maxSelectedEntries: 5 } },
      }),
    ).toThrow(OmniMemoryConfigError);
    // maxEntries must not exceed maxCandidateEntries.
    // maxEntries は maxCandidateEntries を超えてはならない。
    expect(() =>
      normalizeOmniMemoryConfig({
        recall: { maxEntries: 200 },
      }),
    ).toThrow(OmniMemoryConfigError);
    // A consistent triple passes.
    // 整合の取れた 3 つ組なら通る。
    const normalized = normalizeOmniMemoryConfig({
      recall: {
        maxEntries: 20,
        sideQuery: { maxCandidateEntries: 40, maxSelectedEntries: 20 },
      },
    });
    expect(normalized.recall.maxEntries).toBe(20);
  });

  it('validates the budget ordering against the DEFAULTED siblings', () => {
    // The ordering holds over the EFFECTIVE configuration, not over the
    // keys the operator happened to write: lowering maxEntries alone
    // leaves the default selector budget (12) able to pick more entries
    // than recall will ever return, so the selector's picks would be
    // silently dropped mid-request. Fail loud at startup instead.
    // 大小関係は運用者がたまたま書いたキーではなく「実効」設定（既定値補完後）に
    // 対して成り立たなければならない。maxEntries だけを下げると、既定のセレクター
    // 予算（12）が想起の返却件数より多くを選べてしまい、選んだものがリクエスト途中で
    // 黙って捨てられる。代わりに起動時にはっきり失敗させる。
    expect(() =>
      normalizeOmniMemoryConfig({ recall: { maxEntries: 6 } }),
    ).toThrow(OmniMemoryConfigError);
    // Same in the other direction: shrinking the manifest below the
    // default maxEntries would have recall return entries the selector was
    // never shown.
    // 逆方向も同じ: 候補一覧（manifest）を既定の maxEntries より小さくすると、
    // セレクターに一度も見せていないエントリを想起が返すことになる。
    expect(() =>
      normalizeOmniMemoryConfig({
        recall: { sideQuery: { maxCandidateEntries: 8 } },
      }),
    ).toThrow(OmniMemoryConfigError);
  });

  it('allows the budgets to be exactly equal at both boundaries', () => {
    // The bounds are "must not exceed", not "must be smaller": a session
    // that selects, returns, and shows the same number of entries is the
    // tightest legal configuration, and rejecting it would make the
    // strictest sensible setting unusable.
    // 制約は「超えてはならない」であって「より小さくなければならない」ではない。
    // 選ぶ件数・返す件数・見せる件数がすべて同じセッションは最も厳しい正当な設定で、
    // それを拒否すると最も厳格で妥当な設定が使えなくなる。
    const normalized = normalizeOmniMemoryConfig({
      recall: {
        maxEntries: 12,
        sideQuery: { maxCandidateEntries: 12, maxSelectedEntries: 12 },
      },
    });
    expect(normalized.recall).toMatchObject({
      maxEntries: 12,
      sideQuery: expect.objectContaining({
        maxCandidateEntries: 12,
        maxSelectedEntries: 12,
      }),
    });
  });
});
