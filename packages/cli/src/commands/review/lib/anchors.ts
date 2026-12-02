/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Resolve a review finding's location from a **code snippet** instead of
// trusting a line number the model counted out by hand.
//
// The old contract asked each review agent for `<file>:<line>`. A line number
// is not something an agent reads; it is something it *derives*, by counting
// hunk headers and `+` lines across a diff it is paging through 25 000
// characters at a time. Agents miscount. GitHub then answers the whole Create
// Review call with a 422 — all-or-nothing, so one bad anchor sank every finding
// in the review, Criticals included — and the recovery path dropped the
// offender: an unanchorable Suggestion was discarded from the PR outright.
// Findings that were *correct about the code* were being thrown away because
// the model was wrong about arithmetic.
//
// So the agent now quotes the line instead of numbering it — a verbatim copy of
// what it is commenting on, which is the one thing it demonstrably has in front
// of it — and the number is computed here, from the diff, by consecutive-line
// matching. It is the same move `compose-review` made for the verdict: the part
// a model reasons about badly becomes the part a subcommand computes.
//
// Because every candidate line is collected from **inside a hunk**, a resolved
// anchor is a valid GitHub anchor by construction. The 422 class this module
// replaces cannot be reached from a `resolved` result.
//
// 日本語
// レビュー指摘の位置を、モデルが手で数えた行番号を信用するのではなく「コード片（snippet）」から解決する。
//
// 以前の仕様では各レビューエージェントに `<file>:<line>` を求めていた。行番号はエージェントが「読む」もの
// ではなく、25,000 文字ずつページングしながら差分のハンクヘッダーと `+` 行を数えて「導く」ものであり、
// エージェントは数え間違える。すると GitHub はレビュー作成（Create Review）の呼び出し全体を 422 で拒否する。
// これは全か無か（all-or-nothing）なので、不正なアンカー 1 つでレビュー内の全指摘（Critical を含む）が沈み、
// 回復処理は問題の指摘を落としていた。アンカーを付けられない Suggestion は PR から完全に破棄された。
// 「コードについては正しい」指摘が、モデルの算数の誤りのせいで捨てられていたのである。
//
// そこでエージェントには行番号の代わりに行そのものを引用させる（コメント対象の逐語コピーで、エージェントが
// 確実に目の前に持っている唯一のもの）。行番号はここで差分から連続行一致によって計算する。これは
// `compose-review` が判定（verdict）について行ったのと同じ手法で、モデルが苦手な推論部分をサブコマンドが計算する。
//
// 候補行はすべて「ハンクの内側」から集めるので、解決済みアンカーは構造上必ず有効な GitHub アンカーになる。
// このモジュールが置き換えた 422 の類は `resolved` の結果からは発生し得ない。
//
// 【補足】主な呼び出し元:
//   - packages/cli/src/commands/review/resolve-anchors.ts（resolveAnchors: 指摘のスニペットを行番号に解決）
//   - packages/cli/src/commands/review/submit.ts（validateNewSideAnchors: 手入力の行番号を投稿前に検証、Aone 向け）
//   - packages/cli/src/commands/review/findings.ts（AnchorRequest 型）
// 解決の段階（tier）は「完全一致 → インデント無視 → 行内の部分一致」の順に弱くなり、曖昧なら推測せず unmatched を返す。

import { parseDiff, type DiffFile } from './diff-plan.js';

/** One line of the post-change side of a file, as the diff renders it. （差分に表示される、変更後ファイル側の 1 行） */
export interface NewSideLine {
  /** 1-based line number in the post-change file. （変更後ファイルでの 1 始まりの行番号） */
  newLine: number;
  /** The line's text, diff marker stripped. （差分記号を除いた行の本文） */
  text: string;
  /** True for a `+` line; false for an unchanged context line in the hunk. （`+` 行なら true、ハンク内の未変更コンテキスト行なら false） */
  added: boolean;
}

/**
 * How hard we had to work to match. Reported so the caller can see how much
 * the resolution leaned on normalisation rather than on the diff's own text.
 *
 * 日本語
 * 一致させるのにどれだけ手を加えたか。差分の本文そのものでなく正規化にどれだけ頼ったかを呼び出し側が
 * 確認できるよう報告する。
 * 【補足】`-added` は追加行（`+`）を含む範囲、`-context` は未変更のコンテキスト行だけの範囲に一致したことを表す。
 */
export type MatchTier =
  /** Byte-identical to added lines. What a well-formed anchor hits. （追加行とバイト単位で一致。正しく書かれたアンカーはこれになる） */
  | 'exact-added'
  /** Byte-identical, but landed on context lines the hunk carries. （バイト単位で一致したが、ハンク内のコンテキスト行に当たった） */
  | 'exact-context'
  /** Matched only after normalising indentation. （インデントを正規化して初めて一致した） */
  | 'loose-added'
  | 'loose-context'
  /**
   * Matched as a fragment INSIDE a longer hunk line, not as the whole line —
   * the shape a file whose paragraphs are single multi-KB lines produces.
   * （行全体ではなく、より長いハンク行の「内部」の断片として一致した。段落が数 KB の 1 行で書かれたファイルで起きる形）
   */
  | 'substring-added'
  | 'substring-context';

// 【補足】1 つのアンカー解決の結果。status が 'resolved' なら line/startLine/tier 等が入り、
// 'unmatched' なら reason に理由が入る（判別共用体ではなく省略可能フィールドで表現している）。
export interface AnchorResolution {
  status: 'resolved' | 'unmatched';
  /**
   * The line to anchor a GitHub comment on: the **last** line of the matched
   * range. GitHub's inline comments hang off the end of a multi-line range
   * (`start_line` .. `line`), so a single-line anchor has `line === startLine`.
   *
   * 日本語
   * GitHub コメントを付ける行で、一致した範囲の「最後」の行。GitHub のインラインコメントは複数行範囲
   * （`start_line` .. `line`）の末尾に付くので、1 行のアンカーでは `line === startLine` となる。
   */
  line?: number;
  startLine?: number;
  /** How many places in the file the snippet matched. >1 means it was ambiguous. （ファイル内でスニペットが一致した箇所数。2 以上なら曖昧だった） */
  matchCount?: number;
  tier?: MatchTier;
  /**
   * True when the snippet matched more than once and the winner was picked by
   * proximity to the agent's claimed line (or, with no claim, by first-wins).
   * A caller that wants to be strict can treat this as "ask for a longer anchor".
   *
   * 日本語
   * スニペットが複数箇所に一致し、エージェントが主張した行への近さ（主張がなければ先勝ち）で勝者を選んだ場合に true。
   * 厳格にしたい呼び出し側は、これを「より長いアンカーを求める」合図として扱える。
   * 【補足】【注意: 実装との差異】pick() は主張行が無く候補が複数ある場合に先勝ちせず、追加行を含む候補が 1 つだけのときのみ選ぶ
   * （そうでなければ null → unmatched）。「first-wins」の記述は現在の実装と一致しない。
   */
  ambiguous?: boolean;
  /**
   * How far the agent's claimed line was from where the snippet actually
   * starts. Non-zero means it miscounted. Useful to log, not to gate on.
   *
   * Measured against `startLine`, **not** `line`. An agent names the first line
   * of the code it is talking about; `line` is the *last* line of the match,
   * because that is where GitHub hangs a multi-line comment. Comparing the
   * claim to `line` scores a perfectly-counted three-line anchor as "off by
   * two" — which is not an agent error at all, it is the anchor's own length.
   * Measured that way, a dogfood run on PR #6754 reported 8 of 12 findings as
   * "corrected" when all 12 agents had in fact been exactly right.
   *
   * 日本語
   * エージェントが主張した行と、スニペットが実際に始まる行との距離。0 でなければ数え間違えている。
   * ログには有用だが、判定の条件には使わない。
   *
   * `line` ではなく `startLine` と比べる。エージェントは話題にしているコードの最初の行を挙げるが、`line` は
   * GitHub が複数行コメントを付ける位置なので一致範囲の「最後」の行である。主張を `line` と比べると、正しく数えた
   * 3 行アンカーが「2 行ずれ」と評価される。これはエージェントの誤りではなくアンカー自身の長さである。
   * その方法で測っていたときは、PR #6754 の実地試験で 12 件中 8 件が「修正された」と報告されたが、実際には
   * 12 エージェントすべてが正確だった。
   */
  drift?: number;
  /** Why an `unmatched` result did not resolve. （`unmatched` の結果が解決できなかった理由） */
  reason?: string;
}

/**
 * Extract the post-change lines a file's hunks render, with their real line
 * numbers.
 *
 * Deliberately re-walks the hunk bodies rather than teaching `parseDiff` to
 * collect text: `parseDiff` underwrites the chunk plan's tiling guarantee — the
 * thing that lets the review assert every line was assigned to some agent — and
 * that is not a function to grow a second reason to change. All the delicate
 * work (path quoting, `--- `/`+++ ` sequences appearing inside a hunk body) has
 * already happened by the time we have `file.hunks`; the body walk below needs
 * none of it.
 *
 * 日本語
 * ファイルのハンクが表示する変更後の行を、実際の行番号付きで取り出す。
 *
 * `parseDiff` に本文の収集を覚えさせるのではなく、あえてハンク本体を歩き直す。`parseDiff` はチャンク計画の
 * 敷き詰め保証（全行がいずれかのエージェントに割り当てられたとレビューが主張できる根拠）を支えており、
 * 変更理由を 2 つ目に増やすべき関数ではない。繊細な処理（パスの引用符、ハンク本体に現れる `--- `/`+++ ` の列）は
 * `file.hunks` を得た時点で済んでおり、下の本体走査はそのいずれも必要としない。
 *
 * 【補足】処理の流れ: 各ハンクについて newStart から行カーソルを進め、`+` 行は added=true、
 * ` `（または空行）はコンテキストとして added=false で記録し、`-` 行と `\ No newline` はカーソルを進めない。
 */
export function collectNewSideLines(
  diffText: string,
  file: DiffFile,
): NewSideLine[] {
  const lines = diffText.split('\n');
  const out: NewSideLine[] = [];

  for (const hunk of file.hunks) {
    // A pure-deletion hunk (`@@ -3,4 +2,0 @@`) occupies no new-side line, so
    // there is nothing in it to anchor to — and GitHub 422s an attempt.
    // 削除だけのハンク（`@@ -3,4 +2,0 @@`）は変更後側の行を持たないので、アンカーを付ける対象がなく、
    // 付けようとすると GitHub は 422 を返す。
    if (hunk.newCount === 0) continue;

    let newCursor = hunk.newStart;
    // `diffStart` is the `@@` header itself; the body is what follows.
    // `diffStart` は `@@` ヘッダー行自体で、本体はその次の行から始まる（diffStart/diffEnd は 1 始まりの差分行番号）。
    for (let n = hunk.diffStart + 1; n <= hunk.diffEnd; n++) {
      const raw = lines[n - 1];
      if (raw === undefined) break;

      if (raw.startsWith('+')) {
        out.push({ newLine: newCursor, text: raw.slice(1), added: true });
        newCursor++;
      } else if (raw.startsWith('-')) {
        // Removed: exists only on the old side. No new-side line number, and
        // nothing a right-side comment can hang off.
        // 削除行: 変更前側にしか存在しない。変更後側の行番号を持たず、右側（RIGHT）のコメントを付けられない。
      } else if (raw.startsWith(' ') || raw === '') {
        // Context. Present on the new side, not written by this diff — and
        // still a legal GitHub anchor, because it is rendered inside the hunk.
        // (`diff.suppressBlankEmpty` decides whether a blank context line
        // arrives as a lone space or as an empty record; accept both.)
        // コンテキスト行。変更後側に存在するがこの差分が書いたものではない。ハンク内に表示されるので、
        // GitHub のアンカーとしては有効。（空のコンテキスト行が空白 1 文字で来るか空レコードで来るかは
        // `diff.suppressBlankEmpty` 設定次第なので、両方を受け付ける。）
        out.push({
          newLine: newCursor,
          text: raw.startsWith(' ') ? raw.slice(1) : '',
          added: false,
        });
        newCursor++;
      }
      // Anything else — `\ No newline at end of file` — is not a line of the
      // file and must not advance the cursor.
      // それ以外（`\ No newline at end of file` など）はファイルの行ではないので、カーソルを進めてはならない。
    }
  }
  return out;
}

/** Trailing whitespace is not signal; an editor or a formatter may add it. （行末の空白は意味を持たない。エディターやフォーマッターが付けることがある） */
function normalizeExact(s: string): string {
  return s.replace(/\s+$/, '');
}

/** Indentation-insensitive: the last resort before giving up. （インデントを無視する。諦める前の最後の手段） */
function normalizeLoose(s: string): string {
  return s.trim();
}

/**
 * Split an anchor into comparable lines, dropping blank lines at either end.
 *
 * An agent that quotes from a diff sometimes copies the `+` markers with it.
 * That is not a mistake worth failing over, but neither is it safe to strip a
 * leading `+` unconditionally — `+ 1` is a real line of code in plenty of
 * languages. So a marker-stripped reading is offered as a *second* candidate,
 * tried only if the faithful one matches nothing, and only when **every**
 * non-blank line carries a marker (one line starting with `+` is code; all of
 * them starting with `+` is a copied diff).
 *
 * 日本語
 * アンカーを比較用の行配列に分割し、前後の空行を落とす。
 *
 * 差分から引用するエージェントは `+` 記号まで一緒にコピーすることがある。それで失敗させるほどの誤りでは
 * ないが、先頭の `+` を無条件に外すのも安全ではない（`+ 1` は多くの言語で実際のコード行になり得る）。
 * そこで記号を外した読み方を「2 番目の」候補として提示し、忠実な読み方が何にも一致しない場合に限り、
 * かつ空でない「全」行に記号がある場合だけ試す（1 行だけ `+` で始まればコード、全行が `+` で始まれば
 * コピーされた差分）。
 * 【補足】戻り値は「読み方（variant）」の配列で、各要素が行配列。[0] は常に忠実な読み方。
 */
function anchorVariants(anchor: string): string[][] {
  const lines = anchor.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length === 0) return [];

  // The faithful reading always goes first, so a snippet that IS in the diff
  // verbatim can never be mangled by a marker interpretation below it.
  // 忠実な読み方を常に最初に置く。差分に逐語的に存在するスニペットが、下の記号解釈で壊されることがないようにする。
  const variants = [lines];

  const meaningful = lines.filter((l) => l.trim() !== '');
  if (meaningful.length > 0 && meaningful.every((l) => /^\+/.test(l))) {
    variants.push(lines.map((l) => (l.startsWith('+') ? l.slice(1) : l)));
  }

  // A whole hunk region copied verbatim: `+` lines interleaved with ` ` context
  // and `-` deletions. "Copy VERBATIM from the diff" invites exactly this, and
  // the reading above rejects it (not every line starts with `+`), so it used to
  // match no tier at all — the marker column survives even the loose trim.
  //
  // The new side of a diff region *is* its `+` and ` ` lines with the marker
  // column removed and the `-` lines dropped, and those lines are consecutive in
  // the post-change file by construction, so this reconstruction is exact rather
  // than fuzzy. Requiring one `+` keeps it away from ordinary indented code,
  // every line of which begins with a space and would otherwise have its first
  // character eaten.
  // Git's `\ No newline at end of file` is metadata, not a line of the file, and
  // a region copied verbatim from the end of a diff brings it along. It carries
  // no marker column, so it used to disqualify the whole region from the
  // hunk-region reading and an otherwise unique anchor came back unmatched.
  //
  // 日本語
  // ハンク領域をそのままコピーした場合: `+` 行がコンテキストの ` ` 行や削除の `-` 行と混在する。
  // 「差分から逐語的にコピーせよ」という指示はまさにこれを招き、上の読み方は（全行が `+` で始まらないので）
  // これを拒否する。そのため以前はどの段階にも一致しなかった（記号の列は loose の trim でも残る）。
  //
  // 差分領域の変更後側とは、`+` 行と ` ` 行から記号の列を除き `-` 行を捨てたものであり、それらは構造上
  // 変更後ファイルで連続している。したがってこの再構成はあいまい一致ではなく厳密である。`+` を 1 つ以上
  // 要求するのは、全行が空白で始まる通常のインデント付きコードの先頭文字を食べないようにするため。
  // Git の `\ No newline at end of file` はファイルの行ではなくメタデータで、差分の末尾から逐語的にコピーした
  // 領域には一緒に付いてくる。記号の列を持たないため、以前はこれがあるだけで領域全体がハンク領域としての
  // 読み方から外れ、本来一意なアンカーが unmatched になっていた。
  const NO_NEWLINE = /^\\ No newline at end of file$/;
  const marked = lines.filter((l) => l !== '' && !NO_NEWLINE.test(l));
  if (
    marked.length > 0 &&
    marked.every((l) => /^[+\- ]/.test(l)) &&
    marked.some((l) => l.startsWith('+'))
  ) {
    variants.push(
      lines
        .filter((l) => !l.startsWith('-') && !NO_NEWLINE.test(l))
        .map((l) => l.slice(1)),
    );
  }
  return variants;
}

/**
 * Every start index at which `needle` matches `hay` as a **consecutive** run.
 *
 * Consecutive in the post-change file, not merely in the array: a candidate run
 * whose line numbers jump (the gap between two hunks) is not a contiguous
 * snippet of the file and must not match one.
 *
 * 日本語
 * `needle` が `hay` に「連続した」並びとして一致する開始インデックスをすべて返す。
 *
 * 配列上で連続しているだけでなく、変更後ファイル上で連続していること。行番号が飛ぶ候補の並び
 * （2 つのハンクの間の隙間）はファイルの連続した断片ではないので、一致させてはならない。
 * 【補足】素朴な O(n×m) の走査。norm で正規化した文字列同士を比べ、newLine が 1 ずつ増えているかも確認する。
 */
function matchRuns(
  hay: NewSideLine[],
  needle: string[],
  norm: (s: string) => string,
): number[] {
  const starts: number[] = [];
  if (needle.length === 0 || hay.length < needle.length) return starts;

  const normNeedle = needle.map(norm);
  for (let i = 0; i + normNeedle.length <= hay.length; i++) {
    let ok = true;
    for (let j = 0; j < normNeedle.length; j++) {
      const cell = hay[i + j];
      if (norm(cell.text) !== normNeedle[j]) {
        ok = false;
        break;
      }
      if (j > 0 && cell.newLine !== hay[i + j - 1].newLine + 1) {
        ok = false;
        break;
      }
    }
    if (ok) starts.push(i);
  }
  return starts;
}

/** One place the snippet could go. （スニペットが当てはまり得る 1 箇所） */
interface Candidate {
  startLine: number;
  line: number;
  /**
   * True when the run **contains** a `+` line.
   *
   * Not "every line is added". A two-line anchor spanning a context line and the
   * added line under it is exactly what a finding about a changed line looks
   * like, and `every` called that run "context" — indistinguishable from a
   * wholly-unchanged duplicate elsewhere in the file. The added-preference then
   * could not tell them apart and gave up. What matters is which candidate
   * touches the diff.
   *
   * 日本語
   * 範囲が `+` 行を「含む」場合に true。
   *
   * 「全行が追加行」ではない。コンテキスト行とその下の追加行にまたがる 2 行アンカーは、変更行についての
   * 指摘としてまさに典型的な形だが、`every` だとそれを「コンテキスト」と判定し、ファイル内の別の場所にある
   * まったく未変更の重複と区別できなかった。結果として追加行優先の規則が両者を見分けられずに諦めていた。
   * 重要なのは、どの候補が差分に触れているかである。
   */
  added: boolean;
}

/**
 * Every place `needle` fits, under one normalisation, across the whole hunk.
 *
 * Added and context lines are searched **together**, not in separate passes.
 * Searching added-only first and returning on the first hit reports
 * `matchCount: 1, ambiguous: false` for a snippet that also sits on a context
 * line elsewhere — which is not a tie broken, it is a tie the resolver never
 * saw. When the agent's claim points at the context copy, that "unambiguous"
 * answer is the wrong line, reported with full confidence.
 *
 * 日本語
 * 1 つの正規化のもとで、ハンク全体のうち `needle` が当てはまる場所をすべて返す。
 *
 * 追加行とコンテキスト行は別々の走査ではなく「一緒に」検索する。追加行だけを先に探して最初の一致で返すと、
 * 別の場所のコンテキスト行にもあるスニペットに対して `matchCount: 1, ambiguous: false` を報告してしまう。
 * それは同点を解決したのではなく、解決側が同点に気付いていないだけである。エージェントの主張がコンテキスト側の
 * コピーを指している場合、その「曖昧でない」答えは自信満々に報告された誤った行になる。
 */
function candidatesFor(
  hay: NewSideLine[],
  needle: string[],
  norm: (s: string) => string,
): Candidate[] {
  return matchRuns(hay, needle, norm).map((i) => {
    const run = hay.slice(i, i + needle.length);
    return {
      startLine: run[0].newLine,
      line: run[run.length - 1].newLine,
      added: run.some((l) => l.added),
    };
  });
}

/**
 * Pick one candidate, or null when the choice cannot be made honestly.
 *
 * With a claimed line, nearest-to-the-claim wins: the claim and the snippet are
 * independent signals, and together they are far stronger than either alone.
 *
 * With **no** claim and more than one candidate, an added line beats a context
 * line — an anchor is supposed to quote added code. If that still leaves more
 * than one, there is nothing left to choose with, and guessing would post a
 * comment on code the finding is not about. Return null and let the caller
 * report it unmatched: an unmatched finding is loud and recoverable, a
 * confidently wrong anchor is neither.
 *
 * 日本語
 * 候補を 1 つ選ぶ。誠実に選べない場合は null。
 *
 * 主張された行があれば、それに最も近い候補が勝つ。主張とスニペットは独立した手がかりであり、
 * 組み合わせればどちらか単独よりはるかに強い。
 *
 * 主張が「無く」候補が複数ある場合は、追加行がコンテキスト行に勝つ（アンカーは追加コードを引用するはずだから）。
 * それでも複数残るなら選ぶ材料がもう無く、推測すると指摘の対象でないコードにコメントを付けてしまう。
 * null を返して呼び出し側に unmatched と報告させる。unmatched の指摘は目立ち回復可能だが、自信満々の
 * 誤ったアンカーはそのどちらでもない。
 */
function pick(cands: Candidate[], claimedLine?: number): Candidate | null {
  if (cands.length === 1) return cands[0];

  if (claimedLine !== undefined) {
    // Nearest to the claim — but only if exactly one candidate *is* nearest.
    // A `reduce` that keeps the incumbent on a tie silently prefers the earlier
    // one, and "earlier" is not a reason: with matches at 10 and 12 and a claim
    // of 11, nothing distinguishes them, and answering 10 with a straight face
    // attaches a blocker to whichever occurrence happened to come first.
    // 主張に最も近いもの。ただし最も近い候補が「ちょうど 1 つ」の場合に限る。同点で現職を保持する `reduce` は
    // 黙って先の候補を優先するが、「先にある」ことは理由にならない。10 行目と 12 行目に一致があり主張が 11 なら
    // 両者を区別する材料はなく、平然と 10 を答えると、たまたま先に現れた箇所にブロッカーを付けることになる。
    const dist = (c: Candidate) => Math.abs(c.startLine - claimedLine);
    // A loop, not `Math.min(...)`. The spread turns every candidate into a
    // function argument, and a diff with enough repeated lines — a minified
    // bundle, a generated table — crosses the engine's argument limit and throws
    // a RangeError that takes the whole anchor batch down with it. Measured on
    // Node 22: fine at 125 000 candidates, RangeError at 200 000.
    // `Math.min(...)` ではなくループを使う。スプレッド構文は全候補を関数引数に変えるので、繰り返し行が十分多い
    // 差分（minify されたバンドルや生成された表）ではエンジンの引数上限を超えて RangeError を投げ、アンカーの
    // バッチ全体を巻き込んで落とす。Node 22 で測定: 125,000 候補では問題なし、200,000 で RangeError。
    let best = Infinity;
    for (const c of cands) best = Math.min(best, dist(c));
    const nearest = cands.filter((c) => dist(c) === best);
    return nearest.length === 1 ? nearest[0] : null;
  }

  const added = cands.filter((c) => c.added);
  return added.length === 1 ? added[0] : null;
}

/**
 * Short fragments sit inside half the lines a diff renders — `}`, `return;` —
 * so the containment tiers take only snippets long enough that a hit says
 * something: past the one-token class, where a match starts to name a place.
 *
 * 日本語
 * `}` や `return;` のような短い断片は差分の行の半分に含まれてしまう。そのため部分一致の段階は、一致したことに
 * 意味がある程度に長いスニペット（1 トークン程度を超え、一致が場所を特定し始める長さ）だけを扱う。
 */
const MIN_SUBSTRING_LENGTH = 12;

/** Whitespace runs collapsed to one space — the loose reading of containment. （連続する空白を 1 つにまとめる。部分一致の緩い読み方） */
function normalizeCollapsed(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * The last tier: a single-line snippet matched as a fragment INSIDE a hunk
 * line, reported at the containing line. A file whose paragraphs are single
 * multi-KB lines — SKILL.md is one — defeats every whole-line tier above,
 * because the quote is in the diff, just not the WHOLE of any line; there the
 * natural anchor is a mid-line fragment, and containment is what places it.
 *
 * A multi-line snippet cannot sit inside one line. With `midLineOnly`, a
 * candidate whose line equals the fragment modulo surrounding whitespace is
 * dropped: that shape is an indentation guess stacked on a marker guess, the
 * stack the whole-line tiers refuse. `resolveAnchor` sets it when retrying
 * the marker-stripped reading. Same safety shape as the whole-line
 * tiers — a hit on several lines is decided by the claimed line or refused,
 * and the whitespace-collapsed reading earns its place only when it is the
 * ONLY place the fragment could go. A resolved fragment sits inside a hunk by
 * construction, exactly like a whole-line resolution, so it is a valid GitHub
 * anchor; it is weaker evidence about WHICH line, and the tier says so.
 *
 * 日本語
 * 最後の段階: 1 行のスニペットをハンク行の「内部」の断片として一致させ、それを含む行として報告する。
 * 段落が数 KB の 1 行で書かれたファイル（SKILL.md がそう）では、引用は差分中にあるがどの行の「全体」でもないので、
 * 上の行全体での段階はすべて失敗する。そこでは行の途中の断片が自然なアンカーであり、包含関係で位置を決める。
 *
 * 複数行のスニペットは 1 行の内部に収まり得ない。`midLineOnly` が指定されると、空白を除けば断片と同一になる
 * 候補行を落とす。その形は記号の推測の上にインデントの推測を重ねたもので、行全体の段階が拒否する重ね方である。
 * `resolveAnchor` は記号を外した読み方を再試行するときにこれを指定する。安全性の形は行全体の段階と同じで、
 * 複数行に一致したら主張行で決めるか拒否し、空白をまとめた読み方は断片が入り得る「唯一の」場所である場合に
 * のみ採用する。解決された断片は行全体の解決と同じく構造上ハンク内にあるので有効な GitHub アンカーだが、
 * 「どの行か」についての証拠としては弱く、tier がそれを示す。
 */
function substringResolution(
  hay: NewSideLine[],
  needleLines: string[],
  claimedLine?: number,
  midLineOnly = false,
): AnchorResolution | null {
  if (needleLines.length !== 1) return null;
  const needle = normalizeExact(needleLines[0]);
  const collapsed = normalizeCollapsed(needle);
  // A marker-stripped reading can reduce to nothing — a bare `+` quoting an
  // added blank line. `''.includes('')` is true of every line, so an empty
  // needle would "sit inside" every hunk and prescribe a longer stretch of a
  // line it does not sit in; report nothing and let the caller fall through
  // to the honest absence reason.
  // 記号を外した読み方は空になり得る（追加された空行を引用した単独の `+`）。`''.includes('')` はどの行でも true
  // なので、空の needle は全ハンクに「含まれる」ことになり、含まれてもいない行のより長い部分を引用せよと誤って
  // 指示してしまう。何も報告せず、呼び出し側に正直な「見つからない」理由へ進ませる。
  if (collapsed.length === 0) return null;

  const sitsInside = (l: NewSideLine): boolean =>
    l.text.includes(needle) || normalizeCollapsed(l.text).includes(collapsed);
  // A containing line that EQUALS the fragment modulo whitespace is not
  // mid-line containment — it is the indentation guess stacked on the marker
  // guess the whole-line tiers refuse. With `midLineOnly`, every reading
  // below drops such a line.
  // 空白を除けば断片と「等しい」行は行の途中での包含ではなく、行全体の段階が拒否する「記号の推測の上に
  // インデントの推測を重ねたもの」である。`midLineOnly` のとき、以下のすべての読み方でその行を除外する。
  const lineGuess = (l: NewSideLine): boolean =>
    midLineOnly && normalizeCollapsed(l.text) === collapsed;
  // When that filter — not absence — is what refused the reading, say so:
  // the quote IS in the hunk, and the generic absence reason would claim
  // otherwise and key the recovery to re-attribution.
  // 「存在しない」のではなくこのフィルターが拒否の原因であるなら、そう伝える。引用はハンク内に「ある」のに、
  // 一般的な不在の理由ではそうでないと主張し、回復策を「別ファイルへの帰属し直し」に向けてしまう。
  const indentationRefusal: AnchorResolution | null = hay.some(lineGuess)
    ? {
        status: 'unmatched',
        reason:
          'the marker-stripped reading matches a hunk line only after its ' +
          'indentation is normalised — quote the line verbatim, with its ' +
          'indentation',
      }
    : null;
  // A containing line equal to the fragment modulo whitespace keeps the
  // equal-line reading alive — the agent may have meant THAT line and dropped
  // its indentation. Resolving to a different containment line while it is a
  // candidate would choose between the two readings with nothing to choose:
  // the confident misplacement this tier exists to refuse. The refusal
  // outranks any remaining containment candidate.
  // 空白を除けば断片と等しい行があると、その行を指す読み方が生き残る（エージェントはその行を意図しインデントを
  // 落としたのかもしれない）。それが候補である間に別の包含行へ解決すると、選ぶ材料のないまま 2 つの読み方から
  // 選ぶことになり、この段階が拒否するための自信満々の誤配置になる。この拒否は残りのどの包含候補よりも優先する。
  if (indentationRefusal) return indentationRefusal;

  // The floor measures what the collapsed matching pass actually runs on: a
  // padded quote is longer than its collapsed core, and the core is what
  // that weakest reading matches with.
  // 下限は、空白をまとめた一致処理が実際に扱う文字列で測る。前後に空白を含む引用はまとめた中身より長いが、
  // 最も弱いその読み方が一致に使うのは中身のほうである。
  if (collapsed.length < MIN_SUBSTRING_LENGTH) {
    // Too short to place — but when it IS inside a hunk line, say so: the
    // generic absence reason would claim the quote appears nowhere (false
    // here) and key the recovery to re-attribution, when the only remedy is
    // a longer fragment.
    // 短すぎて位置を決められない。ただしハンク行の中に「ある」ならそう伝える。一般的な不在の理由は引用が
    // どこにも無い（ここでは偽）と主張し、回復策を帰属し直しに向けてしまうが、唯一の対処はより長い断片の引用である。
    if (hay.some((l) => !lineGuess(l) && sitsInside(l))) {
      return {
        status: 'unmatched',
        reason:
          'the snippet sits inside a hunk line but is shorter than ' +
          `${MIN_SUBSTRING_LENGTH} characters — too short to place a line ` +
          'reliably; quote a longer stretch of the line it sits in',
      };
    }
    return indentationRefusal;
  }

  // 【補足】[exact かどうか, 正規化関数] のタプル配列。まずそのまま（exact）、次に空白をまとめて（loose）試す。
  const norms: Array<[boolean, (s: string) => string]> = [
    [true, (s) => s],
    [false, normalizeCollapsed],
  ];
  for (const [exact, norm] of norms) {
    const normNeedle = norm(needle);
    // One candidate per LINE: a fragment repeated inside one line places the
    // comment on that line either way, and counting the repetitions would
    // report an ambiguity the resolver does not actually have.
    // 候補は「行」ごとに 1 つ。1 行の中で断片が繰り返されても、どちらにせよその行にコメントが付くので、
    // 繰り返し回数を数えると解決側が実際には持っていない曖昧さを報告してしまう。
    const cands: Candidate[] = hay
      .filter((l) => norm(l.text).includes(normNeedle))
      .filter((l) => !lineGuess(l))
      .map((l) => ({ startLine: l.newLine, line: l.newLine, added: l.added }));
    if (cands.length === 0) continue;

    if (!exact && cands.length > 1) {
      return {
        status: 'unmatched',
        reason:
          'the snippet sits inside more than one hunk line only after its ' +
          'whitespace is normalised — quote a longer fragment so the line is ' +
          'unambiguous',
      };
    }

    const best = pick(cands, claimedLine);
    if (!best) {
      return {
        status: 'unmatched',
        reason:
          'the snippet sits inside more than one hunk line and nothing ' +
          'distinguishes them — quote a longer fragment so it is unique, or ' +
          'give the line number you mean so the nearest match can be chosen',
      };
    }

    return {
      status: 'resolved',
      line: best.line,
      startLine: best.startLine,
      matchCount: cands.length,
      tier: best.added ? 'substring-added' : 'substring-context',
      ambiguous: cands.length > 1,
      // 【補足】条件付きスプレッド: 主張行があるときだけ drift プロパティを追加する（無ければ空オブジェクトを展開）。
      ...(claimedLine !== undefined
        ? { drift: Math.abs(best.startLine - claimedLine) }
        : {}),
    };
  }
  return indentationRefusal;
}

/**
 * Resolve one anchor snippet to a line range in the post-change file.
 *
 * `claimedLine` is the number the agent reported. It is never trusted as the
 * answer — it is used only to break a tie when the snippet genuinely appears
 * more than once (`}` on its own, a repeated `await tick()`), where "the one
 * nearest where the agent thought it was" beats "the first one in the file".
 *
 * 日本語
 * 1 つのアンカースニペットを、変更後ファイルの行範囲に解決する。
 *
 * `claimedLine` はエージェントが報告した行番号。答えとして信用することは決してなく、スニペットが本当に
 * 複数回現れる場合（単独の `}` や繰り返される `await tick()`）の同点解消にのみ使う。そこでは
 * 「エージェントが思っていた位置に最も近いもの」が「ファイル内で最初のもの」に勝る。
 *
 * 【補足】解決の手順:
 *   1. anchorVariants で読み方を作る（忠実 → 記号除去 → ハンク領域の再構成）。
 *   2. 各読み方について行全体で一致を試す。忠実な読み方のみ exact → loose（インデント無視）の 2 段階、
 *      それ以外は exact のみ。候補が見つかったのに選べなければ、その時点で unmatched を返す（弱い読み方に進まない）。
 *   3. 行全体で何も見つからなければ substringResolution で行内の断片として試す（まず忠実な読み方、
 *      次に variants[1]（記号除去版、または記号除去版が無い場合はハンク領域の再構成）を midLineOnly で）。
 *   4. それでも無ければ「どのハンクにも無い」として unmatched。
 */
export function resolveAnchor(
  newSideLines: NewSideLine[],
  anchor: string,
  claimedLine?: number,
): AnchorResolution {
  const variants = anchorVariants(anchor);
  if (variants.length === 0) {
    return { status: 'unmatched', reason: 'anchor is empty' };
  }

  for (const [vi, needle] of variants.entries()) {
    // Indentation-insensitive matching is offered only to the **faithful**
    // reading of the snippet. The marker interpretations below it (`vi > 0`) are
    // already a guess about what the agent meant to type; letting a guess match
    // loosely stacks two of them, and the result — a statement matched at the
    // wrong nesting level in Python or YAML, then posted as a blocker — looks
    // exactly like a confident answer.
    // インデントを無視する一致は、スニペットの「忠実な」読み方にだけ提供する。下の記号解釈（`vi > 0`）は既に
    // エージェントが何を打つつもりだったかの推測であり、推測を緩く一致させると推測が 2 つ重なる。その結果
    // （Python や YAML で誤った入れ子レベルに一致した文がブロッカーとして投稿される）は自信のある答えと
    // 見分けがつかない。
    const norms: Array<[boolean, (s: string) => string]> =
      vi === 0
        ? [
            [true, normalizeExact],
            [false, normalizeLoose],
          ]
        : [[true, normalizeExact]];

    for (const [exact, norm] of norms) {
      const cands = candidatesFor(newSideLines, needle, norm);
      if (cands.length === 0) continue;

      // A loose match earns its place only when it is the *only* place the
      // snippet could go. Choosing between several indentation-stripped
      // candidates is choosing which nesting level the agent meant, and the
      // resolver has no way to know.
      // 緩い一致は、スニペットが入り得る「唯一の」場所である場合にのみ採用する。インデントを除いた複数候補から
      // 選ぶことは、エージェントがどの入れ子レベルを意図したかを選ぶことであり、解決側には知る手段がない。
      if (!exact && cands.length > 1) {
        return {
          status: 'unmatched',
          reason:
            'the snippet matched in more than one place only after its ' +
            'indentation was normalised — and in an indentation-significant ' +
            'language the nesting level IS the semantics, so choosing between ' +
            'them would be choosing which block the finding is about. Quote it ' +
            'verbatim.',
        };
      }

      const best = pick(cands, claimedLine);
      if (!best) {
        // An interpretation that found candidates and cannot choose between them
        // is **the** answer for this snippet, and it is "unmatched". Falling
        // through to a weaker reading is how a confident wrong line is born: with
        // two added lines whose code is `+value;` and one whose code is `value;`,
        // the faithful reading of the anchor `+value;` is ambiguous — and the
        // marker-stripped reading below then matches the unrelated `value;`
        // uniquely and returns it as `matchCount: 1, ambiguous: false`. The
        // resolver would be at its most confident exactly where it is most wrong.
        //
        // So stop. A stronger interpretation that is undecided outranks a weaker
        // one that is sure.
        //
        // 日本語
        // 候補を見つけたが選べない読み方は、このスニペットに対する「その」答えであり、それは unmatched である。
        // より弱い読み方へ進むことこそ、自信満々の誤った行が生まれる原因になる。コードが `+value;` の追加行が
        // 2 つと `value;` の行が 1 つある場合、アンカー `+value;` の忠実な読み方は曖昧になり、下の記号を外した
        // 読み方は無関係な `value;` に一意に一致して `matchCount: 1, ambiguous: false` として返してしまう。
        // 解決側は最も誤っている場面でこそ最も自信を持つことになる。
        //
        // だからここで止める。決めきれない強い解釈は、確信している弱い解釈より優先する。
        return {
          status: 'unmatched',
          reason:
            'the snippet appears in more than one place and nothing ' +
            'distinguishes them — quote more lines so it is unique, or give the ' +
            'line number you mean so the nearest match can be chosen',
        };
      }

      const { startLine, line } = best;
      return {
        status: 'resolved',
        line,
        startLine,
        matchCount: cands.length,
        // 【補足】文字列連結の結果は string 型になり MatchTier に代入できないため、末尾で `as AnchorResolution` と型アサーションしている。
        tier:
          (exact ? 'exact' : 'loose') + (best.added ? '-added' : '-context'),
        ambiguous: cands.length > 1,
        ...(claimedLine !== undefined
          ? { drift: Math.abs(startLine - claimedLine) }
          : {}),
      } as AnchorResolution;
    }
  }

  // Nothing matched as whole lines. Before giving up, try the snippet as a
  // fragment inside a hunk line — the tier KB-long Markdown lines need. A
  // whole-line reading that found candidates but could not choose is already
  // returned above as THE answer; this fires only when no whole-line reading
  // found anything at all.
  // 行全体では何も一致しなかった。諦める前に、ハンク行の内部の断片として試す（KB 単位の長さの Markdown 行に
  // 必要な段階）。候補を見つけたが選べなかった行全体の読み方は既に上で「その」答えとして返しているので、
  // これはどの行全体の読み方も何も見つけなかった場合にだけ実行される。
  const fragment = substringResolution(newSideLines, variants[0], claimedLine);
  if (fragment) return fragment;

  // The faithful reading found nothing even as a fragment. If the quote was
  // copied with its `+` marker column — the mistake the whole-line tiers
  // forgive — offer the marker-stripped reading to the containment tier too,
  // mid-line only: a containing line equal to the fragment modulo whitespace
  // is the stacked indentation guess the tiers above refuse.
  // 忠実な読み方は断片としても見つからなかった。引用が `+` 記号の列ごとコピーされていた場合（行全体の段階が
  // 許容する誤り）は、記号を外した読み方も部分一致の段階に渡す。ただし行の途中に限る。空白を除いて断片と
  // 等しい行は、上の段階が拒否する重ねたインデント推測だからである。
  if (variants.length > 1) {
    const stripped = substringResolution(
      newSideLines,
      variants[1],
      claimedLine,
      true,
    );
    if (stripped) return stripped;
  }

  return {
    status: 'unmatched',
    reason:
      'snippet does not appear in any hunk of this file — neither as whole ' +
      'lines nor as a fragment inside one. It may be quoted from unchanged ' +
      'code outside the diff, paraphrased rather than copied, or attributed ' +
      'to the wrong file',
  };
}

// 【補足】resolveAnchors への入力 1 件。findings.ts が指摘から組み立てる。
export interface AnchorRequest {
  /** Caller's id, echoed back so findings can be re-joined. （呼び出し側の ID。指摘と結び付け直せるようそのまま返す） */
  id: string;
  /** Repo-relative path, as it appears in the diff. （差分に現れるとおりの、リポジトリ相対パス） */
  path: string;
  /** Verbatim snippet of one or more consecutive lines from the diff. （差分からそのままコピーした 1 行以上の連続行） */
  anchor: string;
  /** The line the agent claimed. Tiebreak only; never the answer. （エージェントが主張した行。同点解消専用で、答えには使わない） */
  line?: number;
}

/**
 * The request, with the agent's claim renamed out of the way.
 *
 * `AnchorRequest.line` (what the agent said) and `AnchorResolution.line` (what
 * the diff says) are two different numbers, and this module exists precisely
 * because they disagree. Letting both occupy the key `line` would resolve the
 * collision by silently overwriting the claim with the answer — which reads
 * fine and destroys the one number that proves the correction happened.
 *
 * 日本語
 * リクエストから、エージェントの主張を別名に退避したもの。
 *
 * `AnchorRequest.line`（エージェントの言った値）と `AnchorResolution.line`（差分が示す値）は別の数値であり、
 * このモジュールはまさに両者が食い違うから存在する。両方に `line` キーを使わせると、主張が答えで黙って
 * 上書きされて衝突が「解決」される。見た目は問題ないが、補正が行われたことを証明する唯一の数値が失われる。
 * 【補足】`Omit<T, K>` は T から K を除いた型、`&` は交差型（intersection）で、複数の型のプロパティを合成する。
 */
export type AnchorResult = Omit<AnchorRequest, 'line'> & {
  claimedLine?: number;
} & AnchorResolution;

/**
 * One inline anchor as the posting boundary must vouch for it. `side` /
 * `startSide` are the payload's declared sides (GitHub's spelling); a
 * missing side defaults to RIGHT, which is the only side an Aone anchor
 * can express. Both fields admit `null` because that is the shape a
 * model-written payload uses for an ABSENT optional field — it reads
 * exactly like `undefined` (default RIGHT), never like a declared side.
 *
 * 日本語
 * 投稿の境界が保証すべきインラインアンカー 1 件。`side` / `startSide` はペイロードで宣言された側
 * （GitHub の綴り）。側が無ければ RIGHT が既定で、これは Aone のアンカーが表現できる唯一の側である。
 * 両フィールドが `null` を許すのは、モデルが書いたペイロードでは省略可能フィールドの「不在」を null で表すため。
 * これは `undefined`（既定の RIGHT）とまったく同じに扱い、側を宣言したものとは見なさない。
 */
export interface NewSideAnchorCheck {
  path: string;
  line: number;
  startLine?: number;
  side?: string | null;
  startSide?: string | null;
}

// 【補足】validateNewSideAnchors の結果 1 件（入力 checks と同じ順・同じ件数で返る）。
export interface NewSideAnchorVerdict {
  valid: boolean;
  /** When invalid — the terminal-facing reason. （無効な場合の、端末に表示する理由） */
  reason?: string;
}

/**
 * A postable line — a positive whole number. This boundary vouches for
 * hand-typed numbers, so it rejects the input domain itself before the
 * hunk scan: a fraction inside a hunk's span, or a reversed range whose
 * `lo > hi` degenerates the containment test, would otherwise certify an
 * anchor the platform (which validates nothing) then posts silently wrong.
 *
 * 日本語
 * 投稿可能な行番号、つまり正の整数か。この境界は手入力された数値を保証するので、ハンク走査の前に入力の
 * 定義域そのものを検査する。そうしないと、ハンク範囲内の小数や `lo > hi` で包含判定が崩れる逆順の範囲が
 * アンカーとして認定され、何も検証しないプラットフォームが黙って誤った位置に投稿してしまう。
 */
function isWholeLine(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

/**
 * Validate hand-typed line anchors against a captured diff's NEW side —
 * the check GitHub performs server-side (and answers with an
 * all-or-nothing 422), performed client-side for the Aone write path,
 * which the platform performs NONE of (probed 2026-08-21 on scratch MR
 * 29427547 of base-biz/sqlt, a1 v0.2.51: any positive integer posts —
 * an old-side number silently becomes the same-numbered new-side line,
 * a beyond-EOF number posts `outdated`). See
 * docs/design/2026-08-21-review-aone-removed-line-anchoring.md.
 *
 * The rules are the GitHub recovery's: an anchor is valid iff its line
 * sits inside a new-side hunk of its file; a multi-line range must sit
 * in ONE hunk. A pure-deletion hunk (`newCount === 0`) occupies no
 * new-side line and validates nothing. A declared non-RIGHT side is
 * unanchorable by construction — the old side does not exist on the
 * target platform. The module's header invariant has its converse here:
 * a snippet-resolved anchor is valid by construction; a hand-typed
 * number must pass this to be believed.
 *
 * 日本語
 * 手入力された行アンカーを、取得済み差分の変更後（NEW）側に対して検証する。GitHub がサーバー側で行う
 * （そして全か無かの 422 で答える）検査を、プラットフォーム側では一切行わない Aone の書き込み経路のために
 * クライアント側で行う（2026-08-21 に scratch MR 29427547 of base-biz/sqlt、a1 v0.2.51 で調査: 正の整数なら
 * 何でも投稿でき、変更前側の番号は同じ番号の変更後側の行に黙ってなり、ファイル末尾を超える番号は `outdated`
 * として投稿される）。docs/design/2026-08-21-review-aone-removed-line-anchoring.md 参照。
 *
 * 規則は GitHub の回復処理と同じ: アンカーが有効なのは、その行がファイルの変更後側ハンクの内部にある場合だけ。
 * 複数行の範囲は「1 つの」ハンクに収まらなければならない。削除だけのハンク（`newCount === 0`）は変更後側の
 * 行を持たず何も有効にしない。RIGHT 以外の側を宣言したものは構造上アンカーを付けられない（対象プラットフォーム
 * には変更前側が存在しない）。このモジュールの冒頭で述べた不変条件の裏返しがここにある: スニペットから解決した
 * アンカーは構造上有効であり、手入力の番号はこれに合格して初めて信用される。
 *
 * 【補足】呼び出し元: packages/cli/src/commands/review/submit.ts（Aone への投稿前検証）。
 */
export function validateNewSideAnchors(
  diffText: string,
  checks: NewSideAnchorCheck[],
): NewSideAnchorVerdict[] {
  const { files } = parseDiff(diffText);
  const byPath = new Map<string, DiffFile>(files.map((f) => [f.path, f]));

  return checks.map((check) => {
    if (
      !isWholeLine(check.line) ||
      (check.startLine !== undefined && !isWholeLine(check.startLine))
    ) {
      return {
        valid: false,
        reason: 'line is not a positive whole number',
      };
    }
    if (check.startLine !== undefined && check.startLine > check.line) {
      return {
        valid: false,
        reason: 'the range ends before it begins',
      };
    }
    // A `null` side is the model's idiom for an ABSENT optional field
    // (a documented recurring shape in this pipeline — JSON `null`, not a
    // declaration). Treat it exactly like `undefined`: defaulting to
    // RIGHT, per the contract above. Only a PRESENT, non-RIGHT value is a
    // declared old-side anchor.
    // `null` の側は、省略可能フィールドの「不在」を表すモデルの書き方（このパイプラインで繰り返し観測される
    // 形で、JSON の `null` であって宣言ではない）。`undefined` とまったく同じに扱い、上の仕様どおり RIGHT を
    // 既定とする。値が「存在して」RIGHT 以外のものだけを、変更前側アンカーの宣言と見なす。
    const sideDeclared = check.side !== undefined && check.side !== null;
    const startSideDeclared =
      check.startSide !== undefined && check.startSide !== null;
    if (
      (sideDeclared && check.side !== 'RIGHT') ||
      (startSideDeclared && check.startSide !== 'RIGHT')
    ) {
      return {
        valid: false,
        reason:
          'declares a non-RIGHT side — Aone Code anchors the new side ' +
          'only; the old side cannot be anchored',
      };
    }
    const file = byPath.get(check.path);
    if (!file) {
      return {
        valid: false,
        reason: `file is not in the diff (${files.length} file(s) changed)`,
      };
    }
    // 【補足】単一行なら lo === hi。範囲全体が 1 つのハンク [newStart, newEnd] に収まるかを調べる。
    const lo = check.startLine ?? check.line;
    const hi = check.line;
    const inside = file.hunks.some(
      (h) => h.newCount > 0 && h.newStart <= lo && hi <= h.newEnd,
    );
    return inside
      ? { valid: true }
      : {
          valid: false,
          reason:
            check.startLine !== undefined
              ? `the range ${check.startLine}-${check.line} sits in no ` +
                `single new-side hunk of this file`
              : `line ${check.line} sits in no new-side hunk of this file`,
        };
  });
}

/**
 * Resolve a batch of anchors against a captured diff.
 *
 * A path that is not in the diff at all is `unmatched` rather than an error:
 * "the agent filed a finding against a file this PR does not touch" is a real
 * and interesting outcome, and it is the caller's to report — not a reason to
 * abort every other finding in the batch.
 *
 * 日本語
 * 取得済み差分に対してアンカーをまとめて解決する。
 *
 * 差分にまったく含まれないパスはエラーではなく `unmatched` とする。「この PR が触れていないファイルに
 * エージェントが指摘を出した」は実際に起こる興味深い結果であり、報告するのは呼び出し側の役目で、
 * バッチ内の他の指摘をすべて中止する理由にはならない。
 *
 * 【補足】呼び出し元: packages/cli/src/commands/review/resolve-anchors.ts。同じファイルへの複数リクエストに
 * 備えて、変更後側の行一覧を lineCache（パス → NewSideLine[]）にキャッシュする。
 */
export function resolveAnchors(
  diffText: string,
  requests: AnchorRequest[],
): AnchorResult[] {
  const { files } = parseDiff(diffText);
  const byPath = new Map<string, DiffFile>(files.map((f) => [f.path, f]));
  const lineCache = new Map<string, NewSideLine[]>();

  return requests.map((req) => {
    // 【補足】分割代入で line を claimedLine に改名して取り出し、残り（id/path/anchor）を rest に集める（レスト構文）。
    const { line: claimedLine, ...rest } = req;
    const claim = claimedLine !== undefined ? { claimedLine } : {};

    const file = byPath.get(req.path);
    if (!file) {
      return {
        ...rest,
        ...claim,
        status: 'unmatched' as const,
        reason: `file is not in the diff (${files.length} file(s) changed)`,
      };
    }
    let newSide = lineCache.get(req.path);
    if (!newSide) {
      newSide = collectNewSideLines(diffText, file);
      lineCache.set(req.path, newSide);
    }
    return {
      ...rest,
      ...claim,
      ...resolveAnchor(newSide, req.anchor, claimedLine),
    };
  });
}
