/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod のツール系イベント（tool.call = ツール実行の横取り、
// tool.check = 権限チェックへの介入）で使う型と、フックの入出力を検証する関数を定義する。
// 主な利用箇所:
//   - packages/core/src/mods/dispatch.ts の validateInput() / validateResult() が
//     validateToolInput() / validToolResult() / validToolCheck() を呼ぶ。
//   - packages/core/src/mods/tool-execution.ts と tool-dialect.ts が MOD_TOOL_RESERVED を使う。
//   - ModToolCall / ModToolNext / ModToolCheck は runtime.ts の runTool() と
//     packages/cli/src/services/mod-session.ts の toolCall() でミドルウェアチェーンを組む型。
import { isDeepStrictEqual } from 'node:util';

// 【補足】ModPermission: 権限判定（許可 / ユーザーに確認 / 拒否）。
// ModApprover: 'ask' 判定になったとき誰が承認するか。packages/core/src/core/coreToolScheduler.ts は
//   対話モード（または Zed 連携）なら 'person'、それ以外は 'host' を渡し、確認を出せない環境では省略する。
// ModToolCallInput: ツール呼び出しの入力。tool（ツール名）と予約フィールド以外に、ツール引数が
//   トップレベルに展開されて入る（`extends Record<string, unknown>` で任意キーを許す）。
export type ModPermission = 'allow' | 'ask' | 'deny';
export type ModApprover = 'host' | 'person';
export interface ModToolCallInput extends Record<string, unknown> {
  tool: string;
  tool_use_id?: string;
  agentId?: string;
}
// 【補足】tool.check（権限チェック）フックの入力。input はツール引数、ceiling はその判定が
// 取りうる上限（これより緩い判定は効かない）【推測】、isReadOnly は読み取り専用ツールの印。
// ModToolCheckResult はフックの判定結果。reason/rule/hook/setting/plugin は判定根拠の表示用情報。
export interface ModToolCheckInput extends Record<string, unknown> {
  tool: string;
  input: unknown;
  tool_use_id?: string;
  agentId?: string;
  ceiling?: ModPermission;
  approver?: ModApprover;
  isReadOnly?: true;
}
export interface ModToolCheckResult {
  decision: ModPermission;
  reason?: string;
  rule?: string;
  hook?: string;
  setting?: string;
  ceiling?: ModPermission;
  plugin?: string;
}
// 【補足】tool.call フックの結果。{ deny } ならツール実行を拒否（理由付き）。
// それ以外は result（モデルに返す結果）を持ち、ref は next() で得たネイティブ実行結果の参照番号
// （tool-execution.ts の executeModTool() が、同じ ref・同じ result なら元の実行結果をそのまま使う）。
// ModToolCheck / ModToolNext / ModToolCall はミドルウェアチェーンの関数型:
//   ModToolCall(input, next, signal) が Mod 側の処理で、next() を呼ぶと下位（最終的には実ツール）が
//   実行される。ModToolNext に渡される check は、実ツール実行中の権限チェックを Mod の tool.check
//   フックへ回すためのコールバック。
export type ModToolResult =
  | { deny: string }
  | {
      result: unknown;
      ref?: number;
      text?: string;
      isError?: true;
      isReadOnly?: true;
    };
export type ModToolCheck = (
  input: ModToolCheckInput,
  verdict: ModToolCheckResult,
  signal: AbortSignal,
) => Promise<ModToolCheckResult>;
export type ModToolNext = (
  input: ModToolCallInput,
  signal: AbortSignal,
  check: ModToolCheck,
) => Promise<ModToolResult>;
export type ModToolCall = (
  input: ModToolCallInput,
  next: ModToolNext,
  signal: AbortSignal,
) => Promise<ModToolResult>;

// 【補足】tool.call 入力の予約フィールド。Mod フックはこれらを変更できない（validateToolInput で検査）。
// ツール引数に同名のキーがあった場合、tool-execution.ts の executeModTool() がそれらを
// `$shadowed` に退避して衝突を避け、実ツール実行時に元へ戻す。
export const MOD_TOOL_RESERVED = [
  'tool',
  'tool_use_id',
  'agentId',
  'consent',
  'requestMeta',
  '$shadowed',
] as const;

// 【補足】Mod フックが next() に渡した入力 value が、元の入力 original と比べて予約フィールドを
// 追加・削除・変更していないかを検査する（ツール名や tool_use_id のすり替え防止）。
// isDeepStrictEqual は Node.js 標準の深い等価比較。
export function validateToolInput(
  value: Record<string, unknown>,
  original: Record<string, unknown>,
): void {
  for (const key of MOD_TOOL_RESERVED) {
    if (
      Object.hasOwn(value, key) !== Object.hasOwn(original, key) ||
      !isDeepStrictEqual(value[key], original[key])
    )
      throw new Error('Mod hook changed pinned tool fields.');
  }
}

// 【補足】tool.call フックの戻り値が ModToolResult の形として正しいかを判定する。
// deny 形式は deny（文字列）だけ、通常形式は result 必須で許可キー以外を含まないこと、
// ref は正の安全な整数、isError / isReadOnly は true のみ許す。
export function validToolResult(value: Record<string, unknown>): boolean {
  if ('deny' in value)
    return Object.keys(value).length === 1 && typeof value['deny'] === 'string';
  return (
    Object.hasOwn(value, 'result') &&
    Object.keys(value).every((key) =>
      ['result', 'ref', 'text', 'isError', 'isReadOnly'].includes(key),
    ) &&
    (value['ref'] === undefined ||
      (Number.isSafeInteger(value['ref']) && Number(value['ref']) > 0)) &&
    (value['text'] === undefined || typeof value['text'] === 'string') &&
    (value['isError'] === undefined || value['isError'] === true) &&
    (value['isReadOnly'] === undefined || value['isReadOnly'] === true)
  );
}

// 【補足】tool.check フックの戻り値が ModToolCheckResult の形として正しいかを判定する。
export function validToolCheck(value: Record<string, unknown>): boolean {
  return (
    typeof value['decision'] === 'string' &&
    ['allow', 'ask', 'deny'].includes(value['decision']) &&
    Object.keys(value).every((key) =>
      [
        'decision',
        'reason',
        'rule',
        'hook',
        'setting',
        'ceiling',
        'plugin',
      ].includes(key),
    ) &&
    ['reason', 'rule', 'hook', 'setting', 'plugin'].every(
      (key) => value[key] === undefined || typeof value[key] === 'string',
    ) &&
    (value['ceiling'] === undefined ||
      (typeof value['ceiling'] === 'string' &&
        ['allow', 'ask', 'deny'].includes(value['ceiling'])))
  );
}
