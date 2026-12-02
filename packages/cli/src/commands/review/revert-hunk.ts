/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review revert-hunk`: take ONE hunk of the diff back out of a tree, so
// "is this change load-bearing?" can be measured instead of argued.
//
// The probe answers "does the PR's code exhibit the claimed behaviour", and
// the A/B answers "did the base behave differently". Between them sits a
// question both leave open: whether EACH change in the diff is needed for the
// behaviour the PR claims — the fix that is really two fixes and only one is
// exercised, the hunk that is dead weight, the "refactor" hunk a fix rode in
// on. Maintainer verification answers it the same way every time: revert
// exactly one hunk, re-run the probe that the intact tree passes, and watch
// whether the behaviour reverts with it. The probe pair (intact vs reverted)
// is the witness; a hunk whose revert flips nothing is either not load-bearing
// or the probe is too weak to see it — both worth knowing before an Approve.
//
// The judgment half — WHICH probe to run and what its flip means — stays with
// the verifier. What was hand-done every time, and hand-done wrongly, is the
// mechanical half: extracting hunk N of file F out of a unified diff. By-hand
// extraction means sed ranges over a 5 000-line diff file, and a range that is
// off by one line silently produces a DIFFERENT mutation than the one the
// report claims was tested — the transcription failure this skill has measured
// in every place a hand copies what a command could carry. So this command
// owns: enumerating the diff's hunks under stable ids, extracting one verbatim
// (its file headers and its `\ No newline` markers with it), and applying it
// in REVERSE via git's own patch engine — never a reimplementation of it.
//
// Two facts the report states rather than papering over:
//  - A hunk that will not revert independently (its context overlaps another
//    hunk's edits) is a FACT about the diff's internal coupling, not a failure:
//    "hunk 3 depends on hunk 1" is itself evidence about what is load-bearing.
//  - The tree this runs in should be the verifier's own scratch tree. The
//    command does not know where the shared review worktree is, so it cannot
//    refuse it — but a revert left in the shared tree is exactly the #9207
//    residue class, which is why the brief sends every mutation here through
//    `scratch-tree` first.
//
// 日本語
// `qwen review revert-hunk`: 差分の「1 つの」ハンクだけをツリーから取り除き、「この変更は本当に効いているか
// （load-bearing か）」を議論ではなく測定で答えられるようにする。
//
// プローブは「PR のコードは主張された挙動を示すか」に答え、A/B は「ベースは異なる挙動をしたか」に答える。その間に、
// どちらも答えない問いがある: 差分の「各」変更が PR の主張する挙動に必要かどうか。実は 2 つの修正で片方しか
// 試されていない修正、無駄な重しになっているハンク、修正が紛れ込んだ「リファクタリング」のハンクなどである。
// メンテナーの検証はこれに毎回同じ方法で答える: ハンクをちょうど 1 つ戻し、無傷のツリーで通るプローブを再実行し、
// 挙動も一緒に戻るかを見る。プローブの組（無傷 vs 戻した状態）が証拠である。戻しても何も反転しないハンクは、
// 効いていないか、プローブが弱すぎて見えないかのどちらかで、どちらも Approve 前に知る価値がある。
//
// 判断の半分（「どの」プローブを走らせ、その反転が何を意味するか）は検証役に残す。毎回手作業で行われ、しかも
// 間違えられていたのは機械的な半分、つまり unified diff からファイル F のハンク N を取り出す作業である。
// 手作業での抽出は 5 000 行の差分ファイルに対する sed の範囲指定を意味し、1 行ずれた範囲は、レポートがテストしたと
// 主張するものとは「別の」変異を黙って作り出す。これは、コマンドが運べるものを手で写すあらゆる箇所でこのスキルが
// 計測してきた転記ミスである。そこでこのコマンドが受け持つのは: 差分のハンクを安定した ID で列挙すること、
// 1 つを逐語的に（ファイルヘッダーと `\ No newline` マーカーごと）抽出すること、そして git 自身のパッチエンジンで
// それを「逆向きに」適用すること（再実装は決してしない）。
//
// レポートが取り繕わずに述べる 2 つの事実:
//  - 独立して戻せないハンク（そのコンテキストが別のハンクの編集と重なる）は、失敗ではなく差分内部の結合についての
//    「事実」である。「ハンク 3 はハンク 1 に依存する」こと自体が、何が効いているかの証拠になる。
//  - これを実行するツリーは検証役自身のスクラッチツリーであるべきだ。コマンドは共有のレビュー用ワークツリーが
//    どこにあるかを知らないので拒否できないが、共有ツリーに残された差し戻しはまさに #9207 の残骸の類である。
//    だからブリーフは、ここでのあらゆる変異をまず `scratch-tree` に通すよう指示している。
//
// 【補足】このファイルの役割: `qwen review revert-hunk` サブコマンドの実装（review.ts で登録）。
// レビューの検証役エージェントが、スクラッチツリー（scratch-tree.ts が用意）で「このハンクを戻すとテスト等の
// プローブ結果が変わるか」を調べるために使う。
// 終了コードの意味が設計の中心:
//   0 = 戻した（applied: true）/ --list 成功
//   1 = 本物の拒否（ハンクが他と結合していて独立に戻せない、またはツリーが既に変異済み）= 差分についての事実
//   2 = 呼び出しやハーネスの問題（引数誤り、git が動かない、危険な差分形式など）= 直してから再実行すべきもの
// 1 と 2 を取り違えると、呼び出し側スクリプトがハーネスの失敗を「差分の結合」という事実として記録してしまうので、
// コード全体が「疑わしいものはすべて 2（harnessFailure）に分類する」方向で書かれている。
// 関連: ./lib/diff-plan.ts（差分の解析）、./lib/worktree.ts（gitfile・リンクの信頼検査）、./scratch-tree.ts。

import type { CommandModule } from 'yargs';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { DiffFile } from './lib/diff-plan.js';
import {
  parseDiff,
  cleanPath,
  unquote,
  stripHeaderTimestamp,
} from './lib/diff-plan.js';
import {
  redirectedAncestor,
  sanitizedGitEnv,
  untrustedGitfile,
} from './lib/worktree.js';
import { assertWritableOutPath, REVIEW_TMP_DIR } from './lib/paths.js';
import {
  ignoreBrokenPipe,
  writeStdoutLineSafe,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';

/** One enumerable hunk, under the id `--hunk` accepts. （列挙可能なハンク 1 つ。`--hunk` が受け付ける ID 付き） */
export interface HunkEntry {
  /** `<new-side path>:<n>`, n 1-based within the file. The selector. （`<新側のパス>:<n>`。n はファイル内で 1 始まり。選択子として使う） */
  id: string;
  path: string;
  n: number;
  /** The `@@ ...` header line, verbatim — enough to recognise the hunk. （`@@ ...` ヘッダー行をそのまま。ハンクを見分けるのに十分） */
  header: string;
  addedLines: number;
  removedLines: number;
}

// 【補足】runRevertHunk の結果。stdout に JSON で出力され、handler が applied / harnessFailure から終了コードを決める。
export interface RevertHunkReport {
  /** True when the reverse patch is IN the tree — the only state worth probing. （逆パッチがツリーに「入っている」とき true。プローブする価値があるのはこの状態だけ） */
  applied: boolean;
  hunk?: HunkEntry;
  /**
   * git's own refusal text when the hunk does not apply in reverse. Coupling
   * to another hunk's edits is the common cause; a tree already mutated at the
   * same lines is the other. Either way the tree is UNCHANGED — `--check`
   * runs first, so a refused revert never half-applies.
   *
   * 日本語
   * ハンクが逆向きに適用できないときの git 自身の拒否メッセージ。よくある原因は別のハンクの編集との結合で、
   * もう 1 つは同じ行が既に変異しているツリーである。いずれにせよツリーは「変更されない」。`--check` が先に走るので、
   * 拒否された差し戻しが中途半端に適用されることはない。
   */
  conflict?: string;
  /**
   * True when `applied` is false because the HARNESS failed (git unrunnable
   * in --tree, killed, or `fatal:`), or because the INVOCATION was
   * repairable (a bad selector, a hunk that does not exist, an unsupported
   * diff prefix) — neither is the genuine coupling refusal exit 1 is for.
   * The handler maps it to exit 2 (repair the invocation / harness), never
   * exit 1 (a refusal a calling script records as a coupling fact).
   *
   * 日本語
   * `applied` が false である理由が、ハーネスの失敗（--tree で git が実行できない、kill された、`fatal:`）か、
   * 修正可能な呼び出し（不正な選択子、存在しないハンク、未対応の差分プレフィックス）である場合に true。どちらも
   * exit 1 が想定する本物の結合による拒否ではない。handler はこれを exit 2（呼び出し／ハーネスを直す）に対応付け、
   * exit 1（呼び出し側スクリプトが結合の事実として記録する拒否）には決してしない。
   */
  harnessFailure?: boolean;
  /** What happened, one line, rendered to the verifier verbatim. （何が起きたかの 1 行説明。検証役にそのまま表示される） */
  note: string;
}

/**
 * The 1-based line of a hunk's LAST body line, bounded by the `@@ -a,b +c,d @@`
 * header's declared old/new line counts rather than by `parseDiff`'s range.
 *
 * parseDiff leaves the final hunk's range open to EOF, so for a single-commit
 * `git format-patch -1 --stdout` capture (in scope for arbitrary `--diff`) the
 * mbox signature trailer (`-- \n<version>\n`) falls inside `[diffStart,
 * diffEnd]`. Its `-- ` line's first byte is `-`, so a raw scan counts it as a
 * removed line (fabricating `removedLines`) and a raw slice appends the trailer
 * bytes to the extracted patch. Consuming exactly the header's declared counts
 * stops at the last real body line instead. Falls back to `diffEnd` when the
 * header is unparseable, so a malformed header never regresses behaviour.
 *
 * 日本語
 * ハンク本体の「最後の」行の行番号（1 始まり）。`parseDiff` の範囲ではなく、`@@ -a,b +c,d @@` ヘッダーが宣言する
 * 旧側／新側の行数で境界を決める。
 *
 * parseDiff は最後のハンクの範囲を EOF まで開いたままにするので、単一コミットの `git format-patch -1 --stdout` で
 * 取得した差分（任意の `--diff` として受け付ける対象）では、mbox の署名トレーラー（`-- \n<version>\n`）が
 * `[diffStart, diffEnd]` の内側に入る。その `-- ` 行の最初のバイトは `-` なので、素朴に走査すると削除行として数え
 * （`removedLines` を捏造）、素朴に切り出すと抽出したパッチの末尾にトレーラーのバイトが付く。ヘッダーが宣言した
 * 行数ちょうどを消費すれば、最後の本当の本体行で止まる。ヘッダーが解析できないときは `diffEnd` に戻るので、
 * 壊れたヘッダーで挙動が後退することはない。
 * 【補足】例: `@@ -10,3 +10,4 @@` なら旧側 3 行・新側 4 行分を消費する。行頭が ' ' なら両方、'-' なら旧側、
 * '+' なら新側を 1 つ減らす。`,b` が省略された場合の行数は 1。
 */
function hunkBodyEnd(
  lines: string[],
  hunk: { diffStart: number; diffEnd: number },
): number {
  const header = lines[hunk.diffStart - 1] ?? '';
  const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(header);
  if (!m) return hunk.diffEnd;
  let oldRem = m[1] === undefined ? 1 : Number(m[1]);
  let newRem = m[2] === undefined ? 1 : Number(m[2]);
  let ln = hunk.diffStart; // the `@@` line; the body begins at +1 （`@@` 行。本体はその次の行から）
  while ((oldRem > 0 || newRem > 0) && ln < hunk.diffEnd) {
    ln++;
    const body = lines[ln - 1];
    const c = body?.[0];
    // `body === ''`: under `diff.suppressBlankEmpty` git emits a blank context
    // line as a physically EMPTY record. `parseDiff` counts it as context and
    // git's own patch engine accepts it, so the body must not end at it — a
    // truncation there leaves the `@@` header's declared counts unmatched and
    // `git apply -R --check` fails with `corrupt patch`, misread as a tree or
    // harness problem.
    // `body === ''`: `diff.suppressBlankEmpty` の下では、git は空のコンテキスト行を物理的に「空の」行として出力する。
    // `parseDiff` はそれをコンテキストとして数え、git 自身のパッチエンジンも受け付けるので、本体をそこで終わらせては
    // ならない。そこで切ると `@@` ヘッダーが宣言した行数と合わなくなり、`git apply -R --check` が `corrupt patch` で失敗して、
    // ツリーやハーネスの問題と誤読される。
    if (c === ' ' || body === '') {
      oldRem--;
      newRem--;
    } else if (c === '-') oldRem--;
    else if (c === '+') newRem--;
    else if (c === '\\') {
      // `\ No newline at end of file` — a marker on the previous line, consumes
      // neither side.
      // `\ No newline at end of file` は直前の行に付くマーカーで、どちらの側も消費しない。
    } else break; // a trailer or anything else is past the hunk body. （トレーラーやその他の行はハンク本体の外）
  }
  // A `\ No newline at end of file` marker for the LAST counted line trails it,
  // after both counts have reached zero; absorb any such marker line so it
  // stays with the hunk (the format-patch trailer starts with `-`, not `\`, so
  // it is never re-absorbed here).
  // 最後に数えた行に対する `\ No newline at end of file` マーカーは、両方の行数が 0 になった後に続く。そうしたマーカー行は
  // 取り込んでハンクに残す（format-patch のトレーラーは `\` ではなく `-` で始まるので、ここで再び取り込まれることはない）。
  while (ln < hunk.diffEnd && lines[ln]?.[0] === '\\') ln++;
  return ln;
}

/**
 * Enumerate the diff's hunks. Binary and mode-only sections carry none and
 * are simply absent — there is nothing of theirs to revert.
 *
 * 日本語
 * 差分のハンクを列挙する。バイナリやモード変更だけのセクションはハンクを持たないので単に現れない。戻すものが無いからである。
 * 【補足】`--list` の結果として使われ、ID は `<path>:<ファイル内の通し番号>`。runRevertHunk でもハンク情報の取得に使う。
 */
export function listHunks(diffText: string): HunkEntry[] {
  const lines = diffText.split('\n');
  const { files } = parseDiff(diffText);
  const out: HunkEntry[] = [];
  for (const f of files) {
    f.hunks.forEach((h, i) => {
      let added = 0;
      let removed = 0;
      // Body starts after the `@@` line, bounded by the header's declared
      // counts (see `hunkBodyEnd`) so a format-patch signature trailer inside
      // the final hunk's open range is not miscounted as a removed line.
      // 本体は `@@` 行の後から始まり、ヘッダーが宣言した行数で区切る（`hunkBodyEnd` 参照）。こうして最後のハンクの
      // 開いた範囲に入った format-patch の署名トレーラーを削除行と数え間違えない。
      const end = hunkBodyEnd(lines, h);
      for (let ln = h.diffStart + 1; ln <= end; ln++) {
        const c = lines[ln - 1]?.[0];
        if (c === '+') added++;
        else if (c === '-') removed++;
      }
      out.push({
        id: `${f.path}:${i + 1}`,
        path: f.path,
        n: i + 1,
        header: lines[h.diffStart - 1] ?? '',
        addedLines: added,
        removedLines: removed,
      });
    });
  }
  return out;
}

/**
 * File-level header metadata that must NOT ride into a single-hunk patch.
 * `git apply -R` re-executes whatever the header carries alongside the one
 * selected hunk: rename lines rewind the RENAME (the tree ends with the file
 * at its old path while the report claims a content revert at the new one),
 * and mode lines flip the permission bits. Both are mutations different from
 * the one the report names — the harness-fabricated kind. `deleted file
 * mode` / `new file mode` stay: they ARE the content semantics of a
 * deletion/creation section, which cannot also be a rename.
 *
 * 日本語
 * 単一ハンクのパッチに持ち込んでは「ならない」ファイル単位のヘッダーメタデータ。`git apply -R` は、選んだ 1 つの
 * ハンクと一緒にヘッダーが持つものを何でも再実行する: rename の行はリネームを巻き戻し（レポートは新しいパスでの
 * 内容の差し戻しを主張するのに、ツリーではファイルが古いパスに戻る）、mode の行はパーミッションのビットを反転する。
 * どちらもレポートが名指しする変異とは別のもので、ハーネスが捏造する類の変異である。`deleted file mode` /
 * `new file mode` は残す: それらは削除／作成セクションの内容の意味そのものであり、そうしたセクションは同時にリネームではありえない。
 */
const FILE_LEVEL_METADATA_RE =
  /^(?:similarity index |dissimilarity index |rename from |rename to |copy from |copy to |old mode |new mode )/;

/**
 * Extract hunk `n` (1-based) of `file` as a minimal, self-contained patch:
 * the file's header block, then the hunk verbatim. The HUNK is verbatim on
 * purpose — the `@@` line numbers, the context, and any `\ No newline at end
 * of file` marker inside its range all survive, so what git applies is what
 * the diff says. The HEADER is filtered: file-level rename/mode metadata is
 * dropped (see `FILE_LEVEL_METADATA_RE`), and for a renamed file the
 * `diff --git` / `---` lines are rewritten to the new-side path, so the
 * reverse patch is a pure content revert at the file's current location.
 *
 * 日本語
 * `file` のハンク `n`（1 始まり）を、最小限で自己完結したパッチとして抽出する: ファイルのヘッダーブロック、
 * 続いてハンクをそのまま。ハンクを逐語的にするのは意図的で、`@@` 行の行番号、コンテキスト、範囲内の
 * `\ No newline at end of file` マーカーがすべて残るので、git が適用するものは差分が述べるとおりになる。
 * ヘッダーはフィルタする: ファイル単位の rename/mode メタデータは落とし（`FILE_LEVEL_METADATA_RE` 参照）、
 * リネームされたファイルでは `diff --git` / `---` 行を新側のパスに書き換える。こうして逆パッチは、ファイルの
 * 現在の場所での純粋な内容の差し戻しになる。
 */
export function extractHunkPatch(
  diffText: string,
  file: DiffFile,
  n: number,
): string {
  const lines = diffText.split('\n');
  const hunk = file.hunks[n - 1];
  const rawHeader = lines.slice(
    file.diffStart - 1,
    file.hunks[0].diffStart - 1,
  );
  let header = rawHeader.filter((l) => !FILE_LEVEL_METADATA_RE.test(l));
  // A rename-with-edits OR copy-with-edits section names the OLD path in
  // `diff --git`'s first token and in `---`. With the rename/copy lines
  // stripped those tokens would send `git apply -R` to move the file back —
  // a mutation different from the one the report names. So whenever the two
  // sides genuinely disagree, both old-side tokens are rewritten from the
  // `+++` token — taken verbatim, quoting and all, because re-quoting a
  // C-quoted path by hand is exactly the transcription this command exists
  // to avoid. Keyed on the TOKENS disagreeing, not on `renameFrom`: parseDiff
  // sets that from `rename from` lines only, and a copy section (git emits
  // them under copy detection, which arbitrary --diff inputs may carry) has
  // the same two-path shape with `copy from`/`copy to` instead. Creations
  // and deletions keep their `/dev/null` side untouched — neither token
  // carries an a/-and-b/ pair there, so the guard below skips them.
  //
  // 日本語
  // 編集を伴うリネームまたはコピーのセクションは、`diff --git` の最初のトークンと `---` で「古い」パスを名指しする。
  // rename/copy の行を取り除くと、それらのトークンにより `git apply -R` がファイルを元の場所へ移動してしまう。
  // これはレポートが名指しするのとは別の変異である。そこで両側が本当に食い違うときは、古い側の 2 つのトークンを
  // `+++` のトークンから書き換える。引用符も含めてそのまま使う。C 形式で引用されたパスを手で引用し直すのは、
  // まさにこのコマンドが避けるために存在する転記作業だからである。判定は `renameFrom` ではなくトークンの食い違いで行う:
  // parseDiff はそれを `rename from` 行からしか設定せず、コピーのセクション（git はコピー検出時に出力し、任意の --diff
  // 入力はそれを含みうる）は、`copy from`/`copy to` を持つ同じ 2 パスの形だからである。作成と削除は `/dev/null` 側を
  // 触らずに残す。そこではどちらのトークンも a/ と b/ の組を持たないので、下の防御はそれらを飛ばす。
  const isMoveOrCopy =
    file.renameFrom !== undefined ||
    rawHeader.some(
      (l) => l.startsWith('copy from ') || l.startsWith('rename from '),
    );
  const plusLine = header.find((l) => l.startsWith('+++ '));
  if (isMoveOrCopy && plusLine !== undefined) {
    // Only reached for a move/copy the guard already confirmed uses standard
    // a/ b/ (or "a/ "b/) prefixes, so the `"a/`-assuming slice is safe. A
    // plain edit never enters here: git's own -p1 strips the one prefix
    // component, so old and new resolve to the same file untouched.
    // ここに来るのは、防御が標準の a/ b/（または "a/ "b/）プレフィックスを使うと既に確認した移動／コピーだけなので、
    // `"a/` を前提とした切り出しは安全である。通常の編集はここに入らない: git 自身の -p1 がプレフィックスの要素を 1 つ
    // 取り除くので、旧側と新側はそのままで同じファイルに解決される。
    const bTok = stripHeaderTimestamp(plusLine.slice(4));
    const aTok = bTok.startsWith('"')
      ? `"a/${bTok.slice(3)}`
      : `a/${bTok.slice(2)}`;
    header = header.map((l) => {
      if (l.startsWith('diff --git ')) return `diff --git ${aTok} ${bTok}`;
      if (l.startsWith('--- ')) return `--- ${aTok}`;
      return l;
    });
  }
  // Bound by the header's declared counts, not parseDiff's open range, so a
  // format-patch mbox trailer inside the final hunk is never appended to the
  // patch git applies (see `hunkBodyEnd`).
  // parseDiff の開いた範囲ではなくヘッダーが宣言した行数で区切るので、最後のハンク内の format-patch の mbox
  // トレーラーが git の適用するパッチに付け加えられることはない（`hunkBodyEnd` 参照）。
  const body = lines.slice(hunk.diffStart - 1, hunkBodyEnd(lines, hunk));
  return `${[...header, ...body].join('\n')}\n`;
}

/**
 * Whether this section is a rename/copy whose prefixes we cannot rewrite.
 *
 * The rewrite above turns the old-side tokens into the new path with a
 * standard `a/` prefix, which only works when the tokens carry `a/`/`b/` (or
 * quoted). A diff captured with `--src-prefix`/`--dst-prefix` or `--no-prefix`
 * has the SAME two-path shape but unstrippable tokens, so the rename metadata
 * would be gone and the rewrite skipped — `git apply -R` would then move the
 * file back while the report claims a content revert. The pipeline's own
 * captures always use default prefixes; a non-standard one arrives only
 * through arbitrary `--diff`, and refusing it is safe where mutating is not.
 *
 * This is a SYNTACTIC first-filter — it catches prefixes that do not even look
 * like `a/`/`b/` (`--src-prefix=old/`, crossed prefixes, bare `--no-prefix`
 * tokens) cheaply, before any apply. It CANNOT catch a `--no-prefix` /
 * `--src-prefix=a/…` capture whose literal paths merely begin `a/`/`b/`: those
 * are indistinguishable from default prefixes by token shape alone. The
 * correctness backstop for that class is grounded in the TREE, not the token —
 * `runRevertHunk` reclassifies a `--check` failure as a harness fact (exit 2)
 * whenever git's own `-p1` target does not exist in the tree.
 *
 * 日本語
 * このセクションが、プレフィックスを書き換えられないリネーム／コピーかどうか。
 *
 * 上の書き換えは古い側のトークンを標準の `a/` プレフィックス付きの新しいパスに変えるが、それはトークンが `a/`/`b/`
 * （または引用付き）を持つときにしか機能しない。`--src-prefix`/`--dst-prefix` や `--no-prefix` で取得した差分は、
 * 「同じ」2 パスの形だがプレフィックスを取り除けないトークンを持つので、リネームのメタデータは消え、書き換えは
 * 飛ばされる。すると `git apply -R` はファイルを元の場所へ移動させ、レポートは内容の差し戻しを主張する。
 * パイプライン自身の取得は常に既定のプレフィックスを使う。非標準のものは任意の `--diff` 経由でしか来ず、
 * 変異させるのが安全でない場面で拒否するのは安全である。
 *
 * これは「構文的な」一次フィルタで、`a/`/`b/` にすら見えないプレフィックス（`--src-prefix=old/`、入れ違いの
 * プレフィックス、素の `--no-prefix` トークン）を、適用前に安価に捕まえる。リテラルのパスがたまたま `a/`/`b/` で
 * 始まる `--no-prefix` / `--src-prefix=a/…` の取得は捕まえ「られない」: トークンの形だけでは既定のプレフィックスと
 * 区別できないからである。その類に対する正しさの最後の砦は、トークンではなく「ツリー」に根拠を置く:
 * `runRevertHunk` は、git 自身の `-p1` の対象がツリーに存在しないとき、`--check` の失敗をハーネスの事実（exit 2）に再分類する。
 * 【補足】戻り値は拒否理由の文字列（安全でない場合）か null（安全な場合）。
 */
export function sectionUnsafeToRevert(
  diffText: string,
  file: DiffFile,
): string | null {
  const lines = diffText.split('\n');
  const header = lines.slice(file.diffStart - 1, file.hunks[0].diffStart - 1);
  // Timestamp-stripped (`diff -u` puts `\t<mtime>` after the path; git's own
  // parser truncates there), so a pair of identical paths with differing
  // mtimes is not misread as two different paths.
  // タイムスタンプを取り除く（`diff -u` はパスの後に `\t<mtime>` を付け、git 自身のパーサーもそこで切る）。
  // こうして mtime だけが異なる同一パスの組を、異なる 2 つのパスと誤読しない。
  const tok = (pfx: string) =>
    stripHeaderTimestamp(
      header.find((l) => l.startsWith(pfx))?.slice(pfx.length) ?? '',
    );
  const minus = tok('--- ');
  const plus = tok('+++ ');
  // An empty header token means a binary/mode-only section this command
  // already refuses for lacking hunks — not this gate's concern.
  // ヘッダーのトークンが空なのは、ハンクが無いためにこのコマンドが既に拒否しているバイナリ／モードのみのセクションで、
  // このゲートの関心事ではない。
  if (minus === '' || plus === '') return null;
  // The `diff --git` line is the one header git ALWAYS prefixes with a/ b/
  // under default settings, regardless of which side is /dev/null: a creation
  // reads `diff --git a/new b/new`, a deletion `diff --git a/old b/old`. Under
  // --no-prefix the same lines carry the literal paths — `diff --git b/new
  // b/new` for a file under a top-level `b/` dir — so requiring the first
  // token to open with `a/` and a later token with ` b/` refuses the
  // creation/deletion entrances whose `---`/`+++` tokens alone are
  // indistinguishable from default prefixes (`--- /dev/null` satisfies the
  // old-side check for any capture). Tolerant of spaces in paths on purpose:
  // it only asks for the two prefix markers, not a full tokenization.
  //
  // 日本語
  // `diff --git` 行は、既定の設定ではどちらの側が /dev/null であっても git が「常に」a/ b/ を付けるヘッダーである:
  // 作成は `diff --git a/new b/new`、削除は `diff --git a/old b/old` となる。--no-prefix ではこれらの行がリテラルの
  // パスを持つ（トップレベルの `b/` ディレクトリ下のファイルなら `diff --git b/new b/new`）。そこで最初のトークンが
  // `a/` で始まり、後のトークンが ` b/` を含むことを要求すると、`---`/`+++` のトークンだけでは既定のプレフィックスと
  // 区別できない作成／削除の入口を拒否できる（`--- /dev/null` はどんな取得でも古い側の検査を満たしてしまう）。
  // パス中の空白は意図的に許容する: 2 つのプレフィックスの印を求めるだけで、完全なトークン分割はしない。
  const gitLine = header.find((l) => l.startsWith('diff --git ')) ?? '';
  if (gitLine !== '') {
    const rest = gitLine.slice('diff --git '.length);
    const firstOk = rest.startsWith('a/') || rest.startsWith('"a/');
    const secondOk = rest.includes(' b/') || rest.includes(' "b/');
    if (!firstOk || !secondOk) {
      return `hunk sits in a section whose \`diff --git\` header does not carry git's standard a/ b/ prefixes (got ${JSON.stringify(gitLine)}) — a --no-prefix or custom-prefix capture whose ---/+++ tokens merely look standard. This command assumes default prefixes at every layer. Recapture with default prefixes (drop --src-prefix/--dst-prefix/--no-prefix).`;
    }
  }
  // The command assumes git's DEFAULT prefixes at every layer (parseDiff
  // strips a/ b/, extractHunkPatch rewrites with them, git apply -R uses
  // -p1). The old side must be `a/…` and the new side `b/…` (quoted or
  // /dev/null variants included). This rejects --src-prefix / --dst-prefix,
  // --no-prefix (whose bare or a/-only tokens read as non-standard), crossed
  // prefixes, and a top-level directory literally named a or b under
  // --no-prefix (the +++ then lacks its b/).
  // このコマンドはあらゆる層で git の「既定の」プレフィックスを前提にする（parseDiff は a/ b/ を取り除き、
  // extractHunkPatch はそれで書き換え、git apply -R は -p1 を使う）。古い側は `a/…`、新しい側は `b/…` でなければ
  // ならない（引用付きや /dev/null の変形を含む）。これにより --src-prefix / --dst-prefix、--no-prefix（素のトークンや
  // a/ だけのトークンは非標準と読まれる）、入れ違いのプレフィックス、そして --no-prefix 下で文字どおり a や b という
  // 名前のトップレベルディレクトリ（その場合 +++ に b/ が無い）を拒否する。
  const oldOk =
    minus === '/dev/null' || minus.startsWith('a/') || minus.startsWith('"a/');
  const newOk =
    plus === '/dev/null' || plus.startsWith('b/') || plus.startsWith('"b/');
  if (!oldOk || !newOk) {
    return `hunk sits in a section whose diff prefixes are not git's standard a/ b/ (got --- ${JSON.stringify(minus)}, +++ ${JSON.stringify(plus)}) — this command assumes default prefixes at every layer. Recapture with default prefixes (drop --src-prefix/--dst-prefix/--no-prefix).`;
  }
  // Standard prefixes confirmed. When the two paths DIFFER it must be a real
  // rename/copy (metadata present), or `git apply -R` would MOVE the file
  // rather than revert its content — the mutation the report does not name.
  // 標準のプレフィックスであることは確認できた。2 つのパスが「異なる」場合は本物のリネーム／コピー（メタデータあり）で
  // なければならない。そうでないと `git apply -R` は内容を戻すのではなくファイルを「移動」させてしまう。
  // それはレポートが名指ししない変異である。
  const strip = (t: string) =>
    t === '/dev/null' ? t : t.startsWith('"') ? t.slice(3) : t.slice(2);
  const isMoveOrCopy =
    file.renameFrom !== undefined ||
    header.some(
      (l) => l.startsWith('copy from ') || l.startsWith('rename from '),
    );
  // R12-1: a rename/copy names its NEW path in the UNPREFIXED `rename to`/
  // `copy to` metadata — git never prefixes those lines. If the `+++` token,
  // stripped of its assumed a/ b/, disagrees with that metadata, the tokens
  // were not default prefixes (a --no-prefix capture whose literal paths merely
  // begin a/ or b/, which the syntactic oldOk/newOk gate cannot tell apart),
  // and extractHunkPatch's rewrite would target the WRONG file even when a
  // decoy at the stripped path lets `git apply -R --check` pass. Ground the
  // rewrite in git's own metadata: refuse when they disagree.
  // Rename/copy metadata must be exactly ONE paired `from`/`to`, in the
  // position git emits it (before `---`/`+++`). Every other shape is a
  // hand-assembled capture: `from` without `to` (the cross-check would fail
  // OPEN), `to` without `from` or a `to` AFTER the headers (a stray line that
  // re-keys the reported path away from the tokens git actually resolves), or
  // two destinations (the cross-check passes on the first while git reverts
  // under the other). Refuse them all rather than trust one.
  //
  // 日本語
  // R12-1: リネーム／コピーは、プレフィックスの「付かない」`rename to`/`copy to` メタデータで「新しい」パスを名指しする。
  // git はそれらの行に決してプレフィックスを付けない。`+++` のトークンから想定の a/ b/ を取り除いたものがそのメタデータと
  // 食い違うなら、トークンは既定のプレフィックスではなかった（リテラルのパスがたまたま a/ や b/ で始まる --no-prefix の
  // 取得で、構文的な oldOk/newOk ゲートでは区別できない）。その場合 extractHunkPatch の書き換えは、取り除いたパスに置かれた
  // 囮で `git apply -R --check` が通ってしまうときでさえ、「間違った」ファイルを対象にする。書き換えの根拠を git 自身の
  // メタデータに置き、食い違えば拒否する。
  // リネーム／コピーのメタデータは、git が出力する位置（`---`/`+++` の前）に、ちょうど 1 組の `from`/`to` でなければならない。
  // それ以外の形はすべて手で組み立てた取得である: `to` の無い `from`（照合が fail open になる）、`from` の無い `to` や
  // ヘッダーの「後」にある `to`（git が実際に解決するトークンから、報告されるパスを付け替えてしまう迷子の行）、
  // あるいは 2 つの行き先（照合は 1 つ目で通るのに、git はもう一方で差し戻す）。1 つを信じるのではなく、すべて拒否する。
  const toLines = header.filter(
    (l) => l.startsWith('rename to ') || l.startsWith('copy to '),
  );
  const minusIdx = header.findIndex((l) => l.startsWith('--- '));
  const lateTo = header.findIndex(
    (l, i) =>
      i > minusIdx &&
      minusIdx >= 0 &&
      (l.startsWith('rename to ') || l.startsWith('copy to ')),
  );
  if (isMoveOrCopy || toLines.length > 0) {
    if (!isMoveOrCopy || toLines.length !== 1 || lateTo >= 0) {
      return `hunk sits in a section whose rename/copy metadata is malformed (${!isMoveOrCopy ? 'a `rename to`/`copy to` with no `rename from`/`copy from`' : toLines.length === 0 ? 'a `rename from`/`copy from` with no destination line' : toLines.length > 1 ? `${toLines.length} destination lines` : 'a destination line placed after the ---/+++ headers'}) — a shape git does not emit, so the destination the -p1 rewrite would target cannot be verified against the tokens git resolves. This command reverts git-produced diffs; recapture with git.`;
    }
    const metaLine = toLines[0];
    const metaPath = unquote(
      metaLine.slice(metaLine.startsWith('rename to ') ? 10 : 8),
    );
    if (metaPath === '' || cleanPath(plus) !== metaPath) {
      return `hunk sits in a rename/copy section whose +++ path stripped to ${JSON.stringify(cleanPath(plus))} disagrees with its unprefixed rename/copy metadata ${JSON.stringify(metaPath)} — git never prefixes those lines, so the capture uses non-default prefixes and the -p1 rewrite would target the wrong file. Recapture with git's default prefixes.`;
    }
  }
  // A creation (`--- /dev/null`) or deletion (`+++ /dev/null`) legitimately
  // has differing sides — only two REAL paths differing without metadata is
  // the move-inducing shape.
  // 作成（`--- /dev/null`）や削除（`+++ /dev/null`）は正当に両側が異なる。メタデータ無しで 2 つの「実在の」パスが
  // 異なる場合だけが、移動を引き起こす形である。
  const bothReal = minus !== '/dev/null' && plus !== '/dev/null';
  // Rename/copy metadata together with a /dev/null side is a contradictory
  // shape git never emits (a real rename/copy has two real paths). Left
  // through, extractHunkPatch's old-side rewrite fires on isMoveOrCopy and
  // rewrites the /dev/null token into a fabricated real path, reverse-applying
  // over the WRONG mutation while reporting applied:true. Inside the
  // arbitrary-diff threat model; refuse it where mutating is not safe.
  // リネーム／コピーのメタデータと /dev/null 側の組み合わせは、git が決して出力しない矛盾した形である（本物の
  // リネーム／コピーは実在の 2 つのパスを持つ）。通してしまうと、extractHunkPatch の古い側の書き換えが isMoveOrCopy で
  // 発火し、/dev/null のトークンを捏造した実在のパスに書き換え、applied:true を報告しながら「間違った」変異を逆適用する。
  // 任意の差分という脅威モデルの範囲内なので、変異させるのが安全でない場面として拒否する。
  if (isMoveOrCopy && !bothReal) {
    return `hunk sits in a section carrying rename/copy metadata together with a /dev/null (creation or deletion) side — a contradictory shape git does not emit, whose reverse-apply would rewrite the /dev/null side into a real path and mutate the wrong file. This command reverts git-produced diffs; recapture with git.`;
  }
  if (bothReal && strip(minus) !== strip(plus) && !isMoveOrCopy) {
    return `hunk sits in a section whose --- and +++ paths differ with no rename/copy metadata — a reverse-apply would move the file rather than revert its content. This command reverts git-produced diffs; recapture with git.`;
  }
  return null;
}

/** Split `<path>:<n>` from the RIGHT — a path may itself contain a colon. （`<path>:<n>` を「右」から分割する。パス自体がコロンを含みうるため） */
export function parseHunkId(id: string): { path: string; n: number } | null {
  const i = id.lastIndexOf(':');
  if (i <= 0) return null;
  const n = Number(id.slice(i + 1));
  if (!Number.isInteger(n) || n < 1) return null;
  return { path: id.slice(0, i), n };
}

/**
 * What one git invocation came back with. `error`/`signal` are the
 * spawn-level facts: a `status` of null with `error: 'ENOENT'` is "git never
 * ran" (a mistyped --tree, a missing binary), and null with `signal` is the
 * 60s hang guard — neither says anything about the patch, and folding them
 * into the refusal branch records a harness failure as a coupling fact about
 * the diff.
 *
 * 日本語
 * 1 回の git 呼び出しの結果。`error`/`signal` はプロセス起動（spawn）レベルの事実である: `status` が null で
 * `error: 'ENOENT'` なら「git が一度も走らなかった」（--tree の打ち間違い、バイナリが無い）、null で `signal` があれば
 * 60 秒のハング防止によるもの。どちらもパッチについては何も言っておらず、拒否の分岐に混ぜると、ハーネスの失敗を
 * 差分の結合の事実として記録してしまう。
 */
export interface GitApplyResult {
  status: number | null;
  stderr: string;
  error?: string;
  signal?: string;
}

// 【補足】runRevertHunk の引数。exec は git 実行関数の差し替え口（テスト用の seam）で、省略時は gitApply が使われる。
export interface RevertHunkArgs {
  diff: string;
  tree: string;
  hunk: string;
  /** Test seam — production shells out to the real git. （テスト用の差し替え口。本番では実際の git を起動する） */
  exec?: (cwd: string, args: string[]) => GitApplyResult;
}

// 【補足】既定の git 実行関数。spawnSync（同期的な子プロセス起動）で git を走らせ、終了コード・stderr・起動エラー・
// シグナルを GitApplyResult にまとめる。sanitizedGitEnv()（./lib/worktree.ts）は GIT_DIR などのリダイレクト系・設定系・実行系の git 環境変数を
// 大文字小文字を問わず取り除いた環境を返し、git が渡されたツリーだけを解決するようにする。
// timeout: 60_000（数値リテラルの `_` は桁区切り）で 60 秒を超えると kill される。
function gitApply(cwd: string, args: string[]): GitApplyResult {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
    timeout: 60_000,
  });
  return {
    status: r.status ?? null,
    stderr: (r.stderr ?? '').trim(),
    ...(r.error
      ? { error: (r.error as NodeJS.ErrnoException).code ?? r.error.message }
      : {}),
    ...(r.signal ? { signal: r.signal } : {}),
  };
}

/**
 * Whether `tree` is inside a git WORK TREE. `git apply` itself needs NO
 * repository, so the status-128 guard on the apply cannot catch a --tree that
 * is a plain directory: a content mismatch there records a fabricated coupling
 * fact, and a content MATCH silently reverse-applies into the wrong directory
 * while the report claims the scratch tree was reverted. Repo-ness is not
 * enough either: a bare clone or a `.git` metadata dir answers
 * `rev-parse --git-dir` fine yet holds no work-tree files, so the apply's
 * guaranteed refusal there (exit 1, not 128) would land in the conflict
 * branch and be recorded as a coupling fact about the hunk. Distinguishes the
 * three states so a genuinely unusable directory refuses up front (exit 2)
 * while a non-existent tree or a missing git binary still falls through to the
 * apply path's spawn-error classification (`could not run git`).
 *
 * 日本語
 * `tree` が git の「ワークツリー」の中にあるか。`git apply` 自体はリポジトリを必要と「しない」ので、適用時の
 * status-128 による防御では、ただのディレクトリである --tree を捕まえられない: そこで内容が食い違えば結合の事実を
 * 捏造し、内容が「一致」すればスクラッチツリーを戻したとレポートしながら、間違ったディレクトリに黙って逆適用してしまう。
 * リポジトリであるだけでも足りない: bare clone や `.git` のメタデータディレクトリは `rev-parse --git-dir` には正常に答えるが、
 * ワークツリーのファイルを持たないので、そこでの適用は必ず拒否され（128 ではなく exit 1）、衝突の分岐に入ってハンクの
 * 結合の事実として記録されてしまう。3 つの状態を区別し、本当に使えないディレクトリは最初に拒否（exit 2）する一方、
 * 存在しないツリーや git バイナリの欠如は、適用経路のプロセス起動エラーの分類（`could not run git`）に任せる。
 * 【補足】戻り値はリテラル型のユニオン: 'root'（ワークツリーのルート）、'subdir'（ルートではなくサブディレクトリ）、
 * 'not-repo'（ワークツリーではない）、'unrunnable'（git が起動できない／realpath 失敗）。
 */
function gitTreeState(
  tree: string,
): 'root' | 'subdir' | 'not-repo' | 'unrunnable' {
  // `--show-toplevel` does double duty: it fails (exit 128) in a bare repo, a
  // `.git` dir, or a non-repo — the work-tree check — AND, inside a work tree,
  // prints the ROOT. `git apply` from a SUBDIRECTORY resolves -p1 paths against
  // the toplevel but silently SKIPS any path outside the cwd subtree and exits
  // 0, so a subdir --tree would report applied:true over an untouched file.
  // Comparing the printed root to the tree's realpath catches that too.
  // `--show-toplevel` は 2 つの役割を果たす: bare リポジトリ、`.git` ディレクトリ、リポジトリ外では失敗し（exit 128）、
  // これがワークツリーの検査になる。そしてワークツリー内ではルートを出力する。「サブディレクトリ」からの `git apply` は
  // -p1 のパスをトップレベル基準で解決するが、cwd の部分木の外にあるパスは黙って「飛ばし」て exit 0 する。そのため
  // サブディレクトリの --tree は、触れていないファイルについて applied:true を報告してしまう。出力されたルートと
  // ツリーの realpath を比較すれば、それも捕まえられる。
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: tree,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
    timeout: 60_000,
  });
  if (r.error) return 'unrunnable';
  if (r.status !== 0) return 'not-repo';
  const rawTop = (r.stdout ?? '').trim();
  if (rawTop === '') return 'not-repo';
  // realpath BOTH sides — not just the tree. git prints POSIX slashes from
  // `--show-toplevel` even on Windows (`C:/…`), while realpathSync returns the
  // platform separator (`C:\…`), so a raw comparison never matches there and
  // every valid root is misread as a subdirectory. realpath-ing git's output
  // too normalizes the separators (and any symlink, e.g. macOS /var →
  // /private/var), mirroring the sibling gate in scratch-tree.ts.
  // ツリーだけでなく「両側」を realpath する。git は Windows でも `--show-toplevel` からスラッシュ区切り（`C:/…`）を
  // 出力する一方、realpathSync はプラットフォームの区切り（`C:\…`）を返すので、生の比較はそこで決して一致せず、正当な
  // ルートがすべてサブディレクトリと誤読される。git の出力も realpath すれば区切り文字（とシンボリックリンク、例えば
  // macOS の /var → /private/var）が正規化される。scratch-tree.ts の兄弟ゲートと同じやり方である。
  let real: string;
  let top: string;
  try {
    real = realpathSync(tree);
    top = realpathSync(rawTop);
  } catch {
    return 'unrunnable';
  }
  return real === top ? 'root' : 'subdir';
}

/**
 * The file `git apply -R -p1` will actually touch, as the exact BYTES git will
 * use — derived from the extracted patch's own `---`/`+++` tokens, not from a
 * decoded display string.
 *
 * Byte-faithful on purpose. The diff is read as latin1 (a 1:1 byte↔char map),
 * so an unquoted token's chars ARE its bytes; a C-quoted token (`"caf\351.txt"`)
 * decodes its `\NNN` octals to raw bytes. Decoding through UTF-8 instead
 * (`unquoteCStylePath` → `toString('utf8')`) maps a non-UTF-8 byte such as
 * `\351` to U+FFFD, and a target re-encoded from that (`EF BF BD`) can never
 * match the index entry or the disk (`E9`) — a genuine coupling refusal on such
 * a file would misroute to a "not tracked" harness fact. The `\t<timestamp>`
 * suffix of a `diff -u` capture is cut (git truncates it too), and exactly one
 * leading path component is stripped (`-p1`). Returns null for a token this
 * cannot resolve (both sides /dev/null, no header).
 *
 * 日本語
 * `git apply -R -p1` が実際に触れるファイルを、git が使うのと全く同じ「バイト列」として返す。デコードした表示用の
 * 文字列からではなく、抽出したパッチ自身の `---`/`+++` トークンから導く。
 *
 * 意図的にバイトに忠実にしている。差分は latin1（バイトと文字の 1 対 1 対応）で読むので、引用の無いトークンの文字は
 * そのままバイトである。C 形式で引用されたトークン（`"caf\351.txt"`）は `\NNN` の 8 進数を生のバイトにデコードする。
 * 代わりに UTF-8 経由でデコードすると（`unquoteCStylePath` → `toString('utf8')`）、`\351` のような非 UTF-8 のバイトは
 * U+FFFD に写され、そこから再エンコードした対象（`EF BF BD`）はインデックスのエントリやディスク（`E9`）と決して一致しない。
 * そうしたファイルでの本物の結合による拒否が、「追跡されていない」というハーネスの事実に誤って振り分けられてしまう。
 * `diff -u` で取得した差分の `\t<timestamp>` 接尾辞は切り落とし（git も切る）、先頭のパス要素をちょうど 1 つ取り除く
 * （`-p1`）。解決できないトークン（両側が /dev/null、ヘッダーが無い）なら null を返す。
 * 【補足】Buffer は Node.js のバイト配列（Java の byte[] に近い）。ファイル名を string にすると非 UTF-8 のバイトが
 * 壊れるため、ここでは Buffer のまま扱い、fs API にも Buffer のパスを渡す。
 */
export function p1TargetBytes(patch: string): Buffer | null {
  const lines = patch.split('\n');
  const rawTok = (pfx: string): string | undefined =>
    lines.find((l) => l.startsWith(pfx))?.slice(pfx.length);
  const plus = rawTok('+++ ');
  const minus = rawTok('--- ');
  // -R modifies the side that is NOT /dev/null: the `+++` (new) side for an
  // edit or creation, the `---` (old) side for a deletion (un-delete).
  // -R が変更するのは /dev/null で「ない」側: 編集や作成なら `+++`（新）側、削除（の取り消し）なら `---`（旧）側。
  const chosen =
    plus !== undefined && stripHeaderTimestamp(plus) !== '/dev/null'
      ? plus
      : minus;
  if (chosen === undefined) return null;
  const t = stripHeaderTimestamp(chosen);
  if (t === '/dev/null') return null;
  // 【補足】C 形式の引用（`"..."`）なら、`\` に続く 1〜3 桁の 8 進数か、`\n` などのエスケープ文字をバイトに戻す。
  // 引用が無ければ、各文字のコード（latin1 なので 0〜255）をそのままバイトとする。最後に最初の `/` までを取り除く（-p1）。
  let bytes: number[];
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    const inner = t.slice(1, -1);
    bytes = [];
    for (let i = 0; i < inner.length; ) {
      const c = inner.charCodeAt(i);
      if (c !== 0x5c) {
        bytes.push(c & 0xff);
        i++;
        continue;
      }
      const n = inner[i + 1];
      const oct = /^[0-7]{1,3}/.exec(inner.slice(i + 1, i + 4));
      if (oct) {
        bytes.push(parseInt(oct[0], 8) & 0xff);
        i += 1 + oct[0].length;
      } else {
        const map: Record<string, number> = {
          a: 0x07,
          b: 0x08,
          f: 0x0c,
          n: 0x0a,
          r: 0x0d,
          t: 0x09,
          v: 0x0b,
          '"': 0x22,
          '\\': 0x5c,
        };
        bytes.push(n !== undefined && n in map ? map[n] : 0x5c);
        i += n !== undefined && n in map ? 2 : 1;
      }
    }
  } else {
    bytes = Array.from(t, (ch) => ch.charCodeAt(0) & 0xff);
  }
  const slash = bytes.indexOf(0x2f);
  return Buffer.from(slash >= 0 ? bytes.slice(slash + 1) : bytes);
}

/**
 * Whether the index of `tree` holds exactly these path bytes. Reads the whole
 * NUL-terminated listing and compares bytes in-process rather than passing the
 * path to git as an argument: an argv string cannot carry a non-UTF-8 byte
 * faithfully, and a pathspec argument is subject to glob magic (`test[1].ts`
 * would match a tracked `test1.ts` and report an absent file as tracked).
 *
 * 日本語
 * `tree` のインデックスがちょうどこのパスのバイト列を持つか。パスを git の引数として渡すのではなく、NUL 区切りの
 * 一覧全体を読んでプロセス内でバイト比較する: argv の文字列は非 UTF-8 のバイトを忠実に運べず、pathspec 引数は
 * glob の特殊解釈を受ける（`test[1].ts` が追跡済みの `test1.ts` に一致し、存在しないファイルを追跡済みと報告してしまう）。
 */
function indexHasPath(tree: string, path: Buffer): boolean {
  const r = spawnSync('git', ['ls-files', '-z'], {
    cwd: tree,
    encoding: 'buffer',
    env: sanitizedGitEnv(),
    timeout: 60_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0 || !r.stdout) return false;
  let start = 0;
  const out: Buffer = r.stdout;
  for (let i = 0; i <= out.length; i++) {
    if (i === out.length || out[i] === 0) {
      if (i > start && out.subarray(start, i).equals(path)) return true;
      start = i + 1;
    }
  }
  return false;
}

/** `tree` joined with raw path bytes, as a Buffer path node's fs accepts. （`tree` と生のパスのバイト列を連結した、Node の fs が受け付ける Buffer 形式のパス） */
function treePath(tree: string, path: Buffer): Buffer {
  return Buffer.concat([Buffer.from(tree + sep, 'utf8'), path]);
}

/**
 * lstat that never throws: `throwIfNoEntry:false` suppresses only ENOENT, and a
 * parent path component that is a regular file (a PR replacing a directory
 * with a file) throws ENOTDIR, EACCES on a locked parent, and so on. Every
 * caller treats "cannot stat" the same as "not there", so a throw here must
 * not escape into the handler's exit-1 catch-all.
 *
 * 日本語
 * 例外を投げない lstat。`throwIfNoEntry:false` が抑制するのは ENOENT だけで、親のパス要素が通常ファイルの場合
 * （PR がディレクトリをファイルに置き換えた）は ENOTDIR、ロックされた親では EACCES などを投げる。呼び出し元はどれも
 * 「stat できない」を「存在しない」と同じに扱うので、ここでの例外を handler の exit-1 の受け皿に漏らしてはならない。
 */
function safeLstat(p: Buffer): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(p, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

// 【補足】ハンク差し戻しの本体。検査を多段で行い、1 つでも疑わしければツリーに触れずに harnessFailure を返す:
//   1. 差分を latin1 で読み、CRLF 化された差分を拒否
//   2. --hunk の解析と、対象ファイル・ハンクの存在確認（同じパスが複数セクションにあれば曖昧として拒否）
//   3. サブモジュール（160000）・シンボリックリンク（120000）の変更を拒否
//   4. プレフィックスやリネームメタデータの形式検査（sectionUnsafeToRevert）、ヘッダー行数と本体の整合検査
//   5. パッチ抽出と、git が触る対象ファイルのバイト列の算出（p1TargetBytes）
//   6. --tree の検査: シンボリックリンクでないか、ワークツリーのルートか、gitfile が改ざんされていないか、eol=crlf 属性が無いか
//   7. 一時ディレクトリにパッチを書き、`git apply -R --check` → 拒否なら原因を分類（ゼロコンテキスト／未追跡→2、結合→1）
//   8. 対象の形とサイズを確認し、適用前のスナップショットを取り、直前にリンク差し替えを再確認して `git apply -R`
//   9. 適用後のスナップショットと比較し、実際に変化した場合だけ applied: true を返す
// 一時ディレクトリは finally で必ず削除を試みる。
export function runRevertHunk(args: RevertHunkArgs): RevertHunkReport {
  // 'latin1', not 'utf8', end to end: the pipeline's diff files are byte
  // streams (fetch-diff writes latin1 so "a Latin-1/Shift-JIS diff survives
  // intact"), and a utf8 round-trip mangles any non-UTF-8 byte to U+FFFD —
  // git then either refuses a valid patch (a fabricated coupling fact) or
  // reverse-applies replacement characters into the "reverted" tree (a
  // fabricated witness pair). latin1 is a 1:1 byte<->char map and all diff
  // syntax is ASCII, so parsing is unaffected.
  // 'utf8' ではなく 'latin1' を最初から最後まで使う: パイプラインの差分ファイルはバイトストリームであり（fetch-diff は
  // 「Latin-1/Shift-JIS の差分も無傷で残る」よう latin1 で書く）、utf8 で往復させると非 UTF-8 のバイトが U+FFFD に化ける。
  // すると git は正しいパッチを拒否する（捏造された結合の事実）か、置換文字を「戻した」ツリーに逆適用する（捏造された
  // 証拠の組）。latin1 はバイトと文字の 1 対 1 対応で、差分の構文はすべて ASCII なので、解析には影響しない。
  const diffText = readFileSync(resolve(args.diff), 'latin1');
  // A --diff whose line endings were normalized to CRLF (a text-mode copy, a
  // Windows paste of the capture) carries a trailing \r on the `@@` header
  // itself. git's own diffs are LF; extractHunkPatch would then write a \r\n
  // patch git apply -R refuses, landing a damaged capture in the exit-1
  // coupling-fact class instead of the repairable exit-2 class. Refuse it as a
  // harness fact, before parsing. A \r inside CONTENT lines is legitimate (a
  // CRLF file's own bytes), so the structural `@@` header — never a content
  // line, which always carries a leading ' '/'+'/'-' — is the signal.
  // 改行が CRLF に正規化された --diff（テキストモードでのコピー、取得結果の Windows での貼り付け）は、`@@` ヘッダー自体の
  // 末尾に \r を持つ。git 自身の差分は LF なので、extractHunkPatch は \r\n のパッチを書き、git apply -R はそれを拒否する。
  // 結果として壊れた取得が、修正可能な exit-2 の類ではなく exit-1 の結合の事実の類に入ってしまう。そこで解析の前に
  // ハーネスの事実として拒否する。内容の行の中の \r は正当（CRLF ファイル自身のバイト）なので、内容の行には決して
  // ならない構造的な `@@` ヘッダー（内容の行は必ず先頭に ' '/'+'/'-' を持つ）を判定材料にする。
  if (
    diffText.split('\n').some((l) => /^@@ .*@@/.test(l) && l.endsWith('\r'))
  ) {
    return {
      applied: false,
      harnessFailure: true,
      note: `--diff ${JSON.stringify(args.diff)} has CRLF line endings on its hunk headers — the capture was normalized through a text-mode channel, not written as bytes, so git apply -R would refuse the \\r\\n patch and the refusal would read as a coupling fact. Recapture or transfer the diff as bytes (no CRLF conversion); nothing was changed.`,
    };
  }
  const sel = parseHunkId(args.hunk);
  if (!sel) {
    return {
      applied: false,
      harnessFailure: true,
      note: `--hunk ${JSON.stringify(args.hunk)} is not a hunk id; expected <path>:<n> with n >= 1 — run with --list to see the ids this diff has.`,
    };
  }
  const { files } = parseDiff(diffText);
  const matches = files.filter((f) => f.path === sel.path);
  if (matches.length > 1) {
    return {
      applied: false,
      harnessFailure: true,
      note: `hunk ${args.hunk} is ambiguous: ${sel.path} appears in ${matches.length} sections of this diff, so the <path>:<n> id cannot name one. This command needs a single git diff where each path appears once, not concatenated format-patches; recapture and retry. Nothing was changed.`,
    };
  }
  const file = matches[0];
  if (!file || file.hunks.length < sel.n) {
    const have = file
      ? `${file.hunks.length} hunk(s)`
      : 'no section in this diff';
    return {
      applied: false,
      harnessFailure: true,
      note: `hunk ${args.hunk} does not exist: ${sel.path} has ${have} — run with --list to see the ids this diff has.`,
    };
  }
  // Keyed on the PARSED selector, never the raw string: `parseHunkId`
  // accepts non-canonical numbers (`f.ts:01`, `f.ts:1.0`), and an exact-id
  // lookup for those returns undefined AFTER the existence check passed —
  // the success branch would then throw on `entry.header` with the tree
  // already mutated and exit code 2 telling the caller nothing happened.
  // 生の文字列ではなく「解析済みの」選択子で検索する: `parseHunkId` は正規形でない数値（`f.ts:01`、`f.ts:1.0`）も受け付け、
  // その場合 ID の完全一致検索は、存在確認が通った「後で」 undefined を返す。すると成功の分岐が、ツリーを既に変異させた
  // 状態で `entry.header` にアクセスして例外を投げ、exit code 2 が呼び出し側に「何も起きなかった」と伝えてしまう。
  // 【補足】末尾の `!` は非 null アサーション演算子。「undefined ではない」とコンパイラに断言する（実行時の検査はしない）。
  const entry = listHunks(diffText).find(
    (h) => h.path === sel.path && h.n === sel.n,
  )!;
  const allLines = diffText.split('\n');
  const rawSection = allLines.slice(
    file.diffStart - 1,
    file.hunks[0].diffStart - 1,
  );
  const sectionBody = allLines.slice(file.hunks[0].diffStart - 1, file.diffEnd);
  if (
    rawSection.some(
      (l) =>
        // A pointer CHANGE carries a mode line and/or a trailing-mode index.
        // 【補足】以下はサブモジュール（gitlink, mode 160000）とシンボリックリンク（mode 120000）のセクションを検出する条件。
        // ポインタの「変更」は mode 行や、末尾にモードの付いた index 行を持つ。
        l.startsWith('old mode 160000') ||
        l.startsWith('new mode 160000') ||
        // A submodule ADDITION / DELETION carries these instead, with an index
        // line whose other side is all-zero (no trailing mode) — so the index
        // regex below never matches them and only these markers catch them.
        // サブモジュールの「追加／削除」は代わりにこれらを持ち、index 行の反対側はすべてゼロ（末尾のモード無し）なので、
        // 下の index の正規表現は一致せず、これらの印だけが捕まえる。
        l.startsWith('new file mode 160000') ||
        l.startsWith('deleted file mode 160000') ||
        // SYMLINKS (mode 120000) are the other non-regular type: a symlink
        // type-change or retarget section applies with exit 0 without
        // restoring the file TYPE (a regular file holding the old target
        // string is left where base had a link), so applied:true would be a
        // false witness just like a gitlink. Same markers, same refusal.
        // シンボリックリンク（mode 120000）はもう 1 つの非通常の型である: シンボリックリンクの型変更やリンク先変更の
        // セクションは、ファイルの「型」を戻さずに exit 0 で適用される（ベースではリンクだった場所に、古いリンク先の文字列を
        // 持つ通常ファイルが残る）ので、applied:true は gitlink と同様に偽の証拠になる。同じ印、同じ拒否。
        l.startsWith('old mode 120000') ||
        l.startsWith('new mode 120000') ||
        l.startsWith('new file mode 120000') ||
        l.startsWith('deleted file mode 120000') ||
        // Loose like the startsWith siblings: no `$` anchor and uppercase
        // admitted, because an arbitrary --diff can carry trailing whitespace
        // or uppercase SHAs on the index line. Over-refusing to the exit-2
        // harness class is the safe direction; admitting the section lets
        // apply -R exit 0 without moving the pointer — a false applied:true.
        // startsWith の兄弟と同様に緩くしてある: `$` のアンカーを付けず大文字も認める。任意の --diff は index 行に末尾の
        // 空白や大文字の SHA を持ちうるからである。exit-2 のハーネスの類に拒否しすぎるのは安全な方向で、セクションを
        // 通すと apply -R がポインタを動かさずに exit 0 になる（偽の applied:true）。
        /^index [0-9a-fA-F]+\.\.[0-9a-fA-F]+ (?:160000|120000)/.test(l),
    ) ||
    // A DIRTY submodule (locally modified content, UNCHANGED pointer) carries
    // NO mode or index line — git emits only `Subproject commit <sha>` body
    // lines. git apply -R still exits 0 without touching the gitlink, so
    // applied:true would be a false witness. This body marker is the robust
    // one: it covers pointer change, add, delete, and dirty alike.
    // 「ダーティな」サブモジュール（中身がローカルで変更され、ポインタは「変わらない」）は mode 行も index 行も持たず、
    // git は `Subproject commit <sha>` の本体行だけを出力する。それでも git apply -R は gitlink に触れずに exit 0 するので、
    // applied:true は偽の証拠になる。この本体の印が頑健なもので、ポインタの変更・追加・削除・ダーティのすべてを覆う。
    sectionBody.some((l) => /^[-+ ]Subproject commit [0-9a-fA-F]{40}/.test(l))
  ) {
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `hunk ${args.hunk} is a gitlink/submodule (mode 160000 / Subproject commit) or symlink (mode 120000) change — git apply -R reports success without restoring the submodule pointer or the file TYPE, so applied:true would be a false witness. Reverting those needs index/type semantics this command does not implement; nothing was changed.`,
    };
  }
  const unsafe = sectionUnsafeToRevert(diffText, file);
  if (unsafe !== null) {
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `${args.hunk}: ${unsafe} Nothing was changed.`,
    };
  }
  // The `@@` header's declared counts are what bound the hunk body (see
  // hunkBodyEnd) — so an UNDER-declared header (`-1,7 +1,7` over a 10-line
  // body, a damaged or hand-transcribed capture) would silently extract a
  // truncated-but-valid hunk that git applies as a PARTIAL revert behind
  // applied:true. Validate the residue: once the counts exhaust, the next line
  // must not still be body (` `/`+`/`-`), except the structural format-patch
  // signature trailer (`-- ` then a version line at EOF).
  // ハンク本体の境界を決めるのは `@@` ヘッダーが宣言した行数である（hunkBodyEnd 参照）。そのため「少なく」宣言された
  // ヘッダー（10 行の本体に `-1,7 +1,7`、壊れたか手で転記した取得）は、切り詰められたが正しい形のハンクを黙って抽出し、
  // git はそれを applied:true の裏で「部分的な」差し戻しとして適用してしまう。残りを検証する: 行数を使い切った後の次の行が
  // まだ本体（` `/`+`/`-`）であってはならない。ただし構造的な format-patch の署名トレーラー（`-- ` と EOF の版数行）は例外。
  // 【補足】単独の `{ ... }` はブロックスコープを作るだけの構文で、h / end / next などの変数をこのブロック内に閉じ込める。
  {
    const h = file.hunks[sel.n - 1];
    const end = hunkBodyEnd(allLines, h);
    const next = allLines[end]; // 0-based index `end` == 1-based line end+1 （0 始まりの添字 `end` は 1 始まりの行 end+1 に等しい）
    const isTrailer =
      next === '-- ' &&
      allLines.slice(end + 1).every((l, i) => i === 0 || l === '');
    if (
      next !== undefined &&
      end < h.diffEnd &&
      /^[ +-]/.test(next) &&
      !isTrailer
    ) {
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `hunk ${args.hunk}: its @@ header's line counts disagree with its body — the body continues past the declared counts, so the capture is damaged or hand-transcribed and a revert would apply only PART of the hunk while claiming the whole. Recapture the diff from git; nothing was changed.`,
      };
    }
  }
  const patch = extractHunkPatch(diffText, file, sel.n);
  // The file `git apply -R -p1` will TOUCH, grounded in the tree rather than a
  // guess about the prefix. `targetBytes` is derived from the extracted patch's
  // own header tokens as raw bytes (see `p1TargetBytes`): every tree-side
  // check below (index membership, lstat, the before/after snapshot) consumes
  // the bytes git will use, so a non-UTF-8 filename cannot be mangled on the
  // way. `target` is the decoded display form for notes only. Grounding the
  // prefix assumption in whether THESE bytes name a real file in the tree is
  // what the syntactic gate cannot do for tokens that merely LOOK like a/ b/.
  // `git apply -R -p1` が「触れる」ファイル。プレフィックスについての推測ではなく、ツリーに根拠を置く。`targetBytes` は
  // 抽出したパッチ自身のヘッダートークンから生のバイト列として導く（`p1TargetBytes` 参照）: 下のツリー側の検査
  // （インデックスへの所属、lstat、前後のスナップショット）はすべて git が使うバイト列を消費するので、非 UTF-8 の
  // ファイル名が途中で壊れることはない。`target` は note 用のデコード済み表示形にすぎない。プレフィックスの前提を
  // 「これらの」バイト列がツリーの実在のファイルを指すかどうかに根拠付けることは、a/ b/ に「見える」だけのトークンに
  // 対して構文的なゲートにはできないことである。
  const target = file.path;
  const targetBytes = p1TargetBytes(patch);
  if (targetBytes === null) {
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `hunk ${args.hunk}: the section's ---/+++ headers resolve to no file (both sides /dev/null, or no header) — nothing for git apply -R to target. Recapture with git; nothing was changed.`,
    };
  }

  const tree = resolve(args.tree);
  // ...and `--tree` must still BE the tree every check below judges. `resolve`
  // is lexical, `gitTreeState` realpaths BOTH sides on purpose, and
  // `untrustedGitfile`'s `existsSync`/`lstatSync(join(tree,'.git'))` pair
  // dereferences every component except the last — so a link AT the scratch
  // path is invisible to all three, and the `.git` they inspect is the TARGET's
  // genuine gitfile, whose admin entry sits outside the mount and is admitted.
  // `gitApply` then spawns with `cwd: tree` and reverse-applies into whichever
  // tree the link names: the shared worktree other agents are reading, or the
  // A/B's base side. `resetScratchTree` refuses this leaf for the same reason,
  // and re-reads it immediately before its own mutation because a link swapped
  // in during a gate that is many spawns long aims the write at whatever it
  // names.
  //
  // The leaf AND its ancestors, bounded at the outermost review temp root —
  // the walk `resetScratchTree` makes, with the bound this command can know.
  // `--tree` is whatever the caller passed, so there is no common dir to stop
  // at; but the tree this command exists to mutate is the scratch tree under
  // `.qwen/tmp`, and everything between that root and the leaf is the
  // directory the sandbox hands the reviewed code read-write — exactly where
  // a writer can swap a component for a link AFTER the create/sweep checks
  // (`mountRootFor`, `releaseWorktree`, `runCleanup`) ran, and a link there is
  // as invisible to the gates below as one at the leaf: they all resolve
  // THROUGH it. Above the temp root is the user's own layout — an unbounded
  // walk would refuse every tree under a linked `/tmp`, and `/var` is a
  // symlink on every macOS box — so a `--tree` outside any review temp root
  // gets the leaf check alone.
  //
  // 日本語
  // …そして `--tree` は、下のすべての検査が判定するツリーそのもので「あり続け」なければならない。`resolve` は字句的な
  // 処理で、`gitTreeState` は意図的に「両側」を realpath し、`untrustedGitfile` の `existsSync`/`lstatSync(join(tree,'.git'))`
  // の組は最後以外のすべての要素を参照解決する。そのためスクラッチのパス「そのもの」に置かれたリンクは 3 つのどれからも
  // 見えず、それらが調べる `.git` はリンク「先」の本物の gitfile で、その管理エントリはマウントの外にあるため受理される。
  // すると `gitApply` は `cwd: tree` で起動し、リンクが指すツリーに逆適用してしまう: 他のエージェントが読んでいる共有の
  // ワークツリーや、A/B のベース側である。`resetScratchTree` も同じ理由でこの末端を拒否し、自分の変異の直前に読み直す。
  // 多数のプロセス起動にわたるゲートの間にリンクが差し替えられれば、書き込みはそれが指す先に向かうからである。
  //
  // 末端「と」その祖先を、最も外側のレビュー用一時ルートを境界として調べる。`resetScratchTree` が行う走査を、
  // このコマンドが知りうる境界で行う。`--tree` は呼び出し側が渡した任意の値なので、止まるべき共通ディレクトリは無い。
  // しかしこのコマンドが変異させるために存在するツリーは `.qwen/tmp` 配下のスクラッチツリーであり、そのルートと末端の
  // 間はすべて、サンドボックスがレビュー対象のコードに読み書き可能で渡すディレクトリである。作成／掃除の検査
  // （`mountRootFor`、`releaseWorktree`、`runCleanup`）が走った「後で」書き手が要素をリンクに差し替えられるのはまさにそこで、
  // そこにあるリンクは末端のリンクと同様に下のゲートから見えない。すべてがそれを「通して」解決するからである。
  // 一時ルートより上は利用者自身の配置であり、無制限に走査すると、リンクされた `/tmp` 配下のツリーをすべて拒否してしまう
  // （`/var` はどの macOS でもシンボリックリンクである）。そのため、どのレビュー用一時ルートの外にある `--tree` も
  // 末端の検査だけを受ける。
  // 【補足】treeRedirected はリダイレクトを検出したら理由文字列、無ければ null を返すクロージャ。
  // redirectReport はそれを RevertHunkReport に包む。適用前のゲート（ここ）と、適用直前（swapped=true）の 2 回呼ばれる。
  const treeRedirected = (): string | null => {
    try {
      if (lstatSync(tree).isSymbolicLink()) {
        return `--tree ${JSON.stringify(args.tree)} is a symlink`;
      }
      // Outermost `.qwen/tmp` on the path, the bound
      // `outermostReviewTmpRoot` computes: the FIRST occurrence, so a nested
      // review temp root still walks the inner components. `redirectedAncestor`
      // lstats each component from the leaf's parent up to and including the
      // bound, and stops there.
      // パス上の最も外側の `.qwen/tmp`。`outermostReviewTmpRoot` が計算する境界である: 「最初の」出現を使うので、
      // 入れ子のレビュー用一時ルートでも内側の要素を走査する。`redirectedAncestor` は末端の親から境界を含むところまで
      // 各要素を lstat し、そこで止まる。
      const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
      const at = tree.indexOf(marker);
      if (at >= 0) {
        const bound = tree.slice(0, at + marker.length - 1);
        const ancestor = redirectedAncestor(dirname(tree), bound);
        if (ancestor !== null) {
          return `an ancestor of --tree ${JSON.stringify(args.tree)} is a symlink: ${JSON.stringify(ancestor)}`;
        }
      }
    } catch {
      // Unreadable: the apply path's own spawn-error classification answers it.
      // 読めない場合: 適用経路自身のプロセス起動エラーの分類がそれに答える。
    }
    return null;
  };
  const redirectReport = (swapped?: true): RevertHunkReport | null => {
    const redirected = treeRedirected();
    if (redirected === null) return null;
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `${redirected}, so the apply would reverse into whichever tree the link names while the report certified ${JSON.stringify(args.tree)}${
        swapped
          ? ' — no link was there when the gates above ran, and the write is what it would aim'
          : ''
      }. Reset the scratch tree (\`qwen review scratch-tree\`) and retry; nothing was changed.`,
    };
  };
  const redirectedTree = redirectReport();
  if (redirectedTree !== null) return redirectedTree;
  // git apply needs no repository, so a --tree that is a plain (non-repo)
  // directory would either fabricate a coupling fact on a content mismatch or
  // silently mutate the wrong directory on a match — and a bare clone or a
  // .git dir has no work-tree files to revert in, so its guaranteed refusal
  // would read as a coupling fact too. Refuse all of it up front as a harness
  // fact. A non-existent tree or a missing git binary is left to the apply
  // path's spawn-error classification below, so this changes only the
  // exists-but-no-work-tree case.
  // git apply はリポジトリを必要としないので、ただの（リポジトリでない）ディレクトリの --tree は、内容が食い違えば
  // 結合の事実を捏造し、一致すれば間違ったディレクトリを黙って変異させる。bare clone や .git ディレクトリには
  // 戻す対象のワークツリーのファイルが無いので、そこでの必然の拒否も結合の事実と読まれてしまう。これらすべてを
  // ハーネスの事実として最初に拒否する。存在しないツリーや git バイナリの欠如は下の適用経路のプロセス起動エラーの
  // 分類に任せるので、これが変えるのは「存在するがワークツリーではない」ケースだけである。
  const treeState = gitTreeState(tree);
  if (treeState === 'not-repo') {
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `--tree ${JSON.stringify(args.tree)} is not inside a git repository work tree (git rev-parse --show-toplevel did not name one there) — a plain directory, a bare clone, or a .git metadata dir has no work-tree files to revert in, and git apply there would mutate the wrong place or refuse in a way that reads as a fact about the hunk. Point --tree at the scratch worktree; nothing was changed.`,
    };
  }
  if (treeState === 'subdir') {
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `--tree ${JSON.stringify(args.tree)} is a SUBDIRECTORY of a work tree, not its root — git apply resolves the patch's paths against the toplevel and silently SKIPS any that fall outside this subdirectory, exiting 0 without touching them, so applied:true would be a false witness over an unchanged file. Point --tree at the work-tree root (the scratch worktree); nothing was changed.`,
    };
  }
  // ...and the repository the reads below resolve to must be the tree's own.
  // `--show-toplevel` above still prints this tree when the gitfile has been
  // rewritten to a planted admin entry — that is exactly the shape the
  // location gate exists for — while `check-attr` and `ls-files` below then
  // answer out of the plant: the EOL regime this function refuses a conversion
  // on, and the target's own shape, both decided by whoever wrote the pointer.
  // A scratch tree is inside the directory the sandbox hands the reviewed code
  // read-write, so that writer is the code under review.
  //
  // A harness fact, like every other refusal here: nothing about the hunk is
  // being claimed, and the tree is untouched.
  //
  // 日本語
  // …そして下の読み取りが解決するリポジトリは、ツリー自身のものでなければならない。gitfile が仕込まれた管理エントリに
  // 書き換えられていても、上の `--show-toplevel` はこのツリーを出力する（それこそ場所のゲートが存在する理由の形である）。
  // 一方、下の `check-attr` と `ls-files` は仕込みの方から答える: この関数が変換を拒否する根拠の EOL の扱いも、対象自身の
  // 形も、ポインタを書いた者が決めることになる。スクラッチツリーはサンドボックスがレビュー対象のコードに読み書き可能で
  // 渡すディレクトリの中にあるので、その書き手とはレビュー対象のコードである。
  //
  // ここでの他のすべての拒否と同様にハーネスの事実である: ハンクについては何も主張しておらず、ツリーは触れられていない。
  const untrusted = untrustedGitfile(tree);
  if (untrusted !== null) {
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `--tree ${JSON.stringify(args.tree)}: ${untrusted} — the attribute and index reads this needs would come from whichever repository that pointer names, so no revert is attempted. Reset the scratch tree (\`qwen review scratch-tree\`) and retry; nothing was changed.`,
    };
  }
  const targetPath = treePath(tree, targetBytes);
  // Line-ending regime, pinned like whitespace is. `git apply -R` re-runs EOL
  // conversion when it writes the restored bytes: `core.autocrlf` is disabled
  // on the invocations below via `-c`, but a committed `.gitattributes`
  // `eol=crlf` no config value can override — it would rewrite the restored
  // bytes (CRLF where base stored LF) behind applied:true, and `git status`
  // normalises EOL so no tree-grounded check could see it. Ask git for the
  // target's effective `eol` attribute (path over stdin, byte-faithful) and
  // refuse a conversion up front as a harness fact.
  // 改行コードの扱いを、空白と同様に固定する。`git apply -R` は戻したバイト列を書き込むときに EOL 変換を再実行する:
  // `core.autocrlf` は下の呼び出しで `-c` により無効化しているが、コミットされた `.gitattributes` の `eol=crlf` はどの
  // 設定値でも上書きできない。それは applied:true の裏で戻したバイト列を書き換え（ベースが LF で保存していた所を CRLF に）、
  // `git status` は EOL を正規化するので、ツリーに根拠を置くどの検査からも見えない。git に対象の実効的な `eol` 属性を
  // 尋ね（パスは stdin 経由でバイトに忠実に渡す）、変換があるなら最初にハーネスの事実として拒否する。
  const attr = spawnSync('git', ['check-attr', '-z', '--stdin', 'eol'], {
    cwd: tree,
    encoding: 'buffer',
    env: sanitizedGitEnv(),
    timeout: 60_000,
    input: Buffer.concat([targetBytes, Buffer.from([0])]),
  });
  if (attr.status === 0 && attr.stdout) {
    // -z output: path NUL attr NUL value NUL
    // -z の出力形式: パス NUL 属性名 NUL 値 NUL（したがって parts[2] が値）
    const parts = attr.stdout.toString('latin1').split('\0');
    const eol = parts[2] ?? '';
    if (eol === 'crlf') {
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `hunk ${args.hunk}: ${JSON.stringify(target)} carries a \`.gitattributes\` \`eol=crlf\` in ${tree}, so git apply -R would rewrite the restored bytes with CRLF line endings — a reverted tree that no longer matches the capture's base side, invisible to git status. Revert this hunk in a scratch tree without that attribute; nothing was changed.`,
      };
    }
  }
  // mkdtemp, not a pid-keyed name: a predictable path in the shared temp dir
  // can be pre-planted as a symlink by a local peer, and `mkdirSync`
  // (recursive) follows it silently. mkdtemp creates a fresh 0700 directory
  // nothing else can have claimed. Wrapped: a full or unwritable tmpdir must
  // return a harness fact, not throw past the handler into exit 1.
  // pid をキーにした名前ではなく mkdtemp を使う: 共有の一時ディレクトリ内の予測可能なパスは、ローカルの他者が
  // シンボリックリンクとして先に仕込むことができ、（recursive の）`mkdirSync` はそれを黙ってたどる。mkdtemp は他の誰も
  // 確保しえない新しい 0700 のディレクトリを作る。try で包む: 満杯や書き込み不可の tmpdir は、handler を越えて exit 1 に
  // 投げるのではなく、ハーネスの事実を返さなければならない。
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), 'qwen-review-revert-hunk-'));
  } catch (e) {
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `could not create the patch staging directory under ${tmpdir()}: ${(e as Error).message} — a harness failure (a full or unwritable TMPDIR), not a fact about the hunk; nothing was changed.`,
    };
  }
  const patchPath = join(dir, 'hunk.patch');
  const exec = args.exec ?? gitApply;
  try {
    // Inside the try: a patch-write failure (a full or quota-exhausted
    // tmpdir mid-review) must not leak the fresh 0700 directory the finally
    // sweeps.
    // try の内側に置く: パッチ書き込みの失敗（レビュー中に満杯やクォータ切れになった tmpdir）で、finally が掃除する
    // 新しい 0700 のディレクトリを漏らしてはならない。
    writeFileSync(patchPath, patch, 'latin1');
    // `--check` first: a refused revert must leave the tree byte-identical,
    // or the verifier's next probe measures a half-mutation nothing reports.
    // --whitespace=nowarn: overrides a repo's apply.whitespace=fix, which would
    // otherwise silently rewrite the restored bytes (drop a trailing space) as
    // it re-adds base lines under -R while reporting applied:true — a reverted
    // tree that no longer matches base. `nowarn` is git apply's disable value
    // (there is no `nochange`); it neither warns nor fixes.
    // `-c core.autocrlf=false -c core.eol=lf`: the config half of the EOL pin
    // (the attribute half is the check-attr refusal above) — a scratch tree
    // inheriting a global autocrlf=true must not CRLF-rewrite restored bytes.
    //
    // 日本語
    // まず `--check`: 拒否された差し戻しはツリーをバイト単位で同一に残さなければならない。そうでないと検証役の次の
    // プローブは、何も報告されない中途半端な変異を測ることになる。
    // --whitespace=nowarn: リポジトリの apply.whitespace=fix を上書きする。それがあると、-R でベースの行を加え直すときに
    // 戻したバイト列を黙って書き換え（末尾の空白を落とす）、applied:true を報告しながらベースと一致しなくなった
    // ツリーを残す。`nowarn` は git apply の無効化の値（`nochange` は無い）で、警告も修正もしない。
    // `-c core.autocrlf=false -c core.eol=lf`: EOL 固定の設定側の半分（属性側の半分は上の check-attr による拒否）。
    // グローバルな autocrlf=true を引き継いだスクラッチツリーが、戻したバイト列を CRLF に書き換えてはならない。
    const gitEol = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf'];
    const check = exec(tree, [
      ...gitEol,
      'apply',
      '-R',
      '--whitespace=nowarn',
      '--check',
      patchPath,
    ]);
    if (check.error !== undefined || check.signal !== undefined) {
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `could not run git in ${tree}: ${check.error ?? `killed by ${check.signal}`} — a harness failure, not a fact about the hunk. Check --tree and that git is on PATH; the tree is unchanged (nothing ran).`,
      };
    }
    if (check.status === 128) {
      // `fatal:` — git never inspected the patch (a non-repo --tree, a pruned
      // gitdir). Recording it as a coupling fact would feed the load-bearing
      // decision a failure of the harness dressed as a fact about the diff.
      // `fatal:` — git はパッチを一度も調べていない（リポジトリでない --tree、削除された gitdir）。これを結合の事実として
      // 記録すると、差分についての事実に見せかけたハーネスの失敗を、効いているかどうかの判断に与えてしまう。
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `git could not operate on ${tree}: ${check.stderr || 'fatal (no text)'} — a harness failure, not a fact about the hunk. Point --tree at the scratch worktree (a real git tree); nothing was changed.`,
      };
    }
    if (check.status !== 0) {
      // Structural prefix check, grounded in the tree rather than token shape:
      // if git's target is not a TRACKED file here, the refusal is not a
      // coupling fact about the hunk — git could not find the file to revert.
      // That is either a non-default-prefix capture (git strips one component
      // assuming a/ b/, so `--no-prefix`/`--src-prefix` tokens resolve to a path
      // that is not tracked) or a wrong --tree. `isTrackedFile` reads the INDEX,
      // so a hunk already reverted (its file deleted from the WORKING tree by an
      // earlier revert) stays tracked and correctly reads as the exit-1
      // conflict class, not a prefix problem. Untracked → harness fact (exit 2);
      // tracked → a real overlap / already-mutated tree stays exit 1.
      // A ZERO-CONTEXT capture (`git diff -U0`) is refused by git apply without
      // `--unidiff-zero` even over a perfectly matching tree — a refusal about
      // the CAPTURE's shape, not a coupling fact about the hunk. Classify it
      // as a harness fact with recapture advice rather than pass `--unidiff-
      // zero` (which drops git's own context sanity checks for every capture).
      // A hunk can legitimately have no context lines only when its file is
      // tiny; that shape is rare enough that "no context AND --check refused"
      // is the safe reading.
      // A whole-file CREATION or DELETION section has no context lines by
      // nature (there is nothing to surround), so the zero-context reading
      // applies only to an edit of an existing file.
      //
      // 日本語
      // トークンの形ではなくツリーに根拠を置いた構造的なプレフィックス検査: git の対象がここで「追跡されている」ファイルで
      // なければ、拒否はハンクについての結合の事実ではなく、git が戻すべきファイルを見つけられなかったということである。
      // それは既定でないプレフィックスの取得（git は a/ b/ を前提に要素を 1 つ取り除くので、`--no-prefix`/`--src-prefix` の
      // トークンは追跡されていないパスに解決される）か、間違った --tree のどちらかである。`isTrackedFile` は「インデックス」を
      // 読むので、既に戻されたハンク（以前の差し戻しで「作業」ツリーからファイルが削除された）は追跡されたままで、
      // プレフィックスの問題ではなく exit-1 の衝突の類と正しく読まれる。追跡されていない → ハーネスの事実（exit 2）。
      // 追跡されている → 本物の重なり／既に変異したツリーとして exit 1 のまま。
      // コンテキストがゼロの取得（`git diff -U0`）は、ツリーが完全に一致していても `--unidiff-zero` 無しでは git apply に
      // 拒否される。これはハンクについての結合の事実ではなく、「取得」の形についての拒否である。`--unidiff-zero` を渡す
      // （すべての取得について git 自身のコンテキストの健全性検査を外してしまう）のではなく、再取得の助言付きで
      // ハーネスの事実に分類する。ハンクが正当にコンテキスト行を持たないのはファイルがごく小さいときだけで、その形は十分に
      // まれなので、「コンテキスト無しかつ --check が拒否」を安全な読み方とする。
      // ファイル全体の「作成」や「削除」のセクションは本質的にコンテキスト行を持たない（囲むものが無い）ので、
      // コンテキストゼロの読み方は既存ファイルの編集にだけ適用する。
      // 【補足】`isTrackedFile` という関数はこのファイルに無く、実際の判定は indexHasPath（インデックス）と safeLstat
      // （ディスク上の存在）で行っている。【注意: 実装との差異】コメント中の関数名が実装と一致しない（改名の名残と思われる）。
      const patchHead = patch.split('\n').slice(0, 12);
      const isCreateOrDelete = patchHead.some(
        (l) => l === '--- /dev/null' || l === '+++ /dev/null',
      );
      const bodyLines = patch.split('\n').filter((l) => /^[ +-]/.test(l));
      const hasContext = bodyLines.some((l) => l.startsWith(' '));
      if (!isCreateOrDelete && !hasContext && bodyLines.length > 0) {
        return {
          applied: false,
          hunk: entry,
          harnessFailure: true,
          note: `hunk ${args.hunk}: the capture carries no context lines (a \`git diff -U0\` / \`--unified=0\` capture) and git apply refuses zero-context patches by design, so this refusal is about the capture's shape, not a coupling fact about the hunk. Recapture with git's default three lines of context; nothing was changed.`,
        };
      }
      // "Known to the tree" = in the INDEX or PRESENT ON DISK. Index alone is
      // not enough: a file the PR DELETED is legitimately absent from the
      // index of a PR-head checkout, and after a first (un-delete) revert it
      // exists only on disk — a second revert of that deletion hunk is the
      // ordinary already-reverted conflict (exit 1, "reset the scratch tree"),
      // not a prefix problem. Both checks consume the raw bytes. The lstat is
      // guarded: `throwIfNoEntry` suppresses only ENOENT, and a parent path
      // component that is a regular file throws ENOTDIR — which must read as
      // "not present", not escape as an exit-1 crash.
      // 「ツリーに知られている」= インデックスにある「または」ディスク上に存在する。インデックスだけでは足りない:
      // PR が「削除した」ファイルは PR の head をチェックアウトしたインデックスには正当に存在せず、1 回目の（削除取り消しの）
      // 差し戻しの後はディスク上にだけ存在する。その削除ハンクの 2 回目の差し戻しは、プレフィックスの問題ではなく、
      // 通常の「既に戻されている」衝突（exit 1、「スクラッチツリーをリセットせよ」）である。どちらの検査も生のバイト列を
      // 使う。lstat は保護してある: `throwIfNoEntry` は ENOENT しか抑制せず、親のパス要素が通常ファイルだと ENOTDIR を
      // 投げるが、それは exit-1 のクラッシュとして漏れるのではなく「存在しない」と読まれなければならない。
      const known =
        indexHasPath(tree, targetBytes) || safeLstat(targetPath) !== undefined;
      if (!known) {
        return {
          applied: false,
          hunk: entry,
          harnessFailure: true,
          note: `hunk ${args.hunk}: git apply -R -p1's target ${JSON.stringify(target)} is neither tracked nor present in ${tree} — a harness fact, not a coupling refusal about the hunk. The capture likely uses non-default diff prefixes (git strips one leading component, assuming a/ b/), or --tree points at the wrong tree. Recapture with git's default prefixes (drop --no-prefix/--src-prefix/--dst-prefix); nothing was changed.`,
        };
      }
      return {
        applied: false,
        hunk: entry,
        conflict: check.stderr || 'git apply --check refused (no error text)',
        note: `hunk ${args.hunk} does not revert independently — its context no longer matches the tree. Usually that means it overlaps another hunk's edits (a coupling worth reporting as a fact) or the tree was already mutated at those lines (reset the scratch tree and retry). The tree is unchanged.`,
      };
    }
    // --check passed. Ground the target's SHAPE before trusting it: a DIRECTORY
    // (or other non-regular file) at the resolved path — a wrong --tree can put
    // one there — makes `git apply -R` exit 0 without touching anything, so
    // applied:true would be a false witness over a byte-identical tree, the
    // shape the submodule gate above also guards. A missing target is fine (a
    // deletion being un-deleted); only an existing NON-file is refused.
    // --check は通った。それを信じる前に対象の「形」を確認する: 解決したパスにディレクトリ（やその他の非通常ファイル）が
    // あると（間違った --tree でそうなりうる）、`git apply -R` は何にも触れずに exit 0 するので、applied:true はバイト単位で
    // 同一のツリーについての偽の証拠になる。上のサブモジュールのゲートも防いでいる形である。対象が無いのは問題ない
    // （削除の取り消し）。拒否するのは、存在する「ファイルでないもの」だけである。
    const targetStat = safeLstat(targetPath);
    if (targetStat && !targetStat.isFile() && !targetStat.isSymbolicLink()) {
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `hunk ${args.hunk}: the resolved target ${JSON.stringify(target)} is a directory or special file in ${tree}, not a regular file — git apply -R exits 0 without touching it, so applied:true would be a false witness. Point --tree at the scratch worktree; nothing was changed.`,
      };
    }
    // The before/after snapshot below reads the whole target; past node's
    // 2 GiB readFileSync cap BOTH reads throw, and "unreadable twice" would be
    // misread as "unchanged" over a tree that WAS reverted. Refuse up front.
    // 下の前後のスナップショットは対象全体を読む。Node の readFileSync の 2 GiB 上限を超えると「両方の」読み取りが例外を
    // 投げ、「2 回とも読めない」が、実際に戻されたツリーについて「変化なし」と誤読されてしまう。最初に拒否する。
    const READ_CAP = 2 ** 31 - 1;
    if (targetStat && targetStat.isFile() && targetStat.size >= READ_CAP) {
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `hunk ${args.hunk}: ${JSON.stringify(target)} is ${targetStat.size} bytes, at or past the ${READ_CAP}-byte limit this command can snapshot to verify a revert actually changed the tree — a harness limit, not a fact about the hunk. Revert it by hand in the scratch tree; nothing was changed.`,
      };
    }
    // Snapshot the target BEFORE the apply, so `applied:true` can be grounded
    // in the tree having actually changed rather than in exit 0 alone: a hunk
    // whose `-`/`+` sides are byte-identical (a redaction pass that equalised
    // both sides, a hand edit) reverse-applies as an exit-0 no-op over an
    // untouched tree, and reporting it applied would send the verifier to
    // re-probe an unchanged tree and record the hunk as dead weight. `null` =
    // absent, which a creation-revert (delete) or a deletion-revert
    // (recreate) legitimately flips. A SYMLINK is snapshotted as its link
    // target (what git apply -R rewrites for a retarget section), never
    // followed: following it would read the pointed-to content — or throw
    // EISDIR twice for a directory link and read as "unchanged".
    //
    // 日本語
    // 適用の「前に」対象のスナップショットを取り、`applied:true` を exit 0 だけでなく、ツリーが実際に変化したことに
    // 根拠付けられるようにする: `-`/`+` の両側がバイト単位で同一のハンク（両側を同じにした伏せ字処理や手作業の編集）は、
    // 触れられていないツリーに対して exit 0 の何もしない逆適用になる。それを適用済みと報告すると、検証役は変化していない
    // ツリーで再プローブし、そのハンクを無駄な重しとして記録してしまう。`null` = 存在しないことで、作成の差し戻し（削除）や
    // 削除の差し戻し（再作成）で正当に反転する。シンボリックリンクはリンク先の文字列（リンク先変更のセクションで
    // git apply -R が書き換えるもの）としてスナップショットし、決してたどらない: たどるとリンク先の内容を読むか、
    // ディレクトリへのリンクでは 2 回とも EISDIR を投げて「変化なし」と読まれてしまう。
    const snapshot = (): Buffer | null => {
      try {
        const st = safeLstat(targetPath);
        if (st === undefined) return null;
        if (st.isSymbolicLink()) {
          return Buffer.concat([
            Buffer.from('symlink:'),
            readlinkSync(targetPath, { encoding: 'buffer' }),
          ]);
        }
        return readFileSync(targetPath);
      } catch {
        return null;
      }
    };
    const before = snapshot();
    // Re-read the leaf and its ancestors immediately before the write, the
    // second half of the shape `resetScratchTree` refuses twice: the gate
    // above is many spawns long, and this is the call that mutates a tree.
    // 書き込みの直前に末端とその祖先を読み直す。`resetScratchTree` が 2 回拒否する形の後半である: 上のゲートは多数の
    // プロセス起動にわたり、これがツリーを変異させる呼び出しだからである。
    const swapped = redirectReport(true);
    if (swapped !== null) return swapped;
    const apply = exec(tree, [
      ...gitEol,
      'apply',
      '-R',
      '--whitespace=nowarn',
      patchPath,
    ]);
    if (apply.error !== undefined || apply.signal !== undefined) {
      // Same misclassification the --check guard above closes, one call
      // later — with one difference the note must carry: a git killed
      // MID-apply may have left the tree partially written, so the caller
      // must reset before trusting any probe.
      // 上の --check の防御が塞ぐのと同じ誤分類が、1 回後の呼び出しで起きる。ただし note が伝えるべき違いが 1 つある:
      // 適用の「途中で」kill された git はツリーを部分的に書いたまま残した可能性があるので、呼び出し側はどのプローブを
      // 信じる前にもリセットしなければならない。
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `git apply was ${apply.error !== undefined ? `not runnable (${apply.error})` : `killed by ${apply.signal}`} after --check passed — a harness failure, not a fact about the hunk, and the tree may be PARTIALLY modified: reset the scratch tree before the next probe.`,
      };
    }
    if (apply.status !== 0) {
      // --check passed and the apply did not: the tree raced us between the
      // two calls. `--check` already proved independent revertibility, so
      // this is a harness condition, not a coupling fact about the hunk —
      // harnessFailure keeps it out of the exit-1 refusal class.
      // --check は通ったのに適用は通らなかった: 2 つの呼び出しの間にツリーが競合して変わった。`--check` が独立して戻せる
      // ことを既に証明しているので、これはハンクについての結合の事実ではなくハーネスの状態であり、harnessFailure が
      // exit-1 の拒否の類から外す。
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `hunk ${args.hunk} passed --check but failed to apply — the tree changed between the two calls, so it may be PARTIALLY modified. Reset the scratch tree and retry.`,
      };
    }
    const after = snapshot();
    const unchanged =
      before === null ? after === null : after !== null && before.equals(after);
    if (unchanged) {
      return {
        applied: false,
        hunk: entry,
        harnessFailure: true,
        note: `hunk ${args.hunk}: git apply -R exited 0 but ${JSON.stringify(target)} is byte-identical before and after — the hunk's - and + sides revert to the same bytes (a redacted or hand-edited capture), so nothing was mutated and applied:true would be a false witness over an untouched tree. Recapture the diff from git; nothing was changed.`,
      };
    }
    return {
      applied: true,
      hunk: entry,
      note: `reverted hunk ${args.hunk} (${entry.header}) in ${tree}. Re-run the probe the intact tree passed — the intact/reverted pair is the witness — and reset the scratch tree afterwards. A compiled product needs its rebuild between revert and probe, or the probe measures the previous build.`,
    };
  } catch (e) {
    // Any filesystem throw from inside the body (an ENOSPC on the patch
    // write, an unexpected stat/read failure) is a HARNESS condition. Left
    // uncaught it reaches the handler's catch-all, which maps a non-TypeError
    // to exit 1 — the coupling-fact class this command exists to keep harness
    // conditions out of — with no JSON report. Classify it instead. The tree
    // may be partially modified only if the apply had started; say so.
    // 本体の内側からのファイルシステムの例外（パッチ書き込みでの ENOSPC、予期しない stat/読み取りの失敗）はすべて
    // ハーネスの状態である。捕まえずにおくと handler の受け皿に達し、そこは TypeError 以外を exit 1 に対応付ける。
    // それはこのコマンドがハーネスの状態を締め出すために存在する結合の事実の類であり、しかも JSON レポートも出ない。
    // 代わりにここで分類する。ツリーが部分的に変更されている可能性があるのは適用が始まっていた場合だけなので、その旨を伝える。
    return {
      applied: false,
      hunk: entry,
      harnessFailure: true,
      note: `hunk ${args.hunk}: the harness hit a filesystem error (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}) — a harness failure, not a fact about the hunk. If it occurred after --check passed the tree may be PARTIALLY modified: reset the scratch tree before the next probe.`,
    };
  } finally {
    // Best effort: an EACCES (a same-uid peer chmods the staging dir mid-run;
    // `force:true` only suppresses ENOENT) must not throw out of the finally
    // and displace the return — the tree may already be reverted, and losing
    // `applied:true` reads to the caller as a refusal over a mutation that
    // happened.
    // ベストエフォート: EACCES（同じ uid の他者が実行中にステージング用ディレクトリを chmod した。`force:true` が
    // 抑制するのは ENOENT だけ）が finally から投げられて return を押しのけてはならない。ツリーは既に戻されている
    // かもしれず、`applied:true` を失うと、呼び出し側には実際に起きた変異について拒否と読まれてしまう。
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* leak over lie */
      // （嘘をつくより、一時ディレクトリを漏らす方がまし）
    }
  }
}

// 【補足】yargs のサブコマンド定義。packages/cli/src/commands/review.ts に登録される。
// yargs 層の必須チェック（demandOption / conflicts / strict）を意図的に使わず、handler 内で検証して exit 2 にしている。
// yargs 層で失敗すると CLI 全体の `.fail()` で exit 1 になり、「結合の事実」の終了コードと区別できなくなるためである。
export const revertHunkCommand: CommandModule = {
  command: 'revert-hunk',
  describe:
    'List the diff\'s hunks (--list), or apply exactly one in reverse in a tree — the "is this change load-bearing?" mutation, done by git instead of by hand',
  builder: (yargs) =>
    yargs
      // config.ts applies `.strict()` to the root parser and it propagates
      // into subcommands, so an unknown flag (`--treen`) would die in the
      // CLI-wide `.fail()` with exit 1 — the coupling-fact class — and no
      // report JSON. Opt out here (as commands/auth.ts does): the handler then
      // sees the typo as a missing --tree and exits 2 with a repair message.
      // config.ts はルートのパーサーに `.strict()` を適用し、それはサブコマンドにも伝播するので、未知のフラグ（`--treen`）は
      // CLI 全体の `.fail()` で exit 1（結合の事実の類）になり、レポートの JSON も出ない。ここでは（commands/auth.ts と同様に）
      // それを無効にする: すると handler はその打ち間違いを --tree の欠如として扱い、修正のメッセージ付きで exit 2 にする。
      .strict(false)
      .option('diff', {
        type: 'string',
        // No `demandOption`: a yargs-layer requirement fires the CLI-wide
        // `.fail()` (process.exit(1)) BEFORE the handler, landing a usage error
        // in the exit-1 refusal/coupling-fact class this command reserves for a
        // genuine revert refusal. The handler validates it and exits 2 instead.
        // `demandOption` は付けない: yargs 層の必須指定は handler より「前に」CLI 全体の `.fail()`（process.exit(1)）を
        // 発火させ、使い方の誤りを、このコマンドが本物の差し戻し拒否のために取っておく exit-1 の類に入れてしまう。
        // 代わりに handler が検証して exit 2 にする。
        describe: 'The unified diff file the plan records (required)',
      })
      .option('list', {
        type: 'boolean',
        // No `default: false`: yargs `conflicts` counts a defaulted key as
        // "given", which made --hunk unusable — measured on the first live
        // run of this command.
        // `default: false` は付けない: yargs の `conflicts` は既定値の入ったキーを「指定された」と数えるので、--hunk が
        // 使えなくなっていた。このコマンドの最初の本番実行で計測された。
        describe: 'Enumerate the hunks and their ids; touches no tree',
      })
      .option('hunk', {
        type: 'string',
        describe: 'The hunk to revert, as <path>:<n> from --list',
      })
      .option('tree', {
        type: 'string',
        describe:
          'The tree to revert in — the verifier’s scratch tree, never the shared review worktree',
      })
      .option('out', {
        type: 'string',
        describe: 'Also write the report JSON here',
      }),
  // No `.conflicts('list', 'hunk')`: like demandOption, a yargs conflict fires
  // the CLI-wide `.fail()` (exit 1) before the handler. The handler enforces it
  // and exits 2.
  // `.conflicts('list', 'hunk')` も付けない: demandOption と同様、yargs の conflict は handler より前に CLI 全体の
  // `.fail()`（exit 1）を発火させる。handler がそれを強制し、exit 2 にする。
  handler: (argv) => {
    // stdout is this command's result and the tree may already be mutated by
    // the time we write it, so a reader that left (`| head`) must not crash
    // the process on the async EPIPE path the safe writer cannot catch.
    // stdout はこのコマンドの結果であり、書き込む時点でツリーは既に変異しているかもしれない。そのため立ち去った読み手
    // （`| head`）が、安全な書き込み関数でも捕まえられない非同期の EPIPE 経路でプロセスをクラッシュさせてはならない。
    ignoreBrokenPipe();
    // Required/mutually-exclusive flags, validated HERE (exit 2, the repairable
    // class) rather than at the yargs layer (exit 1, the coupling-fact class).
    // yargs hands an ARRAY when a flag is passed twice; this is the one flag
    // validated before the try, so an array's `.trim` would throw a TypeError
    // out of the handler into the CLI crash path (exit 1, stack trace).
    // 必須／相互排他のフラグは、yargs 層（exit 1、結合の事実の類）ではなく「ここ」で検証する（exit 2、修正可能な類）。
    // フラグが 2 回渡されると yargs は「配列」を渡す。これは try の前に検証する唯一のフラグなので、配列に `.trim` を呼ぶと
    // TypeError が handler の外に投げられ、CLI のクラッシュ経路（exit 1、スタックトレース）に入ってしまう。
    const diffArg = argv['diff'] as string | string[] | undefined;
    if (Array.isArray(diffArg)) {
      writeStderrLineSafe('revert-hunk: pass --diff exactly once.');
      process.exitCode = 2;
      return;
    }
    if (diffArg === undefined || diffArg.trim() === '') {
      writeStderrLineSafe(
        'revert-hunk: --diff <file> is required (the unified diff the plan records).',
      );
      process.exitCode = 2;
      return;
    }
    if (argv['list'] && argv['hunk'] !== undefined) {
      writeStderrLineSafe(
        'revert-hunk: --list and --hunk are mutually exclusive — pass --list to enumerate, or --hunk with --tree to revert one.',
      );
      process.exitCode = 2;
      return;
    }
    const out = argv['out'] as string | undefined;
    try {
      if (out !== undefined) assertWritableOutPath(out);
      // A mistyped --diff must exit 2 (repair the invocation) with the
      // reason named — an ENOENT escaping readFileSync would exit 1, the
      // refused-revert class, and a calling script would record a coupling
      // fact for a typo.
      // 打ち間違えた --diff は、理由を示して exit 2（呼び出しを直せ）にしなければならない。readFileSync から漏れた ENOENT は
      // exit 1（拒否された差し戻しの類）になり、呼び出し側スクリプトは打ち間違いを結合の事実として記録してしまう。
      const diffPath = resolve(String(argv['diff']));
      let diffReadable = existsSync(diffPath) && statSync(diffPath).isFile();
      if (diffReadable) {
        // isFile() does not imply readable — a mode-000 file (or one owned by
        // another pipeline stage) exists and is a file yet throws EACCES on
        // read. Probe R_OK so that surfaces as exit 2 here, not exit 1 from
        // deep in the read.
        // isFile() は読めることを意味しない: mode 000 のファイル（や別のパイプライン段が所有するファイル）は存在し
        // ファイルでもあるが、読むと EACCES を投げる。R_OK を確かめ、それが読み取りの奥からの exit 1 ではなく、
        // ここで exit 2 として表に出るようにする。
        try {
          accessSync(diffPath, constants.R_OK);
        } catch {
          diffReadable = false;
        }
      }
      if (!diffReadable) {
        writeStderrLineSafe(
          `revert-hunk: --diff ${JSON.stringify(String(argv['diff']))} is not a readable file — check the path.`,
        );
        process.exitCode = 2;
        return;
      }
      let report: object;
      if (argv['list']) {
        report = {
          hunks: listHunks(
            readFileSync(resolve(String(argv['diff'])), 'latin1'),
          ),
        };
      } else {
        const hunk = argv['hunk'] as string | undefined;
        const tree = argv['tree'] as string | undefined;
        if (!hunk || !tree) {
          writeStderrLineSafe(
            'revert-hunk: pass --list to enumerate, or both --hunk <path>:<n> and --tree <path> to revert one.',
          );
          process.exitCode = 2;
          return;
        }
        const r = runRevertHunk({ diff: String(argv['diff']), tree, hunk });
        // The JSON is the report; the exit code is the branch a calling
        // script takes. A harness failure (git unrunnable, killed) is the
        // repairable class — exit 2, like a mistyped --diff — never exit 1,
        // which a script records as a real refusal / coupling fact.
        // JSON がレポートであり、終了コードは呼び出し側スクリプトが取る分岐である。ハーネスの失敗（git が実行できない、
        // kill された）は修正可能な類で、打ち間違えた --diff と同様に exit 2 にする。スクリプトが本物の拒否／結合の事実
        // として記録する exit 1 には決してしない。
        if (r.harnessFailure) process.exitCode = 2;
        else if (!r.applied) process.exitCode = 1;
        report = r;
      }
      const text = JSON.stringify(report, null, 2);
      // stdout first — and the SAFE variant: the exit code already carries
      // `applied`'s semantics, and by this line the tree may already be
      // mutated, so neither an --out failure nor stdout's reader having gone
      // away (EPIPE from `qwen … | head`) may crash the process into the
      // refused class over a revert that happened.
      // stdout を先に、しかも「安全な」版で書く: 終了コードは既に `applied` の意味を担っており、この行の時点でツリーは
      // 既に変異しているかもしれない。そのため --out の失敗も、stdout の読み手の消失（`qwen … | head` からの EPIPE）も、
      // 実際に起きた差し戻しについてプロセスをクラッシュさせ、拒否の類に落としてはならない。
      writeStdoutLineSafe(text);
      if (out !== undefined) {
        try {
          mkdirSync(dirname(resolve(out)), { recursive: true });
          writeFileSync(resolve(out), `${text}\n`, 'utf8');
        } catch (err) {
          writeStderrLineSafe(
            `revert-hunk: the report was printed above but --out failed: ${(err as Error).message}`,
          );
        }
      }
    } catch (err) {
      writeStderrLineSafe(`revert-hunk: ${(err as Error).message}`);
      // 【補足】TypeError（assertWritableOutPath が --out の誤りに対して投げるものなど、呼び出し側で直せるもの）は 2、
      // それ以外の予期しない例外は 1 とする。
      process.exitCode = err instanceof TypeError ? 2 : 1;
    }
  },
};
