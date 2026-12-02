/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP ブリッジ（`qwen serve` デーモンと ACP 子プロセス `qwen --acp` の
// 間を取り持つ層）で共有される型定義・定数・小さな検証関数をまとめた「型の辞書」。
// - AcpSessionBridge インターフェース: デーモンの HTTP ルート（packages/cli/src/serve/ 配下）が
//   セッション作成・プロンプト送信・権限応答・状態取得などを行うための窓口の契約。実装は
//   packages/acp-bridge/src/session-control-plane.ts（bridge.ts の createAcpSessionBridge 経由）。
// - ACP の `_meta` 拡張キー（*_META_KEY）や版番号（*_VERSION）: 子プロセスとのハンドシェイク
//   （channel-handshake.ts）や拡張通知で双方が同じ値を使うための定義。
// - parseBridgeManagedSessionStore() 等のパーサー: 外部（ブローカー/HTTP）から来た値を検証する。
// package.json の exports で `@qwen-code/acp-bridge/bridgeTypes` として公開され、index.ts からも再公開される。
// ほとんどが `import type`（型のみの import。コンパイル後の JS には残らず、実行時の依存を作らない）。
import type { BundledGeneratedUiStatus } from '@qwen-code/qwen-code-core/config/generated-ui.js';
import type { ChannelWorkflowOrigin } from '@qwen-code/qwen-code-core/utils/invocation-context.js';
import type {
  ApprovalMode,
  McpAppToolResult,
  BackgroundNotificationTurn,
  ManagedToolV2Client,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
  GoalStatus,
  SessionGroupPresetColor,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  GeneratedUiStateSnapshot,
  GeneratedUiStateWriteResult,
  TurnResultCode,
  TurnResultErrorPayload,
  SessionExternalRecordRequest,
  SessionExternalRecordResponse,
} from '@qwen-code/qwen-code-core';
import type {
  CancelNotification,
  ContentBlock,
  LoadSessionResponse,
  McpServer,
  PromptRequest,
  PromptResponse,
  RequestPermissionResponse,
  ResumeSessionResponse,
  SetSessionModelRequest,
  SetSessionModelResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type {
  BridgeEvent,
  LiveReplayMode,
  SessionReplaySnapshot,
  SubscribeOptions,
} from './eventBus.js';
import type { PermissionPolicy } from './permission.js';
import type { BridgeExecutionEngine } from './bridgeOptions.js';
import type {
  DaemonSessionArtifact,
  SessionArtifactInput,
  SessionArtifactMutationResult,
  SessionArtifactsEnvelope,
} from './sessionArtifacts.js';
import type {
  SessionAttachmentReference,
  SessionAttachmentUploadMetadata,
} from './sessionAttachments.js';
import type {
  BridgeModRowAnswer,
  ServeSessionAgentsStatus,
  ServeSessionAgentTrace,
  ServeSessionContextStatus,
  ServeSessionHooksStatus,
  ServeSessionLspStatus,
  ServeSessionResourcesStatus,
  ServeSessionSavedWorkflowStatus,
  ServeSessionSupportedCommandsStatus,
  ServeSessionTaskRuntimeStatus,
  ServeSessionTasksStatus,
  ServeSessionWorkflowTaskStatus,
  ServeWorkflowActionInput,
  ServeWorkspaceExtensionsStatus,
  ServeWorkspaceHooksStatus,
  ServeWorkspaceMcpToolsStatus,
  ServeWorkspaceMcpResourcesStatus,
  ServeWorkspaceToolsStatus,
  ServeSessionContextUsageStatus,
  ServeSessionStatsStatus,
} from './status.js';

import type {
  SessionStartupConfig,
  SessionStartupConfigApplied,
} from './session-startup-config.js';

// 【補足】会話の巻き戻し（rewind）先として選べるスナップショット 1 件の情報。
// どのプロンプト（ターン）時点か、そこからのファイル差分統計（変更ファイル数・追加/削除行数）を持つ。
export interface RewindSnapshotInfo {
  promptId: string;
  daemonPromptId?: string;
  turnIndex: number;
  timestamp: string;
  diffStats: { filesChanged: number; insertions: number; deletions: number };
}

/**
 * An ACP child's lifetime V8 old-generation high-water marks, self-reported
 * through the `workspaceResource` extMethod.
 *
 * Observational. Nothing here sizes a child, refuses a spawn, or widens
 * `limits.memory.enforced` — these exist so a future child-heap policy can be
 * judged against real workloads instead of against a refusal count that cannot
 * answer whether a child would survive a smaller ceiling.
 *
 * Every figure covers the **old generation**, the thing
 * `--max-old-space-size` actually bounds, and not `old_space` alone: a child
 * can OOM against its ceiling with `old_space` at 3 MB while
 * `large_object_space` holds everything.
 *
 * 日本語
 * ACP 子プロセスが生存期間中に記録した V8 の旧世代（old generation）ヒープ使用量の最高水位
 * （high-water mark）。`workspaceResource` 拡張メソッド（extMethod）経由で子が自己申告する。
 *
 * 観測専用。ここにある値で子プロセスのサイズを決めたり、起動を拒否したり、
 * `limits.memory.enforced` を緩めたりはしない。将来の子ヒープポリシーを、「より小さい上限で
 * 子が生き残れたか」に答えられない拒否回数ではなく、実際のワークロードに基づいて評価できるように
 * するために存在する。
 *
 * どの数値も `old_space` 単体ではなく、`--max-old-space-size` が実際に制限する **旧世代全体** を
 * 対象とする。`old_space` が 3 MB でも `large_object_space` が全部を抱えて上限に達し、
 * OOM（メモリ不足）になり得るため。
 */
export interface ChildHeapReport {
  /** High-water committed old-generation bytes. Rises with the ceiling the
   *  child was given, so read it as an upper bound on what the workload needs
   *  rather than as its requirement.
   *  （確保済み旧世代バイト数の最高水位。子に与えた上限に応じて増えるので、ワークロードの
   *  必要量そのものではなく、必要量の上界として読むこと） */
  peakOldGenerationBytes: number;
  /** High-water old-generation bytes still live after a major GC, i.e. what
   *  the workload retains. Independent of the ceiling, which is what makes it
   *  the figure able to say a child cannot fit one. An upper bound rather than
   *  an exact live set: GC entries arrive asynchronously, so allocation
   *  between the collection and the read is counted. 0 when no major GC has
   *  been observed — not a measured zero.
   *  （メジャー GC 後もまだ生存している旧世代バイト数の最高水位、つまりワークロードが保持する量。
   *  上限に依存しないため、「子がその上限に収まらない」と言える唯一の数値になる。正確な生存集合
   *  ではなく上界: GC エントリは非同期に届くので、回収から読み取りまでの間の割り当ても数えられる。
   *  メジャー GC がまだ観測されていない時は 0（測定された 0 ではない）） */
  peakLiveSetBytes: number;
  /** High-water `total_heap_size`. A cross-check needing no space name; it
   *  includes the young generation, so it cannot localise a missing space.
   *  （`total_heap_size` の最高水位。空間名を必要としない照合用の値。新世代も含むので、
   *  どの空間が抜けているかの特定には使えない） */
  peakTotalHeapBytes: number;
  /** Major collections over the child's lifetime. （子の生存期間中のメジャー GC 回数） */
  majorGcCount: number;
  /** Total major-GC pause time in ms — the cost side of a smaller ceiling. （メジャー GC による停止時間の合計（ms）。上限を小さくした場合のコスト側の指標） */
  majorGcMs: number;
  /** Heap spaces the child could classify as neither old- nor young-
   *  generation. Non-empty means the sums above are incomplete and must not be
   *  read as a full measurement.
   *  （旧世代とも新世代とも分類できなかったヒープ空間名。空でなければ上の合計値は不完全であり、
   *  完全な測定値として読んではならない） */
  unclassifiedSpaceNames: string[];
}

// 【補足】ブリッジに送れるプロンプトの部品。ACP 標準の ContentBlock（テキスト・画像等）に加えて、
// 事前アップロード済み添付ファイルへの参照（SessionAttachmentReference）も使える。
// `A | B` はユニオン型（どちらかの型）。Java の継承階層なしに「いずれか」を表せる。
export type BridgePromptContentBlock =
  | ContentBlock
  | SessionAttachmentReference;

// 【補足】ブリッジが受け付けるプロンプト要求。ACP の PromptRequest から prompt を
// Omit（除外）し、拡張版の prompt と eventDetailMode を足した交差型（`&`、両方の型を併せ持つ）。
export type BridgePromptRequest = Omit<PromptRequest, 'prompt'> & {
  prompt: BridgePromptContentBlock[];
  /** Per-prompt projection before ring retention and fan-out; defaults to full. （リングバッファ保持と購読者への配信（fan-out）の前に、このプロンプト単位で適用するイベントの投影（間引き）方式。既定は full） */
  eventDetailMode?: LiveReplayMode;
};

// 【補足】以下 3 つは managed 実行エンジン（ホスト型ハーネス）で、ランタイム側のツールを
// ブリッジ経由で公開・実行するための型。capabilityDigest はツール一覧のハッシュ【推測】で、
// マニフェストと実行要求の対応を確認するために使う。
export interface BridgeManagedRuntimeToolManifest {
  capabilityDigest: string;
  tools: unknown[];
}

export interface BridgeManagedRuntimeToolExecuteRequest {
  executionId: string;
  turnId: string;
  toolCallId: string;
  capabilityDigest: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface BridgeManagedRuntimeToolExecuteResult {
  responseParts: unknown[];
  executionStatus?: 'not_started' | 'success' | 'error' | 'cancelled';
  error?: { message: string; type?: string };
}

// 【補足】セッション履歴を外部の永続ストア（HTTP サービス）へ書き込むための接続情報。
// writerId / leaseDurationMs は「同時に 1 つの書き手だけが書く」ためのリース（貸出期限）制御に使う【推測】。
/** Private Hosted Harness capability for one Session's durable store. （1 セッションの永続ストアにアクセスするための、ホスト型ハーネス（Hosted Harness）専用の非公開能力情報） */
export interface BridgeManagedSessionStore {
  baseUrl: string;
  tenantId: string;
  workspaceId: string;
  writerId: string;
  /** Broker-provisioned writer credential; the client self-mints when absent. （ブローカーが発行した書き込み用資格情報。無い場合はクライアントが自分で発行する） */
  writerToken?: string;
  /** Broker opt-in for plaintext http on a trusted network. （信頼できるネットワーク上で平文 http を使うことへのブローカー側の明示的な同意） */
  allowInsecureHttp?: boolean;
  leaseDurationMs: number;
}

// 【補足】parseBridgeManagedSessionStore() が許可するフィールド名の一覧（未知のフィールドは拒否）と、
// tenantId に許す文字種・長さ（英数字と . _ : -、1〜128 文字）の正規表現。
const MANAGED_SESSION_STORE_FIELDS = new Set([
  'baseUrl',
  'tenantId',
  'workspaceId',
  'writerId',
  'writerToken',
  'allowInsecureHttp',
  'leaseDurationMs',
]);
const MANAGED_SESSION_STORE_TENANT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

// 【補足】外部から受け取った未検証の値（unknown）を BridgeManagedSessionStore として厳密に検証する。
// 検証内容: 1. オブジェクトであること 2. 未知フィールドが無いこと 3. 各文字列の必須・最大長
// 4. tenantId の文字種 5. baseUrl が http(s) で認証情報・クエリ・フラグメントを含まないこと
// 6. 非ループバックの http は allowInsecureHttp: true が必須 7. leaseDurationMs が 1〜300 秒の整数
// 8. writerToken の形式。不正なら TypeError を投げる。
// 戻り値は Object.freeze で不変化し、baseUrl 末尾の `/` を除いて正規化する。
export function parseBridgeManagedSessionStore(
  value: unknown,
): BridgeManagedSessionStore {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('managedSessionStore must be an object');
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !MANAGED_SESSION_STORE_FIELDS.has(key))
  ) {
    throw new TypeError('managedSessionStore contains an unsupported field');
  }
  const baseUrl = requireManagedSessionStoreString(record, 'baseUrl', 2048);
  const tenantId = requireManagedSessionStoreString(record, 'tenantId', 128);
  const workspaceId = requireManagedSessionStoreString(
    record,
    'workspaceId',
    512,
  );
  const writerId = requireManagedSessionStoreString(record, 'writerId', 512);
  if (!MANAGED_SESSION_STORE_TENANT_PATTERN.test(tenantId)) {
    throw new TypeError('managedSessionStore.tenantId is invalid');
  }
  const parsedBaseUrl = new URL(baseUrl);
  if (
    (parsedBaseUrl.protocol !== 'http:' &&
      parsedBaseUrl.protocol !== 'https:') ||
    parsedBaseUrl.username !== '' ||
    parsedBaseUrl.password !== '' ||
    parsedBaseUrl.search !== '' ||
    parsedBaseUrl.hash !== ''
  ) {
    throw new TypeError(
      'managedSessionStore.baseUrl must be an HTTP(S) URL without credentials, query, or fragment',
    );
  }
  // Type-check the opt-in before the transport gate reads it, so a mistyped
  // flag is reported as invalid rather than as a missing opt-in.
  // （トランスポート検査がこの同意フラグを読む前に型を確認する。そうすれば型を間違えたフラグは
  // 「同意が無い」ではなく「不正な値」として報告される）
  const allowInsecureHttp = record['allowInsecureHttp'];
  if (
    allowInsecureHttp !== undefined &&
    typeof allowInsecureHttp !== 'boolean'
  ) {
    throw new TypeError('managedSessionStore.allowInsecureHttp is invalid');
  }
  if (
    parsedBaseUrl.protocol === 'http:' &&
    !isManagedSessionStoreLoopback(parsedBaseUrl.hostname) &&
    allowInsecureHttp !== true
  ) {
    throw new TypeError(
      'managedSessionStore.baseUrl must use HTTPS outside the loopback interface; pass allowInsecureHttp: true to opt in',
    );
  }
  const leaseDurationMs = record['leaseDurationMs'];
  if (
    typeof leaseDurationMs !== 'number' ||
    !Number.isInteger(leaseDurationMs) ||
    leaseDurationMs < 1_000 ||
    leaseDurationMs > 300_000
  ) {
    throw new TypeError(
      'managedSessionStore.leaseDurationMs must be an integer from 1000 through 300000',
    );
  }
  const writerToken = record['writerToken'];
  if (
    writerToken !== undefined &&
    (typeof writerToken !== 'string' ||
      !/^[A-Za-z0-9_-]{32,512}$/u.test(writerToken))
  ) {
    throw new TypeError('managedSessionStore.writerToken is invalid');
  }
  return Object.freeze({
    baseUrl: parsedBaseUrl.toString().replace(/\/$/u, ''),
    tenantId,
    workspaceId,
    writerId,
    ...(writerToken === undefined ? {} : { writerToken }),
    ...(allowInsecureHttp === undefined ? {} : { allowInsecureHttp }),
    leaseDurationMs,
  });
}

/**
 * Loopback predicate for the session-store parser. The URL parser folds
 * inet_aton short forms and case, but a four-label *name* whose labels are
 * not all numeric (`127.foo.example.test`) survives verbatim, so the
 * per-octet numeric test below is what keeps such a DNS name out of the
 * 127/8 allowance; acp-bridge cannot import the CLI's isLoopbackBind and
 * must keep this minimal. The `.localhost` arm mirrors core's
 * isLoopbackHostname — the plaintext guard of the store this descriptor
 * feeds, and the policy this parser must agree with; isLoopbackBind
 * answers a different question (whether a `--hostname` value is a bindable
 * loopback address) and correctly has no such arm. IPv4-mapped loopback
 * (`[::ffff:127.0.0.1]`, canonicalized to `[::ffff:7f00:1]`) is deliberately
 * outside this allowlist — both policies refuse the mapped spelling, so it
 * must use HTTPS.
 *
 * 日本語
 * セッションストア用パーサーのループバック判定。URL パーサーは inet_aton 形式の短縮表記や
 * 大文字小文字を正規化するが、ラベルが全て数値ではない 4 ラベルの *名前*（`127.foo.example.test`）は
 * そのまま残る。そのため下のオクテットごとの数値判定こそが、そうした DNS 名を 127/8 の許可から
 * 締め出している。acp-bridge は CLI の isLoopbackBind を import できないので、ここは最小限に保つ。
 * `.localhost` の分岐は core の isLoopbackHostname（この記述子が渡される先のストアの平文ガードであり、
 * このパーサーが一致させるべきポリシー）に合わせている。isLoopbackBind は別の問い（`--hostname` の値が
 * バインド可能なループバックアドレスか）に答えるもので、この分岐を持たないのが正しい。
 * IPv4 射影ループバック（`[::ffff:127.0.0.1]`、正規化後は `[::ffff:7f00:1]`）は意図的に許可リストの外に
 * ある。両ポリシーともこの表記を拒否するので、HTTPS を使わなければならない。
 */
function isManagedSessionStoreLoopback(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  ) {
    return true;
  }
  const octets = normalized.split('.');
  return (
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.every(
      (octet) =>
        /^\d+$/u.test(octet) && Number(octet) >= 0 && Number(octet) <= 255,
    )
  );
}

// 【補足】必須の文字列フィールドを取り出して検証する。空文字、UTF-8 で maxBytes 超過、
// 制御文字（0x00〜0x1F と DEL 0x7F）を含む値は拒否する（ヘッダーインジェクション等の防止）。
// `[...value]` はサロゲートペアを壊さずにコードポイント単位で分割するための書き方。
function requireManagedSessionStoreString(
  record: Readonly<Record<string, unknown>>,
  field: string,
  maxBytes: number,
): string {
  const value = record[field];
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > maxBytes ||
    [...value].some((character) => {
      const codePoint = character.codePointAt(0);
      return (
        codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f)
      );
    })
  ) {
    throw new TypeError(`managedSessionStore.${field} is invalid`);
  }
  return value;
}

export type { ManagedToolV2Client } from '@qwen-code/qwen-code-core';

// 【補足】以下はメッセージグループ（1 プロンプトとその応答などの記録のまとまり）の一覧・削除と、
// 会話の巻き戻し（rewind）の要求/応答型。snapshot は一覧取得時点を表すトークンで、削除要求時に
// 渡すことで「一覧取得後に内容が変わっていないか」を確認する楽観的排他制御に使う【推測】。
export interface MessageGroupsSnapshot {
  snapshot: string;
  groups: Array<{
    id: string;
    promptId?: string;
    promptIds?: string[];
    recordIds: string[];
  }>;
}

export interface DeleteMessageGroupsRequest {
  snapshot: string;
  groupIds: string[];
}

export interface DeleteMessageGroupsResponse {
  deletedGroupIds: string[];
  deletedPromptIds: string[];
}

// 【補足】promptId のターンまで会話を巻き戻す。rewindFiles が true ならファイル変更も戻す。
export interface RewindRequest {
  promptId: string;
  rewindFiles?: boolean;
}

export interface RewindResponse {
  rewound: boolean;
  targetTurnIndex: number;
  filesChanged: string[];
  filesFailed: string[];
  warnings?: string[];
}

// 【補足】セッション作成（または既存セッションへの接続 = attach）要求。
// デーモンの HTTP ルート（packages/cli/src/serve/ 配下の POST /session 等）が組み立て、
// AcpSessionBridge.spawnOrAttach() に渡す。
export interface BridgeSpawnRequest {
  startupConfig?: SessionStartupConfig;
  /** Absolute path to the workspace root the child inherits as cwd. （子プロセスが cwd として引き継ぐワークスペースルートの絶対パス） */
  workspaceCwd: string;
  /** Optional explicit model service id; falls back to settings default. （明示的なモデルサービス ID（任意）。省略時は設定の既定値） */
  modelServiceId?: string;
  /**
   * Optional echo of a daemon-issued client id from a previous attach to the
   * same live session. Unknown ids are ignored on create/attach and replaced
   * with a freshly stamped id.
   *
   * 日本語
   * 同じ稼働中セッションへの以前の attach でデーモンが発行したクライアント ID を返送するもの（任意）。
   * 未知の ID は作成/attach 時に無視され、新しく発行した ID に置き換えられる。
   */
  clientId?: string;
  /**
   * Per-request override for `sessionScope`. When set, takes precedence
   * over the bridge-wide default (`BridgeOptions.sessionScope`). When
   * omitted, the bridge-wide default applies.
   *
   * 日本語
   * `sessionScope` を要求単位で上書きする。指定時はブリッジ全体の既定値
   * （`BridgeOptions.sessionScope`）より優先され、省略時はブリッジ全体の既定値が使われる。
   * 【補足】'single' はワークスペースにつき 1 セッションを共有（既存があれば attach）、
   * 'thread' は要求ごとに新しいセッションを作る。
   */
  sessionScope?: 'single' | 'thread';
  /**
   * Id of the session that spawned this one (a `create_sub_session` caller).
   * Recorded as the new session's immutable parent lineage, only when a fresh
   * session is created — an attach never adopts a parent. Absent for a
   * top-level session that no other session spawned.
   *
   * 日本語
   * このセッションを生成したセッション（`create_sub_session` の呼び出し元）の ID。
   * 新規作成時に限り、新セッションの不変の親系譜（parent lineage）として記録される。attach で
   * 親を引き継ぐことはない。他のセッションから生成されていないトップレベルのセッションでは無し。
   */
  parentSessionId?: string;
  /** Immutable attribution supplied by the creator of a fresh session. （新規セッションの作成者が付ける不変の出所情報） */
  sourceType?: string;
  /** Optional source-specific identifier. Valid only with `sourceType`. （出所固有の識別子（任意）。`sourceType` と併用時のみ有効） */
  sourceId?: string;
  approvalMode?: ApprovalMode;
  /** Worktree isolation metadata, set by the daemon route before spawn. （worktree 分離のメタデータ。起動前にデーモンのルートが設定する） */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
  };
  /** Branch metadata, set by the daemon route before spawn. （ブランチのメタデータ。起動前にデーモンのルートが設定する） */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
  /**
   * Start commit captured at creation for a plain session (no branch/worktree
   * meta), set by the daemon route before spawn. The change overview's commit
   * fallback scopes its window to `<baseCommit>..HEAD`.
   *
   * 日本語
   * 通常のセッション（branch/worktree メタ無し）の作成時に記録する開始コミット。起動前に
   * デーモンのルートが設定する。変更概要（change overview）のコミット用フォールバックは
   * 範囲を `<baseCommit>..HEAD` に絞る。
   */
  baseCommit?: string;
  /**
   * Optional caller-supplied session id. When provided, the agent uses this
   * id instead of generating a random UUID. Must be validated at the route
   * boundary since the core Config constructor uses it verbatim. Passed
   * through ACP `_meta` since the protocol's NewSessionRequest has no native
   * sessionId field.
   *
   * 日本語
   * 呼び出し側が指定するセッション ID（任意）。指定時、エージェントはランダムな UUID を
   * 生成せずにこの ID を使う。core の Config コンストラクタがそのまま使うので、ルートの境界で
   * 検証しなければならない。プロトコルの NewSessionRequest には sessionId フィールドが
   * 無いため、ACP の `_meta` 経由で渡す。
   */
  sessionId?: string;
  /** Trusted Hosted Harness route only; forwarded through private ACP metadata. （信頼済みのホスト型ハーネス用ルート専用。非公開の ACP メタデータで子へ転送される） */
  managedSessionStore?: BridgeManagedSessionStore;
  /**
   * Daemon-internal: session-level MCP servers for ACP `session/new`, used
   * only when this call creates the session (an attach keeps the live
   * session's servers). No HTTP route forwards a client value here; the
   * session-agents orchestrator uses it to give a hidden agent session its
   * `session_send` tool. Absent means none (the historical `[]`).
   *
   * 日本語
   * デーモン内部用: ACP `session/new` に渡すセッション単位の MCP サーバー。この呼び出しで
   * セッションを新規作成する時だけ使う（attach では稼働中セッションのサーバーを維持する）。
   * クライアントの値をここへ転送する HTTP ルートは無い。session-agents オーケストレーターが
   * 隠しエージェントセッションに `session_send` ツールを与えるために使う。無指定はなし（従来の `[]`）。
   */
  mcpServers?: McpServer[];
}

/** Internal daemon-only creation surface for a managed standalone session. （managed 実行エンジンの独立（standalone）セッションを作るための、デーモン内部専用の作成要求） */
export interface BridgeStandaloneSpawnRequest {
  /** Runtime ownership root inherited only during provisional bootstrap. （暫定的な起動処理（bootstrap）の間だけ引き継ぐランタイム所有ルート） */
  workspaceCwd: string;
  /** Daemon-reserved canonical session id for the managed child directory. （managed 子ディレクトリ用にデーモンが予約した正規のセッション ID） */
  sessionId: string;
  /** Explicit standalone parent lineage for a depth-1 sub-session. （深さ 1 のサブセッション用の明示的な親系譜） */
  parentSessionId?: string;
  /** Optional explicit model service id; falls back to settings default. （明示的なモデルサービス ID（任意）。省略時は設定の既定値） */
  modelServiceId?: string;
  approvalMode?: ApprovalMode;
}

export type { BackgroundNotificationTurn };

// 【補足】子プロセスから届いた未検証の値をバックグラウンド通知ターン（バックグラウンドの
// エージェント/モニター/シェル/ワークフロー/ピア作業の完了通知によって自動で始まるターン）として
// 検証する。必須項目の型・長さ・kind の値域を確認し、不正なら例外ではなく undefined を返す
// （外部入力を寛容に捨てる方針）。任意項目は存在時のみコピーする。
export function parseBackgroundNotificationTurn(
  value: unknown,
): BackgroundNotificationTurn | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const { turnId, taskId, kind, startedAt } = record;
  if (
    typeof turnId !== 'string' ||
    !turnId ||
    turnId.length > 256 ||
    typeof taskId !== 'string' ||
    !taskId ||
    taskId.length > 256 ||
    (kind !== 'agent' &&
      kind !== 'monitor' &&
      kind !== 'shell' &&
      kind !== 'workflow' &&
      kind !== 'peer') ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt) ||
    startedAt < 0
  )
    return undefined;
  for (const key of ['toolUseId', 'sourceTurnId', 'label']) {
    if (
      record[key] !== undefined &&
      (typeof record[key] !== 'string' || (record[key] as string).length > 4096)
    )
      return undefined;
  }
  return {
    turnId,
    taskId,
    kind,
    startedAt,
    ...(record['toolUseId'] !== undefined
      ? { toolUseId: record['toolUseId'] as string }
      : {}),
    ...(record['sourceTurnId'] !== undefined
      ? { sourceTurnId: record['sourceTurnId'] as string }
      : {}),
    ...(record['label'] !== undefined
      ? { label: record['label'] as string }
      : {}),
  };
}

// 【補足】spawnOrAttach() 等の結果として返る「セッションの公開情報」。HTTP 応答として
// クライアント（Web Shell / SDK / IDE 拡張）に返される。
export interface BridgeSession {
  generatedUi?: BundledGeneratedUiStatus;
  startupConfigApplied?: SessionStartupConfigApplied;
  sessionId: string;
  /**
   * Runtime ownership root used for routing and persisted-session lookup.
   * This does not change when the agent session changes cwd.
   *
   * 日本語
   * ルーティングと永続化済みセッションの検索に使うランタイム所有ルート。
   * エージェントセッションが cwd を変えてもこれは変わらない。
   */
  workspaceCwd: string;
  /** Current agent cwd when it differs from {@link workspaceCwd}. （エージェントの現在の cwd。{@link workspaceCwd} と異なる時のみ） */
  currentCwd?: string;
  /** True if this attach reused an existing session under `sessionScope: 'single'`. （`sessionScope: 'single'` で既存セッションを再利用（attach）した場合に true） */
  attached: boolean;
  /**
   * Opaque daemon-issued id for the attaching HTTP client. Subsequent
   * session-scoped requests may echo it so daemon events can identify the
   * initiating client without trusting request bodies.
   *
   * 日本語
   * 接続した HTTP クライアントにデーモンが発行する不透明な ID。以降のセッション単位の要求で
   * これを返送すると、要求本文を信用せずにデーモンのイベントが発信元クライアントを識別できる。
   */
  clientId?: string;
  /** ISO 8601 timestamp of when the session was created. （セッション作成時刻（ISO 8601 形式）） */
  createdAt?: string;
  /** True while the live session has an in-flight prompt. （稼働中セッションに処理中のプロンプトがある間は true） */
  hasActivePrompt?: boolean;
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  /**
   * Only present when this spawn carried a `parentSessionId`. `true` iff the
   * parent lineage was durably written to the child's transcript (survives a
   * daemon restart); `false` means the link is live-only and will disappear
   * from the persisted session list on restart. Lets `create_sub_session` / the
   * SDK distinguish a durably linked child from a degraded one instead of
   * treating every spawn as an equally successful link.
   *
   * 日本語
   * この起動が `parentSessionId` を伴った場合のみ存在する。親系譜が子のトランスクリプトに
   * 永続的に書き込まれた（デーモン再起動後も残る）場合に限り `true`。`false` はリンクが
   * 実行中のみで、再起動すると永続化済みセッション一覧から消えることを意味する。
   * `create_sub_session` や SDK が、すべての起動を同等に成功したリンクとみなさず、
   * 永続的にリンクされた子と劣化した子を区別できるようにする。
   */
  parentSessionPersisted?: boolean;
  /** Immutable creator attribution for this session, when supplied. （指定された場合の、このセッションの不変の作成者情報） */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. （`sourceType` と対になる出所固有の識別子（任意）） */
  sourceId?: string;
  /** True iff the source metadata was durably written to the transcript. （出所メタデータがトランスクリプトに永続的に書き込まれた場合に限り true） */
  sourcePersisted?: boolean;
  /**
   * Only present on a fresh spawn (`attached: false`) that carried
   * `modelServiceId` or `startupConfig`. Always true for successful
   * startupConfig preparation. For legacy model selection, true confirms
   * the model switch; false means the apply failed (surfaced via
   * `model_switch_failed`) and the session is running on the agent's
   * default model. An attach omits the key or, when it coalesced with an
   * in-flight spawn, reports the spawn owner's outcome — on attach the
   * `model_switch_failed` event is the caller's signal. Lets create
   * callers distinguish a confirmed selection from a silent fallback
   * instead of assuming the requested model is live.
   *
   * 日本語
   * `modelServiceId` か `startupConfig` を伴う新規起動（`attached: false`）の場合のみ存在する。
   * startupConfig の準備が成功した場合は常に true。従来のモデル選択では、true はモデル切り替えの
   * 成功を表し、false は適用失敗（`model_switch_failed` で通知）でセッションがエージェントの
   * 既定モデルで動いていることを表す。attach ではキーを省略するか、進行中の起動に合流した場合は
   * 起動の主（owner）の結果を報告する。attach 時は `model_switch_failed` イベントが呼び出し側への
   * 合図になる。作成側が、要求したモデルが有効だと決めつけず、確定した選択と黙ったフォールバックを
   * 区別できるようにする。
   */
  modelApplied?: boolean;
  /** Present when the session was created with worktree isolation. （worktree 分離付きで作成されたセッションの場合に存在する） */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
  };
  /** Set by the daemon route after durable worktree ownership is verified. （worktree の永続的な所有権を確認した後にデーモンのルートが設定する） */
  worktreeState?: 'persisted-v1';
  /** Present when the session was created with a new branch. （新しいブランチ付きで作成されたセッションの場合に存在する） */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
}

// 【補足】永続化済みセッションを子プロセスに読み込み直す（復元する）要求。
// AcpSessionBridge.loadSession() / resumeSession() に渡される。
export interface BridgeRestoreSessionRequest {
  /** Session id to restore through ACP `session/load` or `session/resume`. （ACP の `session/load` または `session/resume` で復元するセッション ID） */
  sessionId: string;
  /** Absolute path to the workspace root the child inherits as cwd. （子プロセスが cwd として引き継ぐワークスペースルートの絶対パス） */
  workspaceCwd: string;
  /** Optional echo of a daemon-issued client id for this session. （このセッション用にデーモンが発行したクライアント ID の返送（任意）） */
  clientId?: string;
  /** Internal replay transport for `session/load`; defaults to stream. （`session/load` の内部的な履歴再生方式。既定は stream（通知で逐次流す）。response は応答にまとめて返す） */
  historyReplay?: 'stream' | 'response';
  /** Optional newest persisted-record page requested for response replay. （response 再生で要求する、最新側の永続化レコードのページサイズ（任意）） */
  historyPageSize?: number;
  /** Load-only live-turn replay projection; defaults to the complete journal. （load 専用の、実行中ターンの再生投影方式。既定はジャーナル全体） */
  liveReplayMode?: LiveReplayMode;
  /** Load response projection for durable replay; defaults to full. （永続化済み履歴を再生する際の load 応答の投影方式。既定は full） */
  compactedReplayMode?: LiveReplayMode;
  /** Keep inherited fork records as model context without replaying them. （フォーク元から引き継いだ記録をモデルのコンテキストとしては保持しつつ、再生はしない） */
  hideInheritedHistory?: boolean;
  approvalMode?: ApprovalMode;
  /** Trusted Hosted Harness load only; forwarded through private ACP metadata. （信頼済みのホスト型ハーネスの load 専用。非公開の ACP メタデータで子へ転送される） */
  managedSessionStore?: BridgeManagedSessionStore;
  /**
   * Persisted parent lineage recovered from the transcript by the caller (the
   * serve layer reads it before restore). Re-seeds the restored live entry so a
   * restored sub-session's `getSessionSummary`/status still reports its parent
   * after a daemon restart — the entry is otherwise created without it. Absent
   * for a top-level session.
   *
   * 日本語
   * 呼び出し側がトランスクリプトから復元した永続化済みの親系譜（serve 層が復元前に読み取る）。
   * 復元した稼働中エントリに改めて設定し、デーモン再起動後も復元したサブセッションの
   * `getSessionSummary` や status が親を報告し続けられるようにする（これが無いとエントリは
   * 親無しで作られる）。トップレベルのセッションでは無し。
   */
  parentSessionId?: string;
  /** Persisted creator attribution recovered from the transcript. （トランスクリプトから復元した永続化済みの作成者情報） */
  sourceType?: string;
  /** Optional persisted identifier paired with `sourceType`. （`sourceType` と対になる永続化済み識別子（任意）） */
  sourceId?: string;
  /** Internal daemon route owns strict worktree sidecar validation. （worktree サイドカー情報の厳密な検証はデーモン内部のルートが担当する（その間ブリッジ側の worktree コンテキスト復元を抑止する）） */
  suppressWorktreeContextRestore?: boolean;
  /** Delay ask_user_question recovery until daemon route validation finishes. （デーモンのルートでの検証が終わるまで、ask_user_question（ユーザーへの質問）の復旧を遅らせる） */
  deferRestoreAskUserQuestionPrompt?: boolean;
  /** Hold cold-restored automatic work until the route reconciles cwd. （コールド復元した自動実行作業を、ルートが cwd を整合させるまで保留する） */
  deferAutomaticWorkUntilCwdRestore?: boolean;
  /**
   * Daemon-internal: session-level MCP servers for ACP `session/load` /
   * `session/resume` (see `BridgeSpawnRequest.mcpServers`). Absent means
   * none.
   *
   * 日本語
   * デーモン内部用: ACP `session/load` / `session/resume` に渡すセッション単位の MCP サーバー
   * （`BridgeSpawnRequest.mcpServers` を参照）。無指定はなし。
   */
  mcpServers?: McpServer[];
}

/** Internal daemon-only restore surface for a managed standalone session. （managed 実行エンジンの独立セッションを復元するための、デーモン内部専用の要求型） */
export type BridgeStandaloneRestoreSessionRequest = Omit<
  BridgeRestoreSessionRequest,
  'sourceType' | 'sourceId' | 'mcpServers'
>;

// 【補足】以下は ACP の `_meta` に載せる拡張キーと関連定数。ブリッジと子プロセス（packages/cli/src/acp-integration/）
// の双方が同じ文字列を使う必要があるため、ここで一元定義している。
// - LOAD_REPLAY_*: session/load 時の履歴再生方式（bulk = まとめて返す）、ページサイズ、上限（32MB / 10,000 件）。
// - REQUESTED_SESSION_ID_META_KEY: 呼び出し側指定のセッション ID を渡すキー。
// - SESSION_INITIALIZATION_*: セッション初期化の期限とタイムアウト時のエラー種別。
// `as const` はリテラル型（例: 型が number ではなく 1）として扱わせる指定。
export const LOAD_REPLAY_MODE_META_KEY = 'qwen.session.loadReplayMode';
export const LOAD_REPLAY_META_KEY = 'qwen.session.loadReplay';
export const LOAD_REPLAY_PAGE_SIZE_META_KEY = 'qwen.session.loadReplayPageSize';
export const LOAD_REPLAY_HIDE_INHERITED_META_KEY =
  'qwen.session.loadReplayHideInherited';
export const LOAD_REPLAY_BULK_MODE = 'bulk';
export const LOAD_REPLAY_VERSION = 1 as const;
export const LOAD_REPLAY_MAX_BYTES = 32 * 1024 * 1024;
export const LOAD_REPLAY_MAX_UPDATES = 10_000;

export const REQUESTED_SESSION_ID_META_KEY = 'qwen-code/sessionId';
export const MANAGED_SESSION_STORE_META_KEY = 'qwen.managedSessionStore.v1';
export const SESSION_INITIALIZATION_DEADLINE_META_KEY =
  'qwen.daemon.sessionInitializationDeadlineMs';
export const SESSION_INITIALIZATION_TIMEOUT_ERROR_KIND =
  'session_initialization_timeout';
export const SESSION_STARTUP_SUBSCRIPTION_MODEL_META_KEY =
  'qwen.session.startupSubscriptionModel';
export const SESSION_MODEL_PERSIST_DEFAULT_META_KEY =
  'qwen.session.modelPersistDefault';

// 【補足】initialize ハンドシェイク（channel-handshake.ts）で交渉する拡張機能のキーと版:
// - CHANNEL_STARTUP_PROFILE: 子プロセス起動の各段階の所要時間プロファイル（ChannelStartupProfileV1）。
// - CHANNEL_LIVENESS: チャネル生存確認（channel-liveness.ts）。
// - ACTIVE_WORK_HEARTBEAT: 子が「今どのセッションで何の作業を保持（hold）しているか」を定期報告する仕組み。
//   デーモンはこれを見て、作業中のセッション/チャネルを停止しないよう判断する。
export const CHANNEL_STARTUP_PROFILE_META_KEY =
  'qwen.daemon.channelStartupProfile';
export const CHANNEL_STARTUP_PROFILE_VERSION = 1 as const;
export const CHANNEL_LIVENESS_META_KEY = 'qwen.daemon.channelLiveness';
export const CHANNEL_LIVENESS_VERSION = 1 as const;
export const ACTIVE_WORK_HEARTBEAT_META_KEY = 'qwen.daemon.activeWorkHeartbeat';
export const ACTIVE_WORK_HEARTBEAT_VERSION = 1 as const;
/** Reporting cadence the daemon asks for; the child may choose another value
 *  inside [MIN, MAX] and the daemon clamps whatever comes back.
 *  （デーモンが要求する報告間隔。子は [MIN, MAX] の範囲で別の値を選んでもよく、
 *  デーモンは返ってきた値を範囲内に丸める） */
export const ACTIVE_WORK_HEARTBEAT_INTERVAL_MS = 15_000;
export const ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS = 5_000;
export const ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS = 60_000;
/** A channel's cached snapshot goes stale after this many report intervals. （チャネルのキャッシュ済みスナップショットは、報告間隔のこの回数分が経過すると古い（stale）とみなされる） */
export const ACTIVE_WORK_STALE_INTERVALS = 3;
// 【補足】子 → デーモンへの active-work スナップショット通知の JSON-RPC メソッド名と、
// 「作業保持（hold）が無い時だけ閉じる」条件付きクローズ要求のパラメータ名。
export const ACTIVE_WORK_NOTIFICATION_METHOD =
  'qwen/notify/channel/active-work';
export const ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM = 'onlyIfUnheld';
/** Bound on the conditional-close round trip. Its own constant rather than the
 *  handshake timeout: this runs on the automatic-cleanup path, where waiting
 *  longer buys nothing — an unanswered request is simply left for the next
 *  snapshot to settle.
 *  （条件付きクローズの往復にかける時間の上限。ハンドシェイクのタイムアウトとは別の定数にしている:
 *  これは自動クリーンアップの経路で動くので、長く待っても得るものが無い。応答の無い要求は
 *  単に次のスナップショットでの決着に任せる） */
export const ACTIVE_WORK_CLOSE_TIMEOUT_MS = 10_000;

/**
 * The child's drain budget for a `sessionClose` round trip: strictly under
 * the daemon's outer wait so the child deadline always fires first, clamped
 * to ≥1ms so a tiny outer wait still yields a usable budget. An outer wait
 * that fires first leaves the close outcome unknown, which the close path
 * recovers by killing the whole channel — the coupling lives here exactly
 * once so the ratio cannot drift between call sites.
 *
 * 日本語
 * `sessionClose` の往復における子側の排出（drain）予算。デーモン側の外側の待ち時間より
 * 必ず短くし、子の期限が常に先に発火するようにする。外側の待ち時間がごく短くても使える予算が
 * 残るよう最小 1ms に丸める。外側の待ちが先に発火するとクローズの結果が不明になり、クローズ経路は
 * チャネル全体を kill して回復する。この結合関係をここ 1 か所だけに置くことで、呼び出し箇所ごとに
 * 比率がずれないようにしている。
 * 【補足】具体例: 外側 10,000ms なら子の予算は 8,000ms（80%）。
 */
export function sessionCloseDrainBudgetMs(outerWaitMs: number): number {
  return Math.max(1, Math.floor(outerWaitMs * 0.8));
}

/**
 * Backoff for a conditional close that keeps failing.
 *
 * One deferral is the documented recovery for a lost close response: the next
 * snapshot asks again, and a child that already closed answers `closed` for a
 * Session it no longer has. That first retry therefore stays immediate. What
 * is not recoverable is the same probe failing on every snapshot forever — a
 * Session the child can never settle would otherwise be re-probed at the
 * report cadence for the lifetime of the daemon, spending a full drain budget
 * each time. Past `GRACE` consecutive failures the next probe is deferred
 * geometrically up to `CEILING`.
 *
 * The count resets on any evidence that the world moved on — the child
 * answering a probe either way, a snapshot reporting held work, or a snapshot
 * omitting the Session because the child has let go of it — so a wedge that
 * resolves visibly is never stranded, and goes back to being probed on the
 * next snapshot exactly as it was before the run of failures began. A wedge
 * that resolves silently is not: work of a kind the child cannot report as a
 * hold (see #11118) produces none of those signals, so such a Session is
 * probed again when the rung expires instead, and `CEILING` is what bounds
 * that rather than any reset.
 *
 * 日本語
 * 失敗し続ける条件付きクローズのバックオフ（再試行間隔の延長）。
 *
 * 1 回の先送りは、失われたクローズ応答に対する文書化された回復手段である: 次のスナップショットで
 * 再度問い合わせ、既に閉じていた子はもう持っていないセッションについて `closed` と答える。
 * したがって最初の再試行は即時のままにする。回復できないのは、同じ問い合わせが毎回のスナップショットで
 * 永遠に失敗し続ける場合だ。子が決して決着できないセッションは、そうしないとデーモンが動いている間ずっと
 * 報告間隔ごとに再問い合わせされ、毎回フルの排出予算を消費してしまう。連続失敗が `GRACE` 回を
 * 超えたら、次の問い合わせを `CEILING` まで等比級数的に先送りする。
 *
 * 状況が進んだ証拠（子がどちらかの答えを返した、スナップショットが保持中の作業を報告した、
 * 子がセッションを手放してスナップショットから消えた）があればカウントはリセットされる。
 * そのため目に見える形で解消した詰まり（wedge）が取り残されることはなく、失敗が続く前と同様に
 * 次のスナップショットで再び問い合わせられる。目に見えない形で解消した詰まりはそうはならない:
 * 子が hold として報告できない種類の作業（#11118 参照）はそうした合図を一切出さないので、
 * そのようなセッションは段（rung）の期限が切れた時に再問い合わせされ、それを抑えるのは
 * リセットではなく `CEILING` である。
 */
export const ACTIVE_WORK_CLOSE_RETRY_GRACE = 1;
export const ACTIVE_WORK_CLOSE_RETRY_BASE_MS = 60_000;
export const ACTIVE_WORK_CLOSE_RETRY_CEILING_MS = 3_600_000;

/**
 * How long to defer the next conditional-close probe after `failures`
 * consecutive unanswered probes; `null` while probing stays immediate.
 *
 * 日本語
 * 応答の無い問い合わせが `failures` 回連続した後、次の条件付きクローズ問い合わせを
 * どれだけ先送りするか。即時に問い合わせてよい間は `null`。
 * 【補足】具体例（GRACE=1, BASE=60 秒）: failures=0,1 → null、2 → 60 秒、3 → 120 秒、
 * 4 → 240 秒 … 上限 3,600 秒（1 時間）。`2 ** n` は累乗演算子（Java の Math.pow 相当）。
 */
export function activeWorkCloseRetryDelayMs(failures: number): number | null {
  if (failures <= ACTIVE_WORK_CLOSE_RETRY_GRACE) return null;
  const exponent = failures - ACTIVE_WORK_CLOSE_RETRY_GRACE - 1;
  return Math.min(
    ACTIVE_WORK_CLOSE_RETRY_BASE_MS * 2 ** exponent,
    ACTIVE_WORK_CLOSE_RETRY_CEILING_MS,
  );
}

/** Bounds on a single snapshot. Generous next to any real deployment — it
 *  exists so a version-skewed or buggy child cannot make the daemon walk an
 *  unbounded Session list per report. An oversized packet is discarded whole.
 *  （スナップショット 1 件あたりの上限。実際のどんな運用と比べても十分大きい。版が食い違った子や
 *  バグのある子によって、デーモンが報告ごとに際限なく長いセッション一覧を走査させられないために
 *  存在する。上限を超えたパケットは丸ごと破棄される） */
export const ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS = 1024;
/** Shared per-Session hold bound. Oversized snapshots are discarded whole;
 *  oversized close refusals retain the Session without replacing its cache.
 *  （セッションあたりの hold 数の共通上限。超過したスナップショットは丸ごと破棄され、
 *  超過したクローズ拒否応答ではキャッシュを置き換えずにセッションを保持したままにする） */
export const ACTIVE_WORK_MAX_SESSION_HOLDS = 1024;
// 【補足】worktree 付きセッション作成時に MCP サーバー探索を遅らせるよう子に指示する `_meta` キー
// （channel-harness.ts の withWorktreeInitialization() で設定）。
export const WORKTREE_MCP_DEFER_META_KEY = 'qwen.session.deferMcpDiscovery';

/**
 * Work categories a child reports holds for. The category travels on every
 * hold so peers can negotiate coverage explicitly when the scope widens.
 *
 * 日本語
 * 子が hold（作業保持）を報告する作業カテゴリ。カテゴリは各 hold に必ず付いて送られるので、
 * 対象範囲が広がった時に双方が対応範囲を明示的に交渉できる。
 * 【補足】agent=サブエージェント、notification=バックグラウンド通知ターン、shell=シェル、
 * session=セッション自体の処理、workflow=ワークフロー、tool=ツール実行【推測】。
 */
export type ActiveWorkHoldCategory =
  | 'agent'
  | 'notification'
  | 'shell'
  | 'session'
  | 'workflow'
  | 'tool';

/** Categories understood by active-work v1 before category negotiation was
 * added to the daemon's initialize request.
 * （デーモンの initialize 要求にカテゴリ交渉が追加される前の active-work v1 が理解していたカテゴリ） */
export const ACTIVE_WORK_LEGACY_HOLD_CATEGORIES: readonly ActiveWorkHoldCategory[] =
  ['agent', 'notification'];

// 【補足】現行のブリッジが理解する全カテゴリ。ハンドシェイクではこの一覧を子に広告し、
// 子が返したものとの積集合を採用する（channel-handshake.ts）。
export const ACTIVE_WORK_HOLD_CATEGORIES: readonly ActiveWorkHoldCategory[] = [
  'agent',
  'notification',
  'shell',
  'session',
  'workflow',
  'tool',
];

export interface ActiveWorkHeartbeatCapabilityV1 {
  v: typeof ACTIVE_WORK_HEARTBEAT_VERSION;
  intervalMs: number;
  /** Which categories this child actually reports. A daemon that cares about
   *  a category the child omits degrades its reporting grade rather than
   *  silently treating the gap as "no work".
   *  （この子が実際に報告するカテゴリ。子が省いたカテゴリを気にするデーモンは、その欠落を
   *  黙って「作業なし」とみなさず、報告の等級（grade）を下げる） */
  categories: ActiveWorkHoldCategory[];
}

/**
 * Coerce a peer-supplied reporting cadence into the agreed range.
 *
 * Both sides call this on whatever the other side sent. Neither is treated as
 * hostile, but a version-skewed or buggy peer proposing 1ms would flood the
 * transport and one proposing hours would make the daemon's freshness grade
 * meaningless, so the value is never used raw. Anything unusable falls back to
 * the default cadence rather than disabling reporting.
 *
 * 日本語
 * 相手側が提示した報告間隔を、合意済みの範囲に収める。
 *
 * 双方とも、相手から送られてきた値に対してこれを呼ぶ。どちらも敵対的とは扱わないが、版が
 * 食い違ったりバグがあったりする相手が 1ms を提案すれば通信路が溢れ、数時間を提案すれば
 * デーモンの鮮度判定が無意味になるので、値を生のまま使うことはない。使えない値（数値でない・
 * 有限でない）は報告を無効化するのではなく既定の間隔にフォールバックする。
 */
export function clampActiveWorkIntervalMs(raw: unknown): number {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : NaN;
  if (Number.isNaN(value)) return ACTIVE_WORK_HEARTBEAT_INTERVAL_MS;
  return Math.min(
    ACTIVE_WORK_HEARTBEAT_MAX_INTERVAL_MS,
    Math.max(ACTIVE_WORK_HEARTBEAT_MIN_INTERVAL_MS, Math.round(value)),
  );
}

/**
 * Collapse coverage counts into the grade `/health?deep=1` reports.
 *
 * Deliberately a function over summed counts rather than a per-runtime getter:
 * grades do not compose. A runtime with no Sessions vouches for everything it
 * has, so folding its vacuous `full` in as evidence let an empty workspace
 * vouch for another workspace's unreported Sessions. Callers sum the counts
 * across every runtime first, then grade once.
 *
 * 日本語
 * 対応範囲（coverage）の件数を、`/health?deep=1` が報告する等級（grade）にまとめる。
 *
 * ランタイムごとのゲッターではなく、合計済み件数を受け取る関数にしているのは意図的: 等級は
 * 合成できないからだ。セッションの無いランタイムは手持ちのすべてを保証できる（空虚に `full`）ので、
 * それを証拠として畳み込むと、空のワークスペースが別ワークスペースの未報告セッションまで保証して
 * しまった。呼び出し側はまず全ランタイムの件数を合計し、その後に一度だけ等級付けする。
 * 【補足】total=セッション総数、covered=報告で把握できているセッション数、
 * onNegotiatedChannel=報告機能を交渉済みのチャネル上にあるセッション数。
 */
export function gradeActiveWorkCoverage(totals: {
  total: number;
  covered: number;
  onNegotiatedChannel: number;
}): 'full' | 'partial' | 'none' {
  // No Sessions means nothing is unreported, so the picture is complete.
  // （セッションが無いなら未報告のものも無いので、全体像は完全である）
  if (totals.total === 0 || totals.covered === totals.total) return 'full';
  // `none` is reserved for "not one Session sits on a channel that negotiated
  // reporting" — the case where acting on `activeWork` is unsafe rather than
  // merely degraded.
  // （`none` は「報告を交渉したチャネル上にセッションが 1 つも無い」場合専用。これは
  // 単に劣化しているのではなく、`activeWork` に基づいて行動することが危険なケースである）
  return totals.onNegotiatedChannel === 0 ? 'none' : 'partial';
}

// 【補足】hold 1 件 = 「このカテゴリの、この ID の作業を保持中」。
export interface ActiveWorkHoldV1 {
  category: ActiveWorkHoldCategory;
  id: string;
}

// 【補足】スナップショット内のセッション 1 件分。保持中の hold 一覧と、バックグラウンドタスクの状態。
export interface ActiveWorkSessionSnapshotV1 {
  sessionId: string;
  holds: ActiveWorkHoldV1[];
  hasRunningBackgroundTasks?: boolean;
  finishedBackgroundTurnId?: string;
}

/**
 * A full, channel-wide snapshot: every Session the child currently owns, with
 * every hold it currently holds. Full-snapshot (rather than incremental
 * transition) semantics are what make a dropped report self-correcting in
 * both directions, and a Session's *absence* from a fresh snapshot is
 * positive evidence the child no longer owns it.
 *
 * 日本語
 * チャネル全体の完全なスナップショット: 子が現在所有するすべてのセッションと、それぞれが
 * 現在保持しているすべての hold を含む。（差分の遷移ではなく）完全スナップショットという意味論に
 * しているからこそ、報告が 1 回欠落しても双方向に自己修正でき、新しいスナップショットにセッションが
 * *無い* ことは、子がもうそれを所有していないという積極的な証拠になる。
 * 【補足】seq は送信順の連番で、古い報告が後から届いた場合に無視するために使う【推測】。
 */
export interface ActiveWorkSnapshotV1 {
  v: typeof ACTIVE_WORK_HEARTBEAT_VERSION;
  seq: number;
  sessions: ActiveWorkSessionSnapshotV1[];
}

// 【補足】子プロセス起動の所要時間プロファイル（ミリ秒）。phases は起動全体の段階別
// （モジュール import、引数解析、設定読み込み、Config 構築、ACP 初期化など）、config は
// Config 初期化内部の内訳（拡張機能、フック、スキル、メモリ、ツール登録、ripgrep 検出など）。
// 起動の遅さを診断するために使う。complete=false は計測が途中までであることを示す。
export interface ChannelStartupProfileV1 {
  v: typeof CHANNEL_STARTUP_PROFILE_VERSION;
  complete: boolean;
  responseBuiltAtEpochMs?: number;
  processToResponseMs?: number;
  phases: {
    processToProfilerReadyMs?: number;
    geminiImportMs?: number;
    argsParseMs?: number;
    settingsLoadMs?: number;
    configConstructionMs?: number;
    appInitializationMs?: number;
    acpImportMs?: number;
    bootstrapConfigInitializationMs?: number;
    transportSetupMs?: number;
    initializeHandlerMs?: number;
    unattributedMs?: number;
  };
  config: {
    extensionsInitialMs?: number;
    hooksMs?: number;
    skillsMs?: number;
    extensionsFinalMs?: number;
    hierarchicalMemoryMs?: number;
    toolRegistryMs?: number;
    ripgrepProbeMs?: number;
    toolWarmupMs?: number;
    otherMs?: number;
  };
}

// 【補足】session/load の bulk 再生で、履歴の SessionUpdate をまとめて返す封筒（envelope）。
// hasMore はさらに古いページがあること、partial / replayError は再生が途中で失敗したことを示す。
export interface BridgeLoadReplayEnvelope {
  v: typeof LOAD_REPLAY_VERSION;
  updates: SessionUpdate[];
  anchorRecordId?: string;
  hasMore?: boolean;
  partial?: true;
  replayError?: string;
}

// 【補足】load/resume 応答（ACP 標準）に、成果物（artifact）スナップショット関連の拡張を足した型。
export type BridgeSessionState = (
  | LoadSessionResponse
  | ResumeSessionResponse
) & {
  artifactSnapshot?: unknown;
  artifactSnapshotUnavailable?: unknown;
};

// 【補足】セッション復元（load/resume）の結果。BridgeSession を継承（extends）し、
// クライアントが画面を再構築するための履歴再生データ（compactedReplay / liveJournal 等）と、
// SSE（Server-Sent Events）購読を途切れなく始めるためのカーソル（lastEventId / eventEpoch）を持つ。
export interface BridgeRestoredSession extends BridgeSession {
  /** ACP state returned by `session/load` / `session/resume`. （`session/load` / `session/resume` が返した ACP の状態） */
  state: BridgeSessionState;
  /** Artifact restore warnings surfaced during session load/resume. （セッションの load/resume 中に生じた成果物復元の警告） */
  artifactWarnings?: string[];
  /**
   * Restored artifact snapshot embedded in the restore response so clients can
   * surface a session-level artifact entry before the replay renders. Omitted
   * when the session has no artifacts.
   *
   * 日本語
   * 復元応答に埋め込んだ成果物スナップショット。履歴再生の描画前でも、クライアントが
   * セッション単位の成果物エントリを表示できるようにする。成果物が無いセッションでは省略。
   */
  artifacts?: DaemonSessionArtifact[];
  /** True when response-mode history replay aborted after emitting a prefix. （response 方式の履歴再生が先頭部分だけを出した後に中断した場合に true） */
  partial?: true;
  /** Agent-provided replay failure detail when `partial` is true. （`partial` が true の時の、エージェントが提供した再生失敗の詳細） */
  replayError?: string;
  /** Compacted events for all completed turns (O(turns) size). （完了済みの全ターンを圧縮したイベント（サイズはターン数に比例）） */
  compactedReplay?: BridgeEvent[];
  /** Bounded replay events for the current incomplete turn. （現在の未完了ターンの、上限付き再生イベント） */
  liveJournal?: BridgeEvent[];
  /** Bounded in-memory lifecycle supplement for a persisted replay page. （永続化済み再生ページを補う、メモリ上の上限付きライフサイクルイベント） */
  lifecycleReplay?: BridgeEvent[];
  /** The lifecycle supplement does not cover the complete retained history. （ライフサイクル補足が、保持している履歴全体をカバーしていない） */
  lifecycleReplayIncomplete?: boolean;
  /** True when persisted records exist before the returned replay page. （返した再生ページより前に永続化レコードが存在する場合に true） */
  historyHasMore?: boolean;
  /**
   * Fallback pagination anchor: the oldest recordId in the last
   * persisted transcript page, read when the replay snapshot's
   * `history_truncated` marker carries none (live session whose
   * in-flight turn capped the journal
   * before any turn boundary). Clients use it as `beforeRecordId` when
   * no recordId is available in the retained window. Absent when no
   * anchor was needed or none could be read.
   *
   * 日本語
   * フォールバック用のページング基準点（anchor）: 最後の永続化トランスクリプトページ内で最も古い
   * recordId。再生スナップショットの `history_truncated` マーカーが基準点を持たない場合
   * （実行中ターンがターン境界より前にジャーナルの上限に達した稼働中セッション）に読み取る。
   * クライアントは、保持範囲内に recordId が無い時にこれを `beforeRecordId` として使う。
   * 基準点が不要だった場合や読み取れなかった場合は無し。
   */
  historyAnchorRecordId?: string;
  /** High-water mark event ID — client uses this as initial SSE cursor. （最新イベント ID（最高水位）。クライアントはこれを SSE 購読の初期カーソルとして使う） */
  lastEventId?: number;
  /**
   * Epoch token of the session's event bus. Clients echo it (with
   * `lastEventId`) on SSE subscribe so a daemon restart between this
   * response and the subscribe is detected deterministically instead of
   * via the numeric heuristic.
   *
   * 日本語
   * セッションのイベントバスのエポック（世代）トークン。クライアントは SSE 購読時に
   * （`lastEventId` と一緒に）これを返送する。これにより、この応答から購読までの間に
   * デーモンが再起動したことを、数値による推測ではなく確実に検出できる。
   */
  eventEpoch?: string;
  /**
   * Publish-time summary/unverified-seed boundary in eventEpoch, captured
   * with a full in-memory load snapshot. A suffix starting after this ID
   * excludes those sources, but may still be partial, truncated or degraded.
   * Zero places the boundary before the first event; absence is not zero.
   * Omitted for summary reads and persisted-page refreshes.
   *
   * 日本語
   * eventEpoch 内での、公開時の要約/未検証シード（seed）の境界。メモリ上の完全な load
   * スナップショットと一緒に記録される。この ID より後から始まる後続部分はそれらの出所を含まないが、
   * それでも部分的・切り詰め・劣化している可能性はある。0 は境界が最初のイベントより前にあることを
   * 意味し、無指定は 0 とは異なる。要約の読み取りや永続化ページの再読み込みでは省略される。
   */
  replayProjectionWatermark?: number;
  /**
   * True when publication retention or compaction failed at some point, so
   * `compactedReplay`/`liveJournal` may silently miss events. Clients
   * should prefer the full transcript over this replay.
   *
   * 日本語
   * 公開イベントの保持や圧縮がどこかで失敗し、`compactedReplay` / `liveJournal` がイベントを
   * 黙って取りこぼしている可能性がある場合に true。クライアントはこの再生より完全な
   * トランスクリプトを優先すべき。
   */
  replayDegraded?: boolean;
}

// 【補足】以下はトランスクリプト（会話記録）のページ単位読み取りと、ターン目次（turn index）の型。
// cursor / snapshot はページングの継続位置と一貫性確認のための不透明トークン。
export interface BridgeSessionTranscriptPageRequest {
  sessionId: string;
  cursor?: string;
  atRecordId?: string;
  snapshot?: string;
  beforeRecordId?: string;
  /** Internal newest-page read used to refresh an attached session's UI. （attach 済みセッションの UI を更新するための、内部的な最新ページ読み取り） */
  direction?: 'backward';
  limit?: number;
}

export interface BridgeSessionTranscriptPage {
  v: 1;
  sessionId: string;
  events: BridgeEvent[];
  nextCursor?: string;
  hasMore: boolean;
  startTime?: string;
  lastUpdated?: string;
  partial?: true;
  replayError?: string;
  targetRecordId?: string;
  hasOlder?: boolean;
}

export interface BridgeSessionTurnIndexPageRequest {
  sessionId: string;
  snapshot?: string;
  start?: number;
  limit?: number;
}

export interface BridgeSessionTurnIndexEntry {
  ordinal: number;
  turnId: string;
  kind: 'prompt' | 'realtime' | 'scheduled';
  promptId?: string;
  timestamp?: string;
  label: string;
  detail?: string;
}

export interface BridgeSessionTurnIndexPage {
  v: 1;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: BridgeSessionTurnIndexEntry[];
  startTime?: string;
  lastUpdated?: string;
}

// 【補足】セッションの分岐（branch / fork）要求。既存セッションの履歴（atRecordId 時点まで）を
// 引き継いだ新しいセッションを作る。結果は BridgeBranchSessionResult（復元済みか、永続化のみか）。
export interface BridgeBranchSessionRequest {
  name?: string;
  sourceType?: string;
  sourceId?: string;
  replayInheritedHistory?: boolean;
  atRecordId?: string;
  /** Daemon-internal target id used to prepare durable worktree metadata. （永続的な worktree メタデータを準備するために使う、デーモン内部の対象 ID） */
  targetSessionId?: string;
  /** Persist the fork without restoring it inside the bridge. （フォークを永続化するだけで、ブリッジ内では復元しない） */
  persistOnly?: boolean;
}

export interface BridgeSessionExecutionSnapshot {
  workspaceCwd: string;
  effectiveCwd: string;
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
  };
}

export interface BridgePersistedBranchedSession {
  sourceWarnings?: string[];
  sessionId: string;
  displayName: string;
  forkedFrom: { sessionId: string; displayName: string };
}

export interface BridgeBranchedSession
  extends BridgeRestoredSession,
    BridgePersistedBranchedSession {}

export type BridgeBranchSessionResult =
  | BridgeBranchedSession
  | BridgePersistedBranchedSession;

export interface BridgeSideTaskSessionRequest {
  name?: string;
}

export interface BridgeSideTaskSession extends BridgeRestoredSession {
  sourceWarnings?: string[];
  displayName: string;
  parentSessionId: string;
}

export interface BridgeForkAgentResult {
  sessionId: string;
  description: string;
  launched: boolean;
}

// 【補足】会話用ディレクトリの「期待される正体」。パスだけでなく device / inode（ファイルシステム上の
// 実体番号）まで固定することで、検証後にシンボリックリンク差し替え等で別ディレクトリにすり替えられる
// 攻撃（TOCTOU: 検査時と使用時の食い違い）を防ぐ。
export interface BridgeConversationDirectoryExpectation {
  canonicalSessionId: string;
  root: {
    canonicalPath: string;
    device: number;
    inode: number;
  };
  child: {
    name: string;
    canonicalPath: string;
    device: number;
    inode: number;
  };
}

// 【補足】セッションの作業ディレクトリ変更（cd）要求。channel-harness.ts の changeSessionCwd() が
// 拡張メソッド sessionCd として子プロセスへ転送する。
export interface ChangeSessionCwdRequest {
  path: string;
  /**
   * Server-controlled containment roots. When present, the agent-side
   * sessionCd handler verifies (after its own realpath) that the
   * canonical target is under one of these roots. Only set by daemon-owned
   * relocation paths; direct user cd omits this field, preserving existing
   * behavior.
   *
   * 日本語
   * サーバーが管理する封じ込め用のルート群。指定時、エージェント側の sessionCd ハンドラは
   * （自身で realpath を解決した後に）正規化した移動先がこれらのルートのいずれかの配下にあるか検証する。
   * デーモン所有の移設経路でのみ設定され、ユーザーによる直接の cd ではこのフィールドを省略して
   * 既存の挙動を保つ。
   */
  allowedRoots?: string[];
  /**
   * Private daemon capability for a Live conversation directory. The ACP
   * child validates the authenticated parent, private root, and direct child
   * before this may bypass the independent global folder-trust registry.
   *
   * 日本語
   * Live 会話ディレクトリ用のデーモン専用の非公開能力。ACP 子プロセスは、認証済みの親・非公開ルート・
   * 直下の子ディレクトリであることを検証してから、独立したグローバルのフォルダ信頼（folder-trust）
   * 登録簿の確認を迂回することを許す。
   */
  managedRelocation?: 'live-conversation';
  /**
   * Exact daemon-pinned identity for a standalone Conversations child.
   * The bridge forwards this proof verbatim; the ACP child validates it
   * before and after mutating the session Config.
   *
   * 日本語
   * 独立した Conversations 子ディレクトリについて、デーモンが固定した正確な正体。
   * ブリッジはこの証明をそのまま転送し、ACP 子プロセスはセッションの Config を変更する前後で検証する。
   */
  conversationDirectoryExpectation?: BridgeConversationDirectoryExpectation;
  /**
   * Daemon-internal: the caller itself owns the reset-pending admission
   * barrier for this session (the worktree handoff arms it for the whole
   * transfer) and may relocate while it is armed. Only the handoff route
   * sets this; the user cd route constructs its request literally, so an
   * external client cannot inject the flag.
   *
   * 日本語
   * デーモン内部用: 呼び出し側自身がこのセッションの「リセット保留中」受付バリアを所有しており
   * （worktree の引き渡し（handoff）は転送の間ずっとこれを張る）、張られている間でも移設してよい。
   * これを設定するのは handoff ルートだけ。ユーザーの cd ルートは要求をリテラルで組み立てるので、
   * 外部クライアントがこのフラグを注入することはできない。
   */
  allowWhileResetPending?: boolean;
}

export interface ChangeSessionCwdResult {
  sessionId: string;
  previousCwd: string;
  newCwd: string;
  warnings: string[];
}

// 【補足】以下はワークスペースのメモリ（エージェントが覚えておく知識。QWEN.md や自動メモリ）を
// remember（追記）/ forget（削除）/ dream（整理・重複排除）する操作の型。
// scope の 'project' はプロジェクト単位、'user' はユーザー全体（ホームディレクトリ側）のメモリ。
export type BridgeWorkspaceMemoryRememberContextMode = 'workspace' | 'clean';
export type BridgeWorkspaceMemoryRememberTargetScope = 'project' | 'user';
export type BridgeAutoMemoryTopic =
  | 'user'
  | 'feedback'
  | 'project'
  | 'reference';

export interface BridgeWorkspaceMemoryRememberRequest {
  content: string;
  contextMode: BridgeWorkspaceMemoryRememberContextMode;
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
}

export interface BridgeWorkspaceMemoryRememberResult {
  summary?: string;
  filesTouched: string[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface BridgeWorkspaceMemoryForgetRequest {
  query: string;
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
}

export interface BridgeWorkspaceMemoryForgetMatch {
  topic: BridgeAutoMemoryTopic;
  summary: string;
  filePath: string;
}

export interface BridgeWorkspaceMemoryForgetResult {
  summary?: string;
  removedEntries: BridgeWorkspaceMemoryForgetMatch[];
  touchedTopics: BridgeAutoMemoryTopic[];
  touchedScopes: Array<'user' | 'project'>;
}

export interface BridgeWorkspaceMemoryDreamResult {
  summary?: string;
  touchedTopics: BridgeAutoMemoryTopic[];
  dedupedEntries: number;
}

/**
 * Wire-format mirror of `DaemonPendingInteraction*` in
 * `packages/sdk-typescript/src/daemon/types.ts`; keep fields synchronized.
 * Pending interaction details are exposed by live session status endpoints.
 *
 * 日本語
 * `packages/sdk-typescript/src/daemon/types.ts` の `DaemonPendingInteraction*` の通信形式（wire format）上の
 * 写し。フィールドを同期させておくこと。保留中のやり取り（権限確認やユーザーへの質問など、
 * ユーザーの応答待ち）の詳細は、稼働中セッションの status エンドポイントで公開される。
 */
export interface BridgePendingInteractionOption {
  optionId: string;
  label?: string;
  kind?: string;
}

export interface BridgePendingPermissionInteraction {
  requestId: string;
  kind: 'permission';
  createdAt: string;
  action: {
    type?: string;
    title?: string;
    content?: unknown;
    locations?: unknown;
    input?: unknown;
  };
  options: BridgePendingInteractionOption[];
}

export interface BridgePendingUserQuestion {
  /** Key to use in `PermissionResponse.answers` when voting. （投票（回答）時に `PermissionResponse.answers` で使うキー） */
  answerKey: string;
  header?: string;
  question?: string;
  options?: Array<{ label?: string; description?: string }>;
  multiSelect?: boolean;
  // 【補足】インデックスシグネチャ。上記以外の任意のキーも unknown 型で許容する（将来の拡張用）。
  [key: string]: unknown;
}

// 【補足】ask_user_question（エージェントからユーザーへの質問）の保留中やり取り。
export interface BridgePendingUserQuestionInteraction {
  requestId: string;
  kind: 'user_question';
  createdAt: string;
  title?: string;
  questions: BridgePendingUserQuestion[];
  options: BridgePendingInteractionOption[];
}

// 【補足】容量回収の候補となるアイドルチャネル。lastUsedAt が古いものから回収される【推測】。
export interface BridgeIdleChannelCandidate {
  channelId: string;
  runtimeEpoch: number;
  lastUsedAt: number;
}

// 【補足】以下はワークスペースのランタイム（子プロセス群）停止の 2 段階プロトコルの型。
// 1. プレビュー: BridgeRuntimeStopSnapshot を取得し、影響を受けるセッション一覧と stopToken を得る。
// 2. 確定: BridgeRuntimeStopRequest でスナップショットの値をそのまま返送して停止する。
// プレビュー後に状況が変わっていれば（epoch やセッションが変化）確定は拒否される。
export interface BridgeRuntimeStopRequest {
  confirmInterruptions: true;
  expectedChannelId: string;
  expectedRuntimeEpoch: number;
  expectedStopToken: string;
  expectedSessionIds: string[];
}

export interface BridgeRuntimeStopSession {
  sessionId: string;
  displayName?: string;
  hasActivePrompt: boolean;
  queuedPrompts: number;
  isWaitingForPermission: boolean;
  isWaitingForUserQuestion: boolean;
  hasRunningBackgroundTasks?: boolean;
}

/** One live channel addressed by a workspace runtime stop. （ワークスペースのランタイム停止の対象となる稼働中チャネル 1 つ） */
export interface BridgeRuntimeStopChannel {
  channelId: string;
  runtimeEpoch: number;
  executionEngine?: BridgeExecutionEngine;
}

export interface BridgeRuntimeStopResult {
  /** The first stopped channel: workspace control when it was live. （最初に停止したチャネル。稼働していればワークスペース制御用チャネル） */
  channelId: string;
  /** The newest epoch among the stopped channels. （停止したチャネルの中で最新の epoch） */
  runtimeEpoch: number;
  channels: BridgeRuntimeStopChannel[];
  stopToken: string;
  state: 'stopping' | 'stopped' | 'incomplete' | 'failed';
  stopped: boolean;
  released: boolean;
  affectedSessionIds: string[];
  closedSessionIds: string[];
  interruptedSessionIds: string[];
  remainingSessionIds: string[];
  error?: string;
}

/**
 * A stop confirmation must echo `stopToken`, `channelId`, `runtimeEpoch` and
 * the exact session IDs. Any channel started later raises `runtimeEpoch`, so a
 * confirmation never reaches a channel or session it did not preview.
 *
 * 日本語
 * 停止の確定要求は `stopToken`・`channelId`・`runtimeEpoch` と正確なセッション ID 群を
 * 返送しなければならない。後から起動したチャネルは `runtimeEpoch` を引き上げるので、確定要求が
 * プレビューしていないチャネルやセッションに届くことは決してない。
 */
export interface BridgeRuntimeStopSnapshot {
  /** The first listed channel: workspace control when it is live. （一覧の最初のチャネル。稼働していればワークスペース制御用チャネル） */
  channelId?: string;
  /** The newest epoch among the listed channels. （一覧のチャネルの中で最新の epoch） */
  runtimeEpoch: number;
  /** Every live channel, workspace control first. （稼働中の全チャネル。ワークスペース制御用が先頭） */
  channels: BridgeRuntimeStopChannel[];
  stopToken: string;
  blockedReasons: string[];
  sessions: BridgeRuntimeStopSession[];
  lastStop?: BridgeRuntimeStopResult;
}

// 【補足】ワークスペースのランタイム（子プロセス群）のライフサイクル状態のスナップショット。
// cold=未起動、starting=起動中、active=作業中、idle=待機中、stopping=停止中。
export interface BridgeWorkspaceRuntimeLifecycleSnapshot {
  /** Aggregate over every engine channel. （全エンジンのチャネルを集約した値） */
  state: 'cold' | 'starting' | 'active' | 'idle' | 'stopping';
  /** Aggregate: some engine channel is live. （集約値: いずれかのエンジンのチャネルが稼働中） */
  runtimeLive: boolean;
  /**
   * The workspace-control channel's own epoch while it is live; otherwise the
   * epoch source's current value.
   *
   * 日本語
   * ワークスペース制御用チャネルが稼働中ならその epoch、そうでなければ epoch 発行元の現在値。
   */
  runtimeEpoch: number;
  /** Aggregate over every engine channel. （全エンジンのチャネルを集約した値） */
  activeWork: boolean;
  /**
   * Lifecycle of the Legacy channel, which serves workspace control
   * (workspace status and commands, MCP, Skills, preheat) on a paired Bridge.
   * Omitted when the Bridge has one channel: the aggregate fields describe it.
   *
   * 日本語
   * Legacy チャネルのライフサイクル。対構成（paired）のブリッジでは、Legacy チャネルが
   * ワークスペース制御（ワークスペースの状態とコマンド、MCP、スキル、preheat）を担当する。
   * ブリッジのチャネルが 1 つだけの場合は省略され、集約フィールドがそれを表す。
   */
  workspaceControl?: 'cold' | 'starting' | 'live' | 'stopping';
}

// 【補足】保留中のやり取りの判別共用体（discriminated union）。`kind` フィールド
// （'permission' / 'user_question'）の値で TypeScript が型を自動的に絞り込める。
export type BridgePendingInteraction =
  | BridgePendingPermissionInteraction
  | BridgePendingUserQuestionInteraction;

// 【補足】セッション一覧・status API が返すセッション 1 件の要約。稼働中セッションと
// 永続化のみのセッションの両方を表し、一部フィールドは稼働中のみ存在する。
/** Wire-format mirror of the SDK's `DaemonSessionSummary`; keep fields synchronized. （SDK の `DaemonSessionSummary` の通信形式上の写し。フィールドを同期させておくこと） */
export interface BridgeSessionSummary {
  sessionId: string;
  workspaceCwd: string;
  createdAt: string;
  updatedAt?: string;
  /** Recorded ISO time of the latest real user input on the active main branch.
   * Absent when unavailable; never substitute createdAt or updatedAt.
   * （有効なメインブランチ上で最後に実際のユーザー入力があった記録時刻（ISO）。
   * 取得できなければ無し。createdAt や updatedAt で代用してはならない） */
  lastUserPromptAt?: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /** Id of the session that spawned this one (via `create_sub_session`), or
   * absent for a top-level session. Lets a UI link a sub-session back to its
   * parent. Immutable — set when the session is created.
   * （このセッションを（`create_sub_session` で）生成したセッションの ID。トップレベルなら無し。
   * UI がサブセッションから親へのリンクを張れるようにする。不変で、作成時に設定される） */
  parentSessionId?: string;
  /** Immutable creator attribution, absent on legacy/unattributed sessions. （不変の作成者情報。旧来の/出所不明のセッションでは無し） */
  sourceType?: string;
  /** Optional source-specific identifier paired with `sourceType`. （`sourceType` と対になる出所固有の識別子（任意）） */
  sourceId?: string;
  clientCount: number;
  hasActivePrompt: boolean;
  /** Prompts admitted but not yet finished (running + queued). Flips
   * synchronously at admission, before promptActive — covers the
   * attachment-resolution window hasActivePrompt alone misses.
   * （受け付け済みだが未完了のプロンプト数（実行中 + キュー待ち）。受け付け時に promptActive より前に
   * 同期的に変化するので、hasActivePrompt だけでは見逃す添付ファイル解決中の時間帯もカバーする） */
  pendingPromptCount?: number;
  /** Per-session active-work observation. `idle` is emitted only from a
   * fresh snapshot that covers every negotiated hold category.
   * （セッション単位の active-work 観測結果。`idle` は、交渉済みの全 hold カテゴリをカバーする
   * 新鮮なスナップショットからのみ出される） */
  activeWorkState?: 'active' | 'idle' | 'unknown' | 'unsupported';
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  /** True while a non-question permission request awaits a response. （質問以外の権限要求が応答待ちの間は true） */
  isWaitingForPermission?: boolean;
  /** True while an ask_user_question request awaits a response. （ask_user_question 要求が応答待ちの間は true） */
  isWaitingForUserQuestion?: boolean;
  /** Number of permission or user-question interactions awaiting a response. （応答待ちの権限要求・ユーザー質問の件数） */
  pendingInteractionCount?: number;
  /** True when the most recently completed turn failed. （直近に完了したターンが失敗した場合に true） */
  hasTurnError?: boolean;
  /**
   * Persisted prompt-ledger evidence that the session's latest prompt was cut
   * off mid-flight; a list-surface hint that opening the session can offer
   * "Continue execution". Absent without ledger evidence; never `false`.
   *
   * 日本語
   * セッションの最新プロンプトが処理途中で打ち切られたという、永続化済みプロンプト台帳
   * （prompt-ledger）上の証拠。セッションを開くと「実行を続ける」を提示できることを一覧画面に
   * 示すヒント。台帳の証拠が無ければ無し（`false` になることはない）。
   */
  needsContinuation?: boolean;
  /** Present for live sessions in status and workspace-list responses. （status やワークスペース一覧の応答で、稼働中セッションの場合に存在する） */
  turnError?: {
    message: string;
    code?: string;
    errorKind?: string;
  };
  /**
   * Pending approvals/questions that can be resolved through the vote API.
   * Present for live sessions in status and workspace-list responses.
   *
   * 日本語
   * 投票（vote）API で解決できる保留中の承認・質問。status やワークスペース一覧の応答で、
   * 稼働中セッションの場合に存在する。
   */
  pendingInteractions?: BridgePendingInteraction[];
  isArchived?: boolean;
  isPinned?: boolean;
  pinnedAt?: string;
  groupId?: string | null;
  /** Quick color grouping tag; mutually exclusive with `groupId` in the UI. （簡易的な色分けタグ。UI 上では `groupId` と排他） */
  color?: SessionGroupPresetColor | null;
  /** Present when the session was created with worktree isolation. （worktree 分離付きで作成されたセッションの場合に存在する） */
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
    baseBranch?: string;
    worktreeRemoved?: { archiveKey: string };
    canRestore?: boolean;
  };
  /** Present when the session was created with a new branch. （新しいブランチ付きで作成されたセッションの場合に存在する） */
  branch?: { name: string; baseBranch: string; baseCommit?: string };
  /**
   * The HEAD captured at creation for a plain session (no branch/worktree
   * meta) — its immutable start commit for the change overview's commit
   * fallback. Branch/worktree sessions carry it on their meta instead.
   *
   * 日本語
   * 通常のセッション（branch/worktree メタ無し）の作成時に記録した HEAD。変更概要のコミット用
   * フォールバックが使う不変の開始コミット。branch/worktree セッションは代わりに各メタに持つ。
   */
  baseCommit?: string;
  /**
   * GitHub PRs bound to the session, in binding order (last = latest). A
   * session can produce several PRs (stacked or follow-up work).
   *
   * 日本語
   * セッションに紐付いた GitHub の PR。紐付けた順（最後が最新）。1 つのセッションが
   * 複数の PR（積み重ね（stacked）や追加作業）を生むことがある。
   */
  prs?: SessionPrInfo[];
  /**
   * Session artifact count, present when non-zero. Live entries carry the
   * live public count; there, absent means ZERO — the in-memory store is
   * authoritative, and the list merge drops a stale sidecar-derived count
   * when the live entry omits the field — EXCEPT while
   * `artifactCountPending` is true (see there). Persisted summaries are
   * enriched best-effort from the artifact summary sidecar with the
   * restorable count; there, absent means unknown (no sidecar / older
   * daemon), not zero.
   *
   * 日本語
   * セッションの成果物の件数。0 でない時に存在する。稼働中エントリは現在の公開件数を持ち、
   * そこでは無指定は 0 を意味する（メモリ上のストアが正であり、稼働中エントリがこのフィールドを
   * 省いた場合、一覧のマージはサイドカー由来の古い件数を捨てる）。ただし `artifactCountPending` が
   * true の間は例外（そちらを参照）。永続化済みの要約は、成果物要約のサイドカーファイルから
   * 復元可能な件数でベストエフォートに補われる。そこでは無指定は 0 ではなく不明
   * （サイドカー無し / 古いデーモン）を意味する。
   */
  artifactCount?: number;
  /**
   * True while the session's artifact restore is still in flight: the
   * entry is live, but its store is not hydrated yet, so `artifactCount`
   * is omitted and MUST NOT be read as zero. The list merge keeps the
   * sidecar-enriched count for such rows. Absent once the restore settles.
   *
   * 日本語
   * セッションの成果物の復元がまだ進行中の間は true: エントリは稼働中だがストアがまだ
   * 読み込まれて（hydrate されて）いないため `artifactCount` は省略され、それを 0 と読んでは
   * ならない。一覧のマージはこうした行についてサイドカー由来の件数を保持する。
   * 復元が決着すると無くなる。
   */
  artifactCountPending?: boolean;
  /**
   * List-facing projection of the session's Goal, read from the goal
   * sidecar on disk — present for unloaded and archived sessions too,
   * unlike the live-only Goals listing. Absent when the session has no
   * goal (or none journaled yet).
   *
   * 日本語
   * ディスク上の goal サイドカーから読み取った、一覧向けのセッションの Goal（目標）の投影。
   * 稼働中のみの Goals 一覧と違い、未読み込みやアーカイブ済みのセッションにも存在する。
   * セッションに goal が無い（またはまだ記録されていない）場合は無し。
   */
  goal?: BridgeSessionGoalInfo;
}

/**
 * The goal sidecar's wire projection: identity + lifecycle state, no
 * budgets or spend (the Goals page remains the detail surface).
 *
 * 日本語
 * goal サイドカーの通信形式上の投影: 識別情報とライフサイクル状態のみで、予算や消費量は含まない
 * （詳細は引き続き Goals ページで表示する）。
 */
export interface BridgeSessionGoalInfo {
  status: GoalStatus;
  objective: string;
  /** ISO time of the goal's last transition. （goal が最後に状態遷移した時刻（ISO）） */
  updatedAt: string;
}

/** Original event-bus cursor captured when a prompt id was first admitted. （プロンプト ID が最初に受け付けられた時点で記録したイベントバスのカーソル） */
export interface BridgePromptAdmissionWatermark {
  lastEventId: number;
  eventEpoch: string;
}

/**
 * In-memory equality token for daemon-observed session-catalog changes.
 * `generation` is unique to a bridge instance; `revision` increases
 * monotonically within it. The only supported operation is equality over
 * the whole pair — no revision arithmetic, no cross-generation comparison,
 * and conservative extra increments are allowed.
 *
 * 日本語
 * デーモンが観測したセッション一覧（カタログ）の変更を比較するための、メモリ上の等価判定トークン。
 * `generation` はブリッジのインスタンスごとに一意で、`revision` はその中で単調増加する。
 * サポートする操作は組全体の等価比較だけで、revision の算術や世代をまたいだ比較はせず、
 * 念のための余分な加算も許される。
 * 【補足】クライアントは前回の値と比べて「一覧が変わったか」だけを判定する（ETag に近い使い方）。
 */
export interface BridgeSessionCatalogVersion {
  readonly generation: string;
  readonly revision: number;
}

/**
 * A session's live canonical Goal state, as reported by the `qwen --acp`
 * child. `active` remains as a compatibility projection for existing hosts.
 *
 * 日本語
 * `qwen --acp` 子プロセスが報告する、セッションの稼働中の正規 Goal 状態。
 * `active` は既存のホスト向けの互換用の投影として残している。
 */
export interface BridgeSessionGoal {
  snapshot: GoalSnapshotV2;
  active: {
    condition: string;
    /** Canonical Goal turns completed so far. （これまでに完了した正規の Goal ターン数） */
    iterations: number;
    setAt: number;
    /** Why the Goal last stopped, or the verifier's most recent reason. （Goal が最後に停止した理由、または検証者（verifier）の直近の理由） */
    lastReason?: string;
  } | null;
}

// 【補足】セッションに紐付いた GitHub PR の情報。
export interface SessionPrInfo {
  number: number;
  url: string;
  /** Snapshot of the PR's state at last bind/refresh; optional. （最後の紐付け/更新時点の PR の状態（任意）） */
  state?: 'open' | 'merged' | 'closed';
  /**
   * Binding provenance: `create`/`worktree` are the session's own delivery
   * units; `review` is a PR merely mentioned in a review/verify command and is
   * not this session's work. Absent on bindings persisted before provenance.
   *
   * 日本語
   * 紐付けの由来: `create` / `worktree` はセッション自身の成果物の単位。`review` は
   * review/verify コマンドで言及されただけの PR で、このセッションの作業ではない。
   * 由来の記録が導入される前に永続化された紐付けでは無し。
   */
  source?: 'create' | 'worktree' | 'review';
  /**
   * The job this session does for the PR (role-aware bound delivery);
   * assigned by the command-position backfill or the metadata route.
   * Absent means untyped.
   *
   * 日本語
   * このセッションが PR に対して行う役割（役割を意識した紐付け配信）。コマンド位置からの
   * 後埋め（backfill）またはメタデータのルートが割り当てる。無指定は役割未分類を意味する。
   */
  role?: 'review' | 'verify' | 'fix';
  /** Issues the PR closes, snapshotted by the daemon refresh; optional. （PR がクローズする Issue。デーモンの更新時に記録される（任意）） */
  issues?: SessionPrIssueInfo[];
}

export interface SessionPrIssueInfo {
  number: number;
  url: string;
  state?: 'open' | 'completed' | 'not_planned';
}

// 【補足】セッションのメタデータ（表示名・PR 紐付け）更新要求。
export interface SessionMetadataUpdate {
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /** Issues are daemon-derived, never client-bound — the input omits them. （Issue はデーモンが導出するもので、クライアントが紐付けることはない。そのため入力からは除外している） */
  pr?: Omit<SessionPrInfo, 'issues'>;
  /** Full binding list after the update (return value only; ignored on input). （更新後の紐付け一覧全体（戻り値専用。入力では無視される）） */
  prs?: SessionPrInfo[];
}

// 【補足】セッション退役（retirement）関連の型を再公開（re-export）しつつ、このファイル内でも使うため
// import もしている。ESM では export ... from と import は別物なので両方必要。
export type {
  SessionRetirementIdentity,
  SessionRetirementReceipt,
} from './session-retirement.js';
import type {
  SessionRetirementIdentity,
  SessionRetirementReceipt,
} from './session-retirement.js';

// 【補足】AcpSessionBridge.closeSession() のオプション。
export interface CloseSessionOpts {
  cause?: 'workspace_runtime_stop';
  /** Explicit client close cancels active work as user intent. （クライアントによる明示的なクローズは、ユーザーの意図として実行中の作業を取り消す） */
  cancelReason?: 'user';
  /**
   * Attempt to close without interrupting known active work. A negotiated
   * child confirms atomically; refusal, uncertainty, or unsafe local state
   * leaves the session live.
   *
   * 日本語
   * 既知の実行中作業を中断せずにクローズを試みる。交渉済みの子はこれを原子的（atomic）に確認し、
   * 拒否・不確実・ローカル状態が安全でない場合はセッションを稼働したままにする。
   */
  closeIfUnheld?: boolean;
  /** Refuse the close unless the owning runtime confirms the session is idle. （所有するランタイムがセッションのアイドルを確認しない限りクローズを拒否する） */
  requireIdle?: boolean;
  /** Override the default `'client_close'` reason in the `session_closed` event. （`session_closed` イベントの既定の理由 `'client_close'` を上書きする） */
  reason?: string;
  /**
   * Require pending recorder writes to flush successfully. All closes await
   * the ACP child acknowledgement and may cancel in-flight turns even when
   * the close attempt ultimately fails.
   *
   * 日本語
   * 保留中の記録（recorder）書き込みが正常にフラッシュされることを要求する。どのクローズも
   * ACP 子プロセスの確認応答を待ち、最終的にクローズが失敗した場合でも実行中のターンを
   * 取り消すことがある。
   */
  requireAgentClose?: boolean;
  /**
   * Require a durable close acknowledgement before deleting session data.
   * A timed-out caller leaves the close running on its original channel.
   *
   * 日本語
   * セッションデータを削除する前に、永続的なクローズ確認応答を要求する。
   * タイムアウトした呼び出し側は、クローズを元のチャネル上で実行させたままにする。
   */
  forDeletion?: boolean;
  /**
   * Bound the agent-close round trip. The close notification is otherwise
   * unbounded (it only loses to transport close), which is correct for an
   * ordinary close but not when the caller already has reason to believe the
   * child cannot answer. A timeout lands in the same unknown-outcome recovery
   * as any other non-definitive failure. For deletion, it bounds the caller's
   * wait while the pending close continues.
   *
   * 日本語
   * エージェントへのクローズ往復に上限を設ける。指定しなければクローズ通知は無期限
   * （通信路が閉じた時だけ負ける）で、通常のクローズではそれが正しいが、子が応答できないと
   * 呼び出し側が既に考えている場合には適さない。タイムアウトは、他の確定的でない失敗と同じ
   * 「結果不明」の回復処理に入る。削除の場合は、保留中のクローズを続けたまま呼び出し側の待ちだけを制限する。
   */
  agentCloseTimeoutMs?: number;
}

// 【補足】HTTP 要求ごとの呼び出しコンテキスト。sendPrompt() 等の第 2 引数として渡される。
// クライアント識別・ループバック判定に加え、多くは「デーモン内部専用」のフィールドで、
// HTTP の要求本文からは決して設定されない（外部から偽装できないようにするため）。
export interface BridgeClientRequestContext {
  /** Daemon-issued client id echoed through the HTTP transport header. （HTTP のヘッダー経由で返送された、デーモン発行のクライアント ID） */
  clientId?: string;
  /**
   * `true` when the request arrived from a loopback peer (kernel-stamped
   * `req.socket.remoteAddress` ∈ {`127.0.0.1`, `::1`, `::ffff:127.0.0.1`}).
   * Populated by permission-vote routes for the `local-only` mediation
   * policy; other routes leave this undefined.
   *
   * **Security**: this is NOT computed from `X-Forwarded-For` or any
   * other forwardable HTTP header — those are forgeable. Callers that
   * reverse-proxy `qwen serve` should not rely on `local-only` (use a
   * dedicated daemon or `designated` policy instead).
   *
   * 日本語
   * 要求がループバックの相手（カーネルが記録した `req.socket.remoteAddress` が
   * {`127.0.0.1`, `::1`, `::ffff:127.0.0.1`} のいずれか）から届いた場合に `true`。
   * `local-only` 調停ポリシーのために権限投票ルートが設定し、他のルートは undefined のまま。
   *
   * **セキュリティ**: これは `X-Forwarded-For` などの転送可能な HTTP ヘッダーからは計算しない
   * （それらは偽造できる）。`qwen serve` をリバースプロキシの背後に置く場合は `local-only` に
   * 頼らず、専用のデーモンか `designated` ポリシーを使うこと。
   */
  fromLoopback?: boolean;
  /**
   * Caller-generated correlation id for non-blocking prompt mode.
   * When present, the bridge stamps turn-scoped event envelopes with this id.
   * The legacy `turn_complete.data.promptId` / `turn_error.data.promptId`
   * fields remain populated so the SDK's `prompt()` can match the terminal
   * SSE event to the pending HTTP 202 request.
   *
   * 日本語
   * 非ブロッキングのプロンプトモードで呼び出し側が生成する相関 ID。指定時、ブリッジは
   * ターン単位のイベント封筒にこの ID を刻む。従来の `turn_complete.data.promptId` /
   * `turn_error.data.promptId` フィールドも引き続き設定されるので、SDK の `prompt()` は
   * 終端の SSE イベントと保留中の HTTP 202 要求を対応付けられる。
   */
  promptId?: string;
  /**
   * Set at a client-facing prompt admission boundary, and by a sub-session
   * launch that names its sending session.
   *
   * 日本語
   * クライアント向けのプロンプト受け付け境界、および送信元セッションを名乗るサブセッション起動で設定される。
   * 【補足】「人間（または別セッション）が入力した本物のユーザープロンプト」であることを示す。
   */
  userPrompt?: true;
  /** The session that sent this prompt from another session. （別のセッションからこのプロンプトを送ったセッション） */
  promptSource?: { sessionId: string; workspaceCwd: string };
  /**
   * Internal originator for a daemon-owned mid-turn message promoted into the
   * normal prompt FIFO. It was authenticated when the message was enqueued, so
   * promotion may still deliver it after that client detaches; turn capabilities
   * that require a live client must re-check attachment. Transport routes never
   * populate this field from request input.
   *
   * 日本語
   * デーモン所有のターン途中メッセージ（mid-turn message）を通常のプロンプト FIFO に昇格させた時の、
   * 内部的な発信元。キュー投入時に認証済みなので、そのクライアントが切断した後でも昇格により
   * 配信されることがある。稼働中のクライアントを必要とするターン機能は接続状態を再確認しなければならない。
   * トランスポートのルートが要求入力からこのフィールドを設定することはない。
   */
  promotedMidTurn?: { originatorClientId?: string };
  /**
   * Internal synchronous admission signal. The bridge invokes it only after
   * the prompt owns a pending-queue slot. Transport routes never populate it
   * from request input.
   *
   * 日本語
   * 内部用の同期的な受け付け通知。ブリッジはプロンプトが保留キューの枠を確保した後にだけ呼ぶ。
   * トランスポートのルートが要求入力から設定することはない。
   */
  onPromptAdmitted?: () => void;
  /** Internal cancellation while a guarded prompt waits for its ACP write. （ガード付きプロンプトが ACP への書き込みを待っている間の内部的な取り消しシグナル） */
  dispatchSignal?: AbortSignal;
  /**
   * For continuation requests, resolve accepted only after the first dispatch
   * fence succeeds and the ACP write begins. Do not wait for the turn to finish.
   *
   * 日本語
   * 継続（continuation）要求では、最初の送出フェンスを通過して ACP への書き込みが始まってから
   * 受理として解決する。ターンの完了までは待たない。
   */
  requireDispatchAck?: boolean;
  /** Internal signal when the prompt write begins and may reach the ACP child. （プロンプトの書き込みが始まり、ACP 子プロセスに届く可能性が生じた時の内部通知） */
  onPromptWriteStarted?: () => void;
  /** Internal signal after the bridge writes the queued prompt to ACP. （キュー待ちのプロンプトをブリッジが ACP に書き込んだ後の内部通知） */
  onPromptDispatched?: () => void;
  /** Internal authorization check when dequeuing a prompt and before its ACP write. （プロンプトをキューから取り出す時と ACP に書き込む前に行う内部的な認可チェック） */
  assertCanDispatch?: () => void;
  /**
   * Internal authorization check after the agent classifies a continuation
   * and before the bridge admits its turn. HTTP routes never receive it as
   * request input; an old workspace generation may throw to refuse the turn.
   *
   * 日本語
   * エージェントが継続を分類した後、ブリッジがそのターンを受け付ける前に行う内部的な認可チェック。
   * HTTP ルートが要求入力として受け取ることはない。古いワークスペース世代なら例外を投げてターンを拒否できる。
   */
  assertCanContinue?: () => void;
  /**
   * If supplied, admit only this actual interruption classification, not a
   * stale classification previously read by a recovery-listing caller.
   *
   * 日本語
   * 指定時、回復一覧の呼び出し側が以前に読んだ古い分類ではなく、実際の中断分類がこれと一致する
   * 場合のみ受け付ける。
   */
  expectedInterruption?: 'interrupted_prompt' | 'interrupted_turn';
  /** Approval mode required for the delegated turn. （委譲されたターンに必要な承認モード） */
  expectedApprovalMode?: ApprovalMode;
  /** The live mode before the switch. Older children still enforce expectedApprovalMode. （切り替え前の現在のモード。古い子プロセスは引き続き expectedApprovalMode を強制する） */
  approvalModeBeforeStart?: ApprovalMode;
  /**
   * Internal model input that replaces the public prompt only inside the
   * trusted ACP child. The bridge still echoes and persists `PromptRequest`
   * unchanged. HTTP routes never populate this from request input.
   *
   * 日本語
   * 信頼された ACP 子プロセスの中でだけ、公開プロンプトの代わりにモデルへ渡す内部入力。
   * ブリッジは `PromptRequest` を変えずに返送・永続化する。HTTP ルートが要求入力から設定することはない。
   */
  modelPrompt?: string;
  /** Server-owned child reservation, never taken from prompt metadata. （サーバーが所有する子プロセス側の予約。プロンプトのメタデータから取ることはない） */
  turnSkillLease?: string;
  /** Original text explicitly declared by a supported submission producer. （対応する送信元が明示的に宣言した元のテキスト） */
  submittedPrompt?: string;
  /** User-facing projection supplied by an authenticated channel worker. （認証済みのチャネルワーカーが提供する、ユーザー向けの表示用テキスト） */
  promptDisplayText?: string;
  /**
   * Trusted channel-turn classification injected by the daemon prompt route
   * after validating the channel-worker prompt authorization. Never
   * populated from caller-controlled ACP metadata: `sendPrompt` strips the
   * wire key from untrusted callers and re-injects it only from this flag.
   *
   * 日本語
   * チャネルワーカーのプロンプト認可を検証した後に、デーモンのプロンプトルートが注入する
   * 信頼済みの「チャネルターン」分類。呼び出し側が制御できる ACP メタデータから設定されることはない:
   * `sendPrompt` は信頼できない呼び出し側から来た通信上のキーを取り除き、このフラグからのみ再注入する。
   */
  channelPrompt?: boolean;
  channelWorkflowOrigin?: ChannelWorkflowOrigin;
  /** Trusted Channel delivery correlation injected by the daemon prompt
   * route. Never populated from caller-controlled ACP metadata.
   * （デーモンのプロンプトルートが注入する、信頼済みのチャネル配信の相関情報。
   * 呼び出し側が制御できる ACP メタデータから設定されることはない） */
  channelDelivery?: {
    deliveryId: string;
    target: {
      channelName: string;
      type: 'user' | 'chat';
      id: string;
    };
  };
  /**
   * Internal: set ONLY by `continueSession` to re-arm the continuation meta
   * key that `sendPrompt` strips from untrusted callers. HTTP routes never
   * populate this from request input, so an external caller cannot use it to
   * smuggle a continuation through the prompt path.
   *
   * 日本語
   * 内部用: `continueSession` だけが設定し、`sendPrompt` が信頼できない呼び出し側から取り除く
   * 継続用メタキーを再び有効にする。HTTP ルートが要求入力から設定することはないので、外部の
   * 呼び出し側がプロンプト経路を通じて継続をこっそり持ち込むことはできない。
   */
  continue?: boolean;
  /** Explicit confirmation to resume a legacy cancellation of unknown intent. （意図が不明な旧来の取り消しから再開することへの明示的な確認） */
  confirmCancellation?: string;
  /**
   * Internal recovery identity accepted only by the Hosted Harness private
   * continuation route. The ACP child verifies it against the current durable
   * `results_ready` checkpoint before the bridge admits a model continuation.
   *
   * 日本語
   * ホスト型ハーネスの非公開の継続ルートだけが受け付ける、内部的な回復用の識別情報。ACP 子プロセスは、
   * ブリッジがモデルの継続を受け付ける前に、現在の永続的な `results_ready` チェックポイントと照合する。
   */
  managedRuntimeContinuation?: {
    checkpointId: string;
    activationId: string;
  };
  /**
   * Internal: set ONLY after load/resume when the child hinted that a trailing
   * ask_user_question should be re-hung. HTTP routes never populate this from
   * request input.
   *
   * 日本語
   * 内部用: load/resume の後、末尾の ask_user_question を再び掛け直す（応答待ちに戻す）べきだと
   * 子が示唆した場合にのみ設定する。HTTP ルートが要求入力から設定することはない。
   */
  restoreAskUserQuestion?: boolean;
  /**
   * Absolute wallclock budget (ms) for this prompt, measured from admission
   * (the 202 semantic point) and covering queue wait. When exceeded, the
   * bridge publishes a `turn_error{code:'prompt_deadline_exceeded'}` terminal,
   * releases the FIFO, and best-effort cancels the agent. Populated by the
   * REST prompt route from `resolvePromptDeadlineMs(serverMs, requestMs)`.
   *
   * 日本語
   * このプロンプトの絶対的な実時間予算（ms）。受け付け時点（202 を返す意味上の時点）から測り、
   * キュー待ちも含む。超過すると、ブリッジは終端イベント `turn_error{code:'prompt_deadline_exceeded'}` を
   * 発行し、FIFO を解放し、ベストエフォートでエージェントを取り消す。REST のプロンプトルートが
   * `resolvePromptDeadlineMs(serverMs, requestMs)` から設定する。
   */
  deadlineMs?: number;
}

// 【補足】以下は子プロセスへの ACP 要求・通知の `_meta` に載せるデーモン専用キーと、拡張メソッド名。
// 多くは BridgeClientRequestContext の内部フィールドに対応し、ブリッジが信頼できる値だけを詰める
// （信頼できない呼び出し側が同名キーを送ってきた場合は sendPrompt で除去される）。
export const TURN_SKILL_LEASE_META_KEY = 'qwen.daemon.turnSkillLease';
export const SESSION_RETIREMENT_RECEIPT_META_KEY =
  'qwen.dev/sessionRetirementReceipt';
export const TURN_SKILL_LEASE_METHOD = 'qwen/control/session/turnSkillLease';
export const DAEMON_MODEL_PROMPT_META_KEY = 'qwen.daemon.modelPrompt';
export const DAEMON_EXPECTED_APPROVAL_MODE_META_KEY =
  'qwen.daemon.expectedApprovalMode';
export const DAEMON_APPROVAL_MODE_BEFORE_START_META_KEY =
  'qwen.daemon.approvalModeBeforeStart';
export const DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY =
  'qwen.daemon.restoreAskUserQuestion';
export const DAEMON_RESTORE_MANAGED_APPROVAL_META_KEY =
  'qwen.daemon.restoreManagedApproval';
export const DAEMON_MANAGED_RUNTIME_RECOVERY_META_KEY =
  'qwen.daemon.managedRuntimeRecovery';
/**
 * Response `_meta` key on `session/request_permission` cancellations telling
 * the child WHY the bridge resolved a cancel (`timeout` / `agent_cancelled`
 * / `session_closed`). The ACP wire frame itself only carries
 * `{outcome:'cancelled'}`; the child uses this to avoid persisting a
 * fabricated "canceled by the user" tool result when an unattended restore
 * prompt's permission wait timed out or the session closed.
 *
 * 日本語
 * `session/request_permission` の取り消し応答の `_meta` キー。ブリッジがなぜ取り消しで解決したか
 * （`timeout` / `agent_cancelled` / `session_closed`）を子に伝える。ACP の通信フレーム自体は
 * `{outcome:'cancelled'}` しか運ばないので、子はこれを使って、無人の復元プロンプトの権限待ちが
 * タイムアウトした時やセッションが閉じた時に、でっち上げの「ユーザーが取り消した」ツール結果を
 * 永続化しないようにする。
 */
export const DAEMON_PERMISSION_CANCEL_REASON_META_KEY =
  'qwen.daemon.permissionCancelReason';
/**
 * Request `_meta` key on the child-bound `session/load` / `session/resume`
 * telling the child NOT to emit the restore hint and NOT to skip finalizing
 * the trailing ask_user_question during replay. The daemon sets it when it
 * already knows it will decline the re-hang (no attached client, fork
 * restore) — keeping the replay skip and the re-hang decision in lockstep.
 *
 * 日本語
 * 子に向けた `session/load` / `session/resume` 要求の `_meta` キー。復元ヒントを出さないこと、
 * および再生中に末尾の ask_user_question の確定処理を省略しないことを子に伝える。デーモンは、
 * 掛け直しを断ると既に分かっている場合（接続中のクライアント無し、フォークの復元）にこれを設定し、
 * 再生時の省略と掛け直しの判断を常に一致させる。
 */
export const DAEMON_SUPPRESS_RESTORE_ASK_USER_QUESTION_META_KEY =
  'qwen.daemon.suppressRestoreAskUserQuestion';
export const DAEMON_SUPPRESS_WORKTREE_CONTEXT_RESTORE_META_KEY =
  'qwen.daemon.suppressWorktreeContextRestore';
export const DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY =
  'qwen.daemon.deferAutomaticWorkUntilCwdRestore';
export const DAEMON_PASSIVE_MANAGED_RUNTIME_RECOVERY_META_KEY =
  'qwen.daemon.passiveManagedRuntimeRecovery';
export const DAEMON_ATTACHMENT_REFERENCES_META_KEY =
  'qwen.daemon.attachmentReferences';
export const DAEMON_ATTACHMENT_CONTEXT_META_KEY =
  'qwen.daemon.attachmentContext';
export const MAX_TRUSTED_MODEL_PROMPT_CHARS = 64 * 1024;

// 【補足】modelPrompt（子の中でだけ使うモデル入力）として受け付けられる値かを判定する型ガード。
// 空白のみでない文字列で、64K 文字以内であること。
export function isValidTrustedModelPrompt(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_TRUSTED_MODEL_PROMPT_CHARS
  );
}

export const DAEMON_CHANNEL_DELIVERY_META_KEY = 'qwen.daemon.channelDelivery';
export const SUBMITTED_PROMPT_META_KEY = 'qwen.submittedPrompt';
export const DAEMON_SUBMITTED_PROMPT_META_KEY = 'qwen.daemon.submittedPrompt';
export const DAEMON_USER_PROMPT_META_KEY = 'qwen.daemon.userPrompt';
export const DAEMON_PROMPT_SOURCE_META_KEY = 'qwen.daemon.promptSource';
export const DAEMON_PROMPT_DISPLAY_TEXT_META_KEY =
  'qwen.daemon.promptDisplayText';
// 【補足】画像だけのプロンプトを表示・記録する際に使う代替テキスト【推測】。
export const IMAGE_ONLY_PROMPT_TEXT = '[image]';
// Bare (unprefixed) key by contract: the SDK wire type
// (`sdk-typescript/src/daemon/ui/types.ts`) and already-written transcripts
// pin the value, so it must stay `inputAnnotations`.
// （契約上、接頭辞なしのキー: SDK の通信型（`sdk-typescript/src/daemon/ui/types.ts`）と
// 既に書き込まれたトランスクリプトがこの値に固定されているので、`inputAnnotations` のままでなければならない）
export const DAEMON_INPUT_ANNOTATIONS_META_KEY = 'inputAnnotations';
// Wire twins of channel-base's keys of the same names; the packages have no
// dependency path between them, so a cross-package test
// (`channel-prompt-wire-key.test.ts`) pins all three values.
// （channel-base にある同名キーの通信上の双子。パッケージ間に依存経路が無いので、
// パッケージ横断のテスト（`channel-prompt-wire-key.test.ts`）が 3 つの値すべてを固定している）
export const CHANNEL_PROMPT_META_KEY = 'qwen.channel.prompt';
export const CHANNEL_OUTPUT_MODE_META_KEY = 'qwen.channel.outputMode';
export const CHANNEL_WORKFLOW_ORIGIN_META_KEY = 'qwen.channel.workflowOrigin';

/**
 * Returned from `recordHeartbeat`. `lastSeenAt` is the server-side
 * `Date.now()` epoch (ms) the bridge stored for this session/client
 * pair. `clientId` is echoed only when the caller provided a trusted
 * one through `X-Qwen-Client-Id`; anonymous heartbeats omit it but
 * still bump the per-session timestamp.
 *
 * 日本語
 * `recordHeartbeat` の戻り値。`lastSeenAt` は、このセッション/クライアントの組についてブリッジが
 * 保存したサーバー側の `Date.now()` エポック（ms）。`clientId` は、呼び出し側が `X-Qwen-Client-Id` で
 * 信頼済みの ID を渡した場合にのみ返送される。匿名のハートビートでは省略されるが、セッション単位の
 * 時刻は更新される。
 */
export interface BridgeHeartbeatResult {
  sessionId: string;
  clientId?: string;
  lastSeenAt: number;
}

/**
 * Read-only snapshot of last-seen timestamps the bridge has recorded for
 * a session. `sessionLastSeenAt` is the most recent heartbeat across any
 * client (anonymous or identified). `clientLastSeenAt` maps each
 * registered `clientId` to its own last heartbeat. Returned by
 * `getHeartbeatState` for in-process diagnostics.
 *
 * 日本語
 * ブリッジがセッションについて記録した最終確認時刻の読み取り専用スナップショット。
 * `sessionLastSeenAt` は全クライアント（匿名・識別済み問わず）の中で最も新しいハートビート。
 * `clientLastSeenAt` は登録済みの各 `clientId` から、それぞれの最後のハートビートへの対応表。
 * プロセス内診断用に `getHeartbeatState` が返す。
 */
export interface BridgeHeartbeatState {
  sessionLastSeenAt?: number;
  clientLastSeenAt: ReadonlyMap<string, number>;
}

/**
 * ACP ext-method the spawned `qwen --acp` child calls between tool batches to
 * pull user messages the browser queued mid-turn. The child-side caller
 * (`cli/src/acp-integration/session/Session.ts`) and the daemon-side answerer
 * (`bridgeClient.ts`) both import THIS single definition, so a rename can't
 * silently desync them into a runtime `-32601 methodNotFound` (which would
 * latch the drain off for the session). The desktop ACP client answers the same
 * method from its own in-memory queue; in `qwen serve` the daemon answers it
 * from `SessionEntry.midTurnMessageQueue`. Responses may also carry
 * `hasQueuedPrompt` so an armed daemon Todo guard yields to complete FIFO
 * prompts; older clients can omit it.
 *
 * 日本語
 * 起動された `qwen --acp` 子プロセスが、ツールのバッチの合間に呼び出して、ブラウザがターン途中に
 * キューへ積んだユーザーメッセージを取り出す ACP 拡張メソッド。子側の呼び出し元
 * （`cli/src/acp-integration/session/Session.ts`）とデーモン側の応答者（`bridgeClient.ts`）はどちらも
 * この単一の定義を import するので、名前を変えても黙って食い違って実行時に `-32601 methodNotFound`
 * （そのセッションでの取り出しが止まったままになる）を起こすことはない。デスクトップの ACP クライアントは
 * 自前のメモリ上のキューから同じメソッドに応答し、`qwen serve` ではデーモンが
 * `SessionEntry.midTurnMessageQueue` から応答する。応答には `hasQueuedPrompt` を含めることもでき、
 * 有効化されたデーモンの Todo ガードが FIFO のプロンプトを完了させるために譲るようにする。
 * 古いクライアントは省略してよい。
 */
export const MID_TURN_QUEUE_DRAIN_METHOD = 'craft/drainMidTurnQueue';
// A drain with `userInputOnly: true` (sent for send-now) takes only messages
// that are not queue-only; hosts that ignore the flag drain everything.
// （`userInputOnly: true` 付きの取り出し（send-now 用に送られる）は、キュー専用でないメッセージだけを
// 取り出す。このフラグを無視するホストはすべて取り出す）

/**
 * Parent-to-agent request asking the agent to deliver the session's queued
 * mid-turn messages now (`{ sessionId }`), sent when the user chooses to send
 * them now. An agent streaming a model response may drain the queue at once
 * and cut that response short, so the messages reach the model now instead of
 * after the response and its tool batch. Advisory only: agents that do not
 * know the method answer `-32601`, and the queue is still drained at the next
 * tool boundary.
 *
 * 日本語
 * 親からエージェントへの要求で、セッションのキューに溜まったターン途中メッセージを今すぐ届けるよう
 * 求める（`{ sessionId }`）。ユーザーが「今すぐ送る」を選んだ時に送られる。モデル応答をストリーミング中の
 * エージェントは即座にキューを取り出してその応答を打ち切ってよく、それによりメッセージは応答とその
 * ツールバッチの後ではなく今すぐモデルに届く。あくまで助言的: このメソッドを知らないエージェントは
 * `-32601` を返し、その場合でも次のツール境界でキューは取り出される。
 */
export const MID_TURN_SEND_NOW_METHOD = 'craft/midTurnSendNow';

/** Child-to-host wait for the prompt FIFO to settle after a Send now handoff. （「今すぐ送る」の引き渡し後に、プロンプト FIFO が落ち着くまで子がホストに待機を求める要求） */
export const MID_TURN_GOAL_HANDOFF_METHOD = 'craft/waitForGoalHandoff';

/**
 * Cap on each per-session mid-turn reconciliation ring.
 *
 * 日本語
 * セッションごとのターン途中メッセージ照合用リングバッファ（ring）の上限件数。
 */
export const MID_TURN_RECONCILIATION_RING_SIZE = 200;

/**
 * Child-to-parent request that atomically assigns the next Todo Stop Guard
 * model send to the current daemon FIFO owner. `promptId`, when present, is
 * the trusted bridge invocation id or admitted background execution id,
 * rather than the provider-facing prompt id.
 *
 * 日本語
 * 子から親への要求で、次の Todo Stop Guard（Todo が残っているのにターンを終えようとした時に
 * 継続させる仕組み）によるモデル送信を、現在のデーモン FIFO の所有者に原子的に割り当てる。
 * `promptId` がある場合、それはプロバイダー向けのプロンプト ID ではなく、信頼済みのブリッジ呼び出し ID
 * または受け付け済みのバックグラウンド実行 ID である。
 */
export const TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD =
  'craft/claimTodoStopGuardContinuation';

export interface TodoStopGuardContinuationClaimRequest {
  sessionId: string;
  promptId?: string;
}

// 【補足】claimed=割り当てに成功したか、hasQueuedPrompt=FIFO に待ちプロンプトがあるか（あればガードは譲る）。
export interface TodoStopGuardContinuationClaimResponse {
  claimed: boolean;
  hasQueuedPrompt: boolean;
}

/**
 * Parent-to-agent request reporting that the daemon FIFO no longer contains the
 * complete prompt an active Todo Stop Guard yielded to. The child clears the
 * old guard instead of letting background work revive it or leaving unrelated
 * automatic turns blocked forever.
 *
 * 日本語
 * 親からエージェントへの要求で、有効な Todo Stop Guard が譲った相手の完全なプロンプトが、もう
 * デーモンの FIFO に無いことを報告する。子は古いガードを解除し、バックグラウンド作業がそれを
 * 復活させたり、無関係な自動ターンを永遠にブロックしたままにしたりしないようにする。
 */
export const TODO_STOP_GUARD_QUEUE_RELEASE_METHOD =
  'craft/todoStopGuardQueueReleased';

export interface TodoStopGuardQueueReleasedRequest {
  sessionId: string;
  promptId: string;
}

/** Parent-to-agent request that acknowledges prompt cancellation handling. （プロンプト取り消し処理の確認応答を求める、親からエージェントへの要求） */
export const PROMPT_CANCEL_METHOD = 'craft/cancelPendingPrompt';
export const PROMPT_CANCEL_REASON_META_KEY = 'qwen.cancelReason';
// 【補足】AbortController.abort(reason) に渡す理由文字列。ユーザーによる取り消しか、
// それ以外の中断（デーモン側の都合など）かを子プロセス側で区別するために使う。
export const USER_CANCEL_ABORT_REASON = 'qwen:user-cancel';
export const INTERRUPTED_PROMPT_ABORT_REASON = 'qwen:prompt-interrupted';

// 【補足】取り消し要求の `_meta` から中断理由を決める。理由キーが無い（旧来の呼び出し）場合は
// ユーザー取り消しとみなし、キーがあれば 'user' のときだけユーザー取り消し、それ以外は「中断」とする。
// `in` 演算子はオブジェクトがそのプロパティを持つかを調べ、TypeScript の型の絞り込みにも効く。
export function getPromptCancelAbortReason(meta: unknown): string {
  if (
    typeof meta !== 'object' ||
    meta === null ||
    !(PROMPT_CANCEL_REASON_META_KEY in meta)
  ) {
    return USER_CANCEL_ABORT_REASON;
  }
  return meta[PROMPT_CANCEL_REASON_META_KEY] === 'user'
    ? USER_CANCEL_ABORT_REASON
    : INTERRUPTED_PROMPT_ABORT_REASON;
}

/**
 * Reverse tool channel marker (issue #5626, Phase 2). The parent serve process
 * stamps this boolean on a client-hosted (extension) MCP server's
 * runtime-MCP-add config. The `qwen --acp` child reads it in its
 * `workspaceMcpRuntimeAdd` handler to (1) KEEP `type: 'sdk'` instead of
 * stripping it and (2) let the session `McpClientManager` bind that server's
 * `sendSdkMcpMessage` to the `qwen/control/client_mcp/message` ext-method.
 * Defined here — the single contract package both the parent provider
 * (`cli/src/serve/acp-http`) and the child handler (`cli/src/acp-integration`)
 * import — so a rename can't silently break the handshake.
 *
 * 日本語
 * 逆方向ツールチャネルの目印（issue #5626、フェーズ 2）。親の serve プロセスは、クライアント側が
 * ホストする（拡張機能の）MCP サーバーの実行時 MCP 追加設定にこの真偽値を刻む。`qwen --acp` 子プロセスは
 * `workspaceMcpRuntimeAdd` ハンドラでこれを読み、(1) `type: 'sdk'` を取り除かずに保持し、
 * (2) セッションの `McpClientManager` がそのサーバーの `sendSdkMcpMessage` を拡張メソッド
 * `qwen/control/client_mcp/message` に結び付けられるようにする。親側の提供者（`cli/src/serve/acp-http`）と
 * 子側のハンドラ（`cli/src/acp-integration`）の両方が import する唯一の契約パッケージであるここで定義する
 * ことで、名前変更によってハンドシェイクが黙って壊れないようにしている。
 * 【補足】「逆方向」とは、通常とは逆に、ツール（MCP サーバー）の実体がクライアント（ブラウザ拡張等）側にあり、
 * WebSocket 経由でエージェントから呼び出す構成を指す。
 */
export const CLIENT_MCP_OVER_WS_CONFIG_FLAG = '__clientMcpOverWs';

/**
 * Typed carrier for the reverse tool channel's runtime-MCP-add config: the
 * plain `Record<string, unknown>` shape `addRuntimeMcpServer` accepts, plus the
 * optional {@link CLIENT_MCP_OVER_WS_CONFIG_FLAG} marker declared as a real
 * (boolean) property. Lets the parent provider stamp the flag and the child
 * handler read it through one shared, type-checked shape instead of an untyped
 * string-keyed access on a bare `Record`.
 *
 * 日本語
 * 逆方向ツールチャネルの実行時 MCP 追加設定を運ぶ型: `addRuntimeMcpServer` が受け付ける素の
 * `Record<string, unknown>` に、任意の {@link CLIENT_MCP_OVER_WS_CONFIG_FLAG} 目印を本物の（真偽値の）
 * プロパティとして加えたもの。親側の提供者がフラグを刻み、子側のハンドラがそれを読む際に、素の
 * `Record` への型無しの文字列キーアクセスではなく、共有された型検査付きの形を通せるようにする。
 * 【補足】`[CONST]?:` は計算プロパティ名（computed property）で、定数の値をキー名として型に使う書き方。
 */
export type ClientMcpOverWsRuntimeConfig = Record<string, unknown> & {
  [CLIENT_MCP_OVER_WS_CONFIG_FLAG]?: boolean;
};

/** One daemon-owned, session-global queued mid-turn message. （デーモンが所有する、セッション全体で共有のキュー済みターン途中メッセージ 1 件） */
export interface MidTurnQueueEntry {
  eventDetailMode?: LiveReplayMode;
  messageId: string;
  text: string;
  /**
   * Image content blocks attached to the message. The drain
   * combines them with `text` into structured `items` for the ACP child;
   * the promotion path sends them alongside the text block.
   *
   * 日本語
   * メッセージに添付された画像のコンテンツブロック。取り出し（drain）処理はこれを `text` と組み合わせて
   * ACP 子プロセス向けの構造化された `items` にし、昇格（promotion）経路ではテキストブロックと一緒に送る。
   */
  content?: BridgePromptContentBlock[];
  originatorClientId?: string;
  queueOnly?: boolean;
  onSettledWithoutDrain?: () => void;
}

/**
 * Reconciliation snapshot returned by `getMidTurnMessages`. `messages` is the
 * current queue content plus bounded rings for messages drained into the
 * running turn and messages promoted into the normal pending-prompt FIFO.
 *
 * 日本語
 * `getMidTurnMessages` が返す照合用スナップショット。`messages` は現在のキューの内容で、加えて
 * 実行中ターンに取り込まれた（drain された）メッセージと、通常の保留プロンプト FIFO に昇格した
 * メッセージの上限付きリング（ID 一覧）を持つ。
 * 【補足】クライアントは、自分が送ったメッセージがその後どうなったか（未処理・ターンに取り込み済み・
 * 通常プロンプトに昇格）をこれで判定し、表示を更新する。
 */
export interface BridgeMidTurnMessagesSnapshot {
  messages: Array<Pick<MidTurnQueueEntry, 'messageId' | 'text' | 'content'>>;
  settledMessageIds: string[];
  promotedMessageIds: string[];
}

/**
 * Internal record for a prompt accepted into the per-session FIFO queue.
 * Lives on `SessionEntry.pendingPromptList` so the daemon can report
 * pending prompts and let callers remove specific items. The
 * `abortController` is wired to the caller's signal (if any) so
 * `removePendingPrompt` can cancel a queued-but-not-yet-started prompt.
 *
 * 日本語
 * セッションごとの FIFO キューに受け付けたプロンプトの内部記録。`SessionEntry.pendingPromptList` に
 * 置かれ、デーモンが保留中のプロンプトを報告したり、呼び出し側が特定の項目を削除したりできるようにする。
 * `abortController` は（あれば）呼び出し側のシグナルに結び付けられ、`removePendingPrompt` が
 * キュー済みでまだ開始していないプロンプトを取り消せるようにする。
 * 【補足】1 セッションでは同時に 1 プロンプトしか実行されず、後続はこのキューで順番待ちする。
 */
export interface PendingPromptEntry {
  eventDetailMode?: LiveReplayMode;
  promptId: string;
  queuedAt: number;
  startedAt?: number;
  originatorClientId?: string;
  promotedMidTurn?: true;
  text: string;
  /**
   * Image content blocks attached to this prompt. Used by
   * `getPendingPrompts` so a refreshed client can restore the full payload
   * (text + images) instead of just the text.
   *
   * 日本語
   * このプロンプトに添付された画像のコンテンツブロック。`getPendingPrompts` が使い、再読み込みした
   * クライアントがテキストだけでなく完全な内容（テキスト + 画像）を復元できるようにする。
   */
  content?: BridgePromptContentBlock[];
  abortController: AbortController;
  state: 'queued' | 'running';
  /**
   * Exactly-once latch for the prompt's formal terminal event
   * (`turn_complete` / `turn_error`). Set by `publishPromptTerminal`;
   * later publish attempts for the same prompt are suppressed.
   *
   * 日本語
   * プロンプトの正式な終端イベント（`turn_complete` / `turn_error`）をちょうど 1 回だけ出すための
   * ラッチ（掛け金）。`publishPromptTerminal` が設定し、同じプロンプトに対する以降の発行は抑止される。
   */
  terminalPublished?: boolean;
  /** Cancellation handshake; duplicate callers await rather than resend it. （取り消しのハンドシェイク。重複した呼び出し側は再送せずにこれを await する） */
  cancelForwardInitial?: Promise<void>;
  cancelForwardReason?: 'user' | 'interrupted';
  /**
   * Set when an explicit user cancel lands on an already-aborted prompt
   * before dispatch; the immutable abort reason then still names the first
   * cancel, so the post-dispatch forward reads this instead.
   *
   * 日本語
   * 送出前に既に中断済みのプロンプトに、明示的なユーザー取り消しが届いた時に設定される。
   * 変更不能な中断理由は最初の取り消しを指したままなので、送出後の転送処理は代わりにこれを読む。
   */
  userCancelRequested?: true;
  /** Full cancellation handshake, used to fence the next FIFO dispatch. （完全な取り消しハンドシェイク。次の FIFO 送出を待たせるフェンスとして使う） */
  cancelForwardDrain?: Promise<void>;
  /** Releases the cancellation fence when the prompt deadline expires. （プロンプトの期限切れ時に取り消しフェンスを解放する） */
  cancelForwardDeadline?: Promise<void>;
  /** True after the prompt request has been handed to the ACP connection. （プロンプト要求を ACP 接続に渡した後は true） */
  dispatched?: boolean;
  /**
   * Set when `removePendingPrompt` cancels a RUNNING prompt. The entry
   * stays on `pendingPromptList` (hidden from `getPendingPrompts`) until
   * the prompt settles, so the teardown flush can still publish its
   * terminal if the session closes before the agent cooperates.
   *
   * 日本語
   * `removePendingPrompt` が実行中のプロンプトを取り消した時に設定される。エントリはプロンプトが
   * 決着するまで `pendingPromptList` に残る（`getPendingPrompts` からは隠される）ので、エージェントが
   * 協力する前にセッションが閉じても、後始末のフラッシュで終端イベントを発行できる。
   */
  removed?: boolean;
}

/**
 * Public projection of `PendingPromptEntry` returned by
 * `getPendingPrompts` and the HTTP API. Omits the internal
 * `abortController` and raw prompt content blocks.
 *
 * 日本語
 * `getPendingPrompts` と HTTP API が返す `PendingPromptEntry` の公開用の投影。
 * 内部の `abortController` や生のプロンプトコンテンツブロックは含めない。
 * 【注意: 実装との差異】下の型には画像の `content` フィールドがあり、「生のコンテンツブロックを含めない」
 * という記述とは一部食い違う（後から画像復元のために追加されたと思われる）。
 */
export interface PendingPromptSummary {
  promptId: string;
  text: string;
  /**
   * Image content blocks attached to this prompt, so a
   * refreshed client can restore the full payload (text + images) instead
   * of just the text.
   *
   * 日本語
   * このプロンプトに添付された画像のコンテンツブロック。再読み込みしたクライアントが
   * テキストだけでなく完全な内容（テキスト + 画像）を復元できるようにする。
   */
  content?: BridgePromptContentBlock[];
  queuedAt: number;
  state: 'queued' | 'running';
  originatorClientId?: string;
}

// 【補足】セッションの現在（または直近）のターンの状態。state は
// idle（何もしていない）/ queued（待ち）/ running（実行中）/ completed / cancelled / error。
export interface BridgeTurnStatus {
  sessionId: string;
  state: 'idle' | 'queued' | 'running' | 'completed' | 'cancelled' | 'error';
  promptId?: string;
  promptText?: string;
  promptTextTruncated?: boolean;
  queuedAt?: number;
  startedAt?: number;
  endedAt?: number;
  stopReason?: string;
  error?: TurnResultErrorPayload;
  resultText?: string;
  resultTruncated?: boolean;
  resultCode?: TurnResultCode;
  originatorClientId?: string;
}

/** A per-turn satisfied/not-satisfied mark bound for telemetry. （テレメトリ（利用状況計測）に送る、ターン単位の満足/不満足の評価） */
export interface BridgeSessionFeedbackRequest {
  /** The turn's admitted prompt id — the daemon's per-turn identity. （そのターンの受け付け済みプロンプト ID。デーモンにおけるターン単位の識別子） */
  promptId: string;
  rating: 'up' | 'down';
}

export interface BridgeSessionFeedbackResult {
  /**
   * False when the session workspace's `ui.enableUserFeedback` setting
   * suppresses collection; true once the event reached `logUserFeedback`.
   *
   * 日本語
   * セッションのワークスペースの `ui.enableUserFeedback` 設定が収集を抑止している場合は false。
   * イベントが `logUserFeedback` に届いたら true。
   */
  recorded: boolean;
}

// 【補足】デーモンの status API（診断用）が返す各種上限値。null は無制限。
export interface BridgeDaemonStatusLimits {
  maxSessions: number | null;
  maxPendingPromptsPerSession: number | null;
  eventRingSize: number;
  eventRingMaxBytes: number;
  compactedReplayMaxBytes: number;
  /**
   * Per-session BASELINE journal caps. A session's effective caps can be
   * higher mid-turn under adaptive growth — see
   * `BridgeDaemonSessionDiagnostic.maxJournalEvents` /
   * `maxJournalBytes` and `journalGrowth` below.
   *
   * 日本語
   * セッションごとのジャーナル上限の基準値（BASELINE）。適応的な拡張（adaptive growth）により、
   * ターンの途中でセッションの実効上限がこれより高くなることがある。
   * `BridgeDaemonSessionDiagnostic.maxJournalEvents` / `maxJournalBytes` と下の `journalGrowth` を参照。
   */
  maxJournalEvents: number;
  maxJournalBytes: number;
  /**
   * Adaptive live-journal growth configuration, or `null` when growth is
   * disabled (fixed caps above). The pool is daemon-wide: every bridge of
   * the daemon accounts its sessions against the same aggregate.
   *
   * 日本語
   * 稼働中ジャーナルの適応的拡張の設定。拡張が無効（上の固定上限）なら `null`。プールはデーモン全体で
   * 共有され、デーモン内のすべてのブリッジがセッションの使用量を同じ合計枠から差し引く。
   */
  journalGrowth: {
    poolBytes: number;
    hardCapBytes: number;
  } | null;
  channelIdleTimeoutMs: number;
  sessionIdleTimeoutMs: number;
  sessionPromptSettledCloseGraceMs: number;
}

// 【補足】status API が返すセッション 1 件分の診断情報（購読者数、キュー長、イベントリングの使用量等）。
export interface BridgeDaemonSessionDiagnostic {
  sessionId: string;
  workspaceCwd: string;
  createdAt: string;
  displayName?: string;
  clientCount: number;
  subscriberCount: number;
  attachCount: number;
  pendingPromptCount: number;
  pendingPermissionCount: number;
  hasActivePrompt: boolean;
  backgroundTurn?: BackgroundNotificationTurn;
  hasRunningBackgroundTasks?: boolean;
  lastEventId: number;
  eventRingCount: number;
  eventRingBytes: number;
  eventRingEarliestEventId?: number;
  eventRingEvictedEvents: number;
  eventRingEvictedBytes: number;
  availableCommandsSnapshotBytes: number;
  lastSeenAt?: number;
  currentModelId?: string;
  currentApprovalMode?: string;
  /** Selected execution policy while the session is in Plan. （セッションが Plan モードの間に選択されている実行ポリシー） */
  planExecutionMode?: string;
  /**
   * The session's EFFECTIVE live-journal caps right now — the configured
   * baseline, or higher when adaptive growth raised them mid-turn. One
   * session retains two journals (full + summary) under the SAME caps, so
   * its live-journal heap can reach twice the reported byte cap.
   *
   * 日本語
   * セッションの現時点での実効的な稼働中ジャーナル上限。設定された基準値か、適応的拡張がターン途中で
   * 引き上げた場合はそれより高い値。1 セッションは同じ上限の下で 2 つのジャーナル（full + summary）を
   * 保持するので、稼働中ジャーナルのヒープ使用量は報告されたバイト上限の 2 倍に達し得る。
   */
  maxJournalEvents: number;
  maxJournalBytes: number;
}

export interface BridgeDaemonStatusSnapshot {
  limits: BridgeDaemonStatusLimits;
  sessionCount: number;
  pendingPermissionCount: number;
  channelLive: boolean;
  permissionPolicy: PermissionPolicy;
  sessions: BridgeDaemonSessionDiagnostic[];
}

export interface BridgeExtensionsChangedData {
  refreshed: number;
  failed: number;
  status?:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'failed';
  source?: string;
  name?: string;
  version?: string;
  error?: string;
}

// 【補足】会話ターン外の単発テキスト生成（AcpSessionBridge.generateSessionContent() や /btw のストリーム）で
// 実際に使われたモデルの種別。'fast' は設定された軽量・高速モデル、'main' はセッションのメインモデル（フォールバック先）。
export type BridgeGenerationModelSource = 'fast' | 'main';

// 【補足】生成のストリーミングイベント。`type` で判別する判別共用体:
// started（開始）→ thinking（思考中）→ delta（差分テキスト、seq で順序付け）…→ done（完了・トークン数）。
// reset はリトライで回答がやり直されたことを示し、それまでの delta を破棄させる。
export type BridgeGenerationStreamEvent =
  | {
      type: 'started';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
    }
  | {
      type: 'thinking';
      requestId: string;
    }
  | {
      type: 'delta';
      requestId: string;
      seq: number;
      text: string;
    }
  | {
      /** A retry restarted the answer; text from earlier deltas is void. （リトライにより回答がやり直された。それ以前の delta のテキストは無効） */
      type: 'reset';
      requestId: string;
    }
  | {
      type: 'done';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
      inputTokens?: number;
      outputTokens?: number;
    };

// 【補足】Exclude<Union, X> はユニオン型から X に代入可能なメンバーを除くユーティリティ型。
// ここでは done 以外（途中経過の通知として流すイベント）を表す。done は最終結果として別途返される【推測】。
export type BridgeGenerationNotificationEvent = Exclude<
  BridgeGenerationStreamEvent,
  { type: 'done' }
>;

// 【補足】ワークスペース単位（セッションに属さない）の生成ストリーム。上と同じ形だが reset イベントは無い。
export type BridgeWorkspaceGenerationStreamEvent =
  | {
      type: 'started';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
    }
  | {
      type: 'thinking';
      requestId: string;
    }
  | {
      type: 'delta';
      requestId: string;
      seq: number;
      text: string;
    }
  | {
      type: 'done';
      requestId: string;
      model: string;
      modelSource: BridgeGenerationModelSource;
      inputTokens?: number;
      outputTokens?: number;
    };

export type BridgeWorkspaceGenerationNotificationEvent = Exclude<
  BridgeWorkspaceGenerationStreamEvent,
  { type: 'done' }
>;

// 【注意: 実装との差異】直後の 1 行 JSDoc「A daemon-owned worker completion ...」は、すぐ下の
// BridgeSessionExternalRecordRequest ではなく、その下の BridgeBackgroundNotification の説明と思われる
// （型の追加時に JSDoc の間に挟まった【推測】）。
/** A daemon-owned worker completion injected into its parent session. （デーモンが所有するワーカーの完了通知で、親セッションに注入されるもの） */
/**
 * `SessionExternalRecordRequest` without `sessionId` (the bridge method takes
 * it separately). Distributive, so `kind` still discriminates `payload`; a
 * plain `Omit` over the union would collapse it.
 *
 * 日本語
 * `sessionId` を除いた `SessionExternalRecordRequest`（ブリッジのメソッドは sessionId を別引数で受け取る）。
 * 分配的（distributive）に定義しているので、`kind` は引き続き `payload` の型を判別できる。ユニオン型に
 * 普通の `Omit` を掛けると判別情報が潰れてしまう。
 * 【補足】`T extends unknown ? Omit<T, ...> : never` は条件型がユニオンの各メンバーに個別に適用される
 * 性質（分配条件型）を利用した TypeScript の定番テクニック。
 */
export type BridgeSessionExternalRecordRequest =
  SessionExternalRecordRequest extends infer T
    ? T extends unknown
      ? Omit<T, 'sessionId'>
      : never
    : never;

// 【補足】バックグラウンドのエージェントが完了した時に、親セッションへ注入する通知。
// displayText は UI 表示用、modelText はモデルに渡す本文。
export interface BridgeBackgroundNotification {
  displayText: string;
  modelText: string;
  taskId: string;
  status: 'completed' | 'failed' | 'cancelled';
  kind: 'agent';
  toolUseId?: string;
  label?: string;
  fromSession?: { sessionId: string; workspaceCwd: string };
  sentMessageContext?: string;
}

// 【補足】実行時（runtime）に MCP サーバーを追加/削除した結果。成功時の情報か、スキップ理由
// （予算警告のみ、名前の衝突、存在しない）のどちらか。shadowedSettings は設定ファイル由来の同名サーバーを
// 一時的に覆い隠したかどうか。
export type RuntimeMcpServerAddResult =
  | {
      name: string;
      transport: string;
      replaced: boolean;
      shadowedSettings: boolean;
      toolCount: number;
      originatorClientId: string;
    }
  | {
      name: string;
      skipped: true;
      reason: 'budget_warning_only' | 'runtime_name_conflict';
    };

export type RuntimeMcpServerRemoveResult =
  | {
      name: string;
      removed: true;
      wasShadowingSettings: boolean;
      originatorClientId: string;
    }
  | { name: string; skipped: true; reason: 'not_present' };

export interface WorkspaceEventPublisher {
  /**
   * Workspace-level event fan-out for mutations that change daemon-wide state.
   * Best-effort per session; closed buses silently skipped.
   *
   * 日本語
   * デーモン全体の状態を変える変更について、ワークスペース単位でイベントを全セッションへ配信（fan-out）する。
   * セッションごとにベストエフォートで、閉じたイベントバスは黙って飛ばす。
   */
  publishWorkspaceEvent(event: Omit<BridgeEvent, 'id' | 'v'>): void;
}

export interface WorkspaceEventBridge extends WorkspaceEventPublisher {
  /**
   * Union of every live session's `clientIds`. Used by workspace-level
   * mutation routes to validate the optional `X-Qwen-Client-Id` header.
   * Returns a snapshot — callers must not mutate.
   *
   * 日本語
   * 稼働中の全セッションの `clientIds` の和集合。ワークスペース単位の変更ルートが、任意の
   * `X-Qwen-Client-Id` ヘッダーを検証するために使う。スナップショットを返すので、呼び出し側は変更してはならない。
   */
  knownClientIds(): ReadonlySet<string>;
}

// 【補足】ACP セッションブリッジの中心となるインターフェース（このファイルで最も重要な型）。
// デーモンの HTTP ルート（packages/cli/src/serve/ 配下、例: run-qwen-serve.ts やルート定義群）は
// この型越しにセッションを操作し、実装の詳細（子プロセス管理・イベントバス・キュー）を知らない。
// 実装は packages/acp-bridge/src/session-control-plane.ts の createSessionControlPlane()。
// `foo?(...)` のように `?` が付いたメソッドは実装が任意（テスト用の軽量な偽物（fake）では省略可）。
// Java のインターフェースと違い、TypeScript では任意メソッドを宣言できる。
export interface AcpSessionBridge extends WorkspaceEventBridge {
  retireSessionIfIdle?(
    identity: SessionRetirementIdentity,
    context?: BridgeClientRequestContext,
  ): Promise<SessionRetirementReceipt>;
  getSessionRetirement?(
    sessionId: string,
    operationId?: string,
  ): SessionRetirementReceipt | undefined;

  /**
   * Immutable proof derived at construction: this bridge's frozen
   * child-environment overrides carry the exact Conversations provenance
   * marker AND its configured channel factory is attested to forward those
   * overrides into the spawned child. The daemon requires this before it
   * enables mandatory-lease-dependent behavior for the Conversations runtime.
   *
   * 日本語
   * 構築時に導出される不変の証明: このブリッジの凍結済み子プロセス環境変数の上書きが Conversations の
   * 出所マーカーを正確に含み、かつ設定されたチャネルファクトリがその上書きを起動した子に転送することが
   * 保証されている。デーモンは Conversations ランタイムで必須リースに依存する挙動を有効にする前にこれを要求する。
   */
  readonly mandatoryLeaseAttested: boolean;

  /** Read-only daemon diagnostics for status endpoints. （status エンドポイント用の読み取り専用のデーモン診断情報） */
  getDaemonStatusSnapshot(): BridgeDaemonStatusSnapshot;

  /**
   * Installs the daemon-owned capture handler used by the dedicated Live
   * `capture_screen_context` tool. Undefined disables the child-to-daemon
   * route. The bridge authenticates the caller session before invoking it.
   *
   * 日本語
   * Live 専用の `capture_screen_context` ツールが使う、デーモン所有の画面キャプチャハンドラを設定する。
   * undefined を渡すと子からデーモンへの経路を無効化する。ブリッジは呼び出す前に呼び出し元セッションを認証する。
   * 【補足】`import('./bridgeOptions.js').X` はインライン型 import（型位置で使う動的 import 構文）。
   */
  setLiveScreenContextCaptureHandler?(
    handler:
      | import('./bridgeOptions.js').LiveScreenContextCaptureHandler
      | undefined,
  ): void;

  /** Installs the daemon-owned handler for the five Codex-parity Live task tools. （Codex 互換の 5 つの Live タスクツール用の、デーモン所有ハンドラを設定する） */
  setLiveTaskToolRequestHandler?(
    handler:
      | import('./bridgeOptions.js').LiveTaskToolRequestHandler
      | undefined,
  ): void;

  /** Installs the daemon-owned handler for the backend-only Live speech tool. （バックエンド専用の Live 音声ツール用の、デーモン所有ハンドラを設定する） */
  setLiveSpeakToUserHandler?(
    handler: import('./bridgeOptions.js').LiveSpeakToUserHandler | undefined,
  ): void;

  /**
   * Create a new session, or — under `sessionScope: 'single'` — attach to an
   * existing session for the same workspace.
   *
   * 日本語
   * 新しいセッションを作成する。`sessionScope: 'single'` の場合は、同じワークスペースの既存セッションに
   * attach する。
   * 【補足】必要なら channel-harness.ts の ensureChannel() で子プロセスを起動し、ACP の session/new を送る。
   */
  spawnOrAttach(req: BridgeSpawnRequest): Promise<BridgeSession>;

  /** Create a fresh daemon-owned standalone session in provisional mode. （デーモン所有の独立セッションを暫定モードで新規作成する） */
  spawnStandaloneSession(
    req: BridgeStandaloneSpawnRequest,
  ): Promise<BridgeSession>;

  /** Restore a daemon-owned standalone session in provisional mode. （デーモン所有の独立セッションを暫定モードで復元する） */
  restoreStandaloneSession(
    action: 'load' | 'resume',
    req: BridgeStandaloneRestoreSessionRequest,
  ): Promise<BridgeRestoredSession>;

  /**
   * Load an existing persisted session and replay its history through
   * session_update notifications. Returns `attached: true` when the requested
   * session is already live in this daemon.
   *
   * 日本語
   * 永続化済みの既存セッションを読み込み、session_update 通知で履歴を再生する。要求したセッションが
   * このデーモンで既に稼働中なら `attached: true` を返す。
   */
  loadSession(req: BridgeRestoreSessionRequest): Promise<BridgeRestoredSession>;

  /**
   * Resume an existing persisted session without requesting history replay.
   * Returns `attached: true` when the requested session is already live in
   * this daemon.
   *
   * 日本語
   * 履歴の再生を要求せずに、永続化済みの既存セッションを再開する。要求したセッションが
   * このデーモンで既に稼働中なら `attached: true` を返す。
   */
  resumeSession(
    req: BridgeRestoreSessionRequest,
  ): Promise<BridgeRestoredSession>;

  /** Restore forks unless persistOnly is set. （セッションを分岐（フォーク）する。persistOnly が指定されていなければフォークを復元（稼働状態に）する） */
  branchSession(
    sessionId: string,
    req: BridgeBranchSessionRequest,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeBranchSessionResult>;

  /** Create a persisted side task with a snapshot of the parent's context. （親のコンテキストのスナップショットを持つ、永続化されたサイドタスク（脇道の作業用セッション）を作成する） */
  createSideTaskSession(
    sessionId: string,
    req: BridgeSideTaskSessionRequest,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeSideTaskSession>;

  /**
   * Change the working directory of a live session. The session must be
   * idle (no active prompt). Chains onto `entry.promptQueue` and updates
   * the tail to prevent concurrent mutations.
   *
   * Throws `CdWhilePromptActiveError` when a prompt is running,
   * `SessionNotFoundError` for unknown ids, and `InvalidClientIdError`
   * when the caller's client id is not bound to the session.
   *
   * 日本語
   * 稼働中セッションの作業ディレクトリを変更する。セッションはアイドル（実行中のプロンプト無し）で
   * なければならない。`entry.promptQueue` の末尾に連結し、末尾を更新することで同時変更を防ぐ。
   *
   * プロンプト実行中なら `CdWhilePromptActiveError`、未知の ID なら `SessionNotFoundError`、
   * 呼び出し側のクライアント ID がセッションに紐付いていなければ `InvalidClientIdError` を投げる。
   */
  changeSessionCwd(
    sessionId: string,
    req: ChangeSessionCwdRequest,
    context?: BridgeClientRequestContext,
  ): Promise<ChangeSessionCwdResult>;

  // 【補足】Live 会話ディレクトリとセッションの紐付けを確定/解除する（期待値で正体を確認してから行う）。
  commitManagedConversationBinding(
    sessionId: string,
    expectation: BridgeConversationDirectoryExpectation,
  ): Promise<void>;

  releaseManagedConversationBinding(
    sessionId: string,
    expectation: BridgeConversationDirectoryExpectation,
  ): Promise<void>;

  /**
   * Set worktree metadata on an existing session entry. Used when
   * restoring a worktree session after daemon restart — the sidecar
   * file provides the metadata, and this populates the in-memory entry
   * so `getSessionSummary` returns it.
   *
   * 日本語
   * 既存のセッションエントリに worktree のメタデータを設定する。デーモン再起動後に worktree セッションを
   * 復元する際に使う。サイドカーファイルがメタデータを提供し、これがメモリ上のエントリに反映することで
   * `getSessionSummary` がそれを返せるようになる。
   */
  setSessionWorktree(
    sessionId: string,
    worktree: {
      slug: string;
      path: string;
      branch: string;
      baseCommit?: string;
      baseBranch?: string;
    },
  ): void;

  /**
   * Clear the in-memory worktree association of a live session. Used by the
   * worktree-reset transfer after the marker moved to the replacement
   * session, so the superseded session's runtime view matches the disk
   * state. No-op when the session is not live or carries no worktree.
   *
   * 日本語
   * 稼働中セッションのメモリ上の worktree 関連付けを解除する。worktree リセットの移管処理で、目印が
   * 置き換え先のセッションに移った後に使い、置き換えられた古いセッションのランタイム上の見え方を
   * ディスクの状態と一致させる。セッションが稼働中でない、または worktree を持たない場合は何もしない。
   */
  clearSessionWorktree?(sessionId: string): void;

  /**
   * Record the immutable start commit on a live session entry that has no
   * branch/worktree meta (a current-checkout branch session, or a worktree
   * handed back to the local checkout). The change overview's commit fallback
   * scopes its window to `<baseCommit>..HEAD`; without it the fallback is
   * suppressed. No-op when the session is not live or the read failed.
   *
   * 日本語
   * branch/worktree メタを持たない稼働中セッションエントリ（現在のチェックアウト上のブランチセッション、
   * またはローカルのチェックアウトに戻された worktree）に、不変の開始コミットを記録する。変更概要の
   * コミット用フォールバックは範囲を `<baseCommit>..HEAD` に絞り、これが無いとフォールバックは抑止される。
   * セッションが稼働中でない、または読み取りに失敗した場合は何もしない。
   */
  setSessionBaseCommit?(sessionId: string, baseCommit: string): void;

  /**
   * Arm the worktree-reset admission barrier for a session id: while armed,
   * `sendPrompt` and the other writers that reach the session's checkout or
   * cwd (`rewindSession`, `launchSessionForkAgent`, `branchSession`,
   * `changeSessionCwd`, `executeShellCommand`, `controlSessionWorkflowTask`,
   * `controlSessionGoal`) throw `SessionResetPendingError` synchronously at
   * admission. Returns whether a live entry currently exists for the id — a
   * dormant session counts as quiescent but is still fenced against
   * re-admission. Optional so lightweight fakes may omit it.
   *
   * 日本語
   * セッション ID に対して worktree リセット用の受付バリアを張る: 張られている間、`sendPrompt` と、
   * セッションのチェックアウトや cwd に触れる他の書き込み系操作（`rewindSession`、`launchSessionForkAgent`、
   * `branchSession`、`changeSessionCwd`、`executeShellCommand`、`controlSessionWorkflowTask`、
   * `controlSessionGoal`）は、受け付け時に同期的に `SessionResetPendingError` を投げる。戻り値は、
   * その ID の稼働中エントリが現在存在するかどうか。休止中のセッションは静止状態とみなされるが、
   * 再受け付けに対しては引き続きフェンスされる。軽量な偽物が省略できるよう任意メソッドにしている。
   */
  setSessionResetPending?(sessionId: string): boolean;

  /**
   * Disarm the worktree-reset admission barrier. Idempotent; the reset route
   * calls it on every transfer outcome up to the marker flip. Past the flip
   * only a completed severance clears it, so a post-commit failure leaves the
   * barrier armed for the retry that finishes the transfer.
   *
   * 日本語
   * worktree リセット用の受付バリアを解除する。冪等（何度呼んでも同じ結果）。リセットのルートは、
   * 目印の切り替え（marker flip）までのあらゆる移管結果でこれを呼ぶ。切り替え後は、切り離しが完了した
   * 場合にのみ解除されるので、コミット後の失敗ではバリアは張られたままになり、移管を完了させる
   * 再試行に備える。
   */
  clearSessionResetPending?(sessionId: string): void;

  /**
   * Detach every client registered on a live session. The last detach runs
   * the normal idle-close path (transcript and persisted record survive).
   * No-op for unknown ids. Used by the worktree-reset transfer to sever the
   * superseded session's residual attaches after the ownership flip.
   *
   * Resolves whether the session entry is gone from the registry once the
   * detach drain finishes. `false` means the child refused the conditional
   * idle close because it holds work (a background shell inside the worktree,
   * for example), so the superseded session is still live, re-attachable and
   * — once the barrier is cleared — promptable. Callers must not read a
   * resolved call as "severed" without checking this.
   *
   * 日本語
   * 稼働中セッションに登録されたすべてのクライアントを切り離す（detach）。最後の切り離しで通常の
   * アイドルクローズ経路が走る（トランスクリプトと永続化レコードは残る）。未知の ID では何もしない。
   * worktree リセットの移管で、所有権の切り替え後に、置き換えられたセッションに残った attach を
   * 断ち切るために使う。
   *
   * 切り離しの排出が終わった時点で、セッションエントリがレジストリから消えたかどうかで解決する。
   * `false` は、子が作業を保持している（例えば worktree 内のバックグラウンドシェル）ために条件付き
   * アイドルクローズを拒否したことを意味し、置き換えられたセッションはまだ稼働中で再 attach 可能、
   * かつバリアが解除されればプロンプトも受け付ける。呼び出し側はこれを確認せずに、解決したことを
   * 「切り離し完了」と読んではならない。
   */
  severSessionClients?(sessionId: string): Promise<boolean>;

  /** Admit a restore question deferred by the daemon's integrity gate. （デーモンの整合性ゲートによって保留された復元時の質問を受け付ける） */
  fireDeferredRestoreAskUserQuestionPrompt?(
    sessionId: string,
    clientId: string | undefined,
  ): boolean;

  /** Drop a restore question rejected by the daemon's integrity gate. （デーモンの整合性ゲートで却下された復元時の質問を破棄する） */
  discardDeferredRestoreAskUserQuestionPrompt?(
    sessionId: string,
    clientId: string | undefined,
  ): void;

  /**
   * Forward a prompt to the agent. Concurrent prompts against the same
   * session FIFO-serialize through a per-session queue.
   *
   * Admission contract: implementations must not be `async`. Admission
   * failures — `InvalidClientIdError`, `PromptQueueFullError`, pre-aborted
   * signals, `SessionNotFoundError` (unknown or closing session), and the
   * reserved standalone working-directory check — throw synchronously so
   * HTTP routes can reject before returning 202. A rejected promise
   * normally represents a turn that WAS admitted and then failed. The one
   * pre-enqueue check that still rejects deferred (prompt-shape validation,
   * which the HTTP routes pre-validate) is an admission failure too:
   * `onPromptAdmitted` has not fired for it, and callers that dedupe retries
   * must drop the idempotency key when a rejection arrives without the
   * admission signal.
   *
   * Reserved contract (not yet implemented): promptId admission dedup — a
   * `PromptIdConflictError` admission failure class, and a rule that a
   * retry with the same `promptId` and payload returns the original
   * promise without aborting the admitted turn. No implementation provides
   * this today; the follow-up admission-dedup change must land it before
   * any caller relies on it.
   *
   * 日本語
   * プロンプトをエージェントへ転送する。同じセッションへの同時プロンプトは、セッションごとのキューで
   * FIFO（先入れ先出し）に直列化される。
   *
   * 受け付けの契約: 実装は `async` 関数にしてはならない。受け付けの失敗（`InvalidClientIdError`、
   * `PromptQueueFullError`、既に中断済みのシグナル、`SessionNotFoundError`（未知または閉じかけの
   * セッション）、予約済みの独立作業ディレクトリのチェック）は同期的に例外を投げ、HTTP ルートが 202 を
   * 返す前に拒否できるようにする。拒否された Promise は通常、受け付け「後」に失敗したターンを表す。
   * キュー投入前のチェックで唯一遅延して reject するもの（プロンプト形式の検証。HTTP ルートが事前検証
   * する）も受け付け失敗である: その場合 `onPromptAdmitted` は呼ばれていないので、再試行の重複排除を
   * する呼び出し側は、受け付け通知なしに reject が届いたら冪等キーを捨てなければならない。
   *
   * 予約済みの契約（未実装）: promptId による受け付けの重複排除。`PromptIdConflictError` という受け付け
   * 失敗の分類と、同じ `promptId` と内容での再試行は受け付け済みのターンを中断せず元の Promise を返す
   * という規則。現在これを提供する実装は無く、呼び出し側が依存する前に後続の変更で実装する必要がある。
   * 【補足】Java の感覚では「async メソッドなら例外は全部 Promise の reject になる」点に注意。
   * 同期的に throw させたいので、あえて非 async で Promise を返す実装にしている。
   */
  sendPrompt(
    sessionId: string,
    req: BridgePromptRequest,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<PromptResponse>;

  /** Private owned-worker transport; the caller must hold the Runtime client id. （所有ワーカー用の非公開トランスポート。呼び出し側は Runtime のクライアント ID を持っていなければならない） */
  getManagedToolV2Client?(
    sessionId: string,
    context: BridgeClientRequestContext,
  ): ManagedToolV2Client;

  /** Read the safe Tool-only capability set pinned by a Managed Runtime. （Managed Runtime が固定した、安全なツール専用の能力セットを読み取る） */
  getManagedRuntimeToolManifest?(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeManagedRuntimeToolManifest>;

  /** Execute one safe Tool Call in the Runtime without invoking its model. （モデルを呼び出さずに、Runtime 内で安全なツール呼び出しを 1 件実行する） */
  executeManagedRuntimeTool?(
    sessionId: string,
    request: BridgeManagedRuntimeToolExecuteRequest,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeManagedRuntimeToolExecuteResult>;

  /** Cancel one matching Tool-only Runtime execution best-effort. （一致するツール専用の Runtime 実行を 1 件、ベストエフォートで取り消す） */
  cancelManagedRuntimeTool?(
    sessionId: string,
    executionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{ readonly cancelled: boolean }>;

  /**
   * Return the pending prompt queue for a session. Includes the currently
   * running prompt (state `'running'`) and any prompts waiting in the FIFO
   * (state `'queued'`). Throws `SessionNotFoundError` for unknown ids.
   *
   * 日本語
   * セッションの保留プロンプトキューを返す。現在実行中のプロンプト（state `'running'`）と、FIFO で
   * 待っているプロンプト（state `'queued'`）を含む。未知の ID では `SessionNotFoundError` を投げる。
   */
  getPendingPrompts(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): readonly PendingPromptSummary[];

  /** Read an exact prompt, or the current/newest turn when omitted. （指定したプロンプトのターン状態を読む。省略時は現在/最新のターン） */
  getSessionTurnStatus(
    sessionId: string,
    context?: BridgeClientRequestContext,
    promptId?: string,
  ): Promise<BridgeTurnStatus | undefined>;

  /**
   * Remove a specific prompt from the pending queue. For `queued` prompts,
   * aborts them so the FIFO skips dispatch. For `running` prompts, aborts
   * the in-flight turn (equivalent to cancel). Returns `{ removed: false }`
   * when the promptId is not found. Throws `SessionNotFoundError` for
   * unknown session ids.
   *
   * 日本語
   * 保留キューから特定のプロンプトを取り除く。`queued` のプロンプトは中断して FIFO が送出を飛ばすようにし、
   * `running` のプロンプトは実行中のターンを中断する（cancel と同等）。promptId が見つからなければ
   * `{ removed: false }` を返す。未知のセッション ID では `SessionNotFoundError` を投げる。
   */
  removePendingPrompt(
    sessionId: string,
    promptId: string,
    context?: BridgeClientRequestContext,
  ): { removed: boolean };

  /**
   * Cancel the in-flight prompt on the session. Throws
   * `SessionNotFoundError` when the id is unknown.
   *
   * 日本語
   * セッションで実行中のプロンプトを取り消す。未知の ID では `SessionNotFoundError` を投げる。
   */
  cancelSession(
    sessionId: string,
    req?: CancelNotification,
    context?: BridgeClientRequestContext,
  ): Promise<void>;

  /**
   * Subscribe to the session's event stream. Throws
   * `SessionNotFoundError` when the id is unknown.
   *
   * 日本語
   * セッションのイベントストリームを購読する。未知の ID では `SessionNotFoundError` を投げる。
   * 【補足】戻り値の AsyncIterable は `for await (const ev of ...)` で順に受け取れる非同期反復子。
   * デーモンの SSE ルートがこれを読み、HTTP クライアントへ逐次送出する。
   */
  subscribeEvents(
    sessionId: string,
    opts?: SubscribeOptions & {
      /** Yield a synthetic `session_snapshot` frame after replay completes. （再生完了後に、合成した `session_snapshot` フレームを 1 つ流す） */
      snapshot?: boolean;
    },
  ): AsyncIterable<BridgeEvent>;

  /**
   * Return the most recent monotonic event id for this session's bus.
   * Used by non-blocking prompt responses to tell the client where to
   * start SSE replay so no events are missed.
   *
   * 日本語
   * このセッションのイベントバスで最新の（単調増加する）イベント ID を返す。非ブロッキングの
   * プロンプト応答で、クライアントが SSE 再生をどこから始めればイベントを取りこぼさないかを伝えるのに使う。
   */
  getSessionLastEventId(sessionId: string): number;

  getSessionPendingPermissionIds(sessionId: string): readonly string[];

  /**
   * Return the epoch token of this session's event bus. Regenerated on
   * every bus construction (daemon restart), never persisted. Throws
   * `SessionNotFoundError` when the id is unknown.
   *
   * 日本語
   * このセッションのイベントバスのエポックトークンを返す。バスを構築するたび（デーモン再起動時）に
   * 再生成され、永続化されることはない。未知の ID では `SessionNotFoundError` を投げる。
   */
  getSessionEventEpoch(sessionId: string): string;

  /**
   * Return the original event cursor for an admitted prompt. Retries must use
   * this cursor instead of the bus tail observed at retry time, otherwise
   * events emitted after the first admission can be skipped.
   *
   * 日本語
   * 受け付け済みプロンプトの元のイベントカーソルを返す。再試行では、再試行時点で観測したバスの末尾では
   * なくこのカーソルを使わなければならない。そうしないと、最初の受け付け後に出たイベントを飛ばしてしまう。
   */
  getPromptAdmissionWatermark?(
    sessionId: string,
    promptId: string,
  ): BridgePromptAdmissionWatermark | undefined;

  /**
   * Return the daemon's current effective cwd for a live session without
   * exposing it through public session summaries.
   *
   * 日本語
   * 稼働中セッションについてデーモンが把握している現在の実効 cwd を返す。公開のセッション要約には出さない。
   */
  getSessionCurrentCwd(sessionId: string): string;

  /**
   * Return the current compacted replay snapshot for a loaded session, when
   * the bridge has a compaction engine configured.
   *
   * 日本語
   * ブリッジに圧縮エンジンが設定されている場合、読み込み済みセッションの現在の圧縮済み再生スナップショットを返す。
   */
  getSessionReplaySnapshot(
    sessionId: string,
  ): SessionReplaySnapshot | undefined;

  /**
   * Explicitly close a live session. Force-closes even when other clients are
   * attached unless `closeIfUnheld` requests a conditional close. Throws
   * `SessionNotFoundError` for unknown ids.
   *
   * 日本語
   * 稼働中セッションを明示的に閉じる。`closeIfUnheld` で条件付きクローズを要求しない限り、他の
   * クライアントが attach していても強制的に閉じる。未知の ID では `SessionNotFoundError` を投げる。
   */
  closeSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
    opts?: CloseSessionOpts,
  ): Promise<void>;

  /** Durably anchor an eligible live default session before task binding. （タスクを紐付ける前に、条件を満たす稼働中の既定セッションを永続的に固定（保存）する） */
  ensureDefaultSessionPersisted?(sessionId: string): Promise<void>;

  /**
   * Update mutable session metadata. Supports `displayName` and `pr`.
   * Throws `SessionNotFoundError` for unknown ids.
   *
   * 日本語
   * 変更可能なセッションメタデータを更新する。`displayName` と `pr` に対応。
   * 未知の ID では `SessionNotFoundError` を投げる。
   */
  updateSessionMetadata(
    sessionId: string,
    metadata: SessionMetadataUpdate,
    context?: BridgeClientRequestContext,
  ): SessionMetadataUpdate;

  initializeSessionTitle?(
    sessionId: string,
    displayName: string,
    context?: BridgeClientRequestContext,
  ): SessionMetadataUpdate;

  /** Persist a Hosted Managed title before acknowledging the control plane. （コントロールプレーンに確認応答する前に、ホスト型 Managed のタイトルを永続化する） */
  commitSessionTitle?(
    sessionId: string,
    title: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionMetadataUpdate>;

  /**
   * Re-hydrate the in-memory PR binding list of a live session from the
   * persisted sidecar after the entry was re-created empty (daemon
   * restart, close/reload, archive/restore). No-op when the entry is
   * unknown or already holds bindings, so this-daemon-lifetime state
   * always wins. Callers own sidecar I/O; the bridge stays
   * storage-agnostic. Optional so lightweight fakes may omit it.
   *
   * 日本語
   * エントリが空で作り直された後（デーモン再起動、クローズ/再読み込み、アーカイブ/復元）に、
   * 永続化済みのサイドカーから稼働中セッションのメモリ上の PR 紐付け一覧を復元する。エントリが未知、
   * または既に紐付けを持っている場合は何もしないので、このデーモン稼働中の状態が常に優先される。
   * サイドカーの I/O は呼び出し側が担い、ブリッジは保存方式に依存しない。軽量な偽物が省略できるよう任意。
   */
  seedSessionPrs?(sessionId: string, prs: SessionPrInfo[]): void;

  /**
   * Replace the in-memory PR binding list of a live session with the
   * authoritative persisted one after a rewrite that can evict bindings
   * (the backfill cap trim). Unlike {@link seedSessionPrs}, overwrites an
   * entry that already holds bindings, so the summary merge cannot
   * resurrect evicted numbers from a stale entry. No-op when the entry is
   * unknown (session not live). Callers own sidecar I/O; the bridge stays
   * storage-agnostic. Optional so lightweight fakes may omit it.
   *
   * 日本語
   * 紐付けを追い出し得る書き換え（後埋めの上限による切り詰め）の後で、稼働中セッションのメモリ上の
   * PR 紐付け一覧を、正とされる永続化済みのものに置き換える。{@link seedSessionPrs} と違い、既に紐付けを
   * 持つエントリも上書きするので、要約のマージが古いエントリから追い出された番号を復活させることはない。
   * エントリが未知（セッションが稼働していない）なら何もしない。サイドカーの I/O は呼び出し側が担い、
   * ブリッジは保存方式に依存しない。軽量な偽物が省略できるよう任意。
   */
  setSessionPrs?(sessionId: string, prs: SessionPrInfo[]): void;

  // 【補足】セッションの「ソース」（参照資料として紐付けたファイル・添付・URL。core の
  // services/session-sources.ts で定義）の取得・追加更新（upsert）・削除。
  getSessionSources(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionSourcesResult>;

  upsertSessionSource(
    sessionId: string,
    input: SessionSourceInput,
    context: BridgeClientRequestContext,
  ): Promise<SessionSourceUpsertResult>;

  removeSessionSource(
    sessionId: string,
    sourceId: string,
    context: BridgeClientRequestContext,
  ): Promise<SessionSourceRemoveResult>;

  /**
   * List the structured artifacts registered for a live session. Throws
   * `SessionNotFoundError` when the id is unknown.
   *
   * 日本語
   * 稼働中セッションに登録された構造化成果物（artifact）の一覧を返す。未知の ID では
   * `SessionNotFoundError` を投げる。
   */
  getSessionArtifacts(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionArtifactsEnvelope>;

  /**
   * Register a client-supplied artifact for the session. Client artifacts use
   * the daemon-issued client id from the request context for retention/audit;
   * request bodies cannot self-assign client ids.
   *
   * 日本語
   * クライアントが提供した成果物をセッションに登録する。クライアントの成果物は、保持・監査のために
   * 要求コンテキストのデーモン発行クライアント ID を使う。要求本文でクライアント ID を自称することはできない。
   */
  addSessionArtifact(
    sessionId: string,
    artifact: SessionArtifactInput,
    context?: BridgeClientRequestContext,
  ): Promise<SessionArtifactMutationResult>;

  /**
   * Only for management routes with strict mutation and workspace ownership
   * checks; clients cannot grant themselves this authority.
   *
   * 日本語
   * 厳格な変更チェックとワークスペース所有権チェックを行う管理用ルート専用。クライアントが自分に
   * この権限を与えることはできない。
   */
  removeSessionArtifactForWorkspaceOwner(
    sessionId: string,
    artifactId: string,
  ): Promise<SessionArtifactMutationResult>;

  /**
   * Remove an artifact from the session. Missing artifact ids are idempotent
   * no-ops; unknown session ids still throw `SessionNotFoundError`.
   *
   * 日本語
   * セッションから成果物を削除する。存在しない成果物 ID は冪等に何もしない。未知のセッション ID では
   * 引き続き `SessionNotFoundError` を投げる。
   */
  removeSessionArtifact(
    sessionId: string,
    artifactId: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionArtifactMutationResult>;

  /**
   * Cast a vote on a pending `permission_request` (first-responder wins).
   *
   * 日本語
   * 保留中の `permission_request`（ツール実行の許可要求）に投票する（最初に応答した者が勝つ）。
   * 【補足】戻り値 true は投票が採用されたこと。複数クライアントが接続していても決定は 1 回だけ。
   * 詳細は permissionMediator.ts を参照。
   */
  respondToPermission(
    requestId: string,
    response: RequestPermissionResponse,
    context?: BridgeClientRequestContext,
  ): boolean;

  /**
   * Cast a vote scoped to an explicit session route.
   *
   * 日本語
   * 明示的なセッションのルートに限定して投票する。
   */
  respondToSessionPermission(
    sessionId: string,
    requestId: string,
    response: RequestPermissionResponse,
    context?: BridgeClientRequestContext,
  ): boolean;

  /**
   * List all live sessions whose canonical workspace path matches the
   * supplied cwd. Empty array (not throw) when no sessions exist.
   *
   * 日本語
   * 正規化したワークスペースパスが指定の cwd と一致する稼働中セッションをすべて列挙する。
   * セッションが無ければ（例外ではなく）空配列を返す。
   */
  listWorkspaceSessions(workspaceCwd: string): BridgeSessionSummary[];

  /**
   * Read the current in-memory session-catalog version. The returned value
   * is an immutable snapshot — a later {@link markSessionCatalogChanged}
   * call never mutates a previously returned version.
   *
   * 日本語
   * 現在のメモリ上のセッションカタログ版を読む。戻り値は不変のスナップショットで、後の
   * {@link markSessionCatalogChanged} 呼び出しが以前に返した版を変更することはない。
   */
  getSessionCatalogVersion(): BridgeSessionCatalogVersion;

  /**
   * Advance the session-catalog revision. Marks daemon-observed catalog
   * membership and static-metadata changes that the bridge does not track
   * internally (e.g. persisted mutations performed by serve-layer helpers).
   * Conservative extra increments are safe and preferred over a missed mark.
   *
   * 日本語
   * セッションカタログの revision を進める。ブリッジが内部で追跡していない、デーモンが観測した
   * カタログの構成やメタデータの変更（例: serve 層のヘルパーが行った永続化済みの変更）を記録する。
   * 念のための余分な加算は安全で、印の付け忘れより望ましい。
   */
  markSessionCatalogChanged(): void;

  /**
   * Live status summary for a single session by id — the same shape
   * `listWorkspaceSessions` produces per item. Throws
   * `SessionNotFoundError` when no live session with that id exists on
   * this daemon. Lets a caller that already holds a session id poll
   * `hasActivePrompt` / `clientCount` without scanning the whole list.
   *
   * 日本語
   * ID 指定で 1 セッションの稼働中状態の要約を返す（`listWorkspaceSessions` が各項目について返すのと
   * 同じ形）。このデーモンにその ID の稼働中セッションが無ければ `SessionNotFoundError` を投げる。
   * 既にセッション ID を持つ呼び出し側が、一覧全体を走査せずに `hasActivePrompt` / `clientCount` を
   * ポーリングできるようにする。
   */
  getSessionSummary(sessionId: string): BridgeSessionSummary;

  /** Includes cold restores and explicit-id spawns before they become live. （稼働状態になる前のコールド復元や ID 指定の起動も含めて、セッション（または登録待ち）が存在するかを返す） */
  hasSessionOrPendingRegistration(sessionId: string): boolean;

  /** Daemon-internal execution location; never populated from client input. （デーモン内部用の実行場所情報。クライアントの入力から設定されることはない） */
  getSessionExecutionSnapshot(
    sessionId: string,
  ): BridgeSessionExecutionSnapshot;

  /**
   * Record a client heartbeat for the session. Throws
   * `SessionNotFoundError` for unknown ids and `InvalidClientIdError`
   * when the supplied `clientId` is not registered for this session.
   *
   * 日本語
   * セッションに対するクライアントのハートビート（生存通知）を記録する。未知の ID では
   * `SessionNotFoundError`、指定の `clientId` がこのセッションに登録されていなければ
   * `InvalidClientIdError` を投げる。
   */
  recordHeartbeat(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): BridgeHeartbeatResult;

  /**
   * Read the bridge's recorded last-seen timestamps for a session.
   * Returns `undefined` for unknown sessions.
   *
   * 日本語
   * ブリッジが記録したセッションの最終確認時刻を読む。未知のセッションでは `undefined` を返す。
   */
  getHeartbeatState(sessionId: string): BridgeHeartbeatState | undefined;

  /**
   * Generic workspace-status query delegated through the live ACP channel.
   * Returns `idle()` when no child is running. Used by DaemonWorkspaceService
   * to forward status methods without coupling to their concrete shapes.
   *
   * 日本語
   * 稼働中の ACP チャネル経由で委譲する、汎用のワークスペース状態の問い合わせ。子プロセスが
   * 動いていなければ `idle()` の結果を返す。DaemonWorkspaceService が、具体的な形に依存せずに
   * 状態メソッドを転送するために使う。
   * 【補足】`<T>` はジェネリクス（Java と同様の型パラメータ）。戻り値の型を呼び出し側が決める。
   */
  queryWorkspaceStatus<T>(method: string, idle: () => T): Promise<T>;

  /**
   * Generic workspace command invocation delegated through the live ACP
   * channel. Throws `SessionNotFoundError` when no child is running (no
   * idle fallback). Used by DaemonWorkspaceService for mutations that
   * require an active channel (e.g. MCP restart).
   *
   * 日本語
   * 稼働中の ACP チャネル経由で委譲する、汎用のワークスペースコマンド呼び出し。子プロセスが
   * 動いていなければ `SessionNotFoundError` を投げる（アイドル時の代替は無い）。DaemonWorkspaceService が、
   * 稼働中のチャネルを必要とする変更（例: MCP の再起動）のために使う。
   */
  invokeWorkspaceCommand<T>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T>;

  /**
   * Run a hidden workspace-level managed-memory remember task. This
   * ensures the ACP child exists but must not create/load/resume an ACP
   * session or touch the per-session prompt queue.
   *
   * 日本語
   * 隠れたワークスペース単位の管理メモリ remember（記憶）タスクを実行する。ACP 子プロセスの存在は
   * 保証するが、ACP セッションを作成/読み込み/再開したり、セッションごとのプロンプトキューに
   * 触れたりしてはならない。
   */
  runWorkspaceMemoryRemember(
    request: BridgeWorkspaceMemoryRememberRequest,
  ): Promise<BridgeWorkspaceMemoryRememberResult>;

  /**
   * Run a hidden workspace-level managed-memory forget task. This
   * ensures the ACP child exists but must not create/load/resume an ACP
   * session or touch the per-session prompt queue.
   *
   * 日本語
   * 隠れたワークスペース単位の管理メモリ forget（忘却）タスクを実行する。ACP 子プロセスの存在は
   * 保証するが、ACP セッションを作成/読み込み/再開したり、セッションごとのプロンプトキューに
   * 触れたりしてはならない。
   */
  runWorkspaceMemoryForget(
    request: BridgeWorkspaceMemoryForgetRequest,
  ): Promise<BridgeWorkspaceMemoryForgetResult>;

  /**
   * Run a hidden workspace-level managed-memory dream task. This
   * ensures the ACP child exists but must not create/load/resume an ACP
   * session or touch the per-session prompt queue.
   *
   * 日本語
   * 隠れたワークスペース単位の管理メモリ dream（整理・統合）タスクを実行する。ACP 子プロセスの存在は
   * 保証するが、ACP セッションを作成/読み込み/再開したり、セッションごとのプロンプトキューに
   * 触れたりしてはならない。
   */
  runWorkspaceMemoryDream(): Promise<BridgeWorkspaceMemoryDreamResult>;

  /**
   * Check whether the ACP child can run managed-memory remember for the
   * current workspace. Used by HTTP POST to return a synchronous 409 in
   * bare/unavailable modes without creating a session.
   *
   * 日本語
   * ACP 子プロセスが現在のワークスペースで管理メモリの remember を実行できるかを確認する。HTTP POST が、
   * セッションを作らずに bare/利用不可モードで同期的に 409 を返すために使う。
   */
  isWorkspaceMemoryRememberAvailable(): Promise<boolean>;

  /**
   * Start workspace-scoped MCP discovery without creating an ACP session.
   * The result only confirms the background task was accepted; callers read
   * progress from the normal workspace MCP status endpoint.
   *
   * 日本語
   * ACP セッションを作らずに、ワークスペース単位の MCP サーバー探索（discovery）を開始する。
   * 結果はバックグラウンドタスクが受け付けられたことを確認するだけで、進捗は通常のワークスペース
   * MCP 状態エンドポイントから読む。
   */
  initializeWorkspaceMcp(): Promise<{ accepted: boolean }>;

  /** Reload persisted MCP settings into workspace and active session configs. （永続化された MCP 設定を、ワークスペースと稼働中セッションの設定に再読み込みする） */
  reloadWorkspaceMcp(options?: {
    forceReconnectAll?: boolean;
    forceReconnectWhich?: string[];
  }): Promise<{ accepted: boolean }>;

  /**
   * Read discovered MCP tools for one server from the live ACP registry.
   * (New in upstream — kept in bridge pending workspace service migration.)
   *
   * 日本語
   * 稼働中の ACP レジストリから、1 つの MCP サーバーについて発見済みのツールを読む。
   * （上流で新規追加。ワークスペースサービスへの移行が済むまでブリッジに置いている）
   */
  getWorkspaceMcpToolsStatus(
    serverName: string,
  ): Promise<ServeWorkspaceMcpToolsStatus>;

  /**
   * Read discovered MCP resources (`resources/list`) for one server from
   * the live ACP registry. Drill-down companion to
   * `getWorkspaceMcpToolsStatus`; the per-server `resourceCount` rides
   * the base `/workspace/mcp` status.
   *
   * 日本語
   * 稼働中の ACP レジストリから、1 つの MCP サーバーについて発見済みのリソース（`resources/list`）を読む。
   * `getWorkspaceMcpToolsStatus` と対になる詳細表示用。サーバーごとの `resourceCount` は基本の
   * `/workspace/mcp` 状態に含まれる。
   */
  getWorkspaceMcpResourcesStatus(
    serverName: string,
  ): Promise<ServeWorkspaceMcpResourcesStatus>;

  /**
   * Read the live built-in tool registry for the bound workspace.
   * (New in upstream — kept in bridge pending workspace service migration.)
   *
   * 日本語
   * 紐付いたワークスペースの、稼働中の組み込みツールレジストリを読む。
   * （上流で新規追加。ワークスペースサービスへの移行が済むまでブリッジに置いている）
   */
  getWorkspaceToolsStatus(): Promise<ServeWorkspaceToolsStatus>;

  // 【補足】以下の getSession*Status 系は、稼働中セッションの各種状態を子プロセスに問い合わせて返す
  // 読み取り専用メソッド群。Web Shell の各パネル（コンテキスト使用量、タスク、エージェント、LSP 等）が使う。
  /** Read the current ACP context/config state for a live session. （稼働中セッションの現在の ACP コンテキスト/設定状態を読む） */
  getSessionContextStatus(
    sessionId: string,
  ): Promise<ServeSessionContextStatus>;

  /** Capture a guard for a live approval-mode read used by the daemon. （デーモンが使う、稼働中の承認モード読み取り用のガードを取得する） */
  captureSessionApprovalModeGuard(sessionId: string): () => void;

  /** Read structured context-window usage for a live session. （稼働中セッションのコンテキストウィンドウ使用量を構造化して読む） */
  getSessionContextUsageStatus(
    sessionId: string,
    opts?: { detail?: boolean },
  ): Promise<ServeSessionContextUsageStatus>;

  /** Read slash-command/skill command availability for a live session. （稼働中セッションで使えるスラッシュコマンド/スキルコマンドを読む） */
  getSessionSupportedCommandsStatus(
    sessionId: string,
  ): Promise<ServeSessionSupportedCommandsStatus>;

  /** Read the live background task snapshot for a live session. （稼働中セッションのバックグラウンドタスクのスナップショットを読む） */
  getSessionTasksStatus(
    sessionId: string,
    opts?: { includeWorkflows?: boolean },
  ): Promise<ServeSessionTasksStatus>;

  /**
   * Read on-demand runtime detail for one shell task: the process-tree RSS,
   * the captured-output size/mtime, and the output tail. Read-only; returns
   * `runtime: null` for an unknown/evicted task or a non-shell task.
   *
   * 日本語
   * 1 つのシェルタスクの実行時詳細をその場で読む: プロセスツリーの RSS（常駐メモリ量）、取り込んだ
   * 出力のサイズ/更新時刻、出力の末尾。読み取り専用。未知/追い出し済みのタスクやシェル以外のタスクでは
   * `runtime: null` を返す。
   */
  getSessionTaskRuntime(
    sessionId: string,
    taskId: string,
  ): Promise<ServeSessionTaskRuntimeStatus>;

  /** Read persisted and live subagents for a live session. （稼働中セッションの永続化済み・稼働中のサブエージェントを読む） */
  getSessionAgentsStatus(sessionId: string): Promise<ServeSessionAgentsStatus>;

  /** Read the persisted subagent lineage for a live session. （稼働中セッションの永続化済みサブエージェントの系譜を読む） */
  getSessionAgentTrace(
    sessionId: string,
    rootAgentId?: string,
  ): Promise<ServeSessionAgentTrace>;

  /** Read sanitized LSP server status for a live session. （稼働中セッションの LSP サーバー状態を、機微情報を除いて読む） */
  getSessionLspStatus(sessionId: string): Promise<ServeSessionLspStatus>;

  /**
   * Read one Generated UI card's saved view state on the session's active
   * branch. A card that was never saved has revision 0 and value null. Throws
   * `GeneratedUiStateError` when the state cannot be read.
   *
   * 日本語
   * セッションの有効なブランチ上で、Generated UI カード 1 枚の保存済み表示状態を読む。一度も保存されて
   * いないカードは revision 0、value null。状態を読めない場合は `GeneratedUiStateError` を投げる。
   */
  getGeneratedUiState(
    sessionId: string,
    cardId: string,
    context: { clientId: string },
  ): Promise<GeneratedUiStateSnapshot>;

  /**
   * Save one card's view state if `baseRevision` is still current; a stale or
   * oversized write is reported in the result, not thrown.
   *
   * 日本語
   * `baseRevision` がまだ最新であれば、カード 1 枚の表示状態を保存する（楽観的排他制御）。古い書き込みや
   * 大きすぎる書き込みは例外ではなく結果として報告される。
   */
  setGeneratedUiState(
    sessionId: string,
    cardId: string,
    write: { baseRevision: number; value: unknown },
    context: { clientId: string },
  ): Promise<GeneratedUiStateWriteResult>;

  /** Execute an App-visible tool through the bound session permission pipeline. （App から見えるツールを、紐付いたセッションの権限確認パイプラインを通して実行する） */
  callMcpAppTool(
    sessionId: string,
    request: BridgeMcpAppToolCall,
    signal: AbortSignal,
    context: { clientId: string },
  ): Promise<McpAppToolResult>;

  readonly supportsTurnExtensionStoreLease?: true;
  /** Reserve or release native skill files and optional extension generation before prompt admission. （プロンプト受け付け前に、ネイティブのスキルファイルと任意の拡張機能世代を予約または解放する） */
  updateTurnSkillLease?(
    sessionId: string,
    key: string,
    action: 'prepare' | 'release',
    expectedDigest?: string,
    expectedExtensionGeneration?: number,
  ): Promise<{
    digest?: string;
    extensionGeneration?: number;
    unsupportedExtensionComponent?: true;
    sessionSkillEffectsCompatible?: boolean;
  }>;
  /** Read sanitized Skill and MCP snapshots for a live session. （稼働中セッションのスキルと MCP のスナップショットを、機微情報を除いて読む） */
  getSessionResourcesStatus(
    sessionId: string,
  ): Promise<ServeSessionResourcesStatus>;

  /**
   * Read one saved workflow definition visible to a live session. The
   * envelope's `workflow` is null when the name is unknown or Workflow
   * controls are unavailable.
   *
   * 日本語
   * 稼働中セッションから見える保存済みワークフロー定義を 1 つ読む。名前が未知か、ワークフロー操作が
   * 使えない場合、封筒の `workflow` は null。
   */
  getSessionSavedWorkflow(
    sessionId: string,
    name: string,
  ): Promise<ServeSessionSavedWorkflowStatus>;

  /**
   * Read a page of persisted transcript replay events through the ACP child.
   * This is workspace-scoped and read-only: implementations must not attach a
   * session client, seed the EventBus, or create a live SessionEntry.
   *
   * 日本語
   * ACP 子プロセス経由で、永続化されたトランスクリプトの再生イベントを 1 ページ読む。ワークスペース単位で
   * 読み取り専用: 実装はセッションクライアントを attach したり、EventBus に初期データを入れたり、
   * 稼働中の SessionEntry を作ったりしてはならない。
   */
  getSessionTranscriptPage(
    req: BridgeSessionTranscriptPageRequest,
  ): Promise<BridgeSessionTranscriptPage>;

  /** Flush pending transcript writes for a live session. （稼働中セッションの保留中のトランスクリプト書き込みをフラッシュする） */
  flushSessionTranscript?(sessionId: string): Promise<void>;

  /** Read a sparse page of persisted navigation turns through the ACP child. （ACP 子プロセス経由で、永続化されたナビゲーション用ターン（目次）の疎なページを読む） */
  getSessionTurnIndexPage(
    req: BridgeSessionTurnIndexPageRequest,
  ): Promise<BridgeSessionTurnIndexPage>;

  /** Cancel a background task or session-scoped cron/wakeup in a live session. （稼働中セッションのバックグラウンドタスク、またはセッション単位の cron/wakeup を取り消す） */
  cancelSessionTask(
    sessionId: string,
    taskId: string,
    taskKind: 'agent' | 'shell' | 'monitor' | 'workflow' | 'cron',
    context?: BridgeClientRequestContext,
    source?: 'cron' | 'wakeup',
  ): Promise<{ cancelled: boolean }>;

  /**
   * Control a run, delete history, or start a new one — from a saved
   * definition (`run-saved`, where `taskId` is the definition name) or from a
   * script the caller supplies (`run-script`, where `taskId` is the caller's
   * own start key). `input` carries what the two start actions run with.
   *
   * 日本語
   * ワークフローの実行を制御する、履歴を削除する、または新しい実行を開始する。開始は保存済み定義から
   * （`run-saved`、`taskId` は定義名）か、呼び出し側が渡すスクリプトから（`run-script`、`taskId` は
   * 呼び出し側自身の開始キー）。`input` は 2 つの開始アクションが実行時に使う入力を運ぶ。
   */
  controlSessionWorkflowTask(
    sessionId: string,
    taskId: string,
    action:
      | 'pause'
      | 'resume'
      | 'retry'
      | 'rerun'
      | 'delete-history'
      | 'run-saved'
      | 'run-script',
    context?: BridgeClientRequestContext,
    input?: ServeWorkflowActionInput,
  ): Promise<{
    changed: boolean;
    status?: ServeSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }>;

  /** Clear an active goal in a live session without cancelling the running prompt. （実行中のプロンプトを取り消さずに、稼働中セッションの有効な goal を解除する） */
  clearSessionGoal(
    sessionId: string,
  ): Promise<{ cleared: boolean; condition?: string }>;

  /** Atomically apply a typed Goal lifecycle control in a live session. （稼働中セッションに、型付きの Goal ライフサイクル操作を原子的に適用する） */
  controlSessionGoal(
    sessionId: string,
    request: GoalControlRequest,
    context?: BridgeClientRequestContext,
  ): Promise<GoalStateResponse>;

  /**
   * Read a live session's Goal state. Throws `SessionNotFoundError` when the
   * session is not resident because this route addresses the selected runtime.
   *
   * 日本語
   * 稼働中セッションの Goal 状態を読む。このルートは選択されたランタイムを対象とするため、
   * セッションが常駐していなければ `SessionNotFoundError` を投げる。
   */
  getSessionGoal(sessionId: string): Promise<BridgeSessionGoal>;

  /**
   * Resume a live session's unfinished previous turn — an interrupted prompt
   * (model never answered) or a turn left with dangling tool calls — without
   * injecting a synthetic "continue" user message. Idempotent no-op when the
   * last turn ended cleanly. Mirrors the SDK's `continueLastTurn` and the core
   * `detectTurnInterruption` classification.
   *
   * 日本語
   * 稼働中セッションの未完了の前回ターン（モデルが応答しなかった中断プロンプト、または未処理の
   * ツール呼び出しが残ったターン）を、合成の「続けて」ユーザーメッセージを注入せずに再開する。
   * 前回ターンが正常に終わっていれば冪等に何もしない。SDK の `continueLastTurn` と core の
   * `detectTurnInterruption` による分類に対応している。
   */
  continueSession(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{
    accepted: boolean;
    interruption: 'none' | 'interrupted_prompt' | 'interrupted_turn';
    /** Present only when admission refused the actual interruption type. （実際の中断種別を理由に受け付けが拒否された場合のみ存在する） */
    reason?: 'interruption_mismatch';
    /**
     * Replay cursor + correlation id for an accepted continuation, mirroring
     * the `POST /session/:id/prompt` 202 body. Present only when `accepted` —
     * the continuation runs as a tracked async turn, so clients use `promptId`
     * to correlate turn-scoped events, including `turn_complete` /
     * `turn_error`, while `lastEventId` resumes events emitted before they
     * (re)attach the SSE stream.
     *
     * 日本語
     * 受け付けられた継続の再生カーソルと相関 ID で、`POST /session/:id/prompt` の 202 本文と同じ形。
     * `accepted` の時のみ存在する。継続は追跡される非同期ターンとして動くので、クライアントは
     * `promptId` で `turn_complete` / `turn_error` を含むターン単位のイベントを対応付け、`lastEventId` で
     * SSE ストリームに（再）接続する前に出たイベントから再開する。
     */
    promptId?: string;
    lastEventId?: number;
    /**
     * Epoch token of the event bus that produced `lastEventId`, mirroring
     * the `POST /session/:id/prompt` 202 envelope: a client seeding its SSE
     * resume position from an accepted continuation must also learn the bus
     * epoch so a daemon restart in between is detected (DAEMON-001).
     *
     * 日本語
     * `lastEventId` を生成したイベントバスのエポックトークン（`POST /session/:id/prompt` の 202 封筒と同じ）。
     * 受け付けられた継続から SSE の再開位置を決めるクライアントは、間にデーモン再起動があったことを
     * 検出できるよう、バスのエポックも知る必要がある（DAEMON-001）。
     */
    eventEpoch?: string;
  }>;

  /** Read structured session usage stats (tokens, tools, files). （セッションの利用統計（トークン、ツール、ファイル）を構造化して読む） */
  getSessionStatsStatus(sessionId: string): Promise<ServeSessionStatsStatus>;

  /** Read workspace-level hook configuration status. （ワークスペース単位のフック設定の状態を読む） */
  getWorkspaceHooksStatus(): Promise<ServeWorkspaceHooksStatus>;

  /** Read session-scoped hook status for a live session. （稼働中セッションのセッション単位のフック状態を読む） */
  getSessionHooksStatus(sessionId: string): Promise<ServeSessionHooksStatus>;

  /** Read workspace-level installed extension status. （ワークスペース単位のインストール済み拡張機能の状態を読む） */
  getWorkspaceExtensionsStatus(): Promise<ServeWorkspaceExtensionsStatus>;

  /**
   * Refresh selected active sessions, or all when sessionIds is omitted,
   * and emit an `extensions_changed` workspace event when complete.
   *
   * 日本語
   * 選択した稼働中セッション（sessionIds 省略時は全セッション）の拡張機能を再読み込みし、完了したら
   * ワークスペースイベント `extensions_changed` を発行する。
   */
  refreshExtensionsForAllSessions(
    data?: Omit<BridgeExtensionsChangedData, 'refreshed' | 'failed'>,
    options?: { skillsOnly?: boolean; sessionIds?: readonly string[] },
  ): Promise<{
    refreshed: number;
    failed: number;
  }>;

  /** Emit an extension lifecycle event without refreshing sessions. （セッションを再読み込みせずに、拡張機能のライフサイクルイベントだけを発行する） */
  broadcastExtensionsChanged(data: BridgeExtensionsChangedData): void;

  /**
   * Switch the active model service for a session. Throws
   * `SessionNotFoundError` for unknown ids.
   *
   * 日本語
   * セッションで使うモデルサービスを切り替える。未知の ID では `SessionNotFoundError` を投げる。
   */
  setSessionModel(
    sessionId: string,
    req: SetSessionModelRequest,
    context?: BridgeClientRequestContext,
  ): Promise<SetSessionModelResponse>;

  /** Change one advertised ACP configuration option for a live session. （稼働中セッションについて、広告されている ACP 設定オプションを 1 つ変更する） */
  setSessionConfigOption(
    sessionId: string,
    req: SetSessionConfigOptionRequest,
    context?: BridgeClientRequestContext,
    assertCanCommit?: () => void,
  ): Promise<SetSessionConfigOptionResponse>;

  /**
   * Switch UI language and optionally LLM output language for a live
   * session, then broadcast a `language_changed` event.  When
   * `syncOutputLanguage` is true the handler also refreshes every
   * session's system prompt so the next LLM call uses the new language.
   *
   * 日本語
   * 稼働中セッションの UI 言語と、必要なら LLM の出力言語を切り替え、`language_changed` イベントを
   * 配信する。`syncOutputLanguage` が true なら、次の LLM 呼び出しで新しい言語が使われるよう、全セッションの
   * システムプロンプトも更新する。
   */
  setSessionLanguage(
    sessionId: string,
    params: { language: string; syncOutputLanguage: boolean },
    context?: BridgeClientRequestContext,
  ): Promise<{
    language: string;
    outputLanguage: string | null;
    refreshed: boolean;
  }>;

  /**
   * Sessionless user-level language sync (daemon `POST /language`). The
   * daemon process has already persisted the user-scope settings and the
   * global output-language file; the runtime only switches its own process
   * UI language, reloads user-scope settings from disk, and — when
   * `syncOutputLanguage` is true — refreshes every local session's system
   * prompt. Project-bound output-language files are intentionally left
   * alone: a session with its own registered path keeps its override.
   *
   * Runs on whatever ACP channel is already live; throws
   * `SessionNotFoundError` when no channel is up, which callers must treat
   * as "runtime skipped" (nothing to refresh — the next channel spawn
   * reads the persisted files).
   *
   * 日本語
   * セッションに依らないユーザー単位の言語同期（デーモンの `POST /language`）。デーモンプロセスは
   * ユーザースコープの設定とグローバルな出力言語ファイルを既に永続化済みで、ランタイムは自プロセスの
   * UI 言語を切り替え、ユーザースコープの設定をディスクから再読み込みし、`syncOutputLanguage` が true なら
   * 各ローカルセッションのシステムプロンプトを更新するだけ。プロジェクトに紐付いた出力言語ファイルには
   * 意図的に触れない: 自分専用のパスを登録したセッションはその上書きを保持する。
   *
   * 既に稼働中の ACP チャネル上で動く。チャネルが無ければ `SessionNotFoundError` を投げ、呼び出し側は
   * それを「ランタイムは処理を省略した」と扱わなければならない（更新対象が無く、次にチャネルを起動する
   * 時に永続化済みファイルが読まれる）。
   */
  setUserLanguage(params: {
    language: string;
    syncOutputLanguage: boolean;
    /** Reload workspace settings too after a workspace-owned UI language write. （ワークスペース所有の UI 言語を書き込んだ後は、ワークスペース設定も再読み込みする） */
    scope?: 'workspace';
  }): Promise<{
    language: string;
    sessions: number;
    failed: number;
  }>;

  /** Apply Codex's realtime-active world-state transition to one session. （Codex 方式の「リアルタイム会話中」状態遷移を 1 セッションに適用する） */
  setSessionLiveConversationActive(
    sessionId: string,
    active: boolean,
  ): Promise<void>;

  /** Persist Realtime-owned dialogue without starting a backend model turn. （バックエンドのモデルターンを開始せずに、Realtime（音声会話）側が所有する対話を永続化する） */
  appendSessionLiveTranscript(
    sessionId: string,
    entries: ReadonlyArray<{
      role: 'user' | 'assistant';
      text: string;
    }>,
    model: string,
  ): Promise<void>;

  /**
   * Change the approval mode of a live session and broadcast an
   * `approval_mode_changed` event. The mode is session-local and may be
   * restored from that session's transcript; `opts.persist === true` also
   * writes `tools.approvalMode` to workspace settings.
   *
   * 日本語
   * 稼働中セッションの承認モード（ツール実行時にユーザー承認を求めるかどうかの方針）を変更し、
   * `approval_mode_changed` イベントを配信する。モードはセッション固有で、そのセッションの
   * トランスクリプトから復元されることがある。`opts.persist === true` ならワークスペース設定の
   * `tools.approvalMode` にも書き込む。
   */
  setSessionApprovalMode(
    sessionId: string,
    mode: ApprovalMode,
    opts: { persist: boolean; planMode?: boolean },
    context?: BridgeClientRequestContext,
  ): Promise<{
    sessionId: string;
    mode: ApprovalMode;
    previous: ApprovalMode;
    persisted: boolean;
    planExecutionMode?: ApprovalMode;
  }>;

  /**
   * Generate a one-sentence "where did I leave off" recap of a live
   * session. Forwards through `qwen/control/session/recap`, which
   * invokes `generateSessionRecap` (`core/services/sessionRecap.ts`) in
   * the ACP child against the per-session chat history.
   *
   * Best-effort: the helper returns `null` when history is too short or
   * the underlying side-query fails — both surface as a 200 response
   * with `recap: null`. Hard errors (unknown session, ACP transport
   * down) throw as usual.
   *
   * 日本語
   * 稼働中セッションについて「どこまでやったか」を 1 文で振り返る要約（recap）を生成する。
   * `qwen/control/session/recap` 経由で転送され、ACP 子プロセス内でセッションごとのチャット履歴に対して
   * `generateSessionRecap`（`core/services/sessionRecap.ts`）を呼ぶ。
   *
   * ベストエフォート: 履歴が短すぎる場合や裏の問い合わせが失敗した場合、ヘルパーは `null` を返し、
   * どちらも `recap: null` の 200 応答になる。致命的なエラー（未知のセッション、ACP 通信路の停止）は
   * 通常どおり例外を投げる。
   */
  generateSessionRecap(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{ sessionId: string; recap: string | null }>;

  /**
   * Ask a live session's Mods for a transcript row the client draws,
   * through `qwen/control/session/mod_row`. The child builds the row's
   * envelope and answers once its hooks did, or once the ask timed out.
   *
   * 日本語
   * `qwen/control/session/mod_row` 経由で、稼働中セッションの Mod（拡張）に、クライアントが描画する
   * トランスクリプトの行を問い合わせる。子は行の封筒を組み立て、フックが応答した時点か、問い合わせが
   * タイムアウトした時点で答える。
   */
  askSessionModRow(
    sessionId: string,
    row: { component: string; props: Record<string, unknown> },
    context?: BridgeClientRequestContext,
  ): Promise<BridgeModRowAnswer>;

  /**
   * Record a per-turn satisfied/not-satisfied mark into the owning
   * session's telemetry pipeline. Thin pass-through to
   * `qwen/control/session/feedback`: the ACP child maps the rating onto
   * `UserFeedbackRating` and calls `logUserFeedback` with its own session
   * Config, so model and approval mode come from the session's authority,
   * not the caller. Throws `SessionNotFoundError` for unknown ids.
   *
   * 日本語
   * ターン単位の満足/不満足の評価を、所有するセッションのテレメトリのパイプラインに記録する。
   * `qwen/control/session/feedback` への薄い中継: ACP 子プロセスが評価を `UserFeedbackRating` に変換し、
   * 自分のセッション Config で `logUserFeedback` を呼ぶので、モデルや承認モードは呼び出し側ではなく
   * セッション側の正しい値が使われる。未知の ID では `SessionNotFoundError` を投げる。
   */
  rateSessionTurn(
    sessionId: string,
    req: BridgeSessionFeedbackRequest,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeSessionFeedbackResult>;

  /**
   * Run a stateless, tool-free text generation request in the ACP child and
   * stream model deltas back only to this caller. The child prefers the
   * configured fast model and falls back to the session's main model.
   *
   * 日本語
   * ACP 子プロセス内で、状態を持たずツールも使わないテキスト生成要求を実行し、モデルの差分（delta）を
   * この呼び出し側にだけストリーミングで返す。子は設定された高速モデルを優先し、無ければセッションの
   * メインモデルにフォールバックする。
   */
  generateSessionContent?(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
  ): AsyncIterable<BridgeGenerationStreamEvent>;

  /** Stream a tool-free side answer using the session's conversation context. （セッションの会話コンテキストを使って、ツールを使わない脇道の回答をストリーミングする） */
  generateSessionBtwStream?(
    sessionId: string,
    question: string,
    signal: AbortSignal,
    context?: BridgeClientRequestContext,
  ): AsyncIterable<BridgeGenerationStreamEvent>;

  /**
   * Run a side question (/btw) against the session's conversation context.
   * Uses runForkedAgent (cache path) for a single-turn, tool-free LLM call.
   * Returns `answer: null` on empty/failed generation.
   *
   * 日本語
   * セッションの会話コンテキストに対して脇道の質問（/btw = "by the way"）を実行する。
   * runForkedAgent（キャッシュ経路）を使い、1 ターンでツールを使わない LLM 呼び出しを行う。
   * 生成が空または失敗した場合は `answer: null` を返す。
   * 【補足】本来の会話履歴には残らない「ついでの質問」。プロンプトキャッシュを再利用して安価に答える。
   */
  generateSessionBtw(
    sessionId: string,
    question: string,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<{ sessionId: string; answer: string | null }>;

  /**
   * Launch a background fork agent that inherits the live session's current
   * conversation context. This is CLI `/fork`, not ACP `session/fork`
   * (which maps to `/branch`).
   *
   * 日本語
   * 稼働中セッションの現在の会話コンテキストを引き継ぐ、バックグラウンドのフォークエージェントを起動する。
   * これは CLI の `/fork` であり、ACP の `session/fork`（こちらは `/branch` に対応）ではない。
   */
  launchSessionForkAgent(
    sessionId: string,
    directive: string,
    context?: BridgeClientRequestContext,
  ): Promise<BridgeForkAgentResult>;

  /**
   * Queue a daemon-owned mid-turn user message. The ACP child drains it between
   * tool batches while a turn is active; a message admitted after the session
   * becomes idle is promoted into the normal prompt FIFO. A full queue returns
   * `{ accepted: false }` without taking ownership. `context.clientId` is
   * authorized against the session like `/prompt` and `/btw` — throws
   * `InvalidClientIdError` when the id is not bound to the session, and
   * `SessionNotFoundError` for unknown ids. Ownership is session-wide.
   * With `options.rejectIfIdle` an idle session rejects instead of taking
   * ownership. A message accepted while busy keeps the ordinary public queue
   * semantics: it is echoed when drained and promoted if the turn settles
   * first. `options.queueOnly` is reserved for internal live steering; if a
   * busy session settles before draining one of those messages,
   * `onSettledWithoutDrain` lets that internal caller drive the next turn.
   * `options.content` carries image blocks with the message;
   * an empty `message` is admitted when media blocks are present.
   *
   * 日本語
   * デーモン所有のターン途中ユーザーメッセージをキューに積む。ターン実行中は ACP 子プロセスがツール
   * バッチの合間にこれを取り出し、セッションがアイドルになった後に受け付けたメッセージは通常の
   * プロンプト FIFO に昇格する。キューが満杯なら所有権を取らずに `{ accepted: false }` を返す。
   * `context.clientId` は `/prompt` や `/btw` と同様にセッションに対して認可され、ID がセッションに
   * 紐付いていなければ `InvalidClientIdError`、未知の ID では `SessionNotFoundError` を投げる。
   * 所有権はセッション全体に属する。`options.rejectIfIdle` を指定すると、アイドルのセッションは所有権を
   * 取らずに拒否する。実行中に受け付けたメッセージは通常の公開キューの意味論に従い、取り出された時に
   * エコーされ、先にターンが終われば昇格する。`options.queueOnly` は内部のライブ操縦（live steering）用に
   * 予約されており、実行中のセッションがそのメッセージを取り出す前に終わった場合、
   * `onSettledWithoutDrain` で内部の呼び出し側が次のターンを駆動できる。`options.content` はメッセージに
   * 添える画像ブロックを運び、メディアブロックがあれば空の `message` も受け付ける。
   * 【補足】戻り値はオブジェクトリテラル型。Promise ではなく同期的に結果を返す点に注意。
   */
  enqueueMidTurnMessage(
    sessionId: string,
    message: string,
    context?: BridgeClientRequestContext,
    messageId?: string,
    options?: {
      rejectIfIdle?: boolean;
      queueOnly?: boolean;
      onSettledWithoutDrain?: () => void;
      /** Applied only if the message is promoted into a new prompt. （メッセージが新しいプロンプトに昇格した場合にのみ適用される） */
      eventDetailMode?: LiveReplayMode;
      content?: readonly BridgePromptContentBlock[];
    },
  ): { accepted: boolean; messageId?: string; reason?: 'session_idle' };

  // 【補足】以下 4 つは添付ファイルの分割アップロード（create → append を繰り返す → complete、
  // または cancel）。complete で SessionAttachmentReference が得られ、プロンプトの部品として参照できる。
  createSessionAttachmentUpload(
    sessionId: string,
    metadata: SessionAttachmentUploadMetadata,
    context?: BridgeClientRequestContext,
  ): { uploadId: string };

  appendSessionAttachmentUpload(
    sessionId: string,
    uploadId: string,
    offset: number,
    data: Buffer,
    context?: BridgeClientRequestContext,
  ): { offset: number };

  completeSessionAttachmentUpload(
    sessionId: string,
    uploadId: string,
    context?: BridgeClientRequestContext,
    assertCanCommit?: () => void,
  ): Promise<SessionAttachmentReference>;

  cancelSessionAttachmentUpload(
    sessionId: string,
    uploadId: string,
    context?: BridgeClientRequestContext,
  ): void;

  storeSessionAttachment(
    sessionId: string,
    data: Uint8Array,
    mimeType: string,
    context?: BridgeClientRequestContext,
    name?: string,
  ): Promise<SessionAttachmentReference>;

  readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    context?: BridgeClientRequestContext,
  ): Promise<{ data: Buffer; mimeType: string } | undefined>;

  /** List every attachment currently stored for the session, upload order. （セッションに現在保存されている全添付ファイルを、アップロード順に列挙する） */
  listSessionAttachments(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): Promise<SessionAttachmentReference[]>;

  removeSessionAttachment(
    sessionId: string,
    attachmentId: string,
    context?: BridgeClientRequestContext,
  ): Promise<boolean>;

  /** Delete all persisted attachments after the session itself is deleted. （セッション自体が削除された後に、永続化済みの添付ファイルをすべて削除する） */
  deleteSessionAttachments(
    sessionId: string,
    options?: { assertCanCommit?: () => void },
  ): Promise<void>;

  /**
   * Ask the agent to deliver the session's queued mid-turn messages now: a
   * model response that a foreground turn is streaming is cut short so they
   * reach the model in this round trip. During tool calls, the agent ends the
   * foreground turn and the messages follow the prompt FIFO. When another
   * prompt is already queued, it can drain the messages at a tool boundary or
   * promote them on settlement. Channel, cron and background turns keep
   * tool-boundary delivery. `requested` is true
   * when user messages were waiting and the agent was asked, not that a
   * response was cut; it is false when none were waiting. Authorized like
   * the sibling mid-turn methods.
   *
   * 日本語
   * セッションのキューに溜まったターン途中メッセージを今すぐ届けるようエージェントに求める: フォアグラウンドの
   * ターンがストリーミング中のモデル応答は打ち切られ、メッセージはこの往復でモデルに届く。ツール呼び出し中なら、
   * エージェントはフォアグラウンドのターンを終え、メッセージはプロンプト FIFO に従う。別のプロンプトが既に
   * キューにある場合は、ツール境界でメッセージを取り出すか、決着時に昇格させる。チャネル・cron・バックグラウンドの
   * ターンではツール境界での配信を維持する。`requested` はユーザーメッセージが待っていてエージェントに要求した
   * ことを表し（応答が打ち切られたことではない）、待っているものが無ければ false。認可は他のターン途中メソッドと同じ。
   */
  sendMidTurnMessagesNow(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): { requested: boolean };

  /** Remove a queued or promoted mid-turn message. （キュー済みまたは昇格済みのターン途中メッセージを取り除く） */
  removeMidTurnMessage(
    sessionId: string,
    messageId: string,
    context?: BridgeClientRequestContext,
  ): { removed: boolean };

  /**
   * Queue a daemon-owned worker completion in its live parent session. The
   * session records the notification and runs its normal automatic follow-up
   * turn, matching the return path used by in-process background agents.
   *
   * 日本語
   * デーモン所有のワーカーの完了通知を、稼働中の親セッションのキューに積む。セッションは通知を記録し、
   * 通常の自動フォローアップターンを実行する（プロセス内のバックグラウンドエージェントが使う戻り経路と同じ）。
   */
  enqueueBackgroundNotification(
    sessionId: string,
    notification: BridgeBackgroundNotification,
  ): Promise<{ sessionId: string; accepted: boolean }>;

  /**
   * Session multi-agent: ask the session's ACP child to write an
   * `agent_mention` / `agent_message` record (durable + main-model history)
   * without starting a turn. Idempotent per `recordKey` within the child's
   * lifetime. Rejects with `SessionNotFoundError` for unknown/dying sessions,
   * and with the child's error otherwise (a Managed session refuses).
   *
   * 日本語
   * セッションのマルチエージェント機能: ターンを開始せずに、セッションの ACP 子プロセスへ
   * `agent_mention` / `agent_message` レコード（永続化 + メインモデルの履歴）の書き込みを求める。
   * 子の生存期間内では `recordKey` ごとに冪等。未知/終了中のセッションでは `SessionNotFoundError` で、
   * それ以外は子のエラーで reject する（Managed セッションは拒否する）。
   */
  appendExternalRecord(
    sessionId: string,
    request: BridgeSessionExternalRecordRequest,
  ): Promise<SessionExternalRecordResponse>;

  /**
   * Return the mid-turn reconciliation snapshot for a session: messages still
   * waiting in the queue plus bounded terminal id rings. Lets clients project
   * daemon state after a page refresh or a missed event frame.
   * `context.clientId` is authorized against the session like the sibling
   * mid-turn routes; throws `InvalidClientIdError` when the id is not bound
   * to the session, and `SessionNotFoundError` for unknown ids.
   *
   * 日本語
   * セッションのターン途中メッセージの照合用スナップショットを返す: まだキューで待っているメッセージと、
   * 上限付きの終端 ID リング。ページ再読み込みやイベントフレームの取りこぼしの後に、クライアントが
   * デーモンの状態を再構成できるようにする。`context.clientId` は他のターン途中ルートと同様にセッションに
   * 対して認可され、ID が紐付いていなければ `InvalidClientIdError`、未知の ID では `SessionNotFoundError` を投げる。
   */
  getMidTurnMessages(
    sessionId: string,
    context?: BridgeClientRequestContext,
  ): BridgeMidTurnMessagesSnapshot;

  /**
   * Execute a shell command directly on the daemon (no LLM involvement).
   * Streams output through the session's SSE bus and injects the
   * command+result into the LLM's chat history via extMethod.
   * Throws `SessionShellDisabledError` when direct shell is not enabled,
   * `SessionShellClientRequiredError` when no session-bound client id is
   * provided, `InvalidClientIdError` when the client id is not bound to the
   * session, and `SessionNotFoundError` for unknown ids.
   *
   * 日本語
   * （LLM を介さずに）デーモン上でシェルコマンドを直接実行する。出力はセッションの SSE バスで
   * ストリーミングし、コマンドと結果は extMethod 経由で LLM のチャット履歴に注入する。
   * 直接シェルが有効でなければ `SessionShellDisabledError`、セッションに紐付いたクライアント ID が
   * 無ければ `SessionShellClientRequiredError`、クライアント ID がセッションに紐付いていなければ
   * `InvalidClientIdError`、未知の ID では `SessionNotFoundError` を投げる。
   * 【補足】実際の実行は channel-harness.ts の executeShell()（core の ShellExecutionService）で行われる。
   */
  executeShellCommand(
    sessionId: string,
    command: string,
    signal?: AbortSignal,
    context?: BridgeClientRequestContext,
  ): Promise<ShellCommandResult>;

  /** List persisted message groups after previously admitted history mutations. （先に受け付けた履歴変更が反映された後で、永続化済みのメッセージグループを列挙する） */
  getMessageGroups(sessionId: string): Promise<MessageGroupsSnapshot>;
  deleteMessageGroups(
    sessionId: string,
    req: DeleteMessageGroupsRequest,
    context?: BridgeClientRequestContext,
  ): Promise<DeleteMessageGroupsResponse>;

  /**
   * List rewindable snapshots for a session with per-turn diff stats.
   * Answered after previously admitted history mutations.
   *
   * 日本語
   * セッションで巻き戻し可能なスナップショットを、ターンごとの差分統計付きで列挙する。
   * 先に受け付けた履歴変更が反映された後で応答する。
   */
  getRewindSnapshots(
    sessionId: string,
  ): Promise<{ snapshots: RewindSnapshotInfo[] }>;

  /**
   * Rewind a session to a previous turn: truncates conversation history
   * and restores files. File restore is best-effort — if the snapshot
   * is missing, conversation is still rewound and `filesChanged` is empty.
   *
   * 日本語
   * セッションを以前のターンまで巻き戻す: 会話履歴を切り詰め、ファイルを復元する。ファイルの復元は
   * ベストエフォートで、スナップショットが無くても会話は巻き戻され、`filesChanged` は空になる。
   */
  rewindSession(
    sessionId: string,
    req: RewindRequest,
    context?: BridgeClientRequestContext,
  ): Promise<RewindResponse>;

  /**
   * T2.8 (#4514): Add a runtime MCP server through the ACP child's
   * `McpClientManager.addRuntimeMcpServer`. On success, broadcasts an
   * `mcp_server_added` event to every session bus. Soft-refuse
   * (`budget_warning_only` skip) does NOT emit an event — the caller
   * receives the skip shape and decides locally.
   *
   * Throws `SessionNotFoundError` when no ACP channel is live (caller
   * should spawn or attach first). Typed ACP errors (budget-exceeded,
   * spawn-failed, invalid-config) are re-instantiated from the
   * JSON-RPC `data.errorKind` so the route's `sendBridgeError` can
   * map them to stable HTTP status codes.
   *
   * 日本語
   * T2.8（#4514）: ACP 子プロセスの `McpClientManager.addRuntimeMcpServer` を通じて、実行時の MCP サーバーを
   * 追加する。成功時は全セッションのバスに `mcp_server_added` イベントを配信する。穏やかな拒否
   * （`budget_warning_only` によるスキップ）ではイベントを出さず、呼び出し側がスキップの形を受け取って
   * 自分で判断する。
   *
   * 稼働中の ACP チャネルが無ければ `SessionNotFoundError` を投げる（呼び出し側は先に起動か attach をすべき）。
   * 型付きの ACP エラー（予算超過、起動失敗、不正な設定）は JSON-RPC の `data.errorKind` から再生成され、
   * ルートの `sendBridgeError` が安定した HTTP ステータスコードに対応付けられるようにする。
   */
  addRuntimeMcpServer(
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
  ): Promise<RuntimeMcpServerAddResult>;

  /**
   * Remove a runtime MCP server through the ACP child's
   * `McpClientManager.removeRuntimeMcpServer`. On success, broadcasts
   * an `mcp_server_removed` event. Idempotent skip (`not_present`)
   * does NOT emit — the caller receives the skip shape.
   *
   * Throws `SessionNotFoundError` when no ACP channel is live.
   *
   * 日本語
   * ACP 子プロセスの `McpClientManager.removeRuntimeMcpServer` を通じて、実行時の MCP サーバーを削除する。
   * 成功時は `mcp_server_removed` イベントを配信する。冪等なスキップ（`not_present`）ではイベントを出さず、
   * 呼び出し側がスキップの形を受け取る。
   *
   * 稼働中の ACP チャネルが無ければ `SessionNotFoundError` を投げる。
   */
  removeRuntimeMcpServer(
    name: string,
    originatorClientId?: string,
  ): Promise<RuntimeMcpServerRemoveResult>;

  /**
   * Whether this workspace runtime holds any MCP server that was added at
   * runtime and is still registered. A paired Bridge reads it while it
   * evaluates whether the Managed engine can reproduce the runtime's
   * configuration: a Managed child starts without those servers, so a session
   * must not select Managed while one is registered.
   *
   * 日本語
   * このワークスペースのランタイムが、実行時に追加されてまだ登録されている MCP サーバーを持っているか。
   * 対構成のブリッジは、Managed エンジンがランタイムの設定を再現できるかを評価する際にこれを読む:
   * Managed の子はそれらのサーバー無しで起動するので、登録がある間はセッションが Managed を選んではならない。
   */
  hasRuntimeMcpServers(): boolean;

  /**
   * Add a runtime MCP server to one live session only. This does not mutate
   * workspace bootstrap state, affect sibling sessions, or emit a workspace
   * event.
   *
   * 日本語
   * 1 つの稼働中セッションにだけ実行時の MCP サーバーを追加する。ワークスペースの起動時状態を変えたり、
   * 兄弟セッションに影響したり、ワークスペースイベントを出したりはしない。
   */
  addSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    config: Record<string, unknown>,
    originatorClientId?: string,
  ): Promise<RuntimeMcpServerAddResult>;

  /** Remove a runtime MCP server from one live session only. （1 つの稼働中セッションからだけ実行時の MCP サーバーを削除する） */
  removeSessionRuntimeMcpServer(
    sessionId: string,
    name: string,
    originatorClientId?: string,
  ): Promise<RuntimeMcpServerRemoveResult>;

  // 【補足】MCP サーバーの管理操作（承認・有効化・無効化・OAuth 認証・認証情報の消去）。
  // authenticate では authUrl（ユーザーがブラウザで開く認可 URL）と pending が返ることがある。
  manageMcpServer(
    serverName: string,
    action: 'approve' | 'enable' | 'disable' | 'authenticate' | 'clear-auth',
    originatorClientId: string | undefined,
  ): Promise<{
    serverName: string;
    action: 'approve' | 'enable' | 'disable' | 'authenticate' | 'clear-auth';
    ok: true;
    changed?: boolean;
    messages?: string[];
    authUrl?: string;
    pending?: boolean;
  }>;

  // 【補足】説明文から新しいサブエージェント定義（名前・説明・システムプロンプト）を LLM で生成する。
  generateWorkspaceAgent(
    description: string,
    originatorClientId: string | undefined,
  ): Promise<{
    name: string;
    description: string;
    systemPrompt: string;
  }>;

  /** Run stateless, tool-free generation in the resolved workspace runtime. （解決済みのワークスペースランタイムで、状態を持たずツールを使わない生成を実行する） */
  generateWorkspaceContent?(
    prompt: string,
    signal: AbortSignal,
    originatorClientId: string | undefined,
  ): AsyncIterable<BridgeWorkspaceGenerationStreamEvent>;

  /**
   * Tear down a session — kill the child, drop from maps, publish
   * `session_died`. Idempotent on already-dead sessions.
   *
   * `requireZeroAttaches: true` makes the call a no-op when at
   * least one other client has called `spawnOrAttach` for this
   * entry and got `attached: true`.
   *
   * Returns true only when this call removed the live session.
   *
   * 日本語
   * セッションを破棄する: 子を kill し、管理表から外し、`session_died` を発行する。既に死んでいる
   * セッションに対しては冪等。
   *
   * `requireZeroAttaches: true` の場合、他のクライアントが 1 つでもこのエントリに `spawnOrAttach` して
   * `attached: true` を得ていれば何もしない。
   *
   * この呼び出しが稼働中セッションを取り除いた場合にのみ true を返す。
   * 【補足】【推測】子プロセス（チャネル）は複数セッションで共有されるため、通常はセッション単位の
   * クローズを行い、チャネルごと kill するのはクローズ中のセッションを強制終了する場合などに限られる
   * （session-control-plane.ts の killSession 実装を参照）。
   */
  killSession(
    sessionId: string,
    opts?: { requireZeroAttaches?: boolean },
  ): Promise<boolean>;

  /**
   * Roll back a prior attach: decrement `attachCount` and reap if the
   * session has no other live attaches/subscribers.
   *
   * 日本語
   * 以前の attach を取り消す: `attachCount` を減らし、他に稼働中の attach や購読者が無ければセッションを回収する。
   */
  detachClient(sessionId: string, clientId?: string): Promise<void>;

  /**
   * Suspend one disconnected ACP registration for designated workflow
   * approvals while its foreground prompt finishes. Returns the release
   * callback used on stream reattach or before detaching that registration.
   *
   * 日本語
   * 切断された ACP 登録 1 件について、フォアグラウンドのプロンプトが終わるまで、指定ワークフロー承認の
   * 対象から一時停止する。ストリーム再接続時やその登録を切り離す前に使う解放用コールバックを返す。
   */
  suspendClientWorkflowApprovals(
    sessionId: string,
    clientId: string,
  ): (() => void) | undefined;

  /** Test/inspection hook: number of live sessions. （テスト/調査用: 稼働中セッション数） */
  readonly sessionCount: number;

  /**
   * Whether an ACP channel of any engine is currently live (spawned and not
   * dying). Distinct from `sessionCount > 0`: a channel can be live with zero
   * attached sessions during the cold-spawn window, and conversely a
   * killed channel may briefly retain sessions before reaping.
   *
   * 日本語
   * いずれかのエンジンの ACP チャネルが現在稼働中（起動済みで終了処理中でない）か。`sessionCount > 0` とは
   * 別物: コールド起動の間はセッション 0 でもチャネルが稼働していることがあり、逆に kill されたチャネルが
   * 回収前の短い間セッションを保持していることもある。
   */
  isChannelLive(): boolean;

  /**
   * Whether the channel that serves workspace control is live: Legacy on a
   * paired Bridge. Consumers that talk to workspace control (the workspace
   * service's `acpChannelLive` fields, preheat results) use this. Bridges that
   * omit it have one channel, so `isChannelLive()` answers the same question.
   *
   * 日本語
   * ワークスペース制御を担うチャネル（対構成のブリッジでは Legacy）が稼働中か。ワークスペース制御と
   * やり取りする利用者（ワークスペースサービスの `acpChannelLive` フィールドや preheat の結果）が使う。
   * これを省略したブリッジはチャネルが 1 つなので、`isChannelLive()` が同じ問いに答える。
   */
  isWorkspaceControlLive?(): boolean;

  /**
   * Atomic physical lifecycle snapshot. Optional only for compatibility with
   * older injected/embedded Bridge implementations; hosts must not advertise
   * workspace runtime control when it is absent.
   *
   * 日本語
   * 物理的なライフサイクルの原子的なスナップショット。任意なのは、注入・埋め込みされた古いブリッジ実装との
   * 互換性のためだけ。これが無い場合、ホストはワークスペースのランタイム制御を広告してはならない。
   */
  getWorkspaceRuntimeLifecycleSnapshot?(): BridgeWorkspaceRuntimeLifecycleSnapshot;

  // 【補足】ランタイム停止の 2 段階プロトコル（BridgeRuntimeStopSnapshot の説明を参照）と、
  // 容量回収（アイドルチャネルの候補取得 → 回収）。
  getRuntimeStopSnapshot?(): BridgeRuntimeStopSnapshot;
  /** Captured cleanup completion; may outlive a failed stop response. （取得済みの後始末完了 Promise。失敗した停止応答より長く生き残ることがある） */
  getRuntimeStopCompletion?(): Promise<BridgeRuntimeStopResult> | undefined;
  stopWorkspaceRuntime?(
    request: BridgeRuntimeStopRequest,
    timeoutMs?: number,
  ): Promise<BridgeRuntimeStopResult>;

  getIdleChannelCandidate?(): BridgeIdleChannelCandidate | undefined;
  reclaimIdleChannel?(
    candidate: BridgeIdleChannelCandidate,
    signal?: AbortSignal,
  ): Promise<boolean>;

  /** Number of sessions with an active prompt. （実行中のプロンプトを持つセッション数） */
  readonly activePromptCount: number;

  /** Whether daemon-owned or child-reported Session work is unsettled. （デーモン所有、または子が報告したセッションの作業が未決着かどうか） */
  readonly activeWork: boolean;

  /**
   * How much of `activeWork` this runtime can vouch for, as counts rather than
   * a grade.
   *
   * Counts, because the daemon-wide grade cannot be assembled from per-runtime
   * grades: a runtime with zero Sessions vouches for everything it has and is
   * therefore vacuously complete, which must not count as evidence that some
   * *other* runtime's unreported Sessions are covered. Summing counts and
   * grading once at the end is the only composition that gets that right.
   *
   * A Session counts as covered only when its owning channel negotiated
   * reporting, reports every category, and its last snapshot is still inside
   * the freshness window. Without this a controller cannot tell "nothing is
   * running" from "nobody told me what is running", and those must not lead to
   * the same decision.
   *
   * 日本語
   * `activeWork` のうち、このランタイムがどれだけを保証できるかを、等級ではなく件数で表す。
   *
   * 件数にするのは、デーモン全体の等級をランタイムごとの等級から組み立てられないから: セッションが 0 の
   * ランタイムは手持ちのすべてを保証でき、空虚に完全となるが、それを *別の* ランタイムの未報告セッションが
   * カバーされている証拠として数えてはならない。件数を合計して最後に一度だけ等級付けするのが、これを正しく
   * 扱える唯一の合成方法である。
   *
   * セッションがカバー済みと数えられるのは、所有するチャネルが報告を交渉済みで、全カテゴリを報告し、
   * 最後のスナップショットがまだ鮮度の範囲内にある場合だけ。これが無いと、制御側は「何も動いていない」と
   * 「何が動いているか誰も教えてくれない」を区別できず、両者が同じ判断につながってはならない。
   * 【補足】集計した値は gradeActiveWorkCoverage() で 'full' / 'partial' / 'none' に変換される。
   */
  readonly activeWorkCoverage: {
    /** Live Sessions in this runtime. （このランタイムの稼働中セッション数） */
    total: number;
    /** Of those, how many `activeWork` actually speaks for. （そのうち、`activeWork` が実際に保証できる数） */
    covered: number;
    /** Of those, how many sit on a channel that negotiated reporting at all.
     *  Zero is what distinguishes `none` from `partial`.
     *  （そのうち、そもそも報告を交渉したチャネル上にある数。0 かどうかで `none` と `partial` を区別する） */
    onNegotiatedChannel: number;
    /** Epoch ms of the oldest snapshot among the *covered* Sessions, or null
     *  when none are covered. Diagnostic: the freshness decision is already
     *  folded into `covered`, because only the daemon knows each channel's
     *  negotiated cadence.
     *  （*カバー済み* セッションの中で最も古いスナップショットの時刻（エポック ms）。カバー済みが無ければ null。
     *  診断用: 鮮度の判断は既に `covered` に織り込まれている。各チャネルの交渉済みの報告間隔を知っているのは
     *  デーモンだけだからである） */
    oldestCoveredReportAt: number | null;
  };

  /** Queued prompts across all sessions — accepted but not yet dispatched,
   *  excluding the one running per session — i.e. the queue-depth gauge for the
   *  Daemon Status charts (distinct from `activePromptCount`). Optional: a
   *  bridge injected via `RunQwenServeDeps.bridge` may predate these Daemon
   *  Status hooks, so the sampler treats them as absent (→ 0 / skipped).
   *  （全セッションのキュー待ちプロンプト数。受け付け済みで未送出のもので、各セッションで実行中の 1 件は除く。
   *  つまり Daemon Status のグラフ用のキュー深さの計器（`activePromptCount` とは別）。任意: `RunQwenServeDeps.bridge`
   *  で注入されたブリッジはこれらの Daemon Status 用フックより古い可能性があるので、サンプラーは無いものとして
   *  扱う（→ 0 / 省略）） */
  readonly pendingPromptTotal?: number;

  /** Number of live ACP channels (spawned and not dying): one per engine
   *  that has a child, so up to two on a paired Bridge. Optional — see
   *  {@link pendingPromptTotal}; absent means at most one.
   *  （稼働中（起動済みで終了処理中でない）の ACP チャネル数。子を持つエンジンごとに 1 つなので、対構成の
   *  ブリッジでは最大 2。任意（{@link pendingPromptTotal} を参照）。無い場合は最大 1 を意味する） */
  readonly liveChannelCount?: number;

  /** Latest self-reported ACP-child rss/cpu (Daemon Status child-resource
   *  chart), or undefined before the first successful poll / when no child is
   *  live. On a paired Bridge it combines the fresh reading of each live
   *  child: rss and cpu are summed, the age is the oldest, heap marks keep
   *  their maxima. Synchronous cache read for the metrics sampler. Optional —
   *  see {@link pendingPromptTotal}.
   *  （ACP 子プロセスが自己申告した最新の rss/cpu（Daemon Status の子リソースグラフ用）。最初のポーリング
   *  成功前や子が稼働していない時は undefined。対構成のブリッジでは各稼働中の子の新しい値を合成する:
   *  rss と cpu は合計、経過時間は最も古いもの、ヒープの水位は最大値を保つ。メトリクスのサンプラー向けの
   *  同期的なキャッシュ読み取り。任意（{@link pendingPromptTotal} を参照）） */
  getChildResourceSnapshot?():
    | {
        rssBytes: number;
        cpuPercent: number;
        /** How old this reading is, in ms. Absent on bridges predating the
         *  field — see {@link pendingPromptTotal} — so a caller aggregating
         *  several children must treat it as unknown rather than as fresh.
         *  （この値がどれだけ古いか（ms）。このフィールドより古いブリッジでは無い（{@link pendingPromptTotal} を
         *  参照）ので、複数の子を集計する呼び出し側は新鮮とみなさず不明として扱わなければならない） */
        ageMs?: number;
        /** The child's lifetime old-generation high-water marks. Absent when
         *  the child does not report them — a child predating the fields, or
         *  one spawned outside the daemon. Never substituted with zeros: a
         *  measured zero and an unmeasured child are different claims, and
         *  only the first may be read as "this child needed no heap".
         *  （子の生存期間中の旧世代ヒープの最高水位。子が報告しない場合（フィールドより古い子や、デーモン外で
         *  起動された子）は無い。0 で代用することは決してない: 測定された 0 と未測定の子は別の主張であり、
         *  前者だけが「この子はヒープを必要としなかった」と読める） */
        heap?: ChildHeapReport;
        /** How many children the reading covers. Absent on bridges predating
         *  the field, which cover exactly one.
         *  （この値がカバーする子の数。このフィールドより古いブリッジでは無く、その場合はちょうど 1） */
        children?: number;
        /** How many of those children contributed to `heap`. Absent on
         *  bridges predating the field: one when `heap` is present.
         *  （そのうち `heap` に寄与した子の数。このフィールドより古いブリッジでは無く、`heap` があれば 1） */
        heapReported?: number;
      }
    | undefined;
  /** Poll each live child's resource extMethod and refresh the cache that
   *  {@link getChildResourceSnapshot} reads. Fired fire-and-forget by the
   *  sampler each tick. Optional — see {@link pendingPromptTotal}.
   *  （各稼働中の子のリソース用 extMethod をポーリングし、{@link getChildResourceSnapshot} が読むキャッシュを
   *  更新する。サンプラーが毎回、結果を待たずに（fire-and-forget）呼ぶ。任意（{@link pendingPromptTotal} を参照）） */
  refreshChildResource?(): Promise<void>;

  /**
   * Epoch-ms timestamp of the last "activity" event (prompt start/end,
   * session spawn/restore). `null` when the daemon has never processed
   * any activity since boot.
   *
   * 日本語
   * 最後の「活動」イベント（プロンプトの開始/終了、セッションの起動/復元）の時刻（エポック ms）。
   * 起動以来デーモンが一度も活動を処理していなければ `null`。
   */
  readonly lastActivityAt: number | null;

  /**
   * Milliseconds since the last activity event (`Date.now() - lastActivityAt`).
   * `null` when no activity has occurred since boot. Computed atomically to
   * avoid race windows between reading `lastActivityAt` and `Date.now()`.
   *
   * 日本語
   * 最後の活動イベントからの経過ミリ秒（`Date.now() - lastActivityAt`）。起動以来活動が無ければ `null`。
   * `lastActivityAt` の読み取りと `Date.now()` の間の競合を避けるため、原子的に計算される。
   */
  readonly idleSinceMs: number | null;

  /** Test/inspection hook: number of permission requests awaiting a vote. （テスト/調査用: 投票待ちの権限要求の数） */
  readonly pendingPermissionCount: number;

  /**
   * Active permission mediation policy. Reflects
   * the value `runQwenServe` resolved from
   * `settings.policy.permissionStrategy` (or the
   * `'first-responder'` default). Surfaced through the
   * `/capabilities` envelope's `policy.permission` field so SDK
   * clients can feature-detect at runtime which strategy is in
   * effect, distinct from the build-supported set advertised on
   * the `permission_mediation` capability tag.
   *
   * 日本語
   * 有効な権限調停ポリシー。`runQwenServe` が `settings.policy.permissionStrategy`（または既定の
   * `'first-responder'`）から解決した値を反映する。`/capabilities` 封筒の `policy.permission` フィールドで
   * 公開され、SDK クライアントが実行時にどの戦略が有効かを機能検出できるようにする（`permission_mediation`
   * 能力タグで広告される、ビルドが対応する戦略の集合とは別物）。
   */
  readonly permissionPolicy: PermissionPolicy;

  /**
   * Synchronous force-kill of every live channel. Called by signal
   * handlers when the operator double-taps Ctrl+C.
   *
   * 日本語
   * 稼働中の全チャネルを同期的に強制終了する。操作者が Ctrl+C を 2 回押した時にシグナルハンドラから呼ばれる。
   */
  killAllSync(): void;

  /** Close all live child processes; called on daemon/workspace shutdown. （稼働中の子プロセスをすべて閉じる。デーモン/ワークスペースの停止時に呼ばれる） */
  shutdown(options?: BridgeShutdownOptions): Promise<void>;

  /**
   * Eagerly spawn the ACP child so the first session doesn't pay
   * cold-start latency. Fire-and-forget; failures are logged and the
   * first session falls back to lazy spawn.
   *
   * 日本語
   * 最初のセッションがコールドスタートの遅延を払わずに済むよう、ACP 子プロセスを先行して起動する。
   * 結果を待たずに使う前提で、失敗はログに記録され、最初のセッションは遅延起動にフォールバックする。
   * 【補足】実装は channel-harness.ts の preheat。
   */
  preheat(options?: { keepAliveMs?: number }): Promise<void>;
}

// 【補足】shutdown() の理由: デーモン停止、ワークスペース削除、信頼設定の変更。
export interface BridgeShutdownOptions {
  reason?: 'daemon_shutdown' | 'workspace_removed' | 'trust_reconfigured';
}

// 【補足】executeShellCommand() の結果。exitCode が null ならシグナル等で終了コードが得られなかった。
export interface ShellCommandResult {
  exitCode: number | null;
  output: string;
  aborted: boolean;
}

/** @deprecated Use `AcpSessionBridge` instead. （非推奨。代わりに `AcpSessionBridge` を使う） */
export type HttpAcpBridge = AcpSessionBridge;

// 【補足】MCP App（MCP サーバーが提供する UI リソース）から呼ぶツール呼び出し要求。callMcpAppTool() の引数。
export interface BridgeMcpAppToolCall {
  serverName: string;
  resourceUri: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type BridgeMcpAppToolResult = McpAppToolResult;
