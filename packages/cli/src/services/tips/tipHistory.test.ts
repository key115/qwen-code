/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect } from 'vitest';
import { TipHistory } from './tipHistory.js';

// 【補足】このファイルの役割: tips/tipHistory.ts の TipHistory クラス（ヒント表示履歴の管理）の単体テスト。
// 検証対象は次の 4 つ:
//   1. isCooledDown  — 同じヒントを短い間隔で再表示しないためのクールダウン判定
//   2. getLastShown  — tipScheduler.ts の LRU ソートで使う「最近度スコア」
//   3. sessionCount  — 起動回数（初心者向けヒントの出し分けに使われる）の公開
//   4. btwUseCount   — /btw 使用回数のカウントとファイルへの永続化
// 実ファイル ~/.qwen/tip_history.json を汚さないよう、OS の一時ディレクトリに毎回ユニークな
// パスを作って TipHistory に渡している。

// 【補足】テスト中に作った一時ファイルのパスを貯めておき、afterEach でまとめて削除するための配列。
const tempPaths: string[] = [];

// 【補足】衝突しない一時ファイルパスを生成する（時刻 + 乱数）。ファイル自体はまだ作らない。
// TipHistory は recordShown/recordBtwUse の persist() で初めて書き込む。
function tmpPath(): string {
  const p = join(
    tmpdir(),
    `test-tip-history-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  tempPaths.push(p);
  return p;
}

afterEach(() => {
  for (const p of tempPaths) {
    rmSync(p, { force: true });
  }
  tempPaths.length = 0;
});

// 【補足】空の履歴（tips: {}）から TipHistory を作るヘルパー。sessionCount だけ変えられる。
// コンストラクタに直接データを渡せるので、ファイル読み込み（load 系）を経由せずに状態を用意できる。
function createHistory(sessionCount = 1): TipHistory {
  return new TipHistory({ sessionCount, tips: {} }, tmpPath());
}

describe('TipHistory', () => {
  // 【補足】isCooledDown(tipId, cooldownPrompts, currentPromptCount) の判定境界を検証する。
  // ルール: 未表示なら true、表示済みなら「現在のプロンプト回数 − 最終表示回数 >= cooldownPrompts」で true。
  // 境界（差がちょうど cooldown と等しい／cooldown=0）を押さえ、`>` と `>=` の取り違えを防ぐ。
  describe('isCooledDown', () => {
    it('returns true when tip was never shown', () => {
      const history = createHistory();
      expect(history.isCooledDown('any-tip', 5, 10)).toBe(true);
    });

    it('returns false when within cooldown period', () => {
      const history = createHistory();
      history.recordShown('tip-a', 3);
      // currentPrompt=5, lastShown=3, diff=2 < cooldown=5
      // 現在のプロンプト=5、最終表示=3、差=2 はクールダウン 5 未満 → まだ再表示できない
      expect(history.isCooledDown('tip-a', 5, 5)).toBe(false);
    });

    it('returns true when cooldown period has passed', () => {
      const history = createHistory();
      history.recordShown('tip-a', 3);
      // currentPrompt=8, lastShown=3, diff=5 >= cooldown=5
      // 現在のプロンプト=8、最終表示=3、差=5 はクールダウン 5 以上 → 再表示できる
      expect(history.isCooledDown('tip-a', 5, 8)).toBe(true);
    });

    it('returns true when cooldownPrompts is 0 even if just shown', () => {
      const history = createHistory();
      history.recordShown('tip-a', 5);
      // cooldown=0, currentPrompt=5, lastShown=5, diff=0 >= 0
      // クールダウン 0 なら、表示した直後（差=0）でも再表示可能と判定される
      expect(history.isCooledDown('tip-a', 0, 5)).toBe(true);
    });

    it('handles exact boundary (diff equals cooldown)', () => {
      const history = createHistory();
      history.recordShown('tip-a', 3);
      // diff = 6 - 3 = 3 >= cooldown 3
      // 差がクールダウンとちょうど等しい場合も「経過済み」（>= 判定）として扱う
      expect(history.isCooledDown('tip-a', 3, 6)).toBe(true);
    });
  });

  // 【補足】getLastShown() は tipScheduler.ts で「表示が古い順（LRU）」にヒントを並べるためのスコア。
  // - 一度も表示されていない → 0（最優先で選ばれる）
  // - 過去セッションでのみ表示 → 永続化された lastSessionTimestamp（エポックミリ秒）
  // - 今のセッションで表示済み → MAX_SAFE_INTEGER − 1,000,000 + プロンプト回数（必ず最大級）
  // この順序が崩れると、同じヒントばかり繰り返し表示されるなどローテーションが壊れる。
  describe('getLastShown', () => {
    it('returns 0 for never-shown tip', () => {
      const history = createHistory();
      expect(history.getLastShown('unknown')).toBe(0);
    });

    it('returns high score after recordShown (session-shown offset)', () => {
      const history = createHistory();
      history.recordShown('tip-a', 7);
      // Session-shown tips get Number.MAX_SAFE_INTEGER - 1_000_000 + promptCount
      // このセッションで表示したヒントのスコアは Number.MAX_SAFE_INTEGER - 1_000_000 + プロンプト回数 になる
      expect(history.getLastShown('tip-a')).toBe(
        Number.MAX_SAFE_INTEGER - 1_000_000 + 7,
      );
    });

    it('updates on subsequent recordShown calls', () => {
      const history = createHistory();
      history.recordShown('tip-a', 3);
      history.recordShown('tip-a', 10);
      expect(history.getLastShown('tip-a')).toBe(
        Number.MAX_SAFE_INTEGER - 1_000_000 + 10,
      );
    });

    it('falls back to lastSessionTimestamp from cross-session data when session has no record', () => {
      const history = new TipHistory(
        {
          sessionCount: 5,
          tips: { 'tip-x': { totalShown: 3, lastSessionTimestamp: 1000 } },
        },
        tmpPath(),
      );
      // No sessionShown record, so fallback to lastSessionTimestamp=1000
      // セッション内の表示記録がないので、永続データの lastSessionTimestamp=1000 にフォールバックする
      expect(history.getLastShown('tip-x')).toBe(1000);
    });

    it('session-shown tips always sort after cross-session-only tips', () => {
      const history = new TipHistory(
        {
          sessionCount: 5,
          tips: {
            'tip-old': { totalShown: 999, lastSessionTimestamp: Date.now() },
          },
        },
        tmpPath(),
      );
      history.recordShown('tip-new', 0);
      // tip-old: cross-session only → 999
      // tip-new: session-shown → 1_000_000
      //
      // 日本語
      // tip-old: 過去セッションでのみ表示 → スコアは小さい
      // tip-new: このセッションで表示 → スコアは大きい
      // 【注意: 実装との差異】上の英語コメントの数値は古い。実際の tip-old のスコアは
      // lastSessionTimestamp（= Date.now()、約 1.7e12）で、tip-new は
      // Number.MAX_SAFE_INTEGER - 1_000_000 + 0 になる。ここで重要なのは
      // 「現在時刻のタイムスタンプよりもセッション内表示のスコアの方が必ず大きい」という大小関係。
      expect(history.getLastShown('tip-old')).toBeLessThan(
        history.getLastShown('tip-new'),
      );
    });
  });

  // 【補足】コンストラクタに渡したデータの sessionCount がそのまま getter で読めることを確認する。
  describe('sessionCount', () => {
    it('exposes sessionCount from data', () => {
      const history = createHistory(42);
      expect(history.sessionCount).toBe(42);
    });
  });

  // 【補足】recordBtwUse() がメモリ上のカウンタを増やすだけでなく、即座に JSON ファイルへ
  // 書き出していること（次回起動時にも引き継がれること）を、実ファイルを読み直して検証する。
  describe('btwUseCount', () => {
    it('counts /btw uses and persists them', () => {
      const filePath = tmpPath();
      const history = new TipHistory({ sessionCount: 1, tips: {} }, filePath);
      expect(history.btwUseCount).toBe(0);

      history.recordBtwUse();

      expect(history.btwUseCount).toBe(1);
      expect(
        JSON.parse(readFileSync(filePath, 'utf-8')) as { btwUseCount: number },
      ).toMatchObject({ btwUseCount: 1 });
    });
  });
});
