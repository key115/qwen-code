/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「修正プッシュ予算（fix budget）」の単体テスト（設計書の第 10 節に対応）。
// autofix-pr は CI が失敗すると修正してプッシュするが、同じチェックが監視自身のプッシュの後も失敗し続けると
// 無限に修正を繰り返しかねない。そこで snapshot.ts の trackFailingChecks() がチェックごとの消費回数（pushes）を
// 状態ファイルの failingChecks に記録し、MAX_CHECK_FIX_PUSHES（3）回に達したら buildSnapshot() が
// ci_failed に exhausted: true を付けて人に任せる。主な検証対象:
//   - trackFailingChecks(): 回数の消費・返却・途中のプッシュの結果照会（resultsOn）・保持件数の上限
//   - buildSnapshot(): exhausted の付与
//   - runSnapshot(): gh をモックした上での状態ファイルへの記録、ロックとの関係、照会回数の上限
//   - commitCheckResults() / readState() / withKnownHead()
// 用語: 「先端（head）」は PR ブランチの先頭コミット、「ラウンド（round）」はスキルの 1 周期。
// H0〜H4 は異なるコミット SHA を表すダミー値。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setGhHost } from '../review/lib/gh.js';
import {
  MAX_CHECK_LOOKUPS,
  buildSnapshot,
  commitCheckResults,
  runSnapshot,
  trackFailingChecks,
  type CheckResult,
  type CheckResults,
  type PrData,
} from './snapshot.js';
import {
  MAX_CHECK_FIX_PUSHES,
  MAX_FAILING_CHECKS,
  MAX_PUSHES,
  autofixPrPaths,
  readState,
  withKnownHead,
  writeState,
  type AutofixPrState,
  type FailingCheck,
} from './state.js';

// 【補足】モックの準備。vi.hoisted() で作った値は、ファイル先頭に巻き上げられる vi.mock() のファクトリから参照できる。
// - gh.js: gh CLI 呼び出し（mockGh）と認証確認を差し替え、ネットワークに出ないようにする。
// - state.js: 監視ルートだけを一時ディレクトリ（mocks.root）に向け、ほかは本物の実装を使う（importOriginal）。
// - stdioHelpers.js: 標準出力を捕捉する。
// - worktree.js: remoteRef（リモートのブランチが指すコミットの読み取り）を差し替え、遅延判定を制御する。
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

const sha = (c: string) => c.repeat(40);
const H0 = sha('a');
const H1 = sha('b');
const H2 = sha('c');
const H3 = sha('d');
const H4 = sha('e');
// 【補足】チェック「Test」の identity（アプリ 15368 = GitHub Actions、ワークフロー 2、トリガー pull_request、名前 Test）。
const TEST = 'run:15368:2:pull_request:Test';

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
    lastKnownHeadSha: H0,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    ...overrides,
  };
}

type Contexts = NonNullable<
  PrData['commits']['nodes'][number]['commit']['statusCheckRollup']
>['contexts']['nodes'];

function pr(head: string, contexts: Contexts = []): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    title: 'A PR',
    url: 'https://github.com/o/r/pull/7',
    headRefOid: head,
    mergeable: 'MERGEABLE',
    author: { login: 'me' },
    commits: {
      nodes: [
        {
          commit: {
            oid: head,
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
  };
}

function checkRun(
  conclusion: string | null,
  extra: {
    name?: string;
    workflow?: number;
    id?: number;
    status?: string;
  } = {},
): Contexts[number] {
  const id = extra.id ?? 100;
  return {
    __typename: 'CheckRun',
    name: extra.name ?? 'Test',
    status: extra.status ?? 'COMPLETED',
    conclusion,
    detailsUrl: `https://github.com/o/r/actions/runs/${id}/job/1`,
    databaseId: id,
    checkSuite: {
      status: 'COMPLETED',
      app: { databaseId: 15368 },
      workflowRun: {
        event: 'pull_request',
        workflow: { databaseId: extra.workflow ?? 2 },
      },
    },
  };
}

function status(state: string): Contexts[number] {
  return {
    __typename: 'StatusContext',
    context: 'ci/jenkins',
    state,
    targetUrl: 'https://ci.example/1',
    createdAt: '2026-10-31T00:00:00Z',
  };
}

// 【補足】failingChecks の 1 件（FailingCheck）を作るヘルパー。head は最後に失敗を確認した先端、
// pushes は消費済みの回数、lastPush は回数を数える起点となる監視自身の直近のプッシュ。
const record = (
  head: string,
  pushes: number,
  lastPush?: string,
): FailingCheck => ({
  identity: TEST,
  check: 'Test',
  head,
  pushes,
  ...(lastPush === undefined ? {} : { lastPush }),
});

// 【補足】trackFailingChecks() 単体の検証。第 3 引数 resultsOn を使うテストでは、
// 「途中のプッシュでそのチェックはどうなったか」を問い合わせるコールバックをスタブ（answers()）で与える。
describe('trackFailingChecks', () => {
  // 【補足】初めて失敗を確認したときは記録だけ作り、回数は消費しない（pushes: 0）。
  it('records a check the first time a round sees it fail, spending nothing', () => {
    expect(trackFailingChecks(pr(H0, [checkRun('FAILURE')]), state())).toEqual([
      record(H0, 0),
    ]);
  });

  // 【補足】監視自身がプッシュした先端で再び失敗するたびに 1 回消費し、同じ先端を何度読んでも追加消費しない。
  it("spends one push per head of the watch's own pushes the check fails on again", () => {
    let watch = state({ failingChecks: [record(H0, 0)] });
    for (const [head, pushes] of [
      [H1, 1],
      [H2, 2],
      [H3, 3],
    ] as const) {
      watch = {
        ...watch,
        lastKnownHeadSha: head,
        pushedShas: [...watch.pushedShas, head],
      };
      const next = trackFailingChecks(pr(head, [checkRun('FAILURE')]), watch);
      expect(next).toEqual([record(head, pushes, head)]);
      // A second read of the same head spends nothing more.
      // 同じ先端をもう一度読んでも追加の回数は消費しない。
      expect(
        trackFailingChecks(pr(head, [checkRun('FAILURE', { id: 101 })]), {
          ...watch,
          failingChecks: next,
        }),
      ).toEqual(next);
      watch = { ...watch, failingChecks: next };
    }
  });

  // 【補足】他者（PR 作者など）がプッシュした先端では回数を返却する（他者の変更で状況が変わったため）。
  it('gives a check its pushes back on a head someone else pushed', () => {
    // With heads it had no result for, which have nothing left to give.
    // 結果が不明だった先端も含む。
    // それらからこれ以上戻せる回数はない。
    const spent = {
      ...record(H1, 2, H1),
      unanswered: [{ sha: H0, pushes: 1 }],
    };
    // Failing there: recorded afresh, counted from the watch's latest push.
    // その先端で失敗していれば新規に記録し、監視の直近のプッシュから数える。
    expect(
      trackFailingChecks(
        pr(H2, [checkRun('TIMED_OUT')]),
        state({ pushedShas: [H0, H1], failingChecks: [spent] }),
      ),
    ).toEqual([record(H2, 0, H1)]);
    // No result there yet: the record stays, with its pushes back.
    // まだ結果がなければ記録を保持し、プッシュできる残り回数を戻す。
    expect(
      trackFailingChecks(
        pr(H2, [checkRun(null, { status: 'IN_PROGRESS' })]),
        state({ pushedShas: [H0, H1], failingChecks: [spent] }),
      ),
    ).toEqual([record(H1, 0, H1)]);
  });

  // 【補足】チェック集計がページ上限で打ち切られていると、未読部分に新しい実行があり得るので記録を変えない。
  it('changes nothing on a rollup cut at the page limit', () => {
    const watch = state({
      pushedShas: [H1, H2, H3],
      failingChecks: [record(H2, 2, H2)],
    });
    // A later run of a check may be on the pages not read.
    // 未読のページに、そのチェックのより新しい実行が載っていることがある。
    const cut = (contexts: Contexts) => {
      const read = pr(H3, contexts);
      read.commits.nodes[0]!.commit.statusCheckRollup!.contexts.pageInfo = {
        hasNextPage: true,
        endCursor: 'next',
      };
      return read;
    };
    for (const contexts of [
      [checkRun('FAILURE')],
      [checkRun('SUCCESS')],
      [checkRun('FAILURE', { name: 'Lint', id: 200 })],
    ]) {
      expect(trackFailingChecks(cut(contexts), watch)).toEqual([
        record(H2, 2, H2),
      ]);
    }
  });

  // 【補足】作者が以前に監視がプッシュした先端へ戻した（ロールバック）場合や、先端を行き来した場合は二重に消費しない。
  // lastPush（起点）より新しい監視のプッシュだけが消費対象になるため。
  it('spends nothing again on a rollback to a head the watch pushed before', () => {
    const pushes = { pushedShas: [H1, H2] };
    // Pushed H1 and H2, both still failing; the author resets to H1.
    // H1 と H2 をプッシュしたがどちらも失敗し、作者が H1 に戻す。
    const back = trackFailingChecks(
      pr(H1, [checkRun('FAILURE')]),
      state({ ...pushes, failingChecks: [record(H2, 2, H2)] }),
    );
    expect(back).toEqual([record(H1, 2, H2)]);
    // To and fro between them spends nothing either.
    // 二つの先端を行き来しても追加の回数は消費しない。
    const forth = trackFailingChecks(
      pr(H2, [checkRun('FAILURE')]),
      state({ ...pushes, failingChecks: back }),
    );
    expect(forth).toEqual([record(H2, 2, H2)]);
    // The watch's next push still counts.
    // 次に監視が行うプッシュは引き続き計上する。
    expect(
      trackFailingChecks(
        pr(H3, [checkRun('FAILURE')]),
        state({ pushedShas: [H1, H2, H3], failingChecks: back }),
      ),
    ).toEqual([record(H3, 3, H3)]);
  });

  /** Answers for the commits `trackFailingChecks` asks about, and the asks. */
  // `trackFailingChecks` が調べる各コミットの応答と、実際の問い合わせを記録する。
  const answers = (by: Record<string, CheckResults | null>) => {
    const asked: string[] = [];
    return {
      asked,
      resultsOn: (sha: string) => {
        asked.push(sha);
        return by[sha] ?? null;
      },
    };
  };
  // 【補足】TEST チェックの結果だけを持つ CheckResults（チェック identity → passed/failed/pending の Map）を作る。
  const results = (result: CheckResult) =>
    new Map([[TEST, result]]) as CheckResults;

  // 【補足】記録した先端と今回の先端の間にある監視自身のプッシュ（H2）の結果を問い合わせ、
  // 成功なら記録をリセット、失敗なら消費、実行中・応答なしなら unanswered に入れて後で再照会することを検証する。
  it("asks what the check ended in on the watch's pushes in between", () => {
    // Pushed H2 to fix it, then H3 for a comment before H2's checks ended.
    // 修正のために H2 をプッシュし、H2 のチェック終了前にコメントに対応して H3 をプッシュした。
    const watch = state({
      pushedShas: [H1, H2, H3],
      failingChecks: [record(H1, 1, H1)],
    });
    const read = (on: CheckResults | null) => {
      const ask = answers({ [H2]: on });
      const next = trackFailingChecks(
        pr(H3, [checkRun('FAILURE')]),
        watch,
        ask.resultsOn,
      );
      expect(ask.asked).toEqual([H2]);
      return next;
    };
    // The fix passed there: that ended the record, so H3 is a first
    // failure again.
    // H2 では修正が成功して記録が終了したので、H3 が再び最初の失敗になる。
    expect(read(results('passed'))).toEqual([record(H3, 0, H3)]);
    // It failed there: both pushes spent.
    // H2 でも失敗したので、両方のプッシュで一回ずつ消費した。
    expect(read(results('failed'))).toEqual([record(H3, 3, H3)]);
    // Still running there, or GitHub not answering: only H3 spends, and
    // H2 is asked about again later.
    // H2 はまだ実行中、または GitHub から応答がない。
    // 消費するのは H3 だけで、H2 は後で再照会する。
    for (const on of [results('pending'), null]) {
      expect(read(on)).toEqual([
        { ...record(H3, 2, H3), unanswered: [{ sha: H2, pushes: 2 }] },
      ]);
    }
    // Not listed while other checks there still run: it may yet come.
    // 他のチェックがまだ進行中で、このチェックは一覧にない。
    // 後で現れる可能性がある。
    expect(
      read(Object.assign(new Map() as CheckResults, { running: true })),
    ).toEqual([{ ...record(H3, 2, H3), unanswered: [{ sha: H2, pushes: 2 }] }]);
    // Cancelled by the next push, or not run there: nothing to come.
    // 次のプッシュでキャンセルされたか、その先端で実行されなかったので、これ以上結果は返ってこない。
    expect(read(new Map())).toEqual([record(H3, 2, H3)]);
  });

  // 【補足】間にプッシュがなければ問い合わせない。先端で結果がない・成功した場合も問い合わせない（無駄な API 呼び出しを避ける）。
  it('asks nothing when the push follows the one it last failed on', () => {
    const ask = answers({});
    expect(
      trackFailingChecks(
        pr(H3, [checkRun('FAILURE')]),
        state({ pushedShas: [H1, H2, H3], failingChecks: [record(H2, 2, H2)] }),
        ask.resultsOn,
      ),
    ).toEqual([record(H3, 3, H3)]);
    // Nor for a check that has no result on the head, or passes there.
    // その先端で結果がないチェックや成功したチェックについても問い合わせない。
    trackFailingChecks(
      pr(H3, [checkRun(null, { status: 'IN_PROGRESS' })]),
      state({ pushedShas: [H1, H2, H3], failingChecks: [record(H1, 1, H1)] }),
      ask.resultsOn,
    );
    expect(ask.asked).toEqual([]);
  });

  // 【補足】途中のプッシュは新しい順に問い合わせ、成功が見つかったらそれより古いものは問い合わせない。
  it('asks about the pushes in between newest first, and none past a pass', () => {
    const between = ['1', '2', '3', '4', '5'].map(sha);
    const watch = state({
      pushedShas: [H1, ...between, H3],
      failingChecks: [record(H1, 0, H1)],
    });
    const failing = Object.fromEntries(
      between.map((s) => [s, results('failed')]),
    );
    let ask = answers(failing);
    expect(
      trackFailingChecks(pr(H3, [checkRun('FAILURE')]), watch, ask.resultsOn),
    ).toEqual([record(H3, 6, H3)]);
    expect(ask.asked).toEqual([...between].reverse());
    ask = answers({ ...failing, [between[3]!]: results('passed') });
    expect(
      trackFailingChecks(pr(H3, [checkRun('FAILURE')]), watch, ask.resultsOn),
    ).toEqual([record(H3, 0, H3)]);
    expect(ask.asked).toEqual([between[4], between[3]]);
  });

  // 【補足】結果不明の先端（unanswered）は新しい方から MAX_PUSHES 件までに制限する（状態ファイルの肥大化防止）。
  it(`keeps the newest ${MAX_PUSHES} heads it had no result for`, () => {
    const between = Array.from({ length: MAX_PUSHES + 1 }, (_, i) =>
      i.toString(16).padStart(2, '0').repeat(20),
    );
    expect(
      trackFailingChecks(
        pr(H3, [checkRun('FAILURE')]),
        state({
          pushedShas: [H1, ...between, H3],
          failingChecks: [record(H1, 0, H1)],
        }),
      ),
    ).toEqual([
      {
        ...record(H3, 1, H3),
        unanswered: between
          .slice(-MAX_PUSHES)
          .map((s) => ({ sha: s, pushes: 1 })),
      },
    ]);
  });

  // 【補足】最後に失敗した先端（H1）で再実行していた場合は、途中のプッシュより先にその先端を問い合わせる。
  it('asks about a re-run on the head it last failed on before the pushes in between', () => {
    const ask = answers({});
    trackFailingChecks(
      pr(H4, [checkRun('FAILURE')]),
      state({
        pushedShas: [H1, H2, H3, H4],
        rerunChecks: [`${TEST}@${H1}@100`],
        failingChecks: [record(H1, 1, H1)],
      }),
      ask.resultsOn,
    );
    expect(ask.asked).toEqual([H1, H3, H2]);
  });

  // 【補足】複数のチェック記録がある場合、各記録の途中の先端（ここでは ci/jenkins の記録の s5・s4）を新しい順に先に、
  // 前回結果不明だった再照会の先端（Test の unanswered の s1）を後に問い合わせることを検証する。
  it("asks about every record's recent heads before the ones asked about again", () => {
    const [s1, s2, s3, s4, s5] = ['1', '2', '3', '4', '5'].map(sha);
    const other = { ...record(s3, 1, s3), identity: 'status:ci/jenkins' };
    const ask = answers({});
    trackFailingChecks(
      pr(H3, [checkRun('FAILURE'), status('FAILURE')]),
      state({
        pushedShas: [s1, s2, s3, s4, s5, H3],
        failingChecks: [
          { ...record(s5, 1, s5), unanswered: [{ sha: s1, pushes: 1 }] },
          other,
        ],
      }),
      ask.resultsOn,
    );
    expect(ask.asked).toEqual([s5, s4, s1]);
  });

  // 【補足】最後に失敗した先端で再実行（rerunChecks）していれば、その後成功したかを問い合わせる。
  // 再実行キーは実行 ID 付き（`@100`）・なしの両形式を受け付ける。保留しただけ（heldChecks）なら問い合わせない。
  it('asks whether a re-run on the head it last failed on passed since', () => {
    const watch = (extra: Partial<AutofixPrState>) =>
      state({
        pushedShas: [H1, H2, H3],
        failingChecks: [record(H2, 2, H2)],
        ...extra,
      });
    const read = (extra: Partial<AutofixPrState>, on: CheckResults | null) => {
      const ask = answers({ [H2]: on });
      return {
        next: trackFailingChecks(
          pr(H3, [checkRun('FAILURE')]),
          watch(extra),
          ask.resultsOn,
        ),
        asked: ask.asked,
      };
    };
    // Re-run on H2 before the push to H3, and passed after the round moved on.
    // H3 へのプッシュ前に H2 で再実行し、ラウンドが先へ進んだ後に成功した。
    for (const extra of [
      { rerunChecks: [`${TEST}@${H2}@100`] },
      { rerunChecks: [`${TEST}@${H2}`] },
    ]) {
      expect(read(extra, results('passed'))).toEqual({
        next: [record(H3, 0, H3)],
        asked: [H2],
      });
      expect(read(extra, results('failed')).next).toEqual([record(H3, 3, H3)]);
    }
    // Not re-run there, or only held for a run still going — which starts
    // on its own head only, and the watch has pushed since: nothing to ask.
    // その先端で再実行していない場合や、進行中の実行のため保留しただけの場合は問い合わせない。
    // 保留した再実行は同じ先端でしか開始できず、監視はその後プッシュしている。
    for (const extra of [
      { rerunChecks: [`${TEST}@${H1}@100`] },
      { heldChecks: [`123:${TEST}@${H2}@100`] },
    ]) {
      expect(read(extra, results('passed'))).toEqual({
        next: [record(H3, 3, H3)],
        asked: [],
      });
    }
  });

  // 【補足】再実行が未完了だった先端は unanswered に残り、次のプッシュ時に再照会され、
  // 後から成功が分かればそれ以降のプッシュ分だけが消費として残ることを検証する。
  it('asks again on the next push about a re-run that had not ended', () => {
    const rerun = { rerunChecks: [`${TEST}@${H2}@100`] };
    // H2's re-run is still going (or GitHub does not answer) when H3 fails.
    // H3 で失敗した時点では、H2 の再実行はまだ進行中か、GitHub が応答していない。
    for (const on of [results('pending'), null]) {
      const ask = answers({ [H2]: on });
      expect(
        trackFailingChecks(
          pr(H3, [checkRun('FAILURE')]),
          state({
            ...rerun,
            pushedShas: [H1, H2, H3],
            failingChecks: [record(H2, 2, H2)],
          }),
          ask.resultsOn,
        ),
      ).toEqual([
        { ...record(H3, 3, H3), unanswered: [{ sha: H2, pushes: 3 }] },
      ]);
    }
    const spent = {
      ...record(H3, 3, H3),
      unanswered: [{ sha: H2, pushes: 3 }],
    };
    const next = (on: CheckResults | null) => {
      const ask = answers({ [H2]: on });
      const read = trackFailingChecks(
        pr(H4, [checkRun('FAILURE')]),
        state({ pushedShas: [H1, H2, H3, H4], failingChecks: [spent] }),
        ask.resultsOn,
      );
      expect(ask.asked).toEqual([H2]);
      return read;
    };
    // It passed later: H3 was a first failure again, and H4 spends one.
    // その後成功したので、H3 が再び最初の失敗となり、H4 が一回消費する。
    expect(next(results('passed'))).toEqual([record(H4, 1, H4)]);
    // It failed again, or ended with no result: spent already, nothing
    // more.
    // 再び失敗したか、結果なしで終了した。
    // すでに計上済みなので追加消費はない。
    for (const on of [results('failed'), new Map() as CheckResults]) {
      expect(next(on)).toEqual([record(H4, 4, H4)]);
    }
    // Still no result: asked again on the push after.
    // まだ結果がないため、次のプッシュで再照会する。
    for (const on of [results('pending'), null]) {
      expect(next(on)).toEqual([
        { ...record(H4, 4, H4), unanswered: [{ sha: H2, pushes: 3 }] },
      ]);
    }
  });

  // 【補足】後から成功が判明した先端が複数あり得るとき、最も新しい成功の先端から数え直すこと。
  it('counts from the newest head a late pass was found on', () => {
    // A fix pushed as H1 had no result when H2 failed, nor did a re-run
    // on H2 when H3 failed; H1 passed after all.
    // H2 が失敗した時点で H1 としてプッシュした修正の結果は不明だった。
    // H3 が失敗した時点では H2 の再実行の結果も不明だったが、最終的に H1 は成功した。
    const ask = answers({ [H1]: results('passed'), [H2]: results('pending') });
    expect(
      trackFailingChecks(
        pr(H4, [checkRun('FAILURE')]),
        state({
          pushedShas: [H0, H1, H2, H3, H4],
          failingChecks: [
            {
              ...record(H3, 2, H3),
              unanswered: [
                { sha: H1, pushes: 1 },
                { sha: H2, pushes: 2 },
              ],
            },
          ],
        }),
        ask.resultsOn,
      ),
    ).toEqual([
      // H2 a first failure again, H3 and H4 one each; H2's re-run counts
      // from H3 should it pass.
      // H2 が再び最初の失敗となり、H3 と H4 は一回ずつ消費する。
      // H2 の再実行が成功した場合は H3 から数え直す。
      { ...record(H4, 2, H4), unanswered: [{ sha: H2, pushes: 1 }] },
    ]);
    expect(ask.asked).toEqual([H2, H1]);
    // H2's re-run passed: H3 was a first failure again, and nothing older
    // is asked about or kept.
    // H2 の再実行が成功した。
    // H3 が再び最初の失敗で、それ以前の先端は問い合わせず、記録にも残さない。
    const later = answers({ [H2]: results('passed') });
    expect(
      trackFailingChecks(
        pr(H4, [checkRun('FAILURE')]),
        state({
          pushedShas: [H0, H1, H2, H3, H4],
          failingChecks: [
            {
              ...record(H3, 2, H3),
              unanswered: [
                { sha: H1, pushes: 1 },
                { sha: H2, pushes: 2 },
              ],
            },
          ],
        }),
        later.resultsOn,
      ),
    ).toEqual([record(H4, 1, H4)]);
    expect(later.asked).toEqual([H2]);
  });

  // 【補足】ロールバック後に後から成功が判明した場合も、即座に成功が分かっていた場合と同じ回数になること。
  it('counts a late pass after a rollback as an answer at once would', () => {
    // H1 had no result when H2 failed; the branch goes back to H1, and a
    // round sees it fail there: H1 has its answer.
    // H2 の失敗時点では H1 の結果が不明だった。
    // その後ブランチが H1 に戻り、ラウンドが H1 での失敗を確認したので、H1 の結果が確定した。
    const pushed = { pushedShas: [H0, H1, H2] };
    const back = trackFailingChecks(
      pr(H1, [checkRun('FAILURE')]),
      state({
        ...pushed,
        failingChecks: [
          { ...record(H2, 1, H2), unanswered: [{ sha: H1, pushes: 1 }] },
        ],
      }),
    );
    expect(back).toEqual([record(H1, 1, H2)]);
    // The round re-runs it on H1, and H3 fails before that re-run ends.
    // ラウンドが H1 で再実行し、それが終わる前に H3 が失敗する。
    const rerun = { rerunChecks: [`${TEST}@${H1}@100`] };
    const after = trackFailingChecks(
      pr(H3, [checkRun('FAILURE')]),
      state({
        ...rerun,
        pushedShas: [H0, H1, H2, H3],
        failingChecks: back,
      }),
      answers({ [H1]: results('pending') }).resultsOn,
    );
    expect(after).toEqual([
      { ...record(H3, 2, H3), unanswered: [{ sha: H1, pushes: 2 }] },
    ]);
    // It passed: H3 was a first failure again, and H4 spends one — as had
    // the pass been known at H3.
    // 再実行が成功した。
    // H3 時点ですでに成功を把握していた場合と同様に、H3 が再び最初の失敗となり、H4 が一回消費する。
    expect(
      trackFailingChecks(
        pr(H4, [checkRun('FAILURE')]),
        state({ pushedShas: [H0, H1, H2, H3, H4], failingChecks: after }),
        answers({ [H1]: results('passed') }).resultsOn,
      ),
    ).toEqual([record(H4, 1, H4)]);
    expect(
      trackFailingChecks(
        pr(H3, [checkRun('FAILURE')]),
        state({ ...rerun, pushedShas: [H0, H1, H2, H3], failingChecks: back }),
        answers({ [H1]: results('passed') }).resultsOn,
      ),
    ).toEqual([record(H3, 0, H3)]);
  });

  // 【補足】上限まで消費したチェックでも、他者のプッシュ後は回数が 0 に戻ること。
  it("gives a spent check back after someone else's push", () => {
    const watch = state({
      pushedShas: [H1, H2, H3],
      failingChecks: [record(H3, MAX_CHECK_FIX_PUSHES, H3)],
    });
    // The author pushes; a round reads it while CI runs.
    // 作者がプッシュし、CI の実行中にラウンドがその先端を読む。
    const read = trackFailingChecks(pr(sha('f'), []), watch);
    expect(read).toEqual([record(H3, 0, H3)]);
    // Failing on the watch's next push spends one push, not the fourth.
    // 監視が次にプッシュして失敗したら、四回目ではなく一回目の消費になる。
    expect(
      trackFailingChecks(pr(H4, [checkRun('FAILURE')]), {
        ...watch,
        pushedShas: [H1, H2, H3, H4],
        failingChecks: read,
      }),
    ).toEqual([record(H4, 1, H4)]);
  });

  // 【補足】他者の先端で初めて失敗を見たチェックは、監視の直近のプッシュ（H1）を起点（lastPush）にする。
  it("counts a check first seen on someone else's head from the watch's latest push", () => {
    const watch = state({ pushedShas: [H1] });
    const first = trackFailingChecks(pr(H2, [checkRun('FAILURE')]), watch);
    expect(first).toEqual([record(H2, 0, H1)]);
    // A return to that push is no new one.
    // そのプッシュに戻っても新しいプッシュとは数えない。
    expect(
      trackFailingChecks(pr(H1, [checkRun('FAILURE')]), {
        ...watch,
        failingChecks: first,
      }),
    ).toEqual([record(H1, 0, H1)]);
  });

  // 【補足】監視自身のプッシュで初めて失敗を見たチェックは、そのプッシュを起点にする。
  it("starts a check first seen on the watch's own push from that push", () => {
    const first = trackFailingChecks(
      pr(H1, [checkRun('FAILURE')]),
      state({ pushedShas: [H1] }),
    );
    expect(first).toEqual([record(H1, 0, H1)]);
    expect(
      trackFailingChecks(
        pr(H2, [checkRun('FAILURE')]),
        state({ pushedShas: [H1, H2], failingChecks: first }),
      ),
    ).toEqual([record(H2, 1, H2)]);
  });

  // 【補足】記録を終了するのは成功（SUCCESS/NEUTRAL）を見たときだけ。実行中・キャンセル・スキップ・未掲載では変えない。
  it('ends the record on a pass, and only on a pass', () => {
    const watch = state({
      lastKnownHeadSha: H1,
      pushedShas: [H1],
      failingChecks: [record(H0, 2)],
    });
    for (const conclusion of ['SUCCESS', 'NEUTRAL']) {
      expect(trackFailingChecks(pr(H1, [checkRun(conclusion)]), watch)).toEqual(
        [],
      );
    }
    // Still running, cancelled, skipped or absent: nothing is known of it.
    // 実行中、キャンセル、スキップ、未掲載のいずれでも、チェックの成否は分からない。
    for (const contexts of [
      [checkRun(null, { status: 'IN_PROGRESS' })],
      [checkRun('CANCELLED')],
      [checkRun('SKIPPED')],
      [],
    ]) {
      expect(trackFailingChecks(pr(H1, contexts), watch)).toEqual([
        record(H0, 2),
      ]);
    }
    // On the head it last failed on, a re-run still going changes nothing.
    // 最後に失敗した先端での再実行がまだ進行中なら、記録は変わらない。
    expect(
      trackFailingChecks(
        pr(H1, [checkRun(null, { status: 'QUEUED' })]),
        state({ pushedShas: [H1], failingChecks: [record(H1, 2, H1)] }),
      ),
    ).toEqual([record(H1, 2, H1)]);
  });

  // 【補足】同じチェックの最新の実行（databaseId が大きい方）で判定するので、再実行で成功すれば記録が終わる。
  it('follows the latest run of a check, so a re-run that passed ends it', () => {
    expect(
      trackFailingChecks(
        pr(H1, [
          checkRun('FAILURE', { id: 100 }),
          checkRun('SUCCESS', { id: 101 }),
        ]),
        state({ pushedShas: [H1], failingChecks: [record(H0, 2)] }),
      ),
    ).toEqual([]);
  });

  // 【補足】同名でもワークフローが違えば別チェック（identity が異なる）として回数を管理する。
  it('keeps checks of the same name in two workflows apart', () => {
    const next = trackFailingChecks(
      pr(H1, [
        checkRun('FAILURE', { workflow: 2 }),
        checkRun('SUCCESS', { workflow: 3, id: 200 }),
      ]),
      state({
        pushedShas: [H1],
        failingChecks: [
          record(H0, 1),
          { ...record(H0, 1), identity: 'run:15368:3:pull_request:Test' },
        ],
      }),
    );
    expect(next).toEqual([record(H1, 2, H1)]);
  });

  // 【補足】コミットステータス（StatusContext）は `status:<context>` を identity として同様に数える。
  // FAILURE/ERROR は失敗、PENDING は変化なし、SUCCESS で記録終了。
  it('counts a commit status by its context', () => {
    const watch = state({
      pushedShas: [H1],
      failingChecks: [
        {
          identity: 'status:ci/jenkins',
          check: 'ci/jenkins',
          head: H0,
          pushes: 0,
        },
      ],
    });
    for (const failing of ['FAILURE', 'ERROR']) {
      expect(trackFailingChecks(pr(H1, [status(failing)]), watch)).toEqual([
        {
          identity: 'status:ci/jenkins',
          check: 'ci/jenkins',
          head: H1,
          pushes: 1,
          lastPush: H1,
        },
      ]);
    }
    expect(trackFailingChecks(pr(H1, [status('PENDING')]), watch)).toEqual(
      watch.failingChecks,
    );
    expect(trackFailingChecks(pr(H1, [status('SUCCESS')]), watch)).toEqual([]);
  });

  // 【補足】PR が閉じている、または集計が別コミットのものなら記録を変えない。
  it('changes nothing for a closed PR or a rollup of another commit', () => {
    const watch = state({ pushedShas: [H1], failingChecks: [record(H0, 1)] });
    const merged = {
      ...pr(H1, [checkRun('FAILURE')]),
      state: 'MERGED' as const,
    };
    expect(trackFailingChecks(merged, watch)).toEqual([record(H0, 1)]);
    const stale = pr(H1, [checkRun('SUCCESS')]);
    stale.commits.nodes[0]!.commit.oid = H0;
    expect(trackFailingChecks(stale, watch)).toEqual([record(H0, 1)]);
  });

  // 【補足】記録は MAX_FAILING_CHECKS（100）件まで。超えたら最も長く更新されていない記録から捨て、
  // 今回更新した記録は末尾へ移る（LRU に近い管理）。
  it('drops the records no read changed for longest', () => {
    const many = [
      record(H0, 1),
      ...Array.from({ length: MAX_FAILING_CHECKS - 1 }, (_, i) => ({
        ...record(H0, 0),
        identity: `status:old-${i}`,
        check: `old-${i}`,
      })),
    ];
    const next = trackFailingChecks(
      pr(H1, [checkRun('FAILURE'), status('FAILURE')]),
      state({ pushedShas: [H1], failingChecks: many }),
    );
    expect(next).toHaveLength(MAX_FAILING_CHECKS);
    // The check failing now, spent again, outlives the oldest stale one.
    // 現在失敗中で再び一回消費したチェックは残り、更新されていない最古の記録が先に消える。
    expect(next.at(-2)).toEqual(record(H1, 2, H1));
    expect(next.at(-1)).toMatchObject({
      identity: 'status:ci/jenkins',
      pushes: 0,
    });
    expect(next.some((r) => r.identity === 'status:old-0')).toBe(false);
  });

  // 【補足】今回の読み取りで変化しなかった記録は並び順も変えない（不要な状態ファイルの書き換えを避ける）。
  it('keeps a record a read leaves as it was in its place', () => {
    // Test fails again on the head it last failed on; ci/jenkins, later in
    // the list, is still running there.
    // Test は前回失敗した先端で再び失敗する。
    // リスト後方の ci/jenkins は同じ先端でまだ実行中。
    const watch = state({
      pushedShas: [H1],
      failingChecks: [
        record(H1, 1, H1),
        {
          identity: 'status:ci/jenkins',
          check: 'ci/jenkins',
          head: H0,
          pushes: 0,
        },
      ],
    });
    expect(
      trackFailingChecks(
        pr(H1, [checkRun('FAILURE'), status('PENDING')]),
        watch,
      ),
    ).toEqual(watch.failingChecks);
  });

  // 【補足】上限超過時は先頭（最古）が押し出され、新しく追加した記録が末尾に入る。
  it('keeps the most recently added checks', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      ...record(H0, 0),
      identity: `status:old-${i}`,
      check: `old-${i}`,
    }));
    const next = trackFailingChecks(
      pr(H0, [checkRun('FAILURE')]),
      state({ failingChecks: many }),
    );
    expect(next).toHaveLength(100);
    expect(next[0]!.identity).toBe('status:old-1');
    expect(next.at(-1)).toEqual(record(H0, 0));
  });
});

// 【補足】buildSnapshot() が failingChecks の消費回数を見て ci_failed に exhausted: true を付けるかを検証する。
// exhausted が付いたチェックは、スキルが再修正せず人に任せる。
describe('buildSnapshot: the fix budget of a check', () => {
  it(`offers a check for a fix until ${MAX_CHECK_FIX_PUSHES} pushes left it red, then as spent`, () => {
    const at = (pushes: number) =>
      buildSnapshot(
        pr(H3, [checkRun('FAILURE')]),
        state({
          lastKnownHeadSha: H3,
          pushedShas: [H1, H2, H3],
          failingChecks: [record(H3, pushes)],
        }),
      ).events;
    expect(at(MAX_CHECK_FIX_PUSHES - 1)).toEqual([
      expect.not.objectContaining({ exhausted: expect.anything() }),
    ]);
    expect(at(MAX_CHECK_FIX_PUSHES)).toEqual([
      expect.objectContaining({
        type: 'ci_failed',
        check: 'Test',
        key: `Test@${H3}@#100`,
        exhausted: true,
      }),
    ]);
  });

  // 【補足】2 つ失敗していても、上限に達したチェックだけに exhausted を付ける。
  it('marks only the spent check of a round with two failing', () => {
    const events = buildSnapshot(
      pr(H3, [
        checkRun('FAILURE'),
        checkRun('FAILURE', { name: 'Lint', id: 200 }),
      ]),
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        failingChecks: [
          record(H3, MAX_CHECK_FIX_PUSHES, H3),
          {
            ...record(H3, 1, H3),
            identity: 'run:15368:2:pull_request:Lint',
            check: 'Lint',
          },
        ],
      }),
    ).events;
    expect(events).toEqual([
      expect.objectContaining({ check: 'Test', exhausted: true }),
      expect.not.objectContaining({ exhausted: expect.anything() }),
    ]);
    expect(events[1]).toMatchObject({ check: 'Lint' });
  });

  // 【補足】起動失敗（STARTUP_FAILURE）のワークフローには exhausted を付けない（修正プッシュで直す対象ではないため）。
  it('never marks a workflow GitHub could not start, which has no fix to spend', () => {
    const data = pr(H3);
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
    const events = buildSnapshot(
      data,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H3],
        // Its identity, as a record of one would name it.
        // チェックの記録に使われる形式で表した識別情報。
        failingChecks: [
          {
            identity: 'run:15368:9:pull_request:',
            check: 'CI',
            head: H3,
            pushes: MAX_CHECK_FIX_PUSHES,
          },
        ],
      }),
    ).events;
    expect(events).toEqual([
      expect.objectContaining({ type: 'ci_failed', startupFailure: true }),
    ]);
    expect(events[0]).not.toHaveProperty('exhausted');
  });

  // 【補足】上限に達したチェックでも、その先端で対処済み（handledChecks）なら再報告しない。
  it('still answers a spent check once per head: a handled key is quiet', () => {
    const snapshot = buildSnapshot(
      pr(H3, [checkRun('FAILURE')]),
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H3],
        handledChecks: [`Test@${H3}@#100`],
        failingChecks: [record(H3, MAX_CHECK_FIX_PUSHES)],
      }),
    );
    expect(snapshot.action).toBe('wait');
    expect(snapshot.events).toEqual([]);
  });
});

// 【補足】runSnapshot()（`qwen autofix-pr snapshot <pr>` の本体）が実際に状態ファイルへ failingChecks を記録する流れの検証。
// gh はモック（respond() で PR の GraphQL 応答、github() でコミット別のチェック照会にも応答）。
// runSnapshot() はまずロックなしで PR を読み、記録を変える必要があるときだけ withWatchLock() 内で
// 状態を読み直して再計算・書き込みする。その「読み取り中に別ヘルパーが状態を書き換えた」ケースを多く扱う。
// stored() は保存された状態、written() は出力されたスナップショットファイル、
// compareCalls() はベースとの比較（/compare/）API 呼び出しを取り出すヘルパー。
describe('runSnapshot: recording the fix budget', () => {
  let savedHost: string | undefined;
  let savedSession: string | undefined;
  const paths = () => autofixPrPaths(mocks.root, 7);
  const stored = () => readState(paths().statePath)!;
  const written = () =>
    JSON.parse(readFileSync(paths().snapshotPath, 'utf8')) as {
      action: string;
      baseBehind?: boolean;
      truncated?: string[];
      events: Array<{ type: string; exhausted?: boolean }>;
    };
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
  /** What `push` records of a push to `head`. */
  // `push` が `head` へのプッシュについて記録する情報。
  const pushTo = (head: string) => {
    const now = stored();
    writeState(paths().statePath, {
      ...now,
      lastKnownHeadSha: head,
      pushedShas: [...now.pushedShas, head],
      pushCount: (now.pushCount ?? 0) + 1,
    });
  };

  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'autofix-fix-budget-'));
    mockGh.mockReset();
    // The compare of the stale-base hint: the branch contains its base.
    // ベースからの遅れを知らせるための比較。
    // このブランチはベースを取り込み済み。
    mockGh.mockReturnValue('ahead');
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

  // 【補足】一連のシナリオ: 失敗を記録 → 監視のプッシュごとに 1、2 と消費 → 3 回目で exhausted、
  // ベース遅れの確認（compare API）も省略 → 成功で記録終了 → 再び失敗すれば新規記録。
  it(`leaves a check for a person once ${MAX_CHECK_FIX_PUSHES} of the watch's pushes left it red`, () => {
    respond(pr(H0, [checkRun('FAILURE')]));
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([record(H0, 0)]);
    expect(written().events[0]).not.toHaveProperty('exhausted');

    for (const [head, pushes] of [
      [H1, 1],
      [H2, 2],
    ] as const) {
      pushTo(head);
      respond(pr(head, [checkRun('FAILURE')]));
      runSnapshot({ pr: 7 });
      expect(stored().failingChecks).toEqual([record(head, pushes, head)]);
      expect(written().action).toBe('fix');
      expect(written().events[0]).not.toHaveProperty('exhausted');
    }

    pushTo(H3);
    respond(pr(H3, [checkRun('FAILURE')]));
    mockGh.mockClear();
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([
      record(H3, MAX_CHECK_FIX_PUSHES, H3),
    ]);
    expect(written().action).toBe('fix');
    expect(written().events).toEqual([
      expect.objectContaining({ type: 'ci_failed', exhausted: true }),
    ]);
    // A spent check is not fixed this round: no stale-base hint for it.
    // 修正回数を使い切ったチェックは今回のラウンドで修正しないので、ベースからの遅れも通知しない。
    expect(compareCalls()).toHaveLength(0);
    expect(written().baseBehind).toBeUndefined();

    // A pass ends the record; failing again later starts a new one.
    // 成功したら記録を終了し、後で再び失敗したら新しい記録を始める。
    pushTo(H4);
    respond(pr(H4, [checkRun('SUCCESS')]));
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([]);
    pushTo(H0.replace(/a/g, '9'));
    respond(pr(H0.replace(/a/g, '9'), [checkRun('FAILURE', { id: 300 })]));
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([
      record(H0.replace(/a/g, '9'), 0, H0.replace(/a/g, '9')),
    ]);
    expect(written().events[0]).not.toHaveProperty('exhausted');
  });

  // 【補足】記録が変わらなければ状態ファイルに failingChecks を書かない。
  it('writes nothing for a read that changes no record', () => {
    respond(pr(H0, [checkRun('SUCCESS')]));
    runSnapshot({ pr: 7 });
    expect(stored()).not.toHaveProperty('failingChecks');
  });

  // 【補足】API が古い先端を返している（lagging）間は記録しない。
  it('records nothing while the API has not caught up with the branch', () => {
    pushTo(H1);
    // The API still shows the head before the push; the branch is at it.
    // API にはまだプッシュ前の先端が表示されるが、ブランチはプッシュ先のコミットを指す。
    mocks.remoteRef.mockReturnValue(H1);
    respond(pr(H0, [checkRun('FAILURE')]));
    runSnapshot({ pr: 7 });
    expect(stored()).not.toHaveProperty('failingChecks');
    expect(written()).toMatchObject({ action: 'wait', events: [] });
  });

  /** Held by a live helper: this very process, under another token. */
  // ロックは実行中のヘルパーが保持している。
  // このプロセス自身だが、異なるトークンを使っている。
  const holdLock = () => {
    const lock = paths().lockPath;
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, ns: null, at: Date.now(), id: 'x' }),
    );
  };

  // 【補足】監視が知る先端と異なる先端の読み取りからは記録しない。その場合は記録の変更がないのでロックも取らず、
  // 別ヘルパーがロック中でも resync を返せる。
  it('records nothing from a read of another head than the one the watch knows', () => {
    // The watch pushed H1, the API still shows H0, and the branch could not
    // be read: the round is not lagging, but H0 is no push of anyone's now.
    // 監視が H1 をプッシュした後も API は H0 を返し、ブランチの読み取りには失敗した。
    // ラウンドは反映待ちと判定されないが、この時点で誰かが H0 をプッシュしたわけでもない。
    pushTo(H1);
    mocks.remoteRef.mockReturnValue(undefined);
    writeState(paths().statePath, {
      ...stored(),
      failingChecks: [record(H1, 1, H1)],
    });
    respond(pr(H0, [checkRun('FAILURE')]));
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([record(H1, 1, H1)]);
    // Nor does it wait for the lock another helper holds.
    // 別のヘルパーが保持しているロックを待つこともない。
    holdLock();
    respond(pr(H0, [checkRun('FAILURE')]));
    runSnapshot({ pr: 7 });
    expect(written().action).toBe('resync');
  });

  // 【補足】mockImplementationOnce() で「gh 呼び出し中＝PR 読み取り中」に状態ファイルを書き換え、
  // 並行して sync が先端を進めた状況を再現する。ロック内で読み直した状態を基準にするので記録せず resync になる。
  it('records nothing once a sync during the read moved the head the watch knows', () => {
    writeState(paths().statePath, state({ failingChecks: [record(H0, 0)] }));
    mockGh.mockImplementationOnce(() => {
      // `sync` adopts someone else's push while the PR is being read.
      // PR を読んでいる間に、`sync` が別の人のプッシュを取り込む。
      writeState(paths().statePath, { ...stored(), lastKnownHeadSha: H2 });
      return JSON.stringify({
        data: {
          viewer: { login: 'me' },
          repository: { pullRequest: pr(H0, [checkRun('SUCCESS')]) },
        },
      });
    });
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([record(H0, 0)]);
    // The round is built from the state re-read under the lock.
    // ロック内で再読した状態を使ってラウンドを構築する。
    expect(written().action).toBe('resync');
  });

  // 【補足】読み取り中に別ヘルパーが失敗を対処済み・記録済みにした場合、ロック内の再読結果から周期を組み立て、
  // 対処済みの失敗を再提示しない（action: 'wait'）。
  it('builds the round from the state re-read under the lock when that read changes nothing', () => {
    mockGh.mockImplementationOnce(() => {
      // A helper answers the failure, and a read records it, while the PR
      // is being read.
      // PR の読み取り中にヘルパーが失敗に対処し、別の読み取りがその失敗を記録する。
      writeState(paths().statePath, {
        ...stored(),
        handledChecks: [`Test@${H0}@#100`],
        failingChecks: [record(H0, 0)],
      });
      return JSON.stringify({
        data: {
          viewer: { login: 'me' },
          repository: { pullRequest: pr(H0, [checkRun('FAILURE')]) },
        },
      });
    });
    runSnapshot({ pr: 7 });
    expect(written()).toMatchObject({ action: 'wait', events: [] });
  });

  // 【補足】commitCheckResults()（特定コミットのチェック結果の照会）の検証。ページ上限まで続く集計は null（結果不明）、
  // 複数ページは after カーソルで続きを読み最新の実行を採用、コミットでない・集計なしは空の Map。
  it('takes a rollup cut at the page limit for no answer', () => {
    // Every page says there is another.
    // どのページも次のページがあることを示す。
    mockGh.mockImplementation(() =>
      JSON.stringify({
        data: {
          repository: {
            object: {
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: true, endCursor: 'next' },
                  nodes: [checkRun('FAILURE')],
                },
              },
            },
          },
        },
      }),
    );
    expect(commitCheckResults({ owner: 'o', repo: 'r' }, H2)).toBeNull();
    // Two pages, the second the last: both read, the latest run counts.
    // 二ページあり、二ページ目が最後。
    // 両方を読み、最新の実行を採用する。
    mockGh.mockReset();
    const page = (nodes: Contexts, next: string | null) =>
      JSON.stringify({
        data: {
          repository: {
            object: {
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: next !== null, endCursor: next },
                  nodes,
                },
              },
            },
          },
        },
      });
    mockGh
      .mockReturnValueOnce(page([checkRun('FAILURE', { id: 1 })], 'p2'))
      .mockReturnValueOnce(page([checkRun('SUCCESS', { id: 2 })], null));
    expect(commitCheckResults({ owner: 'o', repo: 'r' }, H2)).toEqual(
      new Map([[TEST, 'passed']]),
    );
    expect(mockGh.mock.calls[1]).toContain('after=p2');
    // Not a commit, or no rollup: no result for anything.
    // コミットでないか、チェックの集計がない場合は、どのチェックにも結果がない。
    mockGh.mockReset();
    mockGh.mockReturnValueOnce(
      JSON.stringify({ data: { repository: { object: {} } } }),
    );
    expect(commitCheckResults({ owner: 'o', repo: 'r' }, H2)).toEqual(
      new Map(),
    );
  });

  // 【補足】記録を変える必要があるのに別ヘルパーがロック中なら、何も書かずに拒否する。
  it('refuses, writing nothing, while another helper holds the lock', () => {
    holdLock();
    respond(pr(H0, [checkRun('FAILURE')]));
    expect(() => runSnapshot({ pr: 7 })).toThrow(/another autofix-pr helper/);
    expect(stored()).not.toHaveProperty('failingChecks');
  });

  // 【補足】記録を変えない読み取り（マージ済み・全成功）ならロックを取らないので、ロック中でも応答できる。
  it('leaves the lock alone for a read that changes no record', () => {
    holdLock();
    // Merged, or green: answered as before, whoever holds the lock.
    // マージ済みまたはすべて成功なら、ロックの保持者にかかわらず従来どおり応答する。
    respond({ ...pr(H0, [checkRun('FAILURE')]), state: 'MERGED' });
    runSnapshot({ pr: 7 });
    expect(written().action).toBe('stop');
    respond(pr(H0, [checkRun('SUCCESS')]));
    runSnapshot({ pr: 7 });
    expect(written().action).toBe('wait');
  });

  // 【補足】読み取り中に「その先端は監視のプッシュ」と記録された場合、ロック内で再計算して 1 回消費として記録する。
  it('recomputes under the lock from the state re-read there', () => {
    // The head is known; that the watch pushed it is recorded during the
    // read (by a helper another process of the session ran).
    // 先端は既知。
    // 読み取り中に、同じセッションの別プロセスから実行したヘルパーが、その先端を監視がプッシュしたと記録する。
    writeState(
      paths().statePath,
      state({ lastKnownHeadSha: H1, failingChecks: [record(H0, 0)] }),
    );
    mockGh.mockImplementationOnce(() => {
      writeState(paths().statePath, { ...stored(), pushedShas: [H1] });
      return JSON.stringify({
        data: {
          viewer: { login: 'me' },
          repository: { pullRequest: pr(H1, [checkRun('FAILURE')]) },
        },
      });
    });
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([record(H1, 1, H1)]);
  });

  /** Answers the PR query with `data`, and a commit's checks from `commits`. */
  // PR のクエリには `data` を返し、コミットごとのチェックには `commits` から応答する。
  // 【補足】gh モックの振り分け: クエリに `object(oid:` を含めばコミット別のチェック照会として commits から返し
  // （Error なら throw して API 失敗を再現）、それ以外の graphql は PR 応答、graphql 以外（compare）は 'ahead'。
  // commitQueries() は実際に照会されたコミット SHA を順に取り出す。
  const github = (data: PrData, commits: Record<string, Contexts | Error>) =>
    mockGh.mockImplementation((...args: string[]) => {
      const query = args.find((arg) => arg.startsWith('query=')) ?? '';
      if (!query.includes('object(oid:')) {
        if (args.includes('graphql')) {
          return JSON.stringify({
            data: {
              viewer: { login: 'me' },
              repository: { pullRequest: data },
            },
          });
        }
        return 'ahead';
      }
      const oid = args.find((arg) => arg.startsWith('oid='))!.slice(4);
      const answer = commits[oid];
      if (answer instanceof Error) throw answer;
      return JSON.stringify({
        data: {
          repository: {
            object: {
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false },
                  nodes: answer ?? [],
                },
              },
            },
          },
        },
      });
    });
  const commitQueries = () =>
    mockGh.mock.calls
      .filter((call) =>
        (call as string[]).some((arg) => arg.includes('object(oid:')),
      )
      .map((call) =>
        (call as string[]).find((arg) => arg.startsWith('oid='))!.slice(4),
      );

  // 【補足】途中のプッシュ（H2）について GitHub への照会は 1 回だけ（ロック前に照会し、ロック内では結果を再利用）。
  it("asks GitHub once about the watch's push in between, and counts what it says", () => {
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        failingChecks: [record(H1, 1, H1)],
      }),
    );
    github(pr(H3, [checkRun('FAILURE', { id: 300 })]), {
      [H2]: [checkRun('SUCCESS', { id: 200 })],
    });
    runSnapshot({ pr: 7 });
    // Asked before the lock, and the answer reused under it.
    // ロック取得前に問い合わせ、ロック内ではその回答を再利用する。
    expect(commitQueries()).toEqual([H2]);
    expect(stored().failingChecks).toEqual([record(H3, 0, H3)]);
    expect(written().events[0]).not.toHaveProperty('exhausted');
  });

  // 【補足】1 回の読み取りでのコミット照会は MAX_CHECK_LOOKUPS（4）件まで。超えた分は unanswered に残し次回に回す
  // （API 呼び出し回数と実行時間を抑えるため）。
  it(`asks GitHub about ${MAX_CHECK_LOOKUPS} commits a read at most`, () => {
    const [s1, s2, s3, s4, s5] = ['1', '2', '3', '4', '5'].map(sha);
    const other = (id: string, head: string): FailingCheck => ({
      identity: `run:15368:2:pull_request:${id}`,
      check: id,
      head,
      pushes: 1,
      lastPush: head,
    });
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, s1, s2, s3, s4, s5, H3],
        // Re-run on the heads they last failed on.
        // 各チェックが最後に失敗した先端で再実行する。
        rerunChecks: [
          `run:15368:2:pull_request:B@${s2}@1`,
          `run:15368:2:pull_request:C@${s1}@1`,
        ],
        failingChecks: [record(H1, 0, H1), other('B', s2), other('C', s1)],
      }),
    );
    github(
      pr(H3, [
        checkRun('FAILURE', { id: 300 }),
        checkRun('FAILURE', { name: 'B', id: 301 }),
        checkRun('FAILURE', { name: 'C', id: 302 }),
      ]),
      {},
    );
    runSnapshot({ pr: 7 });
    // Test asks about s5 back to s2, which also answer B's pushes in
    // between and its re-run on s2 (none of them ran there); s1 is past the
    // budget, for Test and for C's re-run there: asked about on the next
    // push.
    // Test は s5 から s2 までさかのぼって問い合わせる。
    // その回答で B の途中のプッシュと s2 での再実行も分かる（いずれの先端でも B は動かなかった）。
    // Test と C の s1 での再実行については照会上限に達したので、次のプッシュで s1 を調べる。
    expect(commitQueries()).toEqual([s5, s4, s3, s2]);
    expect(stored().failingChecks).toEqual([
      { ...record(H3, 1, H3), unanswered: [{ sha: s1, pushes: 1 }] },
      { ...other('B', H3), pushes: 2 },
      { ...other('C', H3), pushes: 2, unanswered: [{ sha: s1, pushes: 2 }] },
    ]);
  });

  // 【補足】照会が失敗（HTTP 502）しても結果不明として unanswered に残し、周期の出力は通常どおり書く。
  it('takes no answer about a commit for no result, and still writes the round', () => {
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        failingChecks: [record(H1, 1, H1)],
      }),
    );
    github(pr(H3, [checkRun('FAILURE', { id: 300 })]), {
      [H2]: new Error('gh: HTTP 502'),
    });
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([
      { ...record(H3, 2, H3), unanswered: [{ sha: H2, pushes: 2 }] },
    ]);
    expect(written().action).toBe('fix');
  });

  // 【補足】trackFailingChecks 単体の同名テストを runSnapshot 経由（gh モック込み）で確認する版。
  it('asks again on the next push about a re-run that had not ended', () => {
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        rerunChecks: [`${TEST}@${H2}@100`],
        failingChecks: [record(H2, 2, H2)],
      }),
    );
    github(pr(H3, [checkRun('FAILURE', { id: 300 })]), {
      [H2]: [checkRun(null, { id: 101, status: 'IN_PROGRESS' })],
    });
    runSnapshot({ pr: 7 });
    expect(written().events[0]).toMatchObject({ exhausted: true });
    // The re-run passes after the round moved on; the watch pushes H4 for
    // a comment, and the check fails there.
    // ラウンドが先へ進んだ後に再実行が成功する。
    // 監視がコメントに対応して H4 をプッシュし、そこでチェックが失敗する。
    pushTo(H4);
    mockGh.mockReset();
    github(pr(H4, [checkRun('FAILURE', { id: 400 })]), {
      [H2]: [checkRun('SUCCESS', { id: 101 })],
    });
    runSnapshot({ pr: 7 });
    expect(commitQueries()).toEqual([H2]);
    expect(stored().failingChecks).toEqual([record(H4, 1, H4)]);
    expect(written().events[0]).not.toHaveProperty('exhausted');
  });

  // 【補足】先端のチェック集計が打ち切られていれば記録も照会もせず、truncated に 'checks' を出す。
  it('records nothing from a head rollup cut at the page limit', () => {
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        failingChecks: [record(H2, 2, H2)],
      }),
    );
    for (const conclusion of ['FAILURE', 'SUCCESS']) {
      // Every page of the head's checks says there is another.
      // 先端のチェックをどのページまで読んでも、次のページがあると返る。
      const read = pr(H3, [checkRun(conclusion, { id: 300 })]);
      read.commits.nodes[0]!.commit.statusCheckRollup!.contexts.pageInfo = {
        hasNextPage: true,
        endCursor: 'next',
      };
      mockGh.mockReset();
      github(read, {});
      runSnapshot({ pr: 7 });
      expect(written().truncated).toContain('checks');
      expect(stored().failingChecks).toEqual([record(H2, 2, H2)]);
      expect(commitQueries()).toEqual([]);
    }
  });

  // 【補足】再実行を依頼したが GitHub の一覧にまだ載っていない（元の実行 150 が最新のまま）場合は、
  // 失敗とは扱わず「これから来る」結果不明として unanswered に残すことを検証する。
  it('takes a re-run GitHub has not listed yet for one still to come', () => {
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        // Re-run on H2 after its check run 150.
        // H2 のチェック実行 150 の後に再実行した。
        rerunChecks: [`${TEST}@${H2}@150`],
        failingChecks: [record(H2, 2, H2)],
      }),
    );
    // GitHub still lists the run that was re-run as the latest.
    // GitHub では再実行の対象になった元の実行がまだ最新として表示される。
    github(pr(H3, [checkRun('FAILURE', { id: 300 })]), {
      [H2]: [checkRun('FAILURE', { id: 150 })],
    });
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([
      { ...record(H3, 3, H3), unanswered: [{ sha: H2, pushes: 3 }] },
    ]);
    // The re-run passed.
    // 再実行は成功した。
    pushTo(H4);
    mockGh.mockReset();
    github(pr(H4, [checkRun('FAILURE', { id: 400 })]), {
      [H2]: [
        checkRun('FAILURE', { id: 150 }),
        checkRun('SUCCESS', { id: 151 }),
      ],
    });
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([record(H4, 1, H4)]);
  });

  // 【補足】保留しただけの再実行（heldChecks）は、その後プッシュされた時点で開始されないので、
  // 「この実行 ID 以下は古い」という下限（floor）として使わない。H2 の失敗 150 はそのまま失敗として数える。
  it('takes no floor from a re-run only held, which a push has left behind', () => {
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        // Held on H2 for a run still going after its check run 150; the
        // watch pushed H3 before it started.
        // H2 のチェック実行 150 の後も実行全体が進行中だったため、再実行を保留した。
        // それが始まる前に監視が H3 をプッシュした。
        heldChecks: [`5:${TEST}@${H2}@150`],
        failingChecks: [record(H1, 1, H1)],
      }),
    );
    github(pr(H3, [checkRun('FAILURE', { id: 300 })]), {
      [H2]: [checkRun('FAILURE', { id: 150 })],
    });
    runSnapshot({ pr: 7 });
    expect(stored().failingChecks).toEqual([record(H3, 3, H3)]);
  });

  // 【補足】commitCheckResults() が「まだ実行中（pending / running: true）」と「結果なしで終了（キャンセル・
  // スキップ・STALE、空の Map）」を区別することを検証する。前者は再照会、後者はもう結果が来ないと判断される。
  it('tells a commit whose check still runs from one where it ended with no result', () => {
    const answer = (nodes: Contexts) => {
      mockGh.mockReset();
      mockGh.mockReturnValueOnce(
        JSON.stringify({
          data: {
            repository: {
              object: {
                statusCheckRollup: {
                  contexts: { pageInfo: { hasNextPage: false }, nodes },
                },
              },
            },
          },
        }),
      );
      return commitCheckResults({ owner: 'o', repo: 'r' }, H2);
    };
    expect(answer([checkRun(null, { status: 'QUEUED' })])).toEqual(
      new Map([[TEST, 'pending']]),
    );
    // Another check still runs there: one not listed may yet come.
    // その先端で別のチェックがまだ実行中なので、一覧にないチェックも後で出てくる可能性がある。
    const running = answer([
      checkRun('SUCCESS', { name: 'Lint', id: 4 }),
      checkRun(null, { name: 'Build', id: 5, status: 'IN_PROGRESS' }),
    ]);
    expect(running?.get(TEST)).toBeUndefined();
    expect(running?.running).toBe(true);
    expect(
      answer([checkRun('SUCCESS', { name: 'Lint', id: 4 })])?.running,
    ).toBe(false);
    expect(answer([status('PENDING')])).toEqual(
      new Map([['status:ci/jenkins', 'pending']]),
    );
    for (const ended of ['CANCELLED', 'SKIPPED', 'STALE']) {
      expect(answer([checkRun(ended)])).toEqual(new Map());
    }
  });

  // 【補足】上限に達したチェックと並んで新しい失敗がある場合は、ベースからの遅れ（baseBehind）の確認を行う。
  it('still hints a stale base for a fresh failure beside a spent check', () => {
    writeState(
      paths().statePath,
      state({
        lastKnownHeadSha: H3,
        pushedShas: [H1, H2, H3],
        failingChecks: [record(H2, MAX_CHECK_FIX_PUSHES - 1, H2)],
      }),
    );
    respond(
      pr(H3, [
        checkRun('FAILURE', { id: 300 }),
        checkRun('FAILURE', { name: 'Lint', id: 301 }),
      ]),
    );
    // The compare: the branch is behind its base.
    // 比較結果では、ブランチはベースより遅れている。
    mockGh.mockReturnValue('behind');
    runSnapshot({ pr: 7 });
    expect(written().events).toEqual([
      expect.objectContaining({ check: 'Test', exhausted: true }),
      expect.not.objectContaining({ exhausted: expect.anything() }),
    ]);
    expect(compareCalls()).toHaveLength(1);
    expect(written().baseBehind).toBe(true);
  });

  // 【補足】読み取り中に別ヘルパーが書いた内容（handledChecks）を、ロック内の再読で取り込み、上書きで消さないこと。
  it('keeps what another helper wrote while the PR was being read', () => {
    const key = `Other@${H0}@#5`;
    mockGh.mockImplementationOnce(() => {
      // A helper records a handled check between this read and the lock.
      // 今回の読み取りとロック取得の間に、ヘルパーがチェックを対処済みとして記録する。
      writeState(paths().statePath, { ...stored(), handledChecks: [key] });
      return JSON.stringify({
        data: {
          viewer: { login: 'me' },
          repository: { pullRequest: pr(H0, [checkRun('FAILURE')]) },
        },
      });
    });
    runSnapshot({ pr: 7 });
    expect(stored()).toMatchObject({
      handledChecks: [key],
      failingChecks: [record(H0, 0)],
    });
  });
});

// 【補足】readState() の failingChecks 検証。既知フィールド以外は捨て、負数・小数・SHA でない値・
// 欠けたフィールドなどの不正な記録があれば `invalid failingChecks` で拒否することを検証する。
describe('readState: failingChecks', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'autofix-fix-budget-state-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the known fields of each record and refuses a malformed one', () => {
    const path = join(root, 'state.json');
    writeState(path, {
      ...state(),
      failingChecks: [
        { ...record(H0, 2), extra: 'x' } as FailingCheck,
        {
          ...record(H1, 1, H1),
          unanswered: [{ sha: H0, pushes: 1, extra: 'x' }],
        } as unknown as FailingCheck,
      ],
    });
    expect(readState(path)!.failingChecks).toEqual([
      record(H0, 2),
      { ...record(H1, 1, H1), unanswered: [{ sha: H0, pushes: 1 }] },
    ]);
    for (const bad of [
      [{ ...record(H0, 1), pushes: -1 }],
      [{ ...record(H0, 1), pushes: 1.5 }],
      [{ ...record(H0, 1), head: 7 }],
      [{ ...record(H0, 1), lastPush: 7 }],
      [{ ...record(H0, 1), head: 'main' }],
      [{ ...record(H0, 1), lastPush: '-x' }],
      [{ ...record(H0, 1), unanswered: 'x' }],
      [{ ...record(H0, 1), unanswered: [null] }],
      [{ ...record(H0, 1), unanswered: [{ sha: 'main', pushes: 1 }] }],
      [{ ...record(H0, 1), unanswered: [{ sha: H1, pushes: -1 }] }],
      [{ ...record(H0, 1), unanswered: [{ sha: H1 }] }],
      'x',
    ]) {
      writeState(path, {
        ...state(),
        failingChecks: bad as unknown as FailingCheck[],
      });
      expect(() => readState(path)).toThrow(/invalid failingChecks/);
    }
  });
});

// 【補足】withKnownHead()（監視が把握する先端を更新した状態を返す関数）の検証。sync.ts・prepare.ts から呼ばれる。
// 他者の先端なら全チェックの回数を返却し、監視自身のプッシュなら回数を保持する。
// また、別の先端を採用したら前の周期のプッシュ証跡 lastPush を消し、同じ先端なら保持する。
describe('withKnownHead', () => {
  const spent = {
    ...record(H2, 2, H2),
    unanswered: [{ sha: H1, pushes: 1 }],
  };
  it("gives every check its pushes back on someone else's head", () => {
    expect(
      withKnownHead(
        state({ pushedShas: [H1, H2], failingChecks: [spent] }),
        H3,
      ),
    ).toMatchObject({
      lastKnownHeadSha: H3,
      failingChecks: [record(H2, 0, H2)],
    });
  });

  it("keeps the count on the watch's own push", () => {
    expect(
      withKnownHead(
        state({ pushedShas: [H1, H2], failingChecks: [spent] }),
        H2,
      ),
    ).toMatchObject({ lastKnownHeadSha: H2, failingChecks: [spent] });
  });

  it('clears lastPush when adopting a different head, and preserves it when head is unchanged', () => {
    const withPush = state({
      lastKnownHeadSha: H2,
      pushedShas: [H1, H2],
      lastPush: { sha: H2, snapshotRoundId: 'round-1' },
    });
    expect(withKnownHead(withPush, H1).lastPush).toBeUndefined();
    expect(withKnownHead(withPush, H3).lastPush).toBeUndefined();
    expect(withKnownHead(withPush, H2).lastPush).toEqual({
      sha: H2,
      snapshotRoundId: 'round-1',
    });
  });
});
