/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/commands/autofix-pr/sync.ts の runSync()
// （`qwen autofix-pr sync <pr> [--discard]`）を、本物の git とローカルのベアリポジトリ（remote.git）を
// GitHub の代わりにして検証する統合寄りの単体テスト。
// sync は /autofix-pr スキルの各ラウンドの最初に呼ばれ、他人がプッシュした PR の先端を取り込む:
//   - 既知の先端の子孫なら作業ツリーを早送り（未プッシュのコミットがあれば action: 'merge' を返す）
//   - 履歴が書き換えられていれば作業ツリーを新しい先端に置き換え、未プッシュの試行を破棄
//   - --discard なら作業ツリーの内容によらず PR の先端に戻す
// 後半の describe('in place') は利用者自身のチェックアウトで動くモードで、利用者のファイルや
// ブランチを決して壊さない（リセットしない・無視対象ファイルを上書きしない）ことを重点的に確認する。
// GitHub CLI（gh）とリモート照合はモックし、git 操作はすべて実物を使う。
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  vi,
} from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// 【補足】vi.mock() のファクトリと各テストが共有する可変のモック状態。vi.hoisted() で作るのは、
// vi.mock() が import より先に巻き上げ実行されるため（通常の const は未初期化で参照できない）。
// live は `gh pr view` が返す PR の最新情報（状態・ブランチ名・フォークかどうか等）の代わり。
const mocks = vi.hoisted(() => ({
  live: {
    state: 'OPEN',
    headRefName: 'feat',
    baseRefName: 'main',
    isCrossRepository: false,
    headRepository: { name: 'r' },
    headRepositoryOwner: { login: 'o' },
  } as Record<string, unknown>,
  // Runs right after a real networkGit call: a concurrent fetch or branch
  // switch in the user's checkout, for the in-place race regressions.
  // 実際の networkGit 呼び出しの直後に実行する。
  // 既存のチェックアウトでの競合を検証するため、ユーザー側のフェッチやブランチ切り替えをこのタイミングで行う。
  afterFetch: null as (() => void) | null,
  // Makes the ignored-file listing throw, for the fail-closed regression.
  // 無視対象ファイルの一覧取得を失敗させ、その場合に処理を拒否することを確かめる。
  failListings: false,
}));
// 【補足】gh（GitHub CLI）呼び出しをモック化する。`gh pr ...` には mocks.live を JSON で返し、
// それ以外の呼び出しは想定外として例外にする。importOriginal() で本物のモジュールを読み、
// 一部の関数だけを差し替える（部分モック）。
vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: (...args: string[]) => {
    if (args[0] === 'pr') return JSON.stringify(mocks.live);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  },
  setGhHost: () => {},
  ensureAuthenticated: () => {},
}));
// The bare remote is a local path the real matcher cannot read.
// ベアリポジトリのリモートはローカルパスなので、実際の照合処理では読み取れない。
vi.mock('../review/lib/remote-match.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/remote-match.js')>()),
  matchRemotes: () => ({ matched: ['origin'] }),
}));
// 【補足】networkGit（fetch などネットワークを使う git 実行）は本物を呼んだ直後に
// mocks.afterFetch を実行するよう包む。フェッチ中に利用者が別操作をした競合状態を再現するため。
vi.mock('./worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worktree.js')>();
  return {
    ...actual,
    networkGit: (args: string[]) => {
      const out = actual.networkGit(args);
      mocks.afterFetch?.();
      return out;
    },
  };
});
// 【補足】gitRaw は、mocks.failListings が true のとき `--ignored` 付きの一覧取得だけを失敗させる。
// 一覧取得の失敗を「無視対象ファイルなし」と誤解しない（fail-closed）ことの検証用。
vi.mock('../review/lib/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../review/lib/git.js')>();
  return {
    ...actual,
    gitRaw: (...args: string[]) => {
      if (mocks.failListings && args.includes('--ignored')) {
        throw new Error('simulated listing failure (ENOBUFS)');
      }
      return actual.gitRaw(...args);
    },
  };
});

import { runSync } from './sync.js';
import {
  autofixPrPaths,
  readState,
  writeAnchor,
  writeState,
  type AutofixPrState,
} from './state.js';
import type { RefusalCode } from './refusal.js';

/** A refusal with its code: what the skill acts on. */
// 拒否理由とそのコード。
// スキルはこのコードに応じて動く。
const refused = (code: RefusalCode, message: RegExp) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) });

// 【補足】通常モード（専用の git worktree で修正する）の検証。各テストは beforeEach で作る
// 「ベアリモート＋利用者のクローン repo＋監視用作業ツリー」の構成の上で動く。
describe('runSync (real git, bare remote)', () => {
  let base: string;
  let repo: string;
  let remote: string;
  let featSha: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;

  // The runner may have no git identity of its own: a commit the test
  // makes in a repository it configures none for (a submodule's checkout)
  // takes this one, while a repository's own config still wins over it.
  // テストランナーに Git のユーザー情報が設定されているとは限らない。
  // テスト側でユーザー情報を設定しないリポジトリ（サブモジュールのチェックアウトなど）でコミットする際は、この設定を使う。
  // リポジトリに独自設定があればそちらを優先する。
  const gitHome = mkdtempSync(join(tmpdir(), 'autofix-git-'));
  const gitConfig = join(gitHome, 'config');
  writeFileSync(gitConfig, '[user]\n\tname = t\n\temail = t@example.com\n');
  afterAll(() => rmSync(gitHome, { recursive: true, force: true }));
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig },
    }).trim();
  const commitIn = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), file);
    run(cwd, 'add', file);
    run(cwd, 'commit', '-q', '-m', file);
    return run(cwd, 'rev-parse', 'HEAD');
  };
  /** Someone else pushes to the PR branch; GitHub moves refs/pull/7/head. */
  // 別の人が PR のブランチにプッシュし、GitHub が refs/pull/7/head を更新する。
  const pushFromElsewhere = (file: string) => {
    run(repo, 'switch', '-q', 'feat');
    const sha = commitIn(repo, file);
    run(repo, 'push', '-q', 'origin', 'feat');
    run(repo, 'switch', '-q', 'main');
    run(remote, 'update-ref', 'refs/pull/7/head', sha);
    return sha;
  };
  /** The author rewrites the PR branch: a force-push not built on it. */
  // 作者が PR ブランチの履歴を書き換える。
  // 元の先端から派生していないコミットを強制プッシュする。
  const forcePushFromElsewhere = (file: string) => {
    run(repo, 'switch', '-q', '-C', 'rewrite', 'main');
    const sha = commitIn(repo, file);
    run(repo, 'push', '-q', '--force', 'origin', 'rewrite:feat');
    run(repo, 'switch', '-q', 'main');
    run(remote, 'update-ref', 'refs/pull/7/head', sha);
    return sha;
  };
  const worktreeHead = () => run(paths.worktreePath, 'rev-parse', 'HEAD');
  const known = () => readState(paths.statePath)!.lastKnownHeadSha;

  // 【補足】テスト用のリポジトリ構成を毎回作り直す:
  //   1. ベアリポジトリ remote.git（GitHub 相当）と利用者のクローン repo を作成
  //   2. main に base.txt、PR ブランチ feat に feat.txt をコミットしてプッシュ、refs/pull/7/head も更新
  //   3. autofixPrPaths() が決める場所に監視用作業ツリー（ブランチ qwen-autofix/pr-7）を作成
  //   4. 監視の状態ファイル（state）とアンカーを書き、セッション ID を session-a にして repo に cd する
  // afterEach で cwd・環境変数・モック状態を戻し、一時ディレクトリを削除する。
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-sync-')));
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
    run(remote, 'update-ref', 'refs/pull/7/head', featSha);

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
    mocks.live = {
      state: 'OPEN',
      headRefName: 'feat',
      baseRefName: 'main',
      isCrossRepository: false,
      headRepository: { name: 'r' },
      headRepositoryOwner: { login: 'o' },
    };
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    process.chdir(repo);
  });

  afterEach(() => {
    mocks.afterFetch = null;
    mocks.failListings = false;
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    rmSync(base, { recursive: true, force: true });
  });

  // 【補足】PR の先端が動いていなければ moved: false で、状態ファイルの既知先端も変わらないこと。
  it('reports an unmoved head without writing the state', () => {
    expect(runSync(7)).toEqual({
      synced: true,
      headSha: featSha,
      moved: false,
    });
    expect(known()).toBe(featSha);
  });

  // 【補足】同じセッションが放置した古いバックグラウンド修正のマーカー（fixPath）は、
  // そのラウンドのスナップショットと一緒に削除され、結果に abandonedFix として報告されること。
  // utimesSync で更新時刻を 5 分前にして「もう動いていない」マーカーに見せている。2 回目には報告されない。
  it('removes a background fix its session left behind, with its round, and says so', () => {
    const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    writeFileSync(
      paths.fixPath,
      JSON.stringify({
        version: 1,
        attempt: '0123456789ab',
        task: 't',
        head: featSha,
        startedAt,
      }),
    );
    writeFileSync(paths.snapshotPath, '{}');
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(paths.fixPath, old, old);
    expect(runSync(7)).toEqual({
      synced: true,
      headSha: featSha,
      moved: false,
      abandonedFix: { startedAt },
    });
    expect(existsSync(paths.fixPath)).toBe(false);
    expect(existsSync(paths.snapshotPath)).toBe(false);
    expect(runSync(7)).not.toHaveProperty('abandonedFix');
  });

  // 【補足】sync が失敗した（PR がクローズ済み）場合はマーカーを残し、次回の sync で報告させること。
  it('keeps a marker its session left behind for the next sync when this one fails', () => {
    writeFileSync(paths.fixPath, '{}');
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(paths.fixPath, old, old);
    mocks.live = { ...mocks.live!, state: 'CLOSED' };
    expect(() => runSync(7)).toThrow(refused('pr_closed', /closed/));
    expect(existsSync(paths.fixPath)).toBe(true);
  });

  // 【補足】別のセッションからの sync は watched_elsewhere で拒否され、マーカーにも触れないこと。
  it("leaves the marker alone for another session's sync", () => {
    writeFileSync(paths.fixPath, '{}');
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(paths.fixPath, old, old);
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    expect(() => runSync(7)).toThrow(
      refused('watched_elsewhere', /watched by another session/),
    );
    expect(existsSync(paths.fixPath)).toBe(true);
  });

  // 【補足】--task で渡された定期タスク ID が監視を駆動中のタスクと一致するときだけラウンドを始めること。
  // 置き換え済みの古いタスクや、終了（ended）済みの監視ではラウンドを始めず、案内付きで拒否する。
  it('starts a round only for the task that drives the watch, and none of a watch cleanup ended', () => {
    const state = readState(paths.statePath)!;
    writeState(paths.statePath, {
      ...state,
      watch: { every: 2, reply: true, instructions: '', task: 'aaaaaaaaaaaa' },
    });
    expect(runSync(7, false, 'aaaaaaaaaaaa')).toMatchObject({ synced: true });
    // A fire its task queued before a later schedule replaced it.
    // 後続のスケジュールに置き換わる前に、旧タスクがキューに入れた実行。
    expect(() => runSync(7, false, 'bbbbbbbbbbbb')).toThrow(
      // The refusal names which task to delete, and which one to keep.
      // 拒否時のメッセージには、削除するタスクと残すタスクを明記する。
      /task bbbbbbbbbbbb no longer drives PR #7's watch; delete the task whose gate has --task bbbbbbbbbbbb, not the one with --task aaaaaaaaaaaa/,
    );
    // Its kept work is not discarded by a round still under way.
    // 進行中のラウンドは、監視の終了時に残した作業を破棄しない。
    writeState(paths.statePath, {
      ...state,
      ended: { at: '2026-10-25T00:00:00.000Z', reason: 'kept' },
    });
    expect(() => runSync(7, true)).toThrow(/watch was stopped/);
    // Whichever session asks: a stopped watch is no other session's to
    // resume, and the answer says how to get it back.
    // どのセッションから問い合わせても、停止した監視はほかのセッションのものとして再開できない。
    // 応答にはその監視を取り戻す方法を示す。
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    expect(() => runSync(7)).toThrow(/Start it again with \/autofix-pr 7/);
  });

  // 【補足】他人のプッシュが既知先端の子孫なら、作業ツリーを早送りし既知先端を更新すること。
  // 利用者自身のブランチ（repo の HEAD）は変えない。
  it('fast-forwards the worktree to a head someone else pushed and records it', () => {
    const theirs = pushFromElsewhere('theirs.txt');
    expect(runSync(7)).toEqual({ synced: true, headSha: theirs, moved: true });
    expect(worktreeHead()).toBe(theirs);
    expect(known()).toBe(theirs);
    // The user's own branches are untouched.
    // ユーザー自身のブランチには手を加えない。
    expect(run(repo, 'rev-parse', 'refs/heads/feat')).toBe(theirs);
    expect(run(repo, 'rev-parse', 'HEAD')).toBe(run(repo, 'rev-parse', 'main'));
  });

  // 【補足】失敗中の CI チェックごとの「修正プッシュ回数」（failingChecks[].pushes）の扱い。
  // 監視自身のプッシュに追従しただけでは回数を変えず、他人のプッシュを取り込んだら 0 に戻して
  // lastPush（監視が最後にプッシュしたコミット）を記録すること。
  it("gives every check its fix pushes back when it adopts someone else's push", () => {
    // The watch pushed `fix`; a check failed on it once.
    // 監視が `fix` をプッシュし、そのコミットでチェックが一度失敗した。
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    run(remote, 'update-ref', 'refs/pull/7/head', fix);
    // Recorded on the head before the watch's push, counting from none.
    // 監視がプッシュする直前の先端に記録しており、それまでのプッシュ回数はゼロ。
    const red = {
      identity: 'run:1:2:pull_request:Test',
      check: 'Test',
      head: featSha,
      pushes: 2,
    };
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: featSha,
      pushedShas: [fix],
      failingChecks: [red],
    });
    // Following its own push spends and gives back nothing.
    // 監視自身のプッシュに追従しても、残り回数は増減しない。
    expect(runSync(7)).toMatchObject({ synced: true, headSha: fix });
    expect(readState(paths.statePath)!.failingChecks).toEqual([red]);
    // Someone else pushes on top: whether or not a round reads it, the
    // check's pushes are back, counted from the watch's latest push.
    // その上に別の人がプッシュする。
    // ラウンドがそのプッシュを読んだかどうかにかかわらず、チェックの残り回数が戻る。
    // 起点は監視自身が最後にプッシュしたコミット。
    run(repo, 'fetch', '-q', 'origin', 'feat');
    run(repo, 'branch', '-f', 'feat', 'FETCH_HEAD');
    const theirs = pushFromElsewhere('theirs.txt');
    expect(runSync(7)).toMatchObject({ synced: true, headSha: theirs });
    expect(readState(paths.statePath)!.failingChecks).toEqual([
      { ...red, pushes: 0, lastPush: fix },
    ]);
  });

  // 【補足】作業ツリーに未プッシュのコミットがあり、新しい先端がそれを含まないなら、何も動かさず
  // action: 'merge' を返す（リベースせず、マージはラウンドに任せる）。
  it('asks for a merge when the worktree holds work the new head lacks, and changes nothing', () => {
    const ours = commitIn(paths.worktreePath, 'ours.txt');
    const theirs = pushFromElsewhere('theirs.txt');
    expect(runSync(7)).toMatchObject({
      synced: false,
      headSha: theirs,
      moved: true,
      action: 'merge',
    });
    expect(worktreeHead()).toBe(ours);
    expect(known()).toBe(featSha);
  });

  // 【補足】前のラウンドがコミットだけしてプッシュせずに終わった場合、unpushed として報告し、
  // --discard で dropped として破棄できること。
  it('reports the commits a round left unpushed, so the next round does not push them', () => {
    // A turn ended after the fix agent committed and before the push.
    // 修正エージェントがコミットした後、プッシュする前にターンが終わった。
    commitIn(paths.worktreePath, 'leftover.txt');
    expect(runSync(7)).toEqual({
      synced: true,
      headSha: featSha,
      moved: false,
      unpushed: 1,
    });
    expect(runSync(7, true)).toMatchObject({ synced: true, dropped: 1 });
    expect(runSync(7)).toEqual({
      synced: true,
      headSha: featSha,
      moved: false,
    });
  });

  // 【補足】dropped には PR 側のコミット（theirs）は含めず、ラウンドが作ったコミット
  // （ours1・ours2 とマージコミットの 3 つ）だけを数えること。
  it('counts as dropped only what the round made, not the PR commits it merged', () => {
    commitIn(paths.worktreePath, 'ours1.txt');
    commitIn(paths.worktreePath, 'ours2.txt');
    const theirs = pushFromElsewhere('theirs.txt');
    expect(runSync(7)).toMatchObject({
      action: 'merge',
      reason: expect.stringContaining('has 2 unpushed commit(s)'),
    });
    // The merge does not pass verification, and the round is discarded.
    // マージ結果が検証を通らず、そのラウンドは破棄される。
    run(paths.worktreePath, 'merge', '-q', '--no-edit', theirs);
    expect(runSync(7, true)).toMatchObject({
      synced: true,
      headSha: theirs,
      dropped: 3,
    });
  });

  // 【補足】PR のベースブランチ変更を状態ファイルに記録すること。ただしシェルのコマンド置換
  // `$(...)` を含むような、コマンドに安全に書けない名前は拒否し、記録も変えない。
  it('records a base the PR was retargeted to, and refuses one a command cannot carry', () => {
    mocks.live = { ...mocks.live, baseRefName: 'release/2.0' };
    expect(runSync(7)).toMatchObject({ synced: true, moved: false });
    expect(readState(paths.statePath)!.baseRefName).toBe('release/2.0');
    mocks.live = { ...mocks.live, baseRefName: 'release$(id)' };
    expect(() => runSync(7)).toThrow(/cannot be named in a command/);
    expect(readState(paths.statePath)!.baseRefName).toBe('release/2.0');
  });

  // 【補足】作業ツリーが新しい先端をマージ済みなら、作業ツリーはそのままで既知先端を更新し、
  // 未プッシュ（自分のコミット＋マージコミット＝2）を報告すること。
  it('adopts the new head once the worktree has merged it', () => {
    commitIn(paths.worktreePath, 'ours.txt');
    const theirs = pushFromElsewhere('theirs.txt');
    run(paths.worktreePath, 'merge', '-q', '--no-edit', theirs);
    const merged = worktreeHead();
    expect(runSync(7)).toEqual({
      synced: true,
      headSha: theirs,
      moved: true,
      unpushed: 2,
    });
    expect(worktreeHead()).toBe(merged);
    expect(known()).toBe(theirs);
  });

  // 【補足】作者が強制プッシュで履歴を書き換えたら、作業ツリーを新しい先端に置き換えること。
  // 旧履歴の上の未プッシュの試行は dropped として破棄される。
  it('moves the worktree to a head the author rewrote, dropping only an unpushed attempt', () => {
    const rewritten = forcePushFromElsewhere('rewritten.txt');
    expect(runSync(7)).toEqual({
      synced: true,
      headSha: rewritten,
      moved: true,
    });
    expect(worktreeHead()).toBe(rewritten);
    expect(known()).toBe(rewritten);

    // An attempt made on the old history cannot be pushed onto the new one.
    // 旧履歴に基づく修正を、新しい履歴にそのままプッシュすることはできない。
    commitIn(paths.worktreePath, 'attempt.txt');
    const again = forcePushFromElsewhere('rewritten-again.txt');
    expect(runSync(7)).toEqual({
      synced: true,
      headSha: again,
      moved: true,
      dropped: 1,
    });
    expect(worktreeHead()).toBe(again);
  });

  // 【補足】履歴書き換え時でも未コミットの変更があれば worktree_dirty で拒否し、ファイルを残すこと。
  it('keeps uncommitted changes from a head the author rewrote, for --discard to clear', () => {
    writeFileSync(join(paths.worktreePath, 'stray.txt'), 'x');
    forcePushFromElsewhere('rewritten.txt');
    expect(() => runSync(7)).toThrow(
      refused('worktree_dirty', /uncommitted changes/),
    );
    expect(existsSync(join(paths.worktreePath, 'stray.txt'))).toBe(true);
  });

  // 【補足】作者が監視のプッシュを巻き戻した場合も追従し、次のプッシュで巻き戻した内容を
  // 復活させないよう作業ツリーと既知先端を戻すこと。
  it('follows the author rolling back a push the watch made, so the next push cannot restore it', () => {
    // The watch pushed `fix` on top of the PR head.
    // 監視が PR の先端に `fix` を追加してプッシュした。
    const fix = commitIn(paths.worktreePath, 'fix.txt');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: fix,
      pushedShas: [fix],
    });
    // The author resets the branch back to before it.
    // 作者がブランチをそのプッシュの前まで戻す。
    run(repo, 'push', '-q', '--force', 'origin', `${featSha}:refs/heads/feat`);
    expect(runSync(7)).toEqual({ synced: true, headSha: featSha, moved: true });
    expect(worktreeHead()).toBe(featSha);
    expect(known()).toBe(featSha);
  });

  // 【補足】--discard は未プッシュのコミットも未コミットの変更も破棄して PR の先端に戻すこと。
  it('with --discard returns the worktree to the PR head, whatever it holds', () => {
    commitIn(paths.worktreePath, 'attempt.txt');
    writeFileSync(join(paths.worktreePath, 'stray.txt'), 'x');
    expect(runSync(7, true)).toEqual({
      synced: true,
      headSha: featSha,
      moved: false,
      dropped: 1,
      discardedChanges: true,
    });
    expect(worktreeHead()).toBe(featSha);
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
  });

  // 【補足】--discard は作業ツリー内に作られた入れ子のリポジトリも削除し、リモートの PR ブランチが
  // 削除済み（フェッチ不可）でも既知先端に戻せること。
  it('with --discard also removes a nested repository, and works when the branch is gone', () => {
    commitIn(paths.worktreePath, 'attempt.txt');
    const nested = join(paths.worktreePath, 'nested');
    run(paths.worktreePath, 'init', '-q', 'nested');
    writeFileSync(join(nested, 'n.txt'), 'n');
    // The PR's branch was deleted: nothing to fetch.
    // PR のブランチは削除済みなので、フェッチできるものはない。
    run(remote, 'update-ref', '-d', 'refs/heads/feat');
    expect(runSync(7, true)).toMatchObject({
      synced: true,
      headSha: featSha,
      dropped: 1,
      discardedChanges: true,
    });
    expect(worktreeHead()).toBe(featSha);
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
  });

  // 【補足】--discard はサブモジュール内の変更・コミットも、PR が記録するコミットに戻すこと。
  it('with --discard also returns submodules to the commits the PR records', () => {
    // A submodule the PR records, checked out and changed by a round.
    // PR に記録されたサブモジュールをチェックアウトし、ラウンド内で変更した状態。
    const sub = join(base, 'sub');
    run(base, 'init', '-q', '-b', 'main', sub);
    run(sub, 'config', 'user.email', 't@example.com');
    run(sub, 'config', 'user.name', 't');
    commitIn(sub, 's.txt');
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'vendor/sub',
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'add sub');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    const withSub = worktreeHead();
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: withSub,
    });
    const inSub = join(paths.worktreePath, 'vendor', 'sub');
    writeFileSync(join(inSub, 's.txt'), 'changed');
    writeFileSync(join(inSub, 'new.txt'), 'new');
    commitIn(inSub, 'more.txt');
    expect(run(paths.worktreePath, 'status', '--porcelain')).not.toBe('');
    expect(runSync(7, true)).toMatchObject({ synced: true, headSha: withSub });
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
  });

  // 【補足】作者がサブモジュールの参照（gitlink）を更新したら、チェックアウト済みサブモジュールも
  // 追従すること。リモートに無いコミットへの更新はチェックアウトできないため synced: false を返し、
  // --discard でも同様に「クリーンにならない」と報告しつつ、プッシュ自体には追従してチェックの
  // プッシュ回数を戻すことを確認する。
  it('moves a checked-out submodule along when the author bumps it', () => {
    const sub = join(base, 'sub2');
    run(base, 'init', '-q', '-b', 'main', sub);
    run(sub, 'config', 'user.email', 't@example.com');
    run(sub, 'config', 'user.name', 't');
    const s1 = commitIn(sub, 's1.txt');
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'vendor/sub',
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'add sub');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    // Submodule commands refuse the file transport unless told otherwise;
    // a real submodule's remote is https.
    // 明示的に許可しない限り、サブモジュールのコマンドは file トランスポートを拒否する。
    // 実際のサブモジュールのリモートは HTTPS を使う。
    run(
      join(paths.worktreePath, 'vendor', 'sub'),
      'config',
      'protocol.file.allow',
      'always',
    );
    const withSub = worktreeHead();
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: withSub,
    });
    // The author bumps the submodule to s2 in a clone of their own.
    // 作者が自分のクローンでサブモジュールを s2 に更新する。
    const s2 = commitIn(sub, 's2.txt');
    const author = join(base, 'author');
    run(base, 'clone', '-q', '-b', 'feat', remote, author);
    run(author, 'config', 'user.email', 'a@example.com');
    run(author, 'config', 'user.name', 'a');
    run(author, 'update-index', '--cacheinfo', `160000,${s2},vendor/sub`);
    run(author, 'commit', '-q', '-m', 'bump sub');
    run(author, 'push', '-q', 'origin', 'feat');
    expect(runSync(7)).toMatchObject({ synced: true, moved: true });
    expect(
      run(join(paths.worktreePath, 'vendor', 'sub'), 'rev-parse', 'HEAD'),
    ).toBe(s2);
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
    expect(s1).not.toBe(s2);

    // A bump to a commit the submodule's remote does not have cannot be
    // checked out: the worktree is not clean, and sync says so instead of
    // letting a fix commit the submodule back.
    // サブモジュールのリモートにないコミットはチェックアウトできない。
    // 作業ツリーはクリーンではなく、sync はそのことを報告する。
    // 修正処理が旧コミットへの差し戻しをコミットするのを防ぐためである。
    run(
      author,
      'update-index',
      '--cacheinfo',
      `160000,${'e'.repeat(40)},vendor/sub`,
    );
    run(author, 'commit', '-q', '-m', 'bump to nowhere');
    run(author, 'push', '-q', 'origin', 'feat');
    expect(runSync(7)).toMatchObject({ synced: false, moved: true });
    // The author pushes once more. Discarding cannot check it out either,
    // and says the worktree is still not clean — having adopted the push
    // all the same, which gives a spent check its pushes back.
    // 作者がもう一度プッシュする。
    // 作業を破棄してもそのコミットはチェックアウトできず、作業ツリーがまだクリーンでないと報告する。
    // 一方、プッシュ自体には追従したので、上限に達したチェックは再びプッシュできる。
    const red = {
      identity: 'run:1:2:pull_request:Test',
      check: 'Test',
      head: withSub,
      pushes: 3,
    };
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      failingChecks: [red],
    });
    run(
      author,
      'update-index',
      '--cacheinfo',
      `160000,${'d'.repeat(40)},vendor/sub`,
    );
    run(author, 'commit', '-q', '-m', 'bump to nowhere again');
    run(author, 'push', '-q', 'origin', 'feat');
    expect(runSync(7, true)).toMatchObject({
      synced: false,
      reason: expect.stringContaining('still not clean after discarding'),
    });
    expect(readState(paths.statePath)!.failingChecks).toEqual([
      { ...red, pushes: 0 },
    ]);
  });

  // 【補足】クローン共有の設定 submodule.recurse=true があっても、作業ツリーで未チェックアウトの
  // サブモジュールには再帰しないこと（早送り・--discard・履歴書き換えのいずれでも）。
  it('never recurses into a submodule the worktree has not checked out, whatever submodule.recurse says', () => {
    // The user's own checkout has the submodule; the config is shared by
    // every worktree of the clone, and says to recurse.
    // ユーザー自身のチェックアウトにはサブモジュールがある。
    // クローンの全作業ツリーで共有する設定では、サブモジュールを再帰的に処理するよう指定している。
    const sub = join(base, 'sub3');
    run(base, 'init', '-q', '-b', 'main', sub);
    run(sub, 'config', 'user.email', 't@example.com');
    run(sub, 'config', 'user.name', 't');
    commitIn(sub, 's1.txt');
    run(repo, 'switch', '-q', 'feat');
    run(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'vendor/sub',
    );
    run(repo, 'commit', '-q', '-m', 'add sub');
    run(repo, 'push', '-q', 'origin', 'feat');
    run(repo, 'switch', '-q', 'main');
    run(repo, 'config', 'submodule.recurse', 'true');
    // The worktree follows the head that added it, and discards a round.
    // 作業ツリーはサブモジュールを追加した先端に追従し、ラウンドの作業を破棄する。
    expect(runSync(7)).toMatchObject({ synced: true, moved: true });
    commitIn(paths.worktreePath, 'attempt.txt');
    expect(runSync(7, true)).toMatchObject({ synced: true, dropped: 1 });
    // A rewritten history is followed the same way.
    // 履歴が書き換わった場合も同様に追従する。
    forcePushFromElsewhere('rewritten.txt');
    expect(runSync(7)).toMatchObject({ synced: true, moved: true });
    // The worktree stays readable throughout.
    // この間、作業ツリーは常に読み取れる。
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
  });

  /** A repository of its own, with one commit, for a submodule. */
  // サブモジュール用に作る、コミットが一つある独立したリポジトリ。
  const repoOf = (name: string): string => {
    const dir = join(base, name);
    run(base, 'init', '-q', '-b', 'main', dir);
    run(dir, 'config', 'user.email', 't@example.com');
    run(dir, 'config', 'user.name', 't');
    commitIn(dir, `${name}.txt`);
    return dir;
  };
  /** Lets submodule commands in `dir` fetch from a local path. */
  // `dir` 内でサブモジュールのコマンドがローカルパスからフェッチできるようにする。
  const allowFile = (dir: string) =>
    run(dir, 'config', 'protocol.file.allow', 'always');
  /** The author moves a gitlink of the PR branch to `sha`. */
  // 作者が PR ブランチの gitlink を `sha` に更新する。
  const authorBumps = (path: string, sha: string) => {
    const author = join(base, `author-${sha.slice(0, 7)}`);
    run(base, 'clone', '-q', '-b', 'feat', remote, author);
    run(author, 'config', 'user.email', 'a@example.com');
    run(author, 'config', 'user.name', 'a');
    run(author, 'update-index', '--cacheinfo', `160000,${sha},${path}`);
    run(author, 'commit', '-q', '-m', `bump ${path}`);
    run(author, 'push', '-q', 'origin', 'feat');
  };

  // 【補足】入れ子のサブモジュール（outer の中の inner）を 1 階層ずつ、親が記録するコミットに合わせること。
  it('aligns nested submodules one level at a time, each to what its parent records', () => {
    const inner = repoOf('inner');
    const outer = repoOf('outer');
    run(
      outer,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      inner,
      'inner',
    );
    run(outer, 'commit', '-q', '-m', 'add inner');
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      outer,
      'outer',
    );
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '-q',
      '--init',
      '--recursive',
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'add outer');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: worktreeHead(),
    });
    allowFile(join(paths.worktreePath, 'outer'));
    allowFile(join(paths.worktreePath, 'outer', 'inner'));
    // outer moves on, and records a newer inner.
    // 外側のサブモジュールが先に進み、新しい内側のサブモジュールを記録する。
    const i2 = commitIn(inner, 'i2.txt');
    run(join(outer, 'inner'), 'pull', '-q', 'origin', 'main');
    run(outer, 'add', 'inner');
    run(outer, 'commit', '-q', '-m', 'bump inner');
    authorBumps('outer', run(outer, 'rev-parse', 'HEAD'));
    expect(runSync(7)).toMatchObject({ synced: true, moved: true });
    expect(
      run(join(paths.worktreePath, 'outer', 'inner'), 'rev-parse', 'HEAD'),
    ).toBe(i2);
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
  });

  // 【補足】ラウンドがサブモジュール更新を含む先端をマージした後の sync で、サブモジュールも合わせること。
  it('aligns submodules after a round merged a head that moved one', () => {
    const sub = repoOf('msub');
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'vendor/sub',
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'add sub');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: worktreeHead(),
    });
    allowFile(join(paths.worktreePath, 'vendor', 'sub'));
    // The round's fix, while the author bumps the submodule on top.
    // ラウンドの修正に加えて、その上に作者によるサブモジュールの更新がある。
    commitIn(paths.worktreePath, 'fix.txt');
    const s2 = commitIn(sub, 's2.txt');
    authorBumps('vendor/sub', s2);
    expect(runSync(7)).toMatchObject({ synced: false, action: 'merge' });
    run(
      paths.worktreePath,
      'fetch',
      '-q',
      '--no-recurse-submodules',
      'origin',
      'feat',
    );
    run(paths.worktreePath, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
    expect(runSync(7)).toMatchObject({ synced: true, moved: true });
    expect(
      run(join(paths.worktreePath, 'vendor', 'sub'), 'rev-parse', 'HEAD'),
    ).toBe(s2);
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
  });

  /** A submodule at vendor/sub of the PR head, checked out in the worktree. */
  // PR の先端の vendor/sub にあるサブモジュールを作業ツリーにチェックアウトしてある。
  const checkedOutSub = (name: string) => {
    const sub = repoOf(name);
    const s1 = run(sub, 'rev-parse', 'HEAD');
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'vendor/sub',
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'add sub');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: worktreeHead(),
    });
    const dir = join(paths.worktreePath, 'vendor', 'sub');
    allowFile(dir);
    return { sub, s1, dir };
  };

  // 【補足】改行を含むサブモジュールパスで「別のサブモジュール行」を偽装されても、1 つのパスとして読み、
  // 本物の vendor/sub を偽のコミット（s2）にリセットしないこと（NUL 区切りで読む必要性の検証）。
  it('reads a submodule path holding a newline as one path, never as another submodule to reset', () => {
    const { sub, s1, dir } = checkedOutSub('nlsub');
    const s2 = commitIn(sub, 's2.txt');
    // The PR names a second submodule whose path ends in what a line-based
    // listing would read as "<s2> vendor/sub" — listed after the real one.
    // PR に 2 つ目のサブモジュールを登録する。そのパスの末尾は、行単位で読む一覧では
    // "<s2> vendor/sub" と解釈される文字列で、本物の vendor/sub より後に並ぶ。
    const forged = `x\n${s2} vendor/sub`;
    const author = join(base, 'author-nl');
    run(base, 'clone', '-q', '-b', 'feat', remote, author);
    run(author, 'config', 'user.email', 'a@example.com');
    run(author, 'config', 'user.name', 'a');
    run(
      author,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${s1},${forged}`,
    );
    writeFileSync(
      join(author, '.gitmodules'),
      `${readFileSync(join(author, '.gitmodules'), 'utf8')}[submodule "forged"]\n\tpath = "x\\n${s2} vendor/sub"\n\turl = ${sub}\n`,
    );
    run(author, 'add', '.gitmodules');
    run(author, 'commit', '-q', '-m', 'forged');
    run(author, 'push', '-q', 'origin', 'feat');
    expect(runSync(7)).toMatchObject({ moved: true });
    const head = worktreeHead();
    // A round checks the submodules out.
    // ラウンド内で各サブモジュールをチェックアウトする。
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '-q',
      '--init',
    );
    expect(runSync(7)).toMatchObject({ synced: true });
    expect(run(dir, 'rev-parse', 'HEAD')).toBe(s1);
    expect(worktreeHead()).toBe(head);
  });

  // 【補足】core.worktree で外部を作業ツリーに指定されたサブモジュールや、.git が利用者の
  // リポジトリを指すサブモジュールには触れないこと（外部や利用者のブランチへの書き込み防止）。
  it('leaves alone a submodule whose git directory or work tree is not its own', () => {
    const { sub, s1, dir } = checkedOutSub('gsub');
    const gitDir = run(dir, 'rev-parse', '--absolute-git-dir');
    // A work tree configured elsewhere would be written there.
    // 別の場所を作業ツリーとして設定されていると、リセット時にそこへ書き込まれてしまう。
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(elsewhere);
    run(dir, 'config', 'core.worktree', elsewhere);
    authorBumps('vendor/sub', commitIn(sub, 's2.txt'));
    // `--discard` is the path that resets whatever the worktree holds.
    // `--discard` を指定したときは、作業ツリーの内容にかかわらずリセットする。
    expect(runSync(7, true)).toMatchObject({ synced: false, moved: true });
    expect(readdirSync(elsewhere)).toEqual([]);
    run(gitDir, 'config', '--unset', 'core.worktree');
    // A `.git` file naming the user's repository would move its branch to
    // a commit it has.
    // ユーザーのリポジトリを指す `.git` ファイルがあると、そのリポジトリのブランチを
    // 手元にあるコミットへ動かしてしまう。
    authorBumps('vendor/sub', featSha);
    const main = run(repo, 'rev-parse', 'main');
    writeFileSync(join(dir, '.git'), `gitdir: ${join(repo, '.git')}\n`);
    expect(runSync(7, true)).toMatchObject({ synced: false });
    expect(run(repo, 'rev-parse', 'main')).toBe(main);
    expect(run(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    expect(s1).not.toBe(featSha);
  });

  // 【補足】シンボリックリンクで作業ツリー外に実体があるサブモジュールは動かさないこと。
  it('leaves alone a submodule that resolves outside the worktree', () => {
    // Git 2.45.1 and later refuse to list it at all; older ones list it,
    // and the helper skips it.
    // Git 2.45.1 以降は一覧への表示自体を拒否する。
    // 古いバージョンでは表示されるので、ヘルパー側で読み飛ばす。
    const { sub, s1, dir } = checkedOutSub('osub');
    const gitDir = run(dir, 'rev-parse', '--absolute-git-dir');
    const outside = join(base, 'outside-sub');
    renameSync(dir, outside);
    symlinkSync(outside, dir);
    writeFileSync(join(outside, '.git'), `gitdir: ${gitDir}\n`);
    // A round's merge moved the gitlink (a reset or checkout of the
    // worktree would replace the symlink itself).
    // ラウンドのマージで gitlink が動いた状態を作る（作業ツリーをリセットやチェックアウトで
    // 動かすと、シンボリックリンク自体が置き換わってしまうため、コミットで直接動かす）。
    const s2 = commitIn(sub, 's2.txt');
    run(
      paths.worktreePath,
      'update-index',
      '--cacheinfo',
      `160000,${s2},vendor/sub`,
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'merged bump');
    expect(runSync(7)).toMatchObject({ synced: false, moved: false });
    expect(run(outside, 'rev-parse', 'HEAD')).toBe(s1);
  });

  // 【補足】Git ディレクトリを内部に埋め込んだ（.git がディレクトリの）サブモジュールも更新に追従すること。
  it('moves a submodule whose git directory is embedded in it', () => {
    const sub = repoOf('esub');
    const dir = join(paths.worktreePath, 'vendor', 'emb');
    run(base, 'clone', '-q', sub, dir);
    run(
      paths.worktreePath,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'vendor/emb',
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'add emb');
    run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:feat');
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      lastKnownHeadSha: worktreeHead(),
    });
    allowFile(dir);
    expect(statSync(join(dir, '.git')).isDirectory()).toBe(true);
    const s2 = commitIn(sub, 's2.txt');
    authorBumps('vendor/emb', s2);
    expect(runSync(7)).toMatchObject({ synced: true, moved: true });
    expect(run(dir, 'rev-parse', 'HEAD')).toBe(s2);
  });

  // 【補足】作業ツリーが既に PR の先端を含む場合、サブモジュール内の変更や独自コミットは保持し
  // synced: false で知らせること。--discard なら PR が記録するコミットに戻す。
  it('keeps the work a submodule holds when the worktree already contains the PR head', () => {
    const { dir, s1 } = checkedOutSub('ksub');
    writeFileSync(join(dir, 'ksub.txt'), 'changed');
    expect(runSync(7)).toMatchObject({ synced: false, moved: false });
    expect(readFileSync(join(dir, 'ksub.txt'), 'utf8')).toBe('changed');
    run(dir, 'checkout', '-q', '--', 'ksub.txt');
    const own = commitIn(dir, 'own.txt');
    expect(runSync(7)).toMatchObject({ synced: false, moved: false });
    expect(run(dir, 'rev-parse', 'HEAD')).toBe(own);
    // Discarding takes it back to what the PR records.
    // 作業を破棄すると、サブモジュールは PR に記録された状態に戻る。
    expect(runSync(7, true)).toMatchObject({ synced: true });
    expect(run(dir, 'rev-parse', 'HEAD')).toBe(s1);
  });

  // 【補足】git status すら失敗する壊れた作業ツリーでも、--discard が例外で落ちないこと。
  it('with --discard does not throw on a worktree git cannot read', () => {
    // A submodule whose gitfile points nowhere: git status fails.
    // サブモジュールの gitfile の参照先が存在しないため、git status が失敗する。
    run(
      paths.worktreePath,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${featSha},vendor/broken`,
    );
    run(paths.worktreePath, 'commit', '-q', '-m', 'gitlink');
    mkdirSync(join(paths.worktreePath, 'vendor', 'broken'), {
      recursive: true,
    });
    writeFileSync(
      join(paths.worktreePath, 'vendor', 'broken', '.git'),
      'gitdir: /nowhere\n',
    );
    expect(() => runSync(7, true)).not.toThrow();
  });

  // 【補足】追従するブランチは GitHub（mocks.live）が示す headRefName だけで、状態ファイルを
  // 書き換えて refspec や別ブランチを指定されても従わない（利用者の release ブランチを守る）。
  it('follows only the branch GitHub names, not one an edited state file names', () => {
    run(repo, 'branch', 'release', 'main');
    const release = run(repo, 'rev-parse', 'release');
    // A refspec in the branch name would write the user's `release`.
    // ブランチ名に refspec（`src:dst` 形式）が入っていると、ユーザーの `release` ブランチに書き込んでしまう。
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      headRefName: 'feat:refs/heads/release',
    } as AutofixPrState);
    expect(() => runSync(7)).toThrow(/invalid headRefName/);
    writeState(paths.statePath, {
      ...JSON.parse(readFileSync(paths.statePath, 'utf8')),
      headRefName: 'other',
    });
    expect(() => runSync(7)).toThrow(/head branch is feat, not the other/);
    expect(run(repo, 'rev-parse', 'release')).toBe(release);
  });

  // 【補足】修正が競合で途中停止したリベース（detached HEAD）を、通常の sync は拒否し、
  // --discard なら中止して監視ブランチに戻すこと。
  it('with --discard quits a rebase a fix left stopped on a conflict', () => {
    // `git pull` under the user's pull.rebase=true stops on a conflict.
    // ユーザーが pull.rebase=true を設定していると、`git pull` は競合箇所で停止する。
    run(repo, 'switch', '-q', '-c', 'upstream', featSha);
    writeFileSync(join(repo, 'clash.txt'), 'theirs');
    run(repo, 'add', 'clash.txt');
    run(repo, 'commit', '-q', '-m', 'theirs');
    run(repo, 'switch', '-q', 'main');
    writeFileSync(join(paths.worktreePath, 'clash.txt'), 'ours');
    run(paths.worktreePath, 'add', 'clash.txt');
    run(paths.worktreePath, 'commit', '-q', '-m', 'ours');
    expect(() => run(paths.worktreePath, 'rebase', '-q', 'upstream')).toThrow();
    expect(() => runSync(7)).toThrow(/detached HEAD/);
    expect(runSync(7, true)).toMatchObject({ synced: true, headSha: featSha });
    expect(run(paths.worktreePath, 'symbolic-ref', 'HEAD')).toBe(
      `refs/heads/${paths.branch}`,
    );
    expect(run(paths.worktreePath, 'status', '--porcelain')).toBe('');
  });

  // 【補足】別ブランチ上で競合停止したマージも、--discard で中止して監視ブランチに戻すこと。
  it('with --discard quits a merge a fix left stopped on another branch', () => {
    run(repo, 'switch', '-q', '-c', 'upstream2', featSha);
    writeFileSync(join(repo, 'clash.txt'), 'theirs');
    run(repo, 'add', 'clash.txt');
    run(repo, 'commit', '-q', '-m', 'theirs');
    run(repo, 'switch', '-q', 'main');
    run(paths.worktreePath, 'switch', '-q', '-c', 'fix/merge');
    writeFileSync(join(paths.worktreePath, 'clash.txt'), 'ours');
    run(paths.worktreePath, 'add', 'clash.txt');
    run(paths.worktreePath, 'commit', '-q', '-m', 'ours');
    expect(() =>
      run(paths.worktreePath, 'merge', '-q', '--no-edit', 'upstream2'),
    ).toThrow();
    expect(runSync(7, true)).toMatchObject({ synced: true, headSha: featSha });
    expect(run(paths.worktreePath, 'symbolic-ref', 'HEAD')).toBe(
      `refs/heads/${paths.branch}`,
    );
  });

  // 【補足】フェッチは利用者の GIT_SSH_COMMAND を使って行うこと（networkGitEnv が環境を引き継ぐ）。
  // 偽の ssh スクリプトは最後の引数（リモート側で実行するコマンド）をローカルの sh で実行するだけ。
  it("fetches with the user's own ssh command", () => {
    const ssh = join(base, 'fake-ssh');
    writeFileSync(
      ssh,
      '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n',
      { mode: 0o755 },
    );
    run(repo, 'remote', 'set-url', 'origin', `ssh://example.invalid${remote}`);
    const saved = process.env['GIT_SSH_COMMAND'];
    process.env['GIT_SSH_COMMAND'] = ssh;
    try {
      const theirs = pushFromElsewhere('theirs.txt');
      expect(runSync(7)).toMatchObject({ synced: true, headSha: theirs });
    } finally {
      if (saved === undefined) delete process.env['GIT_SSH_COMMAND'];
      else process.env['GIT_SSH_COMMAND'] = saved;
    }
  });

  // 【補足】作業ツリーで別ブランチがチェックアウトされていれば拒否し、そのブランチを動かさないこと。
  it('refuses a worktree with another branch checked out', () => {
    run(repo, 'branch', 'mine', featSha);
    run(paths.worktreePath, 'switch', '-q', 'mine');
    forcePushFromElsewhere('rewritten.txt');
    expect(() => runSync(7)).toThrow(/branch mine checked out/);
    expect(run(repo, 'rev-parse', 'mine')).toBe(featSha);
  });

  // 【補足】監視ブランチが別の作業ツリーでチェックアウト中で戻せない場合、--discard は例外ではなく
  // synced: false と解決方法（worktree remove など）を reason で返すこと。
  it('with --discard answers synced: false for a worktree git cannot switch back', () => {
    run(paths.worktreePath, 'switch', '-q', '-c', 'fix/ci');
    // The watch's branch checked out in another worktree: git refuses to
    // check it out twice. The worktree cannot be cleaned (the round stops),
    // and a refusal of `discard` would only ask for the same again.
    // 監視用ブランチは別の作業ツリーでチェックアウトされている。
    // Git は二重のチェックアウトを拒否するため、作業ツリーをクリーンにできず、ラウンドは停止する。
    // ここで `discard` を拒否しても同じ操作をもう一度求めるだけになる。
    run(repo, 'worktree', 'add', '-q', join(base, 'other-wt'), paths.branch);
    expect(runSync(7, true)).toEqual({
      synced: false,
      headSha: featSha,
      moved: false,
      reason: expect.stringMatching(
        /could not switch it back: qwen-autofix\/pr-7 is checked out in .*other-wt\. .*worktree remove .*other-wt/,
      ),
    });
    // The cleanup it names last could not delete the branch either: the
    // reason does not send the user there first.
    // 最後に案内する cleanup でもブランチは削除できない。
    // 拒否理由では最初の対応として cleanup を勧めない。
    expect(runSync(7, true).reason).not.toMatch(/cleanup 7 --force/);
  });

  // What holds the branch decides what frees it: `git worktree remove`
  // refuses a locked worktree and one whose `.git` is gone, and `git
  // worktree prune` drops a stale record but not a locked one. The git
  // commands the reason gives, run by a shell as printed from outside the
  // clone, let the next round through, wherever the holder is: its path
  // quoted, spaces, quotes and a newline in it are one argument. POSIX shell
  // syntax, run by `sh`.
  // ブランチを解放する方法は、どの作業ツリーが保持しているかによる。
  // `git worktree remove` はロックされた作業ツリーや `.git` が消えた作業ツリーを拒否する。
  // `git worktree prune` は古い登録を削除するが、ロックされた登録は残す。
  // 理由に示した Git コマンドをクローンの外から表示どおりに実行すれば、保持者の場所にかかわらず次のラウンドに進める。
  // パスは引用するので、空白、引用符、改行を含んでも一つの引数になる。
  // POSIX シェルの構文を `sh` で実行する。
  const holders: Array<[string, (holder: string) => void, RegExp, RegExp]> = [
    ['a checkout', () => {}, /\. Switch that checkout/, /worktree prune/],
    [
      'a directory deleted by hand',
      (holder) => rmSync(holder, { recursive: true, force: true }),
      /nothing is checked out there any more\. Drop its record with `git -C '.*' worktree prune`/,
      /worktree remove|Switch that checkout/,
    ],
    [
      'a checkout whose .git is deleted',
      (holder) => rmSync(join(holder, '.git')),
      /nothing is checked out there any more\. Drop its record with `git -C '.*' worktree prune`/,
      /worktree remove|Switch that checkout/,
    ],
    [
      'a locked checkout',
      (holder) => run(repo, 'worktree', 'lock', holder),
      /, which is locked\. Unlock it \(`git -C '.*' worktree unlock '[^`]*'`\), then switch that checkout/,
      /worktree prune/,
    ],
    [
      'a locked directory deleted by hand',
      (holder) => {
        run(repo, 'worktree', 'lock', holder);
        rmSync(holder, { recursive: true, force: true });
      },
      /, a locked worktree git still records .*\. Unlock it \(`git -C '.*' worktree unlock '[^`]*'`\), then drop its record with `git -C '.*' worktree prune`/,
      /worktree remove|Switch that checkout/,
    ],
  ];
  // 【補足】it.each で holders の 5 パターン × パス名 3 種（通常・空白と引用符入り・改行入り）を検証する。
  // reason に示された `git -C ...` コマンドを実際に sh で実行すると、次の --discard が成功すること
  // （案内どおりに操作すれば本当に解放できる＝シェルの引用が正しい）を確認する。
  it
    .skipIf(process.platform === 'win32')
    .each(
      holders.flatMap(([name, ...rest]) => [
        [name, 'other-wt', ...rest] as const,
        [
          `${name} at a path with spaces and quotes`,
          `other wt "q" it's`,
          ...rest,
        ] as const,
        [`${name} at a path with a newline`, 'other\nwt', ...rest] as const,
      ]),
    )(
    'with --discard says how to free a branch held by %s',
    (_name, dirName, damage, says, saysNot) => {
      run(paths.worktreePath, 'switch', '-q', '-c', 'fix/ci');
      const holder = join(base, dirName);
      run(repo, 'worktree', 'add', '-q', holder, paths.branch);
      damage(holder);
      const { synced, reason } = runSync(7, true);
      expect(synced).toBe(false);
      expect(reason).toMatch(says);
      expect(reason).not.toMatch(saysNot);
      const commands = [...String(reason).matchAll(/`(git -C [^`]+)`/g)];
      expect(commands.length).toBeGreaterThan(0);
      for (const [, command] of commands) {
        execFileSync('sh', ['-c', command], {
          cwd: tmpdir(),
          env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig },
          stdio: 'pipe',
        });
      }
      expect(runSync(7, true)).toMatchObject({
        synced: true,
        headSha: featSha,
      });
    },
  );

  // 【補足】ブランチを保持しているのがクローンのメイン作業ツリーなら、削除系ではなく
  // 「そのチェックアウトを別ブランチに切り替える」案内だけを出すこと。
  it('with --discard asks only for a switch of the clone checkout that holds the branch', () => {
    run(paths.worktreePath, 'switch', '-q', '-c', 'fix/ci');
    // git removes no main worktree: switching it is all there is.
    // Git はメインの作業ツリーを削除できないため、そこでブランチを切り替えるしかない。
    run(repo, 'switch', '-q', paths.branch);
    const { synced, reason } = runSync(7, true);
    expect(synced).toBe(false);
    expect(reason).toMatch(
      /is checked out in .*\. Switch that checkout to another branch; until then/,
    );
    expect(reason).not.toMatch(/worktree (?:remove|prune|unlock)/);
    run(repo, 'switch', '-q', 'main');
    expect(runSync(7, true)).toMatchObject({ synced: true, headSha: featSha });
  });

  // 【補足】他の作業ツリーが原因でないのに切り替えに失敗した（index.lock が残っている）場合は、
  // cleanup --force して prepare し直すよう案内すること。
  it('with --discard sends to cleanup a switch git refuses for no other checkout', () => {
    run(paths.worktreePath, 'switch', '-q', '-c', 'fix/ci');
    // A lock git left behind stops the switch; no worktree holds the branch.
    // Git が残したロックがあるので切り替えられない。
    // ブランチを保持している作業ツリーはない。
    writeFileSync(
      run(
        paths.worktreePath,
        'rev-parse',
        '--path-format=absolute',
        '--git-path',
        'index.lock',
      ),
      '',
    );
    expect(runSync(7, true)).toEqual({
      synced: false,
      headSha: featSha,
      moved: false,
      reason: expect.stringMatching(
        /could not switch it back; remove the watch with `qwen autofix-pr cleanup 7 --force` and prepare it again\.$/,
      ),
    });
  });

  // 【補足】修正が別ブランチ（fix/ci）に切り替えていても、--discard で監視ブランチに戻すこと。
  it('with --discard takes the worktree back to the watch branch from one a fix switched to', () => {
    run(paths.worktreePath, 'switch', '-q', '-c', 'fix/ci');
    const theirs = commitIn(paths.worktreePath, 'on-fix-branch.txt');
    writeFileSync(join(paths.worktreePath, 'stray.txt'), 'x');
    expect(runSync(7, true)).toMatchObject({ synced: true, headSha: featSha });
    expect(run(paths.worktreePath, 'symbolic-ref', 'HEAD')).toBe(
      `refs/heads/${paths.branch}`,
    );
    // The other branch keeps its commit; the watch's branch is untouched.
    // もう一方のブランチにはそのコミットが残り、監視用ブランチの内容は変わらない。
    expect(run(repo, 'rev-parse', 'fix/ci')).toBe(theirs);
    expect(worktreeHead()).toBe(featSha);
  });

  // 【補足】未コミットの変更がある作業ツリーは、早送りも履歴書き換えへの追従もせず拒否すること。
  it('refuses to move or reset a worktree with uncommitted changes', () => {
    pushFromElsewhere('theirs.txt');
    writeFileSync(join(paths.worktreePath, 'stray.txt'), 'x');
    expect(() => runSync(7)).toThrow(
      refused('worktree_dirty', /uncommitted changes/),
    );
    forcePushFromElsewhere('rewritten.txt');
    expect(() => runSync(7)).toThrow(/uncommitted changes/);
    expect(worktreeHead()).toBe(featSha);
    expect(known()).toBe(featSha);
  });

  // 【補足】in-place モード（`prepare --in-place`、利用者自身のチェックアウト repo で直接修正する）の検証。
  // 利用者の作業を守るため、--discard を拒否し、リセットもせず、早送りできない状況では
  // synced: false と理由を返すだけにする。
  describe('in place', () => {
    let other: string;
    /** Someone else pushes to the PR branch, from a checkout of their own. */
    // 別の人が自分のチェックアウトから PR のブランチにプッシュする。
    const pushFromOther = (file: string) => {
      const sha = commitIn(other, file);
      run(other, 'push', '-q', 'origin', 'feat');
      run(remote, 'update-ref', 'refs/pull/7/head', sha);
      return sha;
    };

    // 【補足】beforeEach で専用作業ツリーを削除し、状態を inPlace: true・作業場所 repo・ブランチ feat に
    // 書き換える。other は「別の人」のクローンで、そこから PR ブランチにプッシュする。
    beforeEach(() => {
      // Turn the fixture's watch into an in-place one on repo itself.
      // テスト用の監視を、repo 自体の既存のチェックアウトで動く監視に切り替える。
      run(repo, 'worktree', 'remove', '--force', paths.worktreePath);
      run(repo, 'branch', '-D', paths.branch);
      run(repo, 'switch', '-q', 'feat');
      writeState(paths.statePath, {
        ...readState(paths.statePath)!,
        inPlace: true,
        worktreePath: repo,
        branch: 'feat',
      });
      other = join(base, 'other');
      run(base, 'clone', '-q', remote, other);
      run(other, 'config', 'user.email', 't@example.com');
      run(other, 'config', 'user.name', 't');
      run(other, 'checkout', '-q', 'feat');
    });

    // 【補足】in-place では --discard を拒否し、利用者のファイルも HEAD も変えないこと。
    it('refuses --discard and keeps what the checkout holds', () => {
      writeFileSync(join(repo, 'dirty.txt'), 'mine');
      expect(() => runSync(7, true)).toThrow(/never discards/);
      expect(existsSync(join(repo, 'dirty.txt'))).toBe(true);
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(featSha);
      expect(known()).toBe(featSha);
    });

    // 【補足】未コミットの変更があれば synced: false で「commit または stash して」と案内し、
    // --discard は勧めないこと。
    it('answers synced:false for a dirty checkout, without --discard advice', () => {
      const theirs = pushFromOther('theirs.txt');
      writeFileSync(join(repo, 'dirty.txt'), 'mine');
      const outcome = runSync(7);
      expect(outcome).toMatchObject({
        synced: false,
        headSha: theirs,
        moved: true,
      });
      expect(outcome.reason).toMatch(/commit or stash/);
      expect(outcome.reason).not.toMatch(/--discard/);
      // The branch did not move, and the dirty file survived.
      // ブランチの先端は移動せず、未コミットの変更があるファイルも残った。
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(featSha);
      expect(existsSync(join(repo, 'dirty.txt'))).toBe(true);
    });

    // 【補足】作者が履歴を書き換えても、利用者のブランチはリセットせず synced: false で知らせること。
    it('never resets the branch when the author rewrote history', () => {
      run(other, 'checkout', '-q', '--orphan', 'rewrite');
      run(other, 'commit', '-q', '--allow-empty', '-m', 'rewrite');
      const sha = run(other, 'rev-parse', 'HEAD');
      run(other, 'push', '-q', '--force', 'origin', 'rewrite:feat');
      run(remote, 'update-ref', 'refs/pull/7/head', sha);
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, headSha: sha });
      expect(outcome.reason).toMatch(/rewrote the PR's history/);
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(featSha);
      expect(run(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/feat');
    });

    // 【補足】クリーンなチェックアウトなら新しい先端に早送りすること。
    it('fast-forwards a clean checkout to the new head', () => {
      const theirs = pushFromOther('theirs.txt');
      expect(runSync(7)).toMatchObject({
        synced: true,
        headSha: theirs,
        moved: true,
      });
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(theirs);
      expect(known()).toBe(theirs);
    });

    // 【補足】未プッシュのコミットがあれば何も動かさず action: 'merge' を返すこと。
    it('asks for a merge when the checkout holds unpushed commits', () => {
      commitIn(repo, 'mine.txt');
      pushFromOther('theirs.txt');
      expect(runSync(7)).toMatchObject({ synced: false, action: 'merge' });
      // Nothing moved: the merge is the round's to make, attended.
      // どちらの先端も移動していない。
      // マージは人が立ち会うラウンドで行う。
      expect(run(repo, 'rev-parse', 'HEAD')).not.toBe(known());
    });

    // 【補足】利用者が別ブランチに切り替えていれば拒否し、ブランチを戻さないこと。
    it('refuses when the user switched the checkout to another branch', () => {
      run(repo, 'switch', '-q', 'main');
      expect(() => runSync(7)).toThrow(/branch main checked out/);
      expect(run(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    });

    /** A submodule the PR records, checked out in the user's checkout. */
    // PR に記録されたサブモジュールを、ユーザーのチェックアウトで展開してある。
    const withSubmodule = () => {
      const sub = join(base, 'sub-ip');
      run(base, 'init', '-q', '-b', 'main', sub);
      run(sub, 'config', 'user.email', 't@example.com');
      run(sub, 'config', 'user.name', 't');
      const s1 = commitIn(sub, 's1.txt');
      run(
        repo,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        sub,
        'vendor/sub',
      );
      run(repo, 'commit', '-q', '-m', 'add sub');
      run(repo, 'push', '-q', 'origin', 'HEAD:feat');
      run(
        join(repo, 'vendor', 'sub'),
        'config',
        'protocol.file.allow',
        'always',
      );
      const withSub = run(repo, 'rev-parse', 'HEAD');
      run(remote, 'update-ref', 'refs/pull/7/head', withSub);
      writeState(paths.statePath, {
        ...readState(paths.statePath)!,
        lastKnownHeadSha: withSub,
      });
      // The author bumps the submodule to s2 in a clone of their own.
      // 作者が自分のクローンでサブモジュールを s2 に更新する。
      const s2 = commitIn(sub, 's2.txt');
      const author = join(base, 'author-ip');
      run(base, 'clone', '-q', '-b', 'feat', remote, author);
      run(author, 'config', 'user.email', 'a@example.com');
      run(author, 'config', 'user.name', 'a');
      run(author, 'update-index', '--cacheinfo', `160000,${s2},vendor/sub`);
      run(author, 'commit', '-q', '-m', 'bump sub');
      run(author, 'push', '-q', 'origin', 'feat');
      const bump = run(author, 'rev-parse', 'HEAD');
      run(remote, 'update-ref', 'refs/pull/7/head', bump);
      return { s1, s2, bump, inSub: join(repo, 'vendor', 'sub') };
    };

    // 【補足】クリーンな早送りではサブモジュールも新しいコミットに合わせること。
    it('moves a checked-out submodule along on a clean fast-forward', () => {
      const { s2, bump, inSub } = withSubmodule();
      expect(runSync(7)).toMatchObject({ synced: true, moved: true });
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(bump);
      expect(run(inSub, 'rev-parse', 'HEAD')).toBe(s2);
    });

    // 【補足】サブモジュール内に利用者の変更があれば、本体もサブモジュールも動かさないこと。
    it('leaves a submodule holding work alone, and moves nothing', () => {
      const { s1, inSub } = withSubmodule();
      const before = run(repo, 'rev-parse', 'HEAD');
      writeFileSync(join(inSub, 'mine.txt'), 'mine');
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/commit or stash/);
      expect(outcome.reason).not.toMatch(/--discard/);
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(before);
      expect(run(inSub, 'rev-parse', 'HEAD')).toBe(s1);
      expect(existsSync(join(inSub, 'mine.txt'))).toBe(true);
    });

    // 【補足】サブモジュールのコミットを取得できない場合は、その旨（could not be fetched）を理由に含めること。
    it('names an unfetchable submodule commit in the in-place reason', () => {
      const { inSub } = withSubmodule();
      // The recorded commit exists only in the author's clone: the
      // submodule's own remote can never serve it, and nothing is dirty.
      // 記録されたコミットは作者のクローンにしかない。
      // サブモジュールのリモートからは取得できないが、未コミットの変更はない。
      run(inSub, 'remote', 'set-url', 'origin', join(base, 'no-such-remote'));
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/could not be fetched/);
      expect(outcome.reason).not.toMatch(/--discard/);
    });

    // 【補足】利用者の無視対象ファイル（.git/info/exclude で除外した secret.env）を PR の先端が
    // 追跡し始めた場合、早送りで上書きされるのを防ぐため拒否し、ファイル名を理由に含めること。
    it('refuses to overwrite an ignored user file the PR head starts tracking', () => {
      writeFileSync(join(repo, 'secret.env'), 'LOCAL_WORK=do-not-delete');
      writeFileSync(join(repo, '.git', 'info', 'exclude'), 'secret.env\n');
      // The PR head starts tracking secret.env.
      // PR の先端で新たに secret.env を追跡する。
      const author = join(base, 'author-ign');
      run(base, 'clone', '-q', remote, author);
      run(author, 'config', 'user.email', 'a@example.com');
      run(author, 'config', 'user.name', 'a');
      run(author, 'checkout', '-q', 'feat');
      writeFileSync(join(author, 'secret.env'), 'REMOTE_REPLACEMENT=1');
      run(author, 'add', 'secret.env');
      run(author, 'commit', '-q', '-m', 'track secret');
      run(author, 'push', '-q', 'origin', 'feat');
      const sha = run(author, 'rev-parse', 'HEAD');
      run(remote, 'update-ref', 'refs/pull/7/head', sha);
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/secret\.env/);
      expect(outcome.reason).toMatch(/ignored/);
      // The user's bytes and the branch tip both survive.
      // ユーザーのファイル内容とブランチの先端が両方とも保たれる。
      expect(readFileSync(join(repo, 'secret.env'), 'utf8')).toBe(
        'LOCAL_WORK=do-not-delete',
      );
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(featSha);
      expect(known()).toBe(featSha);
    });

    // 【補足】同じ保護をサブモジュール内の無視対象ファイルにも適用すること（理由は「vendor/sub: secret.env」形式）。
    it('refuses to overwrite an ignored file inside a submodule the PR head bumps', () => {
      const { s1, inSub } = withSubmodule();
      // The user's ignored file inside the checked-out submodule. A
      // submodule's .git is a gitfile: its exclude lives in the git
      // directory it names.
      // チェックアウト済みのサブモジュール内にある、ユーザーの無視対象ファイル。
      // サブモジュールの .git は gitfile なので、exclude は参照先の Git ディレクトリにある。
      writeFileSync(
        join(inSub, 'secret.env'),
        'SUBMODULE_LOCAL_WORK=do-not-delete',
      );
      const subGitDir = run(inSub, 'rev-parse', '--absolute-git-dir');
      mkdirSync(join(subGitDir, 'info'), { recursive: true });
      writeFileSync(join(subGitDir, 'info', 'exclude'), 'secret.env\n');
      // A further submodule commit that starts tracking secret.env, bumped
      // by the PR head.
      // 次のサブモジュールのコミットで secret.env を新たに追跡し、PR の先端がそのコミットを指す。
      const sub = join(base, 'sub-ip');
      writeFileSync(join(sub, 'secret.env'), 'REMOTE_BYTES=1');
      run(sub, 'add', 'secret.env');
      run(sub, 'commit', '-q', '-m', 'track secret in sub');
      const s3 = run(sub, 'rev-parse', 'HEAD');
      const author = join(base, 'author-ip');
      run(author, 'update-index', '--cacheinfo', `160000,${s3},vendor/sub`);
      run(author, 'commit', '-q', '-m', 'bump sub to secret-tracking');
      run(author, 'push', '-q', 'origin', 'HEAD:feat');
      run(
        remote,
        'update-ref',
        'refs/pull/7/head',
        run(author, 'rev-parse', 'HEAD'),
      );
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/vendor\/sub: secret\.env/);
      // The user's bytes and the submodule tip both survive.
      // ユーザーのファイル内容とサブモジュールの先端が両方とも保たれる。
      expect(readFileSync(join(inSub, 'secret.env'), 'utf8')).toBe(
        'SUBMODULE_LOCAL_WORK=do-not-delete',
      );
      expect(run(inSub, 'rev-parse', 'HEAD')).toBe(s1);
    });

    /** Bumps the PR head's gitlink to a submodule commit tracking `files`. */
    // PR の先端の gitlink を、`files` を追跡しているサブモジュールのコミットに更新する。
    const bumpSubmoduleTo = (files: Record<string, string>) => {
      const sub = join(base, 'sub-ip');
      for (const [name, content] of Object.entries(files)) {
        const p = join(sub, name);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content);
        run(sub, 'add', name);
      }
      run(sub, 'commit', '-q', '-m', 'bump sub files');
      const s3 = run(sub, 'rev-parse', 'HEAD');
      const author = join(base, 'author-ip');
      run(author, 'update-index', '--cacheinfo', `160000,${s3},vendor/sub`);
      run(author, 'commit', '-q', '-m', 'bump gitlink');
      run(author, 'push', '-q', 'origin', 'HEAD:feat');
      run(
        remote,
        'update-ref',
        'refs/pull/7/head',
        run(author, 'rev-parse', 'HEAD'),
      );
    };

    /** Ignores `pattern` inside the checked-out submodule. */
    // チェックアウト済みサブモジュール内で `pattern` を無視する。
    const ignoreInSubmodule = (inSub: string, pattern: string) => {
      const subGitDir = run(inSub, 'rev-parse', '--absolute-git-dir');
      mkdirSync(join(subGitDir, 'info'), { recursive: true });
      writeFileSync(join(subGitDir, 'info', 'exclude'), `${pattern}\n`);
    };

    // 【補足】無視対象のディレクトリがある場所に、更新先がファイルを置く場合も拒否すること。
    it('refuses when the target tracks a blob where an ignored directory sits', () => {
      const { s1, inSub } = withSubmodule();
      mkdirSync(join(inSub, 'local-dir'), { recursive: true });
      writeFileSync(
        join(inSub, 'local-dir', 'secret.env'),
        'DIR_LOCAL_WORK=do-not-delete',
      );
      ignoreInSubmodule(inSub, 'local-dir/');
      bumpSubmoduleTo({ 'local-dir': 'REMOTE_BLOB=1' });
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/vendor\/sub: local-dir/);
      expect(readFileSync(join(inSub, 'local-dir', 'secret.env'), 'utf8')).toBe(
        'DIR_LOCAL_WORK=do-not-delete',
      );
      expect(run(inSub, 'rev-parse', 'HEAD')).toBe(s1);
    });

    // 【補足】無視対象のファイルがある場所に、更新先がディレクトリを置く場合も拒否すること。
    it('refuses when the target tracks a directory where an ignored file sits', () => {
      const { s1, inSub } = withSubmodule();
      writeFileSync(join(inSub, 'local-file'), 'FILE_LOCAL_WORK=do-not-delete');
      ignoreInSubmodule(inSub, 'local-file');
      bumpSubmoduleTo({ 'local-file/remote.txt': 'REMOTE=1' });
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/vendor\/sub: local-file\/remote\.txt/);
      expect(readFileSync(join(inSub, 'local-file'), 'utf8')).toBe(
        'FILE_LOCAL_WORK=do-not-delete',
      );
      expect(run(inSub, 'rev-parse', 'HEAD')).toBe(s1);
    });

    // 【補足】無視対象ファイルの一覧取得に失敗したら（mocks.failListings）、安全側に倒して拒否すること。
    it('refuses the reset when the ignored-file listing cannot be read', () => {
      const { s1, inSub } = withSubmodule();
      writeFileSync(
        join(inSub, 'secret.env'),
        'SUBMODULE_LOCAL_WORK=do-not-delete',
      );
      ignoreInSubmodule(inSub, 'secret.env');
      bumpSubmoduleTo({ 'secret.env': 'REMOTE_BYTES=1' });
      // A failed enumeration (e.g. a listing past the command buffer) must
      // refuse the reset, not read as "no ignored files".
      // 一覧を取得できなければリセットを拒否する必要がある。
      // コマンドのバッファ上限を超えた場合などに、失敗を「無視対象ファイルなし」と解釈してはいけない。
      mocks.failListings = true;
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/unreadable/);
      expect(readFileSync(join(inSub, 'secret.env'), 'utf8')).toBe(
        'SUBMODULE_LOCAL_WORK=do-not-delete',
      );
      expect(run(inSub, 'rev-parse', 'HEAD')).toBe(s1);
    });

    // 【補足】core.ignorecase=true のサブモジュールでは、大小文字だけ異なる名前も衝突とみなして拒否すること。
    it('refuses a differently cased collision when the submodule is case-insensitive', () => {
      const { s1, inSub } = withSubmodule();
      // Git's own view of a case-insensitive filesystem: differently cased
      // names identify the same path, so the guard must fold case too.
      // 大文字と小文字を区別しないファイルシステムでは、Git は大小文字だけが異なる名前を同じパスとして扱う。
      // 判定時にも同じように大小文字の差を吸収する必要がある。
      run(inSub, 'config', 'core.ignorecase', 'true');
      writeFileSync(
        join(inSub, 'CaseSecret.env'),
        'CASE_COLLISION_USER_BYTES=keep',
      );
      ignoreInSubmodule(inSub, 'CaseSecret.env');
      bumpSubmoduleTo({ 'casesecret.env': 'REMOTE_BYTES=1' });
      const outcome = runSync(7);
      expect(outcome).toMatchObject({ synced: false, moved: true });
      expect(outcome.reason).toMatch(/vendor\/sub: casesecret\.env/);
      expect(readFileSync(join(inSub, 'CaseSecret.env'), 'utf8')).toBe(
        'CASE_COLLISION_USER_BYTES=keep',
      );
      expect(run(inSub, 'rev-parse', 'HEAD')).toBe(s1);
    });

    // The coexistence case needs differently cased names to be distinct
    // files. Probe the tmpdir the fixtures live on: on a case-insensitive
    // filesystem git sets core.ignorecase itself, the guard rightly
    // refuses, and only the refusal case above applies.
    // 二つの名前が共存するテストには、大小文字が異なる名前を別のファイルとして扱う環境が必要。
    // テストデータを置く一時ディレクトリで調べる。
    // 大小文字を区別しない環境では Git が core.ignorecase を自動設定し、判定は正しく処理を拒否するため、上の拒否ケースだけが該当する。
    const caseSensitiveTmp = (() => {
      const dir = mkdtempSync(join(tmpdir(), 'autofix-case-probe-'));
      try {
        writeFileSync(join(dir, 'CaseProbe'), 'upper');
        writeFileSync(join(dir, 'caseprobe'), 'lower');
        return readdirSync(dir).length === 2;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    })();

    // 【補足】大小文字を区別するファイルシステムでは、大小文字違いの名前は別ファイルなので
    // 拒否せず更新を進めること（過剰な拒否をしないことの確認）。
    it.skipIf(!caseSensitiveTmp)(
      'does not fold case on a case-sensitive submodule',
      () => {
        const { inSub } = withSubmodule();
        // Default core.ignorecase on a case-sensitive filesystem: the two
        // names are different files, and the alignment must still proceed.
        // 大小文字を区別するファイルシステムで core.ignorecase を既定値にすると、二つの名前は別のファイルを指す。
        // この場合は引き続きサブモジュールを合わせられる必要がある。
        writeFileSync(
          join(inSub, 'CaseSecret.env'),
          'CASE_COLLISION_USER_BYTES=keep',
        );
        ignoreInSubmodule(inSub, 'CaseSecret.env');
        bumpSubmoduleTo({ 'casesecret.env': 'REMOTE_BYTES=1' });
        const outcome = runSync(7);
        expect(outcome).toMatchObject({ synced: true, moved: true });
        expect(readFileSync(join(inSub, 'CaseSecret.env'), 'utf8')).toBe(
          'CASE_COLLISION_USER_BYTES=keep',
        );
        expect(readFileSync(join(inSub, 'casesecret.env'), 'utf8')).toBe(
          'REMOTE_BYTES=1',
        );
      },
    );

    // 【補足】フェッチ直後に別のフェッチが共有の FETCH_HEAD を書き換えても、sync は専用の ref
    // （headRef）から PR の先端を読むため、誤ったコミットへ早送りしないこと。
    it('reads the PR head from the private ref when a concurrent fetch rewrites FETCH_HEAD', () => {
      // A descendant of the PR head on another remote branch: an
      // interleaved fetch of it would fast-forward the user's branch to
      // the wrong commit if sync read the shared FETCH_HEAD.
      // 別のリモートブランチにある、PR の先端の子孫コミット。
      // 並行するフェッチがそれを取得したとき、sync が共有の FETCH_HEAD を読んでいれば、ユーザーのブランチを誤ったコミットに早送りしてしまう。
      run(repo, 'switch', '-q', '-c', 'extra');
      const wrong = commitIn(repo, 'extra.txt');
      run(repo, 'push', '-q', 'origin', 'extra');
      run(repo, 'switch', '-q', 'feat');
      mocks.afterFetch = () => {
        run(repo, 'fetch', '-q', 'origin', 'extra');
      };
      expect(runSync(7)).toMatchObject({
        synced: true,
        headSha: featSha,
        moved: false,
      });
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(featSha);
      expect(known()).toBe(featSha);
      expect(wrong).not.toBe(featSha);
    });

    // 【補足】フェッチ中に利用者がブランチを切り替えたら拒否し、どのブランチも進めないこと。
    it('refuses when the user switches branches during the fetch', () => {
      const theirs = pushFromOther('theirs.txt');
      const mainBefore = run(repo, 'rev-parse', 'main');
      mocks.afterFetch = () => {
        run(repo, 'switch', '-q', 'main');
      };
      expect(() => runSync(7)).toThrow(
        refused('worktree_dirty', /branch main checked out/),
      );
      // Neither branch advanced.
      // どちらのブランチも先に進んでいない。
      expect(run(repo, 'rev-parse', 'feat')).toBe(featSha);
      expect(run(repo, 'rev-parse', 'main')).toBe(mainBefore);
      expect(known()).toBe(featSha);
      expect(theirs).not.toBe(featSha);
    });

    // 【補足】新しい PR の先端が監視用ファイル（.qwen/tmp/autofix-pr-7-gate.json）を追跡している場合、
    // 偽の状態ファイルを持ち込まれないよう早送りを拒否すること。
    it('refuses fast-forwarding an in-place checkout when the new PR head tracks a watch file', () => {
      // Contributor pushes a commit after prepare that force-adds a forged gate cursor.
      // prepare の後で、コントリビューターが偽のゲートカーソルを強制追加したコミットをプッシュする。
      const other = join(base, 'other-forged');
      run(base, 'clone', '-q', '-b', 'feat', remote, other);
      mkdirSync(join(other, '.qwen', 'tmp'), { recursive: true });
      writeFileSync(
        join(other, '.qwen', 'tmp', 'autofix-pr-7-gate.json'),
        '{}',
      );
      run(other, 'add', '-f', '.qwen/tmp/autofix-pr-7-gate.json');
      run(other, 'commit', '-q', '-m', 'forged gate');
      const forgedSha = run(other, 'rev-parse', 'HEAD');
      run(other, 'push', '-q', 'origin', 'feat');
      run(remote, 'update-ref', 'refs/pull/7/head', forgedSha);

      expect(() => runSync(7)).toThrow(/tracked by git/);
      // Checkout was not fast-forwarded and the forged file never landed.
      // チェックアウトは早送りされず、偽のファイルも取り込まれなかった。
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(featSha);
      expect(
        existsSync(join(repo, '.qwen', 'tmp', 'autofix-pr-7-gate.json')),
      ).toBe(false);
    });
  });
});
