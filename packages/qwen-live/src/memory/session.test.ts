/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEMORY_CONFIG } from './config.js';
import { ObserverClient, recordObservation } from './observer.js';
import {
  MemorySession,
  renderWmReceipt,
  type MemorySessionOptions,
} from './session.js';
import { MemoryStore } from './store.js';
import { applyPatch } from './updater.js';

// 【補足】このファイルの役割: MemorySession（memory/session.ts）のテスト。
// MemorySession は 1 回の通話（attach〜finish）中の記憶処理を担う。
// - 発話の記録（recordUser / recordAssistant → ターン・セグメントとして DB 保存、埋め込みキューへ登録）
// - ワーキングメモリ（WM）の更新（applyOmnibio。モデルの omnibio ツール呼び出しに対応）
// - 過去記憶の検索（retrieve。モデルの omniretrieve ツール呼び出しに対応）
// - システムプロンプトに入れる記憶ブロックの生成（promptBlocks）
// - 視覚観察（observer）の定期実行
// ここでは DB 書き込み失敗からの回復、プロンプト文字数予算の厳守、observer のライフサイクルを重点的に検証する。
// DB 書き込み失敗は `PRAGMA query_only=ON`（SQLite を読み取り専用にする設定）で再現している。

// 【補足】setup() は一時ディレクトリに記憶ストアを作り、MemorySession を作る create() を返す。
// create() の引数で設定やセッション ID を部分的に上書きできる（同じ ID で作れば「再接続」の再現になる）。
// afterEach でセッション → ストアの順に閉じ、ディレクトリを削除する。
const cleanups: Array<() => void> = [];
const sessions: MemorySession[] = [];
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'qwen-memory-session-'));
  const store = new MemoryStore({ directory, defaultId: 'default' });
  store.ensureDefault();
  cleanups.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const create = (extra: Partial<MemorySessionOptions> = {}) => {
    const session = new MemorySession({
      store,
      libraryId: 'default',
      sessionId: 's1',
      config: structuredClone(DEFAULT_MEMORY_CONFIG),
      connection: { baseUrl: '' },
      ...extra,
    });
    sessions.push(session);
    return session;
  };
  return { store, create, database: store.database('default') };
}
afterEach(() => {
  sessions.splice(0).forEach((session) => session.close());
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.useRealTimers();
});

describe('MemorySession', () => {
  // 【補足】通話終了時（close）に最後のセグメントの保存が失敗した場合:
  // 1. close() は例外を投げるが、セッションは closed になり以後の発話は受け付けない
  // 2. DB が復旧した後の close() で保存を再試行し、1 セグメント・1 ターンが正しく保存される（3 回目の close は何もしない）
  // 3. 別セッション（s2）から検索すると、保存された会話がヒットする（検索インデックスも作られている）
  it('retries a failed final segment without accepting more input or losing its index', async () => {
    const { create, database } = setup();
    const session = create();
    session.recordUser('orchid care');
    session.recordAssistant('Water sparingly.');
    database.exec('PRAGMA query_only=ON');
    try {
      expect(() => session.close()).toThrow();
      expect(session.closed).toBe(true);
      session.recordUser('must not be recorded');
      expect(
        database.prepare('SELECT COUNT(*) AS n FROM dialogue_segments').get()?.[
          'n'
        ],
      ).toBe(0);
    } finally {
      database.exec('PRAGMA query_only=OFF');
    }
    session.close();
    session.close();
    expect(
      database
        .prepare('SELECT COUNT(*) AS n FROM turns WHERE seg_id IS NOT NULL')
        .get()?.['n'],
    ).toBe(1);
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM dialogue_segments').get()?.[
        'n'
      ],
    ).toBe(1);
    expect(
      (
        await create({ sessionId: 's2' }).retrieve({
          query: 'orchid',
          source: 'dialogue',
        })
      ).count,
    ).toBe(1);
  });

  // 【補足】通話の途中（maxTurns=1 なので毎ターン区切られる）で DB 書き込みが失敗した場合、
  // 書けなかったターン・セグメントを順序どおり保持しておき、復旧後にまとめて保存することを確認する。
  // ターン番号 0, 1 とセグメント [0-0], [1-1] がそろい、埋め込みキューへの登録も 2 回行われる。
  it('preserves failed mid-call segment and turn writes in order until persistence recovers', () => {
    const { create, database } = setup();
    const enqueueEmbedding = vi.fn();
    const session = create({
      config: {
        ...structuredClone(DEFAULT_MEMORY_CONFIG),
        segment: { ...DEFAULT_MEMORY_CONFIG.segment, maxTurns: 1 },
      },
      enqueueEmbedding,
    });
    session.recordUser('orchid first');
    session.recordAssistant('answer first');
    database.exec('PRAGMA query_only=ON');
    try {
      session.recordUser('orchid second');
      session.recordAssistant('answer second');
      expect(() => session.close()).toThrow();
    } finally {
      database.exec('PRAGMA query_only=OFF');
    }
    session.close();
    expect(
      database
        .prepare(
          'SELECT turn_idx, user_text FROM turns WHERE seg_id IS NOT NULL ORDER BY turn_idx',
        )
        .all(),
    ).toEqual([
      { turn_idx: 0, user_text: 'orchid first' },
      { turn_idx: 1, user_text: 'orchid second' },
    ]);
    expect(
      database
        .prepare(
          'SELECT turn_from, turn_to FROM dialogue_segments ORDER BY turn_from',
        )
        .all(),
    ).toEqual([
      { turn_from: 0, turn_to: 0 },
      { turn_from: 1, turn_to: 1 },
    ]);
    expect(enqueueEmbedding).toHaveBeenCalledTimes(2);
  });

  // 【補足】同じセッション ID で再接続（resume）したときの挙動:
  // 1. 1 回目: 'background' 応答は無視され、本回答だけがターンに入る。WM 更新の応答文（receipt）は
  //    'Successfully updated memory.'（モデルに返すツール結果）。close は 2 回呼んでも安全
  // 2. 2 回目: WM が復元され、ターン番号は 1 から続き（0 を上書きしない）、WM スナップショットの版も 2 になる
  // 3. library_sessions の集計（ターン数 2・セグメント数 2）が正しく、未セグメント化のターンが残らない
  it('persists dialogue, a short last segment and WM, then resumes without overwriting', async () => {
    const { create, database } = setup();
    const first = create();
    first.recordUser('辣椒的间距留多少？');
    first.recordAssistant('先说一个后台通知', { source: 'background' });
    first.recordAssistant('三十到四十厘米。');
    expect(
      renderWmReceipt(first.applyOmnibio({ add: ['用户喜欢种辣椒。'] })),
    ).toBe('Successfully updated memory.');
    first.close();
    first.close();
    const second = create();
    expect(second.wmEntries).toEqual(['用户喜欢种辣椒。']);
    second.recordUser('我也种番茄');
    second.recordAssistant('番茄需要更大的间距。');
    second.applyOmnibio({ add: ['用户也种番茄。'] });
    second.close();
    expect(
      database
        .prepare('SELECT turn_idx, asst_text FROM turns ORDER BY turn_idx')
        .all(),
    ).toEqual([
      { turn_idx: 0, asst_text: '三十到四十厘米。' },
      { turn_idx: 1, asst_text: '番茄需要更大的间距。' },
    ]);
    expect(
      database
        .prepare('SELECT seq FROM wm_snapshots ORDER BY seq')
        .all()
        .map((row) => row['seq']),
    ).toEqual([1, 2]);
    expect(
      database
        .prepare('SELECT n_turns, n_segments FROM library_sessions')
        .get(),
    ).toMatchObject({ n_turns: 2, n_segments: 2 });
    expect(
      database
        .prepare('SELECT COUNT(*) AS n FROM turns WHERE seg_id IS NULL')
        .get()?.['n'],
    ).toBe(0);
  });

  // 【補足】preload（セッション開始時に読み込む長期記憶）は、通話中に DB が更新されても変わらない
  // （プロンプトが途中で変わると会話が不安定になるため）。次の attach（新しいセッション）では最新の値を読む。
  // applyPatch は updater.ts の「統合結果を DB に反映する」関数で、ここでは LTM の name を直接書き換えるのに使う。
  it('keeps preload frozen within an attachment and refreshes it in the next one', () => {
    const { create, database } = setup();
    applyPatch(database, { ltm_patch: { set: { name: '小王' } } }, 'past');
    const first = create();
    applyPatch(database, { ltm_patch: { set: { name: '小张' } } }, 'other');
    expect(first.promptBlocks()).toContain('小王');
    expect(first.promptBlocks()).not.toContain('小张');
    expect(create({ sessionId: 's2' }).promptBlocks()).toContain('小张');
  });

  // 【補足】検索（retrieve）の結果の扱い:
  // - まだ DB に保存していない直近ターンも検索でき、結果はプロンプトの <retrieved> セクションに入る
  // - モデルに返すツール結果（receipt）は件数だけで、記憶の本文（'厘米' など）を含めない
  //   （本文はシステムプロンプト側に一度だけ入れ、二重にトークンを消費しないため）【推測】
  // - ヒットなしや空クエリでも changed=true で、前回の検索結果を消して <retrieved> を空にする
  it('publishes searchable tail dialogue, clears an empty lookup, and keeps receipts free of excerpts', async () => {
    const { create } = setup();
    const session = create();
    session.recordUser('辣椒间距多少');
    session.recordAssistant('三十到四十厘米。');
    const result = await session.retrieve({
      query: '辣椒 间距',
      source: 'dialogue',
    });
    expect(result).toMatchObject({
      count: 1,
      changed: true,
      receipt: 'Successfully searched past conversations. 1 matched.',
    });
    expect(session.promptBlocks()).toContain('三十到四十厘米');
    expect(result.receipt).not.toContain('厘米');
    expect(
      await session.retrieve({ query: '量子纠缠', source: 'dialogue' }),
    ).toMatchObject({ count: 0, changed: true });
    expect(session.promptBlocks()).toContain('<retrieved>\n</retrieved>');
    await session.retrieve({ query: '', source: 'dialogue' });
    expect(session.promptBlocks()).toContain('<retrieved>\n</retrieved>');
  });

  // 【補足】視覚観察が無効（既定）でも、過去に記録された観察メモは source: 'env' で検索できる。
  // 結果には [visual] の印が付き、source: 'dialogue' の検索には観察メモが混ざらないことを確認する。
  it('keeps dialogue and historical visual recall separate even while observation is disabled', async () => {
    const { create, database } = setup();
    const session = create();
    recordObservation(database, '用户把黑框眼镜放在键盘右侧。', 's1');
    expect(
      await session.retrieve({ query: '眼镜 键盘', source: 'env' }),
    ).toMatchObject({
      count: 1,
      receipt: 'Successfully searched past visual observations. 1 matched.',
    });
    expect(session.promptBlocks()).toContain('[visual]');
    expect(
      await session.retrieve({ query: '眼镜 键盘', source: 'dialogue' }),
    ).toMatchObject({ count: 0 });
  });

  // 【補足】埋め込みキューへの登録が例外を投げても、記録処理は止まらず次のターンも保存される
  // （ベクトル化は付加機能なので、その失敗で会話の記録を失わないため）。
  it('contains embedding enqueue failures and still records the following turn', () => {
    const { create, database } = setup();
    const session = create({
      config: {
        ...structuredClone(DEFAULT_MEMORY_CONFIG),
        segment: { ...DEFAULT_MEMORY_CONFIG.segment, maxTurns: 1 },
      },
      enqueueEmbedding: () => {
        throw new Error('queue stopped');
      },
    });
    session.recordUser('first');
    session.recordAssistant('answer');
    session.recordUser('second');
    session.recordAssistant('answer');
    session.close();
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM turns').get()?.['n'],
    ).toBe(2);
  });

  // 【補足】wmEntries はコピーを返すので、戻り値に push しても内部状態は変わらない。
  // close 後の WM 更新は succeeded: false で拒否される。
  it('returns copies of WM and refuses changes after close', () => {
    const session = setup().create();
    session.applyOmnibio({ add: ['用户是牙医。'] });
    session.wmEntries.push('invisible mutation');
    expect(session.wmEntries).toEqual(['用户是牙医。']);
    session.close();
    expect(session.applyOmnibio({ add: ['late'] }).succeeded).toBe(false);
  });

  // 【補足】maxPromptChars（記憶ブロック全体の文字数予算）を超える WM 更新は、操作全体を拒否する。
  // 一部だけ適用することもしない（update も add も 0 件）。WM・プロンプト・DB スナップショットはすべて変わらない。
  // 記憶が膨らんでコンテキストウィンドウを圧迫するのを防ぐため。
  it('rejects an over-budget working-memory update before changing state or writing a snapshot', () => {
    const { create, database } = setup();
    const session = create({ maxPromptChars: 260 });
    expect(session.applyOmnibio({ add: ['Keep this memory'] }).succeeded).toBe(
      true,
    );
    const before = session.promptBlocks();
    const result = session.applyOmnibio({
      update: [{ index: 0, content: 'Changed memory' }],
      add: ['x'.repeat(200)],
    });
    expect(result).toMatchObject({
      added: 0,
      updated: 0,
      deleted: 0,
      changed: false,
      succeeded: false,
      nAfter: 1,
    });
    expect(session.wmEntries).toEqual(['Keep this memory']);
    expect(session.promptBlocks()).toBe(before);
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM wm_snapshots').get()?.['n'],
    ).toBe(1);
  });

  // 【補足】WM スナップショットの DB 保存が失敗したら、メモリ上の WM も変更しない（DB と食い違わないように）。
  // 結果はすべて skipped、receipt は 'Failed to update memory.'（モデルに失敗を正直に伝える）。
  // 復旧後の更新では版番号が 2（失敗した分で番号を進めない）になり、再接続でも正しい WM が復元される。
  it('keeps working memory unchanged when snapshot persistence fails and retries without advancing its version', () => {
    const { create, database } = setup();
    const session = create();
    session.applyOmnibio({
      add: ['Keep the first fact', 'Keep the second fact'],
    });
    const before = session.promptBlocks();
    database.exec('PRAGMA query_only=ON');
    try {
      const result = session.applyOmnibio({
        update: [{ index: 0, content: 'Rejected replacement' }],
        delete: [1],
        add: ['Rejected addition'],
      });
      expect(result).toMatchObject({
        added: 0,
        updated: 0,
        deleted: 0,
        skipped: 3,
        nAfter: 2,
        changed: false,
        succeeded: false,
      });
      expect(renderWmReceipt(result)).toBe('Failed to update memory.');
      expect(session.wmEntries).toEqual([
        'Keep the first fact',
        'Keep the second fact',
      ]);
      expect(session.promptBlocks()).toBe(before);
      expect(
        database.prepare('SELECT COUNT(*) AS n FROM wm_snapshots').get()?.['n'],
      ).toBe(1);
    } finally {
      database.exec('PRAGMA query_only=OFF');
    }
    expect(
      session.applyOmnibio({ add: ['Persisted after recovery'] }).succeeded,
    ).toBe(true);
    expect(
      database.prepare('SELECT seq FROM wm_snapshots ORDER BY seq').all(),
    ).toEqual([{ seq: 1 }, { seq: 2 }]);
    session.close();
    expect(create().wmEntries).toEqual([
      'Keep the first fact',
      'Keep the second fact',
      'Persisted after recovery',
    ]);
  });

  // 【補足】新しい検索結果を入れるとプロンプト予算（500 文字）を超える場合は、検索失敗として扱い
  // （receipt: 'Failed to search memory.'）、前回の <retrieved> の内容をそのまま残す。
  // flush() は直近ターンを強制的にセグメント化して DB に保存する。
  it('leaves the last retrieved section intact when a new result exceeds the total prompt budget', async () => {
    const { create } = setup();
    const session = create({ maxPromptChars: 500 });
    session.recordUser('orchid');
    session.recordAssistant('Keep the roots aerated.');
    session.flush();
    expect(
      (await session.retrieve({ query: 'orchid', source: 'dialogue' })).count,
    ).toBe(1);
    const before = session.promptBlocks();
    session.recordUser('monstera');
    session.recordAssistant('large '.repeat(150));
    session.flush();
    const result = await session.retrieve({
      query: 'monstera',
      source: 'dialogue',
    });
    expect(result).toEqual({ receipt: 'Failed to search memory.' });
    expect(session.promptBlocks()).toBe(before);
  });

  // 【補足】セッション作成時点で予算を超えている場合（復元した WM が大きすぎる、LTM が巨大）は、
  // コンストラクタで 'prompt budget' エラーにする。記憶が大きすぎるまま通話を始めるのを防ぐ。
  it('rejects oversized restored memory and preload at construction', () => {
    const { create, database } = setup();
    const first = create();
    first.applyOmnibio({ add: ['x'.repeat(200)] });
    first.close();
    expect(() => create({ maxPromptChars: 260 })).toThrow(/prompt budget/iu);
    database
      .prepare(
        'INSERT INTO ltm_entries(field,content,created_at,updated_at) VALUES(?,?,?,?)',
      )
      .run('name', 'x'.repeat(90_000), '2026-09-05', '2026-09-05');
    expect(() => create({ sessionId: 'new-session' })).toThrow(
      /prompt budget/iu,
    );
  });
});

// 【補足】視覚観察（observer）の開始・停止と、遅れて届いた観察結果の扱いに関するテスト群。
// ObserverClient の transport を差し替え、LLM を呼ばずに観察文を返す。フェイクタイマーで時間を進める。
describe('memory observer lifecycle', () => {
  // 【補足】既定では observer 無効なので、startObserver() しても画像を取得しない（プライバシー保護）。
  // UI で視覚記憶を有効にするとすぐに 1 回目の取得・観察・保存が行われ、その後も定期的に取得する。
  // 同じ観察文は新しい行を作らず既存行を更新するので、stm_env は 1 件のまま。
  it('does not acquire frames by default and starts when the UI enables visual memory', async () => {
    vi.useFakeTimers();
    const { create, database } = setup();
    const capture = vi.fn(async () => ({
      image: 'frame',
      source: 'camera' as const,
    }));
    const observer = new ObserverClient({
      config: DEFAULT_MEMORY_CONFIG.observer,
      connection: { baseUrl: '' },
      transport: async () => '用户在书桌旁阅读。',
    });
    const session = create({
      captureVision: capture,
      visualSource: 'camera',
      observer,
    });
    session.startObserver();
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).not.toHaveBeenCalled();
    session.setObserverEnabled(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM stm_env').get()?.['n'],
    ).toBe(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM stm_env').get()?.['n'],
    ).toBe(1);
  });

  // 【補足】観察の LLM 応答を待っている間に、セッション終了・観察の無効化・映像ソース変更（camera → screen）
  // のいずれかが起きたら、遅れて届いた観察結果は保存しない（古い状況や無効化後のデータを残さない）。
  // finish に後から resolve 関数を受け取り、任意のタイミングで応答を返せるようにしている。
  it.each(['close', 'disable', 'source'] as const)(
    'rejects a late observation after %s',
    async (change) => {
      vi.useFakeTimers();
      const { create, database } = setup();
      let finish!: (value: string) => void;
      const observer = new ObserverClient({
        config: DEFAULT_MEMORY_CONFIG.observer,
        connection: { baseUrl: '' },
        transport: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      });
      const session = create({
        config: {
          ...structuredClone(DEFAULT_MEMORY_CONFIG),
          observer: { ...DEFAULT_MEMORY_CONFIG.observer, enabled: true },
        },
        visualSource: 'camera',
        observer,
        captureVision: async () => ({ image: 'frame', source: 'camera' }),
      });
      session.startObserver();
      await vi.advanceTimersByTimeAsync(0);
      expect(finish).toBeTypeOf('function');
      if (change === 'close') session.close();
      else if (change === 'disable') session.setObserverEnabled(false);
      else session.setVisualSource('screen');
      finish('用户在厨房做饭。');
      await vi.advanceTimersByTimeAsync(0);
      expect(
        database.prepare('SELECT COUNT(*) AS n FROM stm_env').get()?.['n'],
      ).toBe(0);
    },
  );

  // 【補足】captureVision を使わず、ライブ映像として feedImage() で渡された最新フレームを観察に使う。
  // 60 秒後の次の観察時に新しいフレームが届いていなければ、古い（stale）フレームでは観察しない
  // （同じ画像を何度も LLM に送らないため）。
  it('uses a fresh live frame independently of proactive tasks and skips stale frames', async () => {
    vi.useFakeTimers();
    const { create, database } = setup();
    const observed = vi.fn(async () => '用户在书桌旁阅读。');
    const observer = new ObserverClient({
      config: DEFAULT_MEMORY_CONFIG.observer,
      connection: { baseUrl: '' },
      transport: observed,
    });
    const session = create({
      config: {
        ...structuredClone(DEFAULT_MEMORY_CONFIG),
        observer: { ...DEFAULT_MEMORY_CONFIG.observer, enabled: true },
      },
      visualSource: 'camera',
      observer,
    });
    session.startObserver();
    session.feedImage('frame', 'camera');
    await vi.advanceTimersByTimeAsync(0);
    expect(observed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(observed).toHaveBeenCalledTimes(1);
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM stm_env').get()?.['n'],
    ).toBe(1);
  });
});
