/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: report_findings ツール（report-findings.ts の ReportFindingsTool）と
// compressFindingSummary() の単体テスト。report_findings はコードレビューの指摘（findings）を
// 型付きデータとしてクライアント UI（type: 'findings_list' の returnDisplay）に渡すツール。
// 主な検証観点:
//   1. 表示データの形と llmContent の件数集計
//   2. 並び順（重大度 → 確信度 → ファイル → 行 → id。文字列比較はロケール順ではなくコード単位順）
//   3. 入力検証（制御文字、空文字、スキーマ違反、上限値、outcome の全件/0件ルール）
//   4. 「同一性（identity）」ゲート: 修正後の outcome 付き報告が、直前の報告の id 集合と一致するか
//   5. shortSummary の自動生成・圧縮（単語境界で切る、サロゲートペアを壊さない）
import { describe, expect, it } from 'vitest';
import {
  ReportFindingsTool,
  compressFindingSummary,
  REPORT_FINDINGS_FILE_MAX,
  REPORT_FINDINGS_MAX,
  type ReportFindingsFindingParams,
} from './report-findings.js';
import type { FindingsResultDisplay } from './tools.js';

// 【補足】既定値入りの指摘を 1 件作るファクトリー。overrides で一部のフィールドだけ上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」（TypeScript の組み込みユーティリティ型）。
function finding(
  overrides: Partial<ReportFindingsFindingParams> = {},
): ReportFindingsFindingParams {
  return {
    severity: 'Critical',
    file: 'src/foo.ts',
    line: 42,
    summary: 'wrong return value on cold cache',
    failureScenario: 'first call after start returns undefined',
    ...overrides,
  };
}

/** Builds and executes one report on `tool`. （指定した `tool` で報告を 1 回組み立てて実行する。同じインスタンスを使い回すと前回の報告の identity が引き継がれる） */
function exec(
  tool: ReportFindingsTool,
  ...findings: ReportFindingsFindingParams[]
) {
  return tool.build({ findings }).execute(new AbortController().signal);
}

/** Executes one report on a fresh tool. （新しいツールインスタンスで報告を 1 回実行する） */
const run = (...findings: ReportFindingsFindingParams[]) =>
  exec(new ReportFindingsTool(), ...findings);

/** A deferred build on a fresh tool (build commits no state), for toThrow. （toThrow 用に、新しいツールでの build を関数として遅延させたもの。build は状態を確定させない） */
const tryBuild =
  (...findings: ReportFindingsFindingParams[]) =>
  () =>
    new ReportFindingsTool().build({ findings });
const tryOne = (overrides: Partial<ReportFindingsFindingParams>) =>
  tryBuild(finding(overrides));

function displayOf(result: { returnDisplay: unknown }): FindingsResultDisplay {
  return result.returnDisplay as FindingsResultDisplay;
}
/** A finding whose failure scenario is an ordering tie. （並び順の比較で同順位になるよう failureScenario を揃えた指摘） */
const tie = (overrides: Partial<ReportFindingsFindingParams>) =>
  finding({ failureScenario: 'tie', ...overrides });
const summariesOf = (result: { returnDisplay: unknown }) =>
  displayOf(result).findings.map((f) => f.summary);

describe('ReportFindingsTool', () => {
  // 【補足】summary にスキーマ上の maxLength を付けないこと。長い summary は拒否せず、
  // 表示用の shortSummary 側で圧縮する設計なので、長さ制限でレポート全体が失敗しないようにしている。
  it('does not constrain finding summaries in its tool schema', () => {
    const tool = new ReportFindingsTool();
    const schema = tool.schema.parametersJsonSchema as {
      properties: {
        findings: {
          items: { properties: { summary: Record<string, unknown> } };
        };
      };
    };

    expect(
      schema.properties.findings.items.properties.summary,
    ).not.toHaveProperty('maxLength');
  });

  // 【補足】UI 向けの returnDisplay（type/level/findings）と、モデル向けの llmContent（件数と重大度別の集計）の
  // 両方が正しく作られることを確認する基本ケース。
  it('reports findings as a findings_list display with counts in llmContent', async () => {
    const result = await new ReportFindingsTool()
      .build({
        level: 'high',
        findings: [
          finding(),
          finding({
            severity: 'Suggestion',
            file: 'src/bar.ts',
            summary: 'duplicated helper',
            failureScenario: 'two copies drift',
          }),
        ],
      })
      .execute(new AbortController().signal);
    const display = displayOf(result);
    expect(display.type).toBe('findings_list');
    expect(display.level).toBe('high');
    expect(display.findings).toHaveLength(2);
    expect(result.llmContent).toContain('2 findings');
    expect(result.llmContent).toContain('1 Critical');
    expect(result.llmContent).toContain('1 Suggestion');
    expect(result.error).toBeUndefined();
  });

  // 【補足】並び順の第 1 キーは重大度（Critical > Suggestion > Nice to have）、第 2 キーは確信度（high > low）。
  it('sorts severity first, then confidence, then location', async () => {
    const result = await run(
      finding({
        severity: 'Nice to have',
        file: 'a.ts',
        summary: 'nit',
        failureScenario: 'cost',
      }),
      finding({
        severity: 'Critical',
        confidence: 'low',
        file: 'z.ts',
        summary: 'possible race',
        failureScenario: 'unlikely interleaving',
      }),
      finding({
        severity: 'Critical',
        confidence: 'high',
        file: 'z.ts',
        summary: 'confirmed race',
        failureScenario: 'interleaving observed',
      }),
      finding({
        severity: 'Suggestion',
        file: 'm.ts',
        summary: 'clearer name',
        failureScenario: 'reader cost',
      }),
    );
    expect(summariesOf(result)).toEqual([
      'confirmed race',
      'possible race',
      'clearer name',
      'nit',
    ]);
  });

  it('breaks location ties the way the artifact does: missing line first, then id by code units', async () => {
    // The two entries on z.ts:42 arrive with the LOWER-sorting id last, so a
    // dropped id tiebreak (stable sort keeps input order) flips the expected
    // order; the body finding has no line and must rank before every
    // line-anchored one on the same file (`?? 0`, the artifact's rule).
    //
    // 日本語
    // z.ts:42 の 2 件は、id が小さい（先に並ぶべき）方を後ろにして渡す。id による同順位の解決が
    // 抜け落ちると（安定ソートは入力順を保つので）期待順が逆転してテストが失敗する。また本文全体への指摘
    // （行番号なし）は、同じファイルの行番号付きの指摘より必ず先に並ぶ必要がある（`?? 0` が成果物側の規則）。
    // 【補足】'R1-10' < 'R1-2' になるのは、文字列をコード単位で比較するため（'1' < '2'）。数値比較ではない。
    const result = await run(
      tie({ id: 'R1-2', file: 'z.ts', line: 42, summary: 'second by id' }),
      tie({ id: 'R1-10', file: 'z.ts', line: 42, summary: 'first by id' }),
      finding({
        id: 'R1-3',
        file: 'z.ts',
        line: undefined,
        summary: 'body finding without a line',
        failureScenario: 'unanchored',
      }),
    );
    expect(summariesOf(result)).toEqual([
      'body finding without a line',
      'first by id',
      'second by id',
    ]);
  });

  it('orders the file and id axes by code units, not locale collation', async () => {
    // Mixed-case names are where ICU collation and code-unit order disagree
    // ('a' collates before 'B' but ranks after it by code unit); every other
    // fixture in this suite is lowercase ASCII, where the two coincide. Each
    // pair arrives lower-sorting first, so a dropped axis (stable sort keeps
    // input order) or one reverted to localeCompare flips the expected order.
    //
    // 日本語
    // 大文字小文字が混在する名前は、ICU の照合順序（collation）とコード単位順が食い違う場所だ
    // （照合では 'a' が 'B' より前だが、コード単位では後ろ）。このスイートの他のデータはすべて小文字 ASCII で、
    // 両者が一致してしまう。各ペアは「先に並ぶべきでない方」を先に渡すので、比較軸が抜け落ちたり
    // localeCompare に戻されたりすると期待順が逆転する。
    // 【補足】コード単位順は Java の String.compareTo() と同じ考え方。成果物（artifact）側と同じ順序にするため。
    const result = await run(
      tie({ id: 'a-1', file: 'a.ts', summary: 'lowercase file' }),
      tie({ id: 'B-1', file: 'B.ts', summary: 'uppercase file' }),
      tie({ id: 'a-2', file: 'z.ts', line: 7, summary: 'lowercase id' }),
      tie({ id: 'B-2', file: 'z.ts', line: 7, summary: 'uppercase id' }),
    );
    expect(summariesOf(result)).toEqual([
      'uppercase file',
      'lowercase file',
      'uppercase id',
      'lowercase id',
    ]);
  });

  it('derives shortSummary from summary, prefers a supplied one, and compresses both', async () => {
    // Pins both branches of the `raw.shortSummary?.trim() || raw.summary`
    // derivation by exact value: the derived label must be the compressed
    // SUMMARY (word-boundary cut), the supplied label must survive as itself.
    //
    // 日本語
    // `raw.shortSummary?.trim() || raw.summary` という導出の両分岐を、正確な値で固定する:
    // 自動導出されたラベルは SUMMARY を圧縮したもの（単語境界で切る）であり、指定されたラベルはそのまま残る。
    // 【補足】3 件目は指定ラベル自体が長すぎるケースで、指定値も 60 文字以下に圧縮され末尾が「…」になる。
    const longSummary =
      'the retry guard drops the final attempt when the backoff timer fires after the abort signal has already resolved';
    const result = await run(
      finding({ summary: longSummary }),
      finding({ file: 'src/other.ts', shortSummary: 'supplied label' }),
      finding({
        file: 'src/third.ts',
        shortSummary: `supplied ${'x'.repeat(100)}`,
      }),
    );
    const byFile = Object.fromEntries(
      displayOf(result).findings.map((f) => [f.file, f]),
    );
    expect(byFile['src/foo.ts'].shortSummary).toBe(
      'the retry guard drops the final attempt when the backoff…',
    );
    expect(byFile['src/other.ts'].shortSummary).toBe('supplied label');
    const compressedSupplied = byFile['src/third.ts'].shortSummary;
    expect(compressedSupplied.length).toBeLessThanOrEqual(60);
    expect(compressedSupplied.startsWith('supplied x')).toBe(true);
    expect(compressedSupplied.endsWith('…')).toBe(true);
  });

  // 【補足】指摘 0 件も正当な「何も見つからなかった」報告として受け付ける。
  it('accepts an empty findings list as a valid nothing-found report', async () => {
    const result = await run();
    expect(displayOf(result).findings).toEqual([]);
    expect(result.llmContent).toContain('empty findings list');
  });

  // 【補足】修正後の報告（全件に outcome 付き）では llmContent に outcome 別の件数が出る。
  // 表示順で skipped が先なのは、重大度などが同じで src/bar.ts が src/foo.ts より先に並ぶため。
  it('reports outcome counts when every finding carries one', async () => {
    const result = await run(
      finding({ id: 'R1-1', outcome: 'fixed' }),
      finding({
        id: 'R1-2',
        file: 'src/bar.ts',
        outcome: 'skipped',
        outcomeNote: 'fix would change intended behaviour',
      }),
    );
    expect(result.llmContent).toContain('1 fixed');
    expect(result.llmContent).toContain('1 skipped');
    expect(displayOf(result).findings.map((f) => f.outcome)).toEqual([
      'skipped',
      'fixed',
    ]);
  });

  // 【補足】outcome は「全件に付ける」か「1 件も付けない」かのどちらか。一部だけは拒否する。
  it('refuses a partial outcome set', () => {
    expect(
      tryBuild(finding({ outcome: 'fixed' }), finding({ file: 'src/bar.ts' })),
    ).toThrow(/every finding or none/);
  });

  it('refuses duplicate ids', () => {
    expect(
      tryBuild(
        finding({ id: 'R1-1' }),
        finding({ id: 'R1-1', file: 'src/bar.ts' }),
      ),
    ).toThrow(/duplicate id "R1-1"/);
  });

  // 【補足】ベル文字（\u0007）などの制御文字はすべてのテキスト項目で拒否する。
  // ターミナル UI への制御シーケンス注入を防ぐための検証。
  it.each([
    ['file', { file: 'src/foo.ts\u0007' }],
    ['id', { id: 'R1\u00071' }],
    ['summary', { summary: 'beep\u0007boop' }],
    ['shortSummary', { shortSummary: 'short\u0007' }],
    ['failureScenario', { failureScenario: 'boom\u0007' }],
    ['category', { category: 'corr\u0007' }],
    ['outcomeNote', { outcome: 'skipped' as const, outcomeNote: 'no\u0007te' }],
  ])(
    'refuses control characters in %s',
    (_field: string, overrides: Partial<ReportFindingsFindingParams>) => {
      expect(tryOne(overrides)).toThrow(/control characters/);
    },
  );

  // 【補足】改行は文章系の項目（summary / failureScenario / outcomeNote）だけ許可し、
  // file や shortSummary（1 行で表示するラベル）では制御文字として拒否する。
  it('allows line whitespace only in the prose fields', () => {
    expect(tryOne({ summary: 'line one\nline two' })).not.toThrow();
    expect(tryOne({ failureScenario: 'step one\nstep two' })).not.toThrow();
    expect(
      tryOne({ outcome: 'skipped', outcomeNote: 'reason one\ntwo' }),
    ).not.toThrow();
    expect(tryOne({ file: 'src/\nfoo.ts' })).toThrow(/control characters/);
    expect(tryOne({ shortSummary: 'one\ntwo' })).toThrow(/control characters/);
  });

  // 【補足】スキーマ違反: 必須項目 failureScenario の欠落、列挙外の severity / level、件数上限超過。
  // `as 'Critical'` 等のキャストは、わざと不正な値を型チェックをすり抜けて渡すため。
  it('refuses schema violations: missing failureScenario, bad enums, over-long lists', () => {
    expect(
      tryBuild({
        severity: 'Critical',
        file: 'a.ts',
        summary: 's',
      } as ReportFindingsFindingParams),
    ).toThrow();
    expect(tryOne({ severity: 'blocker' as 'Critical' })).toThrow();
    expect(() =>
      new ReportFindingsTool().build({
        level: 'ultra' as 'high',
        findings: [finding()],
      }),
    ).toThrow();
    expect(
      tryBuild(
        ...Array.from({ length: REPORT_FINDINGS_MAX + 1 }, (_, i) =>
          finding({ file: `src/f${i}.ts` }),
        ),
      ),
    ).toThrow();
  });

  it('refuses blank required fields after trimming', () => {
    expect(tryOne({ file: '   ' })).toThrow(/"file" must not be empty/);
    expect(tryOne({ summary: '  ' })).toThrow(/"summary" must not be empty/);
    expect(tryOne({ failureScenario: ' ' })).toThrow(
      /"failureScenario" must not be empty/,
    );
  });

  // 【補足】前後の空白は除去され、空になった任意項目（id, category）は表示データから消える。
  it('trims fields and drops empty optionals in the display', async () => {
    const result = await run(
      finding({
        id: '  ',
        file: ' src/foo.ts ',
        summary: ' padded summary ',
        category: '',
      }),
    );
    const [item] = displayOf(result).findings;
    expect(item.id).toBeUndefined();
    expect(item.file).toBe('src/foo.ts');
    expect(item.summary).toBe('padded summary');
    expect(item.category).toBeUndefined();
  });

  it('passes id and line through to the display item', async () => {
    const result = await run(finding({ id: 'R2-7', line: 314 }));
    const [item] = displayOf(result).findings;
    expect(item.id).toBe('R2-7');
    expect(item.line).toBe(314);
  });

  it('accepts file paths the artifact preserves and refuses beyond the path domain', async () => {
    // The artifact keeps repo-relative paths to the filesystem limit; a
    // 513-character path it preserves must not refuse the whole in-band list.
    // 成果物はリポジトリ相対パスをファイルシステムの上限まで保持する。成果物が保持する 513 文字のパスで、
    // インバンドのリスト全体が拒否されてはならない。
    // 【補足】後半では上限 REPORT_FINDINGS_FILE_MAX ちょうどは通り、+1 で拒否される境界値を確認する。
    const file = `src/${'a'.repeat(506)}.ts`;
    expect(file).toHaveLength(513);
    const result = await run(finding({ file }));
    expect(displayOf(result).findings[0].file).toBe(file);
    const max = REPORT_FINDINGS_FILE_MAX;
    expect(tryOne({ file: 'a'.repeat(max) })).not.toThrow();
    expect(tryOne({ file: 'a'.repeat(max + 1) })).toThrow();
  });

  it('accepts MAX_SAFE_INTEGER line numbers and refuses unsafe ones', async () => {
    const result = await run(finding({ line: Number.MAX_SAFE_INTEGER }));
    expect(displayOf(result).findings[0].line).toBe(Number.MAX_SAFE_INTEGER);
    // MAX_SAFE_INTEGER + 1 is representable — JSON keeps it, and the
    // rounding that produced it is invisible — so the schema alone cannot
    // catch it.
    // MAX_SAFE_INTEGER + 1 は表現できてしまう — JSON はその値を保持し、それを生んだ丸めは目に見えない —
    // ため、スキーマだけでは検出できない。
    // 【補足】JavaScript の number は倍精度浮動小数点なので、2^53 を超えると整数が正確に表せない。
    expect(tryOne({ line: Number.MAX_SAFE_INTEGER + 1 })).toThrow(/safe range/);
  });

  // 【補足】skipped（修正を見送った）には理由 outcomeNote が必須。空白だけの理由も不可。
  it('requires a non-empty outcomeNote for every skipped outcome', () => {
    expect(tryOne({ outcome: 'skipped' })).toThrow(/"outcomeNote" is required/);
    expect(tryOne({ outcome: 'skipped', outcomeNote: '   ' })).toThrow(
      /"outcomeNote" is required/,
    );
    expect(
      tryOne({ outcome: 'skipped', outcomeNote: 'needs a product call' }),
    ).not.toThrow();
  });

  it('refuses an outcome replacement that does not match the active report', async () => {
    // Nine findings reported, six fixed: the other three must not silently
    // disappear from the client state behind an outcome set that covers only
    // what the fixer handled.
    // 9 件を報告し 6 件を修正した場合: 修正者が扱った分だけを含む outcome 集合の陰で、
    // 残り 3 件がクライアントの状態から黙って消えてはならない。
    // 【補足】手順: (1) 9 件を報告して identity を確定 → (2) 6 件だけの outcome 報告は拒否
    // → (3) 存在しない R1-10 を加えた報告も拒否 → (4) 9 件ちょうどなら成功。
    const tool = new ReportFindingsTool();
    const nine = Array.from({ length: 9 }, (_, i) =>
      finding({ id: `R1-${i + 1}`, file: `src/f${i}.ts` }),
    );
    await exec(tool, ...nine);

    const subset = nine
      .slice(0, 6)
      .map((f) => ({ ...f, outcome: 'fixed' as const }));
    expect(() => tool.build({ findings: subset })).toThrow(
      /drops 3 finding\(s\) from the active report: "R1-7", "R1-8", "R1-9"/,
    );

    const ghost = [...nine, finding({ id: 'R1-10', file: 'src/ghost.ts' })].map(
      (f) => ({ ...f, outcome: 'fixed' as const }),
    );
    expect(() => tool.build({ findings: ghost })).toThrow(/"R1-10"/);

    const full = nine.map((f) => ({ ...f, outcome: 'fixed' as const }));
    const result = await exec(tool, ...full);
    expect(displayOf(result).findings).toHaveLength(9);

    // A fresh report without outcomes replaces the active identity.
    // outcome なしの新しい報告は、アクティブな identity を置き換える。
    await exec(tool, finding({ id: 'R2-1', file: 'src/new.ts' }));
    await exec(
      tool,
      finding({ id: 'R2-1', file: 'src/new.ts', outcome: 'no_change_needed' }),
    );
  });

  it('does not hold an outcome call to a report that had no identity', async () => {
    // A low-effort pass reports without artifact ids, so there is no id set
    // a later outcome call could be joined against; an empty report
    // establishes no identity either.
    // 低労力（low-effort）のパスは成果物の id なしで報告するので、後の outcome 呼び出しを照合できる
    // id の集合が無い。空の報告も同様に identity を確立しない。
    // 【補足】したがって以下の outcome 付き呼び出しはいずれも例外にならない（expect が無いのは
    // 「例外が出ないこと」自体が検証内容のため）。
    const tool = new ReportFindingsTool();
    await exec(tool, finding());
    await exec(tool, finding({ outcome: 'fixed' }));
    await exec(tool);
    await exec(tool, finding({ outcome: 'fixed' }));
  });

  it('does not commit the identity at build: an undelivered report blocks nothing', async () => {
    // The scheduler builds every invocation of a batch up front and can
    // discard one before it executes (pre-validation cancellation, an
    // aborted signal). Identity committed at build time would make the
    // never-delivered round-2 report the active one, rejecting a
    // legitimate outcome call for the round-1 report the client shows.
    // スケジューラーはバッチ内のすべての呼び出しを事前に build し、実行前に破棄することがある
    // （事前検証でのキャンセルや、中断済みのシグナルなど）。build の時点で identity を確定させると、
    // 一度も届いていない第 2 ラウンドの報告がアクティブになり、クライアントが表示している
    // 第 1 ラウンドの報告に対する正当な outcome 呼び出しを拒否してしまう。
    const tool = new ReportFindingsTool();
    await exec(tool, finding({ id: 'R1-1' }));
    // Built but never executed — a cancelled turn's dropped call.
    // build されたが実行されなかった — キャンセルされたターンで捨てられた呼び出し。
    tool.build({ findings: [finding({ id: 'R2-1', file: 'src/new.ts' })] });

    const outcome = await exec(tool, finding({ id: 'R1-1', outcome: 'fixed' }));
    expect(displayOf(outcome).findings[0].outcome).toBe('fixed');
  });

  it('clears the identity when a later report has none', async () => {
    // The removal transition: an id-less re-report (a low-effort pass)
    // replaces the active identity with none, so a following outcome call
    // is accepted on its own terms instead of being held to the old ids.
    // 解除の遷移: id なしの再報告（低労力パス）はアクティブな identity を「なし」に置き換えるので、
    // 続く outcome 呼び出しは古い id に縛られず、それ自体の条件で受け付けられる。
    const tool = new ReportFindingsTool();
    await exec(tool, finding({ id: 'R1-1' }));
    await exec(tool, finding({ file: 'src/new.ts' }));

    const result = await exec(tool, finding({ id: 'R9-9', outcome: 'fixed' }));
    expect(displayOf(result).findings).toHaveLength(1);
  });

  it('documents the cold-resume limit: a fresh instance has no active identity', async () => {
    // The identity gate is a live-process contract. A cold session resume
    // (--resume, a restart) constructs a fresh tool instance that never saw
    // the pre-restart report, so an outcome call is validated on its own
    // terms — all-or-nothing outcomes — instead of against the old list.
    // The same subset the original instance rejects is accepted here.
    // identity ゲートは「生きているプロセス内」での契約である。コールドなセッション再開（--resume や再起動）では
    // 再起動前の報告を見ていない新しいツールインスタンスが作られるので、outcome 呼び出しは古いリストではなく
    // それ自体の条件（outcome は全件か 0 件か）だけで検証される。元のインスタンスが拒否する同じ部分集合が、
    // ここでは受け付けられる。
    // 【補足】identity はツールインスタンスのフィールド（メモリ上）にしか無く、永続化されないという制限の明文化。
    const original = new ReportFindingsTool();
    await exec(
      original,
      finding({ id: 'R1-1' }),
      finding({ id: 'R1-2', file: 'src/bar.ts' }),
      finding({ id: 'R1-3', file: 'src/baz.ts' }),
    );
    const subset = finding({ id: 'R1-1', outcome: 'fixed' });
    expect(() => original.build({ findings: [subset] })).toThrow(
      /drops 2 finding\(s\) from the active report/,
    );

    const result = await exec(new ReportFindingsTool(), subset);
    expect(displayOf(result).findings).toHaveLength(1);
  });
});

// 【補足】compressFindingSummary(): 長い summary を UI 用の 60 文字以内の短いラベルに圧縮する関数。
describe('compressFindingSummary', () => {
  it('returns short summaries unchanged, collapsed to one line', () => {
    expect(compressFindingSummary('a  short\nsummary')).toBe('a short summary');
  });

  it('cuts on a word boundary with a single ellipsis character', () => {
    // Exact value on purpose: a hard cut at 59 units would yield
    // '…keeps on ru…', which satisfies every length/ellipsis assertion —
    // only the full string pins the word-boundary logic itself.
    // あえて正確な値で比較する: 59 単位で機械的に切ると '…keeps on ru…' になり、長さや省略記号に関する
    // アサーションはすべて満たしてしまう。文字列全体で比較して初めて、単語境界のロジック自体を固定できる。
    expect(
      compressFindingSummary(
        'the quick brown fox jumps over the lazy dog and keeps on running far beyond the fence',
      ),
    ).toBe('the quick brown fox jumps over the lazy dog and keeps on…');
  });

  it('keeps a hard cut off the middle of a surrogate pair', () => {
    // 58 filler units put the astral character across units 58-59, exactly
    // where the hard cut lands; spaceless input keeps the word-boundary
    // rescue out of the way.
    // 58 単位の埋め草により、アストラル文字（𝕏）が単位 58〜59 にまたがり、ちょうど機械的な切断位置に来る。
    // 空白のない入力にすることで、単語境界での救済処理が働かないようにしている。
    // 【補足】JS の文字列は UTF-16 なので、𝕏 のような BMP 外の文字は 2 つのコード単位（サロゲートペア）になる。
    // その途中で切ると壊れた文字になるため、ペアの手前で切ることを確認する。
    const short = compressFindingSummary(`${'a'.repeat(58)}𝕏 tail words`);
    expect(short).toBe(`${'a'.repeat(58)}…`);
  });
});

// 【補足】指摘の追加の分類軸 direction（失敗の向き）と baseline（既存か新規か）のテスト。
describe('the finding axes (#10291)', () => {
  it('passes direction and baseline through to the display, and omits them when absent', async () => {
    const display = displayOf(
      await run(
        finding({ direction: 'fails-closed', baseline: 'new-surface' }),
        finding({ file: 'src/bar.ts' }),
      ),
    );
    // Located by file: the display is sorted, and `src/bar.ts` sorts first.
    // ファイル名で探す: 表示はソート済みで、`src/bar.ts` が先に並ぶため（配列の添字では取れない）。
    const foo = display.findings.find((f) => f.file === 'src/foo.ts')!;
    const bar = display.findings.find((f) => f.file === 'src/bar.ts')!;
    expect(foo).toMatchObject({
      direction: 'fails-closed',
      baseline: 'new-surface',
    });
    expect(bar.direction).toBeUndefined();
    expect(bar.baseline).toBeUndefined();
  });

  // 【補足】列挙外の値はスキーマ検証で拒否される。
  it('refuses an axis outside its list', () => {
    expect(tryOne({ direction: 'fails-open' as 'fails-closed' })).toThrow();
    expect(tryOne({ baseline: 'old-surface' as 'regression' })).toThrow();
  });
});
