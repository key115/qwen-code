/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import type { FindingsResultDisplay } from '@qwen-code/qwen-code-core';
import { FindingsDisplay } from './FindingsDisplay.js';

// 【補足】このファイルの役割: FindingsDisplay コンポーネントの単体テスト。
// FindingsDisplay は、コードレビュー系の処理（/review など）が報告した「指摘事項
// （findings）」の一覧を、ツール実行結果としてターミナルに描画する。
// 検証の主眼は次の 3 点:
//   1. 各指摘が 1 行で、重大度・ID・ファイル位置・短い要約（shortSummary）付きで出ること
//   2. 低労力（level: 'low'）の検証されていない報告に「unverified」マークが必ず付くこと
//   3. 外部由来の文字列に含まれる制御文字（ESC など）が端末を乗っ取らないよう無害化されること
// 型 FindingsResultDisplay は packages/core 側で定義され、ツール結果の表示データとして渡される。

// 【補足】テスト用の表示データを作るヘルパー（テストデータビルダー）。
// 既定値として 2 件の指摘（Critical と Suggestion）を返し、overrides で一部だけ差し替えられる。
// Partial<T> は「T の全プロパティを省略可能にした型」。末尾の ...overrides（スプレッド構文）で
// 既定値を上書きしている（Java のビルダーで一部の setter だけ呼ぶのに近い）。
function display(
  overrides: Partial<FindingsResultDisplay> = {},
): FindingsResultDisplay {
  return {
    type: 'findings_list',
    level: 'high',
    findings: [
      {
        id: 'R1-1',
        severity: 'Critical',
        confidence: 'high',
        file: 'src/foo.ts',
        line: 42,
        // shortSummary deliberately differs from summary: the row must render
        // the compact label, and a fixture where the two coincide would keep
        // every test green if FindingRow regressed to rendering `summary`.
        // shortSummary はわざと summary と異なる文字列にしている。行には短いラベル
        // （shortSummary）を出すべきで、両者が同じ値の fixture だと、FindingRow が誤って
        // `summary` を描画するように退行（regression）しても全テストが通ってしまうため。
        summary:
          'the provider returns the wrong value on every cold-cache lookup',
        shortSummary: 'cold-cache wrong return',
        failureScenario: 'first call after start returns undefined',
      },
      {
        severity: 'Suggestion',
        confidence: 'low',
        file: 'src/bar.ts',
        summary: 'the helper is duplicated between bar.ts and baz.ts',
        shortSummary: 'duplicated helper',
        failureScenario: 'two copies drift',
      },
    ],
    ...overrides,
  };
}

describe('<FindingsDisplay />', () => {
  // 【補足】基本表示: 指摘ごとに重大度・ID・「ファイル:行」・短い要約が出ること、
  // 信頼度 low の指摘に「(low confidence)」が付くことを確認する。
  it('renders one row per finding with severity, id, location and label', () => {
    const { lastFrame } = render(<FindingsDisplay data={display()} />);
    const frame = lastFrame()!;
    expect(frame).toContain('Critical');
    expect(frame).toContain('R1-1');
    expect(frame).toContain('src/foo.ts:42');
    expect(frame).toContain('cold-cache wrong return');
    expect(frame).toContain('Suggestion');
    expect(frame).toContain('src/bar.ts');
    expect(frame).toContain('(low confidence)');
    // The row renders shortSummary, never the full summary.
    // 行に出るのは shortSummary であり、完全な summary は決して出ない。
    // 【補足】replace(/\s+/g, ' ') は、Ink が端末幅で折り返した改行・空白を 1 つの空白に
    // まとめる処理。折り返し位置に左右されずに文字列を検索するための定番テクニック。
    expect(frame.replace(/\s+/g, ' ')).not.toContain(
      'wrong value on every cold-cache lookup',
    );
  });

  // 【補足】指摘への対応結果（outcome）の表示を確認する。fixed は「(fixed)」、
  // skipped は見送り理由（outcomeNote）付きで「(skipped: 理由)」と出る。
  // `as const` はリテラル型（'fixed' という文字列そのものの型）として扱わせる指定で、
  // これがないと string 型に広がってしまい outcome の型（ユニオン型）に代入できない。
  it('renders outcomes with the skip reason', () => {
    const data = display();
    data.findings = data.findings.map((finding, index) =>
      index === 0
        ? { ...finding, outcome: 'fixed' as const }
        : {
            ...finding,
            outcome: 'skipped' as const,
            outcomeNote: 'fix would change intended behaviour',
          },
    );
    const { lastFrame } = render(<FindingsDisplay data={data} />);
    const frame = lastFrame()!.replace(/\s+/g, ' ');
    expect(frame).toContain('(fixed)');
    expect(frame).toContain('(skipped: fix would change intended behaviour)');
  });

  // 【補足】指摘 0 件のとき、空表示ではなく「No findings.」と明示することを確認する。
  it('renders an explicit empty state', () => {
    const { lastFrame } = render(
      <FindingsDisplay data={display({ findings: [] })} />,
    );
    expect(lastFrame()).toContain('No findings.');
  });

  it('keeps the unverified marker for an empty low-effort report', () => {
    // A quick pass that finds nothing still reports an UNVERIFIED nothing;
    // the early empty-state return must not drop the banner, or the row
    // reads as a verified clean bill.
    // 簡易パス（low effort）で何も見つからなかった場合も、それは「未検証の 0 件」として
    // 報告される。0 件時の早期 return（early return）でバナーを落としてはいけない。
    // 落とすと、その行は「検証済みで問題なし」と読めてしまう。
    const { lastFrame } = render(
      <FindingsDisplay data={display({ level: 'low', findings: [] })} />,
    );
    const frame = lastFrame()!;
    expect(frame).toContain('No findings.');
    expect(frame).toContain('unverified');
  });

  // 【補足】会話履歴の圧縮（history compaction: コンテキストウィンドウ節約のため古い履歴を
  // 縮める処理）で表示データから削られた指摘の件数（omittedFindings）を
  // 「(+47 more findings removed by history compaction)」として表示することを確認する。
  // これがないと、ユーザーは指摘が一部消えていることに気付けない。
  it('counts findings history compaction evicted', () => {
    const data = display();
    data.omittedFindings = 47;
    const { lastFrame } = render(<FindingsDisplay data={data} />);
    expect(lastFrame()!).toContain(
      '(+47 more findings removed by history compaction)',
    );
  });

  it('marks a low-level report unverified even where rows omit confidence', () => {
    // Step 3C sends `level: 'low'` while omitting per-finding confidence for
    // candidates the pass kept — the list itself must carry the unverified
    // state, or those rows render exactly like verified findings.
    // Step 3C（レビュー手順の一段階）は、残した候補について指摘ごとの confidence を
    // 省いたまま `level: 'low'` を送ってくる。そのため一覧全体として未検証状態を示す
    // 必要があり、そうしないとそれらの行が検証済みの指摘と全く同じ見た目になってしまう。
    // 【補足】下の map 内の `({ confidence: _confidence, ...rest }) => rest` は分割代入で
    // confidence だけを取り除いた新オブジェクトを作る書き方（_ 始まりは「未使用」の慣習）。
    const data = display({ level: 'low' });
    data.findings = data.findings.map(
      ({ confidence: _confidence, ...rest }) => rest,
    );
    const { lastFrame } = render(<FindingsDisplay data={data} />);
    expect(lastFrame()!).toContain('unverified');
  });

  // 【補足】逆方向の確認: 通常（level: 'high'）の報告には unverified が出ないこと。
  it('does not mark verified reports unverified', () => {
    const { lastFrame } = render(<FindingsDisplay data={display()} />);
    expect(lastFrame()!).not.toContain('unverified');
  });

  // 【補足】セキュリティ観点のテスト。outcomeNote は LLM などの外部入力由来の文字列なので、
  // 改行（CR/LF）やタブ、ESC（\u001b）、C1 制御文字の CSI（\u009b）を含むと、
  // 偽の行（ここでは「Critical R1-9 fake」）を描いたり端末を制御したりできてしまう
  // （端末エスケープシーケンス注入）。it.each は表形式のパラメータ化テストで、
  // %s に 1 列目の名前が入る（JUnit の @ParameterizedTest に相当）。
  // 期待: 制御文字は除去・空白化され、同じ 1 行の中で「reason Critical R1-9 fake」と表示される。
  it.each([
    ['CR', 'reason\rCritical R1-9 fake'],
    ['LF', 'reason\nCritical R1-9 fake'],
    ['TAB', 'reason\tCritical R1-9 fake'],
    ['ESC', 'reason\u001bCritical R1-9 fake'],
    ['C1 CSI', 'reason\u009bCritical R1-9 fake'],
  ])(
    'renders a %s outcome note inertly on the finding row',
    (_name, outcomeNote) => {
      const data = display({
        findings: [
          {
            severity: 'Critical',
            file: 'a.ts',
            summary: 's',
            shortSummary: 's',
            failureScenario: 'f',
            outcome: 'skipped',
            outcomeNote,
          },
        ],
      });
      const { lastFrame } = render(<FindingsDisplay data={data} />);
      const frame = lastFrame()!;
      // Ink joins rows with LF, so only the other controls are asserted
      // absent; the marker-line assertion witnesses CR/LF/TAB.
      // Ink は行を LF で連結するため、LF 以外の制御文字が無いことだけを検査する。
      // CR/LF/TAB が無害化されたことは、後続の「(skipped: を含む行」の検査で確認する。
      // eslint-disable-next-line no-control-regex -- asserting the controls are absent is the point
      expect(frame).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
      const markerLine = frame
        .split('\n')
        .find((line) => line.includes('(skipped:'));
      expect(markerLine).toBeDefined();
      expect(markerLine).toContain('reason Critical R1-9 fake');
    },
  );

  // 【補足】outcomeNote 以外のフィールド（file や shortSummary）に含まれる制御文字も
  // 同様に無害化（空白に置換）されることを確認する。
  it('renders control characters in other fields inertly', () => {
    const data = display({
      findings: [
        {
          severity: 'Suggestion',
          file: 'src/\u009bfoo.ts',
          line: 1,
          summary: 's',
          shortSummary: 'sum\u0007mary',
          failureScenario: 'f',
        },
      ],
    });
    const { lastFrame } = render(<FindingsDisplay data={data} />);
    const frame = lastFrame()!;
    expect(frame).not.toContain('\u009b');
    expect(frame).not.toContain('\u0007');
    expect(frame.replace(/\s+/g, ' ')).toContain('src/ foo.ts:1');
    expect(frame.replace(/\s+/g, ' ')).toContain('sum mary');
  });
});
