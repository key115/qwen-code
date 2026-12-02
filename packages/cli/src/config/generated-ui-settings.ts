/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BundledGeneratedUiConfig } from '@qwen-code/qwen-code-core/config/generated-ui.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';

export function prepareBundledGeneratedUi(
  value: unknown,
  supported: boolean,
): BundledGeneratedUiConfig {
  // On by default; only an explicit `false` (or an invalid value) turns it off.
  //
  // 日本語
  // 既定で有効。明示的な `false` または不正な値を指定した場合だけ無効にする。
  if (value !== undefined && value !== true) return { enabled: false };
  const requested = value === true ? { explicit: true } : {};
  if (!supported) {
    return {
      enabled: true,
      unavailableReason: 'unsupported-runtime',
      ...requested,
    };
  }
  let directory = resolveBundleDir(import.meta.url);
  let assetsDir = join(directory, 'generated-ui');
  let entry = 'main.js';
  if (!existsSync(assetsDir)) {
    while (dirname(directory) !== directory) {
      if (
        existsSync(
          join(directory, 'integrations', 'generated-ui', 'package.json'),
        ) &&
        existsSync(join(directory, 'scripts', 'copy_bundle_assets.js'))
      ) {
        const productAssets = join(directory, 'dist', 'generated-ui');
        if (existsSync(productAssets)) {
          assetsDir = productAssets;
        } else {
          assetsDir = join(directory, 'integrations', 'generated-ui', 'dist');
          entry = 'bundled-main.js';
        }
        break;
      }
      directory = dirname(directory);
    }
  }
  const required = [
    entry,
    'app.html',
    join('skills', 'generated-ui', 'SKILL.md'),
    'THIRD_PARTY_NOTICES.txt',
  ];
  if (
    !required.every((file) => {
      try {
        return statSync(join(assetsDir, file)).isFile();
      } catch {
        return false;
      }
    })
  ) {
    return { enabled: true, unavailableReason: 'assets-missing', ...requested };
  }
  return {
    enabled: true,
    ...requested,
    skillsDir: join(assetsDir, 'skills'),
    server: {
      command: process.execPath,
      args: [join(assetsDir, entry)],
      includeTools: ['generated_ui_show'],
      trust: false,
      // Declared up front: the model should see the view as an option when it
      // decides how to answer, not only after searching for deferred tools.
      //
      // 日本語
      // 最初から宣言する。モデルが回答方法を決める時点でビューを選べるようにするため。
      // 後回しになっているツールの検索後にしか見えない状態を避ける。
      alwaysLoadTools: true,
      // When the CLI itself is the Electron binary launched by an IDE
      // companion, the ACP launch scrubs ELECTRON_RUN_AS_NODE from the
      // inherited environment (#16063): without it this child starts the
      // VS Code GUI, which opens the entry file in an editor.
      //
      // 日本語
      // IDE のコンパニオンが Electron バイナリーとして CLI を起動した場合、
      // ACP の起動処理は継承した環境から ELECTRON_RUN_AS_NODE を除去する（#16063）。
      // この変数を除去した環境で子を起動すると、そのままでは VS Code の GUI が起動し、
      // エントリーファイルがエディターで開いてしまう。
      ...(process.versions['electron']
        ? { env: { ELECTRON_RUN_AS_NODE: '1' } }
        : {}),
    },
  };
}
