/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  fetchGitHubPullRequestView,
  type GitHubPullRequestView,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import { scanWorkspaceBindings } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  claimPrWatchOwnershipSync,
  PR_WATCH_CI_FIRED_CAP,
  PR_WATCH_PENDING_CAP,
  prWatchFileKey,
  prWatchFilePath,
  readPrWatchStateSync,
  writePrWatchStateSync,
  type PrTransitionType,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';
import type { BoundPromptLanguage } from '@qwen-code/channel-base';
import { pullRequestKey } from './session-pr-url.js';

// 【補足】このファイルの役割: PR ウォッチの「観測（observation）」側。daemon が定期ティック
// （packages/cli/src/serve/server/session-pr-refresh.ts の runPrWatchObservationTick() 呼び出し）ごとに、
// 各ワークスペースのセッションに紐付いた PR を `gh` 経由で表示（view）し、前回の状態（ウォッチファイル）と
// 比較して遷移（head_change / ci_failure / merge_conflict / state_change）を検出し、ウォッチファイルの
// `pending` に積む。ここでは配信しない — 配信は pr-watch-drain.ts の担当。
// 主な構成:
// - detectPrTransitions(): 前回状態と新しい観測から次の状態と遷移を作る純粋関数。
// - observeWorkspacePrBindings(): 1 ワークスペース分の PR を見て回り、ロック下でファイルを更新。
// - runPrWatchObservationTick(): 所有権（ownership）を取得し、全ワークスペースを期限内に巡回する 1 ティック。
// ウォッチファイルの読み書き・所有権は pr-watch-store.ts が担う。

/**
 * A fresh observation of one PR, as `fetchGitHubPullRequestView` reports it.
 * `mergeable` absent means GitHub returned `UNKNOWN` (still computing); the
 * stored value is then preserved and no conflict transition fires.
 *
 * 日本語
 * `fetchGitHubPullRequestView` が報告する、1 つの PR の最新の観測結果。
 * `mergeable` が無い場合は GitHub が `UNKNOWN`（まだ計算中）を返したことを意味し、
 * そのときは保存済みの値を維持してコンフリクト遷移は発火しない。
 */
export interface PrWatchObservation {
  state: 'open' | 'merged' | 'closed';
  title?: string;
  headSha: string;
  checks: 'passing' | 'failing' | 'pending' | 'none';
  mergeable?: 'mergeable' | 'conflicting';
  /** Untrusted failing rollup names, in rollup order. （失敗しているチェック（rollup）の名前。信頼できない外部由来の値で、rollup の順序のまま） */
  failingChecks?: string[];
}

/**
 * One PR's consecutive failed-view streak. `lastSeenAt` is the last tick that
 * observed a failure and lets the tick prune streaks whose PR left the watch
 * set; retention, not "absent this tick", because the rotation deliberately
 * skips PRs and workspaces.
 *
 * 日本語
 * 1 つの PR について、表示（view）が連続して失敗している回数の記録。`lastSeenAt` は失敗を観測した
 * 最後のティックの時刻で、PR がウォッチ集合から外れたストリークをティックが刈り取るのに使う。
 * 「このティックで見当たらない」ではなく保持期間で判断するのは、ローテーションが意図的に
 * PR やワークスペースを飛ばすため。
 * 【補足】保持期間は下の PR_WATCH_VIEW_FAILURE_RETENTION_MS（24 時間）。
 */
export interface PrWatchViewFailureStreak {
  count: number;
  warned: boolean;
  lastSeenAt?: number;
}

const PR_WATCH_VIEW_FAILURE_RETENTION_MS = 24 * 60 * 60 * 1000;

// 【補足】検出された遷移 1 件。key は冪等キー（idempotency key）の元になり、同じ遷移の二重配信を防ぐ。
export interface DetectedPrTransition {
  type: PrTransitionType;
  key: string;
  summary: string;
  detectedAt: string;
  /** The new head, for `head_change` only (delivery's self-push judgement). （新しい head。`head_change` のみ。配信時に「自分の push か」を判定するのに使う） */
  headSha?: string;
}

export interface PrWatchDetection {
  /** The next watch state to persist (observation + ciFired + pending). （次に永続化するウォッチ状態：観測値＋ciFired＋pending） */
  state: PrWatchState;
  /** Transitions detected by this observation, oldest first. （今回の観測で検出された遷移。古い順） */
  transitions: DetectedPrTransition[];
}

/**
 * The prompt route's `idempotencyKey` cap; must match
 * `PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH` in routes/session-prompt-admission.ts.
 * Delivery admits the key suffixed with `:<group>` (master §3/§4), so the
 * base key reserves room for the longest suffix (`:untyped`); otherwise a
 * base key near the cap would exceed it once suffixed and be rejected.
 *
 * 日本語
 * プロンプトルートの `idempotencyKey` の長さ上限。routes/session-prompt-admission.ts の
 * `PROMPT_IDEMPOTENCY_KEY_MAX_LENGTH` と一致させなければならない。配信時はキーに `:<group>` を
 * 付けて受け付ける（master §3/§4）ので、ベースキーは最長の接尾辞（`:untyped`）の分だけ余裕を残す。
 * そうしないと、上限近くのベースキーが接尾辞付きで上限を超え、拒否されてしまう。
 */
const TRANSITION_KEY_MAX_LENGTH = 200;
const MAX_ROLE_GROUP_SUFFIX_LENGTH = ':untyped'.length;
// 【補足】FAILING_CHECKS_IN_SUMMARY は CI 失敗の要約に載せるチェック名の最大数。
const FAILING_CHECKS_IN_SUMMARY = 5;

/**
 * The transition summaries, per language. Rendered at detection time and
 * persisted, so a pending summary keeps the language of its detection even
 * when the daemon's locale changes before it is delivered. The envelope around
 * it is composed at delivery and follows the new locale.
 *
 * Platform-derived values keep their bytes: the shas interpolate unchanged, and
 * check names keep the `, ` join in both languages, as the prompt-language
 * design pins. Only the prose around them is localized — including
 * `state_change`, whose `PR …` wrapper is authored prose, not the token.
 *
 * 日本語
 * 言語ごとの遷移要約文。検出時にレンダリングして永続化するので、保留中の要約は、配信前に
 * daemon のロケールが変わっても検出時の言語のままになる。それを包む外枠（envelope）は配信時に
 * 組み立てられ、新しいロケールに従う。
 *
 * プラットフォーム由来の値はバイト列をそのまま保つ: SHA はそのまま埋め込み、チェック名は
 * プロンプト言語の設計が定めるとおり両言語で `, ` 区切りにする。ローカライズするのはその周りの
 * 文章だけ — `state_change` も含む。その `PR …` という外側はトークンではなく作文された文章だからである。
 * 【補足】`Readonly<Record<K, V>>` はキー K（ここでは 'en' | 'zh'）から値 V への読み取り専用マップ型。
 * Record にすることで、言語を追加したときに対応する文言が欠けているとコンパイルエラーになる。
 */
const PR_WATCH_SUMMARY_COPY: Readonly<
  Record<
    BoundPromptLanguage,
    {
      headChange(prev: string, next: string): string;
      ciFailing(names: readonly string[]): string;
      mergeConflict(): string;
      stateChange(state: 'merged' | 'closed'): string;
    }
  >
> = {
  en: {
    headChange: (prev, next) => `head changed ${prev} → ${next}`,
    ciFailing: (names) =>
      names.length > 0 ? `CI failing: ${names.join(', ')}` : 'CI failing',
    mergeConflict: () => 'merge conflict detected',
    stateChange: (state) => `PR ${state}`,
  },
  zh: {
    headChange: (prev, next) => `head 变更 ${prev} → ${next}`,
    ciFailing: (names) =>
      names.length > 0 ? `CI 失败：${names.join(', ')}` : 'CI 失败',
    mergeConflict: () => '检测到合并冲突',
    stateChange: (state) => (state === 'merged' ? 'PR 已合并' : 'PR 已关闭'),
  },
};

// 【補足】遷移の冪等キーを作る。形式: `pr-state:<owner/repo>#<番号>:<種別>:<詳細>:<検出時刻>`。
// 接尾辞を足して上限を超える長さなら、SHA-256 ハッシュの先頭 40 桁に置き換えて長さを固定する。
function transitionKey(
  identity: PrWatchIdentity,
  type: PrTransitionType,
  detail: string,
  detectedAt: string,
): string {
  const raw = `pr-state:${identity.repo}#${identity.number}:${type}:${detail}:${detectedAt}`;
  if (raw.length + MAX_ROLE_GROUP_SUFFIX_LENGTH <= TRANSITION_KEY_MAX_LENGTH) {
    return raw;
  }
  return `pr-state:h:${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}

/**
 * Compare a fresh observation with the PR's last watch state and produce the
 * next state plus the transitions it fires (master design §3). Pure: no I/O,
 * no clock — the caller stamps `detectedAt` with the observation's start time
 * and persists the result under the PR's lock.
 *
 * A first observation — no previous file, or a slim-only file with no
 * `headSha` — initialises silently and fires nothing, even if CI is already
 * failing or the PR is already conflicting.
 *
 * 日本語
 * 新しい観測を PR の前回のウォッチ状態と比較し、次の状態と、それによって発火する遷移を生成する
 * （master design §3）。純粋: I/O も時計も使わない — 呼び出し側が `detectedAt` に観測開始時刻を刻み、
 * 結果を PR のロック下で永続化する。
 *
 * 最初の観測 — 前回のファイルが無い、または `headSha` を持たない簡易（slim）だけのファイル — は、
 * CI が既に失敗していても PR が既にコンフリクトしていても、黙って初期化するだけで何も発火しない。
 *
 * 【補足】各遷移の発火条件（ベースライン済みの場合のみ）:
 *   - head_change: 前回 head と今回 head が異なる。
 *   - ci_failure: 今回 checks が failing、その head でまだ発火しておらず（ciFired に無い）、
 *     同じ head で前回も failing だったわけではない（＝エッジ検出）。
 *   - merge_conflict: 今回 conflicting で、前回は conflicting でなかった。
 *   - state_change: 前回 open で、今回 merged/closed。
 * 購読外の種別は pending に積まない。pending は PR_WATCH_PENDING_CAP 件を超えると古いものから捨てる。
 */
export function detectPrTransitions(
  identity: PrWatchIdentity,
  previous: PrWatchState | undefined,
  observation: PrWatchObservation,
  detectedAt: string,
  /**
   * The subscribed transition types. Absent means every type, which is what
   * the direct unit tests and any caller without a subscription want;
   * production always passes a non-empty set, because an empty one means the
   * watch is off and no observation runs at all.
   *
   * The filter lives here rather than at the two call sites (the view path
   * and the listing write) so the two producers cannot drift apart.
   *
   * 日本語
   * 購読している遷移種別。未指定はすべての種別を意味し、直接の単体テストや購読を持たない
   * 呼び出し側が望むのはそれ。本番では常に空でない集合を渡す。空集合はウォッチが無効で、
   * 観測自体が一切実行されないことを意味するため。
   *
   * フィルターを 2 つの呼び出し箇所（view 経路と一覧書き込み）ではなくここに置くことで、
   * 2 つの生成元の挙動がずれないようにしている。
   */
  events?: ReadonlySet<PrTransitionType>,
  /**
   * The language the summaries are rendered in. Absent means English, which
   * keeps every existing caller byte-identical.
   *
   * 日本語
   * 要約をレンダリングする言語。未指定は英語で、既存の呼び出し側の出力をバイト単位で変えない。
   */
  language?: BoundPromptLanguage,
): PrWatchDetection {
  const summaryCopy = PR_WATCH_SUMMARY_COPY[language ?? 'en'];
  const transitions: DetectedPrTransition[] = [];
  const prevHead = previous?.headSha;
  // Once a file has a headSha it is baselined; a slim-only file (state and
  // observedAt only) initialises silently on its first full view.
  // ファイルが一度 headSha を持てばベースライン済み。簡易のみのファイル（state と observedAt だけ）は、
  // 最初の完全な view で黙って初期化される。
  const baselined = previous !== undefined && prevHead !== undefined;

  // UNKNOWN never overwrites the last known mergeability.
  // UNKNOWN が最後に分かっているマージ可否を上書きすることはない。
  const mergeable = observation.mergeable ?? previous?.mergeable;

  let ciFired = previous?.ciFired ? [...previous.ciFired] : [];

  if (baselined) {
    if (prevHead !== observation.headSha) {
      transitions.push({
        type: 'head_change',
        key: transitionKey(
          identity,
          'head_change',
          `${prevHead}→${observation.headSha}`,
          detectedAt,
        ),
        summary: summaryCopy.headChange(prevHead, observation.headSha),
        detectedAt,
        headSha: observation.headSha,
      });
    }

    // Once per head: a head already in ciFired never fires again, and a head
    // that was already failing at the previous observation is not a new edge.
    // A new head resets the comparison (its first failing observation fires).
    // head ごとに 1 回: 既に ciFired にある head は二度と発火せず、前回の観測時点で既に失敗していた
    // head は新しいエッジではない。新しい head では比較がリセットされる（その最初の失敗観測で発火する）。
    // 【補足】ciFired は直近 PR_WATCH_CI_FIRED_CAP 件だけを保持する（slice(-N) は末尾 N 件）。
    const sameHeadAlreadyFailing =
      prevHead === observation.headSha && previous?.checks === 'failing';
    if (
      observation.checks === 'failing' &&
      !ciFired.includes(observation.headSha) &&
      !sameHeadAlreadyFailing
    ) {
      ciFired = [...ciFired, observation.headSha].slice(-PR_WATCH_CI_FIRED_CAP);
      const names = (observation.failingChecks ?? []).slice(
        0,
        FAILING_CHECKS_IN_SUMMARY,
      );
      transitions.push({
        type: 'ci_failure',
        key: transitionKey(
          identity,
          'ci_failure',
          observation.headSha,
          detectedAt,
        ),
        summary: summaryCopy.ciFailing(names),
        detectedAt,
      });
    }

    // Edge-triggered into conflicting; a never-known mergeable counts as
    // non-conflicting once the file has a headSha.
    // conflicting に「入った」ときだけ発火するエッジトリガー。ファイルが headSha を持った後は、
    // 一度も分かっていないマージ可否は非コンフリクトとみなす。
    if (
      observation.mergeable === 'conflicting' &&
      previous?.mergeable !== 'conflicting'
    ) {
      transitions.push({
        type: 'merge_conflict',
        key: transitionKey(
          identity,
          'merge_conflict',
          observation.headSha,
          detectedAt,
        ),
        summary: summaryCopy.mergeConflict(),
        detectedAt,
      });
    }

    if (previous?.state === 'open' && observation.state !== 'open') {
      transitions.push({
        type: 'state_change',
        key: transitionKey(
          identity,
          'state_change',
          `${previous.state}→${observation.state}`,
          detectedAt,
        ),
        summary: summaryCopy.stateChange(observation.state),
        detectedAt,
      });
    }
  }

  // An unsubscribed type is neither queued nor returned. `ciFired` above is
  // deliberately NOT filtered: an unsubscribed ci_failure still records its
  // head, so subscribing later does not fire retroactively for a head that
  // was already failing — the same rule that makes a first observation
  // initialise silently.
  // 購読されていない種別はキューにも積まず、戻り値にも含めない。上の `ciFired` は意図的に
  // フィルターしない: 購読されていない ci_failure でも head は記録するので、後から購読しても、
  // 既に失敗していた head について遡って発火することはない — 最初の観測を黙って初期化させるのと同じ規則。
  const subscribed =
    events === undefined
      ? transitions
      : transitions.filter((transition) => events.has(transition.type));

  const pending = [
    ...(previous?.pending ?? []),
    ...subscribed.map(({ type, key, summary, detectedAt: at, headSha }) => ({
      type,
      key,
      summary,
      detectedAt: at,
      ...(headSha !== undefined ? { headSha } : {}),
    })),
  ].slice(-PR_WATCH_PENDING_CAP);

  // 【補足】次の状態を組み立てる。lastBoundAt と delivered（配信済み記録）は前回から引き継ぎ、
  // 観測値（state/title/headSha/checks/mergeable）は今回のもので置き換える。
  const state: PrWatchState = {
    pr: {
      host: identity.host,
      repo: identity.repo,
      number: identity.number,
    },
    ...(previous?.lastBoundAt !== undefined
      ? { lastBoundAt: previous.lastBoundAt }
      : {}),
    observedAt: detectedAt,
    state: observation.state,
    ...(observation.title !== undefined ? { title: observation.title } : {}),
    headSha: observation.headSha,
    checks: observation.checks,
    ...(mergeable !== undefined ? { mergeable } : {}),
    ...(ciFired.length > 0 ? { ciFired } : {}),
    ...(previous?.delivered !== undefined
      ? { delivered: [...previous.delivered] }
      : {}),
    ...(pending.length > 0 ? { pending } : {}),
  };

  return { state, transitions: subscribed };
}

/** View cap per workspace sweep (master design §1). （ワークスペース 1 回の巡回（sweep）あたりの view 上限） */
// 【補足】GitHub API（gh 経由の呼び出し）の消費を抑えるための上限と思われる【推測】。
export const PR_WATCH_VIEW_CAP = 30;

/** Normalise a host for the allowed-host comparison: lowercase, no `www.`. （許可ホスト比較用にホストを正規化する：小文字化し `www.` を除去） */
export function normalizeWatchHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

/**
 * The watch identity of a binding URL, normalised exactly as `pullRequestKey`
 * normalises it (host lowercased with `www.` stripped and port dropped). The
 * `host/owner/repo` key is split into the store's `host` + `owner/repo`.
 *
 * 日本語
 * 紐付け（binding）URL のウォッチ識別子。`pullRequestKey` とまったく同じ正規化
 * （ホストを小文字化し `www.` を除去、ポートを落とす）を行う。`host/owner/repo` 形式のキーを、
 * ストアの `host` と `owner/repo` に分割する。
 * 【補足】PR URL として解釈できなければ undefined。
 */
export function prWatchIdentityFromUrl(
  url: string,
): PrWatchIdentity | undefined {
  const key = pullRequestKey(url);
  if (!key) return undefined;
  const slash = key.repo.indexOf('/');
  if (slash <= 0) return undefined;
  return {
    host: key.repo.slice(0, slash),
    repo: key.repo.slice(slash + 1),
    number: key.number,
  };
}

// 【補足】observeWorkspacePrBindings() の依存。テスト用の差し替え口（viewPullRequest, now 等）を含む。
export interface PrWatchObservationDeps {
  /** Daemon-private watch directory; also the view's working directory. （daemon 専用のウォッチディレクトリ。view を実行する作業ディレクトリも兼ねる） */
  watchDir: string;
  locks: PathMutexRegistry;
  /** Normalised allowed hosts (see {@link normalizeWatchHost}). （正規化済みの許可ホスト集合） */
  allowedHosts: ReadonlySet<string>;
  /**
   * The subscribed transition types (master §6). Absent records every type,
   * which is what the direct sweep tests want; the daemon always passes the
   * operator's non-empty set, since an empty one means no observation runs.
   *
   * 日本語
   * 購読している遷移種別（master §6）。未指定はすべての種別を記録し、直接の巡回テストが望むのはそれ。
   * daemon は常にオペレーターの空でない集合を渡す。空集合は観測が実行されないことを意味するため。
   */
  events?: ReadonlySet<PrTransitionType>;
  /**
   * The operator's subscription per watch host, when the deprecated channel
   * alias is in effect. Takes precedence over {@link events}; a host it does
   * not cover subscribes nothing, so its PRs cost no view at all.
   *
   * 日本語
   * 非推奨のチャネルエイリアスが有効な場合の、ウォッチホストごとのオペレーターの購読。
   * {@link events} より優先される。これが対象としないホストは何も購読しないので、
   * その PR には view を一切消費しない。
   */
  eventsForHost?: (host: string) => ReadonlySet<PrTransitionType>;
  /**
   * Cross-tick consecutive-failure streaks, keyed by PR. A PR that two
   * consecutive sweeps fail to view gets one warning naming it and the error
   * class; the streak resets on a successful view, so a recovered PR that
   * fails again warns again. In-memory and per timer.
   *
   * 日本語
   * ティックをまたぐ連続失敗ストリーク（PR ごと）。2 回連続の巡回で view に失敗した PR には、
   * その PR 名とエラー種別を含む警告を 1 回出す。view が成功するとストリークはリセットされるので、
   * 回復した PR が再び失敗すればまた警告する。メモリ上のみで、タイマーごとに持つ。
   */
  viewFailures?: Map<string, PrWatchViewFailureStreak>;
  /** The swept workspace's environment (its own GH_TOKEN/GH_CONFIG_DIR). （巡回中のワークスペースの環境変数。そのワークスペース固有の GH_TOKEN/GH_CONFIG_DIR を含む） */
  env?: Readonly<Record<string, string | undefined>>;
  /** Test seam; defaults to {@link fetchGitHubPullRequestView}. （テスト用の差し替え口。既定は fetchGitHubPullRequestView） */
  viewPullRequest?: typeof fetchGitHubPullRequestView;
  /** The language the detected summaries are persisted in. Absent is English. （検出した要約を永続化する言語。未指定は英語） */
  language?: BoundPromptLanguage;
  /**
   * Asserts the swept workspace's generation is still open before each view,
   * so a retired generation never runs `gh` with its stale env (the refresh
   * asserts the same guard). A throw skips the view fail-closed.
   *
   * 日本語
   * 各 view の前に、巡回中ワークスペースの世代（generation）がまだ開いていることを確認する。
   * これにより、退役した世代が古い環境変数で `gh` を実行することがない（リフレッシュも同じガードを確認する）。
   * 例外が投げられたら、フェイルクローズでその view をスキップする。
   * 【補足】世代（generation）はワークスペースランタイムの再構築ごとに更新される版のようなもの【推測】。
   */
  assertGenerationOpen?: () => void;
  now?: () => number;
  log?: (message: string) => void;
}

export interface ObserveWorkspacePrBindingsOptions {
  /** Rotating window start into the view set; the timer advances it. （view 集合を巡回するローテーション窓の開始位置。タイマーが進める） */
  sweepStart?: number;
  /** Absolute ms deadline; no view starts past it (one may run out). （絶対時刻（ms）の期限。これを過ぎたら新しい view は開始しない（実行中の 1 件は超過しうる）） */
  deadline?: number;
  /** PR keys the slim listing returned this sweep (closed-not-listed view). （今回の簡易一覧が返した PR キー。一覧に無い closed PR だけを view するために使う） */
  listedKeys?: ReadonlySet<string>;
  /** PR keys already viewed this tick, for cross-workspace dedup. （このティックで既に view した PR キー。ワークスペース間の重複排除用） */
  viewedThisTick?: Set<string>;
}

export interface ObserveWorkspacePrBindingsResult {
  /** Views actually started (the timer advances the rotation by this). （実際に開始した view 数。タイマーはこの数だけローテーションを進める） */
  consumed: number;
  /** Views accepted and written to a watch file. （受理されてウォッチファイルに書き込まれた view 数） */
  observed: number;
  /** Views that failed or were discarded (host/number mismatch). （失敗した、または破棄された（ホスト/番号の不一致）view 数） */
  failed: number;
}

interface ViewTarget {
  identity: PrWatchIdentity;
  key: string;
  url: string;
  /** The effective subscription for this target's host. （この対象のホストに対する実効購読） */
  events?: ReadonlySet<PrTransitionType>;
}

// 【補足】gh の view 結果（GitHubPullRequestView）を観測値（PrWatchObservation）に変換する。
function observationFromView(view: GitHubPullRequestView): PrWatchObservation {
  return {
    state: view.state,
    title: view.title,
    headSha: view.headSha,
    checks: view.checks,
    ...(view.mergeable !== undefined ? { mergeable: view.mergeable } : {}),
    failingChecks: view.failingChecks,
  };
}

/**
 * Observe one workspace's bound PRs and detect transitions into their watch
 * files (master design §1 + §3). No delivery: detected transitions accumulate
 * in `pending` for the drain increment. The caller holds ownership of the
 * watch directory; a non-owner must not call this. Each watch-file mutation
 * runs under the PR's `PathMutexRegistry` lock (the view-set's state read is a
 * non-authoritative pre-check outside the lock); a read error other than
 * absent/invalid skips the PR for the tick (fail closed).
 *
 * 日本語
 * 1 つのワークスペースの紐付き PR を観測し、遷移を検出してウォッチファイルに記録する
 * （master design §1 + §3）。配信はしない: 検出された遷移はドレインのために `pending` に溜まる。
 * 呼び出し側がウォッチディレクトリの所有権を持っていること。所有者でない者が呼んではならない。
 * ウォッチファイルの変更はそれぞれ PR の `PathMutexRegistry` ロック下で行う（view 集合を作るときの
 * 状態読み取りは、ロック外の権威の無い事前チェック）。「無い/不正」以外の読み取りエラーは、
 * そのティックではその PR をスキップする（フェイルクローズ）。
 *
 * 【補足】手順:
 *   1. 紐付き PR から view 対象集合を作る（許可ホスト外・購読なし・読み取りエラー・merged・
 *      一覧で観測済みの closed を除外。同じ PR キーは 1 回だけ）。
 *   2. sweepStart で回転させ、上限 PR_WATCH_VIEW_CAP と期限 deadline の範囲で順に view する。
 *   3. view 結果のホスト・番号を検証し、ロック下でファイルを再読込 → detectPrTransitions → 書き込み。
 *   4. 開始数・成功数・失敗数を返す。
 */
export async function observeWorkspacePrBindings(
  bindings: readonly SessionPrBindingSummary[],
  deps: PrWatchObservationDeps,
  options: ObserveWorkspacePrBindingsOptions = {},
): Promise<ObserveWorkspacePrBindingsResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const view = deps.viewPullRequest ?? fetchGitHubPullRequestView;
  // 【補足】view 失敗を記録する。連続 2 回目で 1 度だけ警告を出し、毎回の詳細もログに出す。
  const recordViewFailure = (
    target: ViewTarget,
    detail: string,
    errorClass: string,
  ): void => {
    const streak = deps.viewFailures?.get(target.key) ?? {
      count: 0,
      warned: false,
    };
    streak.count += 1;
    if (streak.count >= 2 && !streak.warned) {
      streak.warned = true;
      log(
        `PR watch: ${streak.count} consecutive view failures for ${target.identity.repo}#${target.identity.number} (${errorClass}); the PR gets no transitions until a view succeeds`,
      );
    }
    streak.lastSeenAt = now();
    deps.viewFailures?.set(target.key, streak);
    log(detail);
  };

  // Build the unique view set: open bound PRs plus closed PRs the listing
  // did not return; merged is terminal by the newest observation.
  // 重複の無い view 集合を作る: open の紐付き PR と、一覧が返さなかった closed の PR。
  // merged は最新の観測で終端状態とみなす（もう view しない）。
  const targets = new Map<string, ViewTarget>();
  for (const summary of bindings) {
    for (const entry of summary.prs) {
      const identity = prWatchIdentityFromUrl(entry.url);
      if (!identity) continue;
      const key = prWatchFileKey(identity);
      if (targets.has(key)) continue;
      if (!deps.allowedHosts.has(normalizeWatchHost(identity.host))) {
        log(
          `PR watch: skipping binding on non-allowed host ${identity.host} for ${identity.repo}#${identity.number}`,
        );
        continue;
      }
      const events =
        deps.eventsForHost?.(normalizeWatchHost(identity.host)) ?? deps.events;
      if (events !== undefined && events.size === 0) {
        // Under the alias, a host no channel covers subscribes nothing. Skip
        // the view instead of spending one for a transition nobody receives.
        // エイリアス下では、どのチャネルも対象としないホストは何も購読しない。
        // 誰も受け取らない遷移のために view を消費せず、スキップする。
        continue;
      }
      const existing = readPrWatchStateSync(deps.watchDir, identity);
      if (existing.kind === 'error') {
        // Fail closed before spending a view: master §2 skips a PR whose
        // watch file cannot be read for the whole tick — no view, no write —
        // so a corrupt path cannot burn a view slot on every sweep.
        // view を消費する前にフェイルクローズ: master §2 では、ウォッチファイルが読めない PR は
        // そのティック全体でスキップする — view も書き込みもしない — ので、壊れたパスが
        // 巡回のたびに view 枠を消費することはない。
        log(
          `PR watch: read error for ${existing.filePath}; skipping this tick: ${String(existing.error)}`,
        );
        continue;
      }
      const effectiveState =
        existing.kind === 'state' ? existing.state.state : entry.state;
      if (effectiveState === 'merged') continue;
      if (effectiveState === 'closed' && options.listedKeys?.has(key)) {
        // The slim listing observes a closed PR it returns; only a closed PR
        // outside the listing stays in the view rotation to catch a reopen.
        // 簡易一覧は自分が返した closed PR を観測する。一覧外の closed PR だけが、
        // 再オープンを捉えるために view ローテーションに残る。
        continue;
      }
      targets.set(key, { identity, key, url: entry.url, events });
    }
  }

  // 【補足】ローテーション: 毎ティック開始位置をずらし、上限で打ち切られても全 PR が順番に観測されるようにする。
  const all = [...targets.values()];
  const start = all.length === 0 ? 0 : (options.sweepStart ?? 0) % all.length;
  const rotated = [...all.slice(start), ...all.slice(0, start)];

  let consumed = 0;
  let observed = 0;
  let failed = 0;
  for (const target of rotated) {
    // The cap bounds views actually started, not the rotated window: a PR
    // already viewed by another workspace this tick is skipped without
    // consuming the cap (master §1), so unique PRs past it are still observed.
    // 上限が制限するのは実際に開始した view の数で、回転窓ではない: このティックで別ワークスペースが
    // 既に view した PR は上限を消費せずにスキップするので（master §1）、その先の固有の PR も観測される。
    if (consumed >= PR_WATCH_VIEW_CAP) break;
    if (options.deadline !== undefined && now() > options.deadline) break;
    if (options.viewedThisTick?.has(target.key)) continue;
    const startedAt = now();
    const detectedAt = new Date(startedAt).toISOString();
    let result: Awaited<ReturnType<typeof fetchGitHubPullRequestView>>;
    try {
      // A retired generation must not run gh with its stale env, and a view
      // that never started must not advance the rotation (master §1): count
      // it only once the guard passes and the view is about to start.
      // 退役した世代は古い環境変数で gh を実行してはならず、開始しなかった view はローテーションを
      // 進めてはならない（master §1）: ガードを通過し view を開始する直前にだけ数える。
      deps.assertGenerationOpen?.();
      consumed += 1;
      result = await view(target.url, deps.watchDir, deps.env);
    } catch (error) {
      failed += 1;
      recordViewFailure(
        target,
        `PR watch: view failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
        error instanceof Error ? error.name : typeof error,
      );
      continue;
    }
    if (result.kind !== 'ok') {
      failed += 1;
      recordViewFailure(
        target,
        `PR watch: view unavailable for ${target.identity.repo}#${target.identity.number}: ${result.kind}`,
        result.kind,
      );
      continue;
    }
    // Identity check by host and number only: a renamed/transferred repository
    // (same host and number, different owner/repo) is accepted and logged.
    // 識別子のチェックはホストと番号だけで行う: 名前変更・移管されたリポジトリ
    // （同じホストと番号で、owner/repo が異なる）は受け入れてログに残す。
    const viewIdentity = prWatchIdentityFromUrl(result.view.url);
    if (
      !viewIdentity ||
      normalizeWatchHost(viewIdentity.host) !==
        normalizeWatchHost(target.identity.host) ||
      viewIdentity.number !== target.identity.number
    ) {
      failed += 1;
      log(
        `PR watch: discarding view of ${result.view.url} for binding ${target.identity.repo}#${target.identity.number} (host or number mismatch)`,
      );
      continue;
    }
    if (viewIdentity.repo !== target.identity.repo) {
      log(
        `PR watch: ${target.identity.repo}#${target.identity.number} resolved to renamed repository ${viewIdentity.repo}; keeping the binding's own watch file`,
      );
    }
    // A successful view ends the streak here, not after the state write: the
    // warning is about the view, and a read-only or slow-view tick that cannot
    // persist must not leave a warned streak permanently dark.
    // view が成功したら、状態の書き込み後ではなくここでストリークを終える: 警告は view についての
    // ものであり、永続化できない読み取り専用や遅い view のティックが、警告済みのストリークを
    // 永久に沈黙させたままにしてはならない。
    deps.viewFailures?.delete(target.key);
    const filePath = prWatchFilePath(deps.watchDir, target.identity);
    try {
      await deps.locks.runExclusive(filePath, async () => {
        const read = readPrWatchStateSync(deps.watchDir, target.identity);
        if (read.kind === 'error') {
          // Fail closed: leave the file and its pending entries intact.
          // フェイルクローズ: ファイルとその保留エントリには手を付けない。
          failed += 1;
          log(
            `PR watch: read error for ${filePath}; skipping this tick: ${String(read.error)}`,
          );
          return;
        }
        if (read.kind === 'invalid') {
          // Master §2: an invalid file initialises silently, but log it so a
          // lost baseline is distinguishable from a PR with no transitions.
          // master §2: 不正なファイルは黙って初期化するが、ベースラインの喪失を
          // 遷移の無い PR と区別できるようにログには残す。
          log(
            `PR watch: invalid watch file ${read.filePath}; re-initialising it`,
          );
        }
        const previous = read.kind === 'state' ? read.state : undefined;
        // A slow view can never roll the baseline back.
        // 遅い view がベースラインを巻き戻すことは決してない。
        // 【補足】この view の開始時刻が、保存済みの observedAt より前なら（より新しい観測が既に書かれているので）何もしない。
        if (
          previous?.observedAt !== undefined &&
          startedAt < Date.parse(previous.observedAt)
        ) {
          return;
        }
        const detection = detectPrTransitions(
          target.identity,
          previous,
          observationFromView(result.view),
          detectedAt,
          target.events,
          deps.language,
        );
        if (
          (previous?.pending?.length ?? 0) + detection.transitions.length >
          PR_WATCH_PENDING_CAP
        ) {
          log(
            `PR watch: pending overflow for ${target.identity.repo}#${target.identity.number}; dropping the oldest entries (cap ${PR_WATCH_PENDING_CAP})`,
          );
        }
        writePrWatchStateSync(deps.watchDir, target.identity, detection.state);
        options.viewedThisTick?.add(target.key);
        observed += 1;
      });
    } catch (error) {
      failed += 1;
      log(
        `PR watch: write failed for ${target.identity.repo}#${target.identity.number}: ${String(error)}`,
      );
    }
  }
  return { consumed, observed, failed };
}

// 【補足】runPrWatchObservationTick() の依存。pr-watch-deps.ts の createPrWatchDeps() が `watch` として組み立てる。
export interface PrWatchObservationTickDeps {
  watchDir: string;
  locks: PathMutexRegistry;
  allowedHosts: ReadonlySet<string>;
  /** Per-host subscription; see {@link PrWatchObservationDeps.eventsForHost}. （ホストごとの購読） */
  eventsForHost?: (host: string) => ReadonlySet<PrTransitionType>;
  viewPullRequest?: typeof fetchGitHubPullRequestView;
  /** The language the detected summaries are persisted in. Absent is English. （検出した要約を永続化する言語。未指定は英語） */
  language?: BoundPromptLanguage;
  now?: () => number;
  log?: (message: string) => void;
}

export interface PrWatchObservationTickOptions {
  /** Refresh interval; the tick deadline is half of it. （リフレッシュ間隔。ティックの期限はその半分） */
  intervalMs: number;
  /** Per-workspace rotating GitHub view offset, kept across ticks. （ワークスペースごとの GitHub view ローテーションのオフセット。ティックをまたいで保持する） */
  sweepOffsets: Map<string, number>;
  /**
   * Absolute tick-level deadline (master §1: tick start + half the interval).
   * The timer computes it when the tick starts, before the state refresh, so
   * a slow refresh cannot push the observation deadline past the interval.
   * Defaults to now() + intervalMs/2 when omitted.
   *
   * 日本語
   * ティック全体の絶対期限（master §1: ティック開始時刻 + 間隔の半分）。タイマーはティック開始時、
   * 状態リフレッシュの前にこれを計算するので、遅いリフレッシュが観測の期限を間隔の外まで
   * 押し出すことはない。省略時は now() + intervalMs/2。
   */
  deadline?: number;
  /**
   * PR keys the slim listing returned, per workspace cwd, carried from the
   * previous tick's refresh. The timer runs the observation before the
   * refresh, so the listing that produces these keys always runs after the
   * observation that consumes them; carrying them one tick is what lets a
   * closed PR the listing covered leave the view rotation.
   *
   * 日本語
   * 簡易一覧が返した PR キー（ワークスペースの cwd ごと）。前のティックのリフレッシュから持ち越す。
   * タイマーはリフレッシュの前に観測を実行するので、これらのキーを生成する一覧は、それを消費する観測の
   * 「後」に必ず実行される。1 ティック分持ち越すことで、一覧が対象にした closed PR を
   * view ローテーションから外せる。
   */
  listedKeysByWorkspace?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Cross-tick failed-view streaks; see {@link PrWatchObservationDeps.viewFailures}. （ティックをまたぐ view 失敗ストリーク） */
  viewFailures?: Map<string, PrWatchViewFailureStreak>;
}

/**
 * One daemon PR-watch observation tick (master design §1): claim the watch
 * ownership, then observe each workspace's bound PRs under one tick-level
 * deadline, advancing the per-workspace rotating window and deduplicating a
 * PR viewed by an earlier workspace in the same tick. A daemon that does not
 * hold the owner record observes nothing. The caller passes the workspaces in
 * the tick's rotated order (trusted plus the untrusted primary). No delivery:
 * detected transitions accumulate in the watch files' `pending`.
 *
 * 日本語
 * daemon の PR ウォッチ観測ティック 1 回分（master design §1）: ウォッチの所有権を取得し、
 * ティック全体の期限内で各ワークスペースの紐付き PR を観測する。その際、ワークスペースごとの
 * ローテーション窓を進め、同じティックで先のワークスペースが view した PR は重複排除する。
 * 所有者レコードを持たない daemon は何も観測しない。呼び出し側はティックの回転順でワークスペースを
 * 渡す（信頼済みのもの＋信頼されていない primary）。配信はしない: 検出された遷移はウォッチファイルの
 * `pending` に溜まる。
 * 【補足】複数の daemon が同じウォッチディレクトリを共有しうるため、claimPrWatchOwnershipSync() で
 * 1 つの daemon だけが観測・配信を担当するようにしている。戻り値 claimed は所有権を得たかどうか。
 */
export async function runPrWatchObservationTick(
  workspaces: readonly WorkspaceRuntime[],
  deps: PrWatchObservationTickDeps,
  options: PrWatchObservationTickOptions,
): Promise<{ claimed: boolean; observed: number }> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const claim = claimPrWatchOwnershipSync(deps.watchDir, log);
  if (claim.kind === 'blocked') {
    // A non-owner views, writes, drains and deletes nothing.
    // 所有者でない daemon は view も書き込みもドレインも削除も一切しない。
    return { claimed: false, observed: 0 };
  }
  const deadline = options.deadline ?? now() + options.intervalMs / 2;
  const viewedThisTick = new Set<string>();
  let observed = 0;
  for (const runtime of workspaces) {
    const bindings: SessionPrBindingSummary[] = [];
    try {
      // The scan's `partial` flag is deliberately discarded here: the
      // observation makes no negative decision (no deletion, no role-group
      // skip), so it has no reader for it. The drain, which does make those
      // decisions, already ORs each workspace scan's own flag into the one it
      // seeds from the caller-side coverage flag and consumes it at both
      // guards. Any future negative decision here must thread this flag first,
      // or an unreadable workspace could delete a watch file.
      // スキャンの `partial` フラグはここでは意図的に捨てる: 観測は否定的な判断（削除、ロールグループの
      // スキップ）をしないので、それを読む者がいない。そうした判断をするドレインは、各ワークスペースの
      // スキャン自身のフラグを、呼び出し側のカバレッジフラグから初期化したフラグに OR し、両方のガードで
      // 使っている。今後ここで否定的な判断をする場合は、まずこのフラグを引き回すこと。
      // さもないと、読めないワークスペースがウォッチファイルを削除させてしまう。
      await scanWorkspaceBindings(runtime, bindings);
    } catch (error) {
      log(
        `PR watch: bindings scan failed for ${runtime.workspaceCwd}: ${String(error)}`,
      );
      continue;
    }
    const sweepStart = options.sweepOffsets.get(runtime.workspaceCwd) ?? 0;
    const result = await observeWorkspacePrBindings(
      bindings,
      {
        watchDir: deps.watchDir,
        locks: deps.locks,
        allowedHosts: deps.allowedHosts,
        eventsForHost: deps.eventsForHost,
        viewFailures: options.viewFailures,
        // Master §1: a workspace's own GH_TOKEN/GH_CONFIG_DIR applies to its
        // PRs, but the untrusted primary's views run with the daemon's own
        // environment (undefined → ghEnv falls back to process.env), so a
        // credential planted in its checkout never authenticates a request.
        // master §1: ワークスペース自身の GH_TOKEN/GH_CONFIG_DIR はその PR に適用されるが、
        // 信頼されていない primary の view は daemon 自身の環境変数で実行する
        // （undefined → ghEnv が process.env にフォールバック）。これにより、そのチェックアウトに
        // 仕込まれた資格情報がリクエストの認証に使われることはない。
        env:
          runtime.primary && !runtime.trusted
            ? undefined
            : runtime.env.effectiveEnv,
        viewPullRequest: deps.viewPullRequest,
        ...(deps.language ? { language: deps.language } : {}),
        assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
        now,
        log,
      },
      {
        sweepStart,
        deadline,
        viewedThisTick,
        listedKeys: options.listedKeysByWorkspace?.get(runtime.workspaceCwd),
      },
    );
    options.sweepOffsets.set(
      runtime.workspaceCwd,
      sweepStart + result.consumed,
    );
    observed += result.observed;
  }
  // The daemon runs indefinitely, so a streak for a PR that left the watch
  // set (merged, unbound, workspace removed) must age out; otherwise a re-bound
  // key resumes at `warned` and never logs a new streak.
  // daemon は無期限に動き続けるので、ウォッチ集合から外れた PR（マージ済み、紐付け解除、
  // ワークスペース削除）のストリークは期限切れで消さなければならない。さもないと、再び紐付けられた
  // キーが `warned` の状態から再開し、新しいストリークを一切ログに出さなくなる。
  if (options.viewFailures !== undefined) {
    const cutoff = now() - PR_WATCH_VIEW_FAILURE_RETENTION_MS;
    for (const [key, streak] of options.viewFailures) {
      if (streak.lastSeenAt !== undefined && streak.lastSeenAt < cutoff) {
        options.viewFailures.delete(key);
      }
    }
  }
  return { claimed: true, observed };
}
