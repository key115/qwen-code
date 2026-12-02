/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as delay } from 'node:timers/promises';
import {
  fitInboundText,
  MANAGED_OUTBOUND_LIMIT,
  resolvePrivatePolicy,
  sanitizePromptText,
} from '@qwen-code/channel-base';
import type {
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedChannelControlPlane,
} from '@qwen-code/channel-base';
import {
  DISPATCHED_COMMENTS_LIMIT,
  MANAGED_GITHUB_PENDING_LIMIT,
  MANAGED_GITHUB_PR_TRANSITIONS,
  MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT,
  MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT,
  MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT,
  ManagedGithubStateStore,
} from './managed-state.js';
import type {
  ManagedGithubCiAggregate,
  ManagedGithubPrTransition,
  ManagedGithubPrWatchEntry,
  ManagedGithubState,
  ManagedReceipt,
} from './managed-state.js';
import {
  isDefinitiveGithubReadFailure,
  isRateLimitAnswer,
} from './managed-github-deps.js';
import { testBotMention } from './mention.js';

export type { ManagedReceipt } from './managed-state.js';

// H5f of #12827: the GitHub reference adapter on the managed path. It never
// drives a model: an @mention comment becomes one platform event the control
// plane admits (route binding + input + wake in the Session journal), and a
// reply comes back through the receipted outbox the adapter pulls. Every
// claim persists before its side effect, so a restart replays the same event
// or reports the same segment as unknown — never a second input, never a
// second send. See docs/design/2026-11-16-managed-channel-github-adapter.md.
//
// 日本語
// #12827 の H5f: マネージド（managed）経路における GitHub の参照実装アダプター。このアダプターは
// モデル（LLM）を直接動かすことは一切ない: @メンション付きコメントは 1 件のプラットフォームイベントになり、
// それをコントロールプレーン（control plane）が受け入れる（ルートのバインディング + 入力 + Session ジャーナルへの
// wake（起床））。返信は、アダプターが取りに行くレシート付きの送信箱（receipted outbox）を通って戻ってくる。
// すべての取得（claim）は副作用より先に永続化されるので、再起動しても同じイベントを再生するか、
// 同じセグメントを unknown と報告するだけ — 入力が 2 回になることも、送信が 2 回になることもない。
// docs/design/2026-11-16-managed-channel-github-adapter.md を参照。
//
// 【補足】このファイルの役割: マネージドチャネル方式の GitHub アダプター本体（ManagedGithubAdapter）と、
// 設定の解釈（githubSettings）、依存（deps）・GitHub クライアント・PR ウォッチ用コントロールプレーンの
// インターフェース定義。レガシー版（GithubAdapter.ts の GithubChannel）がエージェントブリッジ経由で
// 自らセッションを駆動するのに対し、こちらはイベントの受け渡しと返信の配送だけを担う。
// 主なループ（tick）の流れ:
//   1. 通知 API をポーリングし、ボット宛て @メンションのコメントを pending に永続化 → コントロールプレーンへ提出
//      → 提出後に通知を既読化。
//   2. コントロールプレーンの送信箱から返信（delivery）を取得（claim）し、GitHub にコメント投稿してレシートを返す。
//   3. （任意）PR ウォッチ: バインドされた PR の状態を観測し、CI 失敗・マージ競合・ヘッド変更を検出して注入する。
// 呼び出し元: packages/cli/src/commands/channel/managed-github.ts がこのクラスを生成し、
// 共通処理 managed-channel-command.ts が接続・停止を管理する（隠しサブコマンド `qwen channel managed-github`）。
// 状態の永続化は managed-state.ts、本番用 GitHub クライアントは managed-github-deps.ts。

/** What a reply needs, committed with the input and echoed by the outbox. （返信に必要な情報。入力と一緒にコミットされ、送信箱がそのまま返してくる） */
export interface GithubReplyContext {
  owner: string;
  repo: string;
  issueNumber: number;
  /**
   * The admitted inbound sender, carried so send() can re-check the current
   * sender policy before posting (the DingTalk/email send-time re-check).
   *
   * 日本語
   * 受け入れた受信メッセージの送信者。send() が投稿前に現在の送信者ポリシーを再確認できるように
   * 持ち回る（DingTalk/email の送信時再確認と同じ）。
   */
  senderId: string;
}

// 【補足】githubSettings() が設定から導出する、検証・正規化済みの GitHub 接続設定。
export interface GithubSettings {
  token: string;
  baseUrl: string;
  pollInterval: number;
  /**
   * True when a configured pollInterval was rejected and the default used.
   * Reported by githubSettings itself so the constructor's diagnostic never
   * re-derives the clamp decision.
   *
   * 日本語
   * 設定された pollInterval が却下されて既定値が使われたとき true。githubSettings 自身が報告するので、
   * コンストラクターの診断メッセージが丸め判定を再導出することはない。
   */
  pollIntervalRewritten?: boolean;
  /** Lowercased owner/repo allowlist; absent means every repo. （小文字化した owner/repo の許可リスト。無ければすべてのリポジトリ） */
  repoFilter?: string[];
}

/** One notification thread as the adapter reads it. （アダプターが読む形の通知スレッド 1 件） */
export interface GithubNotification {
  id: string;
  reason: string;
  updated_at: string;
  subject: { title?: string; url?: string; type?: string };
}

/** One conversation comment as the adapter reads it. （アダプターが読む形の会話コメント 1 件） */
export interface GithubComment {
  id: number;
  node_id?: string;
  body?: string;
  created_at: string;
  user?: { login?: string } | null;
}

/** The outcome of one comment send, classified by the deps. （コメント送信 1 回の結果。deps が分類する） */
// 【補足】Error を継承し、definitive=true なら「確実に書き込まれていない恒久的な拒否」を表す。
export interface GithubSendFailure extends Error {
  definitive?: boolean;
}

/** One PR observation as the watch reads it (the pulls.get fields it needs). （ウォッチが読む形の PR 観測 1 件（pulls.get のうち必要な項目）） */
export interface GithubPullObservation {
  headSha?: string;
  /**
   * undefined while GitHub reports mergeable null (the daemon's UNKNOWN
   * mapping). This is the field the watch compares and persists, and it never
   * overwrites the baseline: an undefined value carries the previous
   * mergeableState forward.
   *
   * 日本語
   * GitHub が mergeable を null と報告している間は undefined（デーモンの UNKNOWN の扱いと同じ）。
   * ウォッチが比較・永続化するのはこの項目で、ベースラインを上書きすることはない:
   * undefined の値は前回の mergeableState をそのまま引き継ぐ。
   */
  mergeableState?: string;
  state: string;
}

/** One CI rollup observation, the daemon's aggregateChecks vocabulary. （CI 集計の観測 1 件。デーモンの aggregateChecks の語彙） */
export interface GithubCiObservation {
  aggregate: ManagedGithubCiAggregate;
  /** Names of failed checks (capped), for the event's evidence line. （失敗したチェックの名前（上限付き）。イベントの証拠行に使う） */
  failedChecks: string[];
  /** True when the failed-check list is partial (early page stop / name cap). （失敗チェック一覧が部分的なとき true（ページの早期打ち切り／名前数の上限）） */
  namesIncomplete?: boolean;
}

/**
 * One PR-watch binding as this watch consumes it: the pull request to observe
 * and the transitions it subscribes to. The route's answer also names the
 * binding's Session, which is deliberately absent here — the control plane
 * forces the target Session from its own binding on every inject, so the
 * adapter never chooses (or even sees) one.
 *
 * 日本語
 * このウォッチが消費する形の PR ウォッチバインディング 1 件: 観測するプルリクエストと、購読する遷移。
 * ルートの応答はバインディングの Session も示すが、ここでは意図的に持たない — コントロールプレーンが
 * 注入のたびに自分のバインディングから送り先 Session を強制するので、アダプターが Session を選ぶ
 * （あるいは見る）ことすらない。
 */
export interface GithubPrWatchBinding {
  owner: string;
  repo: string;
  prNumber: number;
  /** The enabled transition set; unknown/deferred members are ignored. （有効な遷移の集合。未知／先送りの値は無視される） */
  events: string[];
}

/**
 * The PR-watch control-plane surface (pr-watch:list / pr-watch:inject /
 * pr-watch:retire). Kept github-local and deps-injected so the shared
 * ManagedChannelControlPlane contract stays untouched; the HTTP implementation
 * is wired separately. Injection is private-only: the route submits a pr_event
 * input + wake to the binding's Session, and the watch never posts a public
 * comment.
 *
 * 日本語
 * PR ウォッチ用のコントロールプレーン API（pr-watch:list / pr-watch:inject / pr-watch:retire）。
 * 共有の ManagedChannelControlPlane の契約を変えずに済むよう、github パッケージ内に閉じて deps で
 * 注入する。HTTP 実装は別途配線される。注入は非公開のみ: ルートはバインディングの Session に
 * pr_event 入力 + wake を提出し、ウォッチが公開コメントを投稿することは決してない。
 */
export interface GithubPrWatchControlPlane {
  listPrWatchBindings(): Promise<GithubPrWatchBinding[]>;
  injectPrEvent(event: {
    owner: string;
    repo: string;
    prNumber: number;
    transition: ManagedGithubPrTransition;
    headSha: string;
    evidence: string;
    /** Durable per-PR occurrence number; part of the idempotent input id. （PR ごとの永続的な発生番号。冪等な入力 ID の一部） */
    episode: number;
  }): Promise<void>;
  /**
   * Retire this channel's binding for a PR so it stops consuming an
   * observation slot and the PR can be bound to another Session. Idempotent:
   * retiring an already-gone binding is a tolerated no-op.
   *
   * 日本語
   * この PR に対するこのチャネルのバインディングを引退（retire）させ、観測枠を消費しないようにし、
   * PR を別の Session にバインドできるようにする。冪等: すでに無いバインディングの引退は許容される無操作。
   */
  retirePrWatchBinding(pr: {
    owner: string;
    repo: string;
    prNumber: number;
  }): Promise<void>;
}

/** The GitHub API surface the adapter reads and writes through. （アダプターが読み書きに使う GitHub API の窓口） */
// 【補足】本番実装は managed-github-deps.ts の createClient()。テストではモックを渡す。
export interface ManagedGithubClient {
  /** The authenticated bot login. （認証済みボットのログイン名） */
  resolveIdentity(): Promise<string>;
  listNotifications(since: string): Promise<GithubNotification[]>;
  listComments(
    owner: string,
    repo: string,
    issueNumber: number,
    since: string,
  ): Promise<GithubComment[]>;
  markThreadRead(threadId: string): Promise<void>;
  postComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
  ): Promise<{ id: number }>;
  /** The PR-watch baseline read: head, mergeability and state. （PR ウォッチのベースライン読み取り: ヘッド・マージ可否・状態） */
  getPullRequest(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<GithubPullObservation>;
  /** The PR-watch CI read: checks + combined status for one head SHA. （PR ウォッチの CI 読み取り: 1 つのヘッド SHA に対するチェック + Combined Status） */
  getCiStatus(
    owner: string,
    repo: string,
    headSha: string,
  ): Promise<GithubCiObservation>;
  /** The poll floor GitHub's answers ask for (X-Poll-Interval, rate limits). （GitHub の応答が求めるポーリング間隔の下限（X-Poll-Interval、レート制限）） */
  pollIntervalFloorMs(): number;
  disconnect(): void;
}

// 【補足】アダプターに注入する依存の集合（依存性注入 / DI）。本番は managed-github-deps.ts の
// createManagedGithubDeps() が createClient と lock を提供し、CLI 側
// （packages/cli/src/commands/channel/managed-github.ts）が prWatchControlPlane を足す。
// - lock: 状態ディレクトリの排他ロックを取り、解放関数を返す。onCompromised はロック喪失時のコールバック。
// - now/log: テストで時刻・ログ出力を差し替えるためのフック（省略時は Date.now / stderr）。
export interface ManagedGithubAdapterDeps {
  readonly createClient: (
    settings: GithubSettings,
  ) => Promise<ManagedGithubClient>;
  readonly lock: (
    directory: string,
    onCompromised: () => void,
  ) => Promise<() => Promise<void>>;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** Absent leaves the PR-watch pass inert (no bindings, no injection). （無ければ PR ウォッチの処理は何もしない（バインディングも注入も無し）） */
  readonly prWatchControlPlane?: GithubPrWatchControlPlane;
}

// 【補足】ManagedGithubAdapter のコンストラクター引数。
export interface ManagedGithubAdapterOptions {
  readonly name: string;
  readonly cwd: string;
  readonly config: Readonly<Record<string, unknown>>;
  /**
   * The pre-parse channel entry. `config` is the parseChannelConfig result,
   * which always injects privatePolicy/senderPolicy/groupPolicy defaults; the
   * adapter judges an explicit policy choice on this raw entry instead. When
   * absent (unit tests hand a raw shape as `config`), `config` is used.
   *
   * 日本語
   * 解析前のチャネル設定エントリ。`config` は parseChannelConfig の結果で、privatePolicy/senderPolicy/
   * groupPolicy の既定値が必ず注入されている。そのためアダプターは、ポリシーが明示的に選ばれたかどうかを
   * この生のエントリで判断する。無い場合（単体テストが生の形を `config` として渡す場合）は `config` を使う。
   */
  readonly rawConfig?: Readonly<Record<string, unknown>>;
  readonly controlPlane: ManagedChannelControlPlane;
  readonly deps: ManagedGithubAdapterDeps;
  /** Off, the caller drives `tick()` itself (tests); on by default. （オフなら呼び出し側が自分で `tick()` を回す（テスト用）。既定はオン） */
  readonly pollLoop?: boolean;
}

// 【補足】1 回の tick でコントロールプレーンの送信箱から取得（claim）する返信の最大件数（pullOutbox で使用）。
const CLAIM_BATCH = 16;
// The retired channel watch's per-pass cap (prWatchLimit default) and the
// daemon's per-sweep view cap: both bound the pulls.get fan-out at 30.
// （廃止されたチャネルウォッチの 1 パスあたり上限（prWatchLimit の既定値）と、デーモンの 1 スイープあたりの
// 表示上限: どちらも pulls.get の同時発行数（fan-out）を 30 に制限している。）
const PR_WATCH_LIMIT = 30;
const DEFAULT_POLL_INTERVAL = 60_000;
const MIN_POLL_INTERVAL = 1_000;
const MAX_POLL_INTERVAL = 86_400_000;
const GITHUB_EVENT_PREFIX = 'github:';
// 【補足】コントロールプレーンの拒否理由のうち「イベント固有ではなく、このインスタンス（ワークスペース・
// アクター）全体の問題」を表すもの。これらで拒否されたら、イベントを捨てず処理全体を止める対象になる。
const INSTANCE_SCOPED_REFUSALS = new Set([
  'workspace_not_found',
  'workspace_forbidden',
  'actor_scope_mismatch',
  'workspace_unavailable',
]);
const INSTANCE_REFUSAL_DROP_LIMIT = 1;
const CHANNEL_NOT_FOUND = 'channel_not_found';
// The wire's subject bound (InboundEventRequest.subject @Size(max = 200)).
// （通信プロトコル上の subject の上限（InboundEventRequest.subject の @Size(max = 200)）。）
const MAX_SUBJECT_CHARS = 200;

// 【補足】チャネル設定（config）を検証・正規化して GithubSettings を作る。不正なら例外を投げ、
// アダプターの生成（=チャネル起動）自体を失敗させる。ManagedGithubAdapter のコンストラクターと
// index.ts の再 export 経由で CLI からも使われる。主な検証:
//   1. useLocalGh は非対応（マネージド経路は自前トークン必須）。
//   2. token は空でなく改行/NUL を含まないこと。
//   3. baseUrl は絶対 http(s) URL。末尾スラッシュを除き origin + pathname に正規化（状態ディレクトリのキーになるため）。
//   4. pollInterval は [1000, 86400000] の整数。範囲外は既定値 60000 にして pollIntervalRewritten を立てる。
//   5. repoFilter は allowlist モードのときだけ有効。意図を反転させうる組み合わせは拒否する。
export function githubSettings(
  config: Readonly<Record<string, unknown>>,
): GithubSettings {
  if (config['useLocalGh'] === true) {
    // The gh CLI login is a machine-level identity; a tenant-scoped managed
    // deployment authenticates with its own token.
    // （gh CLI のログインはマシン単位の ID である。テナント単位のマネージド配備は自前のトークンで認証する。）
    throw new Error(
      'The managed GitHub path does not support useLocalGh; configure a token.',
    );
  }
  const token = config['token'];
  if (!validCredential(token))
    throw new Error('GitHub channel requires a token.');
  const rawBaseUrl = config['baseUrl'];
  const baseUrlRaw =
    typeof rawBaseUrl === 'string' && rawBaseUrl.trim()
      ? rawBaseUrl.trim()
      : 'https://api.github.com';
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrlRaw);
  } catch {
    throw new Error('GitHub channel baseUrl is not a valid URL.');
  }
  // WHATWG parses a scheme-less "host:port/path" with an empty hostname and a
  // bogus protocol; it would fail identity resolution as "unknown scheme"
  // behind the token-pointing message. Require an absolute http(s) URL.
  // （WHATWG の URL 解析は、スキームの無い "host:port/path" を空のホスト名と偽のプロトコルとして
  // 解釈する。そのままだと ID 解決で「未知のスキーム」として失敗し、トークンを疑わせるメッセージの陰に
  // 隠れてしまう。絶対 http(s) URL を必須にする。）
  if (!/^https?:$/.test(parsedBase.protocol) || !parsedBase.hostname) {
    throw new Error(
      'GitHub channel baseUrl must be an absolute http(s) URL with a host.',
    );
  }
  // Normalize before the state-directory hash: trailing slash and host case
  // are the same endpoint and must key one state directory, not two owners.
  // （状態ディレクトリのハッシュを取る前に正規化する: 末尾スラッシュの有無やホスト名の大小文字は
  // 同じエンドポイントであり、2 つの所有者ではなく 1 つの状態ディレクトリに対応しなければならない。）
  const baseUrl = `${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, '')}`;
  const rawInterval = config['pollInterval'];
  const pollInterval = Number(rawInterval ?? DEFAULT_POLL_INTERVAL);
  const intervalAccepted =
    Number.isSafeInteger(pollInterval) &&
    pollInterval >= MIN_POLL_INTERVAL &&
    pollInterval <= MAX_POLL_INTERVAL;
  const rawRepoFilter = config['repoFilter'];
  const repoFilterMode = config['repoFilterMode'];
  let repoFilter: string[] | undefined;
  // The plugin descriptor defaults repoFilterMode to 'off' and the Web Shell
  // editor seeds 'off' on save, so 'off' — and a blocklist with no list — must
  // start as "no repository filtering", not be refused. Only the invertible
  // and fail-open shapes are refused.
  // （プラグイン定義は repoFilterMode の既定値を 'off' とし、Web Shell のエディターも保存時に 'off' を
  // 入れるので、'off' — およびリストの無い blocklist — は拒否せず「リポジトリフィルター無し」として
  // 開始しなければならない。拒否するのは、意図が反転しうる形と、フェイルオープン（全許可に倒れる）形だけ。）
  if (repoFilterMode === 'blocklist' && rawRepoFilter !== undefined) {
    // A blocklist excludes the listed repos; reading it as an allowlist would
    // answer only in the repos the operator blocked. The managed path cannot
    // carry a blocklist, so refuse the invertible shape rather than guess.
    // （blocklist は列挙したリポジトリを除外する。allowlist として読むと、運用者がブロックした
    // リポジトリでだけ応答してしまう。マネージド経路は blocklist を表現できないので、推測せずに
    // 反転しうる形を拒否する。）
    throw new Error(
      "The managed GitHub path supports repoFilter only as an allowlist; a blocklist with a repoFilter list would invert the operator's intent.",
    );
  }
  if (rawRepoFilter !== undefined && repoFilterMode === undefined) {
    // Legacy reads a list with no mode as "filter off"; promoting it to an
    // active allowlist would answer only inside the parked repos. Require the
    // explicit managed spelling instead of guessing.
    // （レガシーはモード無しのリストを「フィルターオフ」と読む。それを有効な allowlist に格上げすると、
    // 置いてあっただけのリポジトリの中でしか応答しなくなる。推測せず、マネージド経路の明示的な書き方を要求する。）
    throw new Error(
      'GitHub channel repoFilter requires repoFilterMode "allowlist" on the managed path.',
    );
  }
  if (repoFilterMode === 'allowlist') {
    if (rawRepoFilter === undefined) {
      // Declaring an allowlist without a list must not fail open to every repo.
      // （リスト無しで allowlist を宣言した場合に、全リポジトリ許可へフェイルオープンしてはならない。）
      throw new Error(
        'GitHub channel repoFilterMode "allowlist" requires a non-empty repoFilter array.',
      );
    }
    if (
      !Array.isArray(rawRepoFilter) ||
      rawRepoFilter.length === 0 ||
      !rawRepoFilter.every(
        (entry) =>
          typeof entry === 'string' &&
          REPOSITORY_FULL_NAME_RE.test(entry.trim()),
      )
    ) {
      // An empty or malformed allowlist would silently drop every event
      // while the adapter reports running (the Legacy validator refuses both
      // for the same reason).
      // （空または不正な allowlist は、アダプターが稼働中と報告している裏で全イベントを黙って捨てて
      // しまう（レガシーのバリデーターも同じ理由で両方を拒否する）。）
      throw new Error(
        'GitHub channel repoFilter must be a non-empty array of owner/repo strings.',
      );
    }
    repoFilter = rawRepoFilter.map((entry) =>
      (entry as string).trim().toLowerCase(),
    );
  }
  // 'off' (the plugin/editor default) and a blocklist without a list leave
  // repoFilter undefined — no repository filtering, nothing to invert.
  // （'off'（プラグイン/エディターの既定値）とリストの無い blocklist は repoFilter を undefined のままにする
  // — リポジトリのフィルタリングは無く、反転する対象も無い。）
  return {
    token: (token as string).trim(),
    baseUrl,
    pollInterval: intervalAccepted ? pollInterval : DEFAULT_POLL_INTERVAL,
    pollIntervalRewritten: rawInterval !== undefined && !intervalAccepted,
    repoFilter,
  };
}

// Mirror the email/DingTalk credential rule: a copy-paste trailing newline or
// an embedded CR/LF/NUL must be rejected, not passed through to the API where
// it surfaces as an auth error pointing at the credential.
// （email/DingTalk の認証情報ルールに合わせる: コピー＆ペーストで付いた末尾の改行や、埋め込まれた
// CR/LF/NUL は拒否しなければならない。API まで素通しすると、認証情報を指す認証エラーとして表面化するため。）
function validCredential(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\r\n\0]/.test(value);
}

// The Legacy repository full-name shape (GithubAdapter.ts
// REPOSITORY_FULL_NAME_RE): owner/repo, no whitespace or path separators.
// （レガシーのリポジトリ完全名の形（GithubAdapter.ts の REPOSITORY_FULL_NAME_RE）:
// owner/repo で、空白やパス区切りを含まない。）
const REPOSITORY_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// 【補足】通知の subject URL から取り出した、返信先とルーティングの識別情報。
interface SubjectTarget {
  chatId: string;
  threadId: string;
  owner: string;
  repo: string;
  issueNumber: number;
}

// The Legacy adapter's subject-URL mechanics: one repo + issue/PR number is
// one chat_thread route. chatId is lowercased like the Legacy group id.
// （レガシーアダプターの subject URL の扱い: リポジトリ 1 つ + Issue/PR 番号 1 つが 1 つの chat_thread
// ルートになる。chatId はレガシーのグループ ID と同様に小文字化する。）
// 【補足】例: '.../repos/Acme/App/pulls/42' → chatId 'acme/app'、threadId 'pr:42'、issueNumber 42。
// 一致しない URL（コミットやリリースの通知など）は null。
function extractSubjectUrl(url: string): SubjectTarget | null {
  const match = url.match(/\/repos\/([^/]+)\/([^/]+)\/(issues|pulls)\/(\d+)/);
  if (!match) return null;
  const owner = match[1]!;
  const repo = match[2]!;
  const kind = match[3] === 'pulls' ? 'pr' : 'issue';
  const issueNumber = Number(match[4]);
  return {
    chatId: `${owner}/${repo}`.toLowerCase(),
    threadId: `${kind}:${issueNumber}`,
    owner,
    repo,
    issueNumber,
  };
}

// 【補足】マネージド GitHub アダプター本体。ライフサイクル: constructor（設定検証）→ connect()
// （ロック取得・状態読み込み・クライアント生成・ポーリングループ開始）→ tick() の繰り返し → disconnect()。
// 主なフィールド:
// - state: 永続状態のメモリ上のコピー（変更のたびに store.save() で書き出す）。
// - running / ownershipLost: 稼働中か、ロックを奪われて状態の所有権を失ったか。
// - abort: ループを止めるための AbortController（中断シグナル）。
// - instanceStalled: インスタンス単位の拒否で処理を停止しているかどうか。
export class ManagedGithubAdapter {
  readonly settings: GithubSettings;
  readonly policy: ManagedChannelPolicy;
  private readonly store: ManagedGithubStateStore;
  private readonly controlPlane: ManagedChannelControlPlane;
  private readonly deps: ManagedGithubAdapterDeps;
  private readonly log: (line: string) => void;
  private readonly pollLoop: boolean;
  private state?: ManagedGithubState;
  private client?: ManagedGithubClient;
  private accountId?: string;
  private startedAt?: string;
  private releaseLock?: () => Promise<void>;
  private running = false;
  private ownershipLost = false;
  private loop?: Promise<void>;
  private abort?: AbortController;
  private registeredGeneration?: number;
  private instanceStalled = false;
  private loggedNoClaimSlot = false;
  private loggedSettleFailure = false;

  constructor(options: ManagedGithubAdapterOptions) {
    this.settings = githubSettings(options.config);
    const config = options.config;
    // parseChannelConfig always injects privatePolicy/senderPolicy/groupPolicy
    // defaults into `config`, so an operator's explicit policy choice must be
    // judged on the raw pre-parse entry, not the fully-defaulted parse result.
    // （parseChannelConfig は常に privatePolicy/senderPolicy/groupPolicy の既定値を `config` に注入するので、
    // 運用者がポリシーを明示的に選んだかどうかは、既定値で埋まった解析結果ではなく解析前の生エントリで判断する。）
    const raw = options.rawConfig ?? config;
    const groupPolicy = raw['groupPolicy'];
    if (groupPolicy === 'pairing') {
      // Same "skip every comment while reporting running" hazard as
      // privatePolicy pairing: the managed policy shape has no pairing arm.
      // （privatePolicy の pairing と同じ「稼働中と報告しながら全コメントをスキップする」危険がある:
      // マネージドのポリシー形式には pairing の分岐が無い。）
      throw new Error(
        'The managed GitHub path does not support groupPolicy "pairing"; use allowedUsers or groupPolicy "open"/"disabled".',
      );
    }
    const groups = config['groups'];
    if (
      groups &&
      typeof groups === 'object' &&
      Object.keys(groups).length > 0
    ) {
      // Per-repo sender lists cannot be represented by the flat managed
      // policy; silently dropping them would admit senders the operator
      // excluded (or drop ones they allowed).
      // （リポジトリごとの送信者リストはフラットなマネージドポリシーでは表現できない。黙って捨てると、
      // 運用者が除外した送信者を受け入れてしまう（あるいは許可した送信者を捨ててしまう）。）
      throw new Error(
        'The managed GitHub path does not support per-repo "groups"; configure allowedUsers instead.',
      );
    }
    let senderPolicy = resolvePrivatePolicy(config);
    if (senderPolicy === 'pairing') {
      // The managed policy shape has no pairing arm; silently coercing it to
      // an empty allowlist would skip every comment while reporting running.
      // （マネージドのポリシー形式には pairing の分岐が無い。黙って空の allowlist に変換すると、
      // 稼働中と報告しながら全コメントをスキップしてしまう。）
      throw new Error(
        'The managed GitHub path does not support privatePolicy "pairing"; use allowedUsers, open, or disabled.',
      );
    }
    // The plugin's own schema documents groupPolicy as the GitHub admission
    // gate. Honor an active groupPolicy when the operator did not explicitly
    // choose a managed policy in the RAW entry: a channel configured
    // groupPolicy "open" must not resolve to an empty allowlist and silently
    // consume every mention. Absence is judged on `raw`, not `config` —
    // parseChannelConfig injects privatePolicy/senderPolicy into config for
    // every channel, so a config-based guard would be dead on the production
    // path. groupPolicy "disabled" (the parse default when absent) stays inert
    // — keep the managed resolvePrivatePolicy result — rather than clobber an
    // allowedUsers allowlist into admit-nothing.
    //
    // 日本語
    // プラグイン自身のスキーマは groupPolicy を GitHub の受け入れゲートとして説明している。運用者が
    // 生エントリでマネージドのポリシーを明示的に選んでいない場合は、有効な groupPolicy を尊重する:
    // groupPolicy "open" と設定したチャネルが空の allowlist に解決され、全メンションを黙って消費しては
    // ならない。「指定が無い」ことは `config` ではなく `raw` で判断する — parseChannelConfig はすべての
    // チャネルの config に privatePolicy/senderPolicy を注入するので、config で判定するガードは本番経路では
    // 決して働かない。groupPolicy "disabled"（未指定時の解析既定値）は何もしない — allowedUsers の
    // allowlist を「誰も受け入れない」で上書きせず、マネージドの resolvePrivatePolicy の結果を保つ。
    if (
      raw['privatePolicy'] === undefined &&
      raw['senderPolicy'] === undefined &&
      groupPolicy !== undefined
    ) {
      if (groupPolicy === 'open' || groupPolicy === 'allowlist') {
        senderPolicy = groupPolicy;
      } else if (groupPolicy !== 'disabled') {
        throw new Error(
          'GitHub channel groupPolicy must be one of: allowlist, open, disabled.',
        );
      }
    }
    const allowed = config['allowedUsers'];
    // 【補足】コントロールプレーンに渡す受け入れポリシー。allowedSenders は小文字化して保持する
    // （GitHub のログイン名は大小文字を区別しないため）。dispatchMode は 'steer' 以外すべて 'followup'。
    // `.filter((entry): entry is string => ...)` は型ガード付きの filter で、結果の型が string[] に絞られる。
    this.policy = {
      adapter: 'github',
      senderPolicy:
        senderPolicy === 'disabled' || senderPolicy === 'open'
          ? senderPolicy
          : 'allowlist',
      allowedSenders: Array.isArray(allowed)
        ? allowed
            .filter((entry): entry is string => typeof entry === 'string')
            .map((entry) => entry.trim().toLowerCase())
        : [],
      dispatchMode: config['dispatchMode'] === 'steer' ? 'steer' : 'followup',
    };
    this.store = new ManagedGithubStateStore(
      options.name,
      options.cwd,
      this.settings.baseUrl,
      options.controlPlane.destinationKey ?? '',
    );
    this.controlPlane = options.controlPlane;
    this.deps = options.deps;
    this.log =
      options.deps.log ?? ((line) => process.stderr.write(`${line}\n`));
    if (this.settings.pollIntervalRewritten) {
      this.log(
        `Managed GitHub pollInterval ${String(options.config['pollInterval'])} is not an integer in [${MIN_POLL_INTERVAL}, ${MAX_POLL_INTERVAL}]; using ${this.settings.pollInterval} ms.`,
      );
    }
    this.pollLoop = options.pollLoop ?? true;
  }

  get stateFile(): string {
    return this.store.file;
  }

  get generation(): number | undefined {
    return this.state?.generation;
  }

  // 【補足】接続処理。手順:
  //   1. 状態ディレクトリのロックを取得（他プロセスが保持中なら起動失敗）。
  //   2. 状態ファイルを読み込み、旧形式台帳（managed-state.json）の取り残しがあればログで報告。
  //   3. 無ければ初期状態を作り、エントリ全体からエピソードカウンターを引き継ぐ。
  //   4. held（保留中）の取得があればインスタンス停止状態で再開する。
  //   5. 状態を保存 → GitHub クライアント生成 → ボットの ID を解決 → コントロールプレーンに登録。
  //   6. 取り残された送信セグメントを報告し、旧台帳をアーカイブしてポーリングループを開始。
  // 途中で失敗したら stop() → ロック解放 → 例外を再送出する（中途半端な起動状態を残さない）。
  async connect(): Promise<void> {
    if (this.running || this.releaseLock)
      throw new Error('Managed GitHub adapter is already connected.');
    try {
      this.releaseLock = await this.deps.lock(this.store.directory, () => {
        // A reaped stale lock means a second owner won the state directory.
        // Stop, and stop persisting: an in-flight tick or the shutdown drain
        // must not rewrite the file the new owner now holds.
        // （古いロックが刈り取られたということは、別の所有者が状態ディレクトリを獲得したということ。
        // 停止し、永続化もやめる: 実行中の tick や終了時の後片付けが、新しい所有者が持つファイルを
        // 書き換えてはならない。）
        this.ownershipLost = true;
        this.log(
          'Managed GitHub state ownership was lost to another process; adapter stopped.',
        );
        this.stop();
      });
    } catch {
      throw new Error(
        'GitHub state is owned by another process; managed adapter not started.',
      );
    }
    try {
      const loaded = this.store.load();
      // The upgrade to per-registration ledgers strands the legacy
      // managed-state.json: make the drop explicit, never silent. Detect it
      // even when a keyed ledger already exists — a rollback to the
      // pre-upgrade build can stage fresh legacy claims after the upgrade. The
      // legacy ledger is not adopted — that would replay one registration's
      // pending into another. It is archived only once the start succeeds
      // (below), so a failed first start leaves the file for a rollback to
      // recover.
      // （登録ごとの台帳へのアップグレードは旧形式の managed-state.json を取り残す: 取りこぼしは黙らず
      // 明示する。キー付き台帳が既にあっても検出する — アップグレード前のビルドへのロールバックが、
      // アップグレード後に新たな旧形式の取得をステージしうるため。旧台帳は採用しない — 採用すると
      // ある登録の pending を別の登録で再生してしまう。アーカイブは起動成功後（下）にだけ行うので、
      // 初回起動が失敗した場合はロールバックで回収できるようファイルが残る。）
      const legacy = this.store.strandedLegacyLedger();
      if (legacy) {
        // An unreadable legacy is not an empty one: its counts are unknown and
        // any claims it held are stranded. Name the inbound and outbound
        // consequences separately so an outbound-only strand does not report
        // lost inbound comments, and a quiescent 0/0 legacy reports no loss.
        // The pending count folds in the legacy watch.prs queues (R3-1): those
        // detected-but-undelivered transitions are stranded work too, so a
        // legacy holding only a queued PR-watch event must not render as a
        // quiescent "0 pending".
        // （読めない旧台帳は空の台帳ではない: 件数は不明で、保持していた取得は取り残される。受信側と
        // 送信側の影響を別々に述べることで、送信側だけの取り残しが「受信コメントを失った」と報告されず、
        // 平穏な 0/0 の旧台帳は損失なしと報告されるようにする。pending 件数には旧台帳の watch.prs の
        // キューも含める（R3-1）: 検出したが未配信の遷移も取り残された仕事なので、キュー済みの
        // PR ウォッチイベントだけを持つ旧台帳が平穏な「0 pending」と表示されてはならない。）
        const pendingLabel = legacy.readable
          ? legacy.pending + legacy.watchPending
          : 'unknown';
        const outboundLabel = legacy.readable ? legacy.outbound : 'unknown';
        // The "fresh window" loss claims only hold when the loaded ledger has no
        // watermark of its own. On a roll-forward after a rollback the keyed
        // ledger already has a cursor, so the poll re-lists from it and the
        // legacy watermark's window is NOT skipped — claiming a loss there would
        // page the operator about a loss that does not exist (R1-4 fix-induced).
        // （「新しい取得窓」による損失の主張が成り立つのは、読み込んだ台帳が自前のウォーターマークを
        // 持たない場合だけ。ロールバック後のロールフォワードではキー付き台帳がすでにカーソルを持つので、
        // ポーリングはそこから再列挙し、旧ウォーターマークの窓は飛ばされない — そこで損失を主張すると、
        // 存在しない損失で運用者を呼び出すことになる（R1-4 の修正で生じた問題）。）
        const freshWindow = !loaded || loaded.cursor.lastProcessedAt === null;
        let consequence = '';
        if (!legacy.readable) {
          consequence =
            ' Its contents could not be read as a ledger, so any staged-but-unadmitted claims it held are stranded.';
        } else {
          if (legacy.pending > 0 && freshWindow)
            consequence +=
              ' Its staged-but-unadmitted claims are stranded; the fresh notification window does not re-list them.';
          // The queued PR-watch transitions are not adopted (R3-1); name that
          // even when the legacy staged no inbound pending/outbound. Whether
          // one can be re-derived depends on the LOADED BASELINES, not the
          // window alone (R5): a roll-forward re-detects the edge only if the
          // loaded ledger holds a watch.prs baseline for the stranded PR. A
          // ledger can have a cursor yet no baseline for it (the PR was bound
          // only during the rollback window, or the earlier run never finished
          // a watch pass) — there the first observation detects nothing and
          // only records a baseline. Decide PER PR (deferred item 11): a mixed
          // queue must not read as wholly lost when a baselined subset can
          // re-derive, and re-detection is conditional on the edge RECURRING —
          // a baseline already past the edge does not re-fire it, so presence
          // alone must not promise re-derivation.
          // （キュー済みの PR ウォッチ遷移は採用しない（R3-1）。旧台帳が受信の pending/outbound を
          // 何もステージしていなくても、そのことを明示する。再導出できるかどうかは、取得窓だけでなく
          // 「読み込んだベースライン」に依存する（R5）: ロールフォワードでエッジを再検出できるのは、
          // 読み込んだ台帳が取り残された PR の watch.prs ベースラインを持つ場合だけ。カーソルはあっても
          // その PR のベースラインが無い台帳もありうる（ロールバック期間中にだけバインドされた PR や、
          // 以前の実行がウォッチパスを完了しなかった場合）— その場合、最初の観測は何も検出せず
          // ベースラインを記録するだけ。判断は PR ごとに行う（先送り項目 11）: 混在したキューを、
          // ベースラインのある一部が再導出できるのに全損と読ませてはならない。また再検出はエッジが
          // 「再発した」場合に限られる — すでにエッジを過ぎたベースラインは再発火しないので、
          // ベースラインがあるだけで再導出を約束してはならない。）
          if (legacy.watchPending > 0) {
            const loadedPrs: Record<string, unknown> = loaded?.watch?.prs ?? {};
            const baselined = legacy.watchPendingKeys.filter(
              (key) => loadedPrs[key] !== undefined,
            ).length;
            const unbaselined = legacy.watchPendingKeys.length - baselined;
            if (baselined === 0) {
              consequence +=
                ' Its queued PR-watch transitions were dropped; there is no baseline to re-detect them against, so they are neither replayed nor re-derived.';
            } else if (unbaselined === 0) {
              consequence += ` Its queued PR-watch transitions were not adopted; this ledger holds their baselines, so ${baselined} may be re-derived if the edge recurs.`;
            } else {
              consequence += ` Its queued PR-watch transitions were not adopted; ${baselined} may be re-derived against a loaded baseline if their edge recurs, and ${unbaselined} are dropped with no baseline to re-detect against.`;
            }
          }
          if (legacy.outbound > 0)
            consequence +=
              ' Its outbound segments with an unknown delivery status were dropped.';
          // Even a legacy with no pending/outbound drops the offline backlog:
          // the fresh null cursor restarts the window at connect time, so
          // mentions received after the legacy watermark while the bot was down
          // are never listed. Name that skipped window separately (R1-4).
          // （pending/outbound の無い旧台帳でも、オフライン中に溜まった分は失われる: 新しい null
          // カーソルは取得窓を接続時点から再開するので、ボット停止中に旧ウォーターマーク以降に届いた
          // メンションは一覧に出てこない。その飛ばされた期間を別途明示する（R1-4）。）
          if (freshWindow && legacy.watermark !== null)
            consequence += ` Unread notifications updated after ${legacy.watermark} and before this start were never listed, so mentions received since then were not admitted.`;
        }
        this.log(
          `Managed GitHub upgraded to per-registration ledgers; the legacy ledger ${legacy.path} (${pendingLabel} pending, ${outboundLabel} outbound) is stranded and not replayed.${consequence}`,
        );
      }
      this.state = loaded ?? {
        version: 1,
        generation: 1,
        cursor: { lastProcessedAt: null, dispatchedComments: [] },
        pending: [],
        outbound: [],
      };
      // Carry the durable episode counters into WHATEVER state was loaded
      // (R3-1), not only a fresh object: the admission ledger is permanent, so
      // restarting the counter would re-derive an already-admitted input id and
      // dedupe a genuine post-upgrade recurrence. The counters are entry-scoped
      // — merged Math.max per key from every ledger in the entry directory
      // (live legacy, keyed ledgers, and the .stranded-* archives) — so they
      // survive the first start's archive of the legacy and a roll-forward over
      // an existing keyed ledger. watch.prs re-baselines silently; the queued
      // transitions are NOT adopted (cross-ownership replay).
      // （永続的なエピソードカウンターは、新規作成のオブジェクトだけでなく「読み込んだ状態がどれであっても」
      // 引き継ぐ（R3-1）: 受け入れ台帳は恒久的なので、カウンターをやり直すと受け入れ済みの入力 ID を再導出し、
      // アップグレード後の本物の再発を重複として捨ててしまう。カウンターはエントリ単位 — エントリの
      // ディレクトリ内のすべての台帳（現役の旧台帳、キー付き台帳、.stranded-* アーカイブ）からキーごとに
      // Math.max で統合 — なので、初回起動時の旧台帳アーカイブや、既存のキー付き台帳上での
      // ロールフォワードを経ても生き残る。watch.prs は黙って再ベースライン化される。キュー済みの遷移は
      // 採用しない（所有権またがりの再生になるため）。）
      // 【補足】`const { episodes: entryEpisodes, skipped } = ...` は分割代入で、episodes プロパティを
      // entryEpisodes という別名の変数に取り出している。
      const { episodes: entryEpisodes, skipped } =
        this.store.entryWatchEpisodes();
      // A counter source that could not be read is skipped, not silently
      // dropped: name it so the operator knows the carry may be incomplete
      // (deferred item 8).
      // （読めなかったカウンターの情報源はスキップするが、黙って捨てはしない: 引き継ぎが不完全かもしれないと
      // 運用者に分かるよう明示する（先送り項目 8）。）
      for (const filePath of skipped) {
        this.log(
          `Managed GitHub could not read the episode-counter source ${filePath}; its counters are not carried this start.`,
        );
      }
      if (entryEpisodes) {
        const watch = this.state.watch ?? { prs: {} };
        const episodes: Record<string, number> = { ...(watch.episodes ?? {}) };
        // R7-1: the carry is NON-DESTRUCTIVE — persist() writes this map back
        // over the loaded ledger, so evicting the loaded registration's own
        // counters would lose them permanently. Keep every own counter; raise
        // existing ones and add carried ones only while there is room, each
        // floored at the prs baseline so a stale archive can never lower the
        // effective seed (R7-2: the seed `episodes ?? prs.episode ?? 0` lets a
        // watermark shadow the baseline; entryWatchEpisodes already carries the
        // loaded prs baselines, so flooring here is the single guard needed).
        // Iterate sorted so the result is independent of the directory
        // enumeration order. At the hard bound, overflow carried counters are
        // bounded-and-accepted (the same tradeoff as the live watermark
        // eviction): their source files persist and are re-read next start, but
        // they are NOT promised a slot this start — and the overflow is logged,
        // never silent.
        //
        // 日本語
        // R7-1: 引き継ぎは非破壊的 — persist() はこのマップを読み込んだ台帳の上に書き戻すので、
        // 読み込んだ登録自身のカウンターを追い出すと永久に失われる。自分のカウンターはすべて残す。
        // 既存のものは引き上げ、引き継ぎ分は空きがある間だけ追加する。それぞれ prs のベースラインを
        // 下限とするので、古いアーカイブが実効的な初期値を下げることはない（R7-2: 初期値
        // `episodes ?? prs.episode ?? 0` ではウォーターマークがベースラインを覆い隠しうる。
        // entryWatchEpisodes はすでに読み込んだ prs のベースラインも引き継いでいるので、ここでの下限処理が
        // 必要な唯一のガードになる）。ディレクトリの列挙順に結果が左右されないようソートして走査する。
        // 厳密な上限に達した場合、溢れた引き継ぎカウンターは「上限付きで受け入れる」（現役のウォーターマーク
        // 追い出しと同じトレードオフ）: 情報源のファイルは残り次の起動で再読されるが、今回の起動で枠を
        // 約束されはしない — そして溢れはログに出し、決して黙らない。
        let overflow = 0;
        for (const key of Object.keys(entryEpisodes).sort()) {
          const baseline = watch.prs[key]?.episode;
          const carried = entryEpisodes[key]!;
          const value =
            baseline !== undefined ? Math.max(carried, baseline) : carried;
          if (episodes[key] !== undefined) {
            episodes[key] = Math.max(episodes[key]!, value);
          } else if (
            Object.keys(episodes).length < MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT
          ) {
            episodes[key] = value;
          } else {
            overflow += 1;
          }
        }
        if (overflow > 0) {
          this.log(
            `Managed GitHub episode carry: ${overflow} counter(s) not carried this start (the loaded ledger holds the ${MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT}-counter cap); their sources persist and are re-read next start.`,
          );
        }
        this.state.watch = { ...watch, episodes };
      }
      // 【補足】前回の実行でインスタンス単位の拒否により保留（held）された取得が残っていれば、
      // 停止状態（instanceStalled）で再開し、拒否回数を上限超えに設定する。停止は held の取得の
      // 再提出（プローブ）が成功したときにだけ解除される（resubmitPending 参照）。
      if (this.state.pending.some((entry) => entry.held)) {
        this.instanceStalled = true;
        this.state.instanceRefusals = Math.max(
          this.state.instanceRefusals ?? 0,
          INSTANCE_REFUSAL_DROP_LIMIT + 1,
        );
      }
      this.persist();
      this.abort = new AbortController();
      this.running = true;
      this.loggedNoClaimSlot = false;
      this.registeredGeneration = undefined;
      this.client = await this.deps.createClient(this.settings);
      // The first identity failure must surface: a bad token creates no
      // usable client, and swallowing it would report a healthy start that
      // is permanently deaf. The deps redact the credential from the error.
      // （最初の ID 解決の失敗は表面化させなければならない: 不正なトークンでは使えるクライアントにならず、
      // それを握りつぶすと永久に耳の聞こえない状態なのに正常起動と報告してしまう。認証情報は deps が
      // エラーから伏せる。）
      this.accountId = await this.client.resolveIdentity();
      if (!this.running)
        throw new Error('Managed GitHub adapter stopped during connection.');
      await this.ensureRegistered(this.state);
      await this.reportOrphanedOutbound();
      // A lock compromise can land during the awaits above. Re-check so
      // connect() rejects rather than resolving a healthy-looking start for
      // a stopped, deaf adapter the CLI would then park on.
      // （上の await の間にロック喪失が起こりうる。再確認して、停止して何も受け取れないアダプターなのに
      // 正常に見える起動として解決し、CLI がそこで待ち続ける、という事態を避けて connect() を reject する。）
      if (!this.running || this.ownershipLost)
        throw new Error('Managed GitHub adapter stopped during connection.');
      // The start succeeded, so archive the reported legacy: a static legacy is
      // not re-announced on every later start, and a second registration of the
      // entry is not told the first registration's claims were its own. A
      // failed start above leaves it untouched for a rollback to recover; the
      // notice then simply repeats on the retry.
      // （起動に成功したので、報告済みの旧台帳をアーカイブする: 変化しない旧台帳が以後の起動のたびに
      // 再告知されず、エントリの 2 つ目の登録が 1 つ目の登録の取得を自分のものだと告げられないようにする。
      // 上で起動が失敗した場合はロールバックで回収できるよう手を付けず、再試行時に告知が繰り返されるだけ。）
      if (legacy) {
        const archived = this.store.archiveStrandedLegacy();
        // The notice above names the legacy path, which this rename moves; name
        // the archived path too so an operator following the notice can still
        // find the preserved claims instead of hitting ENOENT.
        // （上の告知は旧台帳のパスを示しているが、このリネームでファイルは移動する。アーカイブ先の
        // パスも示して、告知を辿った運用者が ENOENT にならず保存された取得を見つけられるようにする。）
        if (archived) {
          this.log(
            `Managed GitHub archived the legacy ledger to ${archived}; the claims it held are preserved there for inspection.`,
          );
        } else {
          // A failed rename leaves the legacy in place; say so rather than
          // letting the notice name a path with no archive outcome (R7).
          // （リネームに失敗すると旧台帳はその場に残る。告知がアーカイブ結果の無いパスを示したままに
          // せず、そのことを伝える（R7）。）
          this.log(
            `Managed GitHub could not archive the legacy ledger ${legacy.path}; it remains in place and will be reported again on the next start.`,
          );
        }
      }
      // The first window starts at connect time: no historical backlog.
      // （最初の取得窓は接続時点から始まる: 過去に溜まった分は処理しない。）
      this.startedAt = new Date((this.deps.now ?? Date.now)()).toISOString();
      if (this.pollLoop) this.loop = this.runLoop();
    } catch (error) {
      this.stop();
      await this.release();
      throw error;
    }
  }

  // 【補足】切断処理: ループ停止 → 実行中のループ（Promise）の終了を待つ → コントロールプレーン切断
  // （失敗は無視）→ ロック解放・クライアント破棄。
  async disconnect(): Promise<void> {
    this.stop();
    await this.loop;
    await this.controlPlane.disconnect().catch(() => undefined);
    await this.release();
  }

  /** One admission re-drive, one inbound poll, one outbox pull, one PR watch. （受け入れの再送 1 回、受信ポーリング 1 回、送信箱の取得 1 回、PR ウォッチ 1 回） */
  // 【補足】処理の順序に意味がある: 登録確認 → 未提出 pending の再提出 → 新着通知の取り込み →
  // 取り残し送信の報告 → 返信の取得と投稿 → PR ウォッチ。`this.state!` の `!` は非 null 表明
  // （non-null assertion）で、connect() 後なので state は必ずあるとコンパイラに伝えている。
  async tick(): Promise<void> {
    await this.ensureRegistered(this.state!);
    await this.resubmitPending();
    await this.pollInbound();
    // The user-visible reply lane runs before the watch pass: the watch is not
    // admission-critical and can spend dozens of sequential GitHub round-trips,
    // which must not delay claiming deliveries and posting comment replies.
    // （ユーザーに見える返信の処理はウォッチより先に行う: ウォッチは受け入れにとって重要ではなく、
    // GitHub への逐次の往復を何十回も費やしうるので、返信の取得やコメント投稿を遅らせてはならない。）
    await this.reportOrphanedOutbound();
    await this.pullOutbox();
    await this.watchPrs();
  }

  // 【補足】ポーリングループ本体。running の間 tick() を繰り返し、失敗はログに出して続行する。
  // 次の tick までは「設定のポーリング間隔」と「GitHub が求める下限（X-Poll-Interval／レート制限）」の
  // 大きい方だけ待つ。待機は AbortSignal 付きの timers/promises の setTimeout（delay）で、
  // stop() による中断時は reject されるので .catch で握りつぶしてループ条件の再判定へ進む。
  private async runLoop(): Promise<void> {
    try {
      while (this.running) {
        try {
          await this.tick();
        } catch (error) {
          this.log(`Managed GitHub tick failed: ${String(error)}`);
        }
        if (this.running) {
          const floor = this.client?.pollIntervalFloorMs() ?? 0;
          await delay(Math.max(this.settings.pollInterval, floor), undefined, {
            signal: this.abort!.signal,
          }).catch(() => {});
        }
      }
    } finally {
      this.stop();
    }
  }

  // 【補足】送信者ポリシーの判定: disabled は全拒否、open は全許可、allowlist は allowedSenders に含まれる場合のみ許可。
  private senderAllowed(sender: string): boolean {
    switch (this.policy.senderPolicy) {
      case 'disabled':
        return false;
      case 'open':
        return true;
      default:
        return this.policy.allowedSenders.includes(sender);
    }
  }

  // 【補足】リポジトリフィルター: repoFilter が無ければ全許可、あれば chatId（小文字の owner/repo）が含まれる場合のみ。
  private repoAllowed(chatId: string): boolean {
    return (
      !this.settings.repoFilter || this.settings.repoFilter.includes(chatId)
    );
  }

  // 【補足】受信ポーリング。手順:
  //   1. pending が上限なら何もしない（取得枠が空くまで待つ）。
  //   2. 前回のウォーターマーク（初回は接続時刻）以降の通知を取得し、メンション通知かつ
  //      Issue/PR かつリポジトリフィルターを通るものに絞る。
  //   3. 各スレッドのコメントを取得し、ボット宛てメンションで未処理・送信者許可済みのものを
  //      ManagedInboundEvent に変換して pending に永続化、その後コントロールプレーンへ提出。
  //   4. 全コメントを収集できたスレッドだけ既読化し、窓全体が完全だった場合のみウォーターマークを進める。
  private async pollInbound(): Promise<void> {
    const state = this.state!;
    if (!this.running || this.instanceStalled || !this.client) return;
    if (state.pending.length >= MANAGED_GITHUB_PENDING_LIMIT) {
      if (!this.loggedNoClaimSlot) {
        this.loggedNoClaimSlot = true;
        this.log(
          'Managed GitHub has no durable claim slot; the inbound poll waits for pending admissions to settle.',
        );
      }
      return;
    }
    this.loggedNoClaimSlot = false;
    // The watermark steps back one second because GitHub timestamps are
    // second-granular; the overlap is absorbed by the dispatched ring and,
    // ultimately, by the control plane's platformEventId idempotency.
    // （GitHub のタイムスタンプは秒単位なので、ウォーターマークを 1 秒戻す。重なった分は提出済みリングで
    // 吸収され、最終的にはコントロールプレーンの platformEventId による冪等性で吸収される。）
    const since = state.cursor.lastProcessedAt
      ? new Date(Date.parse(state.cursor.lastProcessedAt) - 1000).toISOString()
      : this.startedAt!;
    let notifications: GithubNotification[];
    try {
      notifications = await this.client.listNotifications(since);
    } catch (error) {
      // A failed read holds the window; the next poll re-lists it.
      // （読み取りに失敗したら窓は据え置き、次のポーリングで再列挙する。）
      this.log(`Managed GitHub notification poll failed: ${String(error)}`);
      return;
    }
    const kept = notifications.filter((notification) => {
      if (notification.reason !== 'mention') return false;
      const type = notification.subject.type;
      if (type !== 'Issue' && type !== 'PullRequest') return false;
      const target = extractSubjectUrl(notification.subject.url ?? '');
      return !!target && this.repoAllowed(target.chatId);
    });
    // A thread whose comments cannot be read, whose collection was cut short
    // by the claim cap, or whose mark-read fails freezes the whole window:
    // the watermark advances only on a complete pass, and a thread is marked
    // read only when every comment it produced was fully collected.
    // （コメントを読めなかったスレッド、取得枠の上限で収集が途中で切れたスレッド、既読化に失敗した
    // スレッドがあると、窓全体が凍結される: ウォーターマークは完全なパスでのみ進み、スレッドは
    // そこから生じたすべてのコメントを完全に収集できた場合にだけ既読化される。）
    let windowComplete = true;
    const processedThreads = new Set<string>();
    const droppedThreads = new Set<string>();
    for (const notification of kept) {
      if (!this.running) return;
      if (state.pending.length >= MANAGED_GITHUB_PENDING_LIMIT) break;
      const target = extractSubjectUrl(notification.subject.url ?? '')!;
      let comments: GithubComment[];
      try {
        comments = await this.client.listComments(
          target.owner,
          target.repo,
          target.issueNumber,
          since,
        );
      } catch (error) {
        if (isDefinitiveGithubReadFailure(error)) {
          // Poison escape: a deleted or inaccessible thread answers the same
          // refusal forever; without this it freezes the watermark for the
          // life of the channel. Drop it visibly — its mentions are
          // unrecoverable — and skip its mark-read (which would also fail).
          // （毒（poison）からの脱出: 削除された／アクセスできないスレッドは永遠に同じ拒否を返す。これが
          // 無いとチャネルが動く限りウォーターマークが凍結されてしまう。目に見える形で捨てる — その
          // メンションは回収不能 — とともに、既読化（これも失敗するはず）もスキップする。）
          droppedThreads.add(notification.id);
          this.log(
            `Managed GitHub drops unreadable thread ${target.chatId}#${target.issueNumber}: ${String(error)}`,
          );
          continue;
        }
        windowComplete = false;
        this.log(
          `Managed GitHub could not read comments for ${target.chatId}#${target.issueNumber}: ${String(error)}`,
        );
        continue;
      }
      let capped = false;
      for (const comment of comments) {
        if (state.pending.length >= MANAGED_GITHUB_PENDING_LIMIT) {
          capped = true;
          break;
        }
        // 【補足】除外条件: 投稿者や本文が無い／空、ボット自身の投稿（自己応答ループ防止）、
        // ボット宛てメンションを含まないコメント。
        const login = comment.user?.login;
        const body = comment.body;
        if (!login || !body || !body.trim()) continue;
        if (login.toLowerCase() === this.accountId!.toLowerCase()) continue;
        if (!testBotMention(body, this.accountId!)) continue;
        // node_id is globally unique; the numeric id fallback is only unique
        // per repo, so scope it by thread — two repos' comment #555 must stay
        // two platform events, not one replayed away.
        // （node_id はグローバルに一意だが、代替の数値 id はリポジトリ内でしか一意でないので、スレッドで
        // スコープを付ける — 2 つのリポジトリのコメント #555 は 2 つのプラットフォームイベントのままで
        // なければならず、再生扱いで 1 つに潰されてはならない。）
        const key =
          comment.node_id ??
          `${target.chatId}/${target.threadId}/${comment.id}`;
        const eventId = `${GITHUB_EVENT_PREFIX}${key}`;
        if (
          state.cursor.dispatchedComments.includes(key) ||
          state.pending.some((entry) => entry.eventId === eventId)
        ) {
          continue;
        }
        const senderId = login.toLowerCase();
        if (!this.senderAllowed(senderId)) {
          this.log(
            `Managed GitHub sender ${senderId} is not allowed; comment ${key} skipped.`,
          );
          this.recordDispatched(key);
          try {
            this.persist();
          } catch (error) {
            // The skip is already applied in memory; disk keeps no claim, so a
            // restart re-lists the comment and skips it again. Never abort the
            // poll over the failed write.
            // （スキップはメモリ上ではすでに適用済み。ディスクには取得が残らないので、再起動すれば
            // コメントが再列挙され、再びスキップされる。書き込み失敗でポーリングを中断してはならない。）
            this.log(
              `Managed GitHub could not persist the sender skip of ${key}: ${persistErrorText(error)}; a restart re-lists and skips it again.`,
            );
          }
          continue;
        }
        // 【補足】コントロールプレーンへ提出する受信イベント。scope は chat_thread（PR/Issue 単位で
        // セッションを分ける。送信者は区別しないので senderId: null）。platformEventId が冪等キーになる。
        // subject/text はプロトコル上限に収まるよう切り詰める（fitSubject / fitInboundText）。
        const event: ManagedInboundEvent = {
          accountGeneration: state.generation,
          platformEventId: eventId,
          semanticRevision: 1,
          scope: {
            kind: 'chat_thread',
            senderId: null,
            chatId: target.chatId,
            threadId: target.threadId,
          },
          senderId,
          chatId: target.chatId,
          threadId: target.threadId,
          subject: fitSubject(notification.subject.title),
          text: fitInboundText(body),
          attachments: [],
          replyContext: {
            owner: target.owner,
            repo: target.repo,
            issueNumber: target.issueNumber,
            senderId,
          } satisfies GithubReplyContext,
        };
        // 【補足】上の `satisfies GithubReplyContext` は「この値が型に適合するか」だけを検査し、
        // 値の型自体は広げない TypeScript の演算子（Java には相当機能が無い）。
        // ここで pending に追加して即座に永続化する（副作用＝提出より前に永続化する原則）。
        // 提出は後段の resubmitPending() でまとめて行う。
        const previousPending = state.pending;
        state.pending = [
          ...state.pending,
          { eventId, event, notificationThreadId: notification.id },
        ].slice(-MANAGED_GITHUB_PENDING_LIMIT);
        try {
          this.persist();
        } catch (error) {
          // A failed save must not leave the claim in memory: the dedupe arm
          // would then skip a re-listed comment for a claim the store never
          // accepted. Roll back so the next poll re-stages it.
          // （保存に失敗したら取得をメモリに残してはならない: 残すと、ストアが受け付けていない取得のせいで
          // 重複排除の分岐が再列挙されたコメントをスキップしてしまう。ロールバックして次のポーリングで
          // 再ステージさせる。）
          state.pending = previousPending;
          throw error;
        }
      }
      // A capped collection leaves comments uncollected: marking this thread
      // read would consume notifications whose mentions were never staged.
      // （上限で収集を打ち切ると未収集のコメントが残る: このスレッドを既読にすると、メンションが
      // ステージされていない通知を消費してしまう。）
      if (!capped) processedThreads.add(notification.id);
    }
    await this.resubmitPending();
    // Mark a thread read only after every event it produced has left pending
    // (admitted, replayed or visibly dropped). A thread still holding a claim
    // keeps the window frozen so the next poll re-drives it.
    // （スレッドを既読にするのは、そこから生じたすべてのイベントが pending を離れた（受け入れ・再生・
    // 目に見える形での破棄のいずれか）後だけ。まだ取得を抱えているスレッドは窓を凍結させたままにし、
    // 次のポーリングで再送させる。）
    const heldThreads = new Set(
      state.pending.map((entry) => entry.notificationThreadId),
    );
    for (const notification of kept) {
      if (!this.running) return;
      if (droppedThreads.has(notification.id)) continue;
      if (!processedThreads.has(notification.id)) {
        windowComplete = false;
        continue;
      }
      if (heldThreads.has(notification.id)) {
        windowComplete = false;
        continue;
      }
      try {
        await this.client.markThreadRead(notification.id);
      } catch (error) {
        windowComplete = false;
        this.log(
          `Managed GitHub could not mark notification ${notification.id} read: ${String(error)}; the window holds.`,
        );
      }
    }
    if (windowComplete && notifications.length > 0) {
      let watermark = state.cursor.lastProcessedAt;
      // The outer windowComplete was already evaluated to enter this block;
      // a local flag is what actually gates the persist below.
      // （外側の windowComplete はこのブロックに入る時点で評価済み。下の永続化を実際に制御するのは
      // このローカルフラグ。）
      // 【補足】ウォーターマークは今回取得した通知の updated_at の最大値に進める。
      let unparseable = false;
      for (const notification of notifications) {
        const updated = Date.parse(notification.updated_at);
        if (Number.isNaN(updated)) {
          // Persisting an unparseable watermark would throw RangeError on
          // every later tick's since computation and fail load() on restart.
          // Hold the window instead; outbound keeps moving.
          // （解析できないウォーターマークを永続化すると、以後のすべての tick の since 計算で
          // RangeError が投げられ、再起動時には load() が失敗する。代わりに窓を据え置く。送信側は動き続ける。）
          unparseable = true;
          this.log(
            `Managed GitHub notification ${notification.id} has an unparseable updated_at; the window holds.`,
          );
          continue;
        }
        if (!watermark || updated > Date.parse(watermark)) {
          watermark = notification.updated_at;
        }
      }
      if (
        !unparseable &&
        watermark &&
        watermark !== state.cursor.lastProcessedAt
      ) {
        state.cursor.lastProcessedAt = watermark;
        this.persist();
      }
    }
  }

  /**
   * PR-watch pass (D3 of the bound-session design): observe the bound PRs,
   * derive transitions with the daemon's semantics, and inject them privately
   * into the binding's Session through the control plane. Never posts
   * publicly. Every failure is contained here so the outbound lane keeps
   * moving. See docs/design/2026-11-17-managed-github-pr-watch-bound-session.md.
   *
   * 日本語
   * PR ウォッチのパス（バウンドセッション設計の D3）: バインドされた PR を観測し、デーモンと同じ意味論で
   * 遷移を導出し、コントロールプレーン経由でバインディングの Session へ非公開で注入する。公開投稿は
   * 決してしない。すべての失敗はここで封じ込め、送信側の処理が動き続けるようにする。
   * docs/design/2026-11-17-managed-github-pr-watch-bound-session.md を参照。
   *
   * 【補足】手順:
   *   1. 永続化済みの pending を先に再注入する（drainPrWatchPending）。
   *   2. バインディング一覧を取得し、不正な行・認識できるイベントが無い行・repoFilter 外の行を除外、
   *      大小文字違いの同一 PR を 1 つに畳み込む。
   *   3. バインドが外れ pending も空の PR エントリを削除（prune）。
   *   4. sweepStart から最大 PR_WATCH_LIMIT 件をローテーションしながら observePr() で観測する。
   *   5. 次回の開始位置を保存し、新たに検出した pending を注入する。
   */
  private async watchPrs(): Promise<void> {
    const state = this.state;
    const plane = this.deps.prWatchControlPlane;
    if (
      !this.running ||
      this.instanceStalled ||
      !state ||
      !this.client ||
      !plane
    )
      return;
    // 【補足】`??=` は Null 合体代入: state.watch が null/undefined のときだけ右辺を代入する。
    const watch = (state.watch ??= { prs: {} });
    // Durable pending re-drives before new detection: a restart replays the
    // same events into the control plane's idempotent injection.
    // （新たな検出の前に、永続化済みの pending を再送する: 再起動時には同じイベントを
    // コントロールプレーンの冪等な注入へ再生する。）
    await this.drainPrWatchPending();
    if (!this.running) return;
    let bindings: GithubPrWatchBinding[];
    try {
      bindings = await plane.listPrWatchBindings();
    } catch (error) {
      // 【補足】登録が失われた旨の拒否なら registeredGeneration をリセットし、次の tick の
      // ensureRegistered() で再登録させる。
      if (this.isRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        return;
      }
      this.log(`Managed GitHub PR watch binding list failed: ${String(error)}`);
      return;
    }
    const byKey = new Map<string, GithubPrWatchBinding>();
    let folded = 0;
    let excluded = 0;
    for (const binding of bindings) {
      if (
        typeof binding.owner !== 'string' ||
        !binding.owner ||
        typeof binding.repo !== 'string' ||
        !binding.repo ||
        !Number.isSafeInteger(binding.prNumber) ||
        binding.prNumber < 1 ||
        !Array.isArray(binding.events)
      )
        continue;
      const events = binding.events.filter(
        (event): event is ManagedGithubPrTransition =>
          (MANAGED_GITHUB_PR_TRANSITIONS as readonly string[]).includes(event),
      );
      // A binding with no recognized event costs no observation (the retired
      // watch skipped pulls.get for a comment-only channel for the same reason).
      // （認識できるイベントを 1 つも持たないバインディングには観測コストを払わない（廃止されたウォッチも
      // 同じ理由で、コメント専用チャネルでは pulls.get を省いていた）。）
      if (events.length === 0) continue;
      const key = prWatchKey(binding.owner, binding.repo, binding.prNumber);
      // The allowlist gates the watch lane exactly like the inbound lane: a
      // binding created while the filter was wider must not observe or drive a
      // Session for a repository the operator has since excluded (the
      // resubmitPending rule). Nothing prunes bindings when the config
      // narrows, so without this gate every rotation window would spend
      // GitHub/wake budget on the excluded PR and inject a pr_event into its
      // bound Session. Compare on the lowercased owner/repo chat-id form, the
      // same normalization repoAllowed and the folded key use.
      // （許可リストは受信側と全く同じようにウォッチ側も制限する: フィルターが広かった時期に作られた
      // バインディングが、運用者がその後除外したリポジトリについて観測したり Session を駆動したりしては
      // ならない（resubmitPending の規則と同じ）。設定が狭まってもバインディングは刈り込まれないので、
      // このゲートが無いと、ローテーションの窓ごとに除外された PR に GitHub/wake の予算を使い、
      // そのバウンド Session に pr_event を注入してしまう。比較は repoAllowed と畳み込みキーと同じ正規化、
      // つまり小文字化した owner/repo の chat-id 形式で行う。）
      if (!this.repoAllowed(`${binding.owner}/${binding.repo}`.toLowerCase())) {
        excluded += 1;
        continue;
      }
      // This key lowercases owner/repo, so case-variant spellings of one PR
      // fold onto one observation. The control plane's binding identity hashes
      // the raw owner/repo, so those variants are two accepted rows and only
      // the first listed one is served here; any other difference (whitespace,
      // punctuation) names a different PR to both.
      // （このキーは owner/repo を小文字化するので、1 つの PR の大小文字違いの表記は 1 つの観測に
      // 畳み込まれる。コントロールプレーンのバインディング ID は生の owner/repo をハッシュするため、
      // それらの表記違いは受け入れ済みの 2 行となり、ここでは最初に列挙された方だけが処理される。
      // それ以外の違い（空白、記号）は双方にとって別の PR を指す。）
      if (!byKey.has(key)) byKey.set(key, { ...binding, events });
      else folded += 1;
    }
    if (excluded > 0) {
      this.log(
        `Managed GitHub PR watch skipped ${excluded} listed binding(s) excluded by repoFilter; they are not observed and their Sessions receive no events.`,
      );
    }
    if (folded > 0) {
      // The folded rows are inert: their Session never receives an event and
      // the binding keeps consuming a slot. Name the fold instead of leaving
      // the operator to discover a silently deaf binding.
      // （畳み込まれた行は何もしない: その Session はイベントを一切受け取らず、バインディングは枠を
      // 消費し続ける。黙って何も届かないバインディングを運用者が自力で見つける羽目にならないよう、
      // 畳み込みを明示する。）
      this.log(
        `Managed GitHub PR watch skipped ${folded} listed binding(s) whose PR an earlier row already binds; they receive no events until retired.`,
      );
    }
    // Prune unbound entries only once their pending drained: an in-flight
    // transition keeps its baseline so a rebind does not re-fire it.
    // （バインドされていないエントリは pending が空になってから初めて削除する: 処理中の遷移は
    // ベースラインを保持し、再バインドで再発火しないようにする。）
    let pruned = false;
    for (const key of Object.keys(watch.prs)) {
      if (!byKey.has(key) && !watch.prs[key]!.pending?.length) {
        delete watch.prs[key];
        pruned = true;
      }
    }
    if (pruned) {
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed GitHub could not persist the PR watch prune: ${persistErrorText(error)}; it retries on the next tick.`,
        );
      }
    }
    // Rotate the observation window across the stably-ordered binding list:
    // each tick observes a capped window starting at the durable sweep offset
    // and advances it, so every binding is observed across successive ticks
    // rather than only the first cap (the daemon watch's sweepStart). A plain
    // break would starve every binding past the cap for the life of the list.
    // （安定した順序のバインディング一覧上で観測の窓を回転させる: 各 tick は永続化された開始オフセットから
    // 上限件数の窓を観測してオフセットを進めるので、最初の上限件数だけでなく、連続する tick を通じて
    // すべてのバインディングが観測される（デーモンのウォッチの sweepStart と同じ）。単純な break だと、
    // 上限より後ろのバインディングは一覧が変わらない限りずっと観測されない（飢餓状態）。）
    // 【補足】例: 一覧 50 件・上限 30 件なら、1 回目は 0〜29、2 回目は 30〜49 と 0〜9、… と巡回する。
    const entries = [...byKey.entries()];
    const start =
      entries.length > 0 ? (watch.sweepStart ?? 0) % entries.length : 0;
    let observed = 0;
    for (let i = 0; i < entries.length && observed < PR_WATCH_LIMIT; i++) {
      if (!this.running) return;
      const [key, binding] = entries[(start + i) % entries.length]!;
      observed += 1;
      try {
        await this.observePr(key, binding);
      } catch (error) {
        if (this.isRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          return;
        }
        if (isWatchPassAbort(error)) {
          // A shared credential/rate-limit failure condemns the whole pass:
          // walking the rest would issue one doomed request per watched PR.
          // （認証情報／レート制限という全体共通の失敗はパス全体を失敗させる: 残りを回っても、
          // 監視中の PR ごとに失敗確定のリクエストを 1 回ずつ出すだけになる。）
          this.log(
            `Managed GitHub PR watch pass aborted at ${key} (credential/rate limit): ${String(error)}`,
          );
          break;
        }
        if (isDefinitiveGithubReadFailure(error)) {
          // Per-PR permanent failure: a deleted or inaccessible PR answers
          // the same refusal forever; isolate it, keep watching the rest.
          // （PR 単位の恒久的な失敗: 削除された／アクセスできない PR は永遠に同じ拒否を返す。
          // それだけを隔離し、残りの監視は続ける。）
          this.log(
            `Managed GitHub PR watch skips unreadable PR ${key}: ${String(error)}`,
          );
          continue;
        }
        this.log(`Managed GitHub PR watch failed for ${key}: ${String(error)}`);
      }
    }
    if (entries.length > PR_WATCH_LIMIT) {
      this.log(
        `Managed GitHub PR watch cap: observed ${observed}/${entries.length} bound PRs this tick; the window rotates so the rest are observed on later ticks.`,
      );
    }
    const nextSweepStart =
      entries.length > 0 ? (start + observed) % entries.length : 0;
    if (watch.sweepStart !== nextSweepStart) {
      watch.sweepStart = nextSweepStart;
      try {
        this.persist();
      } catch (error) {
        this.log(
          `Managed GitHub could not persist the PR watch sweep offset: ${persistErrorText(error)}; it retries on the next tick.`,
        );
      }
    }
    await this.drainPrWatchPending();
  }

  /**
   * One PR observation: compare against the persisted baseline, queue the
   * detected transitions, and commit baseline + pending in one write BEFORE
   * any injection side effect (the retired watch's atomicity discipline).
   *
   * 日本語
   * PR 1 件の観測: 永続化されたベースラインと比較し、検出した遷移をキューに入れ、注入という副作用の
   * 「前に」ベースラインと pending を 1 回の書き込みでコミットする（廃止されたウォッチの原子性の規律）。
   *
   * 【補足】検出する遷移（いずれも初回観測では発火しない＝ベースライン記録のみ）:
   * - head_change: ヘッド SHA が前回から変わった（新しいコミットの push）。
   * - ci_failure: CI 集計が failing になった（同じヘッドでは 1 回だけ。ciFiredSha で固定）。
   * - merge_conflict: mergeable_state が dirty になった。
   * PR が closed（マージ含む）なら終端扱いで、バインディングを引退させる。
   */
  private async observePr(
    key: string,
    binding: GithubPrWatchBinding,
  ): Promise<void> {
    const watch = this.state!.watch!;
    const client = this.client!;
    const previous = watch.prs[key];
    const pr = await client.getPullRequest(
      binding.owner,
      binding.repo,
      binding.prNumber,
    );
    const firstObservation = previous === undefined;
    // The baseline tick is deliberately silent, even for a PR that is already
    // failing or conflicted when bound: only an edge observed after the
    // binding fires, so a bind never replays pre-existing state into the
    // Session. The baseline is still stored, and a head already red at bind
    // time is pinned below so the CI read gate closes.
    // A missing head never overwrites the last known one (the daemon's
    // UNKNOWN no-overwrite rule).
    //
    // 日本語
    // ベースラインを取る tick は意図的に何も発火しない。バインド時点ですでに失敗中や競合中の PR でも同じ:
    // バインド後に観測したエッジだけが発火するので、バインドしただけで既存の状態が Session に再生される
    // ことはない。それでもベースラインは保存され、バインド時点ですでに赤いヘッドは下で固定（pin）されて
    // CI 読み取りのゲートが閉じる。
    // ヘッドが欠けていても、最後に分かっているヘッドを上書きしない（デーモンの UNKNOWN 非上書き規則）。
    const headSha = pr.headSha ?? previous?.headSha;
    const headChanged =
      pr.headSha !== undefined &&
      previous?.headSha !== undefined &&
      pr.headSha !== previous.headSha;
    // A merged/closed PR is terminal (the daemon's "merged is terminal" rule):
    // it must not drive a CI-failure turn for a check that concludes after the
    // merge, and its binding is retired below so it stops consuming a slot.
    // （マージ済み／クローズ済みの PR は終端状態（デーモンの「マージは終端」規則）: マージ後に結論が出た
    // チェックで CI 失敗のターンを起動してはならず、そのバインディングは下で引退させて枠を消費しないようにする。）
    const terminal = pr.state === 'closed';
    const detected: Array<{
      transition: ManagedGithubPrTransition;
      evidence: string;
    }> = [];
    if (
      !firstObservation &&
      !terminal &&
      headChanged &&
      binding.events.includes('head_change')
    ) {
      detected.push({
        transition: 'head_change',
        evidence: `New commits pushed: head moved from ${previous!.headSha} to ${pr.headSha}.`,
      });
    }
    // The CI read is gated on the ci_failure subscription and skipped once
    // this head already fired: no ci_failure can result, so the request would
    // be pure budget. A head change resets the pin and re-checks.
    // （CI の読み取りは ci_failure を購読している場合に限り、このヘッドですでに発火済みならスキップする:
    // ci_failure が生じえないので、そのリクエストは予算の無駄でしかない。ヘッドが変われば固定は解除され
    // 再確認する。）
    let ci: GithubCiObservation | undefined;
    if (
      !terminal &&
      pr.headSha &&
      binding.events.includes('ci_failure') &&
      previous?.ciFiredSha !== pr.headSha
    ) {
      try {
        ci = await client.getCiStatus(binding.owner, binding.repo, pr.headSha);
      } catch (error) {
        if (isWatchPassAbort(error)) throw error;
        // CI is a refinement of the pulls.get baseline, not a dependency: a
        // persistent Checks-endpoint failure must not suppress head_change /
        // merge_conflict, whose data already arrived. Keep the stored ci.
        // （CI は pulls.get のベースラインを補う情報であって依存先ではない: Checks エンドポイントが
        // 失敗し続けても、すでにデータが届いている head_change / merge_conflict を抑止してはならない。
        // 保存済みの ci はそのまま保つ。）
        this.log(
          `Managed GitHub CI read failed for ${key}; continuing without CI this tick: ${String(error)}`,
        );
      }
    }
    const prevCiForThisHead = headChanged ? undefined : previous?.ci;
    if (
      !firstObservation &&
      ci?.aggregate === 'failing' &&
      prevCiForThisHead !== 'failing' &&
      binding.events.includes('ci_failure')
    ) {
      const names =
        ci.failedChecks.length > 0
          ? ` Failed checks: ${ci.failedChecks.join(', ')}.`
          : '';
      const incomplete = ci.namesIncomplete
        ? ' The failed-check list may be incomplete.'
        : '';
      detected.push({
        transition: 'ci_failure',
        evidence: `CI failed on head ${pr.headSha}.${names}${incomplete}`,
      });
    }
    if (
      !firstObservation &&
      !terminal &&
      pr.mergeableState === 'dirty' &&
      previous?.mergeableState !== 'dirty' &&
      binding.events.includes('merge_conflict')
    ) {
      detected.push({
        transition: 'merge_conflict',
        evidence: 'Merge conflicts detected (mergeable_state: dirty).',
      });
    }
    // 【補足】次のベースラインを組み立てる。`...(条件 ? { key: v } : {})` は「条件を満たすときだけ
    // プロパティを含める」イディオム（undefined の値を持つキーを作らないため。状態のバリデーターは
    // 空文字を拒否し、JSON 出力もきれいに保てる）。
    const next: ManagedGithubPrWatchEntry = {
      ...(headSha !== undefined ? { headSha } : {}),
      ...(ci !== undefined
        ? { ci: ci.aggregate }
        : headChanged
          ? {}
          : previous?.ci !== undefined
            ? { ci: previous.ci }
            : {}),
      ...(pr.mergeableState !== undefined
        ? { mergeableState: pr.mergeableState }
        : previous?.mergeableState !== undefined
          ? { mergeableState: previous.mergeableState }
          : {}),
      ...(previous?.seq !== undefined ? { seq: previous.seq } : {}),
      ...(previous?.episode !== undefined ? { episode: previous.episode } : {}),
      ...(previous?.fired !== undefined ? { fired: previous.fired } : {}),
      // Copy the queue: the rollback below must restore an untouched array.
      // （キューは複製する: 下のロールバックは手付かずの配列を復元しなければならない。）
      ...(previous?.pending !== undefined
        ? { pending: [...previous.pending] }
        : {}),
      // The pin drops on a head change: the new head's ci_failure is fresh.
      // （ヘッドが変わると固定は外れる: 新しいヘッドの ci_failure は新規扱い。）
      ...(!headChanged && previous?.ciFiredSha !== undefined
        ? { ciFiredSha: previous.ciFiredSha }
        : {}),
    };
    // An observation with no head identity cannot produce a deliverable event
    // (the inject identity needs one). Do not let it advance the mergeability
    // baseline: a dirty value would swallow the merge_conflict edge, and the
    // next headed observation would compare against 'dirty' and never fire for
    // that episode. The first observation is exempt — it detects nothing by
    // design, so the value it records is the baseline itself.
    // （ヘッドの識別情報が無い観測からは配信可能なイベントを作れない（注入の識別情報にヘッドが必要）。
    // そのような観測にマージ可否のベースラインを進めさせない: dirty の値を記録すると merge_conflict の
    // エッジを飲み込んでしまい、次にヘッド付きで観測したときに 'dirty' と比較されてそのエピソードでは
    // 決して発火しなくなる。初回観測は例外 — 設計上何も検出しないので、記録する値そのものがベースラインになる。）
    if (!firstObservation && headSha === undefined) {
      if (previous?.mergeableState !== undefined)
        next.mergeableState = previous.mergeableState;
      else delete next.mergeableState;
    }
    // A head already failing when the PR was bound derives no event, but it is
    // pinned exactly like a fired one: the CI read gate stops on the
    // once-per-head pin, so without this pin a PR bound while red re-reads its
    // checks on every tick until the head moves. Pinning injects nothing — the
    // baseline tick stays silent.
    // （PR をバインドした時点ですでに失敗しているヘッドはイベントを生まないが、発火済みのものと全く同じように
    // 固定される: CI 読み取りのゲートは「ヘッドごとに 1 回」の固定で止まるので、この固定が無いと、赤い状態で
    // バインドされた PR はヘッドが動くまで毎 tick チェックを読み直してしまう。固定しても何も注入しない —
    // ベースラインの tick は静かなまま。）
    if (firstObservation && ci?.aggregate === 'failing' && pr.headSha) {
      next.ciFiredSha = pr.headSha;
    }
    const detectedAt = (this.deps.now ?? Date.now)();
    const prId = `${binding.owner}/${binding.repo}#${binding.prNumber}`;
    // The occurrence watermark is durable per PR and outlives prune/rebind:
    // the admission ledger is permanent and keyed without a binding
    // discriminant, so a rebind must resume the counter, not restart it and
    // re-derive an already-admitted input id. Seed from the watermark (which
    // survives the baseline prune), falling back to the entry for old state.
    // （発生ウォーターマークは PR ごとに永続的で、prune/rebind より長生きする: 受け入れ台帳は恒久的で
    // バインディングを区別する要素なしにキー付けされているので、再バインドではカウンターを再開しなければ
    // ならず、やり直して受け入れ済みの入力 ID を再導出してはならない。初期値はウォーターマーク（ベースラインの
    // prune を生き延びる）から取り、古い状態に対してはエントリの値にフォールバックする。）
    let episode = watch.episodes?.[key] ?? previous?.episode ?? 0;
    for (const event of detected) {
      // The inject identity needs a head; an observation without one cannot
      // produce a deliverable event.
      // （注入の識別情報にはヘッドが必要。ヘッドの無い観測は配信可能なイベントを作れない。）
      if (headSha === undefined) continue;
      // 【補足】重複排除キーの形式: ci_failure は 'prw:ci_failure:<PR>:<SHA>:<検出時刻>'、
      // それ以外は seq（エピソード連番）を含む 'prw:<遷移>:<PR>:<seq>:<検出時刻>'。
      let dedupeKey: string;
      if (event.transition === 'ci_failure') {
        dedupeKey = `prw:ci_failure:${prId}:${headSha}:${detectedAt}`;
      } else {
        next.seq = (next.seq ?? 0) + 1;
        dedupeKey = `prw:${event.transition}:${prId}:${next.seq}:${detectedAt}`;
      }
      // ci_failure matches by PR+SHA prefix: once per head across flaps and
      // pending episodes; the other transitions match their exact episode key.
      // （ci_failure は PR+SHA の接頭辞で照合する: 結果の揺れ（flap）や pending 中のエピソードを通じて
      // ヘッドごとに 1 回だけ。その他の遷移はエピソードのキーそのものと完全一致で照合する。）
      const ciPrefix =
        event.transition === 'ci_failure'
          ? `prw:ci_failure:${prId}:${headSha}:`
          : undefined;
      const recorded = (k: string): boolean =>
        ciPrefix !== undefined ? k.startsWith(ciPrefix) : k === dedupeKey;
      // The carried pin from a prior tick: this head already fired ci_failure.
      // （前回の tick から引き継いだ固定: このヘッドはすでに ci_failure を発火済み。）
      if (event.transition === 'ci_failure' && next.ciFiredSha === headSha)
        continue;
      // Pin any failing head we evaluated even when the ring/pending suppress
      // the event (a force-push back to a fired head), so the CI read gate
      // stops re-issuing checks on a head that can never fire again.
      // （リングや pending によってイベントが抑止される場合（発火済みのヘッドへの force-push で戻した場合）でも、
      // 評価した失敗中のヘッドは固定する。そうすれば、二度と発火しえないヘッドに対して CI 読み取りのゲートが
      // チェックの再取得を繰り返さなくなる。）
      if (event.transition === 'ci_failure') next.ciFiredSha = headSha;
      if (next.fired?.some(recorded)) continue;
      if (next.pending?.some((p) => recorded(p.key))) continue;
      // A new occurrence gets a fresh durable episode; it is persisted with the
      // pending entry so a crash-replay derives the same control-plane input id.
      // （新しい発生には新しい永続的なエピソード番号を割り当てる。pending エントリと一緒に永続化されるので、
      // クラッシュ後の再生でも同じコントロールプレーンの入力 ID が導出される。）
      episode += 1;
      next.episode = episode;
      (watch.episodes ??= {})[key] = episode;
      (next.pending ??= []).push({
        key: dedupeKey,
        episode,
        owner: binding.owner,
        repo: binding.repo,
        prNumber: binding.prNumber,
        transition: event.transition,
        headSha,
        evidence: sanitizePromptText(event.evidence),
        detectedAt: new Date(detectedAt).toISOString(),
      });
      if (next.pending.length > MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT) {
        const dropped = next.pending.shift()!;
        this.log(
          `Managed GitHub PR watch pending overflow for ${key}: dropped ${dropped.key} undelivered (cap ${MANAGED_GITHUB_PR_WATCH_PENDING_LIMIT}).`,
        );
      }
    }
    // Bound the watermark map separately from the prunable baselines; evict the
    // oldest watermarks past the cap (a rebind of an evicted PR restarts its
    // counter, the bounded-state tradeoff for a permanent admission ledger).
    // （ウォーターマークのマップは、刈り込み可能なベースラインとは別に上限を設ける。上限を超えた古い
    // ウォーターマークから追い出す（追い出された PR を再バインドするとカウンターはやり直しになる。これは
    // 恒久的な受け入れ台帳に対して状態を有限に保つためのトレードオフ）。）
    // 【補足】JS のオブジェクトは文字列キーを挿入順に列挙するので、先頭のキーほど古い。
    const episodes = watch.episodes;
    if (episodes) {
      const keys = Object.keys(episodes);
      for (
        let i = 0;
        i < keys.length - MANAGED_GITHUB_PR_WATCH_EPISODE_LIMIT;
        i++
      ) {
        delete episodes[keys[i]!];
      }
    }
    // Persist only when the observation actually changed the entry: an
    // all-quiet tick must not pay one full-state write + fsync per binding.
    // （観測によってエントリが実際に変わったときだけ永続化する: 何も起きない tick でバインディングごとに
    // 状態全体の書き込み + fsync を払ってはならない。）
    const entryChanged =
      previous === undefined ||
      JSON.stringify(next) !== JSON.stringify(previous);
    watch.prs[key] = next;
    if (entryChanged) {
      try {
        this.persist();
      } catch (error) {
        // A failed save must not leave the detection in memory: roll back so
        // the next tick re-observes and re-derives it (the pollInbound discipline).
        // （保存に失敗したら検出結果をメモリに残してはならない: ロールバックして、次の tick で再観測・
        // 再導出させる（pollInbound と同じ規律）。）
        if (previous === undefined) delete watch.prs[key];
        else watch.prs[key] = previous;
        throw error;
      }
    }
    // A terminal (merged/closed) PR's binding is retired so it stops consuming
    // an observation slot and the PR can be bound to another Session.
    // Best-effort and idempotent: while the PR stays terminal the next tick
    // re-drives the retire; the episode watermark survives the later prune.
    // （終端（マージ済み／クローズ済み）の PR のバインディングは引退させ、観測枠を消費しないようにし、
    // PR を別の Session にバインドできるようにする。ベストエフォートかつ冪等: PR が終端のままなら次の tick で
    // 引退を再試行する。エピソードのウォーターマークは後の prune を生き延びる。）
    if (terminal) {
      // Same post-await side-effect discipline as the rest of the pass: a
      // process that lost the state-file lock or was stopped must not delete
      // a binding another owner now serves.
      // （パスの他の部分と同じ「await 後の副作用」の規律: 状態ファイルのロックを失った、または停止した
      // プロセスが、別の所有者が現在処理しているバインディングを削除してはならない。）
      if (!this.running || this.ownershipLost) return;
      const plane = this.deps.prWatchControlPlane;
      if (plane) {
        try {
          await plane.retirePrWatchBinding({
            owner: binding.owner,
            repo: binding.repo,
            prNumber: binding.prNumber,
          });
        } catch (error) {
          if (this.isRegistrationRefusal(error)) {
            this.registeredGeneration = 0;
            return;
          }
          this.log(
            `Managed GitHub could not retire the terminal PR binding ${key}: ${String(error)}; it retries on the next tick.`,
          );
        }
      }
    }
  }

  /**
   * Drain the durable pending queue oldest-first. Injection is the only side
   * effect: success records the fired key and removes the entry in one write;
   * a transient failure keeps the entry for the next tick; a deterministic
   * refusal drops it visibly. Never posts a public comment.
   *
   * 日本語
   * 永続的な pending キューを古い順に排出（drain）する。副作用は注入だけ: 成功したら発火済みキーを記録し、
   * エントリを 1 回の書き込みで取り除く。一時的な失敗ならエントリを次の tick まで残す。決定的な拒否なら
   * 目に見える形で捨てる。公開コメントは決して投稿しない。
   */
  private async drainPrWatchPending(): Promise<void> {
    const watch = this.state!.watch;
    const plane = this.deps.prWatchControlPlane;
    if (!watch || !plane) return;
    // 【補足】Object.entries() は [キー, 値] の配列を返す。for...of と分割代入で
    // Java の Map.entrySet() を回すのと同じように扱える。
    for (const [key, entry] of Object.entries(watch.prs)) {
      // A pending event staged while the filter was wider must not drive a
      // Session for a repository the operator has since excluded (the
      // resubmitPending rule). Drop it visibly so the watch prune removes the
      // baseline instead of re-injecting it every tick. The key is the
      // lowercased owner/repo#prNumber; strip the PR suffix to the chat-id
      // form repoAllowed compares.
      // （フィルターが広かった時期にステージされた pending イベントが、運用者がその後除外したリポジトリの
      // Session を駆動してはならない（resubmitPending の規則と同じ）。目に見える形で捨て、毎 tick 再注入する
      // 代わりにウォッチの prune がベースラインを削除するようにする。キーは小文字化した owner/repo#prNumber
      // なので、PR の接尾辞を取り除いて repoAllowed が比較する chat-id 形式にする。）
      if (!this.repoAllowed(key.slice(0, key.lastIndexOf('#')))) {
        if (entry.pending && entry.pending.length > 0) {
          this.log(
            `Managed GitHub PR watch dropped ${entry.pending.length} pending event(s) for ${key}: the repository is excluded by repoFilter.`,
          );
          entry.pending = [];
        }
        continue;
      }
      while (entry.pending && entry.pending.length > 0) {
        if (!this.running) return;
        const pending = entry.pending[0]!;
        try {
          await plane.injectPrEvent({
            owner: pending.owner,
            repo: pending.repo,
            prNumber: pending.prNumber,
            transition: pending.transition,
            headSha: pending.headSha,
            evidence: pending.evidence,
            episode: pending.episode,
          });
        } catch (error) {
          if (this.isRegistrationRefusal(error)) {
            this.registeredGeneration = 0;
            return;
          }
          const status = (error as { status?: unknown }).status;
          if (
            status === 400 ||
            status === 403 ||
            status === 404 ||
            status === 409
          ) {
            // A deterministic refusal never converges on re-drive (the
            // binding or its Session is gone, or the request is refused):
            // drop visibly, the submit() refusal discipline.
            // （決定的な拒否は再送しても収束しない（バインディングやその Session が無くなった、または
            // リクエストが拒否された）: submit() の拒否時と同じ規律で、目に見える形で捨てる。）
            this.log(
              `Managed GitHub PR event ${pending.key} injection was refused (${status}); the event drops.`,
            );
            // A pump-less bound Session can never run a pr_event turn: retire
            // the binding rather than leave it listed to drop every future
            // transition (the Harness refusal itself stays — R1-4).
            // （ポンプ（pump）を持たないバウンド Session は pr_event のターンを決して実行できない:
            // 一覧に残して将来の遷移をすべて捨て続けるより、バインディングを引退させる（Harness 側の
            // 拒否自体はそのまま — R1-4）。）
            if (
              (error as { code?: unknown }).code === 'pr_event_wake_unavailable'
            ) {
              if (!this.running || this.ownershipLost) return;
              try {
                await plane.retirePrWatchBinding({
                  owner: pending.owner,
                  repo: pending.repo,
                  prNumber: pending.prNumber,
                });
              } catch (retireError) {
                if (this.isRegistrationRefusal(retireError)) {
                  this.registeredGeneration = 0;
                  return;
                }
                this.log(
                  `Managed GitHub could not retire the pump-less PR binding ${pending.key}: ${String(retireError)}.`,
                );
              }
            }
            entry.pending = entry.pending.slice(1);
            try {
              this.persist();
            } catch (persistError) {
              this.log(
                `Managed GitHub could not persist the refused PR event drop of ${pending.key}: ${persistErrorText(persistError)}; a restart re-drives it into the same refusal.`,
              );
            }
            continue;
          }
          // A lost answer or transient refusal: the entry stays pending so
          // the next tick re-drives the identical event into the control
          // plane's derived-id idempotency. Isolate the failure to this PR's
          // queue (break) and keep draining the other bindings — a single
          // unhealthy Session (e.g. history maintenance answering 503) must
          // not starve every other bound PR in the channel.
          // （応答の喪失や一時的な拒否: エントリは pending に残るので、次の tick で同一のイベントを
          // コントロールプレーンの導出 ID による冪等性へ再送する。失敗はこの PR のキューに隔離し（break）、
          // 他のバインディングの排出は続ける — 不健全な Session が 1 つ（例: 履歴メンテナンス中で 503 を
          // 返す）あるだけで、チャネル内の他のバウンド PR がすべて止まってはならない。）
          this.log(
            `Managed GitHub PR event ${pending.key} injection failed (${String(error)}); it stays pending for the next tick.`,
          );
          break;
        }
        // Success: record fired and remove pending in one durable write. A
        // failed write rolls both back so the next tick re-drives the same
        // event into the idempotent replay — never a half-settled memory.
        // （成功: 発火済みの記録と pending からの削除を 1 回の永続的な書き込みで行う。書き込みに失敗したら
        // 両方をロールバックし、次の tick で同じイベントを冪等な再生へ再送する — 中途半端に確定した
        // メモリ状態は決して残さない。）
        const previousPending = entry.pending;
        const previousFired = entry.fired;
        entry.pending = entry.pending.slice(1);
        entry.fired = [...(entry.fired ?? []), pending.key].slice(
          -MANAGED_GITHUB_PR_WATCH_FIRED_LIMIT,
        );
        try {
          this.persist();
        } catch (error) {
          entry.pending = previousPending;
          entry.fired = previousFired;
          this.log(
            `Managed GitHub could not persist the fired PR event ${pending.key}: ${persistErrorText(error)}; it re-drives on the next tick.`,
          );
          return;
        }
      }
    }
  }

  // 【補足】提出済みコメントキーをリング（最大 DISPATCHED_COMMENTS_LIMIT 件、古いものから捨てる）に記録する。
  // 永続化は呼び出し側の persist() で行う。
  private recordDispatched(key: string): void {
    const state = this.state!;
    if (!state.cursor.dispatchedComments.includes(key)) {
      state.cursor.dispatchedComments = [
        ...state.cursor.dispatchedComments,
        key,
      ].slice(-DISPATCHED_COMMENTS_LIMIT);
    }
  }

  // 【補足】pending の受信イベント 1 件をコントロールプレーンへ提出（submitInbound）し、結果に応じて状態を確定させる。
  // - 成功: pending から除去し提出済みに記録。held の取得が新規に受け入れられたら停止を解除。
  // - 登録切れの拒否: 再登録を促して終了（取得は残す）。
  // - 400/403/409、またはインスタンス単位コード付き 404: 決定的な拒否。インスタンス単位の拒否が
  //   続く場合は取得を held にして受け入れを停止し、それ以外はコメントをスキップ（破棄）する。
  // - それ以外（応答喪失・一時的エラー）: 何もせず pending に残し、次の tick で同一イベントを再送。
  private async submit(
    eventId: string,
    event: ManagedInboundEvent,
  ): Promise<void> {
    const state = this.state!;
    try {
      const admitted = await this.controlPlane.submitInbound(event);
      const wasHeld = state.pending.some(
        (entry) => entry.eventId === eventId && entry.held === true,
      );
      const previousPending = state.pending;
      const previousDispatched = state.cursor.dispatchedComments;
      const previousRefusals = state.instanceRefusals;
      const previousStalled = this.instanceStalled;
      state.pending = state.pending.filter(
        (entry) => entry.eventId !== eventId,
      );
      this.recordDispatched(eventId.slice(GITHUB_EVENT_PREFIX.length));
      if (!admitted.replayed && wasHeld) {
        state.instanceRefusals = 0;
        this.instanceStalled = false;
      } else {
        this.liftStallWhenNothingHeld();
      }
      try {
        this.persist();
        this.loggedSettleFailure = false;
      } catch (error) {
        // The admission answer arrived but the settle never reached disk.
        // Roll back everything the settle touched so the next tick re-drives
        // the identical event into the idempotent replayed answer; a
        // half-settled memory state would drop the claim from this process's
        // re-drive while disk still holds it (the DingTalk discipline).
        // （受け入れの応答は届いたが、確定内容がディスクに届かなかった。確定処理で触ったものをすべて
        // ロールバックし、次の tick で同一のイベントを再送して冪等な「再生済み」応答を得る。中途半端に
        // 確定したメモリ状態だと、ディスクには取得が残っているのに、このプロセスの再送対象からは
        // 外れてしまう（DingTalk と同じ規律）。）
        state.pending = previousPending;
        state.cursor.dispatchedComments = previousDispatched;
        state.instanceRefusals = previousRefusals;
        this.instanceStalled = previousStalled;
        // Latched: the rollback keeps the claim pending, so every tick
        // re-drives it and an unlatched line would re-log per claim per tick.
        // （ラッチ（一度だけ記録）する: ロールバックで取得は pending に残るので毎 tick 再送され、
        // ラッチしないと取得ごと・tick ごとにログが繰り返される。）
        if (!this.loggedSettleFailure) {
          this.loggedSettleFailure = true;
          this.log(
            `Managed GitHub could not persist the admission of ${eventId}: ${persistErrorText(error)}; it re-drives on the next tick.`,
          );
        }
        return;
      }
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      const code = (error as { code?: unknown }).code;
      if (this.isRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        return;
      }
      if (
        typeof status === 'number' &&
        (status === 400 ||
          status === 403 ||
          status === 409 ||
          (status === 404 && INSTANCE_SCOPED_REFUSALS.has(String(code))))
      ) {
        // 【補足】インスタンス単位の拒否（ワークスペース/アクター設定の誤り等）は、1 回目
        // （INSTANCE_REFUSAL_DROP_LIMIT 以下）はそのコメントだけを捨て、2 回目以降は取得を held に
        // して受け入れ全体を止める。設定ミスで全コメントを黙って捨て続けるのを防ぐため。
        if (INSTANCE_SCOPED_REFUSALS.has(String(code))) {
          state.instanceRefusals = (state.instanceRefusals ?? 0) + 1;
          const entry = state.pending.find((p) => p.eventId === eventId);
          if (
            entry?.held ||
            state.instanceRefusals > INSTANCE_REFUSAL_DROP_LIMIT
          ) {
            if (!entry?.held) {
              state.pending = state.pending.map((p) =>
                p.eventId === eventId ? { ...p, held: true } : p,
              );
              try {
                this.persist();
              } catch (error) {
                // The hold stays armed in memory for this process; a restart
                // before the write lands re-arms it after one refusal, which
                // is the bounded first-occurrence tradeoff, never a loss.
                // （保留はこのプロセスのメモリ上では有効なまま。書き込みが届く前に再起動すると、
                // 1 回の拒否の後に再び保留される。これは初回発生に関する有限のトレードオフで、損失にはならない。）
                this.log(
                  `Managed GitHub could not persist the held claim ${eventId}: ${persistErrorText(error)}; the stall stays armed in memory.`,
                );
              }
            }
            if (!this.instanceStalled) {
              this.instanceStalled = true;
              this.log(
                `Managed GitHub stopped admitting: every comment is refused with ${status} ${String(code)}; check the instance's --workspace and --actor flags.`,
              );
            }
            return;
          }
        }
        this.log(
          `Managed GitHub admission of ${eventId} was refused (${status}); the comment is skipped.`,
        );
        state.pending = state.pending.filter((p) => p.eventId !== eventId);
        this.recordDispatched(eventId.slice(GITHUB_EVENT_PREFIX.length));
        this.liftStallWhenNothingHeld();
        try {
          this.persist();
        } catch (error) {
          // The drop is already applied in memory; disk keeps the claim, so a
          // restart re-drives it into the same deterministic refusal and drops
          // it again. Never abort the batch over the failed write.
          // （破棄はメモリ上ではすでに適用済み。ディスクには取得が残るので、再起動すると同じ決定的な拒否へ
          // 再送されて再び捨てられる。書き込み失敗でバッチ処理を中断してはならない。）
          this.log(
            `Managed GitHub could not persist the refused admission of ${eventId}: ${persistErrorText(error)}; a restart re-drives it into the same refusal.`,
          );
        }
        return;
      }
      // A lost answer or a transient refusal: the claim, with its persisted
      // event, stays in pending so the next tick re-drives the identical
      // event, never a rebuilt one.
      // （応答の喪失や一時的な拒否: 取得は永続化されたイベントとともに pending に残るので、次の tick では
      // 組み立て直したものではなく、まったく同一のイベントを再送する。）
    }
  }

  /**
   * The stall exists to be lifted by the held claim's probe: when the last
   * held claim leaves without proving the binding, no probe remains, and a
   * flag kept armed would gate every later tick. The refusal streak is NOT
   * reset here: only the held claim's fresh admission proves the binding.
   *
   * 日本語
   * 停止状態は、保留された取得のプローブ（試験的な再提出）によって解除されるためにある: 最後の保留中の
   * 取得がバインディングを証明しないまま去ると、プローブが残らず、フラグを立てたままにすると以後のすべての
   * tick が止められてしまう。拒否の連続回数はここではリセットしない: バインディングを証明するのは、保留された
   * 取得が新たに受け入れられることだけである。
   */
  private liftStallWhenNothingHeld(): void {
    if (
      this.instanceStalled &&
      !this.state!.pending.some((entry) => entry.held === true)
    ) {
      this.instanceStalled = false;
      this.log(
        'Managed GitHub admission resumed; no claim remains held, and the refusal streak still stands for the next instance-scoped refusal.',
      );
    }
  }

  // 【補足】pending に残っているすべての受信イベントを（再）提出する。tick() と pollInbound() から呼ばれる。
  // 提出前に現在の送信者ポリシーとリポジトリフィルターで再確認し、許可されなくなったものは捨てる。
  private async resubmitPending(): Promise<void> {
    const state = this.state;
    if (!state) return;
    // Probe held claims first: the stall lifts only on a held claim's fresh
    // admission, and push order lets an earlier claim whose answer never
    // comes shadow the one probe per tick. The sort is stable.
    // （保留された取得を先にプローブする: 停止が解除されるのは保留中の取得が新たに受け入れられたときだけで、
    // 追加順のままだと、応答が返ってこない先の取得が tick ごとに 1 回のプローブを覆い隠してしまう。
    // このソートは安定ソート（同順位の順序を保つ）。）
    const ordered = [...state.pending].sort(
      (a, b) => Number(b.held === true) - Number(a.held === true),
    );
    for (const entry of ordered) {
      if (!this.running) return;
      if (
        !this.senderAllowed(entry.event.senderId) ||
        !this.repoAllowed(entry.event.chatId)
      ) {
        // The policy moved on since the claim: the persisted event drops
        // visibly rather than drive a Session the current policy forbids.
        // The repo allowlist gets the same re-check as the sender policy —
        // a claim staged under a wider filter must not post into a repo the
        // operator has since excluded.
        // （取得の後でポリシーが変わった: 現在のポリシーが禁じる Session を駆動するより、永続化された
        // イベントを目に見える形で捨てる。リポジトリの許可リストも送信者ポリシーと同じく再確認する —
        // 広いフィルターの下でステージされた取得が、運用者がその後除外したリポジトリへ投稿してはならない。）
        this.log(
          `Managed GitHub event ${entry.eventId} is refused by the current sender policy or repo allowlist; its claim drops.`,
        );
        state.pending = state.pending.filter(
          (p) => p.eventId !== entry.eventId,
        );
        this.recordDispatched(entry.eventId.slice(GITHUB_EVENT_PREFIX.length));
        this.liftStallWhenNothingHeld();
        try {
          this.persist();
        } catch (error) {
          // Same shape as the refusal drop: memory applied, disk keeps the
          // claim, a restart re-drives it into the same policy refusal.
          // （拒否による破棄と同じ形: メモリには適用済み、ディスクには取得が残り、再起動すると同じ
          // ポリシー拒否へ再送される。）
          this.log(
            `Managed GitHub could not persist the policy drop of ${entry.eventId}: ${persistErrorText(error)}; a restart re-drives it into the same refusal.`,
          );
        }
        continue;
      }
      await this.submit(entry.eventId, entry.event);
      // 【補足】登録切れ、またはインスタンス停止になったら、残りの提出は次の tick に回す。
      if (this.registeredGeneration === 0 || this.instanceStalled) return;
    }
  }

  // 【補足】コントロールプレーン側でこのチャネルの登録が失われた（未登録・世代不一致・切断済み）ことを示す
  // エラーかを判定する。true なら呼び出し側は registeredGeneration = 0 にし、次の ensureRegistered() で再登録する。
  private isRegistrationRefusal(error: unknown): boolean {
    const status = (error as { status?: unknown }).status;
    const code = (error as { code?: unknown }).code;
    return (
      (status === 404 && String(code) === CHANNEL_NOT_FOUND) ||
      (status === 409 &&
        (code === 'channel_generation_unregistered' ||
          code === 'channel_disconnected'))
    );
  }

  // 【補足】コントロールプレーンにこのチャネル（プラットフォーム github・ボットのアカウント ID・世代・
  // 受け入れポリシー）を登録する。登録済みの世代と一致していれば何もしない（毎 tick 呼ばれても安価）。
  // 失敗時は 0 にリセットして例外を再送出し、tick 全体をその回は失敗させる。
  private async ensureRegistered(state: ManagedGithubState): Promise<void> {
    if (this.registeredGeneration === state.generation) return;
    try {
      await this.controlPlane.register({
        platform: 'github',
        accountId: this.accountId!,
        accountGeneration: state.generation,
        policy: this.policy,
      });
      this.registeredGeneration = state.generation;
    } catch (error) {
      this.registeredGeneration = 0;
      throw error;
    }
  }

  // 【補足】コントロールプレーンの送信箱から、エージェントの返信（配信 = delivery）を最大 CLAIM_BATCH 件
  // 取得（claim）し、1 件ずつ send() で GitHub に投稿する。
  private async pullOutbox(): Promise<void> {
    // Guard before the claim, not in the per-delivery loop: the claim itself
    // moves up to CLAIM_BATCH deliveries to sending server-side, so a stop
    // that lands mid-tick must not claim a batch it would then abandon.
    // （ガードは配信ごとのループ内ではなく取得の前に置く: 取得そのものがサーバー側で最大 CLAIM_BATCH 件の
    // 配信を「送信中」に移すので、tick の途中で停止した場合に、放棄することになるバッチを取得してはならない。）
    if (!this.running || !this.state) return;
    let claimed: ManagedClaimedDelivery[];
    try {
      claimed = await this.controlPlane.claimDeliveries(CLAIM_BATCH);
    } catch (error) {
      if (this.isRegistrationRefusal(error)) {
        this.registeredGeneration = 0;
        return;
      }
      throw error;
    }
    for (const delivery of claimed) {
      if (!this.running) return;
      await this.send(delivery);
    }
  }

  // 【補足】配信 1 件の送信。手順:
  //   1. replyContext（受信時に付けた owner/repo/issueNumber/senderId）を検証し、現在のポリシーで再確認。
  //      不適格なら rejected のレシートを返して終了。
  //   2. セグメント（分割された返信）ごとに、まず outbound 台帳に記録して永続化（二重送信ガード）。
  //   3. GitHub にコメント投稿し、結果を accepted / rejected / unknown のレシートにする。
  //   4. レシートを台帳に保存 → コントロールプレーンへ報告 → 台帳から削除。
  //   5. accepted 以外なら残りのセグメントは送らない。
  // `delivery.replyContext as Partial<GithubReplyContext> | null` の Partial<T> は全プロパティを省略可能にした型。
  private async send(delivery: ManagedClaimedDelivery): Promise<void> {
    const state = this.state!;
    const context = delivery.replyContext as Partial<GithubReplyContext> | null;
    const owner = context?.owner;
    const repo = context?.repo;
    const issueNumber = context?.issueNumber;
    const chatId =
      typeof owner === 'string' && typeof repo === 'string'
        ? `${owner}/${repo}`.toLowerCase()
        : '';
    if (
      typeof owner !== 'string' ||
      !owner ||
      typeof repo !== 'string' ||
      !repo ||
      !Number.isSafeInteger(issueNumber) ||
      (issueNumber as number) < 1 ||
      // Re-check the current policy before posting, mirroring the DingTalk /
      // email send-time re-check: a sender or repo the operator has since
      // excluded must not receive the reply even though it was admitted.
      // （投稿前に現在のポリシーを再確認する。DingTalk / email の送信時再確認と同じ: 運用者がその後除外した
      // 送信者やリポジトリは、受け入れ済みであっても返信を受け取ってはならない。）
      !this.senderAllowed(context?.senderId ?? '') ||
      !this.repoAllowed(chatId)
    ) {
      // One delivery's unreportable rejection receipt must never abort the
      // claimed batch: the deliveries behind it were already moved to sending
      // server-side and would settle unknown (lost) if the tick escaped here.
      // （1 件の配信の拒否レシートが報告できなくても、取得したバッチを中断してはならない: 後ろに続く配信は
      // サーバー側ですでに「送信中」に移っており、ここで tick を抜けると unknown（損失）として確定してしまう。）
      try {
        await this.controlPlane.receipt(delivery.deliveryId, {
          outcome: 'rejected',
        });
      } catch (error) {
        if (this.isRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          return;
        }
        this.log(
          `Managed GitHub rejection receipt for ${delivery.deliveryId} could not be reported (${String(error)}); the rest of the batch still sends.`,
        );
      }
      return;
    }
    for (const segment of delivery.segments) {
      if (!this.running) return;
      const previousOutbound = state.outbound;
      state.outbound = [
        ...state.outbound,
        { deliveryId: delivery.deliveryId, ordinal: segment.ordinal },
      ].slice(-MANAGED_OUTBOUND_LIMIT);
      try {
        this.persist();
      } catch (error) {
        // The ledger entry is the double-send guard: without it on disk, a
        // crash after the comment post would re-send on restart. Roll back
        // and abandon this delivery before the side effect; the lease
        // reconciler settles it unknown (the DingTalk discipline).
        // （台帳のエントリは二重送信のガードである: これがディスクに無いと、コメント投稿後にクラッシュした場合、
        // 再起動時に再送してしまう。副作用の前にロールバックしてこの配信を放棄する。リース照合器が unknown として
        // 確定させる（DingTalk と同じ規律）。）
        state.outbound = previousOutbound;
        this.log(
          `Managed GitHub could not persist the outbound ledger for ${delivery.deliveryId}: ${persistErrorText(error)}; the send is abandoned and the lease reconciler settles it.`,
        );
        return;
      }
      let outcome: ManagedReceipt;
      try {
        // One ledger segment is one comment: the producer's 48 KiB UTF-8
        // segment cap is below GitHub's 65,536-character body cap, so no
        // provider-side chunking exists here.
        // （台帳のセグメント 1 つがコメント 1 件: 生成側のセグメント上限 48 KiB（UTF-8）は GitHub の本文上限
        // 65,536 文字を下回るので、ここでプロバイダー側の分割は行わない。）
        const posted = await this.client!.postComment(
          owner,
          repo,
          issueNumber as number,
          segment.text,
        );
        outcome = {
          outcome: 'accepted',
          ordinal: segment.ordinal,
          providerMessageId: String(posted.id),
          acceptedAt: (this.deps.now ?? Date.now)(),
        };
      } catch (error) {
        // 【補足】deps（managed-github-deps.ts の postComment）が付けた definitive フラグで分類する。
        // 確実に書き込まれていない恒久的拒否なら rejected、それ以外（書き込まれたか不明）は unknown。
        const definitive = (error as GithubSendFailure).definitive;
        outcome = definitive ? { outcome: 'rejected' } : { outcome: 'unknown' };
      }
      const entry = state.outbound.find(
        (candidate) =>
          candidate.deliveryId === delivery.deliveryId &&
          candidate.ordinal === segment.ordinal,
      );
      if (entry) entry.receipt = outcome;
      try {
        this.persist();
      } catch (error) {
        // The send already happened: report the outcome to the control plane
        // even if the local write failed — the server-side settle is the
        // durable record, and the orphan re-drive replays the in-memory
        // receipt until the local write lands (the DingTalk discipline).
        // （送信はすでに行われた: ローカルの書き込みが失敗しても結果をコントロールプレーンに報告する —
        // サーバー側の確定が永続的な記録であり、ローカルの書き込みが成功するまでは、取り残し分の再送処理が
        // メモリ上のレシートを再生する（DingTalk と同じ規律）。）
        this.log(
          `Managed GitHub could not persist the receipt for ${delivery.deliveryId}: ${persistErrorText(error)}; it is still reported and re-driven locally.`,
        );
      }
      try {
        await this.controlPlane.receipt(delivery.deliveryId, outcome);
      } catch (error) {
        // One delivery's unreportable receipt never aborts the claimed
        // batch: the entry stays outbound with the outcome persisted, so
        // every later tick re-drives exactly this receipt — never the send.
        // （1 件の配信のレシートが報告できなくても、取得したバッチを中断しない: エントリは結果を永続化したまま
        // outbound に残るので、以後の tick はこのレシートだけを再送する — 送信をやり直すことは決してない。）
        this.log(
          `Managed GitHub receipt for ${delivery.deliveryId} could not be reported (${String(error)}); it re-drives on the next tick.`,
        );
        return;
      }
      state.outbound = state.outbound.filter(
        (candidate) =>
          !(
            candidate.deliveryId === delivery.deliveryId &&
            candidate.ordinal === segment.ordinal
          ),
      );
      try {
        this.persist();
      } catch (error) {
        // The receipt is already reported; disk keeps the entry, so the next
        // tick's orphan re-drive replays the receipt and removes it again.
        // （レシートは報告済み。ディスクにはエントリが残るので、次の tick の取り残し再送処理がレシートを
        // 再生し、再び取り除く。）
        this.log(
          `Managed GitHub could not persist the settled segment of ${delivery.deliveryId}: ${persistErrorText(error)}; the orphan re-drive removes it on the next tick.`,
        );
      }
      if (outcome.outcome !== 'accepted') return;
    }
  }

  // 【補足】outbound 台帳に残っている（＝前回の送信処理が最後まで終わらなかった）セグメントの
  // レシートをコントロールプレーンへ報告し直し、台帳から取り除く。connect() 時と毎 tick に呼ばれる。
  // 送信そのものは決してやり直さない（at-most-once の保証）。
  private async reportOrphanedOutbound(): Promise<void> {
    const state = this.state;
    if (!state) return;
    for (const entry of [...state.outbound]) {
      if (!this.running) return;
      // A segment whose send produced a persisted receipt replays that
      // receipt — the control plane may already hold it (its answer was
      // lost) and settles idempotently. Only a segment whose send never
      // produced an outcome settles unknown.
      // （送信によってレシートが永続化されているセグメントはそのレシートを再生する — コントロールプレーンは
      // すでにそれを持っているかもしれない（応答が失われた場合）が、冪等に確定する。送信が結果を生まなかった
      // セグメントだけが unknown として確定する。）
      try {
        await this.controlPlane.receipt(
          entry.deliveryId,
          entry.receipt ?? { outcome: 'unknown' },
        );
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const code = (error as { code?: unknown }).code;
        if (this.isRegistrationRefusal(error)) {
          this.registeredGeneration = 0;
          this.log(
            `Managed GitHub receipt for ${entry.deliveryId} was refused as not registered (${String(status)} ${String(code)}); it re-drives after the next tick re-registers.`,
          );
          return;
        }
        // A deterministic refusal never converges on re-drive, and a held
        // entry runs before every outbox pull: it would stall every later
        // delivery. Drop it visibly; the lease reconciler records the
        // delivery unknown.
        // （決定的な拒否は再送しても収束せず、残ったエントリは毎回の送信箱取得の前に処理されるので、以後の
        // 配信をすべて止めてしまう。目に見える形で捨てる。リース照合器がその配信を unknown として記録する。）
        if (
          !(
            status === 400 ||
            status === 403 ||
            status === 409 ||
            (status === 404 && code === 'delivery_not_found')
          )
        ) {
          throw error;
        }
        this.log(
          `Managed GitHub receipt for ${entry.deliveryId} was refused (${String(status)}); it is dropped.`,
        );
      }
      state.outbound = state.outbound.filter(
        (candidate) => candidate !== entry,
      );
      try {
        this.persist();
      } catch (error) {
        // Disk keeps the entry; the next tick replays the same idempotent
        // receipt and retries the removal. Never abort the remaining orphans.
        // （ディスクにはエントリが残る。次の tick で同じ冪等なレシートを再生し、削除を再試行する。
        // 残りの取り残しエントリの処理は決して中断しない。）
        this.log(
          `Managed GitHub could not persist the orphan removal of ${entry.deliveryId}: ${persistErrorText(error)}; it re-drives on the next tick.`,
        );
      }
    }
  }

  // 【補足】メモリ上の state を状態ファイルへ保存する（失敗時は store.save() が例外を投げる）。
  private persist(): void {
    // Once the lock is compromised the state file belongs to another process;
    // never rewrite it, even from an in-flight tick's post-await persist.
    // （ロックが失われたら、状態ファイルは別プロセスのもの。実行中の tick の await 後の永続化であっても、
    // 決して書き換えない。）
    if (this.ownershipLost) return;
    if (this.state) this.store.save(this.state);
  }

  // 【補足】停止: running を落とし、AbortController で待機中の delay を中断し、クライアントを切断する。
  // ロックの解放は release() が別途行う。
  private stop(): void {
    this.running = false;
    this.abort?.abort();
    try {
      this.client?.disconnect();
    } catch {
      // The client may already be closed; stopping is best-effort.
      // （クライアントはすでに閉じているかもしれない。停止はベストエフォート。）
    }
  }

  // 【補足】ロックを一度だけ解放する（releaseLock を先に undefined にして二重解放を防ぐ）。失敗は無視。
  private async release(): Promise<void> {
    const releaseLock = this.releaseLock;
    this.releaseLock = undefined;
    if (releaseLock) await releaseLock().catch(() => undefined);
  }
}

// The store rethrows a fixed sentence (the state file may hold platform data)
// but preserves the fs error on `cause`. Log the cause so ENOSPC, EACCES and a
// read-only directory are diagnosable instead of hidden behind the sentence.
// Mirrors the DingTalk adapter's persistErrorText.
// （ストアは固定文のエラーを投げ直す（状態ファイルはプラットフォームのデータを含みうるため）が、fs のエラーは
// `cause` に保持している。cause をログに出して、ENOSPC・EACCES・読み取り専用ディレクトリなどを固定文の陰に
// 隠さず診断できるようにする。DingTalk アダプターの persistErrorText と同じ。）
function persistErrorText(error: unknown): string {
  return String((error as Error).cause ?? error);
}

// One baseline per PR, lowercased like the Legacy group id so two spellings
// of one repository share one watch.
// （PR ごとにベースラインを 1 つ。レガシーのグループ ID と同様に小文字化し、1 つのリポジトリの 2 通りの
// 表記が 1 つのウォッチを共有するようにする。例: 'Acme/App', 7 → 'acme/app#7'。）
function prWatchKey(owner: string, repo: string, prNumber: number): string {
  return `${owner}/${repo}#${prNumber}`.toLowerCase();
}

// Fail-fast statuses that condemn the WHOLE watch pass, not just one PR: a
// bad credential or an exhausted rate budget is shared by every watched PR
// (the retired watch's isWatchPassAbortError). A bare permission 403 stays
// per-PR so it cannot starve the other watched PRs.
// （ウォッチのパス「全体」を失敗させる即時失敗ステータス（PR 1 件だけではない）: 不正な認証情報や
// 使い切ったレート予算は監視中のすべての PR に共通する（廃止されたウォッチの isWatchPassAbortError）。
// 単なる権限の 403 は PR 単位の扱いのままにし、他の監視中 PR を止めないようにする。）
function isWatchPassAbort(error: unknown): boolean {
  const status = (error as { status?: unknown }).status;
  return (
    status === 401 ||
    status === 429 ||
    (status === 403 && isRateLimitAnswer(error))
  );
}

// 【補足】通知タイトルを subject の上限（MAX_SUBJECT_CHARS）に切り詰める。JS の文字列は UTF-16 なので、
// 切った末尾がサロゲートペアの前半（\uD800-\uDBFF）だけになった場合は 1 文字削って壊れた文字を残さない。
function fitSubject(title: string | undefined): string | null {
  if (!title) return null;
  let bounded = title.slice(0, MAX_SUBJECT_CHARS);
  if (/[\uD800-\uDBFF]$/.test(bounded)) bounded = bounded.slice(0, -1);
  return bounded;
}
