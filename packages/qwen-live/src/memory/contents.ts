/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFAULT_MEMORY_CONFIG, type MemoryConfig } from './config.js';
import { LTM_FIELDS, loadLtm, readStmRows, selectStm } from './preload.js';
import { renderUserProfile } from './render.js';
import type { MemoryStore } from './store.js';

// 【補足】このファイルの役割: 記憶ライブラリ 1 つ分の「中身一覧」（長期記憶 LTM・短期記憶 STM・
// 期限切れ STM・最後の統合結果）を 1 つのオブジェクトにまとめて返す読み取り専用 API。
// - preload.ts の loadLtm()/selectStm() と同じロジックで「次のセッションでプロンプトに何が入るか」を再現するので、
//   管理 UI や診断で「なぜこの記憶が選ばれた/落ちたか」を確認するのに使う想定。
// - 【推測】現時点でパッケージ内の本番コードからの呼び出しは無く（テスト preload.test.ts のみ）、
//   記憶の閲覧画面（memory UI）向けに用意されたもの。
// - loadPreload() と違い refreshStmActive()（期限切れ処理）や preload_log への書き込みはしない＝副作用なし。

// 【補足】引数:
// - store: ライブラリ DB を開くための MemoryStore（store.ts）
// - memoryId: ライブラリ ID（例: 'default'）
// - options.config: preload 設定（省略時は既定値）。options.now: スコア計算の基準時刻（テストで固定するため）
// 戻り値の型は明示せず推論させ、下の MemoryContents 型として再利用している。
export function readContents(
  store: MemoryStore,
  memoryId: string,
  options: { config?: MemoryConfig['preload']; now?: Date } = {},
) {
  const library = store.getLibrary(memoryId);
  const database = store.database(memoryId);
  const config = options.config ?? DEFAULT_MEMORY_CONFIG.preload;
  const now = options.now ?? new Date();
  const { values, present } = loadLtm(database, config, store.log);
  const { selected, dropped, nActive } = selectStm(
    database,
    config,
    now,
    store.log,
  );
  // 【補足】selected/dropped には expires_at や（dropped の場合）content が含まれないため、
  // 全 STM 行を id → 行 の Map にしておき、後で補完する。
  const rows = readStmRows(database);
  const byId = new Map(rows.map((row) => [row.id, row]));
  // 【補足】文字数上限のためにプロンプトから削られる LTM フィールド名だけを使う（描画テキスト自体は不要）。
  const { trimmed } = renderUserProfile(values, config.ltmMaxChars, store.log);
  // 【補足】返す構造:
  // - ltm.fields: 全フィールドを定義順に並べ、値が無いものも空配列で出す（UI で空欄表示するため）
  // - stm.selected / dropped: プロンプトに入る STM と、件数・文字数上限で落ちた STM（理由 reason 付き）
  // - stm.expired: active=0（期限切れ・削除済み）の STM を新しい順に
  return {
    library,
    generated_at: new Date().toISOString(),
    last_consolidation: store.lastConsolidation(memoryId),
    ltm: {
      fields: LTM_FIELDS.map(([key, label]) => ({
        key,
        label,
        values: values[key] ?? [],
      })),
      present,
      trimmed,
    },
    stm: {
      n_active: nActive,
      selected: selected.map((item) => ({
        ...item,
        expires_at: byId.get(item.id)?.expires_at ?? null,
      })),
      dropped: dropped.map((item) => ({
        ...item,
        content: byId.get(item.id)?.content ?? '',
        expires_at: byId.get(item.id)?.expires_at ?? null,
      })),
      expired: rows
        .filter((row) => !row.active)
        .sort((left, right) => right.created_ts - left.created_ts)
        .map((row) => ({
          id: row.id,
          content: row.content,
          status: row.status,
          recorded_at: row.created_at,
          event_date: row.event_date,
          expires_at: row.expires_at,
          expired_at: row.expired_at,
        })),
    },
  };
}

// 【補足】ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript の組み込み型。
// Java のように別途 DTO クラスを書かず、実装から型を導出している。
export type MemoryContents = ReturnType<typeof readContents>;
