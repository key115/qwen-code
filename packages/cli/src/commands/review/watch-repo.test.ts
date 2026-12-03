/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import yargs from 'yargs';
import { GATE_OUTPUT_BUDGET_BYTES } from './lib/gate-budget.js';
import { getGhHost, setGhHost } from './lib/gh.js';

// 【補足】このファイルの役割: packages/cli/src/commands/review/watch-repo.ts
// （`qwen review watch-repo`）の単体テスト。watch-repo はスケジュール済みタスクのゲートとして
// 定期実行され、「前回から開かれた / プッシュされた / レビュー可能になった PR」だけを JSON 1 行で出す。
// テストは 3 つの describe に分かれる:
// 1. diffRepoWatch … 純粋関数。PR 一覧とカーソル（前回の状態）からイベントと新カーソルを計算する部分
// 2. watchRepoCursorPath … カーソルファイルの保存パス。表記ゆれ・フィルター違い・ポート番号の扱い
// 3. runWatchRepo … gh CLI 呼び出し → 差分計算 → ファイル保存 → 出力までの一連の流れ
// GitHub には実際に接続せず、gh() の戻り値（GraphQL の JSON）をモックで与える。
// カーソルは本物の一時ディレクトリに書き、ディスク上の内容も確認する。

// 【補足】vi.hoisted() のモック群。root は repoRoot() が返すリポジトリのルート（テストごとに一時ディレクトリ）。

const mocks = vi.hoisted(() => ({
  gh: vi.fn((..._args: string[]): string => ''),
  root: '',
  stdout: vi.fn((_line: string) => {}),
}));

// 【補足】gh.js は本物を読み込んだうえで（importOriginal）、gh() と認証確認だけ差し替える部分モック。
// ホスト正規化などの他の関数は本物を使うので、パス計算やホスト設定の挙動もテストできる。
vi.mock('./lib/gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/gh.js')>()),
  gh: mocks.gh,
  ensureAuthenticated: () => {},
}));

vi.mock('./lib/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/git.js')>()),
  repoRoot: () => mocks.root,
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.stdout,
  writeStderrLineSafe: () => {},
}));

import {
  diffRepoWatch,
  runWatchRepo,
  watchRepoCommand,
  watchRepoCursorPath,
  type RepoPr,
  type WatchRepoCursor,
  type WatchRepoFilters,
} from './watch-repo.js';

// 【補足】テスト用 PR データを作るファクトリ。既定は「alice が main 向けに出した非ドラフト PR」。
// labels / requested は文字列配列で受け取り、GraphQL の nodes 形式に変換する。
// headRefOid（先端 SHA）は番号から 40 桁を作るので、PR ごとに異なり毎回同じ値になる。
// `Omit<Partial<RepoPr>, 'labels'>` は「RepoPr の全プロパティを省略可能にし、labels だけ除いた型」。
function pr(
  number: number,
  overrides: Omit<Partial<RepoPr>, 'labels'> & {
    labels?: string[];
    requested?: string[];
  } = {},
): RepoPr {
  const { labels, requested, ...rest } = overrides;
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    isDraft: false,
    headRefOid: `${number}`.padEnd(40, 'a'),
    baseRefName: 'main',
    author: { login: 'alice', __typename: 'User' },
    labels: { nodes: (labels ?? []).map((name) => ({ name })) },
    reviewRequests: {
      nodes: (requested ?? []).map((login) => ({
        requestedReviewer: { login },
      })),
    },
    ...rest,
  };
}

const NO_FILTERS: WatchRepoFilters = {
  authors: [],
  labels: [],
  reviewRequested: false,
  excludeDrafts: false,
  excludeBots: false,
  excludeMine: false,
};

// 【補足】初期化済み（2 回目以降の実行）で heads が空のカーソルを作るファクトリ。
function cursor(overrides: Partial<WatchRepoCursor> = {}): WatchRepoCursor {
  return {
    version: 1,
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    viewer: 'me',
    initialized: true,
    heads: {},
    ...overrides,
  };
}

describe('diffRepoWatch', () => {
  // 【補足】初回（initialized: false）は既存の PR を全部「新規」として通知すると大量に起きてしまうので、
  // イベントは出さずにカーソルへ記録だけすることを確認する。
  it('records the open PRs silently on the first run', () => {
    const result = diffRepoWatch(
      [pr(1), pr(2)],
      cursor({ initialized: false }),
      NO_FILTERS,
      false,
    );
    expect(result.events).toEqual([]);
    expect(result.cursor.initialized).toBe(true);
    expect(Object.keys(result.cursor.heads)).toEqual(['1', '2']);
  });

  // 【補足】2 回目以降のイベント判定:
  // #1 変化なし → 何も出ない / #2 SHA が変わった → pr_pushed / #3 ドラフト解除 → pr_ready /
  // #4 カーソルに無い → pr_opened。イベントに含まれる詳細項目とカーソルの更新も確認する。
  it('reports opened, pushed and ready PRs after that', () => {
    const before = cursor({
      heads: {
        '1': { sha: pr(1).headRefOid, draft: false },
        '2': { sha: 'old'.padEnd(40, '0'), draft: false },
        '3': { sha: pr(3).headRefOid, draft: true },
      },
    });
    const result = diffRepoWatch(
      [pr(1), pr(2), pr(3), pr(4, { labels: ['bug'], requested: ['me'] })],
      before,
      NO_FILTERS,
      false,
    );
    expect(result.events.map((e) => [e.type, e.number])).toEqual([
      ['pr_pushed', 2],
      ['pr_ready', 3],
      ['pr_opened', 4],
    ]);
    expect(result.events[2]).toMatchObject({
      title: 'PR 4',
      author: 'alice',
      url: 'https://github.com/o/r/pull/4',
      baseRef: 'main',
      labels: ['bug'],
      reviewRequested: true,
    });
    expect(result.cursor.heads['2']!.sha).toBe(pr(2).headRefOid);
    expect(result.cursor.heads['3']!.draft).toBe(false);
  });

  // 【補足】変化がなければイベントは空で、カーソルも同じ内容のまま（出力なし = ゲートはセッションを起こさない）。
  it('is quiet when nothing changed', () => {
    const before = diffRepoWatch(
      [pr(1)],
      cursor({ initialized: false }),
      NO_FILTERS,
      false,
    ).cursor;
    const result = diffRepoWatch([pr(1)], before, NO_FILTERS, false);
    expect(result.events).toEqual([]);
    expect(result.cursor).toEqual(before);
  });

  // 【補足】第 4 引数 listCut（一覧が件数上限で打ち切られたか）による違い:
  // false なら一覧に無い #9 はクローズ済みとして削除、true ならまだ開いている可能性があるので残す。
  it('drops closed PRs from the cursor unless the list may have been cut', () => {
    const before = cursor({
      heads: {
        '1': { sha: pr(1).headRefOid, draft: false },
        '9': { sha: 'x', draft: false },
      },
    });
    expect(
      Object.keys(
        diffRepoWatch([pr(1)], before, NO_FILTERS, false).cursor.heads,
      ),
    ).toEqual(['1']);
    expect(
      Object.keys(
        diffRepoWatch([pr(1)], before, NO_FILTERS, true).cursor.heads,
      ),
    ).toEqual(['1', '9']);
  });

  // 【補足】打ち切り時に持ち越すのは「ページの件数（ここでは 2 件）」まで、番号の大きい順。
  // ページ外の 1,2,3,4,5 のうち 4,5 だけ残る。上限が無いとクローズ済み PR がカーソルに溜まり続けるため。
  it('carries at most one more page of unseen PRs, newest first', () => {
    const before = cursor({
      heads: Object.fromEntries(
        [1, 2, 3, 4, 5, 10].map((n) => [
          String(n),
          { sha: pr(n).headRefOid, draft: false },
        ]),
      ),
    });
    const after = diffRepoWatch([pr(10), pr(11)], before, NO_FILTERS, true);
    expect(Object.keys(after.cursor.heads)).toEqual(['4', '5', '10', '11']);
    expect(after.events.map((e) => [e.type, e.number])).toEqual([
      ['pr_opened', 11],
    ]);
    // A dropped PR that comes back is new to the cursor.
    // 追跡から外れた PR が再び現れれば、カーソルにとっては新規となる。
    const back = diffRepoWatch([pr(2), pr(10)], after.cursor, NO_FILTERS, true);
    expect(back.events.map((e) => [e.type, e.number])).toEqual([
      ['pr_opened', 2],
    ]);
  });

  // 【補足】各フィルター（自分の PR 除外・Bot 除外・ドラフト除外・ラベル・レビュー依頼・作者）が
  // イベントを正しく絞り込むことを確認する。一方でカーソルにはフィルターに関係なく全 PR を記録する。
  // こうしないと、後でフィルターを変えたときに過去の変化がまとめて「新しい変化」として通知されてしまう。
  it('applies the filters to events but follows every PR', () => {
    const prs = [
      pr(1, { author: { login: 'me', __typename: 'User' } }),
      pr(2, { author: { login: 'dependabot', __typename: 'Bot' } }),
      pr(3, { isDraft: true }),
      pr(4, { labels: ['area/cli'] }),
      pr(5, { requested: ['me'] }),
      pr(6, { author: { login: 'bob', __typename: 'User' } }),
    ];
    const run = (filters: Partial<WatchRepoFilters>) =>
      diffRepoWatch(
        prs,
        cursor(),
        { ...NO_FILTERS, ...filters },
        false,
      ).events.map((e) => e.number);
    expect(run({})).toEqual([1, 2, 3, 4, 5, 6]);
    expect(run({ excludeMine: true })).toEqual([2, 3, 4, 5, 6]);
    expect(run({ excludeBots: true })).toEqual([1, 3, 4, 5, 6]);
    expect(run({ excludeDrafts: true })).toEqual([1, 2, 4, 5, 6]);
    expect(run({ labels: ['area/cli'] })).toEqual([4]);
    expect(run({ reviewRequested: true })).toEqual([5]);
    expect(run({ authors: ['bob'] })).toEqual([6]);
    // Logins and labels compare without case, as on GitHub.
    // ログイン名とラベルは GitHub と同じく大文字と小文字を区別せず比較する。
    expect(run({ authors: ['Bob'] })).toEqual([6]);
    expect(run({ labels: ['Area/CLI'] })).toEqual([4]);
    // Every PR is in the cursor even when the filters hid it.
    // フィルターに表示されなかった PR もすべてカーソルに記録する。
    const filtered = diffRepoWatch(
      prs,
      cursor(),
      { ...NO_FILTERS, authors: ['bob'] },
      false,
    );
    expect(Object.keys(filtered.cursor.heads)).toHaveLength(6);
  });
});

describe('watchRepoCursorPath', () => {
  // 【補足】'/root' からの相対パスにして比較しやすくするヘルパー。
  const name = (host: string, owner: string, repo: string) =>
    relative('/root', watchRepoCursorPath('/root', host, owner, repo));

  // 【補足】GitHub はホスト・所有者・リポジトリ名の大文字小文字を区別せず、:443 は https の既定ポート。
  // 表記が違うだけで別ファイルになると、カーソルが分裂して同じ変化を二重通知してしまう。
  it('gives every spelling of one repository the same file', () => {
    expect(name('GHE.Corp', 'Acme', 'Web')).toBe(
      name('ghe.corp', 'acme', 'web'),
    );
    expect(name('github.com:443', 'o', 'r')).toBe(name('github.com', 'o', 'r'));
  });

  // 【補足】フィルターがあれば `r@<12桁のハッシュ>.json` という別ファイルになり、フィルターが違えば別ファイル。
  // ただし順序・大文字小文字・重複が違うだけの同じフィルターは同じファイルになる（正規化してからハッシュ化）。
  it('gives each filter set a file of its own, whatever its spelling', () => {
    const at = (filters: Partial<WatchRepoFilters>) =>
      relative(
        '/root',
        watchRepoCursorPath('/root', 'github.com', 'o', 'r', {
          ...NO_FILTERS,
          ...filters,
        }),
      );
    expect(at({})).toBe(name('github.com', 'o', 'r'));
    expect(basename(at({ labels: ['ready'] }))).toMatch(
      /^r@[0-9a-f]{12}\.json$/,
    );
    expect(at({ labels: ['ready'] })).not.toBe(at({ reviewRequested: true }));
    expect(at({ labels: ['Ready', 'b'], authors: ['Alice'] })).toBe(
      at({ labels: ['b', 'ready', 'ready'], authors: ['alice'] }),
    );
  });

  // 【補足】ポート区切りの ':' は Windows のファイル名に使えないので含めない（'_' に置換）。それでも
  // ポート違いは別ファイルになること、また owner/repo をディレクトリ階層で分けるので
  // 'acme/web-api' と 'acme-web/api' のようにハイフンで連結すると紛らわしい組も衝突しないことを確認する。
  it('keeps a port out of the file name and repositories apart', () => {
    expect(basename(name('ghe.corp:8443', 'o', 'r'))).toBe('r.json');
    expect(name('ghe.corp:8443', 'o', 'r')).not.toContain(':');
    expect(name('ghe.corp:8443', 'o', 'r')).not.toBe(
      name('ghe.corp', 'o', 'r'),
    );
    expect(name('github.com', 'acme', 'web-api')).not.toBe(
      name('github.com', 'acme-web', 'api'),
    );
  });
});

describe('runWatchRepo', () => {
  const args = {
    ...NO_FILTERS,
    repo: 'o/r',
    host: 'github.com',
    limit: 2,
  };
  // 【補足】path: フィルターなしのカーソルファイルのパス / onDisk: その中身を読む /
  // answer: 次の gh() 呼び出し 1 回分の GraphQL 応答を登録する（mockReturnValueOnce なので呼ぶ順に消費される）/
  // printed: 標準出力に書かれた各行を JSON として解析したもの。
  const path = () => watchRepoCursorPath(mocks.root, 'github.com', 'o', 'r');
  const onDisk = () =>
    JSON.parse(readFileSync(path(), 'utf8')) as WatchRepoCursor;
  const answer = (viewer: string, prs: RepoPr[], hasNextPage: boolean) =>
    mocks.gh.mockReturnValueOnce(
      JSON.stringify({
        data: {
          viewer: { login: viewer },
          repository: {
            pullRequests: { pageInfo: { hasNextPage }, nodes: prs },
          },
        },
      }),
    );

  const printed = () =>
    mocks.stdout.mock.calls.map(
      (call) =>
        JSON.parse(call[0]) as {
          repo: string;
          events: Array<{ type: string; number: number }>;
          deferred?: number;
        },
    );
  let savedHost: string | undefined;

  // 【補足】テストごとに新しい一時ディレクトリをリポジトリルートとし、GH_HOST 環境変数と
  // gh.js 内部のホスト設定（setGhHost）をリセットする。afterEach で元に戻し、他のテストに影響させない。
  beforeEach(() => {
    mocks.root = mkdtempSync(join(tmpdir(), 'review-watch-'));
    mocks.gh.mockReset();
    mocks.stdout.mockReset();
    savedHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    setGhHost(undefined);
  });

  afterEach(() => {
    rmSync(mocks.root, { recursive: true, force: true });
    if (savedHost === undefined) delete process.env['GH_HOST'];
    else process.env['GH_HOST'] = savedHost;
    setGhHost(undefined);
  });

  // 【補足】`gh api graphql` に owner/name/first（= --limit）が正しく渡ること、クエリに必要な項目
  // （reviewRequests と headRefOid）が含まれることを確認する。2 回目で #2 が新規として出力され、
  // 出力の repo はユーザーが指定した表記（'O/R'）のままであることも見る。
  it('asks for the repository it names and prints it with the events', () => {
    answer('me', [pr(1)], false);
    runWatchRepo({ ...args, repo: 'O/R' });
    expect(mocks.gh.mock.calls[0]).toEqual([
      'api',
      'graphql',
      '-f',
      expect.stringMatching(
        /reviewRequests[\s\S]*headRefOid|headRefOid[\s\S]*reviewRequests/,
      ),
      '-f',
      'owner=O',
      '-f',
      'name=R',
      '-F',
      'first=2',
    ]);
    answer('me', [pr(1), pr(2)], false);
    runWatchRepo({ ...args, repo: 'O/R' });
    expect(printed()).toEqual([
      {
        repo: 'O/R',
        events: [expect.objectContaining({ type: 'pr_opened', number: 2 })],
      },
    ]);
  });

  // 【補足】--host を指定すると gh の接続先ホストがそれに設定され、カーソルもそのホスト用のパスに保存される
  // （github.com 用のファイルは作られない）。
  it("asks the host it was given and keeps that host's cursor apart", () => {
    answer('me', [pr(1)], false);
    runWatchRepo({ ...args, host: 'ghe.corp:8443' });
    expect(getGhHost()).toBe('ghe.corp:8443');
    expect(
      existsSync(watchRepoCursorPath(mocks.root, 'ghe.corp:8443', 'o', 'r')),
    ).toBe(true);
    expect(existsSync(path())).toBe(false);
  });

  // 【補足】空白だけの --host は誤りとして TypeError にする。黙って既定ホスト（ここでは GH_HOST=ghe.corp）に
  // 問い合わせると、意図しないリポジトリを監視してしまうため。gh は一度も呼ばれない。
  it('refuses a blank --host instead of asking whatever host gh defaults to', () => {
    process.env['GH_HOST'] = 'ghe.corp';
    expect(() => runWatchRepo({ ...args, host: '  ' })).toThrow(TypeError);
    expect(mocks.gh).not.toHaveBeenCalled();
  });

  // 【補足】2 回目は hasNextPage: true（一覧が打ち切られた）なので、ページに無い #2 もカーソルに残る。
  // 出力は新規の #4 だけ。
  it('carries PRs past the cut of the list', () => {
    answer('me', [pr(3), pr(2)], false);
    runWatchRepo(args);
    answer('me', [pr(4), pr(3)], true);
    runWatchRepo(args);
    expect(Object.keys(onDisk().heads).sort()).toEqual(['2', '3', '4']);
    expect(
      printed().map((p) => p.events.map((e) => [e.type, e.number])),
    ).toEqual([[['pr_opened', 4]]]);
  });

  // 【補足】同じリポジトリをフィルター違いの 2 タスク（ラベル指定 / レビュー依頼）が監視するケース。
  // カーソルを共有していると、ラベル指定タスクが #7 のプッシュを「対象外」として記録した時点で
  // レビュー依頼タスク側ではもう変化として検出できなくなる。フィルターごとにカーソルを分けているので、
  // レビュー依頼タスクが pr_pushed を正しく出力することを確認する。
  it("keeps tasks with different filters from taking each other's transitions", () => {
    const labelled = { ...args, labels: ['ready'] };
    const requested = { ...args, reviewRequested: true };
    answer('me', [pr(7)], false);
    runWatchRepo(labelled);
    answer('me', [pr(7)], false);
    runWatchRepo(requested);
    const pushed = pr(7, { headRefOid: 'f'.repeat(40), requested: ['me'] });
    // The labelled task sees the push first; the PR is not labelled.
    // ラベルを指定したタスクが先にプッシュを観測する。
    // この PR にはラベルが付いていない。
    answer('me', [pushed], false);
    runWatchRepo(labelled);
    answer('me', [pushed], false);
    runWatchRepo(requested);
    expect(
      printed().map((p) => p.events.map((e) => [e.type, e.number])),
    ).toEqual([[['pr_pushed', 7]]]);
  });

  // 【補足】出力予算（GATE_OUTPUT_BUDGET_BYTES）の確認。長いタイトルの PR 60 件が一度にプッシュされると
  // 1 行に収まらないので、
  // 1. どの出力行も予算以下
  // 2. 最初の出力には残り件数 deferred が付き、最後の出力には付かない
  // 3. 複数回の実行を通して 60 件すべてがちょうど 1 回ずつ報告される（取りこぼしなし）
  // ことを確認する。
  it('leaves what does not fit the gate output to the next run', () => {
    const many = (sha: string) =>
      Array.from({ length: 60 }, (_, i) =>
        pr(i + 1, { title: 'x'.repeat(250), headRefOid: sha.repeat(40) }),
      );
    answer('me', many('a'), false);
    runWatchRepo({ ...args, limit: 100 });
    answer('me', many('b'), false);
    runWatchRepo({ ...args, limit: 100 });
    answer('me', many('b'), false);
    runWatchRepo({ ...args, limit: 100 });
    answer('me', many('b'), false);
    runWatchRepo({ ...args, limit: 100 });
    const lines = mocks.stdout.mock.calls.map((call) => call[0]);
    for (const line of lines) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(
        GATE_OUTPUT_BUDGET_BYTES,
      );
    }
    const runs = printed();
    expect(runs.length).toBeGreaterThan(1);
    expect(runs[0]!.deferred).toBe(60 - runs[0]!.events.length);
    expect(runs.at(-1)!.deferred).toBeUndefined();
    const numbers = runs.flatMap((run) => run.events.map((e) => e.number));
    expect(numbers.sort((a, b) => a - b)).toEqual(
      Array.from({ length: 60 }, (_, i) => i + 1),
    );
  });

  // 【補足】新規 PR が予算に収まらず次回へ回された場合も、次回は pr_opened として報告されること
  // （カーソルから削除して戻すので「新規」のまま。pushed などに化けない）。
  it('reports new PRs that do not fit on a later run, as opened', () => {
    answer('me', [], false);
    runWatchRepo({ ...args, limit: 100 });
    const many = Array.from({ length: 60 }, (_, i) =>
      pr(i + 1, { title: 'x'.repeat(250) }),
    );
    for (let run = 0; run < 4; run++) {
      answer('me', many, false);
      runWatchRepo({ ...args, limit: 100 });
    }
    const events = printed().flatMap((run) => run.events);
    expect(printed().length).toBeGreaterThan(1);
    expect(new Set(events.map((e) => e.type))).toEqual(new Set(['pr_opened']));
    expect(events.map((e) => e.number).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 60 }, (_, i) => i + 1),
    );
  });

  // 【補足】yargs 経由のコマンドライン（--repo / --limit / --review-requested）が runWatchRepo の
  // 引数に正しく変換されることを確認する。レビュー依頼の付いた #2 のプッシュだけが出力され、
  // --limit 2 が GraphQL の first=2 になる。
  it('maps the command line onto the run, filters included', async () => {
    answer('me', [pr(1), pr(2)], false);
    answer(
      'me',
      [
        pr(1, { headRefOid: 'c'.repeat(40) }),
        pr(2, { headRefOid: 'd'.repeat(40), requested: ['me'] }),
      ],
      false,
    );
    const run = () =>
      yargs()
        .command(watchRepoCommand)
        .parseAsync([
          'watch-repo',
          '--repo',
          'o/r',
          '--limit',
          '2',
          '--review-requested',
        ]);
    await run();
    await run();
    expect(
      printed().map((p) => p.events.map((e) => [e.type, e.number])),
    ).toEqual([[['pr_pushed', 2]]]);
    expect(mocks.gh.mock.calls[0]).toContain('first=2');
  });

  // 【補足】gh の認証ユーザー（viewer）が変わったら、PR に変化が無くてもカーソルに保存し直す。
  // viewer は「自分の PR を除外」「自分へのレビュー依頼」の判定に使われるので、古いままだと誤判定になる。
  it('records a new viewer even when no PR changed', () => {
    answer('me', [pr(1)], false);
    runWatchRepo(args);
    answer('other', [pr(1)], false);
    runWatchRepo(args);
    expect(onDisk().viewer).toBe('other');
    expect(mocks.stdout).not.toHaveBeenCalled();
  });

  // 【補足】オープン PR 数がちょうど --limit と同じでも、hasNextPage が false なら一覧は完全なので
  // 消えた #2 はクローズとして削除する。件数だけで「打ち切りかも」と判断すると削除されず、
  // 再オープン時に pr_opened として通知できなくなる。
  it('drops a closed PR when exactly --limit PRs are open and none is cut', () => {
    answer('me', [pr(1), pr(2)], false);
    runWatchRepo(args);
    expect(Object.keys(onDisk().heads)).toEqual(['1', '2']);

    // #2 closed, #3 opened: still two PRs, the whole list.
    // #2 が閉じ、#3 が開いた。
    // 依然として 2 件で、これが一覧全体である。
    answer('me', [pr(1), pr(3)], false);
    runWatchRepo(args);
    expect(Object.keys(onDisk().heads)).toEqual(['1', '3']);
    // #2 reopened: new to the cursor again.
    // #2 が再度開いたので、カーソルでは再び新規として扱う。
    answer('me', [pr(2), pr(3)], false);
    runWatchRepo(args);
    const printed = mocks.stdout.mock.calls.map(
      (call) =>
        JSON.parse(call[0]) as {
          events: Array<{ type: string; number: number }>;
        },
    );
    expect(printed.at(-1)!.events.map((e) => [e.type, e.number])).toEqual([
      ['pr_opened', 2],
    ]);
  });
});
