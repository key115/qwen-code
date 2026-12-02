/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review script-lint`: run the deterministic linters over the executable
// code a diff adds or changes, and report what they say.
//
// A diff's shell — a `.sh`/`.bash` file, a Dockerfile `RUN`, a GitHub Actions
// `run:` block — is code, and its bugs (an unquoted `$x` that
// word-splits, a `${PIPESTATUS[1]}` read after the array was already reset, a
// `[ ]` where `[[ ]]` was meant) are exactly the class a reviewer misses by
// *reading* a 3000-line YAML and catches by *running* the checker. Measured:
// a model told in prose to "run the workflow scripts" does not — it reads and
// reasons instead (0 of 4 runs executed anything). So the execution is a
// command, not a request: `shellcheck`/`actionlint`/`hadolint` do the work, an
// agent reads this report, and coverage requires the agent ran.
//
// It is not GitHub-specific. `shellcheck` is the workhorse and applies to shell
// wherever it appears; `actionlint` and `hadolint` are format front-ends for the
// two embeds worth special-casing. A linter that is not installed is disclosed
// as skipped, never treated as a clean bill of health.
//
// 日本語
// `qwen review script-lint`: diff が追加・変更した実行可能コードに決定論的なリンターを走らせ、その結果を報告する。
//
// diff に含まれるシェル（`.sh`/`.bash` ファイル、Dockerfile の `RUN`、GitHub Actions の `run:` ブロック）はコードであり、
// そのバグ（単語分割される引用符なしの `$x`、配列がリセットされた後に読む `${PIPESTATUS[1]}`、`[[ ]]` のつもりの `[ ]`）は、
// レビュアーが 3000 行の YAML を「読む」と見逃し、チェッカーを「実行する」と捕まえられる種類のもの。計測結果:
// 文章で「ワークフローのスクリプトを実行せよ」と言われたモデルは実行せず、読んで推論する（4 回中 0 回しか実行しなかった）。
// そこで実行は依頼ではなくコマンドにする: `shellcheck`/`actionlint`/`hadolint` が作業し、エージェントはこのレポートを読み、
// カバレッジはエージェントが実行したことを要件とする。
//
// GitHub 専用ではない。`shellcheck` が主力で、どこに現れるシェルにも適用される。`actionlint` と `hadolint` は、
// 特別扱いする価値のある 2 種類の埋め込み形式のフロントエンド。インストールされていないリンターは「スキップ」として開示し、
// 決して問題なしとは扱わない。
//
// 【補足】このファイルの役割: `qwen review script-lint` サブコマンドの実装。
// - 登録元: packages/cli/src/commands/review.ts の `.command(scriptLintCommand)`
// - 主要処理: runScriptLint()（plan の変更ファイルを走査し、ファイルごとにリンターを選んで実行・結果を正規化）
// - 判定: 出力された ScriptLintReport を compose-review.ts の scriptLintGate() が読み、diffHash で鮮度を確認したうえで
//   checked / skipped / errored / deferred を最終判定（Critical の上限など）に反映する（ok フィールド自体はゲートでは読まない）。
//   diffHashOf() は compose-review.ts / dedup-candidates.ts / test-plan.ts からも使われる「diff の鮮度確認用ハッシュ」。
// - pathTool() はレビュー体制（lib/roster.ts）が script-lint エージェントを必要とするかの判定にも使われる。
// PR の内容は信頼できない入力として扱い、シンボリックリンク・FIFO・PR が持ち込むリンター設定などによる
// 回避（抑止）や停止を防ぐ「fail-closed（疑わしければ失敗側に倒す）」設計が随所にある。

import type { CommandModule } from 'yargs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  lstatSync,
  realpathSync,
  openSync,
  readSync,
  closeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, basename, sep } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { parseDiff } from './lib/diff-plan.js';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、この 3 つ以外は型エラーになる。
/** The deterministic checkers this command dispatches. （このコマンドが呼び出す決定論的チェッカー。） */
export type LintTool = 'shellcheck' | 'actionlint' | 'hadolint';

/** One diagnostic, normalised across the three tools. （3 つのツールにまたがって正規化した 1 件の診断結果。） */
export interface LintFinding {
  /** New-side line in the post-change file. （変更後ファイルでの新側の行番号。） */
  line: number;
  /** The tool's own rule id — `SC2086`, `DL3006`, or the actionlint kind. （ツール自身のルール ID。`SC2086`、`DL3006`、または actionlint の種別。） */
  code: string;
  /** `error` | `warning` | `info` | `style`. （重大度のいずれか。） */
  level: string;
  message: string;
  /**
   * Whether `line` falls inside a hunk this diff changed. A lint finding on an
   * unchanged line is pre-existing — real, but not this PR's to answer for — so
   * the agent keys severity on this, exactly as Build & Test keys it on whether
   * the failing file was changed.
   *
   * 日本語
   * `line` がこの diff で変更された hunk 内にあるか。変更されていない行の指摘は既存のもの（本物だがこの PR の責任ではない）
   * なので、エージェントはこれで重大度を決める。Build & Test が失敗ファイルが変更されたかどうかで決めるのと同じ。
   */
  inDiff: boolean;
}

/** One executable file that had an applicable linter, and what it said. （適用可能なリンターがあった実行可能ファイル 1 つと、その結果。） */
export interface FileLint {
  path: string;
  tool: LintTool;
  findings: LintFinding[];
}

// 【補足】runScriptLint() が返すレポート。checked / skipped / errored / deferred の 4 分類で、
// 「チェックした」「未インストールで未チェック」「実行に失敗」「意図的に一部を見送り」を区別して開示する。
export interface ScriptLintReport {
  /** Files an installed linter actually checked. （インストール済みのリンターが実際にチェックしたファイル。） */
  checked: FileLint[];
  /**
   * Executable files whose linter is **not installed** — checked by nothing, and
   * said so. Never silently dropped: an unrun checker is not a clean file.
   *
   * 日本語
   * リンターが「インストールされていない」実行可能ファイル。何にもチェックされておらず、その旨を明記する。
   * 黙って落とさない: 実行されなかったチェッカーはクリーンなファイルを意味しない。
   */
  skipped: Array<{ path: string; tool: LintTool; reason: string }>;
  /**
   * Files whose linter **ran but failed** — a spawn error, a signal, an
   * unexpected exit status, a `maxBuffer` overflow. Distinct from `skipped` (not
   * installed): a checker that crashed reviewed nothing, so we fail closed — an
   * errored file forces `ok` false, it is never a clean pass on the tool's silence.
   *
   * 日本語
   * リンターが「実行されたが失敗した」ファイル（起動エラー、シグナル、想定外の終了ステータス、`maxBuffer` 超過）。
   * `skipped`（未インストール）とは別: クラッシュしたチェッカーは何もレビューしていないので fail-closed にする。
   * errored のファイルがあれば `ok` は必ず false になり、ツールが何も言わなかったことをクリーンな合格とは扱わない。
   */
  errored: Array<{ path: string; tool: LintTool; reason: string }>;
  /**
   * The part of a file a checker **deliberately declines** to lint (not absent,
   * not crashed) — today only actionlint's embedded `run:` shell, whose source
   * mapping is not yet parsed. The workflow-LEVEL checks (syntax, expression
   * context availability, action refs) DO run and gate like any lint finding;
   * a workflow file therefore appears in `checked` AND here. Distinct from
   * `skipped` precisely because the verdict must treat it differently: the
   * deferred part is a known tool limitation, disclosed but NOT capping —
   * capping every workflow PR on the shell portion we choose not to run would
   * make them un-Approvable forever, which "install the tool" cannot fix.
   *
   * `reasonZh` is the same reason for the review body's Chinese half — the
   * deferral is the one lint outcome rendered inside a translated sentence,
   * and without it that sentence carried the English reason verbatim.
   * Optional so a report written by an older CLI still renders (English both
   * halves).
   *
   * 日本語
   * チェッカーが（不在でもクラッシュでもなく）「意図的に」リントを見送ったファイルの部分。現時点では actionlint の
   * 埋め込み `run:` シェルだけで、そのソース対応付けはまだ解析していない。ワークフロー「レベル」の検査（構文、式の
   * コンテキスト利用可否、アクション参照）は実行され、通常のリント指摘と同様に判定に効く。したがってワークフローファイルは
   * `checked` とここの両方に現れる。判定で異なる扱いが必要だからこそ `skipped` と分けている: 見送った部分は既知のツール制限で、
   * 開示はするが上限（cap）はかけない。実行しないと決めたシェル部分を理由にすべてのワークフロー PR に上限をかければ、
   * それらは永久に Approve できなくなり、「ツールをインストールせよ」では解決できない。
   *
   * `reasonZh` はレビュー本文の中国語側に使う同じ理由。見送りは翻訳された文の中に描画される唯一のリント結果であり、
   * これがないとその文に英語の理由がそのまま入っていた。古い CLI が書いたレポートでも描画できるよう任意（両側とも英語になる）。
   */
  deferred: Array<{
    path: string;
    tool: LintTool;
    reason: string;
    reasonZh?: string;
  }>;
  /**
   * True when every applicable linter ran cleanly **and** no finding on a changed
   * line is above `style` — `info`/`warning`/`error` all count against it (the
   * SC2086 word-split is `info`, and it blocks). A run error (`errored[]`
   * non-empty) also makes this false. An uninstalled linter (`skipped[]`) does
   * not flip `ok`, but is disclosed for the agent to report as unreviewed.
   *
   * 日本語
   * 適用可能なすべてのリンターが正常に実行され、「かつ」変更行上の指摘に `style` より重いものがない場合に true。
   * `info`/`warning`/`error` はすべて不利に数える（SC2086 の単語分割は `info` だが、ブロックする）。
   * 実行エラー（`errored[]` が空でない）も false にする。未インストールのリンター（`skipped[]`）は `ok` を変えないが、
   * エージェントが未レビューとして報告できるよう開示する。
   */
  ok: boolean;
  /** One line for the agent's report. （エージェントのレポート用の 1 行。） */
  note: string;
  /**
   * A hash of the diff this report was produced against (the plan's captured
   * diff). `compose-review` re-hashes the plan's current diff and treats a
   * mismatch as no report. Content, not commit: it identifies **what was
   * reviewed**, so it is correct for a PR (a different commit → a different diff)
   * AND for a local review of uncommitted work (an edit changes the diff even
   * when `HEAD` does not) — a stale report from either can no longer certify.
   * `undefined` only when the diff could not be read.
   *
   * 日本語
   * このレポートを作成したときの diff（plan が取得した diff）のハッシュ。`compose-review` は plan の現在の diff を
   * ハッシュし直し、不一致ならレポートなしとして扱う。コミットではなく内容を基準にする: 「何をレビューしたか」を
   * 識別するので、PR（別コミット → 別 diff）にも、未コミット作業のローカルレビュー（`HEAD` が変わらなくても編集で diff が変わる）
   * にも正しく働く。どちらの古いレポートも、もはや保証に使えない。diff を読めなかった場合に限り `undefined`。
   */
  diffHash?: string;
}

interface ScriptLintArgs {
  plan: string;
  worktree: string;
  out?: string;
  /** Override the plan's captured diff — the re-anchor protocol's refresh
   *  channel: ranges and freshness hash bind to THIS diff instead.
   *  （plan が取得した diff を上書きする。再アンカー手順の更新経路で、
   *  行範囲と鮮度ハッシュは代わりにこの diff に結び付く。） */
  diff?: string;
}

// 【補足】plan JSON の files[] の 1 要素。外部ファイル由来なので各フィールドを unknown で受け、使う前に検査する。
interface PlanFile {
  path?: unknown;
  hunks?: Array<{ newStart?: unknown; newEnd?: unknown }>;
}

/**
 * Which linter owns a path by its **name alone** — no file contents needed.
 *
 * Split out from `toolFor` because the roster (`lib/roster.ts`) must decide
 * whether to require the script-lint agent knowing only the plan's file paths,
 * not the files themselves. One detector, so the roster and the command cannot
 * disagree about what counts as an executable script.
 *
 * 日本語
 * パスの「名前だけ」でどのリンターが担当するかを決める。ファイル内容は不要。
 *
 * `toolFor` から分離したのは、レビュー体制（`lib/roster.ts`）が、ファイル自体ではなく plan のファイルパスだけを
 * 知った状態で script-lint エージェントを要求するか決めなければならないため。検出器を 1 つにすることで、
 * 何が実行可能スクリプトにあたるかについて roster とこのコマンドの判断が食い違わない。
 */
export function pathTool(path: string): LintTool | null {
  const p = path.toLowerCase();
  const base = basename(p);
  // Two linear checks — a directory test plus an end-anchored suffix — not
  // one anchored-then-unbounded regex: PR paths are attacker-controlled,
  // and a repeatable anchor followed by a backtracking quantifier is
  // quadratic on `.github/workflows/.github/workflows/…` inputs. The suffix
  // requires a stem before `.ya?ml`: a stemless `.yml`/`.yaml` dotfile in a
  // nested workflows/ directory is deliberately unrouted even though the
  // GITHUB_ACTIONS checklist arm still governs that path.
  // 先頭アンカー付きで上限のない正規表現 1 つではなく、線形な検査 2 つ（ディレクトリ判定と末尾アンカーの接尾辞）にする:
  // PR のパスは攻撃者が制御でき、繰り返し可能なアンカーの後にバックトラックする量指定子が続くと、
  // `.github/workflows/.github/workflows/…` のような入力で二次時間（ReDoS の一種）になる。接尾辞は `.ya?ml` の前に
  // 語幹を要求する: 入れ子の workflows/ ディレクトリにある語幹なしの `.yml`/`.yaml` ドットファイルは、GITHUB_ACTIONS の
  // チェックリスト側がそのパスを扱うとしても、意図的にどのリンターにも振り分けない。
  if (
    /(?:^|\/)\.github\/workflows\//.test(p) &&
    /(?:^|\/)[^/]+\.ya?ml$/.test(p)
  ) {
    return 'actionlint';
  }
  if (
    base === 'dockerfile' ||
    p.endsWith('.dockerfile') ||
    base.startsWith('dockerfile.')
  ) {
    return 'hadolint';
  }
  // Every extension `toolFor`'s shebang regex recognises (sh|bash|dash|ksh), so
  // the roster and the command cannot disagree about a `.ksh`/`.dash` file.
  // `toolFor` の shebang 正規表現が認識する拡張子（sh|bash|dash|ksh）をすべて含める。
  // そうすれば `.ksh`/`.dash` ファイルについて roster とこのコマンドの判断が食い違わない。
  if (
    p.endsWith('.sh') ||
    p.endsWith('.bash') ||
    p.endsWith('.ksh') ||
    p.endsWith('.dash')
  ) {
    return 'shellcheck';
  }
  return null;
}

/** Which linter owns a path, or null when it is not executable code we check.
 *  A name match wins; otherwise an extensionless script is decided by its shebang
 *  (a git hook, a CI helper) — which is why this one needs the file's first line.
 *  （パスを担当するリンターを返す。チェック対象の実行可能コードでなければ null。
 *  名前での一致が優先され、そうでなければ拡張子のないスクリプト（git フック、CI ヘルパー）を
 *  shebang で判定する。だからこちらはファイルの 1 行目を必要とする。） */
export function toolFor(path: string, firstLine: string): LintTool | null {
  const byPath = pathTool(path);
  if (byPath) return byPath;
  // Only the shells shellcheck actually supports. zsh and fish are deliberately
  // excluded: shellcheck refuses both (`SC1071: ShellCheck only supports
  // sh/bash/dash/ksh`), so routing a `#!/usr/bin/env zsh` hook here would make every
  // zsh file a bogus SC1071 "[lint]" Critical on its shebang line. A zsh/fish script
  // is simply not owed — the same as a Python or Ruby script we have no linter for.
  // shellcheck が実際にサポートするシェルだけ。zsh と fish は意図的に除外する: shellcheck は両方を拒否する
  // （`SC1071: ShellCheck only supports sh/bash/dash/ksh`）ので、`#!/usr/bin/env zsh` のフックをここへ振り分けると、
  // すべての zsh ファイルが shebang 行で偽の SC1071「[lint]」Critical になる。zsh/fish スクリプトはリンター対象外で、
  // リンターのない Python や Ruby のスクリプトと同じ扱い。
  if (/^#!.*\b(sh|bash|dash|ksh)\b/.test(firstLine)) return 'shellcheck';
  return null;
}

// 【補足】`Array<[number, number]>` はタプル型（要素数と各位置の型が固定の配列）の配列。Java には直接対応する型がない。
/** New-side hunk ranges from the plan, as `[start, end]` pairs (empty if none). （plan にある新側 hunk の範囲を `[start, end]` の組で返す。なければ空。） */
function hunksOf(file: PlanFile): Array<[number, number]> {
  const hs = Array.isArray(file.hunks) ? file.hunks : [];
  const out: Array<[number, number]> = [];
  for (const h of hs) {
    const s = Number(h?.newStart);
    const e = Number(h?.newEnd);
    if (Number.isInteger(s) && Number.isInteger(e) && e >= s) out.push([s, e]);
  }
  return out;
}

function inAnyHunk(line: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([s, e]) => line >= s && line <= e);
}

/**
 * Added-line ranges per path, parsed from the unified diff — the lines this PR
 * actually **added or changed**, with the three context lines git prints around
 * each hunk EXCLUDED. The plan's `hunks` include that context (see report.ts), so
 * keying `inDiff` off them marks a pre-existing diagnostic three lines from a real
 * change as this PR's and blocks on someone else's bug. `addedRanges` is populated
 * only for heavy files in the plan, so we parse the diff, which carries it for
 * every file. If the diff cannot be read we fall back to the (context-inclusive)
 * plan hunks — over-inclusive, but fail-closed, never fail-open to "nothing changed".
 *
 * 日本語
 * 統一 diff（unified diff）から解析した、パスごとの追加行の範囲。この PR が実際に「追加・変更した」行で、
 * git が各 hunk の周囲に出す 3 行の文脈行は「除外」する。plan の `hunks` はその文脈を含む（report.ts 参照）ので、
 * それで `inDiff` を決めると、実際の変更から 3 行離れた既存の診断をこの PR のものと判定し、他人のバグでブロックしてしまう。
 * plan の `addedRanges` は重いファイルにしか入らないので、すべてのファイルについて情報を持つ diff を解析する。
 * diff を読めなければ（文脈込みの）plan の hunk にフォールバックする。範囲は広すぎるが fail-closed で、
 * 「何も変わっていない」に倒れる fail-open には決してならない。
 */
function addedRangesFromDiff(
  diffText: string,
): Map<string, Array<[number, number]>> {
  const map = new Map<string, Array<[number, number]>>();
  // Let a parse failure THROW to the caller — it reads the diff once and needs to
  // distinguish "parsed, no added lines for this path" (safe) from "could not parse
  // at all" (fail closed), which it cannot do if we swallow the error into `[]`.
  // 解析の失敗は呼び出し元へ「例外として」投げる。呼び出し元は diff を 1 回読み、「解析できたがこのパスには追加行がない」（安全）と
  // 「まったく解析できなかった」（fail closed）を区別する必要があり、ここでエラーを `[]` に握りつぶすとそれができない。
  const parsed = parseDiff(diffText);
  for (const f of parsed.files) {
    map.set(
      f.path,
      f.addedRanges.map((r) => [r.start, r.end] as [number, number]),
    );
  }
  return map;
}

/**
 * The file's first line, read safely for shebang detection — or `null` if the
 * path is not a regular file. A PR is untrusted: a changed `hang.sh` symlinked to
 * `/dev/zero` would hang a whole-file read, and a fifo would block. `lstat` does
 * not follow the link, so a non-regular file is skipped entirely — the linter is
 * never pointed at it either. The read is bounded to one block, not the whole file.
 *
 * 日本語
 * shebang 検出のために安全に読んだファイルの 1 行目。通常ファイルでなければ `null`（【注意: 実装との差異】実際の型は
 * null ではなく kind: 'missing' / 'irregular' を持つ判別ユニオン）。PR は信頼できない: `/dev/zero` へのシンボリックリンクに
 * した `hang.sh` はファイル全体の読み込みを停止させ、FIFO はブロックする。`lstat` はリンクをたどらないので、通常ファイル
 * でないものは丸ごとスキップし、リンターにも渡さない。読み込みはファイル全体ではなく 1 ブロックに限定する。
 *
 * 【補足】判別ユニオン（discriminated union）: 共通の `kind` フィールドの値で型を見分ける TypeScript の定番パターン。
 * `if (x.kind === 'line')` の後では x.text が使えると型システムが推論する（Java の sealed interface + パターンマッチに近い）。
 */
type FirstLine =
  /** A regular file we read — its first line, for shebang detection. （読み込んだ通常ファイル。shebang 検出用の 1 行目。） */
  | { kind: 'line'; text: string }
  /** No file on the new side: the diff deleted it. Nothing to lint. （新側にファイルがない。diff が削除した。リント対象なし。） */
  | { kind: 'missing' }
  /** Present but not a regular file (a symlink, fifo, device) or unreadable —
   *  owed if a linter recognises the path, but we will not follow/read it.
   *  （存在するが通常ファイルでない（シンボリックリンク、FIFO、デバイス）か読めない。
   *  リンターがパスを認識すればチェック対象だが、たどったり読んだりはしない。） */
  | { kind: 'irregular' };

/** `realpathSync`, or undefined when the path does not fully exist (a deleted child,
 *  a broken link). Used for worktree containment — a path we cannot canonicalise is
 *  handled downstream as missing/irregular, never trusted as inside.
 *  （`realpathSync` の結果。パスが完全には存在しない（削除された子、壊れたリンク）なら undefined。
 *  ワークツリー内に収まっているかの確認に使う。正規化できないパスは後段で missing/irregular として扱い、
 *  内側にあると信用することはない。） */
function realIfExists(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

function firstLineOf(abs: string): FirstLine {
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    // Only a genuinely absent path is "missing" (deleted on the new side — nothing
    // to lint). Any OTHER metadata failure — EACCES on a parent dir, EIO, ELOOP —
    // is NOT a clean deletion: classify it as irregular so it is disclosed as
    // skipped and fails closed, never silently dropped into "nothing changed".
    // 本当に存在しないパスだけを「missing」（新側で削除された。リント対象なし）とする。それ以外のメタデータ取得失敗
    // （親ディレクトリの EACCES、EIO、ELOOP）はきれいな削除では「ない」: irregular に分類してスキップとして開示し
    // fail closed にする。黙って「何も変わっていない」に落とすことはしない。
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { kind: 'missing' }
      : { kind: 'irregular' };
  }
  // 【補足】先頭 4096 バイトだけを読む。/dev/zero のような無限ストリームや巨大ファイルでも停止しない。
  // finally でファイルディスクリプタを必ず閉じる（Java の try-finally と同じ）。
  if (!st.isFile()) return { kind: 'irregular' };
  let fd: number | undefined;
  try {
    fd = openSync(abs, 'r');
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString('utf8', 0, n);
    const nl = text.indexOf('\n');
    return { kind: 'line', text: nl >= 0 ? text.slice(0, nl) : text };
  } catch {
    return { kind: 'irregular' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A private neutral hadolint config, created once per process — or `undefined` when
 * we could not create one. Passed to hadolint via `--config` (see below); a config
 * with no `ignored:` rules is what stops a `.hadolint.yaml` a PR added from
 * suppressing the findings we run hadolint to catch.
 *
 * The content is `ignored: []`, NOT an empty file: hadolint's `--config` rejects an
 * empty file ("empty YAML stream", exit 1), which the fail-closed path would then
 * (correctly) turn into an errored run — but that would disable hadolint entirely.
 *
 * Two path properties, both load-bearing and in OPPOSITE directions:
 * - UNPREDICTABLE and freshly ours, because it is a `writeFileSync` target — a fixed
 *   `tmpdir()` name is a symlink-race (we'd follow a planted symlink and truncate its
 *   target). `mkdtempSync` gives a 0700 dir with a random suffix.
 * - One WE CONTROL, because `--config` is a file hadolint READS — a predictable
 *   fallback we do not own lets an attacker plant an `ignored:` config there and
 *   reopen the very suppression this closes. So there is NO fixed fallback: if
 *   `mkdtempSync`/`writeFileSync` fails we return `undefined`, and the caller fails
 *   the hadolint run CLOSED rather than read a config we cannot vouch for.
 *
 * 日本語
 * プロセスごとに 1 回作る、専用の中立な hadolint 設定。作れなければ `undefined`。`--config` で hadolint に渡す（下を参照）。
 * `ignored:` ルールのない設定にすることで、PR が追加した `.hadolint.yaml` が、hadolint で捕まえたい指摘を抑止するのを防ぐ。
 *
 * 内容は空ファイルではなく `ignored: []`: hadolint の `--config` は空ファイルを拒否する（"empty YAML stream"、終了コード 1）。
 * そうなると fail-closed の経路が（正しく）実行エラーに変えるが、それでは hadolint が丸ごと無効になる。
 *
 * パスに関する 2 つの性質はどちらも重要で、向きが「逆」:
 * - 予測不能で新しく自分のものであること。`writeFileSync` の書き込み先なので、固定の `tmpdir()` 名はシンボリックリンク競合を
 *   招く（仕込まれたリンクをたどってリンク先を切り詰めてしまう）。`mkdtempSync` はランダムな接尾辞の 0700 ディレクトリを作る。
 * - 自分が管理するものであること。`--config` は hadolint が「読む」ファイルなので、自分が所有しない予測可能なフォールバックは、
 *   攻撃者がそこに `ignored:` 設定を置いて、ここで塞いだ抑止を再び開くことを許す。だから固定のフォールバックは「ない」:
 *   `mkdtempSync`/`writeFileSync` が失敗したら `undefined` を返し、呼び出し元は保証できない設定を読む代わりに
 *   hadolint の実行を fail closed にする。
 *
 * 【補足】モジュールレベルの変数 hadolintEmptyConfigPath に結果をキャッシュする（遅延初期化のシングルトン）。
 */
let hadolintEmptyConfigPath: string | undefined;
function emptyHadolintConfig(): string | undefined {
  if (!hadolintEmptyConfigPath) {
    try {
      const d = mkdtempSync(join(tmpdir(), 'qwen-review-hadolint-'));
      // Register cleanup RIGHT AFTER mkdtemp, before the write: `cleanup.ts` only
      // sweeps `.qwen/tmp`, so we remove `d` ourselves at exit — and registering it
      // first means a `writeFileSync` that throws still leaves `d` swept, not leaked.
      // mkdtemp の「直後」、書き込みの前に後始末を登録する: `cleanup.ts` は `.qwen/tmp` しか掃除しないので、
      // `d` は終了時に自分で削除する。先に登録すれば、`writeFileSync` が例外を投げても `d` は掃除され、漏れない。
      // 【補足】process.on('exit') のコールバックは同期処理しか実行できないため rmSync（同期版）を使う。
      process.on('exit', () => {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {
          /* best-effort */
          // ベストエフォート（削除に失敗しても無視する）。
        }
      });
      const p = join(d, 'config.yaml');
      writeFileSync(p, 'ignored: []\n');
      hadolintEmptyConfigPath = p;
    } catch {
      return undefined; // no controllable config → caller must fail hadolint closed （管理できる設定がない → 呼び出し元は hadolint を fail closed にする）
    }
  }
  return hadolintEmptyConfigPath;
}

/**
 * A private actionlint config file holding `baseContent` — or `undefined` when
 * one could not be created. Passed via `-config-file` (see below), it replaces
 * actionlint's auto-discovery of the reviewed repo's `.github/actionlint.yaml`.
 *
 * The TRUST BOUNDARY is the merge base, not the PR head (PR #16001 review,
 * rounds 1–2): the head's config is PR-controlled — a planted
 * `paths: {"**": {ignore: [".*"]}}` there suppresses every diagnostic (measured
 * on 1.7.12) — while the BASE config is maintainer-merged compatibility
 * knowledge (this repo's declares its ECS runner labels, the `concurrency.queue`
 * schema lag, and the `$/` self-repository action reference; dropping it turned
 * correct release-workflow changes into bogus `[lint]` Criticals). So
 * `runScriptLint` reads the config blob from the merge-base tree and hands it
 * here; a repo with no base config gets the explicit empty config `{}`.
 *
 * Same two path properties as the hadolint config, same reasons: UNPREDICTABLE
 * (mkdtemp, not a fixed tmpdir name a symlink race could plant) and ONE WE
 * CONTROL (the content is copied into our own file, never passed as the repo's
 * path; a predictable fallback the attacker can write is a suppression vector,
 * so there is NO fallback — the caller fails actionlint closed). The cache is
 * keyed by CONTENT: one process may lint several repos (tests do), and each
 * base config deserves its own file.
 *
 * 日本語
 * `baseContent` を内容とする専用の actionlint 設定ファイル。作れなければ `undefined`。`-config-file` で渡し（下を参照）、
 * レビュー対象リポジトリの `.github/actionlint.yaml` を actionlint が自動検出するのを置き換える。
 *
 * 信頼境界は PR ヘッドではなくマージベース（PR #16001 のレビュー、ラウンド 1〜2）: ヘッドの設定は PR が制御でき、そこに
 * `paths: {"**": {ignore: [".*"]}}` を仕込めばすべての診断を抑止できる（1.7.12 で計測）。一方ベースの設定は保守者がマージした
 * 互換性の知識である（このリポジトリのものは ECS ランナーのラベル、`concurrency.queue` のスキーマ遅れ、`$/` の自リポジトリ
 * アクション参照を宣言しており、これを捨てると正しいリリースワークフローの変更が偽の `[lint]` Critical になった）。
 * そこで `runScriptLint` はマージベースのツリーから設定の blob を読んでここへ渡す。ベースに設定のないリポジトリは
 * 明示的な空設定 `{}` を使う。
 *
 * hadolint の設定と同じ 2 つのパス性質を同じ理由で持つ: 予測不能（シンボリックリンク競合で仕込まれ得る固定の tmpdir 名ではなく
 * mkdtemp）で、自分が管理する（内容は自分のファイルにコピーし、リポジトリのパスをそのまま渡さない。攻撃者が書ける予測可能な
 * フォールバックは抑止の手段になるので、フォールバックは「なし」で、呼び出し元が actionlint を fail closed にする）。
 * キャッシュは「内容」をキーにする: 1 つのプロセスが複数のリポジトリをリントすることがあり（テストがそう）、
 * ベース設定ごとに専用ファイルを持つべきだから。
 */
const actionlintConfigPaths = new Map<string, string>();
function neutralActionlintConfig(baseContent = '{}\n'): string | undefined {
  const cached = actionlintConfigPaths.get(baseContent);
  if (cached !== undefined) return cached;
  try {
    const d = mkdtempSync(join(tmpdir(), 'qwen-review-actionlint-'));
    process.on('exit', () => {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* best-effort */
        // ベストエフォート（削除に失敗しても無視する）。
      }
    });
    const p = join(d, 'actionlint.yaml');
    writeFileSync(p, baseContent);
    actionlintConfigPaths.set(baseContent, p);
    return p;
  } catch {
    return undefined; // no controllable config → caller must fail actionlint closed （管理できる設定がない → 呼び出し元は actionlint を fail closed にする）
  }
}

/** The outcome of pointing a linter at one file. （リンターを 1 ファイルに向けた結果。ok=出力あり / missing=未インストール / error=実行失敗。） */
export type ToolRun =
  | { kind: 'ok'; stdout: string }
  | { kind: 'missing' }
  | { kind: 'error'; reason: string };

/**
 * How `runScriptLint` invokes a linter. Injectable so a test can feed canned
 * output for all three tools — and exercise the fail-closed paths — without the
 * binaries installed; the default is the real `spawnSync`-backed runner.
 * `actionlintBaseConfig` is the merge-base `.github/actionlint.yaml` content
 * (actionlint only; undefined for the other tools and for a repo with no base
 * config) — the trusted compatibility knowledge the private config preserves.
 * `worktreeRoot` is the review worktree the linter must run INSIDE: actionlint
 * resolves the config's `paths:` entries against its cwd, so a session-cwd
 * spawn leaves every path-scoped exception inert (PR #16001 review, round 4).
 *
 * 日本語
 * `runScriptLint` がリンターを呼び出す方法。差し替え可能（依存性注入）にしてあるので、テストはバイナリをインストールせずに
 * 3 ツールすべての出力を用意して与え、fail-closed の経路も動かせる。既定は本物の `spawnSync` ベースの実行器（runTool）。
 * `actionlintBaseConfig` はマージベースの `.github/actionlint.yaml` の内容（actionlint のみ。他のツールやベース設定のない
 * リポジトリでは undefined）で、専用設定が保持する信頼済みの互換性知識。`worktreeRoot` はリンターを「その内側で」実行すべき
 * レビュー用ワークツリー: actionlint は設定の `paths:` エントリを cwd 基準で解決するので、セッションの cwd で起動すると
 * パス単位の例外がすべて効かなくなる（PR #16001 のレビュー、ラウンド 4）。
 *
 * 【補足】関数型の型エイリアス。Java の関数型インターフェース（@FunctionalInterface）に相当する。
 */
export type ToolRunner = (
  tool: LintTool,
  absPath: string,
  actionlintBaseConfig?: string,
  worktreeRoot?: string,
) => ToolRun;

/**
 * The argv and environment for invoking one linter — the config-isolation layer,
 * factored out of `runTool` so it can be asserted WITHOUT spawning a binary. Every
 * defence here is load-bearing: a PR that adds its own linter config must not be
 * able to suppress the findings we run the linter to catch.
 *
 * - shellcheck: `--norc` ignores a PR-controlled `.shellcheckrc` (which could
 *   `disable=SC2086`), and `SHELLCHECK_OPTS` is dropped from the env for the same
 *   reason — configuration comes from us, not the diff.
 * - hadolint: reads a config from `--config`, then a `.hadolint.yaml` in the process
 *   CWD, then `$XDG_CONFIG_HOME/hadolint.yaml` — and NOT from any env var (real
 *   hadolint 2.14.0 has no `HADOLINT_CONFIG`; an earlier env-based attempt was a
 *   silent no-op, letting the diff's own `.hadolint.yaml` suppress findings because
 *   `--worktree .` runs the linter inside the reviewed tree). Isolation is therefore
 *   `--config <private neutral file>`, which overrides both the cwd and XDG configs.
 *   Set only for a hadolint run, and only when a private config exists; `runTool`
 *   fails hadolint closed when it does not (so it never runs unisolated).
 * - actionlint: auto-loads `.github/actionlint.yaml` from the reviewed repository,
 *   where a PR-added `paths: {"**": {ignore: [".*"]}}` suppresses EVERY diagnostic
 *   (measured on 1.7.12; PR #16001 review). Isolation is `-config-file <private
 *   file>`, which overrides the auto-discovery; `runTool` fails actionlint closed
 *   when no private config exists. The file's content is the MERGE-BASE config
 *   (`actionlintBaseConfig`) — maintainer-merged compatibility knowledge (runner
 *   labels, schema-lag ignores) the PR cannot edit — or `{}` when the base has
 *   none; the HEAD config is never read. The two `-ignore` patterns ride ON TOP
 *   of that config, exactly as the repo's scripts/lint.js runs them: custom
 *   self-hosted runner labels and the `environment.deployment` schema lag,
 *   reviewer-controlled constants covering repos whose base declares no config.
 *
 * Also carries `timeoutMs`: the wall-clock bound `runTool` puts on the spawn, kept
 * here so the bound is one asserted value rather than a literal buried in the spawn.
 *
 * 日本語
 * 1 つのリンターを呼び出すための argv と環境変数。設定を隔離する層で、バイナリを起動「せずに」検証できるよう `runTool` から
 * 切り出してある。ここの防御はどれも重要: 自前のリンター設定を追加した PR が、リンターで捕まえたい指摘を抑止できてはならない。
 *
 * - shellcheck: `--norc` で PR が制御できる `.shellcheckrc`（`disable=SC2086` を書けてしまう）を無視し、同じ理由で
 *   環境変数から `SHELLCHECK_OPTS` を落とす。設定は diff ではなくこちらが決める。
 * - hadolint: 設定を `--config`、次にプロセスの CWD の `.hadolint.yaml`、次に `$XDG_CONFIG_HOME/hadolint.yaml` から読み、
 *   環境変数からは読ま「ない」（実際の hadolint 2.14.0 に `HADOLINT_CONFIG` はない。以前の環境変数による試みは黙って何もせず、
 *   `--worktree .` がレビュー対象ツリー内でリンターを動かすため、diff 自身の `.hadolint.yaml` が指摘を抑止できてしまった）。
 *   そこで隔離は `--config <専用の中立ファイル>` で行い、cwd と XDG の両設定を上書きする。hadolint の実行時のみ、かつ専用設定が
 *   存在する場合だけ設定する。存在しなければ `runTool` が hadolint を fail closed にする（隔離なしでは決して実行しない）。
 * - actionlint: レビュー対象リポジトリの `.github/actionlint.yaml` を自動で読み込み、PR が追加した
 *   `paths: {"**": {ignore: [".*"]}}` は「すべての」診断を抑止する（1.7.12 で計測。PR #16001 のレビュー）。隔離は
 *   `-config-file <専用ファイル>` で自動検出を上書きする。専用設定がなければ `runTool` が actionlint を fail closed にする。
 *   ファイルの内容はマージベースの設定（`actionlintBaseConfig`）で、PR が編集できない保守者マージ済みの互換性知識
 *   （ランナーのラベル、スキーマ遅れの無視設定）。ベースに無ければ `{}`。HEAD の設定は決して読まない。
 *   2 つの `-ignore` パターンは、このリポジトリの scripts/lint.js と同じくその設定の「上に」重ねる: 独自のセルフホスト
 *   ランナーのラベルと `environment.deployment` のスキーマ遅れで、ベースに設定がないリポジトリもカバーする、
 *   レビュアー側が管理する定数。
 *
 * `timeoutMs` も返す: `runTool` が起動に課す実時間の上限。起動処理に埋もれたリテラルではなく、検証可能な 1 つの値として
 * ここに置く。
 */
export function buildToolInvocation(
  tool: LintTool,
  absPath: string,
  actionlintBaseConfig?: string,
): { argv: string[]; env: NodeJS.ProcessEnv; timeoutMs: number } {
  const cfg =
    tool === 'hadolint'
      ? emptyHadolintConfig()
      : tool === 'actionlint'
        ? neutralActionlintConfig(actionlintBaseConfig)
        : undefined;
  const argv: Record<LintTool, string[]> = {
    shellcheck: ['--norc', '--format=json1', '--severity=style', absPath],
    // `-shellcheck=` / `-pyflakes=` disable the embedded-language integrations
    // (the same form the repo's own scripts/lint.js runs): their findings are
    // the deferred portion, so whether they appear must not depend on which
    // binaries happen to sit on the reviewer's PATH. The workflow-level checks
    // — syntax, expression context availability, action refs — run regardless.
    // When `cfg` is absent this bare form is unreachable — `runTool` has already
    // failed the actionlint run closed rather than lint without isolation.
    // `-shellcheck=` / `-pyflakes=` は埋め込み言語との連携を無効にする（このリポジトリの scripts/lint.js と同じ形）。
    // それらの指摘は見送り部分なので、それが出るかどうかがレビュアーの PATH にたまたまあるバイナリに左右されてはならない。
    // ワークフローレベルの検査（構文、式のコンテキスト利用可否、アクション参照）はそれとは関係なく実行される。
    // `cfg` がない場合のこの素の形は到達不能: `runTool` が隔離なしでリントする代わりに、すでに actionlint を fail closed にしている。
    actionlint: cfg
      ? [
          '-config-file',
          cfg,
          '-shellcheck=',
          '-pyflakes=',
          '-ignore',
          'label ".+" is unknown',
          '-ignore',
          'unexpected key "deployment" for "environment" section',
          '-format',
          '{{json .}}',
          '-no-color',
          absPath,
        ]
      : [
          '-shellcheck=',
          '-pyflakes=',
          '-format',
          '{{json .}}',
          '-no-color',
          absPath,
        ],
    // `--config <neutral>` is the ONLY channel that isolates hadolint (env is
    // ignored). When `cfg` is absent this bare form is unreachable — `runTool` has
    // already failed the hadolint run closed rather than lint without isolation.
    // hadolint を隔離できる唯一の経路は `--config <中立設定>`（環境変数は無視される）。`cfg` がない場合のこの素の形は
    // 到達不能: `runTool` が隔離なしでリントする代わりに、すでに hadolint を fail closed にしている。
    hadolint: cfg
      ? ['--config', cfg, '--format', 'json', absPath]
      : ['--format', 'json', absPath],
  };
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['SHELLCHECK_OPTS'];
  // hadolint 2.14 MERGES config from its `HADOLINT_*` env vars — `HADOLINT_IGNORE`,
  // `HADOLINT_OVERRIDE_*`, `HADOLINT_CONFIG`, trusted-registry settings — WITH the
  // explicit `--config`, so an inherited one could suppress or downgrade the findings
  // the neutral config exists to force. Scrub them all: hadolint's configuration
  // comes from our `--config` alone, never from whatever the reviewer's env carries.
  // hadolint 2.14 は `HADOLINT_*` 環境変数（`HADOLINT_IGNORE`、`HADOLINT_OVERRIDE_*`、`HADOLINT_CONFIG`、信頼済みレジストリの
  // 設定）の設定を明示的な `--config` と「マージ」するので、継承された変数が、中立設定で強制したい指摘を抑止・格下げし得る。
  // すべて取り除く: hadolint の設定はこちらの `--config` だけから来るようにし、レビュアーの環境が持つものには頼らない。
  // 【補足】上の `const env = { ...process.env }` はスプレッド構文による浅いコピーなので、ここで delete しても元の process.env は変更しない。
  for (const k of Object.keys(env)) {
    if (k.startsWith('HADOLINT_')) delete env[k];
  }
  return { argv: argv[tool], env, timeoutMs: 120_000 };
}

/**
 * Run a linter over one file. Fails **closed**: only a clean exit (0) or a
 * findings exit (1) yields output to parse; a spawn error (`EACCES`), a signal,
 * a `maxBuffer` overflow, or any other status is an `error` the caller must not
 * read as a clean file. `ENOENT` alone is `missing` (the binary is not installed).
 *
 * A `timeout` bounds the run, matching the sibling command runners
 * (`build-test.ts`, `test-efficacy.ts`): a crafted script that hangs a linter
 * (pathological `eval`/`source` nesting) must not block the whole review until the
 * outer CI job timeout reclaims the runner. On a timeout Node sets BOTH `r.error`
 * (`ETIMEDOUT`) and `r.signal` (`SIGTERM`); `r.error` is checked first, so a timeout
 * is reported through the error branch below — still fail-closed either way.
 *
 * 日本語
 * 1 ファイルにリンターを実行する。fail **closed**: 解析する出力が得られるのは正常終了（0）か指摘ありの終了（1）だけで、
 * 起動エラー（`EACCES`）、シグナル、`maxBuffer` 超過、その他のステータスはすべて `error` であり、呼び出し元はクリーンな
 * ファイルと読んではならない。`ENOENT` だけは `missing`（バイナリが未インストール）。
 *
 * 兄弟のコマンド実行器（`build-test.ts`、`test-efficacy.ts`）と同様に `timeout` で実行時間を制限する: リンターを停止させる
 * 細工されたスクリプト（病的な `eval`/`source` の入れ子）が、外側の CI ジョブのタイムアウトでランナーが回収されるまで
 * レビュー全体を止めてはならない。タイムアウト時、Node は `r.error`（`ETIMEDOUT`）と `r.signal`（`SIGTERM`）の「両方」を設定する。
 * `r.error` を先に確認するので、タイムアウトは下のエラー分岐で報告される。どちらにしても fail-closed。
 */
function runTool(
  tool: LintTool,
  absPath: string,
  actionlintBaseConfig?: string,
  worktreeRoot?: string,
): ToolRun {
  // Isolation is `--config <private neutral file>`; if we could not create that file,
  // running hadolint would honour a PR-added (or planted) `.hadolint.yaml` in the cwd
  // and let it suppress findings. Fail the hadolint run CLOSED rather than lint
  // without isolation (buildToolInvocation then also omits `--config`).
  // 隔離は `--config <専用の中立ファイル>` で行う。そのファイルを作れなかった場合に hadolint を実行すると、cwd にある
  // PR が追加した（または仕込まれた）`.hadolint.yaml` に従い、指摘を抑止されてしまう。隔離なしでリントする代わりに
  // hadolint の実行を fail closed にする（その場合 buildToolInvocation も `--config` を省く）。
  if (tool === 'hadolint' && !emptyHadolintConfig()) {
    return {
      kind: 'error',
      reason: 'hadolint config isolation unavailable — failing closed',
    };
  }
  // Same stance for actionlint: without the private config it would auto-load
  // the reviewed repo's HEAD `.github/actionlint.yaml`, and a PR-added
  // ignore-all rule there suppresses every diagnostic (PR #16001 review).
  // actionlint も同じ方針: 専用設定がなければレビュー対象リポジトリの HEAD の `.github/actionlint.yaml` を自動で読み込み、
  // PR がそこへ追加した全無視ルールがすべての診断を抑止してしまう（PR #16001 のレビュー）。
  if (tool === 'actionlint' && !neutralActionlintConfig(actionlintBaseConfig)) {
    return {
      kind: 'error',
      reason: 'actionlint config isolation unavailable — failing closed',
    };
  }
  const { argv, env, timeoutMs } = buildToolInvocation(
    tool,
    absPath,
    actionlintBaseConfig,
  );
  // Run INSIDE the review worktree: actionlint matches the config's `paths:`
  // entries against the linted file's path relative to its cwd, so a
  // session-cwd spawn leaves every path-scoped base exception inert while the
  // global keys still work — the exact split that hid this (PR #16001 review,
  // round 4). PWD rides along because Go's os.Getwd trusts a matching PWD,
  // which matters when the worktree path is symlinked (macOS temp dirs).
  // レビュー用ワークツリーの「内側で」実行する: actionlint は設定の `paths:` エントリを、cwd から見たリント対象ファイルの
  // 相対パスと照合するので、セッションの cwd で起動するとパス単位のベース例外がすべて効かず、グローバルなキーだけが効く。
  // これがこの問題を隠していた分かれ目だった（PR #16001 のレビュー、ラウンド 4）。PWD も一緒に渡すのは、Go の os.Getwd が
  // 一致する PWD を信用するためで、ワークツリーのパスがシンボリックリンク（macOS の一時ディレクトリ）の場合に重要になる。
  const r = spawnSync(tool, argv, {
    ...(worktreeRoot ? { cwd: worktreeRoot } : {}),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: worktreeRoot ? { ...env, PWD: worktreeRoot } : env,
  });
  const err = r.error as NodeJS.ErrnoException | undefined;
  if (err?.code === 'ENOENT') return { kind: 'missing' };
  if (err) {
    return { kind: 'error', reason: `${tool} failed to run: ${err.message}` };
  }
  if (r.signal) {
    return { kind: 'error', reason: `${tool} was killed by ${r.signal}` };
  }
  // All three exit 0 (clean) or 1 (found something) on a normal run. Any other
  // status — a parse/usage error, a crash — is not "no findings"; fail closed.
  // 3 ツールとも通常の実行では 0（クリーン）か 1（何か見つけた）で終了する。それ以外のステータス
  // （解析・使い方のエラー、クラッシュ）は「指摘なし」ではないので fail closed にする。
  if (r.status !== 0 && r.status !== 1) {
    const detail = `${r.stderr ?? ''}`.trim().split('\n')[0] ?? '';
    return {
      kind: 'error',
      reason: `${tool} exited ${r.status ?? 'null'}${detail ? `: ${detail}` : ''}`,
    };
  }
  return { kind: 'ok', stdout: `${r.stdout ?? ''}` };
}

/**
 * Normalise each tool's JSON into `LintFinding[]` — or `null` when non-empty
 * output could not be parsed. Empty output is a clean run (`[]`); non-empty
 * output the tool's own format cannot parse (a version skew, a deprecation line
 * printed before the JSON) is a failure the caller must treat as errored, not as
 * a clean file — the same fail-closed stance `runTool` takes on a bad exit.
 *
 * 日本語
 * 各ツールの JSON を `LintFinding[]` に正規化する。空でない出力を解析できなければ `null`。空の出力はクリーンな実行（`[]`）。
 * ツール自身の形式として解析できない空でない出力（バージョンの食い違い、JSON の前に出力された非推奨警告の行）は、
 * 呼び出し元がクリーンなファイルではなく errored として扱うべき失敗。`runTool` が異常終了に対して取るのと同じ fail-closed の姿勢。
 *
 * 【補足】ツールごとの JSON 形式: shellcheck は `{comments: [...]}`（--format=json1）、hadolint は配列、
 * actionlint は `-format '{{json .}}'` による配列。`.filter((x): x is LintFinding => x !== null)` は
 * 型述語（type predicate）付きのフィルターで、結果の型から null を取り除く。
 */
function parseFindings(tool: LintTool, raw: string): LintFinding[] | null {
  if (!raw.trim()) return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const mk = (
    line: unknown,
    code: string,
    level: string,
    message: unknown,
  ): LintFinding | null => {
    const l = Number(line);
    if (!Number.isInteger(l) || l < 1) return null;
    return {
      line: l,
      code,
      level,
      message: String(message ?? ''),
      inDiff: false,
    };
  };
  if (tool === 'shellcheck') {
    const comments = (json as { comments?: unknown[] })?.comments ?? [];
    return (Array.isArray(comments) ? comments : [])
      .map((c) => {
        const o = c as {
          line?: unknown;
          code?: unknown;
          level?: unknown;
          message?: unknown;
        };
        return mk(
          o.line,
          `SC${o.code}`,
          String(o.level ?? 'warning'),
          o.message,
        );
      })
      .filter((x): x is LintFinding => x !== null);
  }
  if (tool === 'hadolint') {
    return (Array.isArray(json) ? json : [])
      .map((c) => {
        const o = c as {
          line?: unknown;
          code?: unknown;
          level?: unknown;
          message?: unknown;
        };
        return mk(
          o.line,
          String(o.code ?? 'DL'),
          String(o.level ?? 'warning'),
          o.message,
        );
      })
      .filter((x): x is LintFinding => x !== null);
  }
  // actionlint `-format '{{json .}}'` prints ONE JSON array of error objects
  // (measured on 1.7.12: `[]` on a clean file, one entry per diagnostic
  // otherwise), each `{message, filepath, line, column, kind, snippet,
  // end_column}`. `kind` is the diagnostic class — `expression`, `syntax-check`,
  // `action`, … and `shellcheck`/`pyflakes` for the embedded-language
  // integrations (disabled in buildToolInvocation; the split in runScriptLint
  // keeps them deferred if a version ever emits them anyway). actionlint has no
  // severity scale — every diagnostic it reports is a real workflow defect, so
  // the level is `error`. Unlike the two filters above, a malformed entry fails
  // the WHOLE parse (null): silently dropping one diagnostic could drop the
  // blocker that makes a workflow unloadable.
  // actionlint の `-format '{{json .}}'` はエラーオブジェクトの JSON 配列を「1 つ」出力する（1.7.12 で計測: クリーンなファイルでは
  // `[]`、それ以外は診断ごとに 1 要素）。各要素は `{message, filepath, line, column, kind, snippet, end_column}`。
  // `kind` は診断の分類（`expression`、`syntax-check`、`action` など）で、埋め込み言語連携では `shellcheck`/`pyflakes`
  // （buildToolInvocation で無効化済み。万一どこかのバージョンが出しても runScriptLint の振り分けで見送り扱いになる）。
  // actionlint には重大度の段階がなく、報告するのはすべて本物のワークフロー欠陥なので、レベルは `error` にする。
  // 上の 2 つのフィルターと違い、不正な要素が 1 つでもあれば解析「全体」を失敗（null）にする: 診断を 1 つ黙って落とすと、
  // ワークフローを読み込めなくする致命的な指摘を落とすおそれがあるため。
  if (tool === 'actionlint') {
    if (!Array.isArray(json)) return null;
    const out: LintFinding[] = [];
    for (const c of json) {
      const o = c as {
        line?: unknown;
        kind?: unknown;
        message?: unknown;
      };
      const l = Number(o?.line);
      if (
        !o ||
        typeof o !== 'object' ||
        !Number.isInteger(l) ||
        l < 1 ||
        typeof o.kind !== 'string' ||
        !o.kind
      ) {
        return null;
      }
      out.push({
        line: l,
        code: o.kind,
        level: 'error',
        message: String(o.message ?? ''),
        inDiff: false,
      });
    }
    return out;
  }
  return null;
}

/**
 * actionlint diagnostic kinds produced by the embedded-language integrations —
 * the deferred portion of a workflow lint. Their diagnostics anchor at the
 * `run:` key and flatten the embedded linter's severity, so they stay disclosed
 * rather than gated; every OTHER kind is a workflow-level check (syntax,
 * expression context availability, action refs, …) and gates like any lint
 * finding. The integrations are disabled at invocation, so this set is a
 * backstop against version skew, not the primary split.
 *
 * 日本語
 * 埋め込み言語連携が出す actionlint の診断種別。ワークフローのリントのうち見送り部分にあたる。これらの診断は `run:` キーに
 * 紐付き、埋め込みリンターの重大度を平坦化してしまうので、判定には効かせず開示に留める。それ「以外」の種別はすべて
 * ワークフローレベルの検査（構文、式のコンテキスト利用可否、アクション参照など）で、通常のリント指摘と同様に判定に効く。
 * 連携は呼び出し時に無効化しているので、この集合は主たる振り分けではなく、バージョン差異に対する最後の砦。
 */
const ACTIONLINT_EMBEDDED_KINDS = new Set(['shellcheck', 'pyflakes']);

/** A hash of the captured diff — the identity of *what was reviewed*. `undefined`
 *  when the diff cannot be read; the gate treats an absent hash on either side as
 *  unverifiable and fails closed (it does NOT skip the freshness check).
 *  Exported so `compose-review`'s gate hashes the plan's diff the SAME way.
 *  （取得した diff のハッシュで、「何をレビューしたか」の識別子。diff を読めなければ `undefined`。
 *  判定ゲートはどちらか一方でもハッシュがなければ検証不能として fail closed にする（鮮度確認を飛ばすことはしない）。
 *  `compose-review` のゲートが plan の diff を「同じ方法で」ハッシュできるよう export している。）
 *  【補足】SHA-256 の 16 進文字列。compose-review.ts / dedup-candidates.ts / test-plan.ts から import される。 */
export function diffHashOf(diffPath: unknown): string | undefined {
  if (typeof diffPath !== 'string' || !diffPath) return undefined;
  try {
    return createHash('sha256').update(readFileSync(diffPath)).digest('hex');
  } catch {
    return undefined;
  }
}

// 【補足】このコマンドの本体。処理の流れ:
//   1. plan JSON を読む（読めなければ例外 → ハンドラーが終了コード 1）。
//   2. diff（--diff または plan.diffPathAbsolute）を 1 回だけ読み、追加行の範囲と diffHash を同じバッファから作る。
//   3. plan の各ファイルについて: ワークツリー外への脱出を拒否 → 1 行目を安全に読む → 担当リンターを決める →
//      runner で実行 → 出力を解析 → 各指摘に inDiff（変更行上か）を付ける → checked/skipped/errored/deferred に振り分ける。
//   4. 変更行上の style 以外の指摘、または errored があれば ok=false。note を組み立てて返す。
// `runner: ToolRunner = runTool` は既定値付き引数で、テスト（script-lint.test.ts など）は偽の runner を注入する。
export function runScriptLint(
  args: ScriptLintArgs,
  runner: ToolRunner = runTool,
): ScriptLintReport {
  let plan: {
    files?: PlanFile[];
    diffPathAbsolute?: unknown;
    mergeBaseSha?: unknown;
  };
  try {
    plan = JSON.parse(readFileSync(args.plan, 'utf8'));
  } catch (err) {
    throw new Error(
      `script-lint: cannot read the plan ${args.plan}: ${(err as Error).message}`,
    );
  }
  const files = Array.isArray(plan.files) ? plan.files : [];
  // The actionlint config trust boundary is the MERGE BASE (PR #16001 review,
  // round 3): the base `.github/actionlint.yaml` is maintainer-merged
  // compatibility knowledge (runner labels, schema-lag ignores); the HEAD copy
  // is PR-controlled and never read. Resolved lazily — a shell-only diff owes
  // no git call — and cached for the run. The sha shape guard is the option
  // injection fence: `git show <rev>:<path>` takes the rev as a bare argument,
  // and only a hex object id can reach it. Any failure (no base config, no
  // merge base, git error) degrades to the empty config `{}` — the strict
  // direction: compatibility ignores may be lost (disclosed findings the
  // maintainer can rule), suppressions may not be gained.
  // actionlint 設定の信頼境界はマージベース（PR #16001 のレビュー、ラウンド 3）: ベースの `.github/actionlint.yaml` は
  // 保守者がマージした互換性知識（ランナーのラベル、スキーマ遅れの無視設定）で、HEAD のものは PR が制御できるので決して読まない。
  // 遅延解決する（シェルだけの diff では git を呼ぶ必要がない）し、実行中はキャッシュする。sha の形式チェックはオプション注入
  // （option injection）の防波堤: `git show <rev>:<path>` は rev を素の引数として受け取るので、16 進のオブジェクト ID だけが
  // そこに届くようにする。どの失敗（ベース設定なし、マージベースなし、git のエラー）も空設定 `{}` に格下げする。
  // これは厳しい側への倒し方で、互換性のための無視設定は失われ得る（保守者が判断できる指摘として開示される）が、
  // 抑止が増えることはない。
  // 【補足】resolveActionlintBaseConfig は actionlintBaseResolved フラグで 1 回だけ実行されるメモ化クロージャ。
  let actionlintBaseConfig: string | undefined;
  let actionlintBaseResolved = false;
  const resolveActionlintBaseConfig = (): string | undefined => {
    if (actionlintBaseResolved) return actionlintBaseConfig;
    actionlintBaseResolved = true;
    const base = plan.mergeBaseSha;
    if (typeof base !== 'string' || !/^[0-9a-f]{7,64}$/.test(base)) {
      return undefined;
    }
    const r = spawnSync(
      'git',
      ['-C', args.worktree, 'show', `${base}:.github/actionlint.yaml`],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 },
    );
    if (r.status === 0 && typeof r.stdout === 'string' && r.stdout !== '') {
      actionlintBaseConfig = r.stdout;
    }
    return actionlintBaseConfig;
  };
  // The diff the report binds to: the plan's captured diff, unless `--diff`
  // overrides it. The override is the re-anchor protocol's refresh channel
  // (PR #16001 review): the head moved, the plan and its coverage evidence stay
  // fenced at the old head, and the lint must nonetheless be recomputed against
  // the NEW head's diff — ranges and freshness hash alike — so the gate can tell
  // a lint blocker the delta fixed from one that still stands.
  // レポートが結び付く diff: `--diff` で上書きされない限り plan が取得した diff。上書きは再アンカー手順の更新経路
  // （PR #16001 のレビュー）: ヘッドが動いても plan とそのカバレッジ証拠は古いヘッドに固定されたままだが、それでもリントは
  // 「新しい」ヘッドの diff に対して（行範囲も鮮度ハッシュも）計算し直す必要がある。そうすればゲートは、差分で直った
  // リントのブロッカーと、まだ残っているものを見分けられる。
  const diffPath =
    typeof args.diff === 'string' && args.diff !== ''
      ? args.diff
      : plan.diffPathAbsolute;
  // Read the diff EXACTLY ONCE and derive BOTH the added-line ranges and
  // the freshness hash from that one immutable buffer. Reading it twice (ranges
  // before the linters run, hash after) opens a TOCTOU window: a concurrent
  // recapture could classify findings against snapshot A while the report carries
  // snapshot B's hash, and `compose-review` would accept it as fresh.
  // diff は「ちょうど 1 回」だけ読み、追加行の範囲と鮮度ハッシュの「両方」をその 1 つの不変バッファから導く。
  // 2 回読む（リンター実行前に範囲、実行後にハッシュ）と TOCTOU（確認時と使用時の食い違い）の時間窓が開く:
  // 並行した再取得により、指摘はスナップショット A で分類されたのに、レポートはスナップショット B のハッシュを持ち、
  // `compose-review` がそれを新しいものとして受け入れてしまう。
  let addedRanges = new Map<string, Array<[number, number]>>();
  let diffHash: string | undefined;
  // Whether the diff PARSED — distinct from whether it added any lines. An
  // EMPTY diff (zero bytes, or deletions only) parses to zero added ranges and
  // is a successful parse: nothing was added, so no finding is in-diff. The
  // re-anchor refresh hits this when the new head reverts the PR's last change
  // and `git diff base newHead` is exactly empty; treating that as a parse
  // failure fell back to the OLD plan's context-inclusive hunks and promoted
  // pre-existing findings into blockers the gate then accepted as fresh
  // (PR #16001 review, round 3, reproduced with real commits). Only a genuine
  // parse failure earns the over-inclusive fallback.
  // diff が「解析できたか」。追加行があったかとは別物。「空の」diff（0 バイト、または削除のみ）は追加範囲ゼロに解析され、
  // 解析としては成功: 何も追加されていないので、どの指摘も diff 内ではない。再アンカーの更新で新しいヘッドが PR の最後の変更を
  // 取り消し、`git diff base newHead` がちょうど空になるとこれに当たる。それを解析失敗と扱うと、古い plan の文脈込みの hunk に
  // フォールバックし、既存の指摘をブロッカーに格上げし、ゲートがそれを新しいものとして受け入れてしまった（PR #16001 のレビュー、
  // ラウンド 3、実コミットで再現）。範囲が広すぎるフォールバックを使うのは、本当の解析失敗のときだけ。
  let diffParsed = false;
  let diffBuf: Buffer | undefined;
  if (typeof diffPath === 'string') {
    try {
      diffBuf = readFileSync(diffPath);
    } catch {
      diffBuf = undefined; // unreadable → no hash → the gate fails closed （読めない → ハッシュなし → ゲートが fail closed にする）
    }
  }
  if (diffBuf) {
    try {
      addedRanges = addedRangesFromDiff(diffBuf.toString('utf8'));
      diffHash = createHash('sha256').update(diffBuf).digest('hex');
      diffParsed = true;
    } catch {
      // Diff read but UNPARSEABLE — we have no ground truth for `inDiff`. Leave
      // `diffHash` undefined so the gate rejects the report as unverifiable (fail
      // closed) rather than trust findings mapped against context-inclusive hunks.
      // diff は読めたが「解析できない」: `inDiff` の正解がない。`diffHash` を undefined のままにして、文脈込みの hunk に
      // 対応付けた指摘を信用する代わりに、ゲートがレポートを検証不能として拒否する（fail closed）ようにする。
      addedRanges = new Map();
      diffHash = undefined;
      writeStderrLine(
        'WARNING: script-lint could not parse the captured diff; the report is ' +
          'left without a diffHash and the review gate will reject it as stale.',
      );
    }
  }

  const checked: FileLint[] = [];
  const skipped: ScriptLintReport['skipped'] = [];
  const errored: ScriptLintReport['errored'] = [];
  const deferred: ScriptLintReport['deferred'] = [];
  const missing = new Set<LintTool>();

  const wt = resolve(args.worktree);
  const wtReal = realIfExists(wt); // canonical worktree, symlinks resolved （シンボリックリンクを解決した正規のワークツリーパス）
  for (const f of files) {
    const path = typeof f?.path === 'string' ? f.path : '';
    if (!path) continue;
    const abs = resolve(join(args.worktree, path));
    // Defence-in-depth: the plan is a file the orchestrator writes, not fully
    // trusted input. Two escapes to refuse, disclosed as skipped rather than read:
    //  1. LEXICAL — a `../../etc/passwd`-style path resolves outside the worktree.
    //  2. SYMLINKED ANCESTOR — the path is lexically inside, but a directory on the
    //     way has been replaced with a symlink, so its REAL location is outside.
    //     `lstatSync` only spares the final component; ancestors are followed, so
    //     the canonical path is what the linter would actually read. `realIfExists`
    //     returns undefined for a path that does not fully exist — that is fine, it
    //     is handled as `missing`/`irregular` by `firstLineOf` below.
    // 多層防御: plan はオーケストレーターが書くファイルで、完全に信頼できる入力ではない。拒否すべき脱出は 2 つで、
    // 読まずにスキップとして開示する:
    //  1. 字句的（LEXICAL）: `../../etc/passwd` のようなパスがワークツリーの外に解決される。
    //  2. シンボリックリンクの祖先: パスは字句的には内側だが、途中のディレクトリがシンボリックリンクに置き換えられ、
    //     「実際の」場所は外側にある。`lstatSync` が免れるのは最後の要素だけで祖先はたどられるので、リンターが実際に読むのは
    //     正規化したパス。`realIfExists` は完全には存在しないパスに undefined を返すが問題ない。下の `firstLineOf` が
    //     `missing`/`irregular` として扱う。
    const escapes = (p: string, root: string) =>
      p !== root && !p.startsWith(root + sep);
    const real = realIfExists(abs);
    if (escapes(abs, wt) || (wtReal && real && escapes(real, wtReal))) {
      const byName = pathTool(path);
      if (byName) {
        skipped.push({
          path,
          tool: byName,
          reason: 'path resolves outside the worktree',
        });
      }
      continue;
    }
    const first = firstLineOf(abs);
    if (first.kind === 'missing') continue; // deleted on the new side — nothing to lint （新側で削除済み。リント対象なし）
    if (first.kind === 'irregular') {
      // A symlink/fifo/unreadable file. If a linter owns it BY NAME it was owed,
      // so record it as skipped — never drop it silently, or an empty report reads
      // as clean over a file we refused to read (a `hook.sh` -> /dev/zero symlink).
      // シンボリックリンク・FIFO・読めないファイル。リンターが「名前で」担当するならチェック対象だったので、スキップとして記録する。
      // 黙って落とすと、読むのを拒否したファイル（/dev/zero へのシンボリックリンクにした `hook.sh`）について、空のレポートが
      // クリーンと読まれてしまう。
      const byName = pathTool(path);
      if (byName) {
        // Reason does NOT lead with the path — the gate prefixes `${path}:` when
        // it discloses, and leading with it here would print the path twice.
        // Nor does it end with "not linted": the body renders every reason
        // under a header that already says so ("Not reviewed:" / "Not fully
        // linted:"), and a tail here posted the phrase twice in one sentence.
        // 理由をパスで始めない: ゲートが開示時に `${path}:` を前置するので、ここでも始めるとパスが 2 回表示される。
        // 「not linted」で終えることもしない: 本文はすべての理由を、すでにそう述べている見出し（「Not reviewed:」/
        // 「Not fully linted:」）の下に描画するので、末尾に付けると 1 文の中で同じ語句が 2 回出ていた。
        skipped.push({
          path,
          tool: byName,
          reason: 'not a regular file (symlink/fifo) or unreadable',
        });
      }
      continue;
    }
    const tool = toolFor(path, first.text);
    if (!tool) continue;

    // 【補足】一度 missing（未インストール）と判明したツールは、以降のファイルで再実行せずスキップに記録する。
    if (missing.has(tool)) {
      skipped.push({ path, tool, reason: `${tool} is not installed` });
      continue;
    }
    const res = runner(
      tool,
      abs,
      tool === 'actionlint' ? resolveActionlintBaseConfig() : undefined,
      wt,
    );
    if (res.kind === 'missing') {
      missing.add(tool);
      skipped.push({ path, tool, reason: `${tool} is not installed` });
      continue;
    }
    if (res.kind === 'error') {
      // Fail closed: a checker that crashed reviewed nothing, so this file is not
      // a clean pass — it is surfaced as errored and forces `ok` false below.
      // fail closed: クラッシュしたチェッカーは何もレビューしていないので、このファイルはクリーンな合格ではない。
      // errored として表に出し、下で `ok` を必ず false にする。
      errored.push({ path, tool, reason: res.reason });
      continue;
    }
    const parsed = parseFindings(tool, res.stdout);
    if (parsed === null) {
      // Non-empty output the tool's own format could not parse — fail closed, so
      // it is not mistaken for a clean file (the trap `runTool` already avoids).
      // ツール自身の形式として解析できない空でない出力。fail closed にして、クリーンなファイルと取り違えないようにする
      // （`runTool` がすでに避けている罠と同じ）。
      errored.push({
        path,
        tool,
        reason: `${tool} produced unparseable output`,
      });
      continue;
    }
    // Prefer the diff's added-line ranges (context excluded). A path the PARSED diff
    // does not mention yields `[]` (nothing added → nothing blocks) — NOT the plan's
    // context-inclusive hunks, which would false-positive a pre-existing finding on a
    // context line into a blocker. The context-inclusive `hunksOf` fallback is used
    // ONLY when the diff could not be parsed (`diffParsed` false) — an EMPTY parsed
    // diff is a successful parse with nothing added, not a parse failure — and that
    // report carries no diffHash, so the gate rejects it as stale anyway.
    // diff の追加行範囲（文脈を除く）を優先する。「解析できた」diff が言及しないパスは `[]`（何も追加されていない → 何もブロック
    // しない）になる。plan の文脈込みの hunk を使うと、文脈行上の既存の指摘を誤ってブロッカーにしてしまう。文脈込みの `hunksOf`
    // へのフォールバックは diff を解析できなかった場合（`diffParsed` が false）「だけ」使う。空の解析済み diff は解析失敗ではなく、
    // 何も追加されていない成功した解析。しかもそのレポートは diffHash を持たないので、いずれにせよゲートが古いものとして拒否する。
    const ranges = addedRanges.get(path) ?? (diffParsed ? [] : hunksOf(f));
    const findings = parsed.map((x) => ({
      ...x,
      inDiff: inAnyHunk(x.line, ranges),
    }));
    if (tool === 'actionlint') {
      // Workflow-level diagnostics gate like any lint finding; the embedded
      // `run:` shell stays deferred (its source mapping is not parsed). The
      // deferral is disclosed for EVERY workflow that ran — the embedded
      // integrations are disabled at invocation, so the shell portion is never
      // linted, whether or not the backstop split finds any.
      // ワークフローレベルの診断は通常のリント指摘と同様に判定に効く。埋め込みの `run:` シェルは見送りのまま
      // （ソース対応付けを解析していないため）。見送りは実行された「すべての」ワークフローについて開示する: 埋め込み連携は
      // 呼び出し時に無効化しているので、最後の砦の振り分けが何か見つけるかどうかにかかわらず、シェル部分は決してリントされない。
      checked.push({
        path,
        tool,
        findings: findings.filter(
          (x) => !ACTIONLINT_EMBEDDED_KINDS.has(x.code),
        ),
      });
      deferred.push({
        path,
        tool,
        reason:
          'actionlint ran workflow-level checks; embedded run: shell deferred (source mapping not yet supported)',
        reasonZh:
          'actionlint 已运行 workflow 级检查；内嵌 run: shell 延迟处理（源映射尚未支持）',
      });
      continue;
    }
    checked.push({ path, tool, findings });
  }

  // `style` is cosmetic (SC2006 backticks, SC2250 brace-your-vars); everything
  // else shellcheck reports — including the `info`-rated SC2086 word-splitting
  // and SC2046 — is a real correctness/quoting bug worth the agent's eyes. So a
  // changed-line finding at any level except `style` counts against `ok`.
  // `style` は見た目だけのもの（SC2006 のバッククォート、SC2250 の変数を波括弧で囲む）。shellcheck が報告するそれ以外
  // （`info` 評価の SC2086 の単語分割や SC2046 を含む）はすべて本物の正しさ・引用符のバグで、エージェントが見る価値がある。
  // そのため変更行上の指摘は `style` 以外のどのレベルでも `ok` に不利に数える。
  const blocking = checked
    .flatMap((c) => c.findings)
    .filter((x) => x.inDiff && x.level !== 'style');
  // Fail closed: a linter that errored on a file also blocks — that file is not
  // clean, and `ok: true` on a crashed checker's silence is the trap we avoid.
  // fail closed: ファイルでエラーになったリンターもブロックする。そのファイルはクリーンではなく、クラッシュしたチェッカーの
  // 沈黙に対して `ok: true` とするのは、避けるべき罠である。
  const ok = blocking.length === 0 && errored.length === 0;
  const note = buildNote(checked, skipped, errored, deferred, blocking.length);
  return {
    checked,
    skipped,
    errored,
    deferred,
    ok,
    note,
    diffHash, // derived from the SAME buffer the ranges came from (read once, above) （範囲と「同じ」バッファから導いたもの。上で 1 回だけ読んだ）
  };
}

// 【補足】レポートの note（エージェント向けの 1 行要約）を組み立てる。対象なし / 件数 / 失敗 / 未チェック / 見送り を英文で連結する。
function buildNote(
  checked: FileLint[],
  skipped: ScriptLintReport['skipped'],
  errored: ScriptLintReport['errored'],
  deferred: ScriptLintReport['deferred'],
  blocking: number,
): string {
  if (
    checked.length === 0 &&
    skipped.length === 0 &&
    errored.length === 0 &&
    deferred.length === 0
  ) {
    return 'No executable scripts changed — nothing to lint.';
  }
  const parts: string[] = [];
  parts.push(
    `Linted ${checked.length} file(s); ${blocking} finding(s) on changed lines.`,
  );
  if (errored.length > 0) {
    const tools = [...new Set(errored.map((e) => e.tool))].join(', ');
    parts.push(
      `${errored.length} file(s) failed to lint — ${tools} errored (fail closed: not clean).`,
    );
  }
  if (skipped.length > 0) {
    // `skipped` mixes reasons — a tool not installed, an irregular file — so
    // summarise by tool without claiming they were all "not installed". The
    // per-file reason is in each `skipped[]` entry.
    // `skipped` には理由が混在する（ツール未インストール、通常でないファイル）ので、すべて「未インストール」とは言わずに
    // ツールごとに要約する。ファイルごとの理由は `skipped[]` の各エントリにある。
    // 【補足】`[...new Set(arr)]` は重複を除いた配列を作る定番イディオム。
    const tools = [...new Set(skipped.map((s) => s.tool))].join(', ');
    parts.push(
      `${skipped.length} file(s) not checked (${tools}) — report as unreviewed, not clean.`,
    );
  }
  if (deferred.length > 0) {
    const tools = [...new Set(deferred.map((d) => d.tool))].join(', ');
    parts.push(
      `${deferred.length} file(s) deferred (${tools} — a tool limitation, disclosed but not blocking).`,
    );
  }
  return parts.join(' ');
}

// 【補足】yargs の CommandModule 定義。builder でフラグ（--plan / --worktree / --diff / --out）を宣言し、
// handler で runScriptLint を実行してレポート JSON を stdout（と --out のファイル）、note を stderr に出す。
export const scriptLintCommand: CommandModule = {
  command: 'script-lint',
  describe:
    'Run shellcheck/actionlint/hadolint over the executable scripts a diff ' +
    'changed, filtered to the changed lines; the evidence is what the linters say',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the plan report from Step 1',
      })
      .option('worktree', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the checkout whose files are linted',
      })
      .option('diff', {
        type: 'string',
        describe:
          "Override the plan's captured diff (re-anchor refresh): ranges and the report's freshness hash bind to this diff instead",
      })
      .option('out', {
        type: 'string',
        describe: 'Also write the report JSON to this path',
      }),
  handler: (argv) => {
    const args = argv as unknown as ScriptLintArgs;
    try {
      const report = runScriptLint(args);
      const json = JSON.stringify(report, null, 2);
      // Write the file when asked AND always print the JSON — the agent's brief
      // says "read the JSON it prints", and the roster's generated command passes
      // `--out`, so an `--out`-only "Wrote ..." line would leave the agent with no
      // findings to read. Build & Test does exactly this (writes then prints).
      // 指定されればファイルに書き、「さらに」常に JSON を出力する: エージェントの指示書は「出力される JSON を読め」と言い、
      // roster が生成するコマンドは `--out` を渡すので、`--out` のときに「Wrote ...」の 1 行しか出さないと、エージェントには
      // 読むべき指摘がなくなる。Build & Test もまさにこうしている（書いてから出力する）。
      if (args.out) {
        mkdirSync(dirname(resolve(args.out)), { recursive: true });
        writeFileSync(args.out, json);
      }
      writeStdoutLine(json);
      writeStderrLine(report.note);
    } catch (err) {
      // A missing/invalid plan makes `runScriptLint` throw. Emit the one-line
      // message and a non-zero exit (matching build-test), not yargs' stack trace —
      // the orchestrator reads a clean error, and the gate still fails closed on the
      // absent report.
      // plan がない・不正だと `runScriptLint` が例外を投げる。yargs のスタックトレースではなく、1 行のメッセージと 0 以外の
      // 終了コードを出す（build-test と同じ）。オーケストレーターはきれいなエラーを読み、レポートが無いことでゲートは
      // 引き続き fail closed になる。
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};
