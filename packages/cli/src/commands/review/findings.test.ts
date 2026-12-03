/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: findings.ts（`qwen review findings` サブコマンド）の単体テストと、
// コマンド境界（findingsCommand.handler を直接呼ぶ）の結合テスト。
// 検証対象は主に次のとおり:
//   1. validateFindings: レビュー担当エージェントが書いた指摘 JSON の形の検証・既定値補完・別名の正規化
//   2. sortFindings / buildReport / renderFindings: 並べ替え・件数集計・端末表示
//   3. applyOutcomes / validateOutcomes: 修正担当（fixer）の結果台帳（ledger）が全指摘を説明しているか
//   4. anchorRequestsFor: Step 7 の resolve-anchors に渡すアンカー要求の生成と ID 衝突検出
//   5. holdCriticalsFailingOnBase / holdUnwitnessedFindings: 計測（test-delta）や witness の有無による格下げ
// findings.ts は /review スキル（packages/core/src/skills/bundled/review/SKILL.md）の Step 6 から呼ばれ、
// その出力は compose-review.ts や save-artifact.ts が読む。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Argv } from 'yargs';
import yargs from 'yargs';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  anchorRequestsFor,
  applyOutcomes,
  buildReport,
  compressSummary,
  CONFIDENCES,
  findingsCommand,
  OUTCOMES,
  renderFindings,
  SEVERITIES,
  sortFindings,
  SOURCES,
  validateFindings,
  validateOutcomes,
  type Finding,
  type FindingsReport,
  holdCriticalsFailingOnBase,
  holdUnwitnessedFindings,
  sharedFailingFilesOf,
} from './findings.js';

/** A minimal valid finding, spread-and-overridden per case. */
// 最小限の妥当な指摘。各テストでスプレッド構文（`{ ...base, x: y }`）で展開し、必要なフィールドだけ上書きして使う。
// 【補足】Java でいえばテスト用ビルダーの既定値に相当する。`as const` を付けていないので各フィールドは string/number に広がる。
const base = {
  id: 'f1',
  severity: 'Critical',
  summary: 'The retry counter is never reset, so the third attempt is refused.',
  failureScenario:
    'A request that fails twice then succeeds leaves `attempts` at 2; the next unrelated request starts at 2 and is rejected after one failure.',
  file: 'src/retry.ts',
  line: 42,
};

describe('review vocabulary contract', () => {
  // 【補足】重大度・確信度・出どころ・結果の 4 つの語彙が変わっていないことを固定するスナップショット的テスト。
  // The Web Shell renderer
  // (packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.tsx)
  // keeps its own copies of these four lists and fails closed on any value it
  // does not know. This snapshot makes a CLI-side addition turn red HERE —
  // next to the pointer to the renderer copy — instead of surfacing later as
  // saved artifacts that silently stop rendering.
  //
  // 日本語
  // Web Shell のレンダラー
  // （packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.tsx）は
  // この 4 つのリストの独自コピーを持ち、知らない値が来ると安全側に倒して描画しない（fail closed）。
  // このスナップショットにより、CLI 側で値を追加したときに、レンダラー側コピーへの案内があるこの場所で赤くなる。
  // そうしないと、保存済みの成果物（artifact）が黙って描画されなくなるという形で後から表面化してしまう。
  it('matches the copies the Web Shell renderer duplicates', () => {
    expect([...SEVERITIES]).toEqual(['Critical', 'Suggestion', 'Nice to have']);
    expect([...CONFIDENCES]).toEqual(['high', 'low']);
    expect([...SOURCES]).toEqual(['review', 'build', 'test', 'probe', 'lint']);
    expect([...OUTCOMES]).toEqual(['fixed', 'skipped', 'no_change_needed']);
  });
});

describe('validateFindings', () => {
  // 【補足】validateFindings は unknown（JSON.parse の結果）を受け取り、正規化済みの Finding[] を返すか例外を投げる。
  // 以下のテストは「何を受け入れ、何を拒否し、どの既定値を補うか」を 1 つずつ固定する。
  it('accepts the minimal shape and defaults confidence and source', () => {
    // 【補足】confidence 省略時は 'high'、source 省略時は 'review' になり、単一の file/line が locations[] に変換されることを確認する。
    const [f] = validateFindings([base]);
    expect(f.confidence).toBe('high');
    expect(f.source).toBe('review');
    expect(f.locations).toEqual([{ file: 'src/retry.ts', line: 42 }]);
  });

  it('defaults confidence to high, not low', () => {
    // Defaulting the other way would sweep every finding into the terminal-only
    // bucket, silently emptying the posted review — a review that reports
    // nothing publicly while believing it reported everything.
    // 日本語
    // 逆向き（low）を既定値にすると、すべての指摘が端末表示専用の枠に流れ込み、投稿されるレビューが黙って空になる。
    // 「すべて報告したつもりで、公には何も報告していない」レビューになってしまう。
    const [f] = validateFindings([{ ...base, confidence: undefined }]);
    expect(f.confidence).toBe('high');
  });

  it('normalizes the bracketed source tags the finding format mandates', () => {
    // Finders write `Source: [probe]` / `Source: [review]` — the bracketed
    // form the finding format in every agent brief mandates. A finding copied
    // forward with the tag it was born with must not die at this gate.
    // 日本語
    // 指摘を見つける担当は `Source: [probe]` / `Source: [review]` と書く。これはすべてのエージェント向け指示書（brief）の
    // 指摘フォーマットが求める角括弧付きの形である。生まれたときのタグのまま引き継がれた指摘が、この検査で落ちてはならない。
    for (const source of SOURCES) {
      const [f] = validateFindings([{ ...base, source: `[${source}]` }]);
      expect(f.source).toBe(source);
    }
    const [spaced] = validateFindings([{ ...base, source: ' [probe] ' }]);
    expect(spaced.source).toBe('probe');
  });

  it('still rejects an unknown source, bracketed or not', () => {
    // 【補足】角括弧を外す正規化をしても、未知の値（`[bogus]`）や空の `[]` は拒否し続けることを確認する。
    expect(() => validateFindings([{ ...base, source: '[bogus]' }])).toThrow(
      /has source "\[bogus\]"; expected one of/,
    );
    expect(() => validateFindings([{ ...base, source: '[]' }])).toThrow(
      /has source "\[\]"; expected one of/,
    );
  });

  it('accepts snake_case for the fields the prose format spells with a space', () => {
    // 【補足】散文フォーマットでは「Failure scenario」のように空白区切りで書くフィールドを、snake_case（failure_scenario 等）でも受け付ける。
    const [f] = validateFindings([
      {
        ...base,
        failureScenario: undefined,
        failure_scenario: base.failureScenario,
        short_summary: 'Retry counter never reset',
        suggested_fix: 'Reset `attempts` in the `finally`.',
      },
    ]);
    expect(f.failureScenario).toBe(base.failureScenario);
    expect(f.shortSummary).toBe('Retry counter never reset');
    expect(f.suggestedFix).toBe('Reset `attempts` in the `finally`.');
  });

  it('rejects a finding with no failure scenario', () => {
    // The finding format's own gate: a finding that cannot name its trigger and
    // wrong outcome is not a finding, so this is a malformed entry rather than a
    // finding with an empty field.
    // 日本語
    // 指摘フォーマット自体の関門: 引き金と誤った結果を言えない指摘は指摘ではない。
    // したがってこれは「フィールドが空の指摘」ではなく、形式不正のエントリとして扱う。
    expect(() =>
      validateFindings([{ ...base, failureScenario: undefined }]),
    ).toThrow(/failureScenario/);
  });

  it.each([
    ['id', { id: '' }],
    ['summary', { summary: '   ' }],
    ['file', { file: undefined }],
  ])('rejects a finding missing %s', (_name, patch) => {
    // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%s に配列の 1 要素目が入る。
    expect(() => validateFindings([{ ...base, ...patch }])).toThrow(
      /Finding at index 0/,
    );
  });

  it('names the index and the field, and does not throw a TypeError on null', () => {
    // 【補足】null 要素で `null.id` のような TypeError にならず、添字と理由を含む分かりやすいエラーになることを確認する。
    expect(() => validateFindings([base, null])).toThrow(
      /Finding at index 1: is null, not an object/,
    );
  });

  it('rejects an unknown severity, listing the ladder', () => {
    expect(() => validateFindings([{ ...base, severity: 'Blocker' }])).toThrow(
      /"Critical", "Suggestion", "Nice to have"/,
    );
  });

  it('rejects a duplicate id — ids are what outcomes and anchors join on', () => {
    // 【補足】ID は outcomes（修正結果）やアンカーとの結合キーなので、重複は即エラーにする。
    expect(() =>
      validateFindings([base, { ...base, file: 'src/other.ts' }]),
    ).toThrow(/Duplicate finding id "f1"/);
  });

  it('keeps every location of a pattern aggregate', () => {
    // Step 7 expands an aggregate into one comment per location, so an anchor
    // dropped here is a comment that never gets posted — and an anchorless entry
    // handed to `resolve-anchors` throws on the whole batch.
    // 日本語
    // Step 7 は集約指摘（aggregate）を場所ごとに 1 件のコメントへ展開する。ここでアンカーを 1 つ落とすと、
    // 投稿されないコメントが 1 件生じる。さらにアンカーのないエントリを `resolve-anchors` に渡すと、バッチ全体で例外になる。
    const [f] = validateFindings([
      {
        ...base,
        file: undefined,
        locations: [
          { file: 'a.ts', line: 1, anchor: 'const a = 1' },
          { file: 'b.ts', line: 2, anchor: 'const b = 2' },
          { file: 'c.ts', line: 3, anchor: 'const c = 3' },
        ],
      },
    ]);
    expect(f.locations).toHaveLength(3);
    expect(f.locations[2]).toEqual({
      file: 'c.ts',
      line: 3,
      anchor: 'const c = 3',
    });
  });

  it('rejects an empty locations array rather than treating it as standalone', () => {
    // 【補足】空配列を「単独の指摘（file/line を使う）」と見なして黙って通すのではなく、明示的に拒否する。
    expect(() =>
      validateFindings([{ ...base, file: undefined, locations: [] }]),
    ).toThrow(/non-empty array/);
  });

  // 【補足】line は 1 以上の有限整数のみ有効。文字列 '42'・負数・0・小数・NaN・Infinity をすべて拒否する。
  it.each(['42', -1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid line value %s',
    (line) => {
      expect(() => validateFindings([{ ...base, line }])).toThrow(
        /invalid "line"/,
      );
    },
  );

  it('rejects invalid aggregate location lines', () => {
    expect(() =>
      validateFindings([
        {
          ...base,
          file: undefined,
          locations: [{ file: 'a.ts', line: 0 }],
        },
      ]),
    ).toThrow(/location 0 has an invalid "line"/);
  });

  it('rejects a top-level input that is neither an array nor a findings wrapper', () => {
    // 【補足】トップレベルは配列か、`findings` 配列を持つラッパーオブジェクトのみ受け付ける。
    expect(() => validateFindings({ findings: 'not-an-array' })).toThrow(
      /must be a JSON array/,
    );
    expect(() => validateFindings({ verdict: 'approve' })).toThrow(
      /must be a JSON array/,
    );
  });

  it('accepts the saved-artifact and report wrappers the recovery path feeds it', () => {
    // Step 9 cleanup deletes the findings-in.json side file a later-session
    // outcome path needs; the saved artifact (Step 8) and this command's own
    // report survive it, and both wrap the array. `--input` must recover
    // from that surviving state instead of dying on the missing side file.
    // 日本語
    // Step 9 の後片付けは、後のセッションで結果（outcome）を適用する経路が必要とする findings-in.json を削除してしまう。
    // 一方、保存済み成果物（Step 8）とこのコマンド自身のレポートは残り、どちらも配列をラップしている。
    // `--input` は、補助ファイルが消えたことで失敗するのではなく、その残った状態から復元できなければならない。
    const canonical = validateFindings([
      { ...base, id: 'R1-1' },
      { ...base, id: 'R1-2', severity: 'Suggestion' },
    ]);
    const report = buildReport(canonical);
    const fromReport = validateFindings(report);
    expect(fromReport.map((f) => f.id)).toEqual(['R1-1', 'R1-2']);

    // The ReviewArtifactV1 shape: the same array under review metadata.
    // ReviewArtifactV1 の形: 同じ配列にレビューのメタデータが付いたもの。
    const artifact = {
      schemaVersion: 1,
      reviewId: 'review-1',
      findings: report.findings,
      counts: report.counts,
    };
    const fromArtifact = validateFindings(artifact);
    expect(fromArtifact.map((f) => f.id)).toEqual(['R1-1', 'R1-2']);

    // The wrapper round-trips the outcome merge end to end: outcomes apply
    // to the unwrapped list exactly as they would to the bare array.
    // 日本語
    // ラッパーを通しても結果のマージは端から端まで同じように動く:
    // 結果は、むき出しの配列に対するのとまったく同じように、ラップを外したリストに適用される。
    const withOutcomes = applyOutcomes(
      validateFindings(report),
      validateOutcomes([
        { id: 'R1-1', outcome: 'fixed' },
        { id: 'R1-2', outcome: 'skipped', note: 'intended behaviour' },
      ]),
    );
    expect(withOutcomes.map((f) => f.outcome)).toEqual(['fixed', 'skipped']);
  });
});

describe('validateFindings — evidence assets', () => {
  // 【補足】証拠アセット（スクリーンショット等）: assetFiles はローカルファイル、assets は公開済み URL。
  // publish-assets.ts がアップロードし、compose-review.ts がコメント本文に埋め込む。
  it('accepts assetFiles and assets and round-trips both', () => {
    const [f] = validateFindings([
      {
        ...base,
        assetFiles: ['shots/before.png'],
        assets: ['https://github.com/o/r/raw/sha/8346-review/x-before.png'],
      },
    ]);
    expect(f.assetFiles).toEqual(['shots/before.png']);
    expect(f.assets).toEqual([
      'https://github.com/o/r/raw/sha/8346-review/x-before.png',
    ]);
  });

  it('accepts the asset_files snake_case alias like its sibling aliases', () => {
    // failure_scenario/short_summary/suggested_fix all have a snake_case test;
    // an untested member of an otherwise-tested family is the alias a refactor
    // deletes without noticing.
    // 日本語
    // failure_scenario/short_summary/suggested_fix にはそれぞれ snake_case のテストがある。
    // テスト済みの仲間のうち 1 つだけ未テストだと、リファクタリングで気付かれずに削除される別名になってしまう。
    const [f] = validateFindings([{ ...base, asset_files: ['shots/x.png'] }]);
    expect(f.assetFiles).toEqual(['shots/x.png']);
  });

  it('rejects a non-array assetFiles, naming the finding and the field', () => {
    expect(() =>
      validateFindings([{ ...base, assetFiles: 'shot.png' }]),
    ).toThrow(/Finding at index 0: "assetFiles" must be an array/);
  });

  it('rejects an empty-string entry rather than publishing a nameless file', () => {
    expect(() => validateFindings([{ ...base, assets: ['ok', ''] }])).toThrow(
      /"assets" must be an array of non-empty strings/,
    );
  });

  it('rejects a whitespace-only entry, matching the sibling asString rule', () => {
    expect(() => validateFindings([{ ...base, assetFiles: ['  '] }])).toThrow(
      /"assetFiles" must be an array of non-empty strings/,
    );
  });

  it('treats a null assets field as absent, like every sibling parser', () => {
    const [f] = validateFindings([{ ...base, assetFiles: null, assets: null }]);
    expect(f.assetFiles).toBeUndefined();
    expect(f.assets).toBeUndefined();
  });

  it('drops an empty array instead of carrying a vacuous field', () => {
    const [f] = validateFindings([{ ...base, assetFiles: [] }]);
    expect(f.assetFiles).toBeUndefined();
  });
});

describe('compressSummary', () => {
  // 【補足】compressSummary は summary を 60 文字以内の 1 行ラベル（shortSummary）に縮める。端末の一覧や PR の表に使う。
  it('passes a short summary through unchanged', () => {
    expect(compressSummary('Retry counter never reset')).toBe(
      'Retry counter never reset',
    );
  });

  it('flattens whitespace so a wrapped summary fits one list cell', () => {
    expect(compressSummary('Retry\n  counter   never reset')).toBe(
      'Retry counter never reset',
    );
  });

  it('cuts on a word boundary and stays within the limit', () => {
    const long =
      'The retry counter is never reset, so a later unrelated request is refused after a single failure';
    const short = compressSummary(long);
    expect(short.length).toBeLessThanOrEqual(60);
    expect(short.endsWith('…')).toBe(true);
    expect(short).not.toMatch(/\s…$/);
  });

  it('does not leave a stub when the only word boundary is near the start', () => {
    // A 60-character single token has no usable boundary; cutting at the first
    // space (character 3) would produce a two-letter label.
    // 日本語
    // 60 文字の単一トークンには使える区切りがない。最初の空白（3 文字目）で切ると 2 文字のラベルになってしまう。
    // 【補足】そのため区切りが先頭近くにしかない場合は、語の途中で切ってでも 50 文字超を保つことを確認している。
    const short = compressSummary(`an ${'x'.repeat(80)}`);
    expect(short.length).toBeLessThanOrEqual(60);
    expect(short.length).toBeGreaterThan(50);
  });
});

describe('sortFindings', () => {
  // 【補足】並び順は 重大度 → 確信度 → ファイル → 行 → ID。同じ入力なら常に同じ順になる（全順序）ことも確認する。
  it('orders by severity, then confidence, then file, then line, then id', () => {
    const mk = (o: Partial<Finding> & { id: string }): Finding =>
      ({
        severity: 'Suggestion',
        confidence: 'high',
        source: 'review',
        summary: 's',
        shortSummary: 's',
        failureScenario: 'f',
        locations: [{ file: 'z.ts', line: 1 }],
        ...o,
      }) as Finding;
    // 【補足】`as Finding` は型アサーション（Java のキャストに近いが実行時検査はない）。テスト用に必須フィールドを省略するため。

    const sorted = sortFindings([
      mk({ id: 'nice', severity: 'Nice to have' }),
      mk({ id: 'sug-low', confidence: 'low' }),
      mk({ id: 'crit', severity: 'Critical' }),
      mk({ id: 'sug-a', locations: [{ file: 'a.ts', line: 9 }] }),
      mk({ id: 'sug-a-early', locations: [{ file: 'a.ts', line: 2 }] }),
    ]);
    expect(sorted.map((f) => f.id)).toEqual([
      'crit',
      'sug-a-early',
      'sug-a',
      'sug-low',
      'nice',
    ]);
  });

  it('is total — two findings on one line keep a stable order', () => {
    const mk = (id: string): Finding =>
      ({
        id,
        severity: 'Critical',
        confidence: 'high',
        source: 'review',
        summary: 's',
        shortSummary: 's',
        failureScenario: 'f',
        locations: [{ file: 'a.ts', line: 1 }],
      }) as Finding;
    expect(sortFindings([mk('b'), mk('a')]).map((f) => f.id)).toEqual([
      'a',
      'b',
    ]);
    expect(sortFindings([mk('a'), mk('b')]).map((f) => f.id)).toEqual([
      'a',
      'b',
    ]);
  });
});

describe('applyOutcomes — the ledger must account for every finding', () => {
  // 【補足】applyOutcomes: fixer が返した結果台帳を指摘に結合する。台帳が全指摘を過不足なく 1 回ずつ説明していることを強制する。
  const findings = validateFindings([
    base,
    { ...base, id: 'f2', severity: 'Suggestion' },
    { ...base, id: 'f3', severity: 'Nice to have' },
  ]);

  it('merges a complete ledger', () => {
    const merged = applyOutcomes(findings, [
      { id: 'f1', outcome: 'fixed' },
      { id: 'f2', outcome: 'skipped', note: 'would change intended behaviour' },
      { id: 'f3', outcome: 'no_change_needed' },
    ]);
    expect(merged.map((f) => f.outcome)).toEqual([
      'fixed',
      'skipped',
      'no_change_needed',
    ]);
    expect(merged[1].outcomeNote).toBe('would change intended behaviour');
  });

  it('refuses a ledger that leaves a finding unaccounted for', () => {
    // The failure this exists for: a fixer that applies two of three findings
    // and reports two has not lied about either — it has silently shortened the
    // list, and the reader cannot see the one that fell off.
    // 日本語
    // これが防ぎたい失敗: 3 件中 2 件を修正し 2 件だけ報告した fixer は、どちらについても嘘はついていない。
    // しかし黙ってリストを短くしており、読み手は抜け落ちた 1 件を見ることができない。
    expect(() =>
      applyOutcomes(findings, [
        { id: 'f1', outcome: 'fixed' },
        { id: 'f2', outcome: 'fixed' },
      ]),
    ).toThrow(/No outcome recorded for 1 finding\(s\): "f3"/);
  });

  it('names every unaccounted finding, not just the first', () => {
    expect(() =>
      applyOutcomes(findings, [{ id: 'f1', outcome: 'fixed' }]),
    ).toThrow(/"f2", "f3"/);
  });

  it('refuses an outcome for a finding this review never made', () => {
    expect(() =>
      applyOutcomes(findings, [
        { id: 'f1', outcome: 'fixed' },
        { id: 'f2', outcome: 'fixed' },
        { id: 'f3', outcome: 'fixed' },
        { id: 'ghost', outcome: 'fixed' },
      ]),
    ).toThrow(/unknown finding id\(s\): "ghost"/);
  });

  it('refuses two outcomes for one finding', () => {
    expect(() =>
      applyOutcomes(findings, [
        { id: 'f1', outcome: 'fixed' },
        { id: 'f1', outcome: 'skipped' },
        { id: 'f2', outcome: 'fixed' },
        { id: 'f3', outcome: 'fixed' },
      ]),
    ).toThrow(/appears twice/);
  });
});

describe('validateOutcomes', () => {
  it('rejects an outcome word outside the ladder', () => {
    // `wontfix` reads like `skipped` and means something the reader would act on
    // differently; the three words are three different claims about the code.
    // 日本語
    // `wontfix` は `skipped` に似て見えるが、読み手の行動が変わる別の意味を持つ。3 つの語はコードについての 3 つの異なる主張である。
    expect(() => validateOutcomes([{ id: 'f1', outcome: 'wontfix' }])).toThrow(
      /"fixed", "skipped", "no_change_needed"/,
    );
  });

  it('rejects an entry with no id', () => {
    expect(() => validateOutcomes([{ outcome: 'fixed' }])).toThrow(
      /index 0 is missing a string "id"/,
    );
  });

  it('rejects a skipped outcome with no note', () => {
    // `skipped` keeps the finding on the reader's plate and the note is the
    // reader's only handle on it — and the report_findings contract refuses
    // a skipped outcome that carries none, so the ledger feeding it must not
    // accept one either.
    // 日本語
    // `skipped` は指摘を読み手の手元に残すもので、注記（note）が読み手の唯一の手がかりになる。
    // しかも report_findings ツールの契約は注記のない skipped を拒否するので、そこへ渡す台帳も受け付けてはならない。
    expect(() => validateOutcomes([{ id: 'f1', outcome: 'skipped' }])).toThrow(
      /"skipped" with no note/,
    );
    expect(() =>
      validateOutcomes([{ id: 'f1', outcome: 'skipped', note: '   ' }]),
    ).toThrow(/"skipped" with no note/);
    expect(
      validateOutcomes([
        { id: 'f1', outcome: 'skipped', note: 'needs a product call' },
      ]),
    ).toEqual([{ id: 'f1', outcome: 'skipped', note: 'needs a product call' }]);
  });
});

describe('buildReport', () => {
  // 【補足】buildReport は重大度・確信度・結果ごとの件数を集計した FindingsReport を作る（findings.json として書き出される）。
  it('counts by severity and confidence and reports no outcomes yet', () => {
    const report = buildReport(
      validateFindings([
        base,
        { ...base, id: 'f2', severity: 'Suggestion', confidence: 'low' },
      ]),
    );
    expect(report.counts.total).toBe(2);
    expect(report.counts.bySeverity).toEqual({
      Critical: 1,
      Suggestion: 1,
      'Nice to have': 0,
    });
    expect(report.counts.byConfidence).toEqual({ high: 1, low: 1 });
    expect(report.outcomesRecorded).toBe(false);
    expect(report.counts.byOutcome).toBeUndefined();
  });

  it('reports outcomes only once every finding carries one', () => {
    const findings = validateFindings([base, { ...base, id: 'f2' }]);
    const half = [{ ...findings[0], outcome: 'fixed' as const }, findings[1]];
    expect(buildReport(half).outcomesRecorded).toBe(false);
    expect(buildReport(half).counts.byOutcome).toBeUndefined();

    const full = applyOutcomes(findings, [
      { id: 'f1', outcome: 'fixed' },
      { id: 'f2', outcome: 'skipped' },
    ]);
    const report = buildReport(full);
    expect(report.outcomesRecorded).toBe(true);
    expect(report.counts.byOutcome).toEqual({
      fixed: 1,
      skipped: 1,
      no_change_needed: 0,
    });
  });

  it('an empty review has not "recorded outcomes"', () => {
    // Vacuous truth would make a zero-finding review report `outcomesRecorded:
    // true`, which reads as "the fixer ran and accounted for everything" on a
    // run where it never ran at all.
    // 日本語
    // 空集合に対する真（vacuous truth）を採ると、指摘 0 件のレビューが `outcomesRecorded: true` を報告してしまう。
    // それは fixer が一度も動いていない実行で「fixer が動いてすべてを説明した」と読めてしまう。
    expect(buildReport([]).outcomesRecorded).toBe(false);
  });
});

describe('renderFindings', () => {
  // 【補足】renderFindings は端末に出す 1 行表示。低確信度・結果・追加の場所数がタグとして付くことを確認する。
  it('marks low confidence and outcome, and counts extra locations', () => {
    const report = buildReport(
      applyOutcomes(
        validateFindings([
          {
            ...base,
            confidence: 'low',
            locations: [
              { file: 'a.ts', line: 1 },
              { file: 'b.ts', line: 2 },
            ],
            file: undefined,
          },
        ]),
        [{ id: 'f1', outcome: 'skipped' }],
      ),
    );
    expect(renderFindings(report)[0]).toBe(
      'Critical — a.ts:1 (+1 more) — The retry counter is never reset, so the third attempt is… [low confidence] [skipped]',
    );
    expect(report.findings[0].shortSummary.length).toBeLessThanOrEqual(60);
  });
});

describe('anchorRequestsFor', () => {
  // The Step 7 resolver input, so the projection nobody hand-writes anymore
  // (a hand projection from `locations[]` once produced all-null anchors).
  //
  // 日本語
  // Step 7 のリゾルバー（resolve-anchors）への入力。これにより、もう誰も手書きしなくなった射影（projection）を検証する
  // （かつて `locations[]` から手で射影したら、アンカーがすべて null になったことがある）。
  // 【補足】集約指摘は `<id>-1`, `<id>-2` … のように接尾辞付き ID に展開される。以下は主にその ID 衝突の検出を固定する。
  const finding = (over: Partial<Finding> = {}): Finding => ({
    id: 'f1',
    severity: 'Critical',
    confidence: 'high',
    source: 'review',
    summary: 'The guard is missing.',
    shortSummary: 'The guard is missing.',
    failureScenario: 'A negative amount reaches charge().',
    locations: [{ file: 'src/pay.ts', line: 11, anchor: 'charge(amt);' }],
    ...over,
  });

  it('projects a standalone finding under its own id, path from file', () => {
    expect(anchorRequestsFor([finding()])).toEqual([
      { id: 'f1', path: 'src/pay.ts', anchor: 'charge(amt);', line: 11 },
    ]);
  });

  it('omits line when the location has none', () => {
    const [req] = anchorRequestsFor([
      finding({ locations: [{ file: 'a.ts', anchor: 'x' }] }),
    ]);
    expect(req).toEqual({ id: 'f1', path: 'a.ts', anchor: 'x' });
  });

  it('expands an aggregate into suffixed ids, one per anchored location', () => {
    const requests = anchorRequestsFor([
      finding({
        id: 'p1',
        locations: [
          { file: 'a.ts', line: 1, anchor: 'const a = 1;' },
          { file: 'b.ts', line: 2, anchor: 'const b = 2;' },
          { file: 'c.ts', line: 3, anchor: 'const c = 3;' },
        ],
      }),
    ]);
    expect(requests.map((r) => r.id)).toEqual(['p1-1', 'p1-2', 'p1-3']);
    expect(requests.map((r) => r.path)).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('skips locations without an anchor — there is nothing to resolve', () => {
    // The one postable location is the only request, so it keeps the bare id:
    // the suffix exists to tell several requests for one finding apart.
    // 日本語
    // 投稿可能な場所が 1 つだけなので要求も 1 件となり、接尾辞なしの ID のままになる。
    // 接尾辞は 1 つの指摘に対する複数の要求を区別するためにある。
    const requests = anchorRequestsFor([
      finding({
        id: 'p1',
        locations: [
          { file: 'a.ts', line: 1, anchor: 'const a = 1;' },
          { file: 'b.ts', line: 2 },
        ],
      }),
    ]);
    expect(requests).toEqual([
      { id: 'p1', path: 'a.ts', anchor: 'const a = 1;', line: 1 },
    ]);
  });

  it('refuses an expanded id that collides with another finding’s id', () => {
    // The aggregate `p1` mints `p1-1` for its first location; a standalone
    // finding is allowed to be named `p1-1`. Resolutions join back on this
    // id, so the collision must fail here — not at Step 7, where
    // resolve-anchors refuses the whole batch.
    // 日本語
    // 集約指摘 `p1` は最初の場所に `p1-1` を発行する。単独の指摘が `p1-1` という名前を持つことは許される。
    // 解決結果はこの ID で結合し直されるので、衝突はここで失敗させなければならない。
    // Step 7（resolve-anchors がバッチ全体を拒否する）まで持ち越してはならない。
    expect(() =>
      anchorRequestsFor([
        finding({
          id: 'p1',
          locations: [
            { file: 'a.ts', line: 1, anchor: 'const a = 1;' },
            { file: 'b.ts', line: 2, anchor: 'const b = 2;' },
          ],
        }),
        finding({ id: 'p1-1' }),
      ]),
    ).toThrow(/anchor request id "p1-1" is produced twice/);
  });

  it('refuses the collision when the other finding is itself an aggregate', () => {
    // `p1-1` here mints `p1-1-1`, `p1-1-2` — it never emits its own bare id,
    // so a guard that only compares minted ids never sees the collision. The
    // Step 7 id-join pairs `p1`'s first-location resolution with finding
    // `p1-1`'s body, and the comment lands on the wrong finding.
    // 日本語
    // ここでの `p1-1` は `p1-1-1`, `p1-1-2` を発行し、接尾辞なしの自分の ID は出さない。
    // そのため発行済み ID 同士だけを比べる防御では衝突が見えない。Step 7 の ID 結合は `p1` の最初の場所の解決結果を
    // 指摘 `p1-1` の本文と組にし、コメントが別の指摘に付いてしまう。
    expect(() =>
      anchorRequestsFor([
        finding({
          id: 'p1',
          locations: [
            { file: 'a.ts', line: 1, anchor: 'const a = 1;' },
            { file: 'b.ts', line: 2, anchor: 'const b = 2;' },
          ],
        }),
        finding({
          id: 'p1-1',
          locations: [
            { file: 'c.ts', line: 3, anchor: 'const c = 3;' },
            { file: 'd.ts', line: 4, anchor: 'const d = 4;' },
          ],
        }),
      ]),
    ).toThrow(/anchor request id "p1-1" is produced twice/);
  });

  // A low-confidence, anchorless, or Nice-to-have finding emits nothing —
  // but it stays in the artifact, and Step 7 joins resolutions to the
  // artifact by id. A minted id equal to its id attaches the comment to the
  // wrong body all the same.
  //
  // 日本語
  // 低確信度・アンカーなし・Nice to have の指摘は要求を何も出さない。しかし成果物には残り、Step 7 は ID で解決結果を
  // 成果物に結合する。発行された ID がその ID と等しければ、やはりコメントが別の本文に付いてしまう。
  // 【補足】Array<[string, Partial<Finding>]> はタプル型の配列（[名前, 上書き内容]）。Partial<T> は全フィールドを省略可能にした型。
  const noRequestShapes: Array<[string, Partial<Finding>]> = [
    ['low-confidence', { confidence: 'low' }],
    ['anchorless', { locations: [{ file: 'z.ts', line: 9 }] }],
    ['Nice to have', { severity: 'Nice to have' }],
  ];
  it.each(noRequestShapes)(
    'refuses the collision when the other finding emits no request (%s)',
    (_shape, over) => {
      expect(() =>
        anchorRequestsFor([
          finding({
            id: 'p1',
            locations: [
              { file: 'a.ts', line: 1, anchor: 'const a = 1;' },
              { file: 'b.ts', line: 2, anchor: 'const b = 2;' },
            ],
          }),
          finding({ id: 'p1-1', ...over }),
        ]),
      ).toThrow(/anchor request id "p1-1" is produced twice/);
    },
  );

  it('projects only high-confidence Criticals and Suggestions', () => {
    // The resolver input is the comments[] set: Nice to have and
    // low-confidence findings are terminal-only and never anchored.
    // 日本語
    // リゾルバー入力は comments[] の集合である。Nice to have と低確信度の指摘は端末表示のみで、アンカーを付けることはない。
    const requests = anchorRequestsFor([
      finding({ id: 'keep-c' }),
      finding({ id: 'keep-s', severity: 'Suggestion' }),
      finding({ id: 'drop-nth', severity: 'Nice to have' }),
      finding({ id: 'drop-low', confidence: 'low' }),
    ]);
    expect(requests.map((r) => r.id)).toEqual(['keep-c', 'keep-s']);
  });
});

// The exported functions are unit-tested above, and none of them reaches the
// review unless this command's file boundary holds: reading two JSON inputs,
// writing the artifact, and — the part that matters — turning an incomplete
// ledger into a non-zero exit rather than a quietly shortened list.
//
// 日本語
// エクスポートされた関数は上で単体テストしたが、このコマンドのファイル境界が守られなければどれもレビューに届かない。
// 境界とは、2 つの JSON 入力を読み、成果物を書き、そして（ここが肝心）不完全な台帳を黙って短くしたリストではなく
// 0 以外の終了（例外）に変えることである。
// 【補足】ここでは yargs を経由せず findingsCommand.handler に引数オブジェクトを直接渡して呼ぶ。
// 一時ディレクトリは beforeEach で作り afterEach で削除する。
describe('findings (command boundary)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'review-findings-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // 【補足】入力 JSON（と任意で outcomes JSON）を一時ファイルに書いてハンドラーを実行し、
  // 出力された findings.json を読み戻すヘルパー。出力先は存在しない入れ子ディレクトリで、親ディレクトリの自動作成も兼ねて検証する。
  function run(findings: unknown, outcomes?: unknown): FindingsReport {
    const input = join(dir, 'in.json');
    const out = join(dir, 'nested/deeper/findings.json');
    writeFileSync(input, JSON.stringify(findings));
    let outcomesPath: string | undefined;
    if (outcomes !== undefined) {
      outcomesPath = join(dir, 'outcomes.json');
      writeFileSync(outcomesPath, JSON.stringify(outcomes));
    }
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out,
      outcomes: outcomesPath,
      print: false,
    });
    return JSON.parse(readFileSync(out, 'utf8')) as FindingsReport;
  }

  /** Run the handler and return everything it wrote to stderr. */
  // ハンドラーを実行し、標準エラー出力（stderr）に書かれた内容をすべて返す。
  // 【補足】vi.spyOn で process.stderr.write を差し替えて文字列を蓄積し、finally で必ず元に戻す。
  function runCapturingStderr(argv: Record<string, unknown>): string {
    let out = '';
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array) => {
        out +=
          typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
        return true;
      });
    try {
      (findingsCommand.handler as (a: unknown) => void)(argv);
    } finally {
      spy.mockRestore();
    }
    return out;
  }

  it('demotes an unwitnessed Critical through the whole handler, and says so on stderr', () => {
    // The unit tests pin holdUnwitnessedFindings in isolation; this pins the
    // WIRING — the call sits in the handler before buildReport, so removing
    // it, or moving it after the report is built, fails here, not silently.
    // 日本語
    // 単体テストは holdUnwitnessedFindings 単独の振る舞いを固定する。ここで固定するのは「配線」である。
    // 呼び出しはハンドラー内の buildReport の前にあるので、それを削除したり、レポート作成後に移したりするとここで失敗する（黙って通らない）。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    writeFileSync(
      input,
      JSON.stringify([
        { ...base, id: 'w1' },
        { ...base, id: 'w2', witness: 'probe flipped: 2 calls → 1' },
      ]),
    );
    const stderr = runCapturingStderr({ input, out, print: false });
    const report = JSON.parse(readFileSync(out, 'utf8')) as FindingsReport;
    const byId = new Map(report.findings.map((f) => [f.id, f]));
    expect(byId.get('w1')?.confidence).toBe('low');
    expect(byId.get('w1')?.failureScenario).toContain('witness rule');
    expect(byId.get('w2')?.confidence).toBe('high');
    expect(stderr).toContain('w1 filed at low confidence');
    expect(stderr).not.toContain('w2 filed at low confidence');
    expect(report.counts.byConfidence['low']).toBe(1);
  });

  it('the artifact compose-review consumes already has an unwitnessed deferrable Critical at low confidence (#10291 × witness rule)', () => {
    // The two features compose safely only by ORDER: the witness hold runs
    // here, in Step 6, before compose-review ever reads the artifact — so a
    // Critical whose axes say fails-closed on new-surface but that no run
    // confirmed is terminal-only by the time the deferral channel exists,
    // and the orchestrator has nothing high-confidence to route into
    // `deferredSuggestions`. Nothing in compose-review can re-check this
    // (its deferral entries carry no witness field), so the order IS the
    // contract; moving the hold after the report is built fails here.
    //
    // 日本語
    // 2 つの機能（#10291 の先送り（deferral）と witness ルール）が安全に組み合わさるのは「順序」による。
    // witness による保留はここ Step 6 で、compose-review が成果物を読むより前に走る。
    // そのため、軸（direction/baseline）が new-surface での fails-closed を示していても、どの実行でも確認されていない Critical は、
    // 先送りの経路が存在する時点ではすでに端末表示のみになっており、オーケストレーターが `deferredSuggestions` に回せる
    // high confidence のものは何もない。compose-review 側ではこれを再確認できない（先送りエントリに witness フィールドがない）ので、
    // 順序そのものが契約である。保留をレポート作成後に移すとここで失敗する。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    writeFileSync(
      input,
      JSON.stringify([
        {
          ...base,
          id: 'd1',
          direction: 'fails-closed',
          baseline: 'new-surface',
        },
        {
          ...base,
          id: 'd2',
          direction: 'fails-closed',
          baseline: 'new-surface',
          witness: 'probe: the sparse clone wedged at step 3',
        },
      ]),
    );
    runCapturingStderr({ input, out, print: false });
    const report = JSON.parse(readFileSync(out, 'utf8')) as FindingsReport;
    const byId = new Map(report.findings.map((f) => [f.id, f]));
    // Unwitnessed: demoted, axes preserved as facts, never deferrable.
    // witness なし: 格下げされ、軸は事実として保持され、決して先送りの対象にならない。
    expect(byId.get('d1')).toMatchObject({
      confidence: 'low',
      direction: 'fails-closed',
      baseline: 'new-surface',
    });
    expect(byId.get('d1')?.failureScenario).toContain('witness rule');
    // Witnessed: the artifact carries it high with both axes intact — the
    // only shape the critical floor is ever allowed to defer.
    // 日本語
    // witness あり: 成果物は両方の軸を保ったまま high のまま運ぶ。これが Critical の下限（floor）を先送りしてよい唯一の形である。
    expect(byId.get('d2')).toMatchObject({
      confidence: 'high',
      direction: 'fails-closed',
      baseline: 'new-surface',
    });
  });

  it('announces every hold, naming the finding and the measured file', () => {
    // A severity this command lowered is a change to what the review says. Left
    // unannounced it reads as the reviewer's own judgement, which is the one
    // thing the measurement is not.
    // 日本語
    // このコマンドが下げた重大度は、レビューの主張を変えることになる。告知しないと、それがレビュー担当自身の判断のように読めてしまう。
    // まさにそれは計測（measurement）が「ではない」ものである。
    // 【補足】test-delta.json の shared は「ベース側（マージベース）でも失敗していたテスト」。それを赤くすると主張する Critical は格下げされる。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const delta = join(dir, 'test-delta.json');
    writeFileSync(
      input,
      JSON.stringify([
        {
          ...base,
          id: 'R1-3',
          severity: 'Critical',
          failureScenario:
            'packages/cli/src/ui/auth/AuthDialog.test.tsx goes red on this change.',
        },
      ]),
    );
    writeFileSync(
      delta,
      JSON.stringify({
        entries: [
          {
            command: 'npm test --workspace="packages/cli"',
            netNew: [],
            shared: ['src/ui/auth/AuthDialog.test.tsx'],
          },
        ],
      }),
    );
    const stderr = runCapturingStderr({
      input,
      out,
      testDelta: delta,
      print: false,
    });
    expect(stderr).toContain('R1-3');
    expect(stderr).toContain('packages/cli/src/ui/auth/AuthDialog.test.tsx');
    expect(stderr).toContain('held back from Critical');
  });

  it('says nothing about holds or unreadable measurements without the flag', () => {
    // Distinguishes "the guard did not run" from "the guard ran and its read
    // failed": both leave severities untouched, and only stderr tells them
    // apart.
    // 日本語
    // 「防御が動かなかった」と「防御は動いたが読み取りに失敗した」を区別する。どちらも重大度は変わらず、
    // 見分けられるのは stderr だけである。
    // 【補足】ここでは --test-delta フラグなしなので、保留に関するメッセージが一切出ないことを確認する。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([{ ...base, severity: 'Critical' }]));
    const stderr = runCapturingStderr({
      input,
      out: join(dir, 'findings.json'),
      print: false,
    });
    expect(stderr).not.toContain('held back');
    expect(stderr).not.toContain('no holds applied');
  });

  it('holds a Critical back when --test-delta measured its test as failing on base', () => {
    // Through the handler, not the helper: the option has to be parsed, the
    // artifact read, and the held finding written into the report. The
    // test-delta shape here is the one the command emits — a top-level
    // `shared` beside per-command entries.
    // 日本語
    // ヘルパーではなくハンドラーを通す: オプションが解釈され、成果物が読まれ、保留された指摘がレポートに書かれる必要がある。
    // ここでの test-delta の形はコマンドが実際に出力するもの（コマンドごとの entries の横にトップレベルの `shared` がある）である。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const delta = join(dir, 'test-delta.json');
    writeFileSync(
      input,
      JSON.stringify([
        {
          ...base,
          severity: 'Critical',
          failureScenario:
            'packages/cli/src/ui/auth/AuthDialog.test.tsx goes red on this change.',
        },
      ]),
    );
    writeFileSync(
      delta,
      JSON.stringify({
        entries: [
          {
            command: 'npm test --workspace="packages/cli"',
            netNew: [],
            shared: ['src/ui/auth/AuthDialog.test.tsx'],
          },
        ],
        netNew: [],
        shared: ['src/ui/auth/AuthDialog.test.tsx'],
      }),
    );
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out,
      testDelta: delta,
      print: false,
    });
    const report = JSON.parse(readFileSync(out, 'utf8')) as FindingsReport;
    expect(report.findings[0].severity).toBe('Suggestion');
    expect(report.counts.bySeverity['Critical']).toBe(0);
    expect(report.findings[0].failureScenario).toContain('failed there too');
    // The measurement hold must run BEFORE the witness hold, or the held
    // Suggestion (review-source, no witness) would be demoted to low
    // confidence and silently lose the PR surface the hold promises.
    // 日本語
    // 計測による保留は witness による保留より「前」に走らなければならない。そうでないと、保留された Suggestion
    // （source は review で witness なし）が低確信度に格下げされ、保留が約束した PR 上での表示を黙って失ってしまう。
    expect(report.findings[0].confidence).toBe('high');
  });

  it('--to-anchors writes the resolver input beside the artifact, and names it on stderr', () => {
    // The projection Step 7 used to hand-write: it must come out of the SAME
    // findings the artifact carries, holds included.
    // 日本語
    // Step 7 がかつて手書きしていた射影。成果物が持つのと「同じ」指摘（保留も反映済み）から出力されなければならない。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const anchors = join(dir, 'nested/anchors.json');
    writeFileSync(
      input,
      JSON.stringify([
        {
          ...base,
          id: 'f1',
          source: '[probe]',
          anchor: 'charge(amt);',
        },
      ]),
    );
    const stderr = runCapturingStderr({
      input,
      out,
      toAnchors: anchors,
      print: false,
    });
    const requests = JSON.parse(readFileSync(anchors, 'utf8'));
    expect(requests).toEqual([
      { id: 'f1', path: 'src/retry.ts', anchor: 'charge(amt);', line: 42 },
    ]);
    expect(stderr).toContain('1 anchor request(s)');
  });

  it('--to-anchors skips a Critical the witness rule demoted to low confidence', () => {
    // A Critical the witness rule lowered to low confidence is terminal-only
    // and must not reach the resolver input: the projection runs after the
    // holds, on the same findings the artifact carries.
    // 日本語
    // witness ルールで低確信度に下げられた Critical は端末表示のみであり、リゾルバー入力に届いてはならない。
    // 射影は保留の後に、成果物と同じ指摘に対して実行される。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const anchors = join(dir, 'anchors.json');
    writeFileSync(
      input,
      JSON.stringify([
        { ...base, id: 'kept', anchor: 'charge(amt);', source: 'probe' },
        { ...base, id: 'demoted', anchor: 'other(amt);', source: 'review' },
      ]),
    );
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out,
      toAnchors: anchors,
      print: false,
    });
    const requests = JSON.parse(readFileSync(anchors, 'utf8'));
    expect(requests.map((r: { id: string }) => r.id)).toEqual(['kept']);
  });

  it('--to-anchors projects a test-delta-held finding as a postable Suggestion', () => {
    // The hold demotes Critical to Suggestion but leaves confidence high, so
    // the held finding is still postable and must reach the resolver input —
    // the severity hold's projection, untested at the command boundary.
    // `[probe]` keeps the witness rule out of the picture so this tests the
    // severity hold alone.
    // 日本語
    // 保留は Critical を Suggestion に下げるが確信度は high のままなので、保留された指摘はまだ投稿可能であり、
    // リゾルバー入力に届かなければならない。重大度保留の射影は、これまでコマンド境界で未テストだった。
    // `[probe]` を使って witness ルールを関係させず、重大度保留だけを検証する。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const delta = join(dir, 'test-delta.json');
    const anchors = join(dir, 'anchors.json');
    writeFileSync(
      input,
      JSON.stringify([
        {
          ...base,
          id: 'held',
          source: '[probe]',
          anchor: 'charge(amt);',
          failureScenario:
            'packages/cli/src/ui/auth/AuthDialog.test.tsx goes red on this change.',
        },
      ]),
    );
    writeFileSync(
      delta,
      JSON.stringify({
        entries: [
          {
            command: 'npm test --workspace="packages/cli"',
            netNew: [],
            shared: ['src/ui/auth/AuthDialog.test.tsx'],
          },
        ],
      }),
    );
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out,
      testDelta: delta,
      toAnchors: anchors,
      print: false,
    });
    const report = JSON.parse(readFileSync(out, 'utf8')) as FindingsReport;
    expect(report.findings[0].severity).toBe('Suggestion');
    expect(report.findings[0].confidence).toBe('high');
    expect(JSON.parse(readFileSync(anchors, 'utf8'))).toEqual([
      { id: 'held', path: 'src/retry.ts', anchor: 'charge(amt);', line: 42 },
    ]);
  });

  it('--to-anchors leaves the previous pair untouched when the projection throws', () => {
    // The projection can throw (the expanded-id collision guard). It runs
    // BEFORE the artifact write precisely so a failed rerun leaves the
    // previous consistent pair on disk — not v2 findings beside v1 anchors,
    // a pair Step 7 joins by id.
    // 日本語
    // 射影は例外を投げうる（展開 ID の衝突防御）。成果物の書き込みより「前」に実行するのは、再実行が失敗したときに
    // 前回の整合したペアをディスクに残すためである。v1 のアンカーの横に v2 の指摘が並ぶ状態（Step 7 は ID で結合する）を作らない。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const anchors = join(dir, 'anchors.json');
    writeFileSync(
      input,
      JSON.stringify([
        { ...base, id: 'a1', anchor: 'charge(amt);', source: 'probe' },
      ]),
    );
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out,
      toAnchors: anchors,
      print: false,
    });
    const findingsBefore = readFileSync(out, 'utf8');
    const anchorsBefore = readFileSync(anchors, 'utf8');

    // Rerun on the same paths with input the collision guard refuses.
    // 衝突防御が拒否する入力で、同じパスに対して再実行する。
    writeFileSync(
      input,
      JSON.stringify([
        {
          ...base,
          id: 'p1',
          source: 'probe',
          locations: [
            { file: 'a.ts', line: 1, anchor: 'const a = 1;' },
            { file: 'b.ts', line: 2, anchor: 'const b = 2;' },
          ],
        },
        { ...base, id: 'p1-1', source: 'probe', anchor: 'other(amt);' },
      ]),
    );
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input,
        out,
        toAnchors: anchors,
        print: false,
      }),
    ).toThrow(/anchor request id "p1-1" is produced twice/);
    expect(readFileSync(out, 'utf8')).toBe(findingsBefore);
    expect(readFileSync(anchors, 'utf8')).toBe(anchorsBefore);
  });

  it('--to-anchors leaves the previous pair untouched when the anchors write fails', () => {
    // Step 7 joins the pair by id, and carried-forward findings keep their
    // ids across reruns — so a rewritten findings.json beside the previous
    // run's anchors lets stale resolutions attach to the wrong finding
    // bodies instead of failing loudly. The anchors write must go down
    // first: its path is the realistic failure (a parent that cannot be
    // created, a read-only directory), and a failure there must find both
    // files still the previous consistent pair.
    //
    // 日本語
    // Step 7 はペアを ID で結合し、引き継がれた指摘は再実行をまたいで ID を保つ。そのため前回のアンカーの横に書き直された
    // findings.json があると、古い解決結果が誤った指摘本文に付き、大きく失敗せずに通ってしまう。
    // アンカーの書き込みを先に行わなければならない。現実的に失敗するのはそのパス側（作成できない親ディレクトリ、読み取り専用ディレクトリ）であり、
    // そこで失敗した場合は両ファイルとも前回の整合したペアのままでなければならない。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const anchors = join(dir, 'anchors.json');
    writeFileSync(
      input,
      JSON.stringify([
        { ...base, id: 'a1', source: 'probe', anchor: 'charge(amt);' },
      ]),
    );
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out,
      toAnchors: anchors,
      print: false,
    });
    const findingsBefore = readFileSync(out, 'utf8');
    const anchorsBefore = readFileSync(anchors, 'utf8');

    // Rerun with changed findings and an anchors path whose parent cannot
    // be created: `anchors.json` already exists as a regular file, so a
    // directory component through it throws ENOTDIR.
    // 日本語
    // 指摘を変え、親ディレクトリを作成できないアンカーパスで再実行する。`anchors.json` はすでに通常ファイルとして存在するので、
    // それを経由するディレクトリ要素は ENOTDIR を投げる。
    writeFileSync(
      input,
      JSON.stringify([
        { ...base, id: 'a2', source: 'probe', anchor: 'other(amt);' },
      ]),
    );
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input,
        out,
        toAnchors: join(anchors, 'nested/anchors.json'),
        print: false,
      }),
    ).toThrow();
    expect(readFileSync(out, 'utf8')).toBe(findingsBefore);
    expect(readFileSync(anchors, 'utf8')).toBe(anchorsBefore);
  });

  it("--to-anchors overwrites a previous run's anchors file on rerun", () => {
    // The rerun is a designed case — the previous attempt's anchors.json is
    // still on disk, and the write order exists to keep the pair consistent.
    // Every other existing-anchor case in this suite expects a refusal; this
    // one pins the success path, so a guard that refused ANY pre-existing
    // anchor file turns red here instead of throwing at Step 6/7 of every
    // pipeline rerun.
    //
    // 日本語
    // 再実行は想定されたケースである。前回の anchors.json はまだディスクにあり、書き込み順序はペアの整合性を保つためにある。
    // このスイートで既存アンカーを扱う他のケースはすべて拒否を期待するが、ここは成功経路を固定する。
    // 既存のアンカーファイルを「何でも」拒否する防御を入れると、パイプラインを再実行するたびに Step 6/7 で例外になる代わりに、ここで赤くなる。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const anchors = join(dir, 'anchors.json');
    writeFileSync(anchors, '[]\n'); // a previous run's artifact （前回の実行が残した成果物）
    writeFileSync(
      input,
      JSON.stringify([
        { ...base, id: 'r2', source: 'probe', anchor: 'charge(amt);' },
      ]),
    );
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out,
      toAnchors: anchors,
      print: false,
    });
    expect(JSON.parse(readFileSync(anchors, 'utf8'))).toEqual([
      { id: 'r2', path: 'src/retry.ts', anchor: 'charge(amt);', line: 42 },
    ]);
  });

  it('--to-anchors names the postable locations it cannot project', () => {
    // The projection skips anchorless locations, and nothing downstream
    // cross-checks the artifact against the resolver input — so the skip
    // must be named: a Critical that silently drops out of the posted
    // review is the failure this line exists to prevent.
    // 日本語
    // 射影はアンカーのない場所を飛ばし、下流には成果物とリゾルバー入力を突き合わせるものがない。
    // そのため飛ばしたことを明示しなければならない。投稿されるレビューから Critical が黙って抜け落ちることこそ、この出力が防ぐ失敗である。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const anchors = join(dir, 'anchors.json');
    writeFileSync(
      input,
      JSON.stringify([
        { ...base, id: 'anchored-c', source: 'probe', anchor: 'charge(amt);' },
        { ...base, id: 'anchorless-c', source: 'probe' },
        {
          ...base,
          id: 'agg',
          source: 'probe',
          locations: [
            { file: 'a.ts', line: 1, anchor: 'const a = 1;' },
            { file: 'b.ts', line: 2 },
          ],
        },
      ]),
    );
    const stderr = runCapturingStderr({
      input,
      out,
      toAnchors: anchors,
      print: false,
    });
    // A finding that projects nothing is disposed of as a finding — the
    // ordinary unanchorable one: a Critical moves to the body, a Suggestion
    // is discarded.
    // 日本語
    // 何も射影しない指摘は「指摘として」処理する（通常のアンカー付け不能な指摘と同じ）。Critical は本文へ移し、Suggestion は破棄する。
    expect(stderr).toContain(
      'anchorless-c carries 1 location(s) without an anchor — ' +
        'absent from the resolver input; dispose as unanchorable',
    );
    // A mixed aggregate still projects its anchored locations, so the
    // finding-level disposition must not fire for it: "dispose as
    // unanchorable" there would move the Critical into the body (or count
    // the Suggestion into S) while its anchored location also posts — the
    // same finding counted twice into C or S.
    // 日本語
    // アンカー付きの場所とない場所が混在する集約指摘は、アンカー付きの場所を引き続き射影するので、指摘単位の処理を発動させてはならない。
    // そこで「アンカー付け不能として処理」すると、アンカー付きの場所も投稿される一方で Critical が本文に移る（または Suggestion が S に数えられる）。
    // 同じ指摘が C や S に 2 回数えられてしまう。
    expect(stderr).toContain(
      'agg carries 1 location(s) without an anchor — absent from the ' +
        'resolver input; the finding still projects 1 anchored location(s), ' +
        'and the anchorless ones add no comment and no body copy',
    );
    expect(stderr).not.toContain('anchored-c carries');
  });

  it.each([
    ['a path that does not exist', undefined],
    ['a file that is not valid JSON', '{ "shared": ['],
  ])('still writes the findings when --test-delta is %s', (_name, contents) => {
    // Through the command, because that is where the guarantee lives: the
    // helper tolerates a wrong SHAPE, but the read itself throws on these
    // two, and a cross-check that cannot read its input must not take the
    // findings down with it.
    // 日本語
    // 保証があるのはコマンド側なので、コマンドを通して検証する。ヘルパーは形（shape）の誤りは許容するが、
    // この 2 つ（存在しないパス・不正な JSON）では読み取り自体が例外を投げる。入力を読めない突き合わせ処理が、
    // 指摘の出力まで巻き添えにしてはならない。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const delta = join(dir, 'missing/test-delta.json');
    if (contents !== undefined) {
      writeFileSync(join(dir, 'bad.json'), contents);
    }
    writeFileSync(input, JSON.stringify([{ ...base, severity: 'Critical' }]));
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input,
        out,
        testDelta: contents === undefined ? delta : join(dir, 'bad.json'),
        print: false,
      }),
    ).not.toThrow();
    const report = JSON.parse(readFileSync(out, 'utf8')) as FindingsReport;
    expect(report.counts.total).toBe(1);
    // Unheld: an absent measurement contradicts nothing.
    // 保留なし: 計測がないことは何も否定しない。
    expect(report.findings[0].severity).toBe('Critical');
  });

  it('says nothing when the measurement file simply is not there', () => {
    // test-delta only runs when a test command failed AND a base tree built,
    // so on the ordinary review the artifact does not exist. The SKILL passes
    // the flag unconditionally, and a loud line here would report the normal
    // path as a failure on every green run.
    // 日本語
    // test-delta はテストコマンドが失敗し「かつ」ベースツリーがビルドできたときにしか実行されないので、通常のレビューでは
    // この成果物は存在しない。SKILL はフラグを無条件に渡すので、ここで警告を出すと、問題のない実行のたびに通常の経路を失敗として報告してしまう。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([{ ...base, severity: 'Critical' }]));
    const stderr = runCapturingStderr({
      input,
      out: join(dir, 'findings.json'),
      testDelta: join(dir, 'never-written.json'),
      print: false,
    });
    expect(stderr).not.toContain('no holds applied');
    expect(stderr).not.toContain('ENOENT');
  });

  it('still speaks up for a measurement that exists and will not parse', () => {
    // 【補足】ファイルが「存在するのに」解析できない場合は異常なので、'no holds applied'（保留を適用しなかった）と警告することを確認する。
    const input = join(dir, 'in.json');
    const delta = join(dir, 'broken.json');
    writeFileSync(input, JSON.stringify([{ ...base, severity: 'Critical' }]));
    writeFileSync(delta, '{ "shared": [');
    const stderr = runCapturingStderr({
      input,
      out: join(dir, 'findings.json'),
      testDelta: delta,
      print: false,
    });
    expect(stderr).toContain('no holds applied');
  });

  it('counts the holds and reaches the same severity with and without outcomes', () => {
    // 【補足】同じ入力・同じ計測なら、outcomes（修正結果）を渡すかどうかに関係なく同じ重大度・同じ保留結果になることを確認する。
    const input = join(dir, 'in.json');
    const delta = join(dir, 'test-delta.json');
    writeFileSync(
      input,
      JSON.stringify([
        {
          ...base,
          id: 'R1-1',
          severity: 'Critical',
          failureScenario:
            'packages/cli/src/ui/auth/AuthDialog.test.tsx goes red on this change.',
        },
      ]),
    );
    writeFileSync(
      delta,
      JSON.stringify({
        entries: [
          {
            command: 'npm test --workspace="packages/cli"',
            netNew: [],
            shared: ['src/ui/auth/AuthDialog.test.tsx'],
          },
        ],
      }),
    );
    const outcomes = join(dir, 'outcomes.json');
    writeFileSync(outcomes, JSON.stringify([{ id: 'R1-1', outcome: 'fixed' }]));

    const first = join(dir, 'a.json');
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out: first,
      testDelta: delta,
      print: false,
    });
    const second = join(dir, 'b.json');
    (findingsCommand.handler as (a: unknown) => void)({
      input,
      out: second,
      outcomes,
      testDelta: delta,
      print: false,
    });
    const a = JSON.parse(readFileSync(first, 'utf8')) as FindingsReport;
    const b = JSON.parse(readFileSync(second, 'utf8')) as FindingsReport;
    expect(a.counts.held).toBe(1);
    expect(b.counts.held).toBe(1);
    // The whole point: one input, one measurement, one answer.
    // 要点: 1 つの入力、1 つの計測に対して答えは 1 つ。
    expect(b.findings[0].severity).toBe(a.findings[0].severity);
    expect(b.findings[0].heldByMeasurement).toEqual(
      a.findings[0].heldByMeasurement,
    );
  });

  it('leaves severities alone when --test-delta is not passed', () => {
    const report = run([{ ...base, severity: 'Critical' }]);
    expect(report.findings[0].severity).toBe('Critical');
    expect(report.counts.bySeverity['Critical']).toBe(1);
  });

  it('writes the artifact, creating intermediate directories', () => {
    const report = run([base]);
    expect(report.counts.total).toBe(1);
    expect(report.findings[0].id).toBe('f1');
    expect(report.outcomesRecorded).toBe(false);
  });

  it('merges a complete ledger and records the outcome counts', () => {
    const report = run(
      [base, { ...base, id: 'f2', severity: 'Suggestion' }],
      [
        { id: 'f1', outcome: 'fixed' },
        { id: 'f2', outcome: 'skipped', note: 'outside the reviewed diff' },
      ],
    );
    expect(report.outcomesRecorded).toBe(true);
    expect(report.counts.byOutcome).toEqual({
      fixed: 1,
      skipped: 1,
      no_change_needed: 0,
    });
    expect(report.findings[1].outcomeNote).toBe('outside the reviewed diff');
  });

  it('throws rather than writing an artifact for an incomplete ledger', () => {
    expect(() =>
      run([base, { ...base, id: 'f2' }], [{ id: 'f1', outcome: 'fixed' }]),
    ).toThrow(/No outcome recorded for 1 finding\(s\)/);
  });

  it('names the file when the input is unreadable', () => {
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input: join(dir, 'absent.json'),
        out: join(dir, 'out.json'),
        outcomes: undefined,
        print: false,
      }),
    ).toThrow(/Could not read the findings file/);
  });

  it('names the file when the input is not JSON', () => {
    const input = join(dir, 'in.json');
    writeFileSync(input, 'not json at all');
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input,
        out: join(dir, 'out.json'),
        outcomes: undefined,
        print: false,
      }),
    ).toThrow(/is not valid JSON/);
  });

  it('refuses a --to-anchors that is the same file as another path argument', () => {
    // The pair Step 7 joins by id must stay distinct files: a resolver input
    // that resolves onto any of them destroys its counterpart while stderr
    // reports every write as successful. All four siblings are checked, each
    // spelled three ways: identical strings, and the same file named two
    // different ways on each side in turn — the shape only resolve()
    // normalisation catches, so a raw string compare must fail here.
    //
    // 日本語
    // Step 7 が ID で結合するペアは別々のファイルでなければならない。リゾルバー入力がどれかと同じファイルに解決されると、
    // stderr はすべての書き込み成功を報告する一方で相手側のファイルを壊してしまう。兄弟の 4 引数すべてを、それぞれ 3 通りの書き方で確認する。
    // 同一の文字列、および同じファイルを左右それぞれで別の書き方にしたもの。後者は resolve() による正規化でしか捕まらないので、
    // 生の文字列比較ではここで失敗しなければならない。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([base]));
    const sameFile = join(dir, 'shared.json');
    const spelled = join(dir, 'sub') + '/../shared.json';
    for (const flag of ['input', 'out', 'outcomes', 'testDelta']) {
      for (const [flagPath, anchorPath] of [
        [sameFile, sameFile],
        [spelled, sameFile],
        [sameFile, spelled],
      ]) {
        const argv: Record<string, unknown> = {
          input,
          out: join(dir, 'findings.json'),
          outcomes: undefined,
          testDelta: undefined,
          print: false,
          toAnchors: undefined,
        };
        argv[flag] = flagPath;
        argv['toAnchors'] = anchorPath;
        expect(() =>
          (findingsCommand.handler as (a: unknown) => void)(argv),
        ).toThrow(/--to-anchors points at the same file/);
      }
    }
  });

  it('refuses a --to-anchors that is a symlink', () => {
    // resolve() is lexical — it never consults the filesystem — so a link
    // aliasing a sibling argument (say --out) passes any string compare, and
    // the handler would write the anchor requests through the alias and then
    // truncate the same file with the artifact, both writes reporting
    // success. Identity is the check, and it starts by refusing links: a
    // dangling one realpath cannot even see.
    //
    // 日本語
    // resolve() は字句的（ファイルシステムを参照しない）なので、兄弟引数（例えば --out）の別名となるリンクは文字列比較をすべてすり抜ける。
    // するとハンドラーはその別名を通してアンカー要求を書き、続けて成果物で同じファイルを切り詰め、どちらの書き込みも成功を報告する。
    // 確認すべきは同一性であり、まずリンク自体を拒否する。リンク先のない（dangling）リンクは realpath では見ることすらできない。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([base]));
    const makeArgv = (toAnchors: string) => ({
      input,
      out: join(dir, 'findings.json'),
      outcomes: undefined,
      testDelta: undefined,
      print: false,
      toAnchors,
    });

    const alias = join(dir, 'anchors.json');
    symlinkSync(join(dir, 'findings.json'), alias);
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(makeArgv(alias)),
    ).toThrow(/--to-anchors must not be a symlink/);

    const dangling = join(dir, 'dangling.json');
    symlinkSync(join(dir, 'nowhere.json'), dangling);
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(makeArgv(dangling)),
    ).toThrow(/--to-anchors must not be a symlink/);
  });

  it('refuses a --to-anchors hardlinked to a sibling file', (ctx) => {
    // realpathSync never resolves hard links: two names of one inode compare
    // as different path strings, so a string-identity guard admits them and
    // both writes hit the same file — the exact destruction the guard exists
    // to refuse. Filesystem identity (dev/ino) is the check that sees it.
    // 日本語
    // realpathSync はハードリンクを解決しない。1 つの inode を指す 2 つの名前は別々のパス文字列として比較されるので、
    // 文字列の同一性による防御は通してしまい、両方の書き込みが同じファイルに当たる。これこそ防御が拒否すべき破壊である。
    // それを見抜けるのはファイルシステム上の同一性（dev/ino）による確認である。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([base]));
    const out = join(dir, 'findings.json');
    writeFileSync(out, JSON.stringify([base])); // a previous run's artifact （前回の実行が残した成果物）
    const anchors = join(dir, 'anchors.json');
    linkSync(out, anchors);
    // The guard needs the volume to expose a file id at all. `isSameFile`
    // stats with `{ bigint: true }` (the #11848 conversion), so a 64-bit
    // NTFS id above 2^53 arrives exact and the alias is refused there too;
    // only an ino-0 volume (FAT/exFAT/SMB) still degrades to canonical
    // spellings, which cannot see a hard link — that skip is by design.
    //
    // 日本語
    // 防御には、ボリュームがそもそもファイル ID を公開している必要がある。`isSameFile` は `{ bigint: true }` で stat する
    // （#11848 の変換）ので、2^53 を超える 64 ビットの NTFS ID も正確に届き、そこでも別名は拒否される。
    // 劣化して正規化したパス表記での比較（ハードリンクは見えない）に落ちるのは ino が 0 のボリューム（FAT/exFAT/SMB）だけで、
    // そのスキップは設計どおりである。
    // 【補足】ctx.skip() は vitest のテストコンテキストから実行時にテストをスキップする API。
    const inode = statSync(out).ino;
    if (inode <= 0) {
      ctx.skip();
      return;
    }
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input,
        out,
        outcomes: undefined,
        testDelta: undefined,
        print: false,
        toAnchors: anchors,
      }),
    ).toThrow(/--to-anchors points at the same file/);
    // The refusal must precede every write: the previous run's file is intact.
    // 拒否はすべての書き込みより前に起きなければならない。前回の実行のファイルは無傷である。
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual([base]);
  });

  it('refuses a dangling-symlink sibling that can alias the anchor target', () => {
    // realpathSync fails on a dangling link, and the catch used to label
    // every such failure "absent" — so a --out dangling onto the
    // not-yet-created --to-anchors target passed the guard, the handler
    // created the target with the resolver input, and the artifact write
    // followed the link and truncated that same file.
    // 日本語
    // realpathSync はリンク先のないリンクで失敗し、以前の catch はそうした失敗をすべて「存在しない」と分類していた。
    // そのため、まだ作られていない --to-anchors の出力先を指すリンク先なしの --out が防御を通過し、ハンドラーがリゾルバー入力で出力先を作成し、
    // その後の成果物の書き込みがリンクをたどって同じファイルを切り詰めていた。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([base]));
    const anchors = join(dir, 'anchors.json'); // the run would create it （実行すると作成されるはずのファイル）
    const out = join(dir, 'findings.json');
    symlinkSync(anchors, out);
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input,
        out,
        outcomes: undefined,
        testDelta: undefined,
        print: false,
        toAnchors: anchors,
      }),
    ).toThrow(/must not be a dangling symlink/);
    expect(existsSync(anchors)).toBe(false);
  });

  it('refuses a collision spelled through a symlinked directory', () => {
    // With neither file on disk yet, no realpath reaches either side — the
    // aliasing lives in a DIRECTORY component. Canonicalising the deepest
    // existing ancestor sees it; lexical resolve() does not. The shared.json
    // pair pins the same shape with the file already there, across the
    // rewrite from string identity to dev/ino.
    // 日本語
    // どちらのファイルもまだディスクにないので、realpath はどちらにも届かない。別名は「ディレクトリ」要素にある。
    // 存在する最も深い祖先を正規化すればそれが見えるが、字句的な resolve() では見えない。shared.json の組は、
    // 文字列の同一性から dev/ino への書き換えをまたいで、ファイルがすでにある状態で同じ形を固定する。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([base]));
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    const makeArgv = (out: string, toAnchors: string) => ({
      input,
      out,
      outcomes: undefined,
      testDelta: undefined,
      print: false,
      toAnchors,
    });
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(
        makeArgv(
          join(dir, 'link/findings.json'),
          join(dir, 'real/findings.json'),
        ),
      ),
    ).toThrow(/--to-anchors points at the same file/);
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(
        makeArgv(
          join(dir, 'real/findings.json'),
          join(dir, 'link/findings.json'),
        ),
      ),
    ).toThrow(/--to-anchors points at the same file/);
    // The refusal precedes every write — the anchor target was never created.
    // 拒否はすべての書き込みより前に起きる。アンカーの出力先は一度も作成されていない。
    expect(existsSync(join(dir, 'real/findings.json'))).toBe(false);

    writeFileSync(join(dir, 'real/shared.json'), JSON.stringify([base]));
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(
        makeArgv(join(dir, 'link/shared.json'), join(dir, 'real/shared.json')),
      ),
    ).toThrow(/--to-anchors points at the same file/);
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(
        makeArgv(join(dir, 'real/shared.json'), join(dir, 'link/shared.json')),
      ),
    ).toThrow(/--to-anchors points at the same file/);
  });

  it('refuses a --to-anchors nested inside a sibling path, or containing one', () => {
    // Identity does not cover containment: o.json and o.json/anchors.json
    // are distinct files, but the write sequence creates whichever path is
    // the directory prefix as a directory, the paired write dies at EISDIR,
    // and the stray directory survives every rerun. Both nesting directions
    // must be refused up front.
    // 日本語
    // 同一性は包含関係をカバーしない。o.json と o.json/anchors.json は別のファイルだが、書き込みの手順では
    // ディレクトリの接頭辞になる方のパスがディレクトリとして作られ、対になる書き込みは EISDIR で失敗し、
    // 残ったディレクトリは以後のどの再実行でも残り続ける。入れ子はどちら向きも事前に拒否しなければならない。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([base]));
    const out = join(dir, 'o.json'); // absent on purpose （意図的に存在させない）
    const anchors = join(dir, 'o.json/anchors.json');
    const makeArgv = (outArg: string, toAnchors: string) => ({
      input,
      out: outArg,
      outcomes: undefined,
      testDelta: undefined,
      print: false,
      toAnchors,
    });
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(makeArgv(out, anchors)),
    ).toThrow(/--to-anchors must not nest inside/);
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)(makeArgv(anchors, out)),
    ).toThrow(/--to-anchors must not nest inside/);
    // The refusal precedes every write: the prefix was never created.
    // 拒否はすべての書き込みより前に起きる。接頭辞のパスは一度も作成されていない。
    expect(existsSync(out)).toBe(false);
  });

  it('refuses a --to-anchors that is an existing directory', () => {
    // A directory is not a symlink, so the link refusal does not see it, and
    // the anchor write would die at a raw EISDIR — the up-front descriptive
    // refusal is exactly what the guard exists for.
    // 日本語
    // ディレクトリはシンボリックリンクではないのでリンク拒否では見えず、アンカーの書き込みは生の EISDIR で失敗してしまう。
    // 事前に分かりやすく拒否することこそ、この防御の存在理由である。
    const input = join(dir, 'in.json');
    writeFileSync(input, JSON.stringify([base]));
    const anchors = join(dir, 'anchors-dir');
    mkdirSync(anchors);
    expect(() =>
      (findingsCommand.handler as (a: unknown) => void)({
        input,
        out: join(dir, 'findings.json'),
        outcomes: undefined,
        testDelta: undefined,
        print: false,
        toAnchors: anchors,
      }),
    ).toThrow(/--to-anchors must not be a directory/);
  });

  it('parses --to-anchors into the field the handler actually reads', () => {
    // Every boundary test above builds its args by hand with the camelCase
    // key — the same shape that let a flag-name bug into `test-plan`: yargs
    // camel-cases the flag, a field named for the flag reads `undefined` on
    // every real invocation, and the suite stays green because nothing went
    // through yargs. This one does: the parsed object goes straight into the
    // handler, and the anchors file is written only if `toAnchors` actually
    // arrived from the flag.
    //
    // 日本語
    // 上のコマンド境界テストはすべて、camelCase のキーで引数を手作りしている。これは `test-plan` にフラグ名のバグが入り込んだのと同じ形である。
    // yargs はフラグ名を camelCase に変換するので、フラグ名どおりの名前のフィールドは実際の起動では常に `undefined` を読み、
    // しかも yargs を経由していないのでテストは緑のままになる。このテストは yargs を通す。解析結果をそのままハンドラーに渡し、
    // `toAnchors` が実際にフラグから届いた場合にだけアンカーファイルが書かれる。
    const input = join(dir, 'in.json');
    const out = join(dir, 'findings.json');
    const anchors = join(dir, 'anchors.json');
    writeFileSync(
      input,
      // `probe` is witness-exempt: a default `review` Critical without a
      // witness is held to low confidence by the handler and never projects.
      // 日本語: `probe` は witness ルールの対象外。既定の `review` の Critical は witness がないとハンドラーで低確信度に保留され、射影されない。
      JSON.stringify([{ ...base, source: 'probe', anchor: 'charge(amt);' }]),
    );
    // .strict() matters: a lenient parser camel-cases unknown flags and
    // passes them through, so dropping the --to-anchors registration from
    // the builder would keep this test green while the real command (whose
    // root parser IS strict) rejects the flag.
    //
    // 日本語
    // .strict() が重要である。寛容なパーサーは未知のフラグも camelCase 化して素通しするので、builder から --to-anchors の登録を削除しても
    // このテストは緑のままになる一方、本物のコマンド（ルートのパーサーが strict）はそのフラグを拒否してしまう。
    // 【補足】`as unknown as Record<...>` は 2 段階の型アサーション。直接変換できない型同士を一度 unknown 経由で変換する TypeScript の慣用句。
    const parsed = (findingsCommand.builder as (y: Argv) => Argv)(
      yargs([]).strict(),
    ).parseSync([
      '--input',
      input,
      '--out',
      out,
      '--to-anchors',
      anchors,
    ]) as unknown as Record<string, unknown>;
    expect(parsed['toAnchors']).toBe(anchors);
    (findingsCommand.handler as (a: unknown) => void)({
      ...parsed,
      print: false,
    });
    const requests = JSON.parse(readFileSync(anchors, 'utf8'));
    expect(requests).toEqual([
      { id: 'f1', path: 'src/retry.ts', anchor: 'charge(amt);', line: 42 },
    ]);
  });
});

describe('holdUnwitnessedFindings — the witness rule has a machine half', () => {
  // 【補足】holdUnwitnessedFindings の単体テスト。witness（実行による証拠）のない review 由来の指摘を低確信度に下げる規則を検証する。
  // `as const` はリテラル型（'Critical' など）に固定する指定で、これがないと string に広がり Finding 型に代入できない。
  const critical = {
    id: 'w1',
    severity: 'Critical' as const,
    confidence: 'high' as const,
    source: 'review' as const,
    summary: 'double-executes the shell command',
    shortSummary: 'double execute',
    failureScenario: 'run !git push → sendShellCommand fires twice',
    locations: [{ file: 'src/pay.ts', line: 42 }],
  };

  it('files an unwitnessed high-confidence review Critical at low confidence, and says why', () => {
    // The demotion the SKILL promises as mechanical: without this, the sort
    // exists only as Step 4 prose, and an omitted `confidence` even defaults
    // to `high` — the fail-open direction (dogfood review of the witness PR).
    // 日本語
    // SKILL が機械的に行うと約束している格下げ。これがないと、振り分けは Step 4 の文章にしか存在せず、
    // しかも `confidence` を省略すると既定値は `high` になる（安全でない側へ倒れる）。witness の PR を自身でレビューした際に判明した。
    const { findings, unwitnessed } = holdUnwitnessedFindings([critical]);
    expect(findings[0].confidence).toBe('low');
    expect(findings[0].severity).toBe('Critical');
    expect(findings[0].failureScenario).toContain('witness rule');
    expect(findings[0].failureScenario).toContain('this confirmed Critical');
    // The original evidence survives — the rule is appended, not substituted.
    // 元の証拠は残る。規則の文は置き換えではなく追記される。
    expect(findings[0].failureScenario).toContain('fires twice');
    expect(unwitnessed).toEqual(['w1']);
  });

  it('the deferrable axes (#10291) do NOT exempt an unwitnessed Critical — witness first, deferral second', () => {
    // A Critical tagged fails-closed on new-surface is the ONE combination
    // the critical floor may defer (compose-review's floorDefersCritical).
    // Deferral is a posting decision about a CONFIRMED blocker; it is not a
    // second door past the witness rule the way `heldByMeasurement` is (that
    // one carries a measurement as its witness). Without this pin, an
    // unverified Critical could ride its axes straight into the deferral
    // channel — moved out of the posting set as if it were settled, while no
    // run ever confirmed it. So: no witness → low confidence (terminal-only,
    // never drafted, never deferrable), axes or not.
    //
    // 日本語
    // new-surface で fails-closed とタグ付けされた Critical は、Critical の下限が先送りしてよい唯一の組み合わせである
    // （compose-review の floorDefersCritical）。先送りは「確認済み」のブロッカーをどう投稿するかの判断であり、
    // `heldByMeasurement`（計測自体を witness として持つ）のように witness ルールをすり抜ける第 2 の扉ではない。
    // これを固定しないと、検証されていない Critical が軸を頼りに先送りの経路に直行し、一度も実行で確認されていないのに
    // 確定したかのように投稿対象から外されてしまう。したがって、軸の有無にかかわらず witness なし → 低確信度
    // （端末表示のみ、下書きされず、先送りもされない）。
    const deferrable = {
      ...critical,
      direction: 'fails-closed' as const,
      baseline: 'new-surface' as const,
    };
    const held = holdUnwitnessedFindings([deferrable]);
    expect(held.findings[0].confidence).toBe('low');
    expect(held.unwitnessed).toEqual(['w1']);
    // The axes are preserved on the demoted finding — they are facts about
    // the finding, not a licence — so a later witness can restore it whole.
    // 日本語
    // 格下げされた指摘でも軸は保持される。軸は指摘についての事実であって許可証ではないので、後で witness が付けば元どおりに戻せる。
    expect(held.findings[0].direction).toBe('fails-closed');
    expect(held.findings[0].baseline).toBe('new-surface');

    // With a witness the same finding stays high-confidence AND keeps its
    // axes, which is what lets compose-review defer it: the axes reach the
    // deferral channel only on a finding that passed the witness rule.
    // 日本語
    // witness があれば同じ指摘は high のままで軸も保つ。これが compose-review による先送りを可能にする。
    // 軸が先送り経路に届くのは、witness ルールを通過した指摘だけである。
    const witnessed = holdUnwitnessedFindings([
      { ...deferrable, witness: 'probe: the sparse clone wedged at step 3' },
    ]);
    expect(witnessed.unwitnessed).toEqual([]);
    expect(witnessed.findings[0]).toMatchObject({
      confidence: 'high',
      direction: 'fails-closed',
      baseline: 'new-surface',
    });
  });

  it('leaves a witnessed Critical alone — either form of the field counts', () => {
    // 【補足】witness は「観測した出力」と「not run — <理由>」のどちらの形でも有効であることを確認する。
    for (const witness of [
      'BASE: 2 calls / PR: 1 call — probe flipped',
      'not run — needs a live OAuth endpoint this harness lacks',
    ]) {
      const { findings, unwitnessed } = holdUnwitnessedFindings([
        { ...critical, witness },
      ]);
      expect(findings[0].confidence).toBe('high');
      expect(unwitnessed).toEqual([]);
    }
  });

  it('exempts deterministic sources — their witness is constitutive', () => {
    // A [build]/[test]/[probe] finding IS a run's output; demanding a second
    // witness would demote findings the pipeline treats as pre-confirmed.
    // 日本語
    // [build]/[test]/[probe] の指摘は実行の出力そのものである。2 つ目の witness を要求すると、パイプラインが確認済みとして扱う指摘まで格下げしてしまう。
    for (const source of ['build', 'test', 'probe', 'lint'] as const) {
      const { unwitnessed } = holdUnwitnessedFindings([
        { ...critical, source },
      ]);
      expect(unwitnessed).toEqual([]);
    }
  });

  it('is idempotent — a demoted finding re-fed is not touched again', () => {
    // 【補足】冪等性（同じ処理を何度適用しても結果が変わらない）。保存済み成果物を --input で再投入するケースに対応する。
    const once = holdUnwitnessedFindings([critical]).findings[0];
    const twice = holdUnwitnessedFindings([once]).findings[0];
    expect(twice).toEqual(once);
  });

  it('exempts a measurement-held finding — the two holds must not compose into a silent drop', () => {
    // test-delta's hold demotes Critical→Suggestion on the promise the
    // finding STAYS in front of a human as a posted Suggestion whose note
    // says how to re-raise it. Judging that Suggestion here would drop it to
    // terminal-only — and it is not the unexecuted claim this rule stops:
    // the measurement that moved it IS a run's output, riding the finding.
    // 日本語
    // test-delta の保留は、指摘が「再び引き上げる方法を注記した投稿済み Suggestion として人の目の前に残る」という約束で
    // Critical→Suggestion に格下げする。ここでその Suggestion を判定すると端末表示のみに落ちてしまう。
    // しかもそれはこの規則が止める「実行されていない主張」ではない。それを動かした計測こそが、指摘に乗った実行の出力である。
    const named = {
      ...critical,
      failureScenario: 'breaks packages/x/foo.test.ts on main',
    };
    const held = holdCriticalsFailingOnBase([named], ['packages/x/foo.test.ts'])
      .findings[0];
    expect(held.severity).toBe('Suggestion');
    expect(held.heldByMeasurement).toEqual({ file: 'packages/x/foo.test.ts' });
    const { findings, unwitnessed } = holdUnwitnessedFindings([held]);
    expect(unwitnessed).toEqual([]);
    expect(findings[0].confidence).toBe('high');
  });

  it('does NOT exempt a Critical re-raised through the measurement note’s own door', () => {
    // The note tells the reader to "file it at Critical again"; a finding
    // that does so still carries `heldByMeasurement`, and it must face the
    // witness rule like any unexecuted Critical — the exemption is scoped to
    // Suggestion precisely so this door does not become a witness bypass.
    // 日本語
    // 注記は読み手に「再び Critical として提出せよ」と伝える。そうした指摘はまだ `heldByMeasurement` を持つが、
    // 他の実行されていない Critical と同様に witness ルールに向き合わなければならない。除外を Suggestion に限定しているのは、
    // まさにこの扉が witness の迂回路にならないようにするためである。
    const reraised = {
      ...critical,
      severity: 'Critical' as const,
      heldByMeasurement: { file: 'packages/x/foo.test.ts' },
    };
    const { findings, unwitnessed } = holdUnwitnessedFindings([reraised]);
    expect(unwitnessed).toEqual(['w1']);
    expect(findings[0].confidence).toBe('low');
  });

  it('judges Suggestions on the same terms — they post to the PR too', () => {
    // The rule originally targeted Criticals only; an unexecuted claim rides
    // onto the author's screen through the Suggestion door on exactly the
    // same terms, so both postable severities are judged. `Nice to have` is
    // terminal-only by construction and stays exempt.
    // 日本語
    // 規則は当初 Critical だけを対象にしていた。しかし実行されていない主張は、Suggestion の扉を通ってもまったく同じ条件で作者の画面に乗るので、
    // 投稿されうる両方の重大度を判定する。`Nice to have` はもともと端末表示のみなので対象外のままである。
    const { findings, unwitnessed } = holdUnwitnessedFindings([
      { ...critical, severity: 'Suggestion' },
    ]);
    expect(findings[0].confidence).toBe('low');
    expect(findings[0].failureScenario).toContain('witness rule');
    // The sentence names the severity it demoted — a hardcoded 'Critical'
    // here would mislabel every demoted Suggestion in the one sentence a
    // human reads to understand the demotion.
    // 日本語
    // 追記文は格下げした重大度を名指しする。ここで 'Critical' を固定で書くと、人が格下げを理解するために読む唯一の文で、
    // 格下げされた Suggestion すべてに誤ったラベルを付けてしまう。
    expect(findings[0].failureScenario).toContain('this confirmed Suggestion');
    expect(unwitnessed).toEqual(['w1']);
    expect(
      holdUnwitnessedFindings([{ ...critical, severity: 'Nice to have' }])
        .unwitnessed,
    ).toEqual([]);
  });

  it('treats a reason-less `not run` line as no witness at all', () => {
    // The escape hatch is the REASON, not the phrase: `not run —` with
    // nothing after the dash names nothing a human can weigh, so it counts
    // as absent. Emptiness is "no letter or digit", not a dash-glyph list —
    // the first draft enumerated three dashes and U+2015/U+2212/U+FF0D
    // slipped through as "reasons".
    //
    // 日本語
    // 逃げ道は語句ではなく「理由」である。ダッシュの後に何もない `not run —` は、人が判断材料にできるものを何も示さないので、
    // ないものとして数える。「空」の判定は「文字も数字もない」であり、ダッシュの字形の列挙ではない。
    // 最初の草案は 3 種類のダッシュを列挙していたので、U+2015/U+2212/U+FF0D が「理由」としてすり抜けた。
    // 【補足】'―' などは Unicode エスケープで、それぞれ水平線・マイナス記号・全角ハイフンマイナスを表す。
    for (const witness of [
      'not run',
      'not run —',
      'witness: not run - ',
      'not run \u2015',
      'not run \u2212',
      'not run \uFF0D',
      'not run —— …',
      // The phrase's own word-continuations carry no reason either.
      // 語句自体の語の続き（runnable / running）も理由を持たない。
      'not runnable',
      'not running —',
    ]) {
      const { unwitnessed } = holdUnwitnessedFindings([
        { ...critical, witness },
      ]);
      expect(unwitnessed).toEqual(['w1']);
    }
    // A real reason in ANY script stands — JavaScript's \w is ASCII-only,
    // so the emptiness test must not read a CJK reason as empty.
    // 日本語
    // 「どの」文字体系でも本物の理由は有効である。JavaScript の \w は ASCII 専用なので、空判定が CJK（中国語・日本語・韓国語）の理由を空と読んではならない。
    for (const witness of [
      'not run — timing window no probe can pin',
      'not run — 需要生产环境才能触发',
      'not runnable — needs a prod-only token',
    ]) {
      const { unwitnessed } = holdUnwitnessedFindings([
        { ...critical, witness },
      ]);
      expect(unwitnessed).toEqual([]);
    }
  });
});

describe('holdCriticalsFailingOnBase', () => {
  // 【補足】holdCriticalsFailingOnBase の単体テスト。マージベースでも失敗していたテストを「この PR が壊した」と主張する Critical を
  // Suggestion に格下げする仕組みと、その照合（パス境界の判定）の厳密さを検証する。
  // The shape test-delta writes: workspace-relative paths, while a finding
  // names the repo-relative one.
  // Repo-relative, which is what `sharedFailingFilesOf` hands the helper: it
  // qualifies each entry's paths from that entry's `--workspace=`.
  //
  // 日本語
  // test-delta が書く形はワークスペース相対のパスだが、指摘はリポジトリ相対のパスを名指しする。
  // ここではリポジトリ相対で用意する。これは `sharedFailingFilesOf` がヘルパーに渡す形であり、
  // 各エントリのパスをそのエントリの `--workspace=` で修飾したものである。
  const shared = ['packages/cli/src/ui/auth/AuthDialog.test.tsx'];
  const critical = {
    id: 'f1',
    severity: 'Critical' as const,
    confidence: 'high' as const,
    source: 'review' as const,
    summary: 'Height-based pagination breaks AuthDialog.test.tsx',
    shortSummary: 'pagination breaks a test',
    failureScenario:
      "packages/cli/src/ui/auth/AuthDialog.test.tsx > 'drives API key provider steps' expects MiniMax visible without scrolling.",
    locations: [{ file: 'packages/cli/src/ui/auth/AuthDialog.tsx', line: 132 }],
  };

  it('holds a Critical that blames the PR for a test the base also fails', () => {
    const { findings, held } = holdCriticalsFailingOnBase([critical], shared);
    expect(findings[0].severity).toBe('Suggestion');
    expect(findings[0].failureScenario).toContain('failed there too');
    // The original scenario survives — the measurement is added to the
    // evidence, it does not replace it.
    // 日本語: 元のシナリオは残る。計測は証拠に追加されるのであって、置き換えるのではない。
    expect(findings[0].failureScenario).toContain('expects MiniMax visible');
    expect(held).toEqual([
      { id: 'f1', file: 'packages/cli/src/ui/auth/AuthDialog.test.tsx' },
    ]);
  });

  it('leaves a Critical alone when the test it names is not shared', () => {
    const { findings, held } = holdCriticalsFailingOnBase(
      [critical],
      ['packages/cli/src/other/unrelated.test.ts'],
    );
    expect(findings[0].severity).toBe('Critical');
    expect(findings[0].failureScenario).toBe(critical.failureScenario);
    expect(held).toEqual([]);
  });

  it('holds the same finding whether or not the fixer already applied it', () => {
    // The SKILL runs this command twice over one input, the second time with
    // --outcomes. An exemption for `fixed` made run 2 answer Critical where
    // run 1 answered Suggestion — the same finding at two severities inside
    // one review, which this file's header names as the failure it exists to
    // prevent. The two statements are about different things: the measurement
    // says the base was already red, the outcome says the tree was edited.
    // 日本語
    // SKILL は 1 つの入力に対してこのコマンドを 2 回実行し、2 回目は --outcomes を付ける。`fixed` を除外していたせいで、
    // 1 回目が Suggestion と答えた指摘に 2 回目は Critical と答えていた。1 つのレビュー内で同じ指摘が 2 つの重大度を持つことになり、
    // これはこのファイル（findings.ts）のヘッダーが防ぐべき失敗として挙げているものである。2 つの記述は別の事柄についてのもので、
    // 計測は「ベースはすでに赤かった」と言い、結果は「ツリーが編集された」と言っている。
    const plain = holdCriticalsFailingOnBase([critical], shared);
    const fixed = holdCriticalsFailingOnBase(
      [{ ...critical, outcome: 'fixed' as const }],
      shared,
    );
    expect(fixed.findings[0].severity).toBe(plain.findings[0].severity);
    expect(fixed.held).toEqual(plain.held);
  });

  it('leaves a re-filed Critical alone once it already carries the measurement', () => {
    // The escape the report offers — "say which test fails for a NEW reason" —
    // names the test file, which IS the match condition, so re-applying the
    // measurement would make the promised door unopenable. The ledger carries a
    // held finding forward as the Suggestion it became, so Critical plus the
    // marker is a deliberate act by someone who read it.
    // 日本語
    // レポートが示す逃げ道（「どのテストが新しい理由で失敗するかを述べよ」）はテストファイルを名指しすることになり、
    // それがまさに一致条件なので、計測を再適用すると約束した扉が開けられなくなる。台帳は保留した指摘を格下げ後の Suggestion として
    // 持ち越すので、Critical かつマーカー付きという状態は、計測を読んだ誰かによる意図的な行為である。
    const once = holdCriticalsFailingOnBase([critical], shared).findings[0];
    expect(once.severity).toBe('Suggestion');

    const again = holdCriticalsFailingOnBase(
      [{ ...once, severity: 'Critical' as const }],
      shared,
    );
    expect(again.findings[0].severity).toBe('Critical');
    expect(again.held).toEqual([]);
    expect(again.readjudicated).toEqual([
      { id: 'f1', file: 'packages/cli/src/ui/auth/AuthDialog.test.tsx' },
    ]);
    // ...and the explanation is not written twice.
    // …そして説明文は 2 回書かれない。
    // 【補足】`?? []` は null 合体演算子。match() が一致なしで null を返すときに空配列に置き換えて length を 0 にする。
    const count = (t: string) =>
      (t.match(/Held back from Critical by measurement:/g) ?? []).length;
    expect(count(again.findings[0].failureScenario)).toBe(1);
  });

  it('records the hold as a field, not only as prose', () => {
    // A later round reads the artifact. A hold discoverable only by
    // substring-matching the scenario is a hold the round ledger cannot see.
    // 日本語
    // 後のラウンドは成果物を読む。シナリオ文の部分文字列照合でしか見つけられない保留は、ラウンドの台帳からは見えない。
    const { findings } = holdCriticalsFailingOnBase([critical], shared);
    expect(findings[0].heldByMeasurement).toEqual({
      file: 'packages/cli/src/ui/auth/AuthDialog.test.tsx',
    });
  });

  it('does not demote a finding whose subject IS the already-red test', () => {
    // "this new assertion checks the wrong thing" names the test file as its
    // location, and a PR touching an already-red test is exactly when such a
    // finding gets written. The measurement says nothing about that claim.
    // 日本語
    // 「この新しいアサーションは誤ったものを検査している」という指摘は、場所としてテストファイルを名指しする。
    // すでに赤いテストに触れる PR こそ、そうした指摘が書かれるときである。計測はその主張について何も語らない。
    const { findings } = holdCriticalsFailingOnBase(
      [
        {
          ...critical,
          summary: 'The new assertion asserts the wrong property',
          failureScenario:
            'It asserts `visible` where the contract is `enabled`, so a regression that flips enabled ships green.',
          locations: [
            {
              file: 'packages/cli/src/ui/auth/AuthDialog.test.tsx',
              line: 40,
            },
          ],
        },
      ],
      shared,
    );
    expect(findings[0].severity).toBe('Critical');
  });

  it('does not match on suggestedFix, where a test file is proposed work', () => {
    // "add a case in src/…test.tsx" is not a claim that the file is red.
    // 「src/…test.tsx にケースを追加する」は、そのファイルが赤いという主張ではない。
    const { findings } = holdCriticalsFailingOnBase(
      [
        {
          ...critical,
          summary: 'The retry counter is never reset',
          failureScenario: 'Two failures then a success leaves attempts at 2.',
          locations: [{ file: 'packages/cli/src/retry.ts' }],
          suggestedFix:
            'Add a case in packages/cli/src/ui/auth/AuthDialog.test.tsx covering the guard.',
        },
      ],
      shared,
    );
    expect(findings[0].severity).toBe('Critical');
  });

  it('never touches a finding that is not Critical', () => {
    // 【補足】保留の対象は Critical だけ。Suggestion 以下は計測と一致しても一切変更しない。
    const { findings, held } = holdCriticalsFailingOnBase(
      [{ ...critical, severity: 'Suggestion' as const }],
      shared,
    );
    expect(findings[0].severity).toBe('Suggestion');
    expect(findings[0].failureScenario).toBe(critical.failureScenario);
    expect(held).toEqual([]);
  });

  it('does not match a nested copy of the same tree', () => {
    // `/` is not a leading boundary. The probe reaches here repo-relative, so
    // anything in front of it means the match sits under another root: a
    // vendored copy is not this file, and demoting a Critical about the real
    // one on that basis is the cross-tree collapse in miniature.
    // 日本語
    // `/` は先頭側の境界として扱わない。照合される文字列はリポジトリ相対で届くので、その前に何かあれば別のルート配下にあることを意味する。
    // ベンダリングされたコピーはこのファイルではなく、それを根拠に本物についての Critical を格下げするのは、ツリーをまたいだ混同の縮図である。
    const { findings, held } = holdCriticalsFailingOnBase(
      [
        {
          ...critical,
          summary: 'the assertion is wrong',
          failureScenario:
            'third_party/packages/cli/src/ui/auth/AuthDialog.test.tsx is red',
        },
      ],
      shared,
    );
    expect(findings[0].severity).toBe('Critical');
    expect(held).toEqual([]);
  });

  it('matches a path that ends a sentence', () => {
    // Findings are prose. Treating the full stop as part of the name would
    // silently stop matching the ordinary way a file is written.
    // 日本語
    // 指摘は散文である。文末のピリオドを名前の一部として扱うと、ファイル名のごく普通の書き方に黙って一致しなくなる。
    const { findings } = holdCriticalsFailingOnBase(
      [
        {
          ...critical,
          failureScenario:
            'It goes red in packages/cli/src/ui/auth/AuthDialog.test.tsx.',
          locations: [{ file: 'packages/cli/src/ui/auth/AuthDialog.tsx' }],
        },
      ],
      shared,
    );
    expect(findings[0].severity).toBe('Suggestion');
  });

  it('does not match a longer extension on the same stem', () => {
    // 【補足】`.snap`（スナップショットファイル）のように同じ語幹で拡張子が長いものは別ファイルなので一致させない。
    const { findings } = holdCriticalsFailingOnBase(
      [
        {
          ...critical,
          failureScenario:
            'packages/cli/src/ui/auth/AuthDialog.test.tsx.snap is stale',
          locations: [{ file: 'packages/cli/src/ui/auth/AuthDialog.tsx' }],
        },
      ],
      shared,
    );
    expect(findings[0].severity).toBe('Critical');
  });

  it('requires a boundary after the match, not only before it', () => {
    // `src/a.test.ts` sits inside `src/a.test.tsx`, and the leading check
    // cannot see it: both are preceded by `/`.
    // 日本語
    // `src/a.test.ts` は `src/a.test.tsx` の中に含まれており、先頭側の確認では区別できない（どちらも直前が `/`）。
    const { findings } = holdCriticalsFailingOnBase(
      [
        {
          ...critical,
          failureScenario:
            'packages/cli/src/ui/auth/AuthDialog.test.tsx is red',
          locations: [{ file: 'packages/cli/src/ui/auth/AuthDialog.tsx' }],
        },
      ],
      ['packages/cli/src/ui/auth/AuthDialog.test.ts'],
    );
    expect(findings[0].severity).toBe('Critical');
  });

  it('requires a path boundary, so a longer directory name is not a match', () => {
    // 【補足】ディレクトリ名の一部だけが一致する（other-src/... が src/... に部分一致する）場合も一致と見なさないことを確認する。
    const { findings } = holdCriticalsFailingOnBase(
      [
        {
          ...critical,
          failureScenario:
            'vendor/other-src/ui/auth/AuthDialog.test.tsx is red',
          locations: [{ file: 'packages/cli/src/ui/auth/AuthDialog.tsx' }],
        },
      ],
      shared,
    );
    expect(findings[0].severity).toBe('Critical');
  });
});

describe('sharedFailingFilesOf — cross-workspace identity', () => {
  // 【補足】sharedFailingFilesOf は test-delta.json を読み、ワークスペース相対パスをリポジトリ相対パスに修飾した
  // 「ベースでも失敗していたテストファイル」の一覧を返す。別ワークスペースの同名ファイルを混同しないことが主眼。
  // The artifact test-delta actually writes for this repo: one entry per
  // workspace command, paths relative to that workspace.
  // 日本語
  // このリポジトリで test-delta が実際に書く成果物の形: ワークスペースのコマンドごとに 1 エントリで、パスはそのワークスペースからの相対。
  const delta = {
    entries: [
      {
        command: 'npm test --workspace="packages/cli"',
        netNew: [],
        shared: ['src/utils/errors.test.ts'],
      },
      {
        command: 'npm test --workspace="packages/core"',
        netNew: ['src/utils/errors.test.ts'],
        shared: [],
      },
    ],
    netNew: ['src/utils/errors.test.ts'],
    shared: ['src/utils/errors.test.ts'],
  };

  it('qualifies each entry by the workspace its command names', () => {
    expect(sharedFailingFilesOf(delta).shared).toEqual([
      'packages/cli/src/utils/errors.test.ts',
    ]);
  });

  it('does not hold a Critical about the OTHER workspace of the same path', () => {
    // Six test paths in this repo exist under both packages/cli/src and
    // packages/core/src. A bare suffix would demote a real finding about
    // core's copy because cli's copy was already red.
    // 日本語
    // このリポジトリには packages/cli/src と packages/core/src の両方に存在するテストパスが 6 つある。
    // 単純な接尾辞一致だと、cli 側のコピーがすでに赤かったという理由で、core 側のコピーについての本物の指摘を格下げしてしまう。
    const { shared } = sharedFailingFilesOf(delta);
    const critical = {
      id: 'f1',
      severity: 'Critical' as const,
      confidence: 'high' as const,
      source: 'review' as const,
      summary: 'this PR breaks core errors',
      shortSummary: 'core errors',
      failureScenario: 'packages/core/src/utils/errors.test.ts goes red.',
      locations: [{ file: 'packages/core/src/utils/errors.ts' }],
    };
    expect(
      holdCriticalsFailingOnBase([critical], shared).findings[0].severity,
    ).toBe('Critical');
    // ...while the workspace it WAS measured in is still held.
    // …一方で、実際に計測されたワークスペース側は引き続き保留される。
    const cli = {
      ...critical,
      failureScenario: 'packages/cli/src/utils/errors.test.ts goes red.',
    };
    expect(holdCriticalsFailingOnBase([cli], shared).findings[0].severity).toBe(
      'Suggestion',
    );
  });

  it('drops a file some other command measured as net-new', () => {
    // 【補足】あるコマンドで shared（ベースでも失敗）でも、別のコマンドで net-new（PR で新たに失敗）と計測されたファイルは除外する。
    expect(
      sharedFailingFilesOf({
        entries: [
          { command: 'npm test', netNew: [], shared: ['src/a.test.ts'] },
          { command: 'npm test', netNew: ['src/a.test.ts'], shared: [] },
        ],
      }).shared,
    ).toEqual([]);
  });

  it('refuses a project-keyed path it cannot place in a workspace', () => {
    // The shape the producer can actually emit: `failingFilesOf` writes
    // `project::path` only when the runner prints a project tag, and a
    // `--workspace=` command never does (neither vitest config here names a
    // project), so a key always arrives on a bare `npm test`. Stripping it
    // would leave a project-relative path that matches as a suffix of any
    // directory — the cross-project collapse, from the consumer side.
    // 日本語
    // 生成側が実際に出しうる形: `failingFilesOf` は、テストランナーがプロジェクトタグを出力したときにだけ `project::path` を書く。
    // `--workspace=` 付きのコマンドではそうならない（ここの vitest 設定はどちらもプロジェクト名を持たない）ので、キーは常に素の `npm test` で届く。
    // キーを取り除くと、どのディレクトリの接尾辞にも一致するプロジェクト相対パスが残ってしまう。消費側から見たプロジェクト間の混同である。
    const { shared, unidentifiable } = sharedFailingFilesOf({
      entries: [
        {
          command: 'npm test',
          netNew: [],
          shared: [
            '@qwen-code/qwen-code::src/utils/errors.test.ts',
            'src/plain.test.ts',
          ],
        },
      ],
    });
    expect(shared).toEqual(['src/plain.test.ts']);
    expect(unidentifiable).toEqual([
      '@qwen-code/qwen-code::src/utils/errors.test.ts',
    ]);
  });

  it('does not demote a Critical on a path it refused to place', () => {
    // 【補足】配置できなかった（unidentifiable）パスは shared に入らないので、それに関する Critical は格下げされないことを確認する。
    const { shared } = sharedFailingFilesOf({
      entries: [
        {
          command: 'npm test',
          netNew: [],
          shared: ['@qwen-code/qwen-code::src/utils/errors.test.ts'],
        },
      ],
    });
    const critical = {
      id: 'f1',
      severity: 'Critical' as const,
      confidence: 'high' as const,
      source: 'review' as const,
      summary: 'this PR breaks core errors',
      shortSummary: 'core errors',
      failureScenario: 'packages/core/src/utils/errors.test.ts goes red.',
      locations: [{ file: 'packages/core/src/utils/errors.ts' }],
    };
    expect(
      holdCriticalsFailingOnBase([critical], shared).findings[0].severity,
    ).toBe('Critical');
  });

  it('holds nothing from an artifact with no entries to qualify against', () => {
    // The top-level list is the union of the entries with the workspace
    // context already lost. Honouring it would put back the bare path that
    // matches inside any package — the collapse, through the last open door.
    // 日本語
    // トップレベルの一覧は各エントリの和集合で、ワークスペースの情報はすでに失われている。これを採用すると、
    // どのパッケージ内でも一致する素のパスを戻すことになる。最後に開いていた扉からの混同である。
    expect(
      sharedFailingFilesOf({ shared: ['src/utils/errors.test.ts'] }).shared,
    ).toEqual([]);
  });

  it('reports only shared paths it had to set aside, not net-new ones', () => {
    // A net-new file was never eligible to hold anything back, so dropping it
    // set nothing aside — and on a plain `npm test` with vitest projects, most
    // keyed entries are net-new.
    // 日本語
    // net-new のファイルはそもそも何かを保留する資格がなかったので、それを捨てても何も脇に置いたことにはならない。
    // しかも vitest のプロジェクトを使う素の `npm test` では、キー付きエントリのほとんどが net-new である。
    const { unidentifiable } = sharedFailingFilesOf({
      entries: [
        {
          command: 'npm test',
          netNew: ['proj::src/n.test.ts'],
          shared: ['proj::src/s.test.ts'],
        },
      ],
    });
    expect(unidentifiable).toEqual(['proj::src/s.test.ts']);
  });
});

describe('sharedFailingFilesOf', () => {
  // 【補足】entries を持つが command のない（ワークスペースを特定できない）形では、パスをそのまま使う。
  // 未知の形では例外を投げず空を返すことを確認する。
  it('takes the shared list from the top level and from every entry', () => {
    expect(
      sharedFailingFilesOf({
        shared: ['src/a.test.ts'],
        entries: [
          { shared: ['src/a.test.ts', 'src/b.test.ts'] },
          { shared: ['src/c.test.ts'] },
        ],
      }).shared.sort(),
    ).toEqual(['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts']);
  });

  it('yields none for a shape it does not recognise, rather than throwing', () => {
    // An unreadable measurement must not hold a Critical back, and must not
    // take the review down either.
    // 日本語
    // 読めない計測で Critical を保留してはならず、レビュー全体を落としてもならない。
    for (const junk of [null, 42, 'shared', {}, { shared: 'nope' }, []]) {
      expect(sharedFailingFilesOf(junk).shared).toEqual([]);
    }
  });
});

describe('validateFindings — the canonical artifact round-trips', () => {
  // 【補足】保存済み成果物を --input で再投入しても、各フィールド（保留・結果・witness・修正条件）が失われないことを検証する。
  it('keeps heldByMeasurement, so a hold survives being fed back', () => {
    // The field exists so a LATER round can see that a measurement lowered
    // this finding, and a round reads the artifact by feeding it back through
    // --input. Dropped here, the hold survives exactly one command and
    // counts.held returns to 0.
    // 日本語
    // このフィールドは、計測がこの指摘を下げたことを「後の」ラウンドが見られるようにするためにある。ラウンドは成果物を --input で
    // 戻して読む。ここで落とすと保留は 1 回のコマンドしか生き残らず、counts.held が 0 に戻ってしまう。
    const [f] = validateFindings([
      {
        ...base,
        severity: 'Suggestion',
        heldByMeasurement: { file: 'packages/cli/src/a.test.ts' },
      },
    ]);
    expect(f.heldByMeasurement).toEqual({
      file: 'packages/cli/src/a.test.ts',
    });
    expect(buildReport([f]).counts.held).toBe(1);
  });

  it('keeps outcome and outcomeNote when an artifact is fed back through --input', () => {
    // `validateFindings` accepts `outcome`; dropping the note while keeping the
    // outcome would strip exactly the field a `skipped` finding owes the reader.
    // 日本語
    // `validateFindings` は `outcome` を受け付ける。結果を残して注記を落とすと、`skipped` の指摘が読み手に示すべきまさにそのフィールドを削ることになる。
    const [f] = validateFindings([
      { ...base, outcome: 'skipped', outcomeNote: 'outside the reviewed diff' },
    ]);
    expect(f.outcome).toBe('skipped');
    expect(f.outcomeNote).toBe('outside the reviewed diff');
  });

  it('ignores a note that arrives with no outcome', () => {
    // A note is a reason for an outcome; without one it has nothing to explain.
    // 注記は結果の理由である。結果がなければ説明する対象がない。
    const [f] = validateFindings([{ ...base, outcomeNote: 'stray' }]);
    expect(f.outcome).toBeUndefined();
    expect(f.outcomeNote).toBeUndefined();
  });

  it('keeps witness, so the executed evidence survives being fed back', () => {
    // The Step 4 witness rule attaches the evidence once; the report and the
    // comment bodies read it back out of the artifact. Dropped here, every
    // downstream quote becomes a fresh transcription.
    // 日本語
    // Step 4 の witness ルールは証拠を一度だけ付ける。レポートやコメント本文は成果物からそれを読み戻す。
    // ここで落とすと、下流の引用はすべて新たな書き起こしになってしまう。
    const [f] = validateFindings([
      { ...base, witness: 'BASE: 2 calls / PR: 1 call — probe flipped' },
    ]);
    expect(f.witness).toBe('BASE: 2 calls / PR: 1 call — probe flipped');
    expect(validateFindings([{ ...base }])[0].witness).toBeUndefined();
  });

  it('keeps fixWitness, and keeps it distinct from witness', () => {
    // The acceptance criterion the finding hands to whoever fixes it — the
    // reviewer-side half of #9578, and the field Step 7's comment body reads
    // back. It is NOT the reviewer's own evidence: a round that collapsed the
    // two would post the proof of the defect where the test to write belongs,
    // or demand a test as the price of confirming a bug.
    // 日本語
    // 指摘が修正担当に渡す受け入れ基準（acceptance criterion）。#9578 のレビュー側の半分であり、Step 7 のコメント本文が読み戻すフィールドである。
    // これはレビュー担当自身の証拠ではない。2 つをまとめてしまうラウンドは、書くべきテストの場所に欠陥の証明を投稿したり、
    // バグを確認する代償としてテストを要求したりしてしまう。
    const [f] = validateFindings([
      {
        ...base,
        witness: 'BASE: 2 calls / PR: 1 call — probe flipped',
        fixWitness:
          'src/retry.test.ts — asserts the guard rejects a negative delay; ' +
          'reds with the guard removed',
      },
    ]);
    expect(f.witness).toBe('BASE: 2 calls / PR: 1 call — probe flipped');
    expect(f.fixWitness).toContain('reds with the guard removed');
    // snake_case is accepted for the same reason every sibling field accepts
    // it, and absence stays absence — `N/A` is a value a finding writes, not
    // a default this validator invents.
    // 日本語
    // snake_case を受け付ける理由は他の兄弟フィールドと同じ。また、なければないまま。`N/A` は指摘が書く値であって、
    // このバリデーターが作り出す既定値ではない。
    expect(
      validateFindings([{ ...base, fix_witness: 'N/A' }])[0].fixWitness,
    ).toBe('N/A');
    expect(validateFindings([{ ...base }])[0].fixWitness).toBeUndefined();
  });

  it('keeps fixConstraint, and drops the N/A its sibling field allows', () => {
    // The fact the fix must not violate — the premise half of #10153, beside
    // the claim half `fixWitness` carries. It round-trips like every sibling
    // so Step 7's comment body reads it from data rather than re-deriving a
    // constant or a file:line the finder already quoted.
    // 日本語
    // 修正が破ってはならない事実。#10153 の前提側の半分で、主張側の半分は `fixWitness` が持つ。他の兄弟フィールドと同様に往復できるので、
    // Step 7 のコメント本文は、定数や指摘者がすでに引用した file:line を導出し直すのではなく、データから読み取れる。
    const constraint =
      'any bound here must be <= MAX_SUBAGENT_DEPTH_LIMIT = 100 ' +
      '(packages/core/src/config/config.ts:1533)';
    const [f] = validateFindings([
      {
        ...base,
        fixWitness: 'N/A',
        fixConstraint: constraint,
      },
    ]);
    expect(f.fixConstraint).toBe(constraint);
    expect(f.fixWitness).toBe('N/A');
    expect(
      validateFindings([{ ...base, fix_constraint: constraint }])[0]
        .fixConstraint,
    ).toBe(constraint);
    // Absence stays absence: the field has no `N/A` form, because an empty
    // constraint carries no information and would lengthen every posted
    // comment (#9177). A finder that copies the fixWitness habit and writes
    // the placeholder anyway must not hand the poster a "constraint" — the
    // literal is normalised to absence so presence alone is the signal.
    // 日本語
    // なければないまま。このフィールドには `N/A` の形がない。空の制約は情報を持たず、投稿されるコメントをすべて長くするだけだからである（#9177）。
    // fixWitness の癖をまねてプレースホルダーを書く指摘者がいても、投稿側に「制約」を渡してはならない。
    // そのリテラルは「なし」に正規化されるので、存在すること自体が信号になる。
    expect(validateFindings([{ ...base }])[0].fixConstraint).toBeUndefined();
    for (const placeholder of [
      'N/A',
      'n/a',
      'NA',
      'none',
      'None.',
      ' N/A ',
      // The omission literals the finding format and the posting rule name
      // — the finder told to omit the line is the one most likely to write
      // one, and carried through it would hand Step 7 a "constraint" that
      // names no constant and no file:line.
      // 日本語
      // 指摘フォーマットと投稿ルールが挙げる「省略」のリテラル。行を省略するよう指示された指摘者こそそれを書きがちで、
      // そのまま通すと、定数も file:line も示さない「制約」を Step 7 に渡してしまう。
      'none observed',
      'None observed',
      'None observed.',
      'no constraints observed',
    ]) {
      expect(
        validateFindings([{ ...base, fixConstraint: placeholder }])[0]
          .fixConstraint,
      ).toBeUndefined();
    }
    // And the drop is narrow: a real constraint that merely CONTAINS one of
    // the words survives — the bar for the field is a quoted constant or a
    // file:line, and neither collapses to a placeholder.
    // 日本語
    // そして除外は狭い。単にこれらの語を「含む」だけの本物の制約は残る。このフィールドの基準は引用された定数か file:line であり、
    // どちらもプレースホルダーに縮退しない。
    expect(
      validateFindings([
        { ...base, fixConstraint: 'none of the callers pass 0 (src/a.ts:12)' },
      ])[0].fixConstraint,
    ).toBe('none of the callers pass 0 (src/a.ts:12)');
  });
});

describe('the finding axes (#10291)', () => {
  // 【補足】指摘の 2 つの軸（#10291）: direction（fails-closed / certifies-falsely）と baseline（regression / new-surface）。
  // compose-review が Critical の先送り可否を判断するのに使う。往復・誤記の拒否・表示タグを検証する。
  it('round-trips direction and baseline, and leaves an unclassified finding bare', () => {
    const [classified, bare] = validateFindings([
      { ...base, direction: 'fails-closed', baseline: 'new-surface' },
      { ...base, id: 'f2' },
    ]);
    expect(classified.direction).toBe('fails-closed');
    expect(classified.baseline).toBe('new-surface');
    expect(bare.direction).toBeUndefined();
    expect(bare.baseline).toBeUndefined();
    // Fed back through `--input` (the artifact wrapper), both survive.
    // `--input`（成果物のラッパー）経由で戻しても、両方とも残る。
    const again = validateFindings({
      findings: [classified],
    } as unknown as Finding[]);
    expect(again[0]).toMatchObject({
      direction: 'fails-closed',
      baseline: 'new-surface',
    });
  });

  it('refuses a misspelled axis with the index — a silent drop would post a deferrable blocker', () => {
    expect(() =>
      validateFindings([{ ...base, direction: 'fails-open' }]),
    ).toThrow(
      /Finding at index 0: has direction "fails-open"; expected one of "certifies-falsely", "fails-closed"/,
    );
    expect(() =>
      validateFindings([{ ...base, baseline: 'old-surface' }]),
    ).toThrow(
      /Finding at index 0: has baseline "old-surface"; expected one of "regression", "new-surface"/,
    );
  });

  it("renders the axes as the claim line's bracket tags", () => {
    const report = buildReport(
      validateFindings([
        { ...base, direction: 'fails-closed', baseline: 'new-surface' },
        { ...base, id: 'f2', direction: 'certifies-falsely' },
        { ...base, id: 'f3' },
      ]),
    );
    const lines = renderFindings(report);
    expect(lines[0]).toMatch(/^Critical \[fails-closed\] \[new-surface\] — /);
    expect(lines[1]).toMatch(/^Critical \[certifies-falsely\] — /);
    expect(lines[2]).toMatch(/^Critical — /);
  });
});
