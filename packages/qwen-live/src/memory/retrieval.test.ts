/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MEMORY_CONFIG } from './config.js';
import { searchDialogue, searchEnv, resolveTimeRange } from './retrieval.js';
import { MemoryStore } from './store.js';
import { indexText, queryTerms, stripNoise } from './tokenize.js';
import { renderSegmentBody, type RenderTurn } from './render.js';

// 【補足】このファイルの役割: 過去記憶の検索エンジン（memory/retrieval.ts）のテスト。
// モデルが omniretrieve ツールを呼ぶと、MemorySession.performRetrieve() から次の関数が使われる:
// - searchDialogue(): 過去の会話セグメントと、まだセグメント化されていない直近ターンを検索
// - searchEnv(): 視覚観察メモ（stm_env）を検索
// 検索は「全文検索（SQLite FTS5、キーワード一致）」と「ベクトル検索（意味の近さ）」の 2 系統を融合する
// ハイブリッド検索。ここでは中国語の分かち書き、FTS 構文のエスケープ、埋め込み失敗時のフォールバック、
// 無効化されたセッションの除外、件数・文字数上限、時間範囲のブースト、視覚メモの重複除去を検証する。

describe('memory retrieval', () => {
  // 【補足】各テストで一時ディレクトリに記憶ストアを作り、検索対象の会話・観察が属するセッション 'session' を
  // library_sessions に登録しておく（セッションが active でないと検索結果から除外されるため）。
  let temporary: string;
  let store: MemoryStore;
  const now = new Date('2026-09-05T12:00:00Z');
  const stamp = Math.floor(now.getTime() / 1000);
  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), 'qwen-live-memory-retrieval-'));
    store = new MemoryStore({ directory: temporary, defaultId: 'default' });
    store.ensureDefault();
    store
      .database('default')
      .exec(
        "INSERT INTO library_sessions(session_id,first_seen_at,last_seen_at) VALUES('session','2026-09-05','2026-09-05')",
      );
  });
  afterEach(() => {
    store.close();
    rmSync(temporary, { recursive: true, force: true });
  });

  // 【補足】会話セグメントを 1 件、dialogue_segments（本文）と dialogue_fts（全文検索インデックス）の
  // 両方に直接 INSERT するヘルパー。indexText() は分かち書きした検索用テキストを作る。
  function addDialogue(
    text: string,
    epoch = stamp,
    session = 'session',
  ): number {
    const database = store.database('default');
    const result = database
      .prepare(
        'INSERT INTO dialogue_segments(session_id,turn_from,turn_to,n_turns,start_ts,end_ts,start_epoch,end_epoch,body,cut_reason,n_chars) VALUES(?,(SELECT COUNT(*) FROM dialogue_segments),0,1,?,?,?, ?,?,?,?)',
      )
      .run(
        session,
        '2026-09-05 12:00:00',
        '2026-09-05 12:00:01',
        epoch,
        epoch + 1,
        `   [2026-09-05 12:00:00] User: ${text}`,
        'session_end',
        text.length,
      );
    const id = Number(result.lastInsertRowid);
    database
      .prepare('INSERT INTO dialogue_fts(index_text,seg_id) VALUES(?,?)')
      .run(indexText(text), id);
    return id;
  }

  // 【補足】視覚観察メモを 1 件、stm_env と env_fts に直接 INSERT するヘルパー。
  function addEnv(text: string, epoch = stamp, session = 'session'): number {
    const database = store.database('default');
    const result = database
      .prepare(
        'INSERT INTO stm_env(content,created_at,created_ts,src_session) VALUES(?,?,?,?)',
      )
      .run(text, '2026-09-05', epoch, session);
    const id = Number(result.lastInsertRowid);
    database
      .prepare('INSERT INTO env_fts(index_text,env_id) VALUES(?,?)')
      .run(indexText(text), id);
    return id;
  }

  // 【補足】既定の検索設定のディープコピーを返す（structuredClone は入れ子のオブジェクトまで複製する標準関数）。
  // テストごとに一部の値だけ変えても、共有の既定値を汚さないため。
  const config = () => structuredClone(DEFAULT_MEMORY_CONFIG.retrieve);

  // 【補足】中国語は単語の間に空白が無いので、分かち書き（segmentation）してから検索する必要がある。
  // - '面粉'（小麦粉）で検索すると、それを含む馒头（蒸しパン）の会話だけがヒットする
  // - 埋め込み器（embedder）を渡していないので usedVector は false（全文検索のみ）
  // - queryTerms() は複合語 '研究生命起源' から '生命' のような部分語も検索語として取り出す
  // - stripNoise() はツール呼び出し/応答タグ、Base64 画像、URL など機械的な出力を除去する（検索ノイズ対策）
  // - どこにも無い語では結果は空
  it('uses Chinese search segmentation for compound terms and strips machine output', async () => {
    addDialogue('制作馒头需要准备面粉和酵母');
    addDialogue('给辣椒浇水，间距留三十厘米');
    const result = await searchDialogue({
      database: store.database('default'),
      query: '面粉',
    });
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]?.body).toContain('馒头');
    expect(result.usedVector).toBe(false);
    expect(queryTerms('研究生命起源')).toContain('生命');
    expect(
      stripNoise(
        '正文 <tool_response>秘密回执</tool_response> <tool_call>工具名</tool_call> data:image/png;base64,AAAA https://example.com',
      ),
    ).toBe('正文');
    expect(
      await searchDialogue({
        database: store.database('default'),
        query: '量子纠缠实验',
      }),
    ).toMatchObject({ segments: [] });
  });

  // 【補足】ユーザーの質問に含まれる '"'、OR、括弧、'-'、'*'、':' は FTS5 では演算子になる。
  // それらを構文として解釈させず普通の文字として扱う（エスケープする）ことを確認する。
  // 解釈されると SQL エラーや意図しない検索になる（クエリインジェクション的な問題）。記号だけなら結果は空。
  it('treats punctuation and FTS syntax as text rather than executable query syntax', async () => {
    addDialogue('SQLite memory "OR" syntax');
    const result = await searchDialogue({
      database: store.database('default'),
      query: '" OR (memory) - * : ',
    });
    expect(result.segments).toHaveLength(1);
    expect(
      (
        await searchDialogue({
          database: store.database('default'),
          query: '" * - : ()',
        })
      ).segments,
    ).toEqual([]);
  });

  // 【補足】ハイブリッド検索の融合とフォールバックの確認:
  // - 中国語のキーワードで一致する lexical と、英語だがベクトルが一致する semantic の両方が結果に入る
  //   （embedder はモックで、常に [1, 0] を返すので semantic のベクトルと類似度 1）
  // - embedQuery が失敗（mockRejectedValueOnce で 1 回だけ例外）しても検索全体は失敗せず、
  //   キーワード検索の結果（lexical のみ）で続行する
  it('fuses both channels and falls back to keywords on embedding failure', async () => {
    const lexical = addDialogue('辣椒种植间距三十厘米');
    const semantic = addDialogue('Capsicum plants need enough spacing');
    store.writeVector('default', 'dialogue', semantic, [1, 0], 'model');
    const embedder = {
      available: true,
      minSim: 0.4,
      vecLimit: 50,
      embedQuery: vi.fn(async () => new Float32Array([1, 0])),
    };
    const options = {
      database: store.database('default'),
      query: '辣椒 间距',
      embedder,
      vectors: store.vectorRows('default', 'dialogue', 'model'),
    };
    const result = await searchDialogue(options);
    expect(result.usedVector).toBe(true);
    expect(result.vectorHits).toBe(1);
    expect(result.segments.map((row) => row.id)).toEqual(
      expect.arrayContaining([lexical, semantic]),
    );
    embedder.embedQuery.mockRejectedValueOnce(new Error('unavailable'));
    const fallback = await searchDialogue(options);
    expect(fallback.usedVector).toBe(false);
    expect(fallback.segments.map((row) => row.id)).toEqual([lexical]);
  });

  // 【補足】セッションを無効化（library_sessions.active=0、例: ユーザーがその記録を削除した）すると、
  // 全文検索インデックスやベクトルに古いデータが残っていても検索結果に出さないことを確認する。
  // 削除したはずの記憶が会話に出てくるのはプライバシー上の問題になるため。
  it('filters deactivated records even if stale FTS and vectors remain', async () => {
    const id = addDialogue('辣椒旧记录');
    store.writeVector('default', 'dialogue', id, [1, 0], 'model');
    store
      .database('default')
      .exec("UPDATE library_sessions SET active=0 WHERE session_id='session'");
    const result = await searchDialogue({
      database: store.database('default'),
      query: '辣椒',
      embedder: {
        available: true,
        minSim: 0.4,
        vecLimit: 50,
        embedQuery: async () => new Float32Array([1, 0]),
      },
      vectors: store.vectorRows('default', 'dialogue', 'model'),
    });
    expect(result.segments).toEqual([]);
  });

  // 【補足】まだ DB のセグメントになっていない直近のターン（tailTurns）も即座に検索対象になることを確認する。
  // 会話の直後に「さっき何て言った？」と聞かれても答えられるようにするため。
  // 結果は from_tail: true で、本文は通常のセグメントと同じ形式（renderSegmentBody）。
  // 割り込まれた応答には「（被用户打断）」（ユーザーに遮られた）という印が付く。
  it('searches completed unsegmented turns immediately with the original display shape', async () => {
    const turn: RenderTurn = {
      turnIdx: 0,
      userText: '马鞭草怎么修剪',
      userTs: '2026-09-05 12:00:00',
      userEpoch: stamp,
      asstText: '剪掉顶端两节',
      asstTs: '2026-09-05 12:00:01',
      asstEpoch: stamp + 1,
      interrupted: true,
    };
    const result = await searchDialogue({
      database: store.database('default'),
      query: '马鞭草',
      tailTurns: [turn],
    });
    expect(result.tailHits).toBe(1);
    expect(result.segments[0]).toMatchObject({
      from_tail: true,
      body: renderSegmentBody([turn]),
    });
    expect(result.segments[0]?.body).toContain(
      '   [2026-09-05 12:00:01] Assistant: 剪掉顶端两节（被用户打断）',
    );
  });

  // 【補足】件数上限 topK と文字数上限 maxChars を守ることを確認する。
  // 文字数上限が極端に小さくても（1 文字）最上位の 1 件は丸ごと残し、truncated=true で削ったことを示す
  // （何も返さないより、最も関連の高い記憶を返す方が有用なため）。
  it('honors top K and whole-body budgets while retaining the best oversized entry', async () => {
    addDialogue('garden basil green');
    addDialogue('garden mint green');
    addDialogue('garden thyme green');
    expect(
      (
        await searchDialogue({
          database: store.database('default'),
          query: 'garden',
          config: { ...config(), topK: 1 },
        })
      ).segments,
    ).toHaveLength(1);
    const result = await searchDialogue({
      database: store.database('default'),
      query: 'garden',
      config: { ...config(), maxChars: 1 },
    });
    expect(result.segments).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  // 【補足】timeRange は [何日前から, 何日前まで] の指定（モデルが「先月の話」等を検索するときに使う）。
  // - 範囲内（20 日前）の記憶はスコアがブーストされ、新しい記憶より上位になる
  // - 範囲外の記憶も除外はしない（範囲 [1000, 900] でも 2 件とも返る）。モデルの日付指定が不正確でも取りこぼさないため
  // - resolveTimeRange は順序が逆（[1, 7]）なら入れ替えて swapped=true、NaN を含むなら範囲指定なしとして扱う
  it('time range boosts matches without filtering outside the requested window', async () => {
    const old = addDialogue('garden memory', stamp - 20 * 86400);
    addDialogue('garden memory', stamp);
    const result = await searchDialogue({
      database: store.database('default'),
      query: 'garden',
      timeRange: [21, 19],
      now,
    });
    expect(result.segments[0]?.id).toBe(old);
    const outside = await searchDialogue({
      database: store.database('default'),
      query: 'garden',
      timeRange: [1000, 900],
      now,
    });
    expect(outside.segments).toHaveLength(2);
    expect(resolveTimeRange([1, 7], now).swapped).toBe(true);
    expect(resolveTimeRange([Number.NaN, 1], now)).toEqual({ swapped: false });
  });

  // 【補足】視覚観察と会話は別々に検索されることを確認する:
  // - searchEnv は観察メモだけを返し、同点なら最も新しい目撃（newest）を先頭にする（「眼鏡はどこ？」には最新の場所が重要）
  // - searchDialogue で '餐桌' を検索しても観察メモ側のデータはヒットしない
  it('keeps visual and dialogue sources separate and selects the newest tied sighting', async () => {
    addDialogue('黑色眼镜放在书桌上');
    addEnv('黑色眼镜放在餐桌上', stamp - 3600);
    const newest = addEnv('黑色眼镜放在书桌上', stamp);
    const result = await searchEnv({
      database: store.database('default'),
      query: '眼镜',
    });
    expect(result.segments[0]?.id).toBe(newest);
    expect(result.segments).toHaveLength(2);
    expect(
      (
        await searchDialogue({
          database: store.database('default'),
          query: '餐桌',
        })
      ).segments,
    ).toEqual([]);
  });

  // 【補足】observer は定期的に観察するので、同じ場面のほぼ同じ記述が短時間に何件も記録される。
  // envMinGapSec（既定 600 秒）以内の近接した観察は同じ場面の重複とみなして 1 件にまとめ、
  // 結果枠が同じ情報で埋まらないようにする。envMinGapSec: 0 ならまとめずに 3 件とも返す。
  it('does not fill visual slots with nearby copies of the same moment', async () => {
    addEnv('眼镜放在桌上', stamp - 10);
    addEnv('眼镜放在桌面', stamp - 20);
    addEnv('眼镜放在桌角', stamp - 30);
    const result = await searchEnv({
      database: store.database('default'),
      query: '眼镜',
    });
    expect(result.segments).toHaveLength(1);
    const noClustering = await searchEnv({
      database: store.database('default'),
      query: '眼镜',
      config: { ...config(), envMinGapSec: 0 },
    });
    expect(noClustering.segments).toHaveLength(3);
  });

  // 【補足】視覚観察の並び順: キーワード一致（'帽子'）を最優先、次にベクトル一致のみのものを並べ、
  // その中では timeRange（19〜21 日前）に入る earlier が範囲外の later より上になる。
  // 最後に、セッションを無効化すると観察メモも検索結果から消えることを確認する。
  it('ranks lexical visual hits first, then semantic matches with positive time boosts', async () => {
    const lexical = addEnv('帽子在桌上', stamp);
    const earlier = addEnv('黑色棒球头饰', stamp - 20 * 86400);
    const later = addEnv('白色遮阳物品', stamp - 40 * 86400);
    store.writeVector('default', 'env', earlier, [1, 0], 'model');
    store.writeVector('default', 'env', later, [1, 0], 'model');
    const options = {
      database: store.database('default'),
      query: '帽子',
      now,
      timeRange: [21, 19],
      embedder: {
        available: true,
        minSim: 0.4,
        vecLimit: 50,
        embedQuery: async () => new Float32Array([1, 0]),
      },
      vectors: store.vectorRows('default', 'env', 'model'),
    };
    const result = await searchEnv(options);
    expect(result.segments.map((row) => row.id)).toEqual([
      lexical,
      earlier,
      later,
    ]);
    store
      .database('default')
      .exec("UPDATE library_sessions SET active=0 WHERE session_id='session'");
    expect((await searchEnv(options)).segments).toEqual([]);
  });
});
