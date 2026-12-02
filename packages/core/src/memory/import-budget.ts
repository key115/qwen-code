/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部ソースからメモリへ取り込む「メモリインポート」機能の予算（上限値）と、
// セクションをバッチ（1 回の LLM 呼び出しで処理する単位）に分割・見積もりする関数を定義する。
// 主な利用者: packages/cli/src/memory-import/service.ts（バッチ実行）、packages/cli/src/memory-import/source.ts
// （事前見積もり）、packages/core/src/memory/import-model.ts（プロンプト・出力サイズの検証）。
import { estimateTextTokens } from '../utils/request-tokenizer/textTokenizer.js';

// 【補足】インポート 1 回あたりの上限値。maxCalls は LLM 呼び出し回数、maxReservedTokens は予約トークン総量、
// batchSections は 1 バッチのセクション数、sourceBytes は 1 バッチのソース合計バイト数、
// contextBytes / promptBytes は既存メモリの文脈・プロンプトのバイト数、outputTokens は 1 呼び出しの最大出力トークン。
// `as const` で全プロパティを readonly かつリテラル型にしている（Java の static final 定数群に近い）。
export const MEMORY_IMPORT_BUDGET = {
  maxCalls: 32,
  maxReservedTokens: 512_000,
  batchSections: 8,
  sourceBytes: 65_536,
  contextBytes: 32_768,
  outputTokens: 8192,
  promptBytes: 32_768,
} as const;

// 【補足】セクションをバッチに分割する。手順:
// 1. id 順に並べ替え（決定的な順序にする）、「scope:groupId」ごとにグループ化する（Map は挿入順を保持する）
// 2. 各グループ内で、セクション数が batchSections に達するか、合計バイトが sourceBytes を超える手前でバッチを区切る
// グループをまたいでバッチは作らない。1 セクションだけで sourceBytes を超える場合もそのまま 1 バッチになる。
// `<T extends {...}>` はジェネリクスの上限境界（Java の <T extends Foo> と同じ）で、追加プロパティを持つ型も受け取れる。
export function packMemoryImportSections<
  T extends { id: string; content: string; groupId: string; scope?: string },
>(sections: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const section of [...sections].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const key = `${section.scope ?? ''}:${section.groupId}`;
    const group = groups.get(key) ?? [];
    group.push(section);
    groups.set(key, group);
  }
  const batches: T[][] = [];
  for (const group of groups.values()) {
    let batch: T[] = [];
    let bytes = 0;
    for (const section of group) {
      const size = Buffer.byteLength(section.content);
      if (
        batch.length &&
        (batch.length === MEMORY_IMPORT_BUDGET.batchSections ||
          bytes + size > MEMORY_IMPORT_BUDGET.sourceBytes)
      ) {
        batches.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(section);
      bytes += size;
    }
    if (batch.length) batches.push(batch);
  }
  return batches;
}

// 【補足】インポート実行前の見積もり。LLM 呼び出し回数（最悪ケースとしてバッチ数 × 2）、ソースの推定トークン数、
// 予約トークン（呼び出しごとの文脈 + プロンプト + 出力 + 1024 の余裕、にソースのバイト数を加えた保守的な値）を計算し、
// 予算超過（exceedsBudget）かどうかを返す。バイト数をトークン数の上限代わりに使う大まかな見積もり【推測】。
export function estimateMemoryImport(
  sections: Array<{ id: string; content: string; groupId: string }>,
) {
  const batches = packMemoryImportSections(sections);
  // An explicit selection can map one preview group's sections to both
  // scopes, and the run packs each scope as its own sequence. Each scope's
  // subsequence packs into no more batches than the unsplit group, so twice
  // the unsplit count bounds any selection.
  //
  // 日本語
  // 明示的な選択では、プレビュー上の 1 グループのセクションが両方のスコープに割り当てられることがあり、
  // 実行時はスコープごとに別々の並びとしてバッチ化します。各スコープの部分列は、分割前のグループより
  // 多くのバッチにはならないので、分割前のバッチ数の 2 倍があらゆる選択の上限になります。
  const modelCalls = batches.length * 2;
  const sourceTokens = sections.reduce(
    (n, section) => n + estimateTextTokens(section.content),
    0,
  );
  const sourceBytes = Buffer.byteLength(
    JSON.stringify(sections.map(({ id, content }) => ({ id, content }))),
  );
  const reservedTokens =
    modelCalls *
      (MEMORY_IMPORT_BUDGET.contextBytes +
        MEMORY_IMPORT_BUDGET.promptBytes +
        MEMORY_IMPORT_BUDGET.outputTokens +
        1024) +
    sourceBytes +
    modelCalls;
  return {
    basis: 'source-only-with-context-reserve' as const,
    modelCalls,
    sourceTokens,
    maxOutputTokens: modelCalls * MEMORY_IMPORT_BUDGET.outputTokens,
    reservedTokens,
    exceedsBudget:
      modelCalls > MEMORY_IMPORT_BUDGET.maxCalls ||
      reservedTokens > MEMORY_IMPORT_BUDGET.maxReservedTokens,
    limits: MEMORY_IMPORT_BUDGET,
  };
}
