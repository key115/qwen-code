/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: telemetry-utils.ts の getProgrammingLanguage() の単体テスト。
// この関数はツール呼び出しの引数（args）からファイルパスを取り出し、拡張子から言語名を推定する。
// 本番では packages/core/src/tools/read-file.ts がファイル読み取りのテレメトリに言語名を載せるために呼ぶ。
// 検証観点: (1) file_path / path どちらのキーでも拾えること、(2) パスなし・未知の拡張子・拡張子なしでは
// 例外を投げず undefined を返すこと（テレメトリ記録がツール実行を壊さないため）。
import { describe, it, expect } from 'vitest';
import { getProgrammingLanguage } from './telemetry-utils.js';

describe('getProgrammingLanguage', () => {
  it('should return TypeScript for .ts files', () => {
    const args = { file_path: 'src/test.ts' };
    const language = getProgrammingLanguage(args);
    expect(language).toBe('TypeScript');
  });

  it('should return Python for .py files', () => {
    const args = { file_path: 'src/test.py' };
    const language = getProgrammingLanguage(args);
    expect(language).toBe('Python');
  });

  // 【補足】'file_path' が無くても 'path' キー（ツールによって引数名が違う）から言語を推定できることを確認。
  it('should return the programming language when path is present', () => {
    const args = { path: 'src/test.go' };
    const language = getProgrammingLanguage(args);
    expect(language).toBe('Go');
  });

  // 【補足】以下 3 件は「推定できない入力」で undefined を返す（例外にしない）ことの確認。
  it('should return undefined when no file path is present', () => {
    const args = {};
    const language = getProgrammingLanguage(args);
    expect(language).toBeUndefined();
  });

  it('should handle unknown file extensions gracefully', () => {
    const args = { file_path: 'src/test.unknown' };
    const language = getProgrammingLanguage(args);
    expect(language).toBeUndefined();
  });

  it('should handle files with no extension', () => {
    const args = { file_path: 'src/test' };
    const language = getProgrammingLanguage(args);
    expect(language).toBeUndefined();
  });
});
