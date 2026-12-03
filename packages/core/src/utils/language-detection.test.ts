/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { getLanguageFromFilePath } from './language-detection.js';

// 【補足】このファイルの役割: language-detection.ts の getLanguageFromFilePath のテスト。
// ファイルパスから言語名（'TypeScript' など）を推定する関数で、拡張子の大文字小文字を区別しないこと、
// Dockerfile のような拡張子なしファイル名、.gitignore のようなドットファイル（ディレクトリ内でも）を
// 認識できること、未知のものは undefined を返すことを確認する。

describe('getLanguageFromFilePath', () => {
  it('detects languages from a normal extension', () => {
    expect(getLanguageFromFilePath('src/index.ts')).toBe('TypeScript');
    expect(getLanguageFromFilePath('main.py')).toBe('Python');
    expect(getLanguageFromFilePath('/abs/path/App.tsx')).toBe('TypeScript');
  });

  it('is case-insensitive on the extension', () => {
    expect(getLanguageFromFilePath('README.MD')).toBe('Markdown');
    expect(getLanguageFromFilePath('Main.PY')).toBe('Python');
  });

  it('detects extensionless names keyed with a leading dot', () => {
    expect(getLanguageFromFilePath('Dockerfile')).toBe('Dockerfile');
    expect(getLanguageFromFilePath('deploy/Dockerfile')).toBe('Dockerfile');
  });

  it('detects dotfiles whose basename already starts with a dot', () => {
    // Regression: these were previously probed as `..gitignore` etc. and never
    // matched, because path.extname() returns '' for a leading-dot basename.
    // 回帰テスト: 以前はこれらを `..gitignore` のような形で照合しようとしてしまい、一致しなかった。
    // path.extname() はドットで始まるファイル名に対して '' を返すためである。
    // 【補足】実装の対応表は拡張子なしの名前を「先頭にドットを付けた」キー（'.dockerfile' 等）で持つ。
    // ファイル名が既にドットで始まる場合にさらにドットを足すと二重になる、というバグだった。
    expect(getLanguageFromFilePath('.gitignore')).toBe('Git');
    expect(getLanguageFromFilePath('.dockerignore')).toBe('Docker');
    expect(getLanguageFromFilePath('.npmignore')).toBe('npm');
    expect(getLanguageFromFilePath('.editorconfig')).toBe('EditorConfig');
    expect(getLanguageFromFilePath('.prettierrc')).toBe('Prettier');
    expect(getLanguageFromFilePath('.eslintrc')).toBe('ESLint');
    expect(getLanguageFromFilePath('.babelrc')).toBe('Babel');
  });

  it('detects dotfiles nested in a directory', () => {
    expect(getLanguageFromFilePath('project/.gitignore')).toBe('Git');
    expect(getLanguageFromFilePath('/abs/path/.editorconfig')).toBe(
      'EditorConfig',
    );
  });

  it('returns undefined for unknown extensions and bare names', () => {
    expect(getLanguageFromFilePath('archive.zip')).toBeUndefined();
    expect(getLanguageFromFilePath('LICENSE')).toBeUndefined();
    expect(getLanguageFromFilePath('.unknownrc')).toBeUndefined();
  });
});
