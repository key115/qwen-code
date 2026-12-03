/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
  type MemoryLogger,
} from './config.js';
import {
  charLength,
  formatLocalDate,
  formatLocalTimestamp,
  renderRecent,
  renderUserProfile,
} from './render.js';
import {
  LTM_FIELDS,
  LTM_FIELD_NAMES,
  LTM_SINGLE_VALUE,
  type LtmField,
} from './schema.js';

export {
  LTM_FIELDS,
  LTM_FIELD_NAMES,
  LTM_SINGLE_VALUE,
  LTM_TRIM_ORDER,
} from './schema.js';
export type { LtmField } from './schema.js';

// 【補足】このファイルの役割: セッション開始時に「プロンプトへ事前に差し込む記憶（preload）」を DB から選ぶ。
// - LTM（長期記憶 = ユーザープロフィール）: ltm_entries からフィールドごとに新しい順で上限件数まで
// - STM（短期記憶 = 最近・進行中・予定の出来事）: stm_items から期限切れを除き、スコアの高い順に上限まで
// 主な呼び出し元: memory/session.ts の MemorySession コンストラクタ（loadPreload()）、
// memory/contents.ts（中身一覧の再現）。描画は render.ts（renderUserProfile/renderRecent）が担当。
// LTM/STM 自体はセッション終了後に updater.ts が LLM を使って更新する。

// 【補足】stm_items テーブルの 1 行。日付は 'YYYY-MM-DD' 文字列、created_ts は Unix 秒。
// active は SQLite に真偽型が無いため 1/0 の数値。
export interface StmRow {
  id: number;
  content: string;
  status: 'ongoing' | 'upcoming';
  created_at: string;
  created_ts: number;
  event_date: string | null;
  expires_at: string | null;
  active: number;
  expired_at: string | null;
}

// 【補足】プロンプトに採用された STM 項目（score は小数 4 桁に丸めたもの）。
export interface SelectedStm {
  id: number;
  content: string;
  score: number;
  status: 'ongoing' | 'upcoming';
  recorded_at: string;
  event_date: string | null;
  created_ts: number;
}

// 【補足】有効だが上限のために落とされた STM 項目。reason は件数上限（over_max_items）か文字数上限（over_max_chars）。
export interface DroppedStm {
  id: number;
  score: number;
  status: 'ongoing' | 'upcoming';
  recorded_at: string;
  event_date: string | null;
  reason: 'over_max_items' | 'over_max_chars';
}

// 【補足】loadPreload() の結果。userProfile / recent はプロンプトの <user_profile> / <recent> にそのまま入る文字列。
// それ以外は診断用（preload_log テーブルにも JSON で記録される）。
export interface PreloadResult {
  userProfile: string;
  recent: string;
  ltmFields: LtmField[];
  ltmTrimmed: LtmField[];
  stmSelected: SelectedStm[];
  stmDropped: DroppedStm[];
  nExpiredThisRun: number;
  nActiveAfterExpiry: number;
}

// 【補足】有効（active=1）な STM のうち期限切れのものを active=0 にし、無効化した件数を返す。
// 期限切れの条件（いずれか）:
// 1. expires_at（忘れてよい日）が今日より前
// 2. expires_at が無い upcoming（予定）で、event_date（実施日）が「今日 − 猶予日数 stmUpcomingGraceDays」より前
//    （終了日が分からない予定は、実施日から少し経ったら消す）
// 3. 作成から stmMaxAgeDays（既定 90 日）以上経過
// 日付は 'YYYY-MM-DD' の文字列比較で判定している（ゼロ埋め固定長なので辞書順 = 日付順になる）。
// 行は削除せず active=0 + expired_at を付けるだけ（履歴として残し、contents.ts の expired に出す）。
export function refreshStmActive(
  database: DatabaseSync,
  config: MemoryConfig['preload'] = DEFAULT_MEMORY_CONFIG.preload,
  now = new Date(),
  log: MemoryLogger = () => {},
): number {
  const today = formatLocalDate(now);
  const grace = new Date(now);
  grace.setDate(grace.getDate() - config.stmUpcomingGraceDays);
  const result = database
    .prepare(
      'UPDATE stm_items SET active=0,expired_at=? WHERE active=1 AND (' +
        ' (expires_at IS NOT NULL AND expires_at<?)' +
        " OR (expires_at IS NULL AND status='upcoming' AND event_date IS NOT NULL AND event_date<?)" +
        ' OR created_ts<?)',
    )
    .run(
      today,
      today,
      formatLocalDate(grace),
      Math.floor(now.getTime() / 1000) - config.stmMaxAgeDays * 86400,
    );
  const count = Number(result.changes);
  if (count) log('memory.preload.stm_expired', { count });
  return count;
}

// 【補足】ltm_entries から LTM をフィールドごとに読み込む。
// - SQL でフィールド順・更新日の新しい順に並べ、フィールドごとに上限件数まで採用（name は 1 件だけ）
// - スキーマに無い未知のフィールドは数えるだけで捨てる（古い/壊れたデータへの耐性）
// 戻り値: values はフィールド → 値の配列、present は値が 1 件以上あるフィールドを LTM_FIELDS の定義順に並べたもの。
// `Partial<Record<LtmField, string[]>>` は「キーが LtmField で値が string[]、ただし全キーが省略可能」なオブジェクト型。
export function loadLtm(
  database: DatabaseSync,
  config: MemoryConfig['preload'] = DEFAULT_MEMORY_CONFIG.preload,
  log: MemoryLogger = () => {},
): { values: Partial<Record<LtmField, string[]>>; present: LtmField[] } {
  const values: Partial<Record<LtmField, string[]>> = {};
  let unknown = 0;
  for (const row of database
    .prepare(
      'SELECT field,content FROM ltm_entries ORDER BY field,updated_at DESC,id DESC',
    )
    .all()) {
    const field = String(row['field']);
    if (!LTM_FIELD_NAMES.has(field)) {
      unknown++;
      continue;
    }
    const name = field as LtmField;
    // 【補足】`??=` は「未設定（null/undefined）なら代入」。初出のフィールドに空配列を作り、その参照を受け取る。
    const entries = (values[name] ??= []);
    const cap = LTM_SINGLE_VALUE.has(name) ? 1 : config.ltmMaxPerField;
    const content = String(row['content']).trim();
    if (content && entries.length < cap) entries.push(content);
  }
  if (unknown) log('memory.preload.unknown_ltm_field', { count: unknown });
  return {
    values,
    present: LTM_FIELDS.flatMap(([field]) =>
      values[field]?.length ? [field] : [],
    ),
  };
}

// 【補足】STM 項目 1 件の優先度スコアを計算する（高いほどプロンプトに入りやすい）。
// score = 種別の重み（upcoming=1.5 / ongoing=1.0）× exp(−recencyLambda × 作成からの経過日数)
//   → 新しく記録されたものほど高く、時間とともに指数関数的に下がる（λ=0.05 なら約 14 日で半分）
// さらに upcoming で event_date が今日〜urgentDays 日後（既定 3 日以内）なら urgentBoost（×1.5）を掛ける。
// 例: 2 日前に記録された「明後日の面接」→ 1.5 × e^(−0.1) × 1.5 ≈ 2.04。
// event_date は 'YYYY-MM-DD' 形式かつ実在する日付（2 月 30 日などはローカル日付へ戻すと一致しない）の場合だけ使う。
// 日数差は Date.UTC で日付だけを比べ、夏時間などの時刻ずれの影響を受けないようにしている。
export function scoreStmItem(
  row: StmRow,
  now: Date,
  config: MemoryConfig['preload'],
): number {
  const days = Math.max(0, (now.getTime() / 1000 - row.created_ts) / 86400);
  let score =
    (row.status === 'upcoming' ? config.upcomingWeight : config.ongoingWeight) *
    Math.exp(-config.recencyLambda * days);
  if (
    row.status === 'upcoming' &&
    row.event_date &&
    /^\d{4}-\d{2}-\d{2}$/u.test(row.event_date)
  ) {
    const event = new Date(`${row.event_date}T00:00:00`);
    if (
      !Number.isNaN(event.getTime()) &&
      formatLocalDate(event) === row.event_date
    ) {
      const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      const ahead =
        (Date.UTC(event.getFullYear(), event.getMonth(), event.getDate()) -
          today) /
        86400000;
      if (ahead >= 0 && ahead <= config.urgentDays) score *= config.urgentBoost;
    }
  }
  return score;
}

// 【補足】stm_items の全行（期限切れ含む）を ID 順に読み、型を整えた StmRow にする。
// node:sqlite の行は Record<string, SQLOutputValue>（値の型が不定）なので、Number()/String()/typeof で明示的に変換する。
export function readStmRows(database: DatabaseSync): StmRow[] {
  return database
    .prepare(
      'SELECT id,content,status,created_at,created_ts,event_date,expires_at,active,expired_at FROM stm_items ORDER BY id',
    )
    .all()
    .map((row) => ({
      id: Number(row['id']),
      content: String(row['content']),
      status: row['status'] === 'upcoming' ? 'upcoming' : 'ongoing',
      created_at: String(row['created_at']),
      created_ts: Number(row['created_ts']),
      event_date:
        typeof row['event_date'] === 'string' ? row['event_date'] : null,
      expires_at:
        typeof row['expires_at'] === 'string' ? row['expires_at'] : null,
      active: Number(row['active']),
      expired_at:
        typeof row['expired_at'] === 'string' ? row['expired_at'] : null,
    }));
}

// 【補足】有効な STM をプロンプト用に選ぶ。手順:
// 1. active=1 の行をスコア降順（同点は ID 昇順）に並べる
// 2. 先頭から、件数上限 stmMaxItems・文字数上限 stmMaxChars に収まるものを selected に、
//    溢れたものを理由付きで dropped に入れる（1 件目だけは文字数超過でも必ず採用する）
// 3. selected を表示順に並べ替える: ongoing（進行中）を先、upcoming（予定）を後、それぞれ古い順
//    （スコア順は「何を入れるか」の判断用で、プロンプト上は時系列の方が LLM に読みやすいため）
// 戻り値の nActive は期限切れ除外後の候補数。
export function selectStm(
  database: DatabaseSync,
  config: MemoryConfig['preload'] = DEFAULT_MEMORY_CONFIG.preload,
  now = new Date(),
  log: MemoryLogger = () => {},
): { selected: SelectedStm[]; dropped: DroppedStm[]; nActive: number } {
  const scored = readStmRows(database)
    .filter((row) => row.active === 1)
    .map((row) => ({ row, score: scoreStmItem(row, now, config) }))
    .sort(
      (left, right) => right.score - left.score || left.row.id - right.row.id,
    );
  const selected: SelectedStm[] = [];
  const dropped: DroppedStm[] = [];
  let used = 0;
  for (const { row, score } of scored) {
    const item = {
      id: row.id,
      score: Math.round(score * 10000) / 10000,
      status: row.status,
      recorded_at: row.created_at,
      event_date: row.event_date,
    };
    if (selected.length >= config.stmMaxItems) {
      dropped.push({ ...item, reason: 'over_max_items' });
      continue;
    }
    const cost = charLength(row.content);
    if (selected.length && used + cost > config.stmMaxChars) {
      dropped.push({ ...item, reason: 'over_max_chars' });
      continue;
    }
    used += cost;
    selected.push({
      ...item,
      content: row.content,
      created_ts: row.created_ts,
    });
  }
  selected.sort(
    (left, right) =>
      Number(left.status !== 'ongoing') - Number(right.status !== 'ongoing') ||
      left.created_ts - right.created_ts ||
      left.id - right.id,
  );
  if (dropped.length)
    log('memory.preload.stm_dropped', {
      count: dropped.length,
      candidates: scored.length,
    });
  return { selected, dropped, nActive: scored.length };
}

// 【補足】セッション開始時の preload 本体（session.ts の MemorySession コンストラクタから呼ばれる）。
// 1. refreshStmActive() で期限切れ STM を無効化（DB を書き換える副作用あり）
// 2. LTM を読み、STM を選ぶ
// 3. render.ts で <user_profile> 用・<recent> 用のテキストに描画（LTM は文字数超過分のフィールドを削る）
// 4. 何を選び何を落としたかを preload_log テーブルにセッション ID 単位で記録（同じセッションの再接続時は上書き）
// sessionId は監査ログのキー。now は日付判定の基準時刻（テストで固定するための引数）。
export function loadPreload(
  database: DatabaseSync,
  sessionId: string,
  config: MemoryConfig['preload'] = DEFAULT_MEMORY_CONFIG.preload,
  now = new Date(),
  log: MemoryLogger = () => {},
): PreloadResult {
  const expired = refreshStmActive(database, config, now, log);
  const { values, present } = loadLtm(database, config, log);
  const { selected, dropped, nActive } = selectStm(database, config, now, log);
  const profile = renderUserProfile(values, config.ltmMaxChars, log);
  const recent = renderRecent(selected);
  const result: PreloadResult = {
    userProfile: profile.text,
    recent,
    ltmFields: present,
    ltmTrimmed: profile.trimmed,
    stmSelected: selected,
    stmDropped: dropped,
    nExpiredThisRun: expired,
    nActiveAfterExpiry: nActive,
  };
  database
    .prepare(
      'INSERT OR REPLACE INTO preload_log(session_id,created_at,payload_json) VALUES(?,?,?)',
    )
    .run(
      sessionId,
      new Date().toISOString(),
      JSON.stringify({
        now: formatLocalTimestamp(now),
        ltm: {
          fields: present,
          chars: charLength(profile.text),
          trimmed: profile.trimmed,
        },
        stm: {
          n_expired_this_run: expired,
          n_candidates: nActive,
          n_selected: selected.length,
          chars: charLength(recent),
          picked: selected,
          dropped,
        },
        params: config,
      }),
    );
  return result;
}
