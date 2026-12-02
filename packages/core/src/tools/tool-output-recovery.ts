/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール出力を切り詰め・外部ファイル退避したときの
// 「回復情報（recovery: 退避先ファイルパスや回復用テキスト）」を、モデルへ送る Part
// オブジェクトに“見えない形”で付けたり読んだりするためのヘルパー。
// - 付与: packages/core/src/core/coreToolScheduler.ts（attachToolOutputRecovery）
// - 引き継ぎ: core/llm-chat.ts、core/tool-hook-context.ts（Part をコピーするとき
//   getToolOutputRecovery → setToolOutputRecovery で載せ替える）
// - 参照: services/microcompaction/microcompact.ts（退避ファイルがある結果を消去対象から外す判定）
// Java でいえば、オブジェクトの equals/シリアライズに影響しない WeakHashMap 的な付帯情報に近い。

import type { Part } from '@google/genai';

// 【補足】回復情報の中身。text は回復用テキスト、persistedOutputFiles は
// 完全な出力を保存したファイルのパス一覧。どちらも省略可能（`?:`）。
export interface ToolOutputRecovery {
  text?: string;
  persistedOutputFiles?: string[];
}

// 【補足】Symbol をプロパティキーに使うと、文字列キーと衝突せず、
// JSON.stringify や Object.keys にも現れない。RecoveryPart は「Part に Symbol キーの
// 任意プロパティを足した」交差型（intersection type, `&`）で、Java にはない型合成の書き方。
const recoveryKey = Symbol('tool-output-recovery');
type RecoveryPart = Part & { [recoveryKey]?: ToolOutputRecovery };

/**
 * The handle is an in-process side channel, not part of a part's value, so it
 * is defined non-enumerable: a part that carries one still compares equal to
 * its own serialized form (the agent JSONL transcript asserts recorded parts
 * equal the parts that were sent) and never leaks into a model request.
 *
 * Callers that copy a part with a spread drop the handle, so attach it last.
 *
 * 日本語
 * このハンドルはプロセス内のサイドチャネル（side channel）であり Part の値の一部ではないので、
 * 列挙不可能（non-enumerable）なプロパティとして定義する。こうすると、ハンドルを持つ Part でも
 * 自分自身をシリアライズしたものと等しいと比較され（エージェントの JSONL トランスクリプトは
 * 記録された Part が送信した Part と等しいことを検証している）、モデルへのリクエストにも漏れない。
 *
 * スプレッド構文（`{ ...part }`）で Part をコピーする呼び出し側ではハンドルが落ちるので、
 * ハンドルは最後に付けること。
 *
 * 【補足】Object.defineProperty で enumerable: false にすると、スプレッドや
 * JSON.stringify ではコピー・出力されない。writable/configurable を true にしているのは、
 * setToolOutputRecovery で同じ Part に再設定できるようにするため。
 */
function defineRecovery(part: Part, recovery: ToolOutputRecovery): Part {
  Object.defineProperty(part, recoveryKey, {
    value: recovery,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return part;
}

// 【補足】Part に付いた回復情報を取り出す。付いていなければ undefined。
export function getToolOutputRecovery(
  part: Part,
): ToolOutputRecovery | undefined {
  return (part as RecoveryPart)[recoveryKey];
}

// 【補足】既存の Part オブジェクトそのもの（コピーではない）に回復情報を付ける。
// Part をコピーした後で元の回復情報を載せ替える用途で使われる。
export function setToolOutputRecovery(
  part: Part,
  recovery: ToolOutputRecovery,
): void {
  defineRecovery(part, recovery);
}

// 【補足】Part 配列の各要素を浅くコピーしたうえで回復情報を付け、新しい配列を返す。
// 元の Part は変更しない（イミュータブルに扱う）。
export function attachToolOutputRecovery(
  parts: Part[],
  recovery: ToolOutputRecovery,
): Part[] {
  return parts.map(
    (part): RecoveryPart => defineRecovery({ ...part }, recovery),
  );
}
