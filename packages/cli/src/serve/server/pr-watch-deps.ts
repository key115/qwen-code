/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BoundPromptLanguage } from '@qwen-code/channel-base';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { resolveGithubWebOrigin } from '@qwen-code/channel-github/web-origin';
import { defaultPrWatchDir } from './pr-watch-store.js';
import { readGhConfiguredHosts } from './pr-watch-gh-hosts.js';
import {
  normalizeWatchHost,
  prWatchIdentityFromUrl,
  type PrWatchObservationTickDeps,
} from './pr-watch-observation.js';
import type {
  PrWatchDrainDeps,
  PrWatchRecipient,
  PrWatchWakeOutcome,
} from './pr-watch-drain.js';
import type {
  HostedGithubChannel,
  PrWatchSubscription,
} from './pr-watch-config.js';
import {
  scanWorkspaceBindings,
  type SessionPrBindingSummary,
} from '../routes/session-pr-bindings.js';
import {
  admitSessionPrompt,
  type SessionPromptAdmissionDeps,
} from '../routes/session-prompt-admission.js';
import { cloneWorktreesOf } from '../routes/autofix-pr-watches.js';
import {
  autofixPrPaths,
  readState,
  sameRepository,
  vouchedScanRoots,
} from '../../commands/autofix-pr/state.js';
import {
  SessionArchivedError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import {
  WorktreeMarkerMissingError,
  WorktreeResetInterruptedError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import type { SessionRestoreResult } from './session-restore.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】このファイルの役割: PR ウォッチ機能の 2 つの「継ぎ目（seam）」—
// 観測（observation: pr-watch-observation.ts。GitHub の PR 状態を見て遷移を検出・保存する）と
// ドレイン（drain: pr-watch-drain.ts。保存された遷移を、PR に紐付いたセッションへプロンプトとして配信する）—
// が必要とする依存（deps）を、daemon の実体（ワークスペースレジストリ、セッション復元、プロンプト受付、
// autofix-pr の状態ファイル等）から組み立てる。依存性注入（DI）のための組み立て役で、
// 観測・ドレイン側はこのインターフェース越しにしか daemon に触れないためテストしやすい。
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（動的 import 後に createPrWatchDeps() を呼ぶ）。

/**
 * The restore the serve root supplies, with the app-level options the core
 * needs (admission, replay modes, telemetry). Injected rather than rebuilt
 * here so this module never has to know how the route parses a request.
 *
 * 日本語
 * serve のルート（run-qwen-serve.ts）が提供するセッション復元関数。コア処理が必要とする
 * アプリ全体のオプション（受付制御、リプレイモード、テレメトリ）を含む。ここで作り直さず注入することで、
 * このモジュールはルートがリクエストをどう解析するかを知らずに済む。
 * 【補足】休眠中のセッションを「起こす（wake）」ときに使われる。
 */
type PrWatchRestore = (input: {
  runtime: WorkspaceRuntime;
  workspaceCwd: string;
  sessionId: string;
  archiveCoordinator: SessionArchiveCoordinator;
}) => Promise<SessionRestoreResult>;

// 【補足】createPrWatchDeps() への入力。daemon 側が持つ各種オブジェクトや設定を束ねたもの。
export interface PrWatchDepsSources {
  workspaceRegistry: WorkspaceRegistry;
  /**
   * The effective subscription (master §6): the operator's explicit setting,
   * or the deprecated per-host channel alias when none was set. `anyEvents`
   * is the single enablement gate: this constructor returns undefined when it
   * is false, and deps presence is what both the tick and the on-demand drain
   * read, so the two entries cannot disagree.
   *
   * 日本語
   * 実効購読（master §6）: オペレーターの明示設定、または何も設定されていなければ非推奨の
   * ホスト単位チャネルエイリアス。`anyEvents` が唯一の有効化ゲート: これが false のとき
   * このコンストラクターは undefined を返し、ティック（定期観測）とオンデマンドのドレインの
   * 両方が deps の有無を見るので、2 つの入口の判断が食い違うことはない。
   */
  subscription: PrWatchSubscription;
  /** Applies to both the setting and the alias. （明示設定とエイリアスの両方に適用される） */
  wakeDormant: boolean;
  /**
   * The prompt language for both seams, resolved once at boot. One value for
   * both so the observation and the drain cannot disagree about the locale
   * within one boot. Absent means English.
   *
   * 日本語
   * 両方の継ぎ目で使うプロンプト言語。起動時に一度だけ解決する。値を 1 つにすることで、
   * 1 回の起動中に観測とドレインがロケールについて食い違わない。未指定なら英語。
   */
  language?: BoundPromptLanguage;
  /** Late-bound: the serve app is built after the refresh timer starts. （遅延束縛: serve アプリはリフレッシュタイマー開始後に構築されるため、関数で後から取得する） */
  archiveCoordinator: () => SessionArchiveCoordinator | undefined;
  /**
   * Late-bound for the same reason. Only an internal (live-conversation)
   * runtime needs it, and an admission there without it is refused rather
   * than run ungated — the route does the same.
   *
   * 日本語
   * 同じ理由で遅延束縛。これを必要とするのは内部（ライブ会話用）ランタイムだけで、そこでこれが無い場合の
   * 受付はゲート無しで実行せず拒否する — ルート側も同じ動作をする。
   */
  conversationRuntimeActivity?: () =>
    | ConversationRuntimeActivityGate
    | undefined;
  restore: PrWatchRestore;
  /**
   * The GitHub channels this daemon hosts, already filtered to trusted
   * workspaces by the caller. Their hosts join the allowed set — an untrusted
   * workspace's settings must never widen it — and the alias reads their
   * events and actions from the same list.
   *
   * 日本語
   * この daemon がホストする GitHub チャネル群。呼び出し側で信頼済みワークスペースのものに
   * 絞り込み済み。そのホストは許可集合に加わる — 信頼されていないワークスペースの設定で許可集合を
   * 広げてはならない — また、エイリアスは同じリストからイベントとアクションを読む。
   */
  hostedGithubChannels: () => readonly HostedGithubChannel[];
  daemonLog?: DaemonLogger;
  log?: (message: string) => void;
  /**
   * The operator's server-wide prompt deadline. A relayed prompt is raced
   * against it exactly like a route-admitted one; omitting it would let the
   * watch bypass the cap every other admission honours.
   *
   * 日本語
   * オペレーターがサーバー全体に設定したプロンプト期限。中継されたプロンプトも、ルート経由で
   * 受け付けたものとまったく同じくこの期限と競争（race）させる。省略すると、他のすべての受付が
   * 守る上限をウォッチだけが回避できてしまう。
   */
  promptDeadlineMs?: number;
  /**
   * Reuse an existing registry when rebuilding after the hosted channels
   * change. A fresh one would give the observation and the drain different
   * in-process locks for the same files if a rebuild lands between their two
   * reads (master §2).
   *
   * 日本語
   * ホストされているチャネルが変わって作り直すとき、既存のレジストリを再利用する。新しく作ると、
   * 観測とドレインの 2 回の読み取りの間に作り直しが入った場合、同じファイルに対して
   * プロセス内ロックが別々になってしまう（master §2）。
   * 【補足】PathMutexRegistry はファイルパスごとの非同期ミューテックス（排他ロック）を管理する。
   */
  locks?: PathMutexRegistry;
}

// 【補足】createPrWatchDeps() の戻り値。watch は観測ティック用、drain は配信用の依存。
export interface PrWatchDeps {
  watch: PrWatchObservationTickDeps;
  drain: PrWatchDrainDeps;
}

/**
 * A recipient is permanently gone when the session cannot come back: it is
 * absent, archived, or its worktree ownership was superseded, lost or left
 * mid-reset. `session_writer_conflict` is deliberately NOT here — another
 * process holds the writer now and may release it, so the drain retries.
 *
 * 日本語
 * セッションが戻ってこられない場合、受信者（recipient）は恒久的に消えたとみなす: 存在しない、
 * アーカイブ済み、または worktree の所有権が別セッションに取って代わられた・失われた・
 * リセット途中で放置された場合。`session_writer_conflict` は意図的にここに含めない —
 * 別プロセスが今ライターを保持しているだけで解放される可能性があるので、ドレインは再試行する。
 * 【補足】true なら wakeSession() は { kind: 'gone' } を返し、ドレインはその受信者を諦める。
 */
function isGone(error: unknown): boolean {
  return (
    error instanceof SessionNotFoundError ||
    error instanceof SessionArchivedError ||
    error instanceof WorktreeSessionSupersededError ||
    error instanceof WorktreeMarkerMissingError ||
    error instanceof WorktreeResetInterruptedError
  );
}

/**
 * The watch identity of a hosted channel's base URL: bare hostname, no port,
 * no `www.`. The channel's REST root and the PR's web host differ (an API
 * root for one host, a data-residency tenant for another), so this is the one
 * mapping both the allowed set and the alias key on.
 *
 * 日本語
 * ホストされているチャネルのベース URL から求めるウォッチ識別子: ポート無し・`www.` 無しの
 * ホスト名。チャネルの REST ルートと PR の Web ホストは異なる（あるホストでは API ルート、
 * 別のホストではデータ所在地（data-residency）テナント）ため、許可集合とエイリアスの両方が
 * キーにするのはこの対応付けだけ。
 * 【補足】解析できなければ undefined。run-qwen-serve.ts がチャネル一覧の host を求めるのに使う。
 */
export function resolveGithubChannelWatchHost(
  baseUrl: unknown,
): string | undefined {
  try {
    // resolveGithubWebOrigin returns a web ORIGIN ("https://host"), not a bare
    // host, and normalizeWatchHost does not strip the scheme. The watch
    // identity carries a bare hostname with no port, so take hostname.
    // resolveGithubWebOrigin は素のホストではなく Web のオリジン（"https://host"）を返し、
    // normalizeWatchHost はスキームを取り除かない。ウォッチ識別子はポート無しの素のホスト名なので、
    // hostname を取り出す。
    return normalizeWatchHost(
      new URL(resolveGithubWebOrigin(baseUrl)).hostname,
    );
  } catch {
    return undefined;
  }
}

/**
 * Builds both seams over one watch directory and one lock registry, so the
 * owner's in-process locks are authoritative for every file (master §2).
 *
 * The allowed set degrades to `github.com` plus the hosted channels when the
 * `gh` configuration cannot be read — never to an empty set, which would
 * silently disable every view.
 *
 * 日本語
 * 1 つのウォッチディレクトリと 1 つのロックレジストリの上に両方の継ぎ目を構築する。これにより、
 * 所有者のプロセス内ロックがすべてのファイルに対して権威を持つ（master §2）。
 *
 * `gh` の設定が読めない場合、許可集合は `github.com` とホストされたチャネルに縮退する —
 * 空集合には決してしない。空だとすべての表示が黙って無効化されてしまう。
 *
 * 【補足】購読イベントが無ければ（anyEvents=false）undefined を返し、PR ウォッチ全体が無効になる。
 * 許可ホスト集合 = github.com ∪ gh の hosts.yml のホスト ∪ ホスト中チャネルのホスト。
 */
export function createPrWatchDeps(
  sources: PrWatchDepsSources,
): PrWatchDeps | undefined {
  if (!sources.subscription.anyEvents) return undefined;
  const log = sources.log ?? (() => {});
  const watchDir = defaultPrWatchDir();
  const locks = sources.locks ?? new PathMutexRegistry();
  const allowedHosts = new Set<string>(['github.com']);
  for (const host of readGhConfiguredHosts(process.env, log)) {
    allowedHosts.add(host);
  }
  for (const channel of sources.hostedGithubChannels()) {
    allowedHosts.add(channel.host);
  }

  // Trust can be revoked while the drain still retains the workspace's rows —
  // revocation makes the tick partial, and a partial tick keeps them — so the
  // recipient is re-gated here, not only where the tick picks its workspaces.
  // Primary stays exempt: it still serves bound sessions (bindings route).
  // ドレインがまだワークスペースの行を保持している間に信頼（trust）が取り消されることがある —
  // 取り消しはティックを部分的（partial）にし、部分的なティックは行を保持する — そのため、
  // ティックがワークスペースを選ぶ場所だけでなく、ここでも受信者を再度ゲートする。
  // primary（daemon 起動時のワークスペース）は例外のまま: 紐付いたセッションを引き続き提供する（bindings ルート）。
  const resolveRuntime = (workspaceCwd: string): WorkspaceRuntime | undefined =>
    sources.workspaceRegistry
      .listAll()
      .find(
        (runtime) =>
          runtime.workspaceCwd === workspaceCwd &&
          (runtime.trusted || runtime.primary),
      );

  // 【補足】セッションが現在ライブ（ブリッジ上で開いている）ならその概要を返す。worktree パスの取得にも使う。
  const liveSummary = (
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): { worktree?: { path: string } } | undefined => {
    try {
      return runtime.bridge
        .listWorkspaceSessions(runtime.workspaceCwd)
        .find((summary) => summary.sessionId === sessionId);
    } catch {
      return undefined;
    }
  };

  // 【補足】プロンプト受付（admitSessionPrompt）用の依存を組み立てる。アーカイブ調整役（archiveCoordinator）が
  // まだ無い（serve アプリ未構築）場合は undefined。条件付きスプレッド `...(cond ? {k: v} : {})` は
  // 値があるときだけプロパティを含める TypeScript/JS の慣用句。
  const admissionDeps = (): SessionPromptAdmissionDeps | undefined => {
    const archiveCoordinator = sources.archiveCoordinator();
    if (!archiveCoordinator) return undefined;
    return {
      archiveCoordinator,
      ...(sources.daemonLog ? { daemonLog: sources.daemonLog } : {}),
      ...(sources.promptDeadlineMs !== undefined
        ? { promptDeadlineMs: sources.promptDeadlineMs }
        : {}),
    };
  };

  // 【補足】内部ランタイム（ライブ会話用）なら会話ランタイムのアクティビティゲート内で処理を実行し、
  // 通常のワークスペースランタイムならそのまま実行する。`<T>` はジェネリクス（Java の <T> と同様）。
  const runRuntimeActivity = <T>(
    runtime: WorkspaceRuntime,
    operation: () => Promise<T>,
  ): Promise<T> => {
    if (!isInternalWorkspaceRuntime(runtime)) return operation();
    const gate = sources.conversationRuntimeActivity?.();
    if (!gate) {
      throw new Error('PR watch: no conversations runtime activity gate');
    }
    return gate.run(operation);
  };

  const watch: PrWatchObservationTickDeps = {
    watchDir,
    locks,
    allowedHosts,
    eventsForHost: sources.subscription.eventsForHost,
    ...(sources.language ? { language: sources.language } : {}),
    log,
  };

  const drain: PrWatchDrainDeps = {
    watchDir,
    locks,
    // The explicit setting keeps the legacy single winner when it carries no
    // template; the alias returns a per-type map, possibly empty, to stay
    // role-aware. Both were declared-and-read seams with no setter until the
    // operator setting existed.
    // 明示設定は、テンプレートを持たないときは従来の単一勝者方式を維持する。エイリアスは
    // ロール対応のままでいるために種別ごとのマップ（空の場合もある）を返す。どちらも、
    // オペレーター設定ができるまでは、宣言されて読まれるだけで設定する側の無い継ぎ目だった。
    actionsForEvent: sources.subscription.actionsForEvent,
    wakeDormant: sources.wakeDormant,
    ...(sources.language ? { language: sources.language } : {}),
    scanBindings: async (runtime) => {
      const bindings: SessionPrBindingSummary[] = [];
      const partial = await scanWorkspaceBindings(runtime, bindings);
      return { bindings, partial };
    },
    resolveRuntime,
    isSessionLive: (runtime, sessionId) =>
      liveSummary(runtime, sessionId) !== undefined,
    // 【補足】休眠セッションを起こす: ランタイムとアーカイブ調整役を得て restore() で復元する。
    // 戻り値 PrWatchWakeOutcome は 'restored'（release で後始末）/'gone'（恒久的に不在）/'unavailable'（一時的に不可）。
    wakeSession: async (
      sessionId,
      workspaceCwd,
    ): Promise<PrWatchWakeOutcome> => {
      const runtime = resolveRuntime(workspaceCwd);
      const archiveCoordinator = sources.archiveCoordinator();
      if (!runtime || !archiveCoordinator) return { kind: 'unavailable' };
      let result: SessionRestoreResult;
      try {
        result = await sources.restore({
          runtime,
          workspaceCwd,
          sessionId,
          archiveCoordinator,
        });
      } catch (error) {
        if (isGone(error)) return { kind: 'gone' };
        log(`PR watch: wake unavailable for ${sessionId}: ${String(error)}`);
        return { kind: 'unavailable' };
      }
      if (result.kind !== 'restored') return { kind: 'unavailable' };
      const restored = result.session;
      return {
        kind: 'restored',
        release: async () => {
          // The core leaves the client it minted attached on success — its own
          // cleanup only runs on failure. The route has a real client to
          // detach it later; an in-process wake has none, so without this the
          // session keeps a phantom attachment and never idle-closes.
          // Detach only: killing would drop the turn the drain just admitted.
          // コアは成功時、自分が作ったクライアントを接続したままにする — コア自身の後始末は失敗時にしか
          // 走らない。ルート経由なら後で切り離す実クライアントがいるが、プロセス内の起動にはいないので、
          // これが無いとセッションに幻の接続が残り、アイドル終了しなくなる。
          // 切り離す（detach）だけにする: kill するとドレインが受け付けたばかりのターンが失われる。
          await runtime.bridge
            .detachClient(restored.sessionId, restored.clientId)
            .catch(() => {});
        },
      };
    },
    // 【補足】ドレインからの配信本体。セッションにプロンプトを受け付けさせる。idempotencyKey により、
    // 同じ遷移の再配信は重複排除（deduplicated: true）される。
    admitPrompt: async (runtime, sessionId, promptText, idempotencyKey) => {
      const deps = admissionDeps();
      if (!deps) throw new Error('PR watch: no archive coordinator');
      // The caller obligations admitSessionPrompt documents, in the route's
      // order. Without the shared hold a concurrent archive takes its
      // exclusive lane, kills the session and drops the turn this admission
      // enqueues — while the drain records the entry delivered. The seal also
      // reaches the drain only through runSharedMany.
      // admitSessionPrompt が文書化している呼び出し側の義務を、ルートと同じ順序で果たす。
      // 共有保持（shared hold）が無いと、並行するアーカイブ処理が排他レーンを取り、セッションを
      // kill して、この受付が積んだターンを捨ててしまう — その間ドレインはエントリを配信済みと記録する。
      // 封印（seal）がドレインに届くのも runSharedMany 経由だけ。
      // 【補足】runSharedMany は読み書きロックの「共有（読み取り）側」に相当し、アーカイブ（排他側）と並行しない。
      return runRuntimeActivity(runtime, () =>
        deps.archiveCoordinator.runSharedMany([sessionId], async () => {
          runtime.generationGuard?.assertOpen();
          // Synchronous, so no await separates the assert from the call.
          // 同期呼び出しなので、assert と呼び出しの間に await が挟まらない
          // （＝間に他の非同期処理が割り込んで状態が変わる余地がない）。
          const admission = admitSessionPrompt(deps, {
            runtime,
            sessionId,
            prompt: [{ type: 'text', text: promptText }],
            request: {},
            // Both flags: relayed text is an external sender's message, so no
            // PR-binding backfill may run on it (master §4).
            // 両方のフラグを立てる: 中継テキストは外部送信者のメッセージなので、それに対して
            // PR 紐付けの後埋め（backfill）を実行してはならない（master §4）。
            classification: {
              channelPrompt: true,
              requestedChannelPrompt: true,
            },
            idempotencyKey,
          });
          return { deduplicated: admission.deduplicated };
        }),
      );
    },
    // 【補足】受信セッションが autofix-pr で自分で push したコミット SHA の集合（push 台帳: ledger）を読む。
    // ドレイン（pr-watch-drain.ts の drainEntry）はこれを使い、自分の push による head_change 遷移を本人に配信しないようにする。
    // 台帳が見つからなければ undefined（＝イベントは配信される）。
    readPushedHeads: async (
      recipient: PrWatchRecipient,
    ): Promise<ReadonlySet<string> | undefined> => {
      const runtime = resolveRuntime(recipient.workspaceCwd);
      if (!runtime) return undefined;
      // No git runs in an untrusted primary's checkout: the coordinate alone
      // cannot vouch for a clone, so there is no ledger and the event delivers.
      // 信頼されていない primary のチェックアウトでは git を一切実行しない: 座標（host/owner/repo）だけでは
      // クローンを保証できないので、台帳は無いものとしてイベントを配信する。
      if (runtime.primary && !runtime.trusted) return undefined;
      const identity = prWatchIdentityFromUrl(recipient.url);
      if (!identity) return undefined;
      const slash = identity.repo.indexOf('/');
      if (slash <= 0) return undefined;
      // The ledger keeps a non-default port on purpose — a GHE instance on
      // :8443 serves its pages there — and sameRepository preserves it, so the
      // coordinate must come from URL.host (port kept, default omitted) rather
      // than identity.host, which drops the port. It must also drop `www.` the
      // way pullRequestKey does: both spellings are one watch identity, and
      // normalizeGhHostForUrl folds `www.` only for github.com, so a GHE host
      // spelled with it would otherwise never match the bare-host ledger.
      // normalizeGhHostForUrl alone is therefore not enough here. A
      // non-undefined identity already proves the URL parsed.
      // 台帳は意図的に既定以外のポートを保持する — :8443 で動く GHE インスタンスはそこでページを配信する —
      // そして sameRepository もそれを保つので、座標はポートを落とす identity.host ではなく、
      // URL.host（ポートを保持し、既定ポートは省略）から取らなければならない。さらに pullRequestKey と
      // 同様に `www.` も落とす必要がある: 両方の綴りは 1 つのウォッチ識別子であり、normalizeGhHostForUrl は
      // github.com についてだけ `www.` を畳み込むので、`www.` 付きで書かれた GHE ホストは素のホストの
      // 台帳と永遠に一致しなくなる。したがって normalizeGhHostForUrl だけではここでは不十分。
      // identity が undefined でないことが、URL が解析できたことを既に保証している。
      const coordinate = {
        host: new URL(recipient.url).host.replace(/^www\./, ''),
        owner: identity.repo.slice(0, slash),
        repo: identity.repo.slice(slash + 1),
      };
      const clone =
        liveSummary(runtime, recipient.sessionId)?.worktree?.path ??
        recipient.workspaceCwd;
      let roots: string[];
      try {
        roots = await cloneWorktreesOf(clone);
      } catch {
        return undefined;
      }
      // vouchedScanRoots orders main first, and the first matching ledger wins,
      // so a stale state file in main would shadow the live watch worktree's
      // current one. Put the session's own worktree first and keep the vouched
      // order for the rest.
      // vouchedScanRoots は main を先頭に並べ、最初に一致した台帳が採用されるので、main にある古い
      // 状態ファイルが、ライブなウォッチ worktree の現在の状態ファイルを覆い隠してしまう。
      // セッション自身の worktree を先頭に置き、残りは保証済みの順序を保つ。
      const vouched = vouchedScanRoots(roots);
      const ordered = [
        ...vouched.filter((root) => root === clone),
        ...vouched.filter((root) => root !== clone),
      ];
      for (const root of ordered) {
        let state: ReturnType<typeof readState>;
        try {
          state = readState(autofixPrPaths(root, identity.number).statePath);
        } catch {
          continue;
        }
        if (!state) continue;
        if (state.sessionId !== recipient.sessionId) continue;
        // The path is keyed by PR number, so this is a consistency check on the
        // file's own contents: a state file that describes another PR must not
        // be read as this PR's push ledger.
        // パスは PR 番号をキーにしているので、これはファイル内容自体の整合性チェック:
        // 別の PR を記述した状態ファイルを、この PR の push 台帳として読んではならない。
        if (state.prNumber !== identity.number) continue;
        if (
          !sameRepository(coordinate, {
            host: state.host,
            owner: state.owner,
            repo: state.repo,
          })
        ) {
          continue;
        }
        return new Set(state.pushedShas);
      }
      return undefined;
    },
    log,
  };

  return { watch, drain };
}
