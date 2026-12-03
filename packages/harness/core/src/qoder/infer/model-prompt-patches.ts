/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK（外部ホスト）が initialize 要求で渡してくる
// 「モデル別システムプロンプト差し替え指示（modelRequestPatches）」を検証・正規化する。
// - 呼び出し元: packages/harness/cli/src/thread-manager/thread-session/threadSession.ts の
//   initialize 宣言の適用処理（parseModelPromptPatches(declarations.modelRequestPatches)）。
// - 結果は sessionQueryRunner.setModelRequestPatches() で保持され、
//   core/src/event-bus/llm/inference-round.ts でメイン会話のリクエストに載せられる（サブエージェントには付けない）。
// - 外部から来る値は unknown 型なので、ここで形を厳密にチェックしてから型付きの値に変換する。

// 【補足】1 件分のパッチ。action は現状 'edit_system_prompt'（システムプロンプトの編集）のみを許す
// 文字列リテラル型（Java の enum 定数 1 つだけのようなもの）。content は差し込むプロンプト本文。
export interface ModelPromptPatch {
  action: 'edit_system_prompt';
  content: string;
}

// 【補足】キー（routeKey: モデル／ルートの識別子）→ パッチ配列 のマップ。
// Record<string, T> は Java の Map<String, T> に相当するプレーンオブジェクト型。
export type ModelPromptPatches = Record<string, ModelPromptPatch[]>;

/**
 * Validate and clone the model prompt patches received from an SDK initialize
 * request. Empty patch maps are normalized away so model requests never send
 * an empty `patches` object.
 *
 * 日本語
 * SDK の initialize 要求で受け取ったモデル用プロンプトパッチを検証し、複製（clone）して返す。
 * 空のパッチマップは undefined に正規化し、モデルへのリクエストに空の `patches` オブジェクトが
 * 送られないようにする。
 *
 * 【補足】処理の流れ:
 *   1. undefined（指定なし）ならそのまま undefined を返す。
 *   2. オブジェクトでなければ例外。キーが空文字や値が配列でない場合も例外。
 *   3. 各パッチは action === 'edit_system_prompt' かつ content が文字列であることを確認し、
 *      余計なプロパティを落とした新しいオブジェクトに作り直す（入力の参照を持ち続けないための clone）。
 *   4. パッチが 0 件のキーは捨て、全キーが空なら undefined を返す。
 * 例: { "qwen3": [{ action: "edit_system_prompt", content: "..." }], "x": [] }
 *     → { "qwen3": [...] }（"x" は除外）
 * 不正な入力は 'invalid modelRequestPatches' で一律に throw し、呼び出し側で initialize の失敗として扱われる【推測】。
 */
export function parseModelPromptPatches(
  value: unknown,
): ModelPromptPatches | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error('invalid modelRequestPatches');
  }

  const resultEntries: Array<[string, ModelPromptPatch[]]> = [];
  for (const [routeKey, rawPatches] of Object.entries(value)) {
    if (!routeKey || !Array.isArray(rawPatches)) {
      throw new Error('invalid modelRequestPatches');
    }

    const patches = rawPatches.map((rawPatch) => {
      if (
        !isRecord(rawPatch) ||
        rawPatch['action'] !== 'edit_system_prompt' ||
        !isString(rawPatch['content'])
      ) {
        throw new Error('invalid modelRequestPatches');
      }
      return {
        action: 'edit_system_prompt' as const,
        content: rawPatch['content'],
      };
    });

    if (patches.length > 0) {
      resultEntries.push([routeKey, patches]);
    }
  }

  return resultEntries.length > 0
    ? Object.fromEntries(resultEntries)
    : undefined;
}

// 【補足】型ガード（戻り値型 `value is ...`）。true を返した後は TypeScript が value をその型として扱う。
// 配列も typeof 'object' なので明示的に除外している。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
