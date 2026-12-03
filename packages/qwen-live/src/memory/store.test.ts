/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryLibraryNotFound,
  MemoryStore,
  MemoryValidationError,
  normalizeLibraryName,
  validateLibraryId,
} from './store.js';
import { indexText } from './tokenize.js';

// 【補足】このファイルの役割: 記憶ストア MemoryStore（memory/store.ts）のテスト。
// MemoryStore は「記憶ライブラリ」（ユーザーが UI で作る記憶の保存単位。例: 仕事用・私生活用）を管理する。
// ライブラリごとに <directory>/<id>/ ディレクトリを持ち、meta.json（名前などのメタデータ）と
// dialogue.db（SQLite: 会話・長期/短期記憶・観察メモ・ベクトル等）を置く。
// ここでは遅延作成（無効時はファイルを作らない）、クローズ失敗時の再試行、権限、スキーマ互換性、
// シンボリックリンク攻撃の拒否、セッションの無効化/再有効化、ベクトル保存の分離を検証する。

describe('MemoryStore', () => {
  // 【補足】各テストで一時ディレクトリ配下の memories/ を保存先にした新しいストアを作る（ディレクトリ自体はまだ作らない）。
  let temporary: string;
  let store: MemoryStore;
  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), 'qwen-live-memory-store-'));
    store = new MemoryStore({
      directory: join(temporary, 'memories'),
      defaultId: 'default',
    });
  });
  afterEach(() => {
    store.close();
    rmSync(temporary, { recursive: true, force: true });
  });

  // 【補足】ライブラリ一覧の取得や存在しないライブラリの参照だけでは、ディレクトリも DB も作らない
  // （記憶を無効にしている利用者のディスクに不要なファイルを残さないため）。
  it('does not create directories or databases just to show disabled settings', () => {
    expect(store.listLibraries()).toEqual([]);
    expect(existsSync(store.directory)).toBe(false);
    expect(() => store.getLibrary('missing')).toThrow(MemoryLibraryNotFound);
    expect(existsSync(store.directory)).toBe(false);
  });

  // 【補足】複数ライブラリの DB を閉じるとき、1 つ（default）が失敗しても他（Other）は閉じる。
  // 失敗した DB の接続だけを保持し、次の close() で再試行する（成功した Other は再度閉じない）。
  // close() を一度呼んだ後は、新しい DB 操作を 'closed' エラーで拒否する。
  it('retains only failed database handles for close retry while refusing new work', () => {
    store.ensureDefault();
    const other = store.createLibrary('Other');
    const database = store.database('default');
    const otherDatabase = store.database(other.id);
    const close = vi.spyOn(database, 'close').mockImplementationOnce(() => {
      throw new Error('Database is busy');
    });
    const closeOther = vi.spyOn(otherDatabase, 'close');
    expect(() => store.close()).toThrow('Memory database close failed.');
    expect(close).toHaveBeenCalledOnce();
    expect(closeOther).toHaveBeenCalledOnce();
    expect(() => store.database('default')).toThrow('closed');
    expect(() => store.close()).not.toThrow();
    store.close();
    expect(close).toHaveBeenCalledTimes(2);
    expect(closeOther).toHaveBeenCalledOnce();
  });

  // 【補足】名前変更では ID と作成日時は変わらず、名前は前後の空白を除いて保存される。
  // meta.json に保存された内容が返り値と一致すること、ディレクトリは 0700・ファイルは 0600（所有者のみ）で
  // 作られること（会話内容を含むため）、ensureDefault() を再度呼んでも既存のライブラリを返すことを確認する。
  // 「prototype」は元になった Python 試作版（qwen-omni-realtime-agent）と同じ形式という意味【推測】。
  it('keeps identity stable on rename and persists private prototype metadata', () => {
    const library = store.ensureDefault();
    const renamed = store.renameLibrary(library.id, '  工作记忆  ');
    expect(renamed.name).toBe('工作记忆');
    expect(renamed.id).toBe('default');
    expect(renamed.created_at).toBe(library.created_at);
    const directory = join(store.directory, 'default');
    expect(
      JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8')),
    ).toEqual(renamed);
    expect(existsSync(join(directory, 'dialogue.db'))).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(store.directory).mode & 0o777).toBe(0o700);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(join(directory, 'meta.json')).mode & 0o777).toBe(0o600);
      expect(statSync(join(directory, 'dialogue.db')).mode & 0o777).toBe(0o600);
    }
    expect(store.ensureDefault()).toEqual(renamed);
  });

  // 【補足】createLibrary() が別々の安全な ID（validateLibraryId を通る）を生成すること、
  // 既存 ID を指定した作成は 'already exists' で拒否、存在しないライブラリの名前変更は MemoryLibraryNotFound になることを確認する。
  it('creates safe independent libraries and rejects duplicate identities', () => {
    const first = store.createLibrary('Work');
    const second = store.createLibrary('Life');
    expect(first.id).not.toBe(second.id);
    expect(validateLibraryId(first.id)).toBe(first.id);
    expect(
      store
        .listLibraries()
        .map((library) => library.id)
        .sort(),
    ).toEqual([first.id, second.id].sort());
    expect(() => store.createLibrary('Duplicate', first.id)).toThrow(
      /already exists/u,
    );
    expect(() => store.renameLibrary('missing', 'New')).toThrow(
      MemoryLibraryNotFound,
    );
  });

  // 【補足】ライブラリ一覧は meta.json だけから作り、各ライブラリの SQLite を開かない（database() を呼ばない）。
  // ライブラリが多くても UI 表示が速く、不要なファイルロックも発生しない。
  // そのため統計値（n_segments など DB を見ないと分からない値）は一覧に含まれない。
  it('reads metadata without opening all SQLite files', () => {
    store.ensureDefault();
    store.close();
    store = new MemoryStore({
      directory: join(temporary, 'memories'),
      defaultId: 'default',
    });
    const database = vi.spyOn(store, 'database');
    expect(store.listLibraries()).toEqual([
      expect.objectContaining({ id: 'default', name: 'Default Memory' }),
    ]);
    expect(database).not.toHaveBeenCalled();
    expect(store.listLibraries()[0]).not.toHaveProperty('n_segments');
  });

  // 【補足】スキーマ（schema.ts の SCHEMA_SQL）で、必要なテーブルがすべて作られ、バージョンが '1' であること、
  // stm_items と wm_snapshots の列構成が試作版 v1 と同じ順序であることを確認する
  // （既存の v1 ライブラリと互換性を保つため。列を変えると古いデータが読めなくなる）。
  it('creates every table and original column needed by prototype v1 libraries', () => {
    store.ensureDefault();
    const database = store.database('default');
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row['name']);
    expect(tables).toEqual(
      expect.arrayContaining([
        'library_sessions',
        'turns',
        'dialogue_segments',
        'dialogue_fts',
        'embeddings',
        'schema_meta',
        'wm_snapshots',
        'ltm_entries',
        'stm_items',
        'preload_log',
        'stm_env',
        'env_fts',
        'updater_log',
      ]),
    );
    expect(
      database.prepare("SELECT v FROM schema_meta WHERE k='version'").get()?.[
        'v'
      ],
    ).toBe('1');
    expect(
      database
        .prepare('PRAGMA table_info(stm_items)')
        .all()
        .map((row) => row['name']),
    ).toEqual([
      'id',
      'content',
      'status',
      'created_at',
      'created_ts',
      'event_date',
      'expires_at',
      'src_session',
      'active',
      'expired_at',
    ]);
    expect(
      database
        .prepare('PRAGMA table_info(wm_snapshots)')
        .all()
        .map((row) => row['name']),
    ).toEqual([
      'id',
      'session_id',
      'seq',
      'wm_json',
      'ops_json',
      'applied_json',
      'created_at',
    ]);
  });

  // 【補足】既存の v1 データを開き直しても、スキーマ作成をやり直してデータを壊したり、
  // 利用者が追加した独自テーブル（existing_extension）を消したりしないことを確認する。
  it('reopens v1 data without replaying the schema or changing stored values', () => {
    store.ensureDefault();
    store
      .database('default')
      .exec(
        "INSERT INTO ltm_entries(field,content,created_at,updated_at) VALUES('name','Ada','2026-01-01','2026-01-01'); CREATE TABLE existing_extension(value TEXT)",
      );
    store.close();
    store = new MemoryStore({
      directory: join(temporary, 'memories'),
      defaultId: 'default',
    });
    expect(
      store
        .database('default')
        .prepare('SELECT content FROM ltm_entries')
        .get()?.['content'],
    ).toBe('Ada');
    expect(
      store
        .database('default')
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='existing_extension'",
        )
        .get(),
    ).toBeDefined();
  });

  // 【補足】新しいバージョンのアプリで作られた DB（schema version 999）を古いアプリで開いたら、
  // 黙って書き込まずに 'schema version' エラーにする（互換性のないデータ破損を防ぐ）。
  it('refuses future schemas instead of silently writing incompatible data', () => {
    store.ensureDefault();
    store
      .database('default')
      .exec("UPDATE schema_meta SET v='999' WHERE k='version'");
    store.close();
    store = new MemoryStore({
      directory: join(temporary, 'memories'),
      defaultId: 'default',
    });
    expect(() => store.database('default')).toThrow(/schema version/u);
  });

  // 【補足】シンボリックリンク攻撃の防止を確認する（Windows ではシンボリックリンクの作成に権限が要るので省略）:
  // 1. ライブラリディレクトリがリンク（memories/alias → outside）なら、参照を拒否し一覧にも出さない
  // 2. dialogue.db がリンク（→ outside/data）なら、開くのを拒否し、リンク先のファイルも書き換えない
  // リンク経由で記憶ディレクトリ外のファイルを読み書きさせられるのを防ぐため。
  it('rejects symbolic-link library and database targets', () => {
    if (process.platform === 'win32') return;
    const outside = join(temporary, 'outside');
    mkdirSync(outside);
    mkdirSync(store.directory);
    symlinkSync(outside, join(store.directory, 'alias'));
    expect(() => store.getLibrary('alias')).toThrow(MemoryValidationError);
    expect(store.listLibraries()).toEqual([]);
    store.ensureDefault();
    store.close();
    const path = join(store.directory, 'default', 'dialogue.db');
    rmSync(path);
    writeFileSync(join(outside, 'data'), 'outside');
    symlinkSync(join(outside, 'data'), path);
    store = new MemoryStore({
      directory: join(temporary, 'memories'),
      defaultId: 'default',
    });
    expect(() => store.database('default')).toThrow(MemoryValidationError);
    expect(readFileSync(join(outside, 'data'), 'utf8')).toBe('outside');
  });

  // 【補足】指定ライブラリにセッションを登録し、会話セグメントとその全文検索インデックスを 1 件入れて、
  // セグメント ID を返すヘルパー。
  function seed(
    id: string,
    sessionId: string,
    text = '辣椒要保持三十厘米间距',
  ): number {
    store.ensureLibrary(id);
    const database = store.database(id);
    database
      .prepare(
        'INSERT INTO library_sessions(session_id,first_seen_at,last_seen_at) VALUES(?,?,?)',
      )
      .run(sessionId, '2026-09-05', '2026-09-05');
    const result = database
      .prepare(
        'INSERT INTO dialogue_segments(session_id,turn_from,turn_to,n_turns,start_ts,end_ts,start_epoch,end_epoch,body,cut_reason,n_chars) VALUES(?,0,0,1,?,?,1,2,?,?,?)',
      )
      .run(
        sessionId,
        '2026-09-05',
        '2026-09-05',
        text,
        'session_end',
        text.length,
      );
    const segmentId = Number(result.lastInsertRowid);
    database
      .prepare('INSERT INTO dialogue_fts(index_text,seg_id) VALUES(?,?)')
      .run(indexText(text), segmentId);
    return segmentId;
  }

  // 【補足】セッションの無効化（ユーザーが「この通話の記録を忘れて」と操作した場合など）の確認:
  // 1. deactivateSessionEverywhere() は、そのセッションを持つ全ライブラリ（default と work）で無効化し、ID 一覧を返す
  // 2. 会話本文（dialogue_segments）は削除せず残すが、全文検索インデックス（dialogue_fts）からは外す（2 件 → 1 件）
  // 3. 既に無効なら deactivateSession() は false
  // 4. reactivateSession() で再有効化すると、検索インデックスが作り直される（1 件 → 2 件）
  it('deactivates all selected libraries without deleting transcripts', () => {
    seed('default', 'session');
    seed('work', 'session');
    seed('default', 'another');
    expect(store.deactivateSessionEverywhere('session').sort()).toEqual([
      'default',
      'work',
    ]);
    expect(
      store
        .database('default')
        .prepare('SELECT COUNT(*) AS n FROM dialogue_segments')
        .get()?.['n'],
    ).toBe(2);
    expect(
      store
        .database('default')
        .prepare('SELECT COUNT(*) AS n FROM dialogue_fts')
        .get()?.['n'],
    ).toBe(1);
    expect(store.deactivateSession('default', 'session')).toBe(false);
    expect(store.reactivateSession('default', 'session')).toBe(true);
    expect(
      store
        .database('default')
        .prepare('SELECT COUNT(*) AS n FROM dialogue_fts')
        .get()?.['n'],
    ).toBe(2);
  });

  // 【補足】ベクトル（埋め込み）の保存の確認:
  // - ライブラリ・ソース（dialogue / env）・モデル名ごとに分離される（別モデルのベクトルは次元や意味が違うため混ぜない）
  // - 保存時に正規化される（[3, 4] → [0.6, 0.8]）。DB にはリトルエンディアンの float32 バイナリ（BLOB）で保存され、
  //   2 要素目はバイト位置 4 から読める
  // - missingVectorSegments() は指定モデルのベクトルがまだ無いセグメント（バックフィル対象）を返す
  // - 無効化されたセッションのセグメントにはベクトルを書かず、バックフィル対象からも外す
  it('keeps vectors isolated by library, source and model with little-endian float32 blobs', () => {
    const first = seed('default', 'first');
    const second = seed('work', 'second');
    expect(
      store.writeVector('default', 'dialogue', first, [3, 4], 'embedding-a'),
    ).toBe(true);
    expect(
      store.writeVector('work', 'dialogue', second, [0, 2], 'embedding-a'),
    ).toBe(true);
    expect(store.vectorRows('default', 'dialogue', 'embedding-b')).toEqual([]);
    expect(store.vectorRows('default', 'env', 'embedding-a')).toEqual([]);
    expect(
      store.vectorRows('default', 'dialogue', 'embedding-a')[0]?.vector[0],
    ).toBeCloseTo(0.6);
    expect(
      store.vectorRows('work', 'dialogue', 'embedding-a')[0]?.vector[0],
    ).toBe(0);
    const blob = store
      .database('default')
      .prepare('SELECT vec FROM embeddings')
      .get()?.['vec'];
    expect(Buffer.from(blob as Uint8Array).readFloatLE(4)).toBeCloseTo(0.8);
    expect(store.missingVectorSegments('default', 'embedding-a')).toEqual([]);
    expect(store.missingVectorSegments('default', 'embedding-b')).toEqual([
      { id: first, body: '辣椒要保持三十厘米间距' },
    ]);
    store.deactivateSession('default', 'first');
    expect(
      store.writeVector('default', 'dialogue', first, [1, 0], 'embedding-b'),
    ).toBe(false);
    expect(store.missingVectorSegments('default', 'embedding-b')).toEqual([]);
  });

  // 【補足】close() 後は DB 参照もライブラリ作成も 'closed' エラーで拒否し、勝手に開き直さない。二重 close は安全。
  it('does not reopen after shutdown', () => {
    store.ensureDefault();
    store.close();
    expect(() => store.database('default')).toThrow(/closed/u);
    expect(() => store.createLibrary('Later')).toThrow(/closed/u);
    store.close();
  });
});

// 【補足】ライブラリ ID と表示名の検証。ID はディレクトリ名になるので厳しく、表示名は UI 用なので緩く検証する。
describe('memory identity validation', () => {
  // 【補足】ID として拒否するもの: '..' やパス区切り（/ と \）を含むもの（パストラバーサル）、隠しファイル（.）、
  // 先頭ハイフン、空文字、ASCII 以外（'名字'）、65 文字以上。
  it.each([
    '..',
    '../outside',
    'a/b',
    'a\\b',
    '.hidden',
    '-dash',
    '',
    '名字',
    'a'.repeat(65),
  ])('rejects unsafe id %s', (id) => {
    expect(() => validateLibraryId(id)).toThrow(MemoryValidationError);
  });
  // 【補足】表示名は '/' や絵文字も使える（パスには使わないため）。前後の空白は除去する。
  // 長さは文字（コードポイント）単位で数えるので、絵文字 80 個（UTF-16 では 160 単位）は上限 80 文字以内として許可される。
  // 空・空白のみ・81 文字以上・制御文字（\u0000）・文字の向きを反転させる制御文字（\u202E。表示を偽装できる）は拒否する。
  it('counts Unicode characters and accepts names independent of path restrictions', () => {
    expect(normalizeLibraryName(' 😀 Work / Life ')).toBe('😀 Work / Life');
    expect(normalizeLibraryName('😀'.repeat(80))).toHaveLength(160);
    for (const name of [
      '',
      ' '.repeat(3),
      'x'.repeat(81),
      'a\u0000b',
      'a\u202Eb',
    ])
      expect(() => normalizeLibraryName(name)).toThrow(MemoryValidationError);
  });
});
