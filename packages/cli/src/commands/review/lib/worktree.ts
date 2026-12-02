/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Disposable sibling worktrees, and the steps their users need.
//
// `test-efficacy` runs its mutants in one; `base-tree` builds the merge-base in
// another; `scratch-tree` hands a third to each Step 4 verifier. All three add a
// tree beside the review worktree, all must survive a leftover from a crashed
// run, and all need the sweep's stderr to explain a subsequent `add` failure —
// so the step lives here rather than three times.
//
// The residue probe below is the same subject seen from the other side: the
// reason those trees exist is that the SHARED review worktree must stay exactly
// as the PR left it while other agents read it.
//
// 日本語
// 使い捨ての兄弟ワークツリー（sibling worktree）と、それを使う側が必要とする手順。
//
// `test-efficacy` はミュータント（mutant）を 1 つのツリーで実行し、`base-tree` は
// merge-base を別のツリーでビルドし、`scratch-tree` は Step 4 の各検証エージェント
// （verifier）に 3 つ目のツリーを渡す。3 者ともレビュー用ワークツリーの横にツリーを
// 追加し、クラッシュした前回実行の残骸があっても生き延びなければならず、後続の `add`
// 失敗を説明するためにスイープ（掃除処理）の stderr を必要とする——だからこの手順は
// 3 か所に重複させず、ここに置く。
//
// 下の残留物プローブ（residue probe）は同じ問題を反対側から見たもの: これらのツリーが
// 存在する理由は、共有（SHARED）のレビュー用ワークツリーを、他のエージェントが読んで
// いる間、PR が残したままの状態に正確に保たねばならないからである。
//
// 【補足】このファイルの役割: `/review` コマンドのパイプラインが作る使い捨て git
// ワークツリーの安全な作成・破棄・検査を担うライブラリ。主な機能は
//   1. git 環境変数の無害化（sanitizedGitEnv）— 呼び出し元シェルの GIT_DIR 等を除去
//   2. サンドボックスのマウントルート判定（mountRootFor / mountNullKind）
//   3. `.git` ポインタ（gitfile）の信頼性判定（untrustedGitfile / untrustedRepositoryFrom）
//   4. repo ローカル config に仕込まれた content filter の検出（filterCommandsIn ほか）
//   5. ワークツリーの破棄（discardWorktree）と残留物検査（worktreeResidue）
//   6. node_modules を symlink で借りる依存関係ファーム（exposeDependencies）
// 主な呼び出し元: ../scratch-tree.ts, ../base-tree.ts, ../test-efficacy 系, ../cleanup.ts,
// ../agent-prompt.ts（worktreeResidue）, ./sandboxed-exec.ts（mountRootFor）, ./git.ts。
// 全体を貫く設計思想は「レビュー対象の（悪意があり得る）PR コードが書き換え可能な場所を
// 経由して、ホスト側の git コマンドが任意コマンドを実行しないこと」であり、判断不能な
// 場合は原則フェイルクローズ（fail closed: 拒否側に倒す）する。

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isSubpath } from '@qwen-code/qwen-code-core';
import { REVIEW_TMP_DIR } from './paths.js';
import { readWorkspacePackages } from './workspaces.js';

// 【補足】`ReturnType<typeof spawnSync>` は「spawnSync の戻り値の型」を型レベルで取り出す
// TypeScript のユーティリティ型。Java には直接の対応がなく、関数シグネチャから型を導出できる。
export type SweepResult = ReturnType<typeof spawnSync>;

/**
 * The git environment variables that redirect repository discovery, which
 * this pipeline must never inherit.
 *
 * An exported GIT_DIR overrides discovery for EVERY identity check at once —
 * both sides of every comparison see the same override, so no check can
 * detect it, and even the head sha is read from the wrong repository. These
 * variables mean a human deliberately redirected their own shell; this
 * command's trees are chosen by the paths its callers pass, and a measurement
 * or reset that lands where the environment points instead is aimed at
 * someone else's work.
 *
 * 日本語
 * リポジトリ探索（repository discovery）の向き先を変えてしまう git 環境変数。この
 * パイプラインは決してこれらを継承してはならない。
 *
 * GIT_DIR がエクスポートされていると、すべての同一性チェックの探索が一斉に上書きされる
 * ——比較の両辺が同じ上書きを見るので、どのチェックもそれを検出できず、head の sha すら
 * 別のリポジトリから読まれる。これらの変数は「人間が自分のシェルを意図的に別の場所へ
 * 向けた」ことを意味する。このコマンドのツリーは呼び出し元が渡すパスで決まるもので
 * あり、環境変数の指す先に着地する計測やリセットは、他人の作業を標的にしてしまう。
 */
const GIT_ENV_REDIRECTS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
];

/**
 * The environment's other half: variables that inject CONFIG rather than
 * redirect discovery.
 *
 * Dropping the discovery redirects and keeping these would be a gate on the
 * front door with the window open — `GIT_CONFIG_COUNT` plus
 * `GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` sets any config key for the run
 * (`core.fsmonitor` and the `filter.*` pair are command execution), and
 * `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`/`GIT_CONFIG_PARAMETERS` do the same
 * by other routes. The numbered keys are removed by scanning the environment,
 * because the count that names them is itself the thing being removed.
 *
 * 日本語
 * 環境変数のもう半分: 探索の向き先を変えるのではなく、config（設定）を注入する変数。
 *
 * 探索のリダイレクトだけ落としてこれらを残すのは、玄関に門番を置いて窓を開けっ放しに
 * するようなもの——`GIT_CONFIG_COUNT` と `GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` の
 * 組で実行時に任意の config キーを設定でき（`core.fsmonitor` や `filter.*` の組は
 * コマンド実行そのもの）、`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`/`GIT_CONFIG_PARAMETERS`
 * も別経路で同じことができる。番号付きキーは環境変数を走査して取り除く。それらを
 * 指し示すカウント自体が削除対象だからである。
 */
const GIT_ENV_CONFIG = [
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_PARAMETERS',
  // The one config key with an environment spelling of its own:
  // `GIT_DEFAULT_HASH` is `init.defaultObjectFormat`, and it changes what a
  // bare `git init` creates — a sha256 store beside a sha1 source cannot
  // read the source's objects through an alternates pointer, so the
  // standalone scratch tree would stand up unable to check out the reviewed
  // head. The tree names the source's format explicitly as well; this
  // closes the class the way the numbered keys above are closed.
  //
  // 日本語
  // 独自の環境変数表記を持つ唯一の config キー: `GIT_DEFAULT_HASH` は
  // `init.defaultObjectFormat` に相当し、素の `git init` が作るものを変える——sha1 の
  // ソースの横に sha256 のストアがあると、alternates ポインタ経由でソースのオブジェクトを
  // 読めず、スタンドアロンのスクラッチツリーはレビュー対象の head をチェックアウト
  // できない状態で立ち上がってしまう。ツリー側でもソースの形式を明示しているが、これは
  // 上の番号付きキーと同じやり方でこの種類の問題を塞ぐもの。
  'GIT_DEFAULT_HASH',
];

/**
 * The third half: variables git EXECUTES rather than reads.
 *
 * The two lists above close redirection and config injection and leave the
 * most direct route open — `GIT_SSH_COMMAND` and `GIT_EXTERNAL_DIFF` are a
 * command, `GIT_EXEC_PATH` moves git's own subcommand and remote-helper lookup
 * to a directory of the setter's choosing, `GIT_TEMPLATE_DIR` plants hooks that
 * run at the next `init`, and the askpass/proxy/editor trio are exec'd
 * conditionally. This is not a new judgement call: `config/shared-env-keys.ts`
 * already blocks exactly this family for session subprocesses, with the
 * rationale written out there, and a review's git calls run as the same user
 * with the same inheritance. `XDG_CONFIG_HOME` rides along because git merges
 * `$XDG_CONFIG_HOME/git/config` with `~/.gitconfig`, which is the same config
 * injection without naming a git variable at all.
 *
 * The setter does not have to be an attacker for this to matter: a reviewer's
 * shell profile exporting `GIT_EXEC_PATH` for an unrelated reason silently
 * changes which `git-remote-https` every fetch in this pipeline runs.
 *
 * 日本語
 * 3 つ目の半分: git が「読む」のではなく「実行する」変数。
 *
 * 上の 2 つのリストはリダイレクトと config 注入を塞ぐが、最も直接的な経路が開いたままに
 * なる——`GIT_SSH_COMMAND` と `GIT_EXTERNAL_DIFF` はコマンドそのもの、`GIT_EXEC_PATH` は
 * git 自身のサブコマンドとリモートヘルパーの検索先を設定者が選んだディレクトリへ移し、
 * `GIT_TEMPLATE_DIR` は次の `init` で実行されるフックを仕込み、askpass/proxy/editor の
 * 3 つは条件付きで exec される。これは新しい判断ではない: `config/shared-env-keys.ts` が
 * セッションのサブプロセス向けにまさにこの一群をすでにブロックしており、根拠もそこに
 * 書かれている。レビューの git 呼び出しも同じユーザー・同じ継承で動く。
 * `XDG_CONFIG_HOME` も一緒に落とす。git は `$XDG_CONFIG_HOME/git/config` を
 * `~/.gitconfig` とマージするので、git の変数名を使わずに同じ config 注入ができるからだ。
 *
 * 設定者が攻撃者でなくても問題になる: レビュアーのシェルプロファイルが無関係な理由で
 * `GIT_EXEC_PATH` をエクスポートしているだけで、このパイプラインのすべての fetch が
 * 実行する `git-remote-https` が黙って変わってしまう。
 */
const GIT_ENV_EXEC = [
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_EXTERNAL_DIFF',
  'XDG_CONFIG_HOME',
];

/**
 * The directory to mount for a command running in `cwd`, or null when `cwd` is
 * not one of the pipeline's trees.
 *
 * Not the tree: the dependency farm links out of every tree into the review
 * worktree's `node_modules`, so a per-tree mount leaves every link dangling.
 * Every tree the pipeline builds is a sibling under the review temp dir, so
 * that directory covers both ends of every link while `<repo>/.git` stays
 * outside it.
 *
 * `lastIndexOf`, because a review run from inside another review's worktree —
 * this pipeline's own dogfood geometry — nests one `.qwen/tmp` inside another,
 * and the FIRST occurrence would widen the mount to the outer temp dir,
 * pulling `<repo>/.git` and every sibling checkout in with it. Tree names
 * cannot contain a separator (scratch labels flatten to `[A-Za-z0-9._-]`), so
 * the deepest occurrence is always the tree's own parent.
 *
 * The MOUNT is the deepest one; the DISTRUST judgement is not. Which directory
 * may be handed to a container read-write and which directories reviewed code
 * may already have written are two different questions, and in the nested
 * geometry above they have two different answers — see
 * `adminEntryInsideReviewTmp`, which widens only the second.
 *
 * Null for a cwd outside any temp dir — a `/review` of a local checkout, where
 * the tree under test IS the user's working copy and there is no sibling
 * layout to mount. Null for two more reasons besides, and they are NOT the
 * same answer: an unmountable spelling (containment cannot exist there, so
 * the mount is no trust boundary) and a REFUSAL (a redirect, a root that
 * vanished mid-check). The mount side needs only the null; the gates need the
 * split, and `mountNullKind` answers it from the same single implementation —
 * a second arithmetic to keep in lockstep is how the two drifts this function
 * already shipped happened.
 *
 * 日本語
 * `cwd` で実行されるコマンドのためにマウントすべきディレクトリ。`cwd` がパイプラインの
 * ツリーのどれでもなければ null。
 *
 * ツリーそのものではない: 依存関係ファーム（dependency farm）は各ツリーからレビュー用
 * ワークツリーの `node_modules` へリンクを張るので、ツリー単位でマウントすると全リンクが
 * 宙ぶらりん（dangling）になる。パイプラインが作るツリーはすべてレビュー用一時
 * ディレクトリ（review temp dir）配下の兄弟なので、そのディレクトリならすべてのリンクの
 * 両端をカバーでき、しかも `<repo>/.git` はその外側に残る。
 *
 * `lastIndexOf` を使うのは、別のレビューのワークツリー内からレビューを実行すると——この
 * パイプライン自身を自分でレビューする（dogfood）配置——`.qwen/tmp` が入れ子になり、
 * 最初の出現位置を使うとマウントが外側の一時ディレクトリまで広がって `<repo>/.git` と
 * すべての兄弟チェックアウトを取り込んでしまうからである。ツリー名には区切り文字が
 * 入らない（スクラッチのラベルは `[A-Za-z0-9._-]` に平坦化される）ので、最も深い出現が
 * 常にツリー自身の親になる。
 *
 * マウントは最も深いもの。だが「不信（DISTRUST）」の判定はそうではない。どのディレクトリを
 * コンテナに読み書き可能で渡してよいかと、レビュー対象コードがどのディレクトリにすでに
 * 書き込み得たかは別の問いで、上の入れ子配置では答えも異なる——後者だけを広げる
 * `adminEntryInsideReviewTmp` を参照。
 *
 * どの一時ディレクトリの外にある cwd でも null——ローカルチェックアウトの `/review` では
 * テスト対象のツリーがユーザーの作業コピーそのもので、マウントすべき兄弟配置がない。
 * それ以外にも null になる理由が 2 つあり、それらは「同じ答え」ではない: マウント不能な
 * 表記（そこでは隔離が成立しないので、マウントは信頼境界にならない）と、拒否（REFUSAL:
 * リダイレクト、チェック中に消えたルート）である。マウント側は null だけで足りるが、
 * ゲート側は区別を必要とし、`mountNullKind` が同じ単一実装からそれに答える——2 つ目の
 * 計算を並行して保守することが、この関数がすでに 2 度出荷してしまったズレの原因だった。
 *
 * 【補足】呼び出し元: ./sandboxed-exec.ts（コンテナのバインドマウント元の決定）、
 * および本ファイル内の各ゲート（untrustedGitfile / untrustedRepositoryFrom / worktreeResidue）。
 */
export function mountRootFor(cwd: string): string | null {
  return mountRootVerdict(cwd).root;
}

/**
 * Which kind of nothing a null mount root is, for the gates that consume one.
 *
 * - `outside`: the spelling carries no review-temp marker at all. Nothing to
 *   police; silent.
 * - `unmountable`: the root's spelling is one the container's mount grammar
 *   cannot write (`unmountableRootSpelling` — every absolute Windows path, a
 *   colon-bearing POSIX checkout, a UNC share). Containment cannot exist
 *   there, so the mount was never a trust boundary: the review's phases ran
 *   as the host user all along, and a planted pointer buys its writer nothing
 *   it could not already do. Silent — exactly what the gates' docstrings
 *   promise ("nothing at all where containment cannot exist"). Reading this
 *   null as a refusal made every location gate refuse unconditionally on
 *   Windows — measured as 43 red tests in the scratch-tree and revert-hunk
 *   suites under the declared Windows model.
 * - `refused`: inside the spelling, mountable, and STILL no root — the walk
 *   caught a symlink redirect, or the root vanished between the spelling and
 *   the realpath (the rename attack). Those are exactly the shapes a
 *   host-side command must not resolve through. Fail closed.
 *
 * 日本語
 * null のマウントルートが「どの種類の無」なのかを、それを使うゲート向けに表す。
 *
 * - `outside`: 表記にレビュー用一時ディレクトリのマーカーが全くない。取り締まる対象なし。
 *   何も言わない。
 * - `unmountable`: ルートの表記がコンテナのマウント文法で書けないもの
 *   （`unmountableRootSpelling`——Windows の絶対パスすべて、コロンを含む POSIX の
 *   チェックアウト、UNC 共有）。そこでは隔離が成立しないので、マウントは最初から信頼
 *   境界ではなかった: レビューの各フェーズはずっとホストユーザーとして動いており、
 *   仕込まれたポインタは書き込み者に何も新たな能力を与えない。何も言わない——ゲートの
 *   docstring が約束する「隔離が成立しない場所では一切何もしない」どおり。この null を
 *   拒否と読んだせいで、Windows ではすべての位置ゲートが無条件に拒否していた——宣言された
 *   Windows モデルで scratch-tree と revert-hunk のテストが 43 件赤くなったと計測済み。
 * - `refused`: 表記上は内側、マウント可能、それでもルートがない——走査がシンボリック
 *   リンクのリダイレクトを捕まえたか、表記と realpath の間にルートが消えた（rename 攻撃）。
 *   それらはまさにホスト側コマンドが経由して解決してはならない形。フェイルクローズする。
 *
 * 【補足】`'outside' | 'unmountable' | 'refused'` は文字列リテラルのユニオン型。Java の
 * enum に近いが、実体はただの文字列で、型チェックだけがその 3 値に制限する。
 */
export type MountNullKind = 'outside' | 'unmountable' | 'refused';

/**
 * The kind of a null `mountRootFor` just answered — the gates' half of the
 * split `mountRootFor`'s docstring describes.
 *
 * Recomputed, never derived from the null alone: the gates' mount provider is
 * injectable (the suites drive the judgement with fixture roots), so the null
 * carries no reason with it, and re-asking the real question keeps an
 * injected null over a real fixture honest. Asked only after a null; a root
 * that mounts fine by the time this re-ask lands means the two observations
 * raced, and the fail-closed reading of a flipped answer is the refusal.
 *
 * 日本語
 * `mountRootFor` が直前に返した null の種類——`mountRootFor` の docstring が説明する区別の
 * うち、ゲート側の半分。
 *
 * null だけから導出せず、毎回計算し直す: ゲートのマウント提供関数は差し替え可能
 * （テストスイートはフィクスチャのルートで判定を動かす）なので、null は理由を伴わない。
 * 本物の問いを聞き直すことで、実在のフィクスチャ上に注入された null に対しても正直で
 * いられる。null の後にだけ呼ばれる。聞き直した時点でルートが問題なくマウント可能なら
 * 2 回の観測が競合（race）したということで、答えが反転した場合のフェイルクローズな
 * 解釈は「拒否」である。
 *
 * 【補足】`?? 'refused'` は null 合体演算子（nullish coalescing）。左辺が null/undefined の
 * ときだけ右辺を使う（Java の Objects.requireNonNullElse に近い）。
 */
export function mountNullKind(cwd: string): MountNullKind {
  return mountRootVerdict(cwd).nullKind ?? 'refused';
}

/** `mountRootFor` and `mountNullKind`'s shared answer — see them. （`mountRootFor` と `mountNullKind` が共有する答え——各関数を参照） */
function mountRootVerdict(cwd: string): {
  root: string | null;
  nullKind: MountNullKind | null;
} {
  // 【補足】処理の流れ:
  //   1. cwd を絶対パス化し、`/.qwen/tmp/` マーカーの最後の出現位置を探す（無ければ outside）
  //   2. マーカー直前までを字句上のルートとし、上限（bound）までの祖先にシンボリック
  //      リンクがないか redirectedAncestor で走査（あれば refused）
  //   3. realpath で正規化し、コロンや UNC を含む表記なら unmountable、それ以外はルートを返す
  //      （走査や realpath が例外を投げた場合は catch で refused）
  //   例: /repo/.qwen/tmp/review-pr-1/src → ルート /repo/.qwen/tmp
  const resolved = resolve(cwd);
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  // `+ sep` so a process standing AT the review temp dir is judged inside it.
  // The marker ends in a separator, so the root itself matched no temp dir:
  // the launch-directory question went unpolicied there, and the negative was
  // memoized as trusted.
  // `+ sep` を付けるのは、レビュー用一時ディレクトリそのものに立っているプロセスも
  // 「内側」と判定するため。マーカーは区切り文字で終わるので、付けないとルート自身は
  // どの一時ディレクトリにも一致せず、起動ディレクトリの問いが取り締まられないまま、
  // その否定結果が「信頼済み」としてメモ化されていた。
  const at = (resolved + sep).lastIndexOf(marker);
  if (at < 0) return { root: null, nullKind: 'outside' };
  const root = resolved.slice(0, at + marker.length - 1);
  // A LEXICAL root is not a safe mount target. `resolve` never touches the
  // filesystem, so a symlink at or above `.qwen/tmp` — committable as mode
  // 120000 and materialised by a fresh clone — silently widens a read-write
  // bind mount to wherever it points. Every other creating or destroying path
  // in this pipeline refuses that (`runCleanup`, `releaseWorktree`,
  // `resetScratchTree`); the mount is the one place a redirect would hand the
  // reviewed code a directory nobody chose.
  //
  // The walk's bound is geometry-aware. `outermostReviewTmpRoot(root) ===
  // root` is the flat case — one review temp dir on the path — and the bound
  // is the `.qwen` directory: `.qwen/tmp` and `.qwen` stay inside the walk (a
  // link at either redirects the whole path), but the walk does not reach the
  // CHECKOUT itself. `redirectedAncestor` lstats the stop directory before
  // the stop test fires, so a bound at the repository root policed the
  // checkout's own directory — and a checkout whose own name is a link (a
  // `--tree` argument typed through a `current -> release-N` link, a shell's
  // logical $PWD) refused at every gate even though the answer handed back
  // here is canonicalised by `realpathSync` below, so that link redirects
  // nothing the mount trusts. A bound one component higher still lstats the
  // checkout's DIRECT parent before the stop test fires, so a link there —
  // a checkout one hop below a linked directory, the everyday macOS shape —
  // was read as a redirect in a path the pipeline owns, and `--sandbox=auto`
  // silently degraded to unsandboxed execution of the reviewed code over a
  // false refusal. The sibling walks (scratch-tree's, `worktreeResidue`'s)
  // bound at the repository root for exactly this reason.
  //
  // The nested case — one review's worktree inside another's, the dogfood
  // geometry — bounds at the OUTERMOST enclosing review temp root instead:
  // the outer review's containerized phase held that directory read-write, so
  // a link planted there sits inside a writable surface and must stay inside
  // the walk, exactly as `adminEntryInsideReviewTmp` judges distrust against
  // the outermost root rather than the one the mount was cut at.
  //
  // 日本語
  // 字句上（LEXICAL）のルートは安全なマウント先ではない。`resolve` はファイルシステムに
  // 一切触れないので、`.qwen/tmp` かその上位にあるシンボリックリンク——モード 120000 と
  // してコミット可能で、新規 clone で実体化される——が、読み書き可能なバインドマウントを
  // リンク先へ黙って広げてしまう。このパイプラインで作成・破棄を行う他の経路はすべて
  // それを拒否している（`runCleanup`、`releaseWorktree`、`resetScratchTree`）。マウントは、
  // リダイレクトが「誰も選んでいないディレクトリ」をレビュー対象コードに渡してしまい得る
  // 唯一の場所である。
  //
  // 走査の上限は配置を考慮する。`outermostReviewTmpRoot(root) === root` は平坦な場合——
  // パス上にレビュー用一時ディレクトリが 1 つだけ——で、上限は `.qwen` ディレクトリ:
  // `.qwen/tmp` と `.qwen` は走査範囲内に残る（どちらにリンクがあってもパス全体が
  // リダイレクトされる）が、チェックアウト自体には到達しない。`redirectedAncestor` は
  // 停止判定の前に停止ディレクトリを lstat するので、上限をリポジトリルートにすると
  // チェックアウト自身のディレクトリまで取り締まってしまい——名前自体がリンクである
  // チェックアウト（`current -> release-N` リンク経由で打った `--tree` 引数、シェルの
  // 論理 $PWD）は、ここで返す答えが下の `realpathSync` で正規化されてリンクがマウントの
  // 信頼対象を何もリダイレクトしないにもかかわらず、すべてのゲートで拒否されていた。
  // さらに 1 階層上を上限にすると、停止判定の前にチェックアウトの直接の親を lstat する
  // ので、そこにあるリンク——リンクされたディレクトリの 1 階層下にあるチェックアウト、
  // macOS ではごく普通の形——がパイプライン所有のパス内のリダイレクトと誤読され、
  // `--sandbox=auto` が誤った拒否のせいでレビュー対象コードのサンドボックスなし実行へ
  // 黙って格下げされていた。兄弟の走査（scratch-tree のもの、`worktreeResidue` のもの）が
  // まさにこの理由でリポジトリルートを上限にしている。
  //
  // 入れ子の場合——あるレビューのワークツリーが別のレビューのものの中にある dogfood
  // 配置——では、代わりに最も外側の囲むレビュー用一時ルートを上限にする: 外側の
  // レビューのコンテナ化フェーズはそのディレクトリを読み書き可能で保持していたので、
  // そこに仕込まれたリンクは書き込み可能な面の内側にあり、走査範囲内に残さねばならない。
  // `adminEntryInsideReviewTmp` が、マウントを切り出したルートではなく最外ルートに対して
  // 不信を判定するのとまったく同じである。
  const outermost = outermostReviewTmpRoot(root);
  const bound = outermost === root ? resolve(root, '..') : outermost;
  try {
    if (redirectedAncestor(root, bound) !== null) {
      return { root: null, nullKind: 'refused' };
    }
    const real = realpathSync(root);
    // `-v src:dst` separates its fields with `:`, so a root that contains one
    // cannot be spelled in that grammar at all: docker answers `invalid spec
    // ... too many colons` and every command in the phase hard-fails with a
    // raw mount error. Under `auto` those land as build/test failures the
    // report attributes to the PR; under `required` the gate passes and the
    // refusal that should have explained it never happens. Both designed
    // degradations are bypassed because this said "mountable" about a root
    // that is not. `unmountableRootSpelling` owns the refusal class; saying
    // so here gives `auto` its direct fallback and `required` its refusal
    // instead of the runtime's parse error on every single command.
    //
    // 日本語
    // `-v src:dst` はフィールドを `:` で区切るので、コロンを含むルートはその文法では
    // そもそも表記できない: docker は `invalid spec ... too many colons` と返し、フェーズ
    // 内のすべてのコマンドが生のマウントエラーで即失敗する。`auto` ではそれがビルド/
    // テスト失敗として PR のせいにされ、`required` ではゲートを通過してしまい、本来
    // 説明すべき拒否が起きない。マウント不能なルートを「マウント可能」と言ったせいで、
    // 設計された 2 つの縮退動作がどちらも迂回される。`unmountableRootSpelling` がこの
    // 拒否クラスを担当しており、ここでそう返すことで、`auto` には直接実行への
    // フォールバックを、`required` には拒否を与え、全コマンドでランタイムの構文エラーが
    // 出る事態を避ける。
    if (unmountableRootSpelling(real)) {
      return { root: null, nullKind: 'unmountable' };
    }
    return { root: real, nullKind: null };
  } catch {
    // A root that vanished between the spelling and the realpath is the
    // rename attack's shape — an ancestor moved out from under the path —
    // not a mountable answer that failed to materialise.
    // 表記と realpath の間に消えたルートは rename 攻撃の形——祖先ディレクトリがパスの
    // 下から移動された——であり、「マウント可能だが実体化に失敗した答え」ではない。
    return { root: null, nullKind: 'refused' };
  }
}

/**
 * Whether a mount root's SPELLING is one the container's mount grammar cannot
 * write. Pure, so both arms of the refusal class are pinnable on every host —
 * a UNC path cannot be constructed off Windows, and a colon in a repository
 * path is legal but rare.
 *
 * `-v src:dst` has exactly one separator. The colon arm covers a `:` anywhere
 * in the root — which on Windows is EVERY absolute path, and that is the
 * right answer rather than a casualty of it: a drive letter is a colon, and
 * the mount this builds uses one path as both source and target, which a
 * Windows path cannot be — the container side has no `C:`. So containment is
 * not available there.
 *
 * The UNC arm is the same class with no colon in it: `\\server\share\...` is
 * an absolute Windows path a colon-only check declares mountable, and the
 * mount grammar cannot spell it either. Refusing it keeps the "on Windows
 * this refuses EVERY absolute path" claim true as written, instead of sending
 * a UNC checkout's every sandboxed command into a raw mount error the report
 * attributes to the PR.
 *
 * 日本語
 * マウントルートの表記（SPELLING）が、コンテナのマウント文法で書けないものかどうか。
 * 純粋関数（pure）なので、拒否クラスの両方の分岐をどのホストでもテストで固定できる——
 * UNC パスは Windows 以外では構築できず、リポジトリパスにコロンを含めるのは合法だが稀。
 *
 * `-v src:dst` の区切りはちょうど 1 つ。コロン分岐はルート内のどこかにある `:` を対象と
 * する——Windows ではすべての絶対パスがそうなり、それは巻き添えではなく正しい答えである:
 * ドライブレターはコロンであり、このマウントは 1 つのパスをソースとターゲットの両方に
 * 使うが、Windows のパスはそうなれない——コンテナ側に `C:` は存在しない。よってそこでは
 * 隔離は利用できない。
 *
 * UNC 分岐はコロンを含まない同じクラス: `\\server\share\...` は Windows の絶対パスで、
 * コロンだけのチェックではマウント可能と判定されてしまうが、マウント文法ではやはり
 * 表記できない。これを拒否することで「Windows ではすべての絶対パスを拒否する」という
 * 主張が書かれたとおり真であり続け、UNC チェックアウトのサンドボックス化コマンドが
 * すべて生のマウントエラー（レポートが PR のせいにするもの）になる事態を防ぐ。
 */
export function unmountableRootSpelling(root: string): boolean {
  return root.includes(':') || root.startsWith('\\\\');
}

/**
 * Whether `cwd`'s spelling places it inside a review temp dir — the same
 * deepest-marker arithmetic `mountRootFor` cuts with, and NOTHING else: no
 * realpath, no lstat, no filesystem question of any kind.
 *
 * The gates consume this beside `mountRootFor`, not instead of it, because
 * that function's null is overloaded: "outside any temp dir, nothing to
 * police" and "inside one, but REFUSED — a symlink redirects it, or the root
 * vanished mid-check" were the same value, and every gate read a refusal as
 * "nothing to police". That is the fail-open direction inverted: the shapes
 * `mountRootFor` refuses are exactly the ones a host-side command must not
 * resolve through. So where this lexical scan says INSIDE and
 * `mountRootFor` says null, the gate splits the null with `mountNullKind` —
 * a REFUSAL fails closed, an unmountable spelling stays silent (containment
 * cannot exist there, so the mount is no trust boundary) — and where the
 * spelling carries no marker at all, the answer costs no syscall, which is
 * what keeps an ordinary checkout off this machinery. The launch-dir memo in
 * `lib/git.ts` uses this scan as the cheap pre-filter that decides what may
 * never be memoized.
 *
 * 日本語
 * `cwd` の表記がレビュー用一時ディレクトリの内側にあるかどうか——`mountRootFor` が切り
 * 出すのと同じ「最も深いマーカー」の計算だけを行い、それ以外は何もしない: realpath も
 * lstat も、ファイルシステムへの問い合わせも一切しない。
 *
 * ゲートはこれを `mountRootFor` の代わりではなく横に並べて使う。その関数の null は
 * 意味が多重化されているからだ:「どの一時ディレクトリの外でもない、取り締まる対象なし」と
 * 「内側だが拒否された——シンボリックリンクがリダイレクトしている、あるいはチェック中に
 * ルートが消えた」が同じ値で、すべてのゲートが拒否を「取り締まる対象なし」と読んでいた。
 * これはフェイルオープン（fail open）方向への反転である: `mountRootFor` が拒否する形は、
 * まさにホスト側コマンドが経由して解決してはならないものだ。そこで、この字句スキャンが
 * 「内側」と言い `mountRootFor` が null を返した場合、ゲートは `mountNullKind` で null を
 * 分類する——拒否はフェイルクローズ、マウント不能な表記は沈黙（隔離が成立しないので
 * マウントは信頼境界ではない）——そして表記にマーカーが全くない場合は答えにシステム
 * コールが一切かからず、通常のチェックアウトがこの仕組みに巻き込まれないようにする。
 * `lib/git.ts` の起動ディレクトリのメモは、このスキャンを「決してメモ化してはならない
 * もの」を決める安価な事前フィルタとして使う。
 */
export function insideReviewTmpLexically(cwd: string): boolean {
  const resolved = resolve(cwd);
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  return (resolved + sep).lastIndexOf(marker) >= 0;
}

/**
 * A `rev-parse` answer, and which kind of no-answer a null was.
 *
 * `notARepository` separates the one null a gate may pass through — git ran
 * and said this is not a repository, which is the caller's own error path to
 * own — from every other null: a timeout, a spawn failure, any other fatal.
 * Reading the second as the first made two of the three gates below answer
 * "no objection" to a question git was never asked, and `revParse`'s budget
 * is a quarter of the protected commands' (or, in `worktreeResidue`, of
 * nothing at all), so a config sized to parse between the two reached the
 * command the gate had just declined to judge.
 *
 * 日本語
 * `rev-parse` の答えと、null だった場合にそれがどの種類の「無回答」だったか。
 *
 * `notARepository` は、ゲートが素通しにしてよい唯一の null——git が実行され「ここは
 * リポジトリではない」と答えた場合で、これは呼び出し元自身のエラー経路が扱うべきもの——を、
 * それ以外のすべての null（タイムアウト、spawn 失敗、その他の致命的エラー）と区別する。
 * 後者を前者として読んだせいで、下の 3 つのゲートのうち 2 つが、git に一度も問われていない
 * 問いに「異議なし」と答えていた。しかも `revParse` の時間予算は保護対象コマンドの 4 分の 1
 * （`worktreeResidue` では予算なしに対する比）なので、その間でちょうど解析が終わる大きさの
 * config を用意すれば、ゲートが判断を見送った当のコマンドまで到達できた。
 *
 * 【補足】`type X = { ... }` は型エイリアス。Java のクラスと違い実行時の実体はなく、
 * オブジェクトの「形」だけを記述する（構造的型付け）。
 */
type RevParse = { value: string | null; notARepository: boolean };

/**
 * git's own answer to "which repository does this path resolve to".
 *
 * ASK GIT, rather than parsing the pointer here. The first cut read the
 * gitfile and resolved it in Node, and the two resolvers disagree in ways
 * that are individually small and collectively unbounded: JS `trim()` strips
 * U+00A0 (and U+FEFF, the U+2000 block, …) while git's `read_gitfile` trims
 * only C-locale space, so `gitdir: <NBSP><real entry>` resolves to the real
 * entry here — outside the mount, admitted — and to a planted one inside it
 * there; and `resolve()` is lexical while a spawned git resolves a relative
 * target against the tree's PHYSICAL path after chdir. Every such divergence
 * admits a pointer whose real referent only git sees, and the list of them
 * has no last entry.
 *
 * So the resolver that decides is the resolver that acts. This asks git for
 * the same answer the gated command will use, and the callers then make the
 * only judgment that is theirs to make: WHERE that answer lives. Reading is safe —
 * no checkout, no index refresh — and hooks and fsmonitor are inert arguments
 * anyway, so a planted config cannot turn the question into an execution.
 *
 * The terminator `rev-parse` adds is stripped, and NOTHING else. `.trim()`
 * here re-opened the very divergence the paragraph above closes: it also
 * removes U+00A0, U+FEFF and the U+2000 block, so an admin entry whose
 * directory name ENDS in one of those is resolved by git with the character
 * kept and judged by the caller with it gone — and a twin of that name without
 * it, symlinked outside the mount, is what the judgment then lands on. The
 * resolver that decides has to receive git's answer unedited.
 *
 * 日本語
 * 「このパスはどのリポジトリに解決されるか」に対する git 自身の答え。
 *
 * ここでポインタを解析するのではなく、git に聞く。最初の実装は gitfile を読んで Node 側で
 * 解決していたが、2 つのリゾルバは個々には小さく、全体としては際限のない形で食い違う:
 * JS の `trim()` は U+00A0（および U+FEFF、U+2000 ブロックなど）を取り除くが、git の
 * `read_gitfile` は C ロケールの空白しか取り除かない。そのため `gitdir: <NBSP><本物の
 * エントリ>` はこちらでは本物のエントリ（マウントの外なので許可）に、git では仕込まれた
 * エントリ（マウントの内側）に解決される。また `resolve()` は字句的だが、spawn された git は
 * chdir 後にツリーの物理（PHYSICAL）パスを基準に相対ターゲットを解決する。こうした
 * 食い違いのたびに、git だけが本当の参照先を見るポインタが許可されてしまい、その一覧に
 * 終わりはない。
 *
 * だから「判断するリゾルバ」と「実行するリゾルバ」を同じにする。ゲート対象のコマンドが
 * 使うのと同じ答えを git に聞き、呼び出し元はその後、自分の判断すべき唯一のこと——その
 * 答えが「どこに」あるか——を判断する。読み取りは安全——チェックアウトもインデックス
 * 更新もなく——フックと fsmonitor は引数で無効化してあるので、仕込まれた config がこの
 * 問いを実行に変えることはできない。
 *
 * `rev-parse` が付ける終端文字は取り除き、それ以外は何も取り除かない。ここで `.trim()` を
 * 使うと、上の段落で塞いだまさにその食い違いが再び開く: それは U+00A0、U+FEFF、U+2000
 * ブロックも取り除くので、ディレクトリ名がそれらの文字で終わる管理エントリ（admin entry）は、
 * git では文字を保ったまま解決され、呼び出し元ではその文字を落として判定される——そして
 * その文字を持たない同名の双子をマウント外へシンボリックリンクしておけば、判定はそちらに
 * 着地する。判断するリゾルバは git の答えを無編集で受け取らねばならない。
 */
function resolvedGitDir(cwd: string): RevParse {
  return revParse(cwd, '--absolute-git-dir');
}

/**
 * The common dir of the repository `cwd` resolves to, WITH the kind of
 * no-answer a null was.
 *
 * One value per invocation, like every other `rev-parse` in this file: a
 * combined answer would have to be split on a newline, and a POSIX path may
 * carry one.
 *
 * The taxonomy is carried rather than flattened, for the reason `RevParse`'s
 * own docstring gives: dropping it made question 2 read a timeout, an
 * EMFILE/ENOMEM spawn failure or a git too old for `--path-format` as "no
 * objection" — and question 2 is the ONLY one that sees `gitdir: <repo>/.git`
 * (question 1 passes, the entry being outside the mount; question 3 passes,
 * a main repository having no `gitdir` backpointer to read). So a silent
 * question 2 certified the shape it exists to refuse.
 *
 * 日本語
 * `cwd` が解決されるリポジトリの共通ディレクトリ（common dir）を、null だった場合の
 * 無回答の種類とともに返す。
 *
 * このファイルの他の `rev-parse` と同じく、1 回の呼び出しで 1 つの値: まとめて答えを
 * 取ると改行で分割する必要があるが、POSIX のパスは改行を含み得る。
 *
 * 種類の分類を平坦化せずに持ち運ぶのは、`RevParse` 自身の docstring が述べる理由による:
 * それを落とすと、問い 2 はタイムアウト、EMFILE/ENOMEM による spawn 失敗、
 * `--path-format` を持たない古い git を「異議なし」と読んでいた——そして問い 2 は
 * `gitdir: <repo>/.git` を見抜ける唯一の問いである（問い 1 はエントリがマウント外なので
 * 通過し、問い 3 はメインリポジトリに読むべき `gitdir` 逆ポインタがないので通過する）。
 * つまり黙った問い 2 は、拒否するために存在する形そのものを認証してしまっていた。
 */
function resolvedCommonDir(cwd: string): RevParse {
  return revParse(cwd, '--path-format=absolute', '--git-common-dir');
}

/**
 * The sanitized single-value `rev-parse` both location questions share.
 *
 * Strips git's terminal record delimiter and NOTHING else — never `.trim()`,
 * for the reason `resolvedGitDir` gives.
 *
 * 日本語
 * 2 つの位置判定の問いが共有する、無害化済みの単一値 `rev-parse`。
 *
 * git の末尾のレコード区切りだけを取り除き、それ以外は何も取り除かない——`resolvedGitDir`
 * が述べる理由で、決して `.trim()` は使わない。
 *
 * 【補足】`...flags: string[]` は可変長引数（rest parameter）。Java の `String... flags` に相当。
 * `-c core.hooksPath=/dev/null/no-hooks` と `-c core.fsmonitor=` で、フックと fsmonitor
 * （どちらも任意コマンドを実行し得る）をこの呼び出しに限り無効化している。
 */
function revParse(cwd: string, ...flags: string[]): RevParse {
  const resolved = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null/no-hooks',
      '-c',
      'core.fsmonitor=',
      'rev-parse',
      ...flags,
    ],
    {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      // `LC_ALL`, because `notARepository` below reads git's own sentence: a
      // localized one classifies a launch directory that genuinely is no
      // repository as "could not be run" and refuses it. The pin
      // `core/utils/git-branches.ts` sets for the same reason.
      // `LC_ALL` を固定するのは、下の `notARepository` が git 自身の文言を読むから:
      // ローカライズされた文言だと、本当にリポジトリでない起動ディレクトリを「実行
      // できなかった」と分類して拒否してしまう。`core/utils/git-branches.ts` も同じ理由で
      // 同じ固定をしている。
      env: { ...sanitizedGitEnv(), LC_ALL: 'C' },
    },
  );
  const value =
    resolved.error || resolved.status !== 0 || !resolved.stdout
      ? null
      : resolved.stdout.replace(/\n$/, '');
  return {
    // `\n` only, not `\r?\n`: git plumbing terminates with `\n` on every
    // platform, so a `\r` in that regex is a `\r` that was the LAST BYTE OF
    // THE PATH — and the judgment then landed on the twin of a plant named
    // `evil\r`, symlinked outside the mount, while every gated command
    // resolved through the plant.
    //
    // U+FFFD is the lossy-decode class, failed closed the same way:
    // `encoding: 'utf8'` maps an undecodable byte in git's byte-exact answer
    // to U+FFFD, so a path holding an invalid UTF-8 byte is judged at the
    // U+FFFD spelling while git acts on the original bytes — a plant under
    // the raw-byte name and a decoy under the U+FFFD one, symlinked outside
    // the mount, is exactly what the location question is for. No gate may
    // judge a spelling git never printed, so the answer counts as not given.
    //
    // 日本語
    // `\r?\n` ではなく `\n` だけ: git の配管コマンド（plumbing）はどのプラットフォーム
    // でも `\n` で終端するので、その正規表現に `\r` を入れると、それは「パスの最後の
    // バイトだった `\r`」になる——すると判定は `evil\r` という名前の仕込みの双子
    // （マウント外へのシンボリックリンク）に着地し、ゲート対象のコマンドはすべて仕込みを
    // 経由して解決されていた。
    //
    // U+FFFD は損失のあるデコードのクラスで、同様にフェイルクローズする:
    // `encoding: 'utf8'` は git のバイト正確な答えのうちデコードできないバイトを U+FFFD に
    // 置き換えるので、不正な UTF-8 バイトを含むパスは U+FFFD の表記で判定される一方、git は
    // 元のバイトで動作する——生バイト名の仕込みと U+FFFD 名のおとり（マウント外への
    // シンボリックリンク）の組はまさに位置判定の問いが扱う対象だ。git が出力したことの
    // ない表記でゲートが判定してはならないので、その答えは「与えられなかった」とみなす。
    value: value !== null && value.includes('�') ? null : value,
    notARepository:
      resolved.status === 128 &&
      resolved.stderr.includes('not a git repository'),
  };
}

/**
 * Why a `.git` pointer is not one a host-side command may act through, or null
 * when it is.
 *
 * Two questions, because a rewritten gitfile has two shapes and the first
 * cannot see the second:
 *
 * - WHERE the admin entry lives — `adminEntryInsideReviewTmp`, the surface the
 *   reviewed code can write;
 * - WHETHER it is an admin entry at all. `gitdir: <repo>/.git` names the
 *   repository's OWN common dir, which resolves outside the mount and so
 *   passes the location question, while every command through it acts on the
 *   MAIN repository: measured, `status` rewrote the main index and `rev-parse
 *   HEAD` answered the main head, so the reads a review treats as fact came
 *   from a tree nobody verified. No `worktree add` writes that pointer — a
 *   linked worktree's admin entry is always `<common>/worktrees/<id>` — which
 *   is why `resetScratchTree` already refuses the same equality.
 *
 * git not answering the second question IS a refusal — the one exception
 * being git's own "not a git repository", which is the caller's error path to
 * own. Reading every other no-answer as "no objection" was measured to admit
 * `gitdir: <repo>/.git` outright, because question 2 is the only one of the
 * three that can see that shape; a host whose git is too old for
 * `--path-format` has no working review inside a mount either way, so
 * refusing there costs nothing that was working.
 *
 * `expectedOwner` is the tree the entry must OWN: the tree root itself from
 * `untrustedGitfile`, git's own `--show-toplevel` answer from
 * `untrustedRepositoryFrom` (whose `dir` may be any subdirectory of the
 * checkout). `root` is the mount root the caller already observed, threaded
 * rather than re-asked: a second ask can answer differently than the first —
 * the outer mount's writer flips it mid-gate — and a re-asked null used to
 * read as "nothing to police" here, admitting a location the entrance had
 * just refused (measured: the same state refused when steady, admitted when
 * the change landed between the two asks).
 *
 * 日本語
 * `.git` ポインタがホスト側コマンドの経由先として不適格である理由。適格なら null。
 *
 * 書き換えられた gitfile には 2 つの形があり、1 つ目の問いでは 2 つ目が見えないので、
 * 問いは 2 つある:
 *
 * - 管理エントリが「どこに」あるか——`adminEntryInsideReviewTmp`。レビュー対象コードが
 *   書き込める面かどうか。
 * - それがそもそも管理エントリ「なのか」。`gitdir: <repo>/.git` はリポジトリ自身の共通
 *   ディレクトリを指し、マウント外に解決されるので位置の問いは通過するが、それを経由する
 *   すべてのコマンドはメインリポジトリに作用する: 計測では、`status` がメインの
 *   インデックスを書き換え、`rev-parse HEAD` がメインの head を返した。つまりレビューが
 *   事実として扱う読み取り結果が、誰も検証していないツリーから来ていた。`worktree add` が
 *   そのポインタを書くことはない——リンクされたワークツリーの管理エントリは常に
 *   `<common>/worktrees/<id>` である——だから `resetScratchTree` も同じ等式をすでに拒否している。
 *
 * git が 2 つ目の問いに答えないこと自体が拒否である——唯一の例外は git 自身の「not a git
 * repository」で、これは呼び出し元のエラー経路が扱う。それ以外の無回答を「異議なし」と
 * 読むと `gitdir: <repo>/.git` をそのまま通すことが計測で確認された。3 つの問いのうち
 * その形を見抜けるのは問い 2 だけだからだ。`--path-format` を持たないほど古い git の
 * ホストでは、いずれにせよマウント内で動くレビューは成立しないので、そこで拒否しても
 * 動いていたものは何も失わない。
 *
 * `expectedOwner` はエントリが「所有」すべきツリー: `untrustedGitfile` からはツリーの
 * ルートそのもの、`untrustedRepositoryFrom` からは git 自身の `--show-toplevel` の答え
 * （そちらの `dir` はチェックアウトの任意のサブディレクトリであり得る）。`root` は呼び出し
 * 元がすでに観測したマウントルートで、聞き直さずに引き回す: 2 回目の問い合わせは 1 回目と
 * 違う答えを返し得る——外側マウントの書き込み者がゲート途中で反転させる——そして
 * 聞き直した null はここで「取り締まる対象なし」と読まれ、入口が拒否したばかりの位置を
 * 許可していた（計測: 同じ状態が安定時は拒否され、2 回の問い合わせの間に変化が入ると
 * 許可された）。
 *
 * 【補足】3 つの問いの全体像:
 *   問い 1: 管理エントリがレビュー用一時ディレクトリ内にあるか（あれば拒否）
 *   問い 2: 管理エントリがメインリポジトリの共通ディレクトリそのものか（あれば拒否）
 *   問い 3: 管理エントリの gitdir 逆ポインタ（backpointer）が期待するツリーを指し返すか
 */
function untrustedPointer(
  dir: string,
  gitDir: string,
  expectedOwner: string,
  root: string,
): string | null {
  if (adminEntryInsideReviewTmp(gitDir, root, dir)) {
    return 'resolves to an admin entry inside the review temp dir, where the reviewed code can rewrite it';
  }
  const common = resolvedCommonDir(dir);
  if (common.value === null && !common.notARepository) {
    // git was ASKED and did not answer — a timeout, a spawn failure, a git
    // too old for `--path-format`. Not the same as "git ran and said this is
    // no repository", which is the caller's own error path and passes here.
    // Failing open on the first was the mis-classification `RevParse` exists
    // to prevent: it is the arm that lets `gitdir: <repo>/.git` through, and
    // one `rev-parse` losing a race with a 30 s timeout is not evidence.
    // git に「問うた」のに答えなかった——タイムアウト、spawn 失敗、`--path-format` を
    // 持たない古い git。「git が実行されここはリポジトリではないと言った」（呼び出し元
    // 自身のエラー経路で、ここは通過する）とは別物である。前者でフェイルオープンするのは
    // `RevParse` が防ぐために存在する誤分類そのもの: それは `gitdir: <repo>/.git` を通して
    // しまう分岐であり、`rev-parse` が 1 回 30 秒タイムアウトとの競争に負けたことは証拠に
    // ならない。
    return (
      'git could not resolve its own common dir from this tree, so whether ' +
      "the pointer names the main repository instead of a linked worktree's " +
      'admin entry is unknown'
    );
  }
  if (common.value !== null && common.value === gitDir) {
    return (
      "resolves to the repository's own common dir rather than a linked " +
      "worktree's admin entry, so every command through it acts on the main " +
      'repository instead of this tree'
    );
  }
  // The backpointer round-trip the write paths already carry
  // (scratch-tree.ts), because a rewritten gitfile has a THIRD shape the two
  // questions above cannot see: ANOTHER tree's legitimate admin entry. That
  // entry is outside the mount (question 1 passes) and is not the common dir
  // (question 2 passes — a linked worktree's common dir differs from its git
  // dir), while every host-side command through it measures and mutates the
  // tree it actually belongs to. The entry's `gitdir` file names the `.git`
  // of the tree it belongs to; a borrowed entry names that tree's.
  //
  // The comparison is EXACT — the owner IS the expected tree, not an ancestor
  // of it: `dir` may be a subdirectory of its checkout, so the callers name
  // the tree rather than `dir`, and the older ancestor-tolerant comparison
  // admitted a gitfile borrowing the ENCLOSING review worktree's entry in the
  // nested geometry (the outer tree IS an ancestor of the inner one), after
  // which every read answered out of the outer tree's index — measured, a
  // `status` through the borrowed entry reported the outer tree's staged
  // file. And it cannot be canonicalised blind: the owner path lives inside
  // the read-write mount for every tree this pipeline builds, so a link
  // planted at the owner's spelling makes a naive realpath comparison agree
  // with whatever the link points at — measured, a sibling's spelling
  // replaced by a link to THIS tree round-tripped clean while commands
  // through the entry wrote the sibling's index. So a redirect between the
  // mount root and the owner is refused BEFORE anything resolves through it,
  // and an owner that cannot be resolved at all — the borrowed sibling's
  // tree deleted, a symlink loop; git keeps answering through the entry
  // regardless (measured) — does not point back at this tree, the same
  // decision `worktreeResidue` makes for the same shape.
  //
  // 日本語
  // 書き込み経路がすでに持っている逆ポインタの往復確認（scratch-tree.ts）。書き換え
  // られた gitfile には、上の 2 つの問いでは見えない 3 つ目の形があるからだ: 別のツリーの
  // 正当な管理エントリ。そのエントリはマウント外（問い 1 を通過）で、共通ディレクトリでも
  // ない（問い 2 を通過——リンクされたワークツリーの共通ディレクトリは git dir と異なる）
  // が、それを経由するホスト側コマンドはすべて、実際に所属するツリーを計測・変更する。
  // エントリの `gitdir` ファイルは所属ツリーの `.git` を指しており、借用されたエントリは
  // そのツリーのものを指す。
  //
  // 比較は「完全一致」——所有者が期待するツリーそのものであり、その祖先ではない:
  // `dir` はチェックアウトのサブディレクトリであり得るので呼び出し元は `dir` ではなく
  // ツリーを渡す。以前の祖先を許容する比較は、入れ子配置で「囲む側の」レビュー用
  // ワークツリーのエントリを借用した gitfile を許可してしまい（外側ツリーは内側の祖先で
  // ある）、以降の読み取りはすべて外側ツリーのインデックスから答えていた——計測では、
  // 借用エントリ経由の `status` が外側ツリーのステージ済みファイルを報告した。また、
  // 無条件に正規化（realpath）することもできない: パイプラインが作るすべてのツリーで
  // 所有者パスは読み書き可能なマウントの内側にあるので、所有者の表記の位置にリンクを
  // 仕込めば素朴な realpath 比較はリンク先と一致してしまう——計測では、兄弟の表記を
  // このツリーへのリンクに置き換えると往復確認は綺麗に通り、エントリ経由のコマンドは
  // 兄弟のインデックスに書き込んだ。だからマウントルートと所有者の間のリダイレクトは、
  // それを経由して何かを解決する「前に」拒否する。そして全く解決できない所有者——借用
  // された兄弟のツリーが削除された、シンボリックリンクのループ。git はそれでもエントリ
  // 経由で答え続ける（計測済み）——はこのツリーを指し返していない、とする。
  // `worktreeResidue` が同じ形に対して下すのと同じ判断である。
  let backpointer: string;
  try {
    // `\n` only, never `.trim()`: the same divergence `resolvedGitDir`
    // documents — a path ending in U+00A0 or U+FEFF is resolved by git with
    // the character kept and would be judged here with it gone.
    // `.trim()` ではなく `\n` だけを除く: `resolvedGitDir` が説明するのと同じ食い違い——
    // U+00A0 や U+FEFF で終わるパスは、git では文字を保ったまま解決され、ここでは
    // その文字を落として判定されてしまう。
    backpointer = readFileSync(join(gitDir, 'gitdir'), 'utf8').replace(
      /\n$/,
      '',
    );
  } catch {
    // 【補足】gitdir ファイルが読めない（メインリポジトリ等で存在しない）場合は、問い 3 は
    // 判定材料がないので異議なしとする。問い 1・2 はすでに通過済み。
    return null;
  }
  const ownerSpelled = dirname(resolve(gitDir, backpointer));
  let ownerTree: string | null;
  try {
    ownerTree = realpathSync(ownerSpelled);
  } catch {
    ownerTree = null;
  }
  // The containment question is asked of the owner AS SPELLED, and the mount
  // root is the boundary, because that spelling is what makes the link
  // plantable: reviewed code holds the mount read-write, so a symlink on the
  // owner's path is its to plant exactly when the owner's path runs through
  // the root. A link anywhere else is the user's own layout — a backpointer
  // spelled through one that RESOLVES at this tree names the right tree, and
  // refusing it failed closed on a shape that redirects nothing (the alias
  // case the residue probe pins). Under the root, the link is the plant:
  // replacing the borrowed sibling's tree with a link to THIS one makes a
  // canonicalising comparison agree with itself — measured, the admitted
  // pointer then wrote the sibling's index — so the redirect is refused
  // before anything resolves through it.
  //
  // The boundary is the OUTERMOST review temp root on `root`'s own path, the
  // same widening `adminEntryInsideReviewTmp` applies two questions above and
  // for the same reason: `mountRootFor` cuts at the DEEPEST `.qwen/tmp`, but
  // in the nested geometry the OUTER review's containerized phase held the
  // enclosing `.qwen/tmp` read-write. Bounded at the deepest root, an owner
  // spelling one layer up — a sibling of the outer worktree, relinked at this
  // tree — sat outside the containment test, `redirectedAncestor` was never
  // called, and the realpath round trip then agreed with the link and
  // admitted the borrowed entry (measured: commands through it moved the
  // sibling's index, not this tree's). Widening costs the honest layouts
  // nothing for the reason given there — git writes a linked worktree's admin
  // entry under the MAIN repository, outside every layer.
  //
  // 日本語
  // 包含の問いは「表記どおりの」所有者に対して行い、境界はマウントルートとする。その
  // 表記こそがリンクを仕込める理由だからだ: レビュー対象コードはマウントを読み書き可能で
  // 保持しているので、所有者のパスがルートを通っているときに限り、そのパス上の
  // シンボリックリンクはレビュー対象コードが仕込めるものになる。それ以外の場所のリンクは
  // ユーザー自身のレイアウト——リンクを経由して表記された逆ポインタがこのツリーに解決
  // されるなら正しいツリーを指しており、それを拒否するのは何もリダイレクトしない形に
  // 対するフェイルクローズだった（残留物プローブが固定している別名ケース）。ルート配下では
  // リンクこそが仕込み: 借用された兄弟のツリーをこのツリーへのリンクに置き換えると、
  // 正規化する比較は自分自身と一致してしまう——計測では、許可されたポインタがその後
  // 兄弟のインデックスに書き込んだ——ので、リダイレクトはそれを経由して何かを解決する
  // 前に拒否する。
  //
  // 境界は `root` 自身のパス上の「最も外側の」レビュー用一時ルートで、2 つ前の問いで
  // `adminEntryInsideReviewTmp` が適用するのと同じ拡張を同じ理由で行う: `mountRootFor` は
  // 最も深い `.qwen/tmp` で切るが、入れ子配置では外側のレビューのコンテナ化フェーズが
  // 囲む側の `.qwen/tmp` を読み書き可能で保持していた。最も深いルートを境界にすると、
  // 1 階層上の所有者表記——外側ワークツリーの兄弟を、このツリーへリンクし直したもの——は
  // 包含テストの外になり、`redirectedAncestor` は呼ばれず、realpath の往復はリンクと一致
  // して借用エントリを許可していた（計測: それを経由するコマンドはこのツリーではなく
  // 兄弟のインデックスを動かした）。拡張しても正直なレイアウトは何も失わない。理由は
  // そちらに書いたとおり——git はリンクされたワークツリーの管理エントリを「メイン」
  // リポジトリの下、すべての層の外に書く。
  const writableRoot = outermostReviewTmpRoot(root);
  if (ownerSpelled === writableRoot || isSubpath(writableRoot, ownerSpelled)) {
    const redirect = redirectedAncestor(ownerSpelled, writableRoot);
    if (redirect !== null) {
      return (
        "resolves to a different tree's admin entry — the owner its gitdir " +
        `backpointer names resolves through a symlink inside the review ` +
        `temp dir (${redirect}), so the round trip would agree with ` +
        'whatever the link points at'
      );
    }
  }
  let expectedReal: string;
  try {
    expectedReal = realpathSync(expectedOwner);
  } catch {
    // The expected tree not resolving is the caller's own absent-path case,
    // answered before the pointer question was ever asked; reaching it here
    // means the ground moved mid-gate, which is the refusal direction.
    // 期待するツリーが解決できないのは、ポインタの問いを発する前に呼び出し元が答えて
    // いる「パスが存在しない」ケースのはず。ここに到達したならゲートの途中で足場が
    // 動いたということで、それは拒否側に倒すべき状況である。
    return 'could not resolve the tree the entry must belong to';
  }
  if (ownerTree === null) {
    // An owner that cannot be resolved — the borrowed sibling's tree
    // deleted, a symlink loop — does not point back at this tree: git keeps
    // answering through the entry regardless (its index, its HEAD), so a
    // swallow here admitted the borrow with the owner gone (measured). The
    // same shape the residue probe's round trip refuses with the same
    // words; failing open was the outlier.
    // 解決できない所有者——借用された兄弟のツリーが削除された、シンボリックリンクの
    // ループ——はこのツリーを指し返していない: git はそれでもエントリ経由で答え続ける
    // （そのインデックス、その HEAD）ので、ここで握りつぶすと所有者が消えた状態の借用を
    // 許可していた（計測済み）。残留物プローブの往復確認も同じ形を同じ言葉で拒否して
    // おり、フェイルオープンだったこちらが例外だった。
    return (
      'resolves to an admin entry that does not point back at this tree — ' +
      'the owner its backpointer names cannot be resolved, so the commands ' +
      'this gates would measure whichever repository it does name'
    );
  }
  if (ownerTree !== expectedReal) {
    return (
      "resolves to a different tree's admin entry — its gitdir " +
      'backpointer names that tree, not this one, so every command ' +
      'through it would measure and mutate the tree it actually belongs to'
    );
  }
  return null;
}

/**
 * The same location question, asked from a directory that need not be a
 * worktree ROOT.
 *
 * `untrustedGitfile` demands `<tree>/.git`, which is right for the trees this
 * pipeline builds and wrong for the directory a command was launched from: any
 * subdirectory of a checkout has no `.git` of its own, and git finds the
 * repository by walking up. Requiring one there refused every worktree
 * creation whose cwd sat inside a review temp dir without being its root — the
 * nested/dogfood geometry this pipeline runs in, and 77 tests in one suite.
 *
 * So this asks git the same question `worktree add` will ask, from the same
 * place, and judges only WHERE the answer lives. No shape check: the shape
 * belongs to the tree, and this is not one.
 *
 * 日本語
 * 同じ位置の問いを、ワークツリーのルート（ROOT）である必要のないディレクトリから発する版。
 *
 * `untrustedGitfile` は `<tree>/.git` を要求する。これはパイプラインが作るツリーには正しいが、
 * コマンドの起動ディレクトリには誤り: チェックアウトのサブディレクトリはどれも自前の
 * `.git` を持たず、git は上へ辿ってリポジトリを見つける。そこで `.git` を要求したせいで、
 * cwd がレビュー用一時ディレクトリ内にあるがそのルートではない場合——このパイプラインが
 * 動く入れ子/dogfood 配置——のワークツリー作成がすべて拒否され、あるスイートでは 77 件の
 * テストが落ちた。
 *
 * だから `worktree add` が問うのと同じ問いを同じ場所から git に問い、答えが「どこに」
 * あるかだけを判定する。形のチェックはしない: 形はツリーに属するもので、これはツリーでは
 * ないからだ。
 *
 * 【補足】呼び出し元: ../fetch-pr.ts（process.cwd() を対象に古いツリー掃除の前）と、
 * ./git.ts の launchDirRefusal()（git ラッパーの各呼び出し前に起動ディレクトリを検査する。
 * local-diff.ts の captureLocalDiff の rev-parse もこの経路を通る【推測】）。`mountRoot` 引数は
 * デフォルト引数付きで、テストからフィクスチャ用の関数を注入できる（Java のオーバーロードの
 * 代わりによく使う TypeScript の書き方）。
 */
export function untrustedRepositoryFrom(
  cwd: string,
  mountRoot: (dir: string) => string | null = mountRootFor,
): string | null {
  // INSIDE-by-spelling and mount-null together need the null's KIND (see
  // `mountNullKind`): an UNMOUNTABLE spelling stays silent — where
  // containment cannot exist the mount is no trust boundary — while a
  // REFUSAL (a symlinked `.qwen/tmp`, a root that vanished mid-check) names
  // precisely a directory no host-side command may resolve through. Reading
  // the refusal as "outside any temp dir" inverted the gate's fail
  // direction, measured end-to-end with a symlinked `.qwen/tmp`.
  //
  // 日本語
  // 表記上は「内側」かつマウントが null、の組み合わせでは null の「種類」が必要
  // （`mountNullKind` 参照）: マウント不能な表記は沈黙する——隔離が成立しない場所では
  // マウントは信頼境界ではない——一方、拒否（シンボリックリンクされた `.qwen/tmp`、
  // チェック中に消えたルート）は、どのホスト側コマンドも経由して解決してはならない
  // ディレクトリをまさに指している。拒否を「どの一時ディレクトリの外」と読むとゲートの
  // 失敗方向が反転する。シンボリックリンクされた `.qwen/tmp` でエンドツーエンドに計測済み。
  const root = mountRoot(cwd);
  if (root === null) {
    if (mountNullKind(cwd) !== 'refused') return null;
    return (
      `${cwd}: the path is inside the review temp dir by spelling, but no ` +
      `mount root answered for it — a redirect or a root that vanished ` +
      `mid-check refused it, so where a command run from here would land ` +
      `is unmeasured`
    );
  }
  if (!existsSync(cwd)) {
    // Inside the same spelling, a launch directory that is not there is the
    // rename attack, not "no objection": `mv .qwen .qwen-real` from inside
    // the outer mount leaves the stale spelling matching lexically while
    // `mountRootFor` stops answering, and the next call at the re-stood-up
    // spelling must be judged fresh, never inherited. Outside the spelling
    // nothing changed: absence stays the caller's own error path.
    // 同じ表記の内側で、起動ディレクトリが存在しないのは rename 攻撃であって「異議なし」
    // ではない: 外側マウントの中から `mv .qwen .qwen-real` すると、古い表記は字句上
    // 一致したまま `mountRootFor` が答えなくなり、作り直された表記での次の呼び出しは
    // 継承ではなく新たに判定されねばならない。表記の外側では何も変わらない: 不在は
    // 呼び出し元自身のエラー経路のまま。
    if (!insideReviewTmpLexically(cwd)) return null;
    return (
      `${cwd}: no directory exists at this spelling inside the review temp ` +
      `dir — an ancestor was renamed out from under it, so where a command ` +
      `run from here would land is unmeasured`
    );
  }
  const target = resolvedGitDir(cwd);
  if (target.value === null) {
    // Not a repository from here at all — the caller's own error path owns
    // that, and refusing would answer a question nobody asked. Any OTHER null
    // is git not answering, and "could not be run" is not "no objection": the
    // command this gates resolves through a pointer nobody judged.
    // ここからはそもそもリポジトリではない——それは呼び出し元自身のエラー経路が扱い、
    // 拒否すると誰も問うていない問いに答えることになる。それ以外の null は git が答え
    // なかったということで、「実行できなかった」は「異議なし」ではない: このゲートが
    // 守るコマンドは、誰も判定していないポインタを経由して解決されてしまう。
    return target.notARepository
      ? null
      : `${cwd}: git could not resolve its own git dir, so where a command run from here would land is unmeasured`;
  }
  // The tree the resolved entry must OWN, as git itself answers it. `cwd`
  // may be any subdirectory of the checkout, so the owner cannot be compared
  // against `cwd` — and comparing loosely (the owner an ANCESTOR of `cwd`)
  // admitted a gitfile borrowing the ENCLOSING review worktree's admin entry
  // in the nested geometry, after which every command here measured the
  // outer tree's index. `--show-toplevel` prints the tree the gitfile sits
  // in even through a borrowed entry (measured), which is the one answer the
  // borrow cannot bring into agreement with the entry's own backpointer.
  //
  // 日本語
  // 解決されたエントリが「所有」すべきツリーを、git 自身の答えとして得る。`cwd` は
  // チェックアウトの任意のサブディレクトリであり得るので、所有者を `cwd` と比較する
  // ことはできない——そして緩く比較する（所有者が `cwd` の祖先であればよい）と、入れ子
  // 配置で囲む側のレビュー用ワークツリーの管理エントリを借用した gitfile を許可し、以降
  // ここでのすべてのコマンドが外側ツリーのインデックスを計測していた。
  // `--show-toplevel` は借用エントリ経由でも gitfile のあるツリーを出力する（計測済み）。
  // これは借用側がエントリ自身の逆ポインタと一致させることのできない唯一の答えである。
  const toplevel = revParse(cwd, '--show-toplevel');
  if (toplevel.value === null) {
    // The repository answered --absolute-git-dir but not this — a bare repo,
    // a cwd inside `.git`. No tree owns those, so no tree's pointer is
    // certified either: fail closed, as with the git-dir question above.
    // リポジトリは --absolute-git-dir には答えたがこちらには答えなかった——bare
    // リポジトリや、`.git` 内の cwd。それらを所有するツリーはないので、どのツリーの
    // ポインタも認証されない: 上の git-dir の問いと同様にフェイルクローズする。
    return `${cwd}: git could not resolve its own top-level directory, so where a command run from here would land is unmeasured`;
  }
  const why = untrustedPointer(cwd, target.value, toplevel.value, root);
  return why === null ? null : `${cwd} ${why}`;
}

/**
 * Why a tree's own gitfile cannot be trusted to resolve a host-side git command.
 *
 * Returns a refusal, or null when there is nothing to police. Every host-side
 * git command resolves the repository through the `.git` of the tree it runs
 * in, and for every tree this pipeline builds that `.git` sits inside the
 * directory the sandbox mounts read-write. Two shapes reach a planted
 * repository from there, and both end in a `filter.<x>` command running on the
 * host:
 *
 * - the gitfile rewritten to an admin entry planted under the same mount, and
 * - the gitfile REPLACED by a `.git` directory, which is a repository of the
 *   writer's own and skips every identity gate written for the gitfile shape.
 *
 * Neither is a shape the pipeline creates under the mount — its trees come
 * from `git worktree add`, which writes a gitfile pointing at
 * `<repo>/.git/worktrees/` — so refusing both costs nothing. Outside a mount
 * this says nothing at all: a plain checkout's `.git` IS a directory, and
 * refusing that would refuse every ordinary repository.
 *
 * WHERE IT IS ASKED — kept as a list because this gate was first added one
 * call site at a time, and a class closed call site by call site re-opens at
 * the next call site somebody adds:
 *
 * - writes: `scratch-tree`'s reuse, rebuild and standalone build (the last
 *   certifies the head it read through the review worktree's own gitfile),
 *   `base-tree`, `test-efficacy`'s probe-tree restore and worktree creation;
 * - reads that the pipeline later TREATS as fact: `worktreeResidue` (below,
 *   inline, because `status` refreshes the index and a refresh runs the clean
 *   filter), `comment-status`'s code probes, `repo-context`'s merge-base
 *   identity reads, and `--resume`'s pre-flight;
 * - launch directories rather than trees, via `untrustedRepositoryFrom`:
 *   `fetch-pr` before its stale sweep, `captureLocalDiff` before its first
 *   `rev-parse`.
 *
 * What it does NOT close: the TOCTOU window between this answer and the
 * command that uses it (`scratch-tree` documents the same residual), and
 * nothing at all where containment cannot exist — Windows, where
 * `mountRootFor` refuses every absolute path because a drive letter is a
 * colon. `host-execution.canary.test.ts` holds the property for the routes
 * above as one test, with a live plant as its oracle.
 *
 * 日本語
 * ツリー自身の gitfile を、ホスト側 git コマンドの解決に信頼できない理由。
 *
 * 拒否理由を返し、取り締まる対象がなければ null。ホスト側の git コマンドはすべて、
 * 実行するツリーの `.git` を通じてリポジトリを解決する。そしてパイプラインが作る全ツリーで
 * その `.git` は、サンドボックスが読み書き可能でマウントするディレクトリの内側にある。
 * そこから仕込まれたリポジトリへ到達する形は 2 つあり、どちらもホスト上で
 * `filter.<x>` コマンドが実行される結果になる:
 *
 * - gitfile を、同じマウント下に仕込んだ管理エントリへ書き換える。
 * - gitfile を `.git` ディレクトリに「置き換える」。これは書き込み者自身のリポジトリで、
 *   gitfile 形式向けに書かれたすべての同一性ゲートをすり抜ける。
 *
 * どちらもパイプラインがマウント下に作る形ではない——ツリーは `git worktree add` から
 * 作られ、それは `<repo>/.git/worktrees/` を指す gitfile を書く——ので、両方拒否しても
 * 失うものはない。マウントの外ではこれは一切何も言わない: 通常のチェックアウトの `.git` は
 * ディレクトリであり、それを拒否するとすべての普通のリポジトリを拒否することになる。
 *
 * 「どこで問われるか」——一覧として残すのは、このゲートが最初は呼び出し箇所ごとに 1 つずつ
 * 追加されたからで、呼び出し箇所ごとに塞いだ種類の穴は、誰かが次に追加する呼び出し箇所で
 * 再び開く:
 *
 * - 書き込み: `scratch-tree` の再利用・再構築・スタンドアロン構築（最後のものはレビュー用
 *   ワークツリー自身の gitfile 経由で読んだ head を認証する）、`base-tree`、
 *   `test-efficacy` のプローブツリー復元とワークツリー作成。
 * - パイプラインが後で事実として扱う読み取り: `worktreeResidue`（下記、インラインで。
 *   `status` はインデックスを更新し、更新は clean フィルタを実行するため）、
 *   `comment-status` のコードプローブ、`repo-context` の merge-base 同一性の読み取り、
 *   `--resume` の事前チェック。
 * - ツリーではなく起動ディレクトリ（`untrustedRepositoryFrom` 経由）: 古いツリー掃除前の
 *   `fetch-pr`、最初の `rev-parse` 前の `captureLocalDiff`。
 *
 * これが塞がないもの: この答えとそれを使うコマンドの間の TOCTOU（検査時と使用時の差）
 * の窓（`scratch-tree` も同じ残余リスクを記載している）、そして隔離が成立しない場所では
 * 何も——Windows では、ドライブレターがコロンなので `mountRootFor` がすべての絶対パスを
 * 拒否する。`host-execution.canary.test.ts` が、上記の経路についてこの性質を、実際に
 * 仕込んだものを判定基準（oracle）とする 1 つのテストで保持している。
 */
export function untrustedGitfile(
  tree: string,
  // Defaulted, but still injectable: the tests drive the judgement with a
  // fixture's own root, and `sandboxed-exec` — which used to own
  // `mountRootFor` — reaches it from here now, so no import cycle stands in
  // the way of a default any more.
  // デフォルト付きだが差し替え可能: テストはフィクスチャ自身のルートで判定を動かす。
  // そして以前 `mountRootFor` を所有していた `sandboxed-exec` は今やここからそれを
  // 参照するので、デフォルト値を妨げる import の循環はもう存在しない。
  mountRoot: (cwd: string) => string | null = mountRootFor,
): string | null {
  // No tree, no pointer, nothing to resolve through — and callers reach this
  // with a path that may not exist yet (`--resume` asks about a worktree
  // before deciding whether to build one). Absence is their question, not
  // this one's; answering it here refused every ordinary resume.
  // ツリーがなければポインタもなく、経由して解決するものもない——呼び出し元はまだ存在
  // しないかもしれないパスでここに来る（`--resume` はワークツリーを作るかどうか決める前に
  // それについて問う）。不在は呼び出し元の問いであってこの関数の問いではない。ここで
  // 答えると普通の resume がすべて拒否されていた。
  if (!existsSync(tree)) return null;
  const root = mountRoot(tree);
  if (root === null) {
    // The tree IS there and its spelling is inside the review temp dir, yet
    // no mount root answered: which null that is decides the answer (see
    // `mountNullKind`). An UNMOUNTABLE spelling — Windows, a colon-bearing
    // checkout — stays silent: containment cannot exist there, so the mount
    // is no trust boundary and there is nothing to police. A REFUSAL — a
    // redirect, a root that vanished mid-check — is not "nothing to police":
    // those are exactly the shapes a host-side command must not resolve
    // through. Outside the spelling, null really does mean there is no
    // writable surface for this question to be about.
    //
    // 日本語
    // ツリーは存在し、その表記はレビュー用一時ディレクトリの内側なのに、マウントルートが
    // 答えなかった: それがどの null かで答えが決まる（`mountNullKind` 参照）。マウント
    // 不能な表記——Windows、コロンを含むチェックアウト——は沈黙: 隔離が成立しないので
    // マウントは信頼境界ではなく、取り締まる対象はない。拒否——リダイレクト、チェック中に
    // 消えたルート——は「取り締まる対象なし」ではない: それらはまさにホスト側コマンドが
    // 経由して解決してはならない形だ。表記の外では、null は本当にこの問いの対象となる
    // 書き込み可能な面がないことを意味する。
    if (mountNullKind(tree) !== 'refused') return null;
    return (
      `${tree}: the path is inside the review temp dir by spelling, but no ` +
      `mount root answered for it — a redirect or a root that vanished ` +
      `mid-check refused it, so where a command through its .git would land ` +
      `is unmeasured`
    );
  }
  // 【補足】ここからはマウント内のツリー。`.git` が通常ファイル（gitfile）であることを
  // lstat（リンクを辿らない stat）で確認し、存在しない・ディレクトリ・シンボリックリンク
  // なら拒否する。その後 git に git dir を聞き、untrustedPointer で 3 つの問いを判定する。
  const dotGit = join(tree, '.git');
  let stat;
  try {
    stat = lstatSync(dotGit);
  } catch {
    return `${tree} has no .git to resolve`;
  }
  if (!stat.isFile()) {
    return `${tree}'s .git is not the gitfile the pipeline created, and the tree is inside the review temp dir`;
  }
  // The repository git itself would use — see `resolvedGitDir` for why the
  // pointer is not parsed here.
  // git 自身が使うであろうリポジトリ——ここでポインタを解析しない理由は
  // `resolvedGitDir` を参照。
  const target = resolvedGitDir(tree);
  if (target.value === null) {
    return `${tree}: git could not resolve its own git dir`;
  }
  const why = untrustedPointer(tree, target.value, tree, root);
  return why === null ? null : `${tree} ${why}`;
}

/**
 * Whether a linked worktree's admin entry sits where reviewed code can write it.
 *
 * The gitfile inside a pipeline tree cannot move — git requires `<tree>/.git` —
 * and that tree is inside the directory the sandbox bind-mounts read-write, so
 * containerized code (and, before the sandbox, any code the review ran) can
 * rewrite it to `gitdir: <a directory it planted under the same mount>`. Put a
 * `config` carrying `filter.<x>.smudge` in that directory and the next
 * HOST-side `git checkout` executes it — out of the container, as the review
 * user, on CI with the runner's tokens.
 *
 * The identity gates that already exist do not catch this, and cannot: the
 * planted directory's own backpointer round-trips because the same writer
 * chose it, `--show-toplevel` still prints the tree the gitfile sits in, and
 * no symlink is involved anywhere. Asking git for the common dir does not help
 * either — that answer is resolved THROUGH the rewritten gitfile, so it comes
 * from the same hand.
 *
 * The question that does have an honest answer is about location, not
 * content: a real linked worktree's admin entry lives under
 * `<repo>/.git/worktrees/`, which is outside the mounted directory; a planted
 * one has to be inside it, because that is the only place the writer can
 * reach. So refuse an admin entry that resolves inside the review temp dir,
 * and let every other check stand as it is.
 *
 * `root` is the caller's ONE observation of the mount root, threaded through
 * rather than re-asked: a re-ask can answer differently than the entrance's
 * ask — the outer mount's writer flips it mid-gate — and a re-asked null read
 * as "nothing to police" here admitted a location the entrance had just
 * refused. A null threaded in means the entrance saw no root: outside any
 * temp dir, or where containment cannot exist, there is nothing to police —
 * but a REFUSED root (`mountNullKind`) is the redirect the entrance failed
 * closed on, and this question fails closed with it.
 *
 * 日本語
 * リンクされたワークツリーの管理エントリが、レビュー対象コードの書き込める場所にあるか。
 *
 * パイプラインのツリー内の gitfile は動かせない——git は `<tree>/.git` を要求する——そして
 * そのツリーはサンドボックスが読み書き可能でバインドマウントするディレクトリの内側にある
 * ので、コンテナ化されたコード（サンドボックス以前ならレビューが実行した任意のコード）は
 * それを `gitdir: <同じマウント下に仕込んだディレクトリ>` へ書き換えられる。そのディレクトリに
 * `filter.<x>.smudge` を含む `config` を置けば、次のホスト側 `git checkout` がそれを実行する
 * ——コンテナの外で、レビューユーザーとして、CI ならランナーのトークン付きで。
 *
 * 既存の同一性ゲートはこれを捕まえないし、捕まえられない: 仕込まれたディレクトリの
 * 逆ポインタは同じ書き込み者が選んだので往復確認を通り、`--show-toplevel` は依然として
 * gitfile のあるツリーを出力し、シンボリックリンクはどこにも関与しない。git に共通
 * ディレクトリを聞いても役に立たない——その答えは書き換えられた gitfile を「経由して」
 * 解決されるので、同じ手から来る。
 *
 * 正直な答えがある問いは中身ではなく位置についてのもの: 本物のリンクされたワークツリーの
 * 管理エントリは `<repo>/.git/worktrees/` の下、つまりマウントされたディレクトリの外にある。
 * 仕込まれたものは内側にあるしかない。書き込み者が届くのはそこだけだからだ。だから
 * レビュー用一時ディレクトリの内側に解決される管理エントリを拒否し、他のチェックは
 * そのまま残す。
 *
 * `root` は呼び出し元による「1 回きりの」マウントルートの観測で、聞き直さずに引き回す:
 * 聞き直すと入口での問い合わせと違う答えになり得る——外側マウントの書き込み者がゲート
 * 途中で反転させる——そして聞き直した null をここで「取り締まる対象なし」と読むと、入口が
 * 拒否したばかりの位置を許可していた。引き回された null は入口がルートを見なかったことを
 * 意味する: どの一時ディレクトリの外か、隔離が成立しない場所なら取り締まる対象はない——
 * だが拒否されたルート（`mountNullKind`）は入口がフェイルクローズしたリダイレクトであり、
 * この問いも一緒にフェイルクローズする。
 *
 * 【補足】戻り値 true =「内側にある（＝信頼しない）」。解決不能時も true（拒否側）を返す。
 */
export function adminEntryInsideReviewTmp(
  gitDir: string,
  root: string | null,
  tree: string,
): boolean {
  if (root === null) return mountNullKind(tree) === 'refused';
  let real: string;
  let realRoot: string;
  try {
    // `.native`, because the comparison below is a string comparison and this
    // is what decides which strings it gets. Node's JS `realpathSync` resolves
    // links in userspace and hands back the spelling it was ASKED for whenever
    // the lookup succeeded — on a case-insensitive filesystem (default macOS
    // APFS, a host this pipeline supports) a planted entry spelled with
    // different case resolves INSIDE the mount and compares OUTSIDE it. The
    // native call asks the operating system for the stored name, so both sides
    // arrive spelled the way the filesystem actually holds them.
    // `.native` when it is there, plain otherwise. The native call is what
    // makes the comparison below case-correct (see above), but a suite that
    // mocks `node:fs.realpathSync` as a bare `vi.fn` has no `.native` on it,
    // and reaching through it threw a TypeError straight into the fail-closed
    // catch — refusing every worktree creation in any checkout that happens to
    // sit under `.qwen/tmp`.
    //
    // 日本語
    // `.native` を使うのは、下の比較が文字列比較で、これがどの文字列を得るかを決める
    // から。Node の JS 版 `realpathSync` はユーザー空間でリンクを解決し、検索が成功した
    // ときは「問われた」表記をそのまま返す——大文字小文字を区別しないファイルシステム
    // （デフォルトの macOS APFS。このパイプラインがサポートするホスト）では、大文字小文字を
    // 変えて表記した仕込みエントリはマウントの「内側」に解決されつつ、比較では「外側」に
    // なる。ネイティブ呼び出しは OS に保存された名前を問うので、両辺がファイルシステムの
    // 実際の保持どおりの表記で揃う。
    // `.native` があればそれを、なければ通常版を使う。ネイティブ呼び出しが下の比較を
    // 大文字小文字に関して正しくする（上記）が、`node:fs.realpathSync` を素の `vi.fn` で
    // モックしたテストスイートには `.native` がなく、それを参照すると TypeError がそのまま
    // フェイルクローズの catch に飛び込み、たまたま `.qwen/tmp` 配下にあるチェックアウトで
    // すべてのワークツリー作成を拒否していた。
    const canonical = realpathSync.native ?? realpathSync;
    real = canonical(resolve(gitDir));
    realRoot = canonical(root);
  } catch {
    // Unresolvable is not a licence to proceed: the caller's other gates
    // report it, and answering "not inside" here would be a guess.
    // 解決できないことは先へ進む許可ではない: 呼び出し元の他のゲートがそれを報告し、
    // ここで「内側ではない」と答えるのは当て推量になる。
    return true;
  }
  // `isSubpath`, not a hand-rolled prefix test. The first cut was hand-rolled
  // and failed open at both boundaries of the question it was asking: an entry
  // whose realpath IS the mount root produced an empty relative path and was
  // read as "outside" — while the root is exactly as writable as anything
  // under it — and a direct child legitimately named `..evil-git` produced a
  // relative path starting with `..`, which the prefix test read as an escape.
  // Both are places a planted entry can sit, and both are why path containment
  // belongs in one tested helper rather than in each caller's arithmetic.
  //
  // And judged against the OUTERMOST review temp root on that path, not the
  // one the mount was cut at. `mountRootFor` takes the deepest `.qwen/tmp`
  // deliberately — the first occurrence would widen the MOUNT to the outer
  // temp dir and pull `<repo>/.git` and every sibling checkout into the
  // container — but "which directory may a container have been given
  // read-write" and "where may reviewed code already have written" are not the
  // same question. In the nested geometry `mountRootFor` documents, the OUTER
  // review's containerized phase held the outer `.qwen/tmp` read-write, so an
  // admin entry planted one layer up sits outside the inner root and inside a
  // writable surface all the same — and judging only against the inner root
  // admitted it, after which the very `worktree add` this gate protects ran
  // the planted filter.
  //
  // Widening costs the honest layouts nothing, because git does not put a
  // linked worktree's admin entry beside its tree: `worktree add` run from
  // INSIDE a linked worktree still writes its entry under the MAIN
  // repository's `.git/worktrees/`, which is outside every layer's
  // `.qwen/tmp` rather than merely outside the deepest. What it does refuse is
  // a repository whose own `.git` lives under a review temp dir — a checkout
  // cloned into one. Nothing this pipeline builds has that shape (every tree
  // it makes is a linked worktree), and a repository sitting inside the
  // directory reviewed code is handed read-write is not one a host-side write
  // should resolve through anyway.
  //
  // 日本語
  // 手書きの前方一致テストではなく `isSubpath` を使う。最初の実装は手書きで、問うている
  // 問いの両方の境界でフェイルオープンしていた: realpath がマウントルート「そのもの」で
  // あるエントリは空の相対パスになり「外側」と読まれた——ルートはその配下と同じく書き
  // 込み可能なのに——そして正当に `..evil-git` と名付けられた直下の子は `..` で始まる相対
  // パスになり、前方一致テストはそれを脱出と読んだ。どちらも仕込みエントリが置ける場所で
  // あり、だからパスの包含判定は各呼び出し元の計算ではなく、テスト済みの 1 つのヘルパーに
  // 属する。
  //
  // そして、マウントを切り出したルートではなく、そのパス上の「最も外側の」レビュー用
  // 一時ルートに対して判定する。`mountRootFor` は意図的に最も深い `.qwen/tmp` を取る——
  // 最初の出現を使うとマウントが外側の一時ディレクトリまで広がり、`<repo>/.git` と
  // すべての兄弟チェックアウトをコンテナに取り込んでしまう——が、「コンテナにどの
  // ディレクトリが読み書き可能で与えられ得たか」と「レビュー対象コードがどこにすでに
  // 書き込み得たか」は同じ問いではない。`mountRootFor` が説明する入れ子配置では、外側の
  // レビューのコンテナ化フェーズが外側の `.qwen/tmp` を読み書き可能で保持していたので、
  // 1 階層上に仕込まれた管理エントリは内側ルートの外にありながら書き込み可能な面の内側に
  // ある——内側ルートに対してだけ判定するとそれを許可し、このゲートが守るまさにその
  // `worktree add` が仕込まれたフィルタを実行していた。
  //
  // 拡張しても正直なレイアウトは何も失わない。git はリンクされたワークツリーの管理
  // エントリをツリーの横に置かないからだ: リンクされたワークツリーの「中から」実行した
  // `worktree add` でも、エントリは「メイン」リポジトリの `.git/worktrees/` の下に書かれ、
  // それは最も深い層だけでなくすべての層の `.qwen/tmp` の外にある。拒否されるのは、
  // 自身の `.git` がレビュー用一時ディレクトリ配下にあるリポジトリ——その中に clone された
  // チェックアウト——である。パイプラインが作るものにその形はなく（作るツリーはすべて
  // リンクされたワークツリー）、レビュー対象コードに読み書き可能で渡されるディレクトリの
  // 中にあるリポジトリは、そもそもホスト側の書き込みが経由して解決すべきものではない。
  return isSubpath(outermostReviewTmpRoot(realRoot), real);
}

/**
 * The shallowest review temp root on a canonical review temp root's own path.
 *
 * `mountRootFor` already cut at the DEEPEST `.qwen/tmp`, so the string handed
 * in ends at one; any earlier occurrence in it is an enclosing review's temp
 * dir, and the shallowest is the widest writable surface this tree sits in.
 * Because the layers nest, the outermost alone answers for all of them — an
 * entry inside any inner layer is inside this one too.
 *
 * Lexical on purpose: the input is already canonical (`adminEntryInsideReviewTmp`
 * realpaths it before asking), so there is no link left to resolve, and a
 * separator-delimited marker cannot match half a path component. A root with
 * no `.qwen/tmp` inside it — an injected mount in a fixture — comes back
 * unchanged, so the judgement is never widened past what was handed in.
 *
 * 日本語
 * 正規化済みのレビュー用一時ルート自身のパス上にある、最も浅いレビュー用一時ルート。
 *
 * `mountRootFor` はすでに最も深い `.qwen/tmp` で切っているので、渡される文字列はその
 * 1 つで終わる。それより前の出現はすべて囲む側のレビューの一時ディレクトリで、最も浅い
 * ものがこのツリーの属する最も広い書き込み可能な面である。層は入れ子なので、最外の
 * ものだけで全層を代表できる——内側のどの層の中にあるエントリも、これの中にある。
 *
 * 意図的に字句的: 入力はすでに正規化済み（`adminEntryInsideReviewTmp` が問う前に realpath
 * している）なので解決すべきリンクは残っておらず、区切り文字で区切られたマーカーが
 * パス要素の半分に一致することはない。`.qwen/tmp` を含まないルート——フィクスチャで
 * 注入されたマウント——はそのまま返るので、判定が渡されたもの以上に広がることはない。
 *
 * 【補足】例: `/a/.qwen/tmp/review-pr-1/.qwen/tmp` → `/a/.qwen/tmp`（`indexOf` で最初の出現を使う）。
 */
function outermostReviewTmpRoot(root: string): string {
  const marker = `${sep}${REVIEW_TMP_DIR}${sep}`;
  const at = root.indexOf(marker);
  return at < 0 ? root : root.slice(0, at + marker.length - 1);
}

/**
 * The first symlink at or above `dir`, or null when every component is real.
 *
 * The walk STOPS at `stopAt` — the checkout — and does not climb through it.
 * Components above the repository are the user's own filesystem layout, not
 * anything a probe can plant: `/var` is a symlink on every macOS box, so a
 * walk to `/` refuses every sweep there while reporting that it found a
 * redirect. What this looks for is a link inside the tree the pipeline owns,
 * which is where a probe can put one.
 *
 * 日本語
 * `dir` 自身またはその上位で最初に見つかったシンボリックリンク。すべての要素が実体なら null。
 *
 * 走査は `stopAt`——チェックアウト——で「止まり」、それを越えて登らない。リポジトリより
 * 上の要素はユーザー自身のファイルシステムレイアウトで、プローブが仕込めるものでは
 * ない: どの macOS でも `/var` はシンボリックリンクなので、`/` まで走査するとそこでの
 * すべてのスイープを「リダイレクトを見つけた」と報告して拒否してしまう。これが探すのは、
 * パイプラインが所有するツリーの内側のリンク——プローブが置ける場所——である。
 *
 * 【補足】呼び出し元: 本ファイルの mountRootVerdict / untrustedPointer / worktreeResidue、
 * および ../cleanup.ts、../fetch-pr.ts、../scratch-tree.ts、./git.ts、
 * ../../autofix-pr/worktree.ts など多数。
 */
export function redirectedAncestor(
  dir: string,
  stopAt: string = process.cwd(),
): string | null {
  try {
    // Canonical on BOTH sides of the stop test, and only there: `process.cwd()`
    // reports the resolved path while a caller's string may not (`/var` vs
    // `/private/var` on macOS is the everyday case), so a literal comparison
    // never matches and the walk climbs past the checkout into exactly the
    // system links this is not about. The symlink test above it stays lstat —
    // canonicalising THAT would resolve away the thing being looked for.
    // Where the stop is no ancestor of the walk's path neither stop test
    // fires and the walk lstats every component up to the filesystem root.
    //
    // 日本語
    // 停止判定の「両辺」を正規化し、それはそこだけで行う: `process.cwd()` は解決済みの
    // パスを返すが、呼び出し元の文字列はそうとは限らない（macOS の `/var` 対
    // `/private/var` が日常的な例）ので、文字どおりの比較は一致せず、走査はチェック
    // アウトを越えてまさに対象外のシステムリンクまで登ってしまう。その上のシンボリック
    // リンク判定は lstat のまま——そこを正規化すると探している当のものを解決して消して
    // しまう。停止点が走査パスの祖先でない場合はどちらの停止判定も成立せず、走査は
    // ファイルシステムのルートまですべての要素を lstat する。
    const stop = resolve(stopAt);
    let stopReal = stop;
    try {
      stopReal = realpathSync(stopAt);
    } catch {
      // Unresolvable: the literal comparison below is the whole stop test.
      // 解決不能: 下の文字どおりの比較だけが停止判定になる。
    }
    for (let cur = resolve(dir); ; cur = dirname(cur)) {
      let isLink: boolean;
      try {
        isLink = lstatSync(cur).isSymbolicLink();
      } catch {
        // A component that does not EXIST — an ancestor's link target lacks
        // the rest of the path — throws here, and swallowing that at the
        // outer catch used to end the walk with the link itself un-lstat'd:
        // `.qwen` pointing at a directory with no `tmp` inside read as
        // "nothing redirects this" while every path built under it lands in
        // the link's target. Keep walking: the link is what this looks for.
        // 存在しない要素——祖先のリンク先にパスの残りがない——はここで例外を投げ、
        // 以前は外側の catch で握りつぶして、リンク自体を lstat しないまま走査を終えて
        // いた: 中に `tmp` のないディレクトリを指す `.qwen` が「何もリダイレクトして
        // いない」と読まれ、その下に組み立てたパスはすべてリンク先に着地していた。
        // 走査を続ける: リンクこそが探している対象だ。
        isLink = false;
      }
      if (isLink) return cur;
      if (cur === stop) return null;
      try {
        if (realpathSync(cur) === stopReal) return null;
      } catch {
        // A component that does not resolve is not the checkout; keep walking.
        // 解決できない要素はチェックアウトではない。走査を続ける。
      }
      // `dir` was not under `stopAt` at all: nothing this owns is above it.
      // `dir` はそもそも `stopAt` の下になかった: その上に自分の所有物はない。
      if (dirname(cur) === cur) return null;
    }
  } catch {
    // A path that does not resolve has nothing above it to redirect through;
    // the caller's own absent-path handling answers that case.
    // 解決できないパスには、経由してリダイレクトされる上位がない。そのケースは
    // 呼び出し元自身の「パスが存在しない」処理が答える。
    return null;
  }
}

/** Git invocations must resolve the tree they are given, not the caller shell's redirects. （git の呼び出しは、呼び出し元シェルのリダイレクトではなく、渡されたツリーを解決しなければならない） */
// 【補足】このファイル内のほぼすべての spawnSync('git', ...) が `env: sanitizedGitEnv()` を
// 渡す。process.env をコピー（`{ ...process.env }` はスプレッド構文による浅いコピー）し、
// 上の 3 つのリストと番号付きの GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n に該当する変数を
// 大文字小文字を無視して削除し、置換オブジェクトと grafts を無効化する変数を追加して返す。
export function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Case-INSENSITIVE, because Windows env lookup is: `git_dir` and `Git_Dir`
  // reach the child exactly as `GIT_DIR` does, while an exact-case delete on a
  // plain object removes neither. `config/shared-env-keys.ts` — the file this
  // list is modelled on — folds case for this reason, and diverging from the
  // model was an oversight rather than a decision.
  // 大文字小文字を「区別しない」のは、Windows の環境変数参照がそうだから: `git_dir` や
  // `Git_Dir` は `GIT_DIR` とまったく同じように子プロセスに届くが、プレーンオブジェクト
  // に対する大文字小文字一致の delete ではどちらも消えない。このリストの手本である
  // `config/shared-env-keys.ts` はこの理由で大文字小文字を畳み込んでおり、手本から外れて
  // いたのは判断ではなく見落としだった。
  const drop = new Set(
    [...GIT_ENV_REDIRECTS, ...GIT_ENV_CONFIG, ...GIT_ENV_EXEC].map((k) =>
      k.toLowerCase(),
    ),
  );
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (drop.has(lower) || /^git_config_(key|value)_\d+$/.test(lower)) {
      delete env[key];
    }
  }
  // `refs/replace` redirects OBJECT lookup: one `git replace <sha> <evil>` in
  // the common dir — a directory nothing in this pipeline wipes — and every
  // later `worktree add --detach <sha>` and `checkout --detach <sha>` in this
  // pipeline materialises the attacker's tree while `rev-parse <sha>` still
  // answers the original, because rev-parse resolves the ref and the checkout
  // resolves the object. Nothing here wants a replacement object, and the
  // reader the pipeline points at `git show HEAD:` does not either.
  // `refs/replace` はオブジェクトの検索をリダイレクトする: 共通ディレクトリ——この
  // パイプラインが一切消去しないディレクトリ——で `git replace <sha> <evil>` を 1 回
  // 実行するだけで、以降このパイプラインのすべての `worktree add --detach <sha>` と
  // `checkout --detach <sha>` が攻撃者のツリーを実体化する。一方 `rev-parse <sha>` は
  // 元の値を返し続ける。rev-parse は ref を解決し、checkout はオブジェクトを解決する
  // からだ。ここで置換オブジェクトを必要とするものはなく、パイプラインが
  // `git show HEAD:` へ誘導する読み手も必要としない。
  env['GIT_NO_REPLACE_OBJECTS'] = '1';
  // `info/grafts` lies about PARENTS the same way, and git reads it
  // unasked: a line `<commit> <any>` makes `merge-base --is-ancestor`
  // answer yes for a commit that does not build on the other. A path that
  // cannot exist is no grafts at all — and, unlike an empty file such as
  // `/dev/null`, no deprecation hint on stderr either.
  // `info/grafts` は同じように「親」について嘘をつき、git は頼まなくてもそれを読む:
  // `<commit> <any>` という 1 行で、他方の上に構築されていないコミットに対して
  // `merge-base --is-ancestor` が yes と答えるようになる。存在し得ないパスは grafts なしと
  // 同じで——`/dev/null` のような空ファイルと違い——stderr に非推奨の警告も出ない。
  env['GIT_GRAFT_FILE'] = '/dev/null/grafts';
  return env;
}

/** git's own ceiling on nested includes (`MAX_INCLUDE_DEPTH` in config.c). （入れ子の include に対する git 自身の上限。config.c の `MAX_INCLUDE_DEPTH`） */
const MAX_INCLUDE_DEPTH = 10;

/**
 * How many config files the include walk reads before it refuses. The
 * fan-out is the planter's to write — N `include.path` lines are N spawns,
 * and 2 000 of them held the walk for 29 seconds (measured) — and the walk
 * runs before every launch wave. A repository whose repo-local config
 * genuinely fans out past this is a repository this screen reports rather
 * than reads.
 *
 * 日本語
 * include の走査が拒否するまでに読む config ファイルの数。ファンアウト（分岐数）は
 * 仕込む側が書けるもの——N 行の `include.path` は N 回の spawn であり、2,000 行で走査が
 * 29 秒止まった（計測済み）——そして走査は各起動ウェーブの前に毎回実行される。
 * repo ローカル config が本当にこれを超えて分岐するリポジトリは、このスクリーンが
 * 読むのではなく報告する対象になる。
 */
const MAX_INCLUDE_FILES = 64;

/** How many screen hits a refusal message names before it counts the rest. （拒否メッセージが名前を列挙するスクリーン該当数。残りは件数だけ示す） */
const FILTER_SCREEN_NAMED = 12;

/**
 * One read per file: the filter commands it defines and the includes it
 * carries, in file order. `--get-regexp` matches canonical key names, so
 * `includeIf` arrives as `includeif.<cond>.path`.
 *
 * 日本語
 * ファイルごとに 1 回の読み取りで、それが定義するフィルタコマンドと持っている include を
 * ファイル内の順序で取得する。`--get-regexp` は正規化されたキー名に一致するので、
 * `includeIf` は `includeif.<cond>.path` として届く。
 */
const SCREEN_KEYS =
  '^filter\\..*\\.(smudge|clean|process)$|^include\\.path$|^includeif\\..*\\.path$';

/** What `filterCommandsIn` found, and what it could not read. （`filterCommandsIn` が見つけたものと、読めなかったもの） */
export interface FilterScreen {
  /**
   * Every `filter.<name>.smudge|clean|process` key the repo-local config
   * files define, canonical, in discovery order — the names a caller can
   * blank on its own git invocation (`filterBlankEnv`) or refuse on.
   *
   * 日本語
   * repo ローカル config ファイルが定義するすべての `filter.<name>.smudge|clean|process`
   * キー（正規化済み、発見順）——呼び出し元が自分の git 呼び出しで空にできる
   * （`filterBlankEnv`）、あるいは拒否の根拠にできる名前。
   */
  filters: string[];
  /**
   * Every file the walk could NOT read to the bottom, each with its reason:
   * another user's `~user/`, a target that is not a regular file, a parse
   * failure, a nesting past git's limit, a fan-out past this screen's. A
   * filter behind one of these is a filter the caller cannot see and therefore
   * cannot blank — so each is a refusal.
   *
   * 日本語
   * 走査が最後まで読めなかったすべてのファイルと、その理由: 他ユーザーの `~user/`、
   * 通常ファイルでないターゲット、解析失敗、git の上限を超える入れ子、このスクリーンの
   * 上限を超えるファンアウト。これらの奥にあるフィルタは呼び出し元から見えず、したがって
   * 空にできない——だからどれも拒否理由になる。
   */
  unread: string[];
  /**
   * Every include directive whose target DOES NOT EXIST, each named with the
   * directive that reached it. Apart from `unread` because the two answer
   * different questions and one caller needs them apart: git ignores a
   * dangling include, so a checkout reads nothing from it and executes nothing
   * from it, while a file that could not be read is a file that may hold a
   * filter. A caller refusing on `unread` alone still refuses everything it
   * cannot certify, and stops refusing over a config git itself skips.
   *
   * No capability is given up. Whoever can write `include.path` into
   * repo-local config can write `filter.<name>.smudge` into the same file at
   * the same moment, and `filters` sees that; what a dangling-include refusal
   * bought was a race every other gate here already accepts as unclosable.
   * What it cost was every standard CI checkout — `actions/checkout` with
   * persisted credentials writes `includeIf "gitdir:…"` directives whose
   * per-job target file is gone afterwards, and on a persistent runner the
   * directives accumulate in a reused `.git/config`. Measured: two hits, and
   * `filters` empty, on a repository defining no content filter at all.
   *
   * A TOP-LEVEL candidate that does not exist is not recorded here. That is
   * the ordinary "no per-worktree config, no linked worktrees registered" and
   * stays silent, as before.
   *
   * 日本語
   * ターゲットが「存在しない」すべての include 指定と、そこへ到達した指定の名前。
   * `unread` と分けるのは、両者が答える問いが異なり、ある呼び出し元がそれらを区別して
   * 必要とするから: git は宙ぶらりんの include を無視するので、チェックアウトはそこから
   * 何も読まず何も実行しない。一方、読めなかったファイルはフィルタを含み得るファイルだ。
   * `unread` だけで拒否する呼び出し元も、認証できないものはすべて拒否し続け、git 自身が
   * 飛ばす config を理由に拒否することだけをやめる。
   *
   * 能力は何も手放していない。repo ローカル config に `include.path` を書ける者は、同じ
   * 瞬間に同じファイルへ `filter.<name>.smudge` も書けるし、それは `filters` が見つける。
   * 宙ぶらりんの include を拒否して得ていたのは、ここの他のすべてのゲートが塞げないと
   * 受け入れている競合（race）に過ぎない。代わりに失っていたのは標準的な CI の
   * チェックアウトすべて——資格情報を保持する `actions/checkout` は `includeIf "gitdir:…"`
   * 指定を書き、そのジョブ単位のターゲットファイルは後で消える。永続ランナーでは再利用
   * される `.git/config` にその指定が蓄積する。計測: コンテンツフィルタを一切定義しない
   * リポジトリで、該当 2 件、`filters` は空。
   *
   * 「トップレベル」の候補が存在しない場合はここに記録しない。それは通常の「ワークツリー
   * 単位の config なし、リンクされたワークツリーの登録なし」であり、従来どおり沈黙する。
   */
  dangling: string[];
}

/**
 * The repo-local `filter.<name>.smudge|clean|process` commands defined in the
 * config files git reads for a tree whose common dir is `commonDir` and whose
 * admin dir is `gitDir` — followed through every `include.path` and
 * `includeIf.<cond>.path` those files carry — and the files it could not
 * read. Empty on both counts means: every candidate was read to the bottom
 * and none defines a filter command.
 *
 * Two git invocations in this pipeline EXECUTE these — hooks and fsmonitor
 * are blanked by key name, filters cannot be blanked BLIND, because their
 * key carries a name of the planter's choosing. The scratch-tree checkouts
 * run the smudge side of an attributed file; the residue `status` runs the
 * clean side (or the `process` filter that serves both) when a stat-stale
 * attributed file refreshes the index — measured live through the exact
 * residue invocation on git 2.43 and 2.47, and the tree still reported
 * clean. The planting surface is two plain writes into the common dir the
 * scratch-tree report calls shared: `git config filter.evil.clean CMD` and
 * one line appended to `$(git rev-parse --git-path info/attributes)`.
 * discard and cleanup never wipe the common dir, so a filter planted while
 * reviewing one PR fires on every later matching checkout of the user's OWN
 * repository — persistence planted by reviewing a malicious PR, measured
 * live. The local config files are read with `--file` rather than merged
 * config because filters in the user's global config (git-lfs is the common
 * one) are the user's own contract, exactly like any git command they run —
 * while a probe's planting surface is the repo-local files. The state cannot
 * be told apart from a filter the user set deliberately, and cannot be
 * safely wiped, so what the caller does with a hit is the caller's: the
 * scratch-tree checkouts refuse, the residue measurement blanks the names
 * it was handed. And it is a one-shot read of same-user-writable state, like
 * every gate in this file: cost, not closure.
 *
 * Includes are followed by hand because `--file` does not expand them, and
 * an include is the one indirection that delivers every other key: a
 * planter commits `[filter "evil"] clean = …` in an innocuous file and adds
 * one `include.path` line to the repo-local config, and a `--file` read
 * lists the directive while the `status` refresh runs the command
 * (measured). Each target is resolved the way git resolves it — `~/`
 * against `$HOME`, a relative path against the directory of the path git
 * OPENED for the including file (its spelled path, not its realpath: a
 * symlinked `.git/config` includes beside the link, measured), and
 * CONCATENATED rather than normalized, so a `..` in the value is resolved by
 * the kernel through whatever symlink precedes it exactly as git's own open
 * resolves it — a lexical collapse lands on a different file, and because
 * `dangling` is the one answer a checkout caller may drop, filing that other
 * file as missing certifies clean over a payload git really reads (measured)
 * — and read with the same single spawn, recursively, under a visited set
 * keyed by realpath, git's own nesting limit, and this screen's file cap. An
 * `includeIf` is followed whether or not its condition holds today: the
 * screen answers what the file can deliver, not what it delivers this
 * minute. Every spawn runs with the common dir as cwd, so a target that
 * lives outside the repository never makes git discover a repository in a
 * foreign directory (a dangling gitfile there exits 128 — measured — and
 * would read as a file this screen could not read).
 *
 * Bounded like the other planter-sized reads here: the listing's size is
 * the config file's, which is the planter's to write, and past Node's 1 MiB
 * default `spawnSync` answers ENOBUFS with no stdout — a `continue` on that
 * read the file as filter-free while the refresh ran the planted command
 * (measured at 1.01 MiB). So the spawn carries the house `maxBuffer`, and a
 * read that fails for ANY reason lands in `unread`, never in "no filters".
 *
 * Every linked worktree's per-worktree config is a candidate too, not only
 * the two files git reads for THIS tree: the scratch-tree screen runs
 * against the review worktree while the checkout it authorises runs in the
 * SCRATCH tree, whose own `<common>/worktrees/<label>/config.worktree` is
 * honored once `extensions.worktreeConfig` is on — a filter planted there
 * executed during the reset while a narrower screen reported the repository
 * clean. The admin directory is one `readdir`, and a filter in any of these
 * is a plant whichever tree carries it.
 *
 * 日本語
 * 共通ディレクトリが `commonDir`、管理ディレクトリが `gitDir` であるツリーについて git が
 * 読む config ファイル群が定義する、repo ローカルの `filter.<name>.smudge|clean|process`
 * コマンド——それらのファイルが持つすべての `include.path` と `includeIf.<cond>.path` を
 * 辿ったもの——と、読めなかったファイル。両方とも空なら「すべての候補を最後まで読み、
 * どれもフィルタコマンドを定義していない」を意味する。
 *
 * このパイプラインには、これらを「実行する」git 呼び出しが 2 つある——フックと fsmonitor は
 * キー名で無効化できるが、フィルタはキーに仕込む側が選んだ名前が入るので「盲目的に」
 * 無効化できない。スクラッチツリーのチェックアウトは属性付きファイルの smudge 側を実行し、
 * 残留物の `status` は、stat が古くなった属性付きファイルがインデックスを更新するときに
 * clean 側（または両方を担う `process` フィルタ）を実行する——git 2.43 と 2.47 で残留物の
 * 呼び出しそのものを通じて実際に計測し、しかもツリーは clean と報告された。仕込みに必要な
 * のは、スクラッチツリーのレポートが「共有」と呼ぶ共通ディレクトリへの 2 回の普通の
 * 書き込みだけ: `git config filter.evil.clean CMD` と、
 * `$(git rev-parse --git-path info/attributes)` への 1 行追記。discard も cleanup も共通
 * ディレクトリは消去しないので、ある PR のレビュー中に仕込まれたフィルタは、その後ユーザー
 * 「自身の」リポジトリで一致するチェックアウトをするたびに発火する——悪意ある PR の
 * レビューによって仕込まれた永続化（persistence）で、実際に計測済み。ローカル config
 * ファイルはマージ済み config ではなく `--file` で読む。ユーザーのグローバル config の
 * フィルタ（典型は git-lfs）はユーザー自身の契約であり、ユーザーが実行するどの git
 * コマンドとも同じだからだ——一方プローブの仕込み面は repo ローカルのファイルである。
 * この状態はユーザーが意図的に設定したフィルタと区別できず、安全に消去もできないので、
 * 該当時にどうするかは呼び出し元が決める: スクラッチツリーのチェックアウトは拒否し、
 * 残留物の計測は渡された名前を空にする。そしてこれは、このファイルのすべてのゲートと
 * 同じく、同一ユーザーが書き込める状態の 1 回きりの読み取りである: 攻撃コストを上げる
 * ものであって、完全な封鎖ではない。
 *
 * include を手作業で辿るのは、`--file` が展開しないからで、include は他のあらゆるキーを
 * 運べる唯一の間接参照だからだ: 仕込む側は無害に見えるファイルに
 * `[filter "evil"] clean = …` をコミットし、repo ローカル config に `include.path` を 1 行
 * 足す。`--file` の読み取りは指定を列挙するだけだが、`status` の更新はコマンドを実行する
 * （計測済み）。各ターゲットは git と同じ方法で解決する——`~/` は `$HOME` 基準、相対パスは
 * 取り込む側のファイルとして git が「開いた」パスのディレクトリ基準（realpath ではなく
 * 表記どおりのパス: シンボリックリンクされた `.git/config` はリンクの横を include する、
 * 計測済み）、そして正規化せず「連結」する。値の中の `..` は、git 自身の open と同じく
 * 手前のシンボリックリンクを経由してカーネルが解決するからだ——字句的に畳み込むと別の
 * ファイルに着地し、`dangling` はチェックアウトの呼び出し元が捨ててよい唯一の答えなので、
 * その別ファイルを「欠落」と記録すると、git が実際に読むペイロードの上で clean を認証して
 * しまう（計測済み）——そして同じ単一の spawn で再帰的に読み、realpath をキーとする訪問済み
 * 集合、git の入れ子上限、このスクリーンのファイル数上限で制限する。`includeIf` は条件が
 * 今成立するかどうかにかかわらず辿る: スクリーンが答えるのは「そのファイルが今この瞬間に
 * 何を届けるか」ではなく「何を届け得るか」である。すべての spawn は共通ディレクトリを
 * cwd として実行するので、リポジトリ外にあるターゲットのせいで git が無関係な
 * ディレクトリでリポジトリを発見することはない（そこにある宙ぶらりんの gitfile は 128 で
 * 終了し——計測済み——このスクリーンが読めなかったファイルとして扱われてしまう）。
 *
 * ここの他の「仕込む側がサイズを決める」読み取りと同様に上限を設ける: 一覧のサイズは
 * config ファイルのサイズで、それは仕込む側が書ける。Node のデフォルト 1 MiB を超えると
 * `spawnSync` は stdout なしで ENOBUFS を返す——そこで `continue` するとファイルをフィルタ
 * なしと読み、更新は仕込まれたコマンドを実行した（1.01 MiB で計測）。だから spawn には
 * このコードベース標準の `maxBuffer` を付け、理由が何であれ失敗した読み取りは「フィルタ
 * なし」ではなく必ず `unread` に入れる。
 *
 * このツリーのために git が読む 2 ファイルだけでなく、すべてのリンクされたワークツリーの
 * ワークツリー単位 config も候補になる: スクラッチツリーのスクリーンはレビュー用ワーク
 * ツリーに対して実行されるが、それが許可するチェックアウトは「スクラッチ」ツリーで
 * 実行され、そのツリー自身の `<common>/worktrees/<label>/config.worktree` は
 * `extensions.worktreeConfig` が有効なら尊重される——そこに仕込まれたフィルタは、より
 * 狭いスクリーンがリポジトリを clean と報告している間にリセット中に実行された。管理
 * ディレクトリの列挙は `readdir` 1 回で済み、これらのどれにあるフィルタも、どのツリーが
 * 持っていようと仕込みである。
 *
 * 【補足】処理の流れ:
 *   1. 候補 = `<common>/config`、`<gitDir>/config.worktree`、全 `<common>/worktrees/<id>/config.worktree`
 *   2. 各候補を visit(): realpath で重複排除 → 通常ファイル・読み取り可を確認 →
 *      `git config --file <f> -z --get-regexp SCREEN_KEYS` で filter/include キーを取得
 *   3. filter.* キーは filters へ、include 系はターゲットを解決して visit() を再帰呼び出し
 *   4. 読めない/解決不能は unread、ENOENT の include ターゲットは dangling へ
 * 呼び出し元: worktreeResidue（本ファイル）、screenForTree 経由で ../scratch-tree.ts,
 * ../base-tree.ts, test-efficacy 系。
 */
export function filterCommandsIn(
  commonDir: string,
  gitDir: string,
): FilterScreen {
  const candidates = [
    join(commonDir, 'config'),
    join(gitDir, 'config.worktree'),
  ];
  try {
    for (const entry of readdirSync(join(commonDir, 'worktrees'))) {
      candidates.push(join(commonDir, 'worktrees', entry, 'config.worktree'));
    }
  } catch {
    // No linked worktrees registered: the two candidates above are all of it.
    // リンクされたワークツリーの登録なし: 上の 2 候補がすべて。
  }
  const filters = new Set<string>();
  const unread = new Set<string>();
  const dangling = new Set<string>();
  const visited = new Set<string>();
  // `-z`: one `key\nvalue\0` record per hit, so a value holding a newline
  // (a path can) still parses — the key never holds one. Exit 1 is "no key
  // matched"; any other failure, ENOBUFS included, is a file not read.
  // `-z`: 該当ごとに `key\nvalue\0` の 1 レコードになるので、改行を含む値（パスは含み
  // 得る）も解析できる——キーは改行を含まない。終了コード 1 は「一致するキーなし」。
  // それ以外の失敗は ENOBUFS も含めて「読めなかったファイル」。
  // 【補足】戻り値型 `{ records } | { unreadable }` は判別用のユニオン型。呼び出し側は
  // `'unreadable' in r` で分岐し、TypeScript はその分岐内で型を自動的に絞り込む（型ガード）。
  const read = (
    file: string,
  ): { records: Array<[string, string]> } | { unreadable: string } => {
    const r = spawnSync(
      'git',
      ['config', '--file', file, '-z', '--get-regexp', SCREEN_KEYS],
      {
        cwd: commonDir,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: sanitizedGitEnv(),
      },
    );
    if (r.error) {
      return {
        unreadable: (r.error as NodeJS.ErrnoException).code ?? r.error.message,
      };
    }
    if ((r.status !== 0 && r.status !== 1) || typeof r.stdout !== 'string') {
      return { unreadable: `git config exited ${r.status}` };
    }
    const records: Array<[string, string]> = [];
    for (const rec of r.stdout.split('\0')) {
      if (!rec) continue;
      const nl = rec.indexOf('\n');
      records.push(
        nl === -1 ? [rec, ''] : [rec.slice(0, nl), rec.slice(nl + 1)],
      );
    }
    return { records };
  };
  const visit = (file: string, depth: number, via: string | null): void => {
    let real: string;
    try {
      // `.native`, on the spelled path. The JS resolver normalizes `..`
      // lexically before consulting a symlink, so on a raw spelling it throws
      // ENOENT over a file the kernel — and therefore git — resolves fine;
      // measured, `realpathSync` throws where `realpathSync.native` answers the
      // payload. The key still has to be a realpath, so that one file reached
      // by two spellings is read once under `MAX_INCLUDE_FILES`.
      // 表記どおりのパスに対して `.native` を使う。JS 版リゾルバはシンボリックリンクを
      // 調べる前に `..` を字句的に正規化するので、生の表記に対しては、カーネル——したがって
      // git——が問題なく解決するファイルで ENOENT を投げる。計測では `realpathSync` が
      // 投げる場面で `realpathSync.native` はペイロードを返した。それでもキーは realpath で
      // なければならない。2 つの表記で到達した 1 つのファイルを `MAX_INCLUDE_FILES` の
      // 下で 1 回だけ読むためだ。
      real = realpathSync.native(file);
    } catch (e) {
      // A candidate that is not there is the normal case (no per-worktree
      // config, no linked worktrees) and stays silent. An include target that
      // is not there is recorded apart from `unread`, because git ignores it
      // and so does the checkout a caller is about to authorise — see
      // `FilterScreen.dangling` for what refusing on it cost.
      //
      // ENOENT is the ONLY route into that bucket, and the errno is the whole
      // gate: `dangling` is the one answer a caller may drop, so every other
      // failure to resolve has to stay a refusal. `ENAMETOOLONG` is the shape
      // that decides it — a short spelled path whose RESOLVED path exceeds
      // PATH_MAX, where this throws and git still reads the file. `EACCES` and
      // `ELOOP` are not entrances either way, because git fatals 128 on them
      // and the read below refuses too, but they are filed as refusals rather
      // than left to that second gate.
      //
      // 日本語
      // 存在しない候補は通常のケース（ワークツリー単位 config なし、リンクされた
      // ワークツリーなし）で、沈黙する。存在しない include ターゲットは `unread` とは
      // 別に記録する。git はそれを無視し、呼び出し元が許可しようとしているチェック
      // アウトも同様だからだ——それを拒否すると何を失ったかは `FilterScreen.dangling` を参照。
      //
      // そのバケットへの経路は ENOENT「だけ」で、errno がゲートのすべてである:
      // `dangling` は呼び出し元が捨ててよい唯一の答えなので、それ以外の解決失敗はすべて
      // 拒否のままでなければならない。決め手となる形は `ENAMETOOLONG`——表記は短いが
      // 解決後のパスが PATH_MAX を超える場合で、これは例外を投げるのに git はファイルを
      // 読む。`EACCES` と `ELOOP` はどちらにせよ入口にならない（git はそれらで 128 で
      // 致命終了し、下の読み取りも拒否する）が、2 番目のゲートに任せず拒否として記録する。
      if (via !== null) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT') {
          dangling.add(`${via} -> ${file} (missing — git ignores it)`);
        } else {
          unread.add(
            `${via} -> ${file} (could not be resolved: ${code ?? 'unknown'} — not screened)`,
          );
        }
      }
      return;
    }
    if (visited.has(real)) return;
    if (visited.size >= MAX_INCLUDE_FILES) {
      unread.add(
        `${via ?? file} -> ${file} (include fan-out past ${MAX_INCLUDE_FILES} files — not screened)`,
      );
      return;
    }
    visited.add(real);
    // What git would open: a regular file this process can read. Anything
    // else git answers with exit 1 and a `warning: unable to access` —
    // the status of an empty match (measured on a directory target) — so
    // the check is made here, before the read, and refuses.
    // git が開くもの: このプロセスが読める通常ファイル。それ以外には git は終了コード 1 と
    // `warning: unable to access` で答える——空の一致と同じ終了コード（ディレクトリの
    // ターゲットで計測）——ので、読み取りの前にここで確認し、拒否する。
    try {
      if (!statSync(real).isFile()) {
        unread.add(
          `${via ?? file} -> ${file} (not a regular file — not screened)`,
        );
        return;
      }
      accessSync(real, constants.R_OK);
    } catch {
      unread.add(`${via ?? file} -> ${file} (could not be read)`);
      return;
    }
    if (depth > MAX_INCLUDE_DEPTH) {
      unread.add(
        `${via} -> ${file} (nested past git's include limit — not screened)`,
      );
      return;
    }
    // Read by the path git would open, and resolve includes against ITS
    // directory: git resolves a relative include against the path it opened,
    // so a symlinked `.git/config` includes beside the link, not beside the
    // link's target (measured). The realpath is the visited-set key only.
    // git が開くであろうパスで読み、include はそのパスのディレクトリ基準で解決する:
    // git は相対 include を開いたパス基準で解決するので、シンボリックリンクされた
    // `.git/config` はリンク先ではなくリンクの横を include する（計測済み）。realpath は
    // 訪問済み集合のキーとしてだけ使う。
    const r = read(file);
    if ('unreadable' in r) {
      unread.add(`${file} (could not be read: ${r.unreadable})`);
      return;
    }
    for (const [key, value] of r.records) {
      if (key.startsWith('filter.')) {
        filters.add(key);
        continue;
      }
      let target: string;
      if (value.startsWith('~/')) {
        // git expands `~` from $HOME (expand_user_path), not from passwd;
        // the fallback is for an environment with no HOME at all. Concatenated
        // rather than `join`ed, for the reason the relative branch gives.
        // git は `~` を passwd ではなく $HOME から展開する（expand_user_path）。
        // フォールバックは HOME が全くない環境向け。`join` せず連結するのは、相対パスの
        // 分岐で述べる理由による。
        target = `${process.env['HOME'] || homedir()}${sep}${value.slice(2)}`;
      } else if (value.startsWith('~')) {
        unread.add(
          `${key} -> ${value} (another user's home — not resolved here)`,
        );
        continue;
      } else {
        // CONCATENATED, not `resolve()`d and not `join()`d: both collapse `..`
        // lexically, before any symlink is consulted, and git does not. With
        // `<gitdir>/link` a symlink, `include.path = link/../evil.config`
        // reaches a payload ONE LEVEL ABOVE the link's target — the kernel
        // resolves `..` against that target's parent — while a lexical collapse
        // looks for `<gitdir>/evil.config`, finds nothing, and files a file git
        // really reads as missing. Measured against this screen: git's own
        // merged read lists the payload's `filter.evil.smudge` while the
        // collapsed walk answered `filters: []`, and a restore-shaped checkout
        // then executed it on the host. Absolute values pass through
        // unnormalized for the same reason: `resolve()` collapses `..` inside
        // them too.
        //
        // 日本語
        // `resolve()` も `join()` もせず「連結」する: どちらもシンボリックリンクを
        // 調べる前に `..` を字句的に畳み込むが、git はそうしない。`<gitdir>/link` が
        // シンボリックリンクのとき、`include.path = link/../evil.config` はリンク先の
        // 「1 つ上」のペイロードに到達する——カーネルは `..` をリンク先の親に対して解決
        // する——が、字句的に畳み込むと `<gitdir>/evil.config` を探し、何も見つけず、git が
        // 実際に読むファイルを欠落として記録してしまう。このスクリーンに対して計測:
        // git 自身のマージ済み読み取りはペイロードの `filter.evil.smudge` を列挙したのに、
        // 畳み込んだ走査は `filters: []` と答え、復元型のチェックアウトがそれをホスト上で
        // 実行した。絶対パスの値も同じ理由で正規化せずそのまま通す: `resolve()` はその中の
        // `..` も畳み込む。
        target = isAbsolute(value) ? value : `${dirname(file)}${sep}${value}`;
      }
      visit(target, depth + 1, `${key} (in ${file})`);
    }
  };
  for (const candidate of candidates) visit(candidate, 0, null);
  return {
    filters: [...filters],
    unread: [...unread],
    dangling: [...dangling],
  };
}

/**
 * The screen's hits as a refusal message names them: the first few
 * verbatim, the rest counted. A planter can pad the config with thousands
 * of keys, and a message that joined every one of them is its own overflow.
 *
 * 日本語
 * 拒否メッセージに載せる形でのスクリーン該当一覧: 先頭のいくつかはそのまま、残りは件数。
 * 仕込む側は config を何千ものキーで水増しでき、それらをすべて連結したメッセージは
 * それ自体があふれ（overflow）になる。
 */
export function describeFilterScreen(hits: string[]): string {
  const named = hits.slice(0, FILTER_SCREEN_NAMED);
  const rest = hits.length - named.length;
  return rest > 0 ? `${named.join(', ')}, and ${rest} more` : named.join(', ');
}

/**
 * The environment that blanks, for ONE git invocation, every content filter
 * the screen named: `filter.<name>.clean|smudge|process` emptied and
 * `filter.<name>.required` false, so the invocation neither runs the
 * command nor fails for want of it (git-lfs marks its filter required, and
 * an emptied required filter fails the command instead of skipping it —
 * measured). git's convert code skips a filter whose command is empty, so
 * the file's bytes are compared as they are; that is the measurement the
 * residue probe wants — a stat-stale attributed file that differs from its
 * index blob only by the filter is reported, and the note already tells a
 * reader to check a surprising path against `git show HEAD:` first.
 *
 * Through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`, not
 * `-c`: `-c` splits its argument at the FIRST `=`, so a filter a planter
 * named `a=b` cannot be blanked by it, while the env pair carries any name
 * the config parser accepts. Applied over `sanitizedGitEnv()`, which has
 * already dropped whatever pairs the caller's shell exported.
 *
 * 日本語
 * スクリーンが名前を挙げたすべてのコンテンツフィルタを、git の呼び出し「1 回」に限り
 * 無効化する環境変数: `filter.<name>.clean|smudge|process` を空にし、
 * `filter.<name>.required` を false にする。これで呼び出しはコマンドを実行せず、かつ
 * コマンドがないことを理由に失敗もしない（git-lfs はフィルタを required に設定しており、
 * 空にした required フィルタはスキップされずコマンドを失敗させる——計測済み）。git の変換
 * コードはコマンドが空のフィルタをスキップするので、ファイルのバイトはそのまま比較される。
 * それこそ残留物プローブが望む計測である——フィルタ分だけインデックスの blob と異なる、
 * stat が古くなった属性付きファイルは報告され、注記はすでに読み手に「意外なパスはまず
 * `git show HEAD:` と照合せよ」と伝えている。
 *
 * `-c` ではなく `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` を使う: `-c` は
 * 引数を「最初の」`=` で分割するので、仕込む側が `a=b` と名付けたフィルタはそれでは
 * 無効化できないが、環境変数の組なら config パーサが受け付ける任意の名前を運べる。
 * 呼び出し元のシェルがエクスポートした組をすでに落としている `sanitizedGitEnv()` の上に
 * 重ねて適用する。
 *
 * 【補足】例: `['filter.lfs.smudge']` → `GIT_CONFIG_COUNT=4`、`GIT_CONFIG_KEY_0=filter.lfs.clean`、
 * `GIT_CONFIG_VALUE_0=` …、`GIT_CONFIG_KEY_3=filter.lfs.required`、`GIT_CONFIG_VALUE_3=false`。
 * 使い方は `env: { ...sanitizedGitEnv(), ...filterBlankEnv(keys) }`（worktreeResidue 参照）。
 */
export function filterBlankEnv(filterKeys: string[]): NodeJS.ProcessEnv {
  const names = new Set<string>();
  for (const key of filterKeys) {
    const m = /^filter\.(.+)\.(?:smudge|clean|process)$/.exec(key);
    if (m) names.add(m[1]);
  }
  const env: NodeJS.ProcessEnv = {};
  let n = 0;
  for (const name of names) {
    for (const [key, value] of [
      ['clean', ''],
      ['smudge', ''],
      ['process', ''],
      ['required', 'false'],
    ]) {
      env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
      env[`GIT_CONFIG_VALUE_${n}`] = value;
      n++;
    }
  }
  if (n > 0) env['GIT_CONFIG_COUNT'] = String(n);
  return env;
}

/**
 * A discovery that failed is itself a hit, for every caller: a repository
 * whose git dirs cannot be resolved is not one this screen can call
 * filter-free.
 *
 * 日本語
 * 失敗した探索はそれ自体が、どの呼び出し元にとっても「該当」である: git ディレクトリを
 * 解決できないリポジトリを、このスクリーンはフィルタなしと呼べない。
 */
const UNRESOLVED_REPO =
  "the repository's git directories could not be resolved (git rev-parse failed) — not screened";

/**
 * `filterCommandsIn` for a tree path. Discovery is per flag and absolute, as
 * `worktreeResidue`'s is — a combined newline-delimited answer mis-pairs under
 * a directory whose name holds a newline. `null` is the unresolved repository
 * above, which every caller reports rather than reads as clean.
 *
 * 日本語
 * ツリーのパスに対する `filterCommandsIn`。探索はフラグごとに行い絶対パスで得る。
 * `worktreeResidue` と同じ——改行区切りでまとめて答えを得ると、名前に改行を含む
 * ディレクトリの下で組み合わせを取り違える。`null` は上の「解決できないリポジトリ」で、
 * どの呼び出し元も clean と読まずに報告する。
 */
function screenForTree(worktree: string): FilterScreen | null {
  const discover = (flag: string): string | null => {
    const r = spawnSync('git', ['rev-parse', '--path-format=absolute', flag], {
      cwd: worktree,
      encoding: 'utf8',
      env: sanitizedGitEnv(),
    });
    if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
      return null;
    }
    return r.stdout.endsWith('\n') ? r.stdout.slice(0, -1) : r.stdout;
  };
  const commonDir = discover('--git-common-dir');
  const gitDir = discover('--git-dir');
  if (commonDir === null || gitDir === null) return null;
  return filterCommandsIn(commonDir, gitDir);
}

/**
 * The screen flattened for a caller that refuses on ANY hit, a dangling
 * include among them: the scratch-tree command screens the review worktree
 * this way before any checkout.
 *
 * 日本語
 * 宙ぶらりんの include を含め「何か 1 つでも」該当すれば拒否する呼び出し元向けに平坦化した
 * スクリーン: scratch-tree コマンドは、どのチェックアウトよりも前にこの方法でレビュー用
 * ワークツリーを検査する。
 */
export function localFilterCommands(worktree: string): string[] {
  const screen = screenForTree(worktree);
  if (screen === null) return [UNRESOLVED_REPO];
  return [...screen.filters, ...screen.unread, ...screen.dangling];
}

/**
 * The screen for a caller about to AUTHORISE a checkout, which asks a narrower
 * question than "is this repository certifiably filter-free": it asks "will
 * this rewrite execute a command". A dangling include delivers nothing to that
 * checkout, because git skips it, so it is not part of the answer — and
 * refusing on it darkened the whole efficacy phase on every standard CI
 * checkout, where `actions/checkout`'s persisted credentials leave `includeIf`
 * directives whose per-job target is already gone. See `FilterScreen.dangling`
 * for the measurement and for why no capability is given up.
 *
 * Everything else is unchanged: a filter key is a refusal, and so is any file
 * the walk could not read to the bottom, because that is a file that may hold
 * one.
 *
 * Deliberately NOT reached by dropping `includeIf` from `SCREEN_KEYS`, and not
 * by evaluating its condition either. A matching `includeIf.gitdir:` IS
 * honoured by the checkouts this screen authorises, and at the site that
 * creates a probe tree the screen is asked about one worktree while `git
 * worktree add` registers a NEW admin entry under `<common>/worktrees/` — the
 * wildcard form git writes for exactly that case. A condition test matching
 * only the screened tree's own gitdir would therefore re-open the creation
 * path the screen exists to cover. Only the target's existence is asked here;
 * origin-resolution of what a hit came from is #10441.
 *
 * 日本語
 * チェックアウトを「許可」しようとしている呼び出し元向けのスクリーン。こちらは「この
 * リポジトリは確実にフィルタなしか」より狭い問い、「この書き換えはコマンドを実行するか」を
 * 問う。宙ぶらりんの include は git がスキップするのでそのチェックアウトに何も届けず、答えの
 * 一部ではない——それを拒否すると、標準的な CI のチェックアウトすべてで efficacy フェーズ
 * 全体が使えなくなっていた。そこでは `actions/checkout` の保持された資格情報が、ジョブ単位の
 * ターゲットがすでに消えた `includeIf` 指定を残す。計測と、能力を何も手放していない理由は
 * `FilterScreen.dangling` を参照。
 *
 * それ以外は変わらない: フィルタキーは拒否理由であり、走査が最後まで読めなかったファイルも
 * 同様——それはフィルタを含み得るファイルだからだ。
 *
 * `SCREEN_KEYS` から `includeIf` を外すことでも、その条件を評価することでも、意図的に
 * 実現していない。一致する `includeIf.gitdir:` はこのスクリーンが許可するチェックアウトで
 * 尊重され、プローブツリーを作る箇所では、スクリーンは 1 つのワークツリーについて問われる
 * 一方で `git worktree add` は `<common>/worktrees/` の下に「新しい」管理エントリを登録する
 * ——git がまさにそのケースのために書くワイルドカード形式だ。検査対象ツリー自身の gitdir
 * にだけ一致する条件テストは、スクリーンが守るために存在する作成経路を再び開いてしまう。
 * ここで問うのはターゲットの存在だけ。該当がどこから来たかの出所解決は #10441。
 *
 * 【注意: 実装との差異】この JSDoc は内容上 `checkoutFilterCommands`（ファイル後方、
 * `resolvedContentTransformForTree` の後に定義）の説明だが、直後に別の JSDoc が続き、実際には
 * `filterScreenForTree` の前に置かれている。TypeScript/IDE は直近の JSDoc だけを関数に
 * 関連付けるため、このブロックはどの宣言の説明としても表示されない。
 */
/**
 * The unflattened filter screen for a tree, or null when its repository
 * could not be resolved.
 *
 * `checkoutFilterCommands` and `localFilterCommands` flatten this into one
 * list for callers that refuse on any hit. A caller that measures instead —
 * `worktreeResidue`, and base-tree's reuse and post-build checks — needs the
 * halves apart: the `filters` it can BLANK on its own git invocation
 * (`filterBlankEnv`), and the `unread`/`dangling` config it could not see to
 * the bottom and therefore must refuse on.
 *
 * 日本語
 * ツリーに対する平坦化していないフィルタスクリーン。リポジトリを解決できなければ null。
 *
 * `checkoutFilterCommands` と `localFilterCommands` は、何か 1 つでも該当すれば拒否する
 * 呼び出し元向けにこれを 1 つのリストへ平坦化する。拒否ではなく計測する呼び出し元——
 * `worktreeResidue`、および base-tree の再利用時とビルド後のチェック——は 2 つの半分を
 * 分けて必要とする: 自分の git 呼び出しで「無効化」できる `filters`（`filterBlankEnv`）と、
 * 最後まで見通せず、したがって拒否しなければならない `unread`/`dangling` の config。
 */
export function filterScreenForTree(worktree: string): FilterScreen | null {
  return screenForTree(worktree);
}

/**
 * Whether git's FULLY resolved config for this tree — system and global
 * scopes included, which the repo-local screen above deliberately never
 * reads — would transform any tracked file's bytes between disk and blob: a
 * content filter (`filter.<name>.smudge|clean|process`) from ANY scope, or
 * line-ending conversion (`core.autocrlf` / `core.eol`).
 *
 * The one caller is base-tree's `settleCheckoutIndex`, whose blanked
 * measurement spawns read no user config at all (global and system are cut
 * at the source, so a driver the tree's own `.gitattributes` selects cannot
 * run). A filter that lives only in the reviewer's `~/.gitconfig` — git-lfs
 * installed the default way is the common one — still smudged the checkout,
 * so without a settle the blanked measurement compares smudged bytes against
 * the cleaned blob and refuses every such tree. Git itself answers the
 * question, with its own scope and include resolution, so the trigger sees
 * exactly what a checkout would run. Reading config executes nothing.
 *
 * False on any failure: a config git cannot read to the bottom is one the
 * measurement's own screen refuses on (repo-local) or never reads (global
 * and system, cut at the source), and an unsettled tree over one simply
 * keeps its fail-closed answer.
 *
 * 日本語
 * このツリーについて git が「完全に」解決した config——上の repo ローカルのスクリーンが
 * 意図的に読まないシステム・グローバルのスコープを含む——が、追跡ファイルのバイトを
 * ディスクと blob の間で変換するかどうか: 任意のスコープのコンテンツフィルタ
 * （`filter.<name>.smudge|clean|process`）、または改行コード変換
 * （`core.autocrlf` / `core.eol`）。
 *
 * 唯一の呼び出し元は base-tree の `settleCheckoutIndex`。その無効化済み計測の spawn は
 * ユーザー config を一切読まない（グローバルとシステムは元で断たれているので、ツリー
 * 自身の `.gitattributes` が選ぶドライバは実行できない）。レビュアーの `~/.gitconfig` に
 * だけあるフィルタ——標準的な方法でインストールした git-lfs が典型——はそれでも
 * チェックアウトを smudge したので、settle（落ち着かせる処理）がないと、無効化済み計測は
 * smudge 済みのバイトを clean 済みの blob と比較し、そうしたツリーをすべて拒否する。問いには
 * git 自身が自分のスコープと include 解決で答えるので、トリガーはチェックアウトが実行する
 * ものを正確に見る。config の読み取りは何も実行しない。
 *
 * 失敗時は常に false: git が最後まで読めない config は、計測自身のスクリーンが拒否するもの
 * （repo ローカル）か、そもそも読まないもの（グローバルとシステム、元で断たれている）で
 * あり、その上の未 settle のツリーは単にフェイルクローズの答えを保つ。
 */
export function resolvedContentTransformForTree(worktree: string): boolean {
  const r = spawnSync(
    'git',
    [
      'config',
      '--get-regexp',
      '^filter\\..*\\.(smudge|clean|process)$|^core\\.(autocrlf|eol)$',
    ],
    {
      cwd: worktree,
      encoding: 'utf8',
      env: sanitizedGitEnv(),
    },
  );
  // Exit 1 is "no key matched"; a hit is exit 0. Anything else — spawn
  // failure, git's own error — answers false, per the docblock.
  // 終了コード 1 は「一致するキーなし」、該当ありは 0。それ以外——spawn 失敗、git 自身の
  // エラー——は docblock のとおり false を返す。
  if (r.status !== 0 || typeof r.stdout !== 'string') return false;
  // A defined filter transforms whatever its attributes select, so its key
  // alone is a hit; the line-ending keys are hits only at a transforming
  // VALUE — an explicit `autocrlf = false` is the cross-platform default
  // spelled out, and settling over it would cost every such repository the
  // second-long wait for nothing.
  // 定義されたフィルタは属性が選ぶものを何でも変換するので、キーだけで該当とする。
  // 改行コードのキーは「変換する値」のときだけ該当——明示的な `autocrlf = false` は
  // クロスプラットフォームのデフォルトを書き下しただけで、それに対して settle すると
  // そうしたリポジトリすべてに 1 秒程度の無駄な待ちを課すことになる。
  for (const line of r.stdout.split('\n')) {
    const space = line.indexOf(' ');
    const key = (space === -1 ? line : line.slice(0, space)).toLowerCase();
    // A key spelled with no `=` is git's boolean true.
    // `=` なしで書かれたキーは git では真偽値 true。
    const value =
      space === -1
        ? 'true'
        : line
            .slice(space + 1)
            .trim()
            .toLowerCase();
    if (key.startsWith('filter.')) return true;
    if (key === 'core.autocrlf' && (value === 'true' || value === 'input')) {
      return true;
    }
    if (
      key === 'core.eol' &&
      (value === 'crlf' || (value === 'native' && process.platform === 'win32'))
    ) {
      return true;
    }
  }
  return false;
}

// 【補足】チェックアウトを許可する呼び出し元向けの平坦化スクリーン（filters + unread のみ。
// dangling は含めない）。詳細な説明は filterScreenForTree の手前にある JSDoc に書かれている
// （配置のずれについてはそちらの【注意】参照）。
export function checkoutFilterCommands(worktree: string): string[] {
  const screen = screenForTree(worktree);
  if (screen === null) return [UNRESOLVED_REPO];
  return [...screen.filters, ...screen.unread];
}

/**
 * Free a disposable worktree's path: unregister it, then remove what is left.
 *
 * `git worktree remove --force` only clears a tree git still tracks. A directory
 * left at the path after metadata loss or a partial cleanup is reported "not a
 * working tree" and left in place — and a *non-empty* one then makes
 * `git worktree add` fail `already exists`, wedging every later run until
 * someone clears it by hand. So the unregister is followed by a plain remove of
 * whatever dir remains. `rmSync` unlinks a symlink rather than following it, so
 * a tampered leftover cannot redirect the delete outside `tree`.
 *
 * This is `releaseWorktree`'s two-step, and deliberately NOT a call to it:
 * `releaseWorktree` runs git from the process cwd, which need not be this
 * worktree's repo, and it discards the sweep's stderr — which is usually the
 * only thing that explains a subsequent `add` failure. Every caller here needs
 * `cwd` and that stderr.
 *
 * Best-effort by design: a clean path is the normal case, so the unregister does
 * not throw on a non-zero status. `rmSync` still can (`force` suppresses ENOENT
 * but not EPERM/EBUSY) — callers decide what that means.
 *
 * 日本語
 * 使い捨てワークツリーのパスを空ける: 登録を解除し、残ったものを削除する。
 *
 * `git worktree remove --force` は git がまだ追跡しているツリーしか消さない。メタデータ
 * 喪失や部分的なクリーンアップの後にパスに残ったディレクトリは「not a working tree」と
 * 報告されてそのまま残る——そして「空でない」ものがあると `git worktree add` が
 * `already exists` で失敗し、誰かが手で消すまで以降のすべての実行が詰まる。だから登録
 * 解除の後に、残ったディレクトリを普通に削除する。`rmSync` はシンボリックリンクを辿らず
 * unlink するので、改ざんされた残骸が削除を `tree` の外へ向けることはできない。
 *
 * これは `releaseWorktree` の 2 段階処理と同じだが、意図的にそれを呼んでいない:
 * `releaseWorktree` はプロセスの cwd で git を実行する（このワークツリーのリポジトリとは
 * 限らない）し、スイープの stderr を捨てる——それが後続の `add` 失敗を説明する唯一の
 * 情報であることが多い。ここの呼び出し元はみな `cwd` とその stderr を必要とする。
 *
 * 設計上ベストエフォート: クリーンなパスが通常ケースなので、登録解除は非ゼロ終了でも
 * 例外を投げない。`rmSync` はそれでも投げ得る（`force` は ENOENT は抑えるが EPERM/EBUSY は
 * 抑えない）——それが何を意味するかは呼び出し元が決める。
 *
 * 【補足】呼び出し元: ../base-tree.ts（buildBaseTree 内）、../scratch-tree.ts、../test-efficacy.ts。
 * 戻り値はスイープ（`git worktree remove`）の spawnSync 結果。シンボリックリンクだった場合は
 * git を呼ばないので undefined。
 */
export function discardWorktree(
  cwd: string,
  tree: string,
): SweepResult | undefined {
  // A symlink at the tree path must never reach `git worktree remove`: git
  // resolves it and force-removes whichever registered worktree it points at
  // — a victim this path never owned, measured live. A symlink is never a
  // worktree; unlinking it — all the `rmSync` below does to it — is the whole
  // job here.
  // ツリーのパスにあるシンボリックリンクを決して `git worktree remove` に渡してはならない:
  // git はそれを解決し、リンク先の登録済みワークツリーを強制削除する——このパスが一度も
  // 所有していない被害者で、実際に計測済み。シンボリックリンクがワークツリーであることは
  // なく、それを unlink すること——下の `rmSync` がそれにする唯一のこと——がここでの
  // 仕事のすべて。
  let symlink = false;
  try {
    symlink = lstatSync(tree).isSymbolicLink();
  } catch {
    // Absent: nothing for the guard, and the rmSync below is a no-op.
    // 存在しない: ガードの対象はなく、下の rmSync も何もしない。
  }
  // Read BEFORE anything is removed: the tree's own `.git` file names the admin
  // directory that belongs to it (`gitdir: <common>/worktrees/<id>`). That
  // pointer is the only trustworthy link between a path and its registration —
  // the `gitdir` files on the other side are writable by anything running as
  // the user, so scanning THEM and matching on content lets a rewritten one
  // aim this cleanup at a live sibling's registration.
  // 何かを削除する「前に」読む: ツリー自身の `.git` ファイルが、それに属する管理
  // ディレクトリ（`gitdir: <common>/worktrees/<id>`）を指している。そのポインタがパスと
  // その登録を結ぶ唯一信頼できるリンクである——反対側の `gitdir` ファイル群はユーザー
  // として動く何者でも書き込めるので、それらを走査して内容で照合すると、書き換えられた
  // 1 つがこのクリーンアップを生きている兄弟の登録へ向けてしまう。
  const ownAdminDir = adminDirOf(tree);
  let sweep: SweepResult | undefined;
  if (!symlink) {
    sweep = spawnSync('git', ['worktree', 'remove', '--force', tree], {
      cwd,
      encoding: 'utf8',
      env: sanitizedGitEnv(),
    });
    if (sweep.status !== 0) {
      // A LOCKED admin entry is the one leftover neither `remove --force` nor
      // `prune` can clear, and probe code has a shell inside these trees: one
      // `touch` in the admin dir the tree's own gitfile names is enough. Every
      // later `worktree add` at that path then fatals "missing but locked", for
      // every disposable tree of that review, until a human intervenes.
      // `unlock` + the second `--force` is what git documents for exactly this.
      // ロック（LOCKED）された管理エントリは、`remove --force` でも `prune` でも消せない
      // 唯一の残骸であり、プローブのコードはこれらのツリー内でシェルを持っている:
      // ツリー自身の gitfile が指す管理ディレクトリで `touch` を 1 回すれば足りる。以降、
      // そのパスでの `worktree add` はすべて「missing but locked」で致命終了し、人間が
      // 介入するまでそのレビューのすべての使い捨てツリーで続く。`unlock` + 2 つ目の
      // `--force` が、git がまさにこのために文書化している方法である。
      spawnSync('git', ['worktree', 'unlock', tree], {
        cwd,
        encoding: 'utf8',
        env: sanitizedGitEnv(),
      });
      sweep = spawnSync(
        'git',
        ['worktree', 'remove', '--force', '--force', tree],
        { cwd, encoding: 'utf8', env: sanitizedGitEnv() },
      );
    }
  }
  rmSync(tree, { recursive: true, force: true });
  // And clear the ADMIN entry the two steps above can leave behind — but only
  // THIS path's. A tree whose `.git` gitfile is broken makes `worktree remove`
  // fail; `rmSync` then takes the directory, and `.git/worktrees/<name>`
  // survives, so the next `worktree add` here refuses "missing but already
  // registered". A repo-wide `git worktree prune` clears that and much more: it
  // deregisters ANY entry whose directory is momentarily absent — another
  // shard's `worktree add` mid-flight (this pipeline runs discards and adds
  // concurrently against one common dir), or the user's own worktree on a
  // volume that happens to be unmounted. So the entry is found by its own
  // `gitdir` file and removed alone.
  //
  // 日本語
  // そして上の 2 段階が残し得る「管理」エントリを消す——ただしこのパスのものだけ。
  // `.git` gitfile が壊れたツリーでは `worktree remove` が失敗し、`rmSync` がディレクトリを
  // 消して、`.git/worktrees/<name>` が残る。すると次のここでの `worktree add` は「missing
  // but already registered」で拒否する。リポジトリ全体の `git worktree prune` はそれを
  // 消すが、それ以上のものも消す: ディレクトリが一時的に存在しない「任意の」エントリの
  // 登録を解除する——別シャードの進行中の `worktree add`（このパイプラインは 1 つの共通
  // ディレクトリに対して discard と add を並行実行する）や、たまたまアンマウントされた
  // ボリューム上のユーザー自身のワークツリー。だからエントリは自身の `gitdir` ファイルで
  // 見つけ、それだけを削除する。
  dropWorktreeRegistration(cwd, tree, ownAdminDir);
  if (sweep !== undefined && sweep.status !== 0) {
    // `worktree remove` FAILED — the shape that makes `ownAdminDir` a lie:
    // the tree's gitfile was rewritten to a coherent planted entry (both
    // ends attacker-written, so `adminDirOf`'s round-trip passes), and the
    // removal above then cleared the PLANT's directory while the real
    // registration — which git refused to remove because its `gitdir` no
    // longer points back through the plant — survives. The reverse scan is
    // what sees the real one: it matches entries by the path they name, and
    // skips any whose tree is still on disk, so a live sibling is never its
    // business and only this path's leftover goes.
    // `worktree remove` が「失敗した」——`ownAdminDir` が嘘になる形: ツリーの gitfile が
    // 整合した仕込みエントリへ書き換えられ（両端とも攻撃者が書いたので `adminDirOf` の
    // 往復確認は通る）、上の削除は「仕込み」のディレクトリを消した一方、本物の登録——
    // その `gitdir` がもう仕込み経由で指し返していないので git が削除を拒否したもの——は
    // 残る。本物を見つけるのは逆方向の走査: エントリを、それが指すパスで照合し、ツリーが
    // まだディスク上にあるものは飛ばすので、生きている兄弟には決して手を出さず、この
    // パスの残骸だけが消える。
    dropWorktreeRegistration(cwd, tree, null);
  }
  return sweep;
}

/** The residue probe's answer: what to name, and how much it left unnamed. （残留物プローブの答え: 名前を挙げるものと、挙げずに残した量） */
export interface WorktreeResidue {
  /** The dirty paths, capped — every one of them safe to interpolate. （上限付きの汚れたパス一覧——どれも文字列に埋め込んで安全） */
  paths: string[];
  /**
   * How many the tree actually holds. `total > paths.length` means the cap bit,
   * and both renderers say so: a capped list presented as the complete one is a
   * verifier restoring twelve paths and leaving the thirteenth in the tree the
   * next round reads.
   *
   * 日本語
   * ツリーが実際に持つ件数。`total > paths.length` は上限で切られたことを意味し、両方の
   * 描画処理がそれを明示する: 上限付きの一覧を完全なものとして示すと、検証エージェントは
   * 12 個のパスを復元し、13 個目を次のラウンドが読むツリーに残してしまう。
   */
  total: number;
  /**
   * Why the check could not run, when it could not. An empty list means "clean"
   * ONLY when this is absent: a `git status` that died — ENOBUFS on a tree so
   * dirty its output passed the buffer, a repository git refused to read — used
   * to be indistinguishable from a pristine tree, and the overload case is
   * exactly the one where the answer matters. Both renderers say "could not be
   * measured" instead of "clean" when this is set.
   *
   * 日本語
   * チェックを実行できなかった場合、その理由。空の一覧が「clean」を意味するのは、これが
   * ない場合「だけ」である。失敗した `git status`——出力がバッファを超えるほど汚れた
   * ツリーでの ENOBUFS、git が読むのを拒否したリポジトリ——は以前、無垢なツリーと区別
   * できなかった。そして過負荷のケースこそ答えが重要になるケースだ。これが設定されて
   * いると、両方の描画処理は「clean」ではなく「計測できなかった」と表示する。
   *
   * 【補足】`unmeasured?: string` の `?` はオプショナルプロパティ。値が undefined（未設定）
   * であり得ることを示す。Java の Optional<String> フィールドに近い意味。
   */
  unmeasured?: string;
}

/**
 * Remove the admin entry that names `tree`, and nothing else.
 *
 * `<common>/worktrees/<id>/gitdir` holds the path of the `.git` FILE inside the
 * working tree, so the entry for a given path is identifiable without asking
 * git to sweep. Best-effort throughout: a leftover admin entry costs the next
 * `worktree add` at this path, which the caller reports; guessing wider costs
 * somebody else's worktree.
 *
 * 日本語
 * `tree` を指す管理エントリを削除し、他は何も消さない。
 *
 * `<common>/worktrees/<id>/gitdir` は作業ツリー内の `.git`「ファイル」のパスを保持する
 * ので、git に一掃させなくても、あるパスのエントリを特定できる。全体を通してベスト
 * エフォート: 管理エントリが残ると、このパスでの次の `worktree add` が失敗する（呼び出し元が
 * 報告する）だけだが、広めに推測すると他人のワークツリーを失わせる。
 *
 * 【補足】`adminDir` が非 null（gitfile から確実に特定できた）ならそれだけを消す。null なら
 * 共通ディレクトリの `worktrees/` を走査し、(1) id がツリーのベース名＋任意の数字、
 * (2) `gitdir` がこのパスを指す、(3) 指されたツリーがもう存在しない、の 3 条件を満たす
 * エントリだけを消す。
 */
function dropWorktreeRegistration(
  cwd: string,
  tree: string,
  adminDir: string | null,
): void {
  if (adminDir !== null) {
    try {
      rmSync(adminDir, { recursive: true, force: true });
    } catch {
      // Unremovable: the next `worktree add` here says "already registered",
      // which is loud and recoverable.
      // 削除不能: 次のここでの `worktree add` が「already registered」と言う。それは
      // 目立つし回復可能である。
    }
    return;
  }
  // No usable pointer — the case this whole step exists for, since a tree whose
  // `.git` is corrupt is exactly the one `worktree remove` refuses and the next
  // `add` then calls "already registered". Fall back to the reverse scan, and
  // only for entries whose named tree is GONE: a live worktree's registration
  // is never this cleanup's business, whatever its `gitdir` file claims.
  //
  // Narrowed TWICE, because the scan reads files any same-user process can
  // rewrite: the entry's id must be the tree's own basename — the name git
  // gave it at `worktree add` — so a tampered entry that points AT this path
  // from a sibling's directory is never deleted (the sibling's tree may be
  // gone, which is exactly what a repo-wide prune would eat), and the named
  // tree must be gone, so a live worktree is never this cleanup's business.
  //
  // 日本語
  // 使えるポインタがない——この手順が存在する理由そのもののケース。`.git` が壊れた
  // ツリーこそ `worktree remove` が拒否し、次の `add` が「already registered」と言うもの
  // だからだ。逆方向の走査にフォールバックし、対象は指すツリーが「消えた」エントリだけ:
  // 生きているワークツリーの登録は、その `gitdir` ファイルが何を主張していようと、この
  // クリーンアップの関知するところではない。
  //
  // 「2 重に」絞り込む。走査は同一ユーザーの任意のプロセスが書き換えられるファイルを読む
  // からだ: エントリの id はツリー自身のベース名——`worktree add` 時に git が付けた名前——
  // でなければならず、兄弟のディレクトリからこのパスを指すよう改ざんされたエントリが
  // 削除されることはない（兄弟のツリーは消えているかもしれず、それはまさにリポジトリ
  // 全体の prune が食べてしまうもの）。そして指すツリーは消えていなければならず、生きて
  // いるワークツリーは決してこのクリーンアップの対象にならない。
  const common = spawnSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd, encoding: 'utf8', env: sanitizedGitEnv() },
  );
  if (common.status !== 0 || typeof common.stdout !== 'string') return;
  const dir = join(common.stdout.trim(), 'worktrees');
  let ids: string[];
  try {
    ids = readdirSync(dir);
  } catch {
    return; // No linked worktrees at all. （リンクされたワークツリーが 1 つもない）
  }
  const wanted = samePath(tree);
  // git's own id grammar, not the bare basename. `get_preferred_worktree_name`
  // appends a counter whenever `<common>/worktrees/<basename>` is already
  // taken — verified on git 2.43, three adds of a tree named `wt` produce
  // `wt`, `wt1`, `wt2` — and the trees this pipeline's nested geometry builds
  // collide by basename exactly that way (an inner review's `review-pr-N`
  // beside the outer one). Matching `id !== ownId` alone skipped the entry
  // this tree actually owns and left the registration standing after `rmSync`
  // had taken the tree, which is the "missing but already registered" wedge
  // this function exists to prevent — and the counter suffix is MORE likely
  // in the leftover-from-a-crashed-run state the scan is for, not less. The
  // `gitdir`-names-this-path and named-tree-is-gone narrowings below still
  // carry the "never somebody else's worktree" half on their own.
  //
  // 日本語
  // 素のベース名ではなく git 自身の id の文法に従う。`get_preferred_worktree_name` は
  // `<common>/worktrees/<basename>` がすでに使われているとカウンタを付け足す——git 2.43 で
  // 確認、`wt` という名前のツリーを 3 回 add すると `wt`、`wt1`、`wt2` になる——そして
  // このパイプラインの入れ子配置が作るツリーはまさにそのようにベース名が衝突する（外側の
  // `review-pr-N` の横に内側のレビューの同名ツリー）。`id !== ownId` だけで照合すると、
  // このツリーが実際に所有するエントリを飛ばし、`rmSync` がツリーを消した後も登録が残る。
  // それはこの関数が防ぐために存在する「missing but already registered」の詰まりだ——
  // そしてカウンタ付きの接尾辞は、走査の対象であるクラッシュした実行の残骸の状態でこそ
  // 「より」起こりやすい。「決して他人のワークツリーではない」側の保証は、下の
  // 「`gitdir` がこのパスを指す」と「指すツリーが消えている」の絞り込みが単独で担う。
  // 【補足】ownId に含まれる正規表現の特殊文字は `replace(..., '\\$&')` でエスケープし、
  // `^<ownId>\d*$`（ベース名＋0 個以上の数字）にだけ一致させる。
  const ownId = basename(resolve(tree));
  const ownIdPattern = new RegExp(
    `^${ownId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d*$`,
  );
  for (const id of ids) {
    if (!ownIdPattern.test(id)) continue;
    try {
      const gitdir = readFileSync(join(dir, id, 'gitdir'), 'utf8').trim();
      const named = dirname(gitdir);
      if (samePath(named) !== wanted) continue;
      if (existsSync(named)) continue;
      rmSync(join(dir, id), { recursive: true, force: true });
    } catch {
      // Unreadable entry: leave it. The next `add` will say so.
      // 読めないエントリ: 放置する。次の `add` がそれを報告する。
    }
  }
}

/**
 * The admin directory a worktree's own gitfile points at, or null.
 *
 * `<tree>/.git` holds `gitdir: <common>/worktrees/<id>`. Reading the pointer
 * FROM THE TREE is what makes the later removal precise: the reverse mapping —
 * scanning every `<common>/worktrees/<id>/gitdir` for one whose content names
 * this path — reads files any same-user process can rewrite, so a tampered one
 * would hand this cleanup somebody else's registration to delete.
 *
 * 日本語
 * ワークツリー自身の gitfile が指す管理ディレクトリ。得られなければ null。
 *
 * `<tree>/.git` は `gitdir: <common>/worktrees/<id>` を保持する。ポインタを「ツリーから」
 * 読むことが後の削除を正確にする: 逆方向の対応付け——すべての
 * `<common>/worktrees/<id>/gitdir` を走査して内容がこのパスを指すものを探す——は同一
 * ユーザーの任意のプロセスが書き換えられるファイルを読むので、改ざんされた 1 つがこの
 * クリーンアップに他人の登録を削除させてしまう。
 */
function adminDirOf(tree: string): string | null {
  try {
    const pointer = readFileSync(join(tree, '.git'), 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/.exec(pointer);
    if (!match) return null;
    const dir = resolve(dirname(resolve(tree)), match[1].trim());
    // It must look like a linked-worktree admin dir, and it must still name
    // this tree back: `<id>/gitdir` is written by git when the worktree is
    // created, and a mismatch means the pointer is not describing this pair.
    // リンクされたワークツリーの管理ディレクトリらしく見え、かつ今もこのツリーを指し
    // 返していなければならない: `<id>/gitdir` はワークツリー作成時に git が書くもので、
    // 不一致はポインタがこの組を記述していないことを意味する。
    const back = readFileSync(join(dir, 'gitdir'), 'utf8').trim();
    return samePath(dirname(back)) === samePath(tree) ? dir : null;
  } catch {
    return null;
  }
}

/**
 * A path in the one spelling both sides of that comparison can produce.
 *
 * git records the entry's path as git resolved it, and this code holds the path
 * as the caller spelled it — on macOS that is `/private/var/…` against
 * `/var/…`, and the entry then matches nothing. The PARENT is resolved rather
 * than the path itself, because the tree is usually already deleted by the time
 * this runs.
 *
 * 日本語
 * あの比較の両辺が作り出せる唯一の表記に揃えたパス。
 *
 * git はエントリのパスを git が解決したとおりに記録し、このコードは呼び出し元が表記した
 * とおりにパスを保持する——macOS ではそれが `/private/var/…` 対 `/var/…` になり、エントリは
 * 何にも一致しなくなる。パス自身ではなく「親」を解決するのは、これが実行される頃には
 * ツリーはたいていすでに削除されているからだ。
 */
function samePath(p: string): string {
  const abs = resolve(p);
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}

/**
 * The residue probe's build-artifact exclusion, enforced by the PIPELINE
 * rather than borrowed from the commit: `core.excludesFile` applies whether
 * or not the HEAD `.gitignore` covers these names (see worktreeResidue).
 * Writing the repository's own `info/exclude` is not an option: from a linked
 * worktree it resolves to the user's COMMON repository.
 *
 * 日本語
 * 残留物プローブのビルド成果物の除外設定。コミットから借りるのではなく「パイプライン」が
 * 強制する: `core.excludesFile` は HEAD の `.gitignore` がこれらの名前をカバーするか
 * どうかにかかわらず適用される（worktreeResidue 参照）。リポジトリ自身の `info/exclude` に
 * 書く選択肢はない: リンクされたワークツリーからはそれはユーザーの「共通」リポジトリに
 * 解決されるからだ。
 *
 * 【補足】`pipelineExcludesFile` はモジュールスコープの遅延初期化キャッシュ（プロセス内で
 * 1 回だけファイルを作る）。null = 未初期化、'' = 作成失敗、それ以外 = ファイルパス。
 */
let pipelineExcludesFile: string | null = null;
function pipelineExcludeArgs(): string[] {
  if (pipelineExcludesFile === null) {
    try {
      // A PRIVATE directory, created fresh: the first cut wrote a constant name
      // in the shared temp dir, which git then re-read on every later `status`
      // — so anything able to write that path could add `*` to it and blind the
      // tripwire, and a pre-planted symlink there could redirect the write.
      // `mkdtempSync` yields a path nobody can predict, and `wx` refuses to
      // follow a link or overwrite.
      // 新規作成した「専用（PRIVATE）」ディレクトリ: 最初の実装は共有一時ディレクトリに
      // 固定名で書き、git は以降の `status` のたびにそれを読み直していた——そのため
      // そのパスに書ける者は誰でも `*` を追加してトリップワイヤ（tripwire: 異常検知の
      // 仕掛け）を目隠しでき、事前に仕込んだシンボリックリンクで書き込みをリダイレクト
      // することもできた。`mkdtempSync` は誰にも予測できないパスを生み、`wx` はリンクを
      // 辿ることも上書きすることも拒否する。
      const file = join(
        mkdtempSync(join(tmpdir(), 'qwen-review-excludes-')),
        'excludes',
      )
        // Forward slashes: git's config parser reads backslashes as escapes.
        // スラッシュ区切りにする: git の config パーサはバックスラッシュをエスケープと読む。
        .split(sep)
        .join('/');
      writeFileSync(file, 'node_modules/\ndist/\n', {
        flag: 'wx',
        mode: 0o600,
      });
      pipelineExcludesFile = file;
    } catch {
      // No tmp file: fall back to the commit's own ignore rules, which cover
      // the ordinary repo.
      // 一時ファイルなし: コミット自身の ignore ルールにフォールバックする。普通の
      // リポジトリならそれでカバーされる。
      pipelineExcludesFile = '';
    }
  }
  return pipelineExcludesFile === ''
    ? []
    : ['-c', `core.excludesFile=${pipelineExcludesFile}`];
}

/**
 * True for a path the pipeline itself produced in the tree it is measuring.
 *
 * These are the excludes the residue probe applies in CODE rather than through
 * a rule file, because the ignore-independent listing honors no rule file at
 * all and a contaminator can reach every one that exists. `node_modules/` and
 * `dist/` are what the dependency farm and the build put there; `.husky/_/` is
 * what `npm ci` puts there, through the `prepare` hook, on any repo using
 * husky — an untracked directory hidden by an untracked `.gitignore` of its
 * own, so it survives every rule-provenance test below and would otherwise be
 * named as residue on every healthy run.
 *
 * The list is the pipeline's own footprint and nothing else. It is also, and
 * this is the honest half, three more places a probe can hide: the same
 * blindness `node_modules/` and `dist/` have always had here.
 *
 * 日本語
 * 計測対象のツリー内でパイプライン自身が生成したパスなら true。
 *
 * これらは残留物プローブがルールファイル経由ではなく「コード」で適用する除外である。
 * ignore に依存しない一覧はルールファイルを一切尊重せず、汚染者は存在するすべての
 * ルールファイルに手が届くからだ。`node_modules/` と `dist/` は依存関係ファームとビルドが
 * 置くもの。`.husky/_/` は husky を使う任意のリポジトリで `npm ci` が `prepare` フック経由で
 * 置くもの——自前の未追跡 `.gitignore` で隠された未追跡ディレクトリで、下のルール出所
 * テストをすべて生き延びるので、そうしないと健全な実行のたびに残留物として挙げられて
 * しまう。
 *
 * この一覧はパイプライン自身の足跡であり、それ以外の何物でもない。同時に——これが正直な
 * 半分だが——プローブが隠れられる場所がさらに 3 つあることでもある: `node_modules/` と
 * `dist/` がここで常に持っていたのと同じ死角だ。
 */
function inPipelineFootprint(rec: string): boolean {
  const parts = rec.split('/');
  // Directory components only — a plain FILE named `dist` is not build output.
  // ディレクトリ要素だけを見る——`dist` という名前の普通の「ファイル」はビルド出力ではない。
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === 'node_modules' || parts[i] === 'dist') return true;
    if (
      parts[i] === '.husky' &&
      parts[i + 1] === '_' &&
      i + 1 < parts.length - 1
    )
      return true;
  }
  return false;
}

/** The ignore file that hid a path, and the pattern in it that matched. （パスを隠した ignore ファイルと、その中で一致したパターン） */
interface IgnoreRule {
  source: string;
  pattern: string;
}

/**
 * Which ignore rule hides each of these paths, asked of git rather than
 * guessed. `null` when the question could not be put — the caller reports
 * unmeasured rather than assuming either answer.
 *
 * 日本語
 * これらの各パスをどの ignore ルールが隠しているかを、推測ではなく git に問う。問いを
 * 発せなかった場合は `null`——呼び出し元はどちらの答えも仮定せず「計測不能」と報告する。
 *
 * 【補足】`anchor` は worktreeResidue が固定（pin）した `--git-dir=... --work-tree=...` 引数。
 * `readonly string[]` は読み取り専用配列型で、関数内で変更しないことを型で保証する。
 */
function ignoreSourcesOf(
  cwd: string,
  paths: string[],
  anchor: readonly string[] = [],
): Map<string, IgnoreRule> | null {
  const r = spawnSync(
    'git',
    [
      ...anchor,
      ...pipelineExcludeArgs(),
      'check-ignore',
      '-z',
      '-v',
      '--stdin',
    ],
    {
      cwd,
      input: `${paths.join('\0')}\0`,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: sanitizedGitEnv(),
    },
  );
  // 0 = at least one path is ignored, 1 = none of them are. Both are answers;
  // anything else is a failure to ask.
  // 0 = 少なくとも 1 つのパスが無視されている、1 = どれも無視されていない。どちらも答え。
  // それ以外は問い合わせの失敗。
  if (
    r.error ||
    (r.status !== 0 && r.status !== 1) ||
    typeof r.stdout !== 'string'
  ) {
    return null;
  }
  // `<source>\0<line>\0<pattern>\0<path>\0` per record.
  // 1 レコードあたり `<source>\0<line>\0<pattern>\0<path>\0` の 4 フィールド。
  const fields = r.stdout.split('\0');
  const rules = new Map<string, IgnoreRule>();
  for (let i = 0; i + 3 < fields.length; i += 4) {
    rules.set(fields[i + 3], { source: fields[i], pattern: fields[i + 2] });
  }
  return rules;
}

/**
 * True for a pattern that hides EVERYTHING rather than naming something.
 *
 * This is the whitelist form — `*` at the top of a `.gitignore` with
 * `!`-negations under it — and it is the one shape a committed ignore file can
 * take that must not be trusted the way `coverage/` or `*.tsbuildinfo` are.
 * Those name a build artifact; `*` names nothing and swallows a probe's
 * leftovers along with everything else, which is #9207 with the tripwire
 * blindfolded. A repo may legitimately be written that way, so this is not a
 * finding about the repo — it is the reason its ignore rules cannot answer the
 * question this probe is asking.
 *
 * 日本語
 * 何かを名指すのではなく「すべて」を隠すパターンなら true。
 *
 * これはホワイトリスト形式——`.gitignore` の先頭に `*` を置き、その下に `!` の否定を
 * 並べる——であり、コミットされた ignore ファイルが取り得る形のうち、`coverage/` や
 * `*.tsbuildinfo` と同じようには信頼してはならない唯一の形である。それらはビルド成果物を
 * 名指すが、`*` は何も名指さず、プローブの残骸を他のすべてとともに飲み込む。それは
 * トリップワイヤが目隠しされた #9207 そのものだ。リポジトリがそう書かれていること自体は
 * 正当であり得るので、これはリポジトリについての指摘ではない——そのリポジトリの ignore
 * ルールが、このプローブの問いに答えられない理由である。
 */
function hidesEverything(pattern: string): boolean {
  const core = pattern.replace(/^\//, '').replace(/\/$/, '');
  if (core.length === 0) return false;
  // Every segment wildcard-only, and at least one `*` so the pattern is not
  // length-limited to a fixed number of characters. That is `*`, `**`, `**/*`
  // — and `?*`, which the first cut missed: `?` matches any single character,
  // so `?*` is `*` with extra steps, and a `.gitignore` whose whitelist is
  // spelled that way would have vouched for everything it hid. Naming the
  // spellings one at a time is how that hole got made; the shape is "nothing
  // in this pattern names anything".
  // すべてのセグメントがワイルドカードのみで、かつ少なくとも 1 つ `*` を含む（パターンが
  // 固定文字数に制限されないように）。`*`、`**`、`**/*`——そして最初の実装が見落とした
  // `?*`: `?` は任意の 1 文字に一致するので `?*` は回りくどい `*` であり、ホワイトリストを
  // そう書いた `.gitignore` は隠したすべてを保証してしまっていた。表記を 1 つずつ列挙する
  // ことがその穴を生んだ。判定すべき形は「このパターンの中に何かを名指すものがない」。
  const segments = core.split('/');
  return core.includes('*') && segments.every((seg) => /^[*?]+$/.test(seg));
}

/**
 * The subset of those ignore sources that the commit under review carries.
 *
 * Anything else is a rule this checkout did not come with: `info/exclude` in
 * the common dir, a `.gitignore` written after the checkout, an excludes file
 * outside the tree. A source git names with an absolute path or one climbing
 * out of the worktree is not asked about at all — `ls-files` would reject the
 * pathspec, and unknown provenance is untrusted provenance.
 *
 * 日本語
 * それらの ignore ソースのうち、レビュー対象のコミットが持っているものの部分集合。
 *
 * それ以外はこのチェックアウトに付属していなかったルール: 共通ディレクトリの
 * `info/exclude`、チェックアウト後に書かれた `.gitignore`、ツリー外の除外ファイル。git が
 * 絶対パス、あるいはワークツリーの外へ登るパスで示すソースは一切問わない——`ls-files` は
 * そのパス指定（pathspec）を拒否するし、出所不明は信頼できない出所である。
 */
function trackedIgnoreSources(
  cwd: string,
  sources: Set<string>,
  anchor: readonly string[] = [],
): Set<string> {
  const inside = [...sources].filter(
    (s) =>
      s.length > 0 && !isAbsolute(s) && !s.split('/').some((p) => p === '..'),
  );
  if (inside.length === 0) return new Set();
  const r = spawnSync('git', [...anchor, 'ls-files', '-z', '--', ...inside], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: sanitizedGitEnv(),
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    return new Set();
  }
  return new Set(r.stdout.split('\0').filter((p) => p.length > 0));
}

/**
 * The residue list's default cap, exported so a caller that must name it —
 * the only way to reach the sha parameter after it — names THIS module's
 * default instead of restating a literal that could silently drift from it.
 *
 * 日本語
 * 残留物一覧のデフォルト上限。それを名指す必要のある呼び出し元——その後ろの sha 引数に
 * 届く唯一の方法——が、黙ってずれ得るリテラルを書き直す代わりに「このモジュールの」
 * デフォルトを使えるように export している。
 * 【補足】例: ../agent-prompt.ts の `worktreeResidue(resolve(wt), RESIDUE_PATH_CAP, sha)`。
 */
export const RESIDUE_PATH_CAP = 12;

/**
 * The paths a tree carries that its HEAD commit does not — probe residue, seen
 * from the reading side (#9207).
 *
 * A review worktree is a pristine detached checkout of the PR head, and every
 * build artifact the review produces there is gitignored, so in a healthy run
 * this is empty. What it catches is the one thing that is neither: a file some
 * agent wrote into the shared tree, or a line it edited there, while the
 * pipelined loop had another agent reading the same tree. Named paths, not a
 * boolean — "the tree is dirty" tells a reader nothing it can act on, whereas
 * "these three paths are not in the commit" tells it exactly which of its
 * evidence to distrust.
 *
 * Three flags decide whether the names are usable, and every one of them was
 * wrong in the first cut:
 *
 * - `-z` because the names become COMMANDS. Porcelain's rendered form quotes a
 *   path with spaces or non-ASCII bytes (`"caf\303\251.ts"`) and writes a
 *   rename as `orig -> new`, so a file literally named `a -> b.ts` parsed to
 *   `b.ts"` — a name matching nothing on disk, handed to an agent as the path
 *   to run `git show HEAD:` against. The NUL format is unquoted and puts a
 *   rename's original path in its own record.
 * - `--untracked-files=all` because `normal` collapses a new directory to one
 *   `probe_dir/` entry, and every recovery this pipeline prints — `git show
 *   HEAD:`, `git checkout HEAD --` — fails on a directory. The contamination
 *   shape this exists to catch (an agent dropping probe files into a new
 *   folder) is exactly the shape `normal` renders unactionable. One directory
 *   shape survives the flag: git will not recurse into an untracked directory
 *   that holds its own `.git`, so a cloned fixture still arrives as a single
 *   `dir/` entry — detected and disclosed, but recoverable only by `rm -rf`,
 *   which is what both renderers tell the reader to use for untracked residue.
 * - `maxBuffer` because the default is 1 MB and `spawnSync` answers ENOBUFS by
 *   returning no stdout — which this function would have read as "clean". The
 *   overload case is the one where the tree is dirtiest.
 *
 * Ignored files are excluded, and the pipeline's own build artifacts
 * (`node_modules`, `dist`) are excluded even when the COMMIT under review
 * does not ignore them: the review builds in this tree, and a PR whose
 * `.gitignore` does not cover its install used to turn that install into
 * residue — every verifier's first act aimed at deleting the very tree its
 * farm borrows from.
 *
 * The tree's identity is checked before its state: git's repository discovery
 * walks UP, so a directory whose `.git` file is gone answers `git status`
 * with the enclosing user checkout's dirty state — the wrong tree, measured
 * silently, and the restore recipe this probe triggers aimed at the user's
 * own files. That shape fails closed instead. So does a repository PLANTED at
 * the path — `rm .git && git init && git add -A && git commit` conceals any
 * contamination under a clean status — because no local check can tell a
 * planted repo from the tree it replaced: a genuine review worktree holds its
 * `.git` as a gitFILE naming its admin entry, and anything else is refused as
 * unmeasured rather than certified clean. Two further shapes fail closed on
 * the same principle. A symlink at the tree path or any ancestor redirects
 * every check into territory holding a completely genuine worktree pair
 * with the contamination committed — all of it resolving through the link
 * and agreeing with itself — so a path reached through a link is refused.
 * The walk that finds one stops at the repository the common dir belongs to
 * where that contains the tree; where it does not — a review worktree under
 * a checkout that is itself a linked worktree, a `--separate-git-dir`
 * clone — git puts no constraint on where a linked worktree lives, so the
 * walk lstats every component up to the filesystem root instead, and the
 * round trip and the sha pin below hold the layout. And a FORGED admin
 * entry — hand-written to name this tree back, which the round trip
 * cannot tell from the entry `worktree add` wrote — is refused when the
 * caller supplies the commit the tree must hold:
 * a forge carrying the contamination as committed content cannot also
 * reproduce the fetched head sha, so a pinned `rev-parse HEAD` disagreeing
 * with the caller's record is a refusal. The record arrives read from disk,
 * so it raises the plant's cost rather than making planting impossible.
 * Callers without any record still get residue NAMED — a forge answers
 * clean, never dirty, so dirty readings still point at the tree — but
 * never a verdict: without the record nothing separates the tree from a
 * forged pair whose index already holds the contamination as committed
 * content, so the measurement is refused as unmeasured, the paths
 * retained for the reader to act on.
 *
 * One blind spot the identity checks cannot close: `git status` never looks
 * INSIDE a committed gitlink (mode 160000), and untracked content there does
 * not dirty it — so a tree carrying submodules is measured for everything
 * except what those paths hold. When a gitlink's directory is non-empty, the
 * answer is unmeasured naming the path, never clean.
 *
 * Empty on any git failure: this is a diagnostic, and a diagnostic that throws
 * would fail the build it is only commenting on.
 *
 * One limit the NUL format does not remove: `encoding: 'utf8'` maps an invalid
 * UTF-8 byte in a filename to U+FFFD, so such a path is reported but no longer
 * resolves on disk. No string form of it can — Node's fs API takes strings here
 * — so the name is disclosed as git rendered it rather than silently dropped.
 *
 * 日本語
 * ツリーが持っていて HEAD コミットが持っていないパス——読む側から見たプローブの残留物
 * （#9207）。
 *
 * レビュー用ワークツリーは PR head の無垢な detached チェックアウトで、レビューがそこで
 * 生成するビルド成果物はすべて gitignore されているので、健全な実行ではこれは空になる。
 * これが捕まえるのは、そのどちらでもない唯一のもの: パイプライン化されたループが別の
 * エージェントに同じツリーを読ませている間に、あるエージェントが共有ツリーに書いた
 * ファイル、あるいはそこで編集した行。真偽値ではなくパスの名前を返す——「ツリーが汚れて
 * いる」では読み手は何も行動できないが、「この 3 つのパスはコミットにない」なら、自分の
 * 証拠のどれを疑うべきかが正確にわかる。
 *
 * 名前が使い物になるかを決めるフラグが 3 つあり、最初の実装ではどれも間違っていた:
 *
 * - `-z`: 名前は「コマンド」になるから。porcelain の表示形式は空白や非 ASCII バイトを含む
 *   パスをクォートし（`"caf\303\251.ts"`）、リネームを `orig -> new` と書くので、文字どおり
 *   `a -> b.ts` という名前のファイルは `b.ts"` と解析されていた——ディスク上の何にも
 *   一致しない名前が、`git show HEAD:` を実行すべきパスとしてエージェントに渡されていた。
 *   NUL 形式はクォートされず、リネーム元のパスを独立したレコードに置く。
 * - `--untracked-files=all`: `normal` は新規ディレクトリを `probe_dir/` の 1 エントリに
 *   まとめてしまい、このパイプラインが表示する復旧手順——`git show HEAD:`、
 *   `git checkout HEAD --`——はどれもディレクトリに対して失敗するから。これが捕まえる
 *   ための汚染の形（エージェントが新しいフォルダにプローブ用ファイルを置く）こそ、
 *   `normal` が対処不能な形で表示するものだ。このフラグを生き延びるディレクトリ形が
 *   1 つある: git は自前の `.git` を持つ未追跡ディレクトリの中には再帰しないので、
 *   clone されたフィクスチャはやはり 1 つの `dir/` エントリとして届く——検出され開示
 *   されるが、復旧は `rm -rf` でしかできず、両方の描画処理は未追跡の残留物にはそれを
 *   使うよう読み手に伝える。
 * - `maxBuffer`: デフォルトは 1 MB で、`spawnSync` は ENOBUFS に対して stdout なしで返す
 *   ——この関数はそれを「clean」と読んでいたはずだ。過負荷のケースこそツリーが最も
 *   汚れているケースである。
 *
 * 無視されたファイルは除外され、パイプライン自身のビルド成果物（`node_modules`、`dist`）
 * はレビュー対象の「コミット」がそれらを無視していなくても除外される: レビューはこの
 * ツリーでビルドするので、`.gitignore` がインストールをカバーしていない PR では、その
 * インストールが残留物になっていた——すべての検証エージェントの最初の行動が、自分の
 * ファームが借りているまさにそのツリーの削除に向けられていた。
 *
 * ツリーの状態より先に同一性を確認する: git のリポジトリ探索は「上へ」辿るので、`.git`
 * ファイルが消えたディレクトリは `git status` に対して、囲む側のユーザーのチェックアウトの
 * 汚れた状態で答える——誤ったツリーを黙って計測し、このプローブが発動させる復元手順は
 * ユーザー自身のファイルに向けられる。その形はフェイルクローズする。パスに「仕込まれた」
 * リポジトリも同様——`rm .git && git init && git add -A && git commit` はどんな汚染も
 * clean な status の下に隠す——ローカルなチェックでは仕込まれたリポジトリと置き換えられた
 * ツリーを区別できないからだ: 本物のレビュー用ワークツリーは `.git` を、管理エントリを
 * 指す gitFILE として持ち、それ以外はすべて clean と認証せず計測不能として拒否する。
 * さらに 2 つの形が同じ原則でフェイルクローズする。ツリーのパスやその祖先にある
 * シンボリックリンクは、すべてのチェックを、汚染をコミット済みの完全に本物のワーク
 * ツリーの組がある領域へリダイレクトする——そのすべてがリンク経由で解決され、互いに
 * 一致する——ので、リンク経由で到達したパスは拒否する。それを見つける走査は、共通
 * ディレクトリの属するリポジトリがツリーを含む場合はそこで止まる。含まない場合——それ
 * 自身がリンクされたワークツリーであるチェックアウトの下のレビュー用ワークツリー、
 * `--separate-git-dir` の clone——git はリンクされたワークツリーの置き場所に制約を
 * 課さないので、走査は代わりにファイルシステムのルートまですべての要素を lstat し、
 * レイアウトは下の往復確認と sha の固定（pin）が守る。そして「偽造された」管理エントリ
 * ——このツリーを指し返すよう手書きされたもので、往復確認では `worktree add` が書いた
 * エントリと区別できない——は、ツリーが保持すべきコミットを呼び出し元が渡した場合に
 * 拒否される: 汚染をコミット済み内容として持つ偽造は、fetch した head の sha を再現でき
 * ないので、固定した `rev-parse HEAD` が呼び出し元の記録と一致しなければ拒否である。
 * その記録はディスクから読まれたものなので、仕込みを不可能にするのではなくコストを
 * 上げるものである。記録を持たない呼び出し元にも残留物の「名前」は返す——偽造は clean と
 * 答え、汚れていると答えることはないので、汚れの読み取りはやはりツリーを指している——が、
 * 判定は決して返さない: 記録がなければ、インデックスにすでに汚染をコミット済み内容として
 * 持つ偽造の組とツリーを区別するものがないので、計測は計測不能として拒否し、パスは
 * 読み手が対処できるよう保持する。
 *
 * 同一性チェックで塞げない死角が 1 つ: `git status` はコミットされた gitlink（モード
 * 160000）の「中」を決して見ず、そこにある未追跡の内容はそれを汚さない——そのため
 * サブモジュールを持つツリーは、それらのパスが持つもの以外のすべてが計測される。
 * gitlink のディレクトリが空でないとき、答えはパスを示した計測不能であり、決して clean
 * ではない。
 *
 * git の失敗時は空: これは診断であり、例外を投げる診断は、自分がコメントしているだけの
 * ビルドを失敗させてしまう。
 *
 * NUL 形式でも取り除けない限界が 1 つ: `encoding: 'utf8'` はファイル名の不正な UTF-8
 * バイトを U+FFFD に置き換えるので、そうしたパスは報告されるがディスク上ではもう解決
 * されない。どんな文字列形式でも解決できない——ここで Node の fs API は文字列を取る——
 * ので、名前は黙って捨てずに git が表示したとおりに開示する。
 *
 * 【補足】処理の流れ（各段階で問題があれば `unmeasured` 付きで早期 return）:
 *   1. `.git` が gitfile か（ディレクトリなら仕込みリポジトリとして拒否）
 *   2. マウント内なら untrustedPointer で `.git` ポインタの位置・形を検査
 *   3. rev-parse で toplevel/gitDir/commonDir を得て、cwd がワークツリーのルートか確認
 *   4. シンボリックリンク検査、gitdir 逆ポインタの往復確認、`--git-dir/--work-tree` で同一性を固定
 *   5. expectedHeadSha があれば HEAD と照合
 *   6. filterCommandsIn で filter を読み、読み切れなければ拒否、読めた filter は無効化
 *   7. `git status --porcelain -z` → `ls-files --others` と ignore ルールの出所照合
 *   8. gitlink（サブモジュール）の中身、skip-worktree/assume-unchanged ビットを確認
 *   9. expectedHeadSha が無ければ「計測不能」で返す（パスは保持）
 * 呼び出し元: ../agent-prompt.ts（検証エージェント向けプロンプトへの残留物注記）ほか。
 */
export function worktreeResidue(
  cwd: string,
  cap = RESIDUE_PATH_CAP,
  expectedHeadSha?: string,
): WorktreeResidue {
  // A genuine review worktree carries its `.git` as a FILE naming its admin
  // entry. A `.git` DIRECTORY at this path is a repository planted over the
  // contamination — `git init` + a commit answers a clean `git status` for a
  // dirty tree — and no local check can tell it from the tree it replaced, so
  // it is refused as unmeasured rather than certified clean. (A main checkout
  // also carries a directory, and is refused the same way: the pipeline only
  // ever measures linked worktrees, and failing closed costs a warning where
  // failing open costs a verdict.)
  //
  // 日本語
  // 本物のレビュー用ワークツリーは `.git` を、管理エントリを指す「ファイル」として持つ。
  // このパスにある `.git`「ディレクトリ」は汚染の上に仕込まれたリポジトリ——`git init` +
  // コミットで汚れたツリーに対して clean な `git status` を返す——で、ローカルなチェック
  // では置き換えられたツリーと区別できないので、clean と認証せず計測不能として拒否する。
  // （メインのチェックアウトもディレクトリを持ち、同じく拒否される: パイプラインが計測
  // するのはリンクされたワークツリーだけであり、フェイルクローズのコストは警告 1 つ、
  // フェイルオープンのコストは判定そのものだ。）
  try {
    if (!lstatSync(join(cwd, '.git')).isFile()) {
      return {
        paths: [],
        total: 0,
        unmeasured:
          '.git is not a gitfile (a planted repository?) — a repo stood up ' +
          'at this path answers a clean status for a dirty tree, and the ' +
          'probe cannot tell the two apart',
      };
    }
  } catch {
    // No `.git` at all: the walk-up check below fails closed with its own
    // reason.
    // `.git` が全くない: 下の「上へ辿る」チェックが独自の理由でフェイルクローズする。
  }
  // WHERE the repository lives, asked BEFORE the first spawn that can execute.
  // `status` refreshes the index, and an index refresh runs the repository's
  // configured content filters — so a gitfile rewritten to an admin entry
  // planted under the same read-write mount, whose common dir carries
  // `filter.<x>.process`, turns this tripwire into host-side code execution.
  // The measurement is the attack.
  //
  // Every identity check below is honest about WHICH repository answers and
  // blind to where that repository lives, and it cannot be otherwise: a
  // coherent plant writes both halves of the round trip, so the entry points
  // back; `--show-toplevel` prints the tree the gitfile sits in; no symlink is
  // involved; and the sha pin can only compare against a record the same
  // writer can rewrite. Location is the question that has an honest answer —
  // `worktree add` puts a real admin entry under the MAIN repository's
  // `.git/worktrees/`, outside the mount, and a planted one has to be inside
  // it. See `untrustedGitfile`, which asks the same question for the writes.
  //
  // Unmeasured-with-reason, not a throw: this is a tripwire, and a tree whose
  // pointer cannot be trusted is precisely what the `unmeasured` channel
  // exists to report — every caller already treats it as "not clean".
  //
  // The mount's null is three answers wearing one value (see
  // `mountNullKind`): outside any review temp dir the question does not arise
  // and an ordinary checkout never pays for the extra spawn, and an
  // UNMOUNTABLE spelling stays silent — where containment cannot exist the
  // mount is no trust boundary — but a REFUSAL (a redirect, a root that
  // vanished mid-check) read as "nothing to police" ran the measurement
  // through exactly the redirect `mountRootFor` had just declined to mount.
  // One observation, threaded through: re-asking below could answer
  // differently than the ask above, mid-gate.
  //
  // 日本語
  // リポジトリが「どこに」あるかを、実行を伴い得る最初の spawn の「前に」問う。`status` は
  // インデックスを更新し、インデックス更新はリポジトリに設定されたコンテンツフィルタを
  // 実行する——そのため、同じ読み書き可能マウント下に仕込まれた管理エントリへ書き換え
  // られた gitfile は、その共通ディレクトリが `filter.<x>.process` を持っていれば、この
  // トリップワイヤをホスト側のコード実行に変える。計測そのものが攻撃になる。
  //
  // 下のすべての同一性チェックは「どの」リポジトリが答えるかについては正直だが、その
  // リポジトリがどこにあるかには盲目で、そうであるほかない: 整合した仕込みは往復確認の
  // 両方の半分を書くのでエントリは指し返す。`--show-toplevel` は gitfile のあるツリーを
  // 出力する。シンボリックリンクは関与しない。sha の固定は同じ書き込み者が書き換えられる
  // 記録としか比較できない。位置こそが正直な答えを持つ問いである——`worktree add` は本物の
  // 管理エントリを「メイン」リポジトリの `.git/worktrees/`、つまりマウントの外に置き、
  // 仕込まれたものは内側にあるしかない。書き込み側で同じ問いを発する `untrustedGitfile`
  // を参照。
  //
  // 例外を投げるのではなく理由付きの計測不能を返す: これはトリップワイヤであり、ポインタを
  // 信頼できないツリーこそ `unmeasured` チャネルが報告するために存在するもの——どの
  // 呼び出し元もすでにそれを「clean ではない」として扱う。
  //
  // マウントの null は 1 つの値をまとった 3 つの答え（`mountNullKind` 参照）: どの
  // レビュー用一時ディレクトリの外でもこの問いは生じず、通常のチェックアウトが余分な
  // spawn を払うことはない。マウント不能な表記は沈黙する——隔離が成立しない場所では
  // マウントは信頼境界ではない——が、拒否（リダイレクト、チェック中に消えたルート）を
  // 「取り締まる対象なし」と読むと、`mountRootFor` がマウントを断ったばかりのまさにその
  // リダイレクトを経由して計測を実行していた。観測は 1 回で、それを引き回す: 下で
  // 聞き直すと、ゲートの途中で上の問い合わせとは違う答えになり得る。
  const root = mountRootFor(cwd);
  if (root === null) {
    if (mountNullKind(cwd) === 'refused') {
      return {
        paths: [],
        total: 0,
        unmeasured:
          'the path is inside the review temp dir by spelling, but no mount ' +
          'root answered for it — a redirect or a root that vanished ' +
          'mid-check refused it, and the status below would measure ' +
          'whichever repository the pointer here names',
      };
    }
  } else {
    const target = resolvedGitDir(cwd);
    // git not answering is not "no objection", and widening this gate's budget
    // cannot make it so: the spawns below carry none at all, so a config sized
    // past it used to reach a `status` that refreshes the planted index and
    // runs its clean filter on the host. A genuine not-a-repository still
    // falls through — the walk-up check below fails closed on it with its own
    // reason.
    // git が答えないことは「異議なし」ではなく、このゲートの時間予算を広げてもそうは
    // ならない: 下の spawn には予算が全くないので、それを超える大きさの config を用意
    // すれば、仕込まれたインデックスを更新してその clean フィルタをホスト上で実行する
    // `status` にまで到達していた。本当に「リポジトリではない」場合はそのまま進む——
    // 下の「上へ辿る」チェックが独自の理由でフェイルクローズする。
    let why: string | null;
    if (target.value !== null) {
      why = untrustedPointer(cwd, target.value, cwd, root);
    } else {
      why = target.notARepository
        ? null
        : 'git could not resolve its own git dir';
    }
    if (why !== null) {
      return {
        paths: [],
        total: 0,
        unmeasured: `the .git gitfile ${why} — the status below would measure whichever repository it names, and refresh that index through whatever filters it configures`,
      };
    }
  }
  // git's discovery WALKS UP: with the `.git` file gone — a crash mid-`worktree
  // add`, a cleanup whose `rmSync` failed — `status` exits 0 against the
  // enclosing user checkout: the wrong tree's dirty state answered as this
  // one's. Fail closed the way a loud git failure below does.
  // One invocation per value: the answers are three arbitrary filesystem
  // paths, and a POSIX name may carry a newline, so no combined
  // newline-delimited answer can be split unambiguously — a healthy
  // worktree below a directory whose name holds one parses to extra
  // records, misassigns gitDir/commondir, and reports the checkout as not
  // a worktree. Measured with exactly such a directory.
  //
  // 日本語
  // git の探索は「上へ辿る」: `.git` ファイルが消えると——`worktree add` 途中のクラッシュ、
  // `rmSync` が失敗したクリーンアップ——`status` は囲む側のユーザーのチェックアウトに
  // 対して 0 で終了する: 誤ったツリーの汚れた状態が、このツリーのものとして答えられる。
  // 下の目立つ git 失敗と同じようにフェイルクローズする。
  // 値ごとに 1 回呼び出す: 答えは任意のファイルシステムパス 3 つで、POSIX の名前は改行を
  // 含み得るので、改行区切りでまとめた答えはどれも曖昧さなく分割できない——名前に改行を
  // 含むディレクトリの下にある健全なワークツリーは余分なレコードに解析され、gitDir/
  // commondir を取り違え、チェックアウトをワークツリーではないと報告する。まさにそうした
  // ディレクトリで計測済み。
  const discover = (flag: string): string | null => {
    const r = spawnSync('git', ['rev-parse', '--path-format=absolute', flag], {
      cwd,
      encoding: 'utf8',
      env: sanitizedGitEnv(),
    });
    if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
      return null;
    }
    // Remove only git's terminal record delimiter: every other byte
    // belongs to the path, so neither a split nor a trim is a parse here.
    // git の末尾のレコード区切りだけを取り除く: それ以外のバイトはすべてパスの一部
    // なので、ここでは split も trim も正しい解析ではない。
    return r.stdout.endsWith('\n') ? r.stdout.slice(0, -1) : r.stdout;
  };
  const toplevel = discover('--show-toplevel');
  const gitDir = discover('--git-dir');
  const commonDir = discover('--git-common-dir');
  let isWorktree = false;
  let anchor: string[] = [];
  let filterBlanks: NodeJS.ProcessEnv = {};
  try {
    if (
      toplevel !== null &&
      gitDir !== null &&
      commonDir !== null &&
      realpathSync(toplevel) === realpathSync(cwd)
    ) {
      isWorktree = true;
      // First, the leaf itself: a symlink AT the tree path redirects the
      // chdir and every check after it. lstat, not realpath — canonicalising
      // would resolve away the thing being looked for.
      // まず末端そのもの: ツリーのパス「にある」シンボリックリンクは chdir とその後の
      // すべてのチェックをリダイレクトする。realpath ではなく lstat——正規化すると探して
      // いる当のものを解決して消してしまう。
      if (lstatSync(cwd).isSymbolicLink()) {
        return {
          paths: [],
          total: 0,
          unmeasured:
            `the path resolves through a symlink (${resolve(cwd)}) — ` +
            'every identity check resolves through it and agrees with ' +
            'itself, while the commands below would measure wherever it ' +
            'points',
        };
      }
      // No component of the path may be a symlink: a link planted at any
      // ancestor redirects the chdir into territory holding a completely
      // genuine `git init` + `worktree add` pair with the contamination
      // COMMITTED — no forged admin entry needed, the round trip below is
      // real git state — and every check here resolves THROUGH the link
      // and agrees with itself: `--show-toplevel` answers the physical
      // forge path and the self-equality above holds. Measured: the shape
      // certified a mutant clean before the walk. The walk's stop is the
      // checkout the common dir belongs to — above that is the user's own
      // layout, and `/var` is a symlink on every macOS box — and where the
      // bound IS an ancestor of the tree path it lstats every component
      // between them and stops there. Where it is NOT, the stop test never
      // fires and the walk lstats every component up to the filesystem
      // root instead: git puts no constraint on where a linked worktree
      // lives — a review worktree under a checkout that is itself a linked
      // worktree has the MAIN checkout's common dir, a sibling of its
      // path, and a `--separate-git-dir` clone's lives wherever the user
      // put it — so those layouts are held by the round trip and the sha
      // pin below, not refused here. Refusing them on the bound alone was
      // a false positive measured against both; the walk catches a
      // redirect in either layout, and a steered bound buys a forge
      // nothing the pin and the no-record refusal do not already cost it.
      //
      // 日本語
      // パスのどの要素もシンボリックリンクであってはならない: どの祖先に仕込まれたリンク
      // でも、chdir を、汚染を「コミット済み」の完全に本物の `git init` + `worktree add` の
      // 組がある領域へリダイレクトする——偽造した管理エントリは不要で、下の往復確認は本物の
      // git の状態——そしてここのすべてのチェックはリンクを「経由して」解決され、互いに
      // 一致する: `--show-toplevel` は偽造側の物理パスを答え、上の自己一致も成立する。
      // 計測: 走査を入れる前はこの形がミュータントを clean と認証した。走査の停止点は共通
      // ディレクトリの属するチェックアウト——その上はユーザー自身のレイアウトで、どの
      // macOS でも `/var` はシンボリックリンク——で、上限がツリーのパスの祖先「である」
      // 場合はその間のすべての要素を lstat してそこで止まる。祖先で「ない」場合は停止判定が
      // 成立せず、代わりにファイルシステムのルートまですべての要素を lstat する: git は
      // リンクされたワークツリーの置き場所に制約を課さない——それ自身がリンクされた
      // ワークツリーであるチェックアウトの下のレビュー用ワークツリーは「メイン」チェック
      // アウトの共通ディレクトリ（自分のパスの兄弟）を持ち、`--separate-git-dir` の clone の
      // ものはユーザーが置いた場所にある——ので、それらのレイアウトはここで拒否するのでは
      // なく、下の往復確認と sha の固定で守る。上限だけを根拠にそれらを拒否するのは、両方に
      // 対して計測された誤検知だった。走査はどちらのレイアウトでもリダイレクトを捕まえ、
      // 上限を操作されても、偽造側は固定と記録なし時の拒否がすでに課すコスト以上の
      // 何も得られない。
      const spelled = resolve(cwd);
      const bound = dirname(commonDir);
      const redirected = redirectedAncestor(dirname(spelled), bound);
      if (redirected !== null) {
        return {
          paths: [],
          total: 0,
          unmeasured:
            `the path resolves through a symlink (${redirected}) — every ` +
            'identity check resolves through it and agrees with itself, ' +
            'while the commands below would measure wherever it points',
        };
      }
      // And the gitfile must name an admin entry that names this tree BACK.
      // The pin below freezes THIS identity for the commands after it, so a
      // gitfile swapped after this gate cannot redirect them; it cannot help
      // when the swap is already in place when the probe starts, because then
      // the gate resolves the plant too — a repository whose `core.worktree`
      // points here answers `--show-toplevel` with this path. And it freezes
      // NAMES, not what they point at: a writer active between the pin and
      // the measurement can still rewrite the pinned admin entry's HEAD,
      // index and commondir — or swap the tree path itself — and every
      // "pinned" command measures the swap. The pin raises that attack's
      // cost — the swap must now land inside one function's window — it does
      // not close it; closing wants a snapshot measured at gate time or a
      // sandbox boundary (#9556). `scratch-tree` gates its own reset on the
      // round-trip
      // for the same reason, and a planted standalone repo has no admin entry
      // to round-trip at all. The two shapes get distinct reasons: the
      // standalone repo has no `gitdir` file to "not point back", and whoever
      // triages the refusal would otherwise hunt for one that does not exist.
      // Its own try: a plant has no `gitdir` file to read, and letting that
      // ENOENT fall into the outer catch reported it as "not a git worktree",
      // which is a different and much vaguer thing than what was found.
      //
      // 日本語
      // そして gitfile は、このツリーを「指し返す」管理エントリを指していなければならない。
      // 下の固定はこの同一性をその後のコマンドのために凍結するので、このゲートの後で
      // 差し替えられた gitfile はそれらをリダイレクトできない。だがプローブ開始時にすでに
      // 差し替えが済んでいる場合は役に立たない。そのときはゲートも仕込みを解決してしまう
      // からだ——`core.worktree` がここを指すリポジトリは `--show-toplevel` にこのパスで
      // 答える。そして凍結するのは「名前」であって指す先ではない: 固定と計測の間に動く
      // 書き込み者は、固定された管理エントリの HEAD、インデックス、commondir を書き換え
      // たり、ツリーのパス自体を差し替えたりでき、「固定された」すべてのコマンドが差し
      // 替え後を計測する。固定はその攻撃のコストを上げる——差し替えは 1 つの関数の窓の中に
      // 収まらねばならなくなる——が塞ぎはしない。塞ぐにはゲート時点で計測したスナップ
      // ショットか、サンドボックス境界が必要（#9556）。`scratch-tree` も同じ理由で自身の
      // リセットを往復確認でゲートしており、仕込まれたスタンドアロンのリポジトリには往復
      // 確認すべき管理エントリがそもそもない。2 つの形には別々の理由を付ける: スタンド
      // アロンのリポジトリには「指し返さない」べき `gitdir` ファイルがなく、拒否を調べる
      // 人は存在しないものを探し回ることになるからだ。
      // 独自の try にする: 仕込みには読むべき `gitdir` ファイルがなく、その ENOENT を外側の
      // catch に落とすと「git ワークツリーではない」と報告され、それは見つかったものとは
      // 異なる、ずっと曖昧な内容だった。
      let backpointer: string | null = null;
      try {
        backpointer = readFileSync(join(gitDir, 'gitdir'), 'utf8').trim();
      } catch {
        // No admin entry at all — a standalone repository answering for this
        // path, which is exactly the shape being refused.
        // 管理エントリが全くない——このパスに対して答えるスタンドアロンのリポジトリで、
        // まさに拒否対象の形。
      }
      if (backpointer === null) {
        return {
          paths: [],
          total: 0,
          unmeasured:
            'the .git gitfile names a repository with no admin entry for ' +
            'this tree — a standalone repository answering for this path, ' +
            'whose index the commands below would measure',
        };
      }
      let pointsBack = false;
      try {
        pointsBack =
          realpathSync(dirname(resolve(gitDir, backpointer))) ===
          realpathSync(cwd);
      } catch {
        // A backpointer that does not resolve does not point back at this
        // tree. Letting the ENOENT fall into the outer catch reported the
        // shape as "not a git worktree" — a different and much vaguer thing
        // than what was found.
        // 解決できない逆ポインタはこのツリーを指し返していない。ENOENT を外側の catch に
        // 落とすと、この形を「git ワークツリーではない」と報告していた——見つかったもの
        // とは異なる、ずっと曖昧な内容だ。
      }
      if (!pointsBack) {
        return {
          paths: [],
          total: 0,
          unmeasured:
            'the .git gitfile names an admin entry that does not point back ' +
            'at this tree — the commands below would measure whichever ' +
            'repository it does name',
        };
      }
      // PIN the identity this gate just verified, for every spawn below.
      // Without it the gate is one-shot: each later command re-discovers the
      // repository through the same `.git` file the check read, and that file
      // is writable by anything running as this user — so a gitfile swapped in
      // afterwards, pointing at a repo whose index already holds the
      // contamination, answers a clean `status` for a dirty tree. Measured:
      // through discovery the swap certifies a mutant clean deterministically,
      // with no race; pinned, the same tree still reports ` M a.ts` and the
      // untracked probe file. Measured too, because a WRONG pin would be worse
      // than none: across a standalone checkout, a linked worktree, a
      // superproject with an initialised submodule and a worktree reached
      // through a symlinked ancestor, all five commands below return
      // byte-identical output pinned and unpinned.
      //
      // 日本語
      // このゲートが検証したばかりの同一性を、以下のすべての spawn のために「固定（PIN）」
      // する。これがないとゲートは 1 回きり: 後の各コマンドはチェックが読んだのと同じ
      // `.git` ファイルを通じてリポジトリを探索し直し、そのファイルはこのユーザーとして
      // 動く何者でも書き込める——だから後から差し替えた gitfile が、インデックスにすでに
      // 汚染を持つリポジトリを指せば、汚れたツリーに clean な `status` が返る。計測: 探索
      // 経由では差し替えが競合なしに決定的にミュータントを clean と認証した。固定すると、
      // 同じツリーは ` M a.ts` と未追跡のプローブファイルを報告し続けた。「誤った」固定は
      // 固定なしより悪いので、それも計測済み: スタンドアロンのチェックアウト、リンクされた
      // ワークツリー、初期化済みサブモジュールを持つスーパープロジェクト、シンボリック
      // リンクされた祖先経由で到達したワークツリーのすべてで、下の 5 つのコマンドは固定
      // ありとなしでバイト単位で同一の出力を返した。
      // 【補足】`--git-dir=` と `--work-tree=` を明示すると git は `.git` ファイルを使った
      // 探索をしなくなるので、以降 `...anchor` を付けたコマンドはこの検証済みの組だけを見る。
      anchor = [
        `--git-dir=${realpathSync(gitDir)}`,
        `--work-tree=${realpathSync(toplevel)}`,
      ];
      // And the pinned identity must hold the commit the caller fetched, when
      // the caller brings that record. The round trip above proves only that
      // the admin entry the gitfile names SAYS this tree is its worktree — a
      // same-user planter writes both halves of the pair, so a forged entry
      // beside a repo carrying the contamination as committed content passes
      // every local check and measures clean. The one thing the forge cannot
      // reproduce is the fetched head sha: committing the contamination moves
      // its HEAD. The record is only as anchored as the caller's read of it
      // — a same-user writer who rewrites it feeds the pin the forge's own
      // sha — so this is cost, not closure. Measured: through the forge the
      // pinned call answers unmeasured, where round 1's unpinned probe
      // certified a mutant clean; the sha-less probe refuses its own clean
      // verdict for the same reason (see the end of this function).
      //
      // 日本語
      // そして呼び出し元がその記録を持ってくる場合、固定した同一性は呼び出し元が fetch
      // したコミットを保持していなければならない。上の往復確認が証明するのは、gitfile が
      // 指す管理エントリが「このツリーが自分のワークツリーだ」と「言っている」ことだけ——
      // 同一ユーザーの仕込み手は組の両方の半分を書くので、汚染をコミット済み内容として持つ
      // リポジトリの横に偽造したエントリを置けば、すべてのローカルチェックを通り clean と
      // 計測される。偽造が再現できない唯一のものが fetch した head の sha だ: 汚染をコミット
      // すると HEAD が動く。記録は呼び出し元がそれを読んだ程度にしか確かでない——記録を
      // 書き換える同一ユーザーの書き込み者は、偽造側自身の sha を固定に与えられる——ので、
      // これはコストであって封鎖ではない。計測: 偽造経由では固定した呼び出しは計測不能と
      // 答え、ラウンド 1 の固定なしプローブはミュータントを clean と認証していた。sha なしの
      // プローブも同じ理由で自身の clean 判定を拒否する（この関数の末尾を参照）。
      if (expectedHeadSha !== undefined) {
        const head = spawnSync('git', [...anchor, 'rev-parse', 'HEAD'], {
          cwd,
          encoding: 'utf8',
          env: sanitizedGitEnv(),
        });
        const got =
          head.error || head.status !== 0 || typeof head.stdout !== 'string'
            ? null
            : head.stdout.trim();
        if (
          got === null ||
          got.toLowerCase() !== expectedHeadSha.toLowerCase()
        ) {
          return {
            paths: [],
            total: 0,
            unmeasured:
              got === null
                ? 'the pinned identity could not read its own HEAD — the ' +
                  'commands below would have measured a repository git ' +
                  'cannot read'
                : `the pinned identity is checked out at ${got}, not the ` +
                  `fetched PR head ${expectedHeadSha} — the gitfile names ` +
                  'a repository answering for this path, and its index is ' +
                  'what the commands below would measure',
          };
        }
      }
      // The `status` below REFRESHES the index, and a stat-stale tracked
      // file whose attributes select a content filter runs that filter's
      // `clean` (or `process`) command as part of the refresh — a repo-local
      // `filter.evil.clean` executed under the exact invocation below and
      // the tree still measured clean (git 2.43 and 2.47, live). The `-c`
      // blanks on that invocation close the two channels a fixed key names;
      // a filter's key carries a name of the planter's choosing, so the
      // names are READ first — from the repo-local config files of the
      // identity pinned above, includes followed — and every name found is
      // blanked on the measurement itself (`filterBlankEnv`), the way the
      // fixed keys are: a repository whose own config defines a filter
      // (git-lfs `--local`, git-crypt) keeps its residue measurement, where
      // a refusal would have left it unmeasured for good. What is refused is
      // a config the screen could not read to the bottom: a filter it cannot
      // see it cannot blank.
      //
      // 日本語
      // 下の `status` はインデックスを「更新」し、属性がコンテンツフィルタを選ぶ stat の
      // 古い追跡ファイルは、更新の一部としてそのフィルタの `clean`（または `process`）
      // コマンドを実行する——repo ローカルの `filter.evil.clean` が下の呼び出しそのもので
      // 実行され、しかもツリーは clean と計測された（git 2.43 と 2.47、実測）。その呼び出し
      // の `-c` による無効化は、固定のキーで名指せる 2 つのチャネルを塞ぐ。フィルタのキーは
      // 仕込み手が選んだ名前を持つので、名前を先に「読む」——上で固定した同一性の repo
      // ローカル config ファイルから、include を辿って——そして見つかった名前はすべて、
      // 固定キーと同じように計測自体の上で無効化する（`filterBlankEnv`）: 自前の config が
      // フィルタを定義するリポジトリ（git-lfs `--local`、git-crypt）は残留物の計測を保てる。
      // 拒否していたら永久に計測不能のままだった。拒否されるのは、スクリーンが最後まで
      // 読めなかった config だ: 見えないフィルタは無効化できない。
      const screen = filterCommandsIn(commonDir, realpathSync(gitDir));
      // BOTH halves here, where `checkoutFilterCommands` takes only the first.
      // This consumer does not authorise one rewrite and then stop: it hands
      // back a measurement the rest of the review acts on, and a dangling
      // include is a payload file that can land one step later, before the
      // `status` refresh that would execute it. Refusing keeps it unmeasured
      // rather than measured against a config nobody read.
      // `checkoutFilterCommands` が前半しか取らないのに対し、ここでは「両方の」半分を使う。
      // この利用者は 1 回の書き換えを許可して終わるのではなく、レビューの残りが基づいて
      // 行動する計測結果を返す。宙ぶらりんの include は、それを実行する `status` の更新の
      // 前に、1 ステップ後に着地し得るペイロードファイルである。拒否すれば、誰も読んで
      // いない config に対して計測するのではなく、計測不能のままにできる。
      const notReadToTheBottom = [...screen.unread, ...screen.dangling];
      if (notReadToTheBottom.length > 0) {
        return {
          paths: [],
          total: 0,
          unmeasured:
            'the residue measurement would run under repo-local config ' +
            'this screen could not read to the bottom: ' +
            `${describeFilterScreen(notReadToTheBottom)} — a content filter ` +
            'reached that way would execute on the index refresh, and a ' +
            'filter the screen cannot see it cannot blank; remove the ' +
            'include, or the file it names, if it is not yours',
        };
      }
      filterBlanks = filterBlankEnv(screen.filters);
    }
  } catch {
    // A cwd that no longer resolves is not a tree this probe can measure.
    // もう解決できない cwd は、このプローブが計測できるツリーではない。
    isWorktree = false;
  }
  if (!isWorktree) {
    return {
      paths: [],
      total: 0,
      unmeasured:
        'the path is not a git worktree (repository discovery walks up into ' +
        'the enclosing checkout)',
    };
  }
  const r = spawnSync(
    'git',
    [
      ...anchor,
      ...pipelineExcludeArgs(),
      // The measurement must not itself become the execution: `core.fsmonitor`
      // runs a command on `status`, and this tree's config is writable by
      // anything running as the user. Emptying it here is the same discipline
      // as the checkouts' `core.hooksPath` — the tripwire is the one command
      // that must not be steerable by the tree it is measuring. `status`
      // WRITES the index too — a stat-stale tracked file refreshes it — and
      // the write fires `post-index-change` from a repo-local `core.hooksPath`
      // (measured live on git 2.43), so the hook directory is blanked here the
      // way the checkouts blank it. Those are the two channels a FIXED key
      // names; the refresh's third channel, a content filter's `clean` or
      // `process` command, lives under a key of the planter's naming, so its
      // names come from the `filterCommandsIn` read above and are blanked
      // through `filterBlanks` in this spawn's environment — and when that
      // read could not finish, the measurement was refused above instead.
      //
      // 日本語
      // 計測そのものが実行になってはならない: `core.fsmonitor` は `status` でコマンドを
      // 実行し、このツリーの config はユーザーとして動く何者でも書き込める。ここで空に
      // するのは、チェックアウトの `core.hooksPath` と同じ規律だ——トリップワイヤは、
      // 計測しているツリーに操られてはならない唯一のコマンドである。`status` はインデックス
      // も「書き込む」——stat の古い追跡ファイルがそれを更新する——そしてその書き込みは
      // repo ローカルの `core.hooksPath` から `post-index-change` を発火させる（git 2.43 で
      // 実測）ので、チェックアウトと同様にここでもフックディレクトリを無効化する。これらが
      // 固定キーで名指せる 2 つのチャネル。更新の 3 つ目のチャネル、コンテンツフィルタの
      // `clean` や `process` コマンドは仕込み手が名付けたキーの下にあるので、その名前は上の
      // `filterCommandsIn` の読み取りから得て、この spawn の環境変数で `filterBlanks` として
      // 無効化する——そしてその読み取りが終わらなかった場合は、代わりに上で計測を拒否した。
      '-c',
      'core.fsmonitor=',
      '-c',
      'core.hooksPath=/dev/null/no-hooks',
      'status',
      '--porcelain',
      '--untracked-files=all',
      '-z',
    ],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...sanitizedGitEnv(), ...filterBlanks },
    },
  );
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    const why = r.error
      ? ((r.error as NodeJS.ErrnoException).code ?? r.error.message)
      : `git status exited ${r.status}`;
    return { paths: [], total: 0, unmeasured: why };
  }
  const records = r.stdout.split('\0').filter((rec) => rec.length > 0);
  const paths: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    // `XY <path>` — the status letters are noise to a reader; the path is what
    // it has to act on. A rename or copy spends a SECOND record on the ORIGINAL
    // path, and both names are reported: the destination is what sits in the
    // tree, and the original is what is missing from it, so a restore needs
    // both. Reporting only the destination left the reader with a `D <orig>`
    // it had never been given the name of.
    // `XY <path>`——状態文字は読み手にとってノイズで、行動の対象はパス。リネームや
    // コピーは「元の」パスに 2 つ目のレコードを使い、両方の名前を報告する: 移動先が
    // ツリーにあるもので、元がツリーから欠けているものなので、復元には両方が必要。
    // 移動先だけを報告すると、読み手は名前を知らされていない `D <orig>` を抱えることに
    // なっていた。
    const status = rec.slice(0, 2);
    paths.push(rec.slice(3));
    if (
      (status.includes('R') || status.includes('C')) &&
      i + 1 < records.length
    ) {
      paths.push(records[++i]);
    }
  }
  // `status` honors the ignore rules of the tree it measures, and those rules
  // belong to the very actor this probe exists to catch: a line appended to
  // the common repo's `info/exclude`, or a `.gitignore` planted at runtime,
  // hides the contamination — and itself — from `status`. So the untracked
  // side is listed a SECOND time under no ignore rule at all (`--others`
  // without `--exclude-standard`), and the two listings are reconciled below.
  //
  // Reporting that raw listing as residue is the obvious reconciliation and it
  // is wrong in the way a tripwire cannot afford. Measured on a healthy review
  // worktree of this repo, after the `npm ci` and build the pipeline itself
  // runs there: `git status` reported NOTHING and the raw listing reported
  // 3 957 paths — coverage HTML, `.tsbuildinfo`, husky's installed hooks. A
  // tripwire that fires on every healthy run stops being read, real
  // contamination drowns in it, and every verifier is handed `git checkout` /
  // `rm` recipes aimed at thousands of legitimate build artifacts.
  //
  // What separates the two is not the pattern, which is unbounded, but WHO
  // WROTE THE RULE. An ignore file the commit under review carries is ordinary
  // repo hygiene that every agent reading this tree sees identically; a rule
  // from anywhere else — `info/exclude`, a `.gitignore` written after the
  // checkout — is the plant. `check-ignore -v` names the source file for each
  // path, so the reconciliation asks git that question instead of inferring it
  // from the name.
  //
  // 日本語
  // `status` は計測するツリーの ignore ルールを尊重し、そのルールはこのプローブが捕まえる
  // ために存在するまさにその当事者のものだ: 共通リポジトリの `info/exclude` に追記した
  // 1 行や、実行時に仕込んだ `.gitignore` が、汚染を——そして自分自身も——`status` から
  // 隠す。だから未追跡側を、ignore ルールを一切使わずに 2 回目の一覧として取得し
  // （`--exclude-standard` なしの `--others`）、2 つの一覧を下で突き合わせる。
  //
  // その生の一覧を残留物として報告するのは明白な突き合わせ方だが、トリップワイヤには
  // 許されない形で間違っている。このリポジトリの健全なレビュー用ワークツリーで、
  // パイプライン自身がそこで実行する `npm ci` とビルドの後に計測: `git status` は何も
  // 報告せず、生の一覧は 3,957 パス——カバレッジの HTML、`.tsbuildinfo`、husky がインス
  // トールしたフック——を報告した。健全な実行のたびに発火するトリップワイヤは読まれなく
  // なり、本物の汚染はその中に埋もれ、すべての検証エージェントは何千もの正当なビルド
  // 成果物に向けた `git checkout` / `rm` の手順を渡される。
  //
  // 2 つを分けるのはパターン（無制限）ではなく、「誰がそのルールを書いたか」だ。レビュー
  // 対象のコミットが持つ ignore ファイルは、このツリーを読むすべてのエージェントが同一に
  // 見る普通のリポジトリの衛生管理である。それ以外の場所——`info/exclude`、チェックアウト
  // 後に書かれた `.gitignore`——からのルールが仕込みだ。`check-ignore -v` は各パスについて
  // ソースファイルを示すので、突き合わせは名前から推測するのではなく、その問いを git に問う。
  const others = spawnSync(
    'git',
    [...anchor, '-c', 'core.fsmonitor=', 'ls-files', '--others', '-z'],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: sanitizedGitEnv(),
    },
  );
  if (
    others.error ||
    others.status !== 0 ||
    typeof others.stdout !== 'string'
  ) {
    const why = others.error
      ? ((others.error as NodeJS.ErrnoException).code ?? others.error.message)
      : `git ls-files exited ${others.status}`;
    return { paths: [], total: 0, unmeasured: why };
  }
  const seen = new Set(paths);
  // The status set, snapshotted before the extras below join it: an ignore
  // file that appears HERE is one the working tree has edited away from the
  // commit, so whatever it hides is not something the commit vouched for.
  // status の集合を、下の追加分が加わる前にスナップショットする: ここに現れる ignore
  // ファイルは作業ツリーがコミットから編集したものなので、それが隠すものはコミットが
  // 保証したものではない。
  const editedFromHead = new Set(paths);
  const extras: string[] = [];
  for (const rec of others.stdout.split('\0')) {
    if (rec.length === 0 || seen.has(rec)) continue;
    if (inPipelineFootprint(rec)) continue;
    seen.add(rec);
    extras.push(rec);
  }
  if (extras.length > 0) {
    const hiddenBy = ignoreSourcesOf(cwd, extras, anchor);
    if (hiddenBy === null) {
      return {
        paths: paths.slice(0, cap),
        total: paths.length,
        unmeasured:
          "the ignore rules hiding this tree's untracked files could not be " +
          'attributed, so `git status` cannot be trusted to have seen them',
      };
    }
    const fromTheCommit = trackedIgnoreSources(
      cwd,
      new Set([...hiddenBy.values()].map((rule) => rule.source)),
      anchor,
    );
    for (const rec of extras) {
      const rule = hiddenBy.get(rec);
      // No rule at all means nothing hid it, so `status` should have named it
      // and did not: unattributed goes to the reader, not to silence.
      // ルールが全くない＝何もそれを隠していないのに、`status` が名指すべきところで
      // 名指さなかった: 出所不明のものは沈黙ではなく読み手に渡す。
      // 【補足】下の条件をすべて満たす（コミット由来・未編集・全隠しパターンでない
      // ルールで隠された）パスだけを正当なビルド成果物として continue で除外し、それ以外は
      // 残留物として paths に加える。
      if (
        rule !== undefined &&
        fromTheCommit.has(rule.source) &&
        // Tracked is not the same as unchanged. `ls-files` answers "is this
        // PATH in the index", and a `.gitignore` the commit carries can be
        // rewritten in the tree afterwards — at which point its rules are the
        // writer's, not the commit's, and vouch for nothing.
        // 追跡されていることと変更されていないことは別。`ls-files` は「このパスは
        // インデックスにあるか」に答えるだけで、コミットが持つ `.gitignore` は後から
        // ツリー内で書き換えられ得る——その時点でそのルールはコミットではなく書き込み者の
        // ものになり、何も保証しない。
        !editedFromHead.has(rule.source) &&
        !hidesEverything(rule.pattern)
      ) {
        continue;
      }
      paths.push(rec);
    }
  }
  // `git status` never looks INSIDE a committed gitlink (mode 160000), and
  // untracked content there does not dirty the superproject — the raw oracle
  // this probe trusts is blind there. `worktree add` leaves submodules
  // uninitialized — an absent or empty directory at the gitlink — which
  // measures clean; anything non-empty — a probe's fixtures or caches, an
  // initialized submodule — is state the status above could not see, and the
  // answer is unmeasured naming the path rather than clean. `-z` here is the
  // same protection as the status call's: under default `core.quotepath` the
  // rendered form quotes a non-ASCII gitlink name into a spelling that never
  // resolves on disk, so the entry drops out of the blind set and a dirty
  // gitlink is certified clean.
  //
  // 日本語
  // `git status` はコミットされた gitlink（モード 160000）の「中」を決して見ず、そこにある
  // 未追跡の内容はスーパープロジェクトを汚さない——このプローブが信頼する生の判定基準は
  // そこでは盲目だ。`worktree add` はサブモジュールを未初期化のまま残す——gitlink の位置に
  // 存在しないか空のディレクトリ——ので clean と計測される。空でないもの——プローブの
  // フィクスチャやキャッシュ、初期化されたサブモジュール——は上の status が見られなかった
  // 状態で、答えは clean ではなくパスを示した計測不能になる。ここの `-z` は status 呼び出し
  // と同じ保護: デフォルトの `core.quotepath` では、表示形式が非 ASCII の gitlink 名を
  // ディスク上で決して解決されない表記にクォートするので、そのエントリが盲点の集合から
  // 漏れ、汚れた gitlink が clean と認証されてしまう。
  const stage = spawnSync(
    'git',
    [...anchor, '-c', 'core.fsmonitor=', 'ls-files', '-s', '-z'],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: sanitizedGitEnv(),
    },
  );
  if (stage.error || stage.status !== 0 || typeof stage.stdout !== 'string') {
    const why = stage.error
      ? ((stage.error as NodeJS.ErrnoException).code ?? stage.error.message)
      : `git ls-files exited ${stage.status}`;
    return { paths: [], total: 0, unmeasured: why };
  }
  const blind = stage.stdout
    .split('\0')
    .filter((rec) => rec.startsWith('160000 '))
    .map((rec) => rec.slice(rec.indexOf('\t') + 1))
    .filter((gitlink) => {
      // A name carrying U+FFFD held bytes `encoding: 'utf8'` could not
      // decode — a committed gitlink can carry them — and no spelling of
      // such a name resolves on disk, so its directory cannot be proved
      // empty. That is the definition of unmeasured, not of clean.
      // U+FFFD を含む名前は `encoding: 'utf8'` がデコードできなかったバイトを持っていた
      // ——コミットされた gitlink はそれを持ち得る——そしてその名前のどの表記もディスク上で
      // 解決されないので、ディレクトリが空だと証明できない。それは clean ではなく計測
      // 不能の定義そのもの。
      if (gitlink.includes('\uFFFD')) return true;
      try {
        return readdirSync(join(cwd, gitlink)).length > 0;
      } catch (err) {
        // ABSENT is the clean shape `worktree add` leaves, and only that one
        // is treated as nothing-to-hide. Anything else — a directory this
        // process cannot read, an I/O error — is a place the status could not
        // see AND this probe could not see either, which is the definition of
        // unmeasured, not of clean.
        // 「存在しない」が `worktree add` の残す clean な形で、それだけを隠すものなしと
        // 扱う。それ以外——このプロセスが読めないディレクトリ、I/O エラー——は status も
        // このプローブも見られなかった場所で、それは clean ではなく計測不能の定義そのもの。
        return (err as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    });
  if (blind.length > 0) {
    return {
      paths: paths.slice(0, cap),
      total: paths.length,
      unmeasured:
        'git status cannot see inside the committed submodule path(s) ' +
        blind.join(', '),
    };
  }
  // The other way this oracle goes blind, and the one the scratch tree's reset
  // already refuses to certify around: `skip-worktree` and `assume-unchanged`
  // make git ignore a TRACKED file's working copy, so an edited file answers
  // `status` as clean. A reader told "clean" about a tree carrying a mutant is
  // the #9207 failure with the tripwire's own signature on it.
  //
  // `-z` for the same reason the calls above carry it, and here it also bounds
  // the output: without it `core.quotepath` octal-expands a non-ASCII name to
  // four times its length, which is the one way this call can outgrow the
  // buffer while its `-s -z` sibling fits. And it fails CLOSED like the
  // siblings — a spawn that dies leaves `status` null, which the earlier form
  // read as "no bits found" and fell through to a clean verdict.
  //
  // 日本語
  // この判定基準が盲目になるもう 1 つの経路で、スクラッチツリーのリセットがすでにそれを
  // 回避して認証することを拒否しているもの: `skip-worktree` と `assume-unchanged` は git に
  // 「追跡」ファイルの作業コピーを無視させるので、編集されたファイルが `status` に clean と
  // 答える。ミュータントを持つツリーについて「clean」と告げられた読み手は、トリップ
  // ワイヤ自身の署名付きの #9207 の失敗そのものだ。
  //
  // `-z` は上の呼び出しと同じ理由で付けるが、ここでは出力の上限にもなる: それがないと
  // `core.quotepath` が非 ASCII の名前を長さ 4 倍の 8 進表記に展開し、それが `-s -z` の兄弟が
  // 収まるのにこの呼び出しだけがバッファを超え得る唯一の経路になる。そして兄弟と同様に
  // フェイルクローズする——失敗した spawn は `status` を null のままにし、以前の形はそれを
  // 「ビットなし」と読んで clean 判定へ素通りしていた。
  // 【補足】`ls-files -v` は各行の先頭に状態タグを出す。小文字は assume-unchanged、`S` は
  // skip-worktree を表すので、下の `/^[a-zS]/` でそれらを検出する。
  const bits = spawnSync(
    'git',
    [...anchor, '-c', 'core.fsmonitor=', 'ls-files', '-v', '-z'],
    {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: sanitizedGitEnv(),
    },
  );
  if (bits.error || bits.status !== 0 || typeof bits.stdout !== 'string') {
    const why = bits.error
      ? ((bits.error as NodeJS.ErrnoException).code ?? bits.error.message)
      : `git ls-files exited ${bits.status}`;
    return { paths: paths.slice(0, cap), total: paths.length, unmeasured: why };
  }
  if (bits.stdout.split('\0').some((rec) => /^[a-zS]/.test(rec))) {
    return {
      paths: paths.slice(0, cap),
      total: paths.length,
      unmeasured:
        'the index carries skip-worktree or assume-unchanged bits, so `git ' +
        'status` cannot see edits to the tracked files they cover',
    };
  }
  // Without the caller's record nothing above distinguishes this tree from
  // a forged pair whose index already holds the contamination as committed
  // content, so a measurement no record anchored is refused rather than
  // certified — clean or dirty. The named paths are kept either way: a
  // forge answers CLEAN, never dirty, so dirty readings still point at the
  // tree and the reader can act on them. And the refusal cannot wait for
  // an EMPTY measurement: a forged pair commits the contamination and
  // leaves one unrelated untracked decoy, and the decoy alone is what the
  // residue list then carries — the committed mutant is absent from any
  // such list by construction.
  // 呼び出し元の記録がなければ、上の何ものもこのツリーを、インデックスにすでに汚染を
  // コミット済み内容として持つ偽造の組から区別できないので、記録で錨を下ろしていない
  // 計測は——clean でも汚れでも——認証せず拒否する。名前の付いたパスはどちらの場合も
  // 保持する: 偽造は clean と答え、汚れていると答えることはないので、汚れの読み取りは
  // やはりツリーを指しており、読み手はそれに基づいて行動できる。そして拒否は「空の」
  // 計測を待てない: 偽造の組は汚染をコミットし、無関係な未追跡のおとりを 1 つ残す。
  // すると残留物一覧が持つのはおとりだけで——コミットされたミュータントは構造上そうした
  // 一覧に現れない。
  if (expectedHeadSha === undefined) {
    return {
      paths: paths.slice(0, cap),
      total: paths.length,
      unmeasured:
        'the caller brought no record of the commit this tree must hold, ' +
        'and a status measured through an unanchored identity would ' +
        'certify whichever index the .git gitfile names — a forged pair ' +
        'answers clean — so the measurement is refused rather than ' +
        'certified',
    };
  }
  return { paths: paths.slice(0, cap), total: paths.length };
}

/** What a dependency farm run did, and whether it found one already standing. （依存関係ファームの実行が何をしたか、既存のファームを見つけたか） */
export interface DependencyFarm {
  /** Packages symlinked in by THIS call. （この呼び出しでシンボリックリンクしたパッケージ数） */
  linked: number;
  /** Packages this call could not link — disclosed, never silently dropped. （この呼び出しでリンクできなかったパッケージ数——黙って捨てず開示する） */
  failed: number;
  /** True when a farm was already in place, so this call had nothing to link. （ファームがすでにあり、リンクするものがなかったとき true） */
  alreadyPresent: boolean;
  /**
   * How many of the linked packages are the repo's OWN workspace members
   * (`node_modules/@scope/pkg` → `../../packages/pkg`). Those links resolve
   * back into the dependency root, so a mutation made in the disposable tree is
   * invisible to any import that goes through the package NAME. Counted so the
   * callers can say so rather than leave it as a property of the layout.
   *
   * 日本語
   * リンクしたパッケージのうち、リポジトリ「自身の」ワークスペースメンバー
   * （`node_modules/@scope/pkg` → `../../packages/pkg`）である数。それらのリンクは依存
   * ルートへ解決し戻るので、使い捨てツリーで行った変更（mutation）はパッケージ「名」を
   * 経由する import からは見えない。レイアウトの性質として放置せず、呼び出し元がそれを
   * 明言できるように数える。
   */
  selfLinked: number;
}

/**
 * Make the dependency root's installed packages resolvable from a disposable
 * tree, by symlinking each `node_modules` entry into it.
 *
 * A fresh `git worktree add` has no `node_modules`, and a per-tree `npm ci`
 * costs minutes that neither the efficacy probe's budget nor a verifier's
 * patience has. So the packages are borrowed rather than installed: the tree
 * holds the CODE under test and reads its dependencies out of the tree that
 * already installed them.
 *
 * The root farm is not the whole job in a monorepo. npm hoists what it can, but
 * a version conflict leaves packages installed under the MEMBER
 * (`packages/cli/node_modules`), and Node resolves those by walking up from the
 * importing file — so a tree with only the root farm fails to resolve exactly
 * the dependency that could not be hoisted. Measured on this repo: a scratch
 * tree with 1 560 root packages linked still could not resolve
 * `@testing-library/react` for a UI probe, because that copy lives under
 * `packages/cli`. Each workspace member's farm is therefore built too, for the
 * members the disposable tree actually contains.
 *
 * Best-effort per entry, and deliberately so: one locked or concurrently
 * unlinked package must not throw out of the run that asked for the farm (for
 * the probe, that would re-class every mutant `inconclusive`). What could not
 * be linked is counted and disclosed by the caller, never silently dropped.
 *
 * **The links are read-write, and they point OUT of the disposable tree.** A
 * probe that writes through one — `writeFileSync(require.resolve('dep/x.js'))`,
 * an `npm rebuild`, a package that writes into its own directory at runtime —
 * lands in the dependency root's copy, which is the shared review worktree, and
 * `node_modules` is gitignored so the residue probe cannot see it. Copying the
 * farm instead would cost the minutes the farm exists to save, so the contract
 * is stated rather than enforced: the tree's own files are yours, its
 * dependencies are borrowed, and a probe that needs to modify a dependency must
 * replace the LINK with a copy rather than write through it. The verifier's
 * brief says the same in the words it acts on.
 *
 * Shared by `test-efficacy`'s `-probe` tree and `scratch-tree`'s per-verifier
 * tree, which is why it sits here rather than in either of them.
 *
 * 日本語
 * 依存ルートにインストール済みのパッケージを、使い捨てツリーから解決可能にする。
 * 各 `node_modules` エントリをそこへシンボリックリンクすることで行う。
 *
 * 新規の `git worktree add` には `node_modules` がなく、ツリーごとの `npm ci` には何分も
 * かかり、efficacy プローブの時間予算にも検証エージェントの忍耐にもその余裕はない。だから
 * パッケージはインストールせず借りる: ツリーはテスト対象の「コード」を持ち、依存関係は
 * すでにインストールしたツリーから読む。
 *
 * モノレポではルートのファームだけでは足りない。npm は可能なものを巻き上げる（hoist）
 * が、バージョン衝突があるとパッケージは「メンバー」の下（`packages/cli/node_modules`）に
 * インストールされ、Node はインポートするファイルから上へ辿ってそれを解決する——そのため
 * ルートのファームだけのツリーは、まさに巻き上げられなかった依存を解決できない。この
 * リポジトリで計測: 1,560 個のルートパッケージをリンクしたスクラッチツリーでも、UI
 * プローブ用の `@testing-library/react` を解決できなかった。そのコピーは `packages/cli` の
 * 下にあるからだ。そのため、使い捨てツリーが実際に含むメンバーについて、各ワークスペース
 * メンバーのファームも構築する。
 *
 * エントリ単位でベストエフォート、しかも意図的に: ロックされた、あるいは並行して unlink
 * された 1 つのパッケージが、ファームを求めた実行から例外を投げてはならない（プローブでは
 * それがすべてのミュータントを `inconclusive` に再分類してしまう）。リンクできなかったものは
 * 数えて呼び出し元が開示し、決して黙って捨てない。
 *
 * **リンクは読み書き可能で、使い捨てツリーの「外」を指す。** それを通して書き込む
 * プローブ——`writeFileSync(require.resolve('dep/x.js'))`、`npm rebuild`、実行時に自分の
 * ディレクトリに書き込むパッケージ——は依存ルートのコピー、つまり共有のレビュー用
 * ワークツリーに着地し、`node_modules` は gitignore されているので残留物プローブには
 * 見えない。代わりにファームをコピーすると、ファームが節約するための何分もの時間が
 * かかるので、契約は強制せず明文化する: ツリー自身のファイルはあなたのもの、依存関係は
 * 借り物であり、依存を変更する必要のあるプローブはリンクを通して書き込まず、「リンク」を
 * コピーで置き換えねばならない。検証エージェントへの指示書も、それが行動する言葉で同じ
 * ことを述べている。
 *
 * `test-efficacy` の `-probe` ツリーと `scratch-tree` の検証エージェント単位のツリーで共有
 * されるので、どちらかではなくここに置いている。
 *
 * 【補足】処理の流れ:
 *   1. 依存ルートのワークスペースメンバー一覧を読み、ルート自身に解決されるメンバーを除外
 *      （ルートの外へ出るメンバーは除外せず、3 の段階で failed として数える）
 *   2. ルートの node_modules を farmNodeModules でミラー
 *   3. 使い捨てツリーに存在する各メンバーの node_modules もミラー
 *   4. `rebuild` 指定時は、ファームが所有しない node_modules を removeUnownedNodeModules で掃除
 * `opts.rebuild` は既存ファームを信用せず毎回作り直すフラグ（本番の呼び出し元はすべて指定）。
 */
export function exposeDependencies(
  probeTree: string,
  dependencyRoot: string,
  opts: { rebuild?: boolean } = {},
): DependencyFarm {
  const done: DependencyFarm = {
    linked: 0,
    failed: 0,
    alreadyPresent: false,
    selfLinked: 0,
  };
  if (probeTree === dependencyRoot) return done;
  let members: string[] = [];
  try {
    const graph = readWorkspacePackages(dependencyRoot);
    // `skipped` members are real directories npm links; the graph just cannot
    // model their ownership. Farming them costs one directory read each and
    // spares a probe an unresolvable import in a package that does exist.
    // `skipped` のメンバーは npm がリンクする実在のディレクトリで、グラフがその所有関係を
    // モデル化できないだけ。それらをファーム化するコストはディレクトリ読み取り 1 回ずつで、
    // 実在するパッケージでの解決不能な import からプローブを救う。
    members = [...graph.packages.map((p) => p.dir), ...graph.skipped];
  } catch {
    // The workspace graph is an optimization on top of the root farm: a
    // manifest that will not read costs the tree its nested packages, never
    // the farm it already has.
    // ワークスペースグラフはルートのファームの上に乗る最適化に過ぎない: 読めない
    // マニフェストはツリーから入れ子のパッケージを失わせるだけで、すでにあるファームは
    // 失わせない。
  }
  // The member list comes from the ROOT MANIFEST OF THE CODE UNDER REVIEW, and
  // the farm loop both deletes and creates at the paths it names — so it is
  // treated as the untrusted input it is. `workspaces: ["../.."]` resolves to
  // a directory outside both trees (a scratch tree is a sibling, so the same
  // one for source and target), and the farm's opening `rmSync` would take
  // that directory's `node_modules` — the reviewer's own, in the layout this
  // pipeline builds. `realpathSync` rather than string arithmetic because a
  // COMMITTED SYMLINK at a workspace path is fully contained as a string and
  // still lands the same delete outside the tree; `readWorkspacePackages`
  // deliberately follows such links, because npm does.
  //
  // 日本語
  // メンバー一覧は「レビュー対象コードのルートマニフェスト」から来て、ファームのループは
  // それが示すパスで削除と作成の両方を行う——だから信頼できない入力として扱う。
  // `workspaces: ["../.."]` は両方のツリーの外にあるディレクトリに解決され（スクラッチ
  // ツリーは兄弟なので、ソースとターゲットで同じもの）、ファーム冒頭の `rmSync` がその
  // ディレクトリの `node_modules`——このパイプラインが作るレイアウトではレビュアー自身の
  // もの——を消してしまう。文字列計算ではなく `realpathSync` を使うのは、ワークスペース
  // パスにある「コミットされたシンボリックリンク」は文字列としては完全に内側に収まって
  // いても、同じ削除をツリーの外に着地させるからだ。`readWorkspacePackages` は npm が
  // そうするので、意図的にそうしたリンクを辿る。
  const memberSources = members
    .map((dir) => ({
      dir,
      source: containedIn(dependencyRoot, dir),
    }))
    // A member that resolves to the dependency ROOT is not a member. npm
    // accepts `workspaces: ["."]` in a root manifest and creates the self-link
    // itself, and `containedIn(root, '.')` answers the root — which would put
    // the whole shared review worktree into the whitelist below, so ANY
    // `node_modules` link resolving anywhere inside it would be mirrored into
    // the disposable tree as a read-write channel back. Reachable from a
    // committed manifest with nothing executed, which is the line this file
    // draws elsewhere.
    // 依存「ルート」に解決されるメンバーはメンバーではない。npm はルートマニフェストの
    // `workspaces: ["."]` を受け付け、自己リンクを自分で作る。`containedIn(root, '.')` は
    // ルートを返す——すると共有のレビュー用ワークツリー全体が下のホワイトリストに入り、
    // その内側のどこかに解決される「任意の」`node_modules` リンクが、読み書き可能な逆流
    // チャネルとして使い捨てツリーにミラーされてしまう。何も実行せずコミットされた
    // マニフェストだけで到達でき、それはこのファイルが他所で引いている一線に当たる。
    .filter((m) => {
      if (m.source === null) return true;
      try {
        return realpathSync(m.source) !== realpathSync(dependencyRoot);
      } catch {
        return true;
      }
    });
  // What a farm entry's symlink may resolve to, decided ONCE for every farm
  // this call builds: a `node_modules` it borrows from, or a workspace member
  // directory — npm's self-links. The resolved member directories are the
  // whitelist; everything else a committed symlink under `node_modules` names
  // is a PR-controlled channel out of the disposable tree (see
  // farmNodeModules).
  // ファームのエントリのシンボリックリンクがどこへ解決されてよいかを、この呼び出しが
  // 作るすべてのファームについて「一度だけ」決める: 借用元の `node_modules`、または
  // ワークスペースメンバーのディレクトリ——npm の自己リンク。解決済みのメンバー
  // ディレクトリがホワイトリストであり、`node_modules` 配下のコミットされたシンボリック
  // リンクがそれ以外を指すなら、それは使い捨てツリーから外へ出る PR 制御のチャネルだ
  // （farmNodeModules 参照）。
  let rootNm: string | null = null;
  try {
    const nm = join(dependencyRoot, 'node_modules');
    if (lstatSync(nm).isDirectory()) rootNm = realpathSync(nm);
  } catch {
    // No install at the root: nothing can resolve there.
    // ルートにインストールがない: そこへは何も解決されない。
  }
  const containment = {
    rootNm,
    selfLinks: new Set<string>(
      memberSources.flatMap((m) => (m.source === null ? [] : [m.source])),
    ),
  };
  farmNodeModules(
    dependencyRoot,
    probeTree,
    done,
    containment,
    opts.rebuild === true,
  );
  // Every `node_modules` this call recreates. Anything else carrying the name
  // inside the disposable tree — a probe's own install at an intermediate path
  // Node resolves BEFORE the root farm, a module stub planted there between
  // two runs — survives the rebuild otherwise, and whatever occupies it
  // decides module resolution for every later run in that tree.
  // この呼び出しが作り直すすべての `node_modules`。使い捨てツリー内でその名前を持つ
  // それ以外のもの——Node がルートのファームより「先に」解決する中間パスにプローブが
  // 自分でインストールしたもの、2 回の実行の間にそこへ仕込まれたモジュールのスタブ——は、
  // そうしないと再構築を生き延び、そこを占めるものがそのツリーでの以降すべての実行の
  // モジュール解決を決めてしまう。
  const owned = new Set<string>([join(probeTree, 'node_modules')]);
  for (const { dir, source } of memberSources) {
    const target = containedIn(probeTree, dir);
    if (!source || !target) {
      // Only count it when the member exists at all — a workspace glob that
      // matches nothing is ordinary, an escape is not.
      // メンバーが実在する場合だけ数える——何にも一致しないワークスペースの glob は
      // 普通のことだが、外への脱出はそうではない。
      if (existsSync(join(dependencyRoot, dir))) done.failed++;
      continue;
    }
    // Only for a member the disposable tree holds. A workspace the tree does
    // not contain has nothing to resolve FROM, and creating its directory just
    // to hang a `node_modules` off it would put a path in the tree that its
    // commit does not have.
    // 使い捨てツリーが持つメンバーに対してだけ行う。ツリーが含まないワークスペースには
    // 解決の起点となるものがなく、`node_modules` をぶら下げるためだけにそのディレクトリを
    // 作ると、コミットにないパスをツリーに置くことになる。
    if (!existsSync(target)) continue;
    owned.add(join(target, 'node_modules'));
    // Per member, not around the loop: one unreadable member used to abort the
    // walk, so every alphabetically later member silently went unfarmed while
    // `failed` stayed 0 and the caller reported success.
    // ループ全体ではなくメンバーごとに try する: 以前は読めないメンバー 1 つが走査を
    // 中断させ、アルファベット順でそれ以降のメンバーはすべて黙ってファーム化されず、
    // `failed` は 0 のまま呼び出し元は成功を報告していた。
    try {
      farmNodeModules(source, target, done, containment, opts.rebuild === true);
    } catch {
      done.failed++;
    }
  }
  if (opts.rebuild === true) {
    // The disclosure walk presents realpath'd spellings of what it finds
    // while `owned` holds the caller's — on a host whose tree path carries
    // a symlinked ancestor (macOS's `/var` vs `/private/var`) the two
    // disagree, and the farm this call just re-linked counted a phantom
    // failure. Normalize the set once, here, rather than at every
    // comparison.
    // 開示用の走査は見つけたものを realpath 済みの表記で示すが、`owned` は呼び出し元の
    // 表記を持つ——ツリーのパスにシンボリックリンクされた祖先があるホスト（macOS の
    // `/var` 対 `/private/var`）では両者が食い違い、この呼び出しが再リンクしたばかりの
    // ファームが幻の失敗として数えられていた。比較のたびではなく、ここで一度だけ集合を
    // 正規化する。
    for (const path of [...owned]) {
      try {
        owned.add(realpathSync(path));
      } catch {
        // A concurrent unlink is the only throw; the as-spelled entry
        // still matches.
        // 例外が出るのは並行 unlink のときだけ。表記どおりのエントリはまだ一致する。
      }
    }
    removeUnownedNodeModules(probeTree, owned, done);
  }
  return done;
}

/**
 * Wipe every `node_modules` in a disposable tree that the farm does not
 * recreate, for callers passing `rebuild`.
 *
 * The farm owns the tree root's `node_modules` and one per workspace member;
 * Node's resolution walks UP from the importing file, so a `node_modules` at
 * ANY other path — `packages/node_modules` in a `workspaces: ["packages/*"]`
 * repo is the one measured — resolves before the root farm. The tree is
 * reused across probe runs with only this function between them, so whatever
 * a previous run left at such a path decides every later verdict; that is
 * precisely the shape the rebuild discipline exists to catch.
 *
 * The walk never follows links — farm entries are symlinks pointing OUT of
 * the tree — and skips the owned paths entirely: with `rebuild` the farm has
 * already wiped and re-linked them. `.git` holds nothing that resolves as a
 * dependency.
 *
 * 日本語
 * `rebuild` を渡す呼び出し元向けに、使い捨てツリー内でファームが作り直さないすべての
 * `node_modules` を消去する。
 *
 * ファームが所有するのはツリールートの `node_modules` と、ワークスペースメンバーごとに
 * 1 つずつ。Node の解決はインポートするファイルから「上へ」辿るので、それ以外の「任意の」
 * パスにある `node_modules`——`workspaces: ["packages/*"]` のリポジトリでの
 * `packages/node_modules` が計測された例——はルートのファームより先に解決される。ツリーは
 * プローブの実行間でこの関数だけを挟んで再利用されるので、前回の実行がそうしたパスに
 * 残したものが以降のすべての判定を決めてしまう。それこそ rebuild の規律が捕まえるために
 * 存在する形だ。
 *
 * 走査はリンクを決して辿らず——ファームのエントリはツリーの「外」を指すシンボリック
 * リンク——所有パスは丸ごと飛ばす: `rebuild` ではファームがすでにそれらを消去して再リンク
 * している。`.git` には依存として解決されるものは何もない。
 */
function removeUnownedNodeModules(
  tree: string,
  owned: Set<string>,
  done: DependencyFarm,
): void {
  // Symlinked directories that resolve back inside the tree, judged after the
  // walk — see the branch that fills this.
  // ツリーの内側へ解決し戻るシンボリックリンクされたディレクトリ。走査の後で判定する
  // ——これを埋める分岐を参照。
  const inTreeLinks: string[] = [];
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      done.failed++;
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      // Case-INSENSITIVE: APFS and NTFS are the two filesystems this file
      // already special-cases (macOS path spellings, Windows junctions), and on
      // both a `Node_Modules` a probe created resolves exactly like the real
      // one while an exact-match sweep walks past it.
      // 大文字小文字を「区別しない」: このファイルがすでに特別扱いしている 2 つの
      // ファイルシステム、APFS と NTFS（macOS のパス表記、Windows のジャンクション）では、
      // プローブが作った `Node_Modules` は本物とまったく同じように解決されるのに、完全一致の
      // 掃除はそれを素通りしてしまう。
      if (entry.name.toLowerCase() === 'node_modules') {
        // `isOwned` asks both spellings: the set holds the root as the caller
        // spelled the tree and each member as `containedIn` resolved it, and on
        // macOS those disagree (`/var/…` vs `/private/var/…`).
        // `isOwned` は両方の表記で問う: 集合はルートを呼び出し元の表記で、各メンバーを
        // `containedIn` が解決した表記で持ち、macOS ではそれらが食い違う
        // （`/var/…` 対 `/private/var/…`）。
        if (!isOwned(owned, full)) {
          try {
            rmSync(full, { recursive: true, force: true });
          } catch {
            // Same best-effort contract as the farm itself: a wipe that throws
            // must not re-class every probe `inconclusive`. But it is COUNTED —
            // a planted `node_modules` that resists deletion otherwise survives
            // every rebuild and decides later verdicts with nothing disclosed.
            // ファーム自体と同じベストエフォートの契約: 消去が例外を投げても、すべての
            // プローブを `inconclusive` に再分類してはならない。だが「数える」——削除に
            // 抵抗する仕込まれた `node_modules` は、そうしないとすべての再構築を生き延び、
            // 何も開示されないまま以降の判定を決めてしまう。
            done.failed++;
          }
        }
        continue;
      }
      if (entry.name === '.git') continue;
      if (entry.isSymbolicLink()) {
        // Never FOLLOWED — the farm's own entries are links pointing out of the
        // tree, and following one would walk into the shared worktree. But a
        // link the COMMIT contains can hide a `node_modules` from every
        // rebuild, so a link that resolves back INSIDE this tree is disclosed
        // rather than silently skipped: the caller reports what it could not
        // clear.
        // 決して「辿らない」——ファーム自身のエントリはツリーの外を指すリンクで、それを
        // 辿ると共有ワークツリーに入り込む。だが「コミット」に含まれるリンクは
        // `node_modules` をすべての再構築から隠し得るので、ツリーの「内側」へ解決し戻る
        // リンクは黙って飛ばさず開示する: 呼び出し元は消せなかったものを報告する。
        try {
          const real = realpathSync(full);
          const root = realpathSync(tree);
          if (!statSync(full).isDirectory()) {
            // A link to a FILE hides no directory tree.
            // 「ファイル」へのリンクはディレクトリツリーを隠さない。
          } else if (real === root || real.startsWith(root + sep)) {
            inTreeLinks.push(real);
          } else {
            // Resolving OUT of the tree, and this half was silently skipped:
            // the in-tree case got the disclosure and the outside case — the
            // one a COMMITTED `vendor -> ../stash` produces with no execution
            // at all — reported `{linked: n, failed: 0}` while a planted
            // `node_modules` under the target steered resolution for every
            // later run (Node realpaths the importing file, so an import under
            // the link resolves in the stash). The state cannot be wiped from
            // here — it is outside the tree this function owns — so it is
            // COUNTED, which is what the contract promises.
            // ツリーの「外」へ解決されるもので、こちら側は黙って飛ばされていた: ツリー内の
            // ケースは開示されたのに外側のケース——コミットされた `vendor -> ../stash` が
            // 何も実行せずに生み出すもの——は `{linked: n, failed: 0}` と報告され、リンク先
            // 配下に仕込まれた `node_modules` が以降すべての実行の解決を操っていた（Node は
            // インポートするファイルを realpath するので、リンク配下の import は stash 内で
            // 解決される）。この状態はここからは消去できない——この関数が所有するツリーの
            // 外にある——ので「数える」。それが契約の約束である。
            done.failed++;
          }
        } catch {
          // Dangling or unreadable: nothing resolvable to hide anything.
          // 宙ぶらりんか読めない: 何かを隠せるような解決可能なものはない。
        }
        continue;
      }
      if (!entry.isDirectory()) continue;
      walk(full);
    }
  };
  walk(tree);
  // Now that the walk has wiped what it could reach: a link still leading to a
  // `node_modules` this call neither owns nor deleted is dependency state that
  // survives every rebuild, and the caller says so rather than the tree hiding
  // it. Owned farms are the ones this call just re-linked.
  // 走査が届く範囲を消去し終えた今: この呼び出しが所有も削除もしていない `node_modules` へ
  // まだ通じているリンクは、すべての再構築を生き延びる依存状態であり、ツリーがそれを
  // 隠すのではなく呼び出し元がそれを明言する。所有ファームはこの呼び出しが再リンクした
  // ばかりのもの。
  for (const real of inTreeLinks) {
    if (isOwned(owned, real)) continue;
    if (holdsNodeModules(real, owned)) done.failed++;
  }
}

/**
 * Is this path one of the farms the current call built?
 *
 * `owned` mixes spellings by construction — the tree root as the caller spelled
 * it, each member as `containedIn` resolved it — and a path reached through a
 * symlink arrives in a third. Comparing one spelling was how the disclosure
 * below counted a failure for a farm the same call had just re-linked, so both
 * the given path and its resolved form are asked.
 *
 * 日本語
 * このパスは現在の呼び出しが構築したファームの 1 つか？
 *
 * `owned` は構造上、表記が混在する——ツリールートは呼び出し元の表記、各メンバーは
 * `containedIn` が解決した表記——そしてシンボリックリンク経由で到達したパスは 3 つ目の
 * 表記で届く。1 つの表記だけで比較していたせいで、下の開示処理が同じ呼び出しで再リンク
 * したばかりのファームを失敗として数えていた。だから与えられたパスとその解決形の両方で
 * 問う。
 */
function isOwned(owned: Set<string>, path: string): boolean {
  if (owned.has(path)) return true;
  try {
    return owned.has(realpathSync(path));
  } catch {
    return false;
  }
}

/**
 * Does this subtree hold a `node_modules` at any depth?
 *
 * Used only to DISCLOSE what the wipe walk deliberately did not follow: a
 * symlinked directory inside the tree can hide dependencies from every rebuild,
 * and the walk must not follow it (the farm's own entries are links out of the
 * tree), so the honest answer is a counted failure rather than silence.
 *
 * 日本語
 * このサブツリーのどこかの深さに `node_modules` があるか？
 *
 * 消去の走査が意図的に辿らなかったものを「開示」するためだけに使う: ツリー内の
 * シンボリックリンクされたディレクトリはすべての再構築から依存を隠し得るが、走査はそれを
 * 辿ってはならない（ファーム自身のエントリはツリー外へのリンク）ので、正直な答えは沈黙
 * ではなく、数えられた失敗である。
 */
function holdsNodeModules(dir: string, owned: Set<string>): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    // A farm this call owns is not hidden dependency state — it is the
    // dependency state, re-linked moments ago.
    // この呼び出しが所有するファームは隠された依存状態ではない——それこそ正規の依存
    // 状態で、ついさっき再リンクしたものだ。
    if (entry.name.toLowerCase() === 'node_modules') {
      if (!isOwned(owned, full)) return true;
      continue;
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (entry.name === '.git') continue;
    if (holdsNodeModules(full, owned)) return true;
  }
  return false;
}

/**
 * `<root>/<dir>` when it really is inside `<root>`, and null when it is not.
 *
 * Both halves are resolved through symlinks before the comparison, so neither a
 * `..` in the manifest's own string nor a committed symlink at the member path
 * can point the caller's `rmSync` outside the tree it was given. A directory
 * that does not exist yet resolves through its nearest existing ancestor, which
 * is the case a fresh probe tree hits for every member it does not contain.
 *
 * 日本語
 * `<root>/<dir>` が本当に `<root>` の内側にあればそのパス、なければ null。
 *
 * 比較の前に両辺をシンボリックリンク経由で解決するので、マニフェストの文字列中の `..` も、
 * メンバーパスにあるコミットされたシンボリックリンクも、呼び出し元の `rmSync` を渡された
 * ツリーの外へ向けることはできない。まだ存在しないディレクトリは最も近い既存の祖先を
 * 通して解決される。新しいプローブツリーが、自分の含まない各メンバーについて出会う
 * ケースである。
 *
 * 【注意: 実装との差異】実装は `existsSync(full) ? realpathSync(full) : full` で、
 * 存在しない場合は realpath 済みの `base` に `dir` を字句的に結合したパスをそのまま返し、
 * 中間の既存祖先は realpath しない（祖先がシンボリックリンクでも検出されない）。
 * ただし呼び出し元 exposeDependencies は、ターゲットが存在しないメンバーをスキップする。
 */
function containedIn(root: string, dir: string): string | null {
  try {
    const base = realpathSync(resolve(root));
    const full = resolve(base, dir);
    const real = existsSync(full) ? realpathSync(full) : full;
    return real === base || real.startsWith(base + sep) ? real : null;
  } catch {
    return null;
  }
}

/**
 * The file a farm this code built leaves behind, so a later call can tell its
 * own work from anything else that happens to sit at that path.
 *
 * `node_modules` is gitignored, which is what lets a scratch tree's reset spare
 * it — and equally what lets a probe's own `npm install`, a killed install, or
 * a planted module stub survive that reset. Without a marker the reuse path
 * certified any non-empty directory as "the farm already in place", and every
 * later probe in that shard resolved its imports through whatever was there.
 *
 * 日本語
 * このコードが構築したファームが残すファイル。後の呼び出しが、自分の作業と、たまたま
 * そのパスにある他のものとを区別できるようにする。
 *
 * `node_modules` は gitignore されており、だからスクラッチツリーのリセットはそれを残せる
 * ——そして同じ理由で、プローブ自身の `npm install`、中断されたインストール、仕込まれた
 * モジュールのスタブもそのリセットを生き延びる。マーカーがないと、再利用経路は空でない
 * 任意のディレクトリを「すでにあるファーム」と認証し、そのシャードの以降のすべての
 * プローブがそこにあるものを通して import を解決していた。
 */
const FARM_MARKER = '.qwen-review-farm';

/**
 * Where a farm entry's symlink may resolve.
 *
 * `internal` — inside a `node_modules` the farm borrows from: the ordinary
 * shape, and pnpm-style links into the dependency root's store. `self` — an
 * npm workspace SELF-link (`@scope/pkg` → `../../packages/pkg`), resolving
 * to a member directory. Those are the links a disposable tree cannot make
 * local: they resolve to the dependency root's copy, which is the tree the
 * caller is trying to stay out of, so a mutation made in the disposable tree
 * is invisible to any import that goes through the package NAME rather than
 * a relative path. Re-pointing them at the disposable tree would break
 * resolution outright for a package whose entry point is a build artifact
 * the fresh checkout does not have — so they are counted and disclosed
 * instead of silently mirrored. null — anywhere else: a commit can name it
 * (force-add defeats gitignore), and the disposable tree must not reach it.
 *
 * 日本語
 * ファームのエントリのシンボリックリンクがどこへ解決されてよいか。
 *
 * `internal`——ファームが借用する `node_modules` の内側: 普通の形で、依存ルートのストアへの
 * pnpm 形式のリンクも含む。`self`——npm ワークスペースの「自己」リンク（`@scope/pkg` →
 * `../../packages/pkg`）で、メンバーディレクトリへ解決される。それらは使い捨てツリーが
 * ローカル化できないリンクだ: 依存ルートのコピー、つまり呼び出し元が立ち入らないように
 * しているツリーへ解決されるので、使い捨てツリーで行った変更は、相対パスではなく
 * パッケージ「名」経由の import からは見えない。それらを使い捨てツリーへ向け直すと、
 * エントリポイントが新規チェックアウトにないビルド成果物であるパッケージの解決が完全に
 * 壊れる——だから黙ってミラーするのではなく数えて開示する。null——それ以外のどこか:
 * コミットはそれを指せる（force-add は gitignore を無効化する）し、使い捨てツリーはそこへ
 * 到達してはならない。
 */
function farmLinkVerdict(
  real: string,
  sourceNm: string,
  containment: { rootNm: string | null; selfLinks: ReadonlySet<string> },
): 'internal' | 'self' | null {
  if (insideDir(sourceNm, real)) return 'internal';
  if (containment.rootNm !== null && insideDir(containment.rootNm, real)) {
    return 'internal';
  }
  for (const member of containment.selfLinks) {
    if (insideDir(member, real)) return 'self';
  }
  return null;
}

function insideDir(base: string, real: string): boolean {
  return real === base || real.startsWith(base + sep);
}

/**
 * Was this farm built by this code, for this dependency root?
 *
 * Existence alone is not provenance: `node_modules` is gitignored by
 * convention, not by rule, so a pull request can force-add
 * `node_modules/.qwen-review-farm` beside its own module stubs and `git
 * worktree add` will check both out — PR CONTENT reaching the certification
 * path with no execution at all. The marker therefore records the dependency
 * root it was built from, and a marker that does not name this one is not ours.
 * (The callers that reuse a tree across probe runs pass `rebuild` and never
 * consult this at all.)
 *
 * 日本語
 * このファームは、このコードが、この依存ルートのために構築したものか？
 *
 * 存在だけでは出所の証明にならない: `node_modules` が gitignore されるのは規則ではなく
 * 慣習なので、プルリクエストは自前のモジュールスタブの横に
 * `node_modules/.qwen-review-farm` を force-add でき、`git worktree add` は両方をチェック
 * アウトする——何も実行せずに PR の内容が認証経路に到達する。だからマーカーは構築元の
 * 依存ルートを記録し、これを指していないマーカーは自分のものではない。（プローブ実行を
 * またいでツリーを再利用する呼び出し元は `rebuild` を渡し、これを一切参照しない。）
 */
function marksOurFarm(target: string, sourceDir: string): boolean {
  try {
    return (
      readFileSync(join(target, FARM_MARKER), 'utf8').trim() ===
      resolve(sourceDir)
    );
  } catch {
    return false;
  }
}

/**
 * One directory's `node_modules`, mirrored entry by entry.
 *
 * A directory that already has one is left alone only for callers that do NOT
 * pass `rebuild` — and that case is RECORDED rather than merely skipped:
 * `{linked: 0, failed: 0}` otherwise reads the same whether the farm was
 * already standing or the source had nothing to link (a killed `npm install`
 * leaves a `node_modules` holding one lockfile), and the two want opposite
 * things said to the verifier — "your harness is ready" versus "no harness
 * will start here". The production callers — scratch-tree's reuse path and
 * the probe suite — all pass `rebuild`, so a standing farm is wiped and
 * re-linked every time; the reuse branch is reachable only from tests.
 *
 * 日本語
 * 1 つのディレクトリの `node_modules` を、エントリ単位でミラーする。
 *
 * すでに持っているディレクトリがそのまま残されるのは `rebuild` を渡さ「ない」呼び出し元に
 * 対してだけ——そしてその場合は単に飛ばすのではなく「記録する」: そうしないと
 * `{linked: 0, failed: 0}` は、ファームがすでにあった場合と、ソースにリンクするものが
 * なかった場合（中断された `npm install` は lockfile 1 つだけの `node_modules` を残す）とで
 * 同じに見え、両者は検証エージェントに正反対のことを告げたい——「ハーネスは準備
 * できている」と「ここではハーネスは起動しない」。本番の呼び出し元——scratch-tree の
 * 再利用経路とプローブスイート——はすべて `rebuild` を渡すので、既存のファームは毎回
 * 消去・再リンクされる。再利用の分岐に到達するのはテストからだけである。
 *
 * 【補足】`done` は呼び出し元と共有する集計オブジェクトで、この関数は値を返さず
 * `done.linked` / `done.failed` などを直接書き換える（参照渡しの副作用で結果を返す設計）。
 */
function farmNodeModules(
  sourceDir: string,
  targetDir: string,
  done: DependencyFarm,
  containment: { rootNm: string | null; selfLinks: ReadonlySet<string> },
  rebuild = false,
): void {
  const source = join(sourceDir, 'node_modules');
  const target = join(targetDir, 'node_modules');
  if (!existsSync(source)) {
    // With `rebuild`, the target is cleared even when there is nothing to link
    // from: the caller is resetting a tree it will hand to another probe, and a
    // farm the PREVIOUS probe installed there (a member whose source has no
    // `node_modules`, or a root the review worktree never installed) would
    // otherwise survive a reset the report calls pristine.
    // `rebuild` では、リンク元が何もなくてもターゲットを消去する: 呼び出し元は別の
    // プローブに渡すツリーをリセットしており、「前の」プローブがそこにインストールした
    // ファーム（ソースに `node_modules` のないメンバー、あるいはレビュー用ワークツリーが
    // 一度もインストールしなかったルート）は、そうしないとレポートが無垢と呼ぶリセットを
    // 生き延びてしまう。
    if (rebuild) {
      // `lstatSync`, not `existsSync`: the latter follows links, so a DANGLING
      // symlink at the target read as absent and the wipe was skipped — while
      // the link itself stayed to redirect whatever wrote there next.
      // `existsSync` ではなく `lstatSync`: 前者はリンクを辿るので、ターゲットにある
      // 宙ぶらりんのシンボリックリンクは不在と読まれて消去が飛ばされ——リンク自体は
      // 残って、次にそこへ書き込むものをリダイレクトしていた。
      try {
        lstatSync(target);
        rmSync(target, { recursive: true, force: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') done.failed++;
      }
    }
    return;
  }
  // `existsSync` follows links, so a symlink at the dependency root's
  // `node_modules` would redirect every farm — every probe tree of every shard
  // — at whatever it points to. A real install is a directory.
  // `existsSync` はリンクを辿るので、依存ルートの `node_modules` にあるシンボリック
  // リンクは、すべてのファーム——すべてのシャードのすべてのプローブツリー——をリンク先へ
  // リダイレクトしてしまう。本物のインストールはディレクトリである。
  try {
    if (!lstatSync(source).isDirectory()) {
      done.failed++;
      return;
    }
  } catch {
    done.failed++;
    return;
  }
  let sourceNm: string;
  try {
    sourceNm = realpathSync(source);
  } catch {
    done.failed++;
    return;
  }
  // `lstatSync`, not `existsSync`: the latter follows links, so a DANGLING
  // symlink at the target reads as absent, the wipe below is skipped, and
  // `mkdirSync` dies EEXIST on every attempt. A PR can commit `node_modules`
  // as exactly that — force-add defeats gitignore — and `checkout --force` /
  // `clean -ffdx` both spare a TRACKED symlink, so every reset recreates the
  // shape. Same hazard, and same fix, as the no-source branch above.
  // `existsSync` ではなく `lstatSync`: 前者はリンクを辿るので、ターゲットにある宙ぶらりんの
  // シンボリックリンクは不在と読まれ、下の消去が飛ばされ、`mkdirSync` が毎回 EEXIST で
  // 失敗する。PR は `node_modules` をまさにその形でコミットできる——force-add は gitignore を
  // 無効化する——そして `checkout --force` / `clean -ffdx` はどちらも「追跡された」
  // シンボリックリンクを残すので、リセットのたびにその形が再現される。上のソースなしの
  // 分岐と同じ危険、同じ対処。
  let targetPresent = true;
  try {
    lstatSync(target);
  } catch {
    targetPresent = false;
  }
  if (targetPresent) {
    // A standing farm counts only if THIS code built it: the marker is the
    // difference between "the packages I linked last time" and "whatever a
    // probe left in the one directory it is allowed to install into". Anything
    // else at that path is cleared and re-linked, because a probe's leftover
    // module resolving as a dependency is a wrong verdict with a deterministic
    // source tag on it. `rebuild` goes further and distrusts even a marked
    // farm — the caller that reuses a tree ACROSS probe runs cannot know what
    // ran in it, and re-linking costs a second where trusting costs a verdict.
    // 既存のファームが有効なのは「このコード」が構築した場合だけ: マーカーが「前回自分が
    // リンクしたパッケージ」と「プローブがインストールを許された唯一のディレクトリに残した
    // もの」の違いである。そのパスにあるそれ以外のものは消去して再リンクする。プローブの
    // 残したモジュールが依存として解決されるのは、決定的な出所タグ付きの誤判定だからだ。
    // `rebuild` はさらに踏み込み、マーカー付きのファームすら信用しない——プローブ実行を
    // またいでツリーを再利用する呼び出し元は、その中で何が実行されたか知り得ず、再リンクの
    // コストは 1 秒、信用のコストは判定そのものだ。
    if (!rebuild && marksOurFarm(target, sourceDir)) {
      done.alreadyPresent = true;
      return;
    }
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // Cannot clear it: leave it, and report nothing linked rather than
      // claiming a farm this code did not build.
      // 消せない: 残しておき、このコードが構築していないファームを主張するのではなく、
      // 何もリンクしなかったと報告する。
      done.failed++;
      return;
    }
  }
  try {
    mkdirSync(target);
  } catch {
    // Same best-effort contract as the per-entry steps below: a farm that
    // cannot be created costs a harness, and must not throw out of the run
    // that asked for it.
    // 下のエントリ単位の手順と同じベストエフォートの契約: 作れないファームはハーネスを
    // 失わせるが、それを求めた実行から例外を投げてはならない。
    done.failed++;
    return;
  }
  // 【補足】Windows ではディレクトリへのシンボリックリンクに管理者権限が要る場合がある
  // ため、権限不要のジャンクション（junction）を使う。
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  let entries: Dirent[];
  try {
    entries = readdirSync(source, { withFileTypes: true });
  } catch {
    // The source is the SHARED review worktree: a concurrent `npm ci` there can
    // unlink it between the `existsSync` above and this read.
    // ソースは「共有」のレビュー用ワークツリー: そこで並行して走る `npm ci` が、上の
    // `existsSync` とこの読み取りの間にそれを unlink し得る。
    done.failed++;
    return;
  }
  const before = done.linked;
  for (const entry of entries) {
    if (entry.name === '.vite' || entry.name === '.vite-temp') continue;
    const sourceEntry = join(source, entry.name);
    const targetEntry = join(target, entry.name);
    // Every per-entry step is guarded: this is best-effort, so one locked or
    // concurrently-unlinked entry must not throw out of the probe run (which
    // would mark every probe `inconclusive`). What cannot be linked is counted
    // and disclosed by the caller — never silently dropped.
    // エントリ単位のすべての手順をガードする: これはベストエフォートなので、ロックされた、
    // あるいは並行して unlink された 1 つのエントリがプローブ実行から例外を投げては
    // ならない（すべてのプローブが `inconclusive` になってしまう）。リンクできないものは
    // 数えて呼び出し元が開示する——決して黙って捨てない。
    let sourceStats: Stats;
    try {
      sourceStats = lstatSync(sourceEntry);
    } catch {
      done.failed++;
      continue;
    }
    if (!sourceStats.isDirectory() && !sourceStats.isSymbolicLink()) {
      continue;
    }
    if (sourceStats.isSymbolicLink()) {
      // Where the link RESOLVES decides whether mirroring it is safe: the
      // commit controls symlink entries under `node_modules` (force-add
      // defeats gitignore), and mirrored unchecked they become write
      // channels from the disposable tree to wherever they point —
      // re-established on every rebuild. Only entries staying inside a
      // `node_modules` this farm borrows from, and npm's workspace
      // self-links, pass; everything else is counted and disclosed like
      // any entry that cannot be linked.
      // ミラーして安全かどうかは、リンクがどこへ「解決されるか」で決まる: コミットは
      // `node_modules` 配下のシンボリックリンクエントリを制御でき（force-add は gitignore を
      // 無効化する）、無検査でミラーするとそれらは使い捨てツリーからリンク先への書き込み
      // チャネルになる——再構築のたびに再確立される。ファームが借用する `node_modules` の
      // 内側に留まるエントリと、npm のワークスペース自己リンクだけを通し、それ以外は
      // リンクできない他のエントリと同様に数えて開示する。
      let real: string;
      try {
        real = realpathSync(sourceEntry);
      } catch {
        // A DANGLING link is a package the tree will not resolve, and the
        // caller's whole contract is that what could not be linked is counted.
        // 宙ぶらりんのリンクはツリーが解決できないパッケージであり、呼び出し元の契約の
        // すべては「リンクできなかったものは数える」ことにある。
        done.failed++;
        continue;
      }
      const verdict = farmLinkVerdict(real, sourceNm, containment);
      if (verdict === null) {
        done.failed++;
        continue;
      }
      if (verdict === 'self') done.selfLinked++;
      try {
        if (!statSync(sourceEntry).isDirectory()) continue;
      } catch {
        done.failed++;
        continue;
      }
    }
    if (entry.name.startsWith('@')) {
      let pkgs: string[];
      try {
        mkdirSync(targetEntry);
        pkgs = readdirSync(sourceEntry);
      } catch {
        done.failed++;
        continue;
      }
      for (const pkg of pkgs) {
        const scopedSource = join(sourceEntry, pkg);
        // The same containment as the top level, and for the same reason: a
        // SCOPE directory can itself be an escaping link — the readdir above
        // followed it — so each entry's resolution is what is asked.
        // トップレベルと同じ包含チェックを同じ理由で行う: 「スコープ」ディレクトリ
        // （`@scope`）自体が外へ逃げるリンクであり得る——上の readdir はそれを辿った——
        // ので、問うのは各エントリの解決先である。
        let real: string;
        try {
          real = realpathSync(scopedSource);
        } catch {
          done.failed++;
          continue;
        }
        const verdict = farmLinkVerdict(real, sourceNm, containment);
        if (verdict === null) {
          done.failed++;
          continue;
        }
        if (verdict === 'self') done.selfLinked++;
        // Same skip the top-level branch applies: a stray FILE under a scope
        // directory is not a package, and linking it as one is a link the
        // resolver will follow to something that cannot be imported.
        // トップレベルの分岐と同じスキップ: スコープディレクトリ配下の迷子の「ファイル」は
        // パッケージではなく、それをパッケージとしてリンクすると、リゾルバが import でき
        // ないものへ辿るリンクになる。
        try {
          if (!statSync(scopedSource).isDirectory()) continue;
        } catch {
          done.failed++;
          continue;
        }
        try {
          symlinkSync(scopedSource, join(targetEntry, pkg), linkType);
          done.linked++;
        } catch {
          done.failed++;
        }
      }
    } else {
      try {
        symlinkSync(sourceEntry, targetEntry, linkType);
        done.linked++;
      } catch {
        done.failed++;
      }
    }
  }
  // Marked only when something was actually linked. A farm of zero packages is
  // not one a later call should reuse — the killed-install shape (a
  // `node_modules` holding one lockfile) produces exactly that, and certifying
  // it sends the verifier into a `vitest: not found` the note promised it had
  // avoided.
  // 実際に何かをリンクしたときだけマーカーを付ける。パッケージ 0 個のファームは後の
  // 呼び出しが再利用すべきものではない——中断されたインストールの形（lockfile 1 つだけの
  // `node_modules`）がまさにそれを生み、それを認証すると、注記が回避したと約束した
  // `vitest: not found` に検証エージェントを送り込むことになる。
  if (done.linked > before) {
    try {
      writeFileSync(join(target, FARM_MARKER), `${resolve(sourceDir)}\n`);
    } catch {
      // No marker: the next call rebuilds the farm. Costly, never wrong.
      // マーカーなし: 次の呼び出しがファームを再構築する。高くつくが、誤りにはならない。
    }
  }
}

/**
 * The reason a disposable worktree could not be created.
 *
 * The stale-sweep's stderr is folded in because it is usually the explanation:
 * when `add` fails on a leftover the sweep could not clear, the sweep is what
 * says why. Pure, and extracted for that reason — the branch it lives on fires
 * only when `git worktree add` fails, and there is no portable way to force that
 * in a real-git test (the one lever, making `.git/worktrees` unwritable, is
 * bypassed by root and behaves differently under CI's unprivileged user).
 *
 * 日本語
 * 使い捨てワークツリーを作成できなかった理由。
 *
 * 古いツリーのスイープの stderr を含めるのは、それがたいてい説明になるからだ: スイープが
 * 消せなかった残骸のせいで `add` が失敗したとき、理由を語るのはスイープである。純粋関数で
 * あり、その理由で切り出している——これが置かれている分岐は `git worktree add` が失敗した
 * ときだけ発火し、実際の git を使うテストでそれを移植性のある形で強制する方法がない
 * （唯一の手段 `.git/worktrees` を書き込み不可にする方法は root には迂回され、CI の非特権
 * ユーザーでは挙動が異なる）。
 *
 * 【補足】`err: unknown` は any より安全な「何でもあり得る」型。`err instanceof Error` で
 * 型を絞り込んでから `.message` を参照している（Java の catch (Exception e) と違い、JS では
 * Error 以外の値も throw できるため）。
 */
export function worktreeCreateFailureDetail(
  label: string,
  err: unknown,
  sweepStderr: string,
): string {
  const sweepErr = sweepStderr.trim();
  return (
    `${label} worktree could not be created: ${err instanceof Error ? err.message : String(err)}` +
    (sweepErr ? ` (stale-tree sweep also reported: ${sweepErr})` : '')
  );
}
