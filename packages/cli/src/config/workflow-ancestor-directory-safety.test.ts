/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isWorkflowAncestorDirectorySafe } from './workflow-ancestor-directory-safety.js';

// 【補足】このファイルの役割: isWorkflowAncestorDirectorySafe()（workflow-ancestor-directory-safety.ts）の単体テスト。
// 保存済みワークフロー（<dir>/.qwen/workflows/*.js のスクリプト）は、作業ディレクトリの祖先ディレクトリ
// （モノレポのルートなど）からも読み込まれる。フォルダ信頼機能が無効のとき、trustedFolders.ts の
// createLocalWorkflowAncestorTrustProvider() はこの関数で「その祖先から読み込んでよいか」を判定する。
// 判定基準: <dir>、<dir>/.qwen、<dir>/.qwen/workflows のいずれかが誰でも書き込める（world-writable、
// モード 0o002 ビットが立っている。例: /tmp 配下）なら危険とみなし false。他のユーザーが悪意あるスクリプトを
// 置ける場所から、エージェントがコードを読み込んで実行してしまうのを防ぐため。
// .qwen や workflows が存在しないのは正常（true）だが、祖先ディレクトリ自体が無い・権限エラーは false（安全側）。
// Windows ではモードビットが ACL を表さないため判定せず true を返す。

// 【補足】statSync だけを「本物を呼ぶ vi.fn()」に包み、呼び出しの監視や特定パスでのエラー注入をできるようにする。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

describe('workflow ancestor directory safety', () => {
  let directory: string;

  beforeEach(() => {
    vi.mocked(fs.statSync).mockReset();
    directory = fs.mkdtempSync(path.join(tmpdir(), 'qwen-ancestor-safety-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('accepts missing optional workflow directories', () => {
    expect(isWorkflowAncestorDirectorySafe(directory)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a missing ancestor directory',
    () => {
      expect(
        isWorkflowAncestorDirectorySafe(path.join(directory, 'missing')),
      ).toBe(false);
    },
  );

  // 【補足】3 つの階層それぞれを 0o777（誰でも書き込み可）にして、どれか 1 つでも危険なら拒否されることを確認する。
  // skipIf(win32) は Windows では POSIX のパーミッションを検証できないためスキップする指定。
  it
    .skipIf(process.platform === 'win32')
    .each(['', '.qwen', path.join('.qwen', 'workflows')])(
    'rejects world-writable %s',
    (component) => {
      fs.mkdirSync(path.join(directory, '.qwen', 'workflows'), {
        recursive: true,
      });
      const unsafe = path.join(directory, component);
      fs.chmodSync(unsafe, 0o777);
      try {
        expect(isWorkflowAncestorDirectorySafe(directory)).toBe(false);
      } finally {
        fs.chmodSync(unsafe, 0o755);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects unexpected optional-directory stat failures',
    async () => {
      const { statSync } =
        await vi.importActual<typeof import('node:fs')>('node:fs');
      vi.mocked(fs.statSync).mockImplementation((location, ...args) => {
        if (String(location) === path.join(directory, '.qwen')) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return statSync(location, ...args);
      });
      expect(isWorkflowAncestorDirectorySafe(directory)).toBe(false);
    },
  );

  it('does not interpret POSIX mode bits as Windows ACLs', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(isWorkflowAncestorDirectorySafe(directory)).toBe(true);
      expect(fs.statSync).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
