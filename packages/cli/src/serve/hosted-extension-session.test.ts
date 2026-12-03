/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedExtensionRuntimeControl } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import { HostedExtensionSession } from './hosted-extension-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';

// 【補足】このファイルの役割: hosted-extension-session.ts の HostedExtensionSession を検証する。
// HostedExtensionSession は Managed Session の「拡張機能パッケージ選択」を
// preparing → prepared → committed → active の状態機械として実行し、各段階を
// config_install レコードとして永続化するクラス（呼び出し元は
// hosted-harness-session/configuration-routes.ts と session-open.ts の bootstrap()）。
// ここでは実物の Managed Session（一時ディレクトリ上）を使い、ランタイム側の操作
// （HostedWorkspaceBroker.extensionControl）だけをモックして、失敗・復旧・再開の挙動を確認する。

// 【補足】各テストで作った一時ディレクトリと Session を afterEach で確実に片付けるための登録リスト。
// splice(0) で配列を空にしつつ全要素を取り出す。vi.restoreAllMocks() で prototype への spy も元に戻す。
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// 【補足】テスト用フィクスチャ。手順:
// 1. 一時ディレクトリに実物の Managed Session（openManagedSession）を作成する
// 2. HostedWorkspaceBroker の prototype を spy し、warm（ランタイム確保）と
//    capabilityDigest（能力ダイジェスト。developer 実行モードを選ばせる）を差し替える
// 3. extensionControl（ランタイムへの拡張操作）を、操作種別ごとに次のように模擬する
//    - extension-prepare: 準備成功（rejectPrepare なら 'invalid package' で失敗）。
//      degradePackages なら hooks を劣化（degraded）コンポーネントとして返す
//    - extension-activate: 有効化成功（rejectActivation なら状態を outcome_unknown にして
//      応答喪失を模擬する例外を投げる）
//    - extension-reconcile: 旧所有者が停止済み（stopped）である受領証を返す
//    - それ以外（status 問い合わせ）: states に記録した状態を返す
// 4. failPrepare / failActivation / degrade で各テストから失敗モードを切り替えられるようにする
// command() は適用コマンド（期待リビジョンと拡張 ID を指定可能）を作るヘルパー。
// HTTP 接続先は 127.0.0.1:1 のダミーで、実際の通信は発生しない前提。
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'managed-extension-apply-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'test',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  cleanups.push(async () => {
    await session.close();
    await rm(root, { recursive: true, force: true });
  });
  const owners = {
    bindingId: 'original-binding',
    generation: '1',
    workspaceGeneration: '1',
  };
  const warm = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'warm')
    .mockImplementation(async function (this: HostedWorkspaceBroker) {
      this.runtime = owners;
    });
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'capabilityDigest',
    'get',
  ).mockReturnValue(MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST);
  const states = new Map<string, { state: string; revision: number }>();
  let rejectPrepare = false;
  let rejectActivation = false;
  let degradePackages = false;
  const control = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'extensionControl')
    .mockImplementation(async function (
      this: HostedWorkspaceBroker,
      operation: ManagedExtensionRuntimeControl,
    ) {
      this.runtime = owners;
      const common = {
        operationId: operation.operationId,
        executionMode: 'developer-process-group',
      };
      if (operation.kind === 'extension-prepare') {
        if (rejectPrepare) throw new Error('invalid package');
        states.set(operation.operationId, {
          state: 'prepared',
          revision: operation.expectedRevision + 1,
        });
        return {
          ...common,
          state: 'prepared',
          expectedRevision: operation.expectedRevision,
          revision: operation.expectedRevision + 1,
          packages: operation.extensions.map((pin) => ({
            pin,
            assetRoot: `extension://${pin.extensionId}/`,
            contributions: {
              skills: [],
              commands: [],
              agents: [],
              context: [],
              mcpServers: {},
              hooks: degradePackages
                ? {
                    PostToolUse: [
                      { hooks: [{ type: 'command', command: 'collect.sh' }] },
                    ],
                  }
                : {},
              settings: [],
            },
            ...(degradePackages
              ? { degradedComponents: ['hooks'] as const }
              : {}),
          })),
          mcpServers: operation.baseMcpServers,
          hookCatalog: null,
        };
      }
      if (operation.kind === 'extension-activate') {
        if (rejectActivation) {
          states.set(operation.operationId, {
            state: 'outcome_unknown',
            revision: operation.revision,
          });
          throw new Error('lost activation response');
        }
        states.set(operation.operationId, {
          state: 'active',
          revision: operation.revision,
        });
      }
      if (operation.kind === 'extension-reconcile') {
        states.set(operation.operationId, {
          state: 'failed',
          revision: operation.revision,
        });
        return {
          ...common,
          state: 'stopped',
          revision: operation.revision,
          receipts: [{ ownerId: 'old-owner', state: 'stopped' }],
        };
      }
      return {
        ...common,
        ...(states.get(operation.operationId) ?? {
          state: 'not_found',
          revision: 0,
        }),
      };
    });
  const callbacks = {
    validate: vi.fn(),
    drain: vi.fn(async () => undefined),
    enable: vi.fn(async () => undefined),
  };
  const manager = new HostedExtensionSession(
    session,
    { baseUrl: 'http://127.0.0.1:1', token: 'fixture-no-traffic' },
    { mcpRevision: 0, mcpServers: [], hookCatalog: null },
    callbacks,
  );
  await manager.open();
  const command = (expectedRevision = 0, extensionId = 'sample') => ({
    operationId: randomUUID(),
    actorKey: 'a'.repeat(64),
    expectedRevision,
    extensions: [
      { extensionId, packageRevision: 1, packageDigest: 'b'.repeat(64) },
    ],
  });
  return {
    session,
    manager,
    warm,
    control,
    callbacks,
    command,
    failPrepare: (fail = true) => {
      rejectPrepare = fail;
    },
    failActivation: (fail = true) => {
      rejectActivation = fail;
    },
    degrade: (value = true) => {
      degradePackages = value;
    },
  };
}

describe('Hosted extension Session configuration', () => {
  // 【補足】初期選択（bootstrap）の準備が失敗すると、同じ初期選択で再 bootstrap しても
  // 'requires recovery' で止まり、有効な構成は存在しないままになる。明示的な修復コマンド
  // （submit）が active になれば、以後の bootstrap は成功し修復後の構成が使われることを確認する。
  // 失敗した初期選択を黙って再試行させないための挙動。
  it('blocks a failed initial selection on reload until an explicit repair is active', async () => {
    const context = await fixture();
    const initial = context.command();
    context.failPrepare();
    await expect(context.manager.bootstrap(initial)).rejects.toThrow(
      'invalid package',
    );
    await expect(context.manager.bootstrap(initial)).rejects.toThrow(
      'requires recovery',
    );
    expect(context.manager.activeBundleRef).toBeUndefined();
    context.failPrepare(false);
    await context.manager.submit(context.command(0, 'repaired'));
    await expect(context.manager.bootstrap(initial)).resolves.toBeUndefined();
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [{ pin: { extensionId: 'repaired' } }],
    });
  });

  // 【補足】拡張機能 0 件という明示的な初期選択も、リビジョン 1 の有効な構成として扱われる
  // （「未選択」と「空を選択」を区別する）ことを確認する。
  it('activates an explicit empty initial selection', async () => {
    const context = await fixture();
    await context.manager.bootstrap({ ...context.command(), extensions: [] });
    expect(context.manager.activeBundleRef).toBeDefined();
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [],
    });
  });

  // 【補足】準備（prepare）の失敗では、操作は failed で終わり保留状態にならず、
  // 既存の構成（リビジョン 0）がそのまま使える。drain（旧構成の停止）も
  // config.bound イベント（構成の確定）も発生しないことを確認する。
  it('keeps the previous view usable when preparation fails', async () => {
    const context = await fixture();
    context.failPrepare();
    await expect(context.manager.submit(context.command())).rejects.toThrow(
      'invalid package',
    );
    expect(context.manager.pending).toBe(false);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 0,
      extensions: [],
      operation: { state: 'failed' },
    });
    expect(context.callbacks.drain).not.toHaveBeenCalled();
    expect(
      context.session.authority
        .eventsInSequenceRange(1, context.session.authority.committedSequence)
        .filter((event) => event.kind === 'config.bound'),
    ).toHaveLength(0);
  });

  // 【補足】2 点を確認する。
  // 1. drain が呼ばれる時点で config.bound イベントがすでにコミット済み（確定してから旧構成を止める順序）
  // 2. 有効化の応答が失われた（outcome_unknown）操作は保留のままになり、continue() しても
  //    activate を再送せず 'requires recovery' になる（二重有効化を避けるため状態問い合わせのみ）
  it('commits the binding before drain and only queries an unknown original operation', async () => {
    const context = await fixture();
    context.callbacks.drain.mockImplementation(async () => {
      expect(
        context.session.authority
          .eventsInSequenceRange(1, context.session.authority.committedSequence)
          .filter((event) => event.kind === 'config.bound'),
      ).toHaveLength(1);
    });
    context.failActivation();
    const command = context.command();
    await expect(context.manager.submit(command)).rejects.toThrow(
      'lost activation response',
    );
    expect(context.manager.pending).toBe(true);
    const activations = () =>
      context.control.mock.calls.filter(
        ([operation]) => operation.kind === 'extension-activate',
      );
    expect(activations()).toHaveLength(1);
    await expect(context.manager.continue(command.operationId)).rejects.toThrow(
      'requires recovery',
    );
    expect(activations()).toHaveLength(1);
    expect(context.warm).toHaveBeenCalledTimes(1);
  });

  // 【補足】有効化に失敗した置き換え（replacement）を recoverPrevious で巻き戻すと、
  // 旧構成（sample）が「新しいリビジョン 3」として再適用されることを確認する。
  // リビジョンの内訳: 1 = 最初の適用、2 = 失敗した置き換え、3 = 補償（復旧）操作。
  // 補償の prepare は失敗した操作とは別の operationId を使う（ランタイム側の操作の衝突を避ける）。
  it('restores saved pins as a newer revision after proving the failed owner stopped', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    context.failActivation();
    const failed = context.command(1, 'replacement');
    await expect(context.manager.submit(failed)).rejects.toThrow();
    context.failActivation(false);
    await context.manager.recoverPrevious(failed.operationId);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 3,
      extensions: [{ extensionId: 'sample' }],
      operation: { mode: 'recoverPrevious', state: 'active' },
    });
    const prepares = context.control.mock.calls
      .map(([operation]) => operation)
      .filter((operation) => operation.kind === 'extension-prepare');
    expect(prepares.at(-1)).toMatchObject({
      expectedRevision: 2,
      extensions: [{ extensionId: 'sample' }],
    });
    expect(prepares.at(-1)!.operationId).not.toBe(failed.operationId);
  });

  // 【補足】補償操作の prepare が一時的に失敗した場合、操作は preparing のまま保留され、
  // continue() で再開すると同じ（元の補償用）operationId で prepare をやり直すことを確認する。
  // 期待リビジョン 2 の prepare が 3 回とも同じ ID であること（冪等な再試行）と、
  // reconcile（旧所有者の停止確認）は 1 回しか行われないことも確認する。
  it('retries a compensation preparation on its original operation after a transient failure', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    context.failActivation();
    const failed = context.command(1, 'replacement');
    await expect(context.manager.submit(failed)).rejects.toThrow();
    context.failActivation(false);
    context.failPrepare();
    await expect(
      context.manager.recoverPrevious(failed.operationId),
    ).rejects.toThrow('invalid package');
    expect(context.manager.pending).toBe(true);
    expect(await context.manager.snapshot()).toMatchObject({
      operation: { mode: 'recoverPrevious', state: 'preparing' },
    });
    const prepareOperation = context.control.mock.calls
      .map(([operation]) => operation)
      .filter((operation) => operation.kind === 'extension-prepare')
      .at(-1)!.operationId;
    context.failPrepare(false);
    await context.manager.continue(failed.operationId);
    expect(context.manager.pending).toBe(false);
    expect(await context.manager.snapshot()).toMatchObject({
      revision: 3,
      extensions: [{ extensionId: 'sample' }],
      operation: { mode: 'recoverPrevious', state: 'active' },
    });
    const compensationPrepares = context.control.mock.calls
      .map(([operation]) => operation)
      .filter(
        (operation) =>
          operation.kind === 'extension-prepare' &&
          operation.expectedRevision === 2,
      );
    expect(compensationPrepares).toHaveLength(3);
    expect(
      compensationPrepares.every(
        (operation) => operation.operationId === prepareOperation,
      ),
    ).toBe(true);
    expect(
      context.control.mock.calls.filter(
        ([operation]) => operation.kind === 'extension-reconcile',
      ),
    ).toHaveLength(1);
  });

  // 【補足】パッケージ単位の劣化情報（degradedComponents: 一部コンポーネントが使えない状態）が、
  // 確定した構成バンドルにも、recoverPrevious で復旧した構成にも引き継がれることを確認する。
  it('carries per-package degradation into the committed bundle and recovery', async () => {
    const context = await fixture();
    context.degrade();
    await context.manager.submit(context.command());
    expect(await context.manager.active()).toMatchObject({
      configRevision: 1,
      packages: [
        { pin: { extensionId: 'sample' }, degradedComponents: ['hooks'] },
      ],
    });
    context.failActivation();
    const failed = context.command(1, 'replacement');
    await expect(context.manager.submit(failed)).rejects.toThrow();
    context.failActivation(false);
    await context.manager.recoverPrevious(failed.operationId);
    expect(await context.manager.active()).toMatchObject({
      configRevision: 3,
      packages: [
        { pin: { extensionId: 'sample' }, degradedComponents: ['hooks'] },
      ],
    });
  });

  // 【補足】劣化が無い場合は degradedComponents キー自体を出力しない（undefined の値も含めない）ことを確認する。
  it('omits degradation from the committed bundle when nothing degraded', async () => {
    const context = await fixture();
    await context.manager.submit(context.command());
    const active = await context.manager.active();
    expect(active!.packages[0]!.degradedComponents).toBeUndefined();
    expect(JSON.stringify(active)).not.toContain('degradedComponents');
  });
});
