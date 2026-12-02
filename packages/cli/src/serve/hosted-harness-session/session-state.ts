/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness プロファイル（`qwen serve` をマネージドランタイムの
// 実行ノードとして動かすモード）で、全ルートモジュールが共有するセッション状態の「型」だけを定義する。
// 実行コードは無く、すべて `import type`（コンパイル後に消える型専用 import。Java の import と違い
// 実行時の依存を作らない）で他モジュールの型を参照している。
//   - HostedSession: 常駐中 1 セッションの全状態（packages/cli/src/serve/hosted-harness-session.ts の
//     sessions Map の値）。session-open.ts が生成し、turn.ts / interaction-routes.ts / lifecycle-routes.ts /
//     session-suspension.ts などが読み書きする。
//   - HostedHarnessSessionOptions: registerHostedHarnessSessionRoutes() に渡す調整用オプション。
//   - HostedSessionOpenings / HostedSuspensionStats: オープン処理中の集合と、アイドル停止の統計。
// フィールドの大半は `?`（オプショナル。Java の null 許容フィールドに近いが、未設定 = undefined）で、
// プロファイル（workspace / mcp など）や機能の有効/無効によって設定されたりされなかったりする。
import type { parseBridgeManagedSessionStore } from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  HostedHarnessPlacement,
  HostedHarnessReleaseReceipt,
} from '@qwen-code/qwen-code-core/managed-runtime/hosted-harness-release.js';
import type {
  HttpManagedSessionStores,
  HttpToolPublicationOwner,
  ManagedSessionLifecycleAuthority,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { PublicChildModelRoute } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import type {
  ManagedExtensionApplyCommand,
  ManagedExtensionEffectiveBundle,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { DaemonLogger } from '../daemon-logger.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import type { HostedActionParkRefusal } from '../hosted-action-parking.js';
import type { HostedAgentDefinition } from '../hosted-agent-definition.js';
import type { HostedAutomationSession } from '../hosted-automation-session.js';
import type { HostedChannelSession } from '../hosted-channel-session.js';
import type { HostedChildAgentSession } from '../hosted-child-agent-session.js';
import type { HostedChildRunSession } from '../hosted-child-run-session.js';
import type { HostedClientFilesSession } from '../hosted-client-files-session.js';
import type { HostedContextCompression } from '../hosted-context-compression.js';
import type { HostedCronSession } from '../hosted-cron-session.js';
import type { HostedChildExtensionAgent } from '../hosted-extension-agent.js';
import type {
  HostedExtensionPackage,
  HostedExtensionSession,
} from '../hosted-extension-session.js';
import type { HostedHookSession } from '../hosted-hook-session.js';
import type {
  HostedLoopClassifier,
  HostedLoopSession,
} from '../hosted-loop-session.js';
import type {
  HOSTED_MCP_PROFILE,
  HostedMcpSession,
} from '../hosted-mcp-session.js';
import type { HostedMemorySession } from '../hosted-memory-session.js';
import type { HostedModelConfigReader } from '../hosted-model-config.js';
import type { HostedMonitorSession } from '../hosted-monitor-session.js';
import type { HostedMonitorWakeScheduler } from '../hosted-monitor-wake.js';
import type { HostedSessionCommandSession } from '../hosted-session-command-session.js';
import type { HostedSessionMessageSession } from '../hosted-session-message-session.js';
import type { SessionSuspension } from '../hosted-session-suspension.js';
import type { HostedSkillCatalog } from '../hosted-skill-catalog.js';
import type { HostedTeamSession } from '../hosted-team-session.js';
import type {
  HostedApprovalSettings,
  HostedApprovalWaiters,
} from '../hosted-tool-approval.js';
import type { HostedCleanupHold } from '../hosted-turn-cleanup.js';
import type {
  HostedShellTurnOptions,
  HostedWorkspaceToolProfile,
} from '../hosted-workspace-tool-turn.js';
import type { HostedEventIngest } from './event-ingest.js';

// 【補足】常駐（resident）セッション 1 件分の状態。Java でいえば可変フィールドだらけの
// セッション Bean に相当し、各ルートハンドラが直接フィールドを書き換えて状態遷移させる。
// 主なグループ:
//   1. 所有・配置: placement / poolAccepting / suspension / ownershipRelease / streamOwner
//   2. 定義・設定: managed（マネージドセッション本体）、definition / agentDefinition / modelConfig /
//      memory / skills / extensions*
//   3. ターン実行: active（実行中ターン）/ admissions（受理済みプロンプト）/ blocked / recovery*
//   4. 各種サブシステム: shell / mcp / hooks / monitors / automations / loops / crons / channels / teams 等
//   5. ライフサイクル・後始末: lifecycle* / cleanup* / runtimeLease* / heldRuntimeTurns
export interface HostedSession {
  // 【補足】ホスト側（プール）上の配置情報。所有権解放の領収書（receipt）作成などに使う。
  placement?: HostedHarnessPlacement;
  // 【補足】所属プール/インスタンスが新規作業を受け付けているかを返す関数（ドレイン中なら false）。
  poolAccepting?: () => boolean;
  /**
   * The idle-suspension state shared with the route-level registry. The
   * registry entry outlives this resident when a teardown's outcome is
   * uncertain; this field is only the resident's handle to it.
   *
   * 日本語
   * ルート層のレジストリと共有するアイドル停止（idle-suspension）の状態。
   * 後始末（teardown）の結果が不確定なとき、レジストリのエントリはこの常駐セッションより長く生き残る。
   * このフィールドは常駐セッション側からそのエントリへアクセスするための参照にすぎない。
   * 【補足】実体は ../hosted-session-suspension.ts の SessionSuspension。
   * session-suspension.ts の createHostedSessionSuspension() が管理する。
   */
  suspension?: SessionSuspension;
  // 【補足】ownership:release（所有権解放）処理の進行状態。operationId で冪等性を保ち、
  // result に解放結果の Promise を保持して並行した同一要求で共有する。
  ownershipRelease?: {
    operationId: string;
    proof?: HostedHarnessReleaseReceipt['commitProof'];
    result?: Promise<HostedHarnessReleaseReceipt>;
  };
  compression?: HostedContextCompression;
  // 【補足】イベントストリームの発行者識別子（デーモンの bootId と世代 eventEpoch）。
  // SSE のイベント ID などに埋め込み、再接続時にどのブート由来のイベントかを判別する。
  streamOwner: { bootId: string; eventEpoch: string };
  // 【補足】マネージドセッション本体（イベントログの権威 authority やストアを含む）。
  // packages/core/src/managed-runtime/managed-session-assembly.ts で組み立てられる。
  managed: ManagedSession;
  storeBaseUrl: string;
  definition: Record<string, unknown> | null;
  agentDefinition?: HostedAgentDefinition;
  modelConfigDigest?: string;
  modelConfig?: HostedModelConfigReader;
  memoryStoreId?: string;
  memory?: HostedMemorySession;
  sessionSkillsRef?: ManagedSessionDurableRef;
  skills?: HostedSkillCatalog;
  baseSkills?: HostedSkillCatalog;
  extensions?: HostedExtensionSession;
  extensionBundle?: ManagedExtensionEffectiveBundle;
  extensionPackages?: readonly HostedExtensionPackage[];
  extensionContext?: string;
  publicChildExtensionAgent?: HostedChildExtensionAgent;
  initialSelection?: ManagedExtensionApplyCommand;
  extensionBootstrapPending?: boolean;
  extensionAgentPins?: ManagedExtensionApplyCommand['extensions'];
  extensionAgentTools?: readonly string[];
  extensionAgentPrompt?: string;
  clientId: string;
  cwd: string;
  // 【補足】接続中の SSE ストリームの停止関数の集合。close/suspend 時に全部呼んで切断する。
  streams: Set<() => void>;
  /** Event-ingest pushers by prompt; each also stops through `streams`. （promptId ごとのイベント取り込み（event-ingest）プッシャー。各々 `streams` 経由でも停止される。） */
  eventIngests?: Map<string, HostedEventIngest>;
  // 【補足】実行中ターン。promptId と要求内容のダイジェスト、中断用の AbortController
  // （Java の Future.cancel に近いが、協調的に中断シグナル AbortSignal を伝える仕組み）を持つ。
  // undefined ならアイドル。
  active?: { promptId: string; digest: string; abort: AbortController };
  // 【補足】ターンの締め切り（deadline）タイマー。超過時にターンを中断する。
  deadlineTimer?: NodeJS.Timeout;
  // 【補足】受理済みプロンプトの表（promptId → ダイジェストと最後のイベント ID）。
  // 同じ promptId の再送が同一内容か（冪等な再接続か、衝突か）を判定するのに使う。
  admissions: Map<string, { digest: string; lastEventId: number }>;
  // 【補足】リカバリー待ちなどで新しいターンを受け付けられない状態か。
  blocked: boolean;
  /** #13800 D4: the named store failure kept in memory once a settlement's
   * own journal write could not commit — surfaced via /session/:id/status
   * until the block clears. Only `managed_session_store_unavailable` goes
   * here; other recovery blocks keep naming themselves at the caller.
   *
   * 日本語
   * #13800 D4: ターン決着（settlement）自身のジャーナル書き込みがコミットできなかったときに
   * メモリに保持する、名前付きのストア障害理由。ブロックが解除されるまで /session/:id/status で返される。
   * ここに入るのは `managed_session_store_unavailable` だけで、他のリカバリーブロックは
   * 呼び出し側で自ら理由を名乗る。 */
  recoveryReason?: string;
  /** Original prompt parked by a Broker that has yet to adopt its Runtime. （Broker がまだ Runtime を引き取っていない、停止（park）中の元プロンプトの ID。） */
  runtimeRecoveryPromptId?: string;
  /** The one A6 block whose pre-aborted managed cancel can still settle. （事前中断されたマネージドキャンセルがまだ決着しうる、唯一の A6 ブロックの promptId。） */
  recoveryCancelPromptId?: string;
  // 【補足】ツールプロファイル。ワークスペース系プロファイルか MCP 専用プロファイルかで
  // 使えるツール群が変わる。`typeof HOSTED_MCP_PROFILE` は定数値そのものをリテラル型として使う TS 構文。
  toolProfile?: HostedWorkspaceToolProfile | typeof HOSTED_MCP_PROFILE;
  foregroundOnly?: boolean;
  publicChildAgentsVersion?: 1;
  publicChildModelRoute?: PublicChildModelRoute;
  publicChildLaunchEnabled?: boolean;
  // 【補足】ツール出力の公開（publication）モード設定。owner が出力の公開先、captureBytes が取得上限。
  publication?: { owner: HttpToolPublicationOwner; captureBytes: number };
  // 【補足】シェルツール実行用の設定（ワークスペース系プロファイルのみ）。
  shell?: HostedShellTurnOptions;
  // The record funnel of a publication-mode turn's background Shells and
  // Monitors. Captures of the detached family belong to this Session's
  // record store, never to the Runtime's publication, so the lane exists
  // in publication mode exactly like `shell` does without capture bytes.
  //
  // 日本語
  // 公開（publication）モードのターンにおける、バックグラウンド Shell と Monitor の記録の集約先（funnel）。
  // 切り離された（detached）一群の出力キャプチャは Runtime の公開物ではなく、この Session の
  // レコードストアに属する。そのため公開モードでは、キャプチャバイト無しの `shell` と同様に
  // このレーンが存在する。
  backgroundLane?: HostedShellTurnOptions;
  mcp?: HostedMcpSession;
  clientFiles?: HostedClientFilesSession;
  hooks?: HostedHookSession;
  childRuns?: HostedChildRunSession;
  monitors?: HostedMonitorSession;
  /** H6: the Session's automation definitions and runs, on every profile. （H6: この Session の自動化（automation）定義と実行。全プロファイルで有効。） */
  automations?: HostedAutomationSession;
  /** Self-paced /loop wakeups: the Session's single unfired loop input. （自己ペースの /loop 起床: この Session の、まだ発火していない唯一のループ入力。） */
  loops?: HostedLoopSession;
  /** Fixed-interval /loop: the cron trio over the internal automation routes. （固定間隔の /loop: 内部 automation ルート上に載る cron 三点セット。） */
  crons?: HostedCronSession;
  /** The active turn's permission classifier, adapted for loop arming; the
   * model turn refreshes it so a wakeup is vetted by the same classifier
   * that vets the turn's other side-effectful tools.
   *
   * 日本語
   * 実行中ターンの権限分類器（permission classifier）を、ループの起動設定（arming）用に適合させたもの。
   * モデルのターンがこれを更新するので、起床（wakeup）も、そのターンの他の副作用を持つツールを
   * 審査するのと同じ分類器で審査される。 */
  loopClassify?: HostedLoopClassifier;
  // 【補足】子エージェント（Agent ツールで起動されるサブエージェント）の管理。
  childAgents?: HostedChildAgentSession;
  /** H4d-b: the Session's messages along its lineage, beside its children. （H4d-b: 系譜（lineage）に沿ったこの Session のメッセージ。子の管理と並ぶ。） */
  messages?: HostedSessionMessageSession;
  /** H4e-b3: the Session's commands to its parent, on the same chain. （H4e-b3: 同じ連鎖上で親へ送るこの Session のコマンド。） */
  commands?: HostedSessionCommandSession;
  /** H4d-b: message operations past the closing check, which a close waits
   * out before it cancels the pending inputs.
   *
   * 日本語
   * H4d-b: close 判定を通過済みのメッセージ操作。close は未処理入力をキャンセルする前に
   * これらの完了を待つ。 */
  messageOperations?: Set<Promise<void>>;
  /** H4f × H4d-b: the Session's run was stopped; no message input of it
   * starts a turn any more.
   *
   * 日本語
   * H4f × H4d-b: この Session の実行（run）は停止済みで、以後どのメッセージ入力もターンを開始しない。 */
  messagesStopped?: boolean;
  /** H4e-b1: the lead's team funnel, beside its child orchestrator. （H4e-b1: リーダーのチーム集約口（funnel）。子オーケストレーターと並ぶ。） */
  teams?: HostedTeamSession;
  /** H4e-b3 decisions 5/9: this run's first input carried an unescaped
   * plan-mode preamble, so its tool calls admit reads only.
   *
   * 日本語
   * H4e-b3 決定 5/9: この実行の最初の入力がエスケープされていないプランモードの前置き（preamble）を
   * 含んでいたため、ツール呼び出しは読み取りのみ許可される。 */
  memberPlanMode?: boolean;
  /**
   * #13753 I2: the control plane serves child Workspaces, so the Agent
   * tool admits `isolation: "worktree"`. It describes the host, not the
   * Session: every create or load restates it and nothing persists it.
   *
   * 日本語
   * #13753 I2: コントロールプレーンが子 Workspace を提供するので、Agent ツールは
   * `isolation: "worktree"` を受け付ける。これは Session ではなくホストの性質を表すため、
   * create や load のたびに改めて指定され、永続化はされない。
   */
  childWorkspaces?: boolean;
  /**
   * #13753 I3: the control plane also serves read-only snapshots, so the
   * Agent tool admits `isolation: "snapshot"`. Like `childWorkspaces`, it
   * describes the host and counts only beside it.
   *
   * 日本語
   * #13753 I3: コントロールプレーンは読み取り専用スナップショットも提供するので、Agent ツールは
   * `isolation: "snapshot"` を受け付ける。`childWorkspaces` と同様にホストの性質を表し、
   * それと併せて指定されたときだけ意味を持つ。
   */
  childSnapshots?: boolean;
  /** Depth of this Session in its child tree; absent or 0 is the root. （子ツリー内でのこの Session の深さ。未設定または 0 ならルート。） */
  childDepth?: number;
  /** Tool-arm results answered by a turn; flushed at that turn's settle. （ターンが応答したツール起動（tool-arm）の結果。そのターンの決着時にフラッシュされる。） */
  readonly childConsumption: Set<string>;
  /** H5: the Session's channel routes and deliveries, on every profile. （H5: この Session のチャネル経路と配信。全プロファイルで有効。） */
  channels?: HostedChannelSession;
  /** Pending channel reply-plan retries; live work that blocks suspension. （保留中のチャネル返信計画のリトライ。アイドル停止を妨げる実行中の作業として扱う。） */
  replyPlanRetries?: Map<string, ReturnType<typeof setTimeout>>;
  /** One-shot flag: the first MCP readiness of this load was measured. （一度きりのフラグ: このロードで最初の MCP 準備完了時間を計測済みか。） */
  mcpReadyMeasured?: boolean;
  // 【補足】*Busy / mcpClosing / mcpRecovering は、フックや MCP の操作が進行中であることを示す
  // フラグ・カウンタ。アイドル停止の可否判定（session-suspension.ts の suspensionLiveWork()）などで参照される。
  hooksBusy?: boolean;
  mcpBusy?: boolean;
  mcpClosing?: boolean;
  mcpRecovering: number;
  // 【補足】ツール承認（approval）の設定と、承認待ちの待機者（waiters）。
  approval?: HostedApprovalSettings;
  waiters: HostedApprovalWaiters;
  // 【補足】HTTP 経由のマネージドセッションストア群と、その接続記述子（descriptor）。
  // `ReturnType<typeof f>` は関数 f の戻り値型を取り出す TS のユーティリティ型。
  stores?: HttpManagedSessionStores;
  storeDescriptor: ReturnType<typeof parseBridgeManagedSessionStore>;
  // 【補足】ライフサイクル（close / delete）の権限と進行状況。cleanup* は後始末が
  // 保留（hold）や失敗でブロックされているときの状態と再試行の Promise。
  lifecycle?: ManagedSessionLifecycleAuthority;
  lifecycleKind?: 'close' | 'delete';
  cleanupBlocked?: boolean;
  cleanupHolds?: Map<string, HostedCleanupHold>;
  cleanupRetry?: Promise<void>;
  recoveryCleanupOnly?: boolean;
  lifecycleProtocolVersion?: 1 | 2;
  /** Fetched Workspace instructions; undefined until the first fetch. （取得済みの Workspace 指示文。最初の取得までは undefined。） */
  workspaceContext?: string;
  monitorWake?: HostedMonitorWakeScheduler;
  /** The shared aftermath of a wake turn that died inside its attempt:
   * settles its run, its parked Runtime executions and the consume write,
   * retry-safe across passes. Wired where the wake pump is installed, so
   * the pump's recovery branch, its blocked retry and the reconcile route
   * all run the same one — serialized per Session behind its own guard.
   *
   * 日本語
   * 試行中に死んだ起床（wake）ターンの共通の事後処理（aftermath）。その実行、停止（park）中の
   * Runtime 実行、消費（consume）の書き込みを決着させ、複数回の実行でも安全にリトライできる。
   * 起床ポンプ（wake pump）を設置する箇所で配線されるため、ポンプのリカバリー分岐、ブロック時の
   * リトライ、reconcile ルートがすべて同じものを実行する（Session ごとに専用のガードで直列化される）。
   * 【補足】戻り値 'settled' は決着済み、'pending' はまだ決着できず再試行が必要であることを示す。 */
  wakeAftermath?: (turnId: string) => Promise<'settled' | 'pending'>;
  /** A recovery load acquired the Runtime Session for this promptId. On
   * the cancellation path, only the terminal success route and session
   * teardown hand it back; retry-inviting refusals deliberately leave it
   * owed, because a release persists RELEASED forever while a stranded
   * READY lease is re-admitted against the current checkpoint or
   * re-acquired idempotently. The continuation route keeps its #13083
   * handback discipline (a recorded follow-up).
   *
   * 日本語
   * リカバリーロードがこの promptId のために Runtime Session を取得（acquire）した。
   * キャンセル経路では、終端の成功ルートとセッションの後始末だけがこれを返却する。
   * リトライを促す拒否応答ではあえて返却を保留したままにする。返却（release）すると RELEASED が
   * 永久に永続化されてしまう一方、取り残された READY のリースは現在のチェックポイントに対して
   * 再受理されるか、冪等に再取得できるからである。継続（continuation）ルートは #13083 の
   * 返却規律（記録されたフォローアップ）を維持する。 */
  runtimeLeaseHeld?: { promptId: string; runtimeSessionId: string };
  /** Distinguishes a lease a terminal route already owes the Broker (its
   * handback was attempted and failed — retried by a settled /prompt, a
   * cancel replay, or close) from one a passive takeover merely adopted:
   * releasing an adopted lease from an unrelated route persists RELEASED
   * and wedges every later takeover on runtime_session_not_acquirable.
   *
   * 日本語
   * 終端ルートがすでに Broker へ返却する義務を負っているリース（返却を試みて失敗したもの。
   * 決着した /prompt、キャンセルの再実行、close のいずれかで再試行される）と、受動的な
   * 引き継ぎ（takeover）が単に引き取っただけのリースとを区別する。引き取っただけのリースを
   * 無関係なルートから解放すると RELEASED が永続化され、以後の引き継ぎがすべて
   * runtime_session_not_acquirable で行き詰まる。 */
  runtimeLeaseOwedByTerminalRoute?: boolean;
  /** A takeover load registered this Session with its recovered Turn still
   * owned by the client: /status reports it in flight and /prompt refuses a
   * fresh Turn until continue/cancel drives it to a terminal record. Never
   * alias this to active/blocked — both refuse the continue/cancel routes.
   *
   * 日本語
   * 引き継ぎロードが、回復したターンをまだクライアントが所有したままの状態でこの Session を
   * 登録した。continue/cancel がそれを終端レコードまで進めるまで、/status は進行中と報告し、
   * /prompt は新しいターンを拒否する。これを active/blocked で代用してはならない
   * （どちらも continue/cancel ルートを拒否してしまうため）。 */
  recoveredTurn?: string;
  /** Executions a cancel drive accepted on the Broker's terminal fence
   * alone, keyed by the recovered Turn they were counted for. A retried
   * cancel is a fresh request whose stop re-reads the Broker, and a record
   * reclaimed between attempts then certifies as already-stopped — the
   * honest unobservable outcome has to survive across attempts or the
   * retry journals a cancellation nobody witnessed. An entry clears when
   * that Turn's terminal record lands.
   *
   * 日本語
   * キャンセル処理が Broker の終端フェンス（terminal fence）だけを根拠に受け入れた実行の集合で、
   * それを数えた回復ターンをキーとする。リトライされたキャンセルは Broker を読み直す新しい要求であり、
   * 試行の合間に回収されたレコードは「既に停止済み」と認定されてしまう。そのため「観測できなかった」
   * という正直な結果を試行をまたいで保持しないと、誰も目撃していないキャンセルをリトライが
   * ジャーナルに記録してしまう。エントリはそのターンの終端レコードが書かれた時点で消える。 */
  recoveryUnobserved?: Map<string, Set<string>>;
  /** The settled Turn's file-history retirement failed after the terminal
   * record landed; the next settled /prompt or close retires it.
   *
   * 日本語
   * 終端レコードが書かれた後、決着済みターンのファイル履歴の退役（retirement）に失敗した。
   * 次に決着する /prompt または close がそれを退役させる。 */
  fileHistoryOwed?: string;
  /** #13856: two key kinds coexist in this set, both strings. The
   * in-process hold sites add promptIds of turns whose Runtime Session
   * ended held by a live background run (the designed hold — the broker
   * refused the routine release with `runtime_session_held` and stopped
   * nothing); the load additionally restores Runtime Session ids from the
   * Broker's durable hold rows (#13930 R1-2), which never passed through a
   * refused release. The Session's close drain-releases each; a later turn
   * never re-uses the id, so a held Runtime is owed exactly until the
   * close. `hostedRuntimeSessionId` is idempotent, so the close's drain
   * maps either kind back to itself.
   *
   * 日本語
   * #13856: この集合には 2 種類のキー（どちらも文字列）が混在する。
   * プロセス内の保持（hold）箇所は、生きているバックグラウンド実行によって Runtime Session が
   * 保持されたまま終わったターンの promptId を追加する（設計上の保持。Broker は通常の解放を
   * `runtime_session_held` で拒否し、何も停止しなかった）。さらにロード時には、Broker の
   * 永続的な保持行（#13930 R1-2）から Runtime Session ID を復元する（こちらは拒否された解放を
   * 経由していない）。Session の close がそれぞれを順に解放（drain-release）する。後のターンが
   * その ID を再利用することはないので、保持された Runtime はちょうど close まで返却義務が残る。
   * `hostedRuntimeSessionId` は冪等なので、close の drain はどちらの種類のキーも自分自身に写像する。 */
  readonly heldRuntimeTurns: Set<string>;
}

// 【補足】registerHostedHarnessSessionRoutes()（../hosted-harness-session.ts）に渡す調整用オプション。
// 主に server.ts から渡され、テストでは短い間隔を与えて動作を早める。
//   - idleSuspendMs: アイドルになってから停止（suspend）を試みるまでの時間
//   - suspendRetryBaseMs / suspendRetryCap: 停止失敗時のリトライ間隔の基準値と回数上限
//   - suspendReconcileMs: 結果不確定の停止を調停（reconcile）する間隔
//   - coldOpenLimit / maxSessions: 同時コールドオープン数・常駐セッション数の上限
//   - sseAdmissionCaps: SSE ストリーム受付の上限、daemonLog: デーモンのログ出力先
export interface HostedHarnessSessionOptions {
  idleSuspendMs?: number;
  suspendRetryBaseMs?: number;
  suspendRetryCap?: number;
  suspendReconcileMs?: number;
  coldOpenLimit?: number;
  maxSessions?: number;
  sseAdmissionCaps?: SseAdmissionCaps;
  daemonLog?: DaemonLogger;
}

// 【補足】進行中のセッションオープンの追跡。
//   - inFlight: 現在オープン処理中のセッション ID
//   - unresolved: オープン（主に所有権の取得）の結果が確定しなかったセッション ID
//   - reconciliations: 不確定な結果を調停中の件数
// セッション数上限の計算やインスタンスの負荷報告（openingSessions）に使われる。
export interface HostedSessionOpenings {
  inFlight: Set<string>;
  unresolved: Set<string>;
  reconciliations: number;
}

// 【補足】アイドル停止（suspension）とコールドオープンの統計カウンタ。
// session-suspension.ts / session-open.ts が加算し、HostedHarnessInstance の統計報告や
// registerHostedHarnessSessionRoutes() の戻り値 suspensionStats() から読まれる。
//   - cleanSuspensions: 正常に完了した停止の回数 / revertedAttempts: 取り消された停止試行
//   - eligibilityFailures: 停止可否の判定自体が失敗した回数 / blockedTeardowns: 後始末がブロックされた回数
//   - reconciledGates: 調停で解消したゲート数 / openBusyRefusals: 停止処理中のためオープンを拒否した回数
//   - coldOpens / coldOpenTotalMs / coldOpenStoreMs: コールドオープンの回数と所要時間（全体・ストア部分）
//   - mcpReadyMs: MCP 準備完了までの累積時間
// `Partial<Record<K, V>>` は「K の各キーを省略可能に持つオブジェクト」。Java の EnumMap に近い。
export interface HostedSuspensionStats {
  cleanSuspensions: number;
  revertedAttempts: number;
  eligibilityFailures: number;
  blockedTeardowns: number;
  reconciledGates: number;
  openBusyRefusals: number;
  coldOpens: number;
  coldOpenTotalMs: number;
  coldOpenStoreMs: number;
  mcpReadyMs: number;
  /** Per suspension attempt over a waiting Turn that could not park. （待機中ターンを停止（park）できなかった停止試行ごとの、拒否理由別の件数。） */
  parkRefusals: Partial<Record<HostedActionParkRefusal, number>>;
}
