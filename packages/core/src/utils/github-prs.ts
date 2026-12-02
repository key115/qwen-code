/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: GitHub CLI（`gh`）を子プロセスとして呼び出し、PR（プルリクエスト）の
// 一覧・詳細・変更ファイル・作成、デフォルトブランチ取得、リモート URL の正規化などを行う
// GitHub 連携ユーティリティ集。ユーザーの既存の `gh auth` ログインをそのまま使う（トークンを自前で持たない）。
// - 主な呼び出し元: packages/cli/src/serve/routes/workspace-github-prs.ts（daemon の PR パネル用ルート）、
//   packages/cli/src/serve/server/pr-watch-observation.ts（PR 状態の監視）、
//   packages/cli/src/ui/commands/pr-command.ts（/pr コマンド）、packages/core/src/tools/shell.ts
//   （シェルツールで作った PR をセッションに紐付ける処理）。
// - ほとんどの関数は例外を投げず、`kind` で分岐する判別可能ユニオン（discriminated union）で
//   成功／失敗理由（not_a_repo, cli_unavailable, failed など）を返す設計。
// - gh に渡す環境変数は ghEnv()（./git-branches.ts の gitRemoteEnv を基に機密を除去）で作る。
import { execFile } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  statSync,
} from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { findGitRoot } from './gitUtils.js';
import { gitEnv, gitRemoteEnv } from './git-branches.js';
import { createDebugLogger } from './debugLogger.js';
import type { SessionPrState } from '../services/session-pr-service.js';

const execFileAsync = promisify(execFile);
const debugLogger = createDebugLogger('GITHUB_PRS');

// 【補足】gh 呼び出しの既定タイムアウト（10 秒）と stdout の最大バッファ（16 MiB）。
const GH_TIMEOUT_MS = 10_000;
const GH_MAX_BUFFER = 16 * 1024 * 1024;
// Wire-safety bound for raw gh stderr. The route re-sanitizes workspace paths
// and re-truncates to GITHUB_PR_ERROR_MESSAGE_MAX, so a path that straddles the
// display boundary is still whole here and gets redacted before it is cut.
//
// 日本語
// gh の生の stderr に対する、通信路上の安全のための上限。ルート側でワークスペースのパスを再度
// サニタイズし、GITHUB_PR_ERROR_MESSAGE_MAX まで再度切り詰める。そのため表示上の境界をまたぐ
// パスもここではまだ完全な形で残っており、切り詰められる前に伏せ字（redact）にされる。
const GH_ERROR_RAW_MAX = 4096;

// gh shells out to git for remote operations (the push inside
// `gh pr create`, remote resolution elsewhere), so it needs the
// remote-transport keys gitRemoteEnv restores — a plain gitEnv scrub would
// strip the operator's SSH/askpass configuration from those children.
//
// 日本語
// gh はリモート操作（`gh pr create` 内の push や、その他の箇所でのリモート解決）のために git を
// 子プロセスとして起動するので、gitRemoteEnv が復元するリモート通信用のキーが必要になる。
// 単純な gitEnv による除去だと、運用者の SSH／askpass 設定がそれらの子プロセスから取り除かれてしまう。
// 【補足】XDG_CONFIG_HOME があれば GH_CONFIG_DIR を補い、gh が正しい認証設定ディレクトリを見つけられるようにする。
// GIT_SSL_CAINFO / GIT_SSL_CAPATH（社内 CA 証明書など）も引き継ぐ。
export function ghEnv(
  base?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const source = base ?? process.env;
  const env = gitRemoteEnv(source);
  if (env['GH_CONFIG_DIR'] === undefined && source['XDG_CONFIG_HOME']) {
    env['GH_CONFIG_DIR'] = path.join(source['XDG_CONFIG_HOME'], 'gh');
  }
  for (const key of ['GIT_SSL_CAINFO', 'GIT_SSL_CAPATH']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

/**
 * Where gh lives when the process PATH does not carry the user's
 * package-manager bin directory. A daemon started by launchd (macOS) or a
 * desktop launcher inherits `/usr/bin:/bin:…`, so a bare `execFile('gh')`
 * fails with ENOENT even though the user's own shell runs gh fine — and the
 * failure is silent to every caller (PR binding declines, panels show no
 * PRs). The home-relative entry follows the child environment's HOME,
 * because that is the HOME the child runs under.
 *
 * 日本語
 * プロセスの PATH にユーザーのパッケージマネージャーの bin ディレクトリが含まれない場合の gh の所在。
 * launchd（macOS）やデスクトップランチャーから起動された daemon は `/usr/bin:/bin:…` を継承するので、
 * ユーザー自身のシェルでは gh が問題なく動くのに、素の `execFile('gh')` は ENOENT で失敗する。
 * しかもその失敗はどの呼び出し元にも見えない（PR の紐付けが断られる、パネルに PR が表示されない）。
 * ホーム相対の候補は子プロセスの環境の HOME に従う。子プロセスはその HOME の下で動くため。
 */
const GH_FALLBACK_BINARIES = [
  '/opt/homebrew/bin/gh',
  '/usr/local/bin/gh',
  '/home/linuxbrew/.linuxbrew/bin/gh',
];

/**
 * The gh binary to execute. Returns `'gh'` whenever PATH resolves it, so a
 * machine without gh keeps the pre-existing ENOENT path and its callers'
 * `cli_unavailable` handling; only "PATH is missing the package-manager bin
 * directory" falls back to a known absolute install. The per-user install
 * leads the fallback order: it is the most specific choice for this user.
 *
 * `cwd` is the directory the child runs in (execFile's `cwd`): a relative or
 * empty PATH entry is resolved against the CHILD's directory, not this
 * process's — `PATH=bin` names `<cwd>/bin`, and an empty entry names `<cwd>`
 * itself. Probing them anywhere else reports "PATH cannot resolve gh" for a
 * wrapper gh the spawn would have run.
 *
 * 日本語
 * 実行する gh バイナリを決める。PATH で解決できるなら常に `'gh'` を返すので、gh の無い
 * マシンでは従来どおり ENOENT の経路と、呼び出し側の `cli_unavailable` 処理が維持される。
 * 「PATH にパッケージマネージャーの bin ディレクトリが無い」場合だけ、既知の絶対パスの
 * インストール先にフォールバックする。ユーザー単位のインストール（~/.local/bin/gh）を
 * フォールバック順の先頭にする。このユーザーにとって最も具体的な選択肢だから。
 *
 * `cwd` は子プロセスが動くディレクトリ（execFile の `cwd`）。相対パスや空の PATH 要素は、
 * このプロセスではなく子プロセスのディレクトリを基準に解決される。`PATH=bin` は `<cwd>/bin` を、
 * 空要素は `<cwd>` 自体を指す。それ以外の場所で調べると、spawn なら実行できたはずのラッパー gh に
 * 対して「PATH で gh を解決できない」と誤判定してしまう。
 */
export function resolveGhBinary(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): string {
  const source = env;
  const pathValue = source['PATH'];
  if (
    pathValue &&
    pathValue
      .split(path.delimiter)
      .some((dir) =>
        existsSync(path.join(path.resolve(cwd, dir === '' ? '.' : dir), 'gh')),
      )
  ) {
    return 'gh';
  }
  // A relative HOME would make the per-user candidate a relative path that
  // this probe reads from the spawn directory; skip it rather than turn an
  // odd env shape into a relative `.local/bin/gh`.
  //
  // 日本語
  // HOME が相対パスだと、ユーザー単位の候補が相対パスになり、この調査が spawn ディレクトリから
  // 読むことになってしまう。奇妙な環境を相対の `.local/bin/gh` に変えるより、その候補を飛ばす。
  const home = source['HOME'];
  const candidates = [
    ...(home && path.isAbsolute(home)
      ? [path.join(home, '.local', 'bin', 'gh')]
      : []),
    ...GH_FALLBACK_BINARIES,
  ];
  const fallback = candidates.find((candidate) => existsSync(candidate));
  if (fallback !== undefined) {
    // Which gh ran is otherwise unobservable: version skew or a wrapper that
    // pins GH_TOKEN changes behaviour without failing, and the operator's
    // `gh --version` would describe a different binary.
    //
    // 日本語
    // どの gh が実行されたかは、これがないと観測できない。バージョンのずれや GH_TOKEN を固定する
    // ラッパーは失敗せずに挙動を変えるし、運用者が自分で打つ `gh --version` は別のバイナリを指してしまう。
    debugLogger.debug('gh not on PATH; using fallback binary', {
      binary: fallback,
    });
    return fallback;
  }
  return 'gh';
}

/**
 * The resolved gh binary to redact from a client-visible failure: an absolute
 * install path names the host's HOME, so it must never leave the process. The
 * bare name carries no layout and needs no field.
 *
 * 日本語
 * クライアントに見える失敗情報から伏せるべき、解決済みの gh バイナリ。絶対パスのインストール先は
 * ホストの HOME を含むので、決してプロセス外に出してはならない。素の名前 'gh' はディレクトリ構成を
 * 含まないのでフィールド自体不要。
 */
function fallbackBinaryField(
  env: Readonly<Record<string, string | undefined>>,
  gitRoot: string,
): { binary?: string } {
  const binary = resolveGhBinary(env, gitRoot);
  return binary === 'gh' ? {} : { binary };
}

/** Display cap applied by the route after path sanitization. （パスのサニタイズ後にルートが適用する表示用の文字数上限） */
export const GITHUB_PR_ERROR_MESSAGE_MAX = 512;

// 【補足】PR 一覧で取得する既定件数。
export const GITHUB_PR_LIST_LIMIT = 30;

// 【補足】`gh pr list --json` に渡すフィールド。通常版（パネル表示用、CI ロールアップを含む）と、
// ブランチ対応付けだけに使う軽量版（slim）。statusCheckRollup は重く、大量取得でタイムアウトしやすい。
const GH_PR_LIST_FIELDS =
  'number,title,url,author,headRefName,isDraft,reviewDecision,statusCheckRollup,updatedAt,state';

const GH_PR_LIST_FIELDS_SLIM = 'number,url,headRefName,state';

// 【補足】以下は GitHub の大文字の列挙値（OPEN, APPROVED など）を小文字のリテラル型に正規化した、
// このモジュールの公開データ型。daemon の HTTP ルートを通じて Web UI などのクライアントへ渡る。
export type GitHubPullRequestState = 'open' | 'draft' | 'merged' | 'closed';

export type GitHubPullRequestReviewDecision =
  | 'approved'
  | 'changes_requested'
  | 'review_required';

export type GitHubPullRequestChecks =
  | 'passing'
  | 'failing'
  | 'pending'
  | 'none';

export interface GitHubPullRequest {
  number: number;
  title: string;
  url: string;
  /** Author login, or empty when the account was deleted. （作成者のログイン名。アカウントが削除済みなら空文字） */
  author: string;
  headRefName: string;
  state: GitHubPullRequestState;
  reviewDecision: GitHubPullRequestReviewDecision | null;
  /** Aggregated CI rollup — the raw per-check array stays on the daemon. （集約した CI 結果。チェックごとの生の配列は daemon 内に留める） */
  checks: GitHubPullRequestChecks;
  /** Epoch seconds. （UNIX エポック秒） */
  updatedAt: number;
}

// 【補足】fetchGitHubPullRequests() の結果（判別可能ユニオン）。`kind` で分岐すると TypeScript が
// 各メンバーの型（例: failed なら message / gitRoot がある）に自動で絞り込む。
export type FetchGitHubPullRequestsResult =
  | { kind: 'ok'; pullRequests: GitHubPullRequest[] }
  | { kind: 'not_a_repo' }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      message: string;
      gitRoot: string;
      /**
       * The gh binary this failure ran. Present only when resolution fell back
       * to an absolute install: that exact value is the one a client body must
       * never carry (it names the host's HOME), so route layers redact it
       * before display while the raw message stays available for the log.
       *
       * 日本語
       * この失敗で実行された gh バイナリ。解決が絶対パスのインストール先にフォールバックした
       * 場合にのみ存在する。その値こそクライアントへのレスポンス本文に決して含めてはならない
       * もの（ホストの HOME を含む）なので、ルート層は表示前にそれを伏せ字にし、生のメッセージは
       * ログ用に残しておく。
       */
      binary?: string;
    };

// A cancelled, timed-out, action-required, startup-failed or stale run counts
// as failing, not pending: each leaves the head without a passing result.
// (`gh pr checks` reports cancelled runs in a bucket of their own.)
//
// 日本語
// キャンセル、タイムアウト、要対応（action-required）、起動失敗、古い（stale）実行は、pending ではなく
// failing として数える。いずれも head に成功結果を残さないため。
// （`gh pr checks` はキャンセルされた実行を独立した区分で報告する。）
// 【補足】CheckRun（GitHub Actions 等）の conclusion と、StatusContext（旧式のコミットステータス API）の
// state でそれぞれ失敗とみなす値の集合。
const FAILING_CHECK_RUN_CONCLUSIONS = new Set([
  'FAILURE',
  'CANCELLED',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'STALE',
]);
const FAILING_STATUS_CONTEXT_STATES = new Set(['ERROR', 'FAILURE']);

// 【補足】statusCheckRollup の要素は 2 種類あり、__typename（'CheckRun' / 'StatusContext'）で区別する。
interface GhCheckRun {
  __typename?: string;
  name?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string | null;
}

interface GhStatusContext {
  __typename?: string;
  context?: string;
  state?: string;
}

/** One `statusCheckRollup` entry as `gh … --json` prints it. （`gh … --json` が出力する `statusCheckRollup` の 1 要素） */
export type GitHubCheckRollupEntry = GhCheckRun | GhStatusContext;

function isFailingRollupEntry(entry: GitHubCheckRollupEntry): boolean {
  if (entry.__typename === 'StatusContext') {
    const state = (entry as GhStatusContext).state?.toUpperCase();
    return state !== undefined && FAILING_STATUS_CONTEXT_STATES.has(state);
  }
  const conclusion = (entry as GhCheckRun).conclusion?.toUpperCase();
  return (
    conclusion !== undefined && FAILING_CHECK_RUN_CONCLUSIONS.has(conclusion)
  );
}

/**
 * Reduce a `statusCheckRollup` to one state: any failing entry (a check run
 * concluded as a failure, cancelled, timed out, action-required, startup
 * failure or stale; a status context in error or failure) → `failing`; else
 * any entry without a conclusion or not yet successful → `pending`; else
 * `passing`, or `none` for an empty rollup. One definition for the PR panel
 * and the daemon's PR-state watch.
 *
 * Every entry counts. A rollup lists every run on the head — each trigger of
 * a workflow that runs on several events, each run a review starts, earlier
 * attempts of a re-run job — so a failure a rerun turned green still counts.
 * `gh … --json statusCheckRollup` exports no app, workflow id or event to
 * tell attempts of one check from runs of other triggers. The run id in an
 * Actions check's `detailsUrl` is a URL convention rather than a field, and
 * other apps' checks and status contexts carry nothing like it; a guess from
 * names and times could let a skipped or other-trigger run hide a current
 * failure, so every entry counts.
 *
 * 日本語
 * `statusCheckRollup` を 1 つの状態にまとめる: 失敗したエントリ（失敗・キャンセル・タイムアウト・
 * 要対応・起動失敗・stale で終わったチェック実行、または error／failure のステータスコンテキスト）が
 * 1 つでもあれば `failing`。そうでなく、結論（conclusion）が無い、またはまだ成功していないエントリが
 * あれば `pending`。それ以外は `passing`、空のロールアップなら `none`。PR パネルと daemon の
 * PR 状態監視で共通の 1 つの定義。
 *
 * すべてのエントリを数える。ロールアップには head 上のすべての実行が並ぶ（複数のイベントで動く
 * ワークフローの各トリガー、レビューが開始する各実行、再実行されたジョブの以前の試行）ので、
 * 再実行で緑になった失敗もそのまま数えられる。`gh … --json statusCheckRollup` は、ある
 * チェックの試行と別トリガーの実行を区別するためのアプリ・ワークフロー ID・イベントを出力しない。
 * Actions のチェックの `detailsUrl` に含まれる実行 ID はフィールドではなく URL 上の慣例に過ぎず、
 * 他のアプリのチェックやステータスコンテキストにはそれに相当するものがない。名前や時刻から推測すると、
 * スキップされた実行や別トリガーの実行が現在の失敗を隠してしまい得るので、すべてのエントリを数える。
 */
export function aggregateChecks(
  rollup: readonly GitHubCheckRollupEntry[] | undefined,
): GitHubPullRequestChecks {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none';
  let sawPassing = false;
  let sawPending = false;
  for (const entry of rollup) {
    if (isFailingRollupEntry(entry)) return 'failing';
    if (entry.__typename === 'StatusContext') {
      if ((entry as GhStatusContext).state?.toUpperCase() === 'SUCCESS') {
        sawPassing = true;
      } else {
        sawPending = true;
      }
    } else if ((entry as GhCheckRun).conclusion) {
      sawPassing = true;
    } else {
      sawPending = true;
    }
  }
  if (sawPending) return 'pending';
  return sawPassing ? 'passing' : 'none';
}

// 【補足】GitHub の reviewDecision（大文字の列挙値）を小文字のリテラル型に変換する。未知の値は null。
function mapReviewDecision(
  value: unknown,
): GitHubPullRequestReviewDecision | null {
  switch (value) {
    case 'APPROVED':
      return 'approved';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    case 'REVIEW_REQUIRED':
      return 'review_required';
    default:
      return null;
  }
}

// 【補足】`gh pr list --json` の 1 要素の生の形（外部入力なので全フィールド optional）。
interface GhPrListEntry {
  number?: number;
  title?: string;
  url?: string;
  author?: { login?: string } | null;
  headRefName?: string;
  isDraft?: boolean;
  state?: string;
  reviewDecision?: string | null;
  statusCheckRollup?: Array<GhCheckRun | GhStatusContext>;
  updatedAt?: string;
}

function mapEntry(entry: GhPrListEntry): GitHubPullRequest | null {
  if (typeof entry.number !== 'number') return null;
  const parsed = Date.parse(entry.updatedAt ?? '');
  // `state` is only requested by slim consumers; the panel derives open/draft
  // from isDraft because its field set predates it.
  //
  // 日本語
  // `state` を要求するのは slim の利用者だけ。パネルは open／draft を isDraft から導く。
  // パネルのフィールド構成は state より前から存在するため。
  let state: GitHubPullRequestState;
  switch (entry.state?.toUpperCase()) {
    case 'MERGED':
      state = 'merged';
      break;
    case 'CLOSED':
      state = 'closed';
      break;
    default:
      state = entry.isDraft ? 'draft' : 'open';
      break;
  }
  return {
    number: entry.number,
    title: entry.title ?? '',
    url: entry.url ?? '',
    author: entry.author?.login ?? '',
    headRefName: entry.headRefName ?? '',
    state,
    reviewDecision: mapReviewDecision(entry.reviewDecision),
    checks: aggregateChecks(entry.statusCheckRollup),
    updatedAt: Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000),
  };
}

/** Exported for tests — the exec wrapper stays thin on purpose. （テスト用に export。exec のラッパーは意図的に薄く保っている） */
export function parseGhPrList(stdout: string): GitHubPullRequest[] {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error('unexpected gh output: expected a JSON array');
  }
  // 【補足】各要素を変換し、変換できなかった（null の）要素を除き、更新日時の新しい順に並べる。
  return parsed
    .map((entry) => mapEntry(entry as GhPrListEntry))
    .filter((entry): entry is GitHubPullRequest => entry !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export interface FetchGitHubPullRequestsOptions {
  /** Bound on the returned list; defaults to {@link GITHUB_PR_LIST_LIMIT}. （返す一覧の上限件数。既定は {@link GITHUB_PR_LIST_LIMIT}） */
  limit?: number;
  /** `open` (default, glanceable panel) or `all` (merged/closed heads too). （`open`（既定。一目で見るパネル用）または `all`（マージ済み／クローズ済みも含む）） */
  state?: 'open' | 'all';
  /**
   * Request only number/url/headRefName/state. The panel's CI rollup field
   * makes large `--state all` queries hit GitHub GraphQL server timeouts
   * (504); branch-mapping consumers like PR backfill don't need it.
   *
   * 日本語
   * number/url/headRefName/state だけを要求する。パネル用の CI ロールアップフィールドがあると、
   * 大きな `--state all` クエリが GitHub GraphQL サーバーのタイムアウト（504）に当たる。
   * PR バックフィルのようなブランチ対応付けの利用者にはそれは不要。
   */
  slim?: boolean;
}

/**
 * Run gh in `cwd` with the wrappers' shared conventions (the resolved
 * binary, the scrubbed env, the buffer cap) and resolve its stdout. A
 * failure rejects with execFile's error carrying gh's stderr: the callback
 * error has no stderr of its own (only the promisified form attaches it),
 * and ghErrorMessage reports gh's diagnostic from it instead of Node's
 * "Command failed: <argv>" message.
 *
 * 日本語
 * ラッパー共通の約束事（解決済みバイナリ、除去済みの環境変数、バッファ上限）で `cwd` において gh を
 * 実行し、stdout で resolve する。失敗時は gh の stderr を付けた execFile のエラーで reject する。
 * コールバック版のエラーは自前の stderr を持たない（promisify 版だけが付与する）ので、ここで付け、
 * ghErrorMessage が Node の "Command failed: <argv>" ではなく gh の診断メッセージを報告できるようにする。
 */
function runGh(
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  timeoutMs = GH_TIMEOUT_MS,
): Promise<string> {
  const childEnv = ghEnv(env);
  return new Promise((resolve, reject) => {
    execFile(
      resolveGhBinary(childEnv, cwd),
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: childEnv,
      },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve(stdout);
      },
    );
  });
}

// 【補足】`gh pr list` を実行する。limit は 1〜1000 にクランプする。
function runGhPrList(
  gitRoot: string,
  env?: Readonly<Record<string, string | undefined>>,
  options: FetchGitHubPullRequestsOptions = {},
): Promise<string> {
  const limit = Math.min(
    Math.max(options.limit ?? GITHUB_PR_LIST_LIMIT, 1),
    1000,
  );
  return runGh(
    [
      'pr',
      'list',
      '--state',
      options.state ?? 'open',
      '--limit',
      String(limit),
      '--json',
      options.slim ? GH_PR_LIST_FIELDS_SLIM : GH_PR_LIST_FIELDS,
    ],
    gitRoot,
    env,
  );
}

/** Shared by the sibling `gh` wrappers (PR issues); stays thin on purpose. （兄弟の `gh` ラッパー（PR の Issue 取得）と共用。意図的に薄く保っている） */
// 【補足】gh の失敗（execFile のエラー）から、利用者に見せられる 1 行のメッセージを作る。
// 優先順位: タイムアウト → Node 自身のエラー（文字列 code）→ gh の stderr → 終了コード → シグナル → その他。
// 最後に空白を 1 つにまとめ、GH_ERROR_RAW_MAX 文字に切り詰める。
export function ghErrorMessage(
  error: unknown,
  commandLabel = 'gh pr list',
  timeoutMs = GH_TIMEOUT_MS,
): string {
  const failure = error as {
    killed?: unknown;
    code?: unknown;
    signal?: unknown;
    stderr?: unknown;
  } | null;
  // A timeout kill carries an empty stderr and a "Command failed: gh pr
  // list …" message; name the timeout instead of dumping the argv.
  // タイムアウトで kill された場合は stderr が空で、メッセージは "Command failed: gh pr list …" になる。
  // argv をそのまま出さず、タイムアウトであることを明示する。
  if (failure?.killed === true) {
    return `${commandLabel} timed out after ${timeoutMs / 1000}s`;
  }
  // A string code is Node's own failure (a spawn error, an invalid
  // argument, an overflowing buffer), whose message says what went wrong;
  // anything gh wrote is incidental. Otherwise gh's stderr is the diagnostic, and without one
  // execFile's message is just "Command failed: <argv>" — for a create, the
  // PR title and body — so name the exit instead.
  //
  // 日本語
  // code が文字列なら Node 自身の失敗（spawn エラー、不正な引数、バッファあふれ）で、その
  // メッセージが何が起きたかを説明している。gh が何を書いたかは付随的なもの。それ以外では gh の
  // stderr が診断情報であり、それが無いと execFile のメッセージは単なる "Command failed: <argv>"
  // （create の場合は PR のタイトルと本文を含む）になってしまうので、代わりに終了の仕方を示す。
  let raw: string;
  if (typeof failure?.code === 'string') {
    raw = error instanceof Error ? error.message : String(error);
  } else if (typeof failure?.stderr === 'string' && failure.stderr.trim()) {
    raw = failure.stderr;
  } else if (typeof failure?.code === 'number') {
    raw = `${commandLabel} exited with code ${failure.code}`;
  } else if (typeof failure?.signal === 'string' && failure.signal !== '') {
    raw = `${commandLabel} was killed by ${failure.signal}`;
  } else {
    raw = error instanceof Error ? error.message : String(error);
  }
  return raw.replace(/\s+/g, ' ').trim().slice(0, GH_ERROR_RAW_MAX);
}

/**
 * List open pull requests for the GitHub repo containing `cwd`, newest
 * `updatedAt` first. Shells out to the `gh` CLI so the user's existing
 * `gh auth` login applies; returns a discriminated union instead of throwing
 * so route layers can map each failure mode to a distinct wire code. The
 * optional `env` supplies workspace credentials (e.g. GH_TOKEN / GH_CONFIG_DIR)
 * while the denylist still strips repository selectors.
 *
 * 日本語
 * `cwd` を含む GitHub リポジトリのオープンな PR を、`updatedAt` の新しい順に一覧する。
 * ユーザーの既存の `gh auth` ログインが使えるよう `gh` CLI を子プロセスで実行する。ルート層が
 * 失敗モードごとに別々のエラーコードに対応付けられるよう、例外を投げず判別可能ユニオンを返す。
 * 省略可能な `env` はワークスペースの認証情報（例: GH_TOKEN / GH_CONFIG_DIR）を与えるが、
 * 拒否リスト（denylist）によってリポジトリ選択用の変数は引き続き取り除かれる。
 * 【補足】呼び出し元: packages/cli/src/serve/routes/workspace-github-prs.ts、
 * packages/cli/src/serve/server/session-pr-refresh.ts、packages/cli/src/serve/routes/session-pr-backfill.ts。
 */
export async function fetchGitHubPullRequests(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: FetchGitHubPullRequestsOptions,
): Promise<FetchGitHubPullRequestsResult> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return { kind: 'not_a_repo' };

  let stdout: string;
  try {
    stdout = await runGhPrList(gitRoot, env, options);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error),
      gitRoot,
      ...fallbackBinaryField(ghEnv(env), gitRoot),
    };
  }

  try {
    return { kind: 'ok', pullRequests: parseGhPrList(stdout) };
  } catch (error) {
    return { kind: 'failed', message: ghErrorMessage(error), gitRoot };
  }
}

// ── View one PR ────────────────────────────────────────────
// （1 件の PR を表示する）
// 【補足】ここから下は、daemon の PR 状態監視（packages/cli/src/serve/server/pr-watch-observation.ts）が
// 使う `gh pr view <url>` 系の処理。

const GH_PR_VIEW_FIELDS =
  'url,title,headRefOid,mergeable,state,statusCheckRollup';

/** Upper bound on the failing check names a view reports. （view が報告する失敗チェック名の上限数） */
export const GITHUB_PR_VIEW_FAILING_CHECKS_MAX = 20;

export type GitHubPullRequestMergeable = 'mergeable' | 'conflicting';

/** One PR as `gh pr view <url>` reports it, for the daemon's PR-state watch. （daemon の PR 状態監視用に、`gh pr view <url>` が報告する 1 件の PR） */
export interface GitHubPullRequestView {
  /** The canonical URL `gh` returned (it follows renames and transfers). （`gh` が返した正規 URL（改名や移管にも追従する）） */
  url: string;
  /** Untrusted: the PR author controls it. （信頼できない値: PR の作成者が自由に決められる） */
  title: string;
  /** `headRefOid`: the PR head commit. （`headRefOid`: PR の head コミット） */
  headSha: string;
  /** Draft PRs are `open`: the watch does not distinguish them. （ドラフト PR も `open`。監視側は区別しない） */
  state: SessionPrState;
  /** Absent for `UNKNOWN` (GitHub still computing) or any unrecognised value. （`UNKNOWN`（GitHub が計算中）や未知の値の場合は省略される） */
  mergeable?: GitHubPullRequestMergeable;
  checks: GitHubPullRequestChecks;
  /**
   * Names of the failing rollup entries — `<workflow> / <job>` for a check
   * run of a workflow, as GitHub labels it without its `(event)` suffix,
   * else the check-run `name` or the status `context` — in rollup order,
   * without duplicates, at most {@link GITHUB_PR_VIEW_FAILING_CHECKS_MAX}.
   * An entry without a name is not listed, so this can be empty while
   * `checks` is `failing`. The names come from the PR's workflow files or
   * from whatever posts a check or status to its head, so callers treat them
   * as untrusted text.
   *
   * 日本語
   * 失敗したロールアップエントリの名前。ワークフローのチェック実行なら GitHub の表示どおり
   * `(event)` 接尾辞なしの `<workflow> / <job>`、それ以外はチェック実行の `name` か
   * ステータスの `context`。ロールアップの順序で、重複なし、最大
   * {@link GITHUB_PR_VIEW_FAILING_CHECKS_MAX} 件。名前の無いエントリは載らないので、
   * `checks` が `failing` でもこれが空になり得る。名前は PR のワークフローファイルや、head に
   * チェック／ステータスを投稿する何者かに由来するので、呼び出し側は信頼できないテキストとして扱う。
   * 【補足】packages/cli/src/serve/server/pr-watch-observation.ts で ci_failure 遷移の summary に埋め込まれる。
   * 【推測】その summary がエージェント（LLM）に渡る可能性もあるため、プロンプトインジェクションの観点でも「信頼できない」扱いが重要。
   */
  failingChecks: string[];
}

/**
 * Why a view failed: refused before any process started (`not_a_pr_url`;
 * `cwd_missing` for a working directory that does not exist or is not a
 * directory, `cwd_unusable` for one that cannot be inspected or entered),
 * `gh` failed or was killed at the timeout (`gh_failed`, `timed_out`), or
 * its output did not parse (`unparsable`).
 *
 * 日本語
 * view が失敗した理由: プロセス起動前に拒否された（`not_a_pr_url`。作業ディレクトリが存在しない
 * またはディレクトリでない場合は `cwd_missing`、調べられない／入れない場合は `cwd_unusable`）、
 * `gh` が失敗したかタイムアウトで kill された（`gh_failed`、`timed_out`）、または出力を解析
 * できなかった（`unparsable`）。
 */
export type GitHubPullRequestViewFailure =
  | 'not_a_pr_url'
  | 'cwd_missing'
  | 'cwd_unusable'
  | 'gh_failed'
  | 'timed_out'
  | 'unparsable';

export type FetchGitHubPullRequestViewResult =
  | { kind: 'ok'; view: GitHubPullRequestView }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      reason: GitHubPullRequestViewFailure;
      message: string;
      /**
       * As for {@link FetchGitHubPullRequestsResult}: present only for a
       * fallback binary.
       * （{@link FetchGitHubPullRequestsResult} と同じく、フォールバックのバイナリを使った場合にのみ存在する）
       */
      binary?: string;
    };

interface GhPrViewEntry {
  url?: unknown;
  title?: unknown;
  headRefOid?: unknown;
  mergeable?: unknown;
  state?: unknown;
  statusCheckRollup?: unknown;
}

/**
 * How GitHub labels a rollup entry: `<workflow> / <job>`, a check name or a
 * status context.
 * （GitHub がロールアップエントリに付けるラベル: `<workflow> / <job>`、チェック名、またはステータスコンテキスト）
 */
function rollupEntryLabel(
  entry: GhCheckRun | GhStatusContext,
): string | undefined {
  if (entry.__typename === 'StatusContext') {
    const context = (entry as GhStatusContext).context;
    return typeof context === 'string' && context !== '' ? context : undefined;
  }
  const { name, workflowName } = entry as GhCheckRun;
  if (typeof name !== 'string' || name === '') return undefined;
  return typeof workflowName === 'string' && workflowName !== ''
    ? `${workflowName} / ${name}`
    : name;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

/** Exported for tests — the exec wrapper stays thin on purpose. （テスト用に export。exec のラッパーは意図的に薄く保っている） */
export function parseGhPrView(stdout: string): GitHubPullRequestView {
  const parsed: unknown = JSON.parse(stdout);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('unexpected gh output: expected a JSON object');
  }
  const entry = parsed as GhPrViewEntry;
  if (typeof entry.url !== 'string' || entry.url === '') {
    throw new Error('unexpected gh output: missing url');
  }
  if (typeof entry.headRefOid !== 'string' || entry.headRefOid === '') {
    throw new Error('unexpected gh output: missing headRefOid');
  }
  let state: SessionPrState;
  switch (typeof entry.state === 'string' ? entry.state.toUpperCase() : '') {
    case 'OPEN':
      state = 'open';
      break;
    case 'MERGED':
      state = 'merged';
      break;
    case 'CLOSED':
      state = 'closed';
      break;
    default:
      throw new Error('unexpected gh output: unknown state');
  }
  // Entries gh would never print — not an object, or a state or conclusion
  // that is neither a string, null nor absent — are dropped rather than
  // failing the whole view.
  //
  // 日本語
  // gh が決して出力しないはずのエントリ（オブジェクトでない、または state / conclusion が文字列・
  // null・未定義のいずれでもない）は、view 全体を失敗させずに取り除く。
  const rollup = Array.isArray(entry.statusCheckRollup)
    ? (entry.statusCheckRollup as Array<GhCheckRun | GhStatusContext>).filter(
        (item) =>
          item !== null &&
          typeof item === 'object' &&
          isOptionalString((item as GhStatusContext).state) &&
          isOptionalString((item as GhCheckRun).conclusion),
      )
    : undefined;
  const failingChecks: string[] = [];
  for (const item of rollup ?? []) {
    if (failingChecks.length >= GITHUB_PR_VIEW_FAILING_CHECKS_MAX) break;
    if (!isFailingRollupEntry(item)) continue;
    const name = rollupEntryLabel(item);
    if (name !== undefined && !failingChecks.includes(name)) {
      failingChecks.push(name);
    }
  }
  const view: GitHubPullRequestView = {
    url: entry.url,
    title: typeof entry.title === 'string' ? entry.title : '',
    headSha: entry.headRefOid,
    state,
    checks: aggregateChecks(rollup),
    failingChecks,
  };
  // UNKNOWN (still computing) and anything unrecognised map to absent, so a
  // caller never overwrites a known value with a guess.
  // UNKNOWN（計算中）と未知の値は「無し」に対応付け、呼び出し側が既知の値を推測で上書きしないようにする。
  const mergeable =
    typeof entry.mergeable === 'string' ? entry.mergeable.toUpperCase() : '';
  if (mergeable === 'MERGEABLE') view.mergeable = 'mergeable';
  else if (mergeable === 'CONFLICTING') view.mergeable = 'conflicting';
  return view;
}

/**
 * `/owner/repo/pull/<number>` with GitHub's name characters, optionally
 * followed by a tab path (`/files`) or a `.diff` / `.patch` suffix — the
 * spellings the refresh's `pullRequestKey` tolerates, narrowed to the
 * characters GitHub allows in owner and repository names.
 *
 * 日本語
 * GitHub の名前に使える文字で構成された `/owner/repo/pull/<number>`。その後にタブのパス
 * （`/files`）や `.diff` / `.patch` 接尾辞が続いてもよい。これはリフレッシュ処理の
 * `pullRequestKey` が許容する綴りを、GitHub が owner 名とリポジトリ名に許す文字に絞ったもの。
 */
const PULL_REQUEST_URL_PATH =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/|\.diff$|\.patch$|$)/;

/**
 * The URL to hand `gh pr view`: `<scheme>//<host>/<owner>/<repo>/pull/<n>`
 * rebuilt from the parsed input, or undefined when the input is not an
 * http(s) pull request URL. Rebuilding drops credentials, a query, a
 * fragment, any tab path or `.diff` / `.patch` suffix and leading zeros of
 * the number, and anything
 * outside the accepted spellings — an issue URL, `/PULL/7` or `/pull/0`
 * (which `gh` would take as a branch name), a percent-encoded name — never
 * reaches it.
 *
 * 日本語
 * `gh pr view` に渡す URL。解析した入力から `<scheme>//<host>/<owner>/<repo>/pull/<n>` を
 * 組み立て直したもの。入力が http(s) の PR URL でなければ undefined。組み立て直すことで、
 * 認証情報、クエリ、フラグメント、タブのパスや `.diff` / `.patch` 接尾辞、番号の先頭のゼロが
 * 落ち、受け付ける綴り以外のもの（Issue の URL、`/PULL/7` や `/pull/0`（`gh` がブランチ名と
 * 解釈してしまう）、パーセントエンコードされた名前）は決して gh に届かない。
 * 【補足】例: "https://user:pw@github.com/o/r/pull/007/files?x=1#y" → "https://github.com/o/r/pull/7"。
 */
export function pullRequestViewUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  const match = PULL_REQUEST_URL_PATH.exec(parsed.pathname);
  const number = match ? Number(match[3]) : Number.NaN;
  if (!match || !Number.isSafeInteger(number) || number < 1) return undefined;
  const [, owner, repo] = match;
  return `${parsed.protocol}//${parsed.host}/${owner}/${repo}/pull/${number}`;
}

/** Why `cwd` cannot host a `gh pr view`, or undefined when it can. （`cwd` で `gh pr view` を実行できない理由。実行できるなら undefined） */
// 【補足】stat でディレクトリか確認し、accessSync(X_OK) で「中に入れる（実行権限がある）」かを確認する。
function viewWorkingDirectoryProblem(
  cwd: string,
): { reason: 'cwd_missing' | 'cwd_unusable'; message: string } | undefined {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(cwd).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? {
          reason: 'cwd_missing',
          message: 'gh pr view working directory does not exist',
        }
      : {
          reason: 'cwd_unusable',
          message: `gh pr view working directory cannot be inspected (${code ?? 'unknown error'})`,
        };
  }
  if (!isDirectory) {
    return {
      reason: 'cwd_missing',
      message: 'gh pr view working directory is not a directory',
    };
  }
  try {
    accessSync(cwd, fsConstants.X_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      reason: 'cwd_unusable',
      message: `gh pr view working directory cannot be entered (${code ?? 'unknown error'})`,
    };
  }
  return undefined;
}

function runGhPrView(
  url: string,
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  return runGh(['pr', 'view', url, '--json', GH_PR_VIEW_FIELDS], cwd, env);
}

/**
 * View one PR by its web URL with the `gh` CLI. Going by URL, never by
 * number, makes `gh` resolve the PR's own repository instead of the one the
 * working directory belongs to, so `cwd` only sets where the child runs; it
 * must be an existing directory the process can enter (otherwise the view
 * fails as `cwd_missing` or `cwd_unusable` before any process starts), and
 * the caller passes a private one,
 * because `gh` resolution (`resolveGhBinary`) treats relative or empty
 * `PATH` entries as relative to it. The optional `env` supplies credentials
 * (`GH_TOKEN`, `GH_CONFIG_DIR`) as for {@link fetchGitHubPullRequests}. An
 * input that is not a pull request URL is refused before any process starts
 * ({@link pullRequestViewUrl}). There is no host check: `gh` sends the
 * credential it holds for whatever host the URL names (for an Enterprise
 * Server host, `GH_ENTERPRISE_TOKEN`), so callers restrict `url` to the
 * GitHub hosts they allow before calling.
 *
 * 日本語
 * Web URL を指定して `gh` CLI で 1 件の PR を表示する。番号ではなく URL で指定することで、
 * `gh` は作業ディレクトリが属するリポジトリではなく PR 自身のリポジトリを解決する。そのため
 * `cwd` は子プロセスが動く場所を決めるだけ。ただし存在し、プロセスが入れるディレクトリで
 * なければならず（そうでなければプロセス起動前に `cwd_missing` か `cwd_unusable` で失敗する）、
 * 呼び出し側は専用（private）のディレクトリを渡す。`gh` の解決（`resolveGhBinary`）は相対パスや
 * 空の `PATH` 要素をそれを基準に扱うため。省略可能な `env` は {@link fetchGitHubPullRequests} と
 * 同様に認証情報（`GH_TOKEN`、`GH_CONFIG_DIR`）を与える。PR の URL でない入力はプロセス起動前に
 * 拒否される（{@link pullRequestViewUrl}）。ホストのチェックは行わない。`gh` は URL が指すホストに
 * 対して保持している認証情報（Enterprise Server のホストなら `GH_ENTERPRISE_TOKEN`）を送るので、
 * 呼び出し側は呼ぶ前に `url` を許可した GitHub ホストに制限すること。
 * 【補足】セキュリティ上の注意点: 任意ホストの URL を渡すと、そのホストへ認証トークンが送られ得る。
 */
export async function fetchGitHubPullRequestView(
  url: string,
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<FetchGitHubPullRequestViewResult> {
  const viewUrl = pullRequestViewUrl(url);
  if (viewUrl === undefined) {
    return {
      kind: 'failed',
      reason: 'not_a_pr_url',
      message: 'not a pull request URL',
    };
  }
  // A missing working directory fails the spawn with ENOENT, which would
  // otherwise read as "gh is not installed", and one that cannot be entered
  // fails it with EACCES, which would read as a problem with gh.
  //
  // 日本語
  // 作業ディレクトリが存在しないと spawn が ENOENT で失敗し、それは「gh がインストールされていない」と
  // 誤読されてしまう。入れないディレクトリだと EACCES で失敗し、gh の問題と誤読される。だから先に調べる。
  const cwdProblem = viewWorkingDirectoryProblem(cwd);
  if (cwdProblem !== undefined) {
    return { kind: 'failed', ...cwdProblem };
  }
  let stdout: string;
  try {
    stdout = await runGhPrView(viewUrl, cwd, env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      reason:
        (error as { killed?: unknown } | null)?.killed === true
          ? 'timed_out'
          : 'gh_failed',
      message: ghErrorMessage(error, 'gh pr view'),
      ...fallbackBinaryField(ghEnv(env), cwd),
    };
  }
  try {
    return { kind: 'ok', view: parseGhPrView(stdout) };
  } catch (error) {
    return {
      kind: 'failed',
      reason: 'unparsable',
      message: ghErrorMessage(error, 'gh pr view'),
    };
  }
}

// ── PR changed files ───────────────────────────────────────
// （PR の変更ファイル）
// 【補足】ここから下は、PR の変更ファイル一覧と規模（追加・削除行数）を取得する処理。
// packages/cli/src/serve/routes/workspace-github-prs.ts から使われる。

const GH_PR_FILES_FIELDS = 'files,additions,deletions,headRefOid,changedFiles';

/** Upper bound on the per-file rows a PR files result reports. （PR の変更ファイル結果が報告するファイル行数の上限） */
export const GITHUB_PR_FILES_MAX = 300;

export interface GitHubPullRequestFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface GitHubPullRequestFiles {
  files: GitHubPullRequestFile[];
  /**
   * Changed files absent from `files`. `gh` itself truncates the `files` array
   * (100 rows on current CLI) below this helper's {@link GITHUB_PR_FILES_MAX}
   * cap, so the count is derived from `changedFiles` (the PR-wide total) rather
   * than from the code cap alone.
   *
   * 日本語
   * `files` に含まれない変更ファイルの数。`gh` 自身が `files` 配列を、このヘルパーの
   * {@link GITHUB_PR_FILES_MAX} 上限より少ない件数（現行 CLI では 100 行）に切り詰めるので、
   * この数はコード側の上限だけからではなく `changedFiles`（PR 全体の合計）から導出する。
   */
  hiddenCount: number;
  /** PR-wide totals (cover hidden rows too), for the scale header. （PR 全体の合計（隠れた行も含む）。規模表示のヘッダー用） */
  additions: number;
  deletions: number;
  /** `headRefOid`: the PR head commit, used to scope commit fallback. （`headRefOid`: PR の head コミット。コミット単位のフォールバックの範囲決めに使う） */
  headSha: string;
}

export type FetchGitHubPullRequestFilesResult =
  | { kind: 'ok'; files: GitHubPullRequestFiles }
  | { kind: 'not_a_repo' }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      message: string;
      gitRoot: string;
      /** See {@link FetchGitHubPullRequestsResult} — the fallback gh binary. （{@link FetchGitHubPullRequestsResult} 参照。フォールバックした gh バイナリ） */
      binary?: string;
      /**
       * Machine-readable caller-error classification, so the route maps a bad
       * slug to 400 without matching the human-readable prose (which a reword
       * would silently break). Mirrors the view helper's `reason`.
       *
       * 日本語
       * 機械可読な、呼び出し側起因のエラー分類。ルートが不正な slug（owner/repo）を、人間向けの
       * 文章（言い回しを変えると黙って壊れる）に依存せずに 400 に対応付けられるようにする。
       * view ヘルパーの `reason` と同じ考え方。
       */
      reason?: 'invalid_repo';
    };

interface GhPrFileEntry {
  path?: unknown;
  additions?: unknown;
  deletions?: unknown;
}

// 【補足】有限な非負の数なら切り捨てた整数を、それ以外（文字列、NaN、負数など）は 0 を返す。
function nonNegativeNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/** Exported for tests — the exec wrapper stays thin on purpose. （テスト用に export。exec のラッパーは意図的に薄く保っている） */
export function parseGhPrFiles(stdout: string): GitHubPullRequestFiles {
  const parsed: unknown = JSON.parse(stdout);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('unexpected gh output: expected a JSON object');
  }
  const entry = parsed as {
    files?: unknown;
    additions?: unknown;
    deletions?: unknown;
    headRefOid?: unknown;
    changedFiles?: unknown;
  };
  if (!Array.isArray(entry.files)) {
    throw new Error('unexpected gh output: expected a files array');
  }
  const all: GitHubPullRequestFile[] = [];
  for (const item of entry.files as GhPrFileEntry[]) {
    if (item === null || typeof item !== 'object') continue;
    if (typeof item.path !== 'string' || item.path === '') continue;
    all.push({
      path: item.path,
      additions: nonNegativeNumber(item.additions),
      deletions: nonNegativeNumber(item.deletions),
    });
  }
  const files = all.slice(0, GITHUB_PR_FILES_MAX);
  // Prefer gh's PR-wide totals so the scale header stays accurate even when
  // the per-file list is capped; fall back to summing the parsed rows.
  // ファイルごとの一覧が切り詰められても規模表示が正確になるよう、gh の PR 全体の合計を優先する。
  // 無ければ解析した行を合計する。
  const additions =
    typeof entry.additions === 'number'
      ? nonNegativeNumber(entry.additions)
      : all.reduce((sum, file) => sum + file.additions, 0);
  const deletions =
    typeof entry.deletions === 'number'
      ? nonNegativeNumber(entry.deletions)
      : all.reduce((sum, file) => sum + file.deletions, 0);
  // `gh` truncates `files` well below the code cap, so the hidden count must
  // come from the PR-wide `changedFiles` total, not from the parsed row count.
  // `gh` は `files` をコード側の上限よりかなり少なく切り詰めるので、隠れた件数は解析した行数ではなく
  // PR 全体の `changedFiles` 合計から求めなければならない。
  const totalCount =
    typeof entry.changedFiles === 'number'
      ? nonNegativeNumber(entry.changedFiles)
      : all.length;
  return {
    files,
    hiddenCount: Math.max(0, totalCount - files.length),
    additions,
    deletions,
    headSha: typeof entry.headRefOid === 'string' ? entry.headRefOid : '',
  };
}

/**
 * Fetch a pull request's changed-file list and scale via
 * `gh pr view <number> --json files,…,changedFiles`. By default the number is
 * resolved in the repository containing `cwd` (the session's git cwd). A bound
 * PR may belong to a different repository than the session's checkout, so
 * callers pass its `owner/repo` as `repo` to resolve the number there instead
 * of silently reading a same-numbered local PR. Returns a discriminated union
 * mirroring the sibling PR helpers so route layers can map each failure mode to
 * a distinct wire code.
 *
 * 日本語
 * `gh pr view <number> --json files,…,changedFiles` で PR の変更ファイル一覧と規模を取得する。
 * 既定では番号は `cwd`（セッションの git cwd）を含むリポジトリで解決される。紐付けられた PR は
 * セッションのチェックアウトとは別のリポジトリに属することがあるので、呼び出し側はその
 * `owner/repo` を `repo` として渡し、同じ番号のローカルの PR を黙って読んでしまうのではなく、
 * そのリポジトリで番号を解決させる。兄弟の PR ヘルパーと同じ形の判別可能ユニオンを返すので、
 * ルート層は失敗モードごとに別々のエラーコードに対応付けられる。
 */
export async function fetchGitHubPullRequestFiles(
  cwd: string,
  number: number,
  env?: Readonly<Record<string, string | undefined>>,
  repo?: string,
): Promise<FetchGitHubPullRequestFilesResult> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return { kind: 'not_a_repo' };
  if (!Number.isInteger(number) || number <= 0) {
    return {
      kind: 'failed',
      message: 'invalid pull request number',
      gitRoot,
    };
  }
  // `repo` reaches `gh --repo` argv in its documented [HOST/]OWNER/REPO form.
  // A bound PR on an Enterprise host must keep that host: a bare owner/repo
  // would resolve on github.com (or GH_HOST) and could answer with a foreign
  // same-numbered PR. Accept a plain owner/repo or a bare dotted hostname
  // (optionally :port) prefix — never a URL, whitespace, or a leading '-'
  // (mirroring isSafeLogRange) so a crafted value can never introduce flags.
  // The host must be dotted or carry a port so `owner/repo/extra` can never
  // pass as host-qualified.
  //
  // 日本語
  // `repo` は、ドキュメントにある [HOST/]OWNER/REPO 形式で `gh --repo` の argv に渡る。
  // Enterprise ホスト上の紐付け PR はそのホストを保たなければならない。素の owner/repo だと
  // github.com（または GH_HOST）上で解決され、別リポジトリの同じ番号の PR が返ってくる可能性がある。
  // 素の owner/repo か、ドット付きのホスト名（任意で :port）の接頭辞だけを受け付ける。URL、空白、
  // 先頭の '-' は決して受け付けない（isSafeLogRange と同じ方針）ので、細工した値がフラグ
  // （オプション）を注入することはできない。ホストはドットを含むかポートを持たなければならないので、
  // `owner/repo/extra` がホスト付き形式として通ることはない。
  // 【補足】先頭 '-' の拒否は「引数インジェクション」対策（例: repo='--help' が gh のオプションとして解釈されるのを防ぐ）。
  if (
    repo !== undefined &&
    (repo.startsWith('-') ||
      !(
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
        /^(?:(?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+(?::\d+)?|[A-Za-z0-9-]+:\d+)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(
          repo,
        )
      ))
  ) {
    return {
      kind: 'failed',
      message: 'invalid pull request repository',
      reason: 'invalid_repo',
      gitRoot,
    };
  }

  // 【補足】execFile は引数を配列で渡すのでシェルを経由しない（シェルインジェクションが起きない）。
  const args = ['pr', 'view', String(number), '--json', GH_PR_FILES_FIELDS];
  if (repo !== undefined) args.push('--repo', repo);

  let stdout: string;
  try {
    stdout = await runGh(args, gitRoot, env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh pr view'),
      gitRoot,
      ...fallbackBinaryField(ghEnv(env), gitRoot),
    };
  }

  try {
    return { kind: 'ok', files: parseGhPrFiles(stdout) };
  } catch (error) {
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh pr view'),
      gitRoot,
    };
  }
}

// ── Create PR ──────────────────────────────────────────────
// （PR を作成する）
// 【補足】`gh pr create` のラッパー。packages/cli/src/serve/routes/workspace-github-prs.ts から使われる。

export interface CreateGitHubPullRequestOptions {
  title: string;
  body?: string;
  base?: string;
  head?: string;
}

export type CreateGitHubPullRequestResult =
  | { kind: 'ok'; url: string; number: number | null }
  | { kind: 'not_a_repo' }
  | { kind: 'cli_unavailable' }
  | {
      kind: 'failed';
      message: string;
      gitRoot: string;
      /** See {@link FetchGitHubPullRequestsResult} — the fallback gh binary. （{@link FetchGitHubPullRequestsResult} 参照。フォールバックした gh バイナリ） */
      binary?: string;
    };

// 【補足】PR 作成は push を伴い得るので、通常（10 秒）より長い 30 秒のタイムアウトにしている。
const GH_CREATE_TIMEOUT_MS = 30_000;

function runGhPrCreate(
  gitRoot: string,
  opts: CreateGitHubPullRequestOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const args = ['pr', 'create', '--title', opts.title];
  // Always pass --body so gh never prompts interactively for one.
  // gh が本文を対話的に尋ねてこないよう、常に --body を渡す。
  // 【補足】子プロセスは端末を持たないので、対話プロンプトが出るとタイムアウトまで固まってしまう。
  args.push('--body', opts.body ?? '');
  if (opts.base) args.push('--base', opts.base);
  if (opts.head) args.push('--head', opts.head);
  return runGh(args, gitRoot, env, GH_CREATE_TIMEOUT_MS);
}

/**
 * Create a pull request via `gh pr create`. Returns the PR URL on success.
 *
 * 日本語
 * `gh pr create` で PR を作成する。成功時は PR の URL を返す。
 * 【補足】PR 番号は URL の `/pull/<n>` から取り出す。取り出せなければ number は null。
 */
export async function createGitHubPullRequest(
  cwd: string,
  opts: CreateGitHubPullRequestOptions,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<CreateGitHubPullRequestResult> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return { kind: 'not_a_repo' };

  let stdout: string;
  try {
    stdout = await runGhPrCreate(gitRoot, opts, env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'cli_unavailable' };
    }
    return {
      kind: 'failed',
      message: ghErrorMessage(error, 'gh pr create', GH_CREATE_TIMEOUT_MS),
      gitRoot,
      ...fallbackBinaryField(ghEnv(env), gitRoot),
    };
  }

  // `gh pr create` outputs the PR URL on stdout.
  // `gh pr create` は stdout に PR の URL を出力する。
  const url = stdout.trim();
  const numberMatch = /\/pull\/(\d+)/.exec(url);
  const number = numberMatch ? parseInt(numberMatch[1], 10) : null;
  return { kind: 'ok', url, number };
}

/**
 * Get the default branch as a fully-qualified remote ref (e.g.
 * "origin/main").
 *
 * 日本語
 * デフォルトブランチを、完全修飾のリモート ref（例: "origin/main"）として取得する。
 * 【補足】`git symbolic-ref refs/remotes/origin/HEAD --short` を使う。origin/HEAD が未設定
 * （clone 以外で作ったリポジトリなど）や失敗時は null。
 */
export async function getDefaultBranch(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['symbolic-ref', 'refs/remotes/origin/HEAD', '--short'],
      {
        cwd: gitRoot,
        timeout: 5_000,
        encoding: 'utf8',
        windowsHide: true,
        env: gitEnv(env),
      },
    );
    const raw = stdout.trim();
    if (!raw) return null;
    // Keep the fully-qualified remote ref (e.g. "origin/main"). Callers that
    // build a log range (`<base>..HEAD`) need the remote-tracking ref so a
    // stale local default branch doesn't pull other people's commits into the
    // range; the PR-create path strips the prefix itself for `gh --base`.
    //
    // 日本語
    // 完全修飾のリモート ref（例: "origin/main"）のまま返す。ログ範囲（`<base>..HEAD`）を
    // 組み立てる呼び出し側はリモート追跡 ref が必要。そうしないと古いローカルのデフォルトブランチの
    // せいで他人のコミットが範囲に入ってしまう。PR 作成の経路は `gh --base` 用に自分で接頭辞を外す。
    return raw;
  } catch {
    return null;
  }
}

// ── Git remote → repository identity ─────────────────────────────
// （Git リモート → リポジトリの識別）
// 【補足】ここから下は、リモート URL を Web URL や `host/owner/repo` のキーに正規化して、
// 「紐付けた PR が本当にこのワークスペースのリポジトリのものか」を確かめるための処理。

const GIT_REMOTE_TIMEOUT_MS = 5_000;

/**
 * Converts a git remote URL (https / ssh:// / scp-style `[user@]host:path`)
 * to the repository's web URL without any port — used to build
 * `<repo>/pull/<N>` links and to compare a binding's URL against the
 * workspace repository.
 *
 * 日本語
 * git のリモート URL（https / ssh:// / scp 形式 `[user@]host:path`）を、ポートを含まない
 * リポジトリの Web URL に変換する。`<repo>/pull/<N>` リンクの組み立てや、紐付けの URL と
 * ワークスペースのリポジトリの比較に使う。
 * 【補足】例: "git@github.com:owner/repo.git" → "https://github.com/owner/repo"、
 * "ssh://git@host:2222/o/r.git" → "https://host/o/r"（SSH ポートは捨てる）。
 */
export function normalizeRemoteToWebUrl(remote: string): string | undefined {
  const trimmed = remote.trim();
  if (!trimmed) return undefined;
  let input = trimmed;
  // An ssh:// remote's explicit port is the SSH port, almost never the web
  // port — ssh-derived URLs drop it (scp-style remotes cannot carry one).
  // An http(s) remote's port IS the web port and must survive: a
  // self-hosted `https://ghe.corp:8443/team/repo.git` links on 8443.
  //
  // 日本語
  // ssh:// リモートで明示されたポートは SSH のポートであり、Web のポートであることはまずないので、
  // ssh 由来の URL ではポートを落とす（scp 形式のリモートはそもそもポートを持てない）。
  // http(s) リモートのポートは Web のポートそのものなので残さなければならない。セルフホストの
  // `https://ghe.corp:8443/team/repo.git` は 8443 でリンクする。
  let sshDerived = false;
  if (input.startsWith('ssh://')) {
    input = `https://${input.slice('ssh://'.length)}`;
    sshDerived = true;
  } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input)) {
    // scp-style [user@]host:path — any user, not only `git`.
    // scp 形式 [user@]host:path。ユーザーは `git` に限らない。
    const scp = /^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/.exec(input);
    if (!scp) return undefined;
    // A Windows drive-letter local path (`C:\\src\\origin.git`) matches
    // the scp shape with the drive as "host"; real hostnames are never a
    // single character, drive letters always are.
    //
    // 日本語
    // Windows のドライブレター付きローカルパスは、ドライブを「ホスト」とみなすと scp 形式に
    // 一致してしまう。実際のホスト名が 1 文字であることはなく、ドライブレターは常に 1 文字なので、それで除外する。
    if (/^[A-Za-z]$/.test(scp[1])) return undefined;
    input = `https://${scp[1]}/${scp[2]}`;
    sshDerived = true;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const pathname = url.pathname.replace(/\.git\/?$/, '');
  if (!pathname || pathname === '/') return undefined;
  const host = sshDerived ? url.hostname : url.host;
  return `${url.protocol}//${host}${pathname}`.replace(/\/$/, '');
}

/**
 * Repository identity key (`host/owner/repo`, lowercased) for a GitHub web
 * or PR URL. Used to verify a bound PR URL belongs to the workspace's own
 * repository before persisting or refreshing it.
 *
 * 日本語
 * GitHub の Web URL または PR URL から、リポジトリ識別キー（`host/owner/repo`、小文字化）を作る。
 * 紐付けた PR の URL がワークスペース自身のリポジトリに属するかを、保存やリフレッシュの前に確認するために使う。
 * 【補足】例: "https://www.GitHub.com/Owner/Repo/pull/5" → "github.com/owner/repo"。
 */
export function repoKeyFromWebUrl(webUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(webUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return undefined;
  // Enterprise remotes can carry a `www.` prefix while gh's own URLs never
  // do; the key must canonicalize it or the two never match.
  // Enterprise のリモートは `www.` 接頭辞を持つことがあるが、gh 自身の URL には決して付かない。
  // キーでそれを正規化しないと、両者が一致することはない。
  const hostname = url.hostname.replace(/^www\./, '');
  return `${hostname}/${segments[0]}/${segments[1]}`.toLowerCase();
}

/**
 * Resolves the web URL of the `origin` remote of the repo containing `cwd`
 * (best-effort: undefined when not a repo, no origin, or git stalls past
 * the timeout). Async on purpose — callers run inside daemon request
 * handlers/timers that must not block the event loop.
 *
 * 日本語
 * `cwd` を含むリポジトリの `origin` リモートの Web URL を解決する（ベストエフォート:
 * リポジトリでない、origin が無い、git がタイムアウトを超えて止まった場合は undefined）。
 * 意図的に非同期にしている。呼び出し側は daemon のリクエストハンドラやタイマー内で動いており、
 * イベントループをブロックしてはならないため（同期の execFileSync だと daemon 全体が止まる）。
 */
export function fetchRemoteWebUrl(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      'git',
      ['remote', 'get-url', 'origin'],
      {
        cwd: gitRoot,
        timeout: GIT_REMOTE_TIMEOUT_MS,
        encoding: 'utf8',
        windowsHide: true,
        env: gitEnv(env),
      },
      (error, stdout) => {
        resolve(error ? undefined : normalizeRemoteToWebUrl(stdout));
      },
    );
  });
}

/**
 * The branch's current PR as seen by gh, for `gh pr create` attribution.
 * `none` is a PROVED absence (gh answered for this branch); `error` means
 * gh could not answer (timeout, rate limit, unavailable, unparseable). A
 * caller gating on the pre-run state must decline attribution on `error`
 * rather than read it as "no prior PR", or a branch whose fetch flaked
 * would bind its existing PR as this session's creation.
 *
 * 日本語
 * `gh pr create` の帰属判定（attribution）用に、gh から見たブランチの現在の PR。
 * `none` は「無いことが証明された」状態（gh がこのブランチについて回答した）。`error` は gh が
 * 回答できなかった（タイムアウト、レート制限、利用不可、解析不能）ことを意味する。実行前の状態で
 * 判定する呼び出し側は、`error` を「以前の PR は無い」と読まずに帰属を断らなければならない。
 * そうしないと、取得が一時的に失敗したブランチの既存 PR を、このセッションが作ったものとして紐付けてしまう。
 * 【補足】使い方の流れ（packages/core/src/tools/shell.ts）: シェルで `gh pr create` を実行する前後で
 * これを取得し、「前は none、後は pr」なら、このセッションが作った PR として紐付ける。
 */
export type BranchPullRequestSnapshot =
  | { status: 'none' }
  | { status: 'error' }
  | {
      status: 'pr';
      number: number;
      url: string;
      state: SessionPrState;
      /** The PR's head branch; lets the caller pin branch identity. （PR の head ブランチ。呼び出し側がブランチの同一性を固定できるようにする） */
      headRefName?: string;
    };

/**
 * Resolves the PR gh associates with the current branch of the repo
 * containing `cwd` (`gh pr view` with no argument names one). Used to
 * attribute a `gh pr create` run to the PR it created — command/output
 * text alone cannot prove which printed URL gh itself produced. The state
 * lets the caller decline an already-merged/closed PR a retry merely
 * resolved.
 *
 * 日本語
 * `cwd` を含むリポジトリの現在のブランチに gh が関連付ける PR を解決する（引数なしの
 * `gh pr view` が示すもの）。`gh pr create` の実行を、それが作った PR に帰属させるために使う。
 * コマンドや出力のテキストだけでは、表示されたどの URL を gh 自身が生成したのかを証明できないため。
 * state があることで、呼び出し側は再試行でたまたま解決されただけのマージ済み／クローズ済み PR を断れる。
 */
export function fetchCurrentBranchPullRequest(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<BranchPullRequestSnapshot> {
  const gitRoot = findGitRoot(cwd);
  // No repo proves nothing about a branch's PR — the command may CREATE
  // the repo (clone into the working dir) — so this is an unproven
  // pre-state, not a proved absence; callers decline on `error`.
  //
  // 日本語
  // リポジトリが無いことは、ブランチの PR について何も証明しない（コマンドがリポジトリを作る、
  // つまり作業ディレクトリへ clone する可能性がある）。よってこれは「無いことの証明」ではなく
  // 未証明の事前状態であり、呼び出し側は `error` で断る。
  if (!gitRoot) return Promise.resolve({ status: 'error' });
  const childEnv = ghEnv(env);
  return new Promise((resolve) => {
    execFile(
      resolveGhBinary(childEnv, gitRoot),
      ['pr', 'view', '--json', 'number,url,state,headRefName'],
      {
        cwd: gitRoot,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: childEnv,
      },
      (error, stdout, stderr) => {
        if (error) {
          // gh exits non-zero both when the branch has no PR and on real
          // failures (timeout, rate limit, auth); only the no-PR message
          // is a proved absence — anything else fails closed as `error`.
          //
          // 日本語
          // gh は、ブランチに PR が無い場合も本当の失敗（タイムアウト、レート制限、認証）の場合も
          // 非 0 で終了する。「PR が無い」メッセージだけが無いことの証明であり、それ以外はすべて
          // 安全側に倒して（fail closed）`error` とする。
          resolve(
            /no pull requests found/i.test(stderr)
              ? { status: 'none' }
              : { status: 'error' },
          );
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            number?: number;
            url?: string;
            state?: string;
            headRefName?: string;
          };
          // gh reports OPEN/MERGED/CLOSED; anything else fails closed.
          // gh は OPEN/MERGED/CLOSED を報告する。それ以外は安全側に倒して失敗扱いにする。
          const state = parsed.state?.toLowerCase();
          resolve(
            typeof parsed.number === 'number' &&
              typeof parsed.url === 'string' &&
              (state === 'open' || state === 'merged' || state === 'closed')
              ? {
                  status: 'pr',
                  number: parsed.number,
                  url: parsed.url,
                  state,
                  ...(typeof parsed.headRefName === 'string'
                    ? { headRefName: parsed.headRefName }
                    : {}),
                }
              : { status: 'error' },
          );
        } catch {
          resolve({ status: 'error' });
        }
      },
    );
  });
}

/**
 * The outcome of resolving an explicitly named PR for manual binding:
 * either the gh-resolved snapshot, or a failure with a coarse reason.
 * `unavailable` (gh binary missing) and `timeout` are environmental — the
 * caller should name the cause instead of advising a PR-specific remedy;
 * `failed` covers every other gh failure (auth, rate limit, unknown PR,
 * unparseable output, a missing session working directory), which gh's
 * stderr does not reliably distinguish.
 *
 * 日本語
 * 手動での紐付けのために、明示的に指定された PR を解決した結果。gh が解決したスナップショットか、
 * 大まかな理由付きの失敗のどちらか。`unavailable`（gh バイナリが無い）と `timeout` は環境起因なので、
 * 呼び出し側は PR 固有の対処を勧めるのではなく原因を示すべき。`failed` はそれ以外のすべての gh の失敗
 * （認証、レート制限、不明な PR、解析不能な出力、セッションの作業ディレクトリが無い）を含み、
 * gh の stderr ではそれらを確実には区別できない。
 */
export type PullRequestReferenceResolution =
  | { status: 'pr'; number: number; url: string; state: SessionPrState }
  | { status: 'error'; reason: 'unavailable' | 'timeout' | 'failed' };

/**
 * Resolves an explicitly named PR (a number or a full PR URL) through gh,
 * for manual session binding. Unlike {@link fetchCurrentBranchPullRequest}
 * this is not an attribution gate: the caller already holds user intent
 * naming the PR, and gh only supplies the canonical url/state. On failure
 * a caller holding a full URL may still bind that URL without a state and
 * let the refresh sweep resolve it later.
 *
 * 日本語
 * 明示的に指定された PR（番号または完全な PR URL）を、手動のセッション紐付けのために gh で解決する。
 * {@link fetchCurrentBranchPullRequest} とは異なり、これは帰属判定のゲートではない。呼び出し側は
 * すでに PR を指定するユーザーの意図を持っており、gh は正規の url/state を補うだけ。失敗時でも、
 * 完全な URL を持つ呼び出し側は state なしでその URL を紐付け、後でリフレッシュの定期掃引に
 * 解決させてよい。
 * 【補足】呼び出し元: packages/cli/src/ui/commands/pr-command.ts（/pr コマンドでの手動紐付け）。
 */
export function fetchPullRequestByReference(
  cwd: string,
  reference: string,
): Promise<PullRequestReferenceResolution> {
  const childEnv = ghEnv();
  // A missing cwd spawns the same ENOENT as a missing gh binary; classify
  // it as 'failed' so 'unavailable' keeps meaning "gh is not installed".
  // Check the caller-named cwd BEFORE resolving the git root: findGitRoot
  // only inspects ancestors' .git, so a deleted cwd under a surviving repo
  // would resolve up to that repo and run gh in a checkout the session never
  // referenced (a bare number then binds the ancestor repo's PR).
  //
  // 日本語
  // cwd が無いと、gh バイナリが無いときと同じ ENOENT で spawn が失敗する。'unavailable' が
  // 「gh がインストールされていない」という意味を保つよう、これは 'failed' に分類する。
  // git ルートを解決する前に、呼び出し側が指定した cwd を確認すること。findGitRoot は祖先の .git しか
  // 見ないので、残っているリポジトリの下で削除された cwd はそのリポジトリまで遡って解決され、
  // セッションが一度も参照していないチェックアウトで gh を実行してしまう（その場合、素の番号は
  // 祖先リポジトリの PR を紐付けてしまう）。
  if (viewWorkingDirectoryProblem(cwd)) {
    return Promise.resolve({ status: 'error', reason: 'failed' });
  }
  // A URL names its own repo, but a bare number needs the checkout's repo
  // context; outside a repo gh still runs (and fails) in the given cwd.
  // URL は自分のリポジトリを指定しているが、素の番号にはチェックアウトのリポジトリ文脈が必要。
  // リポジトリ外でも gh は指定された cwd で実行される（そして失敗する）。
  const runDir = findGitRoot(cwd) ?? cwd;
  return new Promise((resolve) => {
    execFile(
      resolveGhBinary(childEnv, runDir),
      ['pr', 'view', reference, '--json', 'number,url,state'],
      {
        cwd: runDir,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: childEnv,
      },
      (error, stdout) => {
        if (error) {
          const reason =
            (error as NodeJS.ErrnoException).code === 'ENOENT'
              ? 'unavailable'
              : (error as { killed?: unknown }).killed === true
                ? 'timeout'
                : 'failed';
          resolve({ status: 'error', reason });
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            number?: number;
            url?: string;
            state?: string;
          };
          // gh reports OPEN/MERGED/CLOSED; anything else fails closed.
          // gh は OPEN/MERGED/CLOSED を報告する。それ以外は安全側に倒して失敗扱いにする。
          const state = parsed.state?.toLowerCase();
          resolve(
            typeof parsed.number === 'number' &&
              typeof parsed.url === 'string' &&
              (state === 'open' || state === 'merged' || state === 'closed')
              ? { status: 'pr', number: parsed.number, url: parsed.url, state }
              : { status: 'error', reason: 'failed' },
          );
        } catch {
          resolve({ status: 'error', reason: 'failed' });
        }
      },
    );
  });
}

/**
 * The checked-out branch name of the repo containing `cwd` (undefined
 * outside a repo, on a detached HEAD, or when git fails). Pins branch
 * identity across the `gh pr create` attribution window: the post-run gh
 * resolution must name this same branch, or a command that switched
 * branches mid-run would bind the new branch's existing PR as this run's
 * creation.
 *
 * 日本語
 * `cwd` を含むリポジトリでチェックアウトされているブランチ名（リポジトリ外、detached HEAD、
 * git の失敗時は undefined）。`gh pr create` の帰属判定の期間を通じてブランチの同一性を固定する。
 * 実行後の gh の解決結果は同じブランチを指していなければならない。そうでないと、実行中に
 * ブランチを切り替えたコマンドが、新しいブランチの既存 PR をこの実行で作ったものとして紐付けてしまう。
 */
export function fetchCurrentBranchName(
  cwd: string,
): Promise<string | undefined> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      'git',
      ['branch', '--show-current'],
      {
        cwd: gitRoot,
        timeout: GIT_REMOTE_TIMEOUT_MS,
        encoding: 'utf8',
        windowsHide: true,
        env: gitEnv(),
      },
      (error, stdout) => {
        const name = stdout.trim();
        resolve(error || name === '' ? undefined : name);
      },
    );
  });
}

export interface AttributionRepoKeys {
  /** Repo key gh resolves for this checkout; undefined when unresolvable. （gh がこのチェックアウトに対して解決するリポジトリキー。解決できなければ undefined） */
  resolved?: string;
  /** The resolved repo's fork-parent key, when it is a fork. （解決したリポジトリがフォークの場合、そのフォーク元（親）のキー） */
  parent?: string;
}

/**
 * The repo identities gh attributes PR operations to from `cwd`: the repo
 * gh resolves for this checkout plus, when it is a fork, its parent — from
 * a fork checkout `gh pr view`/`gh pr create` resolve the PARENT repo
 * (forks host no PRs), so a create legitimately made in that layout carries
 * the parent's key. Both keys are empty when gh cannot answer (no repo, gh
 * unavailable, unparseable); callers pinning repo identity across the
 * attribution window must decline on that state, or an origin retarget
 * inside the window (`git remote set-url`, `gh repo set-default`) would
 * bind a stranger's pre-existing PR.
 *
 * 日本語
 * gh が `cwd` からの PR 操作を帰属させるリポジトリの識別子: gh がこのチェックアウトに対して解決する
 * リポジトリと、それがフォークならその親。フォークのチェックアウトから `gh pr view`/`gh pr create` を
 * 実行すると親リポジトリが解決される（フォークは PR を持たない）ので、その構成で正当に作成された PR は
 * 親のキーを持つ。gh が回答できない場合（リポジトリが無い、gh が使えない、解析不能）は両方のキーが空。
 * 帰属判定の期間を通じてリポジトリの同一性を固定する呼び出し側はその状態で断らなければならない。
 * そうしないと、期間中に origin の向き先を変える操作（`git remote set-url`、`gh repo set-default`）で
 * 他人の既存 PR を紐付けてしまう。
 */
export function fetchAttributionRepoKeys(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<AttributionRepoKeys> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return Promise.resolve({});
  const childEnv = ghEnv(env);
  return new Promise((resolve) => {
    execFile(
      resolveGhBinary(childEnv, gitRoot),
      ['repo', 'view', '--json', 'url,parent'],
      {
        cwd: gitRoot,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: childEnv,
      },
      (error, stdout) => {
        if (error) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as {
            url?: unknown;
            parent?: { url?: unknown } | null;
          };
          const resolved =
            typeof parsed.url === 'string'
              ? repoKeyFromWebUrl(parsed.url)
              : undefined;
          const parentUrl = parsed.parent?.url;
          const parent =
            typeof parentUrl === 'string'
              ? repoKeyFromWebUrl(parentUrl)
              : undefined;
          // 【補足】`...(cond ? { key } : {})` は、値があるときだけプロパティを追加するイディオム
          // （undefined のプロパティを作らない）。
          resolve({
            ...(resolved ? { resolved } : {}),
            ...(parent ? { parent } : {}),
          });
        } catch {
          resolve({});
        }
      },
    );
  });
}
