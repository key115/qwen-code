/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lib/diff-plan.ts の単体テスト。合成した差分テキストを使い、次を検証する。
// - classifyPath(): パスを source/test/generated/docs に分類する（レビュー担当の割り当てや規模判定に使う）。
// - parseDiff(): unified diff を解析し、ファイルごとのパス・ハンク・追加行範囲・追加/削除行数を求める。
// - buildDiffPlan()（内部で planChunks()）: 差分を、エージェント 1 体が読める大きさの「チャンク」
//   （担当範囲 territory）に分割する。隙間・重複なく差分全体を覆うこと（chunksCoverDiff）が最重要の契約。
// - wrapperSignal: ラッパー型（proxy/decorator 等）を触る差分かどうかの判定（Agent 1e の起用条件）。
// 本番では plan-diff.ts と capture-local.ts が buildDiffPlan() を呼び、その計画を /review の各エージェントが使う。
import { describe, it, expect } from 'vitest';
import {
  buildDiffPlan,
  chunksCoverDiff,
  classifyPath,
  MAX_CHUNK_CHARS,
  parseDiff,
} from './diff-plan.js';

/** Build a synthetic hunk body of `n` added lines. （追加行 `n` 行からなる合成ハンク本文を作る） */
function body(n: number, prefix = '+'): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}line ${i}`);
}

// 【補足】1 ファイル分の差分節を作るヘルパー。hunks の各要素は [新側の開始行, 行数] で、
// ヘッダー 4 行 + ハンクごとに `@@` 行 1 行 + 本文 n 行（すべて追加行）になる。
function fileSection(path: string, hunks: Array<[number, number]>): string[] {
  const out = [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
  ];
  for (const [newStart, n] of hunks) {
    out.push(`@@ -${newStart},${n} +${newStart},${n} @@`);
    out.push(...body(n));
  }
  return out;
}

// 【補足】classifyPath() の分類テスト。分類結果は種類別の行数集計（srcDiffLines 等）や、
// どのエージェントに見せるかの判断に影響する。
describe('classifyPath', () => {
  /** Map each path to its kind so a failure names the offending path. （失敗時にどのパスが原因か分かるよう、パスごとに種類を対応付けたオブジェクトにする） */
  const kinds = (paths: string[]) =>
    Object.fromEntries(paths.map((p) => [p, classifyPath(p)]));
  // 【補足】期待値側: すべてのパスに同じ種類を割り当てたオブジェクト。kinds() と toEqual で比較する。
  const all = (paths: string[], kind: string) =>
    Object.fromEntries(paths.map((p) => [p, kind]));

  // 【補足】Go（_test.go）、Python（test_*.py、tests/）、Java（src/test/）、__tests__ など言語ごとの慣習を認識する。
  it('recognises test files across the common conventions', () => {
    const paths = [
      'packages/channels/qqbot/src/events.test.ts',
      'src/foo.spec.tsx',
      'packages/browser-ui/src/__tests__/App.tsx',
      'integration-tests/foo.ts',
      'pkg/server/handler_test.go',
      'app/tests/test_views.py',
      'app/test_views.py',
      'src/test/java/Foo.java',
    ];
    expect(kinds(paths)).toEqual(all(paths, 'test'));
  });

  // 【補足】ロックファイル、NOTICES、minify 済みファイル、vendor ディレクトリを generated と判定する。
  it('recognises generated and vendored files', () => {
    const paths = [
      'package-lock.json',
      'packages/desktop/bun.lock',
      'packages/vscode-ide-companion/NOTICES.txt',
      'dist/bundle.min.js',
      'vendor/lib.go',
    ];
    expect(kinds(paths)).toEqual(all(paths, 'generated'));
  });

  // 【補足】testing/contest/latest のように "test" を部分文字列に含むだけのパスを test と誤判定しない。
  it('does not mistake a word containing "test" for a test path', () => {
    const paths = [
      'src/testing/helpers.ts',
      'src/contest/foo.ts',
      'src/latest/foo.ts',
      'packages/core/src/skills/bundled/review/SKILL.md',
      'packages/channels/qqbot/src/QQChannel.ts',
    ];
    expect(kinds(paths)).toEqual(all(paths, 'source'));
  });

  it('classifies prose as docs, wherever the prose lives', () => {
    // A root-only rule would call the nested package docs `source`.
    // ルート直下だけを見る規則だと、入れ子になったパッケージのドキュメントを `source` と判定してしまう。
    const docs = [
      'docs/users/features/code-review.md',
      'README.md',
      'packages/cua-driver/docs/tool-output-format.md',
      'website/docs/intro.mdx',
      'doc/api.rst',
    ];
    expect(kinds(docs)).toEqual(all(docs, 'docs'));
  });

  it('does not call code documentation because of where it sits', () => {
    // A bare directory rule would call `website/src/App.tsx` documentation.
    // A bundled skill prompt is executable behaviour, not prose, even though
    // it is markdown.
    //
    // 日本語
    // ディレクトリだけで判定する規則だと `website/src/App.tsx` をドキュメント扱いしてしまう。
    // 同梱スキルのプロンプト（SKILL.md）は markdown であっても実行される振る舞いであり、文章ではない。
    const source = [
      'website/src/App.tsx',
      'website/build.ts',
      'packages/core/src/skills/bundled/review/SKILL.md',
    ];
    expect(kinds(source)).toEqual(all(source, 'source'));
  });

  it('classifies a generated snapshot as generated, not as a test', () => {
    // It lives under __snapshots__/, which also matches the test pattern, so
    // the generated check has to run first.
    //
    // 日本語
    // __snapshots__/ 配下にありテストのパターンにも一致するため、generated の判定を先に行う必要がある。
    expect(classifyPath('src/__snapshots__/App.snap')).toBe('generated');
  });
});

// 【補足】parseDiff() のテスト。差分テキスト中の行番号（diffStart）と、変更後ファイルの行番号
// （newStart/newEnd/addedRanges）の 2 種類の座標を正しく求めることが中心。後者はレビューコメントを
// 付ける行の特定（アンカー）に使われる。
describe('parseDiff', () => {
  it('records file sections and hunk ranges', () => {
    const diff = [
      ...fileSection('src/a.ts', [
        [10, 3],
        [50, 2],
      ]),
      ...fileSection('src/b.ts', [[1, 4]]),
    ].join('\n');

    const { files, diffLines } = parseDiff(diff);
    expect(diffLines).toBe(diff.split('\n').length);
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);

    const a = files[0];
    expect(a.diffStart).toBe(1);
    expect(a.hunks).toHaveLength(2);
    // Header is 4 lines, so the first `@@` sits on line 5.
    // ヘッダーが 4 行なので、最初の `@@` は 5 行目にある。
    expect(a.hunks[0].diffStart).toBe(5);
    expect(a.hunks[0].newStart).toBe(10);
    expect(a.hunks[0].newEnd).toBe(12);
    expect(a.hunks[1].newStart).toBe(50);
    expect(a.hunks[1].newEnd).toBe(51);
    expect(a.addedLines).toBe(5);
  });

  it('labels a deleted file by its old path when +++ is /dev/null', () => {
    const diff = [
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      'index 1111111..0000000',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-a',
      '-b',
    ].join('\n');
    const { files } = parseDiff(diff);
    expect(files[0].path).toBe('gone.ts');
    expect(files[0].removedLines).toBe(2);
    // A `+0,0` hunk occupies no new-side lines; the range must stay sane.
    // `+0,0` のハンクは変更後側の行を 1 行も占めないが、範囲は破綻させない（newEnd >= newStart）。
    expect(files[0].hunks[0].newEnd).toBeGreaterThanOrEqual(
      files[0].hunks[0].newStart,
    );
  });

  it('decodes a C-quoted non-ASCII path as bytes, not as characters', () => {
    // Verbatim `git diff` output for a file named `sub/中文文件.ts`. Each
    // `\NNN` is one UTF-8 byte; stripping the backslashes would yield
    // `sub/344270255...ts`, and every later `git show` on that name fails.
    // sub/中文文件.ts というファイル名に対する git diff の実出力。
    // バックスラッシュと8進数3桁の各組は UTF-8 の1バイトを表す。
    // 単にバックスラッシュを取り除くと sub/344270255...ts となり、それ以降にその名前で呼ぶ git show はすべて失敗する。
    const diff = [
      'diff --git "a/sub/\\344\\270\\255\\346\\226\\207\\346\\226\\207\\344\\273\\266.ts" "b/sub/\\344\\270\\255\\346\\226\\207\\346\\226\\207\\344\\273\\266.ts"',
      'index 7898192..de98044 100644',
      '--- "a/sub/\\344\\270\\255\\346\\226\\207\\346\\226\\207\\344\\273\\266.ts"',
      '+++ "b/sub/\\344\\270\\255\\346\\226\\207\\346\\226\\207\\344\\273\\266.ts"',
      '@@ -1 +1,3 @@',
      ' a',
      '+b',
      '+c',
    ].join('\n');
    expect(parseDiff(diff).files[0].path).toBe('sub/中文文件.ts');
  });

  it('treats an empty hunk-body record as a blank context line', () => {
    // `diff.suppressBlankEmpty=true` prints a blank context line as a
    // physically empty record rather than a lone space. Not advancing the
    // new-side cursor shifts every later added range up by one.
    //
    // 日本語
    // `diff.suppressBlankEmpty=true` は、空白の文脈行を空白 1 文字ではなく物理的に空のレコードとして出力する。
    // 変更後側のカーソルを進めないと、それ以降の追加範囲がすべて 1 行ずつ上にずれる。
    const withSpace = [
      'diff --git a/f.ts b/f.ts',
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -1,3 +1,4 @@',
      ' a',
      ' ',
      ' b',
      '+ADDED',
    ].join('\n');
    const suppressed = withSpace.replace('\n \n', '\n\n');
    expect(parseDiff(withSpace).files[0].addedRanges).toEqual([
      { start: 4, end: 4 },
    ]);
    expect(parseDiff(suppressed).files[0].addedRanges).toEqual([
      { start: 4, end: 4 },
    ]);
  });

  // 【補足】C 形式で引用されたパス中の制御文字（\t）を実際のタブ文字に復元する。
  it('decodes a C-quoted control character', () => {
    const diff = [
      'diff --git "a/sub/tab\\tname.ts" "b/sub/tab\\tname.ts"',
      '--- "a/sub/tab\\tname.ts"',
      '+++ "b/sub/tab\\tname.ts"',
      '@@ -1 +1 @@',
      '+x',
    ].join('\n');
    expect(parseDiff(diff).files[0].path).toBe('sub/tab\tname.ts');
  });

  it('resolves a path containing a space from the +++ header', () => {
    // `diff --git a/my file b/my file` is genuinely ambiguous — git does not
    // quote spaces — so the `+++` line is the only reliable source.
    //
    // 日本語
    // `diff --git a/my file b/my file` は本当に曖昧である（git は空白を引用しない）ため、
    // `+++` 行だけが信頼できる情報源になる。
    const diff = [
      'diff --git a/my file.ts b/my file.ts',
      '--- a/my file.ts',
      '+++ b/my file.ts',
      '@@ -1,1 +1,1 @@',
      '+x',
    ].join('\n');
    expect(parseDiff(diff).files[0].path).toBe('my file.ts');
  });

  it('resolves a space-containing path in a binary section', () => {
    // Verbatim `git diff` output. A binary section has no `---`/`+++` headers,
    // so the `diff --git` line is the only source — and git does not quote a
    // path merely for containing a space. A greedy `(.+) (.+)` lands on
    // `space.png`. Both paths are identical, so the split is arithmetic.
    //
    // 日本語
    // `git diff` の実出力。バイナリの節には `---`/`+++` ヘッダーがないので、`diff --git` 行が唯一の情報源であり、
    // git は空白を含むだけではパスを引用しない。貪欲な `(.+) (.+)` は `space.png` で分割してしまう。
    // 両側のパスは同一なので、長さの計算で分割位置が決まる。
    const diff = [
      'diff --git a/img with space.png b/img with space.png',
      'index 1111111..2222222 100644',
      'Binary files a/img with space.png and b/img with space.png differ',
    ].join('\n');
    const f = parseDiff(diff).files[0];
    expect(f.path).toBe('img with space.png');
    expect(f.binary).toBe(true);
  });

  // 【補足】モードだけを変えた節（---/+++ もハンクもない）でも、空白を含むパスを正しく求める。
  it('resolves a space-containing path in a mode-only section', () => {
    const diff = [
      'diff --git a/mode file.sh b/mode file.sh',
      'old mode 100644',
      'new mode 100755',
    ].join('\n');
    expect(parseDiff(diff).files[0].path).toBe('mode file.sh');
  });

  it("takes a renamed file's new path from the rename header", () => {
    // The two header paths differ here, so the arithmetic split does not apply.
    // ここではヘッダーの 2 つのパスが異なるので、長さ計算による分割は使えない。
    const diff = [
      'diff --git a/d/old.ts b/d/new name.ts',
      'similarity index 100%',
      'rename from d/old.ts',
      'rename to d/new name.ts',
    ].join('\n');
    expect(parseDiff(diff).files[0].path).toBe('d/new name.ts');
  });

  it('does not read a hunk payload line as a `---` / `+++` header', () => {
    // Verbatim `git diff`: deleting a line whose content is `-- old comment`
    // emits `--- old comment`; adding one whose content is `++ plus line`
    // emits `+++ plus line`. SQL, Lua and Haskell comments start with `-- `.
    // Reading those as headers overwrote the file's path and swallowed the
    // line from the add/remove counts.
    //
    // 日本語
    // `git diff` の実出力: 内容が `-- old comment` の行を削除すると `--- old comment`、
    // 内容が `++ plus line` の行を追加すると `+++ plus line` が出力される。SQL、Lua、Haskell の
    // コメントは `-- ` で始まる。これらをヘッダーとして読むと、ファイルのパスが上書きされ、
    // その行が追加・削除の行数から抜け落ちていた。
    const diff = [
      'diff --git a/c.txt b/c.txt',
      '--- a/c.txt',
      '+++ b/c.txt',
      '@@ -1 +1,2 @@',
      ' x',
      '+++ plus line',
      'diff --git a/q.sql b/q.sql',
      '--- a/q.sql',
      '+++ b/q.sql',
      '@@ -1,2 +1 @@',
      '--- old comment',
      '-SELECT 1;',
      '+SELECT 2;',
    ].join('\n');

    const { files } = parseDiff(diff);
    expect(files.map((f) => f.path)).toEqual(['c.txt', 'q.sql']);
    expect(files[0].addedLines).toBe(1); // `+++ plus line` is payload, not metadata （`+++ plus line` はメタデータでなく内容）
    expect(files[1].removedLines).toBe(2); // `--- old comment` and `-SELECT 1;` （`--- old comment` と `-SELECT 1;` の 2 行）
    expect(files[1].addedLines).toBe(1);
  });

  // 【補足】各ハンクが変更後側で何行を占めるか（newCount）を記録することを確認する。
  it('records how many new-side lines each hunk occupies', () => {
    const diff = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,3 +1,2 @@',
      ' keep',
      '-gone',
      ' keep2',
      '@@ -10,2 +9,0 @@',
      '-only',
      '-deletions',
    ].join('\n');
    const h = parseDiff(diff).files[0].hunks;
    expect(h[0].newCount).toBe(2);
    // A `+9,0` hunk occupies no new-side line: nothing can be anchored there,
    // and Step 7 must not offer it as a RIGHT-side comment target.
    //
    // 日本語
    // `+9,0` のハンクは変更後側の行を占めない: そこにはアンカーを置けないので、
    // Step 7（レビューコメント投稿）でも RIGHT 側のコメント対象として提示してはならない。
    expect(h[1].newCount).toBe(0);
  });

  it('reports added ranges that exclude context lines', () => {
    // A hunk range spans its three context lines either side. Handing that to
    // an agent as "the changed lines" makes it review code the PR never wrote.
    //
    // 日本語
    // ハンクの範囲は前後 3 行ずつの文脈行を含む。それを「変更された行」としてエージェントに渡すと、
    // PR が書いていないコードをレビューさせてしまう。
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,6 +10,7 @@',
      ' ctx1',
      ' ctx2',
      '+new1',
      '+new2',
      ' ctx3',
      '-gone',
      '+new3',
      ' ctx4',
    ].join('\n');
    const f = parseDiff(diff).files[0];
    expect(f.hunks[0].newStart).toBe(10);
    expect(f.hunks[0].newEnd).toBe(16); // 7 new-side lines （変更後側で 7 行）
    // Only 12-13 and 15 were written. A `-` line advances nothing.
    // 実際に書かれたのは 12〜13 行目と 15 行目だけ。`-` 行はカーソルを進めない。
    expect(f.addedRanges).toEqual([
      { start: 12, end: 13 },
      { start: 15, end: 15 },
    ]);
    expect(f.addedLines).toBe(3);
    expect(f.removedLines).toBe(1);
  });

  // 【補足】複数ハンクの追加範囲を、それぞれの位置で別々の範囲として報告する（勝手に結合しない）。
  it('coalesces added ranges across hunks without merging them', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      ' keep',
      '+one',
      '@@ -50,1 +51,2 @@',
      ' keep',
      '+two',
    ].join('\n');
    expect(parseDiff(diff).files[0].addedRanges).toEqual([
      { start: 2, end: 2 },
      { start: 52, end: 52 },
    ]);
  });

  // 【補足】バイナリの節に binary フラグが立ち、ハンクを持たないこと。
  it('marks binary sections and gives them no hunks', () => {
    const diff = [
      'diff --git a/logo.png b/logo.png',
      'index 1111111..2222222 100644',
      'Binary files a/logo.png and b/logo.png differ',
    ].join('\n');
    const { files } = parseDiff(diff);
    expect(files[0].binary).toBe(true);
    expect(files[0].hunks).toEqual([]);
  });
  it('closes a hunk at the next header, not by its declared counts', () => {
    // Which mechanism closes a hunk decides what a count-mismatched capture
    // parses to, and three fixture comments elsewhere in the tree asserted
    // the opposite (that a short body swallows the following header). It is
    // structural: the declared counts only compute `newEnd`. A count-based
    // mutant reports ONE hunk here and leaves every consumer green.
    //
    // 日本語
    // ハンクを閉じる仕組みがどちらかで、行数が宣言と食い違う差分の解析結果が決まる。ツリー内の
    // 別の場所の 3 つのテスト入力のコメントは逆のこと（本文が短いと後続のヘッダーを飲み込む）を
    // 主張していた。実際は構造で閉じる: 宣言された行数は `newEnd` の計算にだけ使う。
    // 行数に基づいて閉じる変異（mutant）はここでハンクを 1 つと報告し、しかも他のテストはすべて通ってしまう。
    const short = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,0 +1,5 @@', // declares five new lines… （新しい行を 5 行と宣言しておきながら…）
      '+one', // …and emits one （…1 行しか出力しない）
      '@@ -50,0 +50,1 @@',
      '+later',
      '',
    ].join('\n');
    const f = parseDiff(short).files[0];
    expect(f.hunks.map((h) => [h.newStart, h.newEnd])).toEqual([
      [1, 5],
      [50, 50],
    ]);
  });

  it('spends no new-side line on the no-newline marker', () => {
    // `\ No newline at end of file` belongs to neither side. Counting it as
    // a body line advances the new-side cursor and shifts every range after
    // it — and it is the most common real-world diff artifact there is, yet
    // nothing pinned it.
    //
    // 日本語
    // `\ No newline at end of file` はどちらの側にも属さない。本文の行として数えると変更後側の
    // カーソルが進み、それ以降の範囲がすべてずれる。これは現実の差分で最もよく見かける付加物なのに、
    // これまで何も検証していなかった。
    const withMarker = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,2 @@',
      ' kept',
      '-old',
      '\\ No newline at end of file',
      '+new',
      '',
    ].join('\n');
    const f = parseDiff(withMarker).files[0];
    expect(f.addedLines).toBe(1);
    expect(f.removedLines).toBe(1);
    // The added line is at new-side 2; a marker counted as a body line pushes
    // the cursor and reports 3.
    //
    // 日本語
    // 追加行は変更後側の 2 行目にある。マーカーを本文の行として数えるとカーソルが進み、3 と報告される。
    expect(f.addedRanges).toEqual([{ start: 2, end: 2 }]);
  });
});

// 【補足】チャンク分割（buildDiffPlan → planChunks）のテスト。第 2 引数はチャンクの目標行数。
// チャンクは並列に動くレビューエージェント 1 体ごとの担当範囲になるため、
// (1) 差分全体を隙間・重複なく覆う、(2) 大きすぎない、(3) 関数の途中など不自然な位置で切らない、を検証する。
describe('planChunks', () => {
  it('tiles the diff exactly: no gap, no overlap, no lost line', () => {
    const diff = [
      ...fileSection('src/a.ts', [
        [1, 120],
        [400, 300],
        [900, 30],
      ]),
      ...fileSection('src/b.ts', [[1, 20]]),
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
    ].join('\n');

    const plan = buildDiffPlan(diff, 200);
    expect(plan.chunks.length).toBeGreaterThan(1);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);

    // Reconstructing the chunk ranges must yield the original diff verbatim.
    // チャンクの範囲をつなぎ直すと、元の差分がそのまま得られなければならない。
    const lines = diff.split('\n');
    const rebuilt = plan.chunks
      .flatMap((c) => lines.slice(c.startLine - 1, c.endLine))
      .join('\n');
    expect(rebuilt).toBe(diff);
  });

  it('splits an oversized new-file hunk at top-level boundaries', () => {
    // A brand-new file is one giant hunk. PR #6457 added events.test.ts as a
    // single 1535-line hunk; leaving it atomic hands one agent a 50 000-char
    // territory. Split at `<blank line><column-0 declaration>` only.
    //
    // 日本語
    // 新規ファイルは 1 つの巨大なハンクになる。PR #6457 は events.test.ts を 1535 行の 1 ハンクとして
    // 追加した。分割しないと 1 体のエージェントに 50,000 文字の担当範囲を渡すことになる。
    // 分割するのは `<空行><0 桁目から始まる宣言>` の位置だけ。
    const fnBlock = (i: number) => [
      `+function f${i}() {`,
      ...Array.from({ length: 28 }, (_, k) => `+  const x${k} = ${k};`),
      '+}',
      '+',
    ];
    const hunkBody = Array.from({ length: 20 }, (_, i) => fnBlock(i)).flat();
    const diff = [
      'diff --git a/src/new.ts b/src/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new.ts',
      `@@ -0,0 +1,${hunkBody.length} @@`,
      ...hunkBody,
    ].join('\n');

    const plan = buildDiffPlan(diff, 200);
    expect(plan.chunks.length).toBeGreaterThan(2);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);

    const lines = diff.split('\n');
    for (const c of plan.chunks.slice(1)) {
      // Each later chunk must begin on a `function fN() {` line — never
      // inside a function body.
      //
      // 日本語
      // 2 つ目以降の各チャンクは `function fN() {` 行から始まらなければならない — 関数本体の途中からは決して始めない。
      expect(lines[c.startLine - 1]).toMatch(/^\+function f\d+\(\) \{$/);
    }
    for (const c of plan.chunks) expect(c.lines).toBeLessThanOrEqual(200);
    // new-side ranges stay ordered and contiguous across segments.
    // 変更後側の範囲は、分割後の区間をまたいでも順序どおりに連続する。
    const fileRanges = plan.chunks.map((c) => c.files[0]);
    for (let i = 1; i < fileRanges.length; i++) {
      expect(fileRanges[i].newStart).toBeGreaterThan(
        fileRanges[i - 1].newStart,
      );
    }
  });

  it('reaches past the budget window for the next safe boundary', () => {
    // PR #6591: a 1431-line React component whose first top-level boundary sits
    // 460 lines in. Giving up when the 400-line window holds no candidate
    // collapsed the whole remainder into one 45 000-char chunk — past what a
    // single `read_file` returns — even though 27 later boundaries existed.
    //
    // 日本語
    // PR #6591: 最初の最上位の区切りが 460 行目にある 1431 行の React コンポーネント。400 行の窓に
    // 候補がないときに諦めると、残り全体が 1 つの 45,000 文字のチャンクになっていた — `read_file` 1 回で
    // 返せる量を超える — 後ろに 27 個の区切りがあったにもかかわらず。
    const wall = (n: number) =>
      Array.from({ length: n }, (_, k) => `+  const deep${k} = ${k};`);
    const body = [
      '+function first() {',
      ...wall(600), // no top-level boundary anywhere in the first window （最初の窓の中には最上位の区切りが 1 つもない）
      '+}',
      '+',
      '+function second() {',
      ...wall(300),
      '+}',
      '+',
      '+function third() {',
      ...wall(300),
      '+}',
    ];
    const diff = [
      'diff --git a/src/big.tsx b/src/big.tsx',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/big.tsx',
      `@@ -0,0 +1,${body.length} @@`,
      ...body,
    ].join('\n');

    const plan = buildDiffPlan(diff, 400);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
    // It must not collapse into one chunk just because the first 400 lines
    // offered nowhere to cut.
    //
    // 日本語
    // 最初の 400 行に切れる場所がなかったというだけで、1 つのチャンクにまとめてはならない。
    expect(plan.chunks.length).toBeGreaterThan(1);
    const lines = diff.split('\n');
    for (const c of plan.chunks.slice(1)) {
      expect(lines[c.startLine - 1]).toMatch(
        /^\+function (second|third)\(\) \{$/,
      );
    }
    // The one over-budget segment is the unavoidable wall; the rest are bounded.
    // 予算を超えるのは避けられない壁の区間 1 つだけで、残りは上限内に収まる。
    expect(plan.chunks.filter((c) => c.lines > 400)).toHaveLength(1);
  });

  it('does not treat a deleted blank line as the blank before a declaration', () => {
    // The heuristic claims "a top-level declaration preceded by a blank line".
    // Both must exist in the post-change file. A `-` blank exists only in the
    // old one, so it is no evidence about what precedes the declaration in the
    // file an agent will read.
    //
    // 日本語
    // このヒューリスティックの条件は「空行の後に続く最上位の宣言」。どちらも変更後のファイルに
    // 存在しなければならない。`-` の空行は変更前のファイルにしかないので、エージェントが読む
    // ファイルで宣言の前に何があるかの根拠にはならない。
    const blk = (i: number) => [
      `+function f${i}() {`,
      ...Array.from({ length: 28 }, (_, k) => `+  const x${k} = ${k};`),
      '+}',
      '-', // a blank line the change DELETES — not a new-file blank （変更で削除される空行 — 新ファイル側の空行ではない）
    ];
    const hunkBody = Array.from({ length: 20 }, (_, i) => blk(i)).flat();
    const diff = [
      'diff --git a/src/x.ts b/src/x.ts',
      '--- a/src/x.ts',
      '+++ b/src/x.ts',
      `@@ -1,${hunkBody.length} +1,${hunkBody.length} @@`,
      ...hunkBody,
    ].join('\n');

    const plan = buildDiffPlan(diff, 200);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
    // Every candidate is preceded only by a deleted blank, so none qualifies:
    // the hunk stays whole rather than being cut on false evidence.
    //
    // 日本語
    // どの候補も前にあるのは削除された空行だけなので、条件を満たすものはない:
    // 誤った根拠で切るのではなく、ハンクを分割せずに残す。
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0].oversized).toBe(true);
  });

  it('never starts a chunk on a deleted line', () => {
    // A `-` line exists only on the old side. Starting a territory there gives
    // the agent a boundary that has no counterpart in the post-change file it
    // will read. Here the only column-0-after-blank candidates are deletions.
    //
    // 日本語
    // `-` 行は変更前の側にしか存在しない。そこから担当範囲を始めると、エージェントが読む変更後の
    // ファイルに対応するもののない区切りを渡すことになる。ここでは「空行の後の 0 桁目」の候補はすべて削除行である。
    const body: string[] = [];
    for (let i = 0; i < 12; i++) {
      body.push(`-function gone${i}() {`);
      for (let k = 0; k < 28; k++) body.push(`-  const x${k} = ${k};`);
      body.push('-}');
      body.push('-');
    }
    const diff = [
      'diff --git a/src/x.ts b/src/x.ts',
      '--- a/src/x.ts',
      '+++ b/src/x.ts',
      `@@ -1,${body.length} +0,0 @@`,
      ...body,
    ].join('\n');

    const plan = buildDiffPlan(diff, 100);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
    const lines = diff.split('\n');
    for (const c of plan.chunks.slice(1)) {
      expect(lines[c.startLine - 1].startsWith('-')).toBe(false);
    }
    // With no new-side candidate the hunk stays whole rather than being cut.
    // 変更後側に候補がないので、ハンクは切られずにそのまま残る。
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0].oversized).toBe(true);
  });

  // 【補足】各チャンクの文字数（chars）が「各行の長さ + 改行 1 文字」の合計であることを確認する。
  it('reports each chunk’s character count', () => {
    const diff = fileSection('src/a.ts', [[1, 50]]).join('\n');
    const plan = buildDiffPlan(diff, 400);
    const lines = diff.split('\n');
    const expected = lines.reduce((n, l) => n + l.length + 1, 0);
    expect(plan.chunks[0].chars).toBe(expected);
  });

  // 【補足】安全な区切りのない巨大ハンク（900 行）は分割せず、oversized 付きの 1 チャンクとして残す。
  // その場合でも、チャンクの境界はハンクの先頭に置かれる。
  it('leaves a hunk whole when it has no safe interior boundary', () => {
    const diff = fileSection('src/big.ts', [
      [1, 5],
      [100, 900],
      [2000, 5],
    ]).join('\n');

    const plan = buildDiffPlan(diff, 100);
    const { files } = parseDiff(diff);
    const hunkStarts = new Set(files[0].hunks.map((h) => h.diffStart));

    // Every chunk boundary after the first lands on a hunk start.
    // 最初のチャンク以外の境界は、すべてハンクの先頭に置かれる。
    for (const c of plan.chunks.slice(1)) {
      expect(hunkStarts.has(c.startLine)).toBe(true);
    }
    const oversized = plan.chunks.filter((c) => c.oversized);
    expect(oversized).toHaveLength(1);
    expect(oversized[0].lines).toBeGreaterThan(900);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
  });

  // 【補足】ハンクの大きさが許す限り、各チャンクが目標行数（200）以内に収まる。
  it('keeps each chunk within the target size when hunks allow it', () => {
    const diff = fileSection(
      'src/a.ts',
      Array.from(
        { length: 20 },
        (_, i) => [i * 100 + 1, 30] as [number, number],
      ),
    ).join('\n');
    const plan = buildDiffPlan(diff, 200);
    for (const c of plan.chunks) {
      if (!c.oversized) expect(c.lines).toBeLessThanOrEqual(200);
    }
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
  });

  // 【補足】ファイルのヘッダー（`diff --git` 行など）は、そのファイルの最初のハンクを持つチャンクに含める。
  it("attaches a file's header to the chunk owning its first hunk", () => {
    const diff = [
      ...fileSection('src/a.ts', [[1, 150]]),
      ...fileSection('src/b.ts', [[1, 150]]),
    ].join('\n');
    const plan = buildDiffPlan(diff, 100);
    const lines = diff.split('\n');
    // b.ts starts a new chunk, and that chunk begins at its `diff --git` line.
    // b.ts は新しいチャンクから始まり、そのチャンクは `diff --git` 行から始まる。
    const bChunk = plan.chunks.find((c) =>
      c.files.some((f) => f.path === 'src/b.ts'),
    )!;
    expect(lines[bChunk.startLine - 1]).toBe(
      'diff --git a/src/b.ts b/src/b.ts',
    );
  });

  // 【補足】チャンクごとに、ファイル単位の変更後側の行範囲（newStart〜newEnd）を報告する。
  it('reports the new-side line range each chunk covers, per file', () => {
    const diff = fileSection('src/a.ts', [
      [10, 3],
      [900, 3],
    ]).join('\n');
    const plan = buildDiffPlan(diff, 1000); // one chunk （チャンクは 1 つ）
    expect(plan.chunks).toHaveLength(1);
    expect(plan.chunks[0].files).toEqual([
      { path: 'src/a.ts', newStart: 10, newEnd: 902 },
    ]);
  });

  it('bounds a chunk by characters, not just lines', () => {
    // 300 lines is under the 400-line cap, but at 400 chars each that is
    // 120 000 chars — `read_file` would return only the first 25 000 and
    // report `isTruncated`, silently hiding the rest of the chunk.
    //
    // 日本語
    // 300 行は 400 行の上限未満だが、1 行 400 文字なら 120,000 文字になる — `read_file` は
    // 先頭の 25,000 文字だけを返して `isTruncated` を報告し、チャンクの残りを黙って隠してしまう。
    const long = 'x'.repeat(400);
    const hunkBody = Array.from({ length: 300 }, (_, i) =>
      i % 30 === 0 ? `+f${i}()` : `+  ${long}`,
    );
    // Blank line before each `f<N>()` so a safe split point exists.
    // 安全な分割位置ができるよう、各 `f<N>()` の前を空行にする。
    for (let i = 0; i < hunkBody.length; i += 30) hunkBody[i - 1] &&= '+';
    const diff = [
      'diff --git a/src/wide.ts b/src/wide.ts',
      '--- a/src/wide.ts',
      '+++ b/src/wide.ts',
      `@@ -1,${hunkBody.length} +1,${hunkBody.length} @@`,
      ...hunkBody,
    ].join('\n');

    const plan = buildDiffPlan(diff, 400);
    expect(plan.chunks.length).toBeGreaterThan(1);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);

    const lines = diff.split('\n');
    for (const c of plan.chunks) {
      if (c.oversized) continue;
      const chars = lines
        .slice(c.startLine - 1, c.endLine)
        .reduce((n, l) => n + l.length + 1, 0);
      expect(chars).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
    }
  });

  // 【補足】空の差分ではチャンクなし、行数 0、空のチャンク列は「覆っている」と判定される。
  it('handles an empty diff', () => {
    const plan = buildDiffPlan('', 400);
    expect(plan.chunks).toEqual([]);
    expect(plan.diffLines).toBe(0);
    expect(chunksCoverDiff([], 0)).toBe(true);
  });

  // 【補足】チャンク ID は 1 から始まる連番である（エージェントへの割り当てや受領記録で ID を使うため）。
  it('chunk ids are 1-based and contiguous', () => {
    const diff = fileSection(
      'src/a.ts',
      Array.from(
        { length: 8 },
        (_, i) => [i * 100 + 1, 50] as [number, number],
      ),
    ).join('\n');
    const plan = buildDiffPlan(diff, 120);
    expect(plan.chunks.map((c) => c.id)).toEqual(
      plan.chunks.map((_, i) => i + 1),
    );
  });
});

// 【補足】種類別（source/test/docs/generated）の差分行数の集計。PR の「規模」判定で、テストや
// ドキュメントの大きな差分が本番コードの小さな変更を大きく見せないようにするために使う。
describe('per-kind diff line totals', () => {
  it('splits the diff into source, test, docs, and generated lines', () => {
    const diff = [
      ...fileSection('src/a.ts', [[1, 40]]),
      ...fileSection('src/a.test.ts', [[1, 200]]),
      ...fileSection('docs/guide.md', [[1, 300]]),
      ...fileSection('package-lock.json', [[1, 500]]),
    ].join('\n');

    const plan = buildDiffPlan(diff, 400);
    // Each section is its 4 header lines + 1 hunk header + N body lines.
    // 各節は、ヘッダー 4 行 + ハンクヘッダー 1 行 + 本文 N 行。
    expect(plan.srcDiffLines).toBe(45);
    expect(plan.testDiffLines).toBe(205);
    expect(plan.docsDiffLines).toBe(305);
    expect(plan.generatedDiffLines).toBe(505);
    expect(
      plan.srcDiffLines +
        plan.testDiffLines +
        plan.docsDiffLines +
        plan.generatedDiffLines,
    ).toBe(plan.diffLines);
  });

  it('keeps a docs-heavy PR out of the territory fan-out', () => {
    // A translation PR: 40 source lines, 3 000 lines of prose. Gating on raw
    // size would carve it into territories and spend chunk agents on markdown.
    //
    // 日本語
    // 翻訳 PR: ソース 40 行、文章 3,000 行。生の規模で判断すると担当範囲に分割され、
    // markdown のためにチャンク担当のエージェントを費やしてしまう。
    const diff = [
      ...fileSection('src/a.ts', [[1, 40]]),
      ...fileSection('docs/a.md', [[1, 1500]]),
      ...fileSection('docs/b.md', [[1, 1500]]),
    ].join('\n');
    const plan = buildDiffPlan(diff, 400);
    expect(plan.srcDiffLines).toBeLessThan(500);
    expect(plan.docsDiffLines).toBeGreaterThan(3000);
    // Coverage is unaffected: the prose is still chunked and receipted.
    // 網羅には影響しない: 文章も引き続きチャンクに分けられ、受領記録（receipt）の対象になる。
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
  });

  it('is what separates a small production change from a big test diff', () => {
    // The shape the topology gate exists for: a modest source change shipping
    // a large new test file. Raw diff size says "large"; the risk does not.
    //
    // 日本語
    // トポロジーのゲートが存在する理由となる形: 控えめなソース変更に大きな新規テストファイルが付く。
    // 生の差分の大きさは「大きい」と言うが、リスクはそうではない。
    const diff = [
      ...fileSection('src/a.ts', [[1, 150]]),
      ...fileSection('src/a.test.ts', [[1, 800]]),
    ].join('\n');
    const plan = buildDiffPlan(diff, 400);
    expect(plan.diffLines).toBeGreaterThan(900);
    expect(plan.srcDiffLines).toBeLessThan(500);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
  });
});

// 【補足】chunksCoverDiff() 単体のテスト。チャンク間の隙間、重複、末尾の不足をいずれも false と判定する。
describe('chunksCoverDiff', () => {
  it('rejects a gap', () => {
    expect(
      chunksCoverDiff(
        [
          {
            id: 1,
            startLine: 1,
            endLine: 5,
            lines: 5,
            chars: 0,
            maxLineChars: 0,
            oversized: false,
            files: [],
          },
          {
            id: 2,
            startLine: 7,
            endLine: 9,
            lines: 3,
            chars: 0,
            maxLineChars: 0,
            oversized: false,
            files: [],
          },
        ],
        9,
      ),
    ).toBe(false);
  });

  it('rejects an overlap and a short tail', () => {
    const overlap = [
      {
        id: 1,
        startLine: 1,
        endLine: 5,
        lines: 5,
        chars: 0,
        maxLineChars: 0,
        oversized: false,
        files: [],
      },
      {
        id: 2,
        startLine: 5,
        endLine: 9,
        lines: 5,
        chars: 0,
        maxLineChars: 0,
        oversized: false,
        files: [],
      },
    ];
    expect(chunksCoverDiff(overlap, 9)).toBe(false);
    const short = [
      {
        id: 1,
        startLine: 1,
        endLine: 5,
        lines: 5,
        chars: 0,
        maxLineChars: 0,
        oversized: false,
        files: [],
      },
    ];
    expect(chunksCoverDiff(short, 9)).toBe(false);
  });
});

// 【補足】実際の大きな PR に近い形で、分割結果が妥当な大きさに収まるかを確認する。
describe('real-world shape', () => {
  it('partitions a 5800-line diff into reviewable chunks', () => {
    // Mirrors PR #6457: one 1700-line file dominating, plus small tails.
    // PR #6457 を模したもの: 1700 行のファイルが大半を占め、小さなファイルがいくつか続く。
    const diff = [
      ...fileSection(
        'packages/channels/qqbot/src/QQChannel.ts',
        Array.from(
          { length: 40 },
          (_, i) => [i * 60 + 1, 42] as [number, number],
        ),
      ),
      ...fileSection('packages/channels/qqbot/src/types.ts', [[18, 95]]),
    ].join('\n');
    const plan = buildDiffPlan(diff, 400);
    expect(chunksCoverDiff(plan.chunks, plan.diffLines)).toBe(true);
    expect(plan.chunks.length).toBeGreaterThanOrEqual(4);
    // No chunk approaches the historical Shell preview that motivated this.
    // これを作るきっかけになった、過去の巨大な Shell プレビューに近づくチャンクはない。
    for (const c of plan.chunks) expect(c.lines).toBeLessThanOrEqual(400 + 42);
  });
});

// 【補足】wrapperSignal のテスト。true のとき、ラッパー/プロキシ経由の呼び出しを調べる
// Agent 1e がレビュー担当（roster）に加わる（lib/roster.ts）。判定は lib/diff-plan.ts の
// WRAPPER_SIGNAL_RE を、追加行と変更後のパスに当てて行う。
describe('the wrapper signal — the roster gate for Agent 1e', () => {
  const hunks = (lines: string[]) =>
    [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      `@@ -1,1 +1,${lines.length} @@`,
      ...lines,
    ].join('\n');

  it('is true when an added line names a wrapping type — PascalCase included', () => {
    // Substring, not word-boundary: camelCase carries no boundary between the
    // words, and a wrapping type is usually PascalCase. Map each added line to
    // its signal so a failure names the offending line. Between these lines
    // and the path tests below, every vocabulary word is exercised — dropping
    // any alternative from the regex turns a row false and an assertion red.
    //
    // 日本語
    // 単語境界ではなく部分文字列で照合する: camelCase では単語の間に境界がなく、ラッパー型は
    // たいてい PascalCase だからである。失敗時にどの行が原因か分かるよう、追加行ごとに判定結果を
    // 対応付ける。これらの行と下のパスのテストを合わせると語彙のすべての単語を通るので、
    // 正規表現からどれか 1 つを外すと行が false になり、検証が失敗する。
    const added = [
      '+export class CachedModelProvider implements ModelProvider {',
      '+class RetryDecorator {',
      '+const handler = new Proxy(target, traps);',
      '+def __init__(self, delegate: Client):',
      '+class RetryWrapper implements ModelProvider {',
      '+export class AuthFacade {',
    ];
    const signals = Object.fromEntries(
      added.map((line) => [
        line,
        buildDiffPlan(hunks([' old', line]), 400).wrapperSignal,
      ]),
    );
    expect(signals).toEqual(
      Object.fromEntries(added.map((line) => [line, true])),
    );
  });

  // 【補足】変更行には名前が現れなくても、ファイルパス（github-adapter.ts）にラッパーの語があれば true になる。
  it('is true when a file path names a wrapping type — a MODIFIED wrapper whose changed lines never spell the name', () => {
    const diff = [
      'diff --git a/src/adapters/github-adapter.ts b/src/adapters/github-adapter.ts',
      '--- a/src/adapters/github-adapter.ts',
      '+++ b/src/adapters/github-adapter.ts',
      '@@ -10,1 +10,1 @@',
      '-const timeout = 30;',
      '+const timeout = 60;',
    ].join('\n');
    expect(buildDiffPlan(diff, 400).wrapperSignal).toBe(true);
  });

  it('is false on a diff that touches no wrapping vocabulary', () => {
    expect(
      buildDiffPlan(hunks([' old', '+const x = 1;']), 400).wrapperSignal,
    ).toBe(false);
    // Bare `cache` is deliberately out of the vocabulary — too common an
    // ordinary identifier for the gate to stay a gate.
    //
    // 日本語
    // 単独の `cache` はあえて語彙から外している — 普通の識別子としてありふれすぎて、
    // ゲートがゲートとして機能しなくなるため。
    expect(
      buildDiffPlan(hunks([' old', '+this.cache.set(key, value);']), 400)
        .wrapperSignal,
    ).toBe(false);
  });

  // 【補足】削除行や文脈行は対象外 — 差分が「書き込む」内容だけがラッパーを追加しうる。
  it('ignores removed and context lines — only what the diff WRITES can add a wrapper', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,1 @@',
      ' class OldDecorator {',
      '-const removed = new Proxy(t, h);',
      '+const kept = 1;',
    ].join('\n');
    expect(buildDiffPlan(diff, 400).wrapperSignal).toBe(false);
  });

  // 【補足】複数ファイルのうち 1 つでも該当すれば、差分全体として true になる。
  it('aggregates across files — one signalling file among many is enough', () => {
    const diff = [
      ...fileSection('src/plain.ts', [[1, 3]]),
      'diff --git a/src/caching-layer.ts b/src/caching-layer.ts',
      '--- a/src/caching-layer.ts',
      '+++ b/src/caching-layer.ts',
      '@@ -1,1 +1,1 @@',
      '+export class CachingLayer {}',
    ].join('\n');
    expect(buildDiffPlan(diff, 400).wrapperSignal).toBe(true);
  });

  it('signals on the refined path when the header guess diverges', () => {
    // Pins WHEN the path check runs: only after `+++` / `rename to` refine the
    // header's guess. `splitHeaderPaths` splits at the LAST ` b/` and lands on
    // `plain.ts` — no vocabulary match — while the refined path carries it.
    // Moving the check up to the raw `diff --git` header computes false here,
    // and Agent 1e silently leaves the roster on exactly this shape.
    //
    // 日本語
    // パスの検査をいつ行うかを固定する: `+++` / `rename to` でヘッダーからの推測を補正した後だけ。
    // `splitHeaderPaths` は最後の ` b/` で分割して `plain.ts`（語彙に一致しない）を得るが、
    // 補正後のパスには語彙が含まれる。検査を生の `diff --git` ヘッダーの段階に移すとここで false になり、
    // まさにこの形で Agent 1e が黙って担当から外れてしまう。
    const diff = [
      'diff --git a/src/old.ts b/src/wrapper b/plain.ts',
      '--- a/src/old.ts',
      '+++ b/src/wrapper b/plain.ts',
      'rename to src/wrapper b/plain.ts',
      '@@ -1,1 +1,1 @@',
      '+const x = 1;',
    ].join('\n');
    expect(buildDiffPlan(diff, 400).wrapperSignal).toBe(true);
  });
});
