/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: マネージドワーカーのフック（hook）制御 HTTP ルート（MANAGED_HOOK_ROUTE、
// managed-hook-routes.ts）を、実際に認証ワーカー（startManagedRuntimeAttestationWorker）を起動して
// fetch で叩く統合寄りのテスト。フックとは「ツール実行前（PreToolUse）などのイベントで任意のコマンドを走らせる」仕組み。
// 確認する流れ:
// 1. フックのカタログ（hooks.json）を環境変数 QWEN_MANAGED_HOOK_CONFIG で渡してワーカーを起動
// 2. コンテキスト束縛（/v3/context）とワークスペース有効化（/v3/activation）を行う
// 3. 認証やリースエポックが誤ったリクエストは 401/409 で拒否される
// 4. 正しいリクエストでフックを実行し、実行中はワークスペースを解放（release）できない（409）
// 5. キャンセル後に 'cancelled' で確定し、ようやく release できる（200）
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  MANAGED_HOOK_ROUTE,
  type ManagedHookControl,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
} from './managed-runtime-attestation-worker.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import {
  computeManagedContextDigest,
  type ManagedContextBinding,
} from './managed-workspace-binding.js';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
// 【補足】afterEach でワーカーを閉じ、一時ディレクトリを削除し、vi.stubEnv で差し替えた環境変数を元に戻す。
let worker: ManagedRuntimeAttestationWorkerHandle | undefined;
let directory: string | undefined;
afterEach(async () => {
  await worker?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
// 【補足】検証内容: フック呼び出しの認証と、「元のコマンドが終わる（drain）まで有効なワークスペースを保持する」こと。
// key はテナント・ワークスペース・セッションの 3 つ組で、フック実行の権限範囲を表す。
// pin はどのフックカタログのどの版・どの定義ダイジェストを使うかを固定する値。
it('authenticates hooks and retains the active workspace until its original command drains', async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'qwen-hook-worker-'));
  const key = {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    sessionId: 'session-a',
  };
  const runtimeSessionId = 'hook-session-a';
  const pin = {
    catalogId: 'hooks',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  // 【補足】フックのカタログを書き出す。PreToolUse イベントで「started ファイルを作ってから 30 秒眠る」コマンドを実行する。
  // failClosed: true はフックが失敗したら処理を止める（安全側に倒す）設定。長く眠るのは「実行中」の状態を作るため。
  const manifest = path.join(directory, 'hooks.json');
  await writeFile(
    manifest,
    JSON.stringify({
      version: 1,
      catalogs: [
        {
          ...pin,
          tenantId: key.tenantId,
          workspaceId: key.workspaceId,
          hooks: [
            {
              hookId: 'hook',
              eventName: HookEventName.PreToolUse,
              sequential: false,
              failClosed: true,
              async: true,
              onceKey: null,
              config: {
                type: HookType.Command,
                command: 'printf started > started; sleep 30',
                timeout: 60000,
              },
            },
          ],
        },
      ],
    }),
  );
  vi.stubEnv('QWEN_MANAGED_HOOK_CONFIG', manifest);
  // 【補足】ワーカーの起動情報（boot）。token が Bearer 認証のトークン、leaseId/epoch がリース（貸し出し）の識別と世代。
  // エポックが合わない古いリクエストを 409 で弾くことで、別の管理者からの古い指示を無視できる。
  const boot: ManagedContextBoot = {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    runtimeInstanceId: 'runtime-a',
    runtimeIncarnation: 'boot-a',
    leaseId: 'lease-a',
    provisionRequestId: 'provision-a',
    token: 'test-token',
    epoch: 1,
    capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    isolationClass: 'session',
    tenantId: key.tenantId,
    workspaceId: key.workspaceId,
    workspaceGeneration: '1',
    storageId: 'storage://pvc/workspace-a',
    mountRoot: directory,
  };
  worker = await startManagedRuntimeAttestationWorker(boot);
  const headers = {
    authorization: 'Bearer test-token',
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-qwen-managed-lease-id': 'lease-a',
    'x-qwen-managed-lease-epoch': '1',
  };
  const post = (route: string, body: unknown, auth = headers) =>
    fetch(`${worker!.ready.url}${route}`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify(body),
    });
  // 【補足】ワークスペースのどこを cwd にするかなどの束縛情報。そのダイジェストを有効化時にも送り、内容の一致を保証する。
  const binding: ManagedContextBinding = {
    tenantId: key.tenantId,
    workspaceId: key.workspaceId,
    workspaceGeneration: '1',
    storageId: boot.storageId,
    cwdRelative: '.',
    contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
    contextRevision: '1',
  };
  const contextDigest = computeManagedContextDigest(binding);
  const context = await post('/internal/managed-runtime/v3/context', {
    protocolVersion: 3,
    managedContext: 'managed-context/1',
    operationId: 'context-a',
    sessionId: runtimeSessionId,
    binding,
    contextDigest,
  });
  expect(context.status).toBe(200);
  const activation = {
    protocolVersion: 1,
    profile: WORKSPACE_EXECUTION_PROFILE,
    sessionId: runtimeSessionId,
    contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
    contextDigest,
    operation: 'activate',
  };
  expect(
    (await post('/internal/managed-runtime/v3/activation', activation)).status,
  ).toBe(200);

  // 【補足】フック実行要求の本体。grant は管理側が発行した実行許可（期限・範囲・記録先の参照）で、
  // ワーカーはこの許可の範囲内でしかフックを動かさない。
  const operation: ManagedHookControl = {
    kind: 'hook-execute',
    pin,
    sessionKey: key,
    operationId: 'execution',
    hookId: 'hook',
    input: {
      session_id: key.sessionId,
      cwd: 'ignored',
      transcript_path: '',
      hook_event_name: HookEventName.PreToolUse,
      timestamp: new Date().toISOString(),
    },
    grant: {
      sessionKey: key,
      operationId: 'execution',
      domain: 'hook_execution',
      operationRevision: 1,
      ownerId: 'harness',
      workspaceGeneration: '1',
      leaseDurationMs: 300000,
      expiresAt: Date.now() + 300000,
      resourceScope: {
        recordRef: {
          resourceId: 'record',
          kind: 'managed-hook_execution',
          schemaVersion: 1,
          byteLength: 1,
          digest: 'b'.repeat(64),
        },
        phases: ['execute'],
      },
    },
  };
  const request = (operation: ManagedHookControl) => ({
    protocolVersion: 1,
    runtimeSessionId,
    operation,
  });
  expect(
    (
      await post(MANAGED_HOOK_ROUTE, request(operation), {
        ...headers,
        authorization: 'Bearer wrong',
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await post(MANAGED_HOOK_ROUTE, request(operation), {
        ...headers,
        'x-qwen-managed-lease-epoch': '2',
      })
    ).status,
  ).toBe(409);
  // 【補足】認証に失敗した要求ではフックが実行されていない（started ファイルが無い）ことを確認する。
  await expect(readFile(path.join(directory, 'started'))).rejects.toThrow();
  const started = await post(MANAGED_HOOK_ROUTE, request(operation));
  expect(started.status).toBe(200);
  expect(started.headers.get('cache-control')).toBe('no-store');
  const release = () =>
    post('/internal/managed-runtime/v3/activation', {
      ...activation,
      operation: 'release',
    });
  // 【補足】コマンドを安全に隔離するには Linux の cgroup が必要。環境変数 QWEN_MANAGED_HOOK_CGROUP_ROOT が無い
  // （または Linux 以外の）環境では、フックは実行されず 'managed_hook_command_isolation_unavailable' エラーで確定する。
  // この分岐では「隔離できないなら実行しない（fail closed）」ことと、その後 release できることを確認して終了する。
  if (
    process.platform !== 'linux' ||
    !process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT']
  ) {
    await vi.waitFor(async () => {
      const response = await post(
        MANAGED_HOOK_ROUTE,
        request({
          kind: 'hook-status',
          sessionKey: key,
          operationId: 'lookup',
          targetOperationId: 'execution',
        }),
      );
      expect(await response.json()).toMatchObject({
        operation: {
          state: 'settled',
          error: { code: 'managed_hook_command_isolation_unavailable' },
        },
      });
    });
    await expect(readFile(path.join(directory, 'started'))).rejects.toThrow();
    expect((await release()).status).toBe(200);
    return;
  }
  // 【補足】ここから下は cgroup が使える Linux 環境のみ。フックが実際に開始するまで待ち、
  // 実行中は release が 409 で拒否されることを確認 → hook-cancel で中断 → 'cancelled' で確定 → release が 200。
  await vi.waitFor(async () =>
    expect(await readFile(path.join(directory!, 'started'), 'utf8')).toBe(
      'started',
    ),
  );
  expect((await release()).status).toBe(409);
  await post(
    MANAGED_HOOK_ROUTE,
    request({
      kind: 'hook-cancel',
      sessionKey: key,
      operationId: 'cancel',
      targetOperationId: 'execution',
    }),
  );
  await vi.waitFor(
    async () => {
      const response = await post(
        MANAGED_HOOK_ROUTE,
        request({
          kind: 'hook-status',
          sessionKey: key,
          operationId: 'lookup',
          targetOperationId: 'execution',
        }),
      );
      expect(await response.json()).toMatchObject({
        operation: { state: 'settled', result: { outcome: 'cancelled' } },
      });
    },
    { timeout: 8000 },
  );
  expect((await release()).status).toBe(200);
});
