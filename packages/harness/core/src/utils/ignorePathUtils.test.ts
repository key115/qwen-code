/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import * as path from 'node:path';
import { getNormalizedRelativePath } from './ignorePathUtils.js';

// 【補足】このファイルの役割: ignorePathUtils.ts の getNormalizedRelativePath() のテスト。
// この関数は、任意のパス（絶対/相対、Windows 区切り）を「プロジェクトルートからの相対パス、
// '/' 区切り、ディレクトリなら末尾 '/'」という ignore ライブラリが期待する形に正規化する。
// ルート外のパスは null を返す。gitIgnoreParser.ts と ignoreFileParser.ts の isIgnored() から呼ばれ、
// ここが誤るとファイルの無視判定が狂う（無視すべきファイルが LLM に渡る等）。

// 【補足】node:path を「中身は本物のまま、resolve と relative だけ spy 可能な vi.fn」に置き換える。
// 最後のテストで Windows 特有の挙動を模擬するため。
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return {
    ...actual,
    resolve: vi.fn(actual.resolve),
    relative: vi.fn(actual.relative),
  };
});

describe('ignorePathUtils', () => {
  const projectRoot = path.resolve('/work/project');

  // 【補足】空文字・null・undefined は null。`as unknown as string` は型チェックを
  // すり抜けて不正値を渡すための TypeScript のキャスト（実行時の防御を確認する目的）。
  it('should return null for invalid inputs', () => {
    expect(getNormalizedRelativePath(projectRoot, '', false)).toBeNull();
    expect(
      getNormalizedRelativePath(projectRoot, null as unknown as string, false),
    ).toBeNull();
    expect(
      getNormalizedRelativePath(
        projectRoot,
        undefined as unknown as string,
        false,
      ),
    ).toBeNull();
  });

  it('should return null for paths outside the project root', () => {
    expect(
      getNormalizedRelativePath(projectRoot, '/work/other', false),
    ).toBeNull();
    expect(
      getNormalizedRelativePath(projectRoot, '../outside', false),
    ).toBeNull();
  });

  it('should return null for sibling directories with matching prefixes', () => {
    // If projectRoot is /work/project, /work/project-other should be null
    // projectRoot が /work/project なら、/work/project-other は null になるべき
    // 【補足】単純な文字列の前方一致（startsWith）で判定すると誤ってルート内と見なしてしまう罠の回帰テスト。
    expect(
      getNormalizedRelativePath(
        projectRoot,
        '/work/project-other/file.txt',
        false,
      ),
    ).toBeNull();
  });

  it('should normalize basic relative paths', () => {
    expect(getNormalizedRelativePath(projectRoot, 'src/index.ts', false)).toBe(
      'src/index.ts',
    );
    expect(
      getNormalizedRelativePath(projectRoot, './src/index.ts', false),
    ).toBe('src/index.ts');
  });

  it('should normalize absolute paths within the root', () => {
    expect(
      getNormalizedRelativePath(
        projectRoot,
        path.join(projectRoot, 'src/file.ts'),
        false,
      ),
    ).toBe('src/file.ts');
  });

  // 【補足】ディレクトリ（第 3 引数 true）には必ず末尾 '/' を付け、ファイルには付けない。
  // .gitignore の 'dist/' のようなディレクトリ専用パターンを正しく一致させるため。
  it('should enforce trailing slash for directories', () => {
    expect(getNormalizedRelativePath(projectRoot, 'dist', true)).toBe('dist/');
    expect(getNormalizedRelativePath(projectRoot, 'dist/', true)).toBe('dist/');
  });

  it('should NOT add trailing slash for files even if string has one', () => {
    expect(getNormalizedRelativePath(projectRoot, 'dist/', false)).toBe('dist');
    expect(getNormalizedRelativePath(projectRoot, 'src/index.ts', false)).toBe(
      'src/index.ts',
    );
  });

  it('should convert Windows backslashes to forward slashes', () => {
    const winPath = 'src\\components\\Button.tsx';
    expect(getNormalizedRelativePath(projectRoot, winPath, false)).toBe(
      'src/components/Button.tsx',
    );

    const winDir = 'node_modules\\';
    expect(getNormalizedRelativePath(projectRoot, winDir, true)).toBe(
      'node_modules/',
    );
  });

  // 【補足】ルート自身はディレクトリなら '/'、ファイル扱いなら空文字になる。
  it('should handle the project root itself', () => {
    expect(getNormalizedRelativePath(projectRoot, projectRoot, true)).toBe('/');
    expect(getNormalizedRelativePath(projectRoot, '.', true)).toBe('/');
    expect(getNormalizedRelativePath(projectRoot, projectRoot, false)).toBe('');
    expect(getNormalizedRelativePath(projectRoot, '.', false)).toBe('');
  });

  it('should remove leading slashes from relative-looking paths', () => {
    expect(
      getNormalizedRelativePath(
        projectRoot,
        path.join(projectRoot, '/file.ts'),
        false,
      ),
    ).toBe('file.ts');
  });

  it('should reject Windows cross-drive absolute paths', () => {
    // Simulate Windows path resolution where cross-drive paths return an
    // absolute path without "..".
    //
    // 日本語
    // Windows のパス解決を模擬する。別ドライブ間では path.relative が ".." を含まない
    // 絶対パス（例: 'D:\\outside'）を返す。
    // 【補足】「'..' で始まるならルート外」という判定だけだと、この別ドライブのケースを
    // ルート内と誤認してしまう。Linux 上でも検証できるよう resolve/relative をモックしている。
    vi.spyOn(path, 'resolve').mockImplementation(
      (...args) => args[args.length - 1],
    );
    vi.spyOn(path, 'relative').mockReturnValue('D:\\outside');

    expect(
      getNormalizedRelativePath('C:\\project', 'D:\\outside', false),
    ).toBeNull();
  });
});
