/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MemoryLogger } from './config.js';
import { liveText, type LiveMessageKey } from '../i18n/messages.js';
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';
import { indexText } from './tokenize.js';

// 【補足】このファイルの役割: 記憶「ライブラリ」の保存場所を管理する MemoryStore。
// ディスク上の構成: <memory.dir>/<ライブラリID>/meta.json（名前・作成日時など）と dialogue.db（SQLite）。
// ライブラリはユーザーが UI で切り替えられる「記憶の保存先」の単位（例: 仕事用・個人用）。
// - DB 接続はライブラリごとにキャッシュし、初回オープン時にスキーマ（schema.ts）を適用する。
// - セッション単位の論理削除/復元（deactivateSession/reactivateSession）、埋め込みベクトルの保存・読み出しも担う。
// 利用者: memory/service.ts（MemoryService が 1 つ生成）、memory/session.ts、memory/contents.ts。
// node:sqlite の DatabaseSync は同期 API（Java の JDBC のようにブロッキング）で、Node.js 22 以降の組み込みモジュール。
// セキュリティ: ディレクトリは 0o700、ファイルは 0o600（所有者のみ読み書き）にし、シンボリックリンク経由の
// 読み書きを lstat で拒否する（記憶は個人情報を含むため）。

// 【補足】ベクトルの種類。'dialogue' は会話セグメント、'env' は視覚観察メモ。
export type MemoryKind = 'dialogue' | 'env';

// 【補足】meta.json の内容。version はファイル形式の版（現在 1 固定）。
export interface MemoryLibrary {
  version: number;
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

// 【補足】一覧表示用。統計値は DB 接続が既に開いているライブラリだけに付く（一覧のために全 DB を開かないため）。
export interface MemoryLibrarySummary extends MemoryLibrary {
  n_segments?: number;
  n_sessions?: number;
  n_sessions_inactive?: number;
}

export interface StoredVector {
  refId: number;
  vector: Float32Array;
}

// 【補足】例外クラス階層。messageKey は i18n のメッセージキーで、UI ではユーザーの言語に翻訳して表示できる
// （Error.message 自体は英語）。NotFound は「存在しない」、Validation は「形式が不正」を表し、呼び出し側が
// instanceof で区別する（exists() など）。
export class MemoryStoreError extends Error {
  constructor(readonly messageKey: LiveMessageKey) {
    super(liveText('en', messageKey));
  }
}
export class MemoryLibraryNotFound extends MemoryStoreError {}
export class MemoryValidationError extends MemoryStoreError {}

// 【補足】ライブラリ ID の検証。英数字で始まり、英数字・_・- のみ、最大 64 文字。
// ID はそのままディレクトリ名になるので、'../' などによるパストラバーサル（ディレクトリ外への書き込み）を防ぐ役割もある。
export function validateLibraryId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value)
  ) {
    throw new MemoryValidationError('memoryUI.id');
  }
  return value;
}

// 【補足】ライブラリ表示名の検証。前後の空白を除き、1〜80 文字、制御文字など（Unicode の \p{C} カテゴリ）を含まないこと。
export function normalizeLibraryName(value: unknown): string {
  if (typeof value !== 'string')
    throw new MemoryValidationError('memoryUI.nameText');
  const name = value.trim();
  if (!name || [...name].length > 80 || /\p{C}/u.test(name)) {
    throw new MemoryValidationError('memoryUI.name');
  }
  return name;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】lstat（リンクを辿らない stat）で通常ファイルであることを確認する。シンボリックリンクを差し込んで
// 別の場所のファイルを読み書きさせる攻撃を防ぐ。
function requireRegularFile(path: string): void {
  if (!lstatSync(path).isFile())
    throw new MemoryValidationError('memoryUI.file');
}

// 【補足】connections: ライブラリ ID → 開いている DB 接続のキャッシュ。closed 後はすべての操作が例外になる。
export class MemoryStore {
  readonly directory: string;
  readonly defaultId: string;
  readonly log: MemoryLogger;
  private readonly connections = new Map<string, DatabaseSync>();
  private closed = false;

  constructor(options: {
    directory: string;
    defaultId: string;
    log?: MemoryLogger;
  }) {
    this.defaultId = validateLibraryId(options.defaultId);
    this.log = options.log ?? (() => {});
    // 【補足】'~/' で始まるパスはホームディレクトリに展開し（Node.js は ~ を自動展開しない）、
    // 既に存在すればシンボリックリンクを解決した実パスを使う。
    const directory = options.directory.startsWith('~/')
      ? join(homedir(), options.directory.slice(2))
      : resolve(options.directory);
    this.directory = existsSync(directory)
      ? realpathSync(directory)
      : directory;
  }

  private libraryDirectory(id: string): string {
    return join(this.directory, validateLibraryId(id));
  }

  private assertOpen(): void {
    if (this.closed) throw new MemoryStoreError('memoryUI.storeClosed');
  }

  private assertLibraryDirectory(id: string): string {
    const directory = this.libraryDirectory(id);
    if (!existsSync(directory))
      throw new MemoryLibraryNotFound('memoryUI.missing');
    if (!lstatSync(directory).isDirectory())
      throw new MemoryValidationError('memoryUI.directory');
    return directory;
  }

  // 【補足】ライブラリが存在し meta.json が正しいか。存在しない・不正なら false、それ以外の I/O エラーは例外。
  exists(id: string): boolean {
    try {
      this.getLibrary(id);
      return true;
    } catch (error) {
      if (
        error instanceof MemoryLibraryNotFound ||
        error instanceof MemoryValidationError
      )
        return false;
      throw error;
    }
  }

  ensureDefault(): MemoryLibrary {
    return this.ensureLibrary(this.defaultId);
  }

  // 【補足】ライブラリが無ければ作る（default なら名前 'Default Memory'）。service.ts の ensureSelected() から。
  ensureLibrary(id: string): MemoryLibrary {
    this.assertOpen();
    try {
      return this.getLibrary(id);
    } catch (error) {
      if (!(error instanceof MemoryLibraryNotFound)) throw error;
      return this.createLibrary(
        id === this.defaultId ? 'Default Memory' : 'Memory',
        id,
      );
    }
  }

  // 【補足】meta.json を読み、形式（version=1、id がディレクトリ名と一致、日時が文字列、名前が妥当）を検証して返す。
  getLibrary(id: string): MemoryLibrary {
    this.assertOpen();
    const path = join(this.assertLibraryDirectory(id), 'meta.json');
    if (!existsSync(path))
      throw new MemoryLibraryNotFound('memoryUI.metaMissing');
    requireRegularFile(path);
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new MemoryStoreError('memoryUI.metaUnreadable');
    }
    if (
      !isRecord(data) ||
      data['version'] !== 1 ||
      data['id'] !== id ||
      typeof data['created_at'] !== 'string' ||
      typeof data['updated_at'] !== 'string'
    ) {
      throw new MemoryValidationError('memoryUI.metaInvalid');
    }
    return {
      version: 1,
      id,
      name: normalizeLibraryName(data['name']),
      created_at: data['created_at'],
      updated_at: data['updated_at'],
    };
  }

  // 【補足】新しいライブラリを作る。id 省略時は 'lib_' + UUID 先頭 8 桁。ディレクトリ作成 → meta.json 書き込み →
  // DB 作成（スキーマ適用）の順。既に同じディレクトリがあれば例外。
  createLibrary(name: unknown = 'New Memory', id?: string): MemoryLibrary {
    this.assertOpen();
    const selectedId = validateLibraryId(
      id ?? `lib_${randomUUID().replaceAll('-', '').slice(0, 8)}`,
    );
    const selectedName = normalizeLibraryName(name);
    const directory = this.libraryDirectory(selectedId);
    if (existsSync(directory)) throw new MemoryStoreError('memoryUI.exists');
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    chmodSync(this.directory, 0o700);
    mkdirSync(directory, { mode: 0o700 });
    const now = new Date().toISOString();
    const library = {
      version: 1,
      id: selectedId,
      name: selectedName,
      created_at: now,
      updated_at: now,
    };
    this.writeMeta(library);
    this.database(selectedId);
    return library;
  }

  renameLibrary(id: string, name: unknown): MemoryLibrary {
    const library = this.getLibrary(id);
    library.name = normalizeLibraryName(name);
    library.updated_at = new Date().toISOString();
    this.writeMeta(library);
    return library;
  }

  touchLibrary(id: string): void {
    const library = this.getLibrary(id);
    library.updated_at = new Date().toISOString();
    this.writeMeta(library);
  }

  // 【補足】meta.json のアトミック書き込み。ランダム名の一時ファイルを 'wx'（既存なら失敗＝排他作成）・0o600 で開き、
  // 書いて fsync（ディスクへ確実に書き出し）してから rename で置き換える。失敗時は finally で一時ファイルを片付ける。
  private writeMeta(library: MemoryLibrary): void {
    const directory = this.assertLibraryDirectory(library.id);
    const temporary = join(directory, `.meta.${randomUUID()}.tmp`);
    let descriptor: number | undefined = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(
        descriptor,
        `${JSON.stringify(library, null, 2)}\n`,
        'utf8',
      );
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, join(directory, 'meta.json'));
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  // 【補足】ライブラリ一覧（更新日時の新しい順）。ID として妥当なディレクトリだけを見て、読めないものはログに残して飛ばす。
  // 統計（セグメント数・セッション数）は既に開いている DB 接続がある場合だけ付ける（?. で接続が無ければ undefined）。
  listLibraries(): MemoryLibrarySummary[] {
    this.assertOpen();
    const libraries: MemoryLibrarySummary[] = [];
    if (!existsSync(this.directory)) return libraries;
    for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(entry.name)
      )
        continue;
      try {
        const library = this.getLibrary(entry.name);
        const counters = this.connections
          .get(entry.name)
          ?.prepare(
            'SELECT (SELECT COUNT(*) FROM dialogue_segments) AS n_segments,' +
              ' (SELECT COUNT(*) FROM library_sessions) AS n_sessions,' +
              ' (SELECT COUNT(*) FROM library_sessions WHERE active = 0) AS n_sessions_inactive',
          )
          .get();
        libraries.push(
          counters
            ? {
                ...library,
                n_segments: Number(counters['n_segments']),
                n_sessions: Number(counters['n_sessions']),
                n_sessions_inactive: Number(counters['n_sessions_inactive']),
              }
            : library,
        );
      } catch {
        this.log('memory.store.library_unreadable', { libraryId: entry.name });
      }
    }
    return libraries.sort(
      (left, right) =>
        right.updated_at.localeCompare(left.updated_at) ||
        right.id.localeCompare(left.id),
    );
  }

  // 【補足】ライブラリの DB 接続を返す（キャッシュがあればそれを、無ければ開いてキャッシュ）。初回オープン時の手順:
  // 1. meta.json が正しいことを確認し、dialogue.db が通常ファイル（リンクでない）であることを確認
  // 2. PRAGMA 設定: WAL モード（読み書きの同時実行に強い）、synchronous=NORMAL（WAL と組み合わせた一般的な速度/安全性の折衷）、
  //    busy_timeout=3000（ロック中は 3 秒まで待つ）、外部キー有効、一時データはメモリに
  // 3. schema_meta のバージョンを確認。未知の新しいバージョン（ダウングレード）なら例外
  // 4. 古ければ SCHEMA_SQL を 1 トランザクションで適用してバージョンを更新
  // 途中で失敗したら接続を閉じて例外を投げる（半端な接続をキャッシュしない）。
  database(id: string): DatabaseSync {
    this.assertOpen();
    validateLibraryId(id);
    const cached = this.connections.get(id);
    if (cached) return cached;
    this.getLibrary(id);
    const path = join(this.assertLibraryDirectory(id), 'dialogue.db');
    if (existsSync(path)) requireRegularFile(path);
    const database = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      database.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;',
      );
      const hasMeta = database
        .prepare("SELECT 1 FROM sqlite_master WHERE name='schema_meta'")
        .get();
      const version = hasMeta
        ? Number(
            database
              .prepare("SELECT v FROM schema_meta WHERE k='version'")
              .get()?.['v'] ?? 0,
          )
        : 0;
      if (
        !Number.isInteger(version) ||
        version < 0 ||
        version > SCHEMA_VERSION
      ) {
        throw new MemoryStoreError('memoryUI.schema');
      }
      if (version < SCHEMA_VERSION) {
        database.exec('BEGIN IMMEDIATE');
        try {
          database.exec(SCHEMA_SQL);
          database
            .prepare(
              "INSERT OR REPLACE INTO schema_meta(k,v) VALUES('version',?)",
            )
            .run(String(SCHEMA_VERSION));
          database.exec('COMMIT');
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      }
      this.connections.set(id, database);
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  // 【補足】ライブラリに記録されたセッション一覧（最終確認時刻の新しい順）。
  // 【推測】このメソッドと下の deactivate*/reactivateSession は、現時点ではテストからのみ呼ばれており、
  // 記憶管理 UI（セッション単位の削除・復元）向けに用意されたもの。
  listLibrarySessions(id: string): Array<Record<string, unknown>> {
    return this.database(id)
      .prepare(
        'SELECT * FROM library_sessions ORDER BY last_seen_at DESC, session_id',
      )
      .all();
  }

  // 【補足】セッションを論理削除し、その会話・観察を検索に出なくする（データ行自体は消さないので復元可能）。
  // 1 トランザクションで:
  // 1. そのセッションのセグメントを全文検索インデックス dialogue_fts から削除
  // 2. そのセッション由来の観察を env_fts から削除し、stm_env を active=0（expired_at = 今日の UTC 日付）にする
  // 3. library_sessions を active=0 にし、日時と理由を記録
  // ベクトル（embeddings）は消さないが、検索時に library_sessions.active を JOIN で見て除外される。
  // 既に無効・存在しないなら false。
  deactivateSession(
    id: string,
    sessionId: string,
    reason = 'session_deleted',
  ): boolean {
    const database = this.database(id);
    const session = database
      .prepare('SELECT active FROM library_sessions WHERE session_id=?')
      .get(sessionId);
    if (!session || !Number(session['active'])) return false;
    database.exec('BEGIN IMMEDIATE');
    try {
      database
        .prepare(
          'DELETE FROM dialogue_fts WHERE seg_id IN (SELECT id FROM dialogue_segments WHERE session_id=?)',
        )
        .run(sessionId);
      database
        .prepare(
          'DELETE FROM env_fts WHERE env_id IN (SELECT id FROM stm_env WHERE src_session=?)',
        )
        .run(sessionId);
      database
        .prepare(
          'UPDATE stm_env SET active=0,expired_at=? WHERE src_session=? AND active=1',
        )
        .run(new Date().toISOString().slice(0, 10), sessionId);
      database
        .prepare(
          'UPDATE library_sessions SET active=0,deactivated_at=?,deactivate_reason=? WHERE session_id=?',
        )
        .run(new Date().toISOString(), reason, sessionId);
      database.exec('COMMIT');
      return true;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  // 【補足】全ライブラリでそのセッションを論理削除し、実際に無効化したライブラリ ID の一覧を返す。
  // 注意: listLibraries() を通すので、ここで各ライブラリの DB を開くことになる。
  deactivateSessionEverywhere(sessionId: string): string[] {
    return this.listLibraries()
      .filter((library) => this.deactivateSession(library.id, sessionId))
      .map((library) => library.id);
  }

  // 【補足】論理削除したセッションを復元する（deactivateSession の逆）。
  // 1. セグメントの全文検索インデックスを本文（body）から作り直す
  // 2. 観察は「セッション削除と同じ日に無効化されたもの」だけを復元する（下の英語コメント参照）
  // 3. library_sessions を active=1 に戻す
  // 注: 元の書き込み（session.ts）は発話本文のみを索引するが、ここでは時刻やラベル込みの body を索引している。
  reactivateSession(id: string, sessionId: string): boolean {
    const database = this.database(id);
    const session = database
      .prepare('SELECT active FROM library_sessions WHERE session_id=?')
      .get(sessionId);
    if (!session || Number(session['active'])) return false;
    database.exec('BEGIN IMMEDIATE');
    try {
      const segments = database
        .prepare('SELECT id,body FROM dialogue_segments WHERE session_id=?')
        .all(sessionId);
      for (const row of segments) {
        database
          .prepare('DELETE FROM dialogue_fts WHERE seg_id=?')
          .run(row['id']!);
        database
          .prepare('INSERT INTO dialogue_fts(index_text,seg_id) VALUES(?,?)')
          .run(indexText(row['body']), row['id']!);
      }
      // Restore observations only when their retirement coincides with this
      // session's deactivation, not independently expired observations.
      // 観察を復元するのは、その無効化がこのセッションの論理削除と同時に起きた場合だけ。
      // それとは無関係に期限切れになった観察は復元しない。
      // 【補足】「同時」の判定は日付単位（deactivated_at の先頭 10 文字 = expired_at）なので、
      // 同じ日に別理由で無効化された観察も復元されうる近似判定。
      const stamp = database
        .prepare(
          'SELECT substr(deactivated_at,1,10) AS day FROM library_sessions WHERE session_id=?',
        )
        .get(sessionId)?.['day'];
      const observations = database
        .prepare(
          'SELECT id,content FROM stm_env WHERE src_session=? AND active=0 AND expired_at=?',
        )
        .all(sessionId, stamp ?? null);
      for (const row of observations) {
        database.prepare('DELETE FROM env_fts WHERE env_id=?').run(row['id']!);
        database
          .prepare('INSERT INTO env_fts(index_text,env_id) VALUES(?,?)')
          .run(indexText(row['content']), row['id']!);
        database
          .prepare('UPDATE stm_env SET active=1,expired_at=NULL WHERE id=?')
          .run(row['id']!);
      }
      database
        .prepare(
          'UPDATE library_sessions SET active=1,deactivated_at=NULL,deactivate_reason=NULL WHERE session_id=?',
        )
        .run(sessionId);
      database.exec('COMMIT');
      return true;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  // 【補足】埋め込みベクトルを embeddings テーブルに保存（同じ kind + ref_id があれば上書き）。保存したら true。
  // 1. 参照先（セグメント or 観察）が存在し、論理削除されたセッションのものでないか確認
  //    （LEFT JOIN + COALESCE(l.active,1): セッション行が無い古いデータは有効扱い）
  // 2. 次元数が 1〜65536、全要素が有限、ノルムが正であることを確認
  // 3. L2 正規化して float32 リトルエンディアンのバイト列（BLOB）にする（1 要素 4 バイト）
  // 裏処理で遅れて届いたベクトルが、その間に削除されたセッションへ書き込まれるのを 1. で防いでいる。
  writeVector(
    id: string,
    kind: MemoryKind,
    refId: number,
    vector: ArrayLike<number>,
    model: string,
  ): boolean {
    const database = this.database(id);
    const owner =
      kind === 'dialogue'
        ? database
            .prepare(
              'SELECT 1 FROM dialogue_segments s LEFT JOIN library_sessions l ON l.session_id=s.session_id WHERE s.id=? AND COALESCE(l.active,1)=1',
            )
            .get(refId)
        : database
            .prepare(
              'SELECT 1 FROM stm_env e LEFT JOIN library_sessions l ON l.session_id=e.src_session WHERE e.id=? AND e.active=1 AND COALESCE(l.active,1)=1',
            )
            .get(refId);
    if (!owner || vector.length < 1 || vector.length > 65536) return false;
    const blob = Buffer.alloc(vector.length * 4);
    let norm = 0;
    for (let index = 0; index < vector.length; index++) {
      const value = vector[index]!;
      if (!Number.isFinite(value)) return false;
      norm += value * value;
    }
    if (!Number.isFinite(norm) || norm <= 0) return false;
    norm = Math.sqrt(norm);
    for (let index = 0; index < vector.length; index++)
      blob.writeFloatLE(vector[index]! / norm, index * 4);
    database
      .prepare(
        'INSERT INTO embeddings(kind,ref_id,dim,model,vec,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(kind,ref_id) DO UPDATE SET dim=excluded.dim,model=excluded.model,vec=excluded.vec,created_at=excluded.created_at',
      )
      .run(kind, refId, vector.length, model, blob, new Date().toISOString());
    return true;
  }

  // 【補足】指定の種類・モデルのベクトルを全件読み出す（検索のたびに session.ts の performRetrieve() から呼ばれる）。
  // モデル名で絞るのは、別モデルのベクトルとは類似度を比較できないため。
  // BLOB の長さ不一致や非有限値を含む壊れた行は黙って飛ばす。
  // Buffer.from(buffer, offset, length) はコピーせず同じメモリを参照する Buffer ビューを作る。
  vectorRows(id: string, kind: MemoryKind, model: string): StoredVector[] {
    const rows = this.database(id)
      .prepare(
        'SELECT ref_id,dim,vec FROM embeddings WHERE kind=? AND model=? ORDER BY ref_id',
      )
      .all(kind, model);
    const vectors: StoredVector[] = [];
    for (const row of rows) {
      const dimension = Number(row['dim']);
      const bytes = row['vec'];
      if (
        !Number.isInteger(dimension) ||
        dimension < 1 ||
        dimension > 65536 ||
        !(bytes instanceof Uint8Array) ||
        bytes.length !== dimension * 4
      )
        continue;
      const blob = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const vector = new Float32Array(dimension);
      let valid = true;
      for (let index = 0; index < dimension; index++) {
        vector[index] = blob.readFloatLE(index * 4);
        if (!Number.isFinite(vector[index])) valid = false;
      }
      if (valid) vectors.push({ refId: Number(row['ref_id']), vector });
    }
    return vectors;
  }

  // 【補足】指定モデルのベクトルがまだ無い（かつ有効なセッションの）会話セグメントを ID 順に最大 limit 件（1〜4096 に丸める）返す。
  // service.ts の attach() が埋め込み裏処理キューに投入するのに使う。
  missingVectorSegments(
    id: string,
    model: string,
    limit = 500,
  ): Array<{ id: number; body: string }> {
    return this.database(id)
      .prepare(
        "SELECT s.id,s.body FROM dialogue_segments s LEFT JOIN embeddings e ON e.kind='dialogue' AND e.ref_id=s.id AND e.model=? LEFT JOIN library_sessions l ON l.session_id=s.session_id WHERE e.ref_id IS NULL AND COALESCE(l.active,1)=1 ORDER BY s.id LIMIT ?",
      )
      .all(model, Math.max(1, Math.min(4096, Math.floor(limit))))
      .map((row) => ({ id: Number(row['id']), body: String(row['body']) }));
  }

  // 【補足】最後に実行された記憶統合（updater.ts が updater_log に書く監査行）を返す。contents.ts が使う。
  lastConsolidation(id: string): Record<string, unknown> | null {
    const row = this.database(id)
      .prepare(
        'SELECT session_id,created_at,status,attempts,report_json,detail FROM updater_log ORDER BY created_at DESC,session_id DESC LIMIT 1',
      )
      .get();
    if (!row) return null;
    let report: unknown = null;
    try {
      report = JSON.parse(String(row['report_json'] ?? 'null'));
    } catch {
      /* A damaged audit row does not block reading the library. */
      /* （訳）監査行が壊れていても、ライブラリの読み取りは妨げない（report は null のまま）。 */
    }
    return {
      session_id: row['session_id'],
      at: row['created_at'],
      status: row['status'],
      attempts: Number(row['attempts']),
      detail: row['detail'] ?? '',
      report,
    };
  }

  // 【補足】全 DB 接続を閉じる。1 つ失敗しても残りは閉じ続け、失敗分は AggregateError（複数例外の束）でまとめて投げる。
  // 閉じられた接続だけ Map から消すので、再度 close() すれば失敗分を再試行できる。
  close(): void {
    this.closed = true;
    const errors: unknown[] = [];
    for (const [id, database] of this.connections) {
      try {
        database.close();
        this.connections.delete(id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, 'Memory database close failed.');
  }
}
