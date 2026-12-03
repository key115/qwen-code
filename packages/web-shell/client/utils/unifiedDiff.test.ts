import { describe, expect, it } from 'vitest';
import { buildUnifiedDiff, parseUnifiedDiff } from './unifiedDiff';

// 【補足】このファイルの役割: utils/unifiedDiff.ts の単体テスト。
// - parseUnifiedDiff(): unified diff 形式の文字列（`---`/`+++` ヘッダー、`@@ -旧開始,行数 +新開始,行数 @@` の
//   hunk ヘッダー、`-`/`+`/` ` で始まる本文行）を行ごとに解析し、種類（header/del/add/context）と
//   旧/新ファイルでの行番号、追加・削除数を返す。
// - buildUnifiedDiff(): 旧テキストと新テキストから、LCS（最長共通部分列）で unified diff 本文を作る。
// 呼び出し元: components/messages/tools/DiffView.tsx（diff 表示）、components/messages/ToolApproval.tsx
// （ファイル編集ツールの承認カード）など。

describe('parseUnifiedDiff', () => {
  // 【補足】hunk の範囲内では、`--- drop table` のように本文がたまたまファイルヘッダーに見える行でも
  // ヘッダー扱いせず、削除行（先頭の `-` を除いた `-- drop table`）として扱えることを検証する。
  // SQL のコメント（`--`）などで実際に起きうるため。あわせて hunk ヘッダーから行番号を追跡し、
  // `\ No newline at end of file` 行はヘッダー扱いで行番号を進めないことも確認している。
  it('tracks hunks without confusing file-like content for headers', () => {
    const parsed = parseUnifiedDiff(
      [
        '--- a/query.sql',
        '+++ b/query.sql',
        '@@ -10,2 +10,2 @@',
        '--- drop table',
        '+++ create table',
        ' keep',
        '@@ -20 +20 @@',
        '-old',
        '\\ No newline at end of file',
        '+new',
      ].join('\n'),
    );

    expect(parsed).toMatchObject({ additions: 2, deletions: 2 });
    expect(parsed.lines[3]).toMatchObject({
      type: 'del',
      content: '-- drop table',
      oldLine: 10,
    });
    expect(parsed.lines[4]).toMatchObject({
      type: 'add',
      content: '++ create table',
      newLine: 10,
    });
    expect(
      parsed.lines.map(({ type, oldLine, newLine }) => ({
        type,
        oldLine,
        newLine,
      })),
    ).toEqual([
      { type: 'header', oldLine: undefined, newLine: undefined },
      { type: 'header', oldLine: undefined, newLine: undefined },
      { type: 'header', oldLine: undefined, newLine: undefined },
      { type: 'del', oldLine: 10, newLine: undefined },
      { type: 'add', oldLine: undefined, newLine: 10 },
      { type: 'context', oldLine: 11, newLine: 11 },
      { type: 'header', oldLine: undefined, newLine: undefined },
      { type: 'del', oldLine: 20, newLine: undefined },
      { type: 'header', oldLine: undefined, newLine: undefined },
      { type: 'add', oldLine: undefined, newLine: 20 },
    ]);
  });

  // 【補足】旧または新が空文字のとき、空行を 1 行あるかのように扱って余計な差分行を出さないこと。
  it('does not add phantom lines for empty content', () => {
    expect(buildUnifiedDiff('', 'new')).toBe('+new');
    expect(buildUnifiedDiff('old', '')).toBe('-old');
  });

  it('falls back to a coarse remove/add strip when the LCS table would allocate too much memory', () => {
    // 600 lines per side ⇒ n*m = 360_000, which exceeds MAX_DIFF_PRODUCT, so
    // the LCS is skipped and the output is a plain concatenation of `-old…`
    // then `+new…`. Total line and char budgets are the caller's concern
    // (approval cards gate on those).
    //
    // The two sides must share lines. A fully disjoint pair has an empty LCS,
    // so the backtrack emits every removal followed by every addition — the
    // exact string the coarse branch concatenates — and the test would still
    // pass with MAX_DIFF_PRODUCT disabled. Every tenth line differing gives
    // the LCS path 540 context rows to emit, which the coarse path cannot.
    //
    // 日本語
    // 片側 600 行 ⇒ n*m = 360,000 となり MAX_DIFF_PRODUCT（unifiedDiff.ts では 250,000）を超えるので、
    // LCS 計算はスキップされ、出力は `-旧…` の後に `+新…` を並べただけのものになる。
    // 合計行数や文字数の上限は呼び出し側の責任（承認カードがそれらで制限している）。
    //
    // 両側に共通の行が必要である。完全に別物のペアだと LCS が空になり、バックトラックは
    // 全削除の後に全追加を出力する — これは粗い（coarse）分岐が連結する文字列とまったく同じなので、
    // MAX_DIFF_PRODUCT を無効にしてもテストが通ってしまう。10 行に 1 行だけ異なるようにすると、
    // LCS 経路では 540 行のコンテキスト行が出るが、粗い経路では出せないので区別できる。
    // 【補足】LCS の表は n×m のメモリを使うため、巨大なファイルでブラウザが固まらないよう上限を設けている。
    const oldText = Array.from({ length: 600 }, (_, i) => `L${i}`).join('\n');
    const newText = Array.from({ length: 600 }, (_, i) =>
      i % 10 === 0 ? `X${i}` : `L${i}`,
    ).join('\n');
    const rows = buildUnifiedDiff(oldText, newText).split('\n');
    expect(rows).toHaveLength(1_200);
    expect(rows.filter((row) => row.startsWith(' '))).toHaveLength(0);
    expect(rows.filter((row) => row.startsWith('-'))).toHaveLength(600);
    expect(rows.filter((row) => row.startsWith('+'))).toHaveLength(600);
    expect(rows[0]).toBe('-L0');
    expect(rows[600]).toBe('+X0');
    expect(rows[1_199]).toBe('+L599');
  });

  it('does not count a trailing newline as an extra line', () => {
    // Real file bodies end with '\n', and `permissionUtils` sends new files as
    // `oldText: ''`. Splitting without dropping the trailing empty segment
    // counted it as a second addition: a one-line new file rendered `+2/-0`
    // with a phantom blank row instead of `+1/-0`.
    // （訳）実際のファイル本文は '\n' で終わり、`permissionUtils` は新規ファイルを `oldText: ''` として送る。
    // 末尾の空要素を捨てずに分割すると、それが 2 行目の追加として数えられ、1 行の新規ファイルが
    // `+1/-0` ではなく `+2/-0` と表示され、存在しない空行が描画されていた（その回帰テスト）。
    expect(buildUnifiedDiff('', 'created line\n')).toBe('+created line');
    expect(buildUnifiedDiff('removed line\n', '')).toBe('-removed line');
    expect(buildUnifiedDiff('a\n', 'a\nb\n')).toBe(' a\n+b');
    // A blank line that is real content still counts.
    // 本当に内容として存在する空行は、引き続き 1 行として数える。
    expect(buildUnifiedDiff('a\n\n', 'a\n')).toBe(' a\n-');
  });

  // 【補足】`---`/`@@` ヘッダーのない、本文行だけの diff（buildUnifiedDiff() が生成する形式）も解析できること。
  // この場合の行番号は 0 始まりになる。
  it('keeps supporting headerless generated diffs', () => {
    expect(parseUnifiedDiff('-old\n+new\n same')).toMatchObject({
      additions: 1,
      deletions: 1,
      lines: [
        { type: 'del', content: 'old', oldLine: 0 },
        { type: 'add', content: 'new', newLine: 0 },
        { type: 'context', content: 'same', oldLine: 1, newLine: 1 },
      ],
    });
  });
});
