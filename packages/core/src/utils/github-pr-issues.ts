/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `gh api graphql` を使って、指定した PR 番号群それぞれの
// 「クローズ参照している Issue（closingIssuesReferences。PR 本文の "Fixes #123" 等）」と
// その状態（open / completed / not_planned）を一括取得する。
// - 主な呼び出し元: packages/cli/src/serve/server/session-pr-refresh.ts（daemon がセッションに
//   紐づく PR の情報を定期的に更新する処理）。SESSION_PR_ISSUE_LIST_LIMIT は
//   packages/core/src/services/session-pr-service.ts（セッション PR のサイドカーファイル）でも使われる。
// - gh バイナリの解決・環境変数・エラーメッセージ整形は ./github-prs.ts と共有している。
// - 戻り値は kind で分岐する判別可能ユニオン（discriminated union）で、例外ではなく値で失敗理由を返す。
import { execFile } from 'node:child_process';
import { findGitRoot } from './gitUtils.js';
import { ghEnv, ghErrorMessage, resolveGhBinary } from './github-prs.js';

// 【補足】gh 呼び出し 1 回のタイムアウト（10 秒）と、stdout の最大バッファ（16 MiB）。
const GH_TIMEOUT_MS = 10_000;
const GH_MAX_BUFFER = 16 * 1024 * 1024;

/** Aliased `pullRequest` lookups per GraphQL call; larger batches are chunked. （1 回の GraphQL 呼び出しに含める、エイリアス付き `pullRequest` 検索の数。これより多い場合は分割する） */
export const GITHUB_PR_ISSUES_BATCH_SIZE = 100;

/**
 * Closing references fetched per PR, and the bound on the issues a session
 * PR sidecar entry keeps: the sidecar reader voids the whole file above it,
 * so the fetch and the schema must share one constant (declared here, the
 * leaf layer, and imported by the sidecar service).
 *
 * 日本語
 * PR ごとに取得するクローズ参照の数であり、セッションの PR サイドカーエントリが保持する Issue 数の
 * 上限でもある。サイドカーの読み取り側はこれを超えるとファイル全体を無効扱いにするので、
 * 取得処理とスキーマは 1 つの定数を共有しなければならない（末端の層であるここで宣言し、
 * サイドカーサービスが import する）。
 */
export const SESSION_PR_ISSUE_LIST_LIMIT = 10;

// 【補足】Issue の状態。GitHub の state（OPEN/CLOSED）と stateReason を 3 値にまとめたもの（mapIssueState 参照）。
export type GitHubIssueState = 'open' | 'completed' | 'not_planned';

export interface GitHubClosingIssue {
  number: number;
  url: string;
  state: GitHubIssueState;
}

export interface GitHubPullRequestIssues {
  url: string;
  issues: GitHubClosingIssue[];
}

// 【補足】fetchGitHubPullRequestIssues() の結果。`kind` の値で TypeScript が型を絞り込める
// （判別可能ユニオン）。Java なら sealed interface + record の組み合わせに相当する。
// - ok: 成功（PR 番号 → PR の URL とクローズ Issue 一覧）
// - not_a_repo: cwd が Git リポジトリ外 / cli_unavailable: gh コマンドが見つからない
// - repo_unresolved: リポジトリ自体を解決できない（構造的な問題）/ failed: 一時的な失敗
export type FetchGitHubPullRequestIssuesResult =
  | { kind: 'ok'; pullRequests: Map<number, GitHubPullRequestIssues> }
  | { kind: 'not_a_repo' }
  | { kind: 'cli_unavailable' }
  /**
   * The repository cannot be looked up at all: gh found no usable GitHub
   * remote, or the remote names a repository GitHub no longer serves
   * (renamed, deleted, access revoked) — structural, unlike a transient
   * `failed`.
   *
   * 日本語
   * リポジトリそのものを検索できない: gh が使える GitHub リモートを見つけられなかったか、
   * リモートが指すリポジトリを GitHub がもう提供していない（改名、削除、アクセス権の剥奪）。
   * 一時的な `failed` とは異なり、構造的な問題。
   */
  | { kind: 'repo_unresolved' }
  | { kind: 'failed'; message: string; gitRoot: string };

// gh resolves the `{owner}`/`{repo}` placeholders before any request; these
// are its diagnostics when the workspace has no usable GitHub remote. Only
// the structural wordings: a GH_HOST mismatch ("… correspond to the GH_HOST
// environment variable") is an environment problem that must stay a
// transient failure, never a reason to retire bindings.
//
// 日本語
// gh はリクエスト前に `{owner}`/`{repo}` プレースホルダーを解決する。以下は、ワークスペースに
// 使える GitHub リモートがない場合の gh の診断メッセージ。構造的な文言だけを対象とする。
// GH_HOST の不一致（"… correspond to the GH_HOST environment variable"）は環境の問題であり、
// 一時的な失敗のままにしなければならない。紐付け（binding）を廃止する理由には決してしない。
const GH_REPO_UNRESOLVED_PATTERN =
  /no git remotes found|point to a known GitHub host/i;

/**
 * One aliased `pullRequest(number:)` lookup per number against the repository
 * `gh` resolves for the cwd (`{owner}`/`{repo}` are gh's own placeholders).
 * `gh pr list` cannot serve this: its `closingIssuesReferences` field carries
 * no issue state, and nesting it under `--state all --limit 500` measurably
 * slows the sweep's list query, while a by-number lookup also reaches PRs
 * outside that window. Exported for tests.
 *
 * 日本語
 * `gh` が cwd に対して解決したリポジトリに対し、番号ごとに 1 つずつエイリアス付きの
 * `pullRequest(number:)` 検索を行うクエリを組み立てる（`{owner}`/`{repo}` は gh 自身の
 * プレースホルダー）。`gh pr list` ではこれを賄えない。その `closingIssuesReferences` フィールドは
 * Issue の状態を持たず、`--state all --limit 500` の下にネストすると定期掃引（sweep）の一覧
 * クエリが目に見えて遅くなる。一方、番号指定の検索ならその範囲外の PR にも届く。テスト用に export している。
 * 【補足】生成例（numbers=[12]）:
 *   query($owner: String!, $name: String!) { repository(owner: $owner, name: $name)
 *   { p12: pullRequest(number: 12) { number url closingIssuesReferences(first: 10) { nodes { ... } } } } }
 * GraphQL のエイリアス（p12:）で、1 リクエストに同じフィールドを複数回並べられる。
 */
export function buildPullRequestIssuesQuery(
  numbers: readonly number[],
): string {
  const lookups = numbers
    .map(
      (number) =>
        `p${number}: pullRequest(number: ${number}) { number url ` +
        `closingIssuesReferences(first: ${SESSION_PR_ISSUE_LIST_LIMIT}) ` +
        `{ nodes { number url state stateReason } } }`,
    )
    .join(' ');
  return (
    'query($owner: String!, $name: String!) ' +
    `{ repository(owner: $owner, name: $name) { ${lookups} } }`
  );
}

// 【補足】gh の JSON 応答の生の形。外部入力なので各フィールドを unknown とし、使う前に型チェックする。
interface GhIssueNode {
  number?: unknown;
  url?: unknown;
  state?: unknown;
  stateReason?: unknown;
}

interface GhPullRequestNode {
  number?: unknown;
  url?: unknown;
  closingIssuesReferences?: { nodes?: unknown } | null;
}

// 【補足】GitHub の state / stateReason を 3 値に変換する。CLOSED 以外は open、
// CLOSED のうち NOT_PLANNED と DUPLICATE は not_planned、それ以外（COMPLETED 等）は completed。
function mapIssueState(state: unknown, stateReason: unknown): GitHubIssueState {
  if (state !== 'CLOSED') return 'open';
  return stateReason === 'NOT_PLANNED' || stateReason === 'DUPLICATE'
    ? 'not_planned'
    : 'completed';
}

// 【補足】1 件の Issue ノードを検証して変換する。番号が正の整数でない、または url が文字列でなければ null（捨てる）。
function mapIssue(node: GhIssueNode): GitHubClosingIssue | null {
  if (
    typeof node.number !== 'number' ||
    !Number.isInteger(node.number) ||
    node.number <= 0 ||
    typeof node.url !== 'string'
  ) {
    return null;
  }
  return {
    number: node.number,
    url: node.url,
    state: mapIssueState(node.state, node.stateReason),
  };
}

interface GhGraphqlError {
  type?: unknown;
  path?: unknown;
}

/** The repository itself resolved to NOT_FOUND (`path: ['repository']`). （リポジトリ自体が NOT_FOUND になった（`path: ['repository']`）ことを表す例外） */
class GhRepositoryNotFoundError extends Error {
  constructor() {
    super('gh api graphql: the repository could not be resolved');
  }
}

/**
 * Parses a `gh api graphql` response. A PR that does not resolve (a binding
 * to another repository's same-numbered PR) comes back as a null alias plus a
 * top-level NOT_FOUND error on that alias; it is simply absent from the
 * result, and the caller's url guard keeps the wrong repository's PR from
 * matching anyway. Any other partial error — a server error nulling an
 * alias, a sub-field error nulling the closing references of a resolved PR
 * — throws: absence must mean "the repository has no such PR", never "the
 * platform hiccupped", because the caller retires merged bindings on it.
 * Throws when the payload carries no repository data at all.
 *
 * 日本語
 * `gh api graphql` の応答を解析する。解決できない PR（別リポジトリの同じ番号の PR への紐付け）は、
 * null のエイリアスと、そのエイリアスに対するトップレベルの NOT_FOUND エラーとして返ってくる。
 * それは単に結果から抜け落ちるだけで、どのみち呼び出し側の URL チェックが別リポジトリの PR との
 * 一致を防ぐ。それ以外の部分的なエラー（サーバーエラーでエイリアスが null になる、サブフィールドの
 * エラーで解決済み PR のクローズ参照が null になる）は例外を投げる。結果に「無い」ことは
 * 「リポジトリにその PR が無い」を意味しなければならず、「プラットフォームが一時的に不調」で
 * あってはならない。呼び出し側はそれを根拠にマージ済みの紐付けを廃止するからである。
 * ペイロードにリポジトリのデータが全く無い場合も例外を投げる。
 * 【補足】error.path の例: ['repository'] → リポジトリ自体が無い（GhRepositoryNotFoundError）、
 * ['repository', 'p12'] → PR #12 だけが無い（許容）、それ以外 → 例外。
 */
export function parsePullRequestIssuesResponse(
  stdout: string,
): Map<number, GitHubPullRequestIssues> {
  const parsed: unknown = JSON.parse(stdout);
  const errors = (parsed as { errors?: unknown } | null)?.errors;
  if (Array.isArray(errors)) {
    for (const error of errors as GhGraphqlError[]) {
      const notFoundAt =
        error.type === 'NOT_FOUND' && Array.isArray(error.path)
          ? error.path
          : undefined;
      if (notFoundAt?.length === 1 && notFoundAt[0] === 'repository') {
        throw new GhRepositoryNotFoundError();
      }
      const aliasNotFound =
        notFoundAt?.length === 2 && notFoundAt[0] === 'repository';
      if (!aliasNotFound) {
        throw new Error(
          `gh api graphql partial error: ${JSON.stringify(error).slice(0, 200)}`,
        );
      }
    }
  }
  const repository = (parsed as { data?: { repository?: unknown } } | null)
    ?.data?.repository;
  if (repository === null || typeof repository !== 'object') {
    throw new Error('unexpected gh output: expected repository data');
  }
  const result = new Map<number, GitHubPullRequestIssues>();
  // 【補足】repository オブジェクトのキーはエイリアス（p12 など）なので、値だけを走査する。
  for (const value of Object.values(repository as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue;
    const pr = value as GhPullRequestNode;
    if (typeof pr.number !== 'number' || typeof pr.url !== 'string') continue;
    const nodes = pr.closingIssuesReferences?.nodes;
    const issues = Array.isArray(nodes)
      ? nodes
          .map((node) => mapIssue(node as GhIssueNode))
          .filter((issue): issue is GitHubClosingIssue => issue !== null)
      : [];
    result.set(pr.number, { url: pr.url, issues });
  }
  return result;
}

// 【補足】`gh api graphql` を子プロセスとして非同期実行し、stdout を Promise で返す。
// `-F owner={owner}` は gh が cwd のリモートから owner/repo を埋める特殊記法。
// コールバック API（execFile）を new Promise で包んで async/await で使えるようにしている。
function runGhGraphql(
  gitRoot: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  query: string,
): Promise<string> {
  const childEnv = ghEnv(env);
  return new Promise((resolve, reject) => {
    execFile(
      resolveGhBinary(childEnv, gitRoot),
      [
        'api',
        'graphql',
        '-F',
        'owner={owner}',
        '-F',
        'name={repo}',
        '-f',
        `query=${query}`,
      ],
      {
        cwd: gitRoot,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: childEnv,
      },
      (error, stdout, stderr) => {
        // gh exits non-zero whenever the response carries GraphQL errors,
        // even with the data of every other alias intact (a NOT_FOUND on
        // one number). Hand the payload back and let the parser decide; a
        // timeout kill leaves a truncated payload and must keep its message.
        //
        // 日本語
        // gh は応答に GraphQL エラーが含まれると、他のエイリアスのデータが無事でも（ある番号で
        // NOT_FOUND が出ただけでも）非 0 で終了する。ペイロードを返してパーサーに判断させる。
        // タイムアウトで kill された場合はペイロードが途中で切れているので、そのエラーメッセージを残す必要がある。
        if (error && (error.killed || !stdout.trim())) {
          // execFile's error carries no stderr of its own; the caller
          // classifies gh's repository-resolution diagnostics from it.
          // execFile のエラーは自前の stderr を持たない。呼び出し側はそれ（付与した stderr）から
          // gh のリポジトリ解決に関する診断メッセージを分類する。
          reject(Object.assign(error, { stderr }));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/**
 * Closing issues (number, url, state) for the given PR numbers of the
 * repository containing `cwd`, keyed by PR number. Shells out to `gh` so the
 * user's existing `gh auth` login applies; the discriminated union mirrors
 * {@link fetchGitHubPullRequests}. Numbers are looked up in chunks of
 * {@link GITHUB_PR_ISSUES_BATCH_SIZE}; a failing chunk fails the call.
 *
 * 日本語
 * `cwd` を含むリポジトリの指定 PR 番号について、クローズ参照している Issue（番号、URL、状態）を
 * PR 番号をキーにして返す。ユーザーの既存の `gh auth` ログインが使えるよう `gh` を子プロセスで
 * 実行する。判別可能ユニオンの形は {@link fetchGitHubPullRequests} と揃えている。番号は
 * {@link GITHUB_PR_ISSUES_BATCH_SIZE} 件ずつのチャンクで検索し、1 つでも失敗すると呼び出し全体が失敗する。
 * 【補足】処理手順: 1) Git ルートを探す 2) 番号を検証・重複除去 3) チャンクごとにクエリ実行
 * 4) ENOENT → cli_unavailable、リポジトリ解決失敗 → repo_unresolved、その他 → failed
 * 5) 応答を解析して Map に集約。チャンクは for ループ内で順番に（直列に）await する。
 */
export async function fetchGitHubPullRequestIssues(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  numbers: readonly number[],
): Promise<FetchGitHubPullRequestIssuesResult> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return { kind: 'not_a_repo' };
  // Safe integers only: an integer-valued double at or beyond 1e21 renders
  // in exponential notation, an invalid GraphQL Int literal that would fail
  // the whole document instead of one alias.
  //
  // 日本語
  // 安全な整数（safe integer）だけを使う。1e21 以上の整数値の double は指数表記で文字列化され、
  // GraphQL の Int リテラルとして不正になり、1 つのエイリアスではなくドキュメント全体を失敗させてしまう。
  // 【補足】`[...new Set(arr)]` は重複除去の定番イディオム（Set で一意化してから配列に戻す）。
  const valid = [
    ...new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0)),
  ];
  const pullRequests = new Map<number, GitHubPullRequestIssues>();
  for (let i = 0; i < valid.length; i += GITHUB_PR_ISSUES_BATCH_SIZE) {
    const chunk = valid.slice(i, i + GITHUB_PR_ISSUES_BATCH_SIZE);
    let stdout: string;
    try {
      stdout = await runGhGraphql(
        gitRoot,
        env,
        buildPullRequestIssuesQuery(chunk),
      );
    } catch (error) {
      // 【補足】ENOENT は実行ファイル（gh）が見つからないことを意味する。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'cli_unavailable' };
      }
      const stderr = (error as { stderr?: unknown }).stderr;
      if (
        typeof stderr === 'string' &&
        GH_REPO_UNRESOLVED_PATTERN.test(stderr)
      ) {
        return { kind: 'repo_unresolved' };
      }
      return {
        kind: 'failed',
        message: ghErrorMessage(error, 'gh api graphql', GH_TIMEOUT_MS),
        gitRoot,
      };
    }
    try {
      for (const [number, entry] of parsePullRequestIssuesResponse(stdout)) {
        pullRequests.set(number, entry);
      }
    } catch (error) {
      if (error instanceof GhRepositoryNotFoundError) {
        return { kind: 'repo_unresolved' };
      }
      return {
        kind: 'failed',
        message: ghErrorMessage(error, 'gh api graphql', GH_TIMEOUT_MS),
        gitRoot,
      };
    }
  }
  return { kind: 'ok', pullRequests };
}
