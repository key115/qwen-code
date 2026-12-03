/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen extensions install / list / update / uninstall` サブコマンドを
// ビルド済み CLI に対して実行し、ローカルディレクトリからの拡張機能（extension）のインストールと更新、
// および Qoder 形式プラグイン（`.qoder-plugin/plugin.json`）のインストールが動くことを確かめる統合テスト。
// rig.runCommand() は CLI をサブコマンド付きで起動して標準出力を返す（../test-helper.ts）。
// インストール時の確認プロンプトには stdin で 'y' を送って同意する。
import { expect, test } from 'vitest';
import { TestRig } from '../test-helper.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 【補足】拡張機能のマニフェスト（qwen-extension.json）の初期版と、update 検証用の版上げ後の内容。
const extension = `{
  "name": "test-extension",
  "version": "0.0.1"
}`;

const extensionUpdate = `{
  "name": "test-extension",
  "version": "0.0.2"
}`;

// 【補足】手順: (1) 前回の残骸があればアンインストール → (2) ローカルディレクトリからインストール →
// (3) list に表示されることを確認 → (4) マニフェストのバージョンを 0.0.2 に書き換えて update →
// (5) 出力に新バージョンが出ることを確認 → (6) アンインストールして後始末。
test('installs a local extension, verifies a command, and updates it', async () => {
  const rig = new TestRig();
  await rig.setup('extension install test');
  // Install from a nested directory: the rig keeps QWEN_HOME inside the test
  // directory, and an install copies its source tree into that store, so
  // pointing it at the test root would copy the store into itself and fs.cp
  // rejects that with EINVAL.
  //
  // 日本語
  // ネストしたディレクトリからインストールする。rig は QWEN_HOME をテストディレクトリ内に置いており、
  // インストールはソースツリーをその保存先へコピーするため、テストのルートを指定すると保存先を
  // 自分自身の中へコピーすることになり、fs.cp が EINVAL で拒否する。
  const extensionDir = join(rig.testDir!, 'local-extension');
  mkdirSync(extensionDir, { recursive: true });
  const testServerPath = join(extensionDir, 'qwen-extension.json');
  writeFileSync(testServerPath, extension);
  try {
    await rig.runCommand(['extensions', 'uninstall', 'test-extension']);
  } catch {
    /* empty */
  }

  const result = await rig.runCommand(['extensions', 'install', extensionDir], {
    stdin: 'y\n',
  });
  expect(result).toContain('test-extension');

  const listResult = await rig.runCommand(['extensions', 'list']);
  expect(listResult).toContain('test-extension');
  writeFileSync(testServerPath, extensionUpdate);
  const updateResult = await rig.runCommand([
    'extensions',
    'update',
    `test-extension`,
  ]);
  expect(updateResult).toContain('0.0.2');

  await rig.runCommand(['extensions', 'uninstall', 'test-extension']);

  await rig.cleanup();
});

// 【補足】Qoder 形式のプラグイン（`.qoder-plugin/plugin.json` マニフェスト + skills/ 配下の SKILL.md 等）を
// 拡張機能としてインストールでき、list に表示されることを確認する。finally で必ずアンインストールと後始末を行う。
// 【推測】こちらはテストのルート（rig.testDir）を直接指定しているが、Qoder プラグインの変換インストールは
// ソースツリー全体をそのままコピーしないため、上のテストのような自己コピー問題が起きないと考えられる。
test('installs a local Qoder plugin', async () => {
  const rig = new TestRig();
  await rig.setup('qoder plugin install test');
  const manifestDir = join(rig.testDir!, '.qoder-plugin');
  mkdirSync(manifestDir, { recursive: true });
  writeFileSync(
    join(manifestDir, 'plugin.json'),
    JSON.stringify({ name: 'sample-qoder-plugin', version: '1.0.0' }),
  );
  writeFileSync(join(rig.testDir!, 'system-prompt.md'), '# System context');
  const skillDir = join(rig.testDir!, 'skills', 'sample-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: sample-skill\ndescription: Synthetic skill\n---\n',
  );

  try {
    await rig.runCommand(['extensions', 'uninstall', 'sample-qoder-plugin']);
  } catch {
    // The extension is not installed yet.
    // 日本語: 拡張機能はまだインストールされていない（その場合のエラーは無視する）。
  }
  try {
    const result = await rig.runCommand(
      ['extensions', 'install', rig.testDir!],
      { stdin: 'y\n' },
    );
    expect(result).toContain('sample-qoder-plugin');

    const listResult = await rig.runCommand(['extensions', 'list']);
    expect(listResult).toContain('sample-qoder-plugin');
  } finally {
    try {
      await rig.runCommand(['extensions', 'uninstall', 'sample-qoder-plugin']);
    } catch {
      // Installation may have failed before the extension was registered.
      // 日本語: 拡張機能が登録される前にインストールが失敗している可能性がある（その場合のエラーは無視する）。
    }
    await rig.cleanup();
  }
});
