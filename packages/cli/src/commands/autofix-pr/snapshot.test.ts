/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: snapshot.ts の buildSnapshot()（準備済みモードのスナップショット作成）を中心に、
// buildGateSnapshot()・bodyLines()・rerunFrom() を検証する単体テスト。
// buildSnapshot() は GitHub GraphQL から読んだ PR データ（PrData）と状態ファイル（AutofixPrState）から、
// 次の action（stop / resync / fix / wait）と、スキルが対応すべきイベント
// （ci_failed / ci_pending / conflict / review_thread / issue_comment / review / untrusted_comment など）を作る純粋関数。
// ネットワークも git も使わず、下の state() / pr() / comment() / thread() / threads() で
// 入力データを組み立てて結果を比較する。主な観点:
//   - CI の「最新の実行だけで判定」「試行キーによる二重対応の防止」「再実行（rerun）の扱い」
//   - コメントの信頼判定（OWNER/MEMBER/COLLABORATOR/PR 作者/bot と、信頼されない投稿者）
//   - 自分（ツール）の返信に反応しないこと（REPLY_MARKER、postedCommentIds）
//   - 承認レビューに含まれる「保留したチェックリスト」の検出
// 修正プッシュ予算（trackFailingChecks）は snapshot.fix-budget.test.ts で別に検証している。

import { describe, it, expect } from 'vitest';
import {
  bodyLines,
  buildGateSnapshot,
  buildSnapshot,
  rerunFrom,
  type PrData,
} from './snapshot.js';
import {
  REPLY_MARKER,
  type AutofixPrGateCursor,
  type AutofixPrState,
} from './state.js';

const HEAD = 'a'.repeat(40);

// 【補足】テスト用の最小限の状態ファイル。PR #7 を viewer=me（自分が PR 作者）で監視している想定。
// overrides でフィールドを部分的に上書きする（スプレッド構文 `...overrides` は後勝ちで上書きされる）。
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

// 【補足】PrData 型の奥にある「CI チェックの配列」の型を取り出す型レベルの演算。
// `[number]` は配列要素の型、NonNullable<T> は null/undefined を除いた型。
// Java ならネストしたクラス名を書く場面だが、TypeScript では既存の型から部分を抽出できる。
type Contexts = NonNullable<
  PrData['commits']['nodes'][number]['commit']['statusCheckRollup']
>['contexts']['nodes'];

// 【補足】GraphQL の PR 応答を模したテストデータ。既定は OPEN・マージ可能・先端 HEAD で、
// contexts に渡した CI チェックがその先端の statusCheckRollup に入る。各接続（スレッド・レビュー・コメント）は空で、
// pageInfo は「打ち切りなし」になっている。
function pr(overrides: Partial<PrData> = {}, contexts: Contexts = []): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/o/r/pull/7',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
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

// 【補足】コメント（会話・レビュー・スレッド内コメント共通）のテストデータ。
// association は GitHub の authorAssociation（OWNER/MEMBER/COLLABORATOR/CONTRIBUTOR/NONE）で、信頼判定に使われる。
// extra.bot で作者を Bot 型にでき、state はレビューの状態（APPROVED/PENDING など）。
function comment(
  id: string,
  login: string,
  association = 'NONE',
  extra: {
    bot?: boolean;
    body?: string;
    databaseId?: number;
    state?: string;
  } = {},
) {
  return {
    id,
    databaseId: extra.databaseId,
    author: { __typename: extra.bot ? 'Bot' : 'User', login },
    authorAssociation: association,
    body: extra.body ?? `please fix ${id}`,
    url: `https://github.com/o/r/pull/7#${id}`,
    state: extra.state,
  };
}

// 【補足】レビュースレッドのテストデータ。root には先頭コメントの databaseId が入り、返信の宛先（replyTo）になる。
function thread(
  id: string,
  comments: Array<ReturnType<typeof comment>>,
  extra: { isResolved?: boolean; isOutdated?: boolean } = {},
) {
  return {
    id,
    isResolved: extra.isResolved ?? false,
    isOutdated: extra.isOutdated ?? false,
    path: 'src/a.ts',
    line: 3,
    root: {
      nodes: comments
        .slice(0, 1)
        .map(({ databaseId }) => ({ databaseId: databaseId ?? 0 })),
    },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: comments },
  };
}

function threads(...nodes: Array<ReturnType<typeof thread>>) {
  return { reviewThreads: { pageInfo: { hasNextPage: false }, nodes } };
}

describe('buildSnapshot', () => {
  // 【補足】マージ済み・クローズ済みの PR では監視を止める（action: 'stop'）ことを検証する。
  it('stops on a merged or closed PR', () => {
    expect(buildSnapshot(pr({ state: 'MERGED' }), state())).toMatchObject({
      action: 'stop',
      events: [{ type: 'merged' }],
    });
    expect(buildSnapshot(pr({ state: 'CLOSED' }), state())).toMatchObject({
      action: 'stop',
      events: [{ type: 'closed' }],
    });
  });

  // 【補足】ワークフロー定義の誤りなどで GitHub が起動できなかった（STARTUP_FAILURE）ワークフローは
  // チェック実行（CheckRun）を残さないため、checkSuites から拾って ci_failed（startupFailure: true）として報告すること、
  // 一度対処済み（handledChecks）にしたら同じ先端では再報告しないことを検証する。
  it('reports a workflow GitHub could not start, which leaves no check run', () => {
    const data = pr();
    data.commits.nodes[0]!.commit.checkSuites = {
      nodes: [
        {
          databaseId: 89354937468,
          conclusion: 'STARTUP_FAILURE',
          app: { databaseId: 15368 },
          workflowRun: {
            databaseId: 32985578813,
            url: 'https://github.com/o/r/actions/runs/32985578813',
            event: 'pull_request',
            workflow: { databaseId: 176254679, name: 'Qwen Code CI' },
          },
        },
        {
          databaseId: 2,
          conclusion: 'SUCCESS',
          app: { databaseId: 15368 },
          workflowRun: {
            databaseId: 3,
            url: 'https://github.com/o/r/actions/runs/3',
            event: 'pull_request',
            workflow: { databaseId: 4, name: 'Lint' },
          },
        },
      ],
    };
    expect(buildSnapshot(data, state())).toMatchObject({
      action: 'fix',
      events: [
        {
          type: 'ci_failed',
          check: 'Qwen Code CI',
          runId: 32985578813,
          startupFailure: true,
          key: `Qwen Code CI@${HEAD}@#startup:176254679:pull_request`,
        },
      ],
    });
    // Once handled, it is not offered again on the head.
    // 対処済みの項目は、同じ先端では候補に再表示しない。
    expect(
      buildSnapshot(
        data,
        state({
          handledChecks: [
            `Qwen Code CI@${HEAD}@#startup:176254679:pull_request`,
          ],
        }),
      ).action,
    ).toBe('wait');
  });

  // 【補足】bodyLines() はコメント本文を行の配列にし、長い行は断片の配列に折り返す（出力 JSON の可読性のため【推測】）。
  // サロゲートペアの絵文字を途中で切らないこと、改行の有無で結果が区別できることを検証する。
  it('writes a body as its lines, folding a long one without cutting a character', () => {
    const emoji = '😀';
    const long = `${'x'.repeat(1_999)}${emoji}${'y'.repeat(10)}`;
    const lines = bodyLines(`first\n${long}\nlast`);
    expect(lines[0]).toBe('first');
    expect(lines[2]).toBe('last');
    const pieces = lines[1] as string[];
    expect(Array.isArray(pieces)).toBe(true);
    expect(pieces.join('')).toBe(long);
    // The emoji is whole in one piece.
    // 絵文字は分断されず、一つの断片に丸ごと収まる。
    expect(pieces.some((piece) => piece.includes(emoji))).toBe(true);
    // Two bodies that differ by a line break stay apart.
    // 改行の有無が異なる二つの本文を区別できる。
    expect(bodyLines(`${'a'.repeat(2_000)}b`)).not.toEqual(
      bodyLines(`${'a'.repeat(2_000)}\nb`),
    );
  });

  // 【補足】statusCheckRollup が null（チェックが 1 つもない）でも、起動失敗はワークフロー×イベントごとに
  // 最新の実行だけを 1 回報告し、後で成功した実行に置き換わったもの、レビューコメント起因の実行は除くことを検証する。
  it('counts only the latest run of each workflow the code triggered, once, with no rollup at all', () => {
    const suite = (
      databaseId: number,
      conclusion: string,
      event: string,
      workflow = 176254679,
    ) => ({
      databaseId,
      conclusion,
      app: { databaseId: 15368 },
      workflowRun: {
        databaseId: databaseId * 10,
        url: `https://github.com/o/r/actions/runs/${databaseId * 10}`,
        event,
        workflow: { databaseId: workflow, name: `wf-${workflow}` },
      },
    });
    const data = pr();
    // The only workflow cannot start: no check run, no status, no rollup.
    // 唯一のワークフローが開始できない。
    // チェック実行、ステータス、集計のいずれもない。
    data.commits.nodes[0]!.commit.statusCheckRollup = null;
    data.commits.nodes[0]!.commit.checkSuites = {
      nodes: [
        suite(1, 'STARTUP_FAILURE', 'pull_request'),
        suite(2, 'STARTUP_FAILURE', 'pull_request'),
        // Superseded by a later run of the same workflow that started.
        // 同じワークフローの後続の実行が開始したため、そちらの結果に置き換わる。
        suite(3, 'STARTUP_FAILURE', 'push', 7),
        suite(4, 'SUCCESS', 'push', 7),
        // A run for a review comment says nothing of the code.
        // レビューコメントで開始した実行からはコードの状態が分からない。
        suite(5, 'STARTUP_FAILURE', 'pull_request_review_comment', 8),
      ],
    };
    const snap = buildSnapshot(data, state());
    expect(snap.action).toBe('fix');
    expect(snap.events).toEqual([
      {
        type: 'ci_failed',
        check: 'wf-176254679',
        url: 'https://github.com/o/r/actions/runs/20',
        runId: 20,
        startupFailure: true,
        key: `wf-176254679@${HEAD}@#startup:176254679:pull_request`,
      },
    ]);
  });

  // 【補足】ボットのコメントが他コメントへの返信（replyTo あり）なら、スレッドの先頭に見えても依頼として扱わないこと。
  it("takes a bot's comment that answers another for a reply, even as a thread's first", () => {
    // `replyTo` as GraphQL gives it while the parent exists, or as
    // `fetchPrData` sets it from REST once the parent is deleted.
    // 親コメントがある間は GraphQL が返す `replyTo` を、削除後は `fetchPrData` が REST の結果から設定した値を使う。
    const reply = {
      ...comment('PRRC_9', 'review-bot', 'NONE', { bot: true, databaseId: 9 }),
      replyTo: { id: 'PRRC_gone' },
    };
    const snap = buildSnapshot(pr(threads(thread('T9', [reply]))), state());
    expect(snap).toMatchObject({ action: 'wait', events: [] });
  });

  // 【補足】未提出レビューの下書き（PENDING）と、スレッド内のボットの返信は対応対象から除くことを検証する。
  // ボットとツールが互いの返信に応答し続ける無限ループや、信頼されない人がボット経由で指示を通すことを防ぐ。
  it('leaves out draft review comments, and every reply of a bot in a thread', () => {
    const own = {
      ...comment('PRRC_2', 'me', 'OWNER', { databaseId: 2 }),
      body: `Not changed: kept on purpose.\n\n${REPLY_MARKER}`,
    };
    const snap = buildSnapshot(
      pr(
        threads(
          // The viewer's draft of a review not submitted yet.
          // 現在の認証ユーザーがまだ提出していないレビューの下書き。
          thread('T1', [
            comment('PRRC_1', 'me', 'OWNER', {
              databaseId: 1,
              state: 'PENDING',
            }),
          ]),
          // A review bot that answers every reply in its threads.
          // 自分のスレッドの返信すべてに応答するレビューボット。
          thread('T2', [
            comment('PRRC_3', 'review-bot', 'NONE', {
              bot: true,
              databaseId: 3,
            }),
            own,
            comment('PRRC_4', 'review-bot', 'NONE', {
              bot: true,
              databaseId: 4,
            }),
          ]),
          // An untrusted commenter asking the bot to speak for them.
          // 信頼されていない投稿者が、自分の代わりにボットに発言を求めている。
          thread('T3', [
            comment('PRRC_5', 'stranger', 'NONE', { databaseId: 5 }),
            comment('PRRC_6', 'review-bot', 'NONE', {
              bot: true,
              databaseId: 6,
            }),
          ]),
        ),
      ),
      state({ postedCommentIds: [], handledCommentIds: ['PRRC_3'] }),
    );
    const ids = snap.events.flatMap((event) =>
      event.type === 'review_thread'
        ? event.comments.map((c) => c.id)
        : 'id' in event
          ? [event.id]
          : [],
    );
    expect(ids).toEqual(['PRRC_5']);
    // A bot's reply answers someone, even a person; only the comment that
    // opens a thread asks.
    // 人に対するものも含め、ボットの返信は誰かへの応答。
    // 依頼になるのはスレッドを開始したコメントだけ。
    const followUp = buildSnapshot(
      pr(
        threads(
          thread('T4', [
            comment('PRRC_7', 'alice', 'MEMBER', { databaseId: 7 }),
            comment('PRRC_8', 'review-bot', 'NONE', {
              bot: true,
              databaseId: 8,
            }),
          ]),
        ),
      ),
      state(),
    );
    expect(followUp.events).toMatchObject([
      { type: 'review_thread', comments: [{ id: 'PRRC_7' }] },
    ]);
    expect(
      (followUp.events[0] as { comments: unknown[] }).comments,
    ).toHaveLength(1);
  });

  // 【補足】PR タイトルをスナップショットに含めること。スキルが要約をタイトルと同じ言語で書くための手がかりになる。
  it("carries the PR's title, the language the summary is written in", () => {
    expect(buildSnapshot(pr({ title: '修复登录超时' }), state())).toMatchObject(
      { title: '修复登录超时' },
    );
  });

  it('waits when nothing changed', () => {
    expect(buildSnapshot(pr(), state())).toEqual({
      action: 'wait',
      headSha: HEAD,
      isDraft: false,
      url: 'https://github.com/o/r/pull/7',
      events: [],
      truncated: [],
    });
  });

  // 【補足】監視が知らない先端（他者のプッシュ）に変わったら action: 'resync'（作業ツリーの同期が必要）とし、
  // 競合など他のイベントも併せて列挙することを検証する。
  it('resyncs when someone else moved the head, and still lists the rest', () => {
    const moved = 'b'.repeat(40);
    const snap = buildSnapshot(
      pr({
        headRefOid: moved,
        mergeable: 'CONFLICTING',
        commits: { nodes: [] },
      }),
      state(),
    );
    expect(snap.action).toBe('resync');
    expect(snap.events).toEqual([
      { type: 'head_moved_externally', sha: moved },
      { type: 'conflict' },
    ]);
  });

  // 【補足】監視自身がプッシュした SHA（pushedShas）への変化は外部からの移動とみなさないこと。
  it('does not treat its own push as an external move', () => {
    const pushed = 'c'.repeat(40);
    const snap = buildSnapshot(
      pr({ headRefOid: pushed, commits: { nodes: [] } }),
      state({ pushedShas: [pushed] }),
    );
    expect(snap.action).toBe('wait');
  });

  it('asks for a fix on a merge conflict', () => {
    expect(
      buildSnapshot(pr({ mergeable: 'CONFLICTING' }), state()),
    ).toMatchObject({
      action: 'fix',
      events: [{ type: 'conflict' }],
    });
  });

  // 【補足】rerunFrom() は「キー@再実行元の実行 ID」形式の記録を Map に戻す。ジョブ名に改行・U+2028・`@` が
  // 含まれても、最後の `@` で正しく分割できることを検証する。
  it('reads a re-run entry whatever its job name holds', () => {
    for (const name of ['Build', 'Build\nlinux', 'Build\u2028linux', 'B@12']) {
      const key = `run:15368:9:pull_request_review:${name}@${HEAD}`;
      expect(rerunFrom([`${key}@101`])).toEqual(new Map([[key, 101]]));
    }
  });

  // 【補足】レビューで起動するワークフロー（pull_request_review）はレビューのたびに同じ結果で再実行されるため、
  // 実行 ID ではなく「ワークフロー×イベント」単位のキー（`#on:`）で先端ごとに 1 回だけ報告することを検証する。
  // 再実行（rerunChecks）後の失敗は `#rerun:` キーでもう 1 回だけ報告する。
  // コード変更起因（pull_request）の実行は従来どおり実行 ID ごとに新しい試行になる。
  it('reports a failure of a workflow a review starts once per head, however many reviews start it', () => {
    const run = (databaseId: number, event: string): Contexts[number] => ({
      __typename: 'CheckRun',
      databaseId,
      name: 'Gate',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: `https://github.com/o/r/actions/runs/${databaseId}/job/1`,
      checkSuite: {
        status: 'COMPLETED',
        app: { databaseId: 15368 },
        workflowRun: { event, workflow: { databaseId: 9 } },
      },
    });
    const key = `Gate@${HEAD}@#on:9:pull_request_review`;
    expect(
      buildSnapshot(pr({}, [run(100, 'pull_request_review')]), state()),
    ).toMatchObject({
      events: [{ type: 'ci_failed', key }],
    });
    // Handled; a stranger's review then starts it again.
    // 対処済みになった後、第三者のレビューによってワークフローが再び開始する。
    const handled = state({ handledChecks: [key] });
    expect(
      buildSnapshot(
        pr({}, [
          run(100, 'pull_request_review'),
          run(101, 'pull_request_review'),
        ]),
        handled,
      ).action,
    ).toBe('wait');
    // Re-run on this head from run 101: a failure of a later run is the
    // re-run's answer, reported once more, then quiet like the first.
    // この先端で実行 101 を対象に再実行した。
    // 後続の実行の失敗は再実行の結果なので、もう一度報告し、以後は最初の失敗と同様に再報告しない。
    const reran = [`run:15368:9:pull_request_review:Gate@${HEAD}@101`];
    const again = `Gate@${HEAD}@#rerun:9:pull_request_review`;
    const rerun = state({ handledChecks: [key], rerunChecks: reran });
    expect(
      buildSnapshot(pr({}, [run(102, 'pull_request_review')]), rerun).events,
    ).toMatchObject([{ type: 'ci_failed', key: again }]);
    expect(
      buildSnapshot(
        pr({}, [run(103, 'pull_request_review')]),
        state({ handledChecks: [key, again], rerunChecks: reran }),
      ).action,
    ).toBe('wait');
    // The run re-run keeps its key until GitHub lists the re-run: it is
    // neither reported again nor taken for the re-run's answer.
    // GitHub が再実行を一覧に出すまで元の実行は自身のキーを保つ。
    // 再報告も、再実行の結果としての扱いもしない。
    expect(
      buildSnapshot(pr({}, [run(101, 'pull_request_review')]), rerun).action,
    ).toBe('wait');
    // A re-run whose answer was lost leaves it unhandled, under the key
    // the round answers it by.
    // 再実行の応答が失われた場合は、ラウンドが対処するときのキーのまま、未対処として残す。
    expect(
      buildSnapshot(
        pr({}, [run(101, 'pull_request_review')]),
        state({ rerunChecks: reran }),
      ).events,
    ).toMatchObject([{ type: 'ci_failed', key }]);
    // A run the code started is still a new attempt each time.
    // コードに起因して始まった実行は、毎回新しい試行になる。
    expect(
      buildSnapshot(
        pr({}, [run(200, 'pull_request')]),
        state({ handledChecks: [`Gate@${HEAD}@#199`] }),
      ).events,
    ).toMatchObject([{ type: 'ci_failed', key: `Gate@${HEAD}@#200` }]);
  });

  // 【補足】runId（ログ取得や再実行に使う GitHub Actions の実行 ID）は、GitHub Actions アプリ（databaseId 15368）の
  // 当該リポジトリの実行 URL にだけ付けることを検証する。別アプリ・別リポジトリ・似た URL・StatusContext は null。
  // 偽装された URL で他リポジトリの実行を操作させないため。
  it("gives a run id only to a GitHub Actions job of the PR's repository", () => {
    const check = (
      detailsUrl: string,
      workflowRun: boolean,
      databaseId: number,
    ): Contexts[number] => ({
      __typename: 'CheckRun',
      databaseId,
      name: `C${databaseId}`,
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl,
      checkSuite: {
        status: 'COMPLETED',
        app: { databaseId: workflowRun ? 15368 : 99 },
        workflowRun: workflowRun
          ? { event: 'pull_request', workflow: { databaseId: 2 } }
          : null,
      },
    });
    const snap = buildSnapshot(
      pr({}, [
        check('https://github.com/o/r/actions/runs/1/job/9', true, 1),
        // Another app's check, another repository's run, a lookalike.
        // 別アプリのチェック、別リポジトリの実行、似ているだけのもの。
        check('https://github.com/o/r/actions/runs/2/job/9', false, 2),
        check('https://github.com/x/r/actions/runs/3/job/9', true, 3),
        check('https://ci.example/o/r/actions/runs/4/job/9', true, 4),
        {
          __typename: 'StatusContext',
          createdAt: '2026-10-21T00:00:06Z',
          context: 'ci/spoof',
          state: 'FAILURE',
          targetUrl: 'https://github.com/o/r/actions/runs/5/details',
        },
      ]),
      state(),
    );
    expect(
      snap.events.flatMap((event) =>
        event.type === 'ci_failed' ? [[event.check, event.runId]] : [],
      ),
    ).toEqual([
      ['C1', 1],
      ['C2', null],
      ['C3', null],
      ['C4', null],
      ['ci/spoof', null],
    ]);
  });

  // 【補足】失敗（FAILURE/ERROR）は ci_failed、実行中・保留中は ci_pending にまとめ、CANCELLED は報告しないことを検証する。
  // 試行キーは CheckRun なら `名前@先端@#databaseId`、StatusContext なら `名前@先端@作成時刻`。
  it('reports failed checks with their run id and waits on pending ones', () => {
    const snap = buildSnapshot(
      pr({}, [
        {
          __typename: 'CheckRun',
          databaseId: 1,
          name: 'Test ubuntu',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          detailsUrl: 'https://github.com/o/r/actions/runs/123/job/456',
          checkSuite: {
            status: 'COMPLETED',
            app: { databaseId: 15368 },
            workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } },
          },
        },
        {
          __typename: 'CheckRun',
          databaseId: 2,
          name: 'Lint',
          status: 'COMPLETED',
          conclusion: 'CANCELLED',
          detailsUrl: null,
        },
        {
          __typename: 'CheckRun',
          databaseId: 3,
          name: 'Build',
          status: 'IN_PROGRESS',
          conclusion: null,
          detailsUrl: null,
        },
        {
          __typename: 'StatusContext',
          createdAt: '2026-10-21T00:00:06Z',
          context: 'ci/external',
          state: 'ERROR',
          targetUrl: 'https://ci.example.com/1',
        },
        {
          __typename: 'StatusContext',
          createdAt: '2026-10-21T00:00:07Z',
          context: 'ci/slow',
          state: 'PENDING',
          targetUrl: null,
        },
      ]),
      state(),
    );
    expect(snap.action).toBe('fix');
    expect(snap.events).toEqual([
      {
        type: 'ci_failed',
        check: 'Test ubuntu',
        url: 'https://github.com/o/r/actions/runs/123/job/456',
        runId: 123,
        key: `Test ubuntu@${HEAD}@#1`,
      },
      {
        type: 'ci_failed',
        check: 'ci/external',
        url: 'https://ci.example.com/1',
        runId: null,
        key: `ci/external@${HEAD}@2026-10-21T00:00:06Z`,
      },
      { type: 'ci_pending', checks: ['Build', 'ci/slow'] },
    ]);
  });

  // 【補足】プッシュせずに対処済みにした試行（handledChecks）は再報告しないが、新しい試行（実行 6）の失敗や
  // 別の先端の同じキーは報告することを検証する。
  it('skips a failed attempt a round handled without a push, but not a re-run that fails again', () => {
    const run = (databaseId: number): Contexts[number] => ({
      __typename: 'CheckRun',
      databaseId,
      name: 'Test ubuntu',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: `https://github.com/o/r/actions/runs/${databaseId}/job/1`,
      checkSuite: {
        status: 'COMPLETED',
        app: { databaseId: 15368 },
        workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } },
      },
    });
    const handled = state({ handledChecks: [`Test ubuntu@${HEAD}@#5`] });
    expect(buildSnapshot(pr({}, [run(5)]), handled)).toMatchObject({
      action: 'wait',
      events: [],
    });
    expect(buildSnapshot(pr({}, [run(5), run(6)]), handled)).toMatchObject({
      action: 'fix',
      events: [{ type: 'ci_failed', runId: 6, key: `Test ubuntu@${HEAD}@#6` }],
    });
    // The same attempt key on another head says nothing about this one.
    // 同じ試行キーでも、別の先端での結果はこの先端の結果を示さない。
    const otherHead = state({
      handledChecks: [`Test ubuntu@${'b'.repeat(40)}@#5`],
    });
    expect(buildSnapshot(pr({}, [run(5)]), otherHead).action).toBe('fix');
  });

  // 【補足】SKIPPED の実行は「最新の結果」とみなさず、それ以前の失敗が有効なままであることを検証する。
  it('takes no skipped job for the latest run of its check', () => {
    const gate = (
      databaseId: number,
      conclusion: string,
    ): Contexts[number] => ({
      __typename: 'CheckRun',
      databaseId,
      name: 'Gate',
      status: 'COMPLETED',
      conclusion,
      detailsUrl: `https://github.com/o/r/actions/runs/${databaseId}/job/1`,
      checkSuite: {
        status: 'COMPLETED',
        app: { databaseId: 1 },
        workflowRun: {
          event: 'pull_request_review',
          workflow: { databaseId: 9 },
        },
      },
    });
    // A comment review started the workflow again; the job runs on
    // approvals only, so it skipped: the failure before it stands.
    // コメント付きレビューによってワークフローが再び起動したが、ジョブは承認時だけ動くのでスキップされた。
    // 以前の失敗が引き続き有効。
    expect(
      buildSnapshot(
        pr({}, [gate(100, 'FAILURE'), gate(101, 'SKIPPED')]),
        state(),
      ).events,
    ).toMatchObject([{ type: 'ci_failed', check: 'Gate', runId: 100 }]);
    // Whatever order the rollup lists them in.
    // 集計に並ぶ順序にかかわらず同じ。
    expect(
      buildSnapshot(
        pr({}, [gate(101, 'SKIPPED'), gate(100, 'FAILURE')]),
        state(),
      ).events,
    ).toMatchObject([{ type: 'ci_failed', check: 'Gate', runId: 100 }]);
    // A run that did run answers it.
    // 実際にジョブが動いた実行からは結果が分かる。
    expect(
      buildSnapshot(
        pr({}, [
          gate(100, 'FAILURE'),
          gate(101, 'SKIPPED'),
          gate(102, 'SUCCESS'),
        ]),
        state(),
      ).action,
    ).toBe('wait');
  });

  // 【補足】rerun.ts が保留した再実行（deferredRuns / heldChecks）の失敗は、そのワークフロー実行が終わるまで
  // 報告しないこと、ただし保留後に同じ実行で新たに失敗したジョブは報告することを検証する。
  it('leaves out the failures of a deferred re-run until their run has ended', () => {
    const lint = (status: string): Contexts[number] => ({
      __typename: 'CheckRun',
      databaseId: 5,
      name: 'Lint',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: 'https://github.com/o/r/actions/runs/123/job/5',
      checkSuite: {
        status,
        app: { databaseId: 1 },
        workflowRun: { event: 'pull_request', workflow: { databaseId: 2 } },
      },
    });
    // `rerun` deferred it, holding Lint's run 5.
    // `rerun` が再実行を保留し、Lint のチェック実行 5 を保持した。
    const deferred = state({
      deferredRuns: [123],
      heldChecks: [`123:run:1:2:pull_request:Lint@${HEAD}@5`],
    });
    expect(
      buildSnapshot(pr({}, [lint('IN_PROGRESS')]), deferred),
    ).toMatchObject({ action: 'wait', events: [] });
    // A job of the run that failed after the deferral is the round's now.
    // 保留後に同じワークフロー実行で失敗したジョブは、現在のラウンドで扱う。
    expect(
      buildSnapshot(
        pr({}, [
          lint('IN_PROGRESS'),
          {
            ...(lint('IN_PROGRESS') as Extract<
              Contexts[number],
              { __typename: 'CheckRun' }
            >),
            databaseId: 6,
            name: 'Test',
          },
        ]),
        deferred,
      ).events,
    ).toMatchObject([{ type: 'ci_failed', check: 'Test' }]);
    expect(buildSnapshot(pr({}, [lint('IN_PROGRESS')]), state()).action).toBe(
      'fix',
    );
    expect(buildSnapshot(pr({}, [lint('COMPLETED')]), deferred)).toMatchObject({
      action: 'fix',
      events: [{ type: 'ci_failed', check: 'Lint', runId: 123 }],
    });
  });

  // 【補足】プッシュ直後は GitHub API が古い先端を返すことがある。第 3 引数 branchHead（リモートのブランチが実際に指す
  // コミット）が既知の先端と同じなら lagging: true とし、古い先端のチェックや競合を除外してコメントだけ報告する。
  // ブランチが別の SHA を指していれば resync になる。
  it('reads an API that has not caught up with the branch as lag, not a push', () => {
    const pushed = 'b'.repeat(40);
    const failing: Contexts[number] = {
      __typename: 'CheckRun',
      databaseId: 5,
      name: 'Test',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: 'https://github.com/o/r/actions/runs/5/job/1',
    };
    // The watch pushed (or synced to) `pushed`; the API still shows HEAD.
    // 監視が `pushed` をプッシュしたか、そこへ同期した。
    // API はまだ HEAD を返す。
    const watch = state({ lastKnownHeadSha: pushed, pushedShas: [pushed] });
    const stale = pr(
      {
        mergeable: 'CONFLICTING',
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [comment('IC_1', 'bob', 'MEMBER')],
        },
      },
      [failing],
    );
    expect(buildSnapshot(stale, watch, pushed)).toMatchObject({
      action: 'fix',
      headSha: pushed,
      lagging: true,
      events: [{ type: 'issue_comment', id: 'IC_1' }],
    });
    // The branch did move since: someone else pushed.
    // その後、別の人がプッシュしたので、ブランチは実際に移動した。
    expect(buildSnapshot(stale, watch, 'c'.repeat(40)).action).toBe('resync');
    // Even back to a head the watch once pushed: the author rolled back.
    // 作者が履歴を戻したため、以前に監視がプッシュした先端に戻った場合も含む。
    const rolledBack = state({
      lastKnownHeadSha: pushed,
      pushedShas: [HEAD, pushed],
    });
    expect(buildSnapshot(pr(), rolledBack, HEAD).action).toBe('resync');
  });

  // 【補足】マージ競合は、周期が「この先端では人に任せる」と記録する（handledConflictSha）まで報告し続けること。
  it('reports a conflict until a round leaves it for a human on this head', () => {
    const conflicting = pr({ mergeable: 'CONFLICTING' });
    expect(buildSnapshot(conflicting, state()).events).toEqual([
      { type: 'conflict' },
    ]);
    expect(
      buildSnapshot(conflicting, state({ handledConflictSha: HEAD })),
    ).toMatchObject({ action: 'wait', events: [] });
    expect(
      buildSnapshot(conflicting, state({ handledConflictSha: 'b'.repeat(40) }))
        .events,
    ).toEqual([{ type: 'conflict' }]);
  });

  // 【補足】同じチェックの複数の実行は databaseId が最大のもの（最新）だけで判定し、並び順に依存しないこと、
  // ワークフローやトリガー（event）が違えば別のチェックとして扱うことを検証する。
  it('judges each check by its latest run only', () => {
    const run = (
      databaseId: number,
      conclusion: string | null,
      workflow = 1,
      event = 'pull_request',
    ): Contexts[number] => ({
      __typename: 'CheckRun',
      name: 'Test ubuntu',
      status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
      conclusion,
      detailsUrl: `https://github.com/o/r/actions/runs/${databaseId}/job/1`,
      databaseId,
      checkSuite: {
        app: { databaseId: 15368 },
        workflowRun: { event, workflow: { databaseId: workflow } },
      },
    });
    const failures = (contexts: Contexts) =>
      buildSnapshot(pr({}, contexts), state())
        .events.filter((e) => e.type === 'ci_failed')
        .map((e) => (e.type === 'ci_failed' ? e.runId : null));
    // A failure that a re-run turned green, in either order of the rollup.
    // 再実行で成功に転じた失敗。
    // 集計内の順序はどちらでも同じ。
    expect(failures([run(1, 'FAILURE'), run(2, 'SUCCESS')])).toEqual([]);
    expect(failures([run(2, 'SUCCESS'), run(1, 'FAILURE')])).toEqual([]);
    // A green run that a re-run turned red.
    // 成功していたが再実行で失敗に転じた実行。
    expect(failures([run(1, 'SUCCESS'), run(2, 'FAILURE')])).toEqual([2]);
    // A re-run still going: pending, not failed.
    // 再実行はまだ進行中なので、失敗ではなく保留中と扱う。
    expect(
      buildSnapshot(pr({}, [run(1, 'FAILURE'), run(2, null)]), state()).events,
    ).toEqual([{ type: 'ci_pending', checks: ['Test ubuntu'] }]);
    // The same job name in another workflow (even one with the same display
    // name), or on another trigger, is another check.
    // 同じジョブ名でも別のワークフロー（表示名が同じ場合も含む）や別のトリガーなら別のチェック。
    expect(failures([run(1, 'FAILURE'), run(2, 'SUCCESS', 2)])).toEqual([1]);
    expect(
      failures([
        run(1, 'FAILURE'),
        run(2, 'SKIPPED', 1, 'pull_request_review'),
      ]),
    ).toEqual([1]);
  });

  // 【補足】同名でも別アプリ（外部 CI など）のチェックは別物として扱い、片方の成功で他方の失敗を打ち消さないこと。
  it('keeps apart checks of the same name from different apps', () => {
    const external = (
      databaseId: number,
      app: number,
      conclusion: string,
    ): Contexts[number] => ({
      __typename: 'CheckRun',
      name: 'build',
      status: 'COMPLETED',
      conclusion,
      detailsUrl: `https://ci.example.com/${databaseId}`,
      databaseId,
      checkSuite: { app: { databaseId: app }, workflowRun: null },
    });
    const snap = buildSnapshot(
      pr({}, [external(101, 1, 'FAILURE'), external(102, 2, 'SUCCESS')]),
      state(),
    );
    expect(snap.action).toBe('fix');
    expect(snap.events).toEqual([
      {
        type: 'ci_failed',
        check: 'build',
        url: 'https://ci.example.com/101',
        runId: null,
        key: `build@${HEAD}@#101`,
      },
    ]);
    // A later run of the same app's check does replace it.
    // 同じアプリの同じチェックの後続の実行は、前の結果を置き換える。
    expect(
      buildSnapshot(
        pr({}, [external(101, 1, 'FAILURE'), external(103, 1, 'SUCCESS')]),
        state(),
      ).events,
    ).toEqual([]);
  });

  // 【補足】コミットステータス（StatusContext）は createdAt が最も新しい投稿で判定すること。
  it('judges a commit status by its latest post', () => {
    const status = (createdAt: string, state: string): Contexts[number] => ({
      __typename: 'StatusContext',
      context: 'ci/external',
      state,
      targetUrl: null,
      createdAt,
    });
    expect(
      buildSnapshot(
        pr({}, [
          status('2026-10-21T00:00:01Z', 'FAILURE'),
          status('2026-10-21T00:00:02Z', 'SUCCESS'),
        ]),
        state(),
      ).events,
    ).toEqual([]);
  });

  // 【補足】保留中のチェックしかなければ action は 'wait'（修正すべきものはない）。
  it('waits while checks are only pending', () => {
    const snap = buildSnapshot(
      pr({}, [
        {
          __typename: 'CheckRun',
          databaseId: 4,
          name: 'Build',
          status: 'QUEUED',
          conclusion: null,
          detailsUrl: null,
        },
      ]),
      state(),
    );
    expect(snap.action).toBe('wait');
    expect(snap.events).toEqual([{ type: 'ci_pending', checks: ['Build'] }]);
  });

  // 【補足】チェック集計のコミット（oid）が PR の先端と違えば古い情報なので無視すること。
  it('ignores a rollup that belongs to an older commit', () => {
    const data = pr({}, [
      {
        __typename: 'CheckRun',
        databaseId: 5,
        name: 'Test',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        detailsUrl: null,
      },
    ]);
    data.commits.nodes[0].commit.oid = 'd'.repeat(40);
    expect(buildSnapshot(data, state()).events).toEqual([]);
  });

  // 【補足】スレッド内の信頼できる未対応コメントを 1 つの review_thread イベントにまとめ、返信先（replyTo）を
  // スレッド先頭のコメントにすること、信頼されない投稿者のコメントは本文を出さず untrusted_comment にすることを検証する。
  // 本文を出さないのは、第三者のコメントによるプロンプトインジェクションを防ぐため。
  it('groups trusted thread comments and replies to the top-level comment', () => {
    const snap = buildSnapshot(
      pr(
        threads(
          thread('T1', [
            comment('C1', 'alice', 'COLLABORATOR', { databaseId: 11 }),
            comment('C2', 'me', 'NONE', { databaseId: 12 }),
            comment('C3', 'stranger', 'CONTRIBUTOR', { databaseId: 13 }),
          ]),
        ),
      ),
      state({ handledCommentIds: ['C1'] }),
    );
    expect(snap.action).toBe('fix');
    expect(snap.events).toEqual([
      {
        type: 'untrusted_comment',
        id: 'C3',
        author: 'stranger',
        url: 'https://github.com/o/r/pull/7#C3',
      },
      {
        type: 'review_thread',
        threadId: 'T1',
        replyTo: 11,
        path: 'src/a.ts',
        line: 3,
        outdated: false,
        comments: [
          {
            id: 'C2',
            author: 'me',
            trust: 'pr_author',
            body: 'please fix C2',
            url: 'https://github.com/o/r/pull/7#C2',
          },
        ],
      },
    ]);
  });

  // 【補足】authorAssociation と Bot 型から trust（owner/member/collaborator/bot）への対応を検証する。
  it('maps each trusted association', () => {
    const snap = buildSnapshot(
      pr(
        threads(
          thread('T1', [comment('C1', 'a', 'OWNER')]),
          thread('T2', [comment('C2', 'b', 'MEMBER')]),
          thread('T3', [comment('C3', 'c', 'COLLABORATOR')]),
          thread('T4', [
            comment('C4', 'review-bot', 'NONE', { bot: true, databaseId: 4 }),
          ]),
        ),
      ),
      state(),
    );
    expect(
      snap.events.map((e) =>
        e.type === 'review_thread' ? e.comments[0].trust : e.type,
      ),
    ).toEqual(['owner', 'member', 'collaborator', 'bot']);
  });

  // 【補足】信頼されないコメントだけなら報告はするが action は 'wait'（それだけで修正には動かない）。
  it('waits on untrusted comments alone', () => {
    const snap = buildSnapshot(
      pr({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [comment('I1', 'stranger', 'CONTRIBUTOR')],
        },
      }),
      state(),
    );
    expect(snap.action).toBe('wait');
    expect(snap.events).toEqual([
      {
        type: 'untrusted_comment',
        id: 'I1',
        author: 'stranger',
        url: 'https://github.com/o/r/pull/7#I1',
      },
    ]);
  });

  // 【補足】PR 作者の信頼は prepare 時に記録したログイン名ではなく、GitHub が現在返す作者名で判定すること
  // （改名後に旧ログイン名を取得した第三者を作者として信頼しないため）。
  it('trusts the PR author GitHub names now, not the login recorded at prepare', () => {
    // The author renamed their account, and someone took the old login.
    // 作者がアカウント名を変更し、別の人が以前のログイン名を取得した。
    const comments = {
      pageInfo: { hasPreviousPage: false },
      nodes: [comment('I1', 'old-login'), comment('I2', 'new-login')],
    };
    const snap = buildSnapshot(
      pr({ author: { login: 'new-login' }, comments }),
      state({ prAuthor: 'old-login' }),
    );
    expect(snap.events).toMatchObject([
      { type: 'untrusted_comment', id: 'I1', author: 'old-login' },
      { type: 'issue_comment', id: 'I2', trust: 'pr_author' },
    ]);
  });

  // 【補足】削除済みアカウント（author: null、GitHub 上は ghost）は、association が OWNER でも信頼しないこと。
  it('treats a deleted author as untrusted', () => {
    const ghost = { ...comment('I1', 'x', 'OWNER'), author: null };
    const snap = buildSnapshot(
      pr({
        comments: { pageInfo: { hasPreviousPage: false }, nodes: [ghost] },
      }),
      state(),
    );
    expect(snap.events).toEqual([
      {
        type: 'untrusted_comment',
        id: 'I1',
        author: 'ghost',
        url: 'https://github.com/o/r/pull/7#I1',
      },
    ]);
  });

  // 【補足】会話欄のボットのコメント（カバレッジ報告など）は完全に無視すること。
  it('drops bot conversation comments entirely', () => {
    const snap = buildSnapshot(
      pr({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [comment('I1', 'coverage', 'NONE', { bot: true })],
        },
      }),
      state(),
    );
    expect(snap).toMatchObject({ action: 'wait', events: [] });
  });

  // 【補足】ツールの返信を引用したコメントや、他人がマーカーを含めたコメントを「自分の返信」と誤認しないこと。
  // 自分の返信の判定は isOwnReply()（作者が viewer で、かつ本文の末尾が REPLY_MARKER）で行う。
  it('takes a comment quoting a reply for a new comment', () => {
    // GitHub's quote-reply carries the quoted body, marker included.
    // GitHub の引用返信には、マーカーを含む引用元の本文が入る。
    const quoted = `> Fixed in abc\n> ${REPLY_MARKER}\n\nnot fixed yet`;
    const snap = buildSnapshot(
      pr({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            comment('I1', 'alice', 'MEMBER', { body: quoted }),
            // Only the viewer posts replies, so the marker alone proves nothing.
            // 返信は認証ユーザーとして投稿するので、マーカーだけではツールの返信と判定できない。
            comment('I2', 'bob', 'MEMBER', { body: `ok\n${REPLY_MARKER}` }),
          ],
        },
      }),
      state(),
    );
    expect(snap.action).toBe('fix');
    expect(
      snap.events.map((e) => (e.type === 'issue_comment' ? e.id : e.type)),
    ).toEqual(['I1', 'I2']);
  });

  // 【補足】スレッドのコメントが新しい方から一部しか読めなくても（hasPreviousPage）、返信先は root の
  // databaseId になり、打ち切りが truncated に記録されることを検証する。
  it('replies to the thread root even when only the newest replies were read', () => {
    const data = pr(
      threads(
        thread('T1', [comment('C150', 'alice', 'MEMBER', { databaseId: 150 })]),
      ),
    );
    data.reviewThreads.nodes[0].root = { nodes: [{ databaseId: 11 }] };
    data.reviewThreads.nodes[0].comments.pageInfo.hasPreviousPage = true;
    const snap = buildSnapshot(data, state());
    expect(snap.events).toMatchObject([
      { type: 'review_thread', replyTo: 11, comments: [{ id: 'C150' }] },
    ]);
    expect(snap.truncated).toEqual(['reviewThreadComments']);
  });

  // 【補足】自分のマーカー付き返信・投稿済み ID・対処済み ID のコメントには反応しない（自己応答ループ防止）。
  it('never answers itself: marker, posted ids and handled ids are skipped', () => {
    const snap = buildSnapshot(
      pr({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            comment('I1', 'me', 'OWNER', {
              body: `Fixed in abc\n${REPLY_MARKER}\n\n`,
            }),
            comment('I2', 'me', 'OWNER'),
            comment('I3', 'me', 'OWNER'),
          ],
        },
      }),
      state({ postedCommentIds: ['I2'], handledCommentIds: ['I3'] }),
    );
    expect(snap).toMatchObject({ action: 'wait', events: [] });
  });

  // 【補足】認証ユーザー自身がツールの返信を引用して新たな依頼を書いた場合は、新しいコメントとして扱うこと
  // （マーカーは引用部分 `> ` の中にあり本文の末尾ではないので、isOwnReply() は自分の返信と判定しない）。
  it("takes the viewer's own quote of a reply for a new comment", () => {
    // The viewer quote-replies the tool's reply and adds a request after it.
    // 認証ユーザーがツールの返信を引用して、その後に依頼を書き足す。
    const quoted = `> Fixed in abc\n> ${REPLY_MARKER}\n\nstill fails`;
    const snap = buildSnapshot(
      pr({
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [comment('I1', 'me', 'OWNER', { body: quoted })],
        },
      }),
      state(),
    );
    expect(snap).toMatchObject({
      action: 'fix',
      events: [{ type: 'issue_comment', id: 'I1' }],
    });
  });

  // 【補足】却下（DISMISSED）されたレビューには対応しないこと。
  it('does not act on a dismissed review', () => {
    const snap = buildSnapshot(
      pr({
        reviews: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            comment('R1', 'alice', 'MEMBER', {
              body: 'please refactor',
              state: 'DISMISSED',
            }),
          ],
        },
      }),
      state(),
    );
    expect(snap).toMatchObject({ action: 'wait', events: [] });
  });

  // 【補足】解決済み（isResolved）スレッドは除外し、コード変更で古くなった（isOutdated）スレッドは
  // outdated: true を付けて残すことを検証する。
  it('skips resolved threads and keeps outdated ones', () => {
    const snap = buildSnapshot(
      pr(
        threads(
          thread('T1', [comment('C1', 'a', 'OWNER')], { isResolved: true }),
          thread('T2', [comment('C2', 'a', 'OWNER')], { isOutdated: true }),
        ),
      ),
      state(),
    );
    expect(snap.events).toMatchObject([
      { type: 'review_thread', threadId: 'T2', outdated: true },
    ]);
  });

  // 【補足】本文のあるレビューだけを review イベントにし、本文が空・未提出・単なる承認は除くことを検証する。
  it('reports reviews with a body and skips empty, pending or approving ones', () => {
    const snap = buildSnapshot(
      pr({
        reviews: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            comment('R1', 'a', 'MEMBER', { body: '', state: 'COMMENTED' }),
            comment('R4', 'a', 'MEMBER', {
              body: 'LGTM, thanks!',
              state: 'APPROVED',
            }),
            comment('R2', 'a', 'MEMBER', { state: 'PENDING' }),
            comment('R3', 'review-bot', 'NONE', {
              bot: true,
              state: 'CHANGES_REQUESTED',
            }),
          ],
        },
      }),
      state(),
    );
    expect(snap.action).toBe('fix');
    expect(snap.events).toEqual([
      {
        type: 'review',
        state: 'CHANGES_REQUESTED',
        id: 'R3',
        author: 'review-bot',
        trust: 'bot',
        body: 'please fix R3',
        url: 'https://github.com/o/r/pull/7#R3',
      },
    ]);
  });

  // 【補足】承認（APPROVED）レビューでも、後回しにした指摘を含むもの（`<!-- qwen-review-deferred -->` マーカー、
  // 未完了タスク `- [ ]`、見出し「Deferred」など）は deferredOnly: true の review として報告することを検証する。
  // 一方、コードブロック・インデント（コードとして扱われる）・引用内のマーカーやタスク、空のタスク、
  // 単なる文章での「defer」は対象外。approvalHasDeferredChecklist() が remark（Markdown パーサー）で
  // 構文解析して判定しているため、こうした境界例を網羅している。
  it('surfaces deferred checklists carried by APPROVED reviews while keeping plain approvals quiet', () => {
    const deferredBody =
      'Looks good overall.\n\n<!-- qwen-review-deferred -->\n\nDeferred under the convergence posture (round 2, not a blocker):\n\n- `src/foo.ts:12` [Suggestion] tidy helper';
    const taskListBody =
      'Approved.\n\n- [ ] Follow up on retry metric in a later PR';
    const inlineCodeTaskBody = 'Approved.\n\n- [ ] `updateFoo()`';
    const orderedTaskBody = 'Approved.\n\n1. [ ] `updateBar()`';
    const overlongFenceThenRealTask =
      'Approved!\n\n````md\n```\n- [ ] example\n```\n`````\n\n- [ ] real follow-up';
    const headingBody =
      'Approved!\n\n### Deferred items\n- Consolidate error strings';
    const proseOnly =
      'Approved, we can defer refactoring to a later PR.\n\n- Great tests';
    const quotedInline =
      'Looks good, glad `` `<!-- qwen-review-deferred -->` `` is now handled!';
    const emptyCodeTask = 'Approved.\n\n- [ ] `   `';
    const indentedMarker = 'Approved.\n\n    <!-- qwen-review-deferred -->\n';
    const indentedTask = 'Approved.\n\n    - [ ] indented code example\n';
    const blockquotedTask =
      'Approved!\n\n> <!-- qwen-review-deferred -->\n> - [ ] quoted task';
    const quotedFence =
      'Approved!\n\n```md\n<!-- qwen-review-deferred -->\n### Deferred\n- [ ] `updateFoo()`\n1. [ ] example\n```';

    const snap = buildSnapshot(
      pr({
        reviews: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            comment('R_LGTM', 'a', 'MEMBER', {
              body: 'LGTM, thanks!',
              state: 'APPROVED',
            }),
            comment('R_PROSE', 'a', 'MEMBER', {
              body: proseOnly,
              state: 'APPROVED',
            }),
            comment('R_INLINE_CODE', 'a', 'MEMBER', {
              body: quotedInline,
              state: 'APPROVED',
            }),
            comment('R_EMPTY_CODE_TASK', 'a', 'MEMBER', {
              body: emptyCodeTask,
              state: 'APPROVED',
            }),
            comment('R_INDENTED_MARKER', 'a', 'MEMBER', {
              body: indentedMarker,
              state: 'APPROVED',
            }),
            comment('R_INDENTED_TASK', 'a', 'MEMBER', {
              body: indentedTask,
              state: 'APPROVED',
            }),
            comment('R_BLOCKQUOTE', 'a', 'MEMBER', {
              body: blockquotedTask,
              state: 'APPROVED',
            }),
            comment('R_FENCED_CODE', 'a', 'MEMBER', {
              body: quotedFence,
              state: 'APPROVED',
            }),
            comment('R_MARKER', 'review-bot', 'NONE', {
              bot: true,
              body: deferredBody,
              state: 'APPROVED',
            }),
            comment('R_TASK', 'alice', 'MEMBER', {
              body: taskListBody,
              state: 'APPROVED',
            }),
            comment('R_INLINE_TASK', 'alice', 'MEMBER', {
              body: inlineCodeTaskBody,
              state: 'APPROVED',
            }),
            comment('R_ORDERED_TASK', 'alice', 'MEMBER', {
              body: orderedTaskBody,
              state: 'APPROVED',
            }),
            comment('R_OVERLONG_FENCE', 'alice', 'MEMBER', {
              body: overlongFenceThenRealTask,
              state: 'APPROVED',
            }),
            comment('R_HEADING', 'bob', 'COLLABORATOR', {
              body: headingBody,
              state: 'APPROVED',
            }),
          ],
        },
      }),
      state(),
    );
    expect(snap.action).toBe('fix');
    expect(snap.events).toEqual([
      {
        type: 'review',
        state: 'APPROVED',
        deferredOnly: true,
        id: 'R_MARKER',
        author: 'review-bot',
        trust: 'bot',
        body: deferredBody,
        url: 'https://github.com/o/r/pull/7#R_MARKER',
      },
      {
        type: 'review',
        state: 'APPROVED',
        deferredOnly: true,
        id: 'R_TASK',
        author: 'alice',
        trust: 'member',
        body: taskListBody,
        url: 'https://github.com/o/r/pull/7#R_TASK',
      },
      {
        type: 'review',
        state: 'APPROVED',
        deferredOnly: true,
        id: 'R_INLINE_TASK',
        author: 'alice',
        trust: 'member',
        body: inlineCodeTaskBody,
        url: 'https://github.com/o/r/pull/7#R_INLINE_TASK',
      },
      {
        type: 'review',
        state: 'APPROVED',
        deferredOnly: true,
        id: 'R_ORDERED_TASK',
        author: 'alice',
        trust: 'member',
        body: orderedTaskBody,
        url: 'https://github.com/o/r/pull/7#R_ORDERED_TASK',
      },
      {
        type: 'review',
        state: 'APPROVED',
        deferredOnly: true,
        id: 'R_OVERLONG_FENCE',
        author: 'alice',
        trust: 'member',
        body: overlongFenceThenRealTask,
        url: 'https://github.com/o/r/pull/7#R_OVERLONG_FENCE',
      },
      {
        type: 'review',
        state: 'APPROVED',
        deferredOnly: true,
        id: 'R_HEADING',
        author: 'bob',
        trust: 'collaborator',
        body: headingBody,
        url: 'https://github.com/o/r/pull/7#R_HEADING',
      },
    ]);

    // Plain approvals alone stay quiet (`wait`).
    // 単なる承認だけなら何も報告しない（`wait`）。
    const plainOnly = buildSnapshot(
      pr({
        reviews: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            comment('R_LGTM', 'a', 'MEMBER', {
              body: 'LGTM, thanks!',
              state: 'APPROVED',
            }),
            comment('R_PROSE', 'a', 'MEMBER', {
              body: proseOnly,
              state: 'APPROVED',
            }),
            comment('R_INLINE_CODE', 'a', 'MEMBER', {
              body: quotedInline,
              state: 'APPROVED',
            }),
            comment('R_EMPTY_CODE_TASK', 'a', 'MEMBER', {
              body: emptyCodeTask,
              state: 'APPROVED',
            }),
            comment('R_INDENTED_MARKER', 'a', 'MEMBER', {
              body: indentedMarker,
              state: 'APPROVED',
            }),
            comment('R_INDENTED_TASK', 'a', 'MEMBER', {
              body: indentedTask,
              state: 'APPROVED',
            }),
            comment('R_BLOCKQUOTE', 'a', 'MEMBER', {
              body: blockquotedTask,
              state: 'APPROVED',
            }),
            comment('R_FENCED_CODE', 'a', 'MEMBER', {
              body: quotedFence,
              state: 'APPROVED',
            }),
          ],
        },
      }),
      state(),
    );
    expect(plainOnly.action).toBe('wait');
    expect(plainOnly.events).toEqual([]);
  });

  // 【補足】GraphQL の各接続（チェック・スレッド・スレッド内コメント・レビュー・コメント）がページサイズで
  // 打ち切られた場合、truncated にその名前が入ることを検証する（スキルが「読み切れていない」と判断できるように）。
  it('flags connections cut at the page size', () => {
    const data = pr();
    data.commits.nodes[0].commit.statusCheckRollup!.contexts.pageInfo.hasNextPage = true;
    data.reviewThreads.pageInfo.hasNextPage = true;
    data.reviewThreads.nodes = [
      thread('T1', [comment('C1', 'alice', 'MEMBER')]),
      thread('T2', [comment('C2', 'alice', 'MEMBER')]),
    ];
    for (const node of data.reviewThreads.nodes) {
      node.comments.pageInfo.hasPreviousPage = true;
    }
    data.reviews.pageInfo.hasPreviousPage = true;
    data.comments.pageInfo.hasPreviousPage = true;
    expect(buildSnapshot(data, state()).truncated).toEqual([
      'checks',
      'reviewThreadComments',
      'reviewThreads',
      'reviews',
      'comments',
    ]);
  });

  // 【補足】ゲート（buildGateSnapshot）と準備済みモード（buildSnapshot）の独立性を検証する統合的なシナリオ。
  // ゲートはカーソルで報告済みを管理するので同じ項目では再起動しないが、ユーザーが「Not now」で保留した項目は
  // state.json 上は未対処のままなので、次にセッションが起きたとき buildSnapshot が新着と合わせて再提示できる。
  it('keeps surfacing deferred comments and checks after buildGateSnapshot advances the gate cursor', () => {
    const failedCheck = {
      __typename: 'CheckRun' as const,
      databaseId: 101,
      name: 'lint',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      detailsUrl: 'https://github.com/o/r/actions/runs/42/job/1',
    };
    const deferredComment = comment('IC_deferred', 'alice', 'MEMBER');
    const firstPr = pr(
      {
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [deferredComment],
        },
      },
      [failedCheck],
    );
    const initialCursor: AutofixPrGateCursor = {
      version: 1,
      host: 'github.com',
      owner: 'o',
      repo: 'r',
      prNumber: 7,
      viewer: 'me',
      prAuthor: 'me',
      headSha: HEAD,
      stopped: null,
      conflictSha: null,
      reportedCommentIds: [],
      reportedChecks: [],
      reportedTruncated: [],
    };
    const inPlaceState = state({
      inPlace: true,
      branch: 'feat',
      worktreePath: '/repo',
      watch: { every: 5, reply: true, instructions: '', task: 'aaaaaaaaaaaa' },
      handledCommentIds: [],
    });

    // Gate wakes once and advances its cursor past both the failure and comment.
    // ゲートが一度起動し、失敗とコメントの両方を報告済みにしてカーソルを進める。
    const firstGate = buildGateSnapshot(firstPr, initialCursor);
    expect(firstGate.snapshot).toMatchObject({ action: 'fix' });
    expect(firstGate.cursor.reportedCommentIds).toContain('IC_deferred');
    expect(firstGate.cursor.reportedChecks.length).toBeGreaterThan(0);

    // Next tick while the user has not answered or chose "Not now": gate stays quiet.
    // ユーザーが未回答または「Not now」を選んだ状態で次回の起動時刻になっても、ゲートは何も報告しない。
    const quietGate = buildGateSnapshot(firstPr, firstGate.cursor);
    expect(quietGate.snapshot).toBeNull();

    // Prepared buildSnapshot reads state.json (not the gate cursor), so "Not now"
    // leaves both items unhandled and ready to re-propose.
    // 準備済みモードの buildSnapshot はゲートのカーソルではなく state.json を読む。
    // そのため「Not now」を選ぶと両方とも未対処のまま残り、改めて提示できる。
    const snap = buildSnapshot(firstPr, inPlaceState);
    expect(snap.action).toBe('fix');
    expect(snap.events).toContainEqual(
      expect.objectContaining({ type: 'ci_failed', check: 'lint' }),
    );
    expect(snap.events).toContainEqual(
      expect.objectContaining({ type: 'issue_comment', id: 'IC_deferred' }),
    );

    // When a later comment arrives, gate wakes on the new comment and buildSnapshot
    // surfaces both the earlier deferred items and the new comment together.
    // 後からコメントが届くと、その新着に反応してゲートがセッションを起こす。
    // buildSnapshot は以前に保留した項目と新着コメントを一緒に表示する。
    const nextPr = pr(
      {
        comments: {
          pageInfo: { hasPreviousPage: false },
          nodes: [deferredComment, comment('IC_later', 'alice', 'MEMBER')],
        },
      },
      [failedCheck],
    );
    const secondGate = buildGateSnapshot(nextPr, quietGate.cursor);
    expect(secondGate.snapshot).toMatchObject({
      action: 'fix',
      events: [
        expect.objectContaining({ type: 'issue_comment', id: 'IC_later' }),
      ],
    });
    const combinedSnap = buildSnapshot(nextPr, inPlaceState);
    expect(combinedSnap.events).toContainEqual(
      expect.objectContaining({ type: 'issue_comment', id: 'IC_deferred' }),
    );
    expect(combinedSnap.events).toContainEqual(
      expect.objectContaining({ type: 'issue_comment', id: 'IC_later' }),
    );
  });
});
