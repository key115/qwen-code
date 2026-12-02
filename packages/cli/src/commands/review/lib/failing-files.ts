/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Which test FILES a runner named as failing, out of one command's output.
//
// Lives here, not in `test-delta`, because both sides of the delta need it and
// they parse at different moments: the base rerun parses its own raw output,
// and `build-test` must parse the PR side's output BEFORE `trimOutput` bounds
// the report (measured on a live review of PR #9113: a `packages/core` suite
// whose summary said `Test Files 11 failed` reached `test-delta` with exactly
// one FAIL line surviving the trim, so ten failing files could be neither
// measured as pre-existing nor attributed to the PR).
// 一つのコマンドの出力から、テストランナーが失敗として挙げたファイルを抽出する。
// 差分比較の両側で異なる時点に解析が必要なので test-delta ではなくここに置く。
// ベースを再実行する側は自身の生の出力を解析し、PR 側は `build-test` がレポートを `trimOutput` で短くする前に解析する。
// PR #9113 の実測では packages/core の要約に「Test Files 11 failed」とあっても、短縮後に test-delta へ届いた FAIL 行は一件だけで、残り十件が既存の失敗か PR によるものか調べられなかった。

// 【補足】このファイルの役割: テスト実行ログ（文字列）から失敗したテストファイル名の一覧を取り出す純粋関数群。
// - 呼び出し元: packages/cli/src/commands/review/build-test.ts（PR 側の生ログを解析）、
//   test-delta.ts（ベース側の再実行ログを解析し、PR 側と突き合わせて「PR で新たに壊れたテスト」を判定）
// - test-delta.ts は failingFilesOf / relativeToRoot を再エクスポートしている。
// 戻り値は `プロジェクト名::ルート相対パス` 形式（プロジェクト名がなければパスのみ）の昇順配列。
// 下の ANSI_SGR_RE は端末の色付けエスケープシーケンス（例: `ESC[31m`）を除去するための正規表現。

// eslint-disable-next-line no-control-regex -- ESC is the character under test
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

/**
 * Test files a runner named as failing, out of one command's output.
 *
 * Two shapes cover vitest and jest, the runners build-test drives:
 * `FAIL  src/x.test.ts > name` (both, in the failure section) and vitest's
 * per-file `❯ src/x.test.ts (12 tests | 3 failed)` progress line. Matching is
 * on the path token, so a `FAIL` line whose path was truncated mid-token by
 * output trimming simply does not match — an unparsed failure surfaces as a
 * count mismatch in the caller's disclosure, never as an invented path.
 */
// 一回のコマンド出力でランナーが失敗と示したテストファイルを取り出す。
// build-test が扱う Vitest と Jest の失敗欄の `FAIL  src/x.test.ts > name`、および Vitest のファイル単位の進捗行 `❯ src/x.test.ts (12 tests | 3 failed)` に対応する。
// パスを一つのトークンとして照合するため、途中で切れた FAIL 行のパスは採用しない。
// 解析できない失敗は呼び出し側で件数の不一致として明示し、架空のパスを作らない。
export function failingFilesOf(output: string, root = ''): string[] {
  const text = output.replace(ANSI_SGR_RE, '');
  const files = new Set<string>();
  const re =
    // `\\` and `:` in the path class: a Windows runner prints
    // `FAIL  C:\\repo\\src\\x.test.ts`, which the POSIX-only class missed —
    // and a missed parse is an unattributed failure, not a loud error.
    // Windows のランナーが `FAIL  C:\\repo\\src\\x.test.ts` のように出力するため、許可するパス文字にはバックスラッシュとコロンを含める。
    // POSIX だけに合わせると、エラーを出さずに失敗ファイルの特定を取りこぼしてしまう。
    /(?:^|\s)(?:FAIL\s+|❯\s+)(?:\|([^|]+)\|\s+)?([\w@.:\\/-]+\.(?:test|spec)\.[cm]?[jt]sx?)\b([^\n]*)/gm;

  // 【補足】正規表現のキャプチャグループ:
  //   m[1] = Vitest のプロジェクト名（`|core|` のような縦棒囲みトークン、任意）
  //   m[2] = テストファイルのパス（`.test.ts` / `.spec.tsx` 等で終わるもの）
  //   m[3] = パスの後ろの行末まで（`❯` 行で "failed" を含むか判定するのに使う）
  // `g` フラグ付き RegExp の exec() は lastIndex を進めながら次の一致を返し、尽きると null を返す。
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    // The `❯` progress line lists every file; only a failing one counts.
    // `❯` の進捗行にはすべてのファイルが並ぶので、失敗したものだけを数える。
    if (m[0].trimStart().startsWith('❯') && !/failed/.test(m[3] ?? ''))
      continue;
    // ROOT-RELATIVE, and keyed by project. The two sides run in DIFFERENT
    // roots (the PR worktree and the base tree), so comparing absolute paths
    // verbatim made every pre-existing failure a fabricated netNew. The vitest
    // project token is part of the identity too: dropping it collapsed
    // same-named files across workspaces, suppressing a real Critical as a
    // "measurement" — the worse of the two failure directions.
    // プロジェクトごとに、各ルートを基準とする相対パスで識別する。
    // PR の作業ツリーとベースツリーは異なる場所にあるため、絶対パスをそのまま比べると既存の失敗まですべて新規と誤判定していた。
    // Vitest のプロジェクト名も含めないと、複数ワークスペースの同名ファイルが一つになり、実際の Critical 指摘を測定結果の扱いで取り落とすため、こちらの誤りの方が深刻である。
    files.add(`${m[1] ? `${m[1].trim()}::` : ''}${relativeToRoot(m[2], root)}`);
  }
  return [...files].sort();
}

/** Strip the run's own root (and any leading `./`) so the two sides compare. */
// 現在の実行のルートと、先頭の `./` があればそれも取り除き、両側のパスを比較できるようにする。
export function relativeToRoot(file: string, root: string): string {
  const norm = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '');
  const f = norm(file);
  const r = root ? norm(root) : '';
  const rel = r && f.startsWith(`${r}/`) ? f.slice(r.length + 1) : f;
  return rel.replace(/^\.\//, '');
}
