/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEMORY_CONFIG } from './config.js';
import { SCHEMA_SQL } from './schema.js';
import {
  applyPatch,
  consolidateSnapshot,
  formatUpdaterInput,
  isEmptyPatch,
  MemoryConsolidationQueue,
  normalizeDate,
  parsePatch,
  UPDATER_PROMPT,
  UpdaterClient,
  type ConsolidationSnapshot,
} from './updater.js';

// 【補足】このファイルの役割: 記憶の統合処理 updater（memory/updater.ts）のテスト。
// 通話が終わると、ワーキングメモリ（WM: 通話中にモデルが書いたユーザーについてのメモ）と既存の記憶を
// LLM に渡し、長期記憶 LTM（プロフィール）と短期記憶 STM（進行中の事柄・予定）への差分（patch: JSON）を返させる。
// - parsePatch() / isEmptyPatch(): LLM の返答から patch を取り出す・空かどうかを判定する
// - formatUpdaterInput(): LLM に渡す入力文を作る
// - applyPatch(): patch を DB に反映する
// - consolidateSnapshot(): 1 回分の統合（LLM 呼び出し → 反映 → updater_log に記録）
// - MemoryConsolidationQueue: 統合をライブラリごとに直列実行するキュー
// LLM の返答は形式が崩れたり想定外の値を含んだりするので、寛容に解析しつつ不正な部分だけを拒否する設計を検証する。

// 【補足】スキーマ適用済みのインメモリ SQLite を作るヘルパー（afterEach で閉じる）。
const databases: DatabaseSync[] = [];
function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  databases.push(db);
  return db;
}
const now = new Date(2026, 8, 5, 12);
const connection = {
  baseUrl: 'https://memory.example/compatible-mode/v1',
  apiKey: 'test-key',
};
// 【補足】統合 1 回分の入力（ConsolidationSnapshot）を作るヘルパー。
// reply は LLM の代わりに返答文字列を返す関数（transport の差し替え）で、ネットワーク通信なしに
// 任意の返答・失敗・遅延を再現できる。wmSeq は WM の版番号（同じ版を二重に統合しないための識別子）。
function snapshot(
  db: DatabaseSync,
  reply: (prompt: string, input: string) => Promise<string>,
  sessionId = 's1',
  wmSeq = 1,
): ConsolidationSnapshot {
  return {
    libraryId: 'default',
    sessionId,
    wmSeq,
    wmEntries: ['用户叫小王，是牙医。'],
    database: db,
    config: DEFAULT_MEMORY_CONFIG,
    client: new UpdaterClient({
      config: DEFAULT_MEMORY_CONFIG.updater,
      connection,
      transport: reply,
    }),
  };
}
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
  vi.unstubAllEnvs();
});

describe('memory updater', () => {
  // 【補足】統合用プロンプト（UPDATER_PROMPT）の SHA-256 を固定値と比較し、意図しない変更を検出する。
  // 試作版で効果を計測（measured）して調整したプロンプトなので、1 文字の変更でも気付けるようにしている。
  it('preserves the complete measured prototype prompt', () => {
    expect(createHash('sha256').update(UPDATER_PROMPT).digest('hex')).toBe(
      '2e2d37e496c017061e4c7e6465d35c991b43820d0d66ed0eb89b7e4ed3fb7fba',
    );
  });

  // 【補足】LLM の返答は、素の JSON、```json コードフェンス付き、前後に説明文付き、のいずれでも
  // patch を取り出せることを確認する（実際に観測された返答の形式）。
  it.each([
    '{"ltm_patch":{}}',
    '```json\n{"ltm_patch":{}}\n```',
    'Here is the patch: {"ltm_patch":{}} done.',
  ])('accepts measured JSON wrapper format: %s', (text) => {
    expect(parsePatch(text)).toEqual({ ltm_patch: {} });
  });
  // 【補足】オブジェクトでない JSON（配列）や JSON を含まない返答は undefined（解析失敗）。
  // isEmptyPatch() は入れ子の中身がすべて空の「骨組みだけ」の patch を空と判定する（無駄な DB 更新を避ける）。
  // env_add に値がある patch は空ではない（ただし env 系は後で無視される。下のテスト参照）。
  it('rejects malformed replies and recognizes a deep empty skeleton', () => {
    expect(parsePatch('[]')).toBeUndefined();
    expect(parsePatch('I cannot help')).toBeUndefined();
    expect(
      isEmptyPatch({
        ltm_patch: { add: { routines: [] } },
        stm_patch: { add: [] },
      }),
    ).toBe(true);
    expect(isEmptyPatch({ stm_patch: { env_add: ['厨房'] } })).toBe(false);
  });

  // 【補足】LLM への入力文の形式を確認する:
  // - LTM は固定の項目すべてを出し（空の項目は []）、name のような単一値は文字列で表す
  // - STM は "stm_<id>" という ID 付きで出す（LLM が update/remove で項目を指定できるように）
  // - 予定日（event_date）と期限（expires）を区別して出し、今日の日付も含める
  // - 記憶が何も無い場合は「（空，用户是全新用户）」（空。まったく新しいユーザー）と明示する
  it('renders fixed LTM fields, addressable STM and two distinct dates', () => {
    const input = formatUpdaterInput({
      ltmValues: { name: ['小王'], preferences: ['咖啡'] },
      stmRows: [
        {
          id: 4,
          content: '出差',
          status: 'upcoming',
          event_date: '2026-09-07',
          expires_at: '2026-09-10',
        },
      ],
      wmEntries: ['用户是牙医'],
      now,
    });
    expect(input).toContain('"name": "小王"');
    expect(input).toContain('"occupation_or_role": []');
    expect(input).toContain('"id": "stm_4"');
    expect(input).toContain('"event_date": "2026-09-07"');
    expect(input).toContain('"expires": "2026-09-10"');
    expect(input).toContain('2026-09-05');
    expect(
      formatUpdaterInput({ ltmValues: {}, stmRows: [], wmEntries: [], now }),
    ).toContain('（空，用户是全新用户）');
  });

  // 【補足】applyPatch() の LTM 部分を確認する:
  // - remove は完全一致した値だけを削除する（'跑步' は消えるが '跑步和游泳' は残る。'游泳' は該当なしで removeMissed）
  // - set は単一値の項目（name）の置き換え。複数値の項目（routines）への set は拒否して rejected に記録
  // - 未知の項目（alien_field）は無視して unknownFields に記録
  // 不正な部分があっても、同じ patch 内の正しい操作（add 陶艺、set name）は適用する。
  it('applies exact profile replacements and rejects unsupported fields without dropping valid siblings', () => {
    const db = database();
    applyPatch(
      db,
      {
        ltm_patch: {
          add: { interests: ['跑步', '跑步和游泳'] },
          set: { name: '小张' },
        },
      },
      'old',
      now,
    );
    const report = applyPatch(
      db,
      {
        ltm_patch: {
          remove: { interests: ['跑步', '游泳'] },
          add: { interests: ['陶艺'], alien_field: ['noise'] },
          set: { name: '小王', routines: ['wrong'] },
        },
      },
      'new',
      now,
    );
    expect(
      db
        .prepare('SELECT content FROM ltm_entries WHERE field = ? ORDER BY id')
        .all('interests')
        .map((row) => row['content']),
    ).toEqual(['跑步和游泳', '陶艺']);
    expect(
      db
        .prepare('SELECT content FROM ltm_entries WHERE field = ?')
        .get('name')?.['content'],
    ).toBe('小王');
    expect(report).toMatchObject({
      ltm: { set: 1, added: 1, removed: 1, removeMissed: 1 },
      unknownFields: ['alien_field'],
    });
    expect(report.rejected).toEqual(['set on multi-valued field routines']);
  });

  // 【補足】applyPatch() の STM 部分を確認する:
  // 1. 予定日（event_date）と期限（expires → expires_at 列）を別々に保存・更新する
  // 2. update で created_at（作成日）のような変更不可の項目を書き換えようとしても無視する
  // 3. env_add / env_remove（視覚観察メモ）は updater からは書き込まない（観察メモは observer だけが書く）
  // 4. remove は行を削除せず active=0 + expired_at を付ける「論理削除」。
  //    存在しない ID（stm_999）や不正な形式（数値 1）は unknownIds として数える
  it('keeps STM event/expiry dates separate, makes removals soft, and ignores updater env writes', () => {
    const db = database();
    applyPatch(
      db,
      {
        stm_patch: {
          add: [
            {
              content: '上海出差（9月7日至10日）',
              status: 'upcoming',
              event_date: '2026-09-07',
              expires: '2026-09-10',
            },
          ],
        },
      },
      's',
      now,
    );
    const before = db.prepare('SELECT * FROM stm_items').get()!;
    applyPatch(
      db,
      {
        stm_patch: {
          update: [
            {
              id: `stm_${before['id']}`,
              fields: {
                content: '上海出差（9月8日至11日）',
                event_date: '2026-09-08',
                expires: '2026-09-11',
                created_at: '1999-01-01',
              },
            },
          ],
          env_add: ['厨房'],
          env_remove: ['卧室'],
        },
      },
      's',
      now,
    );
    expect(db.prepare('SELECT * FROM stm_items').get()).toMatchObject({
      created_at: '2026-09-05',
      event_date: '2026-09-08',
      expires_at: '2026-09-11',
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM stm_env').get()?.['n']).toBe(
      0,
    );
    const report = applyPatch(
      db,
      { stm_patch: { remove: [`stm_${before['id']}`, 'stm_999', 1] } },
      's',
      now,
    );
    expect(report.stm).toMatchObject({ removed: 1, unknownIds: 2 });
    expect(
      db.prepare('SELECT active, expired_at FROM stm_items').get(),
    ).toMatchObject({ active: 0, expired_at: '2026-09-05' });
  });

  // 【補足】LLM が個人情報を誤って項目名にしてしまう場合がある。そうした未知の項目名は、
  // 実行時ログには件数だけを出し（項目名そのものは出さない）、DB の監査記録（updater_log）にだけ残す。
  // 実行時ログが外部に共有されても個人情報が漏れないようにするため。
  it('keeps unknown model field names in local audit without writing them to runtime logs', async () => {
    const db = database();
    const privateField = '用户的私人事实被模型误写成字段名';
    const log = vi.fn();
    const state = {
      ...snapshot(db, async () =>
        JSON.stringify({
          ltm_patch: { add: { [privateField]: ['private value'] } },
        }),
      ),
      log,
    };
    expect(await consolidateSnapshot(state)).toBe('applied');
    expect(log).toHaveBeenCalledWith('memory.updater.unknown_field', {
      count: 1,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(privateField);
    const audit = JSON.parse(
      String(
        db.prepare('SELECT report_json FROM updater_log').get()?.[
          'report_json'
        ],
      ),
    );
    expect(audit.unknownFields).toEqual([privateField]);
  });

  // 【補足】normalizeDate() は日付を 'YYYY-MM-DD' に正規化する。
  // 'YYYY-MM' のように日が無い場合は月末日にする（閏年の 2024 年 2 月は 29 日）。
  // 存在しない月・日（13 月、平年の 2/29）や 'tomorrow' のような文字は null（日付なし）にする。
  it.each([
    ['2024-02', '2024-02-29'],
    ['2026-02', '2026-02-28'],
    ['2026-12-31', '2026-12-31'],
    ['2026-13', null],
    ['2026-02-29', null],
    ['tomorrow', null],
  ])('normalizes calendar date %s', (value, expected) => {
    expect(normalizeDate(value)).toBe(expected);
  });

  // 【補足】同じ WM 版（wmSeq=1）の統合を 2 回呼んでも、LLM 呼び出しは 1 回だけ（2 回目は記録済みとして applied を返す）。
  // 再接続で WM が増えた新しい版（wmSeq=2）は改めて統合する。
  // updater_log の session_id は 'セッション ID#wm_版' の形、LTM の src_session は元のセッション ID になる。
  it('records successful consolidation once per WM version and processes a later reconnect version', async () => {
    const db = database();
    const reply = vi.fn(async () =>
      JSON.stringify({ ltm_patch: { set: { name: '小王' } } }),
    );
    const first = snapshot(db, reply);
    expect(await consolidateSnapshot(first)).toBe('applied');
    expect(await consolidateSnapshot(first)).toBe('applied');
    expect(reply).toHaveBeenCalledTimes(1);
    expect(
      await consolidateSnapshot({
        ...first,
        wmSeq: 2,
        wmEntries: [...first.wmEntries, '用户喜欢陶艺。'],
      }),
    ).toBe('applied');
    expect(reply).toHaveBeenCalledTimes(2);
    expect(
      db
        .prepare('SELECT session_id FROM updater_log ORDER BY session_id')
        .all()
        .map((row) => row['session_id']),
    ).toEqual(['s1#wm_1', 's1#wm_2']);
    expect(
      db.prepare('SELECT src_session FROM ltm_entries').get()?.['src_session'],
    ).toBe('s1');
  });

  // 【補足】統合の結果ステータスの確認:
  // - LLM の返答が JSON でなければ 'failed'。失敗は記録済み扱いにしないので、再実行（リトライ）できる
  // - 再実行で空の patch が返れば 'empty'。試行回数（attempts）は 2
  // - WM が空なら LLM を呼ばずに 'skipped'（無駄な API 呼び出しを避ける。呼び出しは合計 2 回のまま）
  it('keeps failures retryable and avoids calling the model with empty WM', async () => {
    const db = database();
    const reply = vi
      .fn()
      .mockResolvedValueOnce('not JSON')
      .mockResolvedValueOnce('{"ltm_patch":{}}');
    const state = snapshot(db, reply);
    expect(await consolidateSnapshot(state)).toBe('failed');
    expect(await consolidateSnapshot(state)).toBe('empty');
    expect(
      db.prepare('SELECT attempts FROM updater_log').get()?.['attempts'],
    ).toBe(2);
    expect(
      await consolidateSnapshot({
        ...state,
        sessionId: 'empty',
        wmEntries: [],
      }),
    ).toBe('skipped');
    expect(reply).toHaveBeenCalledTimes(2);
  });

  // 【補足】記憶の更新と updater_log（この版を統合済みという記録）は 1 つのトランザクションで行う。
  // SQLite のトリガーで stm_items への INSERT をわざと失敗させると、LTM の変更も updater_log もロールバックされ、
  // どちらも 0 件になることを確認する（「記憶は更新されたが記録が無い」で二重適用される、またはその逆を防ぐ）。
  it('commits the profile and version audit together or rolls both back', async () => {
    const db = database();
    db.exec(
      "CREATE TRIGGER reject_stm BEFORE INSERT ON stm_items BEGIN SELECT RAISE(ABORT, 'test failure'); END",
    );
    const state = snapshot(db, async () =>
      JSON.stringify({
        ltm_patch: { set: { name: 'must roll back' } },
        stm_patch: { add: [{ content: 'new event', status: 'upcoming' }] },
      }),
    );
    await expect(consolidateSnapshot(state)).rejects.toThrow();
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM ltm_entries').get()?.['n'],
    ).toBe(0);
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM updater_log').get()?.['n'],
    ).toBe(0);
  });

  // 【補足】UpdaterClient の HTTP リクエストを確認する:
  // - 設定の baseUrl に '/chat/completions' を付けた URL に送る（OpenAI 互換 API）
  // - apiKeyEnv で指定した環境変数の値を Bearer トークンとして使う（vi.stubEnv で一時的に設定）
  // - モデルは既定の 'qwen3.7-plus' で、音声出力用の voice / modalities は付けない（テキストだけ欲しいため）
  it('uses the configured public text completion model and named endpoint credential', async () => {
    vi.stubEnv('MEMORY_TEST_API_KEY', 'override-key');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ltm_patch":{}}' } }],
        }),
      ),
    );
    const client = new UpdaterClient({
      config: {
        ...DEFAULT_MEMORY_CONFIG.updater,
        baseUrl: 'https://other.example/v1',
        apiKeyEnv: 'MEMORY_TEST_API_KEY',
      },
      connection,
      fetch: fetcher,
    });
    await client.consolidate({
      ltmValues: {},
      stmRows: [],
      wmEntries: ['用户是牙医'],
      now,
    });
    const [url, request] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://other.example/v1/chat/completions');
    expect(request?.headers).toMatchObject({
      Authorization: 'Bearer override-key',
    });
    const body = JSON.parse(String(request?.body));
    expect(body.model).toBe('qwen3.7-plus');
    expect(body).not.toHaveProperty('voice');
    expect(body).not.toHaveProperty('modalities');
  });

  // 【補足】apiKeyEnv で指定した環境変数が未設定なら、共有の API キー（connection.apiKey）で代用せず利用不可にする。
  // 別のエンドポイント（other.example）に本来のキーを送ってしまう資格情報の漏えいを防ぐため。
  it('does not fall back to a shared credential when an override variable is absent', () => {
    vi.stubEnv('MISSING_MEMORY_API_KEY', undefined);
    const client = new UpdaterClient({
      config: {
        ...DEFAULT_MEMORY_CONFIG.updater,
        baseUrl: 'https://other.example/v1',
        apiKeyEnv: 'MISSING_MEMORY_API_KEY',
      },
      connection,
    });
    expect(client.available).toBe(false);
    expect(client.unavailableReason).toBe(
      'no API key for the updater endpoint',
    );
  });
});

// 【補足】統合キュー MemoryConsolidationQueue のテスト。MemoryService が通話終了ごとに submit() する。
describe('MemoryConsolidationQueue', () => {
  // 【補足】同じライブラリの統合は直列に実行されることを確認する:
  // 1. 1 件目（first）の LLM 応答を保留している間、2 件目（second）の LLM は呼ばれない（seen が空）
  // 2. 同じ版の再投入は同じ Promise を返す（重複排除）
  // 3. drain(1) は 1ms 以内に終わらなければ false（まだ処理中）
  // 4. 1 件目が完了すると 2 件目が実行され、その入力には 1 件目で設定した name（'小王'）が含まれる
  //    （前の統合結果を読んでから次を統合するので、更新が失われない）
  it('serializes a library so later updates read earlier commits while deduplicating a version', async () => {
    const db = database();
    let finish!: (value: string) => void;
    const first = snapshot(
      db,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const seen: string[] = [];
    const second = snapshot(
      db,
      async (_prompt, input) => {
        seen.push(input);
        return '{"ltm_patch":{}}';
      },
      's2',
    );
    const queue = new MemoryConsolidationQueue();
    const a = queue.submit({ consolidationSnapshot: () => first });
    expect(queue.submit({ consolidationSnapshot: () => first })).toBe(a);
    const b = queue.submit({ consolidationSnapshot: () => second });
    await Promise.resolve();
    expect(seen).toEqual([]);
    expect(await queue.drain(1)).toBe(false);
    finish('{"ltm_patch":{"set":{"name":"小王"}}}');
    expect(await a).toBe('applied');
    expect(await b).toBe('empty');
    expect(seen[0]).toContain('小王');
    expect(await queue.drain(10)).toBe(true);
    queue.close();
  });

  // 【補足】ライブラリが違えば、同じセッション ID でも別の統合として扱い並行して進む（b は a を待たずに完了）。
  // また、キューを close() した後に遅れて届いた LLM 応答は反映せず 'failed' とし、DB には書かない
  // （終了処理中のデータベースに書き込まないため）。
  it('allows the same session id in two libraries and discards a late shutdown result', async () => {
    const db1 = database();
    const db2 = database();
    let finish!: (value: string) => void;
    const queue = new MemoryConsolidationQueue();
    const a = queue.submit({
      consolidationSnapshot: () =>
        snapshot(
          db1,
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        ),
    });
    const b = queue.submit({
      consolidationSnapshot: () => ({
        ...snapshot(db2, async () => '{"ltm_patch":{}}'),
        libraryId: 'second',
      }),
    });
    expect(await b).toBe('empty');
    queue.close();
    finish('{"ltm_patch":{"set":{"name":"late"}}}');
    expect(await a).toBe('failed');
    expect(
      db1.prepare('SELECT COUNT(*) AS n FROM ltm_entries').get()?.['n'],
    ).toBe(0);
  });
});
