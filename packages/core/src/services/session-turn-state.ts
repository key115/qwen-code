/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseHookLifecycle } from '../telemetry/hook-lifecycle-contract.js';
import type { ChatRecord } from './chatRecordingService.js';
import { getRecordRewindId } from './session-api-history.js';
import { readFileHistorySnapshotPayload } from './session-file-history-state.js';

// 【補足】このファイルの役割: 保存済みのチャット記録（ChatRecord の配列、JSONL トランスクリプト）を
// 先頭から走査し、「ターン（ユーザーの 1 プロンプトとそれに続くモデル応答のまとまり）」に関する状態を復元する。
// - initialTurn: セッション再開（resume）時に次のプロンプト ID の連番をどこから続けるか
// - turnParentUuids / turnPromptIds / turnDaemonPromptIds: 巻き戻し（rewind）で使う各ターンの境界情報
// - backgroundNotificationTaskIds: 既に通知済みのバックグラウンドタスク ID
// 主な呼び出し元: packages/core/src/services/chatRecordingService.ts の rebuildTurnBoundaries()、
// packages/core/src/services/session-transcript-reader.ts（ストリーミング読み込み時に Accumulator を使用）、
// packages/cli/src/ui/utils/resumeHistoryUtils.ts / packages/cli/src/nonInteractive/session.ts（computeInitialTurnFromHistory）。

// 【補足】collectSessionTurnState() の戻り値。各配列は同じ添字で 1 ターンに対応する（並行配列）。
export interface SessionTurnState {
  initialTurn: number;
  turnParentUuids: Array<string | null>;
  turnPromptIds: Array<string | undefined>;
  turnDaemonPromptIds: Array<string | undefined>;
  backgroundNotificationTaskIds: string[];
}

// 【補足】1 件の ChatRecord から抽出した「ターン集計に必要な情報だけ」を持つ中間表現。
// 記録本体を保持せずにヒントだけ蓄積できるので、巨大なトランスクリプトを逐次読みする
// session-transcript-reader.ts でもメモリを節約できる。`?:` はオプショナル（省略可能）プロパティ。
// - promptTurn: プロンプト ID `${sessionId}########N` から読み取ったターン番号 N の最大値
// - countsAsUserPrompt: このセッション自身の記録で、実際にユーザーが入力したプロンプト（空でないテキスト）か
// - turnParentUuid: ターン開始記録の親 UUID（undefined なら「ターン開始ではない」、null なら「先頭」）
// - hookTurn: フック（hook）のライフサイクル遠隔測定から得た、ターン開始時点の親 UUID
export interface SessionTurnRecordHint {
  promptTurn?: number;
  countsAsUserPrompt: boolean;
  turnParentUuid?: string | null;
  turnPromptId?: string;
  turnDaemonPromptId?: string;
  backgroundNotificationTaskId?: string;
  hookTurn?: { promptId: string; parentUuid: string | null };
}

// 【補足】記録を 1 件ずつ add()/addHint() で流し込み、最後に finish() で SessionTurnState を得る
// 逐次集計器（Java でいう Builder / Collector に近い）。
export class SessionTurnStateAccumulator {
  private maxPromptTurn = 0;
  private userMessageCount = 0;
  private readonly turnParentUuids: Array<string | null> = [];
  private readonly turnPromptIds: Array<string | undefined> = [];
  private readonly turnDaemonPromptIds: Array<string | undefined> = [];
  private readonly backgroundNotificationTaskIds = new Set<string>();
  private readonly hookTurnParents = new Map<string, string | null>();
  private readonly recordedPromptIds = new Set<string>();

  // 【補足】`private readonly sessionId` はパラメータプロパティ構文（TypeScript 固有）。
  // コンストラクタ引数の宣言だけで同名の private フィールドが作られ代入される。
  constructor(private readonly sessionId: string) {}

  add(record: ChatRecord): void {
    this.addHint(getSessionTurnRecordHint(record, this.sessionId));
  }

  addHint(hint: SessionTurnRecordHint): void {
    // 【補足】手順:
    // 1. フック記録が先に来た場合、そのプロンプト ID の「ターン開始時の親 UUID」を仮置きする
    //    （同じプロンプトのユーザー記録がまだ記録されていないときだけ。最初の 1 件を優先）。
    // 2. ユーザープロンプト数・最大ターン番号を更新する。
    // 3. ターン開始記録なら、フック由来の親 UUID があればそれを優先して境界として登録する。
    //    フックはユーザー記録より前に書かれることがあり、巻き戻し時にフック出力も含めて
    //    消すには、より手前の親 UUID を境界にする必要がある【推測】。
    // 4. バックグラウンド通知のタスク ID を集める（Set なので重複排除）。
    if (
      hint.hookTurn &&
      !this.recordedPromptIds.has(hint.hookTurn.promptId) &&
      !this.hookTurnParents.has(hint.hookTurn.promptId)
    ) {
      this.hookTurnParents.set(
        hint.hookTurn.promptId,
        hint.hookTurn.parentUuid,
      );
    }
    if (hint.countsAsUserPrompt) {
      this.userMessageCount += 1;
    }
    if (hint.promptTurn !== undefined) {
      this.maxPromptTurn = Math.max(this.maxPromptTurn, hint.promptTurn);
    }
    if (hint.turnParentUuid !== undefined) {
      const promptId = hint.turnPromptId;
      this.turnParentUuids.push(
        promptId && this.hookTurnParents.has(promptId)
          ? this.hookTurnParents.get(promptId)!
          : hint.turnParentUuid,
      );
      if (promptId) {
        this.recordedPromptIds.add(promptId);
        this.hookTurnParents.delete(promptId);
      }
      this.turnPromptIds.push(hint.turnPromptId);
      this.turnDaemonPromptIds.push(hint.turnDaemonPromptId);
    }
    if (hint.backgroundNotificationTaskId !== undefined) {
      this.backgroundNotificationTaskIds.add(hint.backgroundNotificationTaskId);
    }
  }

  // 【補足】集計結果を返す。プロンプト ID 由来のターン番号があればそれを優先し、
  // 無い（古い形式の記録など）場合はユーザープロンプト数で代用する。
  // 配列はスプレッド `[...x]` でコピーして返し、内部状態が外から変更されないようにしている。
  finish(): SessionTurnState {
    return {
      initialTurn:
        this.maxPromptTurn > 0 ? this.maxPromptTurn : this.userMessageCount,
      turnParentUuids: [...this.turnParentUuids],
      turnPromptIds: [...this.turnPromptIds],
      turnDaemonPromptIds: [...this.turnDaemonPromptIds],
      backgroundNotificationTaskIds: [...this.backgroundNotificationTaskIds],
    };
  }
}

// 【補足】1 件の記録からヒントを作る純粋関数。
// - 記録に含まれるすべてのプロンプト ID（本体・遠隔測定・ファイル履歴スナップショット）から最大ターン番号を得る。
// - type === 'user' でも、ゴール実行・通知・cron・ターン途中の追加メッセージ・リアルタイム・
//   エージェント間メッセージなど「新しいターンを開始しない」サブタイプはターン境界にしない。
// - 戻り値は条件付きスプレッド `...(cond ? { key } : {})` で、該当しないプロパティを
//   キーごと省略している（undefined 値のキーを作らないための TypeScript/JS の定番パターン）。
export function getSessionTurnRecordHint(
  record: ChatRecord,
  sessionId: string,
): SessionTurnRecordHint {
  let promptTurn: number | undefined;
  for (const promptId of getRecordPromptIds(record)) {
    const candidate = parseSessionPromptTurn(promptId, sessionId);
    if (candidate !== undefined) {
      promptTurn = Math.max(promptTurn ?? 0, candidate);
    }
  }
  const turnParentUuid =
    record.type === 'user' &&
    record.subtype !== 'goal_runtime' &&
    record.subtype !== 'notification' &&
    record.subtype !== 'cron' &&
    record.subtype !== 'mid_turn_user_message' &&
    record.subtype !== 'realtime_message' &&
    record.subtype !== 'agent_mention' &&
    record.subtype !== 'agent_message'
      ? (record.parentUuid ?? null)
      : undefined;
  const backgroundTask =
    record.subtype === 'notification'
      ? (
          record.systemPayload as
            | { backgroundTask?: { taskId?: unknown } }
            | undefined
        )?.backgroundTask
      : undefined;
  const hook =
    record.type === 'system' && record.subtype === 'ui_telemetry'
      ? parseHookLifecycle(
          (record.systemPayload as { uiEvent?: unknown } | undefined)?.uiEvent,
        )
      : undefined;
  return {
    ...(hook && hook.sessionId === sessionId
      ? {
          hookTurn: {
            promptId: hook.promptId,
            parentUuid: record.parentUuid ?? null,
          },
        }
      : {}),
    ...(promptTurn !== undefined ? { promptTurn } : {}),
    countsAsUserPrompt:
      record.sessionId === sessionId && isUserPromptRecord(record),
    ...(turnParentUuid !== undefined
      ? {
          turnParentUuid,
          turnPromptId: getRecordRewindId(record),
          turnDaemonPromptId: record.daemonPromptId,
        }
      : {}),
    ...(typeof backgroundTask?.taskId === 'string'
      ? { backgroundNotificationTaskId: backgroundTask.taskId }
      : {}),
  };
}

// 【補足】記録配列全体からターン状態をまとめて計算する便利関数（メモリ上に全記録がある場合用）。
export function collectSessionTurnState(
  records: readonly ChatRecord[],
  sessionId: string,
): SessionTurnState {
  const accumulator = new SessionTurnStateAccumulator(sessionId);
  for (const record of records) accumulator.add(record);
  return accumulator.finish();
}

// 【補足】再開したセッションで「これまでに使った最後のターン番号」を返す。
// 呼び出し側（packages/cli/src/ui/utils/resumeHistoryUtils.ts など）は +1 して次のプロンプト ID を採番する。
export function computeInitialTurnFromHistory(
  records: readonly ChatRecord[],
  sessionId: string,
): number {
  return collectSessionTurnState(records, sessionId).initialTurn;
}

// 【補足】1 件の記録に埋め込まれているプロンプト ID を、3 つの置き場所から集める:
// 記録本体の promptId、system 記録の遠隔測定（uiEvent）、ファイル履歴スナップショット。
// ChatRecord 型に promptId が無い記録もあるため `as { promptId?: unknown }` で緩く読み、typeof で検査している。
function getRecordPromptIds(record: ChatRecord): string[] {
  const promptIds: string[] = [];
  const recordPromptId = (record as { promptId?: unknown }).promptId;
  if (typeof recordPromptId === 'string') promptIds.push(recordPromptId);
  const telemetryPromptId = readTelemetryPromptId(record.systemPayload);
  if (telemetryPromptId) promptIds.push(telemetryPromptId);
  const snapshotPayload = readFileHistorySnapshotPayload(record);
  if (snapshotPayload) {
    for (const snapshot of snapshotPayload.snapshots) {
      if (typeof snapshot?.promptId === 'string') {
        promptIds.push(snapshot.promptId);
      }
    }
  }
  return promptIds;
}

// 【補足】遠隔測定ペイロードからプロンプト ID を読む。フックのライフサイクルイベントならその promptId、
// それ以外は uiEvent.prompt_id。`unknown` 型の値を `in` 演算子と typeof で段階的に絞り込む（型ガード）。
function readTelemetryPromptId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || !('uiEvent' in payload)) {
    return undefined;
  }
  const uiEvent = (payload as { uiEvent?: unknown }).uiEvent;
  const hook = parseHookLifecycle(uiEvent);
  if (hook) return hook.promptId;
  if (!uiEvent || typeof uiEvent !== 'object' || !('prompt_id' in uiEvent)) {
    return undefined;
  }
  const promptId = (uiEvent as { prompt_id?: unknown }).prompt_id;
  return typeof promptId === 'string' ? promptId : undefined;
}

// 【補足】プロンプト ID `${sessionId}########N` から N を取り出す。
// 別セッションの ID や数字以外の接尾辞は undefined。N+1 が安全な整数範囲に収まらない値も
// 採番を続けられないため除外する（例: "abc########12" → 12）。
function parseSessionPromptTurn(
  promptId: string,
  sessionId: string,
): number | undefined {
  const promptIdPrefix = `${sessionId}########`;
  if (!promptId.startsWith(promptIdPrefix)) return undefined;
  const suffix = promptId.slice(promptIdPrefix.length);
  if (!/^\d+$/.test(suffix)) return undefined;
  const turn = Number(suffix);
  return Number.isSafeInteger(turn + 1) ? turn : undefined;
}

// 【補足】ユーザー入力としてカウントすべき記録か判定する（空白のみのテキストは数えない）。
function isUserPromptRecord(record: ChatRecord): boolean {
  if (
    record.type !== 'user' ||
    record.subtype === 'realtime_message' ||
    // Session multi-agent records never start a main-model turn.
    // セッション内マルチエージェントの記録は、メインモデルのターンを開始しない。
    record.subtype === 'agent_mention' ||
    record.subtype === 'agent_message'
  ) {
    return false;
  }
  return (
    record.message?.parts?.some(
      (part) => typeof part.text === 'string' && part.text.trim().length > 0,
    ) ?? false
  );
}
