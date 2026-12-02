/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen autofix-pr cleanup <pr> [--force] [--take-over]`（./cleanup.ts）の単体テスト。
// cleanup は監視を終了し、専用の作業ツリー・監視用ブランチ・状態ファイルの 3 点をまとめて削除する。
// ただし PR に含まれない作業（未コミット変更・未プッシュコミット）がある、別のチェックアウトがブランチを
// 使っている、修正エージェントが作業中、などの場合は削除せず残す。
// モックではなく実際の git（一時ディレクトリに git init・worktree add）で動かし、
// 本物の git の挙動（サブモジュール、ignore 設定、ref のロック等）に対して安全側に倒れるかを確認する。
// 結果は標準出力の JSON 1 行で報告されるので、stdout モックの最後の呼び出し（lastReport）を検証する。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  lstatSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// 【補足】標準出力をモックし、cleanup が出す JSON 報告を記録する。
const stdout = vi.hoisted(() => vi.fn((_line: string) => {}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: stdout,
  writeStderrLineSafe: () => {},
}));
// What happens while cleanup reads the watch, and while it asks the remote
// for the PR's head: a fix attempt that opens meanwhile.
// cleanup が監視状態を読み、リモートに PR の先端を問い合わせる間に新たな修正の試行が始まる場合を再現する。
const hooks = vi.hoisted(() => ({
  afterRead: null as (() => void) | null,
  remoteHead: null as (() => string) | null,
}));
// 【補足】state.js の readState と worktree.js の remoteRef を本物で包む部分モック。
// hooks.afterRead / hooks.remoteHead に関数を設定すると、状態読み取り直後やリモート問い合わせ時に
// 割り込み処理（例: 修正試行マーカーの作成）を差し込める。競合（レースコンディション）を決定的に再現するため。
vi.mock('./state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state.js')>();
  return {
    ...actual,
    readState: (...args: Parameters<typeof actual.readState>) => {
      const state = actual.readState(...args);
      hooks.afterRead?.();
      return state;
    },
  };
});
vi.mock('./worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worktree.js')>();
  return {
    ...actual,
    remoteRef: (...args: Parameters<typeof actual.remoteRef>) =>
      hooks.remoteHead ? hooks.remoteHead() : actual.remoteRef(...args),
  };
});

import { runCleanup } from './cleanup.js';
import {
  autofixPrPaths,
  historyPath,
  readHistory,
  readState,
  writeAnchor,
  writeState,
  type AutofixPrState,
} from './state.js';

describe('runCleanup (real git)', () => {
  let repo: string;
  let headSha: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let savedServe: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;

  // 【補足】run: 指定ディレクトリで git を同期実行し、出力をトリムして返すヘルパー。
  // lastReport: cleanup が最後に標準出力へ出した JSON を解析して返すヘルパー。
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const lastReport = () =>
    JSON.parse(stdout.mock.calls.at(-1)![0]) as Record<string, unknown>;

  // 【補足】各テスト前の準備: 一時ディレクトリに git リポジトリを作って空コミットを 1 つ置き、
  // PR #7 用の作業ツリーとブランチを worktree add で作成、session-a が監視中という状態ファイルと
  // アンカー（監視ルートの所在記録）を書く。cwd をリポジトリに移し、関連環境変数を退避する。
  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-cleanup-')));
    run(repo, 'init', '-q', '-b', 'main');
    run(repo, 'config', 'user.email', 't@example.com');
    run(repo, 'config', 'user.name', 't');
    run(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
    headSha = run(repo, 'rev-parse', 'HEAD');
    paths = autofixPrPaths(repo, 7);
    mkdirSync(dirname(paths.worktreePath), { recursive: true });
    run(repo, 'worktree', 'add', '-q', '-b', paths.branch, paths.worktreePath);
    const state: AutofixPrState = {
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
      lastKnownHeadSha: headSha,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
    };
    writeState(paths.statePath, state);
    writeAnchor({ host: 'github.com', owner: 'o', repo: 'r' }, 7, repo);
    stdout.mockClear();
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    // `watchRoot` roots a daemon session's watch at its own worktree; a runner
    // under `qwen serve` must not leak that into these clone-rooted tests.
    // watchRoot はデーモンセッションの監視をそのセッションの作業ツリーに置く。
    // qwen serve 下のランナーからその設定が漏れて、クローンを基準とするテストに影響しないようにする。
    savedServe = process.env['QWEN_CODE_SERVE'];
    delete process.env['QWEN_CODE_SERVE'];
    process.chdir(repo);
  });

  afterEach(() => {
    hooks.afterRead = null;
    hooks.remoteHead = null;
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    if (savedServe === undefined) delete process.env['QWEN_CODE_SERVE'];
    else process.env['QWEN_CODE_SERVE'] = savedServe;
    rmSync(repo, { recursive: true, force: true });
  });

  const branchExists = () => run(repo, 'branch', '--list', paths.branch) !== '';

  // 【補足】正常系: 失われる作業がなければ作業ツリー・ブランチ・状態ファイルと PR #7 の CI ログを削除し、
  // 履歴ファイル（history）のパスを報告する。名前が似た PR #70 のファイルは消さないことも確認する。
  it('removes the worktree, branch and state when nothing would be lost', () => {
    const log = join(dirname(paths.statePath), 'autofix-pr-7-ci-1.log');
    const otherPr = join(dirname(paths.statePath), 'autofix-pr-70-state.json');
    writeFileSync(log, 'log');
    writeFileSync(otherPr, '{}');
    runCleanup(7, false);
    expect(existsSync(log)).toBe(false);
    expect(existsSync(otherPr)).toBe(true);
    expect(existsSync(paths.worktreePath)).toBe(false);
    expect(existsSync(paths.statePath)).toBe(false);
    expect(branchExists()).toBe(false);
    expect(lastReport()).toEqual({
      removed: true,
      worktreePath: paths.worktreePath,
      history: historyPath(paths, {
        host: 'github.com',
        owner: 'o',
        repo: 'r',
      }),
    });
  });

  // 【補足】gate カーソル（定期タスクが前回どこまで報告したかの記録）は定期タスクの所有物なので消さず、
  // 残したことを報告に含める。
  it('keeps the gate cursor, which belongs to the scheduled task, and says so', () => {
    writeFileSync(paths.gatePath, '{}');
    runCleanup(7, false);
    expect(existsSync(paths.statePath)).toBe(false);
    expect(existsSync(paths.gatePath)).toBe(true);
    expect(lastReport()).toEqual({
      removed: true,
      worktreePath: paths.worktreePath,
      gateCursor: paths.gatePath,
      history: historyPath(paths, {
        host: 'github.com',
        owner: 'o',
        repo: 'r',
      }),
    });
  });

  // 【補足】強制終了されたヘルパーが残したロックファイルを --force で取り除けることを確認する。
  it('with --force removes a lock a killed helper left behind', () => {
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: 1, ns: 'pid:[1]', at: Date.now(), id: 'x' }),
    );
    runCleanup(7, true);
    expect(existsSync(paths.lockPath)).toBe(false);
  });

  // 【補足】監視が処理・投稿したコメント ID や再実行したチェックを履歴ファイルへ追記（以前の監視の分とマージ）し、
  // 次に同じ PR を監視したときに重複対応しないようにする。owner の大文字小文字も現在の値に正規化される。
  it('keeps what the watch posted and handled, adding to an earlier watch of the PR', () => {
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      handledCommentIds: ['C2'],
      postedCommentIds: ['P2'],
      rerunChecks: ['run:1:2:push:Test@x'],
    });
    writeFileSync(
      historyPath(paths, { host: 'github.com', owner: 'o', repo: 'r' }),
      JSON.stringify({
        version: 1,
        host: 'github.com',
        owner: 'O',
        repo: 'R',
        prNumber: 7,
        handledCommentIds: ['C1'],
        postedCommentIds: ['P1'],
        handledChecks: [],
        rerunChecks: [],
      }),
    );
    runCleanup(7, false);
    expect(
      readHistory(
        historyPath(paths, { host: 'github.com', owner: 'o', repo: 'r' }),
      ),
    ).toMatchObject({
      owner: 'o',
      handledCommentIds: ['C1', 'C2'],
      postedCommentIds: ['P1', 'P2'],
      rerunChecks: ['run:1:2:push:Test@x'],
    });
  });

  // 【補足】サブモジュール内の変更は submodule.<name>.ignore=all 設定だと git status に出ないが、
  // それでも未コミット変更として検出し、作業ツリーを残すことを確認する（設定に関わらず作業を失わないため）。
  it('sees changes inside a submodule whatever its ignore setting says', () => {
    const lib = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-sub-')));
    try {
      run(lib, 'init', '-q', '-b', 'main');
      writeFileSync(join(lib, 'a.txt'), 'a');
      run(lib, 'add', 'a.txt');
      run(
        lib,
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        'commit',
        '-q',
        '-m',
        'lib',
      );
      const wt = paths.worktreePath;
      run(
        wt,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        lib,
        'sub',
      );
      run(wt, 'commit', '-q', '-m', 'add sub');
      writeState(paths.statePath, {
        ...(JSON.parse(
          readFileSync(paths.statePath, 'utf8'),
        ) as AutofixPrState),
        lastKnownHeadSha: run(wt, 'rev-parse', 'HEAD'),
      });
      run(repo, 'config', 'submodule.sub.ignore', 'all');
      writeFileSync(join(wt, 'sub', 'a.txt'), 'edited');
      runCleanup(7, false);
      expect(readFileSync(join(wt, 'sub', 'a.txt'), 'utf8')).toBe('edited');
      expect(lastReport()).toMatchObject({
        removed: false,
        reason: expect.stringMatching(/uncommitted changes/),
      });
    } finally {
      rmSync(lib, { recursive: true, force: true });
    }
  });

  // Another checkout has the watch's branch (a `sync --discard` that could
  // not switch back answers so, and the skill then stops the watch): git
  // refuses to delete the branch, so nothing goes, --force or not, and the
  // watch ends until that checkout lets the branch go.
  // 別のチェックアウトで監視用ブランチを使っている場合、元のブランチへ戻れない sync --discard がそれを報告し、スキルが監視を停止する。
  // git がブランチの削除を拒否するので --force の有無にかかわらず何も削除せず、相手がブランチを解放するまで監視を終了する。
  describe('a branch another checkout has', () => {
    let holder: string;
    beforeEach(() => {
      run(paths.worktreePath, 'switch', '-q', '-c', 'fix/ci');
      holder = join(repo, 'other-wt');
      run(repo, 'worktree', 'add', '-q', holder, paths.branch);
    });
    afterEach(() => rmSync(holder, { recursive: true, force: true }));

    // 【補足】--force の有無どちらでも 3 点を残して監視を終了（ended を記録）し、
    // ブランチを保持しているチェックアウトの場所と、解放するための git コマンドを案内することを確認する。
    it.each([false, true])(
      'keeps all three and ends the watch (force: %s)',
      (force) => {
        runCleanup(7, force);
        expect(existsSync(paths.worktreePath)).toBe(true);
        expect(branchExists()).toBe(true);
        expect(readState(paths.statePath)?.ended).toEqual({
          at: expect.any(String),
          reason: `${paths.branch} is checked out in ${holder}`,
        });
        expect(lastReport()).toEqual({
          removed: false,
          worktreePath: paths.worktreePath,
          heldBy: holder,
          reason: expect.stringMatching(
            /^kept because qwen-autofix\/pr-7 is checked out in .*other-wt\. Switch that checkout to another branch or remove it \(`git -C '.*' worktree remove '.*other-wt'`\); then run `qwen autofix-pr cleanup 7` again$/,
          ),
        });
      },
    );

    // 【補足】案内文中の git コマンドを実際にシェルで実行してブランチを解放した後、再度 cleanup すれば
    // 3 点とも削除できる（案内が正しく機能する）ことを確認する。Windows では sh が無いのでスキップ。
    it.skipIf(process.platform === 'win32')(
      'removes all three once the command it gave has freed the branch',
      () => {
        runCleanup(7, false);
        const [, command] =
          /`(git -C [^`]+)`/.exec(String(lastReport()['reason'])) ?? [];
        execFileSync('sh', ['-c', command!], { cwd: tmpdir(), stdio: 'pipe' });
        runCleanup(7, false);
        expect(lastReport()).toMatchObject({ removed: true });
        expect(existsSync(paths.worktreePath)).toBe(false);
        expect(existsSync(paths.statePath)).toBe(false);
        expect(branchExists()).toBe(false);
      },
    );

    it('keeps the branch and the state when the worktree was deleted by hand', () => {
      rmSync(paths.worktreePath, { recursive: true, force: true });
      runCleanup(7, false);
      expect(existsSync(paths.statePath)).toBe(true);
      expect(branchExists()).toBe(true);
      expect(lastReport()).toMatchObject({ removed: false, heldBy: holder });
    });
  });

  // 【補足】手で削除された自分の作業ツリーだけがブランチを保持している（git の記録上）場合は、
  // 他のチェックアウトに保持されているわけではないので削除できることを確認する。
  it("removes a watch whose own worktree, deleted by hand, is git's only holder of the branch", () => {
    rmSync(paths.worktreePath, { recursive: true, force: true });
    runCleanup(7, true);
    expect(lastReport()).toMatchObject({ removed: true });
    expect(existsSync(paths.statePath)).toBe(false);
    expect(branchExists()).toBe(false);
  });

  // 【補足】未コミットの変更（未追跡ファイル wip.txt）がある作業ツリーは削除せず、理由を報告する。
  it('keeps everything when the worktree has uncommitted changes', () => {
    writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
    runCleanup(7, false);
    expect(existsSync(paths.worktreePath)).toBe(true);
    expect(existsSync(paths.statePath)).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      reason: expect.stringMatching(/uncommitted changes/),
    });
  });

  // 【補足】作業を残して削除しなかった場合でも、監視自体は終了させる（watch を消し ended を記録）。
  // そうしないと再開（resume）時に残した作業の上で監視が再始動してしまうため。
  it('ends the watch it keeps, so resume does not start it again over the kept work', () => {
    writeState(paths.statePath, {
      ...readState(paths.statePath)!,
      watch: { every: 2, reply: true, instructions: '' },
    });
    writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
    writeFileSync(paths.checkedPath, '');
    runCleanup(7, false);
    expect(lastReport()).toMatchObject({ removed: false });
    const kept = readState(paths.statePath)!;
    expect(kept.watch).toBeUndefined();
    // No check of its gate looks recent: the gate answers watch_ended now.
    // gate は以後 watch_ended を返すため、最近のチェックがあったように見える記録を残さない。
    expect(existsSync(paths.checkedPath)).toBe(false);
    // The rounds' helpers refuse it until a start resumes it.
    // 開始処理で再開するまで、各周期のヘルパーはその監視を拒否する。
    expect(kept.ended).toEqual({
      at: expect.any(String),
      reason: expect.stringMatching(/uncommitted changes/),
    });
    expect(kept.lastKnownHeadSha).toBe(headSha);
  });

  // 【補足】cleanup の実行中に修正エージェントの試行（fix マーカー）が開始された場合の競合テスト。
  // hooks を使ってリモート問い合わせ時や状態読み取り直後にマーカーを作り、cleanup が
  // "a fix agent is working" で中断して作業ツリー・ブランチ・状態を何も壊さないことを確認する。
  describe('a fix attempt that opens while it runs', () => {
    const openAttempt = () =>
      writeFileSync(
        paths.fixPath,
        JSON.stringify({
          version: 1,
          attempt: '0123456789ab',
          task: 'aaaaaaaaaaaa',
          head: headSha,
          startedAt: new Date().toISOString(),
        }),
      );
    const refused = /a fix agent is working in PR #7's worktree/;

    it('keeps the worktree it was about to remove', () => {
      run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
      const pushed = run(paths.worktreePath, 'rev-parse', 'HEAD');
      // The commit is on the PR: nothing would be lost.
      // コミットは PR に含まれているため、失われるものはない。
      hooks.remoteHead = () => {
        openAttempt();
        return pushed;
      };
      expect(() => runCleanup(7, false)).toThrow(refused);
      expect(existsSync(paths.worktreePath)).toBe(true);
      expect(branchExists()).toBe(true);
      expect(existsSync(paths.statePath)).toBe(true);
    });

    it('leaves the watch it would end with the work it keeps running', () => {
      writeState(paths.statePath, {
        ...readState(paths.statePath)!,
        watch: { every: 2, reply: true, instructions: '' },
      });
      run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
      hooks.remoteHead = () => {
        openAttempt();
        return headSha;
      };
      expect(() => runCleanup(7, false)).toThrow(refused);
      expect(readState(paths.statePath)).toMatchObject({
        watch: { every: 2 },
      });
      expect(readState(paths.statePath)).not.toHaveProperty('ended');
    });

    it('names the running fix before anything else, an unreadable watch too', () => {
      // Before it reads the watch: a state file it cannot read would
      // otherwise send the user to --force, which then refuses the same.
      // 監視状態を読む前に確認する。
      // そうしないと、読めない状態ファイルのために --force を案内した後、その --force まで同じ理由で拒んでしまう。
      writeFileSync(paths.statePath, '{');
      openAttempt();
      for (const force of [false, true]) {
        expect(() => runCleanup(7, force)).toThrow(refused);
      }
      expect(existsSync(paths.worktreePath)).toBe(true);
    });

    it('keeps the worktree --force would discard', () => {
      run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
      hooks.afterRead = () => {
        hooks.afterRead = null;
        openAttempt();
      };
      expect(() => runCleanup(7, true)).toThrow(refused);
      expect(existsSync(paths.worktreePath)).toBe(true);
      expect(existsSync(paths.statePath)).toBe(true);
    });
  });

  // 【補足】PR に含まれていないコミット（未プッシュ）がある場合は削除せず、件数付きで理由を報告する。
  it('keeps everything when the worktree has unpushed commits', () => {
    run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
    runCleanup(7, false);
    expect(branchExists()).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      reason: expect.stringMatching(/1 commit\(s\) the PR does not have/),
    });
  });

  it('keeps a branch with unpushed commits while its worktree sits on an older commit', () => {
    // The worktree's HEAD is not the branch: inspecting an older commit must
    // not unlock the branch that cleanup would delete along with it.
    // 作業ツリーの HEAD はブランチの先端とは限らない。
    // 古いコミットを見ているだけでは、一緒に削除する予定のブランチを削除可と判定しない。
    run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
    run(paths.worktreePath, 'switch', '-q', '--detach', headSha);
    runCleanup(7, false);
    expect(existsSync(paths.worktreePath)).toBe(true);
    expect(branchExists()).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      reason: expect.stringMatching(
        /branch qwen-autofix\/pr-7 has 1 commit\(s\) the PR does not have/,
      ),
    });
  });

  // 【補足】status.showUntrackedFiles=no の設定があっても未追跡ファイルを見落とさないことを確認する。
  it('sees untracked files whatever status.showUntrackedFiles says', () => {
    run(repo, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
    runCleanup(7, false);
    expect(existsSync(join(paths.worktreePath, 'wip.txt'))).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      reason: expect.stringMatching(/uncommitted changes/),
    });
  });

  // 【補足】bare リポジトリをリモート origin として用意し、refs/pull/7/head（GitHub の PR 先端参照）に
  // 直接プッシュしたコミットは、状態ファイルの記録が古くても「PR に保存済み」とみなして削除してよいことを確認する。
  it('counts commits already on the PR head as saved', () => {
    const remote = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-remote-')));
    try {
      run(remote, 'init', '-q', '--bare');
      run(repo, 'remote', 'add', 'origin', remote);
      run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
      // Pushed without the push helper: the recorded head never moved.
      // push ヘルパーを使わずにプッシュしたので、記録上の先端は更新されていない。
      run(paths.worktreePath, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
      runCleanup(7, false);
      expect(lastReport()).toEqual({
        removed: true,
        worktreePath: paths.worktreePath,
        history: historyPath(paths, {
          host: 'github.com',
          owner: 'o',
          repo: 'r',
        }),
      });
      expect(branchExists()).toBe(false);
    } finally {
      rmSync(remote, { recursive: true, force: true });
    }
  });

  // 【補足】監視自身がプッシュした（pushedShas に記録された）コミットも保存済みとして扱う。
  it('counts commits the watch pushed as saved', () => {
    run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
    const state = JSON.parse(readFileSync(paths.statePath, 'utf8'));
    writeState(paths.statePath, {
      ...state,
      pushedShas: [run(paths.worktreePath, 'rev-parse', 'HEAD')],
    });
    runCleanup(7, false);
    expect(lastReport()).toMatchObject({ removed: true });
  });

  it('judges a leftover directory that is not a worktree as unknown, not as the clone', () => {
    // An interrupted `prepare` can leave a plain directory; git run inside
    // it would find the (clean) enclosing clone.
    // prepare が中断すると通常のディレクトリだけが残る場合がある。
    // そこで git を実行すると、その外側にある変更のないクローンを見つけてしまう。
    run(repo, 'worktree', 'remove', '--force', paths.worktreePath);
    mkdirSync(paths.worktreePath);
    writeFileSync(join(paths.worktreePath, 'notes.txt'), 'keep me');
    runCleanup(7, false);
    expect(existsSync(join(paths.worktreePath, 'notes.txt'))).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      reason: expect.stringMatching(/is not a git worktree/),
    });
    runCleanup(7, true);
    expect(existsSync(paths.worktreePath)).toBe(false);
  });

  // 【補足】--force なら未プッシュの作業があっても破棄して削除する。
  it('discards unpushed work with --force', () => {
    run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
    runCleanup(7, true);
    expect(existsSync(paths.worktreePath)).toBe(false);
    expect(branchExists()).toBe(false);
  });

  // 【補足】別セッションの監視は --force なしでは拒否し、--force なら削除できる。
  it("refuses another session's watch unless forced", () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    expect(() => runCleanup(7, false)).toThrow(/watched by another session/);
    expect(existsSync(paths.worktreePath)).toBe(true);
    runCleanup(7, true);
    expect(existsSync(paths.statePath)).toBe(false);
  });

  // 【補足】runCleanup の第 3 引数 takeOver=true（--take-over）で別セッションの監視を引き継いで終了する。
  // 作業が残っていれば新しい所有者（session-b）のもとで ended を記録し、作業がなくなれば次の引き継ぎで削除できる。
  it("takes another session's watch over to end it, still keeping its work", () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
    runCleanup(7, false, true);
    expect(lastReport()).toMatchObject({ removed: false });
    // Ended under its new owner, as a stop of its own would.
    // 新しい所有者のもとで、自分の監視を停止するときと同じ形で終了した。
    expect(readState(paths.statePath)).toMatchObject({
      sessionId: 'session-b',
      ended: { reason: expect.stringMatching(/uncommitted changes/) },
    });
    rmSync(join(paths.worktreePath, 'wip.txt'));
    process.env['QWEN_CODE_SESSION_ID'] = 'session-c';
    runCleanup(7, false, true);
    expect(lastReport()).toMatchObject({ removed: true });
    expect(existsSync(paths.statePath)).toBe(false);
  });

  // 【補足】引き継ぎ処理の途中（ブランチ削除）で失敗した場合は、所有者を書き換えず元のセッションのまま残す。
  // 中途半端に所有者だけ変わると、元のセッションの gate が監視を見失うため。
  it('leaves a watch it failed to take over to end with the session that owns it', () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    // A ref lock git leaves behind: the branch cannot be deleted.
    // git が参照のロックを残しており、ブランチを削除できない。
    writeFileSync(
      join(repo, '.git', 'refs', 'heads', `${paths.branch}.lock`),
      '',
    );
    expect(() => runCleanup(7, false, true)).toThrow(/lock/);
    // Its owner's gate still finds the watch its own.
    // 所有者の gate から見ると、監視は引き続き自分に属する。
    expect(readState(paths.statePath)).toMatchObject({
      sessionId: 'session-a',
    });
    expect(readState(paths.statePath)!.ended).toBeUndefined();
  });

  // A shell script stands in for the remote.
  // シェルスクリプトをリモートの代わりに使う。
  it.skipIf(process.platform === 'win32')(
    'does not end a watch a third session took over while it looked',
    () => {
      process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
      run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'wip');
      // Asking the remote for the PR head is when session-c takes it.
      // リモートに PR の先端を問い合わせるタイミングで session-c が監視を引き継ぐ。
      const script = join(repo, 'take-over.sh');
      writeFileSync(
        script,
        `#!/bin/sh\nsed 's/"session-a"/"session-c"/' '${paths.statePath}' > '${paths.statePath}.new'\nmv '${paths.statePath}.new' '${paths.statePath}'\nexit 1\n`,
        { mode: 0o755 },
      );
      run(repo, 'remote', 'add', 'origin', repo);
      run(repo, 'config', 'remote.origin.uploadpack', script);
      expect(() => runCleanup(7, false, true)).toThrow(
        /watched by another session \(session-c\)/,
      );
      expect(readState(paths.statePath)).toMatchObject({
        sessionId: 'session-c',
      });
      expect(readState(paths.statePath)!.ended).toBeUndefined();
    },
  );

  // 【補足】状態ファイルが無い（PR 先端の記録が無い）残骸の作業ツリーでも、未コミット変更があれば残す。
  it('keeps a leftover worktree with uncommitted changes even without state', () => {
    rmSync(paths.statePath);
    writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
    runCleanup(7, false);
    expect(existsSync(paths.worktreePath)).toBe(true);
    expect(lastReport()).toMatchObject({ removed: false });
  });

  // 【補足】状態ファイルが無いと PR 先端と比較できず保存済みか判定できないので、--force がない限り残す。
  it('keeps a leftover worktree without state unless forced', () => {
    rmSync(paths.statePath);
    runCleanup(7, false);
    expect(existsSync(paths.worktreePath)).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      reason: expect.stringMatching(/no PR head is recorded/),
    });
    runCleanup(7, true);
    expect(existsSync(paths.worktreePath)).toBe(false);
    expect(branchExists()).toBe(false);
  });

  // 【補足】作業ツリーが rm -rf で消されても、ブランチに未プッシュのコミットが残っていればブランチと状態を残す。
  it('keeps a branch with unpushed commits after its worktree was rm -rf-ed', () => {
    run(paths.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'fix');
    rmSync(paths.worktreePath, { recursive: true, force: true });
    runCleanup(7, false);
    expect(branchExists()).toBe(true);
    expect(existsSync(paths.statePath)).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      reason: expect.stringMatching(
        /branch qwen-autofix\/pr-7 has 1 commit\(s\) the PR does not have/,
      ),
    });
  });

  // 【補足】作業ツリーが消され、ブランチにも失われる作業がなければ通常どおり削除する。
  it('removes a clean branch after its worktree was rm -rf-ed', () => {
    rmSync(paths.worktreePath, { recursive: true, force: true });
    runCleanup(7, false);
    expect(branchExists()).toBe(false);
    expect(existsSync(paths.statePath)).toBe(false);
  });

  // 【補足】クローン本体（メインのチェックアウト）が監視用ブランチに切り替わっている場合は、--force でも
  // ブランチと状態を残し、別ブランチへ切り替えるよう案内する（git はチェックアウト中のブランチを削除できない）。
  it('keeps the branch and the state of one the clone checkout has', () => {
    rmSync(paths.worktreePath, { recursive: true, force: true });
    run(repo, 'worktree', 'prune');
    run(repo, 'switch', '-q', paths.branch);
    runCleanup(7, true);
    expect(branchExists()).toBe(true);
    expect(existsSync(paths.statePath)).toBe(true);
    expect(lastReport()).toMatchObject({
      removed: false,
      heldBy: repo,
      reason: expect.stringMatching(
        /checked out in .*\. Switch that checkout to another branch; then run/,
      ),
    });
  });

  // 【補足】ref のロックファイルで `git branch -D` が失敗したら例外を伝え、状態ファイルも残す
  // （状態だけ消えてブランチが孤立するのを防ぐ）。
  it('keeps the state file when the branch cannot be deleted', () => {
    rmSync(paths.worktreePath, { recursive: true, force: true });
    run(repo, 'worktree', 'prune');
    // A lock git left on the ref stops the delete.
    // git が参照に残したロックにより削除できない。
    writeFileSync(
      run(repo, 'rev-parse', '--git-path', `refs/heads/${paths.branch}.lock`),
      '',
    );
    expect(() => runCleanup(7, false)).toThrow(/branch -D/);
    expect(branchExists()).toBe(true);
    expect(existsSync(paths.statePath)).toBe(true);
  });

  // FIFOs are POSIX only.
  // FIFO は POSIX のみで利用できる。
  it.skipIf(process.platform === 'win32')(
    'discards a state that is not a regular file with --force, without blocking on it',
    () => {
      rmSync(paths.statePath);
      execFileSync('mkfifo', [paths.statePath]);
      expect(() => runCleanup(7, false)).toThrow(/not a regular file/);
      runCleanup(7, true);
      expect(existsSync(paths.statePath)).toBe(false);
      // A directory or a link to nothing in its place goes the same way.
      // 同じ位置にディレクトリや参照先のないリンクがあっても同じ扱いになる。
      mkdirSync(paths.statePath);
      expect(() => runCleanup(7, false)).toThrow(/not a regular file/);
      runCleanup(7, true);
      expect(existsSync(paths.statePath)).toBe(false);
      symlinkSync(join(repo, 'nowhere'), paths.statePath);
      expect(() => runCleanup(7, false)).toThrow(/not a regular file/);
      runCleanup(7, true);
      expect(
        lstatSync(paths.statePath, { throwIfNoEntry: false }),
      ).toBeUndefined();
    },
  );

  // FIFOs are POSIX only.
  // FIFO は POSIX のみで利用できる。
  it.skipIf(process.platform === 'win32')(
    'never blocks on a history that is not a regular file, and replaces it',
    () => {
      const history = historyPath(paths, readState(paths.statePath)!);
      execFileSync('mkfifo', [history]);
      runCleanup(7, true);
      expect(lastReport()).toMatchObject({ removed: true });
      expect(readHistory(history)).toMatchObject({ prNumber: 7 });
    },
  );

  // 【補足】履歴ファイルの位置に仕込まれたディレクトリは置き換えて書き込み、gate カーソルの位置のディレクトリは
  // 定期タスクの所有物なので --force のときだけ削除することを確認する。
  it('replaces a directory planted at the history, and with --force one at the cursor', () => {
    const history = historyPath(paths, readState(paths.statePath)!);
    mkdirSync(history);
    mkdirSync(paths.gatePath);
    runCleanup(7, false);
    expect(lastReport()).toMatchObject({ removed: true });
    expect(readHistory(history)).toMatchObject({ prNumber: 7 });
    // The cursor stays without --force: it belongs to the scheduled task.
    // --force がなければ、定期タスクが所有するカーソルは残す。
    expect(existsSync(paths.gatePath)).toBe(true);
    runCleanup(7, true);
    expect(existsSync(paths.gatePath)).toBe(false);
  });

  // 【補足】JSON として壊れた状態ファイルは通常は SyntaxError で止まり、--force のときだけ破棄して後片付けを進める。
  it('discards an unreadable state file only with --force', () => {
    writeFileSync(paths.statePath, '{');
    expect(() => runCleanup(7, false)).toThrow(SyntaxError);
    runCleanup(7, true);
    expect(existsSync(paths.statePath)).toBe(false);
    expect(branchExists()).toBe(false);
  });

  // 【補足】削除対象の作業ツリーの中（cwd）から実行すると、自分の足場を消すことになるので拒否する。
  it('refuses to run from inside the worktree it would remove', () => {
    process.chdir(paths.worktreePath);
    expect(() => runCleanup(7, false)).toThrow(/from inside it/);
    expect(existsSync(paths.worktreePath)).toBe(true);
  });

  // 【補足】'..cache' のように「..」で始まる名前のサブディレクトリも内側と判定する。
  // 【推測】相対パスが '..' で始まるかだけで外側と判定する素朴な実装だと誤判定するため、その回帰テスト。
  it('counts a subdirectory whose name starts with two dots as inside', () => {
    const sub = join(paths.worktreePath, '..cache');
    mkdirSync(sub);
    process.chdir(sub);
    expect(() => runCleanup(7, false)).toThrow(/from inside it/);
    expect(existsSync(paths.worktreePath)).toBe(true);
  });

  // 【補足】同じクローンの別の作業ツリーから実行しても、メインの作業ツリーにある監視を見つけて削除できる。
  it('finds the watch from another worktree of the clone', () => {
    const other = join(dirname(repo), `${basename(repo)}-other`);
    run(repo, 'worktree', 'add', '-q', '--detach', other);
    try {
      process.chdir(other);
      runCleanup(7, false);
      expect(existsSync(paths.statePath)).toBe(false);
      expect(branchExists()).toBe(false);
    } finally {
      process.chdir(repo);
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('ends a main-rooted watch from a daemon session in a linked worktree', () => {
    // The watch is rooted in the main worktree (beforeEach); a daemon session
    // in a linked worktree must still discover and end it, not report a
    // nonexistent path under its own root and leave the real watch running.
    // beforeEach が監視をメインの作業ツリーに作る。
    // リンクした別の作業ツリーにいるデーモンセッションからも、この監視を見つけて終了させる。
    // 自身のルートにある存在しないパスを報告して、本物の監視を動かし続けないようにする。
    const linked = join(dirname(repo), `${basename(repo)}-linked`);
    run(repo, 'worktree', 'add', '-q', '--detach', linked);
    process.env['QWEN_CODE_SERVE'] = '1';
    process.chdir(linked);
    try {
      runCleanup(7, false);
      expect(lastReport()).toMatchObject({ removed: true });
      expect(existsSync(paths.worktreePath)).toBe(false);
      expect(branchExists()).toBe(false);
    } finally {
      process.chdir(repo);
      delete process.env['QWEN_CODE_SERVE'];
      run(repo, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // 【補足】監視の探索中、別の作業ツリーの .qwen/tmp がディレクトリでなくファイル（ENOTDIR）でも、
  // 探索全体を中断せず正常な監視を終了できることを確認する。
  it('ends the watch despite a sibling worktree with a malformed .qwen/tmp', () => {
    const sibling = join(dirname(repo), `${basename(repo)}-sibling`);
    run(repo, 'worktree', 'add', '-q', '--detach', sibling);
    mkdirSync(join(sibling, '.qwen'), { recursive: true });
    writeFileSync(join(sibling, '.qwen', 'tmp'), 'not a directory');
    try {
      // Discovery must isolate the sibling's ENOTDIR, not abort: the healthy
      // main-rooted watch is still found and ended.
      // 並んでいる別の作業ツリーの ENOTDIR はその場所だけの問題として扱い、探索全体を中断しない。
      // メイン側の正常な監視を見つけて終了できる。
      runCleanup(7, false);
      expect(lastReport()).toMatchObject({ removed: true });
      expect(branchExists()).toBe(false);
    } finally {
      run(repo, 'worktree', 'remove', '--force', sibling);
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  // 【補足】in-place 監視（専用作業ツリーを作らず、ユーザー自身のチェックアウトで修正する方式）のテスト群。
  // makeInPlace() で専用作業ツリーとブランチを消し、状態を inPlace: true・作業場所はクローン本体・ブランチ main にする。
  // この場合 cleanup はユーザーのチェックアウトやブランチには一切触れず、監視用ファイルと非公開 ref だけを削除する。
  describe('in place', () => {
    const makeInPlace = () => {
      run(repo, 'worktree', 'remove', '--force', paths.worktreePath);
      run(repo, 'branch', '-D', paths.branch);
      writeState(paths.statePath, {
        ...readState(paths.statePath)!,
        inPlace: true,
        worktreePath: repo,
        branch: 'main',
      });
    };

    it('removes only the watch files; the checkout and its branch stay', () => {
      makeInPlace();
      run(repo, 'update-ref', paths.headRef, headSha);
      const log = join(dirname(paths.statePath), 'autofix-pr-7-ci-1.log');
      writeFileSync(log, 'log');
      const before = run(repo, 'rev-parse', 'HEAD');
      // cwd is the checkout itself: no "from inside it" refusal applies.
      // cwd はチェックアウト自体なので、「その配下からの呼び出し」を理由に拒否する条件には該当しない。
      runCleanup(7, false);
      expect(lastReport()).toMatchObject({
        removed: true,
        inPlace: true,
        worktreePath: repo,
      });
      expect(existsSync(paths.statePath)).toBe(false);
      expect(existsSync(log)).toBe(false);
      expect(run(repo, 'for-each-ref', paths.headRef)).toBe('');
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(before);
      expect(run(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
      expect(
        existsSync(
          historyPath(paths, { host: 'github.com', owner: 'o', repo: 'r' }),
        ),
      ).toBe(true);
    });

    // 【補足】--force でもユーザーのチェックアウトの未コミット変更・未プッシュコミット・現在のブランチは変えない。
    it('--force keeps a dirty checkout and its unpushed commits too', () => {
      makeInPlace();
      run(repo, 'commit', '-q', '--allow-empty', '-m', 'mine');
      writeFileSync(join(repo, 'dirty.txt'), 'x');
      const before = run(repo, 'rev-parse', 'HEAD');
      runCleanup(7, true);
      expect(existsSync(join(repo, 'dirty.txt'))).toBe(true);
      expect(run(repo, 'rev-parse', 'HEAD')).toBe(before);
      expect(run(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
      expect(existsSync(paths.statePath)).toBe(false);
    });

    // 【補足】--force では残骸のロック（ディレクトリ形式も含む）、ロック強制解除用の .break ファイル、
    // 通常ファイルでない gate カーソル、PR 先端を記録した非公開 ref を削除する。
    it('--force removes a killed helper lock, break and non-regular gate, and the head ref', () => {
      makeInPlace();
      run(repo, 'update-ref', paths.headRef, headSha);
      mkdirSync(paths.lockPath, { recursive: true });
      writeFileSync(`${paths.lockPath}.break`, '');
      mkdirSync(paths.gatePath, { recursive: true });
      runCleanup(7, true);
      expect(run(repo, 'for-each-ref', paths.headRef)).toBe('');
      expect(existsSync(paths.lockPath)).toBe(false);
      expect(existsSync(`${paths.lockPath}.break`)).toBe(false);
      expect(existsSync(paths.gatePath)).toBe(false);
      expect(run(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    });

    // 【補足】PR #7 の状態ファイルに別の PR 番号（#99）が記録されている（壊れている）場合、--force なしでは拒否する。
    // --force では引数で指定した PR #7 のファイルと ref だけを消し、実在する PR #99 の監視（状態・ref・ロック）には触れない。
    it('refuses a prNumber-mismatched state without --force, and --force removes only the argument PR files leaving the other PR intact', () => {
      makeInPlace();
      const base = readState(paths.statePath)!;
      // Live PR #99 watch with its own ref, lock, and state.
      // 独自の参照、ロック、状態を持つ、実行中の PR #99 の監視。
      const paths99 = autofixPrPaths(repo, 99);
      writeState(paths99.statePath, {
        ...base,
        prNumber: 99,
      });
      run(repo, 'update-ref', paths99.headRef, headSha);
      writeFileSync(paths99.lockPath, 'lock99');
      // PR #7's own gate cursor and private ref, plus a corrupted state claiming prNumber: 99.
      // PR #7 自身の gate カーソルと非公開の参照に加え、prNumber: 99 と誤って記録された壊れた状態ファイルがある。
      writeFileSync(paths.gatePath, JSON.stringify({ version: 1 }));
      run(repo, 'update-ref', paths.headRef, headSha);
      writeState(paths.statePath, {
        ...base,
        prNumber: 99,
      });

      expect(() => runCleanup(7, false)).toThrow(
        /records PR #99.*cleanup 7 --force/,
      );
      expect(existsSync(paths.statePath)).toBe(true);

      // --force removes only PR #7's watch files and ref; PR #99 is untouched, and PR #7's gate stays.
      // --force が削除するのは PR #7 の監視ファイルと参照だけ。
      // PR #99 はそのままで、PR #7 の gate も残る。
      runCleanup(7, true);
      expect(existsSync(paths.statePath)).toBe(false);
      expect(existsSync(paths.gatePath)).toBe(true);
      expect(run(repo, 'for-each-ref', paths.headRef)).toBe('');
      expect(existsSync(paths99.statePath)).toBe(true);
      expect(existsSync(paths99.lockPath)).toBe(true);
      expect(run(repo, 'for-each-ref', paths99.headRef)).not.toBe('');
      expect(run(repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    });
  });
});
