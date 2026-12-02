/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen board` サブコマンド群（packages/cli/src/commands/board.ts）が
// 受け取る --board / --as オプションの値を検証する小さなヘルパー集。
// 名前はボードの保存先ディレクトリ名やファイル名に直接使われるため、core 側の
// assertSafeName（packages/core/src/agents/team/board-lock.ts）でパストラバーサル等を防ぐ。
import { assertSafeName } from '@qwen-code/qwen-code-core/board';

// 【補足】yargs から来た値は unknown 扱い（未指定なら undefined）なので、まず文字列かどうかを
// 型ガード（typeof）で確認してから安全な名前か検証する。成功すれば string 型として返す。
// 未指定や空文字なら「--board を渡せ」という利用者向けのエラーを投げる。
export function requireBoardName(value: unknown): string {
  if (typeof value !== 'string' || !value) {
    throw new Error('Pass --board <name>.');
  }
  assertSafeName('board name', value);
  return value;
}

// 【補足】--as <name>（操作者＝どのエージェント/メンバーとして操作するか）を検証する。
// 検証内容は requireBoardName と同じで、エラーメッセージの種別名だけが異なる。
export function requireActorName(value: unknown): string {
  if (typeof value !== 'string' || !value) {
    throw new Error('Pass --as <name>.');
  }
  assertSafeName('actor name', value);
  return value;
}
