/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: managed-extension-environment.ts の managedExtensionEnvironment() の単体テスト。
// 拡張機能プロセスへ渡す環境変数が、許可リスト（PATH・LANG 等）＋ HOME/USERPROFILE ＋ 拡張機能指定の値
// だけになり、デーモン側の秘密（トークン・他拡張の秘密・NODE_OPTIONS）が漏れないことを確認する。
import { expect, it } from 'vitest';
import { managedExtensionEnvironment } from './managed-extension-environment.js';

// 【補足】検証内容:
// 1. QWEN_MANAGED_TOKEN・OTHER_EXTENSION_SECRET・NODE_OPTIONS（任意コードを preload できて危険）は落とされる。
// 2. HOME / USERPROFILE は第 2 引数のセッション用ディレクトリに差し替わり、操作者の実 HOME は見せない。
// 3. 選択された拡張機能の設定値（第 3 引数）はそのまま含まれる。
// 4. 最後の expect で、入力オブジェクト inherited 自体は書き換えられていない（副作用がない）ことを確認。
it('inherits only execution essentials and the selected extension settings', () => {
  const inherited = {
    PATH: '/bin',
    HOME: '/private/operator',
    LANG: 'en_US.UTF-8',
    QWEN_MANAGED_TOKEN: 'runtime-token',
    OTHER_EXTENSION_SECRET: 'other-secret',
    NODE_OPTIONS: '--require /private/preload.js',
  };
  expect(
    managedExtensionEnvironment(inherited, '/workspace/session', {
      SELECTED_SECRET: 'selected',
      QWEN_EXTENSION_ROOT: '/private/package',
    }),
  ).toEqual({
    PATH: '/bin',
    LANG: 'en_US.UTF-8',
    HOME: '/workspace/session',
    USERPROFILE: '/workspace/session',
    SELECTED_SECRET: 'selected',
    QWEN_EXTENSION_ROOT: '/private/package',
  });
  expect(inherited.HOME).toBe('/private/operator');
});
