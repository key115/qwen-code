/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 記憶ライブラリ 1 つ分の SQLite データベース（<memoryDir>/<libraryId>/dialogue.db）の
// スキーマ定義と、長期記憶（LTM: Long-Term Memory）のフィールド定義を持つ。
// - SCHEMA_SQL / SCHEMA_VERSION: memory/store.ts の MemoryStore.database() が DB を開くときに適用する。
// - LTM_*: memory/preload.ts（プロンプトへの読み込み）、memory/render.ts（user_profile の描画）、
//   memory/updater.ts（LLM による LTM 更新）が参照する。

// Version 1 preserves the prototype's on-disk format. Add new migrations instead
// of changing this baseline once libraries have been created with it.
// バージョン 1 はプロトタイプのディスク上の形式をそのまま保持している。このベースラインで
// ライブラリが作成された後は、これを変更するのではなく新しいマイグレーションを追加すること。
export const SCHEMA_VERSION = 1;

// 【補足】長期記憶（ユーザープロフィール）のフィールド: [DB 上のキー, プロンプトに出す表示ラベル]。
// `as const` を付けると各要素が readonly な文字列リテラル型になり、下の LtmField 型を導出できる。
export const LTM_FIELDS = [
  ['name', 'Name'],
  ['occupation_or_role', 'Occupation/Role'],
  ['long_term_goals', 'Long-term Goals'],
  ['routines', 'Routines'],
  ['appearance', 'Appearance'],
  ['preferences', 'Preferences'],
  ['interests', 'Interests'],
  ['relationships', 'Relationships'],
] as const;

// 【補足】`(typeof LTM_FIELDS)[number][0]` は「配列要素の 0 番目（キー）」の型を取り出すインデックスアクセス型。
// 結果は 'name' | 'occupation_or_role' | … のユニオン型になる。
// LTM_SINGLE_VALUE: 値を 1 つしか持たないフィールド（名前）。
// LTM_TRIM_ORDER: user_profile が文字数上限を超えたとき、丸ごと削るフィールドの順番（先頭から削る）。
export type LtmField = (typeof LTM_FIELDS)[number][0];
export const LTM_FIELD_NAMES = new Set<string>(LTM_FIELDS.map(([key]) => key));
export const LTM_SINGLE_VALUE = new Set<string>(['name']);
export const LTM_TRIM_ORDER: LtmField[] = [
  'relationships',
  'interests',
  'preferences',
  'appearance',
  'routines',
  'long_term_goals',
];

// 【補足】DB スキーマ（CREATE ... IF NOT EXISTS なので何度実行しても安全）。主なテーブル:
// - library_sessions: このライブラリに記録された Live セッション一覧（active=0 は削除扱いで検索対象外）
// - turns: 1 ターン = ユーザー発話 + アシスタント応答。seg_id で所属セグメントを指す
// - dialogue_segments: 数ターンをまとめた検索単位。body は描画済みテキスト
// - dialogue_fts / env_fts: FTS5 の全文検索インデックス。index_text は jieba で分かち書きしたテキスト
//   （tokenize.ts の indexText()）を空白区切りで格納し、unicode61 トークナイザーで索引する
// - embeddings: セグメント（kind='dialogue'）や画面観察（kind='env'）の正規化済みベクトル（float32 の BLOB）
// - wm_snapshots: ワーキングメモリ（会話中のメモ）の版ごとのスナップショット
// - ltm_entries: 長期記憶（プロフィール）。stm_items: 短期記憶（進行中・予定の出来事）
// - stm_env: 画面観察で得た環境メモ。preload_log / updater_log: 読み込み・統合処理の監査ログ
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS library_sessions (
  session_id TEXT PRIMARY KEY,
  session_name TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  n_turns INTEGER NOT NULL DEFAULT 0,
  n_segments INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  deactivated_at TEXT,
  deactivate_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_libsess_active ON library_sessions(active);
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_idx INTEGER NOT NULL,
  user_text TEXT NOT NULL,
  user_ts TEXT NOT NULL,
  user_epoch INTEGER NOT NULL,
  asst_text TEXT NOT NULL,
  asst_ts TEXT NOT NULL,
  asst_epoch INTEGER NOT NULL,
  interrupted INTEGER NOT NULL DEFAULT 0,
  seg_id INTEGER,
  UNIQUE(session_id, turn_idx)
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id, turn_idx);
CREATE TABLE IF NOT EXISTS dialogue_segments (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_from INTEGER NOT NULL,
  turn_to INTEGER NOT NULL,
  n_turns INTEGER NOT NULL,
  start_ts TEXT NOT NULL,
  end_ts TEXT NOT NULL,
  start_epoch INTEGER NOT NULL,
  end_epoch INTEGER NOT NULL,
  body TEXT NOT NULL,
  cut_reason TEXT NOT NULL,
  n_chars INTEGER NOT NULL,
  UNIQUE(session_id, turn_from)
);
CREATE INDEX IF NOT EXISTS idx_seg_epoch ON dialogue_segments(start_epoch DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS dialogue_fts USING fts5(
  index_text, seg_id UNINDEXED, tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS embeddings (
  kind TEXT NOT NULL,
  ref_id INTEGER NOT NULL,
  dim INTEGER NOT NULL,
  model TEXT NOT NULL,
  vec BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(kind, ref_id)
);
CREATE TABLE IF NOT EXISTS schema_meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS wm_snapshots (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  wm_json TEXT NOT NULL,
  ops_json TEXT NOT NULL,
  applied_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_wm_session ON wm_snapshots(session_id, seq DESC);
CREATE TABLE IF NOT EXISTS ltm_entries (
  id INTEGER PRIMARY KEY,
  field TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  src_session TEXT,
  UNIQUE(field, content)
);
CREATE INDEX IF NOT EXISTS idx_ltm_field ON ltm_entries(field, updated_at DESC);
CREATE TABLE IF NOT EXISTS stm_items (
  id INTEGER PRIMARY KEY,
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ongoing', 'upcoming')),
  created_at TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  event_date TEXT,
  expires_at TEXT,
  src_session TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  expired_at TEXT,
  UNIQUE(content, created_at)
);
CREATE INDEX IF NOT EXISTS idx_stm_active ON stm_items(active, created_ts DESC);
CREATE TABLE IF NOT EXISTS preload_log (
  session_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stm_env (
  id INTEGER PRIMARY KEY,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  src_session TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  expired_at TEXT,
  UNIQUE(content)
);
CREATE INDEX IF NOT EXISTS idx_stm_env_active ON stm_env(active, created_ts DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS env_fts USING fts5(
  index_text, env_id UNINDEXED, tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS updater_log (
  session_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  model TEXT,
  wm_json TEXT,
  patch_json TEXT,
  report_json TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_updater_status ON updater_log(status, created_at);
`;
