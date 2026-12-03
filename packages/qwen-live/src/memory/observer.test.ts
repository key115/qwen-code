/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEMORY_CONFIG } from './config.js';
import {
  cleanObservation,
  OBSERVER_PROMPT,
  ObserverClient,
  recordObservation,
} from './observer.js';
import { SCHEMA_SQL } from './schema.js';

// 【補足】このファイルの役割: 視覚観察（observer）機能（memory/observer.ts）のテスト。
// observer は会話中に画面やカメラの画像を視覚対応 LLM に送り、「いま見えているもの」を中国語 1 文で記述させ、
// stm_env テーブルに環境メモとして保存する（後で「さっき机に何があった？」等の質問に答える材料）。
// ここではプロンプトの固定、返答の整形（cleanObservation）、LLM リクエストの形、エラー時の挙動、
// DB への保存（recordObservation）を検証する。DB は node:sqlite のインメモリ DB（':memory:'）を使う。

describe('visual memory', () => {
  // 【補足】observer 用プロンプト（OBSERVER_PROMPT）の SHA-256 ハッシュを固定値と比較する。
  // このプロンプトは効果を計測（measured）して調整済みのものなので、意図せず 1 文字でも変わったら検出したい。
  // 変更する場合はハッシュ値も意識的に更新する必要がある（いわゆるゴールデンテスト）。
  it('preserves the complete measured observer prompt', () => {
    expect(createHash('sha256').update(OBSERVER_PROMPT).digest('hex')).toBe(
      '030aaeff424b86cb1eecaccc8fec60b2cc17c47d2fe31f51a54223640df67626',
    );
  });

  // 【補足】cleanObservation() の整形規則を入力例と期待値の組で確認する:
  // - そのままの 1 文はそのまま
  // - コードフェンス（```）、Markdown 強調（**）、「好的，」のような前置き、2 文目以降を取り除く
  // - 複数の文があれば最初の 1 文だけ残す
  // - 句点が無ければ「。」を補う
  // - 句点だけ、「无法识别。」（識別できない）、空文字は ''（保存しない）
  it.each([
    ['用户把黑框眼镜放在键盘右侧。', '用户把黑框眼镜放在键盘右侧。'],
    [
      '```text\n好的，**用户把黑框眼镜放在键盘右侧**。\n更准确的描述：另一个说法。\n```',
      '用户把黑框眼镜放在键盘右侧。',
    ],
    ['用户坐在书桌旁。用户戴着耳机。', '用户坐在书桌旁。'],
    ['用户在厨房做饭', '用户在厨房做饭。'],
    ['。', ''],
    ['无法识别。', ''],
    ['', ''],
  ])('cleans one observable statement from %s', (input, expected) => {
    expect(cleanObservation(input)).toBe(expected);
  });

  // 【補足】長すぎる観察文を上限文字数（ここでは 20）に切り詰めても、絵文字のようなサロゲートペア
  // （JavaScript の文字列では 2 つの UTF-16 単位で 1 文字）を途中で割らないことを確認する。
  // [...result] はコードポイント単位で分割するので、見た目の文字数を数えられる。末尾は「。」で終わる。
  it('bounds long observations without splitting Unicode characters', () => {
    const result = cleanObservation(`用户${'🌻'.repeat(100)}。`, 20);
    expect([...result]).toHaveLength(20);
    expect(result.endsWith('。')).toBe(true);
  });

  // 【補足】LLM へのリクエスト本文を確認する:
  // - enable_thinking: false（思考モードを無効にして応答を速く・安くする）
  // - system メッセージに OBSERVER_PROMPT と、入力が「屏幕截图（スクリーンショット）」である旨を含める
  //   （カメラ映像と画面では記述の仕方が違うため、出どころを伝える）
  // - user メッセージに画像を JPEG の data URL として入れる
  // - 音声出力用の voice パラメーターは付けない（テキストだけ欲しいため）
  it('uses a vision completion without thinking and labels screen input separately', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '屏幕显示一个文档编辑器。' } }],
        }),
      ),
    );
    const client = new ObserverClient({
      config: DEFAULT_MEMORY_CONFIG.observer,
      connection: { baseUrl: 'https://example.test/v1', apiKey: 'test' },
      fetch: fetcher,
    });
    expect(await client.observe({ image: 'image', source: 'screen' })).toBe(
      '屏幕显示一个文档编辑器。',
    );
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.enable_thinking).toBe(false);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain(OBSERVER_PROMPT);
    expect(body.messages[0].content).toContain('屏幕截图');
    expect(body.messages[1].role).toBe('user');
    expect(body.messages[1].content[0].image_url.url).toBe(
      'data:image/jpeg;base64,image',
    );
    expect(body).not.toHaveProperty('voice');
  });

  // 【補足】transport（通信処理）を差し替えて、2 つの失敗ケースを確認する:
  // 1. 通信が例外を投げても observe() は例外を外に漏らさず undefined を返す（観察は付加機能なので会話を止めない）
  // 2. 結果が返る前に AbortSignal（中断シグナル）が発火していたら、結果を捨てて undefined を返す
  //    （セッション終了後などに古い観察が保存されるのを防ぐ）
  it('contains network errors and rejects results after an abort', async () => {
    const failed = new ObserverClient({
      config: DEFAULT_MEMORY_CONFIG.observer,
      connection: { baseUrl: '' },
      transport: async () => {
        throw new Error('failed');
      },
    });
    expect(
      await failed.observe({ image: 'image', source: 'camera' }),
    ).toBeUndefined();
    const controller = new AbortController();
    const delayed = new ObserverClient({
      config: DEFAULT_MEMORY_CONFIG.observer,
      connection: { baseUrl: '' },
      transport: async () => {
        controller.abort();
        return '用户在厨房做饭。';
      },
    });
    expect(
      await delayed.observe(
        { image: 'image', source: 'camera' },
        controller.signal,
      ),
    ).toBeUndefined();
  });

  // 【補足】同じ内容の観察を再度記録したときの挙動:
  // 1. 1 回目を保存し、その行を手動で失効（active=0、expired_at 設定）させる
  // 2. 前後に空白を付けた同じ文を別の日・別セッションで記録すると、新しい行を作らず同じ id の行を
  //    復活（active=1、expired_at=null）させ、日付とセッションを更新する
  // 3. 全文検索インデックス env_fts も 1 件のまま（重複しない）
  // 4. 他の記憶テーブル（短期記憶・長期記憶・ワーキングメモリ・会話検索）には一切書かない
  // new Date(2026, 8, 5, 12) の月は 0 始まりなので 9 月 5 日（Java の旧 Date と同じ）。
  it('refreshes and revives identical observations in only the environment tables', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(SCHEMA_SQL);
      const id = recordObservation(
        db,
        '用户把黑框眼镜放在键盘右侧。',
        's1',
        new Date(2026, 8, 5, 12),
      );
      db.prepare(
        'UPDATE stm_env SET active = 0, expired_at = ? WHERE id = ?',
      ).run('2026-09-05', id!);
      const refreshed = recordObservation(
        db,
        ' 用户把黑框眼镜放在键盘右侧。 ',
        's2',
        new Date(2026, 8, 6, 12),
      );
      expect(refreshed).toBe(id);
      expect(db.prepare('SELECT * FROM stm_env').get()).toMatchObject({
        active: 1,
        expired_at: null,
        created_at: '2026-09-06',
        src_session: 's2',
      });
      expect(db.prepare('SELECT COUNT(*) AS n FROM env_fts').get()?.['n']).toBe(
        1,
      );
      for (const table of [
        'stm_items',
        'ltm_entries',
        'wm_snapshots',
        'dialogue_fts',
      ]) {
        expect(
          db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.['n'],
        ).toBe(0);
      }
    } finally {
      db.close();
    }
  });
});
