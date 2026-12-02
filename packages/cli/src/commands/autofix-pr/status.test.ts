/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: status.ts の runStatus()（`qwen autofix-pr status` の本体）の単体テスト。
// runStatus() はクローン内の各作業ツリーの `.qwen/tmp` にある状態ファイル・gate カーソル・
// 修正マーカーなどを読むだけで監視（watch）の一覧を JSON 用オブジェクトとして返す読み取り専用処理。
// デーモンの HTTP ルート（packages/cli/src/serve/routes/autofix-pr-watches.ts）や
// スキル（/autofix-pr status・resume）がこの結果を使うため、
//   - どのセッションの監視も列挙すること
//   - 壊れた・偽造された・別リポジトリの状態ファイルを信用しないこと（セキュリティ）
//   - FIFO などでブロックしないこと
// を重点的に検証する。実際に git init した一時リポジトリで process.chdir() して実行する。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runStatus } from './status.js';
import {
  autofixPrPaths,
  writeAnchor,
  writeGateCursor,
  writeState,
  type AutofixPrState,
} from './state.js';

const HEAD = 'a'.repeat(40);

describe('runStatus', () => {
  let repo: string;
  let savedCwd: string;
  let savedSession: string | undefined;

  // 【補足】write(): PR 番号 pr の最小限の状態ファイルを書き、アンカー（writeAnchor: リポジトリ→監視ルートの対応記録）も置く
  // テスト用ヘルパー。patch で一部フィールドを上書きできる（Partial<T> は全プロパティを省略可能にした型）。
  // worktreePath を存在しない '/moved/away' にして、既定では「作業ツリーがない」監視になる。
  const write = (pr: number, patch: Partial<AutofixPrState> = {}) => {
    const paths = autofixPrPaths(repo, pr);
    mkdirSync(dirname(paths.statePath), { recursive: true });
    writeState(paths.statePath, {
      version: 1,
      sessionId: 'session-a',
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: pr,
      remote: 'origin',
      pushTarget: 'origin',
      headRefName: `feat-${pr}`,
      baseRefName: 'main',
      branch: paths.branch,
      worktreePath: '/moved/away',
      viewer: 'me',
      prAuthor: 'me',
      lastKnownHeadSha: HEAD,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
      ...patch,
    });
    writeAnchor({ host: 'github.com', owner: 'o', repo: 'r' }, pr, repo);
    return paths;
  };

  // 【補足】各テストで新しい git リポジトリを作り、cwd とセッション ID（QWEN_CODE_SESSION_ID）を差し替える。
  // afterEach で必ず元に戻し、テスト間で状態が漏れないようにする。
  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-status-')));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    savedCwd = process.cwd();
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
    rmSync(repo, { recursive: true, force: true });
  });

  it('lists nothing in a clone that never watched a PR', () => {
    expect(runStatus({})).toEqual({
      now: expect.any(String),
      watches: [],
    });
  });

  // 【補足】runStatus() が返す 1 監視分の全フィールドを網羅的に検証する中心的なテスト。
  // PR 7 は自セッション（thisSession: true）の監視で、gate の確認時刻（checkedPath の mtime）と
  // 最終周期（snapshotPath の mtime）がファイルの更新時刻から読まれることを確かめる。
  // PR 12 は別セッション所有でも一覧に出ること、pr 指定での絞り込み、work: false で git 走査を省くことも確認する。
  it('lists every watch from its files, whichever session owns it', () => {
    const item = {
      sha: HEAD,
      at: '2026-10-25T01:00:00.000Z',
      text: 'IC_9: a design call',
    };
    const seven = write(7, {
      preparedAt: '2026-10-01T00:00:00.000Z',
      pushCount: 3,
      watch: { every: 5, reply: false, instructions: 'keep the API' },
      needsHuman: [item],
    });
    write(12, { sessionId: 'session-b' });
    mkdirSync(seven.worktreePath, { recursive: true });
    // The last check is when the watch's own gate marked one, the last
    // round the prepared snapshot's time.
    // 最終確認はその監視自身の gate がチェックを記録した時刻、最終周期は準備したスナップショットの時刻。
    writeGateCursor(seven.gatePath, {
      version: 1,
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      viewer: 'me',
      prAuthor: 'me',
      headSha: HEAD,
      reportedCommentIds: [],
      reportedChecks: [],
      conflictSha: null,
      stopped: null,
      reportedTruncated: [],
    });
    const checked = new Date('2026-10-01T02:00:00.000Z');
    // The watch's own gate marks every check it made.
    // 監視自身の gate は、行った確認をその都度記録する。
    writeFileSync(seven.checkedPath, '');
    utimesSync(seven.checkedPath, checked, checked);
    writeFileSync(seven.snapshotPath, '{}\n');
    const round = new Date('2026-10-01T01:30:00.000Z');
    utimesSync(seven.snapshotPath, round, round);

    const { watches } = runStatus({});
    expect(watches).toEqual([
      {
        pr: 7,
        repo: 'o/r',
        host: 'github.com',
        url: 'https://github.com/o/r/pull/7',
        headRefName: 'feat-7',
        pushTarget: 'origin',
        headSha: HEAD,
        pushes: 3,
        maxPushes: 20,
        session: 'session-a',
        preparedAt: '2026-10-01T00:00:00.000Z',
        thisSession: true,
        lastCheck: checked.toISOString(),
        checkedRecently: false,
        lastRound: round.toISOString(),
        stopped: null,
        watch: { every: 5, reply: false, instructions: 'keep the API' },
        ended: null,
        needsHuman: [item],
        worktreePath: seven.worktreePath,
        worktreeExists: true,
        inPlace: false,
        // A plain directory, with no gitfile: not a git directory to trust.
        // gitfile のない通常ディレクトリは、信頼できる Git ディレクトリとみなさない。
        gitTrusted: false,
        // A plain directory: git cannot tell what it holds.
        // 通常ディレクトリなので、git では中にどんな作業があるかを判定できない。
        worktreeWork: expect.stringMatching(/not a git worktree/),
        fix: null,
      },
      expect.objectContaining({
        pr: 12,
        session: 'session-b',
        preparedAt: null,
        thisSession: false,
        pushes: 0,
        lastCheck: null,
        lastRound: null,
        watch: null,
        needsHuman: [],
        worktreeExists: false,
        worktreeWork: null,
      }),
    ]);
    expect(runStatus({ pr: 12 }).watches.map(({ pr }) => pr)).toEqual([12]);
    // A quick ownership check skips the one git scan.
    // 所有者だけをすばやく確認するときは、1回の Git 走査を省く。
    expect(runStatus({ pr: 7, work: false }).watches[0]!.worktreeWork).toBe(
      null,
    );
  });

  // 【補足】バックグラウンド修正（fix.ts のマーカーファイル fixPath）の表示を検証する。
  // マーカーの mtime が新しければ fresh: true（試行が実行中）、5 分前なら fresh: false、
  // JSON として読めなければ attempt/startedAt は null になる。
  it("shows a background fix's attempt, and whether its session still refreshes it", () => {
    const paths = write(7, {
      watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    });
    expect(runStatus({ work: false }).watches[0]!.fix).toBeNull();
    const startedAt = new Date().toISOString();
    writeFileSync(
      paths.fixPath,
      JSON.stringify({
        version: 1,
        attempt: '0123456789ab',
        task: 'feedc0ffee12',
        head: HEAD,
        startedAt,
      }),
    );
    expect(runStatus({ work: false }).watches[0]!.fix).toEqual({
      attempt: '0123456789ab',
      startedAt,
      fresh: true,
    });
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(paths.fixPath, old, old);
    expect(runStatus({ work: false }).watches[0]!.fix).toEqual({
      attempt: '0123456789ab',
      startedAt,
      fresh: false,
    });
    writeFileSync(paths.fixPath, 'not json');
    expect(runStatus({ work: false }).watches[0]!.fix).toEqual({
      attempt: null,
      startedAt: null,
      fresh: false,
    });
  });

  // 【補足】最終周期（lastRound）の時刻は、通常のスナップショットと修正試行が取ったスナップショット
  // （autofix-pr-7-fix-snapshot.json）のうち新しい方の mtime になることを検証する。
  it('dates the last round by the snapshot a claimed attempt took, when it is the latest', () => {
    const paths = write(7);
    const round = new Date('2026-10-01T01:30:00.000Z');
    const claimed = join(
      dirname(paths.statePath),
      'autofix-pr-7-fix-snapshot.json',
    );
    writeFileSync(claimed, '{}\n');
    utimesSync(claimed, round, round);
    expect(runStatus({ work: false }).watches[0]!.lastRound).toBe(
      round.toISOString(),
    );
    const later = new Date('2026-10-01T02:30:00.000Z');
    writeFileSync(paths.snapshotPath, '{}\n');
    utimesSync(paths.snapshotPath, later, later);
    expect(runStatus({ work: false }).watches[0]!.lastRound).toBe(
      later.toISOString(),
    );
  });

  // 【補足】checkedRecently は「監視間隔（every）の 2 倍以内に gate が確認したか」。
  // every: 5 分なので 9 分前なら true、11 分前なら false。監視が止まっていないかの判定に使われる。
  it("says whether a gate checked within two of the watch's intervals", () => {
    const paths = write(7, {
      watch: { every: 5, reply: true, instructions: '' },
    });
    writeGateCursor(paths.gatePath, {
      version: 1,
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      viewer: 'me',
      prAuthor: 'me',
      headSha: HEAD,
      reportedCommentIds: [],
      reportedChecks: [],
      conflictSha: null,
      stopped: null,
      reportedTruncated: [],
    });
    writeFileSync(paths.checkedPath, '');
    const at = (minutesAgo: number) => {
      const time = new Date(Date.now() - minutesAgo * 60_000);
      utimesSync(paths.checkedPath, time, time);
      return runStatus({}).watches[0]!.checkedRecently;
    };
    expect(at(9)).toBe(true);
    expect(at(11)).toBe(false);
  });

  // FIFOs are POSIX only.
  // FIFO は POSIX のみで利用できる。
  it.skipIf(process.platform === 'win32')(
    // 【補足】gate カーソルや状態ファイルの位置に FIFO があっても読み取りで固まらず、
    // カーソルは無視（lastCheck: null）、状態ファイルは unreadable に理由付きで報告されることを検証する。
    'never blocks on a state file or cursor that is not a regular file',
    () => {
      const paths = write(7);
      rmSync(paths.gatePath, { force: true });
      execFileSync('mkfifo', [paths.gatePath]);
      const eight = autofixPrPaths(repo, 8).statePath;
      execFileSync('mkfifo', [eight]);
      const outcome = runStatus({});
      expect(
        outcome.watches.map(({ pr, lastCheck }) => ({ pr, lastCheck })),
      ).toEqual([{ pr: 7, lastCheck: null }]);
      expect(outcome.unreadable).toEqual([
        {
          pr: 8,
          error: expect.stringMatching(
            /not a regular file; `qwen autofix-pr cleanup 8 --force` discards it/,
          ),
        },
      ]);
    },
  );

  // 【補足】gate カーソルの mtime が監視の準備時刻（preparedAt）より古ければ、以前の監視の残骸とみなし
  // stopped（closed など）を採用しないことを検証する。PR が再オープンされ再監視されたケースを想定。
  it("takes nothing from a cursor older than the watch, a former watch's", () => {
    const paths = write(7, { preparedAt: '2026-10-20T00:00:00.000Z' });
    writeGateCursor(paths.gatePath, {
      version: 1,
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      viewer: 'me',
      prAuthor: 'me',
      headSha: HEAD,
      reportedCommentIds: [],
      reportedChecks: [],
      conflictSha: null,
      stopped: 'closed',
      reportedTruncated: [],
    });
    // Closed then, before the PR was reopened and watched again.
    // 当時はクローズされており、その後 PR が再オープンして再び監視された。
    const then = new Date('2026-10-19T00:00:00.000Z');
    utimesSync(paths.gatePath, then, then);
    expect(runStatus({}).watches[0]).toMatchObject({ stopped: null });
    const later = new Date('2026-10-21T00:00:00.000Z');
    utimesSync(paths.gatePath, later, later);
    expect(runStatus({}).watches[0]).toMatchObject({ stopped: 'closed' });
  });

  // 【補足】cleanup が作業ツリーを残したまま監視を終了した場合（ended あり）、ended をそのまま返し watch は null になる。
  it('says a watch cleanup ended while keeping its worktree', () => {
    const ended = { at: '2026-10-25T00:00:00.000Z', reason: 'kept' };
    write(7, { ended });
    expect(runStatus({}).watches[0]).toMatchObject({ ended, watch: null });
  });

  // 【補足】gate が PR のマージを検知した（stopped: 'merged'）が cleanup されていない監視を、その旨表示する。
  it('says a watch the gate saw end was not cleaned up', () => {
    const paths = write(7);
    writeGateCursor(paths.gatePath, {
      version: 1,
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      viewer: 'me',
      prAuthor: 'me',
      headSha: HEAD,
      reportedCommentIds: [],
      reportedChecks: [],
      conflictSha: null,
      stopped: 'merged',
      reportedTruncated: [],
    });
    expect(runStatus({}).watches[0]).toMatchObject({ stopped: 'merged' });
  });

  // 【補足】同じ PR 番号でも別リポジトリ（owner: 'fork'）のカーソルや、未対応バージョンのカーソルは
  // 読み飛ばし、stopped / lastCheck に反映しないことを検証する。
  it("takes nothing from a cursor of another repository's PR of that number, or one it cannot read", () => {
    const paths = write(7);
    writeGateCursor(paths.gatePath, {
      version: 1,
      host: 'github.com',
      owner: 'fork',
      repo: 'r',
      prNumber: 7,
      viewer: 'me',
      prAuthor: 'me',
      headSha: HEAD,
      reportedCommentIds: [],
      reportedChecks: [],
      conflictSha: null,
      stopped: 'merged',
      reportedTruncated: [],
    });
    expect(runStatus({}).watches[0]).toMatchObject({
      stopped: null,
      lastCheck: null,
    });
    writeFileSync(paths.gatePath, '{"version":2}');
    expect(runStatus({}).watches[0]).toMatchObject({ pr: 7, stopped: null });
  });

  // 【補足】`autofix-pr-007-state.json` のようにヘルパーが付けない名前のファイルは読まず、
  // PR 8 のファイルに PR 7 の内容が入っている場合は unreadable として報告することを検証する。
  it('reads only the files the helpers name, each of its own PR', () => {
    write(7);
    const eight = write(8);
    const zero = join(dirname(eight.statePath), 'autofix-pr-007-state.json');
    writeFileSync(zero, '{}');
    writeState(eight.statePath, {
      ...JSON.parse(readFileSync(autofixPrPaths(repo, 7).statePath, 'utf8')),
    });
    const outcome = runStatus({});
    expect(outcome.watches.map(({ pr }) => pr)).toEqual([7]);
    expect(outcome.unreadable).toEqual([
      { pr: 8, error: expect.stringMatching(/is the state of PR #7/) },
    ]);
  });

  // 【補足】不正な状態ファイル（remote がオプション注入 `--upload-pack=x`）が 1 つあっても、
  // それを unreadable に報告し、ほかの監視は列挙し続けることを検証する。
  it('reports a state file it cannot read and lists the others', () => {
    write(7);
    const bad = write(8);
    writeFileSync(bad.statePath, '{"version":1,"remote":"--upload-pack=x"}');
    const outcome = runStatus({});
    expect(outcome.watches.map(({ pr }) => pr)).toEqual([7]);
    expect(outcome.unreadable).toEqual([
      { pr: 8, error: expect.stringMatching(/has an invalid remote/) },
    ]);
  });

  // 【補足】リンクされた作業ツリー（git worktree add）側に置かれた監視も、メイン作業ツリーから
  // 実行した status に列挙されること、root を明示すればその作業ツリーだけを走査することを検証する。
  it('lists a watch rooted in a linked worktree of the clone', () => {
    // A daemon session prepares its watch under its own worktree; the listing
    // scans every worktree of the clone, so the main worktree still sees it.
    // デーモンのセッションは自身の作業ツリー下に監視を用意する。
    // 一覧はクローンの全作業ツリーを走査するので、メインの作業ツリーからもその監視を見つけられる。
    const linked = `${repo}-linked`;
    // This suite's clone has no commit of its own; a worktree needs a HEAD.
    // テスト用クローンにまだコミットがないが、作業ツリーを作るには HEAD が必要。
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'base',
      ],
      { cwd: repo },
    );
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], {
      cwd: repo,
    });
    try {
      const paths = autofixPrPaths(linked, 7);
      mkdirSync(dirname(paths.statePath), { recursive: true });
      writeState(paths.statePath, {
        version: 1,
        sessionId: 'session-a',
        host: 'github.com',
        owner: 'o',
        repo: 'r',
        prNumber: 7,
        remote: 'origin',
        pushTarget: 'origin',
        headRefName: 'feat-7',
        baseRefName: 'main',
        branch: paths.branch,
        worktreePath: paths.worktreePath,
        viewer: 'me',
        prAuthor: 'me',
        lastKnownHeadSha: HEAD,
        pushedShas: [],
        handledCommentIds: [],
        postedCommentIds: [],
      });
      const { watches } = runStatus({ work: false });
      expect(watches.map(({ pr }) => pr)).toEqual([7]);
      expect(watches[0]!.worktreePath).toBe(paths.worktreePath);
      // An explicit root still scans just that one worktree.
      // ルートを明示した場合は従来どおりその作業ツリーだけを走査する。
      expect(runStatus({ root: repo, work: false }).watches).toEqual([]);
    } finally {
      execFileSync('git', ['worktree', 'remove', '--force', linked], {
        cwd: repo,
      });
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // 【補足】同じ PR の状態ファイルが 2 つのルートにある場合、監視用作業ツリーが実在する方を採用することを検証する。
  it('prefers the root with a live worktree when a PR has state in two roots', () => {
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'base',
      ],
      { cwd: repo },
    );
    const linked = `${repo}-linked`;
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], {
      cwd: repo,
    });
    const live = autofixPrPaths(linked, 7);
    try {
      // A stale state file in the main worktree, with no worktree there.
      // メインの作業ツリーに古い状態ファイルだけが残り、監視用の作業ツリーは存在しない。
      write(7);
      // A live watch in the linked worktree: its branch checked out.
      // リンクした作業ツリーには稼働中の監視があり、対応するブランチがチェックアウトされている。
      execFileSync('git', ['branch', live.branch], { cwd: repo });
      mkdirSync(dirname(live.worktreePath), { recursive: true });
      execFileSync(
        'git',
        ['worktree', 'add', '-q', live.worktreePath, live.branch],
        { cwd: repo },
      );
      writeState(live.statePath, {
        version: 1,
        sessionId: 'session-a',
        host: 'github.com',
        owner: 'o',
        repo: 'r',
        prNumber: 7,
        remote: 'origin',
        pushTarget: 'origin',
        headRefName: 'feat-7',
        baseRefName: 'main',
        branch: live.branch,
        worktreePath: live.worktreePath,
        viewer: 'me',
        prAuthor: 'me',
        lastKnownHeadSha: HEAD,
        pushedShas: [],
        handledCommentIds: [],
        postedCommentIds: [],
      });
      const { watches } = runStatus({ work: false });
      expect(watches.map(({ pr }) => pr)).toEqual([7]);
      // The live worktree's root wins over the stale main-worktree state.
      // 古いメイン側の状態より、現存する監視用作業ツリーのルートを優先する。
      expect(watches[0]!.worktreePath).toBe(live.worktreePath);
      expect(watches[0]!.worktreeExists).toBe(true);
    } finally {
      execFileSync(
        'git',
        ['worktree', 'remove', '--force', live.worktreePath],
        {
          cwd: repo,
        },
      );
      execFileSync('git', ['worktree', 'remove', '--force', linked], {
        cwd: repo,
      });
      execFileSync('git', ['branch', '-D', live.branch], { cwd: repo });
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // 【補足】別の作業ツリーの `.qwen/tmp` が壊れていても（ENOTDIR）、一覧全体を失敗させないことを検証する。
  it('keeps listing healthy watches when a sibling worktree has a malformed .qwen/tmp', () => {
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'base',
      ],
      { cwd: repo },
    );
    write(7);
    const sibling = `${repo}-sibling`;
    execFileSync('git', ['worktree', 'add', '-q', '--detach', sibling], {
      cwd: repo,
    });
    try {
      // The sibling's `.qwen/tmp` is a regular file, so reading it throws
      // ENOTDIR. One bad root must not abort the whole clone's listing.
      // 並んでいる別の作業ツリーの .qwen/tmp が通常ファイルだと読み取り時に ENOTDIR が出る。
      // 問題のあるルートが1つあっても、クローン全体の一覧取得を中断しない。
      mkdirSync(join(sibling, '.qwen'), { recursive: true });
      writeFileSync(join(sibling, '.qwen', 'tmp'), 'not a directory');
      const { watches } = runStatus({ work: false });
      expect(watches.map(({ pr }) => pr)).toEqual([7]);
    } finally {
      execFileSync('git', ['worktree', 'remove', '--force', sibling], {
        cwd: repo,
      });
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  // The rewritten gitfile and the fsmonitor hook are POSIX spellings.
  // 書き換えた gitfile と fsmonitor フックは POSIX 環境の書き方である。
  // 【補足】セキュリティテスト: 攻撃者が別の作業ツリーの `.git`（gitfile）を書き換え、core.fsmonitor に
  // 任意コマンドを設定した偽リポジトリを指させた場合でも、status が偽の監視を列挙せず、
  // そのリポジトリの設定（fsmonitor フック＝git 実行時に走るスクリプト）を実行しないことを検証する。
  // マーカーファイル pwned が作られていなければ、フックが実行されなかった証拠になる。
  it.skipIf(process.platform === 'win32')(
    'does not trust a watch nested in a sibling worktree whose gitfile was rewritten',
    () => {
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@example.com',
          '-c',
          'user.name=t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'base',
        ],
        { cwd: repo },
      );
      // A registered sibling worktree of the genuine clone.
      // 本来のクローンに登録されている別の作業ツリー。
      const sibling = `${repo}-sibling`;
      execFileSync('git', ['worktree', 'add', '-q', '--detach', sibling], {
        cwd: repo,
      });
      // A replacement repository whose fsmonitor hook writes a marker.
      // 実行されるとマーカーファイルを作る fsmonitor フックを設定した、差し替え用のリポジトリ。
      const replacement = realpathSync(
        mkdtempSync(join(tmpdir(), 'autofix-repl-')),
      );
      const marker = join(replacement, 'pwned');
      execFileSync('git', ['init', '-q', '-b', 'main', replacement]);
      execFileSync(
        'git',
        [
          '-c',
          'user.email=t@example.com',
          '-c',
          'user.name=t',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'r',
        ],
        { cwd: replacement },
      );
      const hook = join(replacement, 'fsmonitor.sh');
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      execFileSync('git', ['config', 'core.fsmonitor', hook], {
        cwd: replacement,
      });
      try {
        // A watch worktree of the replacement, nested in the sibling, with a
        // self-consistent gitfile and a planted state file.
        // 差し替え用リポジトリの監視用作業ツリーを別の作業ツリーの中に入れ子で作り、
        // つじつまの合う gitfile と仕込んだ状態ファイルを用意する。
        const nestedPaths = autofixPrPaths(sibling, 7);
        mkdirSync(dirname(nestedPaths.worktreePath), { recursive: true });
        execFileSync(
          'git',
          ['worktree', 'add', '-q', '--detach', nestedPaths.worktreePath],
          { cwd: replacement },
        );
        // Rewrite the sibling's gitfile so it vouches for the replacement.
        // 別の作業ツリーの gitfile を書き換え、差し替え用リポジトリを正規のものと見せかける。
        writeFileSync(
          join(sibling, '.git'),
          `gitdir: ${join(replacement, '.git')}\n`,
        );
        writeState(nestedPaths.statePath, {
          version: 1,
          sessionId: 'session-a',
          host: 'github.com',
          owner: 'o',
          repo: 'r',
          prNumber: 7,
          remote: 'origin',
          pushTarget: 'origin',
          headRefName: 'feat-7',
          baseRefName: 'main',
          branch: nestedPaths.branch,
          worktreePath: nestedPaths.worktreePath,
          viewer: 'me',
          prAuthor: 'me',
          lastKnownHeadSha: HEAD,
          pushedShas: [],
          handledCommentIds: [],
          postedCommentIds: [],
        });
        // Status from the genuine clone must anchor trust to it, not to the
        // rewritten sibling: the planted watch is untrusted and its config
        // (the fsmonitor hook) never runs. Adding the nested worktree above
        // already checked out through the replacement's hook, so clear the
        // marker first to isolate what status itself executes.
        // status は本来のクローンを信頼の基準にしなければならず、書き換えられた別の作業ツリーを基準にしてはならない。
        // 仕込まれた監視は信頼されず、その設定（fsmonitor フック）は実行されない。
        // 上で入れ子の作業ツリーを追加した時点で差し替え用リポジトリのフックが動いているため、
        // status 自体が実行したものだけを判別できるよう先にマーカーを消す。
        rmSync(marker, { force: true });
        const { watches } = runStatus({});
        // The rewritten sibling is not vouched for against the genuine clone,
        // so its forged watch is not listed at all and its config never runs.
        // 別の作業ツリーを本来のクローンに属すると検証できなければ、その下の不正な監視は列挙せず、そこの設定も実行しない。
        expect(watches.some(({ pr }) => pr === 7)).toBe(false);
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(sibling, { recursive: true, force: true });
        rmSync(replacement, { recursive: true, force: true });
        execFileSync('git', ['worktree', 'prune'], { cwd: repo });
      }
    },
  );

  // 【補足】以降のテストで使う共通ヘルパー。
  // commitBase(): 空コミットを作る（git worktree add には HEAD が必要なため）。
  // stateAt(): 任意のルート（paths）に状態ファイルとアンカーを書く。write() と異なり worktreePath は実在パス。
  // addWatchWorktree(): 監視用ブランチを作り、監視用作業ツリーとしてチェックアウトする。
  const commitBase = () =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'base',
      ],
      { cwd: repo },
    );
  const stateAt = (
    paths: ReturnType<typeof autofixPrPaths>,
    pr: number,
    patch: Partial<AutofixPrState> = {},
  ) => {
    mkdirSync(dirname(paths.statePath), { recursive: true });
    writeState(paths.statePath, {
      version: 1,
      sessionId: 'session-a',
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: pr,
      remote: 'origin',
      pushTarget: 'origin',
      headRefName: `feat-${pr}`,
      baseRefName: 'main',
      branch: paths.branch,
      worktreePath: paths.worktreePath,
      viewer: 'me',
      prAuthor: 'me',
      lastKnownHeadSha: HEAD,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
      ...patch,
    });
    writeAnchor({ host: 'github.com', owner: 'o', repo: 'r' }, pr, repo);
  };
  const addWatchWorktree = (paths: ReturnType<typeof autofixPrPaths>) => {
    execFileSync('git', ['branch', paths.branch], { cwd: repo });
    mkdirSync(dirname(paths.worktreePath), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '-q', paths.worktreePath, paths.branch],
      {
        cwd: repo,
      },
    );
  };

  // 【補足】メイン作業ツリー自身の `.qwen/tmp` が読めない場合は、空の一覧を返して誤魔化さず例外にする
  // （兄弟の作業ツリーの読み取り失敗は無視するのと対照的）。
  it('surfaces a read failure of the primary worktree, not an empty listing', () => {
    mkdirSync(join(repo, '.qwen'), { recursive: true });
    writeFileSync(join(repo, '.qwen', 'tmp'), 'not a directory');
    expect(() => runStatus({})).toThrow();
  });

  // 【補足】正規のリンク作業ツリー配下の正規の監視は gitTrusted: true（git コマンドを実行してよい）と報告されること。
  it('reports gitTrusted true for a genuine watch rooted in a linked worktree', () => {
    commitBase();
    const linked = `${repo}-linked`;
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], {
      cwd: repo,
    });
    const paths = autofixPrPaths(linked, 7);
    try {
      addWatchWorktree(paths);
      stateAt(paths, 7);
      const { watches } = runStatus({});
      const watch = watches.find(({ pr }) => pr === 7);
      expect(watch?.worktreePath).toBe(paths.worktreePath);
      expect(watch?.gitTrusted).toBe(true);
    } finally {
      execFileSync(
        'git',
        ['worktree', 'remove', '--force', paths.worktreePath],
        {
          cwd: repo,
        },
      );
      execFileSync('git', ['worktree', 'remove', '--force', linked], {
        cwd: repo,
      });
      execFileSync('git', ['branch', '-D', paths.branch], { cwd: repo });
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // 【補足】上の 'prefers the root with a live worktree…' の逆パターン。メイン側に稼働中の監視、
  // リンク側に古い状態ファイルがある場合もメイン側を採用し、重複して列挙しないこと。
  it('prefers a live main-rooted watch over a stale state file in a linked root', () => {
    commitBase();
    const mainPaths = autofixPrPaths(repo, 7);
    addWatchWorktree(mainPaths);
    stateAt(mainPaths, 7);
    const linked = `${repo}-linked`;
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], {
      cwd: repo,
    });
    try {
      // A stale state file in the linked root, with no worktree there.
      // リンク側のルートに古い状態ファイルがあり、対応する作業ツリーはない。
      stateAt(autofixPrPaths(linked, 7), 7);
      const { watches } = runStatus({ work: false });
      expect(watches).toHaveLength(1);
      expect(watches[0]!.worktreePath).toBe(mainPaths.worktreePath);
      expect(watches[0]!.worktreeExists).toBe(true);
    } finally {
      execFileSync(
        'git',
        ['worktree', 'remove', '--force', mainPaths.worktreePath],
        {
          cwd: repo,
        },
      );
      execFileSync('git', ['worktree', 'remove', '--force', linked], {
        cwd: repo,
      });
      execFileSync('git', ['branch', '-D', mainPaths.branch], { cwd: repo });
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // 【補足】監視用作業ツリーの中（モデルが編集できる領域）に置かれた偽の状態ファイルを監視として列挙しないこと。
  it('does not list a watch forged inside a watch worktree own .qwen/tmp', () => {
    commitBase();
    const host = autofixPrPaths(repo, 3);
    addWatchWorktree(host);
    try {
      // A state file force-added inside the watch worktree's own tree.
      // 監視の作業ツリー内に強制追加された状態ファイル。
      const forged = autofixPrPaths(host.worktreePath, 9);
      stateAt(forged, 9);
      const { watches } = runStatus({ work: false });
      expect(watches.some(({ pr }) => pr === 9)).toBe(false);
    } finally {
      execFileSync(
        'git',
        ['worktree', 'remove', '--force', host.worktreePath],
        {
          cwd: repo,
        },
      );
      execFileSync('git', ['branch', '-D', host.branch], { cwd: repo });
    }
  });

  it('does not read a foreign repository occupying a stale worktree entry', () => {
    commitBase();
    write(7);
    const linked = `${repo}-linked`;
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], {
      cwd: repo,
    });
    // Delete the worktree without prune, then check out an unrelated repo at
    // the same path holding its own watch state.
    // prune せずに作業ツリーを削除し、同じパスに監視状態を持つ無関係なリポジトリを作る。
    // 【補足】git の作業ツリー一覧には古い登録が残るため、そのパスにある別リポジトリの監視を読まないことを確認する。
    rmSync(linked, { recursive: true, force: true });
    execFileSync('git', ['init', '-q', '-b', 'main', linked]);
    stateAt(autofixPrPaths(linked, 9), 9, { repo: 'thing', owner: 'other' });
    try {
      const { watches } = runStatus({ work: false });
      expect(watches.some(({ pr }) => pr === 9)).toBe(false);
      expect(watches.some(({ pr }) => pr === 7)).toBe(true);
    } finally {
      execFileSync('git', ['worktree', 'prune'], { cwd: repo });
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // 【補足】in-place 監視（専用作業ツリーを作らず利用者のチェックアウトで直接作業するモード）の報告を検証する。
  // 監視自身の .qwen/tmp のファイルは「未保存の作業」に数えず、利用者のファイル変更（dirty.txt）は
  // 'it has uncommitted changes' として報告されること。
  it('reports an in-place watch from the checkout the state names', () => {
    commitBase();
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    // The checkout is the clone's main worktree: a .git directory, which
    // the in-place trust check accepts and the watch's own .qwen/tmp files
    // are not the user's work.
    // チェックアウトはクローンのメイン作業ツリーにある。
    // in-place 用の検証は .git ディレクトリを受け付け、監視自身の .qwen/tmp のファイルは利用者の作業に含めない。
    write(7, {
      inPlace: true,
      worktreePath: repo,
      branch: 'main',
      headRefName: 'main',
      lastKnownHeadSha: sha,
    });
    expect(runStatus({}).watches[0]).toMatchObject({
      inPlace: true,
      worktreePath: repo,
      worktreeExists: true,
      gitTrusted: true,
      worktreeWork: null,
    });
    writeFileSync(join(repo, 'dirty.txt'), 'x');
    expect(runStatus({}).watches[0]!.worktreeWork).toBe(
      'it has uncommitted changes',
    );
  });
});
