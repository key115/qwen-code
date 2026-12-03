/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { getUserSettingsDir, getUserSettingsPath } from './settings.js';
import { getTrustedFoldersPath } from './trustedFolders.js';

// Regression guard: `QWEN_HOME` is resolved by `preResolveHomeEnvOverrides()`
// AFTER any module that imports a settings/trustedFolders path has loaded.
// A top-level `const` would freeze the pre-bootstrap value and split state
// across callers. Each test mutates `process.env.QWEN_HOME` post-load and
// asserts the exported path getters reflect the new value.
//
// 日本語
// 回帰チェック。`QWEN_HOME` を解決する `preResolveHomeEnvOverrides()` は、
// 設定や trustedFolders のパスをインポートするモジュールが読み込まれた後に実行される。
// トップレベルの `const` で保存すると起動処理前の値に固定され、呼び出し元ごとに状態が分かれる。
// 各テストで読み込み後に `process.env.QWEN_HOME` を変更し、
// 公開したパスのゲッターが新しい値を返すことを確認する。
//
// 【補足】このファイルの役割: settings.ts の getUserSettingsPath() / getUserSettingsDir() と
// trustedFolders.ts の getTrustedFoldersPath() が「呼ばれるたびに環境変数を読む遅延評価（lazy）」に
// なっていることの回帰テスト。QWEN_HOME は ~/.qwen の代わりに使う設定ディレクトリを指定する環境変数。
// ESM ではモジュールの読み込み（import）時にトップレベルのコードが一度だけ実行されるので、
// Java の static final 定数のようにパスを保持すると、後から QWEN_HOME を設定しても反映されない。
// beforeEach / afterEach で環境変数を退避・復元し、他のテストへの影響を防いでいる。

describe('settings/trustedFolders path getters are lazy', () => {
  let originalQwenHome: string | undefined;
  let originalTrustedPath: string | undefined;

  beforeEach(() => {
    originalQwenHome = process.env['QWEN_HOME'];
    originalTrustedPath = process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    delete process.env['QWEN_HOME'];
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  });

  afterEach(() => {
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    if (originalTrustedPath === undefined)
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    else process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = originalTrustedPath;
  });

  it('getUserSettingsPath() reflects QWEN_HOME set after module load', () => {
    const defaultPath = getUserSettingsPath();
    expect(defaultPath).toBe(path.join(homedir(), '.qwen', 'settings.json'));

    process.env['QWEN_HOME'] = '/tmp/qwen-lazy-test';
    expect(getUserSettingsPath()).toBe(
      path.join('/tmp/qwen-lazy-test', 'settings.json'),
    );
  });

  it('getUserSettingsDir() reflects QWEN_HOME set after module load', () => {
    expect(getUserSettingsDir()).toBe(path.join(homedir(), '.qwen'));

    process.env['QWEN_HOME'] = '/tmp/qwen-lazy-test';
    expect(getUserSettingsDir()).toBe(path.normalize('/tmp/qwen-lazy-test'));
  });

  // 【補足】trustedFolders.json も QWEN_HOME 配下に置かれる。信頼設定の保存先が設定ファイルと別の場所に
  // 固定されてしまうと、フォルダ信頼の判定が意図しないファイルを読むことになるため、同様に遅延評価を確認する。
  it('getTrustedFoldersPath() reflects QWEN_HOME set after module load', () => {
    expect(getTrustedFoldersPath()).toBe(
      path.join(homedir(), '.qwen', 'trustedFolders.json'),
    );

    process.env['QWEN_HOME'] = '/tmp/qwen-lazy-test';
    expect(getTrustedFoldersPath()).toBe(
      path.join('/tmp/qwen-lazy-test', 'trustedFolders.json'),
    );
  });
});
