/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { normalizeProjectRoot } from './approval-project-root.js';
import {
  HOOK_APPROVALS_FILENAME,
  loadHookApprovals,
} from './hook-approvals.js';

// 【補足】このファイルの役割: approval-project-root.ts の normalizeProjectRoot() と、それを使う
// フック承認ストア（hook-approvals.ts の loadHookApprovals()）の単体テスト。
// Windows ではパスの大文字小文字を区別しないが、CLI は `D:\project`、VS Code 連携は `d:\project` と
// 異なる表記でプロジェクトルートを渡してくる。正規化しないと、一度承認したフックが別表記では
// 「未承認」に見えてしまい、再承認を求められる。それを防げているかを検証する。
// 【補足】OS 判定をテストから切り替えるため、node:os の platform() だけを部分モックする。
// vi.hoisted() で作った値は vi.mock() のファクトリ（ファイル先頭に巻き上げられて実行される）からも参照できる。
const platform = vi.hoisted(() => ({ value: 'linux' as NodeJS.Platform }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, platform: () => platform.value };
});

// 【補足】win32 のときだけ小文字化（case folding）し、Linux / macOS ではそのまま返すことを確認する。
// `as const` は配列要素をリテラル型のタプルとして扱わせ、os 引数を NodeJS.Platform として受け取れるようにする。
describe('normalizeProjectRoot', () => {
  afterEach(() => {
    platform.value = 'linux';
  });

  it.each([
    ['win32', true],
    ['linux', false],
    ['darwin', false],
  ] as const)('on %s folds case: %s', (os, folds) => {
    platform.value = os;
    const root = path.resolve('/Work/Repo');
    expect(normalizeProjectRoot(root)).toBe(folds ? root.toLowerCase() : root);
  });
});

// 【補足】一時ディレクトリに承認ファイルを作り、環境変数 QWEN_CODE_HOOK_APPROVALS_PATH で保存先を差し替える
// （vi.stubEnv は afterEach の vi.unstubAllEnvs で元に戻す）。ユーザーの実ファイルを汚さないための準備。
describe('hook approvals across project-root casing', () => {
  let dir: string;
  const hooks = {
    SessionStart: [{ hooks: [{ type: 'command', command: './setup.sh' }] }],
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-root-'));
    vi.stubEnv(
      'QWEN_CODE_HOOK_APPROVALS_PATH',
      path.join(dir, HOOK_APPROVALS_FILENAME),
    );
  });

  afterEach(() => {
    platform.value = 'linux';
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['win32', 'approved'],
    ['linux', 'pending'],
  ] as const)(
    // 【補足】'D:\project' で承認を保存し、'd:\project' で読み戻す。win32 では同一プロジェクトとして 'approved'、
    // 大文字小文字を区別する Linux では別プロジェクト扱いで 'pending'（未決定）になることを確認する。
    'on %s, a decision keyed D:\\project reads back for d:\\project as %s',
    async (os, state) => {
      platform.value = os;
      const env = { files: {}, settings: null };
      await loadHookApprovals().setState(
        { root: 'D:\\project', hooks, resolved: hooks, env },
        'approved',
      );
      expect(
        loadHookApprovals().getState({
          root: 'd:\\project',
          hooks,
          resolved: hooks,
          env,
        }),
      ).toBe(state);
    },
  );
});
