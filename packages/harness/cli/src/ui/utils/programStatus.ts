/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Maps session state onto OSC 7501 program status records.
 *
 * Privacy: `msg` only ever carries fixed phrases, the first line of an error,
 * or a session title the user set explicitly. Prompt text and model output
 * never leave the TUI through this channel.
 */
// セッションの状態を OSC 7501 のプログラム状態レコードに対応付ける。
// プライバシーのため msg に含めるのは定型句、エラーの先頭行、またはユーザーが明示したセッション名だけ。
// この経路でプロンプトやモデルの出力を TUI の外に出すことはない。
//
// 【補足】このファイルの役割: OSC 7501（端末に「作業中/ユーザー入力待ち/完了/エラー」などの状態を
// 知らせるエスケープシーケンス）で送る内容を、セッション状態から決める純粋関数群。
// 端末側はタブのバッジや通知などに使える【推測】。シーケンスの文字列化は ink/termio/programStatus.ts、
// 実際の stdout への送信（前回との差分だけ）は ui/hooks/useProgramStatus.ts が行い、
// 入力の収集は ui/AppContainer.tsx が行う。
// 構成: メイン（ルート）レコード 1 件 + バックグラウンドのサブエージェントごとの子レコード（最大 32 件）。

import {
  ASK_USER_TOOL_NAME,
  CoreToolCallStatus,
  isActiveStatus,
  type UnifiedTask,
} from '@qwen-code/core';
import {
  formatProgramStatus,
  sanitizeProgramStatusId,
  type BlockedKind,
  type ProgramStatus,
} from '../../ink/termio/programStatus.js';
import type { TurnEnd } from '../hooks/localSession.shared.js';
import { StreamingState, type HistoryItemWithoutId } from '../types.js';

export interface ProgramStatusBlocker {
  kind?: BlockedKind;
  msg: string;
}

/** Everything that can hold the session waiting for the user. */
// ユーザー入力を待つ原因になり得るすべての状態。
export interface ProgramStatusBlockerInput {
  /** The session gate is waiting for the user. */
  // セッションの開始条件についてユーザーの応答を待っている。
  signInRequired: boolean;
  /** An MCP / provider authentication consent prompt is open. */
  // MCP またはプロバイダー認証への同意を求めるプロンプトが開いている。
  authConsentPending: boolean;
  pendingHistoryItems: HistoryItemWithoutId[];
  /** Tool names of prompts in the permission queue. */
  // 権限待ちキュー内のプロンプトに対応するツール名。
  permissionQueueToolNames: readonly string[];
  commandConfirmationPending: boolean;
  /** Folder trust, MCP approval, extension update, peer inbound, ... */
  // フォルダーの信頼、MCP の承認、拡張機能の更新、ピアからの受信など。
  otherApprovalPending: boolean;
}

// 【補足】msg に載せる定型句。プライバシーのため、ここ以外の自由文（プロンプト本文など）は送らない。
export const PROGRAM_STATUS_MESSAGES = {
  signIn: 'Sign-in required',
  authConsent: 'Authentication confirmation required',
  question: 'Answer requested by agent',
  toolConfirmation: 'Tool confirmation required',
  commandConfirmation: 'Confirmation required',
  approval: 'Approval required',
} as const;

/** Highest-priority reason the session is waiting for the user, if any. */
// ユーザーの応答待ちの理由があれば、最も優先度の高いものを返す。
export function getProgramStatusBlocker(
  input: ProgramStatusBlockerInput,
): ProgramStatusBlocker | undefined {
  // 【補足】優先順位: (1) サインイン要求 → (2) 認証の同意 → (3) エージェントからの質問（ask_user ツール）
  // → (4) ツール実行の承認 → (5) スラッシュコマンドの確認 → (6) その他の承認。
  // 質問をツール承認より優先するのは、ユーザーに求める行動（回答を書く）が異なるため【推測】。
  // 質問は確定前の履歴中のツール、または権限キューのどちらに居ても検出する。
  if (input.signInRequired) {
    return { kind: 'auth', msg: PROGRAM_STATUS_MESSAGES.signIn };
  }
  if (input.authConsentPending) {
    return { kind: 'auth', msg: PROGRAM_STATUS_MESSAGES.authConsent };
  }

  let toolAwaiting = false;
  for (const item of input.pendingHistoryItems) {
    if (item.type !== 'tool_group') continue;
    for (const tool of item.tools) {
      if (tool.status !== CoreToolCallStatus.AwaitingApproval) continue;
      if (tool.confirmationDetails?.type === ASK_USER_TOOL_NAME) {
        return { kind: 'question', msg: PROGRAM_STATUS_MESSAGES.question };
      }
      toolAwaiting = true;
    }
  }
  if (input.permissionQueueToolNames.includes(ASK_USER_TOOL_NAME)) {
    return { kind: 'question', msg: PROGRAM_STATUS_MESSAGES.question };
  }
  if (toolAwaiting || input.permissionQueueToolNames.length > 0) {
    return {
      kind: 'permission',
      msg: PROGRAM_STATUS_MESSAGES.toolConfirmation,
    };
  }
  if (input.commandConfirmationPending) {
    return {
      kind: 'permission',
      msg: PROGRAM_STATUS_MESSAGES.commandConfirmation,
    };
  }
  if (input.otherApprovalPending) {
    return { kind: 'permission', msg: PROGRAM_STATUS_MESSAGES.approval };
  }
  return undefined;
}

export interface MainProgramStatusInput {
  streamingState: StreamingState;
  /** Prompts waiting in the input queue. */
  // 入力キューで待機中のプロンプト。
  queued: boolean;
  blocker: ProgramStatusBlocker | undefined;
  lastTurnEnd: TurnEnd;
  /** A title the user set explicitly (`/rename`, resumed custom title). */
  // /rename や再開したセッションのカスタム名など、ユーザーが明示的に付けたタイトル。
  customSessionTitle?: string;
}

// 【補足】最初の空行でない行を返す（エラーメッセージの 1 行目だけを送るため）。
function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '') ?? text;
}

/** The root record. Blocked outranks working, which outranks the last turn. */
// ルートレコード。
// 処理停止を作業中より優先し、作業中を最後のターンの状態より優先する。
export function toMainProgramStatus(
  input: MainProgramStatusInput,
): ProgramStatus {
  // 【補足】状態の決め方: ユーザー待ちがあれば blocked、応答中またはキューに入力が残っていれば working、
  // 直前のターンが正常完了なら done、未実行・キャンセルなら idle、エラー終了なら error（1 行目だけ）。
  if (input.blocker) {
    return { state: 'blocked', kind: input.blocker.kind, msg: input.blocker.msg };
  }
  if (input.streamingState !== StreamingState.Idle || input.queued) {
    return { state: 'working', msg: input.customSessionTitle };
  }
  const end = input.lastTurnEnd;
  if (end === 'completed') {
    return { state: 'done', msg: input.customSessionTitle };
  }
  if (!end || end === 'cancelled') return { state: 'idle' };
  return { state: 'error', msg: firstLine(end.error) };
}

// 【補足】子レコードとして報告するタスクの種類（ローカルのサブエージェント、同一プロセス内の
// チームメンバー、ワークフロー）。端末側の表示が溢れないよう件数を MAX_SUBAGENT_RECORDS で制限する。
const SUBAGENT_TASK_TYPES = new Set<UnifiedTask['type']>([
  'local_agent',
  'in_process_teammate',
  'local_workflow',
]);
export const MAX_SUBAGENT_RECORDS = 32;

/** Child records for background agents, teammates and workflows. */
// バックグラウンドのエージェント、チームメンバー、ワークフローの子レコード。
export function toSubagentProgramStatuses(
  tasks: readonly UnifiedTask[],
): Array<ProgramStatus & { id: string }> {
  const records: Array<ProgramStatus & { id: string }> = [];
  // 【補足】稼働中または一時停止中のタスクだけを対象にし、待機中（isIdle）のチームメンバーや
  // プロトコルで使えない ID のタスクは除外する。ID 順に並べるのは、毎回同じ順で比較・送信して
  // 不要な再送を避けるため【推測】。
  for (const task of tasks) {
    if (!SUBAGENT_TASK_TYPES.has(task.type)) continue;
    if (!isActiveStatus(task.status) && task.status !== 'paused') continue;
    if (task.type === 'in_process_teammate' && task.isIdle) continue;
    const id = sanitizeProgramStatusId(task.id);
    if (id === undefined) continue;
    const title =
      task.type === 'local_workflow'
        ? (task.title ?? task.workflowName)
        : task.description;
    records.push({
      id,
      state: task.status === 'paused' ? 'idle' : 'working',
      title,
    });
  }
  return records
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, MAX_SUBAGENT_RECORDS);
}

/** Root key in the sent-record map. The root report itself carries no id. */
// 送信済みレコードの対応表で使うルートのキー。
// ルートの報告そのものには ID を付けない。
export const ROOT_RECORD_KEY = '';

/** Encodes the wanted records as key → full escape sequence. */
// 出力したいレコードを、キーと完全なエスケープシーケンスの対応表に符号化する。
// 【補足】useProgramStatus.ts はこの Map を前回送った Map と比較し、変化したキーだけを出力する。
export function encodeProgramStatusRecords(
  main: ProgramStatus,
  subagents: ReadonlyArray<ProgramStatus & { id: string }>,
): Map<string, string> {
  const records = new Map<string, string>([
    [ROOT_RECORD_KEY, formatProgramStatus(main)],
  ]);
  for (const record of subagents) {
    records.set(record.id, formatProgramStatus(record));
  }
  return records;
}
