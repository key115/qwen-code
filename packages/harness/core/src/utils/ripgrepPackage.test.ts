/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { BRAND_NPM_PACKAGE } from '../config/brand.js';
import {
  getNpmRipgrepPackageName,
  resolveNpmRipgrepBinary,
} from './ripgrep.js';

// 【補足】このファイルの役割: ripgrep.ts のうち、npm パッケージ経由で配布される rg バイナリを探す
// getNpmRipgrepPackageName() / resolveNpmRipgrepBinary() のテスト。
// rg は OS・CPU ごとに別の npm パッケージ（例: <ブランド名>-ripgrep-linux-x64）として
// optionalDependencies で配布される想定で、実行中のプラットフォームに合うパッケージを解決する。
// ripgrep.ts 内で rg コマンドの場所を決める処理から呼ばれる。
// 依存注入（resolvePackage / fileExists を引数で受け取る）により、実ファイルなしでテストできる。
describe('npm ripgrep package resolution', () => {
  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
    ['linux', 'x64'],
    ['win32', 'arm64'],
    ['win32', 'x64'],
  ])('maps %s-%s to a platform package', (platform, arch) => {
    expect(getNpmRipgrepPackageName(platform, arch)).toBe(
      `${BRAND_NPM_PACKAGE}-ripgrep-${platform}-${arch}`,
    );
  });

  // 【補足】未対応の組み合わせ（FreeBSD、32bit Linux など）では存在しないパッケージ名を作らず null。
  it('does not invent packages for unsupported targets', () => {
    expect(getNpmRipgrepPackageName('freebsd', 'x64')).toBeNull();
    expect(getNpmRipgrepPackageName('linux', 'ia32')).toBeNull();
  });

  it('resolves the binary subpath from the current platform package', () => {
    const resolvePackage = vi.fn(
      () =>
        `/node_modules/${BRAND_NPM_PACKAGE}-ripgrep-linux-arm64/bin/rg`,
    );
    const fileExists = vi.fn(() => true);

    expect(
      resolveNpmRipgrepBinary(
        'linux',
        'arm64',
        resolvePackage,
        fileExists,
      ),
    ).toBe(`/node_modules/${BRAND_NPM_PACKAGE}-ripgrep-linux-arm64/bin/rg`);
    expect(resolvePackage).toHaveBeenCalledWith(
      `${BRAND_NPM_PACKAGE}-ripgrep-linux-arm64/bin/rg`,
    );
  });

  it('uses rg.exe for Windows packages', () => {
    const resolvePackage = vi.fn(() => 'C:\\node_modules\\rg\\bin\\rg.exe');

    resolveNpmRipgrepBinary('win32', 'x64', resolvePackage, () => true);

    expect(resolvePackage).toHaveBeenCalledWith(
      `${BRAND_NPM_PACKAGE}-ripgrep-win32-x64/bin/rg.exe`,
    );
  });

  // 【補足】optionalDependencies はインストールされないことがあるため、解決失敗（MODULE_NOT_FOUND）時は
  // 例外を投げずに null を返し、呼び出し側が別の rg（システムの rg など）を探せるようにする。
  it('returns null when the optional dependency is absent', () => {
    expect(
      resolveNpmRipgrepBinary(
        'linux',
        'x64',
        () => {
          throw new Error('MODULE_NOT_FOUND');
        },
        () => true,
      ),
    ).toBeNull();
  });
});
