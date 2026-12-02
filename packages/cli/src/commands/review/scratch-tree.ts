/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review scratch-tree`: a private copy of the PR head for one verifier to
// mutate, so the tree everyone else is READING stays exactly as the PR left it.
//
// Step 4's verifier was the last review step still writing into the shared tree
// (Agent 7's efficacy probe has had a disposable sibling since #6832): it
// writes a probe, runs it, applies the one-line fix the finding implies to show
// the probe flips, and restores. Until now it did all of that in the shared
// review worktree — the tree `working_dir` pins every other agent to as well.
//
// That is a race, and the pipeline's own shape is what makes it structural
// rather than unlucky: round k's verifiers are launched in the SAME response as
// round k+1's reverse auditors ("Verification rides alongside the next round"),
// so a verifier's probe is live in the tree precisely while auditors read it.
// Measured on a real review (#9207): a round-5 auditor read `compose-review.ts`
// carrying a probe's mutant plus a leftover `__probe__.test.ts`, and came within
// a step of filing a Critical against code no commit contains. It recovered by
// improvising `git show HEAD:` — a fallback no brief mentions. Two other agents
// in the same run reported the residue.
//
// "Leave the tree as you found it" — which the verifier brief has always said,
// and which verifiers do obey — cannot close this: the exposure window is DURING
// the probe, not after it. The only fix that removes the window is a tree of
// one's own, which is the pattern this pipeline already uses twice: the
// test-efficacy probe's `-probe` sibling (#6832) and the A/B's `-base` sibling.
// This is the third, and the last mutating step that lacked one.
//
// What it deliberately does NOT do: run anything. Like `base-tree`, it owns the
// fiddly half — a detached add at the right SHA, a leftover from a crashed run,
// a dependency farm so a unit harness can actually start — and hands back a
// path. WHAT to probe is the verifier's question, and no fixed scenario fits it.
//
// Two shapes of tree, chosen by the caller. The verifier's is a LINKED
// worktree: fast to reset, and its `.git` is a pointer into the user's own
// repository — hooks, config and refs are shared, which the report says
// plainly and the verifier brief treats as out of bounds. `--standalone` is
// for an agent whose INPUT is untrusted — the prose-execution audit executes
// instructions the PR author wrote — and it is a repository of its own: a
// fresh `git init` whose object store is the user's, reached through an
// alternates pointer, checked out at the reviewed head. Whatever a recipe
// step writes into that tree's config, hooks, refs or index lands there and
// dies with the tree — the STATE does. A command-valued key written there
// (`core.hooksPath`, `core.fsmonitor`, a `filter.*`, an `alias.*`) is live
// at the next git command run IN the tree, as the reviewer — `git config
// core.hooksPath .githooks`, a committed hook, then `git commit` ran the
// hook, measured — and that reach is the brief's to judge, step by step,
// not this command's to screen. And nothing that could execute the user's repo-local
// config is run in their repository to build it: no clone (a local `git
// clone` spawns `upload-pack` in the SOURCE repository), no `worktree add`,
// no checkout, no index refresh, no residue `status` — the standalone
// shape's git in the user's repository is the `rev-parse` reads both shapes
// make, the checkout's object reads through the alternates file, and, when a
// LINKED tree from an earlier call stands at the path, the unregistration
// the linked shape would make. So the repo-local config screen below, which guards the
// git this command runs in the user's repository for the LINKED shape (its
// checkouts and the residue measurement), has nothing to guard for a
// standalone tree, and the standalone path returns before it — reporting the
// shared tree as unmeasured, never as clean. That shape is the lesson of its
// own history: every attempt to make a tree that SHARED the user's `.git`
// safe for untrusted input grew a screen over the shared surface, and no
// such screen closed — the surface is git-defined and grows across versions,
// its inputs are same-user-writable, and it refused the config state the
// pipeline's own CI checkout writes. A tree that shares nothing but an
// object store needs none.
//
// What neither shape is: a sandbox against the agent itself. A same-user
// process — and the agent IS one — can aim git at any path (`git -C`, a
// `git push <path>`, `git config --global`), and nothing in this file can
// tell that apart from the user doing it. The contract here is where writes
// made INSIDE the tree land; the briefs, not this command, forbid the rest.
// For the same reason no check here races a same-user process: a symlink
// swapped in between two of this command's syscalls is that process, and a
// gate against it certifies nothing.
//
// 日本語
// `qwen review scratch-tree`: 1 つの検証役（verifier）が自由に書き換えられる PR ヘッドの専用コピーを作る。
// これにより、他の全員が「読んでいる」ツリーは PR が残したとおりの状態に保たれる。
//
// 手順4の検証役は、共有ツリーへ書き込む最後のレビュー手順だった
// （Agent 7 の有効性プローブは #6832 以降、使い捨ての兄弟ツリーを持っている）。
// 検証役はプローブを書いて実行し、指摘が示唆する 1 行修正を当ててプローブの結果が反転することを示し、元に戻す。
// これまではそれをすべて共有レビュー用ワークツリー（他の全エージェントの `working_dir` が指すツリー）で行っていた。
//
// これは競合状態（race）であり、運が悪いのではなくパイプラインの構造そのものが原因になっている。
// ラウンド k の検証役は、ラウンド k+1 の逆方向監査役と「同じ応答の中で」起動される
// （「検証は次のラウンドと並走する」）。そのため、監査役が読んでいるまさにその間にプローブがツリー上に存在する。
// 実際のレビュー（#9207）で計測した例: ラウンド5の監査役が、プローブの変異（mutant）と残骸の
// `__probe__.test.ts` を含む `compose-review.ts` を読み、どのコミットにも存在しないコードに対して
// Critical を出す寸前まで行った。どの指示書にも書かれていない `git show HEAD:` を即興で使って回復した。
// 同じ実行の別の 2 エージェントも残骸を報告していた。
//
// 検証役の指示書には常に「ツリーは見つけたときの状態に戻せ」と書かれており、検証役は実際に従っているが、
// それではこの問題は塞げない。露出する時間帯はプローブの「後」ではなく「最中」だからだ。
// その時間帯をなくす唯一の修正は自分専用のツリーを持つことで、これはこのパイプラインですでに 2 回使っている
// パターンでもある: テスト有効性プローブの `-probe` 兄弟ツリー（#6832）と、A/B 比較の `-base` 兄弟ツリー。
// これが 3 つ目で、専用ツリーを持っていなかった最後の書き換え手順である。
//
// 意図的に「しない」こと: 何かを実行すること。`base-tree` と同じく、このコマンドは面倒な半分
// （正しい SHA での detached な追加、クラッシュした実行の残骸の処理、ユニットテスト基盤が実際に起動できるようにする
// 依存関係ファーム）を受け持ち、パスを返すだけ。何をプローブするかは検証役の問題で、固定シナリオでは対応できない。
//
// ツリーの形は 2 種類あり、呼び出し元が選ぶ。検証役用は「リンクされたワークツリー（linked worktree）」:
// リセットが速く、その `.git` はユーザー自身のリポジトリを指すポインタ。フック・設定・参照（refs）は共有されるので、
// レポートはそれを明記し、検証役の指示書はそこを立ち入り禁止として扱う。`--standalone` は「入力が信頼できない」
// エージェント向け（プローズ実行監査は PR 作者が書いた手順を実行する）で、独立したリポジトリになる:
// 新規の `git init` で、オブジェクトストアは alternates ポインタ経由でユーザーのものを参照し、レビュー対象のヘッドで
// チェックアウトする。レシピの手順がそのツリーの config・hooks・refs・index に書いたものはそこに留まり、
// ツリーと一緒に消える（消えるのは「状態」）。ただしそこに書かれたコマンド値のキー
// （`core.hooksPath`、`core.fsmonitor`、`filter.*`、`alias.*`）は、そのツリー内で次に git を実行したときに
// レビュアー権限で有効になる（`git config core.hooksPath .githooks` → フックをコミット → `git commit` でフックが
// 実行されることを計測済み）。その到達範囲を 1 手順ずつ判断するのは指示書の役割で、このコマンドが検査するものではない。
// また、ユーザーのリポジトリ固有（repo-local）設定を実行し得るものは、構築のためにユーザーのリポジトリ内で一切実行しない:
// clone しない（ローカルの `git clone` はコピー元リポジトリで `upload-pack` を起動する）、`worktree add` しない、
// チェックアウトしない、index を更新しない、残骸確認の `status` もしない。standalone 形がユーザーのリポジトリで行う git は、
// 両方の形が行う `rev-parse` の読み取り、alternates ファイル経由のチェックアウト時のオブジェクト読み取り、
// そして以前の呼び出しで作られた「リンク形」のツリーが同じパスにある場合に、リンク形が行うのと同じ登録解除だけである。
// したがって、下にある repo-local 設定の検査（リンク形でユーザーのリポジトリ内で実行する git、つまりチェックアウトと
// 残骸計測を守るためのもの）は standalone では守る対象がなく、standalone の経路はその前に return する。
// その際、共有ツリーは「クリーン」ではなく「未計測」と報告する。この形は自身の歴史から得た教訓でもある:
// ユーザーの `.git` を「共有する」ツリーを信頼できない入力に対して安全にしようとする試みは、どれも共有面への検査を
// 増やすことになり、どれも塞がらなかった。共有面は git が定義するもので版ごとに広がり、その入力は同一ユーザーが
// 書き込め、しかもパイプライン自身の CI チェックアウトが書く設定状態まで拒否してしまった。
// オブジェクトストア以外を何も共有しないツリーなら、検査は不要である。
//
// どちらの形も「エージェント自身に対するサンドボックス」ではない。同一ユーザーのプロセス（エージェントもその 1 つ）は
// git を任意のパスに向けられる（`git -C`、`git push <path>`、`git config --global`）。このファイルの中では、それを
// ユーザー本人の操作と区別できない。ここでの契約は「ツリーの内側で行った書き込みがどこに着地するか」であり、
// それ以外を禁じるのはこのコマンドではなく指示書である。同じ理由で、ここでは同一ユーザープロセスとの競合を検査しない:
// このコマンドの 2 つのシステムコールの間に差し替えられたシンボリックリンクはそのプロセスによるもので、
// それに対する門番は何も保証しない。
//
// 【補足】このファイルの役割: `qwen review scratch-tree` サブコマンドの実装。
// /review スキルのエージェント（主に手順4の検証役と、PR 作者の手順を実行する監査役）が
// 共有レビュー用ワークツリーを汚さずにプローブ・変異・修正候補を試すための「使い捨ての作業ツリー」を用意する。
// - 登録元: packages/cli/src/commands/review.ts の `.command(scratchTreeCommand)`
// - 主要処理: runScratchTree()（リンク形の再利用/再作成、または standalone 形の再構築）
// - 補助: ./lib/worktree.ts（残骸計測 worktreeResidue、依存ファーム exposeDependencies、
//   ポインタ検査 untrustedGitfile、フィルタ検査 localFilterCommands）、./lib/paths.ts（ツリーのパス決定）
// 結果は ScratchTreeReport（JSON）として stdout（と任意で --out のファイル）に出力され、note がそのまま検証役に提示される。

import type { CommandModule } from 'yargs';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  assertWritableOutPath,
  inertPath,
  scratchLabel,
  scratchWorktreePath,
} from './lib/paths.js';
import { shellQuotePath } from './lib/shell-quote.js';
import {
  untrustedGitfile,
  RESIDUE_PATH_CAP,
  describeFilterScreen,
  discardWorktree,
  exposeDependencies,
  localFilterCommands,
  redirectedAncestor,
  sanitizedGitEnv,
  worktreeCreateFailureDetail,
  worktreeResidue,
  type DependencyFarm,
  type SweepResult,
} from './lib/worktree.js';

// 【補足】runScratchTree() が返すレポートの型。CLI ハンドラーが JSON として stdout に出し、
// 呼び出し側（エージェント）は available / path を見てスクラッチツリーを使うかどうか決める。
// `path?:` のような `?` 付きプロパティは「省略可能」（値が undefined になり得る）を表す。
export interface ScratchTreeReport {
  /** True when a tree stands at `path`, checked out at the commit under review. （`path` にツリーがあり、レビュー対象コミットでチェックアウトされていれば true。） */
  available: boolean;
  /** Absolute path to this agent's scratch worktree, when one was created. （作成された場合の、このエージェント専用スクラッチワークツリーの絶対パス。） */
  path?: string;
  /** The commit it holds — the review worktree's HEAD, i.e. the PR head. （保持しているコミット。レビュー用ワークツリーの HEAD、つまり PR ヘッド。） */
  headSha?: string;
  /**
   * True when an earlier call had already created it and this one restored it
   * to `headSha` instead of rebuilding it. Disclosed because it is the answer
   * to "where did my probe file go" — every call hands back a PRISTINE tree.
   *
   * 日本語
   * 以前の呼び出しですでに作成済みで、今回は作り直さずに `headSha` へ復元した場合に true。
   * 「書いたプローブファイルはどこへ行った？」への答えになるため開示する。どの呼び出しも「まっさら」なツリーを返す。
   */
  reused: boolean;
  /**
   * True when the tree is a standalone repository (`--standalone`) rather
   * than a linked worktree: its `.git` is its own, so config, hooks, refs
   * and index written inside it stay inside it. That is the whole claim,
   * and it is a claim about STATE: a command-valued key written into that
   * config executes at the next git command run in the tree, and the
   * brief's reach rule, not this command, judges the step that writes it —
   * the object store is the user's, reached through an alternates pointer,
   * and a git command aimed at another path or at the global config is
   * outside the tree and outside this contract (the dependency farm's links
   * point back at the review worktree too; the note discloses the
   * write-through). Disclosed so a reader of the report knows which of the
   * two contracts the note is stating.
   *
   * 日本語
   * ツリーがリンクされたワークツリーではなく独立リポジトリ（`--standalone`）なら true。
   * その `.git` は専用なので、内部で書いた config・hooks・refs・index は内部に留まる。主張はそれだけで、
   * しかも「状態」についての主張である: その config に書かれたコマンド値のキーは、ツリー内で次に git を実行したときに
   * 実行され、それを書く手順を判断するのはこのコマンドではなく指示書の到達範囲ルール。オブジェクトストアは
   * alternates ポインタ経由のユーザーのもので、別パスやグローバル設定に向けた git コマンドはツリーの外、
   * この契約の外にある（依存ファームのリンクもレビュー用ワークツリーを指しており、note がその書き込み貫通を開示する）。
   * レポートの読み手が、note がどちらの契約を述べているかを分かるよう開示する。
   */
  standalone: boolean;
  /**
   * The `node_modules` farm: how many packages were symlinked in from the
   * review worktree, how many could not be, and whether a farm was already
   * standing. `null` means only one thing: the review worktree has no
   * `node_modules` to link from. A linking FAILURE arrives as
   * `{linked: 0, failed: N}` instead, because `exposeDependencies` guards every
   * fs call it makes and counts what went wrong rather than throwing.
   *
   * 日本語
   * `node_modules` ファーム: レビュー用ワークツリーからシンボリックリンクしたパッケージ数、リンクできなかった数、
   * ファームがすでに存在していたか。`null` の意味は 1 つだけで、レビュー用ワークツリーにリンク元の `node_modules` がないこと。
   * リンクの「失敗」は `{linked: 0, failed: N}` として届く。`exposeDependencies` はすべての fs 呼び出しを保護し、
   * 例外を投げる代わりに失敗を数えるためである。
   */
  dependencies: DependencyFarm | null;
  /**
   * Paths the SHARED review worktree carries that its HEAD does not, at the
   * moment of this call. Normally empty. Non-empty means residue is in the tree
   * the other agents are reading right now — most likely this verifier's own,
   * from before it had a scratch tree to work in — and the note says to restore
   * it. This is the cleanliness check the fix is incomplete without: isolation
   * removes the source, and this catches the case where something wrote to the
   * shared tree anyway.
   *
   * 日本語
   * この呼び出し時点で、共有レビュー用ワークツリーにあって HEAD にないパス。通常は空。
   * 空でなければ、他のエージェントが今まさに読んでいるツリーに残骸がある（おそらくスクラッチツリーを持つ前の
   * この検証役自身のもの）ことを意味し、note が復元するよう指示する。これは修正を完成させるためのクリーン度検査:
   * 隔離は発生源を取り除き、それでも何かが共有ツリーに書いた場合をこれが捕まえる。
   */
  sharedTreeResidue: string[];
  /**
   * How many dirty paths the tree actually holds. Greater than
   * `sharedTreeResidue.length` means the list above was capped — a capped list
   * read as the complete one is a verifier restoring what it was shown and
   * leaving the rest in the tree the next round reads.
   *
   * 日本語
   * ツリーが実際に持つ変更済みパスの数。`sharedTreeResidue.length` より大きければ上のリストは上限で切られている。
   * 切られたリストを完全なものと読むと、検証役は見せられた分だけ復元し、残りを次ラウンドが読むツリーに残してしまう。
   */
  sharedTreeResidueTotal: number;
  /**
   * Set when the residue check could not run at all, or was not run: a
   * standalone tree never measures it, because the measurement is a `git
   * status` in the shared worktree and that shape runs no git there. An
   * empty `sharedTreeResidue` means "clean" only while this is absent — a
   * `git status` that died on a tree too dirty for its buffer answers with
   * the same empty list a pristine tree does.
   *
   * 日本語
   * 残骸検査がまったく実行できなかった、または実行しなかった場合に設定される。standalone ツリーは計測しない。
   * 計測は共有ワークツリーでの `git status` であり、その形はそこで git を実行しないため。
   * 空の `sharedTreeResidue` が「クリーン」を意味するのは、このフィールドが無いときだけ。
   * バッファに収まらないほど汚れたツリーで異常終了した `git status` も、まっさらなツリーと同じ空リストを返すからである。
   */
  sharedTreeUnmeasured?: string;
  /** What happened, in one line. Rendered to the verifier verbatim. （何が起きたかを 1 行で。検証役にそのまま表示される。） */
  note: string;
}

// 【補足】CLI フラグ（--worktree / --label / --fetched-sha / --standalone / --out）を yargs が
// パースした結果の型。テストからは runScratchTree() にこの形のオブジェクトを直接渡して呼ぶ。
export interface ScratchTreeArgs {
  worktree: string;
  label: string;
  /**
   * The commit the worktree must hold — fetch-pr's record from the plan,
   * welded into the verifier's command. The residue probe's identity anchor:
   * with it a healthy shared tree measures clean; without it the
   * measurement is refused rather than certified. Malformed, or disagreeing
   * with the worktree's own HEAD, the command refuses before creating or
   * resetting anything: a scratch tree may only stand at the reviewed head.
   *
   * 日本語
   * ワークツリーが保持すべきコミット。計画（plan）にある fetch-pr の記録で、検証役のコマンドに埋め込まれる。
   * 残骸プローブの同一性の錨（anchor）であり、これがあれば健全な共有ツリーはクリーンと計測され、なければ計測は
   * 保証されず拒否される。形式不正、またはワークツリー自身の HEAD と食い違う場合は、何かを作成・リセットする前に
   * コマンドが拒否する。スクラッチツリーはレビュー対象ヘッドにしか置けない。
   */
  fetchedSha?: string;
  /**
   * Stand the tree up as a STANDALONE repository — its own `.git`, with the
   * object store reached through an alternates pointer — instead of a linked
   * worktree, and rebuild it on every call rather than reset it. For an agent
   * that executes PR-authored instructions: a `git config`, hook or ref write
   * inside the tree stays inside it, and nothing that could execute the
   * user's repo-local config is run in their repository to build it.
   *
   * 日本語
   * リンクされたワークツリーではなく、独立リポジトリ（専用の `.git` を持ち、オブジェクトストアは alternates ポインタ経由）
   * としてツリーを立て、毎回リセットではなく作り直す。PR 作者が書いた手順を実行するエージェント向け:
   * ツリー内での `git config`・フック・ref の書き込みは内部に留まり、構築のためにユーザーの repo-local 設定を
   * 実行し得るものをユーザーのリポジトリで一切実行しない。
   */
  standalone?: boolean;
  out?: string;
}

/**
 * `git`, with the user's hooks and filesystem monitor out of the way.
 *
 * A scratch tree is a LINKED worktree, so its hooks resolve to the common dir —
 * the user's own `.git/hooks`. `git worktree add` and `checkout` both fire
 * `post-checkout` from there, which means this command would run whatever hooks
 * that repository has (and whatever a probe managed to write into it) as a side
 * effect of creating or resetting a tree. Pointing `core.hooksPath` at a path
 * that holds no hooks covers the HOOKS; it does not cover content FILTERS —
 * `filter.<name>.smudge|clean` commands are config-driven, and a checkout runs
 * whichever ones an attributes file selects. `runScratchTree` detects that
 * surface in the repository's own config and refuses rather than run it (see
 * `localFilterCommands` in worktree.ts — the residue measurement screens the
 * same surface before its `status`, whose index refresh runs the clean
 * side). What a probe does with its own shell is the probe's
 * business, and the report says plainly that the common dir is shared rather
 * than isolated. `core.fsmonitor` is the other command-valued key the same
 * checkouts execute — a value in the user's config fires on `worktree add`
 * and on the reset's `checkout --force` alike (measured live) — so it is
 * blanked here the way worktreeResidue blanks it on the residue measurement:
 * the user's monitor is their contract for their own git commands, and this
 * command's checkouts are not theirs.
 *
 * 日本語
 * ユーザーのフックとファイルシステムモニターを無効化した状態で実行する `git` の共通オプション。
 *
 * スクラッチツリーはリンクされたワークツリーなので、そのフックは共通ディレクトリ（common dir）、
 * つまりユーザー自身の `.git/hooks` に解決される。`git worktree add` と `checkout` はどちらもそこから
 * `post-checkout` を起動するため、何もしなければツリーの作成・リセットの副作用として、そのリポジトリにある
 * フック（およびプローブがそこへ書き込めたもの）を実行してしまう。`core.hooksPath` をフックの無いパスに向ければ
 * フックは防げるが、コンテンツフィルター（content filter）は防げない。`filter.<name>.smudge|clean` は設定駆動のコマンドで、
 * チェックアウトは attributes ファイルが選んだものを実行する。`runScratchTree` はリポジトリ自身の設定にこの面があるか
 * 検出し、実行せずに拒否する（worktree.ts の `localFilterCommands` を参照。残骸計測も `status` の前に同じ面を検査する。
 * `status` の index 更新が clean 側を実行するため）。プローブが自分のシェルで何をするかはプローブ側の問題で、
 * レポートは共通ディレクトリが隔離されず共有されていることを明記する。`core.fsmonitor` は同じチェックアウトが実行する
 * もう 1 つのコマンド値キーで、ユーザー設定の値は `worktree add` でもリセットの `checkout --force` でも起動する（実測）。
 * そのため worktreeResidue が残骸計測で空にするのと同様にここでも空にする: ユーザーのモニターはユーザー自身の
 * git コマンドのための契約であり、このコマンドのチェックアウトはユーザーのものではない。
 *
 * 【補足】`-c key=value` は git の 1 回限りの設定上書き。`/dev/null/no-hooks` は存在し得ないパスなので
 * フックが 1 つも見つからない状態になる。gitOut() がすべての git 呼び出しの先頭にこれを付ける。
 */
const NO_HOOKS = [
  '-c',
  'core.hooksPath=/dev/null/no-hooks',
  '-c',
  'core.fsmonitor=',
];

/**
 * Stand `tree` up as a standalone repository checked out at `headSha`, whose
 * object store is the review worktree's, reached through an alternates
 * pointer.
 *
 * Not a clone. `git clone <path>` spawns `upload-pack` in the SOURCE
 * repository — a git process running under the user's repo-local config —
 * and leaves a remote behind whose name the user's `clone.defaultRemoteName`
 * chooses. A fresh `git init` plus one line in `objects/info/alternates` is
 * what `clone --shared` produces (that file is exactly what `--shared`
 * writes), with no git run in the user's repository at all: the directory is
 * created here, the repository is initialised in it with `--template=`
 * (empty, so no hook arrives from git's template directory), the alternates
 * file names the object store, and the one checkout is the detached one at
 * the reviewed head — under NO_HOOKS like every other checkout here, reading
 * the new repository's own config, which holds none of the user's repo-local
 * keys. The object format follows the source's: an alternates pointer into a
 * store of another format is unusable. The user's GLOBAL config still
 * applies, the way it applies to every git command they run. A throw is the
 * caller's rebuild-failure path.
 *
 * What the alternates pointer does NOT share: anything outside git's object
 * store. A repository whose checkout needs git-lfs content fails here with
 * the reason in the report, because LFS objects are not in that store.
 *
 * 日本語
 * `tree` を、`headSha` でチェックアウトされた独立リポジトリとして立てる。オブジェクトストアはレビュー用ワークツリーのものを
 * alternates ポインタ経由で参照する。
 *
 * clone ではない。`git clone <path>` はコピー元リポジトリで `upload-pack`（ユーザーの repo-local 設定下で動く git プロセス）を
 * 起動し、ユーザーの `clone.defaultRemoteName` が名前を決めるリモートを残す。新規の `git init` と `objects/info/alternates` への
 * 1 行は `clone --shared` が作るものと同じ（そのファイルはまさに `--shared` が書くもの）で、ユーザーのリポジトリでは git を
 * 一切実行しない: ディレクトリはここで作り、`--template=`（空なので git のテンプレートディレクトリからフックが来ない）で初期化し、
 * alternates ファイルでオブジェクトストアを指定し、唯一のチェックアウトはレビュー対象ヘッドでの detached チェックアウト。
 * これも他と同様 NO_HOOKS 付きで、新リポジトリ自身の設定（ユーザーの repo-local キーは含まない）を読む。
 * オブジェクト形式はコピー元に合わせる: 形式の異なるストアへの alternates ポインタは使えないため。
 * ユーザーのグローバル設定は、ユーザーが実行するすべての git コマンドと同様に適用される。
 * 例外が投げられた場合は、呼び出し元の再構築失敗の経路になる。
 *
 * alternates ポインタが共有「しない」もの: git のオブジェクトストア外のすべて。チェックアウトに git-lfs の内容が必要な
 * リポジトリは、LFS オブジェクトがそのストアにないため、ここで失敗し理由がレポートに載る。
 */
function buildStandaloneTree(
  worktree: string,
  tree: string,
  headSha: string,
): void {
  const objects = realpathSync(
    gitOut(
      worktree,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ),
  );
  const format = gitOut(worktree, 'rev-parse', '--show-object-format');
  // Created here rather than by `git init <path>`: `mkdirSync` refuses a path
  // that already exists — a symlink included — instead of following it, so
  // the discard's rmSync is the only thing that can clear the leaf.
  // `git init <path>` に任せずここで作成する: `mkdirSync` は既存パス（シンボリックリンクを含む）を
  // たどらずに拒否するので、末端を消せるのは破棄処理の rmSync だけになる。
  mkdirSync(tree);
  // Named explicitly in BOTH directions: a bare `git init` follows
  // `init.defaultObjectFormat` / `GIT_DEFAULT_HASH`, so a sha1 source under
  // a sha256 default would get a store that cannot read the source's objects
  // through the alternates pointer. `--show-object-format` and
  // `--object-format` arrived together (git 2.29), so a source whose format
  // could be read is a git that accepts the flag.
  // 両方向で明示する: 素の `git init` は `init.defaultObjectFormat` / `GIT_DEFAULT_HASH` に従うため、
  // sha256 既定の環境で sha1 のコピー元を扱うと、alternates ポインタ経由でコピー元のオブジェクトを読めないストアになる。
  // `--show-object-format` と `--object-format` は同時に導入された（git 2.29）ので、形式を読めた git ならフラグも受け付ける。
  git(tree, 'init', '--quiet', '--template=', `--object-format=${format}`);
  writeFileSync(
    join(tree, '.git', 'objects', 'info', 'alternates'),
    `${objects}\n`,
  );
  git(tree, 'checkout', '--quiet', '--force', '--detach', headSha);
}

/**
 * Clear a standalone tree's path — leaving git's worktree registry alone,
 * because a standalone tree was never in it.
 *
 * `discardWorktree` is for LINKED trees: it unregisters before it removes, and
 * its fallback prunes registrations whose directory is gone. A standalone tree
 * has no registration to drop, and a leftover from a crashed run needs only
 * the `rmSync`. But the path is the one the linked shape would use for the
 * same label, so a `.git` FILE there — a gitfile, i.e. a linked worktree an
 * earlier non-standalone call created — goes through `discardWorktree` as it
 * should. Anything else, a symlink included (`rmSync` unlinks it rather than
 * following it), is plainly removed.
 *
 * 日本語
 * standalone ツリーのパスを片付ける。standalone ツリーは git のワークツリー登録簿に載っていないので、登録簿には触れない。
 *
 * `discardWorktree` はリンク形のツリー用で、削除前に登録を解除し、フォールバックとしてディレクトリが消えた登録を prune する。
 * standalone ツリーには解除する登録がなく、クラッシュした実行の残骸は `rmSync` だけで足りる。ただしパスは同じラベルの
 * リンク形が使うものと同じなので、そこに `.git` の「ファイル」（gitfile、つまり以前の非 standalone 呼び出しが作った
 * リンクされたワークツリー）があれば、本来どおり `discardWorktree` を通す。それ以外（シンボリックリンクを含む。
 * `rmSync` はリンクをたどらず unlink する）は単純に削除する。
 */
function discardStandaloneTree(worktree: string, tree: string): void {
  let linked = false;
  try {
    linked =
      lstatSync(tree).isDirectory() && lstatSync(join(tree, '.git')).isFile();
  } catch {
    // Absent, or no `.git` at all: nothing to unregister.
    // 存在しない、または `.git` がまったくない: 登録解除するものはない。
  }
  if (linked) {
    discardWorktree(worktree, tree);
    return;
  }
  rmSync(tree, { recursive: true, force: true });
}

function gitOut(cwd: string, ...args: string[]): string {
  // `ls-files -v` prints a line per tracked file and `clean` a line per removal;
  // both pass the default 1 MiB buffer on a large repo, and `spawnSync` answers
  // that by killing the child — which this function reads as a git failure and
  // the reset reads as "rebuild", permanently, for every call.
  // Sanitized env: an inherited GIT_DIR overrides repository discovery for
  // the ENTIRE identity gate at once — both sides of every comparison see the
  // same override, so no check can detect it — and the head sha itself comes
  // back from the wrong repository.
  // `ls-files -v` は追跡ファイルごとに 1 行、`clean` は削除ごとに 1 行出力する。大きなリポジトリではどちらも
  // 既定の 1 MiB バッファを超え、`spawnSync` は子プロセスを kill して応じる。この関数はそれを git の失敗と読み、
  // リセット処理は「再構築」と読むので、以後すべての呼び出しで永久に再構築になってしまう（だから 64 MiB に拡大）。
  // 環境変数はサニタイズする: 継承された GIT_DIR はリポジトリ探索を同一性検査全体で一斉に上書きする。
  // 比較の両辺が同じ上書きを見るのでどの検査でも検出できず、ヘッドの sha 自体が誤ったリポジトリから返ってくる。
  // 【補足】spawnSync はシェルを介さず引数配列で直接起動するため、引数のシェルインジェクションは起きない。
  const r = spawnSync('git', [...NO_HOOKS, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: sanitizedGitEnv(),
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr ?? ''}`);
  }
  return (r.stdout ?? '').trim();
}

// 【補足】出力を使わない git 呼び出し用の薄いラッパー。`...args` は Java の可変長引数（String...）に相当する。
function git(cwd: string, ...args: string[]): void {
  gitOut(cwd, ...args);
}

/**
 * Put an existing scratch tree back at `headSha`, or say why it could not be.
 *
 * Every call hands back the PR head, not "the PR head plus whatever the last
 * probe left" — a mutant surviving into the next finding's probe is a wrong
 * verdict with a deterministic source tag on it, which is the worst failure
 * this command could have. `checkout --force` reverts the tracked edits and
 * `clean -ffdx` removes the probe files — nested repositories a probe cloned
 * or `git init`-ed included — and the IGNORED state too: a probe's own
 * `node_modules` at any depth, its build caches, a `dist/` it rebuilt. The
 * dependency farm lives in that ignored state, so the caller re-links it
 * afterwards; sparing it to save the second would sell the guarantee.
 *
 * 日本語
 * 既存のスクラッチツリーを `headSha` に戻す。戻せなければ false を返す。
 *
 * どの呼び出しも「PR ヘッド＋前回のプローブの残り」ではなく PR ヘッドそのものを返す。変異が次の指摘のプローブに
 * 生き残れば、決定論的な出所タグ付きの誤った判定になり、このコマンドにとって最悪の失敗になる。
 * `checkout --force` は追跡ファイルの編集を戻し、`clean -ffdx` はプローブのファイル（プローブが clone や `git init` した
 * 入れ子リポジトリを含む）と、無視（ignored）状態まで削除する: 任意の深さにあるプローブ自身の `node_modules`、
 * ビルドキャッシュ、作り直した `dist/` など。依存ファームもその無視状態にあるので、呼び出し元が後で再リンクする。
 * 1 秒を節約するためにそれを残せば保証を売り渡すことになる。
 *
 * 【補足】戻り値 true = 再利用可能なツリーに復元できた、false = 呼び出し元（runScratchTree）が破棄して作り直すべき。
 * 前半は「このパスが本当にこのリポジトリの、このラベル用のリンクワークツリーか」を何段階も確かめる同一性ゲート、
 * 後半が実際の復元処理。ゲートのどれか 1 つでも外れれば、ユーザー本人のチェックアウトや兄弟ワークツリーを
 * 破壊しうるため、少しでも疑わしければ false（再構築）に倒す設計。
 */
function resetScratchTree(
  tree: string,
  headSha: string,
  worktree: string,
): boolean {
  // The gate that makes the rest of this function safe to run. A LINKED
  // worktree has a `.git` file pointing at the common dir; a bare directory
  // left by a crashed `worktree add` (or by a cleanup whose `rmSync` failed)
  // has nothing — and git, finding nothing, walks UP. The scratch path sits
  // inside the user's own checkout, so `checkout --force --detach <sha>` would
  // then run against THAT: the user's uncommitted tracked work discarded, their
  // HEAD detached onto the PR's commit, and `rev-parse HEAD` returning the very
  // sha that makes this function report success (measured on a real repo). The
  // caller's discard-and-rebuild path handles the bare directory correctly;
  // this one must never touch it.
  // 以降の処理を安全に実行するための門番。リンクされたワークツリーは共通ディレクトリを指す `.git` ファイルを持つが、
  // クラッシュした `worktree add`（あるいは `rmSync` が失敗した後始末）が残した素のディレクトリには何もない。
  // git は何も見つけられないと上の階層へたどる。スクラッチのパスはユーザー自身のチェックアウトの内側にあるので、
  // `checkout --force --detach <sha>` はそちらに対して実行されてしまう: ユーザーの未コミットの追跡済み作業は破棄され、
  // HEAD は PR のコミットに detach され、`rev-parse HEAD` はこの関数が成功と報告するまさにその sha を返す（実リポジトリで計測）。
  // 素のディレクトリは呼び出し元の破棄・再構築の経路が正しく扱うので、この関数は決して触れてはならない。
  if (!existsSync(join(tree, '.git'))) return false;
  // And the tree must BE the tree: a symlink at the scratch path, or a `.git`
  // naming another repository, would aim everything below at whatever it
  // resolves to. Discard-and-rebuild is the correct answer to all of it —
  // `discardWorktree`'s `rmSync` unlinks a symlink rather than following it.
  // さらにツリーは本当にそのツリーでなければならない: スクラッチのパスにあるシンボリックリンクや、別リポジトリを指す `.git` は、
  // 以下のすべてをその解決先に向けてしまう。そのすべてに対する正しい答えは破棄・再構築で、
  // `discardWorktree` の `rmSync` はシンボリックリンクをたどらずに unlink する。
  try {
    if (!lstatSync(tree).isDirectory()) return false;
    // A genuine linked worktree carries its `.git` as a FILE naming its admin
    // entry, and its gitdir is `<common>/worktrees/<name>`. A tree claiming
    // to be the MAIN checkout — gitdir === commondir, reached by a `.git`
    // symlinked or hand-edited to name the common dir — passed every other
    // check here (measured live: `--show-toplevel` names this directory, the
    // common dirs compare equal) while `checkout --force` detached the user's
    // MAIN HEAD onto the PR sha and rewrote the main index. The reset below
    // must never land there.
    // 本物のリンクされたワークツリーは、管理エントリ（admin entry）を指す `.git` を「ファイル」として持ち、
    // その gitdir は `<common>/worktrees/<name>` になる。メインのチェックアウトを名乗るツリー（gitdir === commondir。
    // `.git` を共通ディレクトリへのシンボリックリンクにするか手で書き換えて到達する）は、ここの他の検査をすべて通過した
    // （実測: `--show-toplevel` はこのディレクトリを指し、共通ディレクトリも一致した）。その一方で `checkout --force` が
    // ユーザーのメイン HEAD を PR の sha に detach し、メインの index を書き換えた。下のリセットは決してそこに着地してはならない。
    // 【補足】ここでは「git が認識するトップレベル」と「このディレクトリ自身」の実パス（realpath）が一致することを確認する。
    if (
      realpathSync(gitOut(tree, 'rev-parse', '--show-toplevel')) !==
      realpathSync(tree)
    ) {
      return false;
    }
    // And it must be a worktree of THIS repository. `--show-toplevel` prints
    // the directory the `.git` file sits in, whatever that file points at, so a
    // gitfile naming another repository — or a whole repo planted at the
    // predictable scratch path — passes the check above while every command
    // below runs against someone else's objects, refs, hooks and config.
    // さらに「このリポジトリの」ワークツリーでなければならない。`--show-toplevel` は `.git` ファイルが何を指していても
    // そのファイルがあるディレクトリを返すので、別リポジトリを指す gitfile や、予測可能なスクラッチパスに丸ごと置かれた
    // リポジトリは上の検査を通過し、以下のすべてのコマンドが他人のオブジェクト・refs・フック・設定に対して実行されてしまう。
    const commonOf = (dir: string) =>
      realpathSync(
        gitOut(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      );
    if (commonOf(tree) !== commonOf(worktree)) return false;
    // EVERY ancestor, not just the parent. The first cut lstat'd `dirname(tree)`
    // on the stated premise that `.qwen/tmp` is the one component above the leaf
    // anything here can replace — which is false one hop higher: a link at
    // `.qwen` redirects the whole path, and then every check in this gate agrees
    // with every other because they all resolve THROUGH it (measured: toplevel
    // self-equality, common-dir equality, gitdir ≠ commondir and even the
    // backpointer round-trip all pass, because the entry's own lexical path
    // resolves through the same link). The walk is bounded at the repository the
    // common dir belongs to — above that is the user's own layout, and `/var` is
    // a symlink on every macOS box.
    // 親だけでなく「すべての」祖先を調べる。最初の実装は `.qwen/tmp` が末端より上で唯一置き換え得る要素だという前提で
    // `dirname(tree)` だけを lstat していたが、それは 1 段上で誤り: `.qwen` にリンクがあればパス全体がリダイレクトされ、
    // このゲートのすべての検査がそのリンク「経由で」解決されるため互いに一致してしまう（実測: トップレベルの自己一致、
    // 共通ディレクトリの一致、gitdir ≠ commondir、逆ポインタの往復まですべて通過。エントリ自身の字句的パスが同じリンク経由で
    // 解決されるため）。走査は共通ディレクトリが属するリポジトリで止める。それより上はユーザー自身の配置で、
    // macOS ではどの環境でも `/var` がシンボリックリンクだから。
    if (
      redirectedAncestor(dirname(resolve(tree)), dirname(commonOf(worktree)))
    ) {
      return false;
    }
    const gitdir = realpathSync(
      gitOut(tree, 'rev-parse', '--path-format=absolute', '--git-dir'),
    );
    if (gitdir === commonOf(worktree)) return false;
    // The admin entry must point back at THIS tree. A planted gitfile naming
    // a SIBLING worktree's admin entry passes every check above — directory,
    // gitfile, toplevel resolving to itself, common dirs comparing equal,
    // gitdir distinct from the commondir — while the reset below detaches the
    // sibling's HEAD onto the PR sha and wipes its staged index. The entry's
    // `gitdir` file names the `.git` file inside the tree it belongs to; a
    // borrowed entry names the sibling's, and the mismatch sends this shape
    // down discard-and-rebuild.
    // 管理エントリは「この」ツリーを指し返していなければならない。兄弟ワークツリーの管理エントリを指す偽の gitfile は、
    // 上の検査（ディレクトリである、gitfile である、トップレベルが自身に解決される、共通ディレクトリが一致する、
    // gitdir が commondir と異なる）をすべて通過する一方、下のリセットが兄弟の HEAD を PR の sha に detach し、
    // ステージ済みの index を消してしまう。エントリの `gitdir` ファイルは、それが属するツリー内の `.git` ファイルを指す。
    // 借り物のエントリは兄弟のものを指すので、不一致によりこの形は破棄・再構築へ送られる。
    const backpointer = readFileSync(join(gitdir, 'gitdir'), 'utf8').trim();
    if (
      realpathSync(dirname(resolve(gitdir, backpointer))) !== realpathSync(tree)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    // Re-read the leaf immediately before the mutation. The gate above is a
    // handful of spawns long, and what it authorises is a `checkout --force`
    // and a `clean -ffdx`: a link swapped in during that window aims both at
    // whatever it names. The window cannot be closed from here — this narrows
    // it to one syscall, which is the same trade the hunk probe's pre-write
    // re-check makes.
    // 変更の直前に末端をもう一度読む。上のゲートは数回のプロセス起動分の長さがあり、それが許可するのは
    // `checkout --force` と `clean -ffdx` なので、その間に差し替えられたリンクは両方をリンク先に向けてしまう。
    // この時間窓はここからは閉じられないが、1 システムコール分まで狭める。hunk プローブの書き込み前再確認と同じ取引。
    if (lstatSync(tree).isSymbolicLink()) return false;
    git(tree, 'checkout', '--force', '--detach', headSha);
    // `-ff` because a single `-f` refuses to delete a nested git repository, so
    // a probe that cloned or `git init`-ed a fixture would survive a reset the
    // report calls pristine — and `-x` because IGNORED paths are where the rest
    // of a probe's state lives: its own `node_modules` at any depth, a
    // `.tsbuildinfo`, a `dist/` it built and then mutated. Sparing them to keep
    // the dependency farm cheap bought a second and sold the guarantee; the
    // farm is re-linked by the caller instead.
    // `-ff` にするのは、`-f` 1 つでは入れ子の git リポジトリの削除を拒否するため。フィクスチャを clone や `git init` した
    // プローブが、レポートでまっさらと呼ばれるリセットを生き延びてしまう。`-x` にするのは、プローブの残りの状態が
    // 無視（IGNORED）パスにあるため: 任意の深さの自前の `node_modules`、`.tsbuildinfo`、ビルドして変異させた `dist/`。
    // 依存ファームを安く保つためにそれらを残すと 1 秒を得て保証を失う。代わりに呼び出し元がファームを再リンクする。
    git(tree, 'clean', '-ffdx');
    // `checkout --force` silently skips a file carrying the skip-worktree bit,
    // and `clean` never touches tracked files — so a probe that set the bit
    // (directly, or via `git sparse-checkout`) and then edited the file leaves
    // a mutant that survives the reset with `git status` reading empty. The
    // sha check cannot see it. Refusing here sends the caller down the
    // discard-and-rebuild path, which is guaranteed clean.
    // `checkout --force` は skip-worktree ビットが立ったファイルを黙って飛ばし、`clean` は追跡ファイルに触れない。
    // そのため、ビットを立てて（直接、または `git sparse-checkout` 経由で）ファイルを編集したプローブは、
    // `git status` が空のままリセットを生き延びる変異を残す。sha の確認では見えない。ここで拒否すれば、
    // 確実にクリーンになる破棄・再構築の経路へ呼び出し元を送れる。
    // 【補足】`ls-files -v` の先頭文字が小文字（assume-unchanged）または `S`（skip-worktree）の行を探している。
    const hidden = gitOut(tree, 'ls-files', '-v')
      .split('\n')
      .some((line) => /^[a-zS]/.test(line));
    if (hidden) return false;
    // Nor does any of it reach INSIDE a submodule: `checkout --force` without
    // `--recurse-submodules` leaves its working tree alone, `clean` never
    // touches a tracked gitlink, and `rev-parse HEAD` is the superproject's. A
    // probe that initialized one (to build) and mutated a file in it would
    // hand the next probe that mutant under a pristine report — and reading
    // `submodule status` is not enough to notice, because `git submodule
    // deinit` restores the uninitialized-looking `-` line while leaving the
    // submodule's gitdir (its hooks, its config, its objects) standing under
    // the common dir, where the next `submodule update --init` resurrects it.
    // So the presence of ANY gitlink in the commit sends this tree down the
    // rebuild path: a fresh `worktree add` starts them uninitialized, and a
    // repo with submodules pays a rebuild per call rather than a wrong verdict.
    // サブモジュールの「内側」にも何も届かない: `--recurse-submodules` なしの `checkout --force` はその作業ツリーに触れず、
    // `clean` は追跡済みの gitlink に触れず、`rev-parse HEAD` はスーパープロジェクトのもの。ビルドのためにサブモジュールを
    // 初期化してその中のファイルを変異させたプローブは、まっさらだというレポート付きで次のプローブに変異を渡してしまう。
    // `submodule status` を読むだけでは気づけない。`git submodule deinit` は未初期化に見える `-` 行に戻すが、
    // サブモジュールの gitdir（フック、設定、オブジェクト）は共通ディレクトリ配下に残り、次の `submodule update --init` で復活する。
    // そこで、コミットに gitlink が 1 つでもあればこのツリーを再構築の経路に送る: 新しい `worktree add` は未初期化で始まり、
    // サブモジュールを持つリポジトリは誤った判定の代わりに毎回の再構築コストを払う。
    // 【補足】`ls-files -s` のモード 160000 が gitlink（サブモジュール）を表す。
    const hasSubmodules = gitOut(tree, 'ls-files', '-s')
      .split('\n')
      .some((line) => line.startsWith('160000'));
    if (hasSubmodules) return false;
    return gitOut(tree, 'rev-parse', 'HEAD') === headSha;
  } catch {
    // A tree too broken to reset is not a tree to probe in. The caller
    // discards and rebuilds it rather than handing back a half-known state.
    // リセットできないほど壊れたツリーはプローブに使うツリーではない。
    // 呼び出し元は、状態が半分しか分からないツリーを渡す代わりに破棄・再構築する。
    return false;
  }
}

// 【補足】このコマンドの本体。処理の流れ:
//   1. 入力検証: worktree の存在、--label（サニタイズ後に空でない）、worktree が本当に git ワークツリーか、
//      HEAD の読み取り、--fetched-sha の形式と HEAD との一致。失敗はすべて unavailable() で available: false を返す。
//   2. --standalone の場合: レビュー用ワークツリーのポインタを検査し、既存ツリーを破棄して独立リポジトリを再構築、
//      依存ファームを張って return（残骸は計測しない）。
//   3. リンク形の場合: repo-local のコンテンツフィルター設定があれば拒否 → 共有ツリーの残骸を計測 →
//      既存ツリーが信頼でき resetScratchTree() で復元できれば再利用（reused: true）→ だめなら破棄して `worktree add` で新規作成。
// 例外はほぼ投げず、失敗も ScratchTreeReport（note に理由）として返す。例外は CLI ハンドラーで終了コードに変換される。
// 呼び出し元: 下の scratchTreeCommand.handler、および scratch-tree.test.ts。
export function runScratchTree(args: ScratchTreeArgs): ScratchTreeReport {
  // Every refusal that fires before the residue is measured says so, rather
  // than answering with the empty list a MEASURED-clean tree produces: a
  // consumer reading `sharedTreeResidue: []` cannot otherwise tell "the tree is
  // clean" from "this call never looked".
  // 残骸を計測する前に発生する拒否はすべて、計測済みでクリーンなツリーと同じ空リストを返すのではなく、その旨を明記する。
  // そうしないと `sharedTreeResidue: []` を読む利用者は「ツリーはクリーン」と「この呼び出しは見ていない」を区別できない。
  // 【補足】unavailable はアロー関数で作ったローカルなヘルパー（クロージャ）。外側の args を参照できる。
  const unavailable = (note: string): ScratchTreeReport => ({
    available: false,
    reused: false,
    standalone: Boolean(args.standalone),
    dependencies: null,
    sharedTreeResidue: [],
    sharedTreeResidueTotal: 0,
    sharedTreeUnmeasured:
      'the command refused before it measured the shared worktree',
    note,
  });

  const worktree = resolve(args.worktree);
  if (!existsSync(worktree)) {
    return unavailable(`the review worktree ${worktree} does not exist`);
  }
  // The label is what keeps concurrent verifier shards out of each other's
  // trees, so a missing one is refused rather than defaulted: a default is a
  // shared tree by another name, and it would reintroduce the very race this
  // command exists to remove — one shard editing the file another is measuring.
  // The check is on the SANITIZED form, because that is what names the tree: a
  // label of `???` and a label of `!!!` are two different non-empty strings
  // that flatten to nothing, and a fallback would put both shards in one tree.
  // ラベルは並行して動く検証役のシャード（shard）同士を互いのツリーから引き離すものなので、欠落は既定値で補わず拒否する。
  // 既定値は名前を変えただけの共有ツリーであり、このコマンドが取り除くために存在する競合（あるシャードが、別のシャードが
  // 計測中のファイルを編集する）を再び持ち込む。検査は「サニタイズ後」の形で行う。ツリーに名前を付けるのはそちらだから:
  // `???` と `!!!` は異なる空でない文字列だが、どちらも平坦化すると空になり、フォールバックすれば両シャードが 1 つのツリーに入る。
  // 【補足】`args.label ?? ''` の `??` は null 合体演算子（null/undefined のときだけ右辺を使う）。
  const label = scratchLabel(args.label ?? '');
  if (!label) {
    return unavailable(
      '--label is required, and must keep at least one of `A-Za-z0-9._-` once ' +
        'flattened for a path: it is what gives each verifier shard its own ' +
        'tree, and shards of one round run concurrently. Pass the record key ' +
        'from your launch block.',
    );
  }

  // The directory alone is not identity enough for what follows: with the
  // `.git` file gone — a crash mid-`worktree add`, a cleanup whose `rmSync`
  // failed — every git call walks UP into the user's checkout: HEAD resolves
  // to the user's branch, the residue probe names the user's own dirty paths,
  // and the restore recipe is aimed at them. The reuse gate cannot catch it —
  // both sides of its common-dir comparison resolve to the user's repo, so
  // the equality holds over the WRONG repository. The same `--show-toplevel`
  // comparison the reset applies to the scratch tree, applied to the trusted
  // argument side.
  // ディレクトリがあるだけでは、この後の処理に必要な同一性として不十分。`.git` ファイルが消えている（`worktree add` 途中の
  // クラッシュ、`rmSync` が失敗した後始末）と、git 呼び出しはすべて上の階層のユーザーのチェックアウトへたどる:
  // HEAD はユーザーのブランチに解決され、残骸プローブはユーザー自身の変更パスを列挙し、復元手順はそれらに向けられる。
  // 再利用ゲートでは捕まえられない。共通ディレクトリ比較の両辺がユーザーのリポジトリに解決され、「誤った」リポジトリ上で
  // 等しくなるからだ。リセット処理がスクラッチツリーに適用するのと同じ `--show-toplevel` 比較を、信頼される引数側にも適用する。
  try {
    if (
      realpathSync(gitOut(worktree, 'rev-parse', '--show-toplevel')) !==
      realpathSync(worktree)
    ) {
      return unavailable(
        `the review worktree ${worktree} is not a git worktree — repository ` +
          'discovery walks up into the enclosing checkout; check its .git file',
      );
    }
  } catch (err) {
    return unavailable(
      `cannot read HEAD in ${worktree}: ${inertPath((err as Error).message)}`,
    );
  }

  let headSha: string;
  try {
    headSha = gitOut(worktree, 'rev-parse', 'HEAD');
  } catch (err) {
    return unavailable(
      `cannot read HEAD in ${worktree}: ${inertPath((err as Error).message)}`,
    );
  }

  // The record the caller welded in, validated BEFORE any reset or creation:
  // both paths check a commit out, and the tree a verifier probes must hold
  // the reviewed head. A record that is not a full object ID cannot anchor
  // the residue pin, and one the shared tree does not answer means the tree
  // is at some other commit — either way a scratch tree created now would
  // hold code other than the reviewed head, so none is created or reset.
  // Matched, the record and the tree spell the same commit, and the
  // checkout below proceeds at git's own canonical rendering of it — the
  // comparison folds case on both sides, exactly as the residue pin does.
  // 呼び出し元が埋め込んだ記録を、リセットや作成の「前」に検証する: どちらの経路もコミットをチェックアウトし、
  // 検証役がプローブするツリーはレビュー対象ヘッドを保持していなければならない。完全なオブジェクト ID でない記録は
  // 残骸の固定（pin）の錨にならず、共有ツリーが応じない記録はツリーが別のコミットにあることを意味する。
  // どちらの場合も今作るスクラッチツリーはレビュー対象ヘッド以外のコードを持つことになるので、作成もリセットもしない。
  // 一致すれば記録とツリーは同じコミットを表しており、下のチェックアウトは git 自身の正規表記で進む。
  // 比較は残骸の固定と同様、両辺の大文字小文字を区別しない。
  // 【補足】正規表現は SHA-1（40 桁）または SHA-256（64 桁）の 16 進数に一致する。
  if (args.fetchedSha !== undefined) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(args.fetchedSha)) {
      return unavailable(
        `--fetched-sha ${inertPath(args.fetchedSha)} is not a full Git ` +
          'object ID (40 or 64 hex), and no scratch tree is safe to create ' +
          'or reset against a record the residue pin cannot anchor',
      );
    }
    if (args.fetchedSha.toLowerCase() !== headSha.toLowerCase()) {
      return unavailable(
        `the review worktree is checked out at ${headSha.slice(0, 9)}, not the ` +
          `fetched PR head ${inertPath(args.fetchedSha)} — a scratch tree ` +
          'created now would hold code other than the reviewed head, so ' +
          'none is created or reset until the shared tree is back at its ' +
          'record',
      );
    }
  }

  // 【補足】スクラッチツリーのパスはワークツリーとラベルから決定的に決まる（lib/paths.ts の scratchWorktreePath）。
  // 同じラベルで再度呼べば同じパスになり、再利用・作り直しの対象になる。
  const tree = scratchWorktreePath(worktree, label);

  if (args.standalone) {
    // Returns BEFORE the screen and the residue measurement below: both exist
    // for git this command runs in the user's repository — the linked shape's
    // checkouts and the `status` that measures the shared worktree — and the
    // standalone shape runs none there (see the file comment). The residue is
    // therefore reported as unmeasured, never as clean: a `status` in the
    // shared worktree is exactly the execution this shape declines to make.
    // Rebuilt, never reset: a checkout costs a checkout, and "what you wrote
    // last time is gone" is a simpler contract than the reset's identity gate
    // for a tree whose `.git` nothing shares.
    // 下のフィルター検査と残骸計測より「前」に return する: どちらもこのコマンドがユーザーのリポジトリで実行する git
    // （リンク形のチェックアウトと、共有ワークツリーを計測する `status`）のためにあり、standalone 形はそこで何も実行しない
    // （ファイル冒頭のコメント参照）。したがって残骸はクリーンではなく未計測と報告する。共有ワークツリーでの `status` こそ、
    // この形が行わないと決めた実行だから。リセットせず常に作り直す: チェックアウトのコストは 1 回分で、
    // 「前回書いたものは消えている」は、`.git` を何も共有しないツリーにとってリセットの同一性ゲートより単純な契約である。
    const unmeasured =
      'not measured for a standalone tree: the measurement is a `git status` ' +
      'in the shared review worktree, and this shape runs no checkout or ' +
      'status there';
    // `headSha` was read through the review worktree's own gitfile — inside
    // the mount — and when the caller brought no `--fetched-sha` nothing
    // else pins it. No execution rides the pointer on this path (the
    // checkout runs in the fresh repository), but a planted HEAD would put
    // the plant's content in the tree the agent is told holds the commit
    // under review — the substitution the linked shape refuses at its
    // rebuild gate. Ask the same location question here, before the build.
    // `headSha` はレビュー用ワークツリー自身の gitfile（マウントの内側にある）経由で読んだもので、呼び出し元が
    // `--fetched-sha` を渡さなければ他に固定するものがない。この経路ではポインタに乗って実行されるものはない
    // （チェックアウトは新しいリポジトリで走る）が、仕込まれた HEAD は、レビュー対象コミットを持つとエージェントに伝える
    // ツリーに仕込まれた内容を置くことになる。これはリンク形が再構築ゲートで拒否する置き換えと同じ。
    // そこで構築前に、同じ「場所」の問いをここでも行う。
    const worktreeUntrusted = untrustedGitfile(worktree);
    if (worktreeUntrusted !== null) {
      return {
        available: false,
        reused: false,
        standalone: true,
        dependencies: null,
        sharedTreeResidue: [],
        sharedTreeResidueTotal: 0,
        sharedTreeUnmeasured: unmeasured,
        note:
          `refusing to build a standalone scratch tree: the review worktree's ` +
          `pointer ${worktreeUntrusted}, so the commit this tree would be ` +
          'checked out at is whatever it names — not necessarily the reviewed ' +
          'head. Settle the pointer and re-run.',
      };
    }
    try {
      discardStandaloneTree(worktree, tree);
      buildStandaloneTree(worktree, tree, headSha);
    } catch (e) {
      return {
        available: false,
        reused: false,
        standalone: true,
        dependencies: null,
        sharedTreeResidue: [],
        sharedTreeResidueTotal: 0,
        sharedTreeUnmeasured: unmeasured,
        note:
          `could not stand up a standalone scratch tree at ${shellQuotePath(tree)}: ` +
          `${inertPath((e as Error).message)}. Do NOT fall back to running in ` +
          'the review worktree — other agents are reading it. A step you ' +
          'cannot isolate is reported as not-executed, never simulated.',
      };
    }
    const dependencies = farmDependencies(tree, worktree, { rebuild: true });
    return {
      available: true,
      path: tree,
      headSha,
      reused: false,
      standalone: true,
      dependencies,
      sharedTreeResidue: [],
      sharedTreeResidueTotal: 0,
      sharedTreeUnmeasured: unmeasured,
      note:
        `your scratch tree is at ${shellQuotePath(tree)}, a STANDALONE repository checked out at ${headSha.slice(0, 9)}. ` +
        'Its `.git` is its own: config, hooks, refs and index written there ' +
        'stay there and die with the tree — the STATE does; a command-valued ' +
        'key written into that config (`core.hooksPath`, `core.fsmonitor`, ' +
        '`filter.*`, `alias.*`, `core.pager`, `credential.helper`) executes ' +
        'at your next git command in the tree, as you, so a git step there ' +
        "is judged by what it reaches (your brief's `git config --local " +
        "--list --includes` rule), never by its text. Its object store is the user's " +
        "repository's, read through an alternates pointer — so this isolates " +
        'what you write INSIDE the tree, and nothing more: git aimed at ' +
        'another path (`git -C`, `git push <path>`) or at your global config ' +
        'is outside it, and outside your brief. And this tree sits INSIDE ' +
        "the user's checkout: remove or replace its `.git` and every later " +
        'git command here answers for THEIR repository through upward ' +
        `discovery — run your git commands with GIT_CEILING_DIRECTORIES=${shellQuotePath(dirname(tree))} ` +
        'so that fails loudly instead, and treat a step that removes or ' +
        'replaces `.git` as leaving the tree. Every call rebuilds it from ' +
        'the commit under review: what you wrote last time is gone. Run the ' +
        'writing steps there; the review worktree stays read-only, and this ' +
        'shape did not measure whether it is clean. `cleanup` sweeps this at ' +
        'the end of the review.' +
        dependencyNote(dependencies),
    };
  }

  // BEFORE any checkout runs — the reuse path's reset and the rebuild path's
  // `worktree add` both execute configured content filters.
  // どのチェックアウトよりも「前」に行う。再利用経路のリセットも、再構築経路の `worktree add` も、
  // 設定されたコンテンツフィルターを実行するため。
  const filters = localFilterCommands(worktree);
  if (filters.length > 0) {
    return unavailable(
      "the repository's local config defines content filter(s), or includes " +
        `config this screen could not read to the bottom: ${describeFilterScreen(
          filters.map(inertPath),
        )} — ` +
        'the checkouts this command runs would EXECUTE them (hooks are disabled, ' +
        'filters are config-driven), and two plain writes into the common dir are ' +
        'enough to plant both the filter and the attributes that select it — or ' +
        'one `include.path` line that delivers a filter from a file the PR ' +
        'commits. Remove the filter config, the attributes file that uses it, or ' +
        'the include, if it is not yours; until then no scratch tree is safe to ' +
        'create or reset.',
    );
  }

  // Read BEFORE the tree is created, so it describes the shared tree as this
  // call found it and can never be confused with anything this call did. The
  // fetched sha, when the caller brought it, is the probe's identity anchor:
  // with it a healthy tree measures clean, and a forged pair is refused at
  // the pin (see worktreeResidue).
  // ツリーを作る「前」に読む。そうすれば、この呼び出しが見つけたときの共有ツリーを記述し、この呼び出しの行為と
  // 混同されることがない。呼び出し元が持ってきた fetched sha はプローブの同一性の錨で、これがあれば健全なツリーは
  // クリーンと計測され、偽装された組は固定（pin）の段階で拒否される（worktreeResidue 参照）。
  // 【補足】residueNote は三項演算子の入れ子で、未計測 → 注意文、残骸あり → 警告と復元手順、クリーン → 空文字 を選ぶ。
  const residue = worktreeResidue(worktree, RESIDUE_PATH_CAP, args.fetchedSha);
  const sharedTreeResidue = residue.paths;
  const residueNote = residue.unmeasured
    ? ` NOTE: whether the shared review worktree is clean could not be measured ` +
      `(reason: ${inertPath(residue.unmeasured)}). An unmeasured tree is not a clean one — if a later read ` +
      'of it surprises you, check the path against `git show HEAD:<path>` before believing it.'
    : sharedTreeResidue.length > 0
      ? ` WARNING: the shared review worktree is NOT clean — ${sharedTreeResidue
          .map((path) => shellQuotePath(inertPath(path)))
          .join(', ')} ` +
        `${sharedTreeResidue.length === 1 ? 'is' : 'are'} not in ${headSha.slice(0, 9)}` +
        (residue.total > sharedTreeResidue.length
          ? `, and ${residue.total - sharedTreeResidue.length} more paths not listed here ` +
            '(run `git status --porcelain --untracked-files=all` in that worktree for the ' +
            'full set — without that flag it collapses a whole probe directory to one entry)'
          : '') +
        '. The names are flattened for display (a filename can carry control or ' +
        'invisible characters); `git status --porcelain --untracked-files=all` in that ' +
        'worktree has the exact bytes if one does not match. Other agents are reading ' +
        "that tree right now and will take those lines for the PR's own code. Restore it before you do anything else, by shape: " +
        '`git checkout HEAD -- <path>` for a tracked file (plain `git checkout --` restores ' +
        'from the INDEX, so it leaves STAGED residue in place); `rm -rf <path>` for anything ' +
        'untracked, including a directory entry (git reports an untracked directory that ' +
        'holds its own `.git` as one `dir/` entry it will not recurse into); and for a path ' +
        'STAGED as new (`A` in `git status`), `git checkout HEAD --` cannot match it at ' +
        'all — `git rm --cached <path>` first, then delete it. A staged RENAME is listed ' +
        'under both of its names and they take opposite commands: the new name is the ' +
        'staged-new case above, while the original is tracked in HEAD and comes back with ' +
        '`git checkout HEAD -- <original>` (`git rm --cached` on it would stage a deletion ' +
        'instead of clearing one).'
      : '';

  // The REUSE path reaches a `checkout --force` of its own, through the SCRATCH
  // tree's gitfile — inside the mount just like the review worktree's — so
  // gating only the rebuild below left the cheaper route open.
  //
  // Not a refusal, though: an unusable leftover is exactly what the rebuild
  // exists for, and refusing here turned "rebuild over it" into "fail the
  // command". A pointer that cannot be trusted simply is not reusable — the
  // rebuild below discards the tree (removing the plant with it) and creates a
  // fresh one through the review worktree's pointer, which the gate after this
  // one checks.
  // 再利用（REUSE）経路は、スクラッチツリーの gitfile（レビュー用ワークツリーのものと同様マウントの内側にある）経由で
  // 独自の `checkout --force` に到達する。そのため下の再構築だけを門番で守ると、より安い経路が開いたままになっていた。
  //
  // ただし拒否はしない: 使えない残骸こそ再構築が存在する理由であり、ここで拒否すると「上書きして作り直す」が
  // 「コマンド失敗」に変わってしまった。信頼できないポインタは単に再利用不可とする。下の再構築がツリーを破棄し
  // （仕込まれたものも一緒に消える）、レビュー用ワークツリーのポインタ経由で新しく作る。そのポインタは次のゲートが確認する。
  if (
    existsSync(tree) &&
    untrustedGitfile(tree) === null &&
    // ...and of the REVIEW worktree's pointer, which is what `headSha` and
    // every comparison inside the reset resolve through. Rewritten to the
    // repository's own common dir, the route answered `available: true` with
    // the MAIN head and reset this tree to the user's own commit. Suspicion
    // falls through to the rebuild, whose gate refuses — not a refusal here:
    // an unusable leftover is what the rebuild exists for.
    // …さらにレビュー用ワークツリーのポインタも確認する。`headSha` とリセット内のすべての比較はこれを経由して解決される。
    // リポジトリ自身の共通ディレクトリに書き換えられると、この経路はメインのヘッドで `available: true` と答え、
    // このツリーをユーザー自身のコミットにリセットしていた。疑わしければ再構築に落とし、そちらのゲートが拒否する。
    // ここで拒否しないのは、使えない残骸こそ再構築の存在理由だから。
    untrustedGitfile(worktree) === null &&
    resetScratchTree(tree, headSha, worktree)
  ) {
    // The reset clears the ignored state too, so the farm went with it: this
    // re-links it. `rebuild` rather than trusting a marker, because
    // `node_modules` is where a probe is told it may install, and anything a
    // previous probe left there would otherwise resolve as a dependency for
    // every later probe in this shard — a wrong verdict carrying a
    // deterministic source tag. Re-linking costs a second; trusting costs a
    // verdict.
    // `rebuild` rather than deleting the root farm here: this tree also carries
    // a farm per workspace member, and those are ignored paths too — wiping
    // only the root left `<tree>/packages/<member>/node_modules` standing and
    // certified, which is the same hole one level down (Node resolves a
    // member's imports from the member's own `node_modules` first).
    // リセットは無視状態も消すので、ファームも一緒に消えた。ここで再リンクする。マーカーを信用せず `rebuild` にするのは、
    // `node_modules` はプローブがインストールしてよいと言われている場所であり、前回のプローブが残したものが、
    // このシャードの以後のすべてのプローブで依存関係として解決されてしまうため（決定論的な出所タグ付きの誤判定）。
    // 再リンクのコストは 1 秒、信用のコストは判定 1 つ。
    // ここでルートのファームを削除するのではなく `rebuild` にするのは、このツリーがワークスペースのメンバーごとにも
    // ファームを持ち、それらも無視パスだから。ルートだけ消すと `<tree>/packages/<member>/node_modules` が残ったまま
    // 保証されてしまい、1 段下で同じ穴になる（Node はメンバーの import をまずメンバー自身の `node_modules` から解決する）。
    const dependencies = farmDependencies(tree, worktree, { rebuild: true });
    return {
      available: true,
      path: tree,
      headSha,
      reused: true,
      standalone: false,
      dependencies,
      sharedTreeResidue,
      sharedTreeResidueTotal: residue.total,
      sharedTreeUnmeasured: residue.unmeasured,
      note:
        `your scratch tree is at ${shellQuotePath(tree)}, restored to ${headSha.slice(0, 9)} ` +
        '(reusing the one an earlier call created — everything that is not in the ' +
        'commit is gone: tracked files restored, untracked and IGNORED files ' +
        'deleted, build caches included, and the dependency farm re-linked from ' +
        'the review worktree).' +
        dependencyNote(dependencies) +
        residueNote,
    };
  }

  let sweep: SweepResult | undefined;
  try {
    // Clears both a leftover from a crashed run and a tree the reset above
    // could not rescue; either would fail `add` with `already exists`.
    // クラッシュした実行の残骸と、上のリセットで救えなかったツリーの両方を片付ける。
    // どちらも残っていると `add` が `already exists` で失敗する。
    sweep = discardWorktree(worktree, tree);
    // The same question the probe phase asks before its own `worktree add`:
    // this resolves the repository through the REVIEW worktree's gitfile,
    // which lives inside the directory the sandbox mounts read-write and
    // which the build/test phase already gave the reviewed code a chance to
    // rewrite. `worktree add` checks files out, so it runs whatever that
    // pointer leads to, on the host. See `untrustedGitfile`.
    // プローブ段階が自身の `worktree add` の前に行うのと同じ問い: ここではリポジトリをレビュー用ワークツリーの gitfile
    // 経由で解決するが、そのファイルはサンドボックスが読み書き可能でマウントするディレクトリ内にあり、ビルド/テスト段階で
    // レビュー対象コードに書き換える機会をすでに与えている。`worktree add` はファイルをチェックアウトするので、
    // そのポインタの指す先をホスト上で実行してしまう。`untrustedGitfile` を参照。
    const untrusted = untrustedGitfile(worktree);
    if (untrusted !== null) {
      throw new Error(`refusing to create a scratch tree: ${untrusted}`);
    }
    git(worktree, 'worktree', 'add', '--detach', tree, headSha);
  } catch (e) {
    // Not `unavailable()`: the residue was already measured, and a report whose
    // note names contaminated paths while its `sharedTreeResidue` field says
    // `[]` would tell a reader and a script two different things.
    // `unavailable()` は使わない: 残骸はすでに計測済みで、note が汚染パスを挙げているのに `sharedTreeResidue` が `[]` の
    // レポートは、人間の読み手とスクリプトに異なることを伝えてしまう。
    return {
      available: false,
      reused: false,
      standalone: false,
      dependencies: null,
      sharedTreeResidue,
      sharedTreeResidueTotal: residue.total,
      sharedTreeUnmeasured: residue.unmeasured,
      note:
        `${inertPath(worktreeCreateFailureDetail('scratch', e, String(sweep?.stderr ?? '')))}. ` +
        'Do NOT fall back to probing in the review worktree — other agents are ' +
        'reading it. A probe you cannot isolate is inconclusive, and the ' +
        'finding keeps the reading-based verdict and its low-confidence floor.' +
        residueNote,
    };
  }

  // `rebuild` on the FRESH path too: `node_modules` is gitignored by convention,
  // not by rule, so a pull request can commit one — marker and all — and
  // `git worktree add` checks it out. Nothing a PR ships is the farm.
  // 新規作成の経路でも `rebuild` にする: `node_modules` が gitignore されるのは慣習であって規則ではないので、
  // PR が（マーカーごと）コミットでき、`git worktree add` はそれをチェックアウトする。PR が持ち込むものはファームではない。
  const dependencies = farmDependencies(tree, worktree, { rebuild: true });
  return {
    available: true,
    path: tree,
    headSha,
    reused: false,
    standalone: false,
    dependencies,
    sharedTreeResidue,
    sharedTreeResidueTotal: residue.total,
    sharedTreeUnmeasured: residue.unmeasured,
    note:
      `your scratch tree is at ${shellQuotePath(tree)}, checked out at ${headSha.slice(0, 9)}. ` +
      'Write your probe there, mutate there, apply the candidate fix there; the ' +
      'review worktree stays read-only. `cleanup` sweeps this at the end of the ' +
      'review. It is a LINKED worktree, so its working tree is yours alone but ' +
      "the repository state behind it — hooks, config, refs — is the user's own " +
      'repository: this command runs its own git with hooks disabled, and you ' +
      'should treat anything under `git rev-parse --git-common-dir` as shared, ' +
      'not scratch.' +
      dependencyNote(dependencies) +
      residueNote,
  };
}

/**
 * Link the review worktree's `node_modules` into the scratch tree, so a unit
 * harness starts without a per-tree install.
 *
 * The same farm the test-efficacy probe builds, and shared with it for the same
 * reason: an install per probe would cost minutes the verifier does not have,
 * and a scratch tree a probe cannot run in is a scratch tree nobody uses. The
 * review worktree is the source because that is the tree Agent 7 installed and
 * built — workspace packages resolve through it to code the PR head produced.
 * (Those links point OUT of the scratch tree, which is why a cross-package
 * mutation is one this isolation cannot show flipping. Reads are unaffected,
 * and a write through one of those links lands in the review worktree, which
 * is why the verifier's block says to replace a link with a copy before
 * modifying a dependency.)
 *
 * 日本語
 * レビュー用ワークツリーの `node_modules` をスクラッチツリーにリンクし、ツリーごとのインストールなしでユニットテスト基盤が起動できるようにする。
 *
 * テスト有効性プローブが作るのと同じファームで、同じ理由で共有する: プローブごとのインストールは検証役に無い数分を要し、
 * プローブを実行できないスクラッチツリーは誰も使わない。リンク元がレビュー用ワークツリーなのは、Agent 7 がインストールと
 * ビルドを行ったツリーだから。ワークスペースパッケージはそれを経由して PR ヘッドが生成したコードに解決される。
 * （それらのリンクはスクラッチツリーの「外」を指すので、パッケージをまたぐ変異はこの隔離では反転を示せない。読み取りには
 * 影響しないが、リンク経由の書き込みはレビュー用ワークツリーに着地する。だから検証役のブロックは、依存関係を変更する前に
 * リンクをコピーに置き換えるよう指示している。）
 *
 * 【補足】戻り値 null はリンク元の `node_modules` が存在しないことだけを意味する（ScratchTreeReport.dependencies の説明と対応）。
 */
function farmDependencies(
  tree: string,
  worktree: string,
  opts: { rebuild?: boolean } = {},
): DependencyFarm | null {
  if (!existsSync(resolve(worktree, 'node_modules'))) return null;
  // No try/catch: `exposeDependencies` guards every fs call it makes and counts
  // what failed, so a link failure arrives as `{linked: 0, failed: N}` — which
  // is the honest note — rather than as a throw this would have to translate.
  // A catch here would be unreachable code pretending to be a safety net.
  // try/catch はしない: `exposeDependencies` はすべての fs 呼び出しを保護して失敗を数えるので、リンク失敗は
  // `{linked: 0, failed: N}`（正直な note になる）として届き、ここで変換すべき例外にはならない。
  // ここに catch を書けば、安全網のふりをした到達不能コードになる。
  return exposeDependencies(tree, worktree, opts);
}

// 【補足】依存ファームの結果を、検証役向けの note に追記する英文に変換する。
// null（リンク元なし）/ 0 件（リンク可能なものなし）/ 通常（件数と失敗数、リンク経由書き込みの警告）の 3 通り。
function dependencyNote(farm: DependencyFarm | null): string {
  if (farm === null) {
    return (
      ' The review worktree has no `node_modules`, so nothing was linked in and ' +
      'a JS unit harness will not start here — install in the SCRATCH tree if you ' +
      'need one, never in the review worktree.'
    );
  }
  if (farm.linked === 0 && farm.failed === 0) {
    // `alreadyPresent` cannot be true here — this command always rebuilds, so a
    // standing farm is never reused — which leaves exactly one reading: the
    // source had nothing linkable (the shape a killed `npm install` leaves, a
    // `node_modules` holding only a lockfile).
    // ここで `alreadyPresent` が true になることはない（このコマンドは常に作り直すので、既存のファームは再利用されない）。
    // 残る解釈は 1 つだけ: リンク元にリンク可能なものがなかった（kill された `npm install` が残す、ロックファイルしかない
    // `node_modules` の形）。
    return (
      " The review worktree's `node_modules` held nothing linkable, so a JS " +
      'unit harness will not start here — install in the SCRATCH tree if you ' +
      'need one, never in the review worktree.'
    );
  }
  return (
    ` ${farm.linked} dependencies linked in` +
    (farm.failed > 0
      ? `, ${farm.failed} could not be${farm.linked === 0 ? ' — so a JS unit harness may not start here' : ''}: a harness that cannot resolve a package is an environment gap, not a finding, and never a reason to probe in the review worktree instead.`
      : '.') +
    // The note's "the review worktree stays read-only" has exactly one
    // exception — the links themselves — and the `standalone` field's doc
    // says this note discloses it.
    // note の「レビュー用ワークツリーは読み取り専用のまま」には例外がちょうど 1 つあり、それがリンク自体。
    // `standalone` フィールドの説明は、この note がそれを開示すると述べている。
    (farm.linked > 0
      ? ' The links point back at the review worktree — a write THROUGH one of ' +
        'them (a rebuild, an install script, a patch) lands in the tree every ' +
        'other agent is reading; replace the link with a copy before modifying ' +
        'a dependency.'
      : '')
  );
}

// 【補足】yargs の CommandModule 定義。builder でフラグを宣言し、handler で runScratchTree を実行して
// レポート JSON を stdout（と --out 指定時はファイル）へ、note を stderr へ出す。
export const scratchTreeCommand: CommandModule = {
  command: 'scratch-tree',
  describe:
    "Create this agent's own throwaway worktree at the commit under review, so " +
    'probes, mutants and candidate fixes never touch the shared review worktree ' +
    'other agents are reading',
  builder: (yargs) =>
    yargs
      .option('worktree', {
        type: 'string',
        demandOption: true,
        describe:
          'The PR worktree — the scratch tree is created beside it, at its HEAD',
      })
      .option('label', {
        type: 'string',
        demandOption: true,
        describe:
          'What makes this tree yours: pass the record key from your launch ' +
          'block. Two agents sharing a label share a tree, which is the race ' +
          'this command exists to remove.',
      })
      .option('fetched-sha', {
        type: 'string',
        describe:
          'The commit the worktree must hold, as fetch-pr recorded it in the ' +
          'plan: the shared-tree residue check pins the tree to it, so a ' +
          'healthy tree measures clean and a forged identity is refused. ' +
          'Without it an empty measurement is reported as unmeasured, never ' +
          'clean; malformed or disagreeing with the worktree HEAD, the ' +
          'command refuses before creating or resetting anything.',
      })
      .option('standalone', {
        type: 'boolean',
        default: false,
        describe:
          'Stand the tree up as a standalone repository (its own .git, with ' +
          'the object store reached through an alternates pointer) instead ' +
          'of a linked worktree, so a git config, hook or ref write inside ' +
          'it stays inside it (the state does — a command-valued key written ' +
          'there still executes at the next git command run in the tree); ' +
          'rebuilt on every call, with no checkout or ' +
          "index refresh run in the user's repository to build it. For an " +
          'agent that executes PR-authored instructions.',
      })
      .option('out', {
        type: 'string',
        describe: 'Write the JSON report here',
      }),
  handler: (argv) => {
    const args = argv as unknown as ScratchTreeArgs;
    try {
      // BEFORE the worktree is created, like every sibling command: an empty or
      // directory `--out` otherwise survives to `writeFileSync`, dies EISDIR
      // after a tree and a 1 700-link farm already exist, and exit-codes as a
      // runtime failure instead of the repairable-invocation class.
      // 他の兄弟コマンドと同様、ワークツリーを作る「前」に確認する。空やディレクトリの `--out` はそのままだと
      // `writeFileSync` まで生き残り、ツリーと 1,700 個のリンクのファームができた後に EISDIR で失敗し、
      // 修正可能な呼び出しミスではなく実行時失敗の終了コードになってしまう。
      if (args.out !== undefined) assertWritableOutPath(args.out);
      const report = runScratchTree(args);
      // stdout FIRST: the report is the answer, and a caller scripting on it
      // should not lose a usable tree's path to a failed side-file write.
      // stdout を「先に」出す: レポートが答えであり、それをスクリプトで使う呼び出し元が、補助ファイルの書き込み失敗のせいで
      // 使えるツリーのパスを失うべきではない。
      writeStdoutLine(JSON.stringify(report, null, 2));
      if (args.out) {
        mkdirSync(dirname(resolve(args.out)), { recursive: true });
        writeFileSync(resolve(args.out), JSON.stringify(report, null, 2));
      }
      writeStderrLine(`scratch-tree: ${report.note}`);
    } catch (err) {
      writeStderrLine(`scratch-tree: ${(err as Error).message}`);
      // 2 is the caller's "repair the invocation" signal; 1 is a runtime
      // failure it can only retry.
      // 2 は呼び出し元にとって「呼び出しを直せ」の合図、1 は再試行するしかない実行時失敗。
      // 【補足】lib/paths.ts の assertWritableOutPath は不正な --out に TypeError を投げる。process.exitCode は即終了せず終了時のコードだけ設定する。
      process.exitCode = err instanceof TypeError ? 2 : 1;
    }
  },
};
