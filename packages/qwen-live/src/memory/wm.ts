/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
  type MemoryLogger,
} from './config.js';

// 【補足】このファイルの役割: ワーキングメモリ（WM: Working Memory）の純粋な操作ロジック（DB には触らない）。
// WM は通話中にモデルが omnibio ツール（tools.ts）で追加・更新・削除する「ユーザーについての番号付きメモ」で、
// プロンプトの <personalized_user_memories> に「0. …」「1. …」の形で表示される。
// - applyOperations(): omnibio の operations（add/update/delete）を検証しながら適用する
// - renderEntries() / parseEntries(): 表示用テキストへの描画と、DB に保存した JSON からの復元
// 利用者: memory/session.ts の MemorySession.applyOmnibio()（DB 保存も担当）、memory/updater.ts（parseEntries）。
// 通話終了後、WM は updater.ts によって LTM/STM に統合される。

// 【補足】適用結果の集計。malformed は operations 自体が不正な形式だったか、reasons は失敗理由（診断用）、
// changed は 1 件でも変更があったか、succeeded はモデルに「成功」と返すかどうか（現状 changed と同じ）。
export interface WmApplyResult {
  added: number;
  updated: number;
  deleted: number;
  skipped: number;
  nAfter: number;
  malformed: boolean;
  reasons: string[];
  changed: boolean;
  succeeded: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】エントリ文字列の整形: 前後空白除去・連続空白を 1 つに・maxChars 文字（コードポイント単位）で切り詰め。
// 文字列でない、または結果が空なら undefined。
export function sanitizeEntry(
  value: unknown,
  maxChars: number,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  return (
    [...value.trim().replace(/\s+/gu, ' ')]
      .slice(0, maxChars)
      .join('')
      .trim() || undefined
  );
}

// 【補足】omnibio の operations を WM に適用し、新しい配列と結果を返す（引数の entries 自体は変更しない）。
// モデルが出す引数は信頼できないので、不正な項目は 1 件ずつスキップしてログに残し、正しい項目だけ適用する。
// 適用順と注意点:
// 1. update: index が範囲内で、内容が空でなく、現在と異なるものを置き換える
// 2. delete: 範囲内の index を集めてまとめて削除（Set で重複を除く）
// 3. add: 空・既存と重複・上限 maxEntries 到達のものを除いて末尾に追加
// update と delete の index は「適用前の番号」を指す。update を先に行い、delete は 1 回の filter でまとめて行うので、
// 削除によって番号がずれる問題が起きない（モデルはプロンプトに表示された番号で指定するため）。
// 例: ["A","B","C"] に {update:[{index:2,content:"C2"}], delete:[0], add:["D"]} → ["B","C2","D"]
export function applyOperations(
  entries: readonly string[],
  operations: unknown,
  config: MemoryConfig['wm'] = DEFAULT_MEMORY_CONFIG.wm,
  log: MemoryLogger = () => {},
): { entries: string[]; result: WmApplyResult } {
  let working = [...entries];
  const result: WmApplyResult = {
    added: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    nAfter: working.length,
    malformed: false,
    reasons: [],
    changed: false,
    succeeded: false,
  };
  if (!isRecord(operations)) {
    result.malformed = true;
    result.reasons.push('operations is not an object');
    log('memory.wm.bad_operations');
    return { entries: working, result };
  }
  const updates = operations['update'];
  const deletes = operations['delete'];
  const adds = operations['add'];
  if (
    ![updates, deletes, adds].some(
      (value) => Array.isArray(value) && value.length,
    )
  ) {
    result.reasons.push('no operations');
    log('memory.wm.noop');
    return { entries: working, result };
  }
  // 【補足】`value is number` は型ガード（type guard）。true を返した後は、呼び出し側で value が number 型として扱える。
  // working.length は update 中は変わらないので、update・delete ともに「適用前の番号」で判定される。
  const validIndex = (value: unknown): value is number =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < working.length;
  const skip = (event: string) => {
    result.skipped++;
    log(event);
  };
  if (Array.isArray(updates)) {
    for (const item of updates as unknown[]) {
      if (!isRecord(item) || !validIndex(item['index'])) {
        skip('memory.wm.index_oob');
        continue;
      }
      const content = sanitizeEntry(item['content'], config.maxEntryChars);
      if (!content) {
        skip('memory.wm.empty_add');
        continue;
      }
      if (working[item['index']] === content) {
        skip('memory.wm.dup_add');
        continue;
      }
      if (
        typeof item['content'] === 'string' &&
        [...item['content']].length > config.maxEntryChars
      )
        log('memory.wm.entry_truncated');
      working[item['index']] = content;
      result.updated++;
    }
  }
  if (Array.isArray(deletes)) {
    const doomed = new Set<number>();
    for (const value of deletes as unknown[]) {
      if (!validIndex(value)) {
        skip('memory.wm.index_oob');
        continue;
      }
      doomed.add(value);
    }
    working = working.filter((_, index) => !doomed.has(index));
    result.deleted = doomed.size;
  }
  if (Array.isArray(adds)) {
    for (const value of adds as unknown[]) {
      const content = sanitizeEntry(value, config.maxEntryChars);
      if (!content) {
        skip('memory.wm.empty_add');
        continue;
      }
      if (working.includes(content)) {
        skip('memory.wm.dup_add');
        continue;
      }
      if (working.length >= config.maxEntries) {
        skip('memory.wm.full');
        continue;
      }
      if (typeof value === 'string' && [...value].length > config.maxEntryChars)
        log('memory.wm.entry_truncated');
      working.push(content);
      result.added++;
    }
  }
  result.nAfter = working.length;
  result.changed = result.added + result.updated + result.deleted > 0;
  result.succeeded = result.changed;
  return { entries: working, result };
}

// 【補足】WM を「0. …」「1. …」の番号付き行にする（omnibio の index は 0 始まりのこの番号）。
export function renderEntries(entries: readonly string[]): string {
  return entries.map((entry, index) => `${index}. ${entry.trim()}`).join('\n');
}

// 【補足】wm_snapshots.wm_json（JSON 文字列）や配列から WM を復元する。壊れた JSON・配列以外は空配列、
// 文字列以外の要素は捨てる（DB の値を信用しすぎない防御的な実装）。
export function parseEntries(value: unknown): string[] {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed)
    ? parsed.filter((entry): entry is string => typeof entry === 'string')
    : [];
}
