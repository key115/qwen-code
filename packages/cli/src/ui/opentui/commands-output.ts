/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Command output parity for the OpenTUI renderer (PR1 slice 5).
 *
 * Mirrors the output side of the ink `useSlashCommandProcessor`:
 *  - `addMessage` (slashCommandProcessor.ts) — converts an internal
 *    `Message` into the history item shape the UI renders
 *  - the slash-command chat-recording helpers (`SLASH_COMMANDS_SKIP_RECORDING`
 *    and `serializeHistoryItemForRecording`)
 *
 * Everything here is renderer-neutral: the outputs are the original ink
 * `HistoryItemWithoutId` shapes, which the OpenTUI backend projects into its
 * neutral history model the same way the transcript adapter does.
 *
 * 日本語
 * OpenTUI レンダラー向けのコマンド出力パリティ（PR1 スライス 5）。
 *
 * ink 版 `useSlashCommandProcessor` の「出力側」を再現する:
 *  - `addMessage`（slashCommandProcessor.ts）— 内部の `Message` を、UI が描画する
 *    履歴アイテム（history item）の形に変換する処理
 *  - スラッシュコマンドのチャット記録用ヘルパー（`SLASH_COMMANDS_SKIP_RECORDING`
 *    と `serializeHistoryItemForRecording`）
 *
 * ここにあるものはすべてレンダラー非依存: 出力は元の ink の
 * `HistoryItemWithoutId` 形状のままで、OpenTUI バックエンドはそれを
 * transcript アダプターと同じ方法で自前の中立的な履歴モデルへ投影する。
 */

// 【補足】このファイルの役割:
// OpenTUI 版スラッシュコマンド実行（commands-dispatch.ts の dispatchOpenTuiSlashCommand 系）が
// コマンド結果を履歴に積むときに使う変換ヘルパー群。
// - messageToHistoryItem: コマンドの `addMessage` で渡される Message を履歴アイテムに変換
// - commandMessageItem: info/warning/error/success の単純なテキスト履歴アイテムを作る
// - serializeHistoryItemForRecording: チャット記録（ChatRecordingService）へ JSON で保存できる形にする
// ink 版（ui/hooks/slashCommandProcessor.ts）と同じ変換を共有し、両レンダラーで
// 表示・記録結果がずれないようにするのが目的。
// 【補足】`import { X, type Y }` の `type` 修飾子は「型としてのみ使う」印で、
// コンパイル後の JS からは消える（Java の import と違い、値と型の区別がある）。
import {
  MessageType,
  type HistoryItemWithoutId,
  type Message,
} from '../types.js';

/**
 * Parity of `addMessage` in ui/hooks/slashCommandProcessor.ts: the exact
 * Message → HistoryItemWithoutId conversion the ink UI applies.
 *
 * 日本語
 * ui/hooks/slashCommandProcessor.ts の `addMessage` と同等の処理: ink UI が行うのと
 * まったく同じ Message → HistoryItemWithoutId 変換。
 *
 * 【補足】`now` はデフォルト引数で、省略時は message.timestamp を使う。
 * HELP だけがタイムスタンプを持つ。if の連鎖は MessageType ごとに履歴アイテムの
 * フィールド形が異なるためで、該当しない型（INFO/ERROR/USER など）は最後の
 * `{ type, text }` 形に落ちる。
 */
export function messageToHistoryItem(
  message: Message,
  now: Date = message.timestamp,
): HistoryItemWithoutId {
  if (message.type === MessageType.ABOUT) {
    return {
      type: 'about',
      systemInfo: message.systemInfo,
    };
  }
  if (message.type === MessageType.HELP) {
    return {
      type: 'help',
      timestamp: now,
    };
  }
  if (message.type === MessageType.STATS) {
    return {
      type: 'stats',
      duration: message.duration,
    };
  }
  if (message.type === MessageType.MODEL_STATS) {
    return {
      type: 'model_stats',
    };
  }
  if (message.type === MessageType.TOOL_STATS) {
    return {
      type: 'tool_stats',
    };
  }
  if (message.type === MessageType.SKILL_STATS) {
    return {
      type: 'skill_stats',
    };
  }
  if (message.type === MessageType.QUIT) {
    return {
      type: 'quit',
      duration: message.duration,
    };
  }
  if (message.type === MessageType.COMPRESSION) {
    return {
      type: 'compression',
      compression: message.compression,
    };
  }
  if (message.type === MessageType.SUMMARY) {
    return {
      type: 'summary',
      summary: message.summary,
    };
  }
  if (message.type === MessageType.INSIGHT_PROGRESS) {
    return {
      type: 'insight_progress',
      progress: message.progress,
    };
  }
  return {
    type: message.type,
    text: message.content,
  };
}

/** Convenience builder for the INFO/WARNING/ERROR messages commands return. （コマンドが返す INFO/WARNING/ERROR メッセージ用の簡易ビルダー） */
// 【補足】引数の型 `'info' | 'warning' | ...` は文字列リテラルのユニオン型で、
// Java の enum に近いが実体はただの文字列。それ以外の値はコンパイルエラーになる。
export function commandMessageItem(
  messageType: 'info' | 'warning' | 'error' | 'success',
  content: string,
): HistoryItemWithoutId {
  return { type: messageType, text: content };
}

/**
 * Re-export of the canonical `SLASH_COMMANDS_SKIP_RECORDING` set
 * (ui/utils/commandUtils.ts) — primary command names that are never written
 * to the chat recording service. Importing the original keeps both
 * renderers recording the same commands.
 *
 * 日本語
 * 正規の `SLASH_COMMANDS_SKIP_RECORDING` セット（ui/utils/commandUtils.ts）の再エクスポート。
 * チャット記録サービスに決して書き込まれない主コマンド名の集合。オリジナルを
 * import して使うことで、両レンダラーが同じコマンドを記録対象にし続けられる。
 */
export { SLASH_COMMANDS_SKIP_RECORDING } from '../utils/commandUtils.js';

/**
 * Parity of `serializeHistoryItemForRecording` in
 * ui/hooks/slashCommandProcessor.ts: Date timestamps become ISO strings so
 * the recorded items are JSON-serializable.
 *
 * 日本語
 * ui/hooks/slashCommandProcessor.ts の `serializeHistoryItemForRecording` と同等:
 * Date 型のタイムスタンプを ISO 文字列にして、記録するアイテムを JSON シリアライズ可能にする。
 */
export function serializeHistoryItemForRecording(
  item: HistoryItemWithoutId,
): Record<string, unknown> {
  // 【補足】スプレッド構文 `{ ...item }` による浅いコピー。元の item は変更しない。
  // `Record<string, unknown>` は Java の Map<String, Object> に近い型。
  const clone: Record<string, unknown> = { ...item };
  if ('timestamp' in clone && clone['timestamp'] instanceof Date) {
    clone['timestamp'] = clone['timestamp'].toISOString();
  }
  return clone;
}
