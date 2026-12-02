/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { start_sandbox } from './sandbox.js';

// 【補足】このファイルの役割: 廃止された「CLI 全体を bwrap（bubblewrap）で包む」サンドボックス起動について、
// start_sandbox()（packages/cli/src/serve/sandbox.ts）が副作用（ホスト側ファイルの作成・変更）を起こす前に
// 拒否することを確認する回帰テスト。
// start_sandbox() は config.command === 'bwrap' のとき冒頭で FatalSandboxError（BWRAP_MIGRATION_MESSAGE、
// 移行先の設定 `tools.executionSandbox` を案内する文言）を投げる。関連: sandbox-bwrap.test.ts。

// 【補足】各テストで作る一時ディレクトリのパス。afterEach で再帰削除して後始末する。
let fixture: string | undefined;
afterEach(() => {
  if (fixture) fs.rmSync(fixture, { recursive: true, force: true });
});

// 【補足】廃止済み bwrap 起動が、状態ディレクトリ（QWEN_HOME）の用意などホスト上の準備処理を
// 一切行わずに失敗することを検証する。
describe('retired bwrap state grants', () => {
  // 【補足】既存ファイル（marker）の内容が保たれ、存在しない QWEN_HOME（absent-state）が作られないこと、
  // つまりディレクトリの中身が元のファイル 1 つのままであることを確認する。
  // 拒否より前に mkdir などが走ると、廃止機能のためにユーザー環境を汚してしまうため。
  it('rejects before creating or modifying host bootstrap files', async () => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-retired-bwrap-'));
    const marker = path.join(fixture, 'existing-config');
    fs.writeFileSync(marker, 'preserved');
    const state = path.join(fixture, 'absent-state');
    await expect(
      start_sandbox(
        { command: 'bwrap' },
        [],
        undefined,
        [process.execPath, '/installed/cli.js'],
        { QWEN_HOME: state },
      ),
    ).rejects.toThrow('tools.executionSandbox');
    expect(fs.readFileSync(marker, 'utf8')).toBe('preserved');
    expect(fs.readdirSync(fixture)).toEqual(['existing-config']);
  });
});
