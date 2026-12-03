/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GoalStorage } from './GoalStorage.js';
import { type Goal, GoalStatus } from './types.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// 【補足】このファイルの役割:
// - GoalStorage.ts（/goal コマンドで設定した「ゴール（Goal）」をセッションごとに
//   `<projectStateDir>/goals/<sessionId>.json` へ保存・読み込みするクラス）を検証する。
// - GoalManager.ts がこのクラスを使ってゴールの状態（進行中・一時停止・完了、消費ターン数など）を永続化するので、
//   ここが壊れるとセッション再開時にゴールが消えたり、壊れたファイルでクラッシュしたりする。
// - 観点は 3 つ: 基本の読み書き / 異常系（壊れた JSON、ディレクトリ未作成）/ メモリ内キャッシュの挙動。
// - 本物のファイルシステムを使い、各テストごとに OS の一時ディレクトリを作って後で削除する（モックは使わない）。

// 【補足】一意な一時ディレクトリを作る。mkdtempSync は接頭辞の後ろにランダム文字列を付けて作成する。
function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'goal-storage-test-'));
}

// 【補足】テスト用の Goal を作る。`Partial<Goal>` は Goal の全プロパティを省略可能にした型で、
// 上書きしたい項目だけ渡せる（スプレッド構文 `...overrides` で既定値を上書き）。
function sampleGoal(overrides: Partial<Goal> = {}): Goal {
  return {
    id: 'test-id-001',
    objective: 'Sample objective',
    status: GoalStatus.Active,
    turnsUsed: 2,
    timeUsedSeconds: 5,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('GoalStorage', () => {
  let tempDir: string;
  let storage: GoalStorage;

  beforeEach(() => {
    tempDir = makeTempDir();
    storage = new GoalStorage(tempDir, 'test-session');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // ── Basic read/write ─────────────────────────────────────────────────
  // （訳）基本の読み書き

  describe('basic read/write', () => {
    it('save then load returns the same data', () => {
      const goal = sampleGoal();
      storage.save(goal);

      // Create a fresh storage instance to bypass in-memory cache
      // メモリ内キャッシュを経由しないよう、新しい GoalStorage インスタンスを作る（＝本当にファイルから読む）。
      const freshStorage = new GoalStorage(tempDir, 'test-session');
      const loaded = freshStorage.load();

      expect(loaded).toEqual(goal);
    });

    // 【補足】customContext（呼び出し側が自由に付ける追加情報）も JSON 経由で保存・復元されることを確認する。
    // Object.freeze で凍結したオブジェクトでも問題なく保存できることも兼ねている。
    it('persists customContext across storage instances', () => {
      const customContext = Object.freeze({ tenant: 'alpha' });
      storage.save(sampleGoal({ customContext }));

      const freshStorage = new GoalStorage(tempDir, 'test-session');
      expect(freshStorage.load()?.customContext).toEqual(customContext);
    });

    it('load returns null when file does not exist', () => {
      const emptyDir = makeTempDir();
      try {
        const emptyStorage = new GoalStorage(emptyDir, 'test-session');
        expect(emptyStorage.load()).toBeNull();
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    it('delete then load returns null', () => {
      const goal = sampleGoal();
      storage.save(goal);
      storage.delete();

      // Fresh instance to skip cache
      // キャッシュを飛ばすために新しいインスタンスを使う。
      const freshStorage = new GoalStorage(tempDir, 'test-session');
      expect(freshStorage.load()).toBeNull();
    });
  });

  // ── Error handling ───────────────────────────────────────────────────
  // （訳）エラー処理

  describe('error handling', () => {
    // 【補足】ファイルが壊れていても例外を投げず「ゴール無し（null）」として扱うことを確認する。
    // 例外が漏れると、壊れたファイル 1 つでセッション全体が起動できなくなる。
    it('load returns null for invalid JSON (does not throw)', () => {
      const goalsDir = path.join(tempDir, 'goals');
      fs.mkdirSync(goalsDir, { recursive: true });
      fs.writeFileSync(
        path.join(goalsDir, 'test-session.json'),
        '{bad json!!!',
      );

      const corruptStorage = new GoalStorage(tempDir, 'test-session');
      expect(corruptStorage.load()).toBeNull();
    });

    it('save auto-creates the goals directory', () => {
      const freshDir = makeTempDir();
      try {
        const freshStorage = new GoalStorage(freshDir, 'test-session');
        const goal = sampleGoal();

        // Directory doesn't exist yet
        // まだディレクトリは存在しない。
        expect(fs.existsSync(path.join(freshDir, 'goals'))).toBe(false);

        freshStorage.save(goal);

        // Now it should exist
        // 保存後はディレクトリが作られているはず。
        expect(fs.existsSync(path.join(freshDir, 'goals'))).toBe(true);
      } finally {
        fs.rmSync(freshDir, { recursive: true, force: true });
      }
    });
  });

  // ── Caching ──────────────────────────────────────────────────────────
  // （訳）キャッシュ
  // 【補足】GoalStorage は一度読んだ（または保存した）値をメモリに持ち、毎回ファイルを読まない。
  // ゴールの状態はターンごとに何度も参照されるため、ディスク I/O を減らす目的。

  describe('caching', () => {
    it('second load uses cache (no extra file read)', () => {
      const goal = sampleGoal();
      storage.save(goal);

      // First load (populates cache internally via save)
      // 1 回目の読み込み（キャッシュは save の時点で既に埋まっている）。
      const first = storage.load();
      // Overwrite the file with different content
      // ファイルを別の内容で直接上書きする（外部からの書き換えを模擬）。
      const goalsDir = path.join(tempDir, 'goals');
      fs.writeFileSync(
        path.join(goalsDir, 'test-session.json'),
        JSON.stringify(sampleGoal({ objective: 'Changed on disk' })),
      );
      // Second load should return cached value, not the new file content
      // 2 回目の読み込みは新しいファイル内容ではなくキャッシュ値を返すはず。
      const second = storage.load();
      expect(second).toEqual(first);
    });

    it('save updates the cache', () => {
      const goal1 = sampleGoal({ objective: 'First' });
      storage.save(goal1);
      expect(storage.load()?.objective).toBe('First');

      const goal2 = sampleGoal({ objective: 'Second' });
      storage.save(goal2);
      expect(storage.load()?.objective).toBe('Second');
    });

    // 【補足】delete 後に古いキャッシュが残っていると、消したはずのゴールが復活して見えてしまう。
    it('delete clears the cache', () => {
      storage.save(sampleGoal());
      storage.delete();
      expect(storage.load()).toBeNull();
    });
  });
});
