/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedToolResultPayload } from './managed-runtime-tool-executor.js';
import {
  ManagedExtensionCommandRuntime,
  type ManagedExtensionCommand,
  type ManagedExtensionCommandDependencies,
} from './managed-extension-command-runtime.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';

// 【補足】このファイルの役割: managed-extension-command-runtime.ts の ManagedExtensionCommandRuntime の単体テスト。
// 拡張機能コマンド（シェル/read_file）をコントロールプレーンから「高々 1 回（at-most-once）」実行する仕組みを検証する。
// 主な観点:
// - 結果は受領証（receipt）JSON に永続化してから 'settled' として見せる。再起動後も再実行しない。
// - ネイティブ側の実行記録（ジャーナル）の解放（acknowledge）は、settled の受領証が書けた後だけ。
// - 別プロセスで開始された実行は 'outcome_unknown' として扱い、再ディスパッチしない。
// - 所有者違い・期限切れの許可証（grant）・status 要求では実行を作らない。
// 実行器（execute 等）は vi.fn() のダミーで、実際のツールは動かさない。

// 【補足】atomicWriteJSON（受領証の書き込みに使う）を「本物を呼ぶ spy」に差し替える。
// 通常は本物どおり動き、特定のテスト（R2-6）でだけ mockImplementation で書き込み失敗を注入する。
vi.mock(
  '@qwen-code/qwen-code-core/utils/atomicFileWrite.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/atomicFileWrite.js')
      >();
    return { ...actual, atomicWriteJSON: vi.fn(actual.atomicWriteJSON) };
  },
);

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-command-'));
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

// 【補足】テスト用のコマンド操作（execute）を作る。grant は操作許可証（OperationGrant）で、
// ownerId 'runtime-session' のセッションだけが、60 秒以内に、execute/status/cancel を行えることを表す。
function operation(): ManagedExtensionCommand {
  const operationId = `command-step-${'a'.repeat(64)}`;
  return {
    kind: 'extension-command',
    operationId,
    action: 'execute',
    toolName: 'shell',
    input: { command: 'echo hello' },
    revision: 1,
    extensionId: 'ext_00000000-0000-4000-8000-000000000001',
    grant: {
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: 'harness',
      },
      operationId,
      domain: 'tool_stage',
      operationRevision: 2,
      ownerId: 'runtime-session',
      workspaceGeneration: '1',
      resourceScope: {
        recordRef: {
          resourceId: 'record',
          kind: 'managed-tool_stage',
          schemaVersion: 1,
          byteLength: 2,
          digest: 'b'.repeat(64),
        },
        phases: ['execute', 'status', 'cancel'],
      },
      leaseDurationMs: 60_000,
      expiresAt: Date.now() + 60_000,
    },
  };
}

// 【補足】ランタイムの外部依存のダミー。受領証は一時ディレクトリに保存され、execute は即座に成功結果を返す。
// 同じ deps で new し直すと「同じディスクを見る別プロセス（再起動後）」を模擬できる。
function dependencies(): ManagedExtensionCommandDependencies {
  return {
    directory,
    tenantId: 'tenant',
    workspaceId: 'workspace',
    workspaceGeneration: '1',
    prepareInput: vi.fn(async (_id, command) => command.input),
    execute: vi.fn(
      async (): Promise<ManagedToolResultPayload> => ({
        executionStatus: 'success',
        responseParts: [{ text: 'hello' }],
      }),
    ),
    acknowledge: vi.fn(),
    cancel: vi.fn(),
  };
}

describe('Managed extension command durable execution', () => {
  // 【補足】execute → 'running'、status をポーリング（vi.waitFor）して 'settled' になることを確認した後、
  // 新しいインスタンス（再起動相当）に同じ execute を送っても受領証から 'settled' を返し、
  // execute は 1 回しか呼ばれないことを検証（レスポンスが失われて再送されても二重実行しない）。
  // 最後に、同じ操作 ID で入力内容が違う要求は fingerprint 不一致で 'identity' エラーになることを確認。
  it('persists a result before exposing settlement and never repeats a lost response', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionCommandRuntime(deps);
    const command = operation();
    expect(await runtime.control('runtime-session', command)).toMatchObject({
      state: 'running',
    });
    await vi.waitFor(async () => {
      expect(
        await runtime.control('runtime-session', {
          ...command,
          action: 'status',
        }),
      ).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'success' },
      });
    });
    const restarted = new ManagedExtensionCommandRuntime(deps);
    expect(await restarted.control('runtime-session', command)).toMatchObject({
      state: 'settled',
    });
    expect(deps.execute).toHaveBeenCalledTimes(1);
    await expect(
      restarted.control('runtime-session', {
        ...command,
        input: { command: 'touch other' },
      }),
    ).rejects.toThrow('identity');
  });

  // 【補足】execute を手動で完了させる Promise（finish）にして、完了前は acknowledge されず、
  // 完了して受領証が settled になった後に 1 回だけ、正しい参照（sessionId / callId / promptId）で
  // acknowledge されることを検証。`let finish!:` の `!` は「後で必ず代入される」と型検査器に伝える確定代入アサーション。
  it('acknowledges the native invocation only after its durable receipt settles', async () => {
    const deps = dependencies();
    let finish!: (value: ManagedToolResultPayload) => void;
    vi.mocked(deps.execute).mockImplementation(
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const runtime = new ManagedExtensionCommandRuntime(deps);
    const command = operation();
    await runtime.control('runtime-session', command);
    await vi.waitFor(() => expect(deps.execute).toHaveBeenCalledTimes(1));
    expect(deps.acknowledge).not.toHaveBeenCalled();
    finish({ executionStatus: 'success', responseParts: [{ text: 'hello' }] });
    await vi.waitFor(async () =>
      expect(
        await runtime.control('runtime-session', {
          ...command,
          action: 'status',
        }),
      ).toMatchObject({ state: 'settled' }),
    );
    expect(deps.acknowledge).toHaveBeenCalledTimes(1);
    expect(deps.acknowledge).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'runtime-session',
        callId: command.operationId,
        promptId: `extension-command:${command.operationId}`,
      }),
    );
  });

  it('never acknowledges a native entry whose durable receipt write is lost (R2-6)', async () => {
    const deps = dependencies();
    const writeMock = vi.mocked(atomicWriteJSON);
    writeMock.mockClear();
    // The running receipt lands, but the settled receipt write is lost. The
    // native entry must stay unacknowledged: acknowledging it would free the
    // journal entry while no durable receipt owns the outcome.
    //
    // 日本語
    // running の受領証は書けるが、settled の受領証の書き込みは失われる状況を作る。このときネイティブ側の
    // 実行記録は未解放（acknowledge しない）のままでなければならない。解放してしまうと、結果を保持する
    // 永続的な受領証がどこにも無いのにジャーナルの記録だけが消え、結果が失われる。
    // 【補足】書き込みは 2 回（running → settled）試みられることを待ってから、acknowledge が呼ばれていないことを確認する。
    writeMock.mockImplementation(async (file, data) => {
      if ((data as { state?: string }).state === 'settled')
        throw new Error('receipt write lost');
      await fs.writeFile(file, JSON.stringify(data));
    });
    try {
      const runtime = new ManagedExtensionCommandRuntime(deps);
      const command = operation();
      await runtime.control('runtime-session', command);
      await vi.waitFor(() => expect(deps.execute).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(writeMock).toHaveBeenCalledTimes(2));
      expect(deps.acknowledge).not.toHaveBeenCalled();
    } finally {
      writeMock.mockRestore();
    }
  });

  // 【補足】original で実行中（未完了）のまま、別インスタンス replacement（再起動後のプロセス相当）に
  // 同じ execute や cancel を送っても、'outcome_unknown' を返すだけで再実行しないことを検証。
  // ディスクには running の受領証しかなく、実際に実行されたか分からないため、安全側に倒して二重実行を避ける。
  it('holds a surviving intent on restart and refuses to redispatch it', async () => {
    const deps = dependencies();
    let finish!: (value: ManagedToolResultPayload) => void;
    vi.mocked(deps.execute).mockImplementation(
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const original = new ManagedExtensionCommandRuntime(deps);
    const command = operation();
    await original.control('runtime-session', command);
    await vi.waitFor(() => expect(deps.execute).toHaveBeenCalledTimes(1));
    const replacement = new ManagedExtensionCommandRuntime(deps);
    expect(await replacement.control('runtime-session', command)).toMatchObject(
      { state: 'outcome_unknown' },
    );
    expect(
      await replacement.control('runtime-session', {
        ...command,
        action: 'cancel',
      }),
    ).toMatchObject({ state: 'outcome_unknown' });
    expect(deps.execute).toHaveBeenCalledTimes(1);
    finish({ executionStatus: 'success', responseParts: [] });
    await vi.waitFor(async () =>
      expect(
        await original.control('runtime-session', {
          ...command,
          action: 'status',
        }),
      ).toMatchObject({ state: 'settled' }),
    );
  });

  // 【補足】status 要求は実行を開始しない（未知の操作は outcome_unknown）、所有者違いは 'owner' エラー、
  // 期限切れの grant は拒否、のいずれでも execute が呼ばれず、受領証ファイルも作られないことを検証。
  it('never creates an execution during status or under another owner or expired grant', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionCommandRuntime(deps);
    const command = operation();
    expect(
      await runtime.control('runtime-session', {
        ...command,
        action: 'status',
      }),
    ).toMatchObject({ state: 'outcome_unknown' });
    await expect(runtime.control('other', command)).rejects.toThrow('owner');
    await expect(
      runtime.control('runtime-session', {
        ...command,
        grant: { ...command.grant, expiresAt: Date.now() - 1 },
      }),
    ).rejects.toThrow();
    expect(deps.execute).not.toHaveBeenCalled();
    expect(await fs.readdir(directory)).toEqual([]);
  });

  // 【補足】入力準備（prepareInput）の途中で cancel された場合、準備が後から完了してもツールは実行されず、
  // 結果は executionStatus: 'not_started' で settled になることを検証。
  it('cancels preparation before it can start a tool', async () => {
    const deps = dependencies();
    let finish!: (input: Record<string, unknown>) => void;
    vi.mocked(deps.prepareInput).mockImplementation(
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const runtime = new ManagedExtensionCommandRuntime(deps);
    const command = operation();
    await runtime.control('runtime-session', command);
    await vi.waitFor(() => expect(deps.prepareInput).toHaveBeenCalledTimes(1));
    await runtime.control('runtime-session', { ...command, action: 'cancel' });
    finish(command.input);
    await vi.waitFor(async () =>
      expect(
        await runtime.control('runtime-session', {
          ...command,
          action: 'status',
        }),
      ).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      }),
    );
    expect(deps.execute).not.toHaveBeenCalled();
  });
});
