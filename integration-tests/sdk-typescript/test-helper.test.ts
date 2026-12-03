/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SDKTestHelper } from './test-helper.js';

// 【補足】このファイルの役割: test-helper.ts の SDKTestHelper.setup() が書き出す .qwen/settings.json の
// memory 欄を検証する単体テスト（モデルや CLI は起動しない）。
// managed auto-memory は有効だとターンごとに追加のモデル呼び出しが走り E2E が遅くなるため、既定で無効にしている
// （既定値は integration-tests/e2e-memory-defaults.ts）。その既定と「キー単位のマージ」が壊れていないかを確かめる。

// 【補足】setup() が生成する settings.json の memory 設定に関するテストグループ。
describe('SDKTestHelper settings file', () => {
  let helper: SDKTestHelper;

  afterEach(async () => {
    await helper?.cleanup();
  });

  // 【補足】オプション未指定なら、managed auto-memory と auto-dream の両方が false で書き出されることを確認する。
  it('disables managed auto-memory by default', async () => {
    helper = new SDKTestHelper();
    const dir = await helper.setup('sdk managed memory default off');

    const written = JSON.parse(
      await readFile(join(dir, '.qwen', 'settings.json'), 'utf-8'),
    ) as { memory?: Record<string, unknown> };
    expect(written.memory).toEqual({
      enableManagedAutoMemory: false,
      enableManagedAutoDream: false,
    });
  });

  // 【補足】settings で 1 つのキーだけ true にしても、もう一方（enableManagedAutoDream）は既定の false のまま
  // 残ることを確認する。memory オブジェクトが丸ごと置き換わるとこの値が消えてしまうため、その回帰を防ぐ。
  it('lets a suite opt back in via settings', async () => {
    helper = new SDKTestHelper();
    const dir = await helper.setup('sdk managed memory opted back in', {
      settings: { memory: { enableManagedAutoMemory: true } },
    });

    const written = JSON.parse(
      await readFile(join(dir, '.qwen', 'settings.json'), 'utf-8'),
    ) as { memory?: Record<string, unknown> };
    expect(written.memory).toEqual({
      enableManagedAutoMemory: true,
      enableManagedAutoDream: false,
    });
  });
});
