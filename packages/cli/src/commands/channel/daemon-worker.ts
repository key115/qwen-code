// 【補足】このファイルの役割: `qwen channel daemon-worker`（内部専用の隠しサブコマンド）の実装。
// qwen serve（デーモン）が packages/cli/src/serve/channel-worker-supervisor.ts から子プロセスとして起動し、
// settings.json に定義されたチャネル（Telegram/DingTalk/Feishu 等）を接続して、受信メッセージを
// デーモンの HTTP API 経由のエージェントセッションへ中継する。モデルはこのプロセスでは動かさない。
// 全体構成:
//   - runChannelDaemonWorker(): 起動処理の本体（デーモンの機能確認 → 設定読み込み → ブリッジ/ルーター作成 →
//     各チャネル接続 → ループ（cron）スケジューラ開始）。ハンドル（配信・webhook 実行・close）を返す。
//   - createDaemonSessionFactory(): チャネルのセッション要求をデーモン SDK の作成/再開/リセット呼び出しに変換。
//   - createBoundSessionsAccessor(): チャネルが所有しない「PR にひも付いたセッション」へプロンプトを届ける。
//   - daemonWorkerCommand: 環境変数から接続情報を読み取り、親プロセス（supervisor）と IPC（process.send /
//     'message' イベント）でやり取りする。ready / heartbeat / 配信結果 / webhook 結果を親へ送る。
// 親との通信はすべて Node.js の child_process の IPC チャネル経由で、標準出力はログ用。
import type { CommandModule } from 'yargs';
import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import {
  CHANNEL_WORKER_KILL_GRACE_MS,
  CHANNEL_WORKER_STOP_GRACE_MS,
} from '@qwen-code/acp-bridge/channelControlTimeouts';
import {
  addChannelMemoryEntries,
  clearChannelMemory,
  getChannelMemoryRevision,
  listChannelMemoryEntries,
  nextFireTime,
  readChannelMemory,
  recordChannelMemoryRecallMetrics,
  removeChannelMemoryEntries,
  updateChannelMemoryEntry,
} from '@qwen-code/qwen-code-core';
import { loadSettings } from '../../config/settings.js';
import { resolveLanguage, resolveLanguageSetting } from '../../i18n/index.js';
import { scrubAndReportInheritedLoaderEnv } from '../../config/shared-env-keys.js';
import {
  BoundSessionGoneError,
  BoundSessionQueueFullError,
  BoundSessionUnavailableError,
  CHANNEL_PROMPT_AUTHORIZATION_META_KEY,
  CHANNEL_PROMPT_META_KEY,
  ChannelLoopScheduler,
  ChannelLoopStore,
  DaemonChannelBridge,
  isChannelProactiveDeliveryError,
  PR_BINDING_ROLES,
  sanitizeLogText,
  SessionRouter,
} from '@qwen-code/channel-base';
import type {
  ChannelAgentBridge,
  ChannelBase,
  ChannelBoundSessions,
  ChannelLoopRunner,
  ChannelWebhookRunOptions,
  ChannelWebhookTask,
  DaemonChannelLoopMcpHost,
  DaemonChannelSessionClient,
  DaemonChannelSessionFactory,
  DaemonChannelSessionFactoryRequest,
  PrBindingRole,
  PrBindingsSnapshot,
  PrBindingSummary,
} from '@qwen-code/channel-base';
import type { ServeFeature } from '../../serve/capabilities.js';
import type { ServeChannelSelection } from '../../serve/types.js';
import { normalizeServeChannelSelection } from '../../serve/channel-selection.js';
import {
  CHANNEL_DAEMON_WORKER_SENTINEL,
  CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS,
  MANAGED_RUNTIME_BROKER_TOKEN_ENV,
  QWEN_DAEMON_TOKEN_ENV,
  QWEN_DAEMON_URL_ENV,
  QWEN_DAEMON_WORKSPACE_ENV,
  QWEN_SERVER_TOKEN_ENV,
} from '../../serve/channel-worker-env.js';
import { EXTERNAL_TOOL_GUARD_TOKEN_ENV } from '@qwen-code/acp-bridge/externalToolGuard';
import {
  isChannelWebhookTaskMessage,
  type ChannelWebhookEnqueueErrorCode,
} from '../../serve/channel-webhook-ipc.js';
import {
  ChannelDeliveryError,
  isChannelDeliveryError,
  isChannelDeliveryMessage,
  MAX_CHANNEL_DELIVERIES_IN_FLIGHT,
  type ChannelDeliveryErrorCode,
  type ChannelDeliveryRequest,
} from '../../runtime/channel-delivery-ipc.js';
import { sanitizeWorkerDiagnostic } from '../../serve/channel-worker-diagnostics.js';
import { CHANNEL_BOUND_RELAY_META_KEY } from '../../serve/channel-worker-prompt-authorization.js';
import {
  isChannelStartupReportAckMessage,
  MAX_CHANNEL_STARTUP_FAILURES,
  MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
  type ChannelStartupReportMessage,
} from '../../serve/channel-worker-startup-ipc.js';
import { isLoopbackBind } from '../../serve/loopback-binds.js';
import { isOwnInterfaceAddress } from '../../serve/local-bind-addresses.js';
import { ChannelLoopMcpWorkerHost } from '../../serve/channel-loop-mcp-ipc.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
  writeStdoutLine,
} from '../../utils/stdioHelpers.js';
import { resolveProxyUrl } from './proxy.js';
import {
  createChannel,
  daemonChannelLoopPath,
  daemonChannelStateDir,
  daemonObservedContactsPath,
  daemonSessionRoutesPath,
  loadChannelsConfig,
  loadChannelsFromExtensions,
  parseConfiguredChannels,
  registerBackgroundResponseRelay,
  registerPermissionRelay,
  registerSessionCleanup,
  registerToolCallDispatch,
  resolveChannelLocale,
  selectFirstModel,
  type ParsedChannel,
} from './runtime.js';
import { BridgeChannelMemoryIntentClassifier } from './memory-intent-classifier.js';
import {
  OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS,
  ObservedChannelContactStore,
} from './observed-contact-store.js';
import {
  createChannelLoopController,
  isChannelCronEnabled,
} from './loop-runtime.js';
import { disconnectChannels } from './disconnect-channels.js';

// Typed against the registry so renaming a capability key fails the build here
// instead of silently degrading the worker to the pre-capability behavior.
// 機能キーの名前を変えたときにワーカーが黙って旧動作へ戻らず、ここでビルドが失敗するよう、レジストリを基準に型を付ける。
const SESSION_SHELL_COMMAND_FEATURE: ServeFeature = 'session_shell_command';
const SESSION_ATTACHMENTS_FEATURE: ServeFeature = 'session_attachments';
const SESSION_BTW_FEATURE: ServeFeature = 'session_btw';
const SESSION_PERMISSION_VOTE_FEATURE: ServeFeature = 'session_permission_vote';
const SESSION_WORKTREE_PERSISTENCE_FEATURE: ServeFeature =
  'session_worktree_persistence_v1';
const SESSION_WORKTREE_RESET_FEATURE: ServeFeature =
  'session_worktree_reset_v1';
// 【補足】同時に実行できる webhook タスク数の上限（超えたら queue_full で拒否）。
// 切断時の drain 時間は、停止の猶予 CHANNEL_WORKER_STOP_GRACE_MS（10 秒）から強制終了用の猶予
// CHANNEL_WORKER_KILL_GRACE_MS（2 秒）を引いた 8 秒。supervisor に強制終了される前に後始末を終えるため。
// 起動失敗時のロールバックは短め（1.5 秒）で切り上げる。
const MAX_ACTIVE_WEBHOOK_TASKS = 16;
const WORKER_CHANNEL_DISCONNECT_DRAIN_MS =
  CHANNEL_WORKER_STOP_GRACE_MS - CHANNEL_WORKER_KILL_GRACE_MS;
const WORKER_STARTUP_ROLLBACK_DRAIN_MS = 1_500;

// 【補足】disconnect-channels.ts の disconnectChannels をワーカー用のタイムアウトとログ出力で包んだもの。
async function disconnectWorkerChannels(
  channels: Iterable<ChannelBase>,
  timeoutMs = WORKER_CHANNEL_DISCONNECT_DRAIN_MS,
): Promise<void> {
  await disconnectChannels(channels, {
    timeoutMs,
    onTimeout: () => {
      writeStderrLineSafe(
        `[Channel] disconnect drain exceeded ${timeoutMs}ms; continuing worker shutdown.`,
      );
    },
  });
}

// 【補足】以下の *Like インターフェースは @qwen-code/sdk/daemon の型を直接 import せず、
// このファイルが使う部分だけを構造的に定義したもの（TypeScript は構造的型付け＝ダックタイピングなので、
// 形が合えば実クラスをそのまま渡せる。Java の名前的型付けとの違い）。テストでモックを渡しやすくし、
// SDK を動的 import（loadDaemonSdk）にして起動時の読み込みを遅らせる目的もある【推測】。
// DaemonCapabilitiesLike はデーモンの GET capabilities 応答で、features にデーモンが対応する機能名が並ぶ。
interface DaemonCapabilitiesLike {
  features: string[];
  workspaceCwd?: string;
  /**
   * Registered runtimes advertised by a multi-workspace daemon.
   * Absent on legacy single-workspace daemons, where `workspaceCwd` is used.
   */
  // 複数ワークスペースのデーモンが公開する登録済みランタイム。
  // 旧式の単一ワークスペースのデーモンにはなく、その場合は workspaceCwd を使う。
  workspaces?: Array<{
    cwd: string;
    id: string;
    primary: boolean;
    trusted: boolean;
  }>;
}

interface DaemonClientLike {
  capabilities(): Promise<DaemonCapabilitiesLike>;
  requestRest(path: string, init?: RequestInit): Promise<Response>;
  workspaceByCwd?(cwd: string): {
    deleteSessionsData(sessionIds: string[]): Promise<{
      removed: string[];
      notFound: string[];
      errors: Array<{ sessionId: string; error: string }>;
    }>;
  };
}

interface DaemonSessionClientStaticLike {
  createOrAttach(
    client: DaemonClientLike,
    req: {
      workspaceCwd: string;
      modelServiceId?: string;
      sessionScope: 'thread';
      approvalMode?: string;
      sourceType?: string;
      sourceId?: string;
      worktree?: Record<string, never>;
    },
    clientId?: string,
  ): Promise<DaemonChannelSessionClient>;
  resume(
    client: DaemonClientLike,
    sessionId: string,
    req: {
      workspaceCwd: string;
      modelServiceId?: string;
      sessionScope: 'thread';
      approvalMode?: string;
      sourceType?: string;
      sourceId?: string;
    },
    clientId?: string,
  ): Promise<DaemonChannelSessionClient>;
  // The reset route registers no client for the caller, so unlike `create`
  // and `resume` this takes no client id.
  // reset のルートは呼び出し元のクライアントを登録しないため、create や resume と異なりクライアント ID を受け取らない。
  resetWorktree(
    client: DaemonClientLike,
    sessionId: string,
    req: {
      workspaceCwd: string;
      modelServiceId?: string;
      sessionScope: 'thread';
      approvalMode?: string;
      sourceType?: string;
      sourceId?: string;
    },
  ): Promise<DaemonChannelSessionClient>;
}

// 【補足】`new (opts) => DaemonClientLike` はコンストラクター（クラス自体）の型。
interface DaemonSdkLike {
  DaemonClient: new (opts: {
    baseUrl: string;
    token?: string;
  }) => DaemonClientLike;
  DaemonSessionClient: DaemonSessionClientStaticLike;
}

// 【補足】起動完了時に親（supervisor）へ送る ready メッセージの中身。
// channels は接続に成功したチャネル、requestedChannels は起動を要求されたチャネル。
interface ChannelDaemonWorkerReady {
  pid: number;
  channels: string[];
  requestedChannels: string[];
}

// 【補足】runChannelDaemonWorker() の戻り値。daemonWorkerCommand のハンドラーが IPC メッセージを受けて
// deliverChannelMessage（cron 結果等の能動送信）や runWebhookTask を呼び、終了時に close する。
export interface ChannelDaemonWorkerHandle {
  readonly channels: string[];
  deliverChannelMessage(request: ChannelDeliveryRequest): Promise<void>;
  validateWebhookTask(task: ChannelWebhookTask): void;
  runWebhookTask(
    task: ChannelWebhookTask,
    options?: ChannelWebhookRunOptions,
  ): Promise<void>;
  close(disconnectDrainMs?: number): Promise<void>;
}

// 【補足】runChannelDaemonWorker() の引数。loadDaemonSdk / sendReady / reportStartup はテストや
// IPC への差し替え口。startupSignal は起動途中で SIGTERM 等を受けたときに起動処理を中断するための中断シグナル（AbortSignal）。
// promptAuthorization はワーカーがデーモンに「チャネル経由のプロンプト」であることを証明するための秘密値。
export interface RunChannelDaemonWorkerOptions {
  daemonUrl: string;
  daemonToken?: string;
  workspace: string;
  selection: ServeChannelSelection;
  loadDaemonSdk?: () => Promise<DaemonSdkLike>;
  sendReady?: (ready: ChannelDaemonWorkerReady) => void;
  reportStartup?: (message: ChannelStartupReportMessage) => Promise<void>;
  startupSignal?: AbortSignal;
  channelLoopMcpHost?: DaemonChannelLoopMcpHost;
  promptAuthorization?: string;
}

// 【補足】チャネル側（channel-base の DaemonChannelBridge）が「セッションが欲しい」と要求したときに呼ぶ
// ファクトリー関数を作る。要求内容によって 3 通りに振り分ける:
//   1. worktreeReset 指定 → resetWorktree（git worktree をリセットしたセッションを作り直す）
//   2. sessionId 指定 → resume（既存セッションの再開）
//   3. それ以外 → createOrAttach（新規作成または既存への接続）
// clientId（"qwen-channel-worker:<pid>"）はデーモン側でこのワーカーの接続を識別するために使われる。
export function createDaemonSessionFactory({
  client,
  DaemonSessionClient,
  clientId,
}: {
  client: DaemonClientLike;
  DaemonSessionClient: DaemonSessionClientStaticLike;
  clientId: string;
}): DaemonChannelSessionFactory {
  return async (
    req: DaemonChannelSessionFactoryRequest,
  ): Promise<DaemonChannelSessionClient> => {
    const daemonReq = {
      workspaceCwd: req.workspaceCwd,
      ...(req.modelServiceId ? { modelServiceId: req.modelServiceId } : {}),
      ...(req.approvalMode ? { approvalMode: req.approvalMode } : {}),
      // Channel-level user/thread/single routing stays in SessionRouter; daemon
      // sessions remain thread-scoped so different channels never share the
      // daemon's default single session.
      // チャネル単位でのユーザー別、スレッド別、単一の振り分けは SessionRouter が担当する。
      // デーモンのセッションはスレッド単位に保ち、別々のチャネルがデーモン既定の単一セッションを共有しないようにする。
      sessionScope: 'thread' as const,
      sourceType: 'channel',
      // sourceId = channel instance name (e.g. feishu-main): distinguishes
      // channel instances on the daemon data plane; the channel kind
      // (dingtalk/feishu) is derivable from the name via the channel config.
      // sourceId は feishu-main などのチャネルインスタンス名で、デーモンのデータ経路で各インスタンスを区別する。
      // dingtalk や feishu などの種類は名前をもとにチャネル設定から得られる。
      ...(req.sourceId ? { sourceId: req.sourceId } : {}),
    };
    if (req.worktreeReset) {
      return await DaemonSessionClient.resetWorktree(
        client,
        req.worktreeReset.sessionId,
        daemonReq,
      );
    }
    if (req.sessionId) {
      return await DaemonSessionClient.resume(
        client,
        req.sessionId,
        daemonReq,
        clientId,
      );
    }
    return await DaemonSessionClient.createOrAttach(
      client,
      {
        ...daemonReq,
        ...(req.worktree ? { worktree: req.worktree } : {}),
      },
      clientId,
    );
  };
}

/**
 * Upper bound on the accessor's session→cwd wake cache. Complete snapshots
 * rebuild it and Gone verdicts evict entries, but a permanent partial never
 * clears it; the cap bounds churn-driven growth during such a window.
 */
// セッションから cwd を引く、起動用キャッシュの上限。
// 完全なスナップショットで作り直し、Gone の項目は除くが、部分応答が続く間は全体が消えないので、セッションの入れ替わりで増えすぎないよう制限する。
const MAX_WAKE_CWD_CACHE = 1024;

/**
 * Daemon-backed delivery into PR-bound sessions the channel does not own.
 * Acceptance into the session's prompt queue counts as delivery; the turn
 * itself runs independently of the channel worker.
 *
 * `wake` restores a dormant (persisted but not live) session, which the
 * prompt route rejects with 404, and returns a release callback for the
 * client registration the restore minted. The accessor invokes that
 * release once the retried prompt settles: a non-empty client registration
 * blocks the daemon's prompt-settled idle close, so discarding it without
 * detaching would pin the woken session live until the TTL reaper.
 *
 * Error classification: a 404 (session or workspace truly gone) becomes
 * `BoundSessionGoneError` so the adapter falls back to the channel path —
 * except a 404 on the retry AFTER a successful wake, which is reversible
 * backpressure (the owner may have begun draining) and defers one cycle;
 * queue-full and temporarily-unavailable conditions (503, 429, other 5xx,
 * restore conflicts, session limits, draining workspaces) are backpressure
 * that defers the event without consuming the failure budget; everything
 * else propagates as a transient delivery error for the adapter to retry.
 *
 * Every POST carries the caller's idempotency key (a stable event identity
 * derived from the source chat and message id) and the bound-relay marker:
 * the daemon deduplicates repeated admissions of the same key (a lost
 * acceptance mark or a lost 202 must not re-inject the event), and
 * cross-workspace channel classification requires the marker in addition to
 * the worker token.
 */
// チャネルが所有しない PR 登録先セッションへ、デーモン経由で配信する。
// プロンプトのキューが受理した時点を配信完了とし、ターン自体はワーカーから独立して進む。
// 保存済みだが現在は動いていないセッションにプロンプトを送ると 404 になる。
// wake が復元し、そのとき作ったクライアント登録の解放処理を返す。
// 再試行のプロンプトが確定したら解放する。
// 登録が残るとターン確定後もアイドル終了できず、TTL による回収まで稼働し続ける。
// セッションやワークスペースが実際になくなった 404 は BoundSessionGoneError にしてチャネルの経路へ戻す。
// ただし起動成功直後の再試行の 404 は所有元の終了処理など元に戻る変化の可能性があり、1周期延期する。
// キューの満杯や一時的な利用不能（503、429、その他の 5xx、復元の競合、セッション上限、ワークスペースの終了処理）も失敗回数を使わず延期する。
// 他のエラーは一時的な配信エラーとしてアダプターが再試行する。
// すべての POST に送信元チャットとメッセージ ID から決まる同じ冪等キーと、ひも付け先への中継を示す印を付ける。
// デーモンは受理した記録や 202 応答が失われても同じキーで二重登録せず、ワークスペースをまたぐチャネルの分類にはワーカートークンとその印の両方を要求する。
// 【補足】戻り値の ChannelBoundSessions は 3 つの操作を持つ:
//   - listPrBindings: GET /sessions/pr-bindings で「どのセッションがどの PR にひも付いているか」を取得・検証する
//   - deliverPrompt: POST /session/:id/prompt でプロンプトを届け、HTTP ステータスを
//     BoundSessionGoneError（消滅）/ BoundSessionUnavailableError・QueueFullError（一時的、延期）/ 通常の Error（再試行）
//     に分類する。404 なら wake で休眠セッションを起こして 1 回だけ再送する
//   - postedCommentIds: そのセッション自身が投稿した PR コメント ID の集合（自分のコメントを再受信しないため）
// cwdBySession はセッション ID → ワークスペースのキャッシュで、wake に必要な cwd を毎回問い合わせずに済ませる。
export function createBoundSessionsAccessor(
  client: DaemonClientLike,
  wake?: (
    sessionId: string,
    workspaceCwd: string,
  ) => Promise<(() => Promise<void>) | undefined>,
  promptAuthorization?: string,
): ChannelBoundSessions {
  const cwdBySession = new Map<string, string>();
  // Consecutive answers the worker itself downgraded to partial (rows or PR
  // entries that failed shape validation). Such an answer has no daemon
  // I/O failure behind it, so without this line the cause would be logged
  // nowhere; throttled because the route is polled every channel cycle.
  // 行や PR 項目の形式が不正でワーカー自身が完全な応答を部分扱いにした連続回数。
  // デーモンの I/O 障害ではなく他に原因が記録されないのでログに残す。
  // チャネルの周期ごとに問い合わせるため出力頻度は抑える。
  let workerDowngradeStreak = 0;
  // Consecutive authorship lookups that failed with a non-200 or a thrown
  // request. Each fail-open empty set makes the bound session receive its own
  // comments (the self-delivery loop the watch exists to prevent), so the
  // cause must not be silent; throttled like the sibling downgrade line
  // because the lookup runs on every comment-watch pass. A 200 empty set is
  // NOT a failure (it is indistinguishable from a quiet PR by design).
  // 投稿者の照会が 200 以外やリクエストの例外で続けて失敗した回数。
  // 失敗時も配信を止めないため空集合を返すと、監視が防ごうとしている自分のコメントの再受信が起こりうる。
  // 原因を黙って捨てず、コメント監視のたびに走るため他の部分応答の記録と同じく頻度を抑える。
  // 200 の空集合は、設計上何も起きていない PR と区別できず正常に扱う。
  let attributionFailureStreak = 0;
  const noteAttributionFailure = (cause: string): void => {
    attributionFailureStreak += 1;
    if (attributionFailureStreak === 1 || attributionFailureStreak % 60 === 0) {
      process.stderr.write(
        `[channel-worker] posted-comment authorship lookup failed (${cause}); delivering without authorship exclusion (${attributionFailureStreak} consecutive failures); check that the worker and the daemon run the same version\n`,
      );
    }
  };
  // requestRest's timer covers the connection through response headers
  // only; the signal also bounds body consumption so a half-open connection
  // cannot hang the poll loop indefinitely.
  // requestRest のタイマーは接続から応答ヘッダーまでが対象。
  // 半開きの接続でポーリングが止まり続けないよう、同じシグナルで本文の読み取り時間も制限する。
  // 【補足】AbortSignal.timeout(30_000) は 30 秒後に自動で中断されるシグナルを作る。discardBody は
  // 読まない応答本文を明示的に破棄し、接続（ソケット）を解放するためのヘルパー。
  const requestSignal = (): AbortSignal => AbortSignal.timeout(30_000);
  const discardBody = (res: Response): Promise<void> =>
    res.body?.cancel().catch(() => {}) ?? Promise.resolve();
  const postPrompt = (
    sessionId: string,
    prompt: string,
    idempotencyKey?: string,
  ): Promise<Response> =>
    client.requestRest(`/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: requestSignal(),
      // Same classification the channel bridge rides: without the marker
      // and worker authorization the daemon treats the relay as an
      // interactive user prompt (loop-detected rejection instead of the
      // graceful channel end-turn, and live PR-binding backfill on relayed
      // external text). Admission strips the marker for unauthorized
      // callers, so both keys must ride together. The bound-relay marker
      // additionally scopes the process-level worker credential to its
      // reason: cross-workspace channel classification requires it.
      // チャネルブリッジと同じ分類を使う。
      // ワーカーの認証とマーカーがそろわないと、デーモンは中継を対話ユーザーのプロンプトとして扱い、チャネルの正常なターン終了の代わりにループ検出で拒否したり、中継された外部テキストに PR のひも付けを補ったりする。
      // 認証されていない呼び出しでは受理時に印を除くため、両方が必要。
      // ひも付け先への中継マーカーはプロセス単位のワーカー認証情報の用途を限定し、ワークスペース間でチャネルとして分類する場合にも必須となる。
      body: JSON.stringify({
        prompt: [{ type: 'text', text: prompt }],
        // The stable event identity (source chat + message id): the daemon
        // deduplicates repeated admissions of the same key, so a retry
        // after a lost acceptance mark or a lost 202 response does not
        // re-inject the event.
        // 送信元チャットとメッセージ ID の組み合わせが安定したイベント識別子になる。
        // デーモンが同じキーによる受理を重複排除するので、受理の記録や 202 応答が失われて再試行してもイベントを二重に挿入しない。
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        _meta: {
          [CHANNEL_PROMPT_META_KEY]: true,
          [CHANNEL_BOUND_RELAY_META_KEY]: true,
          ...(promptAuthorization
            ? { [CHANNEL_PROMPT_AUTHORIZATION_META_KEY]: promptAuthorization }
            : {}),
        },
      }),
    });
  const listPrBindings = async (): Promise<PrBindingsSnapshot> => {
    const res = await client.requestRest('/sessions/pr-bindings', {
      signal: requestSignal(),
    });
    if (!res.ok) {
      await discardBody(res);
      throw new Error(`GET /sessions/pr-bindings failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      bindings?: unknown;
      partial?: unknown;
    };
    let partial = body.partial === true;
    let dropped = 0;
    // A malformed 200 is not an authoritative empty snapshot: throwing
    // routes it into the adapter's fail-closed refresh handling (keep the
    // previous map, skip the watch pass) instead of wiping watch state.
    // 200 でも本文が不正なら、空であることを裏付けるスナップショットではない。
    // 例外にしてアダプターの更新失敗時の処理へ渡し、以前の対応表を保って今回の監視を見送り、監視状態を消さないようにする。
    if (!Array.isArray(body.bindings)) {
      throw new Error(
        'GET /sessions/pr-bindings returned malformed bindings (HTTP 200)',
      );
    }
    const summaries: PrBindingSummary[] = [];
    const validatedCwds = new Map<string, string>();
    for (const entry of body.bindings) {
      if (entry === null || typeof entry !== 'object') {
        // A dropped session row is a degraded answer too: its bindings
        // are unknown, so the snapshot must not claim completeness.
        // セッション行を取り除いた場合も部分応答。
        // そのひも付けが不明なので、完全なスナップショットとはいえない。
        partial = true;
        dropped += 1;
        continue;
      }
      const record = entry as Record<string, unknown>;
      const { sessionId, workspaceCwd, prs } = record;
      if (
        typeof sessionId !== 'string' ||
        typeof workspaceCwd !== 'string' ||
        !Array.isArray(prs)
      ) {
        partial = true;
        dropped += 1;
        continue;
      }
      const entries: PrBindingSummary['prs'] = [];
      for (const pr of prs) {
        if (pr === null || typeof pr !== 'object') continue;
        const { number, url, state, role, watching } = pr as Record<
          string,
          unknown
        >;
        if (
          typeof number !== 'number' ||
          !Number.isSafeInteger(number) ||
          number <= 0 ||
          typeof url !== 'string' ||
          // An unknown role is a degraded entry, not a silently untyped
          // one: dropping it to the untyped group could misroute delivery
          // under a version skew. The count check below flags the answer
          // partial so the adapter retains known bindings. The vocabulary
          // is the shared constant so a later addition cannot silently
          // degrade every snapshot here.
          // 未知の役割は型指定なしにせず、不完全な項目として扱う。
          // 異なるバージョン間で型なしのグループへ入れると誤配信につながりうる。
          // 後の件数確認で部分応答にしてアダプターが既知のひも付けを保持できるようにし、役割の値は共通の定数から参照して将来の追加で全スナップショットが黙って部分扱いにならないようにする。
          (role !== undefined &&
            !(PR_BINDING_ROLES as readonly string[]).includes(role as string))
        ) {
          continue;
        }
        entries.push({
          number,
          url,
          ...(state === 'open' || state === 'merged' || state === 'closed'
            ? { state }
            : {}),
          // The vocabulary check above proved the value; includes() does
          // not narrow unknown, so assert the validated type here.
          // 許可する値との照合は済んでいる。
          // includes() は unknown の型を絞り込まないので、ここで検証済みの型を明示する。
          ...(role !== undefined ? { role: role as PrBindingRole } : {}),
          // Only a strict boolean is knowledge; any other value is unknown
          // and drops the FIELD, not the entry — a malformed watching must
          // not fabricate the binding's absence. Unknown stays eligible.
          // 厳密な真偽値だけを確かな情報とする。
          // それ以外なら項目自体を残してフィールドだけを取り除く。
          // 不正な watching からひも付けなしと判断せず、不明の項目は対象に残す。
          ...(typeof watching === 'boolean' ? { watching } : {}),
        });
      }
      if (entries.length < prs.length) {
        // ANY malformed PR entry makes this a degraded answer: a partial
        // projection must not masquerade as a complete one, or the adapter
        // would trust its absence semantics for the dropped PRs.
        // 形式が不正な PR 項目が1つでもあれば部分応答とする。
        // 完全な結果に見せると、取り除いた PR が存在しないとアダプターが判断してしまう。
        partial = true;
        dropped += prs.length - entries.length;
      }
      if (entries.length === 0 && prs.length > 0) {
        // A listed session whose PR entries ALL failed shape validation is
        // a degraded answer, not an unbind: skip the empty projection so
        // the adapter retains known bindings instead of trusting it.
        // 一覧にあるセッションのすべての PR 項目が形式検証に失敗した場合は、解除でなく不完全な応答。
        // 空の結果は渡さず、アダプターが既知のひも付けを維持できるようにする。
        continue;
      }
      // An empty prs row is a TOMBSTONE and must pass through: the adapter
      // keys retention on the listed session set, so "scanned, no bindings"
      // (an observed unbind) has to reach it even on a partial answer.
      // prs がもともと空の行は、走査の結果ひも付けがないことを確認した削除印なので、そのまま渡す。
      // アダプターは一覧のセッション集合を基準に保持を決めるため、部分応答でも観測した解除は伝える必要がある。
      const { sourceType, updatedAt } = record;
      validatedCwds.set(sessionId, workspaceCwd);
      summaries.push({
        sessionId,
        workspaceCwd,
        ...(typeof sourceType === 'string' ? { sourceType } : {}),
        ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
        prs: entries,
      });
    }
    if (dropped > 0) {
      workerDowngradeStreak += 1;
      if (workerDowngradeStreak === 1 || workerDowngradeStreak % 60 === 0) {
        process.stderr.write(
          `[channel-worker] PR bindings answer downgraded to partial by the worker: ${dropped} binding row(s) or PR entries failed shape validation (${workerDowngradeStreak} consecutive answers); check that the worker and the daemon run the same version\n`,
        );
      }
    } else {
      workerDowngradeStreak = 0;
    }
    // Rebuild (not accumulate) on complete answers so sessions that left
    // the bindings drop out of the wake cache. On a partial answer keep
    // the known cwds: an incomplete enumeration must not turn a queued
    // dormant delivery into a gone-session public fallback. The decision
    // uses the FINAL partial verdict: row-level degradation upgrades a
    // nominally complete answer, and must not have cleared the cache first.
    // 完全応答ならキャッシュを作り直し、ひも付けから外れたセッションを除く。
    // 部分応答なら既知の cwd を保ち、不完全な列挙によって待機中の休止セッションへの配信が、消滅扱いの公開返信に変わらないようにする。
    // 行単位の検証で完全応答が部分応答になることもあるので、最終判定の前にキャッシュを消さない。
    // 【補足】完全な応答のときだけキャッシュを作り直す（部分応答では古い項目も残す）。上限を超えたら
    // Map の挿入順で最も古い項目から捨てる（Map は挿入順を保持するので簡易な FIFO キャッシュになる）。
    if (!partial) cwdBySession.clear();
    for (const [sessionId, workspaceCwd] of validatedCwds) {
      // Bounded: under a permanent partial the cache is never cleared, so
      // session churn during the partial window must not grow it without
      // limit. FIFO eviction only drops the oldest wake hints; a dropped
      // entry is re-fetched from the bindings route on the next 404.
      // 部分応答が続けばキャッシュは消去されないので、期間中のセッションの入れ替わりで増え続けないよう上限を設ける。
      // FIFO で落とすのは古い起動のヒントだけで、次の 404 を受けたらひも付けルートから再取得する。
      if (
        cwdBySession.size >= MAX_WAKE_CWD_CACHE &&
        !cwdBySession.has(sessionId)
      ) {
        const oldest = cwdBySession.keys().next().value;
        if (oldest !== undefined) cwdBySession.delete(oldest);
      }
      cwdBySession.set(sessionId, workspaceCwd);
    }
    return { bindings: summaries, partial };
  };
  return {
    listPrBindings,
    deliverPrompt: async (sessionId, prompt, idempotencyKey) => {
      let res = await postPrompt(sessionId, prompt, idempotencyKey);
      let releaseWake: (() => Promise<void>) | undefined;
      let wokeSession = false;
      try {
        if (res.status === 404 && wake) {
          // Dormant session: the bindings route lists persisted active
          // sessions, but the prompt route only serves live ones. Wake it
          // and retry once. A refresh failure here is transient and must
          // propagate, not degrade into a gone-session public fallback.
          // ひも付けの一覧には保存済みの有効なセッションも含まれるが、プロンプトのルートは稼働中のセッションだけを扱う。
          // 休止していれば起動して一度だけ再試行する。
          // 更新失敗は一時的なものとして伝え、セッション消滅時の公開返信へ流さない。
          let cwd = cwdBySession.get(sessionId);
          if (cwd === undefined) {
            const snapshot = await listPrBindings();
            // Read the target's cwd from the FRESH FULL snapshot, not the
            // capped hint cache: a complete snapshot with more than
            // MAX_WAKE_CWD_CACHE rows truncates the cache (FIFO), so a
            // listed, live, dormant session beyond the cap is still present
            // in snapshot.bindings and must be woken — reading the capped
            // cache here would miss it and misreport it as gone (an
            // irreversible public reply on a complete snapshot). The hint
            // cache stays the pre-refresh fast path above; the cap still
            // bounds it.
            // 対象の cwd は上限付きのヒントキャッシュでなく最新スナップショットの全件から読む。
            // 完全応答でも MAX_WAKE_CWD_CACHE 行を超えれば FIFO から消えるため、上限より前に追い出されたセッションも snapshot.bindings に載る限り起動する。
            // キャッシュだけを見ると消滅と誤認し取り消せない公開返信を出す。
            // 更新前の高速経路では上限付きのキャッシュを引き続き使う。
            cwd = snapshot.bindings.find(
              (binding) => binding.sessionId === sessionId,
            )?.workspaceCwd;
            if (cwd === undefined && snapshot.partial) {
              // Cold cache meets an incomplete enumeration: absence from a
              // partial snapshot is not evidence of deletion. Defer to the
              // adapter's backpressure retry instead of the public
              // gone-session fallback — and instead of the failure budget,
              // which a generic Error would consume (the message promises
              // deferral; the class must match).
              // キャッシュにヒントがなく、列挙も不完全なら、載っていないことは削除の証拠にならない。
              // 消滅時の公開返信にせず、アダプターが一時的な受け入れ制限として再試行できるよう延期する。
              // 一般の Error では失敗回数を消費するため、延期のメッセージに合う例外型を使う。
              throw new BoundSessionUnavailableError(
                sessionId,
                'absent from a partial bindings snapshot; deferring delivery',
              );
            }
          }
          if (cwd !== undefined) {
            releaseWake = await wake(sessionId, cwd);
            wokeSession = true;
            await discardBody(res);
            // Same idempotency key: the first POST was a 404 (never
            // admitted), and a response-loss retry must dedupe too.
            // 最初の POST は 404 で受理されていない。
            // 応答が失われて再試行しても重複しないよう、同じ冪等キーを使う。
            res = await postPrompt(sessionId, prompt, idempotencyKey);
          }
        }
        if (res.status === 404) {
          if (wokeSession) {
            // A 404 AFTER a successful wake is more likely a reversible
            // lifecycle transition — the owning workspace began draining
            // between the resume and this retry, and the prompt route answers
            // this same 404 for a non-active owner — than permanent deletion.
            // Defer one cycle: the next wake's resume reports a permanent
            // 404/409 if the session is truly gone, so the fallback is only
            // delayed, never lost to the failure budget.
            // 起動成功後の再試行の 404 は、恒久的な削除より、再開してから再試行する間に所有ワークスペースが終了処理に入った可能性が高い。
            // プロンプトのルートは有効でない所有元にも同じ 404 を返すため、1周期延期する。
            // 本当に消滅していれば次の起動の再開処理が恒久的な 404/409 を返す。
            // これにより代替経路は遅れるだけで、失敗回数切れで失われない。
            throw new BoundSessionUnavailableError(
              sessionId,
              'post-wake retry 404 (reversible lifecycle state)',
            );
          }
          throw new BoundSessionGoneError(sessionId);
        }
        if (res.status === 503) {
          const body = (await res.json().catch(() => ({}))) as {
            code?: unknown;
          };
          if (body.code === 'prompt_queue_full') {
            throw new BoundSessionQueueFullError(sessionId);
          }
          // Every other 503 (workspace draining/restarting, session limit,
          // runtime starting) is a retry-later condition — the daemon even
          // sends Retry-After. Burning the attempt budget on these
          // steady states would silently lose the event after three polls.
          // その他の 503（ワークスペースの終了・再起動、セッション上限、ランタイムの起動中）は後で再試行する条件で、デーモンも Retry-After を返す。
          // このようにしばらく続く状態を失敗に数えると、3回のポーリングでイベントを黙って失ってしまう。
          throw new BoundSessionUnavailableError(
            sessionId,
            `HTTP 503 (${String(body.code)})`,
          );
        }
        if (res.status === 409) {
          const body = (await res.json().catch(() => ({}))) as {
            code?: unknown;
          };
          if (
            body.code === 'session_archived' ||
            body.code === 'worktree_session_superseded'
          ) {
            // Permanent states: an archived or superseded session is never
            // restored (same classification as the wake path). Fall back to
            // the channel path rather than burning the failure budget.
            // アーカイブ済みや置き換え済みのセッションは二度と復元しない。
            // 起動経路と同じ恒久的な状態として扱い、失敗回数を消費せずチャネル経路へ戻す。
            throw new BoundSessionGoneError(sessionId);
          }
          if (
            body.code === 'restore_in_progress' ||
            body.code === 'session_busy' ||
            body.code === 'worktree_reset_active' ||
            body.code === 'working_directory_missing'
          ) {
            // Reversible barriers: a restore in flight, a busy session, an
            // armed worktree-reset prompt barrier (the reset flow tells
            // channel-worker callers to retry), or a reserved standalone
            // session whose managed conversation binding has not released
            // yet (the daemon marks it retryable with Retry-After). Defer,
            // don't burn the budget.
            // 復元の進行中、セッションが使用中、ワークツリーをリセットするためのプロンプト待機（リセット処理がチャネルワーカーに再試行を求める）、予約済みの独立セッションで管理対象の会話とのひも付けがまだ解放されない場合などは回復可能。
            // 最後の場合はデーモンも Retry-After で再試行可能と示す。
            // 失敗には数えず延期する。
            throw new BoundSessionUnavailableError(
              sessionId,
              `HTTP 409 (${String(body.code)})`,
            );
          }
          throw new Error(
            `POST /session/:id/prompt failed: HTTP 409 (${String(body.code)})`,
          );
        }
        if (res.status === 429 || res.status >= 500) {
          // The daemon's own rate limiter answers 429 rate_limit_exceeded
          // (prompt tier, keyed on the worker's client id — one bucket for
          // every bound delivery of the channel), and other 5xx are daemon
          // transient states. Both are daemon-signalled backpressure: like
          // the sibling 503s they must defer, not consume the failure budget
          // (three consecutive 429s would otherwise dead-letter a watch
          // event irrecoverably). The retries themselves keep the bucket
          // saturated, so the deferral horizon is the escape.
          // デーモンのプロンプト用制限は、チャネルの登録先への全配信に対してワーカーのクライアント ID ごとの枠を使い、429 rate_limit_exceeded を返す。
          // 他の 5xx もデーモンの一時状態。
          // 503 と同様に受け入れ制限として延期し、失敗可能回数に数えない。
          // 数えると 429 が3回続いただけで監視イベントが回復不能になる。
          // 再試行自体も利用枠を埋め続けるので、延期の期限を設けることで抜けられる。
          throw new BoundSessionUnavailableError(
            sessionId,
            `HTTP ${res.status} (daemon backpressure)`,
          );
        }
        if (!res.ok) {
          throw new Error(
            `POST /session/:id/prompt failed: HTTP ${res.status}`,
          );
        }
      } catch (err) {
        // An authoritative Gone is durable evidence: evict the dead session's
        // cached cwd so a permanent partial snapshot cannot make every later
        // delivery pay a doomed resume round-trip (and the map grow without
        // bound). A post-wake retry 404 is NOT Gone (it classifies as
        // Unavailable), so a possibly-reversible lifecycle state never
        // evicts a live session's wake cwd.
        // 確定した Gone は永続的な根拠なので、終了したセッションの cwd をキャッシュから除く。
        // 部分応答が続いても、以後の配信ごとに失敗する再開を試したり対応表が増え続けたりしない。
        // 起動成功後の再試行の 404 は Unavailable であり、回復可能な状態では稼働中のセッションの cwd を消さない。
        if (err instanceof BoundSessionGoneError) {
          cwdBySession.delete(sessionId);
        }
        throw err;
      } finally {
        // Never leave a response body unconsumed: an unread undici body
        // holds its connection until GC, leaking sockets in this
        // long-lived worker on every delivery, probe and failure.
        // 応答本文は必ず最後まで消費する。
        // undici の未読の本文はガベージコレクションまで接続を保持するので、この長時間動くワーカーでは配信、確認、エラーのたびにソケットが残ってしまう。
        await discardBody(res);
        // Release the wake registration once the retried prompt settled
        // (accepted or not). Detaching before the retry could close the
        // session ahead of the POST and misclassify the 404 as gone.
        // 再試行のプロンプトが受理されたかにかかわらず、結果が確定してから起動時の登録を解放する。
        // 再試行前に切り離すと POST より先にセッションが閉じ、返った 404 を消滅と取り違える。
        if (releaseWake) {
          await releaseWake().catch(() => {});
        }
      }
    },
    postedCommentIds: async (sessionId) => {
      // Fail-open: a non-200 or a malformed body resolves to an empty set so
      // the comment watch never suppresses delivery on missing authorship
      // evidence. The cwd hint cache is capped (FIFO): a listed session beyond
      // the cap is evicted, so on a cold miss re-read the fresh snapshot like
      // the delivery path does — otherwise an evicted author is credited with
      // nothing and receives its own comments. Absence from the snapshot stays
      // fail-open (unknown, not evidence of having posted nothing).
      // 200 以外や不正な本文は空集合とし、投稿者を確認できないだけでコメント監視が配信を抑止しないようにする。
      // cwd のヒントは FIFO の上限で追い出されることがある。
      // キャッシュになければ配信経路と同じく新しいスナップショットを読み、以前の投稿者が自分のコメントを受け取ってしまうのを防ぐ。
      // スナップショットにない場合も不明のまま配信を続け、過去に投稿していない証拠とはみなさない。
      let cwd = cwdBySession.get(sessionId);
      if (cwd === undefined) {
        try {
          const snapshot = await listPrBindings();
          cwd = snapshot.bindings.find(
            (binding) => binding.sessionId === sessionId,
          )?.workspaceCwd;
        } catch {
          return new Set<string>();
        }
        if (cwd === undefined) return new Set<string>();
      }
      let res: Response | undefined;
      try {
        res = await client.requestRest(
          `/sessions/${encodeURIComponent(sessionId)}/posted-comments?workspaceCwd=${encodeURIComponent(cwd)}`,
          { signal: requestSignal() },
        );
        if (!res.ok) {
          noteAttributionFailure(`HTTP ${res.status}`);
          return new Set<string>();
        }
        const body = (await res.json()) as { ids?: unknown };
        const ids = new Set<string>();
        if (Array.isArray(body.ids)) {
          for (const id of body.ids) {
            if (typeof id === 'string') ids.add(id);
          }
        }
        attributionFailureStreak = 0;
        return ids;
      } catch (err) {
        noteAttributionFailure(
          (err instanceof Error ? err.message : String(err)).slice(0, 200),
        );
        return new Set<string>();
      } finally {
        if (res) await discardBody(res);
      }
    },
  };
}

// 【補足】ブリッジ（DaemonChannelBridge）のうち、チャネルに公開してよいメソッドだけを持つファサード
// （Facade パターン）を作る。btw（作業中の割り込み質問）とシェルコマンド実行は、デーモンがその機能に
// 対応していると capabilities で確認できたときだけ公開する。他の任意メソッドもブリッジが実装している場合のみ写す。
// `.bind(bridge)` は this を元のブリッジに固定するため（JS ではメソッドを取り出すと this が失われる）。
export function createDaemonChannelBridgeFacade(
  bridge: ChannelAgentBridge,
  opts: { exposeBtw: boolean; exposeShellCommand: boolean },
): ChannelAgentBridge {
  const facade: ChannelAgentBridge = {
    get availableCommands() {
      return bridge.availableCommands;
    },
    on: bridge.on.bind(bridge),
    off: bridge.off.bind(bridge),
    newSession: bridge.newSession.bind(bridge),
    loadSession: bridge.loadSession.bind(bridge),
    prompt: bridge.prompt.bind(bridge),
    cancelSession: bridge.cancelSession.bind(bridge),
  };

  if (opts.exposeBtw && bridge.btw) {
    facade.btw = bridge.btw.bind(bridge);
  }

  if (bridge.respondToPermission) {
    facade.respondToPermission = bridge.respondToPermission.bind(bridge);
  }

  if (bridge.discardSession) {
    facade.discardSession = bridge.discardSession.bind(bridge);
  }

  if (bridge.deleteSessionData) {
    facade.deleteSessionData = bridge.deleteSessionData.bind(bridge);
  }

  if (bridge.getAvailableCommands) {
    facade.getAvailableCommands = bridge.getAvailableCommands.bind(bridge);
  }

  if (opts.exposeShellCommand && bridge.shellCommand) {
    facade.shellCommand = bridge.shellCommand.bind(bridge);
  }

  if (bridge.listSessions) {
    facade.listSessions = bridge.listSessions.bind(bridge);
  }

  if (bridge.resetWorktreeSession) {
    facade.resetWorktreeSession = bridge.resetWorktreeSession.bind(bridge);
  }

  if (bridge.registerChannelLoopToolHandler) {
    facade.registerChannelLoopToolHandler =
      bridge.registerChannelLoopToolHandler.bind(bridge);
  }

  if (bridge.registerChannelTool) {
    facade.registerChannelTool = bridge.registerChannelTool.bind(bridge);
  }

  return facade;
}

// 【補足】デーモン SDK を動的 import で読み込む。`as unknown as` は型を強制変換する二段キャスト
// （SDK の実際の型と *Like 型の差異をコンパイラーに無視させる）。
async function loadDaemonSdk(): Promise<DaemonSdkLike> {
  return (await import('@qwen-code/sdk/daemon')) as unknown as DaemonSdkLike;
}

// 【補足】起動対象のチャネル名を決める。selection.mode が 'all' なら設定済みの全チャネル、
// そうでなければ指定された名前（存在しなければエラー）。
function selectedChannelNames(
  channelsConfig: Record<string, unknown>,
  selection: ServeChannelSelection,
): string[] {
  const names =
    selection.mode === 'all' ? Object.keys(channelsConfig) : selection.names;
  if (names.length === 0) {
    throw new Error('No channels configured in settings.json.');
  }
  for (const name of names) {
    if (!channelsConfig[name]) {
      throw new Error(`Channel "${name}" not found in settings.`);
    }
  }
  return names;
}

// 【補足】各チャネルの cwd がデーモン（このワーカー）のワークスペースと一致することを要求する。
// 別ワークスペースのチャネルを動かすと、信頼境界（trust）や設定の範囲を越えてしまうため【推測】。
function validateChannelWorkspaces(
  parsed: ParsedChannel[],
  daemonWorkspace: string,
): void {
  for (const { name, config } of parsed) {
    const channelWorkspace = canonicalizeWorkspace(config.cwd);
    if (channelWorkspace !== daemonWorkspace) {
      throw new Error(
        `Channel "${name}" cwd "${channelWorkspace}" must use daemon workspace "${daemonWorkspace}".`,
      );
    }
  }
}

// 【補足】デーモンの URL は http(s) で、ループバック（127.0.0.1 / localhost 等）か、このマシン自身の
// インターフェースのアドレスに限る。環境変数を細工されてもトークンを外部ホストへ送らないための防御。
function validateDaemonWorkerUrl(daemonUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(daemonUrl);
  } catch {
    throw new Error(`${QWEN_DAEMON_URL_ENV} must be a valid URL.`);
  }
  // A daemon bound to a concrete interface (`--hostname 192.168.1.100`)
  // listens on that socket ONLY — loopback is not bound, so rewriting the
  // URL to `127.0.0.1` would trade this rejection for `ECONNREFUSED`. The
  // worker dials the bound address itself, and an own-interface address
  // keeps the daemon token on this host exactly as loopback does, which is
  // the property this rule protects; anything else (a routable third-party
  // host, a DNS name we would have to resolve to find out) stays refused.
  // --hostname 192.168.1.100 のように特定のインターフェースへバインドしたデーモンはそのソケットだけで待ち受け、ループバックにはバインドしない。
  // そのため URL を 127.0.0.1 に書き換えても、この拒否が ECONNREFUSED に変わるだけになる。
  // ワーカーがホスト自身のバインド先に直接接続すれば、ループバックと同じくデーモントークンをホスト内に保てる。
  // 第三者のホストや DNS 解決を必要とする名前は引き続き許可しない。
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `${QWEN_DAEMON_URL_ENV} must use an http(s) loopback URL or a ` +
        `literal address of one of this machine's interfaces.`,
    );
  }
  if (isLoopbackBind(parsed.hostname)) return;
  if (!isOwnInterfaceAddress(parsed.hostname)) {
    throw new Error(
      `${QWEN_DAEMON_URL_ENV} must use an http(s) loopback URL or a ` +
        `literal address of one of this machine's interfaces.`,
    );
  }
}

function startupAbortError(): Error {
  return new Error('Daemon worker startup aborted.');
}

// 【補足】任意の Promise（または値）を startupSignal で中断可能にするラッパー。シグナルが先に abort されたら
// 元の処理の完了を待たずに reject する（元の処理自体は止まらない点に注意）。finally でリスナーを外し、
// リークを防ぐ。ジェネリクス <T> で元の戻り値の型をそのまま保つ。
async function abortableStartup<T>(
  value: T | Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const promise = Promise.resolve(value);
  if (!signal) return await promise;
  if (signal.aborted) throw startupAbortError();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(startupAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

function throwIfStartupAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw startupAbortError();
  }
}

// 【補足】チャネル接続時に投げられた「何か」（Error とは限らない）から安全にメッセージ/コードを取り出す。
// Reflect.get はゲッターが例外を投げる悪意ある/壊れたオブジェクトもあり得るので try で囲む。
function readConnectErrorMessage(error: unknown): string {
  if (
    (typeof error === 'object' && error !== null) ||
    typeof error === 'function'
  ) {
    try {
      const message = Reflect.get(error, 'message');
      if (typeof message === 'string' && message.length > 0) {
        return message;
      }
    } catch {
      return 'Channel connection failed.';
    }
  }
  try {
    const message = String(error);
    return message.length > 0 ? message : 'Channel connection failed.';
  } catch {
    return 'Channel connection failed.';
  }
}

function readConnectErrorCode(error: unknown): string | undefined {
  if (
    !(
      (typeof error === 'object' && error !== null) ||
      typeof error === 'function'
    )
  ) {
    return undefined;
  }
  try {
    const code = Reflect.get(error, 'code');
    if (typeof code === 'string') {
      return code.trim().length > 0 ? code : undefined;
    }
    return typeof code === 'number' && Number.isFinite(code)
      ? String(code)
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】ワーカー起動処理の本体。処理の流れ:
//   1. デーモン URL を検証し、SDK を読み込んで DaemonClient を作り、capabilities を取得
//   2. 担当ワークスペースを確定（複数ワークスペース対応デーモンなら登録済みかつ信頼済みであることを確認）
//   3. 拡張機能のチャネルプラグイン読み込み、設定（settings.json）読み込み、チャネル設定の解析・検証
//   4. ループ（cron）ストアの準備。multiSession のチャネルに有効なループがあれば起動を拒否
//   5. DaemonChannelBridge（デーモンのセッションと話すブリッジ）と SessionRouter（会話→セッションの対応表）を作成し、
//      保存済みのルートを復元
//   6. 各チャネルを createChannel で生成し、ツール呼び出し・権限確認などの中継を登録してから connect
//      （一部失敗しても他は続行し、失敗は reportStartup で親に報告。全滅ならエラー）
//   7. ループスケジューラを開始し、sendReady で親に通知してハンドルを返す
// 途中で例外が起きたら catch で作りかけのチャネル・ブリッジ・ルーターを片付けてから再スローする。
export async function runChannelDaemonWorker(
  opts: RunChannelDaemonWorkerOptions,
): Promise<ChannelDaemonWorkerHandle> {
  validateDaemonWorkerUrl(opts.daemonUrl);
  const startupSignal = opts.startupSignal;
  const sdk = await abortableStartup(
    (opts.loadDaemonSdk ?? loadDaemonSdk)(),
    startupSignal,
  );
  const client = new sdk.DaemonClient({
    baseUrl: opts.daemonUrl,
    ...(opts.daemonToken ? { token: opts.daemonToken } : {}),
  });
  const capabilities = await abortableStartup(
    client.capabilities(),
    startupSignal,
  );
  const requestedWorkspace = canonicalizeWorkspace(opts.workspace);
  let daemonWorkspace: string;
  if (capabilities.workspaces && capabilities.workspaces.length > 1) {
    // Multi-workspace daemon: the worker must target one of the registered
    // workspaces (matched on canonical cwd), and that workspace must be trusted
    // before it can create sessions.
    // 複数ワークスペースのデーモンでは、ワーカーの対象は正規化した cwd が一致する登録済みワークスペースでなければならず、セッションを作る前にそのワークスペースが信頼されていることも確認する。
    const match = capabilities.workspaces.find(
      (workspace) =>
        canonicalizeWorkspace(workspace.cwd) === requestedWorkspace,
    );
    if (!match) {
      throw new Error(
        `Worker workspace "${requestedWorkspace}" is not registered on the daemon.`,
      );
    }
    if (!match.trusted) {
      throw new Error(
        `Worker workspace "${requestedWorkspace}" is not trusted; channels cannot run there.`,
      );
    }
    daemonWorkspace = requestedWorkspace;
  } else {
    // Legacy single-workspace daemon: validate against the primary workspace.
    // 旧式の単一ワークスペースのデーモンでは主ワークスペースに対して検証する。
    daemonWorkspace = canonicalizeWorkspace(
      capabilities.workspaceCwd ?? opts.workspace,
    );
    if (requestedWorkspace !== daemonWorkspace) {
      throw new Error(
        `Daemon workspace "${daemonWorkspace}" does not match worker workspace "${requestedWorkspace}".`,
      );
    }
  }

  await abortableStartup(loadChannelsFromExtensions(), startupSignal);
  const settings = loadSettings(daemonWorkspace, {
    skipLoadEnvironment: true,
  });
  throwIfStartupAborted(startupSignal);
  const proxy = resolveProxyUrl(
    undefined,
    settings.merged.proxy as string | undefined,
  );
  const locale = resolveChannelLocale(settings.merged.general?.language);
  const displayLanguage = resolveLanguage(
    resolveLanguageSetting(
      settings.merged.general?.language as string | undefined,
    ),
  );
  const channelsConfig = loadChannelsConfig(daemonWorkspace, settings);
  const names = selectedChannelNames(channelsConfig, opts.selection);
  const parsed = await abortableStartup(
    parseConfiguredChannels(channelsConfig, names, {
      defaultCwd: daemonWorkspace,
    }),
    startupSignal,
  );
  validateChannelWorkspaces(parsed, daemonWorkspace);
  const modelServiceId = selectFirstModel(parsed, 'Daemon worker');
  const observedContacts = new ObservedChannelContactStore(
    daemonObservedContactsPath(daemonWorkspace),
  );
  const loopStore = isChannelCronEnabled(settings)
    ? new ChannelLoopStore({
        filePath: daemonChannelLoopPath(daemonWorkspace),
      })
    : undefined;
  const loopController = loopStore
    ? createChannelLoopController(loopStore)
    : undefined;
  if (loopStore) {
    const multiSessionChannels = new Set(
      parsed
        .filter(({ config }) => config.multiSession)
        .map(({ name }) => name),
    );
    if (multiSessionChannels.size > 0) {
      const loops = await abortableStartup(loopStore.list(), startupSignal);
      const conflicting = loops.find(
        (loop) => loop.enabled && multiSessionChannels.has(loop.channelName),
      );
      if (conflicting) {
        throw new Error(
          `Channel "${conflicting.channelName}" cannot enable multiSession while it has an enabled Channel loop. Disable the loop first.`,
        );
      }
    }
  }

  const bridge = new DaemonChannelBridge({
    cwd: daemonWorkspace,
    sessionFactory: createDaemonSessionFactory({
      client,
      DaemonSessionClient: sdk.DaemonSessionClient,
      clientId: `qwen-channel-worker:${process.pid}`,
    }),
    sessionAttachments: capabilities.features.includes(
      SESSION_ATTACHMENTS_FEATURE,
    ),
    sessionPermissionVote: capabilities.features.includes(
      SESSION_PERMISSION_VOTE_FEATURE,
    ),
    sessionWorktreePersistence: capabilities.features.includes(
      SESSION_WORKTREE_PERSISTENCE_FEATURE,
    ),
    sessionWorktreeReset: capabilities.features.includes(
      SESSION_WORKTREE_RESET_FEATURE,
    ),
    ...(opts.promptAuthorization
      ? { promptAuthorization: opts.promptAuthorization }
      : {}),
    deleteSessionData: async (sessionId) => {
      const workspaceClient = client.workspaceByCwd?.(daemonWorkspace);
      if (!workspaceClient) {
        throw new Error('Daemon SDK does not support session data deletion.');
      }
      const result = await workspaceClient.deleteSessionsData([sessionId]);
      if (
        !result.removed.includes(sessionId) &&
        !result.notFound.includes(sessionId)
      ) {
        const detail = result.errors.find(
          (entry) => entry.sessionId === sessionId,
        )?.error;
        throw new Error(detail ?? `Session ${sessionId} was not deleted.`);
      }
    },
    ...(modelServiceId ? { modelServiceId } : {}),
    ...(opts.channelLoopMcpHost
      ? { channelLoopMcpHost: opts.channelLoopMcpHost }
      : {}),
  });

  const channels = new Map<string, ChannelBase>();
  const connected: string[] = [];
  let scheduler: ChannelLoopScheduler | undefined;
  let connectFailureCount = 0;
  const diagnosticRedaction = {
    ...(opts.daemonToken ? { daemonToken: opts.daemonToken } : {}),
    workerEnv: process.env,
  };
  let router: SessionRouter | undefined;
  try {
    await abortableStartup(bridge.start(), startupSignal);
    const bridgeFacade = createDaemonChannelBridgeFacade(bridge, {
      exposeBtw: capabilities.features.includes(SESSION_BTW_FEATURE),
      exposeShellCommand: capabilities.features.includes(
        SESSION_SHELL_COMMAND_FEATURE,
      ),
    });
    const boundSessions = createBoundSessionsAccessor(
      client,
      async (sessionId, workspaceCwd) => {
        // Same restore path the channel bridge uses for its own dormant
        // sessions. The restore mints a client registration; return its
        // release so the accessor can detach once the retried prompt
        // settles — a non-empty registration blocks the daemon's
        // prompt-settled idle close and would pin the session live until
        // the TTL reaper (or forever with the reaper disabled).
        // チャネルブリッジが自身の休止セッションに使うのと同じ復元経路。
        // 復元時にクライアント登録が発行されるので、その解放処理を返し、再試行のプロンプトが確定したら切り離す。
        // 登録を残すとターン確定後もアイドル終了できず、TTL による回収まで稼働し続ける。
        // 回収を無効にしていれば終了しない。
        try {
          const restored = await sdk.DaemonSessionClient.resume(
            client,
            sessionId,
            { workspaceCwd, sessionScope: 'thread' },
            `qwen-channel-worker:${process.pid}`,
          );
          return restored.detach?.bind(restored);
        } catch (err) {
          const status = (err as { status?: unknown }).status;
          const code = (err as { body?: { code?: unknown } }).body?.code;
          // A missing session (404) is gone. An archived session is not
          // restorable either (409 session_archived) and is excluded from
          // the candidate set by contract, so it takes the same fallback.
          // A superseded session (409 worktree_session_superseded) is never
          // restored again — the worktree reset severed it permanently. The
          // interrupted-worktree shapes (409 worktree_marker_missing /
          // worktree_reset_interrupted) do not converge under a RESUME retry
          // — the repair is a worktree-reset retry — so deferring them would
          // dead-letter after the horizon without ever falling back. All of
          // them are gone for delivery purposes, not retry-later backpressure.
          // 存在しないセッションは 404 で消滅扱いとなる。
          // アーカイブ済み（409 session_archived）も復元対象外で同じ代替経路へ進む。
          // 置き換え済み（409 worktree_session_superseded）はリセットで恒久的に切り離され、二度と復元しない。
          // 中断したワークツリー（409 worktree_marker_missing、worktree_reset_interrupted）の修復にはワークツリーのリセットの再試行が必要。
          // RESUME を繰り返しても回復せず、代替経路に進む前に延期の期限を過ぎるので、これらは配信上すべて消滅として扱う。
          if (
            status === 404 ||
            (status === 409 &&
              (code === 'session_archived' ||
                code === 'worktree_session_superseded' ||
                code === 'worktree_marker_missing' ||
                code === 'worktree_reset_interrupted'))
          ) {
            throw new BoundSessionGoneError(sessionId);
          }
          // Draining/transitioning workspaces (400 workspace_mismatch,
          // 503 unavailable), restore conflicts and session limits are
          // retry-later backpressure, not delivery failures: burning the
          // attempt budget on them would silently lose the event. The
          // mutation rate limit (429) and spawn/handshake jitter (any
          // 5xx) are equally transient — a poll waking many dormant
          // sessions can hit the resume rate limit in one burst.
          // ワークスペースの終了・切り替え中（400 workspace_mismatch、503 unavailable）、復元の競合、セッション上限は後で再試行できる一時状態。
          // 失敗可能回数を消費するとイベントを黙って失う。
          // 更新回数の制限（429）やプロセス起動・接続手続きの揺らぎ（5xx）も同様で、1回のポーリングで多数の休止セッションを起こすと再開の回数制限に達する場合がある。
          if (
            status === 429 ||
            (typeof status === 'number' && status >= 500) ||
            status === 409 ||
            (status === 400 && code === 'workspace_mismatch')
          ) {
            throw new BoundSessionUnavailableError(
              sessionId,
              `wake HTTP ${String(status)} (${String(code)})`,
            );
          }
          throw err;
        }
      },
      opts.promptAuthorization,
    );
    const createdRouter = new SessionRouter(
      bridgeFacade,
      daemonWorkspace,
      'user',
      daemonSessionRoutesPath(daemonWorkspace),
      { recoveryMode: 'lazy' },
    );
    router = createdRouter;
    for (const { name, config } of parsed) {
      createdRouter.setChannelScope(name, config.sessionScope);
      createdRouter.setChannelLoopsEnabled(name, !config.multiSession);
      createdRouter.setChannelApprovalMode(name, config.approvalMode);
    }
    const restoredRoutes = createdRouter.restoreRoutes();
    writeStdoutLine(
      `[Channel] Restored ${restoredRoutes.restored} dormant route(s)` +
        (restoredRoutes.dropped > 0
          ? `; dropped ${restoredRoutes.dropped} invalid route(s)`
          : ''),
    );

    for (const { name, config } of parsed) {
      throwIfStartupAborted(startupSignal);
      channels.set(
        name,
        await abortableStartup(
          createChannel(name, config, bridgeFacade, {
            locale,
            ...(proxy ? { proxy } : {}),
            ...(displayLanguage ? { displayLanguage } : {}),
            router: createdRouter,
            boundSessions,
            stateDir: daemonChannelStateDir(daemonWorkspace, name),
            channelMemory: {
              readChannelMemory,
              getChannelMemoryRevision,
              listChannelMemoryEntries,
              addChannelMemoryEntries,
              updateChannelMemoryEntry,
              removeChannelMemoryEntries,
              clearChannelMemory,
            },
            memoryIntentClassifier: new BridgeChannelMemoryIntentClassifier(
              bridgeFacade,
              config.cwd,
            ),
            channelMemoryRecallObserver: recordChannelMemoryRecallMetrics,
            observedContacts: {
              observe: (channelName, observation) => {
                observedContacts.observe(channelName, observation);
              },
              list: () =>
                observedContacts.list({
                  freshWithinSeconds: OBSERVED_CONTACT_MAX_FRESH_WITHIN_SECONDS,
                }),
            },
            ...(loopController && !config.multiSession
              ? { loopController }
              : {}),
          }),
          startupSignal,
        ),
      );
    }
    registerToolCallDispatch(bridgeFacade, createdRouter, channels);
    registerBackgroundResponseRelay(bridgeFacade, createdRouter, channels);
    registerPermissionRelay(bridgeFacade, createdRouter, channels);
    registerSessionCleanup(bridgeFacade, createdRouter, channels);

    // 【補足】チャネルは 1 つずつ順番に接続する。失敗したチャネルは切断して数え、上限
    // （MAX_CHANNEL_STARTUP_FAILURES）までは詳細を、それを超えたら「省略した」ことだけを親に報告する。
    // 報告内容は sanitizeWorkerDiagnostic でトークン等の秘密値を伏せ字にしてから送る。
    for (const [name, channel] of channels) {
      throwIfStartupAborted(startupSignal);
      const safeName = sanitizeLogText(name, 128);
      writeStdoutLine(`[Channel] Connecting "${safeName}"...`);
      try {
        await abortableStartup(channel.connect(), startupSignal);
        connected.push(name);
        writeStdoutLine(`[Channel] "${safeName}" connected.`);
      } catch (err) {
        if (startupSignal?.aborted) {
          throw err;
        }
        const message = readConnectErrorMessage(err);
        const code = readConnectErrorCode(err);
        const safeMessage = sanitizeLogText(message, 512);
        writeStderrLine(
          `[Channel] Failed to connect "${safeName}": ${safeMessage}`,
        );
        try {
          await channel.disconnect();
        } catch {
          // best-effort
          // 可能な範囲で処理する。
        }
        connectFailureCount += 1;
        if (connectFailureCount <= MAX_CHANNEL_STARTUP_FAILURES) {
          const reportMessage =
            sanitizeWorkerDiagnostic(
              message,
              MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
              diagnosticRedaction,
            ) || 'Channel connection failed.';
          const reportCode = code
            ? sanitizeWorkerDiagnostic(
                code,
                MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
                diagnosticRedaction,
              )
            : undefined;
          await abortableStartup(
            opts.reportStartup?.({
              type: 'channel_startup_failure',
              failure: {
                channel:
                  sanitizeWorkerDiagnostic(
                    name,
                    MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
                    diagnosticRedaction,
                  ) || '<unnamed>',
                phase: 'connect',
                ...(reportCode ? { code: reportCode } : {}),
                message: reportMessage,
              },
            }),
            startupSignal,
          );
        } else if (connectFailureCount === MAX_CHANNEL_STARTUP_FAILURES + 1) {
          await abortableStartup(
            opts.reportStartup?.({
              type: 'channel_startup_failures_truncated',
            }),
            startupSignal,
          );
        }
      }
    }

    if (connected.length === 0) {
      throw new Error('No channels connected.');
    }

    if (loopStore) {
      const schedulerChannels = new Map<string, ChannelLoopRunner>();
      for (const name of connected) {
        const channel = channels.get(name)!;
        schedulerChannels.set(name, {
          runLoopPrompt: async (job, options) => {
            let jobWorkspace: string | undefined;
            try {
              jobWorkspace = canonicalizeWorkspace(job.cwd);
            } catch {
              jobWorkspace = undefined;
            }
            if (jobWorkspace !== daemonWorkspace) {
              await loopStore.disable(job.id).catch(() => false);
              writeStderrLine(
                `[Channel] Disabled loop "${sanitizeLogText(job.id, 128)}": its workspace does not match this daemon worker.`,
              );
              throw new Error(
                `Loop ${sanitizeLogText(job.id, 128)} is outside daemon workspace and was disabled.`,
              );
            }
            return channel.runLoopPrompt(job, options);
          },
        });
      }
      scheduler = new ChannelLoopScheduler({
        store: loopStore,
        channels: schedulerChannels,
        nextFireTime,
      });
      scheduler.start();
    }

    opts.sendReady?.({
      channels: connected,
      requestedChannels: parsed.map((p) => p.name),
      pid: process.pid,
    });

    return {
      channels: connected,
      async deliverChannelMessage(request: ChannelDeliveryRequest) {
        const channel = channels.get(request.channelName);
        if (!channel || !connected.includes(request.channelName)) {
          throw new ChannelDeliveryError(
            'channel_worker_unavailable',
            `Channel "${request.channelName}" is not running.`,
          );
        }
        await channel.deliverProactive(
          { channelName: request.channelName, ...request.target },
          request.text,
        );
      },
      validateWebhookTask(task: ChannelWebhookTask): void {
        const channel = channels.get(task.channelName);
        if (!channel || !connected.includes(task.channelName)) {
          throw new Error(`Channel "${task.channelName}" is not running.`);
        }
        channel.validateWebhookTask(task);
      },
      async runWebhookTask(
        task: ChannelWebhookTask,
        options?: ChannelWebhookRunOptions,
      ): Promise<void> {
        const channel = channels.get(task.channelName);
        if (!channel || !connected.includes(task.channelName)) {
          throw new Error(`Channel "${task.channelName}" is not running.`);
        }
        if (options) {
          await channel.runWebhookTask(task, options);
        } else {
          await channel.runWebhookTask(task);
        }
      },
      async close(disconnectDrainMs) {
        scheduler?.stop();
        await disconnectWorkerChannels(channels.values(), disconnectDrainMs);
        try {
          bridge.stop();
        } finally {
          createdRouter.dispose();
        }
      },
    };
  } catch (err) {
    scheduler?.stop();
    await disconnectWorkerChannels(
      channels.values(),
      WORKER_STARTUP_ROLLBACK_DRAIN_MS,
    );
    try {
      bridge.stop();
    } catch {
      // best-effort during startup rollback
      // 起動を巻き戻す間は可能な範囲で処理する。
    } finally {
      router?.dispose();
    }
    throw err;
  }
}

interface DaemonWorkerArgs {
  channel?: string[];
}

// 【補足】ワーカーは接続情報（デーモン URL・トークン・ワークスペース・プロンプト認証値）を
// コマンドライン引数ではなく環境変数で受け取る（ps コマンド等で他ユーザーに見えないようにするため【推測】）。
// 読み取った直後に scrubDaemonWorkerEnv で process.env から消し、この後起動される子プロセス
// （ツール実行のシェル等）へ秘密値が継承されないようにする。
function readRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function scrubDaemonWorkerEnv(): void {
  delete process.env[CHANNEL_DAEMON_WORKER_SENTINEL];
  delete process.env[QWEN_DAEMON_TOKEN_ENV];
  delete process.env[QWEN_DAEMON_URL_ENV];
  delete process.env[QWEN_DAEMON_WORKSPACE_ENV];
  delete process.env[QWEN_SERVER_TOKEN_ENV];
  delete process.env[EXTERNAL_TOOL_GUARD_TOKEN_ENV];
  delete process.env[MANAGED_RUNTIME_BROKER_TOKEN_ENV];
}

function readDaemonWorkerEnv(): {
  daemonToken: string | undefined;
  daemonUrl: string;
  promptAuthorization: string;
  workspace: string;
} {
  const daemonToken = process.env[QWEN_DAEMON_TOKEN_ENV];
  try {
    return {
      daemonToken,
      daemonUrl: readRequiredEnv(QWEN_DAEMON_URL_ENV),
      promptAuthorization: readRequiredEnv(CHANNEL_DAEMON_WORKER_SENTINEL),
      workspace: readRequiredEnv(QWEN_DAEMON_WORKSPACE_ENV),
    };
  } finally {
    scrubDaemonWorkerEnv();
  }
}

// 【補足】利用者が手で `qwen channel daemon-worker` を実行するのを防ぐ。supervisor が設定する
// センチネル環境変数（中身は秘密のランダム値で、"1" のような単純値は不可）と、IPC チャネル
// （process.send が存在する＝fork された子プロセス）の両方を要求する。
function assertInternalDaemonWorkerInvocation(): void {
  const sentinel = process.env[CHANNEL_DAEMON_WORKER_SENTINEL];
  if (!sentinel || sentinel === '1' || typeof process.send !== 'function') {
    scrubDaemonWorkerEnv();
    throw new Error('daemon-worker is an internal qwen serve command.');
  }
}

// 【補足】起動中のチャネル接続失敗を親へ IPC で送り、親からの ACK（受領確認）を待つ。
// 次のどれかで Promise が確定する: ACK 受信（成功）/ IPC 切断・送信失敗・中断（失敗）。
// settled フラグで二重確定を防ぎ、cleanup で登録したリスナーを必ず外す。
// subscribeMessage は既定では process の 'message' イベントを購読するが、ハンドラー側の多重配信機構に差し替えられる。
function reportStartupToSupervisor(
  message: ChannelStartupReportMessage,
  signal: AbortSignal,
  subscribeMessage: (listener: (message: unknown) => void) => () => void = (
    listener,
  ) => {
    process.on('message', listener);
    return () => process.removeListener('message', listener);
  },
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(startupAbortError());
  }
  const send = process.send;
  if (!send) {
    return Promise.reject(new Error('Channel worker IPC is unavailable.'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsubscribeMessage = () => {};
    const cleanup = () => {
      unsubscribeMessage();
      process.removeListener('disconnect', onDisconnect);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (value: unknown) => {
      if (isChannelStartupReportAckMessage(value)) {
        finish();
      }
    };
    const onDisconnect = () => {
      finish(new Error('Channel worker IPC disconnected during startup.'));
    };
    const onAbort = () => {
      finish(startupAbortError());
    };
    unsubscribeMessage = subscribeMessage(onMessage);
    process.once('disconnect', onDisconnect);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      send.call(process, message, (error: Error | null) => {
        if (error) {
          finish(new Error('Channel worker startup report failed.'));
        }
      });
    } catch {
      finish(new Error('Channel worker startup report failed.'));
    }
  });
}

// 【補足】yargs コマンド定義。describe: false でヘルプに表示しない（内部専用）。ハンドラーの流れ:
//   1. 起動完了前の SIGINT/SIGTERM/IPC 切断は startupAbortController で起動処理を中断する（2 回目は即 exit(1)）
//   2. 内部起動であることを確認し、環境変数から接続情報を読んで消去
//   3. 親からの IPC メッセージを、ループ用 MCP ホスト → その他の購読者（配信・webhook・起動 ACK）へ振り分ける
//   4. runChannelDaemonWorker で起動し、以後は heartbeat を定期送信しながら配信/webhook 要求を処理
//   5. 終了シグナルで、実行中の配信/webhook を期限付きで待ってから close し、process.exit する
export const daemonWorkerCommand: CommandModule<unknown, DaemonWorkerArgs> = {
  command: 'daemon-worker',
  describe: false,
  builder: (yargs) =>
    yargs.option('channel', {
      type: 'string',
      array: true,
      description: 'Internal daemon-managed channel selection.',
    }),
  handler: async (argv) => {
    const startupAbortController = new AbortController();
    let channelLoopMcpHost: ChannelLoopMcpWorkerHost | undefined;
    const messageSubscribers = new Set<(message: unknown) => void>();
    let onWorkerMessage: ((message: unknown) => void) | undefined;
    const subscribeMessage = (listener: (message: unknown) => void) => {
      messageSubscribers.add(listener);
      return () => messageSubscribers.delete(listener);
    };
    const disposeChannelLoopMcpHost = () => {
      if (onWorkerMessage) {
        process.removeListener('message', onWorkerMessage);
        onWorkerMessage = undefined;
      }
      messageSubscribers.clear();
      channelLoopMcpHost?.dispose();
      channelLoopMcpHost = undefined;
    };
    let pendingShutdownReason: NodeJS.Signals | 'disconnect' | undefined;
    const onEarlyShutdown = (reason: NodeJS.Signals | 'disconnect') => {
      if (pendingShutdownReason) {
        process.exit(1);
        return;
      }
      pendingShutdownReason = reason;
      startupAbortController.abort();
    };
    const onEarlyDisconnect = () => {
      if (pendingShutdownReason) {
        process.exit(1);
        return;
      }
      pendingShutdownReason = 'disconnect';
      startupAbortController.abort();
    };
    process.on('SIGINT', onEarlyShutdown);
    process.on('SIGTERM', onEarlyShutdown);
    process.once('disconnect', onEarlyDisconnect);
    const removeEarlyShutdownHandlers = () => {
      process.removeListener('SIGINT', onEarlyShutdown);
      process.removeListener('SIGTERM', onEarlyShutdown);
      process.removeListener('disconnect', onEarlyDisconnect);
    };

    try {
      assertInternalDaemonWorkerInvocation();
      const { daemonToken, daemonUrl, promptAuthorization, workspace } =
        readDaemonWorkerEnv();
      // Mirror the ACP-child self-scrub: in dev mode the supervisor spawns
      // this worker with the daemon's loader-carrying base env (the harness
      // tsx loader must reach this .ts entry), but nothing the worker spawns
      // may inherit them into another workspace. Production base envs are
      // scrubbed before the freeze, so this is a no-op there.
      // ACP の子プロセスが自分で行う除去と同じく、継承したローダー設定を取り除く。
      // 開発モードでは監視プロセス（supervisor）が、ローダー設定を含むデーモンの基底環境でこのワーカーを起動する（ハーネスの tsx ローダーがこの .ts エントリーに届く必要があるため）。
      // しかしワーカーが起動する子プロセスがそれを継承して別のワークスペースへ持ち込んではならない。
      // 本番の基底環境は固定（freeze）前に除去済みなので、本番ではここは何もしない。
      scrubAndReportInheritedLoaderEnv(
        process.env,
        'qwen channel daemon-worker',
        'channel daemon worker',
      );
      const send = process.send!;
      channelLoopMcpHost = new ChannelLoopMcpWorkerHost((message, callback) =>
        send.call(process, message, callback ?? (() => {})),
      );
      onWorkerMessage = (message: unknown) => {
        if (channelLoopMcpHost?.handleMessage(message)) return;
        for (const subscriber of [...messageSubscribers]) {
          subscriber(message);
        }
      };
      process.on('message', onWorkerMessage);
      const selection = normalizeServeChannelSelection(argv.channel);
      if (!selection) {
        throw new Error('--channel is required.');
      }
      const handle = await runChannelDaemonWorker({
        daemonUrl,
        daemonToken,
        promptAuthorization,
        workspace,
        selection,
        startupSignal: startupAbortController.signal,
        reportStartup: (message) =>
          reportStartupToSupervisor(
            message,
            startupAbortController.signal,
            subscribeMessage,
          ),
        channelLoopMcpHost,
        sendReady: (ready) => {
          process.send?.({ type: 'ready', ...ready });
        },
      });
      removeEarlyShutdownHandlers();

      let heartbeatTimer: NodeJS.Timeout | undefined;
      const sendWebhookTaskResult = (
        id: string,
        result:
          | { ok: true }
          | {
              ok: false;
              code: ChannelWebhookEnqueueErrorCode;
              error: string;
            },
      ) => {
        try {
          process.send?.({
            type: 'webhook_task_result',
            id,
            ...result,
          });
        } catch {
          // Supervisor will time out if the IPC channel is already closed.
          // IPC チャネルがすでに閉じていれば監視プロセスはタイムアウトする。
        }
      };
      const sendChannelDeliveryResult = (
        id: string,
        result:
          | { ok: true }
          | {
              ok: false;
              code: ChannelDeliveryErrorCode;
              error: string;
            },
      ) => {
        try {
          process.send?.({
            type: 'channel_delivery_result',
            id,
            ...result,
          });
        } catch {
          // The supervisor times out if the IPC channel is already closed.
          // IPC チャネルがすでに閉じていれば監視プロセスはタイムアウトする。
        }
      };
      // 【補足】親から来る要求は 2 種類:
      //   - channel delivery: チャネルへの能動送信（期限切れ・同時実行数超過なら即エラー応答、成功/失敗は完了後に応答）
      //   - webhook task: 検証してすぐ受理（ok）を返し、実行はバックグラウンド（最大 5 分）。失敗はログのみ
      // 実行中の Promise を Map で追跡し、終了時の drain（完了待ち）に使う。
      const activeWebhookTasks = new Map<string, Promise<void>>();
      const activeChannelDeliveries = new Map<string, Promise<void>>();
      const onMessage = (message: unknown) => {
        if (isChannelDeliveryMessage(message)) {
          if (message.expiresAt <= Date.now()) {
            sendChannelDeliveryResult(message.id, {
              ok: false,
              code: 'channel_delivery_timeout',
              error: 'Channel delivery IPC timed out.',
            });
            return;
          }
          if (
            activeChannelDeliveries.size >= MAX_CHANNEL_DELIVERIES_IN_FLIGHT
          ) {
            sendChannelDeliveryResult(message.id, {
              ok: false,
              code: 'channel_delivery_queue_full',
              error: 'Channel delivery queue is full.',
            });
            return;
          }
          const deliveryId = message.id;
          const delivery = handle
            .deliverChannelMessage(message.request)
            .then(() => {
              sendChannelDeliveryResult(deliveryId, { ok: true });
            })
            .catch((error: unknown) => {
              sendChannelDeliveryResult(deliveryId, {
                ok: false,
                code: classifyChannelDeliveryError(error),
                error: sanitizeWorkerDiagnostic(
                  error instanceof Error ? error.message : String(error),
                  512,
                  {
                    ...(daemonToken ? { daemonToken } : {}),
                    workerEnv: process.env,
                  },
                ),
              });
            })
            .finally(() => {
              activeChannelDeliveries.delete(deliveryId);
            });
          activeChannelDeliveries.set(deliveryId, delivery);
          return;
        }
        if (!isChannelWebhookTaskMessage(message)) return;
        if (message.expiresAt <= Date.now()) {
          sendWebhookTaskResult(message.id, {
            ok: false,
            code: 'channel_webhook_enqueue_timeout',
            error: 'Channel webhook task IPC timed out.',
          });
          return;
        }
        try {
          handle.validateWebhookTask(message.task);
        } catch (err) {
          sendWebhookTaskResult(message.id, {
            ok: false,
            code: classifyWebhookTaskValidationError(err),
            error: sanitizeLogText(
              err instanceof Error ? err.message : String(err),
              512,
            ),
          });
          return;
        }
        if (activeWebhookTasks.size >= MAX_ACTIVE_WEBHOOK_TASKS) {
          sendWebhookTaskResult(message.id, {
            ok: false,
            code: 'channel_webhook_queue_full',
            error: 'Channel webhook task queue is full.',
          });
          return;
        }
        const taskId = message.id;
        const task = message.task;
        const safeId = sanitizeLogText(taskId, 128);
        const safeChannel = sanitizeLogText(task.channelName, 128);
        const safeSource = sanitizeLogText(task.source, 128);
        sendWebhookTaskResult(message.id, { ok: true });
        const taskPromise = handle
          .runWebhookTask(task, { timeoutMs: 5 * 60_000 })
          .catch((err: unknown) => {
            const safeMessage = sanitizeLogText(
              err instanceof Error ? err.message : String(err),
              512,
            );
            writeStderrLine(
              `[Channel] webhook task failed ` +
                `(id=${safeId}, channel=${safeChannel}, source=${safeSource}): ` +
                safeMessage,
            );
          })
          .finally(() => {
            activeWebhookTasks.delete(taskId);
          });
        activeWebhookTasks.set(taskId, taskPromise);
      };
      const clearHeartbeat = () => {
        if (!heartbeatTimer) return;
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      };
      heartbeatTimer = setInterval(() => {
        try {
          process.send?.({
            type: 'heartbeat',
            pid: process.pid,
            at: new Date().toISOString(),
          });
        } catch {
          clearHeartbeat();
        }
      }, CHANNEL_WORKER_HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref();
      const unsubscribeMessage = subscribeMessage(onMessage);

      // 【補足】`let finish!: () => void` の `!` は確定代入アサーション（definite assignment assertion）。
      // 直後の new Promise のコールバック内で代入されることをコンパイラーに伝える。finished は
      // shutdown 完了まで待つための Promise（外から resolve できる「Deferred」パターン）。
      let shuttingDown = false;
      let exitCode = 0;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const shutdown = async (reason: NodeJS.Signals | 'disconnect') => {
        if (shuttingDown) {
          process.exit(1);
        } else {
          shuttingDown = true;
          const shutdownDeadline =
            Date.now() + WORKER_CHANNEL_DISCONNECT_DRAIN_MS;
          clearHeartbeat();
          unsubscribeMessage();
          try {
            const deliveryCount = activeChannelDeliveries.size;
            const webhookCount = activeWebhookTasks.size;
            if (deliveryCount > 0) {
              writeStderrLine(
                `[Channel] shutdown: draining ${deliveryCount} channel delivery task(s)...`,
              );
            }
            if (webhookCount > 0) {
              writeStderrLine(
                `[Channel] shutdown: draining ${webhookCount} webhook task(s)...`,
              );
            }
            if (deliveryCount > 0 || webhookCount > 0) {
              await Promise.race([
                Promise.allSettled([
                  ...activeChannelDeliveries.values(),
                  ...activeWebhookTasks.values(),
                ]),
                new Promise<void>((resolve) => {
                  const timer = setTimeout(
                    resolve,
                    Math.max(0, shutdownDeadline - Date.now()),
                  );
                  timer.unref();
                }),
              ]);
            }
            await handle.close(Math.max(0, shutdownDeadline - Date.now()));
          } catch (err) {
            exitCode = 1;
            const safeReason = sanitizeLogText(reason, 128);
            const safeMessage = sanitizeLogText(
              err instanceof Error ? err.message : String(err),
              512,
            );
            writeStderrLine(
              `[Channel] daemon worker failed to shut down after ${safeReason}: ${safeMessage}`,
            );
          } finally {
            clearHeartbeat();
            disposeChannelLoopMcpHost();
            finish();
          }
        }
      };
      const onDisconnect = () => {
        void shutdown('disconnect');
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      process.once('disconnect', onDisconnect);
      if (pendingShutdownReason) {
        void shutdown(pendingShutdownReason);
      }
      await finished;
      clearHeartbeat();
      unsubscribeMessage();
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
      process.removeListener('disconnect', onDisconnect);
      process.exit(exitCode);
    } catch (err) {
      removeEarlyShutdownHandlers();
      disposeChannelLoopMcpHost();
      const safeMessage = sanitizeLogText(
        err instanceof Error ? err.message : String(err),
        512,
      );
      writeStderrLine(`[Channel] daemon worker failed: ${safeMessage}`);
      process.exit(1);
    }
  },
};

// 【補足】webhook タスク検証エラーのメッセージ文字列を、親へ返す安定したエラーコードに分類する。
// メッセージ文字列で判定しているため、channel-base 側の文言を変えるとここも合わせて直す必要がある。
function classifyWebhookTaskValidationError(
  error: unknown,
): ChannelWebhookEnqueueErrorCode {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message === 'Webhook tasks require unattended approval mode.' ||
    message ===
      'Webhook tasks are not supported when sessionScope is single.' ||
    message === 'Channel does not support proactive webhook messages.' ||
    message ===
      'Channel does not support proactive webhook messages for this chat target.'
  ) {
    return 'channel_webhook_target_unavailable';
  }
  if (
    message.startsWith('Unknown webhook source "') ||
    message.startsWith('Unknown webhook target "') ||
    message.startsWith('Webhook task belongs to ')
  ) {
    return 'channel_webhook_invalid_task';
  }
  if (/^Channel ".+" is not running\.$/u.test(message)) {
    return 'channel_worker_unavailable';
  }
  return 'channel_webhook_enqueue_failed';
}

// 【補足】能動送信エラーを分類する。プラットフォームが恒久的に拒否した（permanent）場合は rejected、
// それ以外は failed（再試行の余地あり）とする。
function classifyChannelDeliveryError(
  error: unknown,
): ChannelDeliveryErrorCode {
  if (isChannelDeliveryError(error)) {
    return error.code;
  }
  if (
    isChannelProactiveDeliveryError(error) &&
    error.disposition === 'permanent'
  ) {
    return 'channel_delivery_rejected';
  }
  return 'channel_delivery_failed';
}
