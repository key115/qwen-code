/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: snapshot.ts の「ベースが古い（stale base）」ヒントのテスト。
// CI チェックが失敗していて、PR ブランチがベースブランチより遅れている（compare API が behind/diverged）場合、
// runSnapshot() はスナップショットに baseBehind: true を付け、修正ラウンドに「まずベースをマージせよ」と伝える。
// - baseIsBehind(): GitHub の compare API を 1 回呼び、エラー時は false（ヒントでラウンドを失敗させない）
// - runSnapshot(): 失敗チェックがあり action が fix のラウンドでだけ compare を呼ぶこと
//   （チェックなし・起動失敗・API 反映待ち・gate モード・resync・競合のみ・コメントのみでは呼ばない）
// gh CLI 呼び出しはモック（mockGh）で、GraphQL 応答（PrData）と compare 応答を順に返して再現する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setGhHost } from '../review/lib/gh.js';
import { baseIsBehind, runSnapshot, type PrData } from './snapshot.js';
import { autofixPrPaths, writeState, type AutofixPrState } from './state.js';

// 【補足】vi.hoisted() はモック用の値を vi.mock() より先に（import の巻き上げ前に）作るための仕組み。
// vi.mock() のファクトリはモジュール読み込み時に実行されるため、通常の const はまだ初期化されていない。
// - mockGh: gh CLI 呼び出し（GraphQL / REST）の代役
// - mocks.root: 監視の作業ルート（一時ディレクトリ）。watchRoot / resolveWatchRoot がこれを返す
// - mocks.stdout: 1 行出力（writeStdoutLine）を捕まえて検証する
// - mocks.remoteRef: プッシュ先ブランチの実際の先端 SHA（null は取得できたが無し、undefined は読めない）
const mockGh = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  root: '',
  stdout: vi.fn((_line: string) => {}),
  remoteRef: vi.fn((): string | null | undefined => null),
}));
vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  gh: mockGh,
  ensureAuthenticated: () => {},
}));
vi.mock('./state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./state.js')>()),
  watchRoot: () => mocks.root,
  resolveWatchRoot: () => mocks.root,
}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));
vi.mock('./worktree.js', () => ({
  remoteRef: mocks.remoteRef,
}));

const HEAD = 'a'.repeat(40);
const NEXT_HEAD = 'b'.repeat(40);
const COMPARE_PATH = `repos/o/r/compare/main...${HEAD}`;

// 【補足】以下はテスト用データのビルダー。
// - state(): 監視の状態ファイルの既定値（PR #7、先端 HEAD）
// - pr(): GraphQL が返す PR 情報（PrData）。contexts に CI チェックの結果を渡す
// - failed(): 失敗した CheckRun 1 件
// - startupFailurePr(): ワークフローが起動すらできなかった（STARTUP_FAILURE）PR
// Contexts 型は PrData の深い位置にある配列型を、インデックスアクセス型（T['a'][number]）と
// NonNullable<T>（null/undefined を除く）で取り出している。
function state(overrides: Partial<AutofixPrState> = {}): AutofixPrState {
  return {
    version: 1,
    sessionId: 's1',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: 7,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat',
    baseRefName: 'main',
    branch: 'qwen-autofix/pr-7',
    worktreePath: '/repo/.qwen/tmp/autofix-pr-7',
    viewer: 'me',
    prAuthor: 'me',
    lastKnownHeadSha: HEAD,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    ...overrides,
  };
}

type Contexts = NonNullable<
  PrData['commits']['nodes'][number]['commit']['statusCheckRollup']
>['contexts']['nodes'];

function pr(overrides: Partial<PrData> = {}, contexts: Contexts = []): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    title: 'A PR',
    url: 'https://github.com/o/r/pull/7',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    author: { login: 'me' },
    commits: {
      nodes: [
        {
          commit: {
            oid: HEAD,
            statusCheckRollup: {
              contexts: { pageInfo: { hasNextPage: false }, nodes: contexts },
            },
          },
        },
      ],
    },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    ...overrides,
  };
}

function failed(name: string): Contexts[number] {
  return {
    __typename: 'CheckRun',
    name,
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    detailsUrl: 'https://github.com/o/r/actions/runs/123/job/1',
    databaseId: 1,
    checkSuite: {
      status: 'COMPLETED',
      app: { databaseId: 15368 },
      workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } },
    },
  };
}

/** A workflow GitHub could not start: a failure with no job and no log. */
// GitHub が開始できなかったワークフロー。
// 失敗は記録されるが、ジョブもログもない。
function startupFailurePr(): PrData {
  const data = pr();
  data.commits.nodes[0]!.commit.checkSuites = {
    pageInfo: { hasPreviousPage: false, startCursor: null },
    nodes: [
      {
        databaseId: 1,
        conclusion: 'STARTUP_FAILURE',
        app: { databaseId: 15368 },
        workflowRun: {
          databaseId: 1,
          url: 'https://github.com/o/r/actions/runs/1',
          event: 'pull_request',
          workflow: { databaseId: 9, name: 'CI' },
        },
      },
    ],
  };
  return data;
}

// 【補足】respond(): 次の gh 呼び出し 1 回分（runSnapshot の GraphQL 取得）に PR データを返させる。
// compareCalls(): これまでの gh 呼び出しのうち compare API へのものだけを数える（呼ばれていないことの検証用）。
const respond = (data: PrData) =>
  mockGh.mockReturnValueOnce(
    JSON.stringify({
      data: { viewer: { login: 'me' }, repository: { pullRequest: data } },
    }),
  );

const compareCalls = () =>
  mockGh.mock.calls.filter((call) =>
    (call as string[]).some((arg) => arg.includes('/compare/')),
  );

describe('baseIsBehind', () => {
  beforeEach(() => {
    mockGh.mockReset();
  });

  // 【補足】compare API を `ベース...先端` の向きで呼び、status が behind / diverged なら true を返すことを確認する。
  it('asks compare for the base against the head, and trusts behind/diverged', () => {
    for (const status of ['behind', 'diverged']) {
      mockGh.mockReturnValueOnce(`${status}\n`);
      expect(baseIsBehind(state(), HEAD)).toBe(true);
      expect(mockGh).toHaveBeenLastCalledWith(
        'api',
        COMPARE_PATH,
        '--jq',
        '.status',
      );
    }
  });

  // 【補足】先端がベースを含む（ahead / identical）ならベースのマージは不要なので false。
  it('answers false for a head that contains its base', () => {
    for (const status of ['ahead', 'identical']) {
      mockGh.mockReturnValueOnce(status);
      expect(baseIsBehind(state(), HEAD)).toBe(false);
    }
  });

  // 【補足】gh がエラー（ネットワークタイムアウト等）を投げても例外を外に出さず false を返すことを確認する。
  it('answers false when GitHub does not answer: a hint never fails a round', () => {
    mockGh.mockImplementationOnce(() => {
      throw new Error('gh: network timeout');
    });
    expect(baseIsBehind(state(), HEAD)).toBe(false);
  });
});

describe('runSnapshot: the stale-base hint', () => {
  let savedHost: string | undefined;
  let savedSession: string | undefined;
  // 【補足】written(): ラウンドが読むスナップショットファイルの内容。printed(): 標準出力の 1 行目（ツール出力）。
  // ヒントは両方に同じく現れる（または現れない）ことを各テストで確認する。
  const paths = () => autofixPrPaths(mocks.root, 7);
  const written = () =>
    JSON.parse(readFileSync(paths().snapshotPath, 'utf8')) as {
      baseBehind?: boolean;
      action: string;
    };
  const printed = () =>
    JSON.parse(mocks.stdout.mock.calls[0]![0] as string) as {
      baseBehind?: boolean;
    };

  // 【補足】毎回一時ルートと状態ファイルを作り、モックと GH_HOST / セッション ID を初期化する。
  // setGhHost(undefined) は gh.ts がモジュール内に保持するホスト指定をリセットする（テスト間の漏れ防止）。
  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-base-behind-'));
    mockGh.mockReset();
    mocks.stdout.mockReset();
    mocks.remoteRef.mockReset();
    mocks.remoteRef.mockReturnValue(null);
    savedHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    setGhHost(undefined);
    savedSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 's1';
    mkdirSync(dirname(paths().statePath), { recursive: true });
    writeState(paths().statePath, state());
  });

  afterEach(() => {
    rmSync(mocks.root, { recursive: true, force: true });
    if (savedHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedHost;
    setGhHost(undefined);
    if (savedSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = savedSession;
  });

  // 【補足】失敗チェックがあり、ブランチがベースと分岐（diverged）していれば compare を 1 回だけ呼び、
  // ファイルと出力行の両方に baseBehind: true が付くことを確認する。
  it('flags a failed check on a behind branch, in the file and on the line', () => {
    respond(pr({}, [failed('Test')]));
    mockGh.mockReturnValueOnce('diverged');
    runSnapshot({ pr: 7 });
    expect(compareCalls()).toHaveLength(1);
    expect(mockGh).toHaveBeenLastCalledWith(
      'api',
      COMPARE_PATH,
      '--jq',
      '.status',
    );
    expect(written().baseBehind).toBe(true);
    expect(printed().baseBehind).toBe(true);
  });

  // 【補足】compare は呼ぶが結果が ahead ならフラグは付けない（プロパティ自体を出さない）ことを確認する。
  it('leaves a head that contains its base unflagged', () => {
    respond(pr({}, [failed('Test')]));
    mockGh.mockReturnValueOnce('ahead');
    runSnapshot({ pr: 7 });
    expect(compareCalls()).toHaveLength(1);
    expect(written().baseBehind).toBeUndefined();
    expect(printed().baseBehind).toBeUndefined();
  });

  // 【補足】compare が失敗してもスナップショットは通常どおり（action: fix）書かれ、フラグだけが付かないことを確認する。
  it('writes the snapshot without the flag when compare fails', () => {
    respond(pr({}, [failed('Test')]));
    mockGh.mockImplementationOnce(() => {
      throw new Error('gh: network timeout');
    });
    runSnapshot({ pr: 7 });
    expect(written().action).toBe('fix');
    expect(written().baseBehind).toBeUndefined();
    expect(printed().baseBehind).toBeUndefined();
  });

  // 【補足】以降は「compare を呼ばない」条件の検証。余計な API 呼び出しを避けるため、
  // 失敗チェックがなければ問い合わせない。
  it('does not ask compare when no check failed', () => {
    respond(pr());
    runSnapshot({ pr: 7 });
    expect(compareCalls()).toHaveLength(0);
    expect(written().baseBehind).toBeUndefined();
  });

  // 【補足】ワークフローが起動失敗（startupFailure）した場合はログがなくベース起因とも言えないため compare しない。
  // イベント自体は ci_failed として記録されていることも確かめ、「失敗がないから呼ばなかった」誤検証を防ぐ。
  it('does not ask compare for a workflow that never started', () => {
    respond(startupFailurePr());
    runSnapshot({ pr: 7 });
    // The failure is really there — only its kind keeps compare away.
    // 実際に失敗はある。
    // 比較の問い合わせを省くのは、その失敗の種類だけが理由。
    const events = (
      JSON.parse(readFileSync(paths().snapshotPath, 'utf8')) as {
        events: Array<{ type: string; startupFailure?: boolean }>;
      }
    ).events;
    expect(events).toEqual([
      expect.objectContaining({ type: 'ci_failed', startupFailure: true }),
    ]);
    expect(compareCalls()).toHaveLength(0);
    expect(written().baseBehind).toBeUndefined();
  });

  // 【補足】リモートの実ブランチはまだ既知の先端（remoteRef = HEAD）を指すのに、API は別の先端（NEXT_HEAD）を返す
  // ＝API の情報が実ブランチとずれている（lagging）場合、action は wait になりチェックを載せないため compare もしない
  // （snapshot.ts の buildSnapshot() の lagging 判定）。
  it('does not ask compare while the API lags the branch', () => {
    mocks.remoteRef.mockReturnValue(HEAD);
    // The checks describe the new head, so only `lagging` keeps them out:
    // without it this snapshot would carry a failed check.
    // チェックは新しい先端のものなので、除外するのは `lagging` の判定だけ。
    // これがなければスナップショットに失敗したチェックが含まれる。
    const laggingPr = pr({ headRefOid: NEXT_HEAD }, [failed('Test')]);
    laggingPr.commits.nodes[0]!.commit.oid = NEXT_HEAD;
    respond(laggingPr);
    runSnapshot({ pr: 7 });
    expect(written().action).toBe('wait');
    expect(compareCalls()).toHaveLength(0);
    expect(written().baseBehind).toBeUndefined();
  });

  // 【補足】gate モード（定期タスクの発火ごとに LLM なしで走る軽量判定）では API 呼び出しを増やさないため compare しない。
  it('never asks compare in gate mode', () => {
    respond(pr({}, [failed('Test')]));
    runSnapshot({ pr: 7, repo: 'o/r', gate: true });
    // The gate really reported the failure — the hint is the round's to
    // compute, not a silence that would pass this test vacuously.
    // ゲートが実際に失敗を報告したことも確かめる。
    // ヒントを計算するのはラウンド側で、ゲートが無反応だっただけでこのテストが通らないようにする。
    const line = JSON.parse(mocks.stdout.mock.calls[0]![0] as string) as {
      events: Array<{ type: string }>;
      baseBehind?: boolean;
    };
    expect(line.events.map((event) => event.type)).toContain('ci_failed');
    expect(line.baseBehind).toBeUndefined();
    expect(compareCalls()).toHaveLength(0);
  });

  // 【補足】他者のプッシュで先端が動いた（remoteRef = NEXT_HEAD で外部プッシュ）ラウンドは action が resync になり、
  // まず同期が先なので、失敗チェックがあっても compare しない。
  it('does not ask compare on a resync round, even with a failed check', () => {
    mocks.remoteRef.mockReturnValue(NEXT_HEAD);
    const moved = pr({ headRefOid: NEXT_HEAD }, [failed('Test')]);
    moved.commits.nodes[0]!.commit.oid = NEXT_HEAD;
    respond(moved);
    runSnapshot({ pr: 7 });
    const snapshot = JSON.parse(readFileSync(paths().snapshotPath, 'utf8')) as {
      action: string;
      baseBehind?: boolean;
      events: Array<{ type: string }>;
    };
    expect(snapshot.action).toBe('resync');
    // Both events are really there: the round is not empty.
    // 両方のイベントが実際に含まれており、ラウンドは空ではない。
    const types = snapshot.events.map((event) => event.type);
    expect(types).toContain('head_moved_externally');
    expect(types).toContain('ci_failed');
    expect(compareCalls()).toHaveLength(0);
    expect(snapshot.baseBehind).toBeUndefined();
  });

  // 【補足】対応項目がマージ競合（CONFLICTING）だけなら、ヒントは CI 失敗向けなので compare しない。
  it('does not ask compare when the only item is a conflict', () => {
    respond(pr({ mergeable: 'CONFLICTING' }));
    runSnapshot({ pr: 7 });
    const snapshot = JSON.parse(readFileSync(paths().snapshotPath, 'utf8')) as {
      action: string;
      baseBehind?: boolean;
      events: Array<{ type: string }>;
    };
    expect(snapshot.action).toBe('fix');
    expect(snapshot.events.map((event) => event.type)).toContain('conflict');
    expect(compareCalls()).toHaveLength(0);
    expect(snapshot.baseBehind).toBeUndefined();
  });

  // 【補足】対応項目が信頼できる（MEMBER の）PR コメントだけの場合も compare しない。
  it('does not ask compare when the only item is a trusted comment', () => {
    respond(
      pr({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            {
              id: 'IC_1',
              author: { __typename: 'User', login: 'alice' },
              authorAssociation: 'MEMBER',
              body: 'please take a look',
              url: 'https://github.com/o/r/pull/7#IC_1',
            },
          ],
        },
      }),
    );
    runSnapshot({ pr: 7 });
    const snapshot = JSON.parse(readFileSync(paths().snapshotPath, 'utf8')) as {
      action: string;
      baseBehind?: boolean;
      events: Array<{ type: string }>;
    };
    expect(snapshot.action).toBe('fix');
    expect(snapshot.events.map((event) => event.type)).toContain(
      'issue_comment',
    );
    expect(compareCalls()).toHaveLength(0);
    expect(snapshot.baseBehind).toBeUndefined();
  });

  // 【補足】監視自身がプッシュした新しい先端（pushedShas に記録済み）は外部プッシュ扱いにならず、
  // compare は古い lastKnownHeadSha ではなく PR の現在の先端（NEXT_HEAD）に対して行うことを確認する。
  it('compares the head the watch itself pushed, not the old known head', () => {
    writeState(
      paths().statePath,
      state({ lastKnownHeadSha: HEAD, pushedShas: [NEXT_HEAD] }),
    );
    // The push target cannot be read; the watch's own pushed head is not
    // someone else's push, and the checks describe the new head.
    // プッシュ先を読み取れない。
    // 監視自身がプッシュした先端は他の人のプッシュではなく、チェックは新しい先端のもの。
    mocks.remoteRef.mockReturnValue(undefined);
    const pushed = pr({ headRefOid: NEXT_HEAD }, [failed('Test')]);
    pushed.commits.nodes[0]!.commit.oid = NEXT_HEAD;
    respond(pushed);
    mockGh.mockReturnValueOnce('behind');
    runSnapshot({ pr: 7 });
    expect(compareCalls()).toHaveLength(1);
    expect(mockGh).toHaveBeenLastCalledWith(
      'api',
      `repos/o/r/compare/main...${NEXT_HEAD}`,
      '--jq',
      '.status',
    );
    expect(written().baseBehind).toBe(true);
  });
});
