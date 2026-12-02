/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: rerun.ts の runRerun()（`qwen autofix-pr rerun <pr> <run-id>`）の単体テスト。
// 修正エージェントが「インフラ起因」と判断した GitHub Actions 実行の失敗ジョブを `gh run rerun --failed` で
// やり直す処理で、「同じ先端（head SHA）ではチェックごとに再実行は 1 回だけ」という予算管理が中心。
// 検証する主な観点:
// - 再実行枠の記録キー（rerunChecks: `run:<app>:<workflow>:<event>:<名前>@<head>@<job id>`）と handledChecks
// - ワークフローごとに別枠、別リポジトリ／外部ステータスは対象外、リポジトリ名変更への追従
// - 実行中（IN_PROGRESS）の実行は延期（deferredRuns / heldChecks で枠を確保）、後発の実行が結果を出した場合の扱い
// - GitHub 呼び出し前に枠を消費（応答喪失で二重再実行しない）、拒否されたら枠を返却
// - PR がマージ済み・先端移動・タスク交代・監視終了・該当なしの拒否
// gh 実行（ghWithInput）と PR 取得（fetchPrData）はモックし、状態ファイルは一時 git リポジトリ内に実際に書く。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrData } from './snapshot.js';

// 【補足】vi.hoisted() で vi.mock() より先にモック関数を用意する（vi.mock は巻き上げられて import より先に評価されるため）。
// gh.js は元の実装を importOriginal で残しつつ ghWithInput だけ差し替え、認証・ホスト設定は何もしない関数にする。
// snapshot.js も fetchPrData だけ差し替え、checkEvents などの実ロジックはそのまま使う（部分モック）。
// runRerun の import をモック定義の後に置いているのは読みやすさのためで、vi.mock 自体はどこに書いても先に適用される。
const mocks = vi.hoisted(() => ({
  ghWithInput: vi.fn((_input: string, ..._args: string[]) => ''),
  fetchPrData: vi.fn(),
}));
vi.mock('../review/lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../review/lib/gh.js')>()),
  ghWithInput: mocks.ghWithInput,
  setGhHost: () => {},
  ensureAuthenticated: () => {},
}));
vi.mock('./snapshot.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./snapshot.js')>()),
  fetchPrData: mocks.fetchPrData,
}));

import { runRerun } from './rerun.js';
import {
  autofixPrPaths,
  readState,
  writeState,
  type AutofixPrState,
} from './state.js';
import type { RefusalCode } from './refusal.js';

/** A refusal with its code: what the skill acts on. */
// 拒否の内容とコード。
// スキルはこのコードに従って動く。
const refused = (code: RefusalCode, message: RegExp) =>
  expect.objectContaining({ code, message: expect.stringMatching(message) });

const HEAD = 'a'.repeat(40);

// 【補足】failedRun(): 失敗した CheckRun（GitHub Actions のジョブ）1 件を作る。
// databaseId はジョブ ID、runId は URL に入るワークフロー実行 ID、workflow はワークフロー ID、
// status はチェックスイート（＝実行全体）の状態で、'IN_PROGRESS' にすると実行がまだ終わっていない状態を表す。
// app.databaseId 15368 は GitHub Actions アプリの ID。
function failedRun(
  databaseId: number,
  name: string,
  runId: number,
  workflow = 1,
  status = 'COMPLETED',
) {
  return {
    __typename: 'CheckRun' as const,
    databaseId,
    name,
    status: 'COMPLETED',
    conclusion: 'FAILURE',
    detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/${databaseId}`,
    checkSuite: {
      status,
      app: { databaseId: 15368 },
      workflowRun: {
        event: 'pull_request',
        workflow: { databaseId: workflow },
      },
    },
  };
}

// 【補足】contexts: 各テストが差し替える「PR 先端のチェック一覧」。prData() はその時点の contexts を埋め込んだ
// PR データを返すので、テスト途中で contexts を代入し直すと次の runRerun が新しい CI 状況を見る。
// `as never` はテスト用に型チェックを黙らせるキャスト（Record の配列を GraphQL 型に合わせるため）。
let contexts: Array<Record<string, unknown>>;

function prData(headRefOid = HEAD): PrData {
  return {
    state: 'OPEN',
    isDraft: false,
    url: 'https://github.com/o/r/pull/7',
    headRefOid,
    mergeable: 'MERGEABLE',
    commits: {
      nodes: [
        {
          commit: {
            oid: headRefOid,
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false },
                nodes: contexts as never,
              },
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

describe('runRerun', () => {
  let repo: string;
  let savedCwd: string;
  let savedSession: string | undefined;
  let paths: ReturnType<typeof autofixPrPaths>;

  const state = () => readState(paths.statePath)!;

  // 【補足】既定の前提: 実行 50 で「Test ubuntu」「Test macos」、実行 60 で「Lint」が失敗している PR #7。
  // 一時 git リポジトリに状態ファイルを書き、cwd とセッション ID（session-a）を合わせる。
  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-rerun-')));
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    paths = autofixPrPaths(repo, 7);
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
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
      lastKnownHeadSha: HEAD,
      pushedShas: [],
      handledCommentIds: [],
      postedCommentIds: [],
    };
    writeState(paths.statePath, initial);
    contexts = [
      failedRun(5, 'Test ubuntu', 50),
      failedRun(6, 'Test macos', 50),
      failedRun(7, 'Lint', 60),
    ];
    mocks.ghWithInput.mockReset();
    mocks.fetchPrData.mockReset();
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData(),
      viewer: 'me',
    }));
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

  // 【補足】基本ケース: `gh run rerun 50 --failed -R o/r` を 1 回呼び、その実行で失敗した 2 チェックを
  // rerunChecks（再実行枠の消費記録）と handledChecks（対応済み）に記録することを確認する。
  it("re-runs a run's failed jobs once and records every failed check of it", () => {
    expect(runRerun(7, 50)).toEqual({
      rerun: true,
      runId: 50,
      checks: ['Test ubuntu', 'Test macos'],
    });
    expect(mocks.ghWithInput).toHaveBeenCalledWith(
      '',
      'run',
      'rerun',
      '50',
      '--failed',
      '-R',
      'o/r',
    );
    expect(state()).toMatchObject({
      rerunChecks: [
        `run:15368:1:pull_request:Test ubuntu@${HEAD}@5`,
        `run:15368:1:pull_request:Test macos@${HEAD}@6`,
      ],
      handledChecks: [`Test ubuntu@${HEAD}@#5`, `Test macos@${HEAD}@#6`],
    });
  });

  // 【補足】同じ先端で同じ実行を 2 回目に頼むと再実行せず（rerun: false）、理由を返すこと、
  // 一方で別実行の別チェック（Lint）はまだ枠があることを確認する。
  it('treats the next failure of a re-run check on the same head as real', () => {
    runRerun(7, 50);
    expect(runRerun(7, 50)).toMatchObject({
      rerun: false,
      reason: expect.stringMatching(/re-run on this head already/),
    });
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(1);
    // Another check of another run still has its re-run.
    // 別の実行の別のチェックには、再実行できる回数が残っている。
    expect(runRerun(7, 60)).toMatchObject({ rerun: true, checks: ['Lint'] });
  });

  // 【補足】ジョブ名が同じ「Test」でもワークフロー ID（100 と 200）が違えば別のチェックとして扱い、各 1 回再実行できる。
  it('gives each workflow its own re-run, even for jobs of the same name', () => {
    contexts = [failedRun(5, 'Test', 50, 100), failedRun(6, 'Test', 60, 200)];
    expect(runRerun(7, 50)).toMatchObject({ rerun: true, checks: ['Test'] });
    expect(runRerun(7, 60)).toMatchObject({ rerun: true, checks: ['Test'] });
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(2);
  });

  // 【補足】リポジトリがリネームされても、PR の URL とジョブ URL が同じ（新しい）名前を指していれば再実行できることを確認する。
  it("re-runs a run of the repository's current name, under whatever name the watch was prepared", () => {
    // The repository was renamed: the watch knows it as o/r, GitHub as
    // o/r2, and the job's URL carries the new name.
    // リポジトリ名が変わり、監視上は o/r だが GitHub 上では o/r2 になっている。
    // ジョブの URL は新しい名前を含む。
    contexts = [
      {
        ...failedRun(9, 'Test', 90),
        detailsUrl: 'https://github.com/o/r2/actions/runs/90/job/9',
      },
    ];
    mocks.fetchPrData.mockImplementation(() => ({
      pr: { ...prData(), url: 'https://github.com/o/r2/pull/7' },
      viewer: 'me',
    }));
    expect(runRerun(7, 90)).toMatchObject({ rerun: true });
  });

  // 【補足】安全性: URL が Actions 実行に見えるだけの外部コミットステータスや、別リポジトリの Actions の実行は
  // 再実行対象にせず、gh を一切呼ばずにエラーにすることを確認する。
  it('re-runs only GitHub Actions runs of this repository', () => {
    contexts = [
      // A commit status whose link happens to look like an Actions run.
      // たまたま Actions の実行に見えるリンクを持つコミットステータス。
      {
        __typename: 'StatusContext',
        context: 'ci/external',
        state: 'FAILURE',
        createdAt: '2026-10-21T00:00:00Z',
        targetUrl: 'https://github.com/o/r/actions/runs/70/job/1',
      },
      // A check run of another repository's Actions.
      // 別のリポジトリの Actions が実行したチェック。
      {
        ...failedRun(8, 'Build', 80),
        detailsUrl: 'https://github.com/elsewhere/r/actions/runs/80/job/8',
      },
    ];
    expect(() => runRerun(7, 70)).toThrow(
      /no failed GitHub Actions run of o\/r/,
    );
    expect(() => runRerun(7, 80)).toThrow(
      /no failed GitHub Actions run of o\/r/,
    );
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  // 【補足】GitHub は終了した実行しか再実行できないため、実行中なら deferred: true を返して延期し、
  // deferredRuns と heldChecks（`<実行ID>:<チェックキー>` 形式の確保枠）に記録する。
  // 実行が終わった後の再呼び出しで実際に再実行し、確保枠を rerunChecks（消費済み）へ移すことを確認する。
  it('defers a run still in progress, and re-runs it once it has ended', () => {
    contexts = [failedRun(5, 'Lint', 50, 1, 'IN_PROGRESS')];
    expect(runRerun(7, 50)).toMatchObject({
      rerun: false,
      deferred: true,
      checks: ['Lint'],
    });
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
    // The deferral holds the check's re-run for the run deferred, apart
    // from the spent ones.
    // 延期した実行のチェックの再実行枠は、使用済みの枠とは別に、その実行のために確保される。
    expect(state()).toMatchObject({
      deferredRuns: [50],
      heldChecks: [`50:run:15368:1:pull_request:Lint@${HEAD}@5`],
    });
    expect(state().rerunChecks).toBeUndefined();

    contexts = [failedRun(5, 'Lint', 50)];
    expect(runRerun(7, 50)).toMatchObject({ rerun: true });
    expect(state()).toMatchObject({
      deferredRuns: [],
      heldChecks: [],
      rerunChecks: [`run:15368:1:pull_request:Lint@${HEAD}@5`],
    });
  });

  // 【補足】`--failed` 再実行はその実行の失敗ジョブすべてをやり直すため、PR 上では後発の実行（51）に置き換えられた
  // Test も枠を消費したと記録する（キーは最新の実行のジョブ ID 8）。最新試行が成功した Build は数えない。
  // その結果、後から実行 51 の再実行を頼んでも「再実行済み」として断ることを確認する。
  it('counts every failed job the re-run re-runs, one a later run took the place of included', () => {
    // Run 50 failed Lint and Test; a later run (51) of Test took its place
    // on the PR. An earlier attempt of Build failed, and its latest passed.
    // 実行50では Lint と Test が失敗した。
    // PR 上ではその後の実行51の Test がそれに取って代わった。
    // Build は以前の試行で失敗したが、直近の試行では成功している。
    contexts = [
      { ...failedRun(3, 'Build', 50), conclusion: 'FAILURE' },
      { ...failedRun(4, 'Build', 50), conclusion: 'SUCCESS' },
      failedRun(5, 'Lint', 50),
      failedRun(6, 'Test', 50),
      failedRun(8, 'Test', 51),
    ];
    expect(runRerun(7, 50)).toMatchObject({
      rerun: true,
      checks: ['Lint', 'Test'],
    });
    expect(state().rerunChecks).toEqual([
      `run:15368:1:pull_request:Lint@${HEAD}@5`,
      // Run 51's Test is there already: a later one answers the re-run.
      // 実行51の Test はすでにある。
      // 後発の実行が再実行の結果に相当する。
      `run:15368:1:pull_request:Test@${HEAD}@8`,
    ]);
    // Test was re-run with it: run 51's failure is real.
    // Test もそこで再実行されたので、実行51の失敗を実際の失敗として扱う。
    expect(runRerun(7, 51)).toMatchObject({
      rerun: false,
      reason: expect.stringMatching(/re-run on this head already/),
    });
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(1);
  });

  // 【補足】`gh run rerun --failed` はキャンセルされたジョブも再実行するので、CANCELLED のジョブも枠消費として記録する。
  it('counts a job the run cancelled, which `--failed` re-runs too', () => {
    contexts = [
      failedRun(5, 'Test 1', 50),
      { ...failedRun(6, 'Test 2', 50), conclusion: 'CANCELLED' },
    ];
    expect(runRerun(7, 50)).toMatchObject({
      rerun: true,
      checks: ['Test 1', 'Test 2'],
    });
    expect(state().rerunChecks).toEqual([
      `run:15368:1:pull_request:Test 1@${HEAD}@5`,
      `run:15368:1:pull_request:Test 2@${HEAD}@6`,
    ]);
  });

  // 【補足】延期中（枠確保中）のチェックについて、後発の実行（51）が先に失敗結果を出していれば、
  // それを再実行の結果とみなし、実行 50 の再実行は行わないことを確認する。
  it('lets a later run of a held check answer for the deferred one', () => {
    contexts = [
      failedRun(5, 'Lint', 50, 1, 'IN_PROGRESS'),
      failedRun(6, 'Test', 50, 1, 'IN_PROGRESS'),
    ];
    expect(runRerun(7, 50)).toMatchObject({ deferred: true });
    // Run 51 of Lint failed before run 50 ended: it answered the re-run.
    // 実行50が終わる前に実行51の Lint が失敗している。
    // その結果で再実行の結果が分かる。
    contexts = [
      failedRun(5, 'Lint', 50),
      failedRun(6, 'Test', 50),
      failedRun(8, 'Lint', 51),
    ];
    expect(runRerun(7, 50)).toMatchObject({
      rerun: false,
      reason: expect.stringMatching(/Lint was re-run on this head already/),
    });
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  // 【補足】延期中に誰かが Test だけ手動で再実行して成功した場合、Test の確保枠は消費済みとして扱い、
  // 実際に再実行されるのはまだ失敗している Lint だけになることを確認する。
  it('spends a hold of a check that no longer fails in the run', () => {
    contexts = [
      failedRun(5, 'Lint', 50, 1, 'IN_PROGRESS'),
      failedRun(6, 'Test', 50, 1, 'IN_PROGRESS'),
    ];
    expect(runRerun(7, 50)).toMatchObject({ deferred: true });
    // Someone re-ran Test on its own before the run ended, and it passed.
    // 実行全体が終わる前に別の人が Test だけを再実行し、成功した。
    contexts = [
      failedRun(5, 'Lint', 50),
      failedRun(6, 'Test', 50),
      { ...failedRun(7, 'Test', 50), conclusion: 'SUCCESS' },
    ];
    expect(runRerun(7, 50)).toMatchObject({ rerun: true, checks: ['Lint'] });
    // Test's re-run was had: a later failure of it is the re-run's answer.
    // Test の再実行枠は使用済みなので、それ以降の失敗は再実行した結果として扱う。
    expect(state()).toMatchObject({ heldChecks: [] });
    expect(state().rerunChecks).toEqual(
      expect.arrayContaining([
        `run:15368:1:pull_request:Lint@${HEAD}@5`,
        `run:15368:1:pull_request:Test@${HEAD}@6`,
      ]),
    );
  });

  // 【補足】「他の実行の再実行で消費した枠」と「延期で確保している枠」を区別できることを確認する複合ケース。
  // 実行 49 の再実行がキャンセル済み J を巻き込んで J の枠を消費 → 実行 50 は延期で A だけ確保 →
  // 実行 50 で J も失敗しても、J は確保中ではなく消費済みなので再実行しない。
  it('tells a re-run another run spent from one a deferral holds', () => {
    // Run 49 failed K and had J cancelled; run 50 failed A, J still going.
    // 実行49では K が失敗して J がキャンセルされ、実行50では A が失敗し J はまだ実行中。
    const going = {
      ...failedRun(9, 'J', 50, 1, 'IN_PROGRESS'),
      status: 'IN_PROGRESS',
      conclusion: null,
    };
    contexts = [
      failedRun(2, 'K', 49),
      { ...failedRun(3, 'J', 49), conclusion: 'CANCELLED' },
      failedRun(8, 'A', 50, 1, 'IN_PROGRESS'),
      going,
    ];
    // Run 49's re-run spends J, past its latest run on the PR (run 50's).
    // 実行49を再実行すると、PR の J の最新実行（実行50）より後の再実行として J の枠を使う。
    expect(runRerun(7, 49)).toMatchObject({ rerun: true });
    expect(state().rerunChecks).toContain(
      `run:15368:1:pull_request:J@${HEAD}@9`,
    );
    expect(runRerun(7, 50)).toMatchObject({ deferred: true });
    expect(state().heldChecks).toEqual([
      `50:run:15368:1:pull_request:A@${HEAD}@8`,
    ]);
    // J fails in run 50 too: its re-run was spent by run 49, not held.
    // 実行50でも J が失敗するが、J の枠は実行49の再実行ですでに消費しており、確保中ではない。
    contexts = [
      failedRun(2, 'K', 49),
      { ...failedRun(3, 'J', 49), conclusion: 'CANCELLED' },
      failedRun(8, 'A', 50),
      failedRun(9, 'J', 50),
    ];
    expect(runRerun(7, 50)).toMatchObject({
      rerun: false,
      reason: expect.stringMatching(/J was re-run on this head already/),
    });
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(1);
  });

  // 【補足】延期した実行 50 の代わりに後発の実行 51 が同じチェックで失敗した場合、実行 51 の再実行を頼んでも
  // 「すでに再実行済み」と扱う（後発の実行が再実行の役目を果たした）ことを確認する。
  it('counts a later run of a deferred check as its re-run', () => {
    contexts = [failedRun(5, 'Lint', 50, 1, 'IN_PROGRESS')];
    expect(runRerun(7, 50)).toMatchObject({ deferred: true });
    // Another run of the workflow took its place before it ended — a
    // review started it, say — and failed as well.
    // レビューをきっかけに起動するなどして、元のワークフローが終わる前に後発の実行が取って代わり、そちらも失敗した。
    contexts = [failedRun(5, 'Lint', 50), failedRun(8, 'Lint', 51)];
    expect(runRerun(7, 51)).toMatchObject({
      rerun: false,
      reason: expect.stringMatching(/re-run on this head already/),
    });
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  // 【補足】GitHub への要求前に枠消費を状態へ書くことで、HTTP 502 などで応答が失われても（実は再実行されたかもしれない）
  // 2 回目の再実行をしないことを確認する。handledChecks は付けないので、再実行されていなければ人が対応できる。
  it('counts a re-run before asking GitHub, so a lost answer is not re-run twice', () => {
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('HTTP 502');
    });
    expect(() => runRerun(7, 50)).toThrow(/or its answer was lost/);
    expect(state().rerunChecks).toHaveLength(2);
    // Not marked handled: a human answers them if no re-run happened.
    // 再実行されなければ人が対応するため、対応済みの印を付けない。
    expect(state().handledChecks).toBeUndefined();
    expect(runRerun(7, 50)).toMatchObject({ rerun: false });
    expect(mocks.ghWithInput).toHaveBeenCalledTimes(1);
  });

  // 【補足】GitHub が明確に拒否（403 等）した場合は再実行されていないと確定するので、
  // コード rerun_failed の拒否（AutofixPrRefusal）を投げ、記録した枠を返却して失敗を隠さないことを確認する。
  // refused() は例外オブジェクトの code と message を部分一致で検証するヘルパー。
  it('gives the re-run back when GitHub refuses it, and never hides the failure', () => {
    mocks.ghWithInput.mockImplementationOnce(() => {
      // gh's own wording for a 403 from the re-run endpoint.
      // 再実行のエンドポイントが 403 を返したときに gh 自身が出す文言。
      throw new Error(
        'run 50 cannot be rerun; Resource not accessible by integration',
      );
    });
    expect(() => runRerun(7, 50)).toThrow(
      refused(
        'rerun_failed',
        /GitHub did not re-run run 50: .*answer its failures as needing a human/,
      ),
    );
    // Nothing re-ran: the failures stay reported, the budget stays unspent.
    // 再実行していないので失敗は引き続き報告され、再実行枠も消費しない。
    expect(state().rerunChecks).toBeUndefined();
    expect(state().handledChecks).toBeUndefined();
    expect(runRerun(7, 50)).toMatchObject({ rerun: true });
  });

  // 【補足】延期で確保していた枠も、GitHub が再実行を拒否したら返却し（heldChecks / rerunChecks とも空）、
  // 同じ先端で後から失敗した実行 52 は改めて再実行できることを確認する。
  it('gives back the re-run a deferral held when GitHub refuses it', () => {
    contexts = [failedRun(5, 'Lint', 50, 1, 'IN_PROGRESS')];
    expect(runRerun(7, 50)).toMatchObject({ deferred: true });
    contexts = [failedRun(5, 'Lint', 50)];
    mocks.ghWithInput.mockImplementationOnce(() => {
      throw new Error('HTTP 403: Resource not accessible by integration');
    });
    expect(() => runRerun(7, 50)).toThrow(/GitHub did not re-run run 50: /);
    expect(state().heldChecks).toEqual([]);
    expect(state().rerunChecks ?? []).toEqual([]);
    // Lint fails again on the head: its re-run was never spent.
    // 同じ先端で Lint が再び失敗するが、再実行枠はまだ使われていない。
    contexts = [failedRun(5, 'Lint', 50), failedRun(9, 'Lint', 52)];
    expect(runRerun(7, 52)).toMatchObject({ rerun: true });
  });

  // 【補足】以降は前提条件の拒否。マージ／クローズ済み PR ではコード pr_closed で拒否し gh を呼ばない。
  it('re-runs nothing on a PR that was merged or closed', () => {
    mocks.fetchPrData.mockImplementation(() => ({
      pr: { ...prData(), state: 'MERGED' },
      viewer: 'me',
    }));
    expect(() => runRerun(7, 50)).toThrow(
      refused('pr_closed', /is merged; nothing is re-run/),
    );
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  // 【補足】PR の先端が監視の知っている SHA から動いていたら、古い先端の失敗を再実行せず action: 'resync' を返す
  // （スキルはまず sync で作業ツリーを追従させる）。
  it('asks for a resync when the PR head moved, and re-runs nothing', () => {
    mocks.fetchPrData.mockImplementation(() => ({
      pr: prData('b'.repeat(40)),
      viewer: 'me',
    }));
    expect(runRerun(7, 50)).toMatchObject({ rerun: false, action: 'resync' });
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  // 【補足】状態ファイルに記録されたタスク ID（bbbb…）と呼び出し側のタスク ID（aaaa…）が違う＝
  // 再スケジュールで置き換えられた古いタスクのラウンドなので、task_replaced で拒否する。
  it('re-runs nothing for a round its task no longer drives', () => {
    writeState(paths.statePath, {
      ...state(),
      watch: { every: 2, reply: true, instructions: '', task: 'bbbbbbbbbbbb' },
    });
    expect(() => runRerun(7, 50, 'aaaaaaaaaaaa')).toThrow(
      refused('task_replaced', /no longer drives/),
    );
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  // 【補足】cleanup で終了（ended あり）した監視では watch_stopped で拒否する。
  it('re-runs nothing for a watch cleanup ended', () => {
    writeState(paths.statePath, {
      ...state(),
      ended: { at: '2026-10-25T00:00:00.000Z', reason: 'kept' },
    });
    expect(() => runRerun(7, 50)).toThrow(
      refused('watch_stopped', /watch was stopped/),
    );
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });

  // 【補足】先端に失敗チェックがない実行 ID や、正の整数でない実行 ID は入力エラーとして拒否する。
  it('refuses a run with no failed check on the head', () => {
    expect(() => runRerun(7, 99)).toThrow(
      /run 99 is no failed GitHub Actions run/,
    );
    expect(() => runRerun(7, 0)).toThrow(/run id must be a positive integer/);
    expect(mocks.ghWithInput).not.toHaveBeenCalled();
  });
});
