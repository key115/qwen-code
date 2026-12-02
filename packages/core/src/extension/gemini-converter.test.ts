/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: gemini-converter.ts のユニットテスト。
// Gemini CLI 形式の拡張機能（gemini-extension.json を持つディレクトリ）を
// Qwen Code 形式の ExtensionConfig に変換する convertGeminiToQwenConfig() と、
// ディレクトリが Gemini 拡張かどうかを判定する isGeminiExtensionConfig() を検証する。
// これらは packages/core/src/extension/extension-converter.ts（インストール時に Gemini 形式の
// 拡張を変換する処理）や managed-package.ts から使われる。
// node:fs をモックしているため実ファイルは読まず、realpathSync によるシンボリックリンク
// 脱出（symlink escape）防止ガードの挙動もモックで再現している。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  convertGeminiToQwenConfig,
  isGeminiExtensionConfig,
  type GeminiExtensionConfig,
} from './gemini-converter.js';

// Mock fs module
// fs モジュールをモックする
// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に実行される。
// importOriginal で本物の fs を取り出し、existsSync / readFileSync / realpathSync だけを
// vi.fn() に差し替えている（Java の Mockito で一部メソッドだけ spy するのに近い）。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  // Imported inside the (hoisted) factory — the top-level `path` import isn't
  // initialized yet when this runs.
  // 巻き上げられたファクトリー内で import している。このファクトリーが実行される時点では、
  // トップレベルの `path` の import はまだ初期化されていないため。
  const nodePath = await import('node:path');
  return {
    ...actual,
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    // The symlink-confinement guard (realPathWithin) resolves both the config
    // path and its dir via realpathSync. These unit tests use in-memory mock
    // dirs that don't exist on disk; normalize via path.resolve (as the real
    // realpathSync would) so the config path and its dir share separators —
    // otherwise on Windows path.join() backslashes vs. the raw forward-slash
    // mock dir make the containment startsWith() spuriously fail.
    //
    // 日本語
    // シンボリックリンク閉じ込めガード（realPathWithin）は、設定ファイルのパスとその
    // ディレクトリの両方を realpathSync で解決する。このユニットテストはディスク上に存在しない
    // メモリ上のモックディレクトリを使うので、本物の realpathSync と同様に path.resolve で
    // 正規化し、設定パスとディレクトリの区切り文字をそろえる。そうしないと Windows では
    // path.join() のバックスラッシュと、生のスラッシュ区切りのモックディレクトリが食い違い、
    // 包含判定の startsWith() が誤って失敗してしまう。
    realpathSync: vi.fn((p: string) => nodePath.resolve(p)),
  };
});

// 【補足】convertGeminiToQwenConfig(): gemini-extension.json を読み、name / version /
// mcpServers / contextFileName / settings をそのまま Qwen 形式へ写す関数のテスト。
// 必須フィールド欠落時のエラーと、設定ファイルがシンボリックリンク経由で拡張外を
// 指している場合の拒否（任意のホストファイル読み取り防止）を確認する。
describe('convertGeminiToQwenConfig', () => {
  // 【補足】各テスト前にモックの呼び出し履歴をクリアし、後でスパイを元に戻す。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】最小構成（name と version のみ）が変換され、<dir>/gemini-extension.json を
  // UTF-8 で読んでいることを検証する。
  it('should convert basic Gemini config from directory', () => {
    const mockDir = '/mock/extension/dir';
    const geminiConfig: GeminiExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(geminiConfig));

    const result = convertGeminiToQwenConfig(mockDir);

    expect(result.name).toBe('test-extension');
    expect(result.version).toBe('1.0.0');
    expect(fs.readFileSync).toHaveBeenCalledWith(
      path.join(mockDir, 'gemini-extension.json'),
      'utf-8',
    );
  });

  // 【補足】任意フィールド（mcpServers / contextFileName / settings）も欠落なく
  // 引き継がれることを検証する。
  it('should convert config with all optional fields', () => {
    const mockDir = '/mock/extension/dir';
    const geminiConfig = {
      name: 'full-extension',
      version: '2.0.0',
      mcpServers: { server1: {} },
      contextFileName: 'context.txt',
      settings: [
        { name: 'Setting1', envVar: 'VAR1', description: 'Test setting' },
      ],
    };

    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(geminiConfig));

    const result = convertGeminiToQwenConfig(mockDir);

    expect(result.name).toBe('full-extension');
    expect(result.version).toBe('2.0.0');
    expect(result.mcpServers).toEqual({ server1: {} });
    expect(result.contextFileName).toBe('context.txt');
    expect(result.settings).toHaveLength(1);
    expect(result.settings?.[0].name).toBe('Setting1');
  });

  // 【補足】必須フィールド name / version のどちらかが欠けていれば例外になることを検証する
  // （下の 2 テスト）。
  it('should throw error for missing name', () => {
    const mockDir = '/mock/extension/dir';
    const invalidConfig = {
      version: '1.0.0',
    };

    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(invalidConfig));

    expect(() => convertGeminiToQwenConfig(mockDir)).toThrow(
      'Gemini extension config must have name and version fields',
    );
  });

  it('should throw error for missing version', () => {
    const mockDir = '/mock/extension/dir';
    const invalidConfig = {
      name: 'test-extension',
    };

    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(invalidConfig));

    expect(() => convertGeminiToQwenConfig(mockDir)).toThrow(
      'Gemini extension config must have name and version fields',
    );
  });

  it('throws when gemini-extension.json resolves through a symlink outside the extension', () => {
    const mockDir = '/mock/extension/dir';
    // realPathWithin resolves the config path first: pretend it points outside
    // the extension dir (a symlink escape). The root resolves normally.
    // realPathWithin は最初に設定ファイルのパスを解決する。それが拡張ディレクトリの外を
    // 指している（シンボリックリンクによる脱出）ことにする。ルートは通常どおり解決される。
    // 【補足】mockReturnValueOnce なので 1 回目の呼び出し（設定ファイル側）だけ差し替わり、
    // 2 回目（ルート側）はファクトリーで定義した path.resolve 実装に戻る。
    vi.mocked(fs.realpathSync).mockReturnValueOnce(
      '/outside/extension/gemini-extension.json',
    );

    expect(() => convertGeminiToQwenConfig(mockDir)).toThrow(
      /resolves through a symlink outside the extension/,
    );
  });
});

// 【補足】isGeminiExtensionConfig(): ディレクトリに有効な gemini-extension.json が
// あるかを判定する関数のテスト。ファイルなし・null・必須フィールド欠落・
// シンボリックリンク脱出ではいずれも例外を投げず false を返すことを確認する。
describe('isGeminiExtensionConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should identify Gemini extension directory with valid config', () => {
    const mockDir = '/mock/extension/dir';
    const mockConfig = {
      name: 'test',
      version: '1.0.0',
      settings: [{ name: 'Test', envVar: 'TEST', description: 'Test' }],
    };

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(mockConfig));

    expect(isGeminiExtensionConfig(mockDir)).toBe(true);

    expect(fs.existsSync).toHaveBeenCalledWith(
      path.join(mockDir, 'gemini-extension.json'),
    );
  });

  it('should return false when gemini-extension.json does not exist', () => {
    const mockDir = '/mock/nonexistent/dir';

    vi.mocked(fs.existsSync).mockReturnValue(false);

    expect(isGeminiExtensionConfig(mockDir)).toBe(false);
  });

  it('should return false for invalid config content', () => {
    const mockDir = '/mock/invalid/dir';

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue('null');

    expect(isGeminiExtensionConfig(mockDir)).toBe(false);
  });

  it('should return false for config missing required fields', () => {
    const mockDir = '/mock/invalid/dir';
    const invalidConfig = {
      name: 'test',
      // missing version
      // version が欠けている
    };

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(invalidConfig));

    expect(isGeminiExtensionConfig(mockDir)).toBe(false);
  });

  it('should return true for basic config without settings', () => {
    const mockDir = '/mock/extension/dir';
    const basicConfig = {
      name: 'test',
      version: '1.0.0',
    };

    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(basicConfig));

    expect(isGeminiExtensionConfig(mockDir)).toBe(true);
  });

  it('returns false when gemini-extension.json symlink escapes during detection', () => {
    const mockDir = '/mock/extension/dir';

    vi.mocked(fs.existsSync).mockReturnValue(true);
    // The config path resolves outside the extension dir (symlink escape);
    // detection must refuse to read it and report "not a Gemini extension".
    // 設定ファイルのパスが拡張ディレクトリの外へ解決される（シンボリックリンク脱出）。
    // 判定処理はそれを読むのを拒否し、「Gemini 拡張ではない」と報告しなければならない。
    vi.mocked(fs.realpathSync).mockReturnValueOnce('/outside/path');

    expect(isGeminiExtensionConfig(mockDir)).toBe(false);
  });
});

// Note: convertGeminiExtensionPackage() is tested through integration tests
// as it requires real file system operations
// 注: convertGeminiExtensionPackage() は実際のファイルシステム操作を必要とするため、
// 結合テスト（integration tests）側でテストしている。
