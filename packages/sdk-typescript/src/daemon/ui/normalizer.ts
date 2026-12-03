/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonAuthDeviceFlowSdkErrorKind,
  DaemonAuthProviderId,
  DaemonErrorKind,
  DaemonEvent,
  DaemonSessionArtifactChange,
} from '../types.js';
import { DAEMON_ERROR_KINDS, parseDaemonBackgroundTurn } from '../types.js';
import {
  asKnownDaemonEvent,
  isModLogData,
  isSettingsChangedData,
} from '../events.js';
import type {
  DaemonAgentIdentity,
  DaemonInputSourceAnnotation,
  DaemonLoopStop,
  DaemonUiEvent,
  DaemonUiPermissionOption,
  DaemonUiToolProvenance,
  DaemonTurnUsage,
  NormalizeDaemonEventOptions,
} from './types.js';
import { DAEMON_PLAN_TOOL_CALL_ID } from './types.js';
import { createDaemonToolResultTextPreview } from './toolPreview.js';
import {
  capDetails,
  getFirstString,
  getOutputText,
  getString,
  getTextContent,
  extractContentPart,
  getFiniteNumber,
  isRecord,
  redactSensitiveFields,
  sanitizeTerminalText,
  stringifyJson,
  stringifyRedactedJson,
} from './utils.js';
import { extractToolLifecycle } from './tool-lifecycle.js';

// 【補足】このファイルの役割: daemon（qwen serve 等のサーバープロセス）から SSE で届く
// 生のイベント（DaemonEvent: type + data の「ワイヤ形式」）を、UI が扱いやすい
// 型付きの UI イベント（DaemonUiEvent）の配列に「正規化（normalize）」する変換層。
// - 入口は normalizeDaemonEvent()。1 つの生イベントから 0 件以上の UI イベントを返す
//   （表示不要なら空配列、ACP の session_update は内容に応じて複数件になることもある）。
// - 主な呼び出し元: packages/web-shell/client/daemon/session/DaemonSessionProvider.tsx、
//   packages/cli/src/commands/attach.ts、同ディレクトリの conformance.ts（適合性テスト）。
// - 後段では transcript.ts の reducer が UI イベントを会話履歴ブロックに畳み込み、
//   terminal.ts / render.ts が表示文字列にする。
// - 方針: 入力はネットワーク越しの信頼できない JSON なので、型チェックを徹底し、
//   形が崩れた（malformed）イベントは例外にせず debug イベントやスキップで吸収する。
//   秘密情報らしきフィールドは redactSensitiveFields() で伏せ字にしてから表示に回す。

/**
 * Common base fields stamped on every normalized UI event. Centralized as a
 * type alias so adding new envelope fields (e.g., `serverTimestamp` in PR-B,
 * `traceId` in future) doesn't require touching every normalizer helper.
 *
 * 日本語
 * 正規化されたすべての UI イベントに付与される共通の基本フィールド。型エイリアスに
 * 集約しておくことで、新しいエンベロープ（封筒＝メタ情報）フィールド（例: PR-B の
 * `serverTimestamp`、将来の `traceId`）を追加しても、各正規化ヘルパーを修正せずに済む。
 * 【補足】Pick<T, K> は型 T からキー K のプロパティだけを抜き出した型を作るユーティリティ型。
 */
type NormalizedEventBase = Pick<
  DaemonUiEvent,
  | 'eventId'
  | 'serverTimestamp'
  | 'sourceRecordIds'
  | 'segmentId'
  | 'promptId'
  | 'backgroundTurn'
  | 'branchRecordId'
  | 'originatorClientId'
  | 'rawEvent'
>;

// 【補足】ワイヤ上の文字列が既知の値かを O(1) で調べるための集合（Set）。
// 未知の値はそのまま UI に流さず、捨てるか汎用扱いにする。
const DAEMON_ERROR_KIND_SET = new Set<string>(DAEMON_ERROR_KINDS);
const DEVICE_FLOW_PROVIDER_SET = new Set<string>(['qwen', 'qwen-oauth']);
const MCP_RESTART_REFUSED_REASONS = new Set<string>([
  'in_flight',
  'disabled',
  'budget_would_exceed',
  'authentication_required',
]);

const MALFORMED_MEMORY_CHANGED = 'malformed memory_changed payload';
const SESSION_RECORDING_DEGRADED_MESSAGE =
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording.';

const ATTACHMENT_UNAVAILABLE_TEXT = '[Attachment is no longer available]';

// Wire close-reason tokens are internal identifiers; render known ones as
// copy and never echo an unknown token into the transcript.
// ワイヤ上のクローズ理由トークンは内部識別子である。既知のものは表示用の文言にし、
// 未知のトークンをトランスクリプトにそのまま出すことは決してしない。
const SESSION_CLOSED_REASON_COPY: Record<string, string> = {
  client_close: 'Session closed',
  last_client_detached: 'Session closed after the last client detached',
  idle_timeout: 'Session closed after idle timeout',
};

// 【補足】正規化のエントリポイント。event.type ごとに switch で分岐し、
// 対応する normalizeXxx() ヘルパーへ委譲する（Java の大きな switch 文によるディスパッチと同じ）。
// 引数 opts（NormalizeDaemonEventOptions）は、生イベントを rawEvent として残すか、
// 自クライアント ID などの文脈情報を渡すためのもの。
// 戻り値は UI イベントの配列。空配列 = 「UI に何も出さない」。
export function normalizeDaemonEvent(
  event: DaemonEvent,
  opts: NormalizeDaemonEventOptions = {},
): DaemonUiEvent[] {
  const base = createBase(event, opts);
  switch (event.type) {
    case 'session_update':
      return normalizeSessionUpdate(event, base, opts);
    case 'shell_output': {
      const text = getOutputText(event.data);
      const stream = getShellStream(event.data);
      const source = getSource(event.data);
      return text
        ? [
            {
              ...base,
              type:
                source === 'user-shell' ? 'user.shell.output' : 'shell.output',
              text,
              ...(stream ? { stream } : {}),
            },
          ]
        : [];
    }
    case 'permission_request':
      return normalizePermissionRequest(event, base);
    case 'permission_resolved':
    case 'permission_already_resolved':
      return normalizePermissionResolved(event, base);
    // 【補足】subscriptionSignedOut は、サブスクリプションのサインアウトに伴う
    // 自動的なモデル切り替えを示す【推測】。その場合はモデル変更行を出さない。
    case 'model_switched':
      if (isRecord(event.data) && event.data['subscriptionSignedOut'] === true)
        return [];
      return [
        {
          ...base,
          type: 'model.changed',
          modelId: getString(event.data, 'modelId') ?? 'unknown',
        },
      ];
    case 'model_switch_failed':
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          text:
            getString(event.data, 'error') ??
            'Model switch failed (no details available)',
        },
      ];
    case 'session_died': {
      // Hoist `asDaemonErrorKind` to a const — original
      // double-eval walked the record + Set twice per event.
      // `asDaemonErrorKind` の結果を const に持ち上げる — 元の実装は 2 回評価しており、
      // イベントごとにレコードと Set を 2 回たどっていた。
      const errorKind = asDaemonErrorKind(getString(event.data, 'errorKind'));
      return [
        {
          ...base,
          type: 'error',
          recoverable: false,
          ...(errorKind ? { errorKind } : {}),
          text:
            getString(event.data, 'reason') ??
            'Session died (no details available)',
        },
      ];
    }
    // 【補足】セッション終了。永続化（保存）が確認できないまま止まった場合だけ
    // 回復不能エラーとして目立たせ、それ以外は理由に応じたステータス行にする。
    case 'session_closed':
      if (
        isRecord(event.data) &&
        event.data['persistenceUnconfirmed'] === true
      ) {
        return [
          {
            ...base,
            type: 'error',
            recoverable: false,
            text: 'Workspace runtime stopped; session persistence is unconfirmed.',
          },
        ];
      }
      return [
        {
          ...base,
          type: 'status',
          text:
            getString(event.data, 'cause') === 'workspace_runtime_stop'
              ? 'Workspace runtime stopped.'
              : (SESSION_CLOSED_REASON_COPY[
                  getString(event.data, 'reason') ?? ''
                ] ?? 'Session closed'),
        },
      ];
    // 【補足】セッション記録（会話履歴のディスク保存）が書き込み失敗で停止した通知。
    // 以後のメッセージが保存されないことをユーザーに知らせる。
    case 'session_recording_degraded': {
      const sessionId = getString(event.data, 'sessionId');
      if (!sessionId || getString(event.data, 'reason') !== 'write_failed') {
        return fallbackDebug(event, base, 'malformed recording state');
      }
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          code: 'session_recording_degraded',
          text: SESSION_RECORDING_DEGRADED_MESSAGE,
        },
      ];
    }
    // 【補足】接続時のスナップショット。記録が劣化中（recordingDegraded=true）なら
    // 同じ警告を出す（後から接続したクライアントにも状態を伝えるため）。
    case 'session_snapshot': {
      if (!isRecord(event.data) || !getString(event.data, 'sessionId')) {
        return fallbackDebug(event, base, 'malformed recording snapshot');
      }
      const recordingDegraded = event.data['recordingDegraded'];
      if (
        recordingDegraded !== undefined &&
        typeof recordingDegraded !== 'boolean'
      ) {
        return fallbackDebug(event, base, 'malformed recording snapshot');
      }
      if (recordingDegraded === true) {
        return [
          {
            ...base,
            type: 'error',
            recoverable: true,
            code: 'session_recording_degraded',
            text: SESSION_RECORDING_DEGRADED_MESSAGE,
          },
        ];
      }
      return [];
    }
    case 'client_evicted':
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          text:
            getString(event.data, 'reason') ??
            'SSE client evicted (no details available)',
        },
      ];
    case 'slow_client_warning':
      // The daemon reports this SSE subscriber's queue backing up — a
      // transport diagnostic, not a user-facing failure. Surfacing it as a
      // transcript status reads as a broken connection mid-turn, so log the
      // queue watermarks to the console instead; `client_evicted` remains the
      // real disconnect signal and flows through its own error path. Fires at
      // most once per overflow episode (daemon-side hysteresis).
      //
      // 日本語
      // daemon が「この SSE 購読者のキューが詰まっている」と報告してきた — これは
      // 通信の診断情報であり、ユーザーに見せる障害ではない。トランスクリプトのステータスとして
      // 出すとターン途中で接続が壊れたように見えるので、代わりにキューの水位を
      // コンソールに記録する。本当の切断シグナルは `client_evicted` で、こちらは独自の
      // エラー経路を通る。daemon 側のヒステリシス（閾値の行き来によるばたつき防止）により、
      // あふれ 1 回につき最大 1 回しか発火しない。
      if (typeof console !== 'undefined') {
        // eslint-disable-next-line no-console -- intentional diagnostic for subscriber backpressure
        console.warn?.(
          '[daemon-ui] SSE stream is lagging',
          sanitizeTerminalText(stringifyJson(event.data)),
        );
      }
      return [];
    case 'stream_error': {
      const errorKind = asDaemonErrorKind(getString(event.data, 'errorKind'));
      return [
        {
          ...base,
          type: 'error',
          recoverable: true,
          ...(errorKind ? { errorKind } : {}),
          text:
            getString(event.data, 'error') ??
            'SSE stream error (no details available)',
        },
      ];
    }
    // 【補足】ターン（1 回のプロンプト処理）のエラー。サブスクリプションのクォータ情報や、
    // ループ検出（loop_detected: LLM が同じ行動を繰り返していると判定して停止）の詳細を
    // UI イベントに引き継ぐ。
    case 'turn_error': {
      const subscriptionQuota = isRecord(event.data)
        ? event.data['subscriptionQuota']
        : undefined;
      const code = getString(event.data, 'code');
      const errorKind = asDaemonErrorKind(getString(event.data, 'errorKind'));
      const promptId = getString(event.data, 'promptId');
      const loop =
        errorKind === 'loop_detected'
          ? parseDaemonLoopStop(event.data)
          : undefined;
      return [
        {
          ...base,
          type: 'error',
          source: 'turn_error',
          ...(subscriptionQuota !== undefined
            ? { data: { subscriptionQuota } }
            : {}),
          recoverable: true,
          ...(code ? { code } : {}),
          ...(errorKind ? { errorKind } : {}),
          ...(promptId ? { promptId } : {}),
          ...(loop ? { loop } : {}),
          text:
            getString(event.data, 'message') ??
            'Prompt failed (no details available)',
        },
      ];
    }
    case 'state_resync_required':
      return normalizeStateResyncRequired(event, base);

    case 'history_truncated':
      return normalizeHistoryTruncated(event, base);

    case 'session_messages_deleted':
      return [];

    case 'session_rewound':
      return normalizeSessionRewound(event, base, opts);

    case 'session_branched':
      return normalizeSessionBranched(event, base);

    case 'prompt_cancelled': {
      // Forward the optional `reason` (e.g. `'forward_failed'` from the
      // bridge's C3 compensating broadcast) so consumers can distinguish a
      // user cancel from a forward failure.
      // 任意項目の `reason`（例: ブリッジの C3 補償ブロードキャストから来る
      // `'forward_failed'`）を転送し、利用側がユーザーによるキャンセルと
      // 転送失敗を区別できるようにする。
      const reason = stringField(event.data, 'reason');
      return [
        { ...base, type: 'prompt.cancelled', ...(reason ? { reason } : {}) },
      ];
    }

    case 'turn_complete':
      return getString(event.data, 'stopReason') === 'cancelled'
        ? normalizePromptCancellation(
            isRecord(event.data) ? event.data['promptCancelled'] : undefined,
            base,
          )
        : [];

    case 'followup_suggestion':
      return normalizeFollowupSuggestion(event, base);

    case 'mid_turn_message_injected':
      return normalizeMidTurnMessageInjected(event, base);

    case 'pending_prompt_added':
    case 'pending_prompt_started':
    case 'pending_prompt_completed':
      return [];

    // 【補足】ユーザーが直接実行したシェルコマンド（例: `!ls` のような入力）。
    // 構造化イベントと、トランスクリプトに「$ コマンド」を表示するためのユーザー発言の 2 件を返す。
    case 'user_shell_command': {
      const command = getString(event.data, 'command');
      const cwd = getString(event.data, 'cwd');
      return command
        ? [
            {
              ...base,
              type: 'user.shell.command',
              command,
              ...(cwd ? { cwd } : {}),
            },
            { ...base, type: 'user.text.delta', text: `$ ${command}` },
          ]
        : [];
    }
    case 'user_shell_result': {
      const exitCode = numberField(event.data, 'exitCode');
      const aborted =
        isRecord(event.data) &&
        (event.data as Record<string, unknown>)['aborted'] === true;
      const text = aborted
        ? 'Shell command was aborted'
        : `Shell command exited with code ${exitCode ?? 'unknown'}`;
      return [{ ...base, type: 'status', text }];
    }

    case 'mod_log': {
      if (!isModLogData(event.data))
        return normalizeUnrecognizedEvent(event, base);
      const { plugin, text } = event.data;
      return [
        {
          ...base,
          type: 'status',
          source: 'mod_log',
          text: `[Mod ${plugin}] ${text}`,
          data: { plugin, text },
          // A line a Mod writes mid-reply sits below it, not inside it.
          // 返信の途中で Mod が書いた行は、返信の中ではなく下に置く
          // （アクティブなテキストブロックを閉じない）。
          clearActiveText: false,
        },
      ];
    }

    case 'replay_complete': {
      const replayedCount = numberField(event.data, 'replayedCount') ?? 0;
      // D4: prefer the canonical `lastReplayedEventId`; fall back to the
      // deprecated `lastEventId` alias for daemons predating the rename.
      // D4: 正式名の `lastReplayedEventId` を優先し、改名前の daemon 向けに
      // 非推奨の別名 `lastEventId` にフォールバックする。
      const lastReplayedEventId =
        numberField(event.data, 'lastReplayedEventId') ??
        numberField(event.data, 'lastEventId');
      return [
        {
          ...base,
          type: 'session.replay_complete',
          replayedCount,
          ...(lastReplayedEventId !== undefined ? { lastReplayedEventId } : {}),
        },
      ];
    }

    // ── Session-meta events ──────────────────────────────────────────────
    // （セッションのメタ情報に関するイベント）
    case 'session_metadata_updated':
      return normalizeSessionMetadataUpdated(event, base);

    case 'approval_mode_changed':
      return normalizeApprovalModeChanged(event, base);

    // ── Workspace events ──────────────────────────────────────
    // （ワークスペースに関するイベント。git 系は UI イベントを出さない）
    case 'git_branch_changed':
      return [];

    case 'git_status_changed':
      return [];

    case 'memory_changed':
      return normalizeMemoryChanged(event, base);

    case 'agent_changed':
      return normalizeAgentChanged(event, base);

    case 'tool_toggled':
      return normalizeToolToggled(event, base);

    case 'settings_changed':
      return normalizeSettingsChanged(event, base);

    case 'settings_reloaded':
      return normalizeSettingsReloaded(event, base);

    case 'trust_change_requested':
      return normalizeTrustChangeRequested(event, base);

    case 'workspace_initialized':
      return normalizeWorkspaceInitialized(event, base);

    case 'github_setup_completed':
      return normalizeGithubSetupCompleted(event, base);

    case 'mcp_budget_warning':
      return normalizeMcpBudgetWarning(event, base);

    case 'mcp_child_refused_batch':
      return normalizeMcpChildRefused(event, base);

    case 'mcp_server_restarted':
      return normalizeMcpServerRestarted(event, base);

    case 'mcp_server_restart_refused':
      return normalizeMcpServerRestartRefused(event, base);

    case 'mcp_server_added':
      return normalizeMcpServerChanged(event, base, 'added');

    case 'mcp_server_removed':
      return normalizeMcpServerChanged(event, base, 'removed');

    case 'mcp_server_changed':
      return normalizeMcpServerChanged(event, base);

    case 'extensions_changed':
      return normalizeExtensionsChanged(event, base);

    // 【補足】セッションのソース（元データ）のリビジョン更新。sessionId と 0 以上の整数
    // revision が揃っている場合だけ UI イベントにする（不正なら黙って捨てる）。
    case 'source_changed': {
      const sessionId = getString(event.data, 'sessionId');
      const revision = isRecord(event.data)
        ? event.data['revision']
        : undefined;
      return sessionId &&
        typeof revision === 'number' &&
        Number.isInteger(revision) &&
        revision >= 0
        ? [{ ...base, type: 'session.source.changed', sessionId, revision }]
        : [];
    }

    case 'artifact_changed':
      return normalizeArtifactChanged(event, base);

    case 'sub_session_task_changed': {
      const sessionId = getString(event.data, 'sessionId');
      if (!sessionId) {
        return fallbackDebug(
          event,
          base,
          'malformed sub_session_task_changed payload',
        );
      }
      return [{ ...base, type: 'session.sub_session_task.changed', sessionId }];
    }

    // ── Auth device-flow events (RFC 8628) ─────────────────
    // （認証のデバイスフロー関連イベント。RFC 8628 は、ブラウザを持たない端末で
    //  別デバイスのブラウザからコードを入力してログインする OAuth の方式）
    case 'auth_device_flow_started':
      return normalizeAuthDeviceFlowStarted(event, base);

    case 'auth_device_flow_throttled':
      return normalizeAuthDeviceFlowThrottled(event, base);

    case 'auth_device_flow_authorized':
      return normalizeAuthDeviceFlowAuthorized(event, base);

    case 'auth_device_flow_failed':
      return normalizeAuthDeviceFlowFailed(event, base);

    case 'auth_device_flow_cancelled':
      return normalizeAuthDeviceFlowCancelled(event, base);

    default:
      // Emit a single `debug` block instead
      // of `status + debug`. In long sessions where the daemon adds
      // unknown event types, the doubled block-consumption rate
      // accelerated `maxBlocks` trimming of real content. The `debug`
      // shape already carries the event-type as a prefix, so the
      // status block was redundant. Adapters deciding how to present a
      // debug block must branch on `debugReason` — the text prefix is
      // diagnostic wording and changes without notice.
      //
      // 日本語
      // `status + debug` の 2 件ではなく `debug` ブロック 1 件だけを出す。daemon が未知の
      // イベント型を追加するような長いセッションでは、ブロックの消費が 2 倍になり、
      // `maxBlocks` による本物の内容の切り捨てが早まっていた。`debug` 形式は既に
      // イベント型を接頭辞として含むので、status ブロックは冗長だった。debug ブロックの
      // 見せ方を決めるアダプタは `debugReason` で分岐すること — 本文の接頭辞は診断用の
      // 文言であり、予告なく変わる。
      // 【補足】新しいバージョンの daemon と古い SDK を組み合わせた場合でも、
      // 例外で落ちずに「知らないイベントが来た」と表示して動き続けるための前方互換策。
      return normalizeUnrecognizedEvent(event, base);
  }
}

// 【補足】未知（またはデータ形式が不正）のイベントを debug ブロック 1 件に変換する。
function normalizeUnrecognizedEvent(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  return [
    {
      ...base,
      type: 'debug',
      debugReason: 'unrecognized_event',
      text: debugBlockText(
        `${event.type} (unrecognized daemon event)`,
        event.data,
      ),
    },
  ];
}

// 【補足】再同期要求。daemon 側のイベント保持範囲（リングバッファ）から、
// クライアントが最後に受け取った ID 以降のイベントが既に消えていた場合に届く。
// UI 側は store.ts の awaitingResync ラッチを立て、reset か clearAwaitingResync で復帰する。
function normalizeStateResyncRequired(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const reason = getString(event.data, 'reason');
  const lastDeliveredId = numberField(event.data, 'lastDeliveredId');
  const earliestAvailableId = numberField(event.data, 'earliestAvailableId');
  if (
    !reason ||
    lastDeliveredId === undefined ||
    earliestAvailableId === undefined
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed state_resync_required payload',
    );
  }
  return [
    {
      ...base,
      type: 'session.state_resync_required',
      reason,
      lastDeliveredId,
      earliestAvailableId,
    },
  ];
}

// 【補足】履歴の切り詰め通知。リプレイ（再接続時の過去イベント再送）の上限
// （イベント数 / バイト数）を超えたため古い分を捨てたことを、ステータス行で説明する。
// scope が 'live_journal' なら実行中ターンのリプレイ、未指定なら通常のリプレイ履歴。
// fullTranscriptAvailable で「完全な内容を後から取得できるか」を文言に反映する。
function normalizeHistoryTruncated(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const reason = getString(event.data, 'reason');
  const truncatedEvents = numberField(event.data, 'truncatedEvents');
  const retainedEvents = numberField(event.data, 'retainedEvents');
  const maxBytes = numberField(event.data, 'maxBytes');
  const maxEvents = numberField(event.data, 'maxEvents');
  if (
    reason !== 'replay_window_exceeded' ||
    truncatedEvents === undefined ||
    retainedEvents === undefined ||
    maxBytes === undefined ||
    !isRecord(event.data) ||
    typeof event.data['fullTranscriptAvailable'] !== 'boolean'
  ) {
    return fallbackDebug(event, base, 'malformed history_truncated payload');
  }
  const scope = getString(event.data, 'scope');
  if (
    (event.data['scope'] !== undefined && !scope) ||
    (event.data['maxEvents'] !== undefined &&
      (maxEvents === undefined ||
        !Number.isInteger(maxEvents) ||
        maxEvents < 0))
  ) {
    return fallbackDebug(event, base, 'malformed history_truncated payload');
  }
  const fullTranscriptAvailable = event.data['fullTranscriptAvailable'];
  const limits = [
    maxEvents === undefined
      ? undefined
      : `${maxEvents} ${scope === 'live_journal' ? 'replay entries' : 'events'}`,
    `${maxBytes} bytes`,
  ]
    .filter((limit): limit is string => limit !== undefined)
    .join(' / ');
  const text =
    scope === 'live_journal'
      ? `History truncated for live turn replay: kept the latest ${retainedEvents} source events and dropped ${truncatedEvents} older source events (limits: ${limits}). ${
          fullTranscriptAvailable
            ? 'Complete content remains available after the turn finishes.'
            : 'Complete content is not available for automatic recovery.'
        }`
      : scope === undefined
        ? `History truncated in replay history: kept the latest ${retainedEvents} events and dropped ${truncatedEvents} older replay events (limits: ${limits}). ${
            fullTranscriptAvailable
              ? 'Older content remains available from the full transcript.'
              : 'Older content is not available from a full transcript.'
          }`
        : `History truncated: kept the latest ${retainedEvents} events and dropped ${truncatedEvents} older replay events (limits: ${limits}). ${
            fullTranscriptAvailable
              ? 'Full transcript content remains available.'
              : 'Full transcript content is not available.'
          }`;
  return [
    {
      ...base,
      type: 'status',
      text,
      source: 'history_truncated',
      data: event.data,
    },
  ];
}

// 【補足】巻き戻し（rewind）通知。指定ターン（targetTurnIndex）まで会話を戻したことを伝える。
// data.replay があれば、巻き戻し後に表示し直すべきイベント列が入っているので、
// それぞれを再帰的に normalizeDaemonEvent() で正規化して埋め込む。
function normalizeSessionRewound(
  event: DaemonEvent,
  base: NormalizedEventBase,
  opts: NormalizeDaemonEventOptions,
): DaemonUiEvent[] {
  const promptId = getString(event.data, 'promptId');
  const targetTurnIndex = numberField(event.data, 'targetTurnIndex');
  if (!promptId || targetTurnIndex === undefined) {
    return fallbackDebug(event, base, 'malformed session_rewound payload');
  }
  const sessionId = getString(event.data, 'sessionId');
  const daemonPromptId = getString(event.data, 'daemonPromptId');
  let replay: DaemonUiEvent[] | undefined;
  if (isRecord(event.data) && event.data['replay'] !== undefined) {
    const known = asKnownDaemonEvent(event);
    if (known?.type !== 'session_rewound') {
      return fallbackDebug(event, base, 'malformed session_rewound replay');
    }
    // Replacement includes our own formerly optimistic user rows too.
    // 置き換え内容には、以前に楽観的表示した自分自身のユーザー行も含まれる。
    // 【補足】そのため suppressOwnUserEcho（自分の発言のエコーを抑止する設定）を
    // false にして、自分の発言も復元対象に含める。
    replay = known.data.replay?.flatMap((frame) =>
      normalizeDaemonEvent(frame, { ...opts, suppressOwnUserEcho: false }),
    );
  }
  return [
    {
      ...base,
      type: 'session.rewound',
      ...(replay !== undefined ? { replay } : {}),
      promptId,
      ...(daemonPromptId ? { daemonPromptId } : {}),
      targetTurnIndex,
      ...(sessionId ? { sessionId } : {}),
    },
  ];
}

// 【補足】セッションの分岐（branch）通知。元セッションから新セッションが作られた。
function normalizeSessionBranched(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sourceSessionId = getString(event.data, 'sourceSessionId');
  const newSessionId = getString(event.data, 'newSessionId');
  const displayName = getString(event.data, 'displayName');
  if (!sourceSessionId || !newSessionId || !displayName) {
    return fallbackDebug(event, base, 'malformed session_branched payload');
  }
  return [
    {
      ...base,
      type: 'session.branched',
      sourceSessionId,
      newSessionId,
      displayName,
    },
  ];
}

// 【補足】次の入力候補（フォローアップ提案）。入力欄のゴーストテキスト等に使われる。
function normalizeFollowupSuggestion(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  const suggestion = getString(event.data, 'suggestion');
  const promptId = getString(event.data, 'promptId');
  if (!sessionId || !suggestion || !promptId) {
    return fallbackDebug(event, base, 'malformed followup_suggestion payload');
  }
  return [
    {
      ...base,
      type: 'followup.suggestion',
      sessionId,
      suggestion,
      promptId,
    },
  ];
}

// 【補足】ターン実行中にユーザーが追加送信したメッセージが、エージェントの処理に
// 差し込まれた（inject された）ことの通知。messages の各要素ごとに status イベントを
// 1 件ずつ作り、対応する items / messageIds も 1 件ずつに分けて data に入れる。
function normalizeMidTurnMessageInjected(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'malformed mid_turn_message_injected');
  }
  const data = event.data;
  const rawMessages = data['messages'];
  const messages =
    Array.isArray(rawMessages) &&
    rawMessages.every(
      (message): message is string => typeof message === 'string',
    )
      ? rawMessages
      : [];
  const items = data['items'];
  // An injected message is renderable when its text is non-empty OR its
  // content carries an image, resource, or non-empty text block. The drain's
  // degraded-media path publishes `messages: ['']` whose items hold only the
  // '[Attachment is no longer available]' text block — dropping that
  // frame as malformed would erase the echo of the user's message.
  //
  // 日本語
  // 差し込まれたメッセージは、本文が空でないか、または内容に画像・リソース・空でない
  // テキストブロックを含めば表示可能とみなす。キュー排出時のメディア劣化経路では
  // `messages: ['']` が発行され、items には '[Attachment is no longer available]' という
  // テキストブロックしか入らない — そのフレームを不正として捨てると、ユーザーの
  // メッセージのエコー表示が消えてしまう。
  const hasRenderableItemContent =
    Array.isArray(items) &&
    items.some(
      (item) =>
        isRecord(item) &&
        Array.isArray(item['content']) &&
        item['content'].some(
          (block) =>
            isRecord(block) &&
            (block['type'] === 'image' ||
              block['type'] === 'resource' ||
              (block['type'] === 'text' &&
                typeof block['text'] === 'string' &&
                (block['text'] as string).length > 0)),
        ),
    );
  if (
    messages.length === 0 ||
    (!messages.some(Boolean) && !hasRenderableItemContent)
  ) {
    return fallbackDebug(event, base, 'malformed mid_turn_message_injected');
  }
  const messageIds = Array.isArray(data['messageIds'])
    ? data['messageIds']
    : [];
  return messages.map((text, index) => {
    const item = Array.isArray(items) ? items[index] : undefined;
    const messageId = messageIds[index];
    return {
      ...base,
      type: 'status',
      text,
      source: 'mid_turn_message_injected',
      data: {
        ...data,
        messages: [text],
        ...(Array.isArray(items)
          ? { items: item !== undefined ? [item] : [] }
          : {}),
        ...(typeof messageId === 'string'
          ? { messageIds: [messageId] }
          : Array.isArray(data['messageIds'])
            ? { messageIds: [] }
            : {}),
      },
    };
  });
}

// 【補足】全 UI イベント共通の基本フィールド（NormalizedEventBase）を生イベントから作る。
// - eventId: SSE のイベント ID（再接続時の Last-Event-ID に使う）
// - serverTimestamp / sourceRecordIds / segmentId / branchRecordId: 下の extract 系で取得
// - promptId: エンベロープ → _meta.promptId → バックグラウンドターン ID の順で探す
// - includeRawEvent 指定時は、機密項目を伏せ字にした生イベントを rawEvent に添付
// `...(cond ? { key } : {})` は「条件を満たすときだけプロパティを足す」TS/JS の定番イディオム。
// undefined のプロパティを作らないので、厳密な型（exactOptionalPropertyTypes）でも安全。
function createBase(
  event: DaemonEvent,
  opts: NormalizeDaemonEventOptions,
): NormalizedEventBase {
  const serverTimestamp = extractServerTimestamp(event);
  const sourceRecordIds = extractSourceRecordIds(event);
  const segmentId = extractTranscriptSegmentId(event);
  const branchRecordId = extractBranchRecordId(event);
  const update = getSessionUpdatePayload(event.data);
  const backgroundTurn = parseDaemonBackgroundTurn(
    (update && isRecord(update['_meta'])
      ? update['_meta']['backgroundTurn']
      : undefined) ??
      (isRecord(event.data) ? event.data['backgroundTurn'] : undefined),
  );
  const promptId =
    event.promptId ??
    getString(update?.['_meta'], 'promptId') ??
    backgroundTurn?.turnId;
  return {
    ...(event.id !== undefined ? { eventId: event.id } : {}),
    ...(serverTimestamp !== undefined ? { serverTimestamp } : {}),
    ...(sourceRecordIds ? { sourceRecordIds } : {}),
    ...(segmentId ? { segmentId } : {}),
    ...(promptId ? { promptId } : {}),
    ...(backgroundTurn ? { backgroundTurn } : {}),
    ...(branchRecordId ? { branchRecordId } : {}),
    ...(event.originatorClientId
      ? { originatorClientId: event.originatorClientId }
      : {}),
    ...(opts.includeRawEvent
      ? { rawEvent: { ...event, data: redactSensitiveFields(event.data) } }
      : {}),
  };
}

// 【補足】ACP 更新の `_meta.qwenTranscript.segmentId` を取り出す（長すぎる値は捨てる）。
// トランスクリプト上の区切り（セグメント）を識別し、ブロックの結合・分割判定に使う【推測】。
function extractTranscriptSegmentId(event: DaemonEvent): string | undefined {
  if (!isRecord(event.data)) return undefined;
  const update = getSessionUpdatePayload(event.data);
  const meta =
    update && isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  const segmentId = getString(transcript, 'segmentId');
  return segmentId && segmentId.length <= 512 ? segmentId : undefined;
}

// 【補足】`_meta.qwenTranscript.branchRecordId`（分岐元の記録 ID）を取り出す。
function extractBranchRecordId(event: DaemonEvent): string | undefined {
  if (!isRecord(event.data)) return undefined;
  const update = getSessionUpdatePayload(event.data);
  const meta =
    update && isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  return transcript ? getString(transcript, 'branchRecordId') : undefined;
}

/**
 * Extract daemon-authoritative timestamp from envelope. Looks at known
 * candidate locations in order:
 *
 *   1. `event.serverTimestamp` — top-level, preferred when daemon adds it
 *   2. `event._meta.serverTimestamp` — Anthropic-style metadata convention
 *   3. nested `serverTimestamp` metadata
 *   4. `timestamp` on direct transcript-page or nested ACP updates
 *
 * Returns undefined when none of them are present or all are non-finite.
 * Forward-compat: SDK reads whichever location the daemon eventually emits
 * without requiring a coordinated SDK release.
 *
 * 日本語
 * エンベロープから daemon が権威を持つ（正とする）タイムスタンプを取り出す。
 * 既知の候補位置を次の順で調べる:
 *
 *   1. `event.serverTimestamp` — トップレベル。daemon が付与していればこれを優先
 *   2. `event._meta.serverTimestamp` — Anthropic 流のメタデータ慣習
 *   3. ネストされた `serverTimestamp` メタデータ
 *   4. トランスクリプトページ直下、またはネストされた ACP 更新上の `timestamp`
 *
 * どれも無いか、すべて有限数でなければ undefined を返す。
 * 前方互換: daemon が最終的にどの位置に出しても、SDK のリリースを足並みそろえずに読み取れる。
 * 【補足】クライアントの時計ではなくサーバーの時刻で並べることで、複数クライアント間でも
 * 表示時刻がずれないようにする。
 */
export function extractServerTimestamp(event: DaemonEvent): number | undefined {
  const direct = (event as { serverTimestamp?: unknown }).serverTimestamp;
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  const envelopeMeta = (event as { _meta?: unknown })._meta;
  if (isRecord(envelopeMeta)) {
    const ts = envelopeMeta['serverTimestamp'];
    if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  }
  if (isRecord(event.data)) {
    const dataMeta = event.data['_meta'];
    const update = event.data['update'];
    const updateMeta = isRecord(update) ? update['_meta'] : undefined;
    if (isRecord(dataMeta)) {
      const ts = dataMeta['serverTimestamp'];
      if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
    }
    if (isRecord(updateMeta)) {
      const serverTs = updateMeta['serverTimestamp'];
      if (typeof serverTs === 'number' && Number.isFinite(serverTs)) {
        return serverTs;
      }
    }
    const timestampCandidates = [
      isRecord(updateMeta) ? updateMeta['timestamp'] : undefined,
      isRecord(update) ? update['timestamp'] : undefined,
      isRecord(dataMeta) ? dataMeta['timestamp'] : undefined,
      event.data['timestamp'],
    ];
    for (const candidate of timestampCandidates) {
      const timestamp = parseTimestamp(candidate);
      if (timestamp !== undefined) return timestamp;
    }
  }
  return undefined;
}

// 【補足】数値またはタイムスタンプ文字列（ISO 8601 等）をエポックミリ秒に変換する。
function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  // Date.parse misreads bare-integer strings ("2000" becomes year 2000 and a
  // stringified epoch becomes NaN), so treat all-digit strings as epoch ms.
  // Date.parse は整数だけの文字列を誤読する（"2000" は西暦 2000 年になり、文字列化した
  // エポック値は NaN になる）ので、数字だけの文字列はエポックからのミリ秒として扱う。
  if (/^\d+$/.test(value)) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * True for the session-attachment reference shape (`attachmentId` instead of inline
 * data/url/source) that replay producers persist for uploaded attachments.
 * `extractContentPart` cannot render it; see the `user_message_chunk` case
 * below for how it degrades instead of vanishing.
 *
 * 日本語
 * セッション添付の参照形式（インラインの data/url/source の代わりに `attachmentId` を持つ）
 * なら true。リプレイを生成する側は、アップロードされた添付をこの形で保存する。
 * `extractContentPart` はこれを描画できないので、消えてしまう代わりにどう劣化表示するかは
 * 下の `user_message_chunk` のケースを参照。
 */
function isAttachmentReferenceContent(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value['type'] === 'image' || value['type'] === 'resource') &&
    typeof value['attachmentId'] === 'string' &&
    (value['attachmentId'] as string).length > 0 &&
    value['data'] === undefined &&
    value['url'] === undefined &&
    value['source'] === undefined
  );
}

// 【補足】ACP（Agent Client Protocol）の session_update を正規化する。ここがこのファイルの中核。
// update.sessionUpdate の値（種類）ごとに分岐する:
//   - user_message_chunk     : ユーザー発言（テキスト / 画像 / ファイル / リソースリンク）
//   - agent_message_chunk    : アシスタント（LLM）の返答テキストのストリーム断片とトークン使用量
//   - agent_thought_chunk    : 思考（reasoning）テキストの断片
//   - tool_call / _update    : ツール呼び出しの開始・進捗・結果
//   - shell_output / tool_output : シェル出力
//   - available_commands_update  : 使えるスラッシュコマンド一覧
//   - plan                   : TODO 計画（プランツール）
// サブエージェント内のイベントには parentToolCallId（親のツール呼び出し ID）が付き、
// UI はそれを使ってサブエージェントの出力を親ツールの下にネスト表示する。
function normalizeSessionUpdate(
  event: DaemonEvent,
  base: NormalizedEventBase,
  opts: NormalizeDaemonEventOptions,
): DaemonUiEvent[] {
  const update = getSessionUpdatePayload(event.data);
  if (!update) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText('session_update', event.data),
      },
    ];
  }

  const kind = getString(update, 'sessionUpdate');
  switch (kind) {
    case 'user_message_chunk': {
      // 【補足】自分（このクライアント）が送った発言のエコーは、ローカルで既に表示済み
      // （store.appendLocalUserMessage）なので二重表示を避けるため捨てる。
      if (
        opts.suppressOwnUserEcho &&
        opts.clientId &&
        event.originatorClientId === opts.clientId
      ) {
        return [];
      }
      const meta = extractUpdateMeta(update);
      const content = update['content'];
      if (
        isRecord(content) &&
        content['type'] === 'resource_link' &&
        typeof content['uri'] === 'string' &&
        content['uri'].length > 0 &&
        typeof content['name'] === 'string'
      ) {
        return [
          {
            ...base,
            type: 'user.resource_link.delta',
            resourceLink: {
              ...content,
              type: 'resource_link',
              uri: content['uri'],
              name: content['name'],
            },
            ...(meta ? { meta } : {}),
          },
        ];
      }
      const part = extractContentPart(content);
      if (part) {
        if (part.kind === 'image') {
          const data = part.source.data;
          let mimeType = part.mediaType || 'image/*';
          if (mimeType === 'image/*' && data) {
            // Strip data: URI prefix if present before magic-byte sniffing
            // マジックバイト（ファイル先頭の識別バイト列）で形式を推測する前に、
            // data: URI の接頭辞があれば取り除く。
            // 【補足】下の比較文字列は各形式の先頭バイトを Base64 化したもの
            // （PNG=iVBORw0KGg, JPEG=/9j/, GIF=R0lGOD, WebP(RIFF)=UklGR）。
            const rawData = data.startsWith('data:')
              ? (data.split(',')[1] ?? '')
              : data;
            const prefix = rawData.slice(0, 10);
            if (prefix.startsWith('iVBORw0KGg')) mimeType = 'image/png';
            else if (prefix.startsWith('/9j/')) mimeType = 'image/jpeg';
            else if (prefix.startsWith('R0lGOD')) mimeType = 'image/gif';
            else if (prefix.startsWith('UklGR')) mimeType = 'image/webp';
          }
          if (data) {
            const contentRecord = isRecord(content) ? content : undefined;
            const attachmentId =
              typeof contentRecord?.['attachmentId'] === 'string'
                ? (contentRecord['attachmentId'] as string)
                : undefined;
            return [
              {
                ...base,
                type: 'user.image.delta',
                data,
                mimeType,
                ...(attachmentId ? { attachmentId } : {}),
                ...(meta ? { meta } : {}),
              },
            ];
          }
          return [];
        }
        if (part.kind === 'text') {
          return part.text
            ? [
                {
                  ...base,
                  type: 'user.text.delta',
                  text: part.text,
                  ...(meta ? { meta } : {}),
                },
              ]
            : [];
        }
        return [];
      }
      // Live consumers hydrate reference blocks before normalization; a path
      // that reaches this point with one (offline record projection, failed
      // hydrate) keeps the user's message visible via the placeholder.
      // ライブの利用側は正規化の前に参照ブロックを実データで補完（hydrate）する。
      // 参照ブロックのままここに到達した経路（オフラインの記録投影、補完失敗）では、
      // プレースホルダーを使ってユーザーのメッセージを見える状態に保つ。
      if (isAttachmentReferenceContent(content)) {
        if ((content as Record<string, unknown>)['type'] === 'resource') {
          const attachmentId = (content as Record<string, unknown>)[
            'attachmentId'
          ] as string;
          const mimeType = (content as Record<string, unknown>)['mimeType'];
          return [
            {
              ...base,
              type: 'user.file.delta',
              name: attachmentId,
              attachmentId,
              mimeType: typeof mimeType === 'string' ? mimeType : '',
              ...(meta ? { meta } : {}),
            },
          ];
        }
        return [
          {
            ...base,
            type: 'user.text.delta',
            text: ATTACHMENT_UNAVAILABLE_TEXT,
            ...(meta ? { meta } : {}),
          },
        ];
      }
      const text = getTextContent(content);
      return text
        ? [
            {
              ...base,
              type: 'user.text.delta',
              text,
              ...(meta ? { meta } : {}),
            },
          ]
        : [];
    }
    case 'agent_message_chunk': {
      const text = getTextContent(update['content']);
      const parentToolCallId = extractParentToolCallId(update);
      const agent = extractAgentIdentity(update);
      const meta = extractUpdateMeta(update);
      // 【補足】_meta.source による特殊扱い:
      //   - stop_hook_notice: Stop フック（ターン終了時に走るユーザー定義フック）が
      //     停止理由を通知したもの → ステータス行にする。
      //   - background_task_completed / background_notification_turn_started:
      //     バックグラウンドタスク完了や通知ターン開始 → ステータス行にする。
      //   - promptCancelled: プロンプトのキャンセル通知 → キャンセルイベントにする。
      if (
        meta?.['source'] === 'stop_hook_notice' &&
        typeof meta['stopReason'] === 'string'
      ) {
        return [
          {
            ...base,
            type: 'status',
            source: meta['source'],
            text: meta['stopReason'],
          },
        ];
      }
      if (
        meta?.['source'] === 'background_task_completed' ||
        meta?.['source'] === 'background_notification_turn_started'
      ) {
        return [
          {
            ...base,
            type: 'status',
            source: meta['source'],
            text: text ?? '',
            data:
              meta['source'] === 'background_task_completed'
                ? meta['backgroundTask']
                : meta['backgroundTurn'],
          },
        ];
      }
      const events: DaemonUiEvent[] = [];
      if (!parentToolCallId && meta?.['promptCancelled'] !== undefined) {
        return normalizePromptCancellation(meta['promptCancelled'], base);
      }
      if (text) {
        events.push({
          ...base,
          type: 'assistant.text.delta' as const,
          text,
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(agent ? { agent } : {}),
          ...(meta ? { meta } : {}),
        });
      }
      // A turn's per-round token usage rides on an otherwise-empty
      // `agent_message_chunk` (`_meta.usage`, text blank), so this frame is the
      // only carrier — emit it even when there is no assistant text to show.
      // ターンのラウンドごとのトークン使用量は、それ以外は空の `agent_message_chunk`
      // （`_meta.usage` 付きでテキストは空）に乗って届くので、このフレームが唯一の運び手である。
      // 表示するアシスタントのテキストが無くても使用量イベントは出す。
      const usage = extractAssistantUsage(update);
      if (usage) {
        events.push({
          ...base,
          type: 'assistant.usage' as const,
          usage,
          ...(parentToolCallId ? { parentToolCallId } : {}),
        });
      }
      return events;
    }
    case 'agent_thought_chunk': {
      const text = getTextContent(update['content']);
      if (!text) return [];
      const parentToolCallId = extractParentToolCallId(update);
      const agent = extractAgentIdentity(update);
      const meta = extractUpdateMeta(update);
      return [
        {
          ...base,
          type: 'thought.text.delta' as const,
          text,
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(agent ? { agent } : {}),
          ...(meta ? { meta } : {}),
        },
      ];
    }
    case 'tool_call':
    case 'tool_call_update': {
      // A metadata-only lifecycle frame (no status/kind/title/content) is
      // forwarded as a name-only event: it may name an existing block by
      // `toolCallId` and must never create one. The name is deliberately not
      // folded into the block's human-readable `title`.
      // メタデータだけのライフサイクルフレーム（status/kind/title/content が無い）は、
      // 名前だけのイベントとして転送する: `toolCallId` で既存ブロックに名前を付けることは
      // あっても、新しいブロックを作ってはならない。名前は意図的にブロックの
      // 人間向け `title` には混ぜない。
      const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
      if (
        meta &&
        Object.hasOwn(meta, 'toolLifecycle') &&
        update['status'] === undefined &&
        update['content'] === undefined &&
        update['title'] === undefined &&
        update['kind'] === undefined
      ) {
        // Lifecycle frames are the only name carrier for a subagent's tool
        // call, so forward the name alone: the reducer names an existing
        // block by `toolCallId` and never creates a card from it.
        // サブエージェントのツール呼び出しでは、ライフサイクルフレームが名前を運ぶ唯一の
        // 手段なので、名前だけを転送する: reducer は `toolCallId` で既存ブロックに名前を付け、
        // これを元にカードを新規作成することはない。
        const lifecycle = extractToolLifecycle(update);
        const lifecycleCallId =
          getString(update, 'toolCallId') ?? lifecycle?.callId;
        if (!lifecycle?.toolName || !lifecycleCallId) return [];
        return [
          {
            ...base,
            type: 'tool.update' as const,
            toolCallId: lifecycleCallId,
            toolName: lifecycle.toolName,
            nameOnly: true,
          },
        ];
      }
      // 【補足】シェルの進捗やサブエージェントの進捗だけを伝える in_progress 更新は、
      // 別経路（shell_output や子イベント）で表示されるため、ここではツール更新にしない。
      if (
        getString(update, 'status') === 'in_progress' &&
        getString(update, 'kind') === undefined &&
        (meta?.['shellProgress'] !== undefined ||
          meta?.subagentProgress === true)
      ) {
        return [];
      }
      return [normalizeToolUpdate(update, base)];
    }
    case 'shell_output':
    case 'tool_output': {
      const text = getOutputText(update);
      const stream = getShellStream(update) ?? getShellStream(event.data);
      const source = getSource(update) ?? getSource(event.data);
      return text
        ? [
            {
              ...base,
              type:
                source === 'user-shell' ? 'user.shell.output' : 'shell.output',
              text,
              ...(stream ? { stream } : {}),
            },
          ]
        : [];
    }
    case 'available_commands_update': {
      const rawCommands = Array.isArray(update['availableCommands'])
        ? update['availableCommands']
        : [];
      const commands = rawCommands.filter(isRecord) as ReadonlyArray<
        Record<string, unknown>
      >;
      return [
        {
          ...base,
          type: 'session.available_commands',
          count: commands.length,
          commands,
        },
      ];
    }
    case 'plan':
      return [normalizePlanUpdate(update, base)];
    // 【補足】以下は UI のトランスクリプトに出さない種類（設定やモード、使用量は
    // 別の専用イベント・API で扱う）。
    case 'config_option_update':
    case 'current_mode_update':
    case 'session_info_update':
    case 'usage_update':
      return [];
    default:
      return [
        {
          ...base,
          type: 'debug',
          // `getSessionUpdatePayload` accepts any record, so `kind` is
          // `undefined` for a payload whose discriminator is missing, empty or
          // not a string. That is a broken frame, not a kind from a newer
          // daemon — classifying it as unrecognized would hide the only
          // diagnostic a malformed `session_update` produces. A whitespace-only
          // discriminator is truthy but no more usable than an empty one, so
          // apply the same `trim()` convention `getFirstString` uses.
          //
          // 日本語
          // `getSessionUpdatePayload` は任意のレコードを受け入れるので、判別子
          // （sessionUpdate）が欠落・空・文字列以外のペイロードでは `kind` は `undefined` になる。
          // それは壊れたフレームであって新しい daemon の種類ではない — unrecognized
          // （未知）に分類すると、不正な `session_update` が出す唯一の診断情報が隠れてしまう。
          // 空白だけの判別子は truthy（真と評価される）だが空文字と同じく使い物にならないので、
          // `getFirstString` と同じ `trim()` の慣習を適用する。
          debugReason: kind?.trim()
            ? 'unrecognized_session_update'
            : 'malformed_payload',
          text: debugBlockText(kind ?? 'session_update', update),
        },
      ];
  }
}

// 【補足】サブエージェント内のイベントなら、親ツール呼び出しの ID を `_meta` から取り出す。
function extractParentToolCallId(
  update: Record<string, unknown>,
): string | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  return meta ? getString(meta, 'parentToolCallId') : undefined;
}

/**
 * Reads the producer identity the daemon stamps as `_meta.agent`.
 *
 * Rejects partial or malformed shapes rather than half-populating them: a
 * client that keys rendering or policy on `agentName` must never see an
 * identity whose `depth`/`kind` disagree with it. Absent means the frame came
 * from the session's root agent, which callers render unattributed.
 *
 * 日本語
 * daemon が `_meta.agent` として付与する、発信元エージェントの識別情報を読み取る。
 *
 * 不完全・不正な形は中途半端に埋めず拒否する: `agentName` をキーに描画やポリシーを
 * 決めるクライアントが、`depth`/`kind` と食い違った識別情報を見ることがあってはならない。
 * 存在しない場合はセッションのルートエージェント発のフレームであり、呼び出し側は
 * 発信元表示なしで描画する。
 * 【補足】kind は 'root'（ルート）/ 'subagent'（サブエージェント）/ 'teammate'（チームの
 * 別エージェント）、depth はネストの深さ（ルート = 0）。
 */
function extractAgentIdentity(
  update: Record<string, unknown>,
): DaemonAgentIdentity | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const agent = meta && isRecord(meta['agent']) ? meta['agent'] : undefined;
  if (!agent) return undefined;
  const agentName = getString(agent, 'agentName');
  const kind = getString(agent, 'kind');
  const depth = numberField(agent, 'depth');
  if (
    !agentName ||
    (kind !== 'root' && kind !== 'subagent' && kind !== 'teammate') ||
    depth === undefined ||
    depth < 0
  ) {
    return undefined;
  }
  return { agentName, depth, kind };
}

// 【補足】表示用のメタデータを作る。
//   1. 内部用の qwenTranscript を除外する（分割代入で取り除き、残りを displayMeta に集める）。
//      `_qwenTranscript` の先頭 _ は「意図的に未使用」を示す命名慣習（lint の未使用警告回避）。
//   2. inputAnnotations のうち type='source'（入力の出典セッション情報）は配列から外し、
//      最初の 1 件だけを sourceAnnotation として独立したフィールドに昇格させる。
//   3. 何も残らなければ undefined を返す（空の meta を付けない）。
function extractUpdateMeta(
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  if (!meta) return undefined;
  const { qwenTranscript: _qwenTranscript, ...displayMeta } = meta;
  const annotations = displayMeta['inputAnnotations'];
  if (Array.isArray(annotations)) {
    const references = annotations.filter((annotation: unknown) => {
      if (!isRecord(annotation) || annotation['type'] !== 'source') return true;
      const sessionId = getString(annotation, 'sessionId');
      const workspaceCwd = getString(annotation, 'workspaceCwd');
      const title = getString(annotation, 'title');
      if (sessionId && workspaceCwd && !displayMeta['sourceAnnotation']) {
        const source: DaemonInputSourceAnnotation = {
          type: 'source',
          sessionId,
          workspaceCwd,
          ...(title !== undefined ? { title } : {}),
        };
        displayMeta['sourceAnnotation'] = source;
      }
      return false;
    });
    if (references.length === 0 && annotations.length > 0) {
      delete displayMeta['inputAnnotations'];
    } else if (references.length !== annotations.length) {
      displayMeta['inputAnnotations'] = references;
    }
  }
  return Object.keys(displayMeta).length > 0 ? displayMeta : undefined;
}

// 【補足】`_meta.qwenTranscript.sourceRecordIds`（このイベントの元になった記録 ID 群）を
// 重複除去して取り出す。メッセージ削除や巻き戻しで、どのブロックがどの記録に対応するかを
// 突き合わせるのに使われる【推測】。`[...new Set(arr)]` は配列の重複除去の定番イディオム。
function extractSourceRecordIds(
  event: DaemonEvent,
): readonly string[] | undefined {
  if (!isRecord(event.data)) return undefined;
  const update = getSessionUpdatePayload(event.data);
  const meta =
    update && isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  const values = transcript?.['sourceRecordIds'];
  if (!Array.isArray(values)) return undefined;
  const ids = [
    ...new Set(
      values.filter((value): value is string => typeof value === 'string'),
    ),
  ];
  return ids.length > 0 ? ids : undefined;
}

/**
 * Read the token usage the daemon stamps on `agent_message_chunk._meta.usage`.
 * Returns undefined when no usage is present (older agents, non-usage chunks) so
 * the caller emits no `assistant.usage` event; a present-but-partial frame keeps
 * whichever side it has and zero-fills the other.
 *
 * 日本語
 * daemon が `agent_message_chunk._meta.usage` に付与するトークン使用量を読む。
 * 使用量が無い場合（古いエージェント、使用量を持たないチャンク）は undefined を返し、
 * 呼び出し側は `assistant.usage` イベントを出さない。一部だけあるフレームは、
 * ある方の値を残し、無い方を 0 で埋める。
 */
function extractAssistantUsage(
  update: Record<string, unknown>,
): DaemonTurnUsage | undefined {
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const usage = meta && isRecord(meta['usage']) ? meta['usage'] : undefined;
  if (!usage) return undefined;
  const inputTokens = numberField(usage, 'inputTokens');
  const outputTokens = numberField(usage, 'outputTokens');
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  // Cached-read tokens are a subset already counted in inputTokens; carried so
  // renderers can break out the cache hit, not added to the total again.
  // キャッシュから読んだトークンは inputTokens に既に数えられている部分集合である。
  // 描画側がキャッシュヒット分を内訳表示できるよう運ぶだけで、合計に再加算はしない。
  const cachedTokens = numberField(usage, 'cachedReadTokens');
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

// 【補足】ACP の tool_call / tool_call_update を `tool.update` UI イベントに変換する。
// 処理の流れ:
//   1. ツール名を複数の候補位置（update.toolName / name / _meta / toolLifecycle）から探す。
//   2. タイトルは明示 title を優先し、tool_call（初回）なら名前や種類で代用する。
//   3. 入力（rawInput）・出力（rawOutput）・content・locations の機密項目を伏せ字にする。
//   4. toolCallId が無ければプロトコル違反として error イベントを返す。
//   5. 由来（builtin / mcp / subagent）、親ツール ID、サブエージェント種別、
//      エージェント識別、開始時刻・所要時間などを付けて返す。
// 後段の transcript.ts の reducer が toolCallId をキーにツールブロックを作成・更新する。
function normalizeToolUpdate(
  update: Record<string, unknown>,
  base: NormalizedEventBase,
): DaemonUiEvent {
  const metadata = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    metadata && isRecord(metadata['qwenTranscript'])
      ? metadata['qwenTranscript']
      : undefined;
  const resultPreview = createDaemonToolResultTextPreview(
    getString(transcript, 'resultPreviewText') ?? '',
  );
  const toolName =
    getString(update, 'toolName') ??
    getString(update, 'name') ??
    (metadata ? getString(metadata, 'toolName') : undefined) ??
    (metadata ? getString(metadata, 'name') : undefined) ??
    // Lifecycle frames name the tool only under `_meta.toolLifecycle` (see
    // transcript-replay's `createTranscriptToolLifecycleUpdate`), so a
    // subagent tool call whose surviving frame carries no explicit title or
    // toolName would otherwise project as the generic "Tool". Explicit names
    // above still win. Read it through the same validator as the metadata-only
    // arm so one payload gets one trust decision. #16301
    //
    // 日本語
    // ライフサイクルフレームは `_meta.toolLifecycle` の下でしかツール名を示さない
    // （transcript-replay の `createTranscriptToolLifecycleUpdate` を参照）。そのため、
    // 残っているフレームに明示的な title も toolName も無いサブエージェントのツール呼び出しは、
    // これが無いと汎用の "Tool" として表示されてしまう。上の明示的な名前が引き続き優先される。
    // メタデータだけの分岐と同じ検証関数を通して読み、1 つのペイロードに対する
    // 信頼判断を 1 つにそろえる。#16301
    extractToolLifecycle(update)?.toolName;
  const toolKind = getString(update, 'kind');
  const explicitTitle = getString(update, 'title');
  const title =
    explicitTitle ??
    (getString(update, 'sessionUpdate') === 'tool_call'
      ? (toolName ?? toolKind)
      : undefined);
  const rawInputSource =
    update['rawInput'] ?? update['input'] ?? update['args'];
  const rawOutputSource =
    update['rawOutput'] ?? update['output'] ?? update['result'];
  // Redact sensitive fields (apiKey / token / password / etc.) at the
  // normalizer boundary so raw values never reach transcript blocks, terminal
  // details, or downstream UI components.
  // 機密項目（apiKey / token / password など）を正規化の境界で伏せ字にし、生の値が
  // トランスクリプトのブロック、端末の詳細表示、後段の UI コンポーネントに届かないようにする。
  const rawInput =
    rawInputSource !== undefined
      ? redactSensitiveFields(rawInputSource)
      : undefined;
  const rawOutput =
    rawOutputSource !== undefined
      ? redactSensitiveFields(rawOutputSource)
      : undefined;
  const content =
    update['content'] !== undefined
      ? redactSensitiveFields(update['content'])
      : undefined;
  const locations =
    update['locations'] !== undefined
      ? redactSensitiveFields(update['locations'])
      : undefined;
  const toolCallId = getString(update, 'toolCallId');
  const status = getString(update, 'status');
  if (!toolCallId) {
    return {
      ...base,
      type: 'error',
      code: 'daemon.protocol.tool_update_missing_tool_call_id',
      recoverable: true,
      text: `Tool update missing toolCallId${title ? ` (${title})` : ''}`,
    };
  }
  // 【補足】サブエージェントのセッションが準備できたか（UI でサブエージェントの
  // 中身を開けるようになったか）を示すフラグ。rawOutput を優先し、無ければ _meta を見る。
  const subagentSessionReady =
    isRecord(rawOutput) &&
    typeof rawOutput['subagentSessionReady'] === 'boolean'
      ? rawOutput['subagentSessionReady']
      : metadata?.['subagentSessionReady'];
  const { provenance, serverId } = extractToolProvenance(update, toolName);
  // PR-K (post-rebase): daemon stamps `parentToolCallId` + `subagentType` in
  // `tool_call._meta` when the call was invoked inside a sub-agent
  // delegation (see core's `SubAgentTracker.getSubagentMeta()`). Forward
  // these into the typed UI event so the reducer can correlate sub-agent
  // blocks under their parent for nested rendering. Both undefined for
  // top-level (non-sub-agent) tool calls.
  //
  // Self-reference guard: defensively drop `parentToolCallId === toolCallId`.
  // The daemon should never emit this, but accepting it would make the
  // block its own parent — selectors loop, renderers cycle.
  //
  // 日本語
  // PR-K（リベース後）: サブエージェントへの委譲の中でツールが呼ばれた場合、daemon は
  // `tool_call._meta` に `parentToolCallId` と `subagentType` を付与する（core の
  // `SubAgentTracker.getSubagentMeta()` を参照）。これらを型付き UI イベントに転送し、
  // reducer がサブエージェントのブロックを親の下に関連付けてネスト表示できるようにする。
  // トップレベル（サブエージェントでない）のツール呼び出しではどちらも undefined。
  //
  // 自己参照ガード: 念のため `parentToolCallId === toolCallId` は捨てる。daemon がこれを
  // 出すことは無いはずだが、受け入れるとブロックが自分自身の親になり、セレクターが
  // 無限ループし、描画も循環してしまう。
  const rawParentToolCallId =
    getString(update, 'parentToolCallId') ??
    (metadata ? getString(metadata, 'parentToolCallId') : undefined);
  const parentToolCallId =
    rawParentToolCallId && rawParentToolCallId !== toolCallId
      ? rawParentToolCallId
      : undefined;
  const subagentType =
    getString(update, 'subagentType') ??
    (metadata ? getString(metadata, 'subagentType') : undefined);
  const agent = extractAgentIdentity(update);
  const startedAt = numberField(metadata, 'startedAt');
  const durationMs = numberField(metadata, 'durationMs');
  return {
    ...base,
    type: 'tool.update',
    toolCallId,
    ...(startedAt !== undefined && startedAt >= 0 ? { startedAt } : {}),
    ...(durationMs !== undefined && durationMs >= 0 ? { durationMs } : {}),
    ...(status ? { status } : {}),
    ...(title ? { title } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolKind ? { toolKind } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(provenance ? { provenance } : {}),
    ...(serverId ? { serverId } : {}),
    ...(parentToolCallId ? { parentToolCallId } : {}),
    ...(subagentType ? { subagentType } : {}),
    ...(agent ? { agent } : {}),
    ...(typeof subagentSessionReady === 'boolean'
      ? { subagentSessionReady }
      : {}),
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(resultPreview ? { resultPreview } : {}),
    ...(rawInput !== undefined
      ? { details: capDetails(stringifyRedactedJson(rawInput)) }
      : rawOutput !== undefined
        ? { details: capDetails(stringifyRedactedJson(rawOutput)) }
        : {}),
  };
}

// 【補足】ACP の plan 更新（TODO リスト）を、todo_write ツールの完了済みツール更新として
// 表現し直す。こうすることで UI は計画を通常のツールカードと同じ仕組みで表示できる。
// toolCallId は transcript の planToolCallId を優先し、無ければイベント ID から作る
// （同じ計画の更新が同じカードに集約される/別カードになる単位を決める）。
function normalizePlanUpdate(
  update: Record<string, unknown>,
  base: NormalizedEventBase,
): DaemonUiEvent {
  const entries = Array.isArray(update['entries']) ? update['entries'] : [];
  const contentText = capDetails(formatPlanEntries(entries));
  const meta = isRecord(update['_meta']) ? update['_meta'] : undefined;
  const transcript =
    meta && isRecord(meta['qwenTranscript'])
      ? meta['qwenTranscript']
      : undefined;
  const planCallId =
    getString(transcript, 'planToolCallId') ??
    (base.eventId !== undefined
      ? `${DAEMON_PLAN_TOOL_CALL_ID}-${base.eventId}`
      : DAEMON_PLAN_TOOL_CALL_ID);
  // Carry the cumulative-usage snapshot the agent stamps on each plan update
  // (PlanEmitter) through to rawOutput, so the web-shell can diff consecutive
  // todo snapshots into per-task token/time detail.
  // エージェント（PlanEmitter）が各計画更新に付与する累積使用量のスナップショットを
  // rawOutput まで運び、web-shell が連続する TODO スナップショットの差分から
  // タスクごとのトークン数・時間の内訳を出せるようにする。
  const stats = meta && isRecord(meta['stats']) ? meta['stats'] : undefined;
  const todoPlan =
    meta && isRecord(meta['qwenTodoPlan']) ? meta['qwenTodoPlan'] : undefined;
  const planId = getString(todoPlan, 'id');
  const sessionWorkflow = meta?.['qwenSessionWorkflow'] === true;
  return {
    ...base,
    type: 'tool.update',
    toolCallId: planCallId,
    title: 'Updated Plan',
    status: 'completed',
    toolName: 'todo_write',
    toolKind: 'updated_plan',
    content: [
      {
        type: 'content',
        content: { type: 'text', text: contentText },
      },
    ],
    rawOutput: {
      entries,
      ...(stats ? { stats } : {}),
      ...(planId ? { plan: { id: planId, sourceCallId: planCallId } } : {}),
      ...(sessionWorkflow ? { sessionWorkflow: true } : {}),
    },
  };
}

// 【補足】計画エントリを Markdown のチェックリスト（- [x] 完了 / - [-] 実行中 / - [ ] 未着手）にする。
function formatPlanEntries(entries: readonly unknown[]): string {
  return entries
    .flatMap((entry): string[] => {
      if (!isRecord(entry)) return [];
      const content = getString(entry, 'content');
      if (!content) return [];
      const marker = getPlanEntryMarker(getString(entry, 'status'));
      return [`- [${marker}] ${content}`];
    })
    .join('\n');
}

function getPlanEntryMarker(status: string | undefined): string {
  switch (status) {
    case 'completed':
      return 'x';
    case 'in_progress':
      return '-';
    default:
      return ' ';
  }
}

/**
 * Pull `provenance` + `serverId` from the tool update payload, falling back
 * to the `mcp__<serverId>__<tool>` naming convention when the daemon
 * doesn't stamp the fields explicitly. Returns `undefined` for both when
 * provenance is genuinely unknown — UI defaults to `'unknown'` in that case.
 *
 * 日本語
 * ツール更新のペイロードから `provenance`（由来）と `serverId` を取り出す。daemon が
 * 明示的に付与していない場合は、`mcp__<serverId>__<tool>` という命名規則にフォールバックする。
 * 由来が本当に不明なら両方 `undefined` を返す — その場合 UI は既定で `'unknown'` とする。
 */
function extractToolProvenance(
  update: Record<string, unknown>,
  toolName: string | undefined,
): {
  provenance?: DaemonUiToolProvenance;
  serverId?: string;
} {
  const explicit = getString(update, 'provenance');
  const explicitServerId = getString(update, 'serverId');
  if (explicit === 'builtin' || explicit === 'mcp' || explicit === 'subagent') {
    return {
      provenance: explicit,
      ...(explicit === 'mcp' && explicitServerId
        ? { serverId: explicitServerId }
        : {}),
    };
  }
  // Heuristic fallback: MCP server tools follow `mcp__<serverId>__<tool>`.
  // 経験則によるフォールバック: MCP サーバーのツールは `mcp__<serverId>__<tool>` という名前になる。
  if (toolName && toolName.startsWith('mcp__')) {
    const rest = toolName.slice('mcp__'.length);
    const sep = rest.indexOf('__');
    if (sep > 0) {
      return { provenance: 'mcp', serverId: rest.slice(0, sep) };
    }
  }
  return {};
}

// 【補足】ループ検出による停止の詳細（ループの種類・理由・ツール呼び出し回数と上限）を読む。
function parseDaemonLoopStop(data: unknown): DaemonLoopStop | undefined {
  if (!isRecord(data)) return undefined;
  const loopType = getString(data, 'loopType');
  const loopReason = getString(data, 'loopReason');
  const toolCallCount = getFiniteNumber(data, 'toolCallCount');
  const toolCallLimit = getFiniteNumber(data, 'toolCallLimit');
  if (!loopType && !loopReason) return undefined;
  return {
    ...(loopType ? { loopType } : {}),
    ...(loopReason ? { loopReason } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(toolCallLimit !== undefined ? { toolCallLimit } : {}),
  };
}

// 【補足】文字列が既知のエラー種別ならその型として返し、未知なら undefined。
// `value as DaemonErrorKind` は型アサーション（Java のキャストに相当するが実行時チェックは無い）。
// 直前の Set による確認が実質的な実行時チェックになっている。
function asDaemonErrorKind(
  value: string | undefined,
): DaemonErrorKind | undefined {
  if (!value) return undefined;
  return DAEMON_ERROR_KIND_SET.has(value)
    ? (value as DaemonErrorKind)
    : undefined;
}

/**
 * Builds the `text` of a `debug` block that embeds an unrecognized or
 * malformed payload, capped at the producer. One such block is appended per
 * frame, so a high-frequency frame could otherwise accumulate 100KB blocks up
 * to the transcript block cap; capping here means a future debug branch
 * cannot drop the cap.
 *
 * 日本語
 * 未知または不正なペイロードを埋め込む `debug` ブロックの `text` を組み立てる。サイズ上限は
 * 生成側（ここ）でかける。このようなブロックはフレームごとに 1 件追加されるので、高頻度の
 * フレームがあると 100KB のブロックがトランスクリプトのブロック上限まで溜まりかねない。
 * ここで上限をかけておけば、将来 debug 分岐を追加しても上限が抜け落ちない。
 */
function debugBlockText(prefix: string, data: unknown): string {
  return capDetails(`${prefix}: ${stringifyRedactedJson(data)}`);
}

// 【補足】権限確認リクエスト（ツール実行の許可をユーザーに求める）を UI イベントにする。
// requestId は応答（許可/拒否）を daemon に返すときの照合キーなので必須。
// toolCall は機密項目を伏せ字にしたうえで UI に渡し、タイトルや選択肢を表示に使う。
function normalizePermissionRequest(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText('permission_request', event.data),
      },
    ];
  }

  const requestId = getString(event.data, 'requestId');
  if (!requestId) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText('permission_request', event.data),
      },
    ];
  }

  const toolCall =
    event.data['toolCall'] !== undefined
      ? redactSensitiveFields(event.data['toolCall'])
      : undefined;

  return [
    {
      ...base,
      type: 'permission.request',
      requestId,
      sessionId: getString(event.data, 'sessionId'),
      title: describeToolCall(toolCall),
      options: normalizePermissionOptions(event.data['options']),
      toolCall,
    },
  ];
}

// 【補足】権限確認の解決通知（誰かが許可/拒否した、またはタイムアウト等で解決した）。
// 複数クライアントが同じセッションを見ている場合、他クライアントの回答もこれで反映される。
function normalizePermissionResolved(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const requestId = getString(event.data, 'requestId');
  if (!requestId) {
    return [
      {
        ...base,
        type: 'debug',
        debugReason: 'malformed_payload',
        text: debugBlockText(event.type, event.data),
      },
    ];
  }
  // A4: the canonical voter is `data.voterClientId`; fall back to the
  // envelope `originatorClientId` (deprecated alias) for daemons predating
  // the rename. Both may be absent for no-voter resolutions (timer /
  // session-closed). `originatorClientId` stays on the base unchanged.
  // A4: 投票者（回答したクライアント）の正式な位置は `data.voterClientId`。改名前の
  // daemon 向けに、エンベロープの `originatorClientId`（非推奨の別名）にフォールバックする。
  // 投票者のいない解決（タイマー / セッション終了）ではどちらも無いことがある。
  // `originatorClientId` は base 上にそのまま残す。
  const voterClientId =
    getString(event.data, 'voterClientId') ?? base.originatorClientId;
  return [
    {
      ...base,
      type: 'permission.resolved',
      requestId,
      outcome: describePermissionOutcome(event.data),
      ...(voterClientId ? { voterClientId } : {}),
    },
  ];
}

// 【補足】session_update のペイロード本体を取り出す。`{ update: {...} }` の形なら中の
// update を、そうでなければ値そのものを返す（ワイヤ形式の 2 通りの包み方に対応）。
export function getSessionUpdatePayload(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const update = value['update'];
  return isRecord(update) ? update : value;
}

// 【補足】権限確認の選択肢（例: 「今回だけ許可」「常に許可」「拒否」）を正規化する。
// optionId が無いものは捨て、表示ラベルは label → title → name → optionId の順で選ぶ。
function normalizePermissionOptions(
  value: unknown,
): DaemonUiPermissionOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option): DaemonUiPermissionOption[] => {
    if (!isRecord(option)) return [];
    const optionId = getString(option, 'optionId');
    if (!optionId) return [];
    return [
      {
        optionId,
        label:
          getString(option, 'label') ??
          getString(option, 'title') ??
          getString(option, 'name') ??
          optionId,
        ...(getString(option, 'description')
          ? { description: getString(option, 'description') }
          : {}),
        raw: option,
      },
    ];
  });
}

// 【補足】解決結果を表示用文字列にする。例: 'selected:allow_once'、'cancelled'。
function describePermissionOutcome(value: unknown): string {
  if (!isRecord(value)) return stringifyJson(value);
  const outcome = value['outcome'];
  if (typeof outcome === 'string') return outcome;
  if (isRecord(outcome)) {
    const kind = getString(outcome, 'outcome') ?? 'selected';
    const optionId = getString(outcome, 'optionId');
    return optionId ? `${kind}:${optionId}` : kind;
  }
  return getFirstString(value, ['status', 'reason']) ?? stringifyJson(value);
}

// 【補足】権限確認のタイトル（どのツールの許可か）を決める。何も無ければ 'Tool permission'。
function describeToolCall(value: unknown): string {
  if (!isRecord(value)) return 'Tool permission';
  return (
    getString(value, 'title') ??
    getString(value, 'name') ??
    getString(value, 'kind') ??
    getString(value, 'toolName') ??
    'Tool permission'
  );
}

function getShellStream(value: unknown): 'stdout' | 'stderr' | undefined {
  const stream = getString(value, 'stream');
  return stream === 'stdout' || stream === 'stderr' ? stream : undefined;
}

// 【補足】data.source、無ければ data._meta.source を返す（'user-shell' 判定などに使う）。
function getSource(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = getString(value, 'source');
  if (direct) return direct;
  const meta = value['_meta'];
  return isRecord(meta) ? getString(meta, 'source') : undefined;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Session-meta + workspace + auth normalizers
 *
 * Each daemon event with a closed-shape `data` interface in `events.ts` gets
 * its own normalizer that validates required fields and emits a typed UI
 * event. Events with invalid payloads fall through to a `debug` text — UI
 * never silently drops a known event type, but malformed data is surfaced
 * for operator triage.
 *
 * 日本語
 * セッションメタ + ワークスペース + 認証の正規化関数群
 *
 * `events.ts` で閉じた形（決まったフィールドだけを持つ）の `data` インターフェースを持つ
 * daemon イベントには、それぞれ専用の正規化関数があり、必須フィールドを検証して型付き
 * UI イベントを出す。ペイロードが不正なイベントは `debug` テキストに落とす — 既知の
 * イベント型を UI が黙って捨てることは無く、不正なデータは運用者の調査用に表に出る。
 * ──────────────────────────────────────────────────────────────────────── */

// 【補足】不正ペイロード用の debug イベントを作る共通関数（理由文字列だけを載せ、
// ペイロード本体は載せない）。
function fallbackDebug(
  event: DaemonEvent,
  base: NormalizedEventBase,
  reason: string,
): DaemonUiEvent[] {
  return [
    {
      ...base,
      type: 'debug',
      debugReason: 'malformed_payload',
      text: `${event.type}: ${reason}`,
    },
  ];
}

function normalizeSessionMetadataUpdated(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  if (!sessionId) return fallbackDebug(event, base, 'missing sessionId');
  const displayName = getString(event.data, 'displayName');
  return [
    {
      ...base,
      type: 'session.metadata.changed',
      sessionId,
      ...(displayName !== undefined ? { displayName } : {}),
    },
  ];
}

// 【補足】成果物（artifact）の変更通知。action と artifactId の存在だけ確認し、
// 残りの形は DaemonSessionArtifactChange 型として信頼して渡す。
// `as unknown as T` は TS の二段階キャスト（型同士に互換性が無いときに強制変換する書き方）。
function normalizeArtifactChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  const change = isRecord(event.data) ? event.data['change'] : undefined;
  if (!sessionId || !isRecord(change)) {
    return fallbackDebug(event, base, 'malformed artifact_changed payload');
  }
  const action = getString(change, 'action');
  const artifactId = getString(change, 'artifactId');
  if (!action || !artifactId) {
    return fallbackDebug(event, base, 'missing action or artifactId');
  }
  return [
    {
      ...base,
      type: 'session.artifact.changed',
      sessionId,
      change: change as unknown as DaemonSessionArtifactChange,
    },
  ];
}

// 【補足】承認モード（ツール実行時に毎回確認するか、自動承認するか等）の変更通知。
// persisted は設定ファイルに永続化されたかどうか。
function normalizeApprovalModeChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const sessionId = getString(event.data, 'sessionId');
  const previous = getString(event.data, 'previous');
  const next = getString(event.data, 'next');
  if (!sessionId || !previous || !next) {
    return fallbackDebug(event, base, 'missing sessionId / previous / next');
  }
  const persisted =
    isRecord(event.data) && typeof event.data['persisted'] === 'boolean'
      ? (event.data['persisted'] as boolean)
      : false;
  return [
    {
      ...base,
      type: 'session.approval_mode.changed',
      sessionId,
      previous,
      next,
      persisted,
    },
  ];
}

// 【補足】メモリ（QWEN.md 等のエージェント用の記憶ファイル）の変更通知。2 形式ある:
//   - scope='managed': 自動管理メモリのタスクによる更新（source / taskId / touchedScopes）。
//   - scope='workspace' | 'global': ファイルへの直接書き込み（filePath / mode / bytesWritten）。
function normalizeMemoryChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const scope = getString(event.data, 'scope');
  if (scope === 'managed') {
    const source = getString(event.data, 'source');
    const taskId = getString(event.data, 'taskId');
    const touchedScopes = (event.data as Record<string, unknown> | undefined)?.[
      'touchedScopes'
    ];
    if (
      !(source && taskId && Array.isArray(touchedScopes)) ||
      touchedScopes.some((s) => s !== 'user' && s !== 'project')
    ) {
      return fallbackDebug(event, base, MALFORMED_MEMORY_CHANGED);
    }
    return [
      {
        ...base,
        type: 'workspace.memory.changed',
        scope,
        source,
        taskId,
        touchedScopes: touchedScopes as Array<'user' | 'project'>,
      },
    ];
  }
  const filePath = getString(event.data, 'filePath');
  const mode = getString(event.data, 'mode');
  // Use the `numberField` helper so NaN /
  // Infinity are rejected — every other numeric field in the normalizer
  // already routes through it. A daemon emitting `bytesWritten: NaN`
  // would otherwise propagate to renderers as `+NaNb`.
  // `numberField` ヘルパーを使い、NaN / Infinity を拒否する — 正規化処理の他の数値項目は
  // すべて既にこれを通している。そうしないと daemon が `bytesWritten: NaN` を出した場合、
  // 描画側に `+NaNb` として伝わってしまう。
  const bytesWritten = numberField(
    isRecord(event.data) ? event.data : undefined,
    'bytesWritten',
  );
  if (
    (scope !== 'workspace' && scope !== 'global') ||
    !filePath ||
    (mode !== 'append' && mode !== 'replace') ||
    bytesWritten === undefined
  ) {
    return fallbackDebug(event, base, MALFORMED_MEMORY_CHANGED);
  }
  return [
    {
      ...base,
      type: 'workspace.memory.changed',
      scope,
      filePath,
      mode,
      bytesWritten,
    },
  ];
}

// 【補足】サブエージェント定義（project / user レベル）の作成・更新・削除の通知。
function normalizeAgentChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const change = getString(event.data, 'change');
  const name = getString(event.data, 'name');
  const level = getString(event.data, 'level');
  if (
    (change !== 'created' && change !== 'updated' && change !== 'deleted') ||
    !name ||
    (level !== 'project' && level !== 'user')
  ) {
    return fallbackDebug(event, base, 'malformed agent_changed payload');
  }
  return [
    {
      ...base,
      type: 'workspace.agent.changed',
      change,
      name,
      level,
    },
  ];
}

// 【補足】ツールの有効/無効の切り替え通知。
function normalizeToolToggled(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const toolName = getString(event.data, 'toolName');
  const enabled =
    isRecord(event.data) && typeof event.data['enabled'] === 'boolean'
      ? (event.data['enabled'] as boolean)
      : undefined;
  if (!toolName || enabled === undefined) {
    return fallbackDebug(event, base, 'malformed tool_toggled payload');
  }
  return [
    {
      ...base,
      type: 'workspace.tool.toggled',
      toolName,
      enabled,
    },
  ];
}

// 【補足】設定値の変更通知。isSettingsChangedData() で形が正しい場合のみ mutation
// （変更内容の詳細）を付ける。
function normalizeSettingsChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const key = getString(event.data, 'key');
  const scope = getString(event.data, 'scope');
  if (!key) {
    return fallbackDebug(event, base, 'malformed settings_changed payload');
  }
  const mutation = isSettingsChangedData(event.data) && event.data.mutation;
  return [
    {
      ...base,
      type: 'workspace.settings.changed',
      key,
      scope: scope ?? 'workspace',
      value: isRecord(event.data) ? event.data['value'] : undefined,
      ...(mutation ? { mutation } : {}),
    },
  ];
}

// 【補足】設定ファイル全体の再読み込み通知。専用の UI イベント型は作らず、
// key='settings_reloaded' の設定変更イベントとして表現する。
function normalizeSettingsReloaded(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'malformed settings_reloaded payload');
  }
  return [
    {
      ...base,
      type: 'workspace.settings.changed',
      key: 'settings_reloaded',
      scope: 'workspace',
      value: event.data,
    },
  ];
}

// 【補足】ワークスペース初期化（/init 等で QWEN.md を作成・上書き・何もしない）の通知。
function normalizeWorkspaceInitialized(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const path = getString(event.data, 'path');
  const action = getString(event.data, 'action');
  if (
    !path ||
    (action !== 'created' && action !== 'overwrote' && action !== 'noop')
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed workspace_initialized payload',
    );
  }
  return [{ ...base, type: 'workspace.initialized', path, action }];
}

// 【補足】フォルダの信頼（trust）状態の変更要求。信頼されていないフォルダでは
// エージェントの一部機能が制限されるため、UI でユーザーに確認を促すのに使う。
function normalizeTrustChangeRequested(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const workspaceCwd = getString(event.data, 'workspaceCwd');
  const desiredState = getString(event.data, 'desiredState');
  const reason = getString(event.data, 'reason');
  if (
    !workspaceCwd ||
    (desiredState !== 'trusted' && desiredState !== 'untrusted')
  ) {
    return fallbackDebug(event, base, 'bad trust_change_requested payload');
  }
  return [
    {
      ...base,
      type: 'workspace.trust.change.requested',
      workspaceCwd,
      desiredState,
      ...(reason !== undefined ? { reason } : {}),
    },
  ];
}

// 【補足】GitHub 連携のセットアップ（ワークフローファイルの配置等）完了通知。
function normalizeGithubSetupCompleted(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const releaseTag = getString(event.data, 'releaseTag');
  const readmeUrl = getString(event.data, 'readmeUrl');
  if (!releaseTag || !readmeUrl || !isRecord(event.data)) {
    return fallbackDebug(
      event,
      base,
      'malformed github_setup_completed payload',
    );
  }
  const workflows = event.data['workflows'];
  const warnings = event.data['warnings'];
  return [
    {
      ...base,
      type: 'workspace.github.setup.completed',
      releaseTag,
      readmeUrl,
      ...(typeof event.data['secretsUrl'] === 'string'
        ? { secretsUrl: event.data['secretsUrl'] }
        : {}),
      workflows: Array.isArray(workflows) ? workflows : [],
      gitignore: event.data['gitignore'],
      warnings: Array.isArray(warnings)
        ? warnings.filter(
            (warning): warning is string => typeof warning === 'string',
          )
        : [],
    },
  ];
}

// 【補足】MCP サーバーの同時起動数の予算（budget）に近づいた/超えたことの警告。
// mode='warn' は警告のみ、'enforce' は上限を強制する運用。
function normalizeMcpBudgetWarning(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'non-object payload');
  }
  const liveCount = numberField(event.data, 'liveCount');
  const reservedCount = numberField(event.data, 'reservedCount');
  const budget = numberField(event.data, 'budget');
  const thresholdRatio = numberField(event.data, 'thresholdRatio');
  const mode = getString(event.data, 'mode');
  if (
    liveCount === undefined ||
    reservedCount === undefined ||
    budget === undefined ||
    thresholdRatio === undefined ||
    (mode !== 'warn' && mode !== 'enforce')
  ) {
    return fallbackDebug(event, base, 'malformed mcp_budget_warning payload');
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.budget_warning',
      liveCount,
      reservedCount,
      budget,
      thresholdRatio,
      mode,
    },
  ];
}

// 【補足】予算切れ（budget_exhausted）で起動を拒否された MCP サーバー群の通知。
// 形の正しいエントリだけを残し（filter の型ガードで null を除外）、1 件も無ければ不正扱い。
function normalizeMcpChildRefused(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  if (!isRecord(event.data)) {
    return fallbackDebug(event, base, 'non-object payload');
  }
  const refusedServers = Array.isArray(event.data['refusedServers'])
    ? (event.data['refusedServers'] as unknown[])
        .filter(isRecord)
        .map((s) => {
          const name = getString(s, 'name');
          const transport = getString(s, 'transport');
          const reason = getString(s, 'reason');
          if (!name || !transport || reason !== 'budget_exhausted') return null;
          return {
            name,
            transport,
            reason: 'budget_exhausted' as const,
          };
        })
        .filter(
          (
            v,
          ): v is {
            name: string;
            transport: string;
            reason: 'budget_exhausted';
          } => v !== null,
        )
    : [];
  const budget = numberField(event.data, 'budget');
  const liveCount = numberField(event.data, 'liveCount');
  const reservedCount = numberField(event.data, 'reservedCount');
  if (
    refusedServers.length === 0 ||
    budget === undefined ||
    liveCount === undefined ||
    reservedCount === undefined
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed mcp_child_refused_batch payload',
    );
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.child_refused',
      refusedServers,
      budget,
      liveCount,
      reservedCount,
    },
  ];
}

// 【補足】MCP サーバーの再起動完了（所要時間付き）。
function normalizeMcpServerRestarted(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const serverName = getString(event.data, 'serverName');
  const durationMs = numberField(event.data, 'durationMs');
  if (!serverName || durationMs === undefined) {
    return fallbackDebug(event, base, 'malformed mcp_server_restarted payload');
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.server_restarted',
      serverName,
      durationMs,
    },
  ];
}

// 【補足】MCP サーバーの再起動拒否。理由は既知の 4 種類（実行中 / 無効化中 / 予算超過 /
// 要認証）に限る。
function normalizeMcpServerRestartRefused(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const serverName = getString(event.data, 'serverName');
  const reason = getString(event.data, 'reason');
  if (!serverName || !reason || !MCP_RESTART_REFUSED_REASONS.has(reason)) {
    return fallbackDebug(
      event,
      base,
      'malformed mcp_server_restart_refused payload',
    );
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.server_restart_refused',
      serverName,
      reason: reason as
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required',
    },
  ];
}

// 【補足】MCP サーバーの追加・削除・設定変更。mcp_server_added / _removed は
// fixedAction 付きで呼ばれ、フィールド名が 'name' になる点に注意（ワイヤ形式の違い）。
function normalizeMcpServerChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
  fixedAction?: 'added' | 'removed',
): DaemonUiEvent[] {
  const serverName = getString(event.data, fixedAction ? 'name' : 'serverName');
  const action = fixedAction ?? getString(event.data, 'action');
  if (
    !serverName ||
    !action ||
    ![
      'added',
      'removed',
      'approve',
      'enable',
      'disable',
      'authenticate',
      'clear-auth',
    ].includes(action)
  ) {
    return fallbackDebug(event, base, `malformed ${event.type} payload`);
  }
  return [
    {
      ...base,
      type: 'workspace.mcp.server_changed',
      serverName,
      action: action as
        | 'added'
        | 'removed'
        | 'approve'
        | 'enable'
        | 'disable'
        | 'authenticate'
        | 'clear-auth',
    },
  ];
}

// 【補足】拡張機能（extensions）のインストール・有効化・更新・削除などの結果通知。
function normalizeExtensionsChanged(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const refreshed = numberField(event.data, 'refreshed');
  const failed = numberField(event.data, 'failed');
  const status = getString(event.data, 'status');
  const source = getString(event.data, 'source');
  const name = getString(event.data, 'name');
  const version = getString(event.data, 'version');
  const error = getString(event.data, 'error');
  if (refreshed === undefined || failed === undefined) {
    return fallbackDebug(event, base, 'malformed extensions_changed payload');
  }
  if (
    status !== undefined &&
    status !== 'installed' &&
    status !== 'enabled' &&
    status !== 'disabled' &&
    status !== 'updated' &&
    status !== 'uninstalled' &&
    status !== 'failed'
  ) {
    return fallbackDebug(event, base, 'malformed extensions_changed payload');
  }
  return [
    {
      ...base,
      type: 'workspace.extensions.changed',
      refreshed,
      failed,
      ...(status ? { status } : {}),
      ...(source ? { source } : {}),
      ...(name ? { name } : {}),
      ...(version ? { version } : {}),
      ...(error ? { error } : {}),
    },
  ];
}

// 【補足】以下 5 つはデバイスフロー認証の各段階（開始 / ポーリング間隔の延長要求 /
// 認可成功 / 失敗 / キャンセル）を UI イベントにする。providerId は既知のもの
// （qwen / qwen-oauth）だけ受け付ける。
function normalizeAuthDeviceFlowStarted(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const providerId = getString(event.data, 'providerId');
  const expiresAt = numberField(event.data, 'expiresAt');
  if (
    !deviceFlowId ||
    !providerId ||
    !DEVICE_FLOW_PROVIDER_SET.has(providerId) ||
    expiresAt === undefined
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_started payload',
    );
  }
  return [
    {
      ...base,
      type: 'auth.device_flow.started',
      deviceFlowId,
      providerId: providerId as DaemonAuthProviderId,
      expiresAt,
    },
  ];
}

function normalizeAuthDeviceFlowThrottled(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const intervalMs = numberField(event.data, 'intervalMs');
  if (!deviceFlowId || intervalMs === undefined) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_throttled payload',
    );
  }
  return [
    {
      ...base,
      type: 'auth.device_flow.throttled',
      deviceFlowId,
      intervalMs,
    },
  ];
}

function normalizeAuthDeviceFlowAuthorized(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const providerId = getString(event.data, 'providerId');
  if (
    !deviceFlowId ||
    !providerId ||
    !DEVICE_FLOW_PROVIDER_SET.has(providerId)
  ) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_authorized payload',
    );
  }
  const expiresAt = numberField(event.data, 'expiresAt');
  const accountAlias = getString(event.data, 'accountAlias');
  return [
    {
      ...base,
      type: 'auth.device_flow.authorized',
      deviceFlowId,
      providerId: providerId as DaemonAuthProviderId,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(accountAlias ? { accountAlias } : {}),
    },
  ];
}

function normalizeAuthDeviceFlowFailed(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  const errorKind = getString(event.data, 'errorKind');
  if (!deviceFlowId || !isDeviceFlowErrorKind(errorKind)) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_failed payload',
    );
  }
  const hint = getString(event.data, 'hint');
  return [
    {
      ...base,
      type: 'auth.device_flow.failed',
      deviceFlowId,
      errorKind,
      ...(hint ? { hint } : {}),
    },
  ];
}

/**
 * Known closed-set of `DaemonAuthDeviceFlowErrorKind` values, exported as
 * documentation of the canonical kinds the daemon emits today.
 *
 * Both reviewers noted that the
 * suggested strict validation against this set. We intentionally keep
 * lenient pass-through — the public type
 * `DaemonAuthDeviceFlowSdkErrorKind` explicitly includes `(string & {})`
 * as a forward-compat escape hatch so future daemon emissions of new
 * kinds remain typed-acceptable AND propagate end-to-end without an SDK
 * release. The existing test `keeps future auth_device_flow_failed
 * errorKind values observable` enforces this contract.
 *
 * Downstream consumers `switch(errorKind)` exhaustively MUST include a
 * `default:` arm for the open `(string & {})` case — the typed
 * known-set arms cover the listed kinds. The known set is referenced
 * here in code only so it surfaces in IDE hovers / type-doc tooling.
 *
 * 日本語
 * `DaemonAuthDeviceFlowErrorKind` の既知の閉じた値の集合。daemon が現在出す正式な種類の
 * 文書として公開している。
 *
 * 両レビュアーから、この集合に対して厳密に検証すべきという提案があった。しかし意図的に
 * 寛容な素通し（pass-through）のままにしている — 公開型 `DaemonAuthDeviceFlowSdkErrorKind` は
 * 前方互換のための逃げ道として `(string & {})` を明示的に含んでおり、将来 daemon が新しい種類を
 * 出しても型として受け入れられ、かつ SDK のリリース無しで端から端まで伝わるようにしている。
 * 既存のテスト `keeps future auth_device_flow_failed errorKind values observable` が
 * この契約を守らせている。
 *
 * `switch(errorKind)` で網羅的に分岐する後段の利用者は、開いた `(string & {})` のケースのために
 * 必ず `default:` 分岐を含めること — 型付きの既知集合の分岐は列挙した種類しかカバーしない。
 * この既知集合をコード上で参照しているのは、IDE のホバー表示や型ドキュメント生成ツールに
 * 出てくるようにするためだけである。
 * 【補足】`as const` は配列をリテラル型の読み取り専用タプルにする。`satisfies` は
 * 「型を広げずに、指定した型に適合しているかだけをコンパイル時に確認する」演算子。
 * `(string & {})` は、既知のリテラル候補を IDE 補完に残しつつ任意の文字列も許すための TS の小技。
 */
export const KNOWN_DEVICE_FLOW_ERROR_KINDS = [
  'expired_token',
  'access_denied',
  'invalid_grant',
  'upstream_error',
  'persist_failed',
  'not_found_or_evicted',
] as const satisfies readonly DaemonAuthDeviceFlowSdkErrorKind[];

function isDeviceFlowErrorKind(
  value: unknown,
): value is DaemonAuthDeviceFlowSdkErrorKind {
  // Lenient pass-through. See `KNOWN_DEVICE_FLOW_ERROR_KINDS` above for
  // the canonical set; the `(string & {})` arm of the public type
  // tolerates anything else for forward-compat.
  // 寛容な素通し。正式な集合は上の `KNOWN_DEVICE_FLOW_ERROR_KINDS` を参照。公開型の
  // `(string & {})` 分岐が、前方互換のためにそれ以外の値も許容する。
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeAuthDeviceFlowCancelled(
  event: DaemonEvent,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const deviceFlowId = getString(event.data, 'deviceFlowId');
  if (!deviceFlowId) {
    return fallbackDebug(
      event,
      base,
      'malformed auth_device_flow_cancelled payload',
    );
  }
  return [{ ...base, type: 'auth.device_flow.cancelled', deviceFlowId }];
}

// 【補足】プロンプトのキャンセル情報（経過時間・キャンセル時刻）を prompt.cancelled
// イベントにする。必須値が揃わなければ何も出さない。serverTimestamp は
// キャンセル時刻（cancelledAt）で上書きする。
// turn_complete（stopReason='cancelled'）と agent_message_chunk の _meta.promptCancelled から呼ばれる。
function normalizePromptCancellation(
  value: unknown,
  base: NormalizedEventBase,
): DaemonUiEvent[] {
  const elapsedMs = numberField(value, 'elapsedMs');
  const cancelledAt = numberField(value, 'cancelledAt');
  const promptId = stringField(value, 'promptId') ?? base.promptId;
  if (
    !promptId ||
    elapsedMs === undefined ||
    elapsedMs < 0 ||
    cancelledAt === undefined
  )
    return [];
  return [
    {
      ...base,
      type: 'prompt.cancelled',
      promptId,
      elapsedMs,
      serverTimestamp: cancelledAt,
    },
  ];
}

// 【補足】レコードから有限の数値を取り出す（NaN / Infinity / 非数値は undefined）。
function numberField(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

// 【補足】レコードから空でない文字列を取り出す。
function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
