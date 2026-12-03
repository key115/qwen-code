/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）が SSE（Server-Sent Events）で
// 送ってくるイベントを、SDK 利用者が型安全に扱うための定義と処理をまとめたもの。
// 1. 既知イベント種別の一覧（DAEMON_KNOWN_EVENT_TYPE_VALUES）と、種別ごとの data 型・イベント型。
// 2. 受信した生イベント（DaemonEvent）を既知の型に絞り込む検証関数
//    （isKnownDaemonEvent / asKnownDaemonEvent）。不正な形のものはここで捨てる。
// 3. イベント列からセッション画面の状態（DaemonSessionViewState）を組み立てる
//    リデューサー（reduceDaemonSessionEvent）と、認証デバイスフロー用のリデューサー。
// 主な利用者: ui/normalizer.ts（asKnownDaemonEvent で検証）、packages/web-shell のクライアント、
// SDK を使う外部アダプター（リデューサーは公開 API として提供）。
// イベント送信側はデーモン（packages/cli/src/serve/** と packages/acp-bridge）。
// 【補足】リデューサーは Redux 風の「(古い状態, イベント) → 新しい状態」の純粋関数で、
// 状態オブジェクトを直接書き換えず新しいオブジェクトを返す（イミュータブル更新）。

import type {
  DaemonBranchPoint,
  DaemonEvent,
  DaemonErrorKind,
  DaemonMcpTransport,
  DaemonSessionArtifactChange,
  DaemonSessionPrInfo,
  DaemonSkillToggleMutation,
  PermissionOutcome,
  PromptContentBlock,
} from './types.js';
import { isDaemonSessionPrInfo } from './session-pr.js';
// Single source of truth: the daemon publisher owns the wire literal in
// acp-bridge's dependency-free `daemonEventTypes` module. We re-export it so the
// validator/reducer below, and the browser consumer via `@qwen-code/sdk/daemon`,
// share the exact same value — a rename can't silently break browser-side dedup.
// The build-time devDep on acp-bridge inlines the value into the published bundle
// (same lightweight mechanism as `@qwen-code/acp-bridge/mcpTimeouts`). A `const`
// keeps its literal type, so it still narrows in `switch (event.type)` and works
// as a `typeof`-d type argument.
//
// 日本語
// 唯一の正（single source of truth）: イベント種別の文字列（ワイヤ上のリテラル）は、
// 送信側であるデーモンが acp-bridge の依存ゼロの `daemonEventTypes` モジュールで所有している。
// それをここで再エクスポートすることで、下の検証関数/リデューサーと、
// `@qwen-code/sdk/daemon` 経由で使うブラウザ側が完全に同じ値を共有し、名前変更で
// ブラウザ側の重複排除（dedup）が黙って壊れることを防ぐ。acp-bridge はビルド時の
// devDependency なので、値は公開バンドルにインライン展開される
// （`@qwen-code/acp-bridge/mcpTimeouts` と同じ軽量な仕組み）。`const` なのでリテラル型が
// 保たれ、`switch (event.type)` での型の絞り込みや `typeof` を使った型引数にも使える。
import {
  MID_TURN_MESSAGE_INJECTED_EVENT,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
} from '@qwen-code/acp-bridge/daemonEventTypes';
export {
  MID_TURN_MESSAGE_INJECTED_EVENT,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
};

// 【補足】SDK が「知っている」イベント種別の一覧。ここに無い type のイベントは
// asKnownDaemonEvent() で undefined になり無視される（新しいデーモンが新種別を送っても
// 古い SDK が壊れないための前方互換の仕組み）。末尾の `as const` により、
// 配列要素がリテラル型の readonly タプルとして推論され、下の DaemonKnownEventType を導出できる。
export const DAEMON_KNOWN_EVENT_TYPE_VALUES = [
  'session_update',
  'permission_request',
  'permission_resolved',
  'permission_already_resolved',
  'model_switched',
  'model_switch_failed',
  'session_died',
  'session_closed',
  'session_metadata_updated',
  'session_recording_degraded',
  'artifact_changed',
  'source_changed',
  'sub_session_task_changed',
  MID_TURN_MESSAGE_INJECTED_EVENT,
  PENDING_PROMPT_ADDED_EVENT,
  PENDING_PROMPT_STARTED_EVENT,
  PENDING_PROMPT_COMPLETED_EVENT,
  'client_evicted',
  'slow_client_warning',
  'stream_error',
  // Emitted when an SSE consumer reconnects with a `Last-Event-ID`
  // past the ring's earliest available id (events were evicted
  // before reconnect). The reducer treats this as "your accumulated
  // state is stale; call `loadSession` and reseed view state before
  // applying any further deltas". Does NOT close the stream — the
  // daemon continues replaying surviving ring frames and live
  // frames, but the reducer auto-skips them until the consumer
  // reseeds state. Synthetic (no `id`) so it doesn't burn a slot
  // in the per-session monotonic sequence.
  // SSE の利用者が `Last-Event-ID` を付けて再接続した際、その id がリングバッファに残る
  // 最古の id より前だった（再接続前にイベントが追い出されていた）ときに送られる。
  // リデューサーは「蓄積した状態はもう古い。`loadSession` を呼んで表示状態を作り直してから
  // 以降の差分を適用せよ」という意味に扱う。ストリームは閉じない — デーモンはリングに
  // 残るフレームとライブのフレームを送り続けるが、利用者が状態を作り直すまで
  // リデューサーがそれらを自動的に読み飛ばす。合成イベント（`id` なし）なので、
  // セッションごとの単調増加の連番を消費しない。
  'state_resync_required',
  // Synthetic marker prepended to a bounded `/session/:id/load` replay
  // snapshot when older replay history was dropped from the daemon's
  // in-memory window. This is NOT a resync request: consumers should render
  // it as transcript status and continue applying the retained snapshot.
  // 上限付きの `/session/:id/load` 再生スナップショットの先頭に付けられる合成マーカー。
  // デーモンのメモリ内の保持範囲から古い履歴が捨てられたときに付く。これは再同期要求では
  // ない: 利用者はトランスクリプト上の状態表示として描画し、残っているスナップショットの
  // 適用をそのまま続ければよい。
  'history_truncated',
  // MCP guardrail push events. See `mcp_guardrail_events` capability
  // tag. Both fire on the per-session SSE bus; consumers should
  // pre-flight `caps.features.includes('mcp_guardrail_events')`
  // before relying on these for non-snapshot UX (the
  // `GET /workspace/mcp` snapshot still encodes the same state).
  // MCP ガードレールのプッシュイベント。`mcp_guardrail_events` capability タグを参照。
  // どちらもセッションごとの SSE バスで発火する。スナップショット以外の UX でこれらに頼る前に
  // `caps.features.includes('mcp_guardrail_events')` を事前確認すること
  // （`GET /workspace/mcp` のスナップショットにも同じ状態が入っている）。
  'mcp_budget_warning',
  'mcp_child_refused_batch',
  // Workspace-level mutation signals fanned out through every active
  // session's bus. Non-terminal — informational for adapters that want
  // to render "memory just changed" / "agent X updated" toasts.
  // Read-after-write remains the correctness contract.
  // ワークスペース単位の変更通知で、稼働中の全セッションのバスに配信される。
  // 終端的なものではなく、「メモリが変わった」「エージェント X が更新された」といった
  // トーストを出したいアダプター向けの情報提供。正しさの保証は引き続き
  // 「書き込み後に読み直す（read-after-write）」で担保する。
  'memory_changed',
  'agent_changed',
  // Workspace-scoped auth device-flow events. These are NOT
  // session-keyed; the session reducer no-ops on them and
  // `reduceDaemonAuthEvent` projects them into a workspace-level
  // state shape (one entry per provider).
  // ワークスペース単位の認証デバイスフロー（device flow）イベント。セッションに紐づかない
  // ので、セッション用リデューサーは何もせず、`reduceDaemonAuthEvent` がワークスペース単位の
  // 状態（プロバイダーごとに 1 エントリ）に反映する。
  'auth_device_flow_started',
  'auth_device_flow_throttled',
  'auth_device_flow_authorized',
  'auth_device_flow_failed',
  'auth_device_flow_cancelled',
  // Mutation control events.
  // 設定変更などの操作（mutation）に伴う制御イベント。
  'approval_mode_changed',
  'tool_toggled',
  'settings_changed',
  'trust_change_requested',
  'workspace_initialized',
  'github_setup_completed',
  'mcp_server_restarted',
  'mcp_server_restart_refused',
  'mcp_server_changed',
  'settings_reloaded',
  // Runtime MCP server add/remove events. Fired by
  // `POST /workspace/mcp/servers` on success (including replace and
  // same-fingerprint no-op).
  // 実行時の MCP サーバー追加/削除イベント。`POST /workspace/mcp/servers` の成功時に発火する
  // （置き換えや、同じフィンガープリントで何も変わらない場合も含む）。
  'mcp_server_added',
  // Counterpart of `mcp_server_added`. Fired by
  // `DELETE /workspace/mcp/servers/:name` when an entry was actually
  // removed. Idempotent skip ('not_present') does NOT emit.
  // `mcp_server_added` の対になるイベント。`DELETE /workspace/mcp/servers/:name` で
  // 実際にエントリが削除されたときに発火する。存在しなかったための冪等なスキップ
  // （'not_present'）では発火しない。
  'mcp_server_removed',
  // Extensions lifecycle events. Fired by background extension install/refresh
  // work. Carries refreshed/failed session counts, and may include install
  // success/failure details.
  // 拡張機能（extensions）のライフサイクルイベント。バックグラウンドでの拡張インストール/
  // 更新処理から発火する。更新/失敗したセッション数を持ち、インストールの成否の詳細を含むこともある。
  'extensions_changed',
  // Multi-client permission coordination events.
  // `permission_partial_vote` only fires under `consensus` policy;
  // `permission_forbidden` fires under `designated` (originator
  // mismatch), `consensus` (anonymous voter or not-in-snapshot), and
  // `local-only` (remote voter). Pre-flight on the
  // `permission_mediation` capability tag before relying on either —
  // older daemons omit both event types.
  // 複数クライアント間の権限承認調整イベント。`permission_partial_vote` は `consensus`
  // （合議）ポリシーでのみ発火する。`permission_forbidden` は `designated`（発信者不一致）、
  // `consensus`（匿名投票者、またはスナップショットに居ない投票者）、`local-only`
  // （リモートからの投票）で発火する。どちらに頼る場合も先に `permission_mediation`
  // capability タグを確認すること — 古いデーモンは両方とも送らない。
  'permission_partial_vote',
  'permission_forbidden',
  // Cross-client real-time sync (acp-bridge audit, 2026-05-24).
  // `prompt_cancelled`: broadcast when a prompt is cancelled (explicit
  //   `cancelSession` route OR originator SSE disconnect) so peer
  //   subscribers observe the cancel as a first-class event instead of
  //   inferring it from the absence of further `agent_message_chunk`
  //   frames. Carries envelope-level `originatorClientId` (cancelling
  //   client). Semantic is "cancel requested", not "confirmed".
  // `replay_complete`: id-less sentinel emitted at the end of the
  //   `Last-Event-ID` replay loop so consumers can deterministically
  //   drop a catch-up indicator. Fires on both the clean-replay and the
  //   ring-evicted (`state_resync_required`) paths, and even when there
  //   was nothing to replay (`data.replayedCount === 0`).
  // クライアント間のリアルタイム同期（acp-bridge 監査, 2026-05-24）。
  // `prompt_cancelled`: プロンプトがキャンセルされたとき（明示的な `cancelSession` ルート、
  //   または発信元クライアントの SSE 切断）にブロードキャストされる。他の購読者は
  //   `agent_message_chunk` が来なくなったことから推測するのではなく、正式なイベントとして
  //   キャンセルを知ることができる。エンベロープの `originatorClientId`（キャンセルした
  //   クライアント）を持つ。意味は「キャンセルが要求された」であり「確定した」ではない。
  // `replay_complete`: `Last-Event-ID` による再生ループの終わりに送られる id なしの番兵
  //   （sentinel）。利用者が「追いつき中」の表示を確実に消せるようにする。正常な再生、
  //   リング追い出し（`state_resync_required`）の両方の経路で発火し、再生対象が
  //   無かった場合（`data.replayedCount === 0`）でも発火する。
  'prompt_cancelled',
  'replay_complete',
  // Daemon assist push events. `followup_suggestion`: server-side
  // ghost-text "what you might want to ask next" suggestion, generated
  // after each end_turn by the ACP child and forwarded through the per-
  // session SSE bus so Web Shell (and other future daemon adapters)
  // can render the suggestion in their input placeholder. The wire
  // carries only post-filter suggestions (`getFilterReason()===null`);
  // generator-side suppression telemetry stays on the daemon. Old SDK
  // consumers silently drop this event via `asKnownDaemonEvent`
  // returning undefined (no protocol bump required).
  // デーモンからのアシスト通知。`followup_suggestion`: サーバー側で生成する
  // 「次に聞きたそうな質問」のゴーストテキスト候補。各 end_turn の後に ACP 子プロセスが
  // 生成し、セッションごとの SSE バス経由で転送されるので、Web Shell（や将来の他の
  // デーモンアダプター）が入力欄のプレースホルダーに表示できる。ワイヤに載るのは
  // フィルター通過後の候補のみ（`getFilterReason()===null`）で、生成側の抑制テレメトリは
  // デーモン内に留まる。古い SDK は `asKnownDaemonEvent` が undefined を返すことで
  // このイベントを黙って捨てる（プロトコルのバージョン更新は不要）。
  'followup_suggestion',
  'channel_delivery_result',
  'user_shell_command',
  'user_shell_result',
  'turn_complete',
  'turn_error',
  'session_messages_deleted',
  'session_rewound',
  'session_branched',
  // A5 (#4511): synthetic side-channel snapshot yielded after
  // `replay_complete` when `?snapshot=1` is set on the SSE endpoint.
  // Carries `currentModelId` and `currentApprovalMode` so reconnecting
  // clients can seed their reducer without an extra round-trip.
  // A5 (#4511): SSE エンドポイントに `?snapshot=1` が付いているとき、`replay_complete` の
  // 後に送られる合成のサイドチャネル・スナップショット。`currentModelId` と
  // `currentApprovalMode` を持つので、再接続したクライアントは追加の往復通信なしで
  // リデューサーの初期状態を設定できる。
  'session_snapshot',
  'git_branch_changed',
  // Enriched working-tree summary push: the daemon recomputes `git status`
  // in the background (stale-while-revalidate on `GET …/git`) and publishes
  // this only when the summary changed. `data` is a DaemonWorkspaceGitStatus.
  // Old SDK consumers silently drop it via `asKnownDaemonEvent`.
  // 詳細付きの作業ツリー要約のプッシュ: デーモンはバックグラウンドで `git status` を
  // 再計算し（`GET …/git` の stale-while-revalidate）、要約が変化したときだけこれを送る。
  // `data` は DaemonWorkspaceGitStatus。古い SDK は `asKnownDaemonEvent` で黙って捨てる。
  'git_status_changed',
  // A line a session's Mod wrote with `$.ui.log`, a turn's note, or the
  // host's word about a Mod. `data` is a DaemonModLogData.
  // セッションの Mod が `$.ui.log` で書いた行、ターンの注記、またはホストからの Mod に
  // 関する通知。`data` は DaemonModLogData。
  'mod_log',
] as const;

const DAEMON_KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set<string>(
  DAEMON_KNOWN_EVENT_TYPE_VALUES,
);

// 【補足】1 セッションあたりに保持する未解決の権限要求（pendingPermissions）の上限。
// 解決通知を取りこぼした要求が無限に溜まってメモリを圧迫するのを防ぐ。
const MAX_PENDING_PER_SESSION = 64;

// 【補足】`(typeof 配列)[number]` で配列要素の型のユニオン
// （'session_update' | 'permission_request' | ...）を取り出すイディオム。
export type DaemonKnownEventType =
  (typeof DAEMON_KNOWN_EVENT_TYPE_VALUES)[number];

// 【補足】イベントの共通エンベロープ（封筒）型。DaemonEvent から type と data を除いた
// 共通項目（id, originatorClientId など）を引き継ぎ、type と data だけを具体的な型に
// 差し替える。`Omit<T, K>` は T から K のプロパティを取り除いた型を作るユーティリティ型。
export interface DaemonEventEnvelope<TType extends string, TData>
  extends Omit<DaemonEvent, 'type' | 'data'> {
  type: TType;
  data: TData;
}

export type DaemonSessionUpdateData = Record<string, unknown>;

// 【補足】`[key: string]: unknown` はインデックスシグネチャで、宣言外の任意のプロパティも
// 許す（デーモンが新しい項目を足しても型エラーにならない）。以降の data 型で多用される。
export interface DaemonPermissionOption {
  optionId: string;
  [key: string]: unknown;
}

// 【補足】ツール実行の許可を利用者に求める permission_request の中身。
// requestId で後続の permission_resolved と対応付ける。
export interface DaemonPermissionRequestData {
  requestId: string;
  sessionId: string;
  toolCall: unknown;
  options: DaemonPermissionOption[];
  [key: string]: unknown;
}

export interface DaemonPermissionResolvedData {
  requestId: string;
  outcome: PermissionOutcome;
  [key: string]: unknown;
}

export interface DaemonPermissionAlreadyResolvedData {
  requestId: string;
  sessionId: string;
  outcome: PermissionOutcome;
  [key: string]: unknown;
}

/**
 * `permission_partial_vote` SSE frame fired by the `consensus` policy
 * on every recorded non-resolving vote. The snapshot at
 * `GET /workspace/mcp` (etc.) does NOT carry vote-progress state; SDK
 * consumers reconstruct it from this stream.
 *
 * `votesNeeded` = `quorum - max(tally per option)`, clamped to >=1.
 * `optionTallies` is a per-option count; the leading option is the
 * one with the highest tally (ties broken by first-cast order at the
 * mediator level -- not directly reflected here).
 *
 * 日本語
 * `consensus` ポリシーで、決着に至らない投票が記録されるたびに送られる
 * `permission_partial_vote` SSE フレーム。`GET /workspace/mcp` などのスナップショットは
 * 投票の進捗を持たないので、SDK 利用者はこのストリームから再構築する。
 *
 * `votesNeeded` = `quorum - max(選択肢ごとの票数)` で、1 未満にはならないよう丸める。
 * `optionTallies` は選択肢ごとの票数。先頭の選択肢は票数が最多のもの（同数の場合は
 * 調停者側で先に投じられた順に決まるが、ここには直接表れない）。
 */
export interface DaemonPermissionPartialVoteData {
  requestId: string;
  sessionId: string;
  votesReceived: number;
  votesNeeded: number;
  quorum: number;
  optionTallies: Record<string, number>;
  /**
   * Stamped from the SSE envelope's `originatorClientId` (= prompt
   * originator) by the session reducer's `mergeOriginator` step so
   * view-state consumers can attribute the partial vote to the
   * prompting client without retaining the original event.
   *
   * 日本語
   * セッション用リデューサーの `mergeOriginator` 段階で、SSE エンベロープの
   * `originatorClientId`（= プロンプトの発信者）から書き込まれる。表示状態の利用者が
   * 元のイベントを保持しなくても、途中投票をプロンプト発信クライアントに結び付けられる。
   */
  originatorClientId?: string;
  [key: string]: unknown;
}

/**
 * `permission_forbidden` SSE frame fired when a vote is rejected by
 * the active policy. `clientId` is the rejected voter (omitted when
 * anonymous); `reason` is the closed contract enum.
 *
 * The frame's top-level `originatorClientId` (on the wrapping
 * `DaemonEvent`, not in `data`) stamps the prompt originator -- NOT
 * the rejected voter. Cross-reference `data.clientId` for voter
 * attribution.
 *
 * 日本語
 * 有効なポリシーによって投票が拒否されたときに送られる `permission_forbidden` SSE
 * フレーム。`clientId` は拒否された投票者（匿名なら省略）、`reason` は閉じた（固定の）列挙値。
 *
 * フレーム最上位の `originatorClientId`（`data` ではなく包んでいる `DaemonEvent` 側）は
 * プロンプト発信者を示し、拒否された投票者では *ない*。投票者は `data.clientId` で確認する。
 */
export interface DaemonPermissionForbiddenData {
  requestId: string;
  sessionId: string;
  clientId?: string;
  reason: 'designated_mismatch' | 'remote_not_allowed';
  /**
   * Stamped from the SSE envelope's `originatorClientId` (= prompt
   * originator) by the session reducer's `mergeOriginator` step.
   * Distinct from `clientId` (the rejected voter's id) -- both are
   * useful and neither subsumes the other.
   *
   * 日本語
   * セッション用リデューサーの `mergeOriginator` 段階で、SSE エンベロープの
   * `originatorClientId`（= プロンプト発信者）から書き込まれる。`clientId`（拒否された
   * 投票者の id）とは別物で、両方とも有用でありどちらも他方を兼ねない。
   */
  originatorClientId?: string;
  [key: string]: unknown;
}

export interface DaemonModelSwitchedData {
  sessionId: string;
  modelId: string;
  subscriptionSignedOut?: boolean;
  [key: string]: unknown;
}

export interface DaemonModelSwitchFailedData {
  sessionId: string;
  requestedModelId: string;
  error: string;
  [key: string]: unknown;
}

export interface DaemonSessionDiedData {
  sessionId: string;
  reason: string;
  exitCode?: number | null;
  signalCode?: string | null;
  [key: string]: unknown;
}

// 【補足】`'client_close' | (string & {})` は「既知の値を IDE の補完に出しつつ、任意の文字列も
// 受け付ける」ための TypeScript のイディオム。単に `| string` と書くとリテラルが吸収されて
// 補完が出なくなるため、`string & {}` で別の型に見せかけている。
export type DaemonSessionClosedReason = 'client_close' | (string & {});

export interface DaemonSessionClosedData {
  cause?: 'workspace_runtime_stop' | (string & {});
  persistenceUnconfirmed?: boolean;
  sessionId: string;
  reason: DaemonSessionClosedReason;
  exitCode?: number | null;
  signalCode?: string | null;
  closedBy?: string;
  [key: string]: unknown;
}

export interface DaemonSessionMetadataUpdatedData {
  sessionId: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  prs?: DaemonSessionPrInfo[];
  [key: string]: unknown;
}

export interface DaemonSourceChangedData {
  sessionId: string;
  revision: number;
  [key: string]: unknown;
}

export type DaemonSourceChangedEvent = DaemonEventEnvelope<
  'source_changed',
  DaemonSourceChangedData
>;

export interface DaemonArtifactChangedData {
  sessionId: string;
  change: DaemonSessionArtifactChange;
  [key: string]: unknown;
}

/**
 * A `sent` launch the daemon reports back to `sessionId` started or settled.
 * A hint: re-read `GET /session/:id/tasks?includeSubSessions=true`. Fanned
 * out to every session in the caller's workspace, so filter by `sessionId`.
 *
 * 日本語
 * デーモンが `sessionId` に結果を報告する `sent`（送り出し型）の起動が開始または決着した。
 * ヒントにすぎないので `GET /session/:id/tasks?includeSubSessions=true` を読み直すこと。
 * 呼び出し元のワークスペース内の全セッションに配信されるため、`sessionId` で絞り込むこと。
 */
export interface DaemonSubSessionTaskChangedData {
  sessionId: string;
  [key: string]: unknown;
}

/**
 * `mid_turn_message_injected` payload. Emitted when the daemon drains
 * browser-queued mid-turn messages into the running turn (web-shell mid-turn
 * drain). Consumers move these messages out of their pending queue so they
 * aren't resent as the next turn; UI adapters may also render the attached
 * text/media as the immediate mid-turn echo.
 *
 * 日本語
 * `mid_turn_message_injected` の中身。ブラウザがキューに入れたターン途中のメッセージを、
 * デーモンが実行中のターンに流し込んだ（web-shell のターン途中ドレイン）ときに送られる。
 * 利用者はこれらのメッセージを保留キューから外し、次のターンとして再送しないようにする。
 * UI アダプターは添付のテキスト/メディアをターン途中の即時エコーとして描画してもよい。
 */
export interface DaemonMidTurnMessageInjectedData {
  sessionId: string;
  messages: string[];
  messageIds?: string[];
  /**
   * Parallel array to `messages` — one entry per drained message. Each entry
   * may carry image content blocks the daemon attached to the
   * original queued payload, so the browser echo renderer can show them
   * alongside the message text. Older daemons omit this field.
   *
   * 日本語
   * `messages` と並行する配列で、流し込まれたメッセージ 1 件につき 1 要素。各要素は、
   * デーモンが元のキュー済みペイロードに付けた画像コンテンツブロックを持つことがあり、
   * ブラウザのエコー描画でメッセージ本文と並べて表示できる。古いデーモンはこの項目を省略する。
   */
  items?: Array<{ content?: PromptContentBlock[] }>;
  /**
   * Present only on events from older daemons. New daemons publish one
   * session-wide batch and clients reconcile it by message id.
   *
   * 日本語
   * 古いデーモンからのイベントにのみ存在する。新しいデーモンはセッション全体で 1 つの
   * バッチを送り、クライアントはメッセージ id で突き合わせる。
   */
  originatorClientId?: string;
  [key: string]: unknown;
}

// 【補足】client_evicted: 購読者（クライアント）の受信が遅く、送信待ちキューが上限
// （件数 maxQueued / バイト数 maxQueuedBytes）を超えたため、デーモンがその購読を切断した通知。
export interface DaemonClientEvictedData {
  reason: string;
  droppedAfter?: number;
  queueSize?: number;
  maxQueued?: number;
  queuedBytes?: number;
  maxQueuedBytes?: number;
  eventBytes?: number;
  [key: string]: unknown;
}

export interface DaemonSlowClientWarningData {
  /** Live (non-replay) items currently queued for this subscriber. （この購読者向けに現在キューに溜まっているライブ（再生でない）項目数） */
  queueSize: number;
  /** Per-subscriber backlog cap that triggered the warning. （警告の引き金になった購読者ごとの滞留上限） */
  maxQueued: number;
  /**
   * Most recent monotonic event id observed by the bus at warning
   * time. Lets the client decide whether to reconnect with a
   * `Last-Event-ID` or detach + drain.
   *
   * 日本語
   * 警告時点でバスが観測した最新の単調増加イベント id。クライアントはこれを見て、
   * `Last-Event-ID` 付きで再接続するか、切り離して溜まった分を処理するかを判断できる。
   */
  lastEventId: number;
  /** Approximate serialized bytes queued for this subscriber's live backlog. （この購読者のライブ滞留分のシリアライズ後の概算バイト数） */
  queuedBytes?: number;
  /** Per-subscriber serialized-byte backlog cap. （購読者ごとのシリアライズ後バイト数の滞留上限） */
  maxQueuedBytes?: number;
  /** Which backlog threshold caused the warning. （どの滞留しきい値で警告が出たか） */
  threshold?: 'frames' | 'bytes' | 'frames_and_bytes';
  [key: string]: unknown;
}

export interface DaemonStreamErrorData {
  error: string;
  /**
   * Classified error kind from the daemon's `mapDomainErrorToErrorKind`.
   * Typed as the closed `DaemonErrorKind` enum with a `(string & {})`
   * widening for forward-compat. Absent for unclassified errors -- the
   * daemon omits the field rather than stamping a meaningless value.
   * UI consumers key on this for typed retry / remediation rendering
   * (retry on init_timeout vs install on missing_binary, etc.) instead
   * of regex-matching the `error` string.
   *
   * 日本語
   * デーモンの `mapDomainErrorToErrorKind` で分類されたエラー種別。閉じた列挙型
   * `DaemonErrorKind` に、前方互換のため `(string & {})` で任意文字列も許すよう広げてある。
   * 分類できなかったエラーでは省略される — 意味のない値を入れるより項目自体を省く。
   * UI 側は `error` 文字列を正規表現で判定する代わりにこの値で分岐し、型に応じた
   * 再試行/対処を表示する（init_timeout なら再試行、missing_binary ならインストール等）。
   */
  errorKind?: DaemonErrorKind | (string & {});
  [key: string]: unknown;
}

/**
 * Payload for the `state_resync_required` synthetic frame the daemon
 * emits when an SSE consumer reconnects with a `Last-Event-ID` past
 * the ring's earliest available id. The reducer auto-skips subsequent
 * delta frames until consumer code calls `loadSession` and reseeds
 * view state -- see `DaemonSessionViewState.awaitingResync`.
 *
 * 日本語
 * SSE の利用者が、リングに残る最古の id より前の `Last-Event-ID` で再接続したときに
 * デーモンが送る合成フレーム `state_resync_required` の中身。利用者のコードが
 * `loadSession` を呼んで表示状態を作り直すまで、リデューサーは後続の差分フレームを
 * 自動的に読み飛ばす — `DaemonSessionViewState.awaitingResync` を参照。
 */
export interface DaemonStateResyncRequiredData {
  /**
   * Machine-readable resync reason. One of:
   * - `'ring_evicted'`: consumer's `Last-Event-ID` fell behind the ring's
   *   earliest surviving id (same-epoch gap).
   * - `'epoch_reset'`: consumer's cursor is from a previous bus epoch
   *   (daemon restart rebuilt the EventBus). Triggered either by the
   *   numeric heuristic (`Last-Event-ID` past the bus high-water) or by
   *   an epoch token comparison (`X-Qwen-Event-Epoch` header does not
   *   match the bus's current epoch — see `detail`). The whole fresh
   *   ring is replayed.
   * Reserved for future causes (e.g. `'schema_version_bump'`).
   *
   * 日本語
   * 機械可読な再同期の理由。次のいずれか:
   * - `'ring_evicted'`: 利用者の `Last-Event-ID` が、リングに残る最古の id より遅れた
   *   （同じエポック内での欠落）。
   * - `'epoch_reset'`: 利用者のカーソルが以前のバスのエポックのもの（デーモン再起動で
   *   EventBus が作り直された）。数値ヒューリスティック（`Last-Event-ID` がバスの最大値を
   *   超えている）か、エポックトークンの比較（`X-Qwen-Event-Epoch` ヘッダーがバスの現在の
   *   エポックと一致しない — `detail` 参照）のどちらかで判定される。新しいリング全体が再生される。
   * 将来の理由のために拡張の余地を残している（例: `'schema_version_bump'`）。
   */
  reason: string;
  /**
   * Optional trigger discriminator on the wire. `'epoch_mismatch'` marks an
   * `'epoch_reset'` produced by the epoch token comparison rather than the
   * numeric heuristic. Operational/wire-level field — UI consumers key on
   * `reason` alone.
   *
   * 日本語
   * ワイヤ上の任意の判定要因の区別。`'epoch_mismatch'` は、その `'epoch_reset'` が数値
   * ヒューリスティックではなくエポックトークン比較で生じたことを示す。運用/ワイヤレベルの
   * 項目であり、UI 側は `reason` だけを見ればよい。
   */
  detail?: string;
  /** Consumer's `Last-Event-ID` at reconnect time. （再接続時点での利用者の `Last-Event-ID`） */
  lastDeliveredId: number;
  /**
   * The earliest event id still in the daemon's per-session ring at
   * reconnect time. The gap is `[lastDeliveredId + 1,
   * earliestAvailableId - 1]` inclusive.
   *
   * 日本語
   * 再接続時点でデーモンのセッションごとのリングに残っている最古のイベント id。
   * 欠落区間は `[lastDeliveredId + 1, earliestAvailableId - 1]`（両端を含む）。
   */
  earliestAvailableId: number;
  [key: string]: unknown;
}

// 【補足】history_truncated の中身。再生用の保持枠（バイト数/イベント数の上限）を超えて
// 古い履歴を何件捨てたか（truncatedEvents）、何件残したか（retainedEvents）を伝える。
// fullTranscriptAvailable が true なら、GET /session/:id/transcript で全履歴を別途取得できる。
export interface DaemonHistoryTruncatedData {
  reason: 'replay_window_exceeded';
  scope?: 'live_journal' | (string & {});
  truncatedEvents: number;
  retainedEvents: number;
  maxBytes: number;
  maxEvents?: number;
  truncatedTurns?: number;
  /**
   * Pagination anchor: the last `qwen.session.recordId` observed by the
   * daemon's compaction engine before the truncation point. Present when
   * at least one recordId-bearing `session_update` was ingested or seeded
   * during the engine's lifetime; omitted otherwise. Clients use this as
   * the `beforeRecordId` for `GET /session/:id/transcript` pagination
   * when the retained replay window lost every turn-boundary event
   * (e.g. live-journal truncation during one long in-flight turn).
   *
   * 日本語
   * ページングの基準点: 切り詰め位置より前にデーモンの圧縮（compaction）エンジンが観測した
   * 最後の `qwen.session.recordId`。エンジンの存続中に recordId を持つ `session_update` を
   * 1 件以上取り込んだ（または初期投入された）場合に存在し、そうでなければ省略される。
   * 保持された再生枠からターン境界のイベントがすべて失われた場合（例: 1 つの長い実行中
   * ターンの間にライブジャーナルが切り詰められた）に、クライアントはこれを
   * `GET /session/:id/transcript` のページング用 `beforeRecordId` として使う。
   */
  recordId?: string;
  fullTranscriptAvailable: boolean;
  [key: string]: unknown;
}

/**
 * Payload for the `mcp_budget_warning` SSE frame. Fired on the upward
 * 75% crossing of `reservedSlots.size / clientBudget`. Re-arms only
 * after the ratio drops below 37.5% -- so a budget that flaps just
 * above the threshold doesn't produce a flood of identical warnings.
 *
 * `liveCount` (CONNECTED clients) and `reservedCount` (configured set,
 * including in-flight reservations) are exposed separately so SDK
 * consumers can render either lens. The snapshot (`GET /workspace/mcp`)
 * is the source of truth for state-after-reconnect; this event is the
 * change-edge.
 *
 * `mode` is `'warn' | 'enforce'` because the warning fires in either
 * mode (only `'off'` skips the state machine entirely).
 *
 * 日本語
 * `mcp_budget_warning` SSE フレームの中身。`reservedSlots.size / clientBudget` が 75% を
 * 上向きに超えたときに発火する。比率が 37.5% を下回るまで再発火しない — しきい値の
 * すぐ上で値が揺れても、同じ警告が大量に出ないようにするため（ヒステリシス）。
 *
 * `liveCount`（接続中のクライアント数）と `reservedCount`（設定済みの集合。予約処理中の
 * ものを含む）を別々に公開しているので、SDK 利用者はどちらの観点でも表示できる。
 * 再接続後の状態の正はスナップショット（`GET /workspace/mcp`）であり、このイベントは
 * 変化の瞬間（エッジ）を知らせるもの。
 *
 * 警告はどちらのモードでも発火するので `mode` は `'warn' | 'enforce'`
 * （`'off'` だけが状態遷移機械を完全にスキップする）。
 *
 * 【補足】「予算（budget）」とは、同時に起動してよい MCP サーバー子プロセス数の上限のこと。
 */
export interface DaemonMcpBudgetWarningData {
  liveCount: number;
  reservedCount: number;
  budget: number;
  thresholdRatio: 0.75;
  mode: 'warn' | 'enforce';
  /**
   * Scope of the budget event. Absent on older daemons (means
   * `'session'`) and on daemons running with `--no-mcp-pool` or
   * without a configured budget. `'workspace'` indicates the event
   * was fired by the pool's `WorkspaceMcpBudget` and fanned out
   * simultaneously to every attached session -- so the SDK reducer's
   * `mcpBudgetWarningCount` will increment in lockstep across all
   * sessions on this connection. Use `isWorkspaceScopedBudgetEvent`
   * to branch.
   *
   * 日本語
   * 予算イベントのスコープ。古いデーモン（`'session'` の意味）や、`--no-mcp-pool` で
   * 動いている/予算が未設定のデーモンでは省略される。`'workspace'` は、プールの
   * `WorkspaceMcpBudget` が発火し、接続中の全セッションへ同時に配信されたことを示す —
   * そのため SDK リデューサーの `mcpBudgetWarningCount` はこの接続上の全セッションで
   * 一斉に増える。分岐には `isWorkspaceScopedBudgetEvent` を使うこと。
   */
  scope?: 'workspace' | 'session';
  [key: string]: unknown;
}

/**
 * Per-server entry inside a `mcp_child_refused_batch` payload.
 * `transport` is the family resolved at refusal time via the daemon's
 * `mcpTransportOf` helper; future refusal causes would extend `reason`
 * beyond `'budget_exhausted'`.
 *
 * 日本語
 * `mcp_child_refused_batch` ペイロード内の、サーバーごとのエントリ。`transport` は
 * 拒否時点でデーモンの `mcpTransportOf` ヘルパーが判定した通信方式の系統。将来別の
 * 拒否理由が増えたら `reason` は `'budget_exhausted'` 以外の値に拡張される。
 */
export interface DaemonMcpRefusedServer {
  name: string;
  transport: DaemonMcpTransport;
  reason: 'budget_exhausted';
  [key: string]: unknown;
}

/**
 * Payload for the `mcp_child_refused_batch` SSE frame. Fires once per
 * `discoverAllMcpTools*` pass when at least one server was refused, OR
 * as a length-1 batch on the `readResource` lazy-spawn refusal path.
 * `mode` is the literal `'enforce'` because `warn` mode never refuses
 * (so this event never fires under `warn`).
 *
 * 日本語
 * `mcp_child_refused_batch` SSE フレームの中身。`discoverAllMcpTools*` の 1 回の走査で
 * 1 つ以上のサーバーが拒否されたときに 1 回発火する。または `readResource` の遅延起動
 * （lazy-spawn）が拒否された経路で、要素数 1 のバッチとして発火する。`warn` モードは
 * 拒否を行わない（このイベントは `warn` では発火しない）ので、`mode` はリテラル `'enforce'`。
 */
export interface DaemonMcpChildRefusedBatchData {
  refusedServers: DaemonMcpRefusedServer[];
  budget: number;
  liveCount: number;
  reservedCount: number;
  mode: 'enforce';
  /**
   * Same `scope` semantics as `DaemonMcpBudgetWarningData.scope`.
   * Absent on older daemons (means `'session'`); `'workspace'` when
   * fired by the pool's workspace-scoped budget. Workspace-scoped
   * refused_batch events fan out to every attached session, so SDK
   * consumers tracking refusal counts across sessions on the same
   * connection should gate on `scope` when reconciling event-driven
   * state with the snapshot route's `refusedServerNames`.
   *
   * 日本語
   * `scope` の意味は `DaemonMcpBudgetWarningData.scope` と同じ。古いデーモンでは省略
   * （`'session'` の意味）、プールのワークスペース単位の予算から発火した場合は `'workspace'`。
   * ワークスペース単位の refused_batch は接続中の全セッションに配信されるため、同じ接続上の
   * 複数セッションで拒否数を数えている SDK 利用者は、イベント由来の状態とスナップショット
   * ルートの `refusedServerNames` を突き合わせる際に `scope` で条件分岐すること。
   */
  scope?: 'workspace' | 'session';
  [key: string]: unknown;
}

/**
 * A `POST /workspace/memory` write completed successfully. `scope`
 * records which file was touched (workspace QWEN.md vs global
 * ~/.qwen/QWEN.md), `mode` is the requested write mode, and
 * `bytesWritten` is the size of the file post-write.
 *
 * 日本語
 * `POST /workspace/memory` の書き込みが成功した。`scope` はどのファイルを触ったか
 * （ワークスペースの QWEN.md か、グローバルの ~/.qwen/QWEN.md か）、`mode` は要求された
 * 書き込みモード、`bytesWritten` は書き込み後のファイルサイズ。
 */
export interface DaemonFileMemoryChangedData {
  scope: 'workspace' | 'global';
  filePath: string;
  mode: 'append' | 'replace';
  bytesWritten: number;
  [key: string]: unknown;
}

// 【補足】Managed メモリ（デーモンが管理する記憶。remember/forget/dream タスクで更新）が
// 変わったときの中身。taskId で非同期タスクを、touchedScopes で影響した範囲を示す。
export interface DaemonManagedMemoryChangedData {
  scope: 'managed';
  source:
    | 'workspace_memory_remember'
    | 'workspace_memory_forget'
    | 'workspace_memory_dream'
    | (string & {});
  taskId: string;
  touchedScopes: Array<'user' | 'project'>;
  [key: string]: unknown;
}

// 【補足】判別可能ユニオン（discriminated union）: scope の値（'workspace'/'global' か
// 'managed' か）を調べると、TypeScript がどちらの型かを自動で絞り込んでくれる。
export type DaemonMemoryChangedData =
  | DaemonFileMemoryChangedData
  | DaemonManagedMemoryChangedData;

/**
 * A workspace agent CRUD mutation completed successfully. `change`
 * discriminates the operation; `level` records whether the project- or
 * user-level definition was touched. Built-in and extension agents are
 * read-only and never appear here.
 *
 * 日本語
 * ワークスペースのエージェント（サブエージェント定義）の作成/更新/削除が成功した。
 * `change` が操作の種類、`level` はプロジェクト単位とユーザー単位のどちらの定義を
 * 触ったかを示す。組み込みエージェントや拡張のエージェントは読み取り専用なのでここには現れない。
 */
export interface DaemonAgentChangedData {
  change: 'created' | 'updated' | 'deleted';
  name: string;
  level: 'project' | 'user';
  [key: string]: unknown;
}

/** Auth device-flow event payloads. （認証デバイスフローのイベントの中身） */

/** Provider id. Open string union for forward-compatible providers; `qwen-oauth`
 *  is the only value v1 currently emits.
 *  （プロバイダー id。将来のプロバイダーにも対応できる開いた文字列ユニオン。v1 が現在
 *  送る値は `qwen-oauth` のみ）
 *  【補足】デバイスフロー（OAuth 2.0 Device Authorization Grant）は、画面に表示された
 *  コードを利用者が別のブラウザで入力して認可する方式。 */
export type DaemonAuthDeviceFlowProviderId = 'qwen-oauth' | (string & {});

export type DaemonAuthDeviceFlowStatus =
  | 'pending'
  | 'authorized'
  | 'expired'
  | 'error'
  | 'cancelled';

/**
 * Known errorKind values surfaced on `auth_device_flow_failed`. The
 * trailing `(string & {})` keeps this as an OPEN union so a daemon
 * adding a new errorKind doesn't get its event silently dropped by an
 * older SDK's type guard -- consumers branching exhaustively on the
 * known literals get the same narrowing as before, while unknown
 * future kinds fall through to a `string` fallback rather than failing
 * `isAuthDeviceFlowFailedData` and being filtered out by
 * `asKnownDaemonEvent`.
 *
 * 日本語
 * `auth_device_flow_failed` で通知される既知の errorKind の値。末尾の `(string & {})` で
 * 開いたユニオンにしているので、デーモンが新しい errorKind を追加しても、古い SDK の
 * 型ガードでイベントが黙って捨てられることはない — 既知のリテラルで網羅的に分岐する
 * 利用者は従来通り型が絞り込まれ、未知の将来の種別は `isAuthDeviceFlowFailedData` で
 * 失敗して `asKnownDaemonEvent` に除外されるのではなく、`string` 側に落ちる。
 */
export type DaemonAuthDeviceFlowErrorKind =
  | 'expired_token'
  | 'access_denied'
  | 'invalid_grant'
  | 'upstream_error'
  /** Disk-write / `provider.persist()` failure path. The IdP-side token
   *  exchange succeeded but the daemon couldn't durably store credentials
   *  (EACCES, EROFS, ENOSPC, etc.). Distinct from `upstream_error`.
   *  （ディスク書き込み / `provider.persist()` の失敗経路。IdP 側のトークン交換は成功したが、
   *  デーモンが認証情報を永続保存できなかった（EACCES, EROFS, ENOSPC など）。
   *  `upstream_error` とは区別される） */
  | 'persist_failed'
  /** SDK-synthesized when the daemon's GET returns 404 inside
   *  `DaemonAuthFlow.awaitCompletion`. Surfaced from `getDeviceFlowOrSynthetic404`
   *  rather than the daemon -- three reachable causes: (a) the flow expired
   *  past the 5-min terminal grace window and the sweeper reaped it, (b) the
   *  daemon was restarted and lost the in-memory registry, (c) the
   *  `deviceFlowId` was wrong / spoofed. Added to the typed union so SDK
   *  consumers' exhaustive switches narrow it as a known literal instead of
   *  falling into the `(string & {})` fallback arm.
   *  （`DaemonAuthFlow.awaitCompletion` 内でデーモンの GET が 404 を返したときに SDK が合成する
   *  値。デーモンではなく `getDeviceFlowOrSynthetic404` から出てくる。考えられる原因は 3 つ:
   *  (a) フローが 5 分の終了猶予期間を過ぎて掃除処理に回収された、(b) デーモンが再起動して
   *  メモリ上の登録表を失った、(c) `deviceFlowId` が誤っている/偽装されている。SDK 利用者の
   *  網羅的な switch が `(string & {})` の受け皿に落ちず既知のリテラルとして絞り込めるよう、
   *  型付きユニオンに加えている） */
  | 'not_found_or_evicted'
  | (string & {});

export interface DaemonAuthDeviceFlowStartedData {
  deviceFlowId: string;
  providerId: DaemonAuthDeviceFlowProviderId;
  /** Daemon-clock epoch ms when the flow's `device_code` expires. （フローの `device_code` が失効する時刻。デーモン側時計のエポックミリ秒） */
  expiresAt: number;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowThrottledData {
  deviceFlowId: string;
  /** Bumped polling interval after the daemon honored an upstream `slow_down`. （上流からの `slow_down` 要求に従ってデーモンが引き上げたポーリング間隔） */
  intervalMs: number;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowAuthorizedData {
  deviceFlowId: string;
  providerId: DaemonAuthDeviceFlowProviderId;
  /** Credential expiry, daemon clock. Undefined when the IdP omitted `expires_in`. （認証情報の有効期限。デーモン側時計。IdP が `expires_in` を省略した場合は undefined） */
  expiresAt?: number;
  /** Best-effort non-PII account label (nickname / uid hash); never email/phone. （可能な範囲で付ける個人情報でないアカウント表示名（ニックネーム / uid のハッシュ）。メールや電話番号は決して入れない） */
  accountAlias?: string;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowFailedData {
  deviceFlowId: string;
  errorKind: DaemonAuthDeviceFlowErrorKind;
  hint?: string;
  [key: string]: unknown;
}

export interface DaemonAuthDeviceFlowCancelledData {
  deviceFlowId: string;
  [key: string]: unknown;
}

/**
 * Fired after `POST /session/:id/approval-mode` successfully changes a
 * live session's approval mode. `persisted` reflects whether the change
 * was also written to workspace settings (set via the route's optional
 * `persist: true` body flag).
 *
 * `previous` and `next` are typed as `string` here rather than the
 * `DaemonApprovalMode` union so SDK consumers built against an older
 * daemon don't crash on a future fifth mode literal -- the daemon-side
 * enum is the source of truth and SDK reducers should branch on the
 * known values they care about.
 *
 * 日本語
 * `POST /session/:id/approval-mode` が稼働中セッションの承認モード（approval mode）を
 * 変更できた後に発火する。`persisted` は、その変更がワークスペース設定にも書き込まれたか
 * （ルートのボディに任意の `persist: true` を付けた場合）を表す。
 *
 * `previous` と `next` を `DaemonApprovalMode` ユニオンではなく `string` にしているのは、
 * 古いデーモン向けに作られた SDK 利用者が将来 5 つ目のモード値を受け取ってもクラッシュ
 * しないようにするため — 正はデーモン側の列挙であり、SDK のリデューサーは関心のある
 * 既知の値でだけ分岐すべき。
 */
export interface DaemonApprovalModeChangedData {
  sessionId: string;
  planExecutionMode?: string;
  previous: string;
  next: string;
  persisted: boolean;
  originatorClientId?: string;
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fan-outs to every active session SSE bus when
 * `POST /workspace/tools/:name/enable` mutates the workspace
 * `tools.disabled` settings list. The event is emitted regardless of
 * whether the tool is currently registered -- it communicates intent,
 * not registry state. Live sessions retain already-registered tools;
 * the toggle takes effect on the next ACP child spawn or
 * `ToolRegistry.refresh()`.
 *
 * 日本語
 * ワークスペース単位: `POST /workspace/tools/:name/enable` がワークスペース設定の
 * `tools.disabled` リストを変更したとき、稼働中の全セッションの SSE バスに配信される。
 * ツールが現在登録されているかどうかに関係なく発火する — 伝えるのは意図であり、
 * レジストリの状態ではない。稼働中のセッションは登録済みのツールをそのまま保持し、
 * 切り替えは次に ACP 子プロセスを起動したときか `ToolRegistry.refresh()` で反映される。
 */
export interface DaemonToolToggledData {
  toolName: string;
  enabled: boolean;
  originatorClientId?: string;
  [key: string]: unknown;
}

export interface DaemonSettingsChangedData {
  key: string;
  value?: unknown;
  scope?: string;
  mutation?: DaemonSkillToggleMutation;
  [key: string]: unknown;
}

export interface DaemonTrustChangeRequestedData {
  workspaceCwd: string;
  desiredState: 'trusted' | 'untrusted';
  reason?: string;
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fan-outs to every active session SSE bus when
 * `POST /workspace/init` is invoked. The `action` field discriminates
 * between three outcomes:
 *
 * - `'created'`: daemon wrote an empty file at the resolved path
 *   (target did not exist).
 * - `'overwrote'`: daemon truncated an existing non-whitespace file
 *   under `force: true`.
 * - `'noop'`: daemon left an existing whitespace-only file alone
 *   (no on-disk change). Still fan-outs the event so cross-client
 *   UIs can render an "init was attempted" hint without polling.
 *
 * The `path` is absolute on the daemon host filesystem (see
 * runtime-locality contract).
 *
 * 日本語
 * ワークスペース単位: `POST /workspace/init` が呼ばれたとき、稼働中の全セッションの
 * SSE バスに配信される。`action` は次の 3 つの結果を区別する:
 *
 * - `'created'`: 解決したパスにデーモンが空ファイルを書いた（対象が存在しなかった）。
 * - `'overwrote'`: `force: true` のもとで、空白以外の内容がある既存ファイルを切り詰めた。
 * - `'noop'`: 空白だけの既存ファイルをそのままにした（ディスク上の変化なし）。それでも
 *   イベントは配信するので、他クライアントの UI はポーリングせずに「init が試みられた」と表示できる。
 *
 * `path` はデーモンが動くホストのファイルシステム上の絶対パス（実行場所に関する取り決め
 * runtime-locality を参照）。
 */
export interface DaemonWorkspaceInitializedData {
  path: string;
  action: 'created' | 'overwrote' | 'noop';
  originatorClientId?: string;
  [key: string]: unknown;
}

// 【補足】GitHub 連携のセットアップ（ワークフローファイル生成と .gitignore 更新）が
// 終わったときの結果。ファイルごとの成否（status）と警告一覧を持つ。
export interface DaemonGithubSetupCompletedData {
  releaseTag: string;
  readmeUrl: string;
  secretsUrl?: string;
  workflows: Array<{
    sourcePath?: string;
    path: string;
    status: 'written' | 'failed';
    sizeBytes?: number;
    error?: string;
  }>;
  gitignore: {
    path: '.gitignore';
    status: 'created' | 'updated' | 'unchanged' | 'failed' | 'skipped';
    added?: string[];
    error?: string;
  };
  warnings: string[];
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fired when
 * `POST /workspace/mcp/:server/restart` successfully reconnected and
 * rediscovered the named MCP server. `durationMs` measures the full
 * disconnect+reconnect+rediscover sequence on the ACP-child side.
 *
 * Under pool mode, multi-entry restarts fan out one event per entry.
 * `entryIndex` (additive, optional) disambiguates per-entry events
 * when one server name maps to several pool entries with different
 * fingerprints. Single-entry restarts omit the field; SDK reducers
 * that ignore unknown fields keep working.
 *
 * 日本語
 * ワークスペース単位: `POST /workspace/mcp/:server/restart` が指定 MCP サーバーへの再接続と
 * ツールの再探索に成功したときに発火する。`durationMs` は ACP 子プロセス側での
 * 切断 + 再接続 + 再探索の一連の所要時間。
 *
 * プールモードでは、複数エントリの再起動はエントリごとに 1 イベントずつ配信される。
 * `entryIndex`（追加された任意項目）は、1 つのサーバー名が異なるフィンガープリントを持つ
 * 複数のプールエントリに対応する場合に、エントリごとのイベントを区別する。単一エントリの
 * 再起動ではこの項目は省略され、未知の項目を無視する SDK リデューサーはそのまま動く。
 */
export interface DaemonMcpServerRestartedData {
  serverName: string;
  durationMs: number;
  originatorClientId?: string;
  entryIndex?: number;
  [key: string]: unknown;
}

/**
 * Workspace-scoped: fired when
 * `POST /workspace/mcp/:server/restart` was a soft skip
 * (`skipped: true`). `reason` is the same closed enum surfaced on
 * the route's response body, so SDK consumers can branch on a single
 * union when reconciling event-driven state with HTTP-call results.
 *
 * Pool-mode hard restart failures fan out one
 * `mcp_server_restart_refused` event per failed entry with
 * `reason: 'restart_failed'` (additive enum value) plus a free-form
 * `details` string carrying the underlying error text. This lets SDK
 * reducers track hard failures alongside the existing soft-skip flow
 * without inventing a new event type. Old SDK reducers that pre-date
 * the additive enum silently drop these events: the
 * `MCP_RESTART_REFUSED_REASONS` closed-set predicate in
 * `isMcpServerRestartRefusedData` rejects unknown reasons, so
 * `parseDaemonEvent` returns undefined and the reducer never sees
 * the event.
 *
 * 日本語
 * ワークスペース単位: `POST /workspace/mcp/:server/restart` がソフトスキップ
 * （`skipped: true`）になったときに発火する。`reason` はルートの応答ボディで返されるのと
 * 同じ閉じた列挙値なので、SDK 利用者はイベント由来の状態と HTTP 呼び出しの結果を
 * 1 つのユニオンで分岐して突き合わせられる。
 *
 * プールモードでの再起動のハード失敗は、失敗したエントリごとに 1 つずつ
 * `mcp_server_restart_refused` イベントとして、`reason: 'restart_failed'`（追加された
 * 列挙値）と元のエラー文を入れた自由形式の `details` 文字列付きで配信される。これにより
 * SDK のリデューサーは新しいイベント種別を作らずに、既存のソフトスキップの流れと並べて
 * ハード失敗を追跡できる。この追加より前の古い SDK リデューサーはこれらを黙って捨てる:
 * `isMcpServerRestartRefusedData` の閉じた集合 `MCP_RESTART_REFUSED_REASONS` による判定が
 * 未知の reason を拒否するので、`parseDaemonEvent` は undefined を返し、リデューサーには届かない。
 *
 * 【注意: 実装との差異】このファイルに `parseDaemonEvent` という関数は無く、実際に
 * 未知イベントを除外するのは asKnownDaemonEvent() / isKnownDaemonEvent()。
 */
export interface DaemonMcpServerRestartRefusedData {
  serverName: string;
  reason:
    | 'in_flight'
    | 'disabled'
    | 'budget_would_exceed'
    | 'authentication_required'
    | 'restart_failed';
  originatorClientId?: string;
  entryIndex?: number;
  details?: string;
  [key: string]: unknown;
}

/** A Mod's log line, as the session's Mods host reported it. （セッションの Mod ホストが報告した、Mod のログ 1 行） */
export interface DaemonModLogData {
  sessionId: string;
  plugin: string;
  text: string;
}

/**
 * Daemon assist push: a follow-up suggestion generated by the ACP child
 * after an end_turn completes. `suggestion` is already post-filter
 * (`getFilterReason()===null`) and non-empty — the wire never carries
 * rejected suggestions. `promptId` correlates with the just-completed
 * turn (`<sessionId>########<turn>` shape) so clients can suppress
 * stale events that race a fresh user prompt.
 *
 * 日本語
 * デーモンからのアシスト通知: end_turn の完了後に ACP 子プロセスが生成した、次の質問の
 * 候補。`suggestion` は既にフィルター通過済み（`getFilterReason()===null`）で空ではない —
 * 却下された候補がワイヤに載ることはない。`promptId` は直前に完了したターンと対応する
 * （`<sessionId>########<turn>` の形）ので、クライアントは利用者の新しいプロンプトと
 * 競合した古いイベントを抑止できる。
 */
export interface DaemonFollowupSuggestionData {
  sessionId: string;
  suggestion: string;
  promptId: string;
  [key: string]: unknown;
}

// Independent copy — see CHANNEL_DELIVERY_ERROR_CODES below and the
// daemonEvents test suite for the cross-check.
// 独立したコピー（デーモン側定義を import せず複製している）— 下の
// CHANNEL_DELIVERY_ERROR_CODES と、両者を照合する daemonEvents のテストスイートを参照。
// 【補足】「チャネル（channel）」は Slack などの外部メッセージング連携への配信のこと。
export type DaemonChannelDeliveryErrorCode =
  | 'channel_worker_unavailable'
  | 'channel_delivery_timeout'
  | 'channel_delivery_invalid'
  | 'channel_delivery_rejected'
  | 'channel_delivery_queue_full'
  | 'channel_delivery_failed';

// 【補足】配信のきっかけ: 利用者のプロンプト由来（promptId）か、スケジュール実行由来
// （taskId と発火時刻 firedAt）か。source の値で判別するユニオン型。
type DeliveryResultSource =
  | { source: 'prompt'; promptId: string }
  | { source: 'scheduled'; taskId: string; firedAt: number };

// 【補足】チャネル配信結果。status が 'failed' のときだけ code と error が必須になる。
// `A & B` は交差型（intersection type）で、A と B 両方のプロパティを持つ型を作る。
export type DaemonChannelDeliveryResultData =
  | ({
      sessionId: string;
      deliveryId: string;
      status: 'delivered' | 'skipped';
    } & DeliveryResultSource)
  | ({
      sessionId: string;
      deliveryId: string;
      status: 'failed';
      code: DaemonChannelDeliveryErrorCode;
      error: string;
    } & DeliveryResultSource);

// 【補足】turn_complete: ノンブロッキングで受け付けたプロンプトの 1 ターンが終わった通知。
// stopReason は終了理由（例: end_turn, cancelled）。branchPoint は会話の分岐（branch）に使う位置情報。
export interface DaemonTurnCompleteData {
  sessionId: string;
  stopReason: string;
  promptId?: string;
  branchPoint?: DaemonBranchPoint;
  [key: string]: unknown;
}

export interface DaemonTurnErrorData {
  sessionId: string;
  message: string;
  code?: string;
  errorKind?: DaemonErrorKind | (string & {});
  loopType?: string;
  /** Which cause stopped the turn when `loopType` covers several. （`loopType` が複数の原因を含む場合に、実際にターンを止めた原因） */
  loopReason?: string;
  /** For `turn_tool_call_cap`: calls counted when the cap fired. （`turn_tool_call_cap` 用: 上限に達した時点で数えたツール呼び出し回数） */
  toolCallCount?: number;
  /** For `turn_tool_call_cap`: the limit that applied. （`turn_tool_call_cap` 用: 適用された上限値） */
  toolCallLimit?: number;
  promptId?: string;
  [key: string]: unknown;
}

// 【補足】会話履歴からメッセージ（ターン）が削除されたときの通知。削除されたグループ id と
// プロンプト id の一覧を持ち、リデューサーは該当する表示を取り除く。
export interface DaemonSessionMessagesDeletedData {
  sessionId: string;
  deletedGroupIds: string[];
  deletedPromptIds: string[];
  [key: string]: unknown;
}

// 【補足】session_rewound: 会話を過去のターン（targetTurnIndex）まで巻き戻した通知。
// ファイル変更の復元結果（filesChanged / filesFailed）も含む。
export interface DaemonSessionRewoundData {
  sessionId: string;
  promptId: string;
  daemonPromptId?: string;
  targetTurnIndex: number;
  /** Authoritative surviving UI prefix, with newly seeded daemon event IDs. （巻き戻し後に残る UI 表示の先頭部分の正式版。新たに振り直したデーモンのイベント ID 付き） */
  replay?: DaemonEvent[];
  filesChanged: string[];
  filesFailed: string[];
  originatorClientId?: string;
  [key: string]: unknown;
}

// 【補足】session_branched: 既存セッションから新しいセッションが分岐（コピー）して作られた通知。
export interface DaemonSessionBranchedData {
  sourceSessionId: string;
  newSessionId: string;
  displayName: string;
  originatorClientId?: string;
  [key: string]: unknown;
}

/**
 * Fired when `POST /workspace/mcp/servers` succeeds, including both
 * fresh additions and replace-on-existing-name. The event fans out to
 * every active session SSE bus.
 *
 * 日本語
 * `POST /workspace/mcp/servers` が成功したときに発火する。新規追加と、既存名の置き換えの
 * 両方を含む。イベントは稼働中の全セッションの SSE バスに配信される。
 */
export interface DaemonMcpServerAddedData {
  readonly name: string;
  readonly transport: DaemonMcpTransport;
  readonly replaced: boolean;
  readonly shadowedSettings: boolean;
  readonly toolCount: number;
  readonly originatorClientId: string;
  [key: string]: unknown;
}

export type DaemonMcpServerAddedEvent = DaemonEventEnvelope<
  'mcp_server_added',
  DaemonMcpServerAddedData
>;

/**
 * Fired when `DELETE /workspace/mcp/servers/:name` actually drops an
 * entry. Idempotent skip ('not_present') does NOT emit this event. The
 * event fans out to every active session SSE bus.
 *
 * `wasShadowingSettings`: true when the removed runtime server was
 *   masking a settings-defined server of the same name -- the settings
 *   entry now takes effect again.
 *
 * 日本語
 * `DELETE /workspace/mcp/servers/:name` が実際にエントリを削除したときに発火する。
 * 冪等なスキップ（'not_present'）では発火しない。稼働中の全セッションの SSE バスに配信される。
 *
 * `wasShadowingSettings`: 削除された実行時サーバーが、設定ファイルで定義された同名の
 *   サーバーを覆い隠していた（shadowing）場合に true — 設定側のエントリが再び有効になる。
 */
export interface DaemonMcpServerRemovedData {
  readonly name: string;
  readonly wasShadowingSettings: boolean;
  readonly originatorClientId: string;
  [key: string]: unknown;
}

export type DaemonMcpServerRemovedEvent = DaemonEventEnvelope<
  'mcp_server_removed',
  DaemonMcpServerRemovedData
>;

// 【補足】MCP サーバーへの操作（承認、有効化、無効化、認証、認証情報の消去）が行われた通知。
export interface DaemonMcpServerChangedData {
  readonly serverName: string;
  readonly action:
    | 'approve'
    | 'enable'
    | 'disable'
    | 'authenticate'
    | 'clear-auth';
  readonly originatorClientId?: string;
  [key: string]: unknown;
}

export type DaemonMcpServerChangedEvent = DaemonEventEnvelope<
  'mcp_server_changed',
  DaemonMcpServerChangedData
>;

export interface DaemonExtensionsChangedData {
  readonly refreshed: number;
  readonly failed: number;
  // Daemons advertising `extension_activation_explicit_refresh` commit
  // activation without broadcasting it; `enabled`/`disabled` statuses arrive
  // only from older daemons, newer ones converge via a status-less broadcast.
  // `extension_activation_explicit_refresh` を広告するデーモンは、有効化の確定を
  // ブロードキャストしない。`enabled`/`disabled` の status は古いデーモンからのみ届き、
  // 新しいデーモンは status なしのブロードキャストで状態を収束させる。
  readonly status?:
    | 'installed'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'uninstalled'
    | 'failed';
  readonly source?: string;
  readonly name?: string;
  readonly version?: string;
  readonly error?: string;
  [key: string]: unknown;
}

export type DaemonExtensionsChangedEvent = DaemonEventEnvelope<
  'extensions_changed',
  DaemonExtensionsChangedData
>;

// 【補足】session_snapshot（A5）の中身。再接続直後のクライアントに現在のモデルと承認モードを
// 一括で伝える。null は「まだ決まっていない/不明」を表す。
export interface DaemonSessionSnapshotData {
  sessionId: string;
  currentModelId: string | null;
  currentApprovalMode: string | null;
  planExecutionMode?: string;
  recordingDegraded?: boolean;
  [key: string]: unknown;
}

// 【補足】セッション記録（ディスクへの会話ログ書き込み）が失敗し、記録が劣化状態になった通知。
export interface DaemonSessionRecordingDegradedData {
  sessionId: string;
  reason: 'write_failed';
  [key: string]: unknown;
}
// 【補足】ここから先は「type 文字列」と「data 型」を DaemonEventEnvelope で組み合わせた
// イベント型の定義が並ぶ。type の値で判別できるので、下の KnownDaemonEvent ユニオンを
// `switch (event.type)` で分岐すると、各 case 内で event.data が正しい型に絞り込まれる。
export type DaemonSessionUpdateEvent = DaemonEventEnvelope<
  'session_update',
  DaemonSessionUpdateData
>;
export type DaemonPermissionRequestEvent = DaemonEventEnvelope<
  'permission_request',
  DaemonPermissionRequestData
>;
export type DaemonPermissionResolvedEvent = DaemonEventEnvelope<
  'permission_resolved',
  DaemonPermissionResolvedData
>;
export type DaemonPermissionAlreadyResolvedEvent = DaemonEventEnvelope<
  'permission_already_resolved',
  DaemonPermissionAlreadyResolvedData
>;
export type DaemonPermissionPartialVoteEvent = DaemonEventEnvelope<
  'permission_partial_vote',
  DaemonPermissionPartialVoteData
>;
export type DaemonPermissionForbiddenEvent = DaemonEventEnvelope<
  'permission_forbidden',
  DaemonPermissionForbiddenData
>;
export type DaemonModelSwitchedEvent = DaemonEventEnvelope<
  'model_switched',
  DaemonModelSwitchedData
>;
export type DaemonModelSwitchFailedEvent = DaemonEventEnvelope<
  'model_switch_failed',
  DaemonModelSwitchFailedData
>;
export type DaemonSessionDiedEvent = DaemonEventEnvelope<
  'session_died',
  DaemonSessionDiedData
>;
export type DaemonSessionClosedEvent = DaemonEventEnvelope<
  'session_closed',
  DaemonSessionClosedData
>;
export type DaemonSessionMetadataUpdatedEvent = DaemonEventEnvelope<
  'session_metadata_updated',
  DaemonSessionMetadataUpdatedData
>;
export type DaemonArtifactChangedEvent = DaemonEventEnvelope<
  'artifact_changed',
  DaemonArtifactChangedData
>;
export type DaemonSubSessionTaskChangedEvent = DaemonEventEnvelope<
  'sub_session_task_changed',
  DaemonSubSessionTaskChangedData
>;
export type DaemonMidTurnMessageInjectedEvent = DaemonEventEnvelope<
  typeof MID_TURN_MESSAGE_INJECTED_EVENT,
  DaemonMidTurnMessageInjectedData
>;
// 【補足】保留プロンプト（pending prompt）: 実行中のターンがある間に送られたプロンプトは
// デーモン側のキューに入る。added（キュー投入）→ started（実行開始）→ completed
// （完了または取り消し removed）の 3 種類のイベントで状態が伝えられる。
export interface DaemonPendingPromptAddedData {
  sessionId: string;
  promptId: string;
  text: string;
  queuedAt: number;
  [key: string]: unknown;
}
export interface DaemonPendingPromptStartedData {
  sessionId: string;
  promptId: string;
  text: string;
  [key: string]: unknown;
}
export interface DaemonPendingPromptCompletedData {
  sessionId: string;
  promptId: string;
  state: 'completed' | 'removed';
  [key: string]: unknown;
}
export type DaemonPendingPromptAddedEvent = DaemonEventEnvelope<
  typeof PENDING_PROMPT_ADDED_EVENT,
  DaemonPendingPromptAddedData
>;
export type DaemonPendingPromptStartedEvent = DaemonEventEnvelope<
  typeof PENDING_PROMPT_STARTED_EVENT,
  DaemonPendingPromptStartedData
>;
export type DaemonPendingPromptCompletedEvent = DaemonEventEnvelope<
  typeof PENDING_PROMPT_COMPLETED_EVENT,
  DaemonPendingPromptCompletedData
>;
export type DaemonPendingPromptEvent =
  | DaemonPendingPromptAddedEvent
  | DaemonPendingPromptStartedEvent
  | DaemonPendingPromptCompletedEvent;
export type DaemonClientEvictedEvent = DaemonEventEnvelope<
  'client_evicted',
  DaemonClientEvictedData
>;
export type DaemonSlowClientWarningEvent = DaemonEventEnvelope<
  'slow_client_warning',
  DaemonSlowClientWarningData
>;
export type DaemonStreamErrorEvent = DaemonEventEnvelope<
  'stream_error',
  DaemonStreamErrorData
>;
export type DaemonStateResyncRequiredEvent = DaemonEventEnvelope<
  'state_resync_required',
  DaemonStateResyncRequiredData
>;
export type DaemonHistoryTruncatedEvent = DaemonEventEnvelope<
  'history_truncated',
  DaemonHistoryTruncatedData
>;
export type DaemonMcpBudgetWarningEvent = DaemonEventEnvelope<
  'mcp_budget_warning',
  DaemonMcpBudgetWarningData
>;
export type DaemonMcpChildRefusedBatchEvent = DaemonEventEnvelope<
  'mcp_child_refused_batch',
  DaemonMcpChildRefusedBatchData
>;
export type DaemonMemoryChangedEvent = DaemonEventEnvelope<
  'memory_changed',
  DaemonMemoryChangedData
>;
export type DaemonAgentChangedEvent = DaemonEventEnvelope<
  'agent_changed',
  DaemonAgentChangedData
>;
export type DaemonApprovalModeChangedEvent = DaemonEventEnvelope<
  'approval_mode_changed',
  DaemonApprovalModeChangedData
>;
export type DaemonToolToggledEvent = DaemonEventEnvelope<
  'tool_toggled',
  DaemonToolToggledData
>;
export type DaemonSettingsChangedEvent = DaemonEventEnvelope<
  'settings_changed',
  DaemonSettingsChangedData
>;
export type DaemonTrustChangeRequestedEvent = DaemonEventEnvelope<
  'trust_change_requested',
  DaemonTrustChangeRequestedData
>;
export type DaemonWorkspaceInitializedEvent = DaemonEventEnvelope<
  'workspace_initialized',
  DaemonWorkspaceInitializedData
>;
export type DaemonGithubSetupCompletedEvent = DaemonEventEnvelope<
  'github_setup_completed',
  DaemonGithubSetupCompletedData
>;
export type DaemonMcpServerRestartedEvent = DaemonEventEnvelope<
  'mcp_server_restarted',
  DaemonMcpServerRestartedData
>;
export type DaemonMcpServerRestartRefusedEvent = DaemonEventEnvelope<
  'mcp_server_restart_refused',
  DaemonMcpServerRestartRefusedData
>;

// 【補足】settings_reloaded: 設定ファイルの再読み込み結果。変わった環境変数のキー、
// 変わった設定キー、ACP 子プロセスに反映できたか（childReloaded）、どのセッションが
// 更新/スキップされたかを伝える。
export interface DaemonSettingsReloadedData {
  env: { updatedKeys: string[]; removedKeys: string[] };
  changedKeys: string[];
  childReloaded: boolean;
  sessionsRefreshed?: string[];
  sessionsSkipped?: string[];
  childError?: string;
  runtimeEnvironmentApplied?: boolean;
  [key: string]: unknown;
}
export type DaemonSettingsReloadedEvent = DaemonEventEnvelope<
  'settings_reloaded',
  DaemonSettingsReloadedData
>;

export type DaemonAuthDeviceFlowStartedEvent = DaemonEventEnvelope<
  'auth_device_flow_started',
  DaemonAuthDeviceFlowStartedData
>;
export type DaemonAuthDeviceFlowThrottledEvent = DaemonEventEnvelope<
  'auth_device_flow_throttled',
  DaemonAuthDeviceFlowThrottledData
>;
export type DaemonAuthDeviceFlowAuthorizedEvent = DaemonEventEnvelope<
  'auth_device_flow_authorized',
  DaemonAuthDeviceFlowAuthorizedData
>;
export type DaemonAuthDeviceFlowFailedEvent = DaemonEventEnvelope<
  'auth_device_flow_failed',
  DaemonAuthDeviceFlowFailedData
>;
export type DaemonAuthDeviceFlowCancelledEvent = DaemonEventEnvelope<
  'auth_device_flow_cancelled',
  DaemonAuthDeviceFlowCancelledData
>;

export type DaemonFollowupSuggestionEvent = DaemonEventEnvelope<
  'followup_suggestion',
  DaemonFollowupSuggestionData
>;

export type DaemonModLogEvent = DaemonEventEnvelope<
  'mod_log',
  DaemonModLogData
>;

export type DaemonChannelDeliveryResultEvent = DaemonEventEnvelope<
  'channel_delivery_result',
  DaemonChannelDeliveryResultData
>;

export type DaemonTurnCompleteEvent = DaemonEventEnvelope<
  'turn_complete',
  DaemonTurnCompleteData
>;
export type DaemonTurnErrorEvent = DaemonEventEnvelope<
  'turn_error',
  DaemonTurnErrorData
>;
export type DaemonSessionMessagesDeletedEvent = DaemonEventEnvelope<
  'session_messages_deleted',
  DaemonSessionMessagesDeletedData
>;
export type DaemonSessionRewoundEvent = DaemonEventEnvelope<
  'session_rewound',
  DaemonSessionRewoundData
>;
export type DaemonSessionSnapshotEvent = DaemonEventEnvelope<
  'session_snapshot',
  DaemonSessionSnapshotData
>;
export type DaemonSessionRecordingDegradedEvent = DaemonEventEnvelope<
  'session_recording_degraded',
  DaemonSessionRecordingDegradedData
>;
export type DaemonSessionBranchedEvent = DaemonEventEnvelope<
  'session_branched',
  DaemonSessionBranchedData
>;

// 【補足】ここから下はイベント型をカテゴリ別にまとめたユニオン型。最終的に KnownDaemonEvent
// （SDK が扱える全イベント）に合流する。
// - DaemonAuthEvent: ワークスペース単位の認証デバイスフロー（reduceDaemonAuthEvent が処理）
// - DaemonSessionEvent: セッションの会話・状態そのものの変化
// - DaemonControlEvent: 権限承認や設定変更などの制御系
// - DaemonStreamLifecycleEvent: SSE ストリーム自体の健全性（切断・遅延・再同期）
export type DaemonAuthEvent =
  | DaemonAuthDeviceFlowStartedEvent
  | DaemonAuthDeviceFlowThrottledEvent
  | DaemonAuthDeviceFlowAuthorizedEvent
  | DaemonAuthDeviceFlowFailedEvent
  | DaemonAuthDeviceFlowCancelledEvent;

export type DaemonSessionEvent =
  | DaemonSessionUpdateEvent
  | DaemonModelSwitchedEvent
  | DaemonModelSwitchFailedEvent
  | DaemonSessionDiedEvent
  | DaemonSessionClosedEvent
  | DaemonSessionMetadataUpdatedEvent
  | DaemonSessionRecordingDegradedEvent
  | DaemonArtifactChangedEvent
  | DaemonSubSessionTaskChangedEvent
  | DaemonMidTurnMessageInjectedEvent
  | DaemonPendingPromptEvent
  | DaemonChannelDeliveryResultEvent
  | DaemonSessionBranchedEvent;

export type DaemonControlEvent =
  | DaemonPermissionRequestEvent
  | DaemonPermissionResolvedEvent
  | DaemonPermissionAlreadyResolvedEvent
  | DaemonPermissionPartialVoteEvent
  | DaemonPermissionForbiddenEvent
  | DaemonApprovalModeChangedEvent
  | DaemonToolToggledEvent
  | DaemonSettingsChangedEvent
  | DaemonWorkspaceInitializedEvent
  | DaemonGithubSetupCompletedEvent
  | DaemonMcpServerRestartedEvent
  | DaemonMcpServerRestartRefusedEvent
  | DaemonSettingsReloadedEvent
  | DaemonMcpServerAddedEvent
  | DaemonMcpServerRemovedEvent
  | DaemonSessionMessagesDeletedEvent
  | DaemonSessionRewoundEvent;

export type DaemonStreamLifecycleEvent =
  | DaemonClientEvictedEvent
  | DaemonSlowClientWarningEvent
  | DaemonStreamErrorEvent
  | DaemonStateResyncRequiredEvent
  | DaemonHistoryTruncatedEvent;

/**
 * MCP guardrail push events. Grouped as their own union member (rather
 * than folded into `DaemonStreamLifecycleEvent`) because they report
 * McpClientManager state, not the SSE subscriber's queue health or the
 * daemon's stream lifecycle. Adapters that only care about "is the
 * stream alive" can ignore this whole branch.
 *
 * 日本語
 * MCP ガードレールのプッシュイベント。`DaemonStreamLifecycleEvent` に混ぜず独立した
 * ユニオンにしているのは、これらが SSE 購読者のキューの健全性やデーモンのストリームの
 * ライフサイクルではなく、McpClientManager の状態を報告するものだから。「ストリームが
 * 生きているか」だけに関心のあるアダプターは、この分岐全体を無視してよい。
 */
export type DaemonMcpGuardrailEvent =
  | DaemonMcpBudgetWarningEvent
  | DaemonMcpChildRefusedBatchEvent;

/**
 * Workspace-level mutation signals fanned out through every active
 * session's bus. Non-terminal; clients use them to refresh cached
 * views of workspace memory / agents.
 *
 * 日本語
 * 稼働中の全セッションのバスに配信されるワークスペース単位の変更通知。終端的ではなく、
 * クライアントはこれを契機にワークスペースのメモリ/エージェントのキャッシュ表示を更新する。
 */
export type DaemonWorkspaceMutationEvent =
  | DaemonMemoryChangedEvent
  | DaemonAgentChangedEvent
  | DaemonTrustChangeRequestedEvent
  | DaemonExtensionsChangedEvent
  | DaemonMcpServerChangedEvent;

/**
 * Daemon assist push events — non-terminal UX hints emitted by the ACP
 * child on the per-session SSE bus. Today only `followup_suggestion`
 * (server-side ghost-text suggestion after each end_turn); the union
 * is reserved for future assist events (e.g. server-side speculation
 * results, contextual help) that share the same "best-effort UX hint,
 * client may ignore" semantics. Adapters that don't render assist
 * hints can ignore this whole branch.
 *
 * 日本語
 * デーモンからのアシスト通知 — ACP 子プロセスがセッションごとの SSE バスに送る、
 * 終端的でない UX 上のヒント。現在は `followup_suggestion`（各 end_turn 後にサーバー側で
 * 生成するゴーストテキスト候補）だけだが、このユニオンは「ベストエフォートの UX ヒントで、
 * クライアントは無視してもよい」という同じ性質を持つ将来のアシストイベント（例: サーバー側の
 * 先読み結果、文脈ヘルプ）のために確保されている。アシストのヒントを表示しないアダプターは
 * この分岐全体を無視してよい。
 */
export type DaemonAssistEvent = DaemonFollowupSuggestionEvent;

export type DaemonTurnEvent = DaemonTurnCompleteEvent | DaemonTurnErrorEvent;

export type KnownDaemonEvent =
  | DaemonSessionEvent
  | DaemonSourceChangedEvent
  | DaemonControlEvent
  | DaemonStreamLifecycleEvent
  | DaemonMcpGuardrailEvent
  | DaemonWorkspaceMutationEvent
  | DaemonAuthEvent
  | DaemonAssistEvent
  | DaemonTurnEvent
  | DaemonSessionSnapshotEvent
  | DaemonModLogEvent;

// 【補足】セッション 1 つ分の「表示用の状態」。reduceDaemonSessionEvent() がイベントを
// 1 件ずつ適用してこの状態を更新していく（初期値は createDaemonSessionViewState()）。
// UI はこの状態だけを見れば、生存状況・保留中の権限要求・各種カウンタ・直近の通知などを
// 描画できる。lastEventId は最後に適用したイベントの id で、再接続時の Last-Event-ID に使う。
// `count` と `last*` の組は「何回起きたか」と「最新の 1 件」を保持する共通パターン。
export interface DaemonSessionViewState {
  lastEventId?: number;
  sessionId?: string;
  /**
   * False once this stream observes a terminal frame. For client_evicted and
   * stream_error this only describes the current stream, not the remote
   * daemon session's lifetime.
   *
   * 日本語
   * このストリームが終端フレームを受け取ると false になる。client_evicted と stream_error の
   * 場合、これは現在のストリームの状態を表すだけで、リモートのデーモン側セッションの
   * 寿命を表すものではない（再接続すればセッションは続いている可能性がある）。
   */
  alive: boolean;
  currentModelId?: string;
  displayName?: string;
  recordingDegraded: boolean;
  pendingPermissions: Record<string, DaemonPermissionRequestData>;
  lastSessionUpdate?: DaemonSessionUpdateData;
  lastModelSwitchFailure?: DaemonModelSwitchFailedData;
  terminalEvent?:
    | DaemonSessionDiedEvent
    | DaemonSessionClosedEvent
    | DaemonClientEvictedEvent
    | DaemonStreamErrorEvent;
  streamError?: DaemonStreamErrorData;
  // 【補足】type は既知だが data の形が期待と違ったイベントの件数（デバッグ用）。
  unrecognizedKnownEventCount: number;
  lastUnrecognizedKnownEvent?: DaemonEvent;
  // 【補足】MAX_PENDING_PER_SESSION を超えて捨てた権限要求の件数と、
  // 対応する要求が見つからなかった解決通知の件数（いずれも診断用）。
  droppedPermissionRequestCount: number;
  lastDroppedPermissionRequestId?: string;
  unmatchedPermissionResolutionCount: number;
  lastUnmatchedPermissionResolutionId?: string;
  /**
   * Count of `slow_client_warning` frames this stream has observed.
   * Non-terminal — warnings precede eviction but don't themselves
   * close the stream. Adapters tap this counter to surface "your
   * stream is lagging" UI before `client_evicted` arrives.
   *
   * 日本語
   * このストリームが受け取った `slow_client_warning` フレームの件数。終端的ではない —
   * 警告は追い出し（eviction）の前触れだが、警告自体はストリームを閉じない。アダプターは
   * このカウンタを使って、`client_evicted` が届く前に「ストリームが遅れている」UI を出せる。
   */
  slowClientWarningCount: number;
  lastSlowClientWarning?: DaemonSlowClientWarningData;
  /**
   * Count of `mcp_budget_warning` frames this stream has observed.
   * Non-terminal -- warning fires on the upward 75% crossing and
   * re-arms below 37.5%, so a flapping budget produces at most one
   * warning per crossing episode. Adapters tap this counter to surface
   * MCP-pressure UI; the snapshot at `GET /workspace/mcp` still carries
   * the authoritative state-after-reconnect.
   *
   * **Workspace-scope multiplier**: when the daemon advertises
   * `mcp_workspace_pool` and the budget is workspace-scoped
   * (`scope: 'workspace'` on the event payload), a SINGLE underlying
   * budget crossing fans out as N notifications -- one per attached
   * session. Each session's reducer increments its OWN counter
   * independently, so this counter is per-stream NOT per-budget-event.
   * Consumers aggregating `mcpBudgetWarningCount` across multiple
   * sessions on the same connection will count an N* multiplier; gate
   * on `isWorkspaceScopedBudgetEvent` (or branch on
   * `lastMcpBudgetWarning?.scope === 'workspace'`) and divide by the
   * active session count if a workspace-level "events fired" tally is
   * needed. The per-stream counter remains the right shape for "did
   * THIS session see budget pressure" UI.
   *
   * 日本語
   * このストリームが受け取った `mcp_budget_warning` フレームの件数。終端的ではない —
   * 警告は 75% を上向きに超えたときに発火し、37.5% を下回ると再び発火可能になるので、
   * 値が揺れても 1 回の超過につき警告は最大 1 回。アダプターはこのカウンタで MCP の逼迫を
   * 表示する。再接続後の正式な状態は引き続き `GET /workspace/mcp` のスナップショットにある。
   *
   * **ワークスペース単位での増幅**: デーモンが `mcp_workspace_pool` を広告し、予算が
   * ワークスペース単位（イベントの `scope: 'workspace'`）の場合、根本の超過 1 回が、接続中の
   * セッション数 N 個分の通知として配信される。各セッションのリデューサーは自分のカウンタを
   * 独立に増やすので、このカウンタは予算イベント単位ではなくストリーム単位。同じ接続の
   * 複数セッションで `mcpBudgetWarningCount` を合算すると N 倍に数えてしまう。
   * ワークスペース全体での「発火回数」が必要なら `isWorkspaceScopedBudgetEvent`
   * （または `lastMcpBudgetWarning?.scope === 'workspace'`）で判定し、稼働セッション数で割ること。
   * 「*この* セッションが予算の逼迫を見たか」という UI には、ストリーム単位のカウンタが適切。
   */
  mcpBudgetWarningCount: number;
  lastMcpBudgetWarning?: DaemonMcpBudgetWarningData;
  /**
   * Count of `mcp_child_refused_batch` frames this stream has
   * observed. Each frame is a single batch (per discovery pass, or
   * length-1 from `readResource`'s lazy-spawn refusal); the count
   * reflects batches not refused-server entries. Mirrors the
   * snapshot's `disabledReason: 'budget'` per-server tag.
   *
   * **Workspace-scope multiplier**: same N* fan-out semantics as
   * `mcpBudgetWarningCount` -- one workspace-scoped refused_batch
   * event becomes N reducer increments across N attached sessions on
   * the daemon's connection.
   *
   * 日本語
   * このストリームが受け取った `mcp_child_refused_batch` フレームの件数。各フレームは
   * 1 つのバッチ（探索 1 回分、または `readResource` の遅延起動拒否による要素数 1 のもの）
   * なので、拒否されたサーバーの数ではなくバッチ数を数える。スナップショットの
   * サーバーごとの `disabledReason: 'budget'` タグに対応する。
   *
   * **ワークスペース単位での増幅**: `mcpBudgetWarningCount` と同じ N 倍配信の性質を持つ —
   * ワークスペース単位の refused_batch 1 件が、接続中の N セッションで N 回の加算になる。
   */
  mcpChildRefusedBatchCount: number;
  lastMcpChildRefusedBatch?: DaemonMcpChildRefusedBatchData;
  /**
   * Most recent workspace mutation observed on this stream (memory or
   * agent change). Non-terminal -- adapters render a "memory just
   * changed" / "agent X updated" toast and re-fetch the relevant
   * workspace status route. Captures only the latest event; older
   * events are not retained because the route's read-after-write
   * contract makes the event a hint, not the source of truth.
   *
   * 日本語
   * このストリームで最後に観測したワークスペースの変更（メモリまたはエージェントの変更）。
   * 終端的ではない — アダプターは「メモリが変わった」「エージェント X が更新された」と
   * トーストを出し、該当するワークスペース状態のルートを取り直す。保持するのは最新の
   * 1 件だけ。ルートが read-after-write を保証しているため、イベントはヒントにすぎず
   * 正ではないので、古いイベントは保持しない。
   */
  lastWorkspaceMutation?: DaemonMemoryChangedData | DaemonAgentChangedData;
  lastWorkspaceMutationType?: 'memory_changed' | 'agent_changed';
  /**
   * The most recent approval-mode change observed for this session,
   * plus a count for diagnostic UIs that want to render "approval mode
   * toggled N times this session". Non-terminal.
   *
   * 日本語
   * このセッションで最後に観測した承認モードの変更と、「このセッションで承認モードが
   * N 回切り替わった」と表示したい診断 UI 向けの回数。終端的ではない。
   */
  approvalMode?: string;
  planExecutionMode?: string;
  approvalModeChangedCount: number;
  lastApprovalModeChange?: DaemonApprovalModeChangedData;
  /**
   * Workspace-scoped fan-out -- every session bus receives
   * `tool_toggled` events so cross-session UIs can update "this tool
   * is disabled in the workspace" badges in real time. Non-terminal.
   *
   * 日本語
   * ワークスペース単位の配信 — 全セッションのバスが `tool_toggled` を受け取るので、
   * セッションをまたいだ UI で「このツールはワークスペースで無効」のバッジを
   * リアルタイムに更新できる。終端的ではない。
   */
  toolToggleCount: number;
  lastToolToggle?: DaemonToolToggledData;
  /**
   * Workspace-scoped -- every session bus receives
   * `workspace_initialized` events. `lastWorkspaceInit` records the
   * most recent envelope so adapters can render a "QWEN.md was just
   * scaffolded by another client" notice without polling.
   *
   * 日本語
   * ワークスペース単位 — 全セッションのバスが `workspace_initialized` を受け取る。
   * `lastWorkspaceInit` は最新のエンベロープを記録するので、アダプターはポーリングせずに
   * 「他のクライアントが QWEN.md の雛形を作成した」という通知を出せる。
   */
  workspaceInitCount: number;
  lastWorkspaceInit?: DaemonWorkspaceInitializedData;
  /**
   * Workspace-scoped MCP restart counters. Only
   * `mcp_server_restarted` increments `mcpRestartCount`; soft skips
   * (`mcp_server_restart_refused`) increment `mcpRestartRefusedCount`
   * separately so adapters can distinguish "the user kept hitting
   * restart but it's been refused" from "we've actually rotated the
   * server N times."
   *
   * 日本語
   * ワークスペース単位の MCP 再起動カウンタ。`mcpRestartCount` を増やすのは
   * `mcp_server_restarted` だけで、ソフトスキップ（`mcp_server_restart_refused`）は別に
   * `mcpRestartRefusedCount` を増やす。これにより「利用者が再起動を押し続けたが拒否された」と
   * 「実際にサーバーを N 回入れ替えた」を区別できる。
   */
  mcpRestartCount: number;
  lastMcpRestart?: DaemonMcpServerRestartedData;
  mcpRestartRefusedCount: number;
  lastMcpRestartRefused?: DaemonMcpServerRestartRefusedData;
  /**
   * Per-pending consensus vote progress, keyed by `requestId`.
   * Updated on every `permission_partial_vote` frame; cleared when
   * the corresponding `permission_resolved` /
   * `permission_already_resolved` arrives. Daemons running
   * non-consensus policies never populate this map.
   *
   * 日本語
   * 保留中の要求ごとの合議（consensus）投票の進捗。キーは `requestId`。
   * `permission_partial_vote` フレームのたびに更新され、対応する `permission_resolved` /
   * `permission_already_resolved` が届くと消される。合議以外のポリシーで動くデーモンでは
   * このマップは空のまま。
   */
  permissionVoteProgress: Record<string, DaemonPermissionPartialVoteData>;
  /**
   * Bounded history of recent `permission_forbidden` events on this
   * session -- first 32 retained, oldest evicted on overflow. Adapters
   * use this to render "client X tried to vote but was rejected"
   * notices for the session.
   *
   * 日本語
   * このセッションでの最近の `permission_forbidden` イベントの上限付き履歴 — 32 件まで
   * 保持し、溢れたら古いものから捨てる。アダプターは「クライアント X が投票しようとしたが
   * 拒否された」という通知の表示に使う。
   */
  forbiddenVotes: readonly DaemonPermissionForbiddenData[];
  /**
   * Total `permission_forbidden` event count this stream has observed
   * (including ones evicted from `forbiddenVotes`).
   *
   * 日本語
   * このストリームが受け取った `permission_forbidden` イベントの総数
   * （`forbiddenVotes` から捨てられたものも含む）。
   */
  forbiddenVoteCount: number;
  /**
   * Set to true when the reducer observes a `state_resync_required`
   * frame from the daemon
   * (consumer reconnected with `Last-Event-ID` past the daemon's
   * ring eviction point — events between last-delivered and ring-
   * head were lost, so the accumulated view state is stale relative
   * to the daemon's truth).
   *
   * While true, the reducer **auto-skips** all non-terminal delta
   * events (still advances `lastEventId`) to prevent the consumer
   * from rendering against a known-stale state. Terminal lifecycle
   * events (`session_died` / `session_closed` / `client_evicted` /
   * `stream_error`) still apply because they're critical end-of-
   * stream signals that don't depend on prior state being current.
   *
   * Consumer recovery: when this is true, call `loadSession` to
   * fetch the daemon's canonical session snapshot, then reconstruct
   * view state via `createDaemonSessionViewState({...loaded state})`.
   * The fresh state seed clears the flag implicitly (a new reducer
   * instance starts fresh).
   *
   * 日本語
   * リデューサーがデーモンから `state_resync_required` フレームを受け取ると true になる
   * （利用者がデーモンのリング追い出し位置より前の `Last-Event-ID` で再接続した — 最後に
   * 届いたものからリング先頭までのイベントが失われたので、蓄積した表示状態はデーモンの
   * 実際の状態に対して古くなっている）。
   *
   * true の間、リデューサーは終端以外のすべての差分イベントを **自動的に読み飛ばす**
   * （`lastEventId` は進める）。利用者が古いと分かっている状態で描画しないようにするため。
   * 終端のライフサイクルイベント（`session_died` / `session_closed` / `client_evicted` /
   * `stream_error`）は、以前の状態が最新であることに依存しない重要なストリーム終了の
   * 合図なので、引き続き適用される。
   *
   * 利用者側の復旧手順: true になったら `loadSession` でデーモンの正式なセッション
   * スナップショットを取得し、`createDaemonSessionViewState({...読み込んだ状態})` で表示状態を
   * 作り直す。新しい状態から始めることでこのフラグは暗黙に解除される（新しいリデューサーの
   * 状態は初期値から始まる）。
   */
  awaitingResync: boolean;
  /**
   * Count of `state_resync_required` frames this stream has observed.
   * Typically 0 (no resync) or 1 (single ring-eviction event);
   * higher counts indicate the consumer is reconnecting repeatedly
   * past the ring boundary, which is itself a debuggable signal
   * (network instability or ring sizing wrong for the workload).
   *
   * 日本語
   * このストリームが受け取った `state_resync_required` フレームの件数。通常は 0（再同期なし）
   * か 1（リング追い出し 1 回）。それより多い場合は、利用者がリング境界を越えた再接続を
   * 繰り返していることを示し、それ自体がデバッグの手がかりになる（ネットワークの不安定、
   * または負荷に対してリングのサイズ設定が不適切）。
   */
  resyncRequiredCount: number;
  /** Most recent resync payload (reason + gap range). （直近の再同期の中身（理由 + 欠落範囲）） */
  lastResyncRequired?: DaemonStateResyncRequiredData;
  /**
   * Count of `history_truncated` markers observed from bounded replay
   * snapshots. This is informational only and does not imply stale local state
   * or trigger resync recovery.
   *
   * 日本語
   * 上限付きの再生スナップショットで観測した `history_truncated` マーカーの件数。
   * 情報提供のためだけのもので、ローカル状態が古いことを意味せず、再同期の復旧も起こさない。
   */
  historyTruncatedCount: number;
  /** Most recent bounded replay-window marker. （直近の、再生枠の上限に関するマーカー） */
  lastHistoryTruncated?: DaemonHistoryTruncatedData;
  /**
   * Daemon assist push: most recent `followup_suggestion` observed on
   * this session. Adapters render it as ghost-text in the input
   * placeholder; clients self-invalidate on next sendPrompt (no
   * server round-trip needed). `promptId` correlates with the turn
   * that produced the suggestion. Undefined until the daemon emits
   * at least one suggestion.
   *
   * 日本語
   * デーモンからのアシスト通知: このセッションで最後に観測した `followup_suggestion`。
   * アダプターは入力欄のプレースホルダーにゴーストテキストとして表示し、クライアントは
   * 次の sendPrompt で自ら無効化する（サーバーとの往復は不要）。`promptId` は候補を生んだ
   * ターンと対応する。デーモンが候補を 1 つ以上送るまでは undefined。
   */
  lastFollowupSuggestion?: DaemonFollowupSuggestionData;
  lastTurnComplete?: DaemonTurnCompleteData;
  lastTurnError?: DaemonTurnErrorData;
  rewindCount: number;
  lastRewind?: DaemonSessionRewoundData;
  lastBranch?: DaemonSessionBranchedData;
}

/**
 * Bound on `forbiddenVotes` retention. Half of
 * `MAX_PENDING_PER_SESSION` (64) -- forbidden votes are
 * observability records, not pending state, so we keep the smaller
 * bound to avoid blowing the SDK heap on a session that's getting
 * spammed with rejected votes (e.g. an attacker probing
 * `local-only` from a remote IP). Operators with full audit needs
 * should subscribe to the daemon-side audit ring, not the SDK
 * reducer's bounded history.
 *
 * 日本語
 * `forbiddenVotes` の保持上限。`MAX_PENDING_PER_SESSION`（64）の半分 — 拒否された投票は
 * 保留中の状態ではなく観測用の記録なので、拒否された投票を大量に浴びせられるセッション
 * （例: 攻撃者がリモート IP から `local-only` を探っている）で SDK のヒープを使い果たさない
 * よう小さめの上限にしている。完全な監査が必要な運用者は、SDK リデューサーの上限付き履歴
 * ではなくデーモン側の監査リングを購読すべき。
 */
const MAX_FORBIDDEN_VOTES_PER_SESSION = 32;

/**
 * Event types that the reducer still processes when `awaitingResync`
 * is true. Two categories:
 *
 *   - **`state_resync_required` itself** — so the reducer can update
 *     `lastResyncRequired` / `resyncRequiredCount` for *subsequent*
 *     resync frames (rare but possible: a consumer that reconnects
 *     past the ring twice in succession).
 *   - **Terminal lifecycle frames** — `session_died` / `session_closed`
 *     / `client_evicted` / `stream_error`. Critical end-of-stream
 *     signals that don't depend on prior state being current. UIs
 *     must still see "this session died" even if they were in resync
 *     limbo at the time.
 *
 * Everything else (session_update / permission_* / approval_mode_changed
 * / workspace mutations / mcp guardrail / auth flow events) is auto-
 * skipped while `awaitingResync` is true; `lastEventId` still advances
 * via `advanceLastEventId(base)` so the resync recovery sequence stays
 * monotonic.
 *
 * 日本語
 * `awaitingResync` が true でもリデューサーが処理するイベント種別。2 つの分類がある:
 *
 *   - **`state_resync_required` 自身** — *後続の* 再同期フレームについても
 *     `lastResyncRequired` / `resyncRequiredCount` を更新できるようにするため（まれだが、
 *     リング境界を越えた再接続を 2 回続けて行う利用者はありうる）。
 *   - **終端のライフサイクルフレーム** — `session_died` / `session_closed` /
 *     `client_evicted` / `stream_error`。以前の状態が最新であることに依存しない重要な
 *     ストリーム終了の合図。その時点で再同期待ちの宙ぶらりん状態であっても、UI は
 *     「このセッションは死んだ」ことを知る必要がある。
 *
 * それ以外（session_update / permission_* / approval_mode_changed / ワークスペース変更 /
 * MCP ガードレール / 認証フローのイベント）は `awaitingResync` が true の間は自動的に
 * 読み飛ばされる。それでも `advanceLastEventId(base)` で `lastEventId` は進めるので、
 * 再同期の復旧手順における id の単調増加は保たれる。
 *
 * 【補足】実際のリストには上記に加えて history_truncated、session_recording_degraded、
 * session_snapshot も含まれる（いずれも差分ではない/状態に依存しない情報のため）。
 */
const RESYNC_PASSTHROUGH_TYPES = new Set<KnownDaemonEvent['type']>([
  'state_resync_required',
  'history_truncated',
  'session_died',
  'session_closed',
  'client_evicted',
  'stream_error',
  'session_recording_degraded',
  // A5 (#4511): the snapshot is a full-state authoritative frame, not a
  // delta, so it is safe to apply during resync — and it is exactly what
  // lets a client that reconnected past the ring recover currentModelId /
  // approvalMode without waiting for the next loadSession.
  // A5 (#4511): スナップショットは差分ではなく全状態を表す正式なフレームなので、再同期中に
  // 適用しても安全 — むしろこれこそが、リング境界を越えて再接続したクライアントが次の
  // loadSession を待たずに currentModelId / approvalMode を復元できる手段になる。
  'session_snapshot',
]);

// 【補足】DaemonSessionViewState の初期値を作るファクトリ関数。seed（種）で一部の値を
// 指定でき、指定のない項目は既定値（カウンタは 0、alive は true など）になる。
// `Partial<T>` は T の全プロパティを省略可能にした型。`a ?? b` は a が null/undefined の
// ときだけ b を使う演算子（Java の Objects.requireNonNullElse に近い）。
// オブジェクトや配列は `{ ...x }` / `[...x]` でコピーし、seed と状態が同じ参照を共有しないようにする。
// SDK 利用者が購読開始時や、loadSession 後に状態を作り直すときに呼ぶ公開ヘルパー。
export function createDaemonSessionViewState(
  seed: Partial<DaemonSessionViewState> = {},
): DaemonSessionViewState {
  return {
    alive: seed.alive ?? true,
    pendingPermissions: { ...seed.pendingPermissions },
    lastEventId: seed.lastEventId,
    sessionId: seed.sessionId,
    currentModelId: seed.currentModelId,
    displayName: seed.displayName,
    recordingDegraded: seed.recordingDegraded ?? false,
    lastSessionUpdate: seed.lastSessionUpdate,
    lastModelSwitchFailure: seed.lastModelSwitchFailure,
    terminalEvent: seed.terminalEvent,
    streamError: seed.streamError,
    unrecognizedKnownEventCount: seed.unrecognizedKnownEventCount ?? 0,
    lastUnrecognizedKnownEvent: seed.lastUnrecognizedKnownEvent,
    droppedPermissionRequestCount: seed.droppedPermissionRequestCount ?? 0,
    lastDroppedPermissionRequestId: seed.lastDroppedPermissionRequestId,
    unmatchedPermissionResolutionCount:
      seed.unmatchedPermissionResolutionCount ?? 0,
    lastUnmatchedPermissionResolutionId:
      seed.lastUnmatchedPermissionResolutionId,
    slowClientWarningCount: seed.slowClientWarningCount ?? 0,
    lastSlowClientWarning: seed.lastSlowClientWarning,
    mcpBudgetWarningCount: seed.mcpBudgetWarningCount ?? 0,
    lastMcpBudgetWarning: seed.lastMcpBudgetWarning,
    mcpChildRefusedBatchCount: seed.mcpChildRefusedBatchCount ?? 0,
    lastMcpChildRefusedBatch: seed.lastMcpChildRefusedBatch,
    lastWorkspaceMutation: seed.lastWorkspaceMutation,
    lastWorkspaceMutationType: seed.lastWorkspaceMutationType,
    approvalMode: seed.approvalMode,
    planExecutionMode: seed.planExecutionMode,
    approvalModeChangedCount: seed.approvalModeChangedCount ?? 0,
    lastApprovalModeChange: seed.lastApprovalModeChange,
    toolToggleCount: seed.toolToggleCount ?? 0,
    lastToolToggle: seed.lastToolToggle,
    workspaceInitCount: seed.workspaceInitCount ?? 0,
    lastWorkspaceInit: seed.lastWorkspaceInit,
    mcpRestartCount: seed.mcpRestartCount ?? 0,
    lastMcpRestart: seed.lastMcpRestart,
    mcpRestartRefusedCount: seed.mcpRestartRefusedCount ?? 0,
    lastMcpRestartRefused: seed.lastMcpRestartRefused,
    permissionVoteProgress: { ...seed.permissionVoteProgress },
    forbiddenVotes: seed.forbiddenVotes ? [...seed.forbiddenVotes] : [],
    forbiddenVoteCount: seed.forbiddenVoteCount ?? 0,
    // Fresh view state always starts without a resync requirement.
    // A consumer calling `createDaemonSessionViewState` after
    // `loadSession` to recover from an earlier resync implicitly
    // clears the flag through this default.
    // 新しい表示状態は常に再同期要求なしで始まる。以前の再同期から復旧するために
    // `loadSession` の後で `createDaemonSessionViewState` を呼ぶ利用者は、
    // この既定値によって暗黙にフラグを解除する。
    awaitingResync: seed.awaitingResync ?? false,
    resyncRequiredCount: seed.resyncRequiredCount ?? 0,
    lastResyncRequired: seed.lastResyncRequired,
    historyTruncatedCount: seed.historyTruncatedCount ?? 0,
    lastHistoryTruncated: seed.lastHistoryTruncated,
    lastFollowupSuggestion: seed.lastFollowupSuggestion,
    rewindCount: seed.rewindCount ?? 0,
    lastRewind: seed.lastRewind,
    lastBranch: seed.lastBranch,
  };
}

// 【補足】`event is KnownDaemonEvent` は型述語（type predicate）。true を返した if ブロック内では
// event が KnownDaemonEvent 型として扱われる（Java の instanceof パターンマッチに近い）。
export function isKnownDaemonEvent(
  event: DaemonEvent,
): event is KnownDaemonEvent {
  return asKnownDaemonEvent(event) !== undefined;
}

// 【補足】イベントが指定した type の既知イベントかを判定する。`Extract<U, { type: T }>` は
// ユニオン U から type が T のメンバーだけを取り出す型で、true のとき event.data が
// その種別の正しい型に絞り込まれる。例: isDaemonEventType(e, 'turn_error') なら e.data は DaemonTurnErrorData。
export function isDaemonEventType<TType extends KnownDaemonEvent['type']>(
  event: DaemonEvent,
  type: TType,
): event is Extract<KnownDaemonEvent, { type: TType }> {
  const known = asKnownDaemonEvent(event);
  return known?.type === type;
}

/**
 * Branch on whether an MCP guardrail event is scoped to the entire
 * workspace (one shared budget across all sessions on this daemon's
 * connection) or per-session (one budget per ACP child). SDK reducers
 * maintain a single counter (`mcpBudgetWarningCount` /
 * `mcpChildRefusedBatchCount`) regardless of scope, but UI consumers
 * rendering "this workspace just hit budget pressure" vs "this session
 * just got refused" can use this helper to disambiguate.
 *
 * Returns `true` only when the event carries an explicit
 * `scope === 'workspace'`. Daemons running with `--no-mcp-pool` / no
 * configured budget keep the field absent (semantically `'session'`);
 * this helper returns `false` for those cases so existing UI logic
 * ("treat all events as per-session") keeps working without a code
 * change.
 *
 * Accepts both `mcp_budget_warning` and `mcp_child_refused_batch`
 * data shapes -- the only two events that carry the `scope` field
 * today.
 *
 * 日本語
 * MCP ガードレールのイベントが、ワークスペース全体（このデーモン接続上の全セッションで
 * 1 つの予算を共有）を対象とするか、セッション単位（ACP 子プロセスごとに 1 つの予算）かで
 * 分岐するためのもの。SDK のリデューサーはスコープに関係なく 1 つのカウンタ
 * （`mcpBudgetWarningCount` / `mcpChildRefusedBatchCount`）を持つが、「このワークスペースが
 * 予算の逼迫に達した」と「このセッションが拒否された」を描き分けたい UI はこのヘルパーで区別できる。
 *
 * イベントが明示的に `scope === 'workspace'` を持つときだけ `true` を返す。`--no-mcp-pool` /
 * 予算未設定で動くデーモンはこの項目を省く（意味的には `'session'`）ので、その場合は `false` を
 * 返し、既存の UI ロジック（「全イベントをセッション単位として扱う」）はコード変更なしで動き続ける。
 *
 * `mcp_budget_warning` と `mcp_child_refused_batch` の両方の data 形を受け付ける —
 * 現在 `scope` 項目を持つのはこの 2 つのイベントだけ。
 */
export function isWorkspaceScopedBudgetEvent(
  data: DaemonMcpBudgetWarningData | DaemonMcpChildRefusedBatchData,
): boolean {
  return data.scope === 'workspace';
}

// 【補足】受信した生のイベントを検証し、既知の型として扱えるなら型付きで返し、
// そうでなければ undefined を返す。SDK でイベントを受け取る際の「入口の検問所」。
// 処理: event.type で switch し、種別ごとの型ガード関数（is〜Data）で data の形を検証する。
// 合格したら `as` で型を付け替えて返す（`as` は実行時には何もしない型だけのキャスト）。
// - 未知の type（新しいデーモンが追加した種別）→ default で undefined（前方互換）。
// - 既知の type だが data の形が不正 → undefined。reduceDaemonSessionEvent() はこれを
//   unrecognizedKnownEventCount として数える。
// 呼び出し元: isKnownDaemonEvent()、reduceDaemonSessionEvent()、ui/normalizer.ts など。
export function asKnownDaemonEvent(
  event: DaemonEvent,
): KnownDaemonEvent | undefined {
  switch (event.type) {
    case 'session_update':
      return isRecord(event.data)
        ? (event as DaemonSessionUpdateEvent)
        : undefined;
    case 'permission_request':
      return isPermissionRequestData(event.data)
        ? (event as DaemonPermissionRequestEvent)
        : undefined;
    case 'permission_resolved':
      return isPermissionResolvedData(event.data)
        ? (event as DaemonPermissionResolvedEvent)
        : undefined;
    case 'permission_already_resolved':
      return isPermissionAlreadyResolvedData(event.data)
        ? (event as DaemonPermissionAlreadyResolvedEvent)
        : undefined;
    case 'permission_partial_vote':
      return isPermissionPartialVoteData(event.data)
        ? (event as DaemonPermissionPartialVoteEvent)
        : undefined;
    case 'permission_forbidden':
      return isPermissionForbiddenData(event.data)
        ? (event as DaemonPermissionForbiddenEvent)
        : undefined;
    case 'model_switched':
      return isModelSwitchedData(event.data)
        ? (event as DaemonModelSwitchedEvent)
        : undefined;
    case 'model_switch_failed':
      return isModelSwitchFailedData(event.data)
        ? (event as DaemonModelSwitchFailedEvent)
        : undefined;
    case 'session_died':
      return isSessionDiedData(event.data)
        ? (event as DaemonSessionDiedEvent)
        : undefined;
    case 'session_closed':
      return isSessionClosedData(event.data)
        ? (event as DaemonSessionClosedEvent)
        : undefined;
    case 'session_metadata_updated':
      return isSessionMetadataUpdatedData(event.data)
        ? (event as DaemonSessionMetadataUpdatedEvent)
        : undefined;
    case 'session_recording_degraded':
      return isSessionRecordingDegradedData(event.data)
        ? (event as DaemonSessionRecordingDegradedEvent)
        : undefined;
    case 'source_changed':
      return isRecord(event.data) &&
        typeof event.data['sessionId'] === 'string' &&
        Number.isInteger(event.data['revision']) &&
        Number(event.data['revision']) >= 0
        ? (event as DaemonSourceChangedEvent)
        : undefined;
    case 'artifact_changed':
      return isArtifactChangedData(event.data)
        ? (event as DaemonArtifactChangedEvent)
        : undefined;
    case 'sub_session_task_changed':
      return isRecord(event.data) && isNonEmptyString(event.data['sessionId'])
        ? (event as DaemonSubSessionTaskChangedEvent)
        : undefined;
    case MID_TURN_MESSAGE_INJECTED_EVENT: {
      // 【補足】この種別だけは検証だけでなく data を正規化（新旧デーモンの形の違いを吸収）した
      // 新しいオブジェクトに差し替えて返す。
      const data = asMidTurnMessageInjectedData(event.data);
      return data
        ? ({ ...event, data } as DaemonMidTurnMessageInjectedEvent)
        : undefined;
    }
    case PENDING_PROMPT_ADDED_EVENT:
      return isPendingPromptAddedData(event.data)
        ? (event as DaemonPendingPromptAddedEvent)
        : undefined;
    case PENDING_PROMPT_STARTED_EVENT:
      return isPendingPromptStartedData(event.data)
        ? (event as DaemonPendingPromptStartedEvent)
        : undefined;
    case PENDING_PROMPT_COMPLETED_EVENT:
      return isPendingPromptCompletedData(event.data)
        ? (event as DaemonPendingPromptCompletedEvent)
        : undefined;
    case 'client_evicted':
      return isClientEvictedData(event.data)
        ? (event as DaemonClientEvictedEvent)
        : undefined;
    case 'slow_client_warning':
      return isSlowClientWarningData(event.data)
        ? (event as DaemonSlowClientWarningEvent)
        : undefined;
    case 'stream_error':
      return isStreamErrorData(event.data)
        ? (event as DaemonStreamErrorEvent)
        : undefined;
    case 'state_resync_required':
      return isStateResyncRequiredData(event.data)
        ? (event as DaemonStateResyncRequiredEvent)
        : undefined;
    case 'history_truncated':
      return isHistoryTruncatedData(event.data)
        ? (event as DaemonHistoryTruncatedEvent)
        : undefined;
    case 'mcp_budget_warning':
      return isMcpBudgetWarningData(event.data)
        ? (event as DaemonMcpBudgetWarningEvent)
        : undefined;
    case 'mcp_child_refused_batch':
      return isMcpChildRefusedBatchData(event.data)
        ? (event as DaemonMcpChildRefusedBatchEvent)
        : undefined;
    case 'memory_changed':
      return isMemoryChangedData(event.data)
        ? (event as DaemonMemoryChangedEvent)
        : undefined;
    case 'agent_changed':
      return isAgentChangedData(event.data)
        ? (event as DaemonAgentChangedEvent)
        : undefined;
    case 'auth_device_flow_started':
      return isAuthDeviceFlowStartedData(event.data)
        ? (event as DaemonAuthDeviceFlowStartedEvent)
        : undefined;
    case 'auth_device_flow_throttled':
      return isAuthDeviceFlowThrottledData(event.data)
        ? (event as DaemonAuthDeviceFlowThrottledEvent)
        : undefined;
    case 'auth_device_flow_authorized':
      return isAuthDeviceFlowAuthorizedData(event.data)
        ? (event as DaemonAuthDeviceFlowAuthorizedEvent)
        : undefined;
    case 'auth_device_flow_failed':
      return isAuthDeviceFlowFailedData(event.data)
        ? (event as DaemonAuthDeviceFlowFailedEvent)
        : undefined;
    case 'auth_device_flow_cancelled':
      return isAuthDeviceFlowCancelledData(event.data)
        ? (event as DaemonAuthDeviceFlowCancelledEvent)
        : undefined;
    case 'approval_mode_changed':
      return isApprovalModeChangedData(event.data)
        ? (event as DaemonApprovalModeChangedEvent)
        : undefined;
    case 'tool_toggled':
      return isToolToggledData(event.data)
        ? (event as DaemonToolToggledEvent)
        : undefined;
    case 'settings_changed':
      return isSettingsChangedData(event.data)
        ? (event as DaemonSettingsChangedEvent)
        : undefined;
    case 'trust_change_requested':
      return isTrustChangeRequestedData(event.data)
        ? (event as DaemonTrustChangeRequestedEvent)
        : undefined;
    case 'workspace_initialized':
      return isWorkspaceInitializedData(event.data)
        ? (event as DaemonWorkspaceInitializedEvent)
        : undefined;
    case 'github_setup_completed':
      return isGithubSetupCompletedData(event.data)
        ? (event as DaemonGithubSetupCompletedEvent)
        : undefined;
    case 'mcp_server_restarted':
      return isMcpServerRestartedData(event.data)
        ? (event as DaemonMcpServerRestartedEvent)
        : undefined;
    case 'mcp_server_restart_refused':
      return isMcpServerRestartRefusedData(event.data)
        ? (event as DaemonMcpServerRestartRefusedEvent)
        : undefined;
    case 'mcp_server_changed':
      return isMcpServerChangedData(event.data)
        ? (event as DaemonMcpServerChangedEvent)
        : undefined;
    case 'settings_reloaded':
      return event.data != null && typeof event.data === 'object'
        ? (event as DaemonSettingsReloadedEvent)
        : undefined;
    case 'followup_suggestion':
      return isFollowupSuggestionData(event.data)
        ? (event as DaemonFollowupSuggestionEvent)
        : undefined;
    case 'mod_log':
      return isModLogData(event.data)
        ? (event as DaemonModLogEvent)
        : undefined;
    case 'channel_delivery_result':
      return isChannelDeliveryResultData(event.data)
        ? (event as DaemonChannelDeliveryResultEvent)
        : undefined;
    case 'mcp_server_added':
      return isMcpServerAddedData(event.data)
        ? (event as DaemonMcpServerAddedEvent)
        : undefined;
    case 'mcp_server_removed':
      return isMcpServerRemovedData(event.data)
        ? (event as DaemonMcpServerRemovedEvent)
        : undefined;
    case 'extensions_changed':
      return isExtensionsChangedData(event.data)
        ? (event as DaemonExtensionsChangedEvent)
        : undefined;
    case 'turn_complete':
      return isTurnCompleteData(event.data)
        ? (event as DaemonTurnCompleteEvent)
        : undefined;
    case 'turn_error':
      return isTurnErrorData(event.data)
        ? (event as DaemonTurnErrorEvent)
        : undefined;
    case 'session_messages_deleted':
      return isSessionMessagesDeletedData(event.data)
        ? (event as DaemonSessionMessagesDeletedEvent)
        : undefined;
    case 'session_rewound':
      return isSessionRewoundData(event.data)
        ? (event as DaemonSessionRewoundEvent)
        : undefined;
    case 'session_snapshot':
      return isSessionSnapshotData(event.data)
        ? (event as DaemonSessionSnapshotEvent)
        : undefined;
    case 'session_branched':
      return isSessionBranchedData(event.data)
        ? (event as DaemonSessionBranchedEvent)
        : undefined;
    default:
      return undefined;
  }
}

function isSessionMessagesDeletedData(
  value: unknown,
): value is DaemonSessionMessagesDeletedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    Array.isArray(value['deletedGroupIds']) &&
    value['deletedGroupIds'].every((id) => typeof id === 'string') &&
    Array.isArray(value['deletedPromptIds']) &&
    value['deletedPromptIds'].every((id) => typeof id === 'string')
  );
}

// 【補足】session_rewound の data 検証。replay（巻き戻し後に再生するイベント列）がある場合は
// 各要素について次を確認する: プロトコル版 v === 1、type が空でない、入れ子で
// session_rewound を含まない（無限再帰の防止）、data を持つ、そして data.sessionId が
// あればこのセッションのもの（他セッションのイベント混入を防ぐ）。例外として、
// 永続化された（persisted: true）approval_mode_changed はワークスペース設定の変更なので
// 別セッション id でも許す。
function isSessionRewoundData(
  value: unknown,
): value is DaemonSessionRewoundData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    isFiniteNumber(value['targetTurnIndex']) &&
    (value['replay'] === undefined ||
      (Array.isArray(value['replay']) &&
        value['replay'].every(
          (event) =>
            isRecord(event) &&
            event['v'] === 1 &&
            isNonEmptyString(event['type']) &&
            event['type'] !== 'session_rewound' &&
            'data' in event &&
            (!isRecord(event['data']) ||
              event['data']['sessionId'] === undefined ||
              event['data']['sessionId'] === value['sessionId'] ||
              (event['type'] === 'approval_mode_changed' &&
                event['data']['persisted'] === true)),
        ))) &&
    Array.isArray(value['filesChanged']) &&
    Array.isArray(value['filesFailed'])
  );
}

// 【補足】セッション用リデューサー本体。現在の状態とイベント 1 件を受け取り、新しい状態を返す。
// 元の state は変更しない（スプレッド構文 `{ ...base, x: 1 }` で新しいオブジェクトを作る）。
// 処理の流れ:
// 1. まず lastEventId を進めた base を作る（どの分岐でも id は必ず進む）。
// 2. asKnownDaemonEvent() で検証。未知の type はそのまま base を返し、既知だが形が不正なら
//    unrecognizedKnownEventCount を増やす。
// 3. awaitingResync 中は RESYNC_PASSTHROUGH_TYPES 以外を読み飛ばす。
// 4. それ以外は event.type ごとの switch で、対応する状態項目を更新する。
// 呼び出し元: reduceDaemonSessionEvents()（複数件まとめて適用）。SDK 内部では他に使われず、
// SDK 利用者（UI アダプター）向けの公開ヘルパーとして提供されている。
export function reduceDaemonSessionEvent(
  state: DaemonSessionViewState,
  rawEvent: DaemonEvent,
): DaemonSessionViewState {
  const base = advanceLastEventId(state, rawEvent.id);
  const event = asKnownDaemonEvent(rawEvent);
  if (!event) {
    if (!isKnownDaemonEventTypeName(rawEvent.type)) return base;
    return {
      ...base,
      unrecognizedKnownEventCount: base.unrecognizedKnownEventCount + 1,
      lastUnrecognizedKnownEvent: rawEvent,
    };
  }

  // When `awaitingResync` is set, the consumer's accumulated view
  // state is known stale -- the daemon's ring evicted events between
  // the consumer's last delivered id and reconnect. Auto-skip
  // non-terminal delta events (still advance `lastEventId` via
  // `base`) so the consumer doesn't render against stale state.
  // Terminal lifecycle events still apply -- they're critical
  // end-of-stream signals that don't depend on prior state. The
  // flag clears when the consumer calls `loadSession` and
  // reconstructs view state via `createDaemonSessionViewState`.
  //
  // 日本語
  // `awaitingResync` が立っているとき、利用者が蓄積した表示状態は古いと分かっている —
  // 利用者が最後に受け取った id から再接続までの間のイベントを、デーモンのリングが
  // 追い出してしまった。古い状態で描画しないよう、終端以外の差分イベントは自動的に
  // 読み飛ばす（`lastEventId` は `base` で進める）。終端のライフサイクルイベントは、以前の
  // 状態に依存しない重要なストリーム終了の合図なので引き続き適用する。このフラグは、
  // 利用者が `loadSession` を呼んで `createDaemonSessionViewState` で表示状態を作り直すと解除される。
  if (base.awaitingResync && !RESYNC_PASSTHROUGH_TYPES.has(event.type)) {
    return base;
  }

  switch (event.type) {
    case 'session_update':
      return {
        ...base,
        // ACP SessionNotification carries sessionId at the top level today;
        // keep this aligned with httpAcpBridge's emission shape.
        // 現在の ACP の SessionNotification は sessionId を最上位に持つ。
        // httpAcpBridge が送る形と揃えておくこと。
        sessionId: getString(event.data, 'sessionId') ?? base.sessionId,
        lastSessionUpdate: event.data,
      };
    case 'permission_request': {
      // 【補足】新しい要求で、保留中の件数が上限（MAX_PENDING_PER_SESSION）に達していたら
      // 保存せずに捨てて件数だけ数える。同じ requestId の再送（再生など）は上書きで受け付ける。
      // `[event.data.requestId]: ...` は計算されたプロパティ名（computed property）で、
      // 変数の値をキーにしたエントリを追加する。
      const isExistingRequest = event.data.requestId in base.pendingPermissions;
      if (
        !isExistingRequest &&
        Object.keys(base.pendingPermissions).length >= MAX_PENDING_PER_SESSION
      ) {
        return {
          ...base,
          droppedPermissionRequestCount: base.droppedPermissionRequestCount + 1,
          lastDroppedPermissionRequestId: event.data.requestId,
        };
      }
      return {
        ...base,
        sessionId: event.data.sessionId,
        pendingPermissions: {
          ...base.pendingPermissions,
          [event.data.requestId]: clonePermissionRequestData(event.data),
        },
      };
    }
    case 'permission_resolved': {
      // Even on the unmatched path (SDK reconnected mid-permission
      // and missed `permission_request`), clear any orphan progress
      // entry that a `permission_partial_vote` may have left behind.
      // Otherwise `permissionVoteProgress[requestId]` persists until
      // session end. The matched path also clears it (below).
      // 対応する要求が無い経路（権限要求の途中で SDK が再接続して `permission_request` を
      // 取りこぼした場合）でも、`permission_partial_vote` が残したかもしれない孤立した
      // 進捗エントリを消す。そうしないと `permissionVoteProgress[requestId]` がセッション終了まで
      // 残り続ける。対応する要求がある経路でも（下で）同様に消す。
      const permissionVoteProgress = { ...base.permissionVoteProgress };
      delete permissionVoteProgress[event.data.requestId];
      if (!(event.data.requestId in base.pendingPermissions)) {
        return {
          ...base,
          permissionVoteProgress,
          unmatchedPermissionResolutionCount:
            base.unmatchedPermissionResolutionCount + 1,
          lastUnmatchedPermissionResolutionId: event.data.requestId,
        };
      }
      const pendingPermissions = { ...base.pendingPermissions };
      delete pendingPermissions[event.data.requestId];
      return { ...base, pendingPermissions, permissionVoteProgress };
    }
    case 'permission_already_resolved': {
      // Same as permission_resolved: unconditionally clear any orphan
      // progress entry on the unmatched / matched paths.
      // permission_resolved と同じ: 対応する要求の有無にかかわらず、孤立した進捗エントリを無条件に消す。
      const permissionVoteProgress = { ...base.permissionVoteProgress };
      delete permissionVoteProgress[event.data.requestId];
      if (!(event.data.requestId in base.pendingPermissions)) {
        return {
          ...base,
          permissionVoteProgress,
          unmatchedPermissionResolutionCount:
            base.unmatchedPermissionResolutionCount + 1,
          lastUnmatchedPermissionResolutionId: event.data.requestId,
        };
      }
      const pendingPermissions = { ...base.pendingPermissions };
      delete pendingPermissions[event.data.requestId];
      return { ...base, pendingPermissions, permissionVoteProgress };
    }
    case 'permission_partial_vote': {
      // Accumulate consensus vote progress. If the requestId isn't in
      // `pendingPermissions` (race / replay misalignment because the
      // SDK reconnected mid-permission and missed
      // `permission_request`), still record progress here. Both
      // `permission_resolved` and `permission_already_resolved`
      // reducer cases above unconditionally clear any orphan
      // `permissionVoteProgress` entry, so a missed-request reconnect
      // is recovered as soon as the corresponding resolution frame
      // arrives.
      //
      // Stamp the envelope's `originatorClientId` (prompt originator)
      // onto the stored data so view-state consumers can attribute
      // the partial vote to the prompting client. Mirrors the
      // `mergeOriginator` pattern used by approval-mode / tool-toggle
      // / workspace-init / mcp-restart reducer cases.
      //
      // 日本語
      // 合議の投票進捗を蓄積する。requestId が `pendingPermissions` に無い場合（SDK が権限要求の
      // 途中で再接続して `permission_request` を取りこぼしたことによる競合/再生のずれ）でも、
      // ここに進捗を記録する。上の `permission_resolved` と `permission_already_resolved` の
      // 両ケースが孤立した `permissionVoteProgress` エントリを無条件に消すので、要求を
      // 取りこぼした再接続も、対応する解決フレームが届き次第回復する。
      //
      // エンベロープの `originatorClientId`（プロンプト発信者）を保存する data に書き込み、
      // 表示状態の利用者が途中投票をプロンプト発信クライアントに結び付けられるようにする。
      // approval-mode / tool-toggle / workspace-init / mcp-restart の各ケースで使っている
      // `mergeOriginator` のパターンと同じ。
      return {
        ...base,
        permissionVoteProgress: {
          ...base.permissionVoteProgress,
          [event.data.requestId]: mergeOriginator(event.data, event),
        },
      };
    }
    case 'permission_forbidden': {
      // Append to bounded history and bump count. Same
      // mergeOriginator treatment as the partial-vote case above.
      // `event.data` carries the BLOCKED voter's clientId; the
      // envelope's `originatorClientId` carries the prompt originator.
      // Both are useful -- consumers reading view state need the
      // prompt originator without having to keep the original event
      // around.
      // 上限付きの履歴に追加し、件数を増やす。上の途中投票ケースと同じく mergeOriginator を
      // 適用する。`event.data` は *拒否された* 投票者の clientId を持ち、エンベロープの
      // `originatorClientId` はプロンプト発信者を持つ。両方とも有用 — 表示状態を読む利用者は、
      // 元のイベントを保持しなくてもプロンプト発信者を知る必要がある。
      // 【補足】slice() でコピーしてから push し、上限を超えた分は shift() で先頭（最古）から捨てる。
      const next = base.forbiddenVotes.slice();
      next.push(mergeOriginator(event.data, event));
      while (next.length > MAX_FORBIDDEN_VOTES_PER_SESSION) {
        next.shift();
      }
      return {
        ...base,
        forbiddenVotes: next,
        forbiddenVoteCount: base.forbiddenVoteCount + 1,
      };
    }
    case 'model_switched':
      return {
        ...base,
        sessionId: event.data.sessionId,
        currentModelId: event.data.modelId || undefined,
        lastModelSwitchFailure: undefined,
      };
    case 'model_switch_failed':
      return {
        ...base,
        sessionId: event.data.sessionId,
        lastModelSwitchFailure: event.data,
      };
    case 'session_died':
      // 【補足】終端イベント: alive を false にし、保留中の権限要求や投票状態を全て破棄する。
      // chooseTerminalEvent() は既に終端イベントがある場合にどちらを残すかを決める。
      return {
        ...base,
        sessionId: event.data.sessionId,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        pendingPermissions: {},
        permissionVoteProgress: {},
        // Terminal events must also drop `forbiddenVotes` history so
        // adapters reading view state for a dead session don't render
        // stale rejection data.
        // 終端イベントでは `forbiddenVotes` の履歴も捨てる。死んだセッションの表示状態を
        // 読むアダプターが古い拒否情報を描画しないようにするため。
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'session_closed':
      return {
        ...base,
        sessionId: event.data.sessionId,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        pendingPermissions: {},
        permissionVoteProgress: {},
        // See session_died: clear forbiddenVotes on terminal events.
        // session_died を参照: 終端イベントでは forbiddenVotes を消す。
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'session_metadata_updated':
      return {
        ...base,
        sessionId: event.data.sessionId,
        displayName: event.data.displayName,
      };
    case 'client_evicted':
      return {
        ...base,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        pendingPermissions: {},
        permissionVoteProgress: {},
        // See session_died: clear forbiddenVotes on terminal events.
        // session_died を参照: 終端イベントでは forbiddenVotes を消す。
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'slow_client_warning':
      // Non-terminal: warning precedes eviction but doesn't close
      // the stream on its own. Count + capture the latest snapshot
      // so adapters can render lag UI (or pre-emptively detach).
      // `alive` and `pendingPermissions` are unchanged.
      // 終端ではない: 警告は追い出しの前触れだが、それ自体はストリームを閉じない。件数を数え
      // 最新のスナップショットを保存して、アダプターが遅延の UI を出せる（または先回りして
      // 切断できる）ようにする。`alive` と `pendingPermissions` は変えない。
      return {
        ...base,
        slowClientWarningCount: base.slowClientWarningCount + 1,
        lastSlowClientWarning: event.data,
      };
    case 'stream_error':
      return {
        ...base,
        alive: false,
        terminalEvent: chooseTerminalEvent(base.terminalEvent, event),
        streamError: event.data,
        pendingPermissions: {},
        permissionVoteProgress: {},
        // See session_died: clear forbiddenVotes on terminal events.
        // session_died を参照: 終端イベントでは forbiddenVotes を消す。
        forbiddenVotes: [],
        forbiddenVoteCount: 0,
      };
    case 'state_resync_required':
      // Mark the accumulated
      // view state as stale; subsequent non-terminal deltas are
      // auto-skipped at the top-of-reducer gate above until consumer
      // recovery via `loadSession` + `createDaemonSessionViewState`.
      // `alive` and `terminalEvent` are NOT touched — the stream is
      // still healthy; only the consumer's local accumulation is
      // suspect. `pendingPermissions` is intentionally preserved
      // (cleared by `loadSession`-driven recovery, not by the
      // resync signal itself) so we don't synthesize a no-op
      // "permission no longer pending" state transition while the
      // consumer is still figuring out what's real.
      // 蓄積した表示状態を古いものとして印を付ける。以降の終端以外の差分は、利用者が
      // `loadSession` + `createDaemonSessionViewState` で復旧するまで、リデューサー冒頭の
      // 関門で自動的に読み飛ばされる。`alive` と `terminalEvent` は触らない — ストリーム自体は
      // 健全で、疑わしいのは利用者側の蓄積だけだから。`pendingPermissions` も意図的に残す
      // （消すのは再同期シグナルではなく `loadSession` による復旧）。利用者が何が本当かを
      // 確かめている最中に、「権限要求はもう保留中でない」という意味のない状態遷移を
      // 作り出さないようにするため。
      return {
        ...base,
        awaitingResync: true,
        resyncRequiredCount: base.resyncRequiredCount + 1,
        lastResyncRequired: event.data,
      };
    case 'history_truncated':
      return {
        ...base,
        historyTruncatedCount: base.historyTruncatedCount + 1,
        lastHistoryTruncated: event.data,
      };
    case 'mcp_budget_warning':
      // Non-terminal: budget pressure is a status signal, not a stream
      // close. Count + capture latest so adapters can render
      // "MCP pressure" UI; `alive` and `pendingPermissions` unchanged.
      // 終端ではない: 予算の逼迫は状態の合図であってストリームの終了ではない。件数を数え
      // 最新を保存して、アダプターが「MCP 逼迫」の UI を出せるようにする。
      // `alive` と `pendingPermissions` は変えない。
      return {
        ...base,
        mcpBudgetWarningCount: base.mcpBudgetWarningCount + 1,
        lastMcpBudgetWarning: event.data,
      };
    case 'mcp_child_refused_batch':
      // Non-terminal: refusals are operator-actionable signals (raise
      // budget / drop servers), not stream lifecycle events. The
      // session keeps running with a smaller MCP fleet.
      // 終端ではない: 拒否は運用者が対処できる合図（予算を上げる / サーバーを減らす）であり、
      // ストリームのライフサイクルイベントではない。セッションは少ない MCP サーバー群で動き続ける。
      return {
        ...base,
        mcpChildRefusedBatchCount: base.mcpChildRefusedBatchCount + 1,
        lastMcpChildRefusedBatch: event.data,
      };
    case 'memory_changed':
      // Non-terminal: adapters render a "memory just changed" hint and
      // re-fetch `GET /workspace/memory` to get the canonical state. We
      // don't append to a list — the latest event is enough since the
      // route's read-after-write contract is the source of truth.
      // 終端ではない: アダプターは「メモリが変わった」というヒントを出し、
      // `GET /workspace/memory` を取り直して正式な状態を得る。リストには追加しない —
      // ルートの read-after-write の保証が正なので、最新のイベントだけで十分。
      return {
        ...base,
        lastWorkspaceMutation: event.data,
        lastWorkspaceMutationType: 'memory_changed',
      };
    case 'agent_changed':
      // Same shape as `memory_changed` — non-terminal hint that
      // triggers a `GET /workspace/agents` re-fetch.
      // `memory_changed` と同じ形 — `GET /workspace/agents` の取り直しを促す、終端でないヒント。
      return {
        ...base,
        lastWorkspaceMutation: event.data,
        lastWorkspaceMutationType: 'agent_changed',
      };
    // Auth device-flow events are workspace-scoped; the session reducer
    // is a no-op (consume `lastEventId` via `base` and otherwise pass
    // state through). Workspace-level state lives in `DaemonAuthState`
    // and is projected by `reduceDaemonAuthEvent`.
    // 認証デバイスフローのイベントはワークスペース単位なので、セッション用リデューサーは
    // 何もしない（`base` で `lastEventId` だけ進め、他はそのまま通す）。ワークスペース単位の
    // 状態は `DaemonAuthState` にあり、`reduceDaemonAuthEvent` が反映する。
    case 'auth_device_flow_started':
    case 'auth_device_flow_throttled':
    case 'auth_device_flow_authorized':
    case 'auth_device_flow_failed':
    case 'auth_device_flow_cancelled':
      return base;
    // For the 5 mutation events, copy `event.originatorClientId`
    // (envelope-level) into the stored snapshot. Without this,
    // consumers reading `lastApprovalModeChange` / `lastToolToggle` /
    // `lastWorkspaceInit` / `lastMcpRestart{,Refused}` cannot tell
    // whether the mutation originated from themselves -- even though
    // the raw event carried that information at the envelope level.
    // `mergeOriginator` preserves any pre-existing
    // `data.originatorClientId` (which the daemon does NOT currently
    // populate, but the field exists on the Data interfaces) and falls
    // back to the envelope.
    // 5 つの変更系イベントでは、エンベロープの `event.originatorClientId` を保存する
    // スナップショットにコピーする。これが無いと、`lastApprovalModeChange` / `lastToolToggle` /
    // `lastWorkspaceInit` / `lastMcpRestart{,Refused}` を読む利用者は、その変更が自分自身から
    // 来たものかを判別できない — 生のイベントはエンベロープにその情報を持っていたにもかかわらず。
    // `mergeOriginator` は既存の `data.originatorClientId`（デーモンは現在は入れないが、
    // Data インターフェースには項目がある）を優先し、無ければエンベロープの値を使う。
    case 'approval_mode_changed':
      return {
        ...base,
        approvalMode: event.data.next,
        planExecutionMode:
          event.data.next === 'plan' ? event.data.planExecutionMode : undefined,
        approvalModeChangedCount: base.approvalModeChangedCount + 1,
        lastApprovalModeChange: mergeOriginator(event.data, event),
      };
    case 'tool_toggled':
      return {
        ...base,
        toolToggleCount: base.toolToggleCount + 1,
        lastToolToggle: mergeOriginator(event.data, event),
      };
    case 'settings_changed':
      return base;
    case 'trust_change_requested':
      return base;
    case 'workspace_initialized':
      // Workspace-scoped fan-out. Non-terminal — just records that a
      // QWEN.md scaffold was performed.
      // ワークスペース単位の配信。終端ではない — QWEN.md の雛形作成が行われたことを記録するだけ。
      return {
        ...base,
        workspaceInitCount: base.workspaceInitCount + 1,
        lastWorkspaceInit: mergeOriginator(event.data, event),
      };
    case 'github_setup_completed':
      return base;
    case 'mcp_server_restarted':
      return {
        ...base,
        mcpRestartCount: base.mcpRestartCount + 1,
        lastMcpRestart: mergeOriginator(event.data, event),
      };
    case 'mcp_server_restart_refused':
      return {
        ...base,
        mcpRestartRefusedCount: base.mcpRestartRefusedCount + 1,
        lastMcpRestartRefused: mergeOriginator(event.data, event),
      };
    case 'followup_suggestion':
      // Daemon assist push: latest suggestion replaces any prior one
      // for this session. Best-effort UX hint — non-terminal,
      // doesn't touch `alive` / `pendingPermissions`. Clients
      // self-invalidate on next sendPrompt (no wire round-trip), so
      // we don't emit "cleared" events on prompt boundaries.
      // デーモンからのアシスト通知: このセッションの以前の候補を最新のもので置き換える。
      // ベストエフォートの UX ヒント — 終端ではなく `alive` / `pendingPermissions` も触らない。
      // クライアントは次の sendPrompt で自ら無効化する（ワイヤの往復なし）ので、プロンプトの
      // 区切りで「消去」イベントは送らない。
      return {
        ...base,
        lastFollowupSuggestion: event.data,
      };
    case 'turn_complete':
      return {
        ...base,
        lastTurnComplete: event.data,
      };
    case 'turn_error':
      return {
        ...base,
        lastTurnError: event.data,
      };
    // `mid_turn_message_injected` is a transient UX signal (the browser dedupes
    // its own pending queue); like these mcp/settings notices it carries no
    // reduced session-view state.
    // `mid_turn_message_injected` は一時的な UX 上の合図（ブラウザが自分の保留キューで
    // 重複排除する）。これらの mcp/設定系の通知と同様、セッション表示状態に反映する情報は無い。
    // 【補足】以下の case はすべて状態を変えず base（lastEventId だけ進めたもの）を返す。
    case 'session_messages_deleted':
    case 'mcp_server_added':
    case 'mcp_server_removed':
    case 'mcp_server_changed':
    case 'settings_reloaded':
    case 'extensions_changed':
    case 'artifact_changed':
    case 'source_changed':
    case 'sub_session_task_changed':
    case MID_TURN_MESSAGE_INJECTED_EVENT:
    case PENDING_PROMPT_ADDED_EVENT:
    case PENDING_PROMPT_STARTED_EVENT:
    case PENDING_PROMPT_COMPLETED_EVENT:
    case 'channel_delivery_result':
      return base;
    case 'session_rewound':
      return {
        ...base,
        rewindCount: base.rewindCount + 1,
        lastRewind: mergeOriginator(event.data, event),
      };
    case 'session_snapshot':
      // 【補足】`...(cond ? { x } : {})` は「条件を満たすときだけプロパティを上書きする」
      // スプレッドのイディオム。スナップショットで null/undefined の項目は既存の値を残す。
      return {
        ...base,
        sessionId: event.data.sessionId,
        ...(event.data.currentModelId != null
          ? { currentModelId: event.data.currentModelId }
          : {}),
        ...(event.data.currentApprovalMode != null
          ? {
              approvalMode: event.data.currentApprovalMode,
              planExecutionMode:
                event.data.currentApprovalMode === 'plan'
                  ? event.data.planExecutionMode
                  : undefined,
            }
          : {}),
        ...(event.data.recordingDegraded !== undefined
          ? { recordingDegraded: event.data.recordingDegraded }
          : {}),
      };
    case 'session_recording_degraded':
      return {
        ...base,
        sessionId: event.data.sessionId,
        recordingDegraded: true,
      };
    case 'session_branched':
      return {
        ...base,
        lastBranch: mergeOriginator(event.data, event),
      };
    case 'mod_log':
      // A transcript line, drawn from the transcript; no view state.
      // トランスクリプト（会話記録）に描かれる 1 行であり、表示状態は持たない。
      return base;
    default: {
      // 【補足】網羅性チェック（exhaustiveness check）。全ての case を処理していれば、
      // ここに来る event の型は never（ありえない型）になる。KnownDaemonEvent に新しい
      // 種別を追加して case を書き忘れると、ここがコンパイルエラーになって気付ける。
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

// 【補足】イベント列をまとめて順に適用する便利関数（Java の Stream.reduce に相当）。
// 再生（replay）されたイベントの一括適用やテストで使う。
export function reduceDaemonSessionEvents(
  events: Iterable<DaemonEvent>,
  initialState: DaemonSessionViewState = createDaemonSessionViewState(),
): DaemonSessionViewState {
  let state = initialState;
  for (const event of events) state = reduceDaemonSessionEvent(state, event);
  return state;
}

/** Workspace-scoped auth device-flow state. One entry per provider;
 *  the registry's per-provider singleton constraint is reflected here so
 *  adapters can render `state.flows[providerId]` without worrying about
 *  concurrent flows for the same provider.
 *  （ワークスペース単位の認証デバイスフローの状態。プロバイダーごとに 1 エントリ。
 *  デーモン側の登録表が「プロバイダーごとに同時に 1 フロー」という制約を持つことを
 *  ここにも反映しているので、アダプターは同じプロバイダーの並行フローを気にせず
 *  `state.flows[providerId]` を描画できる） */
export interface DaemonDeviceFlowReducerState {
  deviceFlowId: string;
  status: DaemonAuthDeviceFlowStatus;
  errorKind?: DaemonAuthDeviceFlowErrorKind;
  hint?: string;
  /** Most recent `intervalMs` reported by `auth_device_flow_throttled`. （`auth_device_flow_throttled` が報告した直近の `intervalMs`） */
  intervalMs?: number;
  /** Most recent SSE event id observed for this flow (NOT a wall-clock
   *  timestamp). Used as a monotonic counter so out-of-order delivery
   *  doesn't let a stale frame overwrite a newer one. `undefined` if
   *  the underlying envelope omitted `id` (synthetic / SDK-internal
   *  frames). Typed as `number | undefined` rather than defaulting to
   *  0 because the daemon-side EventBus assigns ids >= 1, so `0` has
   *  no meaning in real traffic and would break the monotonic gate for
   *  synthetic frames. The gate already short-circuits on
   *  `existing.lastSeenEventId !== undefined`, so undefined is safe.
   *  （このフローについて最後に観測した SSE のイベント id（実時刻のタイムスタンプでは *ない*）。
   *  単調増加のカウンタとして使い、順序が入れ替わって届いた古いフレームが新しいものを
   *  上書きしないようにする。元のエンベロープに `id` が無い場合（合成 / SDK 内部のフレーム）は
   *  `undefined`。0 を既定値にせず `number | undefined` にしているのは、デーモン側の
   *  EventBus が 1 以上の id を振るため実際の通信で `0` は意味を持たず、合成フレームに対する
   *  単調性の判定を壊してしまうから。判定は既に `existing.lastSeenEventId !== undefined` で
   *  短絡しているので、undefined でも安全） */
  lastSeenEventId: number | undefined;
  /** Set on `authorized` to the credential's expiry, when known. （`authorized` 時に、分かっていれば認証情報の有効期限が入る） */
  authorizedExpiresAt?: number;
  /** Best-effort non-PII account label echoed from `authorized`. （`authorized` から引き写した、可能な範囲での個人情報でないアカウント表示名） */
  accountAlias?: string;
}

// 【補足】認証状態全体。`Partial<Record<K, V>>` は「キー K ごとに値 V を持つが、
// どのキーも欠けていてよい」マップ型（Java の Map<K, V> に近い）。
export interface DaemonAuthState {
  flows: Partial<
    Record<DaemonAuthDeviceFlowProviderId, DaemonDeviceFlowReducerState>
  >;
}

export function createDaemonAuthState(
  seed: Partial<DaemonAuthState> = {},
): DaemonAuthState {
  return { flows: { ...(seed.flows ?? {}) } };
}

/**
 * Apply a single auth device-flow event to a workspace-scoped auth state.
 * Non-auth events (sessions, control, lifecycle) pass through unchanged so
 * adapters can fan one event stream into both `reduceDaemonSessionEvent`
 * (per session) and `reduceDaemonAuthEvent` (workspace-wide) without
 * filtering ahead of time.
 *
 * Edge cases:
 *   - `throttled` / `authorized` / `failed` / `cancelled` for a deviceFlowId
 *     not matching the current `flows[providerId]` are dropped: by the time
 *     they arrive, that flow's terminal-grace window has already expired or
 *     the SDK has rebased onto a newer flow. Silently ignoring stale events
 *     is the correct behavior here (events are non-authoritative; the
 *     daemon's GET .../device-flow/:id is the source of truth).
 *
 * 日本語
 * 認証デバイスフローのイベント 1 件を、ワークスペース単位の認証状態に適用する。
 * 認証以外のイベント（セッション、制御、ライフサイクル）は状態を変えずに通すので、
 * アダプターは事前に振り分けることなく、1 本のイベントストリームを
 * `reduceDaemonSessionEvent`（セッション単位）と `reduceDaemonAuthEvent`（ワークスペース全体）の
 * 両方に流せる。
 *
 * 端のケース:
 *   - 現在の `flows[providerId]` と一致しない deviceFlowId に対する `throttled` /
 *     `authorized` / `failed` / `cancelled` は捨てる: それらが届いた時点で、そのフローの
 *     終了猶予期間は既に過ぎているか、SDK がより新しいフローに乗り換えている。古いイベントを
 *     黙って無視するのがここでの正しい振る舞い（イベントは正式な情報源ではなく、
 *     デーモンの GET .../device-flow/:id が正）。
 *
 * 【補足】SDK 内部では使われておらず、SDK 利用者（UI アダプター）向けの公開ヘルパー。状態遷移は
 * started → pending、throttled（ポーリング間隔更新）、authorized / failed（→ 'error'）/
 * cancelled のいずれかで終わる。
 */
export function reduceDaemonAuthEvent(
  state: DaemonAuthState,
  rawEvent: DaemonEvent,
): DaemonAuthState {
  const event = asKnownDaemonEvent(rawEvent);
  if (!event) return state;
  switch (event.type) {
    case 'auth_device_flow_started': {
      // Gate stale `started` frames the same way as the matching-flow
      // handlers. SSE reconnect with `Last-Event-ID < started.id`
      // would otherwise replay an old started for the SAME
      // deviceFlowId after the SDK reducer already advanced to a
      // terminal state, resetting the visible status to 'pending'.
      // A stale started for an OLDER flow (different deviceFlowId,
      // lower id than the current flow's lastSeenEventId) similarly
      // gets ignored.
      // 古い `started` フレームも、対応するフロー用のハンドラーと同じ方法で弾く。そうしないと
      // `Last-Event-ID < started.id` での SSE 再接続によって、SDK のリデューサーが既に終了状態に
      // 進んだ後で同じ deviceFlowId の古い started が再生され、表示状態が 'pending' に戻って
      // しまう。より *古い* フロー（deviceFlowId が異なり、現在のフローの lastSeenEventId より
      // 小さい id）の古い started も同様に無視される。
      const providerId = event.data.providerId;
      const existing = state.flows[providerId];
      if (
        existing !== undefined &&
        rawEvent.id !== undefined &&
        existing.lastSeenEventId !== undefined &&
        rawEvent.id <= existing.lastSeenEventId
      ) {
        return state;
      }
      return {
        flows: {
          ...state.flows,
          [providerId]: {
            deviceFlowId: event.data.deviceFlowId,
            status: 'pending',
            lastSeenEventId: rawEvent.id ?? existing?.lastSeenEventId,
          },
        },
      };
    }
    case 'auth_device_flow_throttled': {
      const updated = updateMatchingFlow(
        state,
        event.data.deviceFlowId,
        rawEvent.id,
        (flow) => ({
          ...flow,
          intervalMs: event.data.intervalMs,
          lastSeenEventId: rawEvent.id ?? flow.lastSeenEventId,
        }),
      );
      return updated ?? state;
    }
    case 'auth_device_flow_authorized': {
      const providerId = event.data.providerId;
      const existing = state.flows[providerId];
      if (!existing || existing.deviceFlowId !== event.data.deviceFlowId) {
        return state;
      }
      // Enforce monotonicity here too. The deviceFlowId equality
      // check above narrows to "this frame is for the current flow";
      // the id gate then refuses out-of-order replay (e.g. a delayed
      // `authorized` arriving after a more recent `failed` for the
      // same flow, which the daemon's transitionTerminal would never
      // produce but a malformed/synthetic stream could).
      // ここでも単調性を強制する。上の deviceFlowId の一致判定で「このフレームは現在のフロー
      // のもの」と絞り込んだうえで、id による判定で順序の入れ替わった再生を拒否する（例: 同じ
      // フローのより新しい `failed` の後に、遅れた `authorized` が届く場合。デーモンの
      // transitionTerminal がそうした列を作ることは無いが、不正な/合成のストリームではありうる）。
      if (
        rawEvent.id !== undefined &&
        existing.lastSeenEventId !== undefined &&
        rawEvent.id <= existing.lastSeenEventId
      ) {
        return state;
      }
      const next: DaemonDeviceFlowReducerState = {
        ...existing,
        status: 'authorized',
        authorizedExpiresAt: event.data.expiresAt,
        accountAlias: event.data.accountAlias,
        errorKind: undefined,
        lastSeenEventId: rawEvent.id ?? existing.lastSeenEventId,
      };
      return { flows: { ...state.flows, [providerId]: next } };
    }
    case 'auth_device_flow_failed': {
      // The daemon's status machine reserves 'expired' for the time-based
      // path (now >= expiresAt). Upstream RFC 8628 errors — including
      // `expired_token` — go to 'error' with `errorKind` carrying the
      // distinction. Earlier drafts collapsed `errorKind: 'expired_token'`
      // to status 'expired', which gave SDK consumers a different
      // status than the daemon's GET endpoint reported. Code-reviewer
      // P1-9 / silent-failure D2: align with daemon, surface errorKind
      // separately.
      // デーモンの状態遷移機械は 'expired' を時間経過による経路（now >= expiresAt）専用に
      // 取っておいている。`expired_token` を含む上流の RFC 8628 のエラーは 'error' になり、
      // 区別は `errorKind` で表す。以前の草案は `errorKind: 'expired_token'` を status 'expired' に
      // まとめていたため、SDK 利用者がデーモンの GET エンドポイントの報告と異なる status を
      // 受け取っていた。コードレビュー指摘 P1-9 / silent-failure D2: デーモンに合わせ、
      // errorKind を別に公開する。
      const updated = updateMatchingFlow(
        state,
        event.data.deviceFlowId,
        rawEvent.id,
        (flow) => ({
          ...flow,
          status: 'error',
          errorKind: event.data.errorKind,
          hint: event.data.hint,
          lastSeenEventId: rawEvent.id ?? flow.lastSeenEventId,
        }),
      );
      return updated ?? state;
    }
    case 'auth_device_flow_cancelled': {
      const updated = updateMatchingFlow(
        state,
        event.data.deviceFlowId,
        rawEvent.id,
        (flow) => ({
          ...flow,
          status: 'cancelled',
          lastSeenEventId: rawEvent.id ?? flow.lastSeenEventId,
        }),
      );
      return updated ?? state;
    }
    default:
      return state;
  }
}

// 【補足】認証イベント列をまとめて適用する便利関数。
export function reduceDaemonAuthEvents(
  events: Iterable<DaemonEvent>,
  initialState: DaemonAuthState = createDaemonAuthState(),
): DaemonAuthState {
  let state = initialState;
  for (const event of events) state = reduceDaemonAuthEvent(state, event);
  return state;
}

// 【補足】deviceFlowId が一致するフローを全プロバイダーから探し、patch 関数で更新した新しい
// 状態を返す。見つからなければ undefined（呼び出し側は `?? state` で元の状態を使う）。
// 古いイベント（id が lastSeenEventId 以下）なら更新せず元の state を返す。
function updateMatchingFlow(
  state: DaemonAuthState,
  deviceFlowId: string,
  rawEventId: number | undefined,
  patch: (flow: DaemonDeviceFlowReducerState) => DaemonDeviceFlowReducerState,
): DaemonAuthState | undefined {
  const entries = Object.entries(state.flows) as Array<
    [DaemonAuthDeviceFlowProviderId, DaemonDeviceFlowReducerState | undefined]
  >;
  for (const [providerId, flow] of entries) {
    if (flow && flow.deviceFlowId === deviceFlowId) {
      // Enforce the monotonicity guarantee that `lastSeenEventId`'s
      // JSDoc documents. Out-of-order delivery (SSE replay-then-live
      // mixing) could otherwise let a stale frame overwrite a newer
      // terminal state. Synthetic frames without an envelope `id`
      // (rawEventId === undefined) bypass the gate -- they originate
      // inside the SDK reducer machinery (e.g. fallback paths) and
      // aren't subject to replay ordering.
      // `lastSeenEventId` の JSDoc に書いた単調性の保証をここで強制する。そうしないと、
      // 順序の入れ替わった配信（SSE の再生とライブの混在）で、古いフレームがより新しい終了状態を
      // 上書きしうる。エンベロープの `id` が無い合成フレーム（rawEventId === undefined）は
      // 判定を素通りする — それらは SDK のリデューサーの内部（例: フォールバック経路）で
      // 生まれたもので、再生の順序の影響を受けないから。
      if (
        rawEventId !== undefined &&
        flow.lastSeenEventId !== undefined &&
        rawEventId <= flow.lastSeenEventId
      ) {
        return state;
      }
      return {
        flows: { ...state.flows, [providerId]: patch(flow) },
      };
    }
  }
  return undefined;
}

function isKnownDaemonEventTypeName(
  type: string,
): type is DaemonKnownEventType {
  return DAEMON_KNOWN_EVENT_TYPES.has(type);
}

// Session-lifecycle terminals outrank stream-local terminals in
// `terminalEvent`; they prove the underlying daemon session ended.
// `terminalEvent` では、セッションのライフサイクルの終端（session_died / session_closed）が
// ストリーム局所の終端（client_evicted / stream_error）より優先される。前者は
// デーモン側のセッション自体が終わったことを証明するから。
// 【補足】chooseTerminalEvent(): 既に終端イベントがあれば基本はそれを保持し、
// 「ストリーム局所の終端」の後に「セッション終端」が来た場合だけ置き換える。
type TerminalEvent =
  | DaemonSessionDiedEvent
  | DaemonSessionClosedEvent
  | DaemonClientEvictedEvent
  | DaemonStreamErrorEvent;

function isSessionLifecycleTerminal(type: string): boolean {
  return type === 'session_died' || type === 'session_closed';
}

function chooseTerminalEvent(
  current: TerminalEvent | undefined,
  next: TerminalEvent,
): TerminalEvent {
  if (!current) return next;
  if (
    !isSessionLifecycleTerminal(current.type) &&
    isSessionLifecycleTerminal(next.type)
  ) {
    return next;
  }
  return current;
}

// 【補足】ここから下は各イベントの data を検証する型ガード関数群（`value is X` を返す）。
// ネットワーク越しに届く JSON は信用できないため、必須項目の存在・型・値の範囲を実行時に
// 確認する。TypeScript の型は実行時には消えるので、こうした手書きの検証が必要になる
// （Java ならデシリアライズ時のバリデーションに相当）。
function isPermissionRequestData(
  value: unknown,
): value is DaemonPermissionRequestData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['requestId']) &&
    isNonEmptyString(value['sessionId']) &&
    isRecord(value['toolCall']) &&
    Array.isArray(value['options']) &&
    value['options'].every(isPermissionOption)
  );
}

function isPermissionResolvedData(
  value: unknown,
): value is DaemonPermissionResolvedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['requestId']) &&
    isPermissionOutcome(value['outcome'])
  );
}

function isPermissionAlreadyResolvedData(
  value: unknown,
): value is DaemonPermissionAlreadyResolvedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['requestId']) &&
    isNonEmptyString(value['sessionId']) &&
    isPermissionOutcome(value['outcome'])
  );
}

function isPermissionPartialVoteData(
  value: unknown,
): value is DaemonPermissionPartialVoteData {
  // Use `isFiniteNumber` (and integer + non-negative checks) for
  // tally counters so malformed frames carrying NaN / Infinity /
  // fractional values are rejected and counted via
  // `unrecognizedKnownEventCount` instead of landing in reducer state.
  // Matches the validation posture of the sibling
  // `isMcpBudgetWarningData` / `isSlowClientWarningData` helpers.
  // 集計カウンタには `isFiniteNumber`（と整数・非負の確認）を使い、NaN / Infinity /
  // 小数を含む不正なフレームを拒否して、リデューサーの状態に入れる代わりに
  // `unrecognizedKnownEventCount` で数えるようにする。兄弟の `isMcpBudgetWarningData` /
  // `isSlowClientWarningData` ヘルパーと同じ検証方針。
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['requestId']) ||
    !isNonEmptyString(value['sessionId']) ||
    !isFiniteNumber(value['votesReceived']) ||
    !isFiniteNumber(value['votesNeeded']) ||
    !isFiniteNumber(value['quorum']) ||
    !Number.isInteger(value['votesReceived']) ||
    !Number.isInteger(value['votesNeeded']) ||
    !Number.isInteger(value['quorum']) ||
    (value['votesReceived'] as number) < 0 ||
    (value['votesNeeded'] as number) < 0 ||
    (value['quorum'] as number) < 1 ||
    !isRecord(value['optionTallies'])
  ) {
    return false;
  }
  // Validate the optionTallies map values are non-negative integers.
  // optionTallies マップの値が非負の整数であることを検証する。
  for (const tally of Object.values(
    value['optionTallies'] as Record<string, unknown>,
  )) {
    if (typeof tally !== 'number' || !Number.isInteger(tally) || tally < 0) {
      return false;
    }
  }
  return true;
}

function isPermissionForbiddenData(
  value: unknown,
): value is DaemonPermissionForbiddenData {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['requestId']) ||
    !isNonEmptyString(value['sessionId'])
  ) {
    return false;
  }
  const reason = value['reason'];
  if (reason !== 'designated_mismatch' && reason !== 'remote_not_allowed') {
    return false;
  }
  // `clientId` is optional but if present must be a non-empty string.
  // `clientId` は省略可能だが、ある場合は空でない文字列でなければならない。
  const clientId = value['clientId'];
  if (
    clientId !== undefined &&
    (typeof clientId !== 'string' || clientId.length === 0)
  ) {
    return false;
  }
  return true;
}

// 【補足】modelId は通常空でない文字列。例外として、サブスクリプションのサインアウトに
// 伴う切り替え（subscriptionSignedOut: true）のときだけ空文字列を許す。
function isModelSwitchedData(value: unknown): value is DaemonModelSwitchedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    (isNonEmptyString(value['modelId']) ||
      (value['modelId'] === '' && value['subscriptionSignedOut'] === true))
  );
}

function isModelSwitchFailedData(
  value: unknown,
): value is DaemonModelSwitchFailedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['requestedModelId']) &&
    isNonEmptyString(value['error'])
  );
}

function isSessionDiedData(value: unknown): value is DaemonSessionDiedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['reason']) &&
    isOptionalNumberOrNull(value['exitCode']) &&
    isOptionalStringOrNull(value['signalCode'])
  );
}

function isSessionClosedData(value: unknown): value is DaemonSessionClosedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['reason']) &&
    isOptionalStringOrNull(value['closedBy']) &&
    isOptionalNumberOrNull(value['exitCode']) &&
    isOptionalStringOrNull(value['signalCode']) &&
    (value['cause'] === undefined || typeof value['cause'] === 'string') &&
    (value['persistenceUnconfirmed'] === undefined ||
      typeof value['persistenceUnconfirmed'] === 'boolean')
  );
}

function isSessionMetadataUpdatedData(
  value: unknown,
): value is DaemonSessionMetadataUpdatedData {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['sessionId']) ||
    !isOptionalStringOrNull(value['displayName']) ||
    (value['titleSource'] !== undefined &&
      value['titleSource'] !== 'manual' &&
      value['titleSource'] !== 'auto')
  ) {
    return false;
  }
  const prs = value['prs'];
  return (
    prs === undefined ||
    (Array.isArray(prs) && prs.every(isDaemonSessionPrInfo))
  );
}

function isArtifactChangedData(
  value: unknown,
): value is DaemonArtifactChangedData {
  if (!isRecord(value) || !isNonEmptyString(value['sessionId'])) {
    return false;
  }
  const change = value['change'];
  if (!isRecord(change) || !isNonEmptyString(change['artifactId'])) {
    return false;
  }
  return (
    isNonEmptyString(change['action']) &&
    (change['reason'] === undefined || isNonEmptyString(change['reason']))
  );
}

// 【補足】他の is〜Data と違い、真偽値ではなく「正規化した data（または undefined）」を返す。
// messageIds が messages と件数が揃っていない等の不正な場合でも、イベント全体を捨てずに
// messageIds だけを取り除いた形にして返す。
function asMidTurnMessageInjectedData(
  value: unknown,
): DaemonMidTurnMessageInjectedData | undefined {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['sessionId']) ||
    !Array.isArray(value['messages']) ||
    !value['messages'].every((message) => typeof message === 'string')
  ) {
    return undefined;
  }
  const messageIds = value['messageIds'];
  // `messageIds` is an optional enrichment: a misaligned or malformed batch is
  // dropped (mirroring `parseSidechannelMidTurnInjected`) rather than rejecting
  // the whole event, so a buggy daemon can't silently lose the injection signal.
  // `messageIds` は任意の付加情報: 件数がずれている/形が不正なバッチは、イベント全体を
  // 拒否するのではなくこの項目だけを捨てる（`parseSidechannelMidTurnInjected` と同じ扱い）。
  // バグのあるデーモンのせいで「流し込まれた」という合図そのものが黙って失われないようにするため。
  const alignedMessageIds =
    Array.isArray(messageIds) &&
    messageIds.length === value['messages'].length &&
    messageIds.every(isNonEmptyString)
      ? (messageIds as string[])
      : undefined;
  // Strip the raw `messageIds` before spreading so a malformed batch OMITS the
  // key (matching `parseSidechannelMidTurnInjected`) instead of leaving a
  // present `undefined` that breaks `'messageIds' in data` checks.
  // 展開（spread）する前に生の `messageIds` を取り除き、不正なバッチではキー自体が
  // *存在しない* ようにする（`parseSidechannelMidTurnInjected` と同じ）。値が `undefined` の
  // キーが残っていると `'messageIds' in data` の判定が true になって壊れるため。
  // 【補足】`const { messageIds: _rawMessageIds, ...rest } = obj` は分割代入（destructuring）で、
  // messageIds を別名で取り出し、残りのプロパティを rest にまとめる（rest には messageIds が含まれない）。
  const { messageIds: _rawMessageIds, ...rest } =
    value as DaemonMidTurnMessageInjectedData;
  return {
    ...rest,
    messages: value['messages'] as string[],
    ...(alignedMessageIds ? { messageIds: alignedMessageIds } : {}),
  };
}

function isPendingPromptAddedData(
  value: unknown,
): value is DaemonPendingPromptAddedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    typeof value['text'] === 'string' &&
    typeof value['queuedAt'] === 'number'
  );
}

function isPendingPromptStartedData(
  value: unknown,
): value is DaemonPendingPromptStartedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    typeof value['text'] === 'string'
  );
}

function isPendingPromptCompletedData(
  value: unknown,
): value is DaemonPendingPromptCompletedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['promptId']) &&
    (value['state'] === 'completed' || value['state'] === 'removed')
  );
}

function isClientEvictedData(value: unknown): value is DaemonClientEvictedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['reason']) &&
    isOptionalNumber(value['droppedAfter']) &&
    isOptionalNumber(value['queueSize']) &&
    isOptionalNumber(value['maxQueued']) &&
    isOptionalNumber(value['queuedBytes']) &&
    isOptionalNumber(value['maxQueuedBytes']) &&
    isOptionalNumber(value['eventBytes'])
  );
}

function isStateResyncRequiredData(
  value: unknown,
): value is DaemonStateResyncRequiredData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['reason']) &&
    isFiniteNumber(value['lastDeliveredId']) &&
    isFiniteNumber(value['earliestAvailableId'])
  );
}

function isHistoryTruncatedData(
  value: unknown,
): value is DaemonHistoryTruncatedData {
  if (
    !isRecord(value) ||
    value['reason'] !== 'replay_window_exceeded' ||
    !isFiniteNumber(value['truncatedEvents']) ||
    !isFiniteNumber(value['retainedEvents']) ||
    !isFiniteNumber(value['maxBytes']) ||
    typeof value['fullTranscriptAvailable'] !== 'boolean'
  ) {
    return false;
  }
  const truncatedTurns = value['truncatedTurns'];
  const scope = value['scope'];
  const maxEvents = value['maxEvents'];
  return (
    isNonNegativeInteger(value['truncatedEvents']) &&
    isNonNegativeInteger(value['retainedEvents']) &&
    isNonNegativeInteger(value['maxBytes']) &&
    (scope === undefined || isNonEmptyString(scope)) &&
    (maxEvents === undefined || isNonNegativeInteger(maxEvents)) &&
    (truncatedTurns === undefined || isNonNegativeInteger(truncatedTurns))
  );
}

function isSlowClientWarningData(
  value: unknown,
): value is DaemonSlowClientWarningData {
  // Mirror the sibling predicates' finite-number guard
  // (`isOptionalNumber` → `isFiniteNumber`): `typeof NaN === 'number'`
  // and `typeof Infinity === 'number'` both pass a bare `typeof`
  // check but would be schema garbage for a queue-size measurement.
  // 兄弟の判定関数と同じく有限数のガードを使う（`isOptionalNumber` → `isFiniteNumber`）:
  // `typeof NaN === 'number'` も `typeof Infinity === 'number'` も単なる `typeof` 判定は
  // 通ってしまうが、キューサイズの計測値としてはスキーマ上ゴミでしかない。
  if (!isRecord(value)) return false;
  const threshold = value['threshold'];
  return (
    isFiniteNumber(value['queueSize']) &&
    isFiniteNumber(value['maxQueued']) &&
    isFiniteNumber(value['lastEventId']) &&
    isOptionalNumber(value['queuedBytes']) &&
    isOptionalNumber(value['maxQueuedBytes']) &&
    (threshold === undefined ||
      threshold === 'frames' ||
      threshold === 'bytes' ||
      threshold === 'frames_and_bytes')
  );
}

function isStreamErrorData(value: unknown): value is DaemonStreamErrorData {
  return isRecord(value) && isNonEmptyString(value['error']);
}

function isMcpBudgetWarningData(
  value: unknown,
): value is DaemonMcpBudgetWarningData {
  // `thresholdRatio` is validated as a finite number, NOT pinned to
  // the literal `0.75`. The SDK's role here is wire-shape validation;
  // threshold semantics are owned by the daemon's
  // `MCP_BUDGET_WARN_FRACTION` constant. Pinning the literal in the
  // SDK would mean a daemon-side change to e.g. 0.80 silently routes
  // every warning through `unrecognizedKnownEventCount` -- a
  // cross-package coordination hazard with no operator-visible failure
  // mode.
  // `thresholdRatio` は有限数であることだけを検証し、リテラル `0.75` には固定しない。
  // ここでの SDK の役割はワイヤ上の形の検証であり、しきい値の意味はデーモンの
  // `MCP_BUDGET_WARN_FRACTION` 定数が所有している。SDK でリテラルを固定すると、デーモン側で
  // 例えば 0.80 に変えた途端にすべての警告が黙って `unrecognizedKnownEventCount` 行きに
  // なってしまう — 運用者から見える失敗の形が無い、パッケージ間の連携上の危険。
  return (
    isRecord(value) &&
    isFiniteNumber(value['liveCount']) &&
    isFiniteNumber(value['reservedCount']) &&
    isFiniteNumber(value['budget']) &&
    isFiniteNumber(value['thresholdRatio']) &&
    (value['mode'] === 'warn' || value['mode'] === 'enforce')
  );
}

function isMcpRefusedServerEntry(
  value: unknown,
): value is DaemonMcpRefusedServer {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['name'])) return false;
  if (value['reason'] !== 'budget_exhausted') return false;
  // Transport family must be one of the known kinds. Reject silently
  // for forward-compat: a daemon emitting an unknown transport is
  // likely speaking a newer wire than this SDK release.
  // transport の系統は既知の種類のいずれかでなければならない。前方互換のため黙って拒否する:
  // 未知の transport を送るデーモンは、この SDK のリリースより新しいワイヤ形式を
  // 話している可能性が高い。
  const transport = value['transport'];
  return (
    transport === 'stdio' ||
    transport === 'sse' ||
    transport === 'http' ||
    transport === 'websocket' ||
    transport === 'sdk' ||
    transport === 'unknown'
  );
}

function isMcpChildRefusedBatchData(
  value: unknown,
): value is DaemonMcpChildRefusedBatchData {
  return (
    isRecord(value) &&
    Array.isArray(value['refusedServers']) &&
    value['refusedServers'].every(isMcpRefusedServerEntry) &&
    isFiniteNumber(value['budget']) &&
    isFiniteNumber(value['liveCount']) &&
    isFiniteNumber(value['reservedCount']) &&
    // `mode` is a literal `'enforce'` — `warn` mode never refuses, so
    // `'warn'`-tagged refusal payloads are protocol garbage. Reject
    // them so the reducer sees the raw event under the
    // `unrecognizedKnownEventCount` branch instead of silently
    // accepting a malformed shape.
    // `mode` はリテラル `'enforce'` — `warn` モードは拒否を行わないので、`'warn'` が付いた
    // 拒否ペイロードはプロトコル上のゴミ。不正な形を黙って受け入れず、リデューサーが
    // `unrecognizedKnownEventCount` の分岐で生のイベントとして扱えるよう拒否する。
    value['mode'] === 'enforce'
  );
}

// 【補足】scope が 'managed' なら Managed メモリ形式、それ以外はファイルメモリ形式として検証する
// （DaemonMemoryChangedData の 2 種類のユニオンメンバーに対応）。
function isMemoryChangedData(value: unknown): value is DaemonMemoryChangedData {
  if (!isRecord(value)) return false;
  const scope = value['scope'];
  if (scope === 'managed') {
    const touchedScopes = value['touchedScopes'];
    return (
      isNonEmptyString(value['source']) &&
      isNonEmptyString(value['taskId']) &&
      Array.isArray(touchedScopes) &&
      touchedScopes.every((s) => s === 'user' || s === 'project')
    );
  }
  const mode = value['mode'];
  return (
    (scope === 'workspace' || scope === 'global') &&
    isNonEmptyString(value['filePath']) &&
    (mode === 'append' || mode === 'replace') &&
    isFiniteNumber(value['bytesWritten'])
  );
}

function isAgentChangedData(value: unknown): value is DaemonAgentChangedData {
  if (!isRecord(value)) return false;
  const change = value['change'];
  const level = value['level'];
  return (
    (change === 'created' || change === 'updated' || change === 'deleted') &&
    isNonEmptyString(value['name']) &&
    (level === 'project' || level === 'user')
  );
}

function isAuthDeviceFlowStartedData(
  value: unknown,
): value is DaemonAuthDeviceFlowStartedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isNonEmptyString(value['providerId']) &&
    isFiniteNumber(value['expiresAt'])
  );
}

function isAuthDeviceFlowThrottledData(
  value: unknown,
): value is DaemonAuthDeviceFlowThrottledData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isFiniteNumber(value['intervalMs'])
  );
}

function isAuthDeviceFlowAuthorizedData(
  value: unknown,
): value is DaemonAuthDeviceFlowAuthorizedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isNonEmptyString(value['providerId']) &&
    isOptionalNumber(value['expiresAt']) &&
    isOptionalStringOrNull(value['accountAlias'])
  );
}

function isAuthDeviceFlowFailedData(
  value: unknown,
): value is DaemonAuthDeviceFlowFailedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['deviceFlowId']) &&
    isAuthDeviceFlowErrorKind(value['errorKind']) &&
    isOptionalStringOrNull(value['hint'])
  );
}

function isAuthDeviceFlowCancelledData(
  value: unknown,
): value is DaemonAuthDeviceFlowCancelledData {
  return isRecord(value) && isNonEmptyString(value['deviceFlowId']);
}

function isAuthDeviceFlowErrorKind(
  value: unknown,
): value is DaemonAuthDeviceFlowErrorKind {
  // Forward-compat: accept ANY non-empty string. The earlier closed
  // allowlist would silently drop a daemon-emitted `failed` event with
  // a future errorKind (e.g. `rate_limited`) — `asKnownDaemonEvent`
  // would treat it as malformed and `reduceDaemonAuthEvent` never
  // transitions the flow's status, leaving SDK consumers stuck on
  // `pending`. The known literals still narrow
  // exhaustively in consumer `switch` statements; unknown kinds fall
  // into the `(string & {})` arm of the union for graceful handling.
  // 前方互換: 空でない文字列なら *何でも* 受け付ける。以前の閉じた許可リストだと、デーモンが
  // 将来の errorKind（例: `rate_limited`）付きで送った `failed` イベントを黙って捨ててしまう —
  // `asKnownDaemonEvent` が不正な形とみなし、`reduceDaemonAuthEvent` がフローの状態を
  // 遷移させないため、SDK 利用者は `pending` のまま取り残される。既知のリテラルは利用者の
  // `switch` 文で引き続き網羅的に絞り込め、未知の種類はユニオンの `(string & {})` 側に落ちて
  // 穏当に処理される。
  return typeof value === 'string' && value.length > 0;
}

/**
 * Mutation events carry `originatorClientId` at the SSE envelope
 * level, separate from `event.data`. Reducer snapshots store only
 * `event.data`, leaving consumers unable to tell self-originated
 * mutations apart. This helper stamps the envelope's originator onto
 * the stored snapshot, preserving any pre-existing
 * `data.originatorClientId` (which the daemon does not currently
 * populate, but the field is declared on the Data interfaces).
 *
 * 日本語
 * 変更系イベントは `originatorClientId` を `event.data` とは別に、SSE エンベロープの
 * レベルで持つ。リデューサーのスナップショットは `event.data` しか保存しないため、
 * 利用者は自分が起こした変更かどうかを区別できなくなる。このヘルパーはエンベロープの
 * 発信者を保存するスナップショットに書き込む。既存の `data.originatorClientId`
 * （デーモンは現在は入れないが、Data インターフェースには項目が宣言されている）があれば
 * それを優先する。
 *
 * 【補足】`<T extends { originatorClientId?: string }>` は「originatorClientId を持ちうる任意の型 T」
 * を受け取るジェネリクス（Java の `<T extends ...>` と同様）。戻り値も同じ T 型のまま返す。
 */
function mergeOriginator<T extends { originatorClientId?: string }>(
  data: T,
  event: { originatorClientId?: string },
): T {
  if (data.originatorClientId !== undefined) return data;
  if (event.originatorClientId === undefined) return data;
  return { ...data, originatorClientId: event.originatorClientId };
}

function isApprovalModeChangedData(
  value: unknown,
): value is DaemonApprovalModeChangedData {
  // `previous` and `next` are typed as bare strings in the public
  // shape (forward-compat for a future fifth approval-mode literal),
  // so the predicate only checks the structural envelope here.
  // `previous` と `next` は公開型では素の文字列（将来 5 つ目の承認モードのリテラルが
  // 増えても大丈夫なように）なので、ここでは構造の外形だけを確認する。
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['previous']) &&
    isNonEmptyString(value['next']) &&
    (value['planExecutionMode'] === undefined ||
      isNonEmptyString(value['planExecutionMode'])) &&
    typeof value['persisted'] === 'boolean'
  );
}

function isToolToggledData(value: unknown): value is DaemonToolToggledData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['toolName']) &&
    typeof value['enabled'] === 'boolean'
  );
}

// 【補足】settings_changed に付く「スキルの有効/無効切り替え」操作の検証。activation は
// 反映状況（applied: 反映済み、deferred: 後で反映、reconciling: 調整中、partial: 一部のみ）。
function isDaemonSkillToggleMutation(
  value: unknown,
): value is DaemonSkillToggleMutation {
  if (!isRecord(value)) return false;
  const activation = value['activation'];
  const skills = value['skills'];
  return (
    isNonEmptyString(value['id']) &&
    value['kind'] === 'skill_toggle' &&
    Array.isArray(skills) &&
    skills.length > 0 &&
    skills.every(
      (skill) =>
        isRecord(skill) &&
        isNonEmptyString(skill['name']) &&
        typeof skill['enabled'] === 'boolean',
    ) &&
    (activation === 'applied' ||
      activation === 'deferred' ||
      activation === 'reconciling' ||
      activation === 'partial') &&
    isFiniteNumber(value['sessionsRefreshed']) &&
    isFiniteNumber(value['sessionsFailed'])
  );
}

export function isSettingsChangedData(
  value: unknown,
): value is DaemonSettingsChangedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['key']) &&
    (value['scope'] === undefined || typeof value['scope'] === 'string') &&
    (value['mutation'] === undefined ||
      isDaemonSkillToggleMutation(value['mutation']))
  );
}

function isTrustChangeRequestedData(
  value: unknown,
): value is DaemonTrustChangeRequestedData {
  if (!isRecord(value)) return false;
  const desiredState = value['desiredState'];
  return (
    isNonEmptyString(value['workspaceCwd']) &&
    (desiredState === 'trusted' || desiredState === 'untrusted') &&
    (value['reason'] === undefined || typeof value['reason'] === 'string')
  );
}

function isWorkspaceInitializedData(
  value: unknown,
): value is DaemonWorkspaceInitializedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['path'])) return false;
  const action = value['action'];
  return action === 'created' || action === 'overwrote' || action === 'noop';
}

function isGithubSetupCompletedData(
  value: unknown,
): value is DaemonGithubSetupCompletedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['releaseTag'])) return false;
  if (!isNonEmptyString(value['readmeUrl'])) return false;
  if (!Array.isArray(value['workflows'])) return false;
  if (!value['workflows'].every(isGithubSetupWorkflowResult)) return false;
  if (!isGithubSetupGitignoreResult(value['gitignore'])) return false;
  return (
    Array.isArray(value['warnings']) &&
    value['warnings'].every((warning) => typeof warning === 'string')
  );
}

function isGithubSetupWorkflowResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['path'])) return false;
  const status = value['status'];
  if (status !== 'written' && status !== 'failed') return false;
  if (value['sizeBytes'] !== undefined && !isFiniteNumber(value['sizeBytes'])) {
    return false;
  }
  return value['error'] === undefined || typeof value['error'] === 'string';
}

function isGithubSetupGitignoreResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value['path'] !== '.gitignore') return false;
  const status = value['status'];
  return (
    status === 'created' ||
    status === 'updated' ||
    status === 'unchanged' ||
    status === 'failed' ||
    status === 'skipped'
  );
}

function isMcpServerRestartedData(
  value: unknown,
): value is DaemonMcpServerRestartedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['serverName']) &&
    isFiniteNumber(value['durationMs'])
  );
}

// 【補足】mcp_server_restart_refused で受け付ける reason の閉じた集合。ここに無い reason は
// 不正な形として扱われる（そのため新しい reason を追加したら SDK 側も更新が必要）。
const MCP_RESTART_REFUSED_REASONS: ReadonlySet<string> = new Set([
  'in_flight',
  'disabled',
  'budget_would_exceed',
  'authentication_required',
  // Pool-mode hard restart failure (entry's `client.connect()` or
  // rediscover threw). Carried alongside the soft-skip reasons so
  // SDK reducers maintain a single union for narrowing the event's
  // `reason` field.
  // プールモードでの再起動のハード失敗（エントリの `client.connect()` か再探索が例外を投げた）。
  // SDK のリデューサーがイベントの `reason` 項目を 1 つのユニオンで絞り込めるよう、
  // ソフトスキップの理由と並べて持つ。
  'restart_failed',
]);

function isMcpServerRestartRefusedData(
  value: unknown,
): value is DaemonMcpServerRestartRefusedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['serverName'])) return false;
  return (
    typeof value['reason'] === 'string' &&
    MCP_RESTART_REFUSED_REASONS.has(value['reason'])
  );
}

export function isModLogData(value: unknown): value is DaemonModLogData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['plugin']) &&
    typeof value['text'] === 'string'
  );
}

function isFollowupSuggestionData(
  value: unknown,
): value is DaemonFollowupSuggestionData {
  // `suggestion` must be a non-empty string — the daemon filters
  // rejected suggestions server-side and only emits when accepted,
  // so an empty suggestion on the wire is protocol garbage. Reject
  // it via the unrecognized counter rather than overwriting view
  // state with an empty suggestion.
  // `suggestion` は空でない文字列でなければならない — デーモンは却下された候補をサーバー側で
  // 除外し、採用されたときだけ送るので、ワイヤ上の空の候補はプロトコル上のゴミ。空の候補で
  // 表示状態を上書きするのではなく、未認識カウンタの経路で拒否する。
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['suggestion']) &&
    isNonEmptyString(value['promptId'])
  );
}

// Independent copy of the canonical set in acp-bridge bridgeOptions.ts;
// cross-checked by the daemonEvents test suite.
// acp-bridge の bridgeOptions.ts にある正式な集合の独立したコピー。
// daemonEvents のテストスイートで両者が一致するか照合している。
const CHANNEL_DELIVERY_ERROR_CODES: ReadonlySet<string> = new Set([
  'channel_worker_unavailable',
  'channel_delivery_timeout',
  'channel_delivery_invalid',
  'channel_delivery_rejected',
  'channel_delivery_queue_full',
  'channel_delivery_failed',
]);

// 【補足】チャネル配信結果の厳格な検証。手順:
// 1. 必須項目と status の値を確認し、許可リスト外のキーが 1 つでもあれば拒否する。
// 2. source に応じた相関情報を確認する（prompt なら promptId のみ、scheduled なら taskId と firedAt のみ）。
// 3. status が failed なら既知の code と空でない error を必須とし、それ以外では両方とも無いことを要求する。
function isChannelDeliveryResultData(
  value: unknown,
): value is DaemonChannelDeliveryResultData {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value['sessionId']) ||
    !isNonEmptyString(value['deliveryId']) ||
    (value['status'] !== 'delivered' &&
      value['status'] !== 'failed' &&
      value['status'] !== 'skipped') ||
    !Object.keys(value).every((key) =>
      [
        'sessionId',
        'deliveryId',
        'source',
        'status',
        'promptId',
        'taskId',
        'firedAt',
        'code',
        'error',
      ].includes(key),
    )
  ) {
    return false;
  }
  const correlationValid =
    (value['source'] === 'prompt' &&
      isNonEmptyString(value['promptId']) &&
      value['taskId'] === undefined &&
      value['firedAt'] === undefined) ||
    (value['source'] === 'scheduled' &&
      isNonEmptyString(value['taskId']) &&
      isFiniteNumber(value['firedAt']) &&
      value['promptId'] === undefined);
  if (!correlationValid) return false;
  if (value['status'] === 'failed') {
    return (
      typeof value['code'] === 'string' &&
      CHANNEL_DELIVERY_ERROR_CODES.has(value['code']) &&
      isNonEmptyString(value['error'])
    );
  }
  return value['code'] === undefined && value['error'] === undefined;
}

function isMcpServerAddedData(
  value: unknown,
): value is DaemonMcpServerAddedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['name'])) return false;
  if (typeof value['replaced'] !== 'boolean') return false;
  if (typeof value['shadowedSettings'] !== 'boolean') return false;
  if (!isFiniteNumber(value['toolCount'])) return false;
  if (!isNonEmptyString(value['originatorClientId'])) return false;
  // Transport family must be one of the known kinds. Reject silently
  // for forward-compat (mirrors `isMcpRefusedServerEntry`).
  // transport の系統は既知の種類のいずれかでなければならない。前方互換のため黙って拒否する
  // （`isMcpRefusedServerEntry` と同じ）。
  const transport = value['transport'];
  return (
    transport === 'stdio' ||
    transport === 'sse' ||
    transport === 'http' ||
    transport === 'websocket' ||
    transport === 'sdk' ||
    transport === 'unknown'
  );
}

function isTurnCompleteData(value: unknown): value is DaemonTurnCompleteData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['stopReason'])
  );
}

function isTurnErrorData(value: unknown): value is DaemonTurnErrorData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    isNonEmptyString(value['message'])
  );
}

function isMcpServerRemovedData(
  value: unknown,
): value is DaemonMcpServerRemovedData {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['name'])) return false;
  if (typeof value['wasShadowingSettings'] !== 'boolean') return false;
  if (!isNonEmptyString(value['originatorClientId'])) return false;
  return true;
}

function isMcpServerChangedData(
  value: unknown,
): value is DaemonMcpServerChangedData {
  if (!isRecord(value) || !isNonEmptyString(value['serverName'])) {
    return false;
  }
  return (
    value['action'] === 'approve' ||
    value['action'] === 'enable' ||
    value['action'] === 'disable' ||
    value['action'] === 'authenticate' ||
    value['action'] === 'clear-auth'
  );
}

function isExtensionsChangedData(
  value: unknown,
): value is DaemonExtensionsChangedData {
  if (!isRecord(value)) return false;
  if (typeof value['refreshed'] !== 'number') return false;
  if (typeof value['failed'] !== 'number') return false;
  if (
    value['status'] !== undefined &&
    value['status'] !== 'installed' &&
    value['status'] !== 'enabled' &&
    value['status'] !== 'disabled' &&
    value['status'] !== 'updated' &&
    value['status'] !== 'uninstalled' &&
    value['status'] !== 'failed'
  ) {
    return false;
  }
  if (value['source'] !== undefined && typeof value['source'] !== 'string') {
    return false;
  }
  if (value['name'] !== undefined && typeof value['name'] !== 'string') {
    return false;
  }
  if (value['version'] !== undefined && typeof value['version'] !== 'string') {
    return false;
  }
  if (value['error'] !== undefined && typeof value['error'] !== 'string') {
    return false;
  }
  return true;
}

function isSessionBranchedData(
  value: unknown,
): value is DaemonSessionBranchedData {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value['sourceSessionId']) &&
    isNonEmptyString(value['newSessionId']) &&
    isNonEmptyString(value['displayName'])
  );
}

function isSessionSnapshotData(
  value: unknown,
): value is DaemonSessionSnapshotData {
  // `currentModelId` / `currentApprovalMode` are `string | null` on the
  // wire. Validate the types here, not just `sessionId`: the reducer
  // propagates these into `state.currentModelId` / `state.approvalMode`
  // on a `!= null` check alone, so an unchecked non-string (e.g. `42`,
  // `{}`) would land in state and crash downstream `.trim()`-style calls.
  // `currentModelId` / `currentApprovalMode` はワイヤ上では `string | null`。`sessionId` だけで
  // なくこれらの型もここで検証する: リデューサーは `!= null` の判定だけでこれらを
  // `state.currentModelId` / `state.approvalMode` に反映するので、未検証の非文字列
  // （例: `42`、`{}`）が状態に入り込み、後段の `.trim()` のような呼び出しでクラッシュしてしまう。
  if (!isRecord(value) || !isNonEmptyString(value['sessionId'])) return false;
  const model = value['currentModelId'];
  const mode = value['currentApprovalMode'];
  const recordingDegraded = value['recordingDegraded'];
  return (
    (model === null || typeof model === 'string') &&
    (mode === null || typeof mode === 'string') &&
    (value['planExecutionMode'] === undefined ||
      isNonEmptyString(value['planExecutionMode'])) &&
    (recordingDegraded === undefined || typeof recordingDegraded === 'boolean')
  );
}

function isSessionRecordingDegradedData(
  value: unknown,
): value is DaemonSessionRecordingDegradedData {
  return (
    isRecord(value) &&
    isNonEmptyString(value['sessionId']) &&
    value['reason'] === 'write_failed'
  );
}

function isPermissionOption(value: unknown): value is DaemonPermissionOption {
  return isRecord(value) && isNonEmptyString(value['optionId']);
}

function isPermissionOutcome(value: unknown): value is PermissionOutcome {
  if (!isRecord(value)) return false;
  if (value['outcome'] === 'cancelled') return true;
  // Empty option ids are intentionally rejected even though the structural
  // type is just string; daemon permission options must be selectable.
  // 構造上の型は単なる string だが、空の選択肢 id は意図的に拒否する。
  // デーモンの権限要求の選択肢は選択可能でなければならないため。
  return value['outcome'] === 'selected' && isNonEmptyString(value['optionId']);
}

function getString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

// 【補足】以下は検証用の小さな共通ヘルパー。「Optional」は undefined を許す、「OrNull」は null も許す意味。
function isOptionalNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isOptionalNumberOrNull(value: unknown): boolean {
  return value === undefined || value === null || isFiniteNumber(value);
}

function isNonNegativeInteger(value: unknown): boolean {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isOptionalStringOrNull(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// 【補足】素のオブジェクト（JSON の {} に相当）かを判定する。配列や null、Date などクラスの
// インスタンスは除外する（プロトタイプが Object.prototype か null のものだけを許す）。
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// 【補足】イベント id があれば lastEventId を「現在値と新しい id の大きい方」に進める。
// id が無い合成イベントや、より小さい id の再生イベントでは値は変わらない（単調増加を保つ）。
// 値が変わらないときは同じ state オブジェクトを返し、不要な再描画を避ける。
function advanceLastEventId(
  state: DaemonSessionViewState,
  eventId: number | undefined,
): DaemonSessionViewState {
  if (eventId === undefined || !Number.isFinite(eventId)) return state;
  const lastEventId = Math.max(state.lastEventId ?? 0, eventId);
  if (lastEventId === state.lastEventId) return state;
  return { ...state, lastEventId };
}

// 【補足】権限要求の data を（options の各要素まで）コピーする。受信したイベントオブジェクトと
// 状態が同じ参照を共有すると、どちらかを書き換えたときに他方まで変わってしまうため。
function clonePermissionRequestData(
  data: DaemonPermissionRequestData,
): DaemonPermissionRequestData {
  return {
    ...data,
    options: data.options.map((option) => ({ ...option })),
  };
}
