/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_MEMORY_CONFIG } from './config.js';
import { readContents } from './contents.js';
import {
  loadLtm,
  loadPreload,
  refreshStmActive,
  selectStm,
} from './preload.js';
import {
  renderMemoryBlock,
  renderRecent,
  renderRetrievedBlock,
  renderUserProfile,
  type DialogueSegmentRow,
} from './render.js';
import { MemoryStore } from './store.js';

// 【補足】このファイルの役割: 記憶の「事前読み込み（preload）」と「プロンプト用描画（render）」のテスト。
// - preload.ts: セッション開始時に、長期記憶 LTM（名前・職業などのユーザープロフィール）と
//   短期記憶 STM（進行中の事柄・今後の予定）を DB から選び、プロンプトに差し込む文字列を作る
// - contents.ts の readContents(): UI 表示用に記憶の中身を読み出す（DB は変更しない）
// - render.ts: 記憶を <user_profile> 等のタグ付きブロックに整形し、文字数上限に合わせて削る
// 記憶はシステムプロンプトに入るため、トークン（コンテキストウィンドウ）を圧迫しないよう上限管理が重要。
// 実ディスクの一時ディレクトリに MemoryStore（SQLite）を作って検証する。

describe('memory preload and reading', () => {
  // 【補足】各テストで新しい一時ディレクトリと記憶ストアを用意し、既定ライブラリ（'default'）を作成する。
  // now は 2026-09-05 12:00 に固定（月は 0 始まりなので 8 = 9 月）し、日付判定の結果を安定させる。
  let temporary: string;
  let store: MemoryStore;
  const now = new Date(2026, 8, 5, 12);
  const config = DEFAULT_MEMORY_CONFIG.preload;
  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), 'qwen-live-memory-preload-'));
    store = new MemoryStore({ directory: temporary, defaultId: 'default' });
    store.ensureDefault();
  });
  afterEach(() => {
    store.close();
    rmSync(temporary, { recursive: true, force: true });
  });

  // 【補足】ltm_entries に長期記憶を 1 件直接 INSERT するヘルパー（field はプロフィール項目名）。
  function ltm(field: string, content: string, timestamp = '2026-09-01'): void {
    store
      .database('default')
      .prepare(
        'INSERT INTO ltm_entries(field,content,created_at,updated_at) VALUES(?,?,?,?)',
      )
      .run(field, content, timestamp, timestamp);
  }

  // 【補足】stm_items に短期記憶を 1 件直接 INSERT し、その ID を返すヘルパー。
  // status は 'ongoing'（進行中）か 'upcoming'（予定）、event は予定日、expiry は「忘れてよい日」、
  // active=1 は有効（期限切れでない）。created_ts は day の正午の Unix 秒。
  function stm(
    content: string,
    options: {
      day?: string;
      status?: string;
      event?: string;
      expiry?: string;
      active?: number;
    } = {},
  ): number {
    const day = options.day ?? '2026-09-01';
    return Number(
      store
        .database('default')
        .prepare(
          'INSERT INTO stm_items(content,status,created_at,created_ts,event_date,expires_at,active) VALUES(?,?,?,?,?,?,?)',
        )
        .run(
          content,
          options.status ?? 'ongoing',
          day,
          new Date(`${day}T12:00:00`).getTime() / 1000,
          options.event ?? null,
          options.expiry ?? null,
          options.active ?? 1,
        ).lastInsertRowid,
    );
  }

  // 【補足】LTM のプロフィール項目は決まった 8 項目で、表示順も固定であることを確認する。
  // name だけは単一値（最新の 'Ada' のみ。古い 'Old' は無視）で、他の項目は複数値を持てる。
  // 未知の項目（'unexpected'）は表示しない。値の無い項目も空配列として一覧に含まれる。
  it('uses eight ordered profile fields and only name is single-valued', () => {
    ltm('name', 'Old', '2026-08-01');
    ltm('name', 'Ada');
    ltm('occupation_or_role', 'engineer');
    ltm('occupation_or_role', 'teacher');
    ltm('appearance', 'wears glasses');
    ltm('appearance', 'short hair');
    ltm('unexpected', 'must not render');
    const result = loadLtm(store.database('default'));
    expect(result.values.name).toEqual(['Ada']);
    expect(result.values.occupation_or_role).toHaveLength(2);
    expect(result.values.appearance).toHaveLength(2);
    const contents = readContents(store, 'default', { now });
    expect(contents.ltm.fields.map((field) => field.key)).toEqual([
      'name',
      'occupation_or_role',
      'long_term_goals',
      'routines',
      'appearance',
      'preferences',
      'interests',
      'relationships',
    ]);
    expect(
      contents.ltm.fields.find((field) => field.key === 'interests')?.values,
    ).toEqual([]);
  });

  // 【補足】文字数上限（ここでは 10 文字）を超えるとき、値を途中で切るのではなく、
  // 本人を特定する手がかりとして重要度の低い項目から丸ごと落とす（relationships → interests の順）。
  // 名前と職業/役割は上限を超えても必ず残す。trimmed には落とした項目名が入る。
  it('drops whole least-identifying fields while always retaining name and role', () => {
    const result = renderUserProfile(
      {
        name: ['Ada'],
        occupation_or_role: ['engineer'],
        interests: ['a'.repeat(100)],
        relationships: ['b'.repeat(100)],
      },
      10,
    );
    expect(result.trimmed).toEqual(['relationships', 'interests']);
    expect(result.text).toBe('- Name: Ada\n- Occupation/Role: engineer');
  });

  // 【補足】refreshStmActive()（期限切れ STM を active=0 にする）の判定を確認する（今日 = 9/5、猶予 2 日）:
  // - Conference trip: 予定日 9/1 は過ぎたが、明示的な期限 9/7 があるので有効のまま（複数日の予定）
  // - Past interview: 期限なしの予定で、予定日 9/1 が「今日 − 猶予」より前 → 失効
  // - Very old: 期限 2099 年でも、作成から最大保持日数（90 日）を超えている → 失効
  // - Ongoing work: 進行中（ongoing）は予定日で失効しない → 有効
  // 失効は 2 件。2 回目の呼び出しは 0 件（冪等）、行は削除されず 4 件残る（履歴として保持）。
  it('lets explicit multi-day expiry override an earlier event date', () => {
    const trip = stm('Conference trip', {
      status: 'upcoming',
      event: '2026-09-01',
      expiry: '2026-09-07',
    });
    stm('Past interview', { status: 'upcoming', event: '2026-09-01' });
    stm('Very old', { day: '2020-01-01', expiry: '2099-01-01' });
    stm('Ongoing work', { event: '2020-01-01' });
    const count = refreshStmActive(store.database('default'), config, now);
    expect(count).toBe(2);
    expect(
      store
        .database('default')
        .prepare('SELECT active FROM stm_items WHERE id=?')
        .get(trip)?.['active'],
    ).toBe(1);
    expect(refreshStmActive(store.database('default'), config, now)).toBe(0);
    expect(
      store
        .database('default')
        .prepare('SELECT COUNT(*) AS n FROM stm_items')
        .get()?.['n'],
    ).toBe(4);
  });

  // 【補足】selectStm() の「選ぶ基準」と「並べる順」が別であることを確認する。
  // - 選ぶ基準: スコア（新しさ × 種別の重み、間近の予定には緊急度ボーナス）。
  //   上限 1 件にすると、翌日の予定 'Upcoming urgent' が最もスコアが高く選ばれ、残り 2 件は over_max_items で落ちる。
  // - 並べる順: 進行中（ongoing）を先、予定（upcoming）を後、それぞれ古い順（LLM が時系列で読みやすいように）。
  it('scores recency and urgency but displays status groups chronologically', () => {
    stm('Upcoming urgent', {
      day: '2026-09-04',
      status: 'upcoming',
      event: '2026-09-06',
    });
    stm('Older ongoing', { day: '2026-09-02' });
    stm('New ongoing', { day: '2026-09-04' });
    const selected = selectStm(store.database('default'), config, now).selected;
    expect(selected.map((item) => item.content)).toEqual([
      'Older ongoing',
      'New ongoing',
      'Upcoming urgent',
    ]);
    const tight = selectStm(
      store.database('default'),
      { ...config, stmMaxItems: 1 },
      now,
    );
    expect(tight.selected[0]?.content).toBe('Upcoming urgent');
    expect(tight.dropped).toHaveLength(2);
    expect(
      tight.dropped.every((item) => item.reason === 'over_max_items'),
    ).toBe(true);
  });

  // 【補足】文字数上限が極端に小さくても（1 文字）、最初の 1 件だけは必ず採用する。
  // 2 件目は over_max_chars の理由で落とされる。
  it('retains at least one STM item under a tight character budget', () => {
    stm('A very long first item');
    stm('second');
    const result = selectStm(
      store.database('default'),
      { ...config, stmMaxChars: 1 },
      now,
    );
    expect(result.selected).toHaveLength(1);
    expect(result.dropped[0]?.reason).toBe('over_max_chars');
  });

  // 【補足】readContents()（UI で記憶の中身を見る機能）は読み取り専用であることを確認する。
  // 1. 実行前後で stm_items の内容が完全に同じ（期限切れ処理で active を書き換えない）
  // 2. 'Old but not swept yet' は本来なら期限切れだが、読み取りでは失効処理をしないので active=1 のまま
  //    数えられる（n_active = 3）
  // 3. 採用 1 件・上限で押し出された 2 件（内容付き）・期限切れ 1 件（active=0 の 'Already retired'）に分類して返す
  // 4. 統合（consolidation）未実施なら last_consolidation は null、存在しないライブラリ ID は例外
  it('reading shows selected, squeezed out and expired items without aging anything', () => {
    stm('Old but not swept yet', { day: '2019-01-01' });
    stm('Recent');
    stm('Also recent');
    stm('Already retired', { active: 0 });
    const database = store.database('default');
    const before = database.prepare('SELECT * FROM stm_items').all();
    const result = readContents(store, 'default', {
      config: { ...config, stmMaxItems: 1 },
      now,
    });
    expect(database.prepare('SELECT * FROM stm_items').all()).toEqual(before);
    expect(result.stm.n_active).toBe(3);
    expect(result.stm.selected).toHaveLength(1);
    expect(result.stm.dropped).toHaveLength(2);
    expect(result.stm.dropped.every((item) => item.content.length > 0)).toBe(
      true,
    );
    expect(result.stm.expired).toHaveLength(1);
    expect(result.last_consolidation).toBe(null);
    expect(() => readContents(store, 'missing')).toThrow(/does not exist/u);
  });

  // 【補足】loadPreload() はセッション開始時に一度だけ記憶を読み、文字列として確定させる。
  // その後に DB の name を 'Bea' に変えても、結果の userProfile は 'Ada' のまま（セッション途中で
  // システムプロンプトが変わらないようにするため）。さらに、何を採用し何を落としたかを
  // preload_log テーブルに JSON で監査記録（audit）として残すことを確認する（後で原因調査できるように）。
  it('preloads once into immutable strings and stores both selection and omission audit', () => {
    ltm('name', 'Ada');
    stm('First');
    stm('Second');
    const database = store.database('default');
    const result = loadPreload(
      database,
      'session',
      { ...config, stmMaxItems: 1 },
      now,
    );
    ltm('name', 'Bea', '2026-10-01');
    expect(result.userProfile).toBe('- Name: Ada');
    const log = JSON.parse(
      String(
        database.prepare('SELECT payload_json FROM preload_log').get()?.[
          'payload_json'
        ],
      ),
    );
    expect(log.stm.n_selected).toBe(1);
    expect(log.stm.dropped).toHaveLength(1);
    expect(log.ltm.fields).toEqual(['name']);
  });
});

// 【補足】render.ts が作るプロンプト断片の形式（契約 / contract）を固定するテスト。
// LLM 向けプロンプトの形式が変わると応答品質に影響するため、意図しない変更を検出する。
describe('memory render contracts', () => {
  // 【補足】記憶ブロックは中身が空でも 4 つのセクション（プロフィール・最近の事柄・検索結果・個人記憶）を
  // 固定順で必ず出力する。STM 1 件は「- [状態][recorded at 日付] 内容」の 1 行にし、改行は空白に置き換える。
  it('keeps every prompt section including empty ones in a fixed order', () => {
    expect(renderMemoryBlock()).toBe(
      '<user_profile>\n</user_profile>\n\n<recent>\n</recent>\n\n<retrieved>\n</retrieved>\n\n<personalized_user_memories>\n</personalized_user_memories>',
    );
    expect(
      renderRecent([
        {
          status: 'upcoming',
          created_at: '2026-09-05',
          content: 'Job\ninterview',
        },
      ]),
    ).toBe('- [upcoming][recorded at 2026-09-05] Job interview');
  });

  // 【補足】検索で見つかった過去会話（retrieved）の文字数制限の挙動:
  // 1. 上限が 1 件分しかなければ、2 件目は丸ごと落とす（中途半端に入れない）
  // 2. 1 件でも収まらない場合は、会話の行の境界でだけ切る（行の途中で切れた文を出さない）
  //    → 出力の各行は元の完全な出力の行のどれかと一致し、'Assistant: h' のような切れ端は含まれない
  it('drops whole retrieval entries before trimming only at transcript line boundaries', () => {
    const row: DialogueSegmentRow = {
      id: 1,
      session_id: 'session',
      turn_from: 0,
      turn_to: 0,
      n_turns: 1,
      start_ts: '2026-09-05 12:00:00',
      end_ts: '2026-09-05 12:00:01',
      start_epoch: 1,
      end_epoch: 2,
      body: '   [2026-09-05 12:00:00] User: hello\n   [2026-09-05 12:00:01] Assistant: hi',
      cut_reason: 'session_end',
    };
    const single = renderRetrievedBlock([row]);
    expect(renderRetrievedBlock([row, { ...row, id: 2 }], single.length)).toBe(
      single,
    );
    const tight = renderRetrievedBlock([row], 102);
    expect(tight).toContain('[dialogue] 1. [');
    expect(
      tight.split('\n').every((line) => single.split('\n').includes(line)),
    ).toBe(true);
    expect(tight).not.toContain('Assistant: h');
  });
});
