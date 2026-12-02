/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: push.ts の runPush()（`qwen autofix-pr push`）と補助関数
// leaseRejected() / remoteHeadMoved() のテスト。モックではなく本物の git を使い、一時ディレクトリに
// ベアリポジトリ（remote.git、GitHub 側の代役）と利用者のクローン（repo）、監視用の作業ツリーを作って検証する。
// GitHub への問い合わせ（gh pr view / gh repo view）だけはモックし、live（PR の現在情報）と defaultBranch を返す。
// 主な観点:
// - 既知の先端からの早送り（fast-forward）だけをプッシュし、--force-with-lease で他者のプッシュを上書きしない（→ resync）
// - lastPush（スレッド解決を許すためのプッシュ受領記録）を開始時の --snapshot-round にだけひも付ける
// - 未コミット変更・履歴の書き換え・既定ブランチ・上限回数・pre-push フックの拒否・状態ファイル改ざん・シンボリックリンク等の拒否
// - in-place 監視（利用者自身のクローンで直接作業するモード）での挙動
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ghMock = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]) => ''),
  // The bare remote is a local path the real matcher cannot read: say which
  // remote serves the head repository.
  // ベアリポジトリのリモートはローカルパスなので、実際の照合処理では識別できない。
  // PR の先端側リポジトリをどのリモートが提供するか指定する。
  matched: vi.fn((): string[] => ['origin']),
}));
// 【補足】remote-match.js は「GitHub 上のリポジトリに対応する git リモート」を URL から照合するモジュール。
// テストのリモートはローカルパスで照合できないため、matchRemotes だけを差し替えて ghMock.matched() の結果を返す。
// gh.js は gh 呼び出しのみ差し替え、ホスト設定と認証確認は何もしない関数にする（ネットワークに出ない）。
vi.mock('../review/lib/remote-match.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/remote-match.js')>()),
  matchRemotes: () => ({ matched: ghMock.matched() }),
}));
vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: ghMock.gh,
  setGhHost: () => {},
  ensureAuthenticated: () => {},
}));

import { leaseRejected, remoteHeadMoved, runPush } from './push.js';
import {
  MAX_PUSHES,
  autofixPrPaths,
  readState,
  writeAnchor,
  writeState,
  type AutofixPrState,
} from './state.js';
import type { RefusalCode } from './refusal.js';

/** A refusal with its code: what the skill acts on. */
// 拒否の内容とコード。
// スキルはこのコードに従って動く。
const refused = (code: RefusalCode, message: RegExp) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) });

describe('runPush (real git, bare remote)', () => {
  let base: string;
  let repo: string;
  let remote: string;
  let featSha: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;
  let live: {
    state: string;
    headRefName: string;
    baseRefName: string;
    isCrossRepository: boolean;
    headRepository: { name: string } | null;
    headRepositoryOwner: { login: string } | null;
  };
  let defaultBranch: string;

  // 【補足】テスト用の小さなヘルパー群:
  // - run(): 指定ディレクトリで git を実行し、出力をトリムして返す
  // - commitIn(): ファイルを 1 つ作ってコミットし、その SHA を返す
  // - remoteFeat(): ベアリポジトリ上の feat ブランチの SHA（実際にプッシュされたかの確認用）
  // - state(): 状態ファイルの現在値
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commitIn = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), file);
    run(cwd, 'add', file);
    run(cwd, 'commit', '-q', '-m', file);
    return run(cwd, 'rev-parse', 'HEAD');
  };
  const remoteFeat = () => run(remote, 'rev-parse', 'refs/heads/feat');
  const state = () => readState(paths.statePath)!;

  // 【補足】前提状態の構築手順:
  // 1. ベアリポジトリ remote.git と利用者のクローン repo を作り、main と feat（PR ブランチ）をプッシュする
  // 2. repo の .qwen/tmp 配下に監視用ブランチ（paths.branch）の作業ツリーを featSha から作る
  // 3. lastKnownHeadSha = featSha の状態ファイルとアンカー（writeAnchor: PR とクローンの対応記録）を書く
  // 4. gh モックは `gh pr …` には live の JSON、それ以外（既定ブランチの問い合わせ）には defaultBranch を返す
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-push-')));
    remote = join(base, 'remote.git');
    repo = join(base, 'repo');
    run(base, 'init', '-q', '--bare', '-b', 'main', remote);
    run(base, 'init', '-q', '-b', 'main', repo);
    run(repo, 'config', 'user.email', 't@example.com');
    run(repo, 'config', 'user.name', 't');
    run(repo, 'remote', 'add', 'origin', remote);
    commitIn(repo, 'base.txt');
    run(repo, 'push', '-q', 'origin', 'main');
    run(repo, 'switch', '-q', '-c', 'feat');
    featSha = commitIn(repo, 'feat.txt');
    run(repo, 'push', '-q', 'origin', 'feat');
    run(repo, 'switch', '-q', 'main');

    paths = autofixPrPaths(repo, 7);
    mkdirSync(dirname(paths.worktreePath), { recursive: true });
    run(
      repo,
      'worktree',
      'add',
      '-q',
      '-b',
      paths.branch,
      paths.worktreePath,
      featSha,
    );
    const initial: AutofixPrState = {
      version: 1,
      sessionId: 'session-a',
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      remote: 'origin',
      pushTarget: 'origin',
      headRefName: 'feat',
      baseRefName: 'main',
      branch: paths.branch,
      worktreePath: paths.worktreePath,
      viewer: 'me',
      prAuthor: 'me',
      lastKnownHeadSha: featSha,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
    };
    writeState(paths.statePath, initial);
    writeAnchor({ host: 'github.com', owner: 'o', repo: 'r' }, 7, repo);

    live = {
      state: 'OPEN',
      headRefName: 'feat',
      baseRefName: 'main',
      isCrossRepository: false,
      headRepository: { name: 'r' },
      headRepositoryOwner: { login: 'o' },
    };
    defaultBranch = 'main';
    ghMock.matched.mockReset();
    ghMock.matched.mockImplementation(() => ['origin']);
    ghMock.gh.mockReset();
    ghMock.gh.mockImplementation((...args: string[]) =>
      args[0] === 'pr' ? JSON.stringify(live) : defaultBranch,
    );
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    rmSync(base, { recursive: true, force: true });
  });

  // 【補足】正常系: 修正コミットをプッシュし、状態に新しい先端・pushedShas・pushCount を記録する。
  // lastPush（このプッシュでスレッド解決してよいことの証拠）は、--snapshot-round が現在の snapshot.json の
  // roundId と一致するときだけ記録する。省略時や不一致時は fail-closed（安全側）で記録しない。
  // 不正な形式の round id（`--bad`）は入力エラーにする。
  it('pushes a fast-forward of the known head and records lastPush only when --snapshot-round matches the active snapshot', () => {
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({ headSha: featSha, roundId: 'round-push-1', events: [] }),
    );
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    expect(runPush(7, undefined, 'round-push-1')).toEqual({
      pushed: true,
      sha: fix,
      pushes: 1,
      maxPushes: MAX_PUSHES,
    });
    expect(remoteFeat()).toBe(fix);
    expect(state()).toMatchObject({
      lastKnownHeadSha: fix,
      pushedShas: [fix],
      pushCount: 1,
      lastPush: { sha: fix, snapshotRoundId: 'round-push-1' },
    });
    // Omitting --snapshot-round still pushes but withholds lastPush (fail-closed).
    // --snapshot-round を省略してもプッシュできるが、安全のため lastPush を記録しない。
    const again = commitIn(paths.worktreePath, 'fix2.txt');
    expect(runPush(7)).toMatchObject({ pushed: true, sha: again, pushes: 2 });
    expect(state().pushedShas).toEqual([fix, again]);
    expect(state().lastPush).toBeUndefined();

    // Passing round-1 after round-2 already replaced snapshot.json before push
    // starts also withholds lastPush so neither round can mis-authorize resolution.
    // プッシュ開始前に snapshot.json が round-2 に置き換わっているのに round-1 を指定した場合も lastPush を残さない。
    // どちらの周期にも誤ってスレッド解決を許可しないため。
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({ headSha: again, roundId: 'round-push-2', events: [] }),
    );
    const third = commitIn(paths.worktreePath, 'fix3.txt');
    expect(runPush(7, undefined, 'round-push-1')).toMatchObject({
      pushed: true,
      sha: third,
      pushes: 3,
    });
    expect(state().lastPush).toBeUndefined();
    expect(() => runPush(7, undefined, '--bad')).toThrow(
      /--snapshot-round must be a valid round id/,
    );
  });

  // 【補足】競合状態（race condition）の検証: pre-push フックの実行中に snapshot.json が別ラウンドに置き換わっても、
  // lastPush はプッシュを開始したラウンド（round-1）にひも付く。照合はプッシュ前に済ませておく必要があることを示す。
  it('binds lastPush to the initiating --snapshot-round even if snapshot.json is replaced during a pre-push hook', () => {
    writeFileSync(
      paths.snapshotPath,
      JSON.stringify({ headSha: featSha, roundId: 'round-1', events: [] }),
    );
    const hooksDir = join(base, 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    const hook = join(hooksDir, 'pre-push');
    // Simulate a second `snapshot` replacing snapshot.json with `round-2`
    // while round 1's real `git push` is paused inside the pre-push hook.
    // round-1 の実際の git push が pre-push フック内で止まっている間に、別の snapshot が snapshot.json を round-2 に置き換える状況を再現する。
    writeFileSync(
      hook,
      `#!/bin/sh\nprintf '%s' '{"headSha":"${featSha}","roundId":"round-2","events":[]}' > ${JSON.stringify(paths.snapshotPath)}\n`,
    );
    chmodSync(hook, 0o755);
    run(repo, 'config', 'core.hooksPath', hooksDir);

    const fix = commitIn(paths.worktreePath, 'hook-race.txt');
    expect(runPush(7, undefined, 'round-1')).toMatchObject({
      pushed: true,
      sha: fix,
    });
    // Push receipt stays bound to round-1 so round-2 (now in snapshot.json) cannot resolve threads.
    // プッシュの受領記録は round-1 にひも付けたままにし、現在の snapshot.json にある round-2 がそれを使ってスレッドを解決できないようにする。
    expect(state().lastPush).toEqual({
      sha: fix,
      snapshotRoundId: 'round-1',
    });
  });

  // 【補足】新しいコミットがなければ pushed: false を返し、GitHub への問い合わせもしない（無駄な API 呼び出しの回避）。
  it('has nothing to push while HEAD is the PR head, and asks GitHub nothing', () => {
    expect(runPush(7)).toEqual({
      pushed: false,
      reason: 'nothing to push: HEAD is the PR head',
    });
    expect(ghMock.gh).not.toHaveBeenCalled();
  });

  // 【補足】未追跡ファイルを含む未コミットの変更があれば worktree_dirty で拒否し、リモートは変わらない。
  it('refuses uncommitted changes, untracked files included', () => {
    commitIn(paths.worktreePath, 'fix.txt');
    writeFileSync(join(paths.worktreePath, 'stray.txt'), 'x');
    expect(() => runPush(7)).toThrow(
      refused('worktree_dirty', /uncommitted changes/),
    );
    expect(remoteFeat()).toBe(featSha);
  });

  // 【補足】HEAD が PR 先端の子孫でない（履歴を書き換えた）場合は GitHub に問い合わせる前に拒否する。
  it('refuses a HEAD that does not build on the PR head', () => {
    run(paths.worktreePath, 'reset', '-q', '--hard', 'main');
    commitIn(paths.worktreePath, 'rewrite.txt');
    expect(() => runPush(7)).toThrow(/never rewrites a PR's history/);
    expect(remoteFeat()).toBe(featSha);
    expect(ghMock.gh).not.toHaveBeenCalled();
  });

  // 【補足】監視が知らない間に他者が feat にプッシュしていたら、リースが失敗して action: 'resync' を返し、
  // 他者のコミットを上書きせず、状態の既知先端・pushedShas も変えないことを確認する。
  it('turns a push someone else made meanwhile into resync and overwrites nothing', () => {
    run(repo, 'switch', '-q', 'feat');
    const theirs = commitIn(repo, 'theirs.txt');
    run(repo, 'push', '-q', 'origin', 'feat');
    run(repo, 'switch', '-q', 'main');
    commitIn(paths.worktreePath, 'fix.txt');
    expect(runPush(7)).toMatchObject({ pushed: false, action: 'resync' });
    expect(remoteFeat()).toBe(theirs);
    expect(state()).toMatchObject({
      lastKnownHeadSha: featSha,
      pushedShas: [],
    });
  });

  // 【補足】作成者がブランチを巻き戻した（force push で親へ戻した）場合、修正コミットはリモートの新しい先端の
  // 子孫なので「早送り」としては通ってしまう。リース（--force-with-lease）があるからこそ拒否できることを確認する。
  it('lets the lease, not fast-forwarding alone, keep an author rollback from being undone', () => {
    // The watch's fix builds on featSha; the author resets the branch to its
    // parent. Without the lease the push would fast-forward the remote and
    // put back the commit the author removed.
    // 監視の修正は featSha の上にあるが、作成者はブランチをその親に戻した。
    // リースがなければリモートを早送りして作成者が取り除いたコミットまで復活させてしまう。
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    run(repo, 'push', '-q', '--force', 'origin', 'main:refs/heads/feat');
    const rolledBack = remoteFeat();
    expect(runPush(7)).toMatchObject({ pushed: false, action: 'resync' });
    expect(remoteFeat()).toBe(rolledBack);
    expect(remoteFeat()).not.toBe(fix);
  });

  // 【補足】remoteHeadMoved() は git の出力文言（ロケールで変わりうる）に頼らず、リモートのブランチ先端を
  // 直接読んで「既知の先端から動いたか」を判定することを確認する。
  it('reads a lease the remote no longer holds from the remote, whatever language git prints in', () => {
    // A localized git could print the porcelain summary in another
    // language; the remote's own head says the same thing.
    // Git の表示言語によって porcelain の要約が異なる可能性がある。
    // リモート上の先端から同じことを確認できる。
    expect(remoteHeadMoved(paths.worktreePath, 'origin', 'feat', featSha)).toBe(
      false,
    );
    run(repo, 'switch', '-q', 'feat');
    commitIn(repo, 'theirs.txt');
    run(repo, 'push', '-q', 'origin', 'feat');
    run(repo, 'switch', '-q', 'main');
    expect(remoteHeadMoved(paths.worktreePath, 'origin', 'feat', featSha)).toBe(
      true,
    );
  });

  // 【補足】リモートの reference-transaction フックで、参照更新の確定（committed）直後に受信側プロセスを kill し、
  // 応答が失われた状況を作る。git push 自体は失敗しても、リモートが実際に受け取っていれば成功として記録することを確認する。
  it('records a push the remote took although its answer was lost', () => {
    // The remote dies right after the ref update commits.
    // リモート側で参照の更新が確定した直後に接続が切れる場合。
    const hook = join(remote, 'hooks', 'reference-transaction');
    writeFileSync(
      hook,
      '#!/bin/sh\n[ "$1" = committed ] && kill -9 $PPID\nexit 0\n',
    );
    chmodSync(hook, 0o755);
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    expect(runPush(7)).toMatchObject({ pushed: true, sha: fix, pushes: 1 });
    expect(remoteFeat()).toBe(fix);
    expect(state()).toMatchObject({ lastKnownHeadSha: fix, pushedShas: [fix] });
  });

  // 【補足】作業ツリーの HEAD が他者のプッシュ済みコミットと同じでも、それを監視自身のプッシュとして数えない
  // （pushedShas / pushCount に入れない）。自分のプッシュと誤認すると外部プッシュの検出が狂うため。
  it('does not count as its own push a commit someone else pushed already', () => {
    // Someone pushed X on top of the known head; the worktree was moved to X.
    // 別の人が既知の先端に X を重ねてプッシュし、作業ツリーも X に移動した。
    run(repo, 'switch', '-q', 'feat');
    const theirs = commitIn(repo, 'theirs.txt');
    run(repo, 'push', '-q', 'origin', 'feat');
    run(repo, 'switch', '-q', 'main');
    run(paths.worktreePath, 'merge', '-q', '--ff-only', theirs);
    expect(runPush(7)).toMatchObject({ pushed: false, action: 'resync' });
    expect(state()).toMatchObject({ pushedShas: [] });
    expect(state().pushCount).toBeUndefined();
  });

  // 【補足】プッシュ時点で GitHub に既定ブランチを問い合わせ、PR ブランチが既定ブランチなら拒否する。
  // ただしフォークからの PR（isCrossRepository）の同名ブランチはベースリポジトリの既定ブランチではないので許可する。
  it('never pushes to the default branch, asked at push time', () => {
    commitIn(paths.worktreePath, 'fix.txt');
    defaultBranch = 'feat';
    expect(() => runPush(7)).toThrow(/default branch \(feat\)/);
    expect(remoteFeat()).toBe(featSha);
    // A fork's branch of that name is not the base repository's.
    // フォークにある同名ブランチをベースリポジトリのものと取り違えない。
    live.isCrossRepository = true;
    expect(runPush(7)).toMatchObject({ pushed: true });
    expect(
      ghMock.gh.mock.calls.filter((call) => call[0] === 'repo'),
    ).toHaveLength(1);
  });

  // 【補足】マージ済み PR にはプッシュせず action: 'stop'（監視終了）を返す。
  it('stops instead of pushing to a PR that was merged or closed', () => {
    commitIn(paths.worktreePath, 'fix.txt');
    live.state = 'MERGED';
    expect(runPush(7)).toEqual({
      pushed: false,
      action: 'stop',
      reason: 'PR #7 is merged',
    });
    expect(remoteFeat()).toBe(featSha);
  });

  // 【補足】プッシュ回数が上限 MAX_PUSHES に達したら、GitHub にも問い合わせず stop を返す（暴走防止）。
  it('stops once the watch has used its pushes', () => {
    commitIn(paths.worktreePath, 'fix.txt');
    writeState(paths.statePath, { ...state(), pushCount: MAX_PUSHES });
    expect(runPush(7)).toMatchObject({ pushed: false, action: 'stop' });
    expect(remoteFeat()).toBe(featSha);
    expect(ghMock.gh).not.toHaveBeenCalled();
  });

  // 【補足】pre-push フックは迂回せず実行し、フックが拒否したら push_failed（人の対応が必要）として
  // フックの出力を含むメッセージで拒否する。pushCount は増えない。
  it('runs pre-push hooks and reports their refusal', () => {
    // Named in the repository's own config, so a global `core.hooksPath` on
    // the machine running the test does not replace it.
    // テストを実行するマシンのグローバルな core.hooksPath で置き換わらないよう、リポジトリ自身の設定で指定する。
    const hooks = join(base, 'hooks');
    mkdirSync(hooks);
    run(repo, 'config', 'core.hooksPath', hooks);
    const hook = join(hooks, 'pre-push');
    writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    commitIn(paths.worktreePath, 'fix.txt');
    expect(() => runPush(7)).toThrow(refused('push_failed', /hook says no/));
    expect(remoteFeat()).toBe(featSha);
    expect(state().pushCount).toBeUndefined();
  });

  // 【補足】TOCTOU（検査と使用の時間差）対策: 検査した SHA そのものをプッシュするので、GitHub への問い合わせ中に
  // 作業ツリーの HEAD が別の（履歴外の）コミットへ動いても、検査済みのコミットがプッシュされることを確認する。
  it('pushes the commit it checked, even if HEAD moves while GitHub is asked', () => {
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    ghMock.gh.mockImplementation((...args: string[]) => {
      if (args[0] === 'pr') {
        // Meanwhile the worktree is moved to a commit off the PR history.
        // その間に作業ツリーが PR の履歴から外れたコミットへ移動する。
        run(paths.worktreePath, 'reset', '-q', '--hard', 'main');
        commitIn(paths.worktreePath, 'rewrite.txt');
        return JSON.stringify(live);
      }
      return defaultBranch;
    });
    expect(runPush(7)).toMatchObject({ pushed: true, sha: fix });
    expect(remoteFeat()).toBe(fix);
  });

  // 【補足】状態ファイルの headRefName や pushTarget が書き換えられていても、GitHub が返す head ブランチと
  // リモート照合の結果を正とし、食い違えば拒否する（状態ファイル改ざんでプッシュ先を変えさせない）。
  it('pushes only the branch and destination GitHub and the remotes name, not an edited state file', () => {
    commitIn(paths.worktreePath, 'fix.txt');
    writeState(paths.statePath, { ...state(), headRefName: 'main' });
    expect(() => runPush(7)).toThrow(/head branch is feat, not the main/);
    writeState(paths.statePath, {
      ...state(),
      headRefName: 'feat',
      pushTarget: 'elsewhere',
    });
    expect(() => runPush(7)).toThrow(/now go to origin, not the elsewhere/);
    expect(remoteFeat()).toBe(featSha);
  });

  // 【補足】セキュリティ: `--upload-pack=…` や `-o…` のように `-` で始まる値が git の引数に渡ると
  // オプションとして解釈され任意コマンド実行につながりうるため、状態ファイルの値を検証して拒否する。
  it('refuses a state file whose values would reach git as options', () => {
    const valid = state();
    writeState(paths.statePath, {
      ...valid,
      remote: '--upload-pack=touch pwned',
    });
    expect(() => runPush(7)).toThrow(/invalid remote/);
    writeState(paths.statePath, { ...valid, lastKnownHeadSha: '--all' });
    expect(() => runPush(7)).toThrow(/invalid lastKnownHeadSha/);
    writeState(paths.statePath, { ...valid, pushTarget: '-oProxy' });
    expect(() => runPush(7)).toThrow(/invalid pushTarget/);
  });

  // 【補足】置き換えられた古いタスク（--task が状態の watch.task と異なる）のラウンドからはプッシュしない。
  it('pushes nothing for a round its task no longer drives', () => {
    writeState(paths.statePath, {
      ...state(),
      watch: { every: 2, reply: true, instructions: '', task: 'bbbbbbbbbbbb' },
    });
    expect(() => runPush(7, 'aaaaaaaaaaaa')).toThrow(/no longer drives/);
  });

  // 【補足】cleanup で終了（作業ツリーは保持）した監視ではプッシュしない。
  it('pushes nothing for a watch cleanup ended, whose work it kept', () => {
    writeState(paths.statePath, {
      ...state(),
      ended: { at: '2026-10-25T00:00:00.000Z', reason: 'kept' },
    });
    expect(() => runPush(7)).toThrow(/watch was stopped/);
  });

  // 【補足】作業ツリーで利用者が別ブランチ（mine）に切り替えて作業していたら worktree_dirty で拒否する。
  // 作業ツリーの場所がシンボリックリンクに差し替えられていても拒否する（別の場所のコミットを送らせない）。
  it('refuses a worktree on another branch, or a symlink in its place', () => {
    run(repo, 'branch', 'mine', featSha);
    run(paths.worktreePath, 'switch', '-q', 'mine');
    commitIn(paths.worktreePath, 'user-work.txt');
    expect(() => runPush(7)).toThrow(
      refused(
        'worktree_dirty',
        /branch mine checked out, not qwen-autofix\/pr-7/,
      ),
    );
    expect(remoteFeat()).toBe(featSha);

    run(repo, 'worktree', 'remove', '--force', paths.worktreePath);
    symlinkSync(repo, paths.worktreePath);
    expect(() => runPush(7)).toThrow(/is a symlink/);
    expect(remoteFeat()).toBe(featSha);
  });

  /** A pre-push hook, named in the repository's own config. */
  // リポジトリ自身の設定で指定された pre-push フック。
  const prePushHook = (script: string) => {
    const hooks = join(base, 'hooks');
    mkdirSync(hooks, { recursive: true });
    run(repo, 'config', 'core.hooksPath', hooks);
    const hook = join(hooks, 'pre-push');
    writeFileSync(hook, `#!/bin/sh\n${script}`);
    chmodSync(hook, 0o755);
  };

  // 【補足】pre-push フックが 2 MiB の出力をしても、子プロセス出力のバッファ上限（execFileSync の maxBuffer）で
  // プッシュが失敗しないことを確認する。
  it('pushes when a pre-push hook prints more than a megabyte', () => {
    prePushHook('head -c 2097152 /dev/zero | tr "\\000" x >&2\nexit 0\n');
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    expect(runPush(7)).toMatchObject({ pushed: true, sha: fix });
    expect(remoteFeat()).toBe(fix);
  });

  // 【補足】フック実行中に他者のプッシュがあり、かつフックが拒否した場合、git の出力には "stale info"（リース失敗）が
  // 現れない。それでもリモートの先端を直接読んで外部プッシュを検出し、push_failed ではなく resync を返すことを確認する。
  it('reads a lease lost while a pre-push hook refused from the remote, with no "stale info" to read', () => {
    run(repo, 'switch', '-q', 'feat');
    const theirs = commitIn(repo, 'theirs.txt');
    run(repo, 'push', '-q', 'origin', 'feat:refs/heads/side');
    run(repo, 'switch', '-q', 'main');
    // Someone pushes while the hook runs, and the hook refuses.
    // フックの実行中に別の人がプッシュし、フックもプッシュを拒否する。
    prePushHook(
      `git --git-dir="${remote}" update-ref refs/heads/feat ${theirs}\necho "hook says no" >&2\nexit 1\n`,
    );
    commitIn(paths.worktreePath, 'fix.txt');
    expect(runPush(7)).toMatchObject({ pushed: false, action: 'resync' });
    expect(remoteFeat()).toBe(theirs);
  });

  // 【補足】作業ツリーの場所がただのディレクトリ（git 作業ツリーではない）になっていると、git は親のクローン（repo）を
  // 見てしまう。利用者がそこで監視用ブランチに作業を積んでいても、それをプッシュせず拒否することを確認する。
  it('refuses a plain directory in place of the worktree, whatever the enclosing clone has checked out', () => {
    run(repo, 'worktree', 'remove', '--force', paths.worktreePath);
    mkdirSync(paths.worktreePath);
    writeFileSync(join(repo, '.git', 'info', 'exclude'), '.qwen/\n');
    // The user checked the watch's branch out in their own clone.
    // 利用者自身のクローンで監視用ブランチをチェックアウトしている。
    run(repo, 'switch', '-q', paths.branch);
    commitIn(repo, 'user-work.txt');
    expect(() => runPush(7)).toThrow(/is not a git worktree/);
    expect(remoteFeat()).toBe(featSha);
  });

  // 【補足】作業ツリーの親ディレクトリ（.qwen/tmp）が別クローンへのシンボリックリンクになっている場合、
  // 別クローンの未プッシュ作業を送ってしまわないよう拒否し、そちらの作業ツリーも変更しないことを確認する。
  it('refuses a worktree reached through a symlinked directory above it', () => {
    // Another clone watching the same PR, with unpushed work of its own.
    // 同じ PR を監視している別のクローンには、まだプッシュしていない独自の作業がある。
    const other = join(base, 'other');
    run(base, 'clone', '-q', remote, other);
    run(other, 'config', 'user.email', 't@example.com');
    run(other, 'config', 'user.name', 't');
    const otherTmp = join(other, '.qwen', 'tmp');
    mkdirSync(otherTmp, { recursive: true });
    const otherWorktree = join(otherTmp, 'autofix-pr-7');
    run(
      other,
      'worktree',
      'add',
      '-q',
      '-b',
      paths.branch,
      otherWorktree,
      featSha,
    );
    const theirWork = commitIn(otherWorktree, 'their-work.txt');
    // This clone's `.qwen/tmp` now leads there.
    // このクローンの `.qwen/tmp` は今はその場所を指す。
    writeState(join(otherTmp, 'autofix-pr-7-state.json'), state());
    run(repo, 'worktree', 'remove', '--force', paths.worktreePath);
    rmSync(dirname(paths.worktreePath), { recursive: true });
    symlinkSync(otherTmp, dirname(paths.worktreePath));
    expect(() => runPush(7)).toThrow(/resolves through the symlink/);
    expect(remoteFeat()).toBe(featSha);
    expect(run(otherWorktree, 'rev-parse', 'HEAD')).toBe(theirWork);
  });

  // 【補足】PR のベースブランチが変更されていれば GitHub の現在値（release/2.0）を状態に記録する。
  // `;` を含むなどコマンドに安全に埋め込めない名前は拒否し、プッシュも記録の更新もしない。
  it('records the base GitHub names now, and refuses one a command cannot carry', () => {
    live.baseRefName = 'release/2.0';
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    expect(runPush(7)).toMatchObject({ pushed: true, sha: fix });
    expect(state().baseRefName).toBe('release/2.0');
    live.baseRefName = 'release;id';
    commitIn(paths.worktreePath, 'fix2.txt');
    expect(() => runPush(7)).toThrow(/cannot be named in a command/);
    expect(remoteFeat()).toBe(fix);
    expect(state().baseRefName).toBe('release/2.0');
  });

  // 【補足】push.followTags が有効な設定でも、ブランチだけをプッシュしローカルのタグは送らないことを確認する。
  it('pushes the one branch, never the tags its commit reaches', () => {
    run(repo, 'config', 'push.followTags', 'true');
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    run(paths.worktreePath, 'tag', '-a', '-m', 'local', 'local-only', fix);
    expect(runPush(7)).toMatchObject({ pushed: true, sha: fix });
    expect(run(remote, 'tag', '--list')).toBe('');
  });

  // 【補足】.git/info/grafts（古い git の「親コミットを偽装する」仕組み）で親子関係を偽った孤立コミットを、
  // 早送りと誤判定せず拒否することを確認する。grafts を信じると作成者の履歴を消すプッシュが通ってしまう。
  it('refuses a commit that only a graft file says builds on the PR head', () => {
    // An orphan that drops the author's history, grafted onto the known
    // head in the clone's common directory.
    // 作成者の履歴を捨てた孤立（orphan）コミットを、クローン共通ディレクトリの grafts で既知の先端に接ぎ木する。
    run(paths.worktreePath, 'checkout', '-q', '--orphan', 'tmp-orphan');
    run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'orphan');
    const orphan = run(paths.worktreePath, 'rev-parse', 'HEAD');
    run(paths.worktreePath, 'checkout', '-q', paths.branch);
    run(paths.worktreePath, 'reset', '-q', '--hard', orphan);
    writeFileSync(
      join(repo, '.git', 'info', 'grafts'),
      `${orphan} ${featSha}\n`,
    );
    expect(() => runPush(7)).toThrow(/does not build on the PR head/);
    expect(remoteFeat()).toBe(featSha);
  });

  // 【補足】`git ls-remote <remote> refs/heads/feat` は末尾一致でも一覧に出すため、`a/refs/heads/feat` という
  // 紛らわしいブランチを先に返しうる。サーバーがプッシュを拒否したとき、その偽ブランチを見て「外部プッシュ」と
  // 誤判定せず、本物の feat を読んで拒否理由（protected branch）を報告することを確認する。
  it('reads the remote branch itself, not one whose name ends like it', () => {
    // A branch named so that `ls-remote … refs/heads/feat` lists it first,
    // at an older commit, while the server refuses the push.
    // `ls-remote … refs/heads/feat` で先に一覧される名前のブランチを古いコミットに作り、サーバーはプッシュを拒否する。
    run(
      remote,
      'update-ref',
      'refs/heads/a/refs/heads/feat',
      run(remote, 'rev-parse', 'refs/heads/main'),
    );
    const hook = join(remote, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "protected branch" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    commitIn(paths.worktreePath, 'fix.txt');
    expect(() => runPush(7)).toThrow(/protected branch/);
    expect(remoteFeat()).toBe(featSha);
  });

  // 【補足】プッシュ時は危険な GIT_* 環境変数を取り除く（worktree.ts の networkGitEnv()）が、利用者の
  // GIT_SSH_COMMAND は引き継ぎ、SSH リモートへ到達できることを確認する。
  // 偽の ssh は最後の引数（git-receive-pack コマンド）をローカルで実行するだけのスクリプト。
  it("reaches the remote with the user's own ssh command", () => {
    // An ssh remote, served through an ssh command of the user's that runs
    // the git command it is handed locally.
    // SSH リモートのテスト用に、ユーザーの SSH コマンドが受け取った Git コマンドをローカルで実行する。
    const ssh = join(base, 'fake-ssh');
    writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n');
    chmodSync(ssh, 0o755);
    run(repo, 'remote', 'set-url', 'origin', `ssh://example.invalid${remote}`);
    const saved = process.env['GIT_SSH_COMMAND'];
    process.env['GIT_SSH_COMMAND'] = ssh;
    try {
      const fix = commitIn(paths.worktreePath, 'fix.txt');
      expect(runPush(7)).toMatchObject({ pushed: true, sha: fix });
      expect(remoteFeat()).toBe(fix);
    } finally {
      if (saved === undefined) delete process.env['GIT_SSH_COMMAND'];
      else process.env['GIT_SSH_COMMAND'] = saved;
    }
  });

  // 【補足】監視を所有するセッション以外からはプッシュできない。
  it('refuses a watch owned by another session', () => {
    commitIn(paths.worktreePath, 'fix.txt');
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    expect(() => runPush(7)).toThrow(/watched by another session/);
    expect(remoteFeat()).toBe(featSha);
  });

  // 【補足】in-place モード: 別の作業ツリーを作らず、利用者のクローン（repo）の feat ブランチ上で直接修正・プッシュする。
  // 外側の beforeEach で作った作業ツリーを消し、状態を inPlace: true / worktreePath: repo に書き換えて検証する。
  describe('in place', () => {
    beforeEach(() => {
      // Turn the fixture's watch into an in-place one on repo itself.
      // テストの監視を、repo 自体を使う in-place 形式に変える。
      run(repo, 'worktree', 'remove', '--force', paths.worktreePath);
      run(repo, 'branch', '-D', paths.branch);
      run(repo, 'switch', '-q', 'feat');
      writeState(paths.statePath, {
        ...state(),
        inPlace: true,
        worktreePath: repo,
        branch: 'feat',
      });
    });

    // 【補足】利用者自身のコミットもリース付きでプッシュし、.qwen/tmp 内の監視ファイルは未コミット変更とみなさない。
    it("pushes the user's commits along, under the lease", () => {
      // The watch's own files under .qwen/tmp are not uncommitted work.
      // .qwen/tmp にある監視自身のファイルは利用者の未コミット作業には含めない。
      const mine = commitIn(repo, 'mine.txt');
      expect(runPush(7)).toMatchObject({ pushed: true, sha: mine, pushes: 1 });
      expect(remoteFeat()).toBe(mine);
      expect(state().lastKnownHeadSha).toBe(mine);
    });

    // 【補足】利用者の未コミット変更があれば in-place でも拒否する。
    it('refuses uncommitted changes of the user', () => {
      commitIn(repo, 'mine.txt');
      writeFileSync(join(repo, 'dirty.txt'), 'x');
      expect(() => runPush(7)).toThrow(/uncommitted changes/);
      expect(remoteFeat()).toBe(featSha);
    });

    // 【補足】別クローンから他者がプッシュしていれば、in-place でも上書きせず resync を返す。
    it('answers resync when someone else pushed', () => {
      const other = join(base, 'other');
      run(base, 'clone', '-q', remote, other);
      run(other, 'config', 'user.email', 't@example.com');
      run(other, 'config', 'user.name', 't');
      run(other, 'checkout', '-q', 'feat');
      const theirs = commitIn(other, 'theirs.txt');
      run(other, 'push', '-q', 'origin', 'feat');
      commitIn(repo, 'mine.txt');
      expect(runPush(7)).toMatchObject({ pushed: false, action: 'resync' });
      expect(remoteFeat()).toBe(theirs);
    });
  });
});

describe('leaseRejected', () => {
  // 【補足】`git push --porcelain` の出力から、リース失敗（`[rejected] (stale info)`）だけを true と判定する。
  // サーバー側フックの拒否（`[remote rejected]`）や成功行は false。
  it('reads a stale lease from the porcelain output only', () => {
    expect(
      leaseRejected(
        'To /r.git\n!\tHEAD:refs/heads/feat\t[rejected] (stale info)\nDone',
      ),
    ).toBe(true);
    expect(
      leaseRejected(
        'To /r.git\n!\tHEAD:refs/heads/feat\t[remote rejected] (pre-receive hook declined)\nDone',
      ),
    ).toBe(false);
    expect(leaseRejected(' \tHEAD:refs/heads/feat\tabc..def')).toBe(false);
  });
});
