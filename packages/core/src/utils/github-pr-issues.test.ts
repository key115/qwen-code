/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./github-pr-issues.ts（`gh api graphql` で複数 PR の
// 「クローズ参照 Issue（PR 本文の "Fixes #123" 等）」とその状態を一括取得するモジュール）のユニットテスト。
// - 本体は packages/cli/src/serve/server/session-pr-refresh.ts（daemon がセッションに紐づく PR 情報を
//   定期更新する処理）から使われる。結果はセッションの PR サイドカーファイルに保存され、
//   「マージ済みの紐付けを片付けてよいか」の判断にも使われるため、一時的な失敗を
//   「Issue が 0 件」や「PR が存在しない」と取り違えないことが特に重要。
// - node:child_process の execFile をモックし、gh の stdout/stderr/終了エラーを自由に再現する。
// - 一方 git ルートの判定（.git ディレクトリの有無）は実ファイルで行うため、一時ディレクトリを使う。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】execFile をただの vi.fn() にし、各テストで mockGh() により gh の応答を差し込む。
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

import { execFile } from 'node:child_process';
import {
  GITHUB_PR_ISSUES_BATCH_SIZE,
  SESSION_PR_ISSUE_LIST_LIMIT,
  buildPullRequestIssuesQuery,
  fetchGitHubPullRequestIssues,
  parsePullRequestIssuesResponse,
} from './github-pr-issues.js';

const mockExecFile = vi.mocked(execFile);

// 【補足】execFile のコールバック引数の型（エラー、標準出力、標準エラー出力）。
type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

// Mirrors execFile's real callback shape: stderr arrives as the third
// argument, and the error object itself carries none.
// 本物の execFile のコールバック形式をなぞる: stderr は 3 番目の引数として届き、
// エラーオブジェクト自体は stderr を持たない。
// 【補足】responder は gh に渡された引数を受け取り、返すべき { error, stdout, stderr } を決める関数。
// 本体は execFile を promisify せずコールバック形式で呼ぶため、モックも 4 番目の引数 cb を直接呼ぶ。
function mockGh(
  responder: (args: string[]) => {
    error?: Error & { code?: string; killed?: boolean };
    stdout?: string;
    stderr?: string;
  },
) {
  mockExecFile.mockImplementation(
    (_cmd: unknown, args: unknown, _opts: unknown, cb: unknown) => {
      const { error, stdout, stderr } = responder(args as string[]);
      (cb as ExecCallback)(error ?? null, stdout ?? '', stderr ?? '');
      return {} as ReturnType<typeof execFile>;
    },
  );
}

// 【補足】GraphQL 応答中の 1 PR 分のノード（PR 番号・URL・クローズ参照 Issue 一覧）を作るヘルパー。
// state / stateReason は GitHub API の生の値（'OPEN', 'CLOSED', 'COMPLETED' など大文字）。
function prNode(
  number: number,
  issues: Array<{ number: number; state: string; stateReason?: string }>,
) {
  return {
    number,
    url: `https://github.com/o/r/pull/${number}`,
    closingIssuesReferences: {
      nodes: issues.map((issue) => ({
        number: issue.number,
        url: `https://github.com/o/r/issues/${issue.number}`,
        state: issue.state,
        stateReason: issue.stateReason ?? null,
      })),
    },
  };
}

// gh's stdout for a GraphQL answer; `errors` is present only when given.
// GraphQL 応答としての gh の stdout。`errors` は指定されたときだけ含める。
// 【補足】GraphQL は一部が失敗しても data と errors を同時に返す（部分エラー）ことがあるので、その再現に使う。
const ghOutput = (repository: unknown, errors?: unknown[]) =>
  JSON.stringify({ data: { repository }, ...(errors ? { errors } : {}) });

// A parsed closing issue as the module reports it.
// モジュールが返す形に解析済みのクローズ参照 Issue（期待値用）。
const parsedIssue = (number: number, state: string) => ({
  number,
  url: `https://github.com/o/r/issues/${number}`,
  state,
});

// 【補足】buildPullRequestIssuesQuery: 複数 PR を 1 回の GraphQL で取得するクエリ文字列を作る。
// GraphQL のエイリアス（`p42: pullRequest(number: 42)`）を使い、同じフィールドを番号ごとに別名で並べる。
describe('buildPullRequestIssuesQuery', () => {
  it('aliases one pullRequest lookup per number with a capped closing list', () => {
    const query = buildPullRequestIssuesQuery([42, 7]);
    expect(query).toContain('query($owner: String!, $name: String!)');
    // The variables must feed the repository scope; gh rejects a document
    // that declares but never uses them.
    // 変数はリポジトリの指定に使われなければならない。gh は、宣言したのに使わない変数を含む
    // クエリ文書を拒否する。
    expect(query).toContain('repository(owner: $owner, name: $name)');
    expect(query).toContain('p42: pullRequest(number: 42)');
    expect(query).toContain('p7: pullRequest(number: 7)');
    // The sidecar reader voids the whole file above its per-PR cap, so the
    // fetch bound must be that very constant, not a look-alike literal.
    // サイドカーの読み取り側は PR ごとの上限を超えるとファイル全体を無効にするので、取得数の上限は
    // 見た目が同じリテラルではなく、まさにその定数でなければならない。
    expect(query).toContain(
      `closingIssuesReferences(first: ${SESSION_PR_ISSUE_LIST_LIMIT})`,
    );
    expect(query).toContain('{ number url state stateReason }');
  });
});

// 【補足】parsePullRequestIssuesResponse: gh の JSON 出力を「PR 番号 → { url, issues }」の Map に変換する。
describe('parsePullRequestIssuesResponse', () => {
  // 【補足】状態の変換規則: OPEN → open、CLOSED+COMPLETED → completed、CLOSED+NOT_PLANNED/DUPLICATE → not_planned、
  // 理由なしの CLOSED（古い Issue）→ completed。番号が整数でない・URL が無い等の壊れたノードは捨て、
  // null のエイリアス（p3: 存在しない PR）は結果に含めない。
  it('maps GitHub issue states, dropping unresolved aliases and malformed nodes', () => {
    const output = ghOutput(
      {
        p1: prNode(1, [
          { number: 10, state: 'OPEN' },
          { number: 11, state: 'CLOSED', stateReason: 'COMPLETED' },
          { number: 12, state: 'CLOSED', stateReason: 'NOT_PLANNED' },
          { number: 13, state: 'CLOSED', stateReason: 'DUPLICATE' },
          // Legacy closed issues carry no reason at all.
          // 古いクローズ済み Issue には理由（stateReason）がまったく付いていない。
          { number: 14, state: 'CLOSED' },
        ]),
        p2: {
          number: 2,
          url: 'https://github.com/o/r/pull/2',
          closingIssuesReferences: {
            nodes: [
              { number: 'x', url: 'https://github.com/o/r/issues/9' },
              { number: 0, url: 'https://github.com/o/r/issues/0' },
              { number: 1.5, url: 'https://github.com/o/r/issues/1' },
              { number: 3 },
            ],
          },
        },
        p3: null,
      },
      [{ type: 'NOT_FOUND', path: ['repository', 'p3'] }],
    );

    const result = parsePullRequestIssuesResponse(output);

    expect([...result.keys()]).toEqual([1, 2]);
    expect(result.get(1)?.issues.map((issue) => issue.state)).toEqual([
      'open',
      'completed',
      'not_planned',
      'not_planned',
      'completed',
    ]);
    expect(result.get(1)?.issues[0]).toEqual(parsedIssue(10, 'open'));
    expect(result.get(2)).toEqual({
      url: 'https://github.com/o/r/pull/2',
      issues: [],
    });
  });

  it('rejects any partial error other than an alias-level NOT_FOUND', () => {
    // Absence must mean "no such PR": a server error nulling one alias, or
    // a sub-field error nulling a resolved PR's closing references, would
    // otherwise retire a merged binding with a false empty snapshot.
    // 「無い」は「その PR は存在しない」を意味しなければならない。サーバーエラーで 1 つのエイリアスが
    // null になった場合や、サブフィールドのエラーで解決済み PR のクローズ参照が null になった場合を
    // 受け入れてしまうと、誤った空のスナップショットでマージ済みの紐付けを片付けてしまう。
    // 【補足】許容するのは「エイリアス直下（['repository', 'pN']）の NOT_FOUND」だけで、それ以外の
    // 部分エラーは例外にする、という規則を確認している。
    const parseWithError = (error: unknown) =>
      parsePullRequestIssuesResponse(
        ghOutput({ p1: prNode(1, []), p2: null }, [error]),
      );
    expect(() =>
      parseWithError({
        type: 'INTERNAL_SERVER_ERROR',
        path: ['repository', 'p2'],
      }),
    ).toThrow(/partial error/);
    expect(() =>
      parseWithError({
        type: 'NOT_FOUND',
        path: ['repository', 'p1', 'closingIssuesReferences'],
      }),
    ).toThrow(/partial error/);
    expect(() => parseWithError({ message: 'no type at all' })).toThrow(
      /partial error/,
    );
    expect(
      parseWithError({ type: 'NOT_FOUND', path: ['repository', 'p2'] }).size,
    ).toBe(1);
  });

  // 【補足】data.repository が無い／null の応答（エラー JSON 等）は解析失敗として例外にする。
  it('throws when the payload carries no repository data', () => {
    expect(() =>
      parsePullRequestIssuesResponse(JSON.stringify({ message: 'bad' })),
    ).toThrow(/repository data/);
    expect(() => parsePullRequestIssuesResponse(ghOutput(null))).toThrow(
      /repository data/,
    );
  });
});

// 【補足】fetchGitHubPullRequestIssues(cwd, env, numbers): 公開エントリポイント。
// 1. cwd から git ルートを探す（無ければ not_a_repo、gh は起動しない）
// 2. 番号を検証・重複除去し、GITHUB_PR_ISSUES_BATCH_SIZE 件ずつに分割
// 3. 各バッチで `gh api graphql` を実行し、結果を 1 つの Map にまとめる
// 失敗は例外でなく { kind: 'failed' | 'repo_unresolved' | 'cli_unavailable' | 'not_a_repo' } で返す。
describe('fetchGitHubPullRequestIssues', () => {
  let dir: string;

  beforeEach(() => {
    // 【補足】各テストで新しい一時ディレクトリを作る。`.git` を作るかどうかで「リポジトリ内／外」を切り替える。
    vi.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-pr-issues-test-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】よく使う呼び出し（env なし）と、失敗結果の期待値を作るヘルパー。
  const fetchIssues = (numbers: number[]) =>
    fetchGitHubPullRequestIssues(dir, undefined, numbers);
  const failed = (message: unknown) => ({
    kind: 'failed',
    message,
    gitRoot: dir,
  });
  // 1..BATCH_SIZE+1: one number more than a single gh call carries.
  // 1 から BATCH_SIZE+1 まで: 1 回の gh 呼び出しに載せられる数より 1 つ多い番号列。
  const overOneBatch = () =>
    Array.from(
      { length: GITHUB_PR_ISSUES_BATCH_SIZE + 1 },
      (_, index) => index + 1,
    );

  it('returns not_a_repo outside a git repository and never spawns gh', async () => {
    expect(await fetchIssues([1])).toEqual({ kind: 'not_a_repo' });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  // 【補足】サブディレクトリから呼んでも git ルートを cwd にして gh を起動すること、
  // `{owner}` / `{repo}` プレースホルダ（gh がカレントリポジトリのリモートから埋める）を変数で渡すこと、
  // 10 秒タイムアウト、認証トークン（GH_TOKEN）は引き継ぎつつ GH_REPO は除去することを確認する。
  it('runs gh api graphql at the git root with the repository placeholders', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    const nested = path.join(dir, 'sub');
    fs.mkdirSync(nested);
    mockGh(() => ({
      stdout: ghOutput({ p42: prNode(42, [{ number: 7, state: 'OPEN' }]) }),
    }));

    const result = await fetchGitHubPullRequestIssues(
      nested,
      // GH_REPO would redirect gh's `{owner}`/`{repo}` placeholders to
      // another repository; the sanitized env must not carry it.
      // GH_REPO があると gh の `{owner}`/`{repo}` プレースホルダが別のリポジトリに向いてしまう。
      // サニタイズ済みの環境変数にこれを含めてはならない。
      { GH_TOKEN: 'x', GH_REPO: 'other/repo' },
      [42],
    );

    expect(result).toEqual({
      kind: 'ok',
      pullRequests: new Map([
        [
          42,
          {
            url: 'https://github.com/o/r/pull/42',
            issues: [parsedIssue(7, 'open')],
          },
        ],
      ]),
    });
    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      [
        'api',
        'graphql',
        '-F',
        'owner={owner}',
        '-F',
        'name={repo}',
        '-f',
        `query=${buildPullRequestIssuesQuery([42])}`,
      ],
      expect.objectContaining({
        cwd: dir,
        timeout: 10_000,
        env: expect.objectContaining({ GH_TOKEN: 'x' }),
      }),
      expect.any(Function),
    );
    expect(mockExecFile).toHaveBeenCalledWith(
      expect.stringMatching(/(?:^|[/\\])gh$/),
      expect.any(Array),
      expect.objectContaining({
        env: expect.not.objectContaining({ GH_REPO: 'other/repo' }),
      }),
      expect.any(Function),
    );
  });
  // 【補足】PATH で gh が見つからないとき、~/.local/bin/gh 等のフォールバック先を実行すること
  // （github-prs.ts の resolveGhBinary と同じ解決をこのモジュールも使っている）。
  it('spawns the fallback gh when PATH cannot resolve it', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    const home = path.join(dir, 'home');
    const binary = path.join(home, '.local', 'bin', 'gh');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '');
    mockGh(() => ({ stdout: ghOutput({ p42: prNode(42, []) }) }));

    await fetchGitHubPullRequestIssues(
      dir,
      { PATH: '/nonexistent', HOME: home },
      [42],
    );

    expect(mockExecFile.mock.calls[0]?.[0]).toBe(binary);
  });

  it('derives GH_CONFIG_DIR from XDG_CONFIG_HOME without exposing it', async () => {
    // gh's credentials live at $XDG_CONFIG_HOME/gh; the scrubbed env must
    // re-derive GH_CONFIG_DIR (as github-prs does) or gh falls back to
    // ~/.config/gh and silently loses the operator's login.
    // gh の認証情報は $XDG_CONFIG_HOME/gh にある。除去済みの環境変数では GH_CONFIG_DIR を
    // （github-prs と同様に）導出し直さなければならない。さもないと gh は ~/.config/gh に
    // フォールバックし、運用者のログイン情報を黙って失う。
    // 【補足】GIT_DIR のような git の挙動を変える変数も除去され、別リポジトリを指す囮に騙されないことも確認する。
    fs.mkdirSync(path.join(dir, '.git'));
    let seenEnv: Record<string, string | undefined> | undefined;
    mockExecFile.mockImplementation(
      (_cmd: unknown, _args: unknown, opts: unknown, cb: unknown) => {
        seenEnv = (opts as { env?: Record<string, string | undefined> }).env;
        (cb as ExecCallback)(
          null,
          JSON.stringify({ data: { repository: { p42: prNode(42, []) } } }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      },
    );

    const result = await fetchGitHubPullRequestIssues(
      dir,
      { XDG_CONFIG_HOME: '/tmp/gh-user-config', GIT_DIR: '/tmp/decoy/.git' },
      [42],
    );

    expect(result.kind).toBe('ok');
    expect(seenEnv?.['GH_CONFIG_DIR']).toBe(
      path.join('/tmp/gh-user-config', 'gh'),
    );
    expect(seenEnv).not.toHaveProperty('XDG_CONFIG_HOME');
    expect(seenEnv).not.toHaveProperty('GIT_DIR');
  });

  it('keeps the resolved aliases when gh exits non-zero over a NOT_FOUND number', async () => {
    // A binding to another repository's same-numbered PR does not resolve
    // here; gh reports the GraphQL error with a non-zero exit but still
    // prints every other alias.
    // 別リポジトリの同じ番号の PR への紐付けはここでは解決されない。gh はその GraphQL エラーを
    // 非ゼロ終了で報告するが、他のエイリアスはすべて出力する。
    // 【補足】つまり「終了コードが非ゼロ＝失敗」とは扱わず、stdout が解析できれば成功とみなす。
    fs.mkdirSync(path.join(dir, '.git'));
    mockGh(() => ({
      error: new Error('gh: Could not resolve'),
      stderr: 'gh: Could not resolve to a PullRequest',
      stdout: ghOutput({ p1: prNode(1, []), p2: null }, [
        { type: 'NOT_FOUND', path: ['repository', 'p2'] },
      ]),
    }));

    const result = await fetchIssues([1, 2]);

    expect(result.kind).toBe('ok');
    expect([
      ...(result.kind === 'ok' ? result.pullRequests.keys() : []),
    ]).toEqual([1]);
  });

  // 【補足】タイムアウトで gh が kill された（killed: true）場合、途中まで出力された壊れた JSON の
  // 解析エラーではなく、「タイムアウトした」という本来の原因をメッセージに残す。
  it('keeps the timeout message when a killed gh left a truncated payload', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    mockGh(() => ({
      error: Object.assign(new Error('killed'), { killed: true }),
      stdout: '{"data":{"repository":{"p1":{"number":1,"url":"https://gi',
    }));

    expect(await fetchIssues([1])).toEqual(
      failed('gh api graphql timed out after 10s'),
    );
  });

  // 【補足】エイリアス単位の NOT_FOUND 以外の部分エラー（サーバーエラー等）は、呼び出し全体を失敗にする。
  it('fails the call on a partial error that is not an alias-level NOT_FOUND', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    mockGh(() => ({
      error: new Error('exit 1'),
      stderr: 'gh: server error',
      stdout: ghOutput({ p1: prNode(1, []), p2: null }, [
        { type: 'INTERNAL_SERVER_ERROR', path: ['repository', 'p2'] },
      ]),
    }));

    expect(await fetchIssues([1, 2])).toEqual(
      failed(expect.stringContaining('partial error')),
    );
  });

  it('maps a repository gh cannot resolve to repo_unresolved', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    // One fixture per diagnostic the classifier accepts — gh's wording is
    // no contract, so each alternative is pinned on its own.
    // 分類器が受け入れる診断メッセージごとに 1 つずつ用意する。gh の文言は仕様として保証されて
    // いないので、各パターンを個別に固定する。
    // 【補足】repo_unresolved は「リモートが無い／GitHub を指していない」という構造的な状態で、
    // 一時的な失敗（failed）とは区別して扱われる。
    for (const stderr of [
      'no git remotes found\n',
      'error parsing "owner" value: no git remotes found',
      'none of the git remotes configured for this repository point to a known GitHub host',
    ]) {
      mockGh(() => ({ error: new Error('exit 1'), stderr }));
      expect(await fetchIssues([1])).toEqual({ kind: 'repo_unresolved' });
    }
    // A GH_HOST pointing at another host is an environment problem: gh's
    // own message says unsetting the variable fixes it, so it must stay a
    // transient failure and never retire bindings.
    // 別ホストを指す GH_HOST は環境の問題。gh 自身のメッセージも変数を外せば直ると言っているので、
    // 一時的な失敗のままにし、決して紐付けを片付けてはならない。
    mockGh(() => ({
      error: new Error('exit 1'),
      stderr:
        'error parsing "owner" value: none of the git remotes configured for this repository correspond to the GH_HOST environment variable. Try adding a matching remote or unsetting the variable.',
    }));
    expect(await fetchIssues([1])).toEqual(
      failed(expect.stringContaining('GH_HOST')),
    );
  });

  it('maps a repository GitHub no longer serves to repo_unresolved', async () => {
    // Renamed, deleted, or access revoked: gh resolves the placeholders
    // from the remote, and GitHub answers NOT_FOUND on the repository
    // itself — structural, so merged bindings must converge on it.
    // リネーム・削除・アクセス権の剥奪: gh はリモートからプレースホルダを解決し、GitHub は
    // リポジトリ自体に NOT_FOUND を返す。これは構造的な状態なので、マージ済みの紐付けはこれに収束すべき。
    fs.mkdirSync(path.join(dir, '.git'));
    mockGh(() => ({
      error: new Error('exit 1'),
      stderr: 'gh: Could not resolve to a Repository',
      stdout: ghOutput(null, [{ type: 'NOT_FOUND', path: ['repository'] }]),
    }));

    expect(await fetchIssues([1])).toEqual({ kind: 'repo_unresolved' });
  });

  // 【補足】gh が未インストール（spawn が ENOENT）なら cli_unavailable を返す（UI で「gh を入れてください」等を出す想定）。
  it('maps a missing gh binary to cli_unavailable', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    mockGh(() => ({
      error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
    }));

    expect(await fetchIssues([1])).toEqual({ kind: 'cli_unavailable' });
  });

  // 【補足】stdout が無いときは stderr（例: 認証エラー）をメッセージにし、data の無い JSON は解析失敗として報告する。
  it('reports a failure without output and a payload without data', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    mockGh(() => ({
      error: new Error('exit 1'),
      stderr: 'HTTP 401: Bad credentials',
    }));
    expect(await fetchIssues([1])).toEqual(failed('HTTP 401: Bad credentials'));

    mockGh(() => ({ stdout: JSON.stringify({ message: 'Server Error' }) }));
    expect(await fetchIssues([1])).toEqual(
      failed(expect.stringContaining('repository data')),
    );
  });

  // 【補足】BATCH_SIZE+1 件の番号＋重複（1）＋不正値（0, 負数, 小数）を渡し、
  // 1. 不正値は捨てられ、重複は除かれる
  // 2. 2 回の gh 呼び出しに分割され、2 回目には 101 番だけが入る
  // ことを、モックが受け取ったクエリ文字列から確認する。
  it('chunks large number lists, deduping and dropping invalid numbers', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    const queries: string[] = [];
    mockGh((args) => {
      const query = args[args.length - 1]!;
      queries.push(query);
      const numbers = [...query.matchAll(/pullRequest\(number: (\d+)\)/g)].map(
        (match) => Number(match[1]),
      );
      return {
        stdout: ghOutput(
          Object.fromEntries(
            numbers.map((number) => [`p${number}`, prNode(number, [])]),
          ),
        ),
      };
    });

    const result = await fetchIssues([...overOneBatch(), 1, 0, -3, 2.5]);

    expect(result.kind).toBe('ok');
    expect(result.kind === 'ok' ? result.pullRequests.size : 0).toBe(
      GITHUB_PR_ISSUES_BATCH_SIZE + 1,
    );
    expect(queries).toHaveLength(2);
    expect(queries[1]).toContain(
      `p${GITHUB_PR_ISSUES_BATCH_SIZE + 1}: pullRequest`,
    );
    expect(queries[1]).not.toContain('p1: pullRequest');
    expect(queries.join(' ')).not.toMatch(/number: (-3|0|2\.5)\)/);
  });

  it('never puts a non-safe integer into the document', async () => {
    // 1e21 passes `Number.isInteger` but stringifies as `1e+21`, an invalid
    // Int literal that fails the entire query rather than one alias.
    // 1e21 は `Number.isInteger` を通るが、文字列化すると `1e+21` になる。これは GraphQL の Int
    // リテラルとして不正で、1 つのエイリアスではなくクエリ全体を失敗させてしまう。
    // 【補足】そのため本体は Number.isSafeInteger 相当の判定で安全な整数だけをクエリに入れる。
    fs.mkdirSync(path.join(dir, '.git'));
    let query = '';
    mockGh((args) => {
      query = args[args.length - 1]!;
      return { stdout: ghOutput({ p7: prNode(7, []) }) };
    });

    const result = await fetchIssues([1e21, Number.MAX_SAFE_INTEGER + 2, 7]);

    expect(result.kind).toBe('ok');
    expect(query).toContain('p7: pullRequest(number: 7)');
    expect(query).not.toContain('1e+21');
    expect(query).not.toContain(String(Number.MAX_SAFE_INTEGER + 2));
  });

  // 【補足】途中のバッチが失敗したら、成功済みバッチの結果も返さず全体を失敗にする（不完全な結果で判断させない）。
  it('fails the whole call when a later chunk fails', async () => {
    fs.mkdirSync(path.join(dir, '.git'));
    let calls = 0;
    mockGh(() => {
      calls += 1;
      return calls === 1
        ? { stdout: ghOutput({ p1: prNode(1, []) }) }
        : { error: new Error('boom'), stderr: 'timeout' };
    });

    expect(await fetchIssues(overOneBatch())).toEqual(failed('timeout'));
  });
});
