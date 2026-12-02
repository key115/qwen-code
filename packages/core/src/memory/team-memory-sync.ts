/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  findGitRoot,
  isGitRepository,
  NO_EXEC_CONFIG,
} from '../utils/gitUtils.js';
import { getTeamAutoMemoryRoot } from './paths.js';

// 【補足】このファイルの役割: チームメモリディレクトリ（リポジトリ内 .qwen/team-memory/）を
// git で自動同期する（pull --ff-only → team パスのみ commit → 単一ブランチ push）。
// 呼び出し元: packages/core/src/config/config.ts の Config.refreshHierarchicalMemory()
// （セッション開始時などのメモリ再読込で、チームメモリ同期が有効かつ索引の安全検査を通った場合）。
// 設計方針: ベストエフォートで例外を投げない／ユーザーの無関係な変更やコミットを決して巻き込まない／
// ネットワーク待ちでセッション開始をハングさせない（タイムアウト・非対話化）。

// 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する（async/await で使うため）。
const execFileAsync = promisify(execFile);
const debugLogger = createDebugLogger('TEAM_MEMORY_SYNC');
// Bounds the worst-case session-start delay: this runs on the awaited
// session-start path, and there are at most two network steps (pull + push).
// （セッション開始の最悪遅延の上限。この処理は await されるセッション開始経路で動き、
// ネットワーク処理は最大 2 段（pull + push）なので、各 git コマンドを 15 秒で打ち切る。）
const GIT_TIMEOUT_MS = 15_000;

// 【補足】同期結果。committed / pulled / pushed は各段階の成否、skippedReason は途中で止めた理由。
export interface TeamMemorySyncResult {
  committed: boolean;
  pulled: boolean;
  pushed: boolean;
  skippedReason?:
    | 'not-a-git-repo'
    | 'no-upstream'
    // HEAD is detached: a commit would be orphaned (no branch to advance), so we
    // skip without committing rather than stranding it.
    // （HEAD が detached 状態: 進めるブランチがないのでコミットは孤立してしまう。
    // 取り残すくらいならコミットせずにスキップする。）
    | 'detached-head'
    | 'pull-failed'
    | 'push-failed'
    // The branch carried commits unrelated to this sync, so pushing would
    // publish them; we created our commit but deliberately did not push.
    // （ブランチにこの同期とは無関係なコミットが載っていたので、push するとそれらも公開してしまう。
    // 自分のコミットは作成したが、意図的に push しなかった。）
    | 'local-ahead';
}

/**
 * Best-effort git command. Returns stdout on success, or null on any failure.
 * Uses execFile (no shell) so paths with spaces / metacharacters are safe.
 *
 * `killSignal` is chosen PER OP because Node's `timeout` does not escalate: a
 * git child that traps/blocks the signal hangs past the timeout. SIGKILL is
 * unblockable but skips cleanup, so it is safe ONLY for read-only / network ops
 * (no index/lock to corrupt) — which are also the hang-prone ones. MUTATING ops
 * (add/commit) default to SIGTERM so git can release `index.lock` and finish
 * cleanup; these are fast and don't hang in practice. Default SIGTERM is the
 * safe-for-mutation choice for any unspecified call site.
 *
 * 日本語
 * ベストエフォートの git コマンド実行。成功時は標準出力を、失敗時は何であれ null を返す。
 * execFile（シェルを介さない）を使うので、空白やメタ文字を含むパスでも安全。
 *
 * `killSignal` は操作ごとに選ぶ。Node の `timeout` はシグナルを段階的に強めないため、シグナルを
 * トラップ/ブロックする git 子プロセスはタイムアウト後もハングし続ける。SIGKILL はブロックできないが
 * 後始末を飛ばすので、安全なのは読み取り専用/ネットワーク操作（壊れる index やロックがない）だけで、
 * これらはハングしやすい操作でもある。変更を伴う操作（add/commit）は既定の SIGTERM にして、git が
 * `index.lock` を解放し後始末を終えられるようにする。これらは高速で実際にはハングしない。
 * 指定のない呼び出し箇所には、変更操作にも安全な SIGTERM を既定とする。
 *
 * 【補足】NO_EXEC_CONFIG はリポジトリ側の設定（core.fsmonitor 等）による任意コマンド実行を
 * 無効化する git の -c オプション群（../utils/gitUtils.ts）。信頼できないリポジトリ対策。
 */
async function tryGit(
  cwd: string,
  args: string[],
  killSignal: NodeJS.Signals = 'SIGTERM',
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      [...NO_EXEC_CONFIG, ...args],
      {
        cwd,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        killSignal,
        env: {
          ...process.env,
          // Force non-interactive git so a missing credential / askpass prompt
          // fails fast instead of hanging session start on the network steps.
          // （git を非対話に強制し、資格情報不足や askpass プロンプトでネットワーク処理が
          // セッション開始をハングさせず、すぐ失敗するようにする。）
          GIT_TERMINAL_PROMPT: '0',
          // Non-interactive ssh, but APPEND onto a user's GIT_SSH_COMMAND rather
          // than clobbering it — their custom identity (`-i`), proxy jump (`-J`),
          // or port stays intact; we only add the batch guards (theirs win on any
          // duplicate option, since ssh takes the first value).
          // （ssh も非対話にするが、ユーザーの GIT_SSH_COMMAND は上書きせず末尾に追記する。
          // 独自の鍵指定（`-i`）、踏み台（`-J`）、ポートはそのまま残り、こちらはバッチ用の
          // ガードを足すだけ。ssh は最初の値を採用するので、重複オプションはユーザー側が優先される。）
          GIT_SSH_COMMAND: process.env['GIT_SSH_COMMAND']
            ? `${process.env['GIT_SSH_COMMAND']} -oBatchMode=yes -oConnectTimeout=5`
            : 'ssh -oBatchMode=yes -oConnectTimeout=5',
        },
      },
    );
    return stdout;
  } catch (error) {
    debugLogger.debug(`git ${args[0]} failed`, error);
    return null;
  }
}

/**
 * Resolve the explicit single refspec for pushing the given branch only.
 * Returns null when the branch lacks upstream config, so the caller can skip
 * rather than fall back to an unqualified `git push` (which could publish other
 * branches under `push.default=matching`). `branch` is threaded in from the
 * caller's detached-HEAD check so this doesn't re-spawn `symbolic-ref`.
 *
 * 日本語
 * 指定ブランチだけを push するための明示的な単一 refspec を解決する。ブランチに upstream 設定が
 * なければ null を返し、呼び出し元はスキップする（修飾なしの `git push` にフォールバックすると、
 * `push.default=matching` の下で他のブランチまで公開しかねないため）。`branch` は呼び出し元の
 * detached-HEAD チェックで得たものを受け取り、`symbolic-ref` を再実行しないようにしている。
 */
async function resolvePushTarget(
  gitRoot: string,
  branch: string,
): Promise<{ remote: string; mergeRef: string } | null> {
  const remote = (
    await tryGit(gitRoot, ['config', '--get', `branch.${branch}.remote`])
  )?.trim();
  const mergeRef = (
    await tryGit(gitRoot, ['config', '--get', `branch.${branch}.merge`])
  )?.trim();
  if (!remote || !mergeRef) {
    return null;
  }
  return { remote, mergeRef };
}

/**
 * Sync the team memory directory with the repository's remote. Best-effort and
 * never throws: any git failure is swallowed so it cannot break a session.
 *
 * Order is deliberate: fast-forward-only PULL first (reconcile), THEN commit the
 * local team path on top of upstream, THEN push. Reconciling before committing
 * keeps a two-writer branch from diverging and wedging `--ff-only`. `--ff-only`
 * never creates a merge commit or a conflict; a diverged branch is left
 * untouched and surfaced as `pull-failed`. Only the team path is staged, so
 * unrelated local changes are never committed; the push is an explicit
 * single-branch refspec gated on this sync having created the commit, so it can
 * never publish unrelated local commits. The commit is authored by `opts.author`
 * when supplied (cooperative per-user attribution on a shared daemon), otherwise
 * by the repo's configured git user.
 *
 * 日本語
 * チームメモリディレクトリをリポジトリのリモートと同期する。ベストエフォートで決して throw しない。
 * どんな git の失敗も握りつぶし、セッションを壊さない。
 *
 * 順序は意図的: まず fast-forward のみの PULL（突き合わせ）、次に upstream の上にローカルのチームパスを
 * コミット、最後に push。コミット前に突き合わせることで、2 人が書き込むブランチが分岐して
 * `--ff-only` が詰まるのを防ぐ。`--ff-only` はマージコミットも衝突も作らない。分岐したブランチは
 * 手を付けずに `pull-failed` として報告する。ステージするのはチームパスだけなので無関係なローカル変更は
 * 決してコミットされない。push はこの同期がコミットを作った場合に限る明示的な単一ブランチ refspec なので、
 * 無関係なローカルコミットを公開することはない。コミットの作者は `opts.author` があればそれ（共有デーモン上
 * での協調的なユーザー別の帰属）、なければリポジトリに設定された git ユーザーになる。
 *
 * 【補足】処理の段階（各段階で skippedReason を設定して早期 return しうる）:
 *   0. git リポジトリ確認 → detached HEAD 確認 → upstream 解決
 *   1. upstream があれば pull --ff-only（失敗なら 'pull-failed'）
 *   2. チームパスに変更があれば add + commit（失敗時は unstage）
 *   3. 条件を満たせば push。拒否されたら自分のコミットだけを安全に巻き戻す
 */
export async function syncTeamMemory(
  projectRoot: string,
  opts: {
    message: string;
    /**
     * Cooperative per-user attribution (from the unauthenticated client
     * identity). When set, the commit is authored as `name <email>` so a
     * shared-daemon commit reflects the acting user rather than the server's
     * git identity. Omitted in the single-user case, where the repo's git
     * config already attributes correctly.
     *
     * 日本語
     * 協調的なユーザー別の帰属（認証されていないクライアント識別情報から得る）。設定されている場合、
     * コミットの作者を `name <email>` とし、共有デーモンでのコミットがサーバーの git ID ではなく
     * 操作したユーザーを反映するようにする。シングルユーザーの場合は省略する（リポジトリの git 設定で
     * 既に正しく帰属されるため）。
     */
    author?: { name: string; email?: string };
  },
): Promise<TeamMemorySyncResult> {
  const result: TeamMemorySyncResult = {
    committed: false,
    pulled: false,
    pushed: false,
  };

  // The commit THIS sync created, captured so a rejected push can rewind to it
  // by SHA instead of assuming `HEAD~1` is ours (a concurrent writer may have
  // committed on top during the push window).
  // （この同期が作ったコミット。push が拒否されたとき、`HEAD~1` が自分のものだと仮定せず
  // SHA 指定で巻き戻せるよう記録しておく（push の間に並行する書き手が上にコミットしている可能性がある）。）
  let ourSha: string | null = null;

  const teamRoot = getTeamAutoMemoryRoot(projectRoot);
  const gitRoot = findGitRoot(teamRoot);
  if (!gitRoot || !isGitRepository(gitRoot)) {
    result.skippedReason = 'not-a-git-repo';
    return result;
  }
  const relPath = path.relative(gitRoot, teamRoot) || '.';

  // Detached HEAD: there is no branch to advance, so a commit here would be
  // orphaned (unreachable, never pushable). Skip the whole sync cleanly instead
  // of stranding a commit. (A branch with no upstream is different — that commit
  // still lands on the user's branch — and is handled by `no-upstream` below.)
  // Read-only ref ops below use SIGKILL: they hold no mutable state to corrupt.
  //
  // 日本語
  // detached HEAD: 進めるブランチがないので、ここでのコミットは孤立する（到達不能で push もできない）。
  // コミットを取り残す代わりに、同期全体をきれいにスキップする。（upstream が無いブランチは別で、
  // そのコミットはユーザーのブランチに載るので、下の `no-upstream` で扱う。）
  // 以下の読み取り専用の ref 操作は SIGKILL を使う。壊れうる可変状態を持たないため。
  const branch = (
    await tryGit(
      gitRoot,
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      'SIGKILL',
    )
  )?.trim();
  if (!branch) {
    result.skippedReason = 'detached-head';
    return result;
  }

  // Resolve upstream up-front: it gates both the reconcile-before-commit pull
  // and whether a push is even possible.
  // （upstream を先に解決しておく。これは「コミット前の突き合わせ pull」と「そもそも push 可能か」の
  // 両方の判定に使う。`@{u}` は現在ブランチの upstream を表す git の記法。）
  const upstream = await tryGit(
    gitRoot,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    'SIGKILL',
  );

  // Capture whether the branch was ALREADY ahead of upstream BEFORE this sync.
  // If so, pushing would publish those unrelated commits, so we must not push
  // this cycle — only a commit THIS sync creates may be pushed.
  // （この同期の「前」から既にブランチが upstream より先行していたかを記録する。先行していれば、
  // push するとその無関係なコミットまで公開してしまうので今回は push しない。push してよいのは
  // この同期が作ったコミットだけ。）
  let wasAheadBeforeSync = false;
  if (upstream !== null) {
    const ahead = await tryGit(gitRoot, ['rev-list', '@{u}..HEAD']);
    wasAheadBeforeSync = !!ahead && ahead.trim().length > 0;

    // 1. Reconcile FIRST — fast-forward-pull upstream BEFORE committing, so the
    // local commit lands on top of upstream and can ff-push. Committing first
    // would diverge a two-writer branch and wedge `--ff-only`. SIGKILL: a hung
    // pull is hung in its network fetch phase (which holds no index.lock); the
    // ff ref-advance afterwards is fast and local, so a hard kill is safe.
    //
    // 日本語
    // 1. まず突き合わせ: コミットする前に upstream を fast-forward pull し、ローカルのコミットが
    // upstream の上に載って ff で push できるようにする。先にコミットすると 2 人が書くブランチが
    // 分岐して `--ff-only` が詰まる。SIGKILL を使うのは、ハングした pull はネットワーク取得段階
    // （index.lock を持たない）で止まっているためで、その後の ff による ref 前進は高速でローカルなので、
    // 強制終了しても安全。
    result.pulled =
      (await tryGit(gitRoot, ['pull', '--ff-only'], 'SIGKILL')) !== null;
    if (!result.pulled) {
      // ff refused (diverged) or a transient error — nothing can be shared this
      // cycle. Skip cleanly WITHOUT committing, leaving the working tree as-is.
      // （ff が拒否された（分岐している）か一時的なエラー。今回は何も共有できない。
      // コミットせずにきれいにスキップし、作業ツリーはそのまま残す。）
      result.skippedReason = 'pull-failed';
      return result;
    }
  }

  // 2. Commit local team-memory changes (only the team path) on top of upstream.
  // `--no-optional-locks` keeps this read from refreshing and writing the
  // index, so a tree-shipped `.git/hooks/post-index-change` never runs. It
  // matters on the no-upstream path, where this probe is the flow's only
  // index-writing call (`add`/`commit`/`reset` are all gated on this returning
  // a non-empty result). When an upstream exists the preceding `pull --ff-only`
  // also writes the index, so a tree-shipped `post-index-change` can still run
  // there — deliberately out of scope, as mutating commands are. The flag must
  // precede `status` — after
  // the subcommand git answers `rc=129`, which `tryGit` swallows into `null`
  // and this flow misreads as "no changes to sync".
  //
  // 日本語
  // 2. upstream の上にローカルのチームメモリ変更（チームパスのみ）をコミットする。
  // `--no-optional-locks` により、この読み取りが index を更新・書き込みしないようにする。そのため
  // ツリーに同梱された `.git/hooks/post-index-change` が実行されることはない。これが効くのは
  // upstream が無い経路で、そこではこの確認が処理中で唯一 index を書く可能性のある呼び出しになる
  // （`add`/`commit`/`reset` はすべて、これが空でない結果を返すことが条件）。upstream がある場合は
  // 直前の `pull --ff-only` も index を書くので、同梱の `post-index-change` は実行されうるが、
  // 変更系コマンドと同様に意図的に対象外としている。このフラグは `status` より前に置く必要がある。
  // サブコマンドの後に置くと git は `rc=129` を返し、`tryGit` がそれを `null` に握りつぶすため、
  // この処理は「同期すべき変更なし」と誤読してしまう。
  const status = await tryGit(gitRoot, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    '--',
    relPath,
  ]);
  if (status && status.trim().length > 0) {
    const staged = (await tryGit(gitRoot, ['add', '--', relPath])) !== null;
    // 【補足】--no-gpg-sign: 自動コミットで GPG 署名のパスフレーズ入力等を求められないようにする。
    // `-- relPath` でコミット対象をチームパスに限定する（他にステージ済みの変更があっても含めない）。
    const commitArgs = ['commit', '--no-gpg-sign', '-m', opts.message];
    if (opts.author) {
      const email = opts.author.email ?? `${opts.author.name}@users.noreply`;
      commitArgs.push('--author', `${opts.author.name} <${email}>`);
    }
    commitArgs.push('--', relPath);
    result.committed = (await tryGit(gitRoot, commitArgs)) !== null;
    if (result.committed) {
      ourSha =
        (await tryGit(gitRoot, ['rev-parse', 'HEAD'], 'SIGKILL'))?.trim() ??
        null;
    }
    if (!result.committed && staged) {
      // Commit failed (hook/GPG/missing user.email — tryGit swallowed it).
      // Unstage the team paths so a user's next manual `git commit` does not
      // sweep them in; the working tree is left exactly as it was.
      // （コミット失敗（フック / GPG / user.email 未設定など。tryGit が握りつぶした）。
      // ユーザーが次に手動で `git commit` したときに巻き込まれないよう、チームパスを unstage する。
      // 作業ツリーは元のまま残る。）
      await tryGit(gitRoot, ['reset', '--quiet', '--', relPath]);
    }
  }

  // 3. Push — only when an upstream exists, THIS sync created the commit, and the
  // branch was not already ahead (never publish unrelated local commits).
  // （3. push は、upstream があり、この同期がコミットを作り、かつブランチが既に先行していなかった
  // 場合に限る（無関係なローカルコミットは決して公開しない）。）
  if (upstream === null) {
    result.skippedReason = 'no-upstream';
    return result;
  }
  if (!result.committed) {
    return result; // nothing of ours to share this cycle （今回共有すべき自分のコミットがない）
  }
  if (wasAheadBeforeSync) {
    result.skippedReason = 'local-ahead';
    return result;
  }
  const pushTarget = await resolvePushTarget(gitRoot, branch);
  if (!pushTarget) {
    result.skippedReason = 'push-failed';
    return result;
  }
  // Explicit single-branch refspec — never an unqualified `git push`. SIGKILL: a
  // hung push is hung on the network and holds no local index.lock.
  // （明示的な単一ブランチ refspec を使い、修飾なしの `git push` は決して使わない。SIGKILL を使うのは、
  // ハングした push はネットワークで止まっており、ローカルの index.lock を持たないため。）
  result.pushed =
    (await tryGit(
      gitRoot,
      ['push', pushTarget.remote, `HEAD:${pushTarget.mergeRef}`],
      'SIGKILL',
    )) !== null;
  if (!result.pushed) {
    // A rejected push (e.g. a remote enforcing signed commits while the sync
    // commit is deliberately `--no-gpg-sign`) leaves our commit stranded on the
    // branch. That stranded commit trips the `wasAheadBeforeSync` gate next
    // cycle and disables pushing permanently, and it also blocks the user's own
    // next signed push. Undo our own commit so the branch returns to its
    // pre-sync HEAD and cannot stay ahead.
    //
    // The rewind is by SHA, never a blind `HEAD~1`: a second writer (the
    // user's own terminal, or another daemon session) may have committed on top
    // during the push window, and a blind `HEAD~1` would drop THAT commit and
    // sweep its files into the shared index. `headNow !== ourSha` means someone
    // else advanced HEAD — leave their commit alone. `remoteHasIt` covers the
    // false-negative push: `tryGit` collapses a push that was SIGKILLed (or
    // dropped by a proxy) after the remote applied the ref into the same `null`
    // as a rejection, and rewinding a commit the remote already has would
    // demote the published note to untracked and wedge the next `pull --ff-only`.
    //
    // 日本語
    // push が拒否される（例: リモートが署名付きコミットを強制しているのに、同期のコミットは意図的に
    // `--no-gpg-sign`）と、自分のコミットがブランチ上に取り残される。それは次回の `wasAheadBeforeSync`
    // 判定に引っかかって push を恒久的に無効化し、さらにユーザー自身の次の署名付き push も妨げる。
    // そこで自分のコミットを取り消し、ブランチを同期前の HEAD に戻して先行状態が残らないようにする。
    //
    // 巻き戻しは SHA 指定で行い、決して盲目的に `HEAD~1` を使わない。push の間に 2 人目の書き手
    // （ユーザー自身のターミナルや別のデーモンセッション）が上にコミットしている可能性があり、
    // `HEAD~1` だとそのコミットを捨て、そのファイルを共有 index に巻き込んでしまう。
    // `headNow !== ourSha` は他者が HEAD を進めたことを意味するので、そのコミットには触れない。
    // `remoteHasIt` は偽陰性の push に対処する。リモートが ref を適用した後で SIGKILL された
    // （あるいはプロキシに切断された）push も、`tryGit` は拒否と同じ `null` にまとめてしまう。
    // リモートが既に持っているコミットを巻き戻すと、公開済みのメモを未追跡に格下げし、次の
    // `pull --ff-only` を詰まらせてしまう。
    const headNow =
      (await tryGit(gitRoot, ['rev-parse', 'HEAD'], 'SIGKILL'))?.trim() ?? null;
    const remoteTip = await tryGit(
      gitRoot,
      ['ls-remote', pushTarget.remote, pushTarget.mergeRef],
      'SIGKILL',
    );
    const remoteHasIt = ourSha !== null && (remoteTip ?? '').includes(ourSha);
    if (headNow === ourSha && !remoteHasIt) {
      // `--soft` keeps the index and working tree intact (unlike a whole-tree
      // mixed reset, which would unstage unrelated work this sync never
      // touches); the pathspec-limited reset then unstages only the team path,
      // mirroring the unstage-on-commit-failure pattern above.
      // （`--soft` は index と作業ツリーをそのまま残す（ツリー全体の mixed reset だと、この同期が
      // 触れていない無関係な作業まで unstage してしまう）。続くパス限定の reset でチームパスだけを
      // unstage する。上の「コミット失敗時の unstage」と同じパターン。）
      const rewound =
        (await tryGit(
          gitRoot,
          ['reset', '--soft', `${ourSha}^`],
          'SIGTERM',
        )) !== null;
      const unstaged =
        (await tryGit(gitRoot, ['reset', '--quiet', '--', relPath])) !== null;
      if (!rewound || !unstaged) {
        // A partial rollback (e.g. the second reset died on a held index.lock)
        // would leave HEAD rewound while the team path stays staged — surface
        // it rather than dropping both results.
        // （部分的なロールバック（例: 2 つ目の reset が保持中の index.lock で失敗）では、HEAD は
        // 巻き戻ったのにチームパスがステージされたまま残る。両方の結果を捨てずに警告として出す。）
        debugLogger.warn(
          `team memory push-failed rollback incomplete (reset=${rewound}, unstage=${unstaged})`,
        );
      }
    }
    result.skippedReason = 'push-failed';
  }
  return result;
}
