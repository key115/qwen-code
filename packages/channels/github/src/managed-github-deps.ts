/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Octokit } from '@octokit/rest';
import type {
  ManagedGithubAdapterDeps,
  ManagedGithubClient,
  GithubSettings,
  GithubSendFailure,
} from './managed-github-adapter.js';

// H5f of #12827: the production dependencies of the managed GitHub adapter.
// Token auth and configurable baseUrl mirror the Legacy channel; the egress
// proxy does NOT mirror the Legacy `request.agent` line — @octokit/request v9
// is fetch-era and never reads that option (the Legacy channel is saved only
// by its launcher's global dispatcher). Instead a per-client undici dispatcher
// rides the honoured `request.fetch` hook, scoped to GitHub traffic so the
// control-plane HTTP stays direct — the DingTalk deps' decision. The
// send-failure classification mirrors the Legacy publication audit's
// at-most-once semantics on the managed receipt vocabulary: a provably-unwritten
// definitive refusal is `rejected`, everything ambiguous (rate limits, 5xx,
// network) is `unknown` for the lease reconciler to settle.
//
// 日本語
// #12827 の H5f: マネージド GitHub アダプターの本番用依存（production dependencies）。
// トークン認証と設定可能な baseUrl はレガシーチャネルに合わせている。ただし送信用プロキシ
// （egress proxy）はレガシーの `request.agent` 行を真似ていない — @octokit/request v9 は
// fetch ベースでそのオプションを一切読まないためである（レガシーチャネルが動いているのは、
// ランチャーがグローバルな dispatcher を設定しているおかげにすぎない）。代わりに、尊重される
// `request.fetch` フックにクライアントごとの undici dispatcher を載せ、GitHub 向け通信だけに
// 適用することで、コントロールプレーン（control plane）への HTTP は直結のままにする — DingTalk の
// deps と同じ判断。送信失敗の分類は、レガシーの公開監査（publication audit）の「最大 1 回
// （at-most-once）」の意味論をマネージド版のレシート（receipt）語彙に写したもの:
// 確実に書き込まれていない決定的な拒否は `rejected`、曖昧なもの（レート制限・5xx・ネットワーク障害）は
// すべて `unknown` とし、リース照合器（lease reconciler）に決着を委ねる。
//
// 【補足】このファイルの役割: managed-github-adapter.ts が依存注入（DI）で受け取る
// ManagedGithubAdapterDeps の本番実装を作る。
// - createClient(): Octokit（GitHub REST クライアント）を包み、ManagedGithubClient インターフェース
//   （通知一覧・コメント一覧・既読化・コメント投稿・PR 取得・CI 状態集計など）を提供する。
// - lock(): proper-lockfile で状態ディレクトリの排他ロックを取る（同一エントリの二重起動防止）。
// 呼び出し元: packages/cli/src/commands/channel/managed-github.ts が createManagedGithubDeps(proxy) を呼ぶ。
// テストではこの deps をモックに差し替えることで、実際の GitHub API を叩かずにアダプターを検証できる。

// 【補足】GitHub の二次レート制限（secondary rate limit）／不正利用検知（abuse detection）時の
// エラーメッセージ文言。ヘッダーが無くても文言でレート制限と判定するために使う。
const SECONDARY_RATE_LIMIT_MESSAGE = /secondary rate limit|abuse detection/i;
// The daemon's CI definition (core aggregateChecks' FAILING_CHECK_RUN_CONCLUSIONS,
// lowercased for the REST API): a cancelled, timed-out, action-required,
// startup-failed or stale run counts as failing, not pending — each leaves the
// head without a passing result. Deliberately NOT the retired channel watch's
// aggregate, which excluded cancelled/stale; the bound-session design reuses
// the daemon's semantics so a PR watched by either world sees one CI verdict.
//
// 日本語
// デーモンの CI 定義（core の aggregateChecks の FAILING_CHECK_RUN_CONCLUSIONS を REST API 用に
// 小文字化したもの）: cancelled・timed_out・action_required・startup_failure・stale の実行は
// 「保留中（pending）」ではなく「失敗（failing）」と数える — いずれもヘッド（最新コミット）に
// 成功結果を残さないため。廃止されたチャネル側ウォッチの集計（cancelled/stale を除外していた）とは
// 意図的に異なる。バウンドセッション設計ではデーモンの意味論を再利用し、どちらの仕組みで PR を
// 監視しても CI の判定が 1 つに揃うようにしている。
const FAILING_CHECK_RUN_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
  'stale',
]);
// The retired watch's evidence cap: name at most five failed checks.
// （廃止されたウォッチと同じ証拠（evidence）の上限: 失敗したチェックは最大 5 件まで名前を挙げる。）
const MAX_REPORTED_FAILED_CHECKS = 5;
// GitHub-derived check names ride into a prompt's evidence line; cap each like
// the Legacy prompt's other GitHub-derived display values (%title%, %sender%).
// （GitHub 由来のチェック名はプロンプトの証拠行に載るため、レガシーのプロンプトで GitHub 由来の
// 他の表示値（%title%、%sender%）と同様に 1 件ごとに長さを制限する。）
const MAX_CHECK_NAME_CHARS = 200;
// Mirror the Legacy guard (GithubAdapter.ts MAX_TIMER_DELAY_MS): a hint above
// Node's 32-bit timer limit is clamped to ~1 ms, turning a rate-limit cooldown
// into an immediate retry storm against the already-limited endpoint.
// （レガシーのガード（GithubAdapter.ts の MAX_TIMER_DELAY_MS）に合わせる: Node のタイマーは
// 32 ビット上限を超える待ち時間を約 1 ms に丸めてしまうため、そのままではレート制限の
// クールダウンが、すでに制限中のエンドポイントへの即時リトライの嵐に変わってしまう。）
const MAX_TIMER_DELAY_MS = 2_147_483_647;

// 【補足】Octokit が投げる RequestError のうち、ここで参照するプロパティだけを抜き出した構造的な型。
// TypeScript は構造的型付け（structural typing）なので、クラスを import せずに `as` で読み取れる。
interface GithubRequestError {
  status?: number;
  message?: unknown;
  response?: { headers?: Record<string, string | number> };
}

// 【補足】ヘッダー値（数値または数字だけの文字列）を 0 以上の整数として解釈する。不正値は undefined。
function parseRateLimitCount(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  }
  return typeof value === 'string' && /^\d+$/.test(value)
    ? Number(value)
    : undefined;
}

function rateLimitRemaining(err: unknown): number | undefined {
  return parseRateLimitCount(
    (err as GithubRequestError).response?.headers?.['x-ratelimit-remaining'],
  );
}

/**
 * A 403 or 429 carrying one of GitHub's rate-limit signals: an exhausted
 * budget, `retry-after`, or the secondary-limit wording. Same shape as the
 * Legacy classifier; no single signal is required. Exported for the adapter's
 * watch-pass abort classifier (the retired watch's isWatchPassAbortError).
 *
 * 日本語
 * GitHub のレート制限シグナルのいずれかを伴う 403 または 429: 予算（残り回数）の枯渇、
 * `retry-after` ヘッダー、または二次レート制限の文言。レガシーの分類器と同じ形で、どれか 1 つが
 * 必須というわけではない。アダプターのウォッチパス中断分類器（廃止されたウォッチの
 * isWatchPassAbortError に相当）のために export している。
 */
export function isRateLimitAnswer(err: unknown): boolean {
  const e = err as GithubRequestError;
  return (
    (e.status === 403 || e.status === 429) &&
    (rateLimitRemaining(err) === 0 ||
      e.response?.headers?.['retry-after'] !== undefined ||
      SECONDARY_RATE_LIMIT_MESSAGE.test(String(e.message)))
  );
}

/**
 * How long a rate-limit answer asks to wait: a positive `retry-after`, or a
 * future `x-ratelimit-reset` when the budget is exhausted.
 *
 * 日本語
 * レート制限の応答がどれだけ待つよう求めているか: 正の `retry-after`（秒）、または予算が
 * 枯渇しているときは未来の `x-ratelimit-reset`（UNIX 秒）までの残り時間。戻り値はミリ秒。
 */
function rateLimitWaitHintMs(err: unknown): number | undefined {
  const headers = (err as GithubRequestError)?.response?.headers;
  if (!headers) return undefined;
  const retryAfter = Number(headers['retry-after'] ?? NaN);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
  if (rateLimitRemaining(err) !== 0) return undefined;
  const untilReset = Number(headers['x-ratelimit-reset']) * 1000 - Date.now();
  return Number.isFinite(untilReset) && untilReset > 0 ? untilReset : undefined;
}

/**
 * The send verdict. Definitive (provably unwritten, permanent): credential
 * failure, a gone or inaccessible thread, a validation refusal, a legal
 * block. A rate-limit answer is provably unwritten but transient, so it
 * follows the DingTalk transient→unknown rule instead of terminating the
 * reply. 5xx, network failures and anything unclassified stay unknown.
 *
 * 日本語
 * 送信の判定。決定的（確実に未書き込みで、かつ恒久的）なもの: 認証失敗（401）、消えた／
 * アクセスできないスレッド（404/410）、バリデーションによる拒否（422）、法的ブロック（451）。
 * レート制限の応答は確実に未書き込みだが一時的なので、DingTalk の「一時的 → unknown」規則に従い、
 * 返信を終了させない。5xx、ネットワーク障害、分類できないものはすべて unknown のまま。
 */
function isDefinitiveSendRefusal(err: unknown): boolean {
  const status = (err as GithubRequestError).status;
  if (status === 401 || status === 404 || status === 410) return true;
  if (status === 422 || status === 451) return true;
  if (status === 403) return !isRateLimitAnswer(err);
  return false;
}

/**
 * Per-thread read verdicts a retry cannot heal: the thread is gone or the
 * token lost access (the Legacy classifyThreadFailure "permanent" arm).
 * 401/408/429 and rate-limit answers stay transient — they are shared or
 * retryable, and dropping threads on them would consume notifications while
 * the real problem is global.
 *
 * 日本語
 * リトライしても治らないスレッド単位の読み取り失敗: スレッドが消えた、またはトークンが
 * アクセス権を失った（レガシーの classifyThreadFailure の「permanent」分岐）。401/408/429 と
 * レート制限応答は一時的扱いのまま — これらは全体共通の問題かリトライ可能なものであり、
 * それを理由にスレッドを捨てると、真の問題が全体側にあるのに通知を消費してしまう。
 *
 * 【補足】つまり「4xx のうち 401・408・429・レート制限以外」を恒久的失敗とみなす。
 * managed-github-adapter.ts の通知処理がこの判定で「その通知だけ諦めて先へ進むか」を決める。
 */
export function isDefinitiveGithubReadFailure(err: unknown): boolean {
  const status = (err as GithubRequestError).status;
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 408 &&
    // 429 is a rate limit by status alone: GitHub (or a proxy in front of it)
    // may send it without retry-after or budget headers. The Legacy
    // classifyThreadFailure treats it as shared unconditionally; dropping a
    // thread on a bare 429 would consume notifications during a global limit.
    // （429 はステータスだけでレート制限を意味する: GitHub（またはその前段のプロキシ）は
    // retry-after や予算ヘッダー無しで返すことがある。レガシーの classifyThreadFailure は
    // 無条件に全体共通扱いにしており、素の 429 でスレッドを捨てると全体制限中に通知を消費してしまう。）
    status !== 429 &&
    !isRateLimitAnswer(err)
  );
}

// 【補足】送信失敗を表す Error を作り、`definitive` フラグ（決定的な拒否か）を付ける。
// アダプター側はこのフラグでレシートを rejected / unknown に振り分ける。
// メッセージには HTTP ステータス以外のプロバイダー詳細を含めない（情報漏えい防止）。
function sendFailure(message: string, definitive: boolean): GithubSendFailure {
  const failure = new Error(message) as GithubSendFailure;
  failure.definitive = definitive;
  return failure;
}

// 【補足】設定（token・baseUrl）とプロキシ URL から ManagedGithubClient を組み立てる。
// 処理の流れ:
//   1. proxy 指定時のみ undici の EnvHttpProxyAgent を動的 import で生成（未使用時は読み込まない）。
//   2. Octokit を生成し、dispatcher があれば request.fetch を差し替えて GitHub 通信だけプロキシ経由にする。
//   3. hook.wrap('request') で全リクエストを横取りし、X-Poll-Interval とレート制限ヒントを記録する。
//   4. 各 API 呼び出しを、アダプターが期待する最小限の形へ変換する関数群を返す。
// `import('undici').Dispatcher` は型位置での import 型（実行時に読み込まない）。
async function createClient(
  settings: GithubSettings,
  proxy?: string,
): Promise<ManagedGithubClient> {
  let dispatcher: import('undici').Dispatcher | undefined;
  if (proxy) {
    // Read the constructor off the default namespace: in the bundled CLI a
    // dynamic import of the CJS undici package is default-only, so a named
    // destructure would bind undefined (the DingTalk deps use this shape).
    // （コンストラクターは default 名前空間から取り出す: バンドルされた CLI では CJS パッケージ
    // undici の動的 import が default のみを持つため、名前付きの分割代入だと undefined が
    // 束縛されてしまう（DingTalk の deps も同じ書き方）。）
    const { default: undici } = await import('undici');
    dispatcher = new undici.EnvHttpProxyAgent({
      httpProxy: proxy,
      httpsProxy: proxy,
    });
  }
  const octokit = new Octokit({
    auth: settings.token,
    baseUrl: settings.baseUrl,
    ...(dispatcher
      ? {
          request: {
            fetch: (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
              fetch(url, {
                ...init,
                dispatcher,
              } as RequestInit),
          },
        }
      : {}),
  });
  // Two separate quantities, as in the Legacy channel: a duration floor from
  // X-Poll-Interval, and an absolute cooldown deadline from rate-limit hints.
  // Storing the hint as a never-expiring duration would let one skewed
  // x-ratelimit-reset or bogus retry-after pin the tick loop for weeks.
  //
  // 日本語
  // レガシーチャネルと同様に 2 つの別々の量を持つ: X-Poll-Interval 由来の「時間の下限（duration
  // floor）」と、レート制限ヒント由来の「絶対時刻のクールダウン期限」。ヒントを期限切れにならない
  // 時間長として保存してしまうと、ずれた x-ratelimit-reset や不正な retry-after が 1 つあるだけで
  // tick ループが何週間も止まりかねない。
  //
  // 【補足】これらはクロージャー変数で、下の pollIntervalFloorMs() からアダプターに公開される。
  let pollFloorMs = 0;
  let waitUntilMs = 0;
  // 【補足】Octokit のフック: 全 API リクエストを包んで、成功時は X-Poll-Interval（秒）を、
  // 失敗時はレート制限の待ち時間を記録する。エラーはそのまま再送出（throw）し、呼び出し側で扱う。
  octokit.hook.wrap('request', async (request, options) => {
    try {
      const response = await request(options);
      const poll = Number(response.headers['x-poll-interval']);
      if (Number.isFinite(poll) && poll > 0) pollFloorMs = poll * 1000;
      return response;
    } catch (error) {
      const wait = rateLimitWaitHintMs(error);
      if (wait !== undefined) {
        waitUntilMs = Math.max(waitUntilMs, Date.now() + wait);
      }
      throw error;
    }
  });
  return {
    // 【補足】トークンの持ち主（ボットのログイン名）を取得する。メンション判定や
    // 自分自身のコメントを除外するための accountId として使われる。
    resolveIdentity: async () => {
      try {
        const { data } = await octokit.rest.users.getAuthenticated();
        return data.login;
      } catch {
        // Never echo the provider error: it can carry request detail. The
        // first connect must still surface the failure (a bad token creates
        // no usable client).
        // （プロバイダーのエラーをそのまま出さない: リクエストの詳細を含みうるため。それでも
        // 初回接続では失敗を表面化させる必要がある（不正なトークンでは使えるクライアントにならない）。）
        throw new Error(
          'GitHub identity resolution failed; check the token and network.',
        );
      }
    },
    // 【補足】since 以降に更新された通知を全ページ取得（paginate）し、必要な項目だけに詰め替える。
    // null になりうる title/url は `?? undefined` で undefined に正規化する。
    listNotifications: async (since) => {
      const notifications = await octokit.paginate(
        octokit.rest.activity.listNotificationsForAuthenticatedUser,
        { since, per_page: 100 },
      );
      return notifications.map((notification) => ({
        id: String(notification.id),
        reason: notification.reason,
        updated_at: notification.updated_at,
        subject: {
          title: notification.subject.title ?? undefined,
          url: notification.subject.url ?? undefined,
          type: notification.subject.type,
        },
      }));
    },
    // 【補足】Issue/PR の会話コメント（issue comments）を since 以降で全件取得する。
    listComments: async (owner, repo, issueNumber, since) => {
      const comments = await octokit.paginate(
        octokit.rest.issues.listComments,
        { owner, repo, issue_number: issueNumber, since, per_page: 100 },
      );
      return comments.map((comment) => ({
        id: comment.id,
        node_id: comment.node_id,
        body: comment.body,
        created_at: comment.created_at,
        user: comment.user ? { login: comment.user.login } : null,
      }));
    },
    // 【補足】通知スレッドを既読にする。既読にすると未読一覧から消えるため、アダプターは
    // 対応するイベントをコントロールプレーンへ提出した後にだけ呼ぶ（managed-state.ts の pending 参照）。
    markThreadRead: async (threadId) => {
      const id = Number(threadId);
      if (!Number.isSafeInteger(id)) {
        // Fail loudly rather than putting NaN in the URL.
        // （URL に NaN を入れるくらいなら、はっきり失敗させる。）
        throw new Error(
          `GitHub notification thread id is not numeric: ${threadId}`,
        );
      }
      await octokit.rest.activity.markThreadAsRead({ thread_id: id });
    },
    // 【補足】Issue/PR にコメントを投稿する（エージェントの返信送信）。失敗時は sendFailure() で
    // 決定的（definitive）かどうかを付けた Error に変換して投げ直す。
    postComment: async (owner, repo, issueNumber, body) => {
      try {
        const { data } = await octokit.rest.issues.createComment({
          owner,
          repo,
          issue_number: issueNumber,
          body,
        });
        return { id: data.id };
      } catch (error) {
        const status = (error as GithubRequestError).status;
        throw sendFailure(
          `GitHub comment send failed${typeof status === 'number' ? ` (HTTP ${status})` : ''}.`,
          isDefinitiveSendRefusal(error),
        );
      }
    },
    // 【補足】PR ウォッチ用に PR の現在状態（ヘッド SHA・マージ可否・open/closed）を取得する。
    // アダプターはこれを前回の観測（ベースライン）と比較して head_change / merge_conflict を検出する。
    getPullRequest: async (owner, repo, prNumber) => {
      const { data } = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: prNumber,
      });
      return {
        // Empty strings normalize to absent: the state validator refuses an
        // empty baseline field, so the writer must never persist one.
        // （空文字列は「無し」に正規化する: 状態のバリデーターは空のベースライン項目を拒否するので、
        // 書き込み側が空文字列を永続化してはならない。）
        headSha: data.head?.sha ? data.head.sha : undefined,
        // mergeable === null means GitHub is still computing; the daemon maps
        // UNKNOWN to undefined so it never overwrites the last known state.
        // （mergeable === null は GitHub がまだ計算中であることを示す。デーモンは UNKNOWN を
        // undefined に写すので、最後に分かっている状態を上書きすることはない。）
        mergeableState:
          data.mergeable !== null &&
          typeof data.mergeable_state === 'string' &&
          data.mergeable_state.length > 0
            ? data.mergeable_state
            : undefined,
        state: data.state,
      };
    },
    // 【補足】指定コミット（headSha）の CI 状態を集計する。2 つの情報源を合成する:
    //   1. Checks API（GitHub Actions 等のチェック実行）: ページ単位で走査し、失敗が見つかれば打ち切る。
    //   2. Combined Status API（旧来のコミットステータス）: チェックで失敗が無いときだけ問い合わせる。
    // 優先順位は failing > pending > passing > none（何も無い）。失敗したチェック名の一覧と、
    // その一覧が不完全かどうか（namesIncomplete）も返す。
    getCiStatus: async (owner, repo, headSha) => {
      let sawFailure = false;
      let sawPending = false;
      let sawSuccess = false;
      // The retired watch's honesty marker: the failed-check list handed to
      // the bound agent may be partial (early pagination stop or name cap).
      // （廃止されたウォッチの「正直さ」マーカー: バウンドエージェントに渡す失敗チェック一覧は
      // 部分的かもしれない（ページ取得の早期打ち切り、または名前数の上限による）。）
      let namesIncomplete = false;
      const failedChecks: string[] = [];
      const reportedNames = new Set<string>();
      await octokit.paginate(
        octokit.rest.checks.listForRef,
        { owner, repo, ref: headSha, per_page: 100 },
        // 【補足】paginate の第 3 引数はページごとに呼ばれるマッパー。done() を呼ぶと以降のページ取得を
        // 止める。ここでは集計を副作用で行い、戻り値は使わないので空配列を返している。
        (response, done) => {
          // Octokit's conclusion union omits members the API does return
          // (startup_failure, stale); read them as strings, as the retired
          // watch's aggregate did.
          // （Octokit の conclusion のユニオン型は API が実際に返す値（startup_failure、stale）を
          // 含まないため、廃止されたウォッチの集計と同じく文字列として読む。）
          const runs = response.data as Array<{
            name?: string | null;
            status?: string | null;
            conclusion?: string | null;
          }>;
          for (const run of runs) {
            if (run.status !== 'completed') {
              sawPending = true;
              continue;
            }
            if (
              typeof run.conclusion === 'string' &&
              FAILING_CHECK_RUN_CONCLUSIONS.has(run.conclusion)
            ) {
              sawFailure = true;
              if (typeof run.name === 'string' && run.name.length > 0) {
                const name = run.name.slice(0, MAX_CHECK_NAME_CHARS);
                // One check's re-runs must not spend the whole name budget:
                // dedupe before counting against the cap. The marker stays
                // conservative — any failing run whose name is not listed (a
                // repeat or past the cap) means the list names only part of
                // the breakage.
                // （1 つのチェックの再実行が名前の枠を使い切ってはならない: 上限に数える前に重複を
                // 除く。マーカーは保守的に保つ — 一覧に載らない失敗実行（重複または上限超過）が
                // 1 つでもあれば、一覧は故障の一部しか挙げていないことになる。）
                if (
                  reportedNames.has(name) ||
                  failedChecks.length >= MAX_REPORTED_FAILED_CHECKS
                ) {
                  namesIncomplete = true;
                } else {
                  reportedNames.add(name);
                  failedChecks.push(name);
                }
              }
            } else if (run.conclusion) {
              // Any other concluded run (success, neutral, skipped) counts as
              // passing, one definition with core's aggregateChecks.
              // （それ以外の結論が出た実行（success、neutral、skipped）は成功と数える。
              // core の aggregateChecks と同じ定義。）
              sawSuccess = true;
            } else {
              sawPending = true;
            }
          }
          // A failure decides the aggregate: no later page can overturn it,
          // so stop paging instead of spending one request per page of a head
          // that carries hundreds of check runs (the retired watch's #16665).
          // The stop is only honest if the unread pages are flagged.
          // （失敗が 1 つあれば集計結果は決まる: 後のページで覆ることはないので、数百件の
          // チェック実行を持つヘッドでページごとに 1 リクエストを払うのはやめてページ取得を止める
          // （廃止されたウォッチの #16665）。この打ち切りは、未読ページがあることを示して初めて正直になる。）
          // 【補足】Link ヘッダーに rel="next" があれば未取得ページが残っているので namesIncomplete を立てる。
          if (sawFailure) {
            const link = (response.headers as { link?: string }).link ?? '';
            if (/<[^<>]+>;\s*rel="next"/.test(link)) namesIncomplete = true;
            done();
          }
          return [];
        },
      );
      // A check run already failed, so the combined status could only confirm
      // it — skip the request rather than pay for a decided aggregate.
      // （チェック実行がすでに失敗しているなら、Combined Status はそれを追認するだけなので、
      // 決着済みの集計のためにリクエストを払わずスキップする。）
      if (!sawFailure) {
        const { data: combined } =
          await octokit.rest.repos.getCombinedStatusForRef({
            owner,
            repo,
            ref: headSha,
          });
        // GitHub returns {state:"pending", total_count:0} for a SHA with no
        // legacy commit statuses; an empty combined status must not count as
        // active CI (it would certify every check-less head as pending).
        // （GitHub はレガシーのコミットステータスを持たない SHA に対して
        // {state:"pending", total_count:0} を返す。空の Combined Status を稼働中の CI と数えては
        // ならない（チェックの無いヘッドをすべて pending と認定してしまう）。）
        if (combined.total_count > 0) {
          if (combined.state === 'failure' || combined.state === 'error') {
            sawFailure = true;
          } else if (combined.state === 'pending') {
            sawPending = true;
          } else {
            sawSuccess = true;
          }
        }
      }
      return {
        aggregate: sawFailure
          ? 'failing'
          : sawPending
            ? 'pending'
            : sawSuccess
              ? 'passing'
              : 'none',
        failedChecks,
        namesIncomplete,
      };
    },
    // 【補足】次のポーリングまで最低限空けるべき時間（ms）。X-Poll-Interval の下限と、
    // レート制限のクールダウン期限までの残り時間の大きい方を取り、Node タイマーの上限で頭打ちにする。
    pollIntervalFloorMs: () =>
      Math.min(
        Math.max(pollFloorMs, waitUntilMs - Date.now(), 0),
        MAX_TIMER_DELAY_MS,
      ),
    // 【補足】プロキシ用 dispatcher のコネクションを破棄する（`?.` で dispatcher 未生成時は何もしない）。
    disconnect: () => {
      dispatcher?.destroy();
    },
  };
}

/** The production dependencies of the managed GitHub adapter. （マネージド GitHub アダプターの本番用依存） */
// 【補足】proxy は CLI 側（packages/cli/src/commands/channel/managed-github.ts）から渡される
// 送信用プロキシ URL。lock() は状態ディレクトリを 0o700（所有者のみ）で作成してから
// proper-lockfile でロックする。retries: 0 なので既に別プロセスが保持していれば即失敗する。
// onCompromised はロックが奪われた／失われたときに呼ばれるコールバック（アダプターが停止処理を行う）。
export function createManagedGithubDeps(
  proxy?: string,
): ManagedGithubAdapterDeps {
  return {
    createClient: (settings) => createClient(settings, proxy),
    lock: async (directory, onCompromised) => {
      const { default: lockfile } = await import('proper-lockfile');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      return lockfile.lock(directory, { retries: 0, onCompromised });
    },
  };
}
