/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ServeSessionSupportedCommandsStatus } from '@qwen-code/acp-bridge/status';

// 【補足】このファイルの役割: ワークスペースが「未信頼（untrusted）」のとき、セッション情報や
// イベントから workflows 関連の要素（/workflows コマンド、workflow_mode 設定オプション、
// 保存済みワークフロー一覧）を取り除く（redact）ユーティリティ群。
// - 呼び出し元: serve/routes/session.ts、serve/routes/sse-events.ts、
//   serve/routes/standalone-sessions.ts、serve/acp-http/dispatch.ts。
// - どの関数も入力オブジェクトを書き換えず、新しいオブジェクトを作って返す（不変更新）。
//   redactWorkflowMode* と redactWorkflowsFromAvailableCommandsEvent は除去対象が無ければ
//   元の参照をそのまま返すので `===` で変化有無を判定できる（内部でもそれを利用している）。
//   redactWorkflowsFromSupportedCommands と、再生配列を持つ場合の redactWorkflowsFromReplayArrays は
//   常に新しいオブジェクトを返す。

// The daemon's workspace trust verdict never reaches the ACP child's
// workflow gate, so the daemon boundary redacts the surfaces itself with the
// same fail-closed shape the child produces when its own gate denies them.
//
// 日本語
// デーモンが下したワークスペースの信頼判定は ACP 子プロセス側のワークフローゲートには
// 届かない。そのためデーモンの境界で自ら該当部分を取り除き、子プロセス自身のゲートが
// 拒否したときと同じ「フェイルクローズ（fail-closed: 迷ったら無効側に倒す）」の形にそろえる。
// 【補足】この関数はサポート済みコマンド状態から 'workflows' コマンドを除外し、
// workflowsEnabled=false・savedWorkflows=[] に固定する。
export function redactWorkflowsFromSupportedCommands(
  status: ServeSessionSupportedCommandsStatus,
): ServeSessionSupportedCommandsStatus {
  return {
    ...status,
    availableCommands: status.availableCommands.filter(
      (command) => command.name !== 'workflows',
    ),
    workflowsEnabled: false,
    savedWorkflows: [],
  };
}

// 【補足】configOptions から id === 'workflow_mode' の項目を除く。
// ジェネリクス `<T extends {...}>` は「configOptions を持つ任意の型 T」を受け取り、
// 同じ型 T を返すことを表す（Java の <T extends X> と同様の上限境界）。
export function redactWorkflowModeFromConfigOptions<
  T extends { configOptions?: unknown[] | null },
>(state: T): T {
  if (!Array.isArray(state.configOptions)) return state;
  const configOptions = state.configOptions.filter(
    (option) => asRecord(option)?.['id'] !== 'workflow_mode',
  );
  return configOptions.length === state.configOptions.length
    ? state
    : { ...state, configOptions };
}

// 【補足】セッションの state.configOptions に上記の除去を適用する薄いラッパー。
export function redactWorkflowModeFromSessionState<
  T extends { state?: { configOptions?: unknown[] | null } },
>(session: T): T {
  if (!session.state) return session;
  const state = redactWorkflowModeFromConfigOptions(session.state);
  return state === session.state ? session : { ...session, state };
}

// 【補足】SSE などで配信される 'session_update' イベント 1 件を対象に除去する。
// イベントの data には 2 つの形がありうる:
// - ラップ形式: data.update.sessionUpdate（ACP の通知形式そのまま）
// - フラット形式: data.sessionUpdate
// sessionUpdate が 'config_option_update' なら workflow_mode を、
// 'available_commands_update' なら 'workflows' コマンドを取り除く。
// 何も除去しなかった場合は元の event をそのまま返す（不要なコピーを避ける）。
export function redactWorkflowsFromAvailableCommandsEvent<
  T extends { type: string; data: unknown },
>(event: T): T {
  if (event.type !== 'session_update') return event;
  const data = asRecord(event.data);
  if (!data) return event;
  const wrapped = asRecord(data['update']);
  const flat = !wrapped && data['sessionUpdate'] !== undefined;
  const candidate = flat ? data : wrapped;
  if (!candidate) return event;
  let nextCandidate: Record<string, unknown>;
  if (candidate['sessionUpdate'] === 'config_option_update') {
    const configOptions = candidate['configOptions'];
    if (!Array.isArray(configOptions)) return event;
    nextCandidate = redactWorkflowModeFromConfigOptions({
      ...candidate,
      configOptions,
    });
    if (nextCandidate['configOptions'] === configOptions) return event;
  } else if (candidate['sessionUpdate'] === 'available_commands_update') {
    const availableCommands = candidate['availableCommands'];
    if (!Array.isArray(availableCommands)) return event;
    const filteredCommands = availableCommands.filter(
      (command) => asRecord(command)?.['name'] !== 'workflows',
    );
    if (filteredCommands.length === availableCommands.length) return event;
    nextCandidate = { ...candidate, availableCommands: filteredCommands };
  } else {
    return event;
  }
  if (flat) return { ...event, data: nextCandidate };
  return { ...event, data: { ...data, update: nextCandidate } };
}

// 【補足】セッションの再接続時に再生（replay）されるイベント配列
// （compactedReplay / liveJournal / lifecycleReplay）すべてに上記イベント単位の除去を適用する。
// 再生配列が 1 つも無ければ state の除去だけで済ませる。
export function redactWorkflowsFromReplayArrays<
  T extends {
    state?: { configOptions?: unknown[] | null };
    compactedReplay?: BridgeEvent[];
    liveJournal?: BridgeEvent[];
    lifecycleReplay?: BridgeEvent[];
  },
>(session: T): T {
  if (
    !session.compactedReplay &&
    !session.liveJournal &&
    !session.lifecycleReplay
  )
    return redactWorkflowModeFromSessionState(session);
  return {
    ...redactWorkflowModeFromSessionState(session),
    ...(session.compactedReplay
      ? {
          compactedReplay: session.compactedReplay.map(
            redactWorkflowsFromAvailableCommandsEvent,
          ),
        }
      : {}),
    ...(session.lifecycleReplay
      ? {
          lifecycleReplay: session.lifecycleReplay.map(
            redactWorkflowsFromAvailableCommandsEvent,
          ),
        }
      : {}),
    ...(session.liveJournal
      ? {
          liveJournal: session.liveJournal.map(
            redactWorkflowsFromAvailableCommandsEvent,
          ),
        }
      : {}),
  };
}

// 【補足】unknown 値が「配列でない通常のオブジェクト」ならレコード型として返す型ガード的ヘルパー。
// typeof null === 'object' になる JavaScript の仕様のため null を明示的に除外している。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
