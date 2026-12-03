/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: runManagedExtensionShell（managed-extension-shell.ts）の単体テスト。
// 拡張機能のシェルコマンドを ManagedExtensionProcessOwners（managed-extension-process.ts）経由で起動し、
// 出力を LLM 向けの ToolResult に変換する処理について、主に次の点を確認する。
// - 子プロセスが「引き渡し前に」既に終了していても待ち続けない（ハングしない）
// - 引き渡し前に先読み（preread）された出力が失われない
// - 先読みバッファの溢れ（overflow）が「切り詰め」として報告される
// - macOS（darwin）限定の実プロセステスト: 環境変数の受け渡しと、停止が証明できない場合のエラー
// 前半の 3 テストは owners をモック（start/stop だけを持つオブジェクトを as unknown as でキャスト）にして、
// 実際のプロセスグループ管理を使わずにタイミング依存の分岐だけを再現している。
// 【補足】`as unknown as X` は TypeScript で型を強制変換する書き方（Java のキャストに近いが、実行時チェックはない）。
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import { ManagedExtensionProcessOwners } from './managed-extension-process.js';
import { runManagedExtensionShell } from './managed-extension-shell.js';
import { ManagedExtensionExecutionUnknownError } from './managed-extension-error.js';

// 【補足】検証内容: owners.start() が返る時点で子プロセスが既に 'close' 済みでも、
// 'close' イベントを待ってハングしないこと。'close' はもう発火しないので、待つと永久に終わらない。
// 子プロセスは空スクリプト（--eval ''）の Node で、await once(child, 'close') で終了を確定させてから渡す。
it('does not wait for a close emitted before the owner start returns', async () => {
  const child = spawn(process.execPath, ['--eval', ''], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  await once(child, 'close');
  const owners = {
    start: vi.fn(async () => ({ ownerId: 'extension-closed', child })),
    stop: vi.fn(async () => ({
      ownerId: 'extension-closed',
      sessionId: 'root',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'stopped' as const,
    })),
  } as unknown as ManagedExtensionProcessOwners;
  await expect(
    runManagedExtensionShell(owners, {
      sessionId: 'root',
      configRevision: 1,
      command: 'printf already-closed',
      cwd: process.cwd(),
      environment: {},
      signal: new AbortController().signal,
    }),
  ).resolves.toMatchObject({ llmContent: '' });
  expect(owners.start).toHaveBeenCalledTimes(1);
});

// 【補足】検証内容: 引き渡し前に終了したプロセスの出力が preread（owners が起動直後から先読みしたバッファ）
// 経由で結果に含まれること。stdout/stderr の両方が llmContent に入り、capture（生出力の記録先）にも
// 順番どおり書かれ、finish('stdout'|'stderr', true) で正常完了として封印されることを確認する。
// detachPreread は先読みリスナーを外す関数で、1 回だけ呼ばれる必要がある（二重に読まないため）。
it('accounts for output emitted before an already-closed child is handed off', async () => {
  const child = spawn(
    process.execPath,
    [
      '--eval',
      "process.stdout.write('stdout-sentinel'); process.stderr.write('stderr-sentinel')",
    ],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
  );
  await once(child, 'close');
  const detachPreread = vi.fn();
  const owners = {
    start: vi.fn(async () => ({
      ownerId: 'extension-closed',
      child,
      preread: {
        stdout: [Buffer.from('stdout-sentinel')],
        stderr: [Buffer.from('stderr-sentinel')],
      },
      detachPreread,
    })),
    stop: vi.fn(async () => ({
      ownerId: 'extension-closed',
      sessionId: 'root',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'stopped' as const,
    })),
  } as unknown as ManagedExtensionProcessOwners;
  const write = vi.fn(
    async (_stream: 'stdout' | 'stderr', _chunk: Buffer) => {},
  );
  const capture = {
    write,
    finish: vi.fn(async () => {}),
    setStarted: vi.fn(),
    setProcessResult: vi.fn(),
  };
  const result = await runManagedExtensionShell(owners, {
    sessionId: 'root',
    configRevision: 1,
    command: 'printf sentinels',
    cwd: process.cwd(),
    environment: {},
    signal: new AbortController().signal,
    capture,
  });
  // The pre-handoff bytes must survive even though the streams closed before
  // the live listeners were installed; empty output here is silent data loss.
  // 日本語
  // 引き渡し前のバイト列は、ライブのリスナーが付く前にストリームが閉じていても失われてはならない。
  // ここで出力が空になるのは、エラーにもならない「静かなデータ消失」である。
  expect(result.llmContent).toContain('stdout-sentinel');
  expect(result.llmContent).toContain('stderr-sentinel');
  expect(detachPreread).toHaveBeenCalledTimes(1);
  expect(
    Buffer.concat(write.mock.calls.map((call) => call[1])).toString(),
  ).toBe('stdout-sentinelstderr-sentinel');
  expect(capture.finish).toHaveBeenCalledWith('stdout', true);
  expect(capture.finish).toHaveBeenCalledWith('stderr', true);
});

// 【補足】検証内容: preread.overflow=true（先読み中に上限を超えて捨てたバイトがある）場合、
// 結果は完全な成功ではなく「[Output truncated]（出力切り詰め）」付きとして報告され、
// capture.setProcessResult にも outputCaptureLimitExceeded: true が渡ること。
it('reports preread overflow as a truncated result, not a complete success', async () => {
  const child = spawn(process.execPath, ['--eval', ''], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  await once(child, 'close');
  const owners = {
    start: vi.fn(async () => ({
      ownerId: 'extension-overflow',
      child,
      preread: {
        stdout: [Buffer.from('retained-prefix')],
        stderr: [],
        overflow: true,
      },
      detachPreread: vi.fn(),
    })),
    stop: vi.fn(async () => ({
      ownerId: 'extension-overflow',
      sessionId: 'root',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'stopped' as const,
    })),
  } as unknown as ManagedExtensionProcessOwners;
  const capture = {
    write: vi.fn(async (_stream: 'stdout' | 'stderr', _chunk: Buffer) => {}),
    finish: vi.fn(async () => {}),
    setStarted: vi.fn(),
    setProcessResult: vi.fn(),
  };
  const result = await runManagedExtensionShell(owners, {
    sessionId: 'root',
    configRevision: 1,
    command: 'printf overflow',
    cwd: process.cwd(),
    environment: {},
    signal: new AbortController().signal,
    capture,
  });
  // The overflow flag must fold into the result: bytes dropped past the budget
  // are reported as truncated, not as a complete success.
  // 日本語
  // overflow フラグは結果に反映させる必要がある。予算（上限）を超えて捨てたバイトは
  // 「完全な成功」ではなく「切り詰めあり」として報告する。
  expect(result.llmContent).toContain('[Output truncated]');
  expect(capture.setProcessResult).toHaveBeenCalledWith(
    expect.objectContaining({ outputCaptureLimitExceeded: true }),
  );
});

// 【補足】ここから下の 2 テストは実際に /bin/sh を起動し、プロセスグループ管理を使うため macOS 限定
// （it.skipIf で他 OS ではスキップ）。ManagedRuntimeLedger はプロセスの所有記録を JSON ファイルに残す台帳で、
// ワーカー再起動後も孤児プロセスを片付けられるようにするためのもの。
// 検証内容: prereadOutput: true で起動すると、コマンドが即終了しても出力が preread に溜まっていること。
it.skipIf(process.platform !== 'darwin')(
  'buffers command output from spawn so a fast exit cannot discard it',
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'extension-preread-'),
    );
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(directory, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        incarnation: 'test',
        startedAt: Date.now(),
        groupOwned: false,
      },
    });
    const owners = new ManagedExtensionProcessOwners(
      'developer-process-group',
      { ledger, directory: path.join(directory, 'owners') },
    );
    try {
      const { child, preread, detachPreread } = await owners.start({
        sessionId: 'root',
        configRevision: 1,
        executable: '/bin/sh',
        args: ['-c', 'printf stdout-sentinel; printf stderr-sentinel >&2'],
        cwd: directory,
        env: { PATH: '/usr/bin:/bin' },
        prereadOutput: true,
      });
      await once(child, 'close');
      expect(Buffer.concat(preread!.stdout).toString()).toBe('stdout-sentinel');
      expect(Buffer.concat(preread!.stderr).toString()).toBe('stderr-sentinel');
      detachPreread!();
    } finally {
      await owners.stopAll();
      await fs.rm(directory, { force: true, recursive: true });
    }
  },
);

// 【補足】検証内容:
// 1. environment に渡した環境変数（EXT_TEST_TOKEN）だけが子プロセスに見え、その値が出力・capture に一致する
// 2. 実行後にセッション 'root' の生存プロセスが残っていない（hasLiveSessionOwners が false）
// 3. owners.stop() が 'outcome_unknown'（停止を証明できない）を返すと、ManagedExtensionExecutionUnknownError
//    で失敗し、capture.finish は呼ばれない（結果不明のまま「完了」として封印しない）
it.skipIf(process.platform !== 'darwin')(
  'runs with exact private environment and seals capture after registered group stop',
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'extension-shell-'),
    );
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(directory, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        incarnation: 'test',
        startedAt: Date.now(),
        groupOwned: false,
      },
    });
    const owners = new ManagedExtensionProcessOwners(
      'developer-process-group',
      { ledger, directory: path.join(directory, 'owners') },
    );
    const write = vi.fn(
      async (_stream: 'stdout' | 'stderr', _chunk: Buffer) => {},
    );
    const capture = {
      write,
      finish: vi.fn(async () => {}),
      setStarted: vi.fn(),
      setProcessResult: vi.fn(),
    };
    try {
      const result = await runManagedExtensionShell(owners, {
        sessionId: 'root',
        configRevision: 1,
        command: 'printf "%s" "$EXT_TEST_TOKEN"',
        cwd: directory,
        environment: { EXT_TEST_TOKEN: 'private-value', PATH: '/usr/bin:/bin' },
        signal: new AbortController().signal,
        capture,
      });
      expect(result.llmContent).toBe('private-value');
      expect(
        Buffer.concat(
          write.mock.calls.map((call) => call[1] as Buffer),
        ).toString(),
      ).toBe('private-value');
      expect(capture.finish).toHaveBeenCalledWith('stdout', true);
      expect(await owners.hasLiveSessionOwners('root')).toBe(false);
      capture.finish.mockClear();
      // 【補足】vi.spyOn(...).mockResolvedValueOnce で stop() の次の 1 回だけ 'outcome_unknown' を返させ、
      // 停止が証明できないケースを再現する。finally で mockRestore して元の実装に戻す。
      const stop = vi.spyOn(owners, 'stop').mockResolvedValueOnce({
        ownerId: 'unproven',
        sessionId: 'root',
        configRevision: 1,
        mode: 'developer-process-group',
        scope: 'process_group',
        state: 'outcome_unknown',
      });
      try {
        await expect(
          runManagedExtensionShell(owners, {
            sessionId: 'root',
            configRevision: 1,
            command: 'printf unproven',
            cwd: directory,
            environment: { PATH: '/usr/bin:/bin' },
            signal: new AbortController().signal,
            capture,
          }),
        ).rejects.toBeInstanceOf(ManagedExtensionExecutionUnknownError);
        expect(capture.finish).not.toHaveBeenCalled();
      } finally {
        stop.mockRestore();
      }
    } finally {
      await owners.stopAll();
      await fs.rm(directory, { force: true, recursive: true });
    }
  },
);
