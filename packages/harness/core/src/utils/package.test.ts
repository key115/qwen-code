/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: package.ts の getPackageJson() の単体テスト。
// getPackageJson() は指定ディレクトリから上方向に package.json を探して内容を返す関数で、
// CLI のバージョン表示などに使われる。外部ライブラリ read-package-up をモックして、
// 「見つかった/見つからない/例外」の各ケースでの戻り値を確かめる。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getPackageJson } from './package.js';
import { readPackageUp } from 'read-package-up';

// 【補足】vi.mock() はモジュール全体を差し替える vitest の機能（Java の Mockito で static を差し替える感覚）。
// 実ファイルシステムを探索させず、テストごとに readPackageUp の戻り値を自由に設定するため。
vi.mock('read-package-up', () => ({
  readPackageUp: vi.fn(),
}));

describe('getPackageJson', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】正常系: 見つかった packageJson をそのまま返し、normalize: false で呼ぶことを検証する。
  // normalize: false にしないと、非 semver なバージョン文字列が正規化（書き換え）されてしまうため。
  it('should return packageJson when found', async () => {
    const expectedPackageJsonResult = { name: 'test-pkg', version: '1.2.3' };
    vi.mocked(readPackageUp).mockResolvedValue({
      packageJson: expectedPackageJsonResult,
      path: '/path/to/package.json',
    });

    const result = await getPackageJson('/some/path');
    expect(result).toEqual(expectedPackageJsonResult);
    expect(readPackageUp).toHaveBeenCalledWith({
      cwd: '/some/path',
      normalize: false,
    });
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  // 1) package.json が無い → undefined、2) 非 semver バージョンもそのまま返す、
  // 3) readPackageUp が例外を投げても呼び出し元に伝播させず undefined を返す、の 3 ケース。
  it.each([
    {
      description: 'no package.json is found',
      setup: () => vi.mocked(readPackageUp).mockResolvedValue(undefined),
      expected: undefined,
    },
    {
      description: 'non-semver versions (when normalize is false)',
      setup: () =>
        vi.mocked(readPackageUp).mockResolvedValue({
          packageJson: { name: 'test-pkg', version: '2024.60' },
          path: '/path/to/package.json',
        }),
      expected: { name: 'test-pkg', version: '2024.60' },
    },
    {
      description: 'readPackageUp throws',
      setup: () =>
        vi.mocked(readPackageUp).mockRejectedValue(new Error('Read error')),
      expected: undefined,
    },
  ])('should handle $description', async ({ setup, expected }) => {
    setup();
    const result = await getPackageJson('/some/path');
    expect(result).toEqual(expected);
  });
});
