/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen board` コマンド（packages/cli/src/commands/board.ts）が
// ボードの状態（タスク一覧と問い合わせ ask 一覧）を人間向けのテキストに整形するための関数群。
// ボードの中身は他のエージェントが書いた信頼できない文字列を含み得るため、
// sanitizeTerminalText で ANSI エスケープや制御文字を無害化してから端末に出す。
import type {
  AskRecord,
  BoardTaskRecord,
} from '@qwen-code/qwen-code-core/board';
import { sanitizeTerminalText } from '../../ui/utils/textUtils.js';

// 【補足】ある時点のボード内容。board.ts の snapshot() で組み立てられ（`qwen board show`）、
// renderBoard（テキスト表示）にも --json 指定時の JSON 出力にもそのまま使われる。
export interface BoardSnapshot {
  board: string;
  tasks: BoardTaskRecord[];
  asks: AskRecord[];
}

// 【補足】任意の文字列を「1 行」に収める。制御文字を無害化した後、改行・CR・タブの連続を
// 空白 1 つに潰す。値に改行が含まれていると 1 レコード 1 行の表示形式が崩れ、
// 偽の行を差し込めてしまうため。
export function oneLine(value: string): string {
  return sanitizeTerminalText(value).replace(/[\r\n\t]+/g, ' ');
}

// 【補足】出力形式（例）:
//   board: team-a
//   ? ask-1 [open] alice -> bob: 質問文      … 問い合わせ（ask）は "?" で始まる
//   - task-1 [in_progress] bob: 件名        … タスクは "-" で始まり、担当者なしは unowned
// タスクも ask も無ければ "(empty)" を 1 行追加する。
export function renderBoard(snapshot: BoardSnapshot): string {
  const lines = [`board: ${oneLine(snapshot.board)}`];
  for (const ask of snapshot.asks) {
    lines.push(
      `? ${ask.id} [${ask.state}] ${oneLine(ask.from)} -> ${oneLine(ask.to)}: ${oneLine(ask.question)}`,
    );
  }
  for (const task of snapshot.tasks) {
    lines.push(
      `- ${task.id} [${task.status}] ${oneLine(task.owner ?? 'unowned')}: ${oneLine(task.subject)}`,
    );
  }

  if (lines.length === 1) lines.push('(empty)');
  return lines.join('\n');
}
