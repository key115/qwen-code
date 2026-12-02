/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  IDE_MAX_OPEN_FILES,
  IDE_MAX_SELECTED_TEXT_LENGTH,
} from './constants.js';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { IdeContextStore } from './ideContext.js';
import {
  type IdeContext,
  FileSchema,
  IdeContextSchema,
  type File,
} from './types.js';

// 【補足】このファイルの役割: ideContext.ts の IdeContextStore（IDE から届く「開いているファイル・カーソル位置・
// 選択テキスト」等のコンテキストを保持し購読者へ通知するストア）と、types.ts の zod スキーマの単体テスト。
// IdeContextStore は packages/core/src/ide/ide-client.ts が IDE からの通知を受けて set()/clear() し、
// CLI 側は subscribe() で変化を受け取ってプロンプトに IDE コンテキストを添える。
// 検証の中心は set() 時の正規化（タイムスタンプ降順ソート、アクティブファイルを 1 件に限定、
// 選択テキストとファイル数の上限による切り詰め）で、LLM に送るコンテキストの肥大化を防ぐ仕組みを固定している。

/** A context whose workspace has exactly `openFiles` open. （ワークスペースでちょうど `openFiles` が開かれているコンテキストを作るヘルパー） */
const contextWith = (...openFiles: File[]): IdeContext => ({
  workspaceState: { openFiles },
});

/** An active file at `path` with '1234' selected. （`path` にある、'1234' を選択中のアクティブなファイルを作るヘルパー） */
const selected = (path: string): File => ({
  path,
  isActive: true,
  selectedText: '1234',
  timestamp: 0,
});

describe('ideContext', () => {
  describe('createIdeContextStore', () => {
    let ideContextStore: IdeContextStore;

    beforeEach(() => {
      // Create a fresh, isolated instance for each test
      // テストごとに新しく独立したインスタンスを作る。
      // 【補足】アプリ本体はシングルトン ideContextStore を共有するが、テスト間で状態が漏れないよう毎回 new する。
      ideContextStore = new IdeContextStore();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    // 【補足】現在保持している openFiles を取り出すショートカット。`?.`（オプショナルチェーン）で
    // 途中が undefined でも例外にならず undefined を返す（Java の null チェックの連鎖を省略できる）。
    const openFiles = () => ideContextStore.get()?.workspaceState?.openFiles;

    it('should return undefined initially for ide context', () => {
      expect(ideContextStore.get()).toBeUndefined();
    });

    it('should set and retrieve the ide context', () => {
      const testFile = contextWith(selected('/path/to/test/file.ts'));

      ideContextStore.set(testFile);

      const activeFile = ideContextStore.get();
      expect(activeFile).toEqual(testFile);
    });

    it('should update the ide context when called multiple times', () => {
      ideContextStore.set(contextWith(selected('/path/to/first.js')));

      const secondFile = contextWith({
        path: '/path/to/second.py',
        isActive: true,
        cursor: { line: 20, character: 30 },
        timestamp: 0,
      });
      ideContextStore.set(secondFile);

      const activeFile = ideContextStore.get();
      expect(activeFile).toEqual(secondFile);
    });

    it('should handle empty string for file path', () => {
      const testFile = contextWith(selected(''));
      ideContextStore.set(testFile);
      expect(ideContextStore.get()).toEqual(testFile);
    });

    // 【補足】subscribe() した全購読者が set() のたびに 1 回ずつ、新しいコンテキストを引数に呼ばれることの確認。
    it('should notify subscribers when ide context changes', () => {
      const subscriber1 = vi.fn();
      const subscriber2 = vi.fn();

      ideContextStore.subscribe(subscriber1);
      ideContextStore.subscribe(subscriber2);

      const testFile = contextWith({
        path: '/path/to/subscribed.ts',
        isActive: true,
        cursor: { line: 15, character: 25 },
        timestamp: 0,
      });
      ideContextStore.set(testFile);

      expect(subscriber1).toHaveBeenCalledTimes(1);
      expect(subscriber1).toHaveBeenCalledWith(testFile);
      expect(subscriber2).toHaveBeenCalledTimes(1);
      expect(subscriber2).toHaveBeenCalledWith(testFile);

      const newFile = contextWith(selected('/path/to/new.js'));
      ideContextStore.set(newFile);

      expect(subscriber1).toHaveBeenCalledTimes(2);
      expect(subscriber1).toHaveBeenCalledWith(newFile);
      expect(subscriber2).toHaveBeenCalledTimes(2);
      expect(subscriber2).toHaveBeenCalledWith(newFile);
    });

    // 【補足】subscribe() の戻り値（購読解除関数）を呼ぶと、その購読者だけ通知が止まることの確認。
    it('should stop notifying a subscriber after unsubscribe', () => {
      const subscriber1 = vi.fn();
      const subscriber2 = vi.fn();

      const unsubscribe1 = ideContextStore.subscribe(subscriber1);
      ideContextStore.subscribe(subscriber2);

      ideContextStore.set(contextWith(selected('/path/to/file1.txt')));
      expect(subscriber1).toHaveBeenCalledTimes(1);
      expect(subscriber2).toHaveBeenCalledTimes(1);

      unsubscribe1();

      ideContextStore.set(contextWith(selected('/path/to/file2.txt')));
      expect(subscriber1).toHaveBeenCalledTimes(1); // Should not be called again （再度呼ばれてはならない）
      expect(subscriber2).toHaveBeenCalledTimes(2);
    });

    it('should clear the ide context', () => {
      const testFile = contextWith(selected('/path/to/test/file.ts'));

      ideContextStore.set(testFile);

      expect(ideContextStore.get()).toEqual(testFile);

      ideContextStore.clear();

      expect(ideContextStore.get()).toBeUndefined();
    });

    // 【補足】workspaceState が無い場合は正規化をスキップし、渡されたオブジェクトをそのまま保持（toBe で同一参照）・通知する。
    it('should set the context and notify subscribers when no workspaceState is present', () => {
      const subscriber = vi.fn();
      ideContextStore.subscribe(subscriber);
      const context: IdeContext = {};
      ideContextStore.set(context);
      expect(ideContextStore.get()).toBe(context);
      expect(subscriber).toHaveBeenCalledWith(context);
    });

    it('should handle an empty openFiles array', () => {
      ideContextStore.set(contextWith());
      expect(openFiles()).toEqual([]);
    });

    // 【補足】ここから set() の正規化の検証。まず、最近触ったファイルが先頭に来るよう timestamp 降順に並ぶこと。
    it('should sort openFiles by timestamp in descending order', () => {
      ideContextStore.set(
        contextWith(
          { path: 'file1.ts', timestamp: 100, isActive: false },
          { path: 'file2.ts', timestamp: 300, isActive: true },
          { path: 'file3.ts', timestamp: 200, isActive: false },
        ),
      );
      expect(openFiles()?.[0]?.path).toBe('file2.ts');
      expect(openFiles()?.[1]?.path).toBe('file3.ts');
      expect(openFiles()?.[2]?.path).toBe('file1.ts');
    });

    // 【補足】複数ファイルが isActive: true で届いても、最新（先頭）の 1 件だけをアクティブとして残し、
    // 他のファイルの isActive / cursor / selectedText を消すこと。古い選択範囲が LLM に送られるのを防ぐ。
    it('should mark only the most recent file as active and clear other active files', () => {
      ideContextStore.set(
        contextWith(
          {
            path: 'file1.ts',
            timestamp: 100,
            isActive: true,
            selectedText: 'hello',
          },
          {
            path: 'file2.ts',
            timestamp: 300,
            isActive: true,
            cursor: { line: 1, character: 1 },
            selectedText: 'hello',
          },
          {
            path: 'file3.ts',
            timestamp: 200,
            isActive: false,
            selectedText: 'hello',
          },
        ),
      );
      const files = openFiles();
      expect(files?.[0]?.isActive).toBe(true);
      expect(files?.[0]?.cursor).toBeDefined();
      expect(files?.[0]?.selectedText).toBeDefined();
      for (const other of [files?.[1], files?.[2]]) {
        expect(other?.isActive).toBe(false);
        expect(other?.cursor).toBeUndefined();
        expect(other?.selectedText).toBeUndefined();
      }
    });

    // 【補足】選択テキストが IDE_MAX_SELECTED_TEXT_LENGTH を超えたら、上限長で切って '... [TRUNCATED]' を付けること。
    // 次のテストは境界値（ちょうど上限長）では切り詰めないことを確認する。
    it('should truncate selectedText if it exceeds the max length', () => {
      const longText = 'a'.repeat(IDE_MAX_SELECTED_TEXT_LENGTH + 10);
      ideContextStore.set(
        contextWith({
          path: 'file1.ts',
          timestamp: 100,
          isActive: true,
          selectedText: longText,
        }),
      );
      const selectedText = openFiles()?.[0]?.selectedText;
      expect(selectedText).toHaveLength(
        IDE_MAX_SELECTED_TEXT_LENGTH + '... [TRUNCATED]'.length,
      );
      expect(selectedText?.endsWith('... [TRUNCATED]')).toBe(true);
    });

    it('should not truncate selectedText if it is within the max length', () => {
      const shortText = 'a'.repeat(IDE_MAX_SELECTED_TEXT_LENGTH);
      ideContextStore.set(
        contextWith({
          path: 'file1.ts',
          timestamp: 100,
          isActive: true,
          selectedText: shortText,
        }),
      );
      expect(openFiles()?.[0]?.selectedText).toBe(shortText);
    });

    // 【補足】開いているファイルが IDE_MAX_OPEN_FILES 件を超えたら、先頭（新しい順）から上限件数だけ残すこと。
    // Array.from({ length: n }, (_, i) => ...) は長さ n の配列をインデックスから生成する JS の定番イディオム。
    it('should truncate the openFiles list if it exceeds the max length', () => {
      const files: File[] = Array.from(
        { length: IDE_MAX_OPEN_FILES + 5 },
        (_, i) => ({
          path: `file${i}.ts`,
          timestamp: i,
          isActive: false,
        }),
      );
      ideContextStore.set(contextWith(...files));
      expect(openFiles()).toHaveLength(IDE_MAX_OPEN_FILES);
    });
  });

  // 【補足】types.ts の zod スキーマの検証。IDE（コンパニオン拡張）から届く JSON は外部入力なので、
  // safeParse()（例外を投げず { success, data | error } を返す）で形を検査する。path と timestamp が必須項目。
  // it.each の '%s' には各行の先頭要素（テスト名）が埋め込まれる。
  describe('FileSchema', () => {
    it.each([
      [
        'should validate a file with only required fields',
        { path: '/path/to/file.ts', timestamp: 12345 },
        true,
      ],
      [
        'should validate a file with all fields',
        {
          path: '/path/to/file.ts',
          timestamp: 12345,
          isActive: true,
          selectedText: 'const x = 1;',
          cursor: { line: 10, character: 20 },
        },
        true,
      ],
      [
        'should fail validation if path is missing',
        { timestamp: 12345 },
        false,
      ],
      [
        'should fail validation if timestamp is missing',
        { path: '/path/to/file.ts' },
        false,
      ],
    ])('%s', (_title, file, valid) => {
      expect(FileSchema.safeParse(file).success).toBe(valid);
    });
  });

  describe('IdeContextSchema', () => {
    it.each([
      ['should validate an empty context', {}, true],
      [
        'should validate a context with an empty workspaceState',
        { workspaceState: {} },
        true,
      ],
      [
        'should validate a context with an empty openFiles array',
        { workspaceState: { openFiles: [] } },
        true,
      ],
      [
        'should validate a context with a valid file',
        {
          workspaceState: {
            openFiles: [{ path: '/path/to/file.ts', timestamp: 12345 }],
          },
        },
        true,
      ],
      [
        'should fail validation with an invalid file',
        { workspaceState: { openFiles: [{ timestamp: 12345 }] } }, // path is missing （path が欠けている）
        false,
      ],
    ])('%s', (_title, context, valid) => {
      expect(IdeContextSchema.safeParse(context).success).toBe(valid);
    });
  });
});
