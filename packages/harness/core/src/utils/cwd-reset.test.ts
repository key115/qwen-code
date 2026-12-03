/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: cwd-reset.ts の単体テスト。
// シェルツール（tools/shell.ts, tools/powerShell.ts）は、LLM が実行した cd コマンドで作業ディレクトリ（CWD）が
// ワークスペースの外へ移動した場合、元の CWD（originalCwd）へ戻し、その旨を stderr に追記してモデルに知らせる。
// ワークスペース外で勝手にファイル操作が続くのを防ぐ安全策。
// - stdErrAppendShellResetMessage: stderr 末尾に「Shell cwd was reset to ...」を追記する
// - resetCwdIfOutsideWorkspace: CWD がワークスペース外ならリセットして true を返す
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { realpathSync } from 'node:fs';
import { WorkspaceContext } from './workspaceContext.js';
import {
  getCwd,
  getOriginalCwd,
  setCwd,
  resetForTest,
  runWithCwdContext,
} from './Shell.js';
import {
  resetCwdIfOutsideWorkspace,
  stdErrAppendShellResetMessage,
} from './cwd-reset.js';

// 【補足】resetForTest で Shell.ts のモジュール内状態（CWD・originalCwd）を初期化してから検証する。
// stderr が空でも既存の内容があっても、末尾を trim したうえで改行＋通知文を足すことを確認する。
describe('stdErrAppendShellResetMessage', () => {
  beforeEach(() => {
    resetForTest('/tmp');
  });

  it('appends reset notice with originalCwd to empty stderr', () => {
    const out = stdErrAppendShellResetMessage('');
    expect(out).toBe(`\nShell cwd was reset to ${getOriginalCwd()}`);
  });

  it('appends reset notice to existing stderr (trimmed)', () => {
    const out = stdErrAppendShellResetMessage('warning: foo\n');
    expect(out).toBe(
      `warning: foo\nShell cwd was reset to ${getOriginalCwd()}`,
    );
  });
});

// 【補足】一時ディレクトリ 2 つ（ワークスペース本体 tmpRoot と、その外側 outsideDir）を作って検証する。
// realpathSync で実パスに正規化するのは、macOS の /tmp → /private/tmp のようなシンボリックリンクで比較がずれるのを防ぐため。
describe('resetCwdIfOutsideWorkspace', () => {
  let tmpRoot: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpRoot = realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-reset-')),
    );
    outsideDir = realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')),
    );
    resetForTest(tmpRoot);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  // 【補足】CWD が originalCwd のままなら、ファイルシステムを調べずに即 false を返す（高速経路）。
  it('returns false and does not reset when CWD === originalCwd (fast path)', () => {
    const ws = new WorkspaceContext(tmpRoot, []);
    const before = getCwd();
    const reset = resetCwdIfOutsideWorkspace(ws);
    expect(reset).toBe(false);
    expect(getCwd()).toBe(before);
  });

  // 【補足】ワークスペース配下のサブディレクトリにいる場合はリセットしない。
  it('returns false and does not reset when CWD is within workspace', () => {
    const ws = new WorkspaceContext(tmpRoot, []);
    const subdir = realpathSync(fs.mkdtempSync(path.join(tmpRoot, 'sub-')));
    setCwd(subdir);
    const reset = resetCwdIfOutsideWorkspace(ws);
    expect(reset).toBe(false);
    expect(getCwd()).toBe(subdir);
  });

  // 【補足】ワークスペース外なら originalCwd に戻し、CWD 変更通知コールバック（onCwdChanged）が 旧→新 で 1 回だけ呼ばれることを確認する。
  // runWithCwdContext は AsyncLocalStorage を使い、CWD の状態をこの呼び出しの中だけに閉じ込めて実行する（Java の ThreadLocal に近い）。
  it('returns true and resets CWD when outside workspace', () => {
    const ws = new WorkspaceContext(tmpRoot, []);
    const onCwdChanged = vi.fn();
    runWithCwdContext(
      { cwd: outsideDir, originalCwd: tmpRoot, onCwdChanged },
      () => {
        const reset = resetCwdIfOutsideWorkspace(ws);
        expect(reset).toBe(true);
        expect(getCwd()).toBe(tmpRoot);
      },
    );
    expect(onCwdChanged).toHaveBeenCalledExactlyOnceWith(outsideDir, tmpRoot);
  });

  // 【補足】WorkspaceContext に追加ディレクトリとして登録されていれば、そこも「ワークスペース内」とみなす。
  it('honors additional workspace directories', () => {
    const ws = new WorkspaceContext(tmpRoot, [outsideDir]);
    setCwd(outsideDir);
    const reset = resetCwdIfOutsideWorkspace(ws);
    expect(reset).toBe(false);
    expect(getCwd()).toBe(outsideDir);
  });
});
