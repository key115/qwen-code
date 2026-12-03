/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-trust-reconciler.ts の createWorkspaceTrustReconciler() の単体テスト。
// 【補足】リコンサイラー（reconciler）は、デーモン（qwen serve）のフォルダ信頼ポリシー（trustedFolders）の
// スナップショットが更新されたとき、各ワークスペースのランタイムを「信頼済み / 非信頼」に合わせて作り直す。
// 本番では packages/cli/src/serve/run-qwen-serve.ts で生成され、ポリシー変更時に reconcile() が呼ばれる。
// 【補足】ここでは実ランタイムを作らず、buildRuntime / drainRuntime / disposeRuntime をモック（vi.fn）にして、
// 「信頼の引き下げ時の閉鎖→ドレイン→破棄の順序」「古いリビジョンの候補破棄」「ビルド失敗時の非信頼フォールバック」
// 「封じ込め（containment）失敗時のブロック」などの状態遷移を検証する。
import { describe, expect, it, vi } from 'vitest';
import type { DaemonTrustPolicySnapshot } from '../config/daemon-trust-policy.js';
import { TrustLevel } from '../config/trustedFolders.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import {
  createWorkspaceTrustReconciler,
  type WorkspaceTrustReconcilerOptions,
} from './workspace-trust-reconciler.js';

// 【補足】テスト用の最小 WorkspaceRuntime を作るヘルパー。既定は「非プライマリ・信頼済み」。
// bridge などの重い依存は空オブジェクトで済ませ、`as WorkspaceRuntime` で型を合わせている
// （Java のキャストと違い実行時チェックはない、コンパイル時だけの型アサーション）。
// Partial<WorkspaceRuntime> は全プロパティを省略可能にしたユーティリティ型で、上書きしたい項目だけ渡せる。
function makeRuntime(
  workspaceCwd: string,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId: `id:${workspaceCwd}`,
    workspaceCwd,
    primary: false,
    trusted: true,
    trustMaterialization: 'true',
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {},
    workspaceService: {},
    routeFileSystemFactory: {},
    clientMcpSenderRegistry: {},
    ...overrides,
  } as WorkspaceRuntime;
}

// 【補足】指定リビジョン（revision）とフォルダ→信頼レベルの規則から、フォルダ信頼が有効な
// ポリシースナップショットを作るヘルパー。revision はリコンサイラーが「どの版まで適用済みか」を判定する鍵。
function policy(
  revision: string,
  rules: Record<string, TrustLevel>,
): DaemonTrustPolicySnapshot {
  return {
    revision,
    folderTrustEnabled: true,
    ideTrust: undefined,
    trustedFolders: rules,
  };
}

describe('workspace trust reconciler', () => {
  // 【補足】managed-scratch（デーモン管理の一時プロジェクト）や live-conversation（実行中の会話に紐づく）
  // 由来のランタイムは、フォルダ信頼ポリシーで DO_NOT_TRUST にされても作り直さない（引き下げない）ことを検証。
  // リビジョンだけ 'two' に進め、build/drain/dispose はどれも呼ばれないことを確認する。
  // it.each は配列の各要素でテストを繰り返すパラメータ化テスト（JUnit の @ParameterizedTest 相当）。
  it.each(['managed-scratch', 'live-conversation'] as const)(
    'does not downgrade a %s runtime through folder trust policy',
    async (provenance) => {
      const primary = makeRuntime('/primary', {
        primary: true,
        trusted: false,
        trustMaterialization: 'false',
      });
      const scratch = makeRuntime('/scratch-root/scratch-project', {
        provenance,
      });
      const registry = createWorkspaceRegistry([primary, scratch]);
      const nextPolicy = policy('two', {
        '/primary': TrustLevel.DO_NOT_TRUST,
        '/scratch-root/scratch-project': TrustLevel.DO_NOT_TRUST,
      });
      const buildRuntime =
        vi.fn<WorkspaceTrustReconcilerOptions['buildRuntime']>();
      const drainRuntime = vi.fn(async () => undefined);
      const disposeRuntime = vi.fn(async () => undefined);
      const reconciler = createWorkspaceTrustReconciler({
        registry,
        readLatestSnapshot: async () => nextPolicy,
        buildRuntime,
        drainRuntime,
        disposeRuntime,
      });

      await reconciler.reconcile(nextPolicy);

      expect(registry.getManagedByWorkspaceCwd(scratch.workspaceCwd)).toBe(
        scratch,
      );
      expect(scratch.trusted).toBe(true);
      expect(
        registry.getManagedEntryByWorkspaceCwd(scratch.workspaceCwd)
          ?.appliedRevision,
      ).toBe('two');
      expect(buildRuntime).not.toHaveBeenCalled();
      expect(drainRuntime).not.toHaveBeenCalled();
      expect(disposeRuntime).not.toHaveBeenCalled();
    },
  );

  // 【補足】信頼の引き下げ（trust decrease）が複数あるとき、まず全エントリーを閉じて（guard.closed）
  // 全ランタイムのドレインを開始してから、どれかを破棄（dispose）することを検証する。
  // drainRuntime 内では「レジストリから全ランタイムが外れ、全ガードが閉じている」こと、
  // disposeRuntime 内では「両方のドレインが既に終わっている」ことを assert して順序を確認している。
  // 安全側（権限を減らす）変更をワークスペース間で一斉に効かせるための設計。
  it('closes and starts draining every trust decrease before disposing any runtime', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const secondary = makeRuntime('/secondary');
    const registry = createWorkspaceRegistry([primary, secondary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
      '/secondary': TrustLevel.DO_NOT_TRUST,
    });
    const drained: string[] = [];
    const drainRuntime = vi.fn(async (runtime: WorkspaceRuntime) => {
      expect(registry.list()).toEqual([]);
      expect(
        registry.listEntries().every((entry) => entry.current?.guard.closed),
      ).toBe(true);
      drained.push(runtime.workspaceCwd);
    });
    const disposeRuntime = vi.fn(async () => {
      expect(drained.sort()).toEqual(['/primary', '/secondary']);
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);

    expect(drainRuntime).toHaveBeenCalledTimes(2);
    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.list().map((runtime) => runtime.trusted)).toEqual([
      false,
      false,
    ]);
  });

  // 【補足】reconcile に古いポリシー（'two'）を渡しても、候補ランタイム構築後に readLatestSnapshot() で
  // 最新版（'three'）が見つかれば、古い候補を破棄して最新版で作り直すことを検証する。
  // dispose が 2 回 = 元のランタイム + 古い候補。最終的に信頼済み・適用済みリビジョン 'three' になる。
  it('disposes a stale candidate and activates only the latest revision', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const stalePolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    const latestPolicy = policy('three', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => latestPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(stalePolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primary.trusted).toBe(true);
    expect(registry.primaryEntry.appliedRevision).toBe('three');
  });

  // 【補足】途中で新しいリビジョンを観測した場合、reconcile() が返る前に全ワークスペースへ
  // その最新版（'three'）が適用されていることを検証する（/secondary も最新版で非信頼になる）。
  // 内部では pendingSnapshot に最新版が積まれ、drain ループで再適用される。
  it('applies a newly observed revision to every workspace before returning', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const secondary = makeRuntime('/secondary');
    const registry = createWorkspaceRegistry([primary, secondary]);
    const stalePolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
      '/secondary': TrustLevel.TRUST_FOLDER,
    });
    const latestPolicy = policy('three', {
      '/primary': TrustLevel.DO_NOT_TRUST,
      '/secondary': TrustLevel.DO_NOT_TRUST,
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => latestPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime: async () => undefined,
      disposeRuntime: async () => undefined,
    });

    await reconciler.reconcile(stalePolicy);

    expect(registry.list().map((runtime) => runtime.trusted)).toEqual([
      false,
      false,
    ]);
    expect(
      registry.listEntries().map((entry) => entry.appliedRevision),
    ).toEqual(['three', 'three']);
  });

  // 【補足】信頼の付与（grant）で信頼済みランタイムのビルドが失敗したとき、非信頼のフォールバックを
  // 構築して active のまま運用し続けることを検証する。appliedRevision は null（ポリシーは未適用扱い）、
  // applyError に失敗理由が残るので、利用者・監視側が「信頼化に失敗した」ことを知れる。
  it('keeps an untrusted fallback active when a grant build fails', async () => {
    const primary = makeRuntime('/primary', {
      primary: true,
      trusted: false,
      trustMaterialization: 'false',
    });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async ({ entry, trusted, generationGuard }) => {
        if (trusted) throw new Error('trusted build failed');
        return makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        });
      },
      drainRuntime: async () => undefined,
      disposeRuntime: async () => undefined,
    });

    await reconciler.reconcile(nextPolicy);

    expect(registry.primary.trusted).toBe(false);
    expect(registry.primaryEntry.state).toBe('active');
    expect(registry.primaryEntry.appliedRevision).toBeNull();
    expect(registry.primaryEntry.applyError).toContain('trusted build failed');
  });

  // 【補足】信頼済みビルドとフォールバック（非信頼）ビルドの両方が失敗した場合、
  // 各候補に渡した世代ガード（generationGuard）が 2 つとも閉じられ、エントリーが blocked になることを検証。
  // ガードが閉じないと、失敗した候補が残した非同期処理が古い世代として動き続ける恐れがある。
  it('closes both candidate guards when a grant and its fallback fail', async () => {
    const primary = makeRuntime('/primary', {
      primary: true,
      trusted: false,
      trustMaterialization: 'false',
    });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const candidateGuards: Array<{ readonly closed: boolean }> = [];
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async ({ generationGuard }) => {
        candidateGuards.push(generationGuard);
        throw new Error('build failed');
      },
      drainRuntime: async () => undefined,
      disposeRuntime: async () => undefined,
    });

    await reconciler.reconcile(nextPolicy);

    expect(candidateGuards).toHaveLength(2);
    expect(candidateGuards.every((guard) => guard.closed)).toBe(true);
    expect(registry.primaryEntry.state).toBe('blocked');
  });

  // 【補足】候補ランタイムのビルド後、最新ポリシーの読み込み（readLatestSnapshot）が失敗した場合、
  // 候補を有効化せずに破棄し、エントリーを blocked + applyError にすることを検証する。
  // dispose 2 回 = 元のランタイム（引き下げで封じ込め）+ 有効化されなかった候補。
  it('disposes a candidate when the latest policy cannot be read', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => {
        throw new Error('policy read failed');
      },
      buildRuntime: async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primaryEntry).toMatchObject({
      state: 'blocked',
      applyError: 'policy read failed',
    });
  });

  // 【補足】信頼済みビルド失敗→フォールバック構築成功→最新ポリシー読み込み失敗、という経路で、
  // フォールバックも finally ブロックで破棄されることを検証する。エラーは AggregateError
  // （複数エラーをまとめる標準クラス）のメッセージ 'Trusted runtime and untrusted fallback both failed to build.' になる。
  it('disposes an untrusted fallback when the latest policy cannot be read', async () => {
    const primary = makeRuntime('/primary', {
      primary: true,
      trusted: false,
      trustMaterialization: 'false',
    });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
    });
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => {
        throw new Error('policy read failed');
      },
      buildRuntime: async ({ entry, trusted, generationGuard }) => {
        if (trusted) throw new Error('trusted build failed');
        return makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        });
      },
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primaryEntry.state).toBe('blocked');
    expect(registry.primaryEntry.applyError).toContain(
      'Trusted runtime and untrusted fallback both failed to build.',
    );
  });

  // 【補足】封じ込め（containment = 旧ランタイムのドレイン+破棄）が失敗した場合、影響を受けた
  // エントリー（/secondary）だけが 'Runtime containment failed: ...' 付きで blocked になり、
  // 他のエントリー（/primary は TRUST_FOLDER で状態変化なし）は元のランタイムのまま残ることを検証する。
  // buildRuntime が呼ばれたら例外にして、封じ込め失敗後に新ランタイムを作らないことも確認している。
  it('blocks only the affected entry when containment fails', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const secondary = makeRuntime('/secondary');
    const registry = createWorkspaceRegistry([primary, secondary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.TRUST_FOLDER,
      '/secondary': TrustLevel.DO_NOT_TRUST,
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime: async () => {
        throw new Error('should not build');
      },
      drainRuntime: async () => undefined,
      disposeRuntime: async (runtime) => {
        if (runtime.workspaceCwd === '/secondary') throw new Error('stuck');
      },
    });

    await reconciler.reconcile(nextPolicy);

    expect(registry.primary).toBe(primary);
    expect(registry.getEntryByWorkspaceCwd('/secondary')).toMatchObject({
      state: 'blocked',
      applyError: expect.stringContaining('containment failed'),
    });
  });

  // 【補足】1 回目の reconcile で破棄が失敗して blocked になったエントリーを、2 回目の reconcile で
  // 回復させる際、新ランタイムを作る前にまず封じ込め（旧ランタイムの破棄）を再試行することを検証する。
  // 1 回目: dispose 失敗 → blocked・build なし。2 回目: dispose 成功 → build 1 回 → 非信頼で稼働。
  it('retries containment before recovering a blocked entry', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    let disposeAttempts = 0;
    const buildRuntime = vi.fn(
      async ({
        entry,
        trusted,
        generationGuard,
      }: Parameters<WorkspaceTrustReconcilerOptions['buildRuntime']>[0]) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
    );
    const disposeRuntime = vi.fn(async () => {
      disposeAttempts += 1;
      if (disposeAttempts === 1) throw new Error('still active');
    });
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime,
      drainRuntime: async () => undefined,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);
    expect(registry.primaryEntry.state).toBe('blocked');
    expect(buildRuntime).not.toHaveBeenCalled();

    await reconciler.reconcile(nextPolicy);

    expect(disposeRuntime).toHaveBeenCalledTimes(2);
    expect(buildRuntime).toHaveBeenCalledOnce();
    expect(registry.primary.trusted).toBe(false);
  });

  // 【補足】旧ランタイムの破棄に成功した後でビルドが失敗し blocked になった場合は、entry.current が
  // undefined にクリアされるため、次回の reconcile で drain/dispose を二重に行わないことを検証する。
  // mockRejectedValueOnce で 1 回目のビルドだけ失敗させ、2 回目以降は mockImplementation で成功させている。
  it('does not repeat containment after the previous runtime was disposed', async () => {
    const primary = makeRuntime('/primary', { primary: true });
    const registry = createWorkspaceRegistry([primary]);
    const nextPolicy = policy('two', {
      '/primary': TrustLevel.DO_NOT_TRUST,
    });
    const buildRuntime = vi
      .fn<WorkspaceTrustReconcilerOptions['buildRuntime']>()
      .mockRejectedValueOnce(new Error('build failed'))
      .mockImplementation(async ({ entry, trusted, generationGuard }) =>
        makeRuntime(entry.workspaceCwd, {
          workspaceId: entry.workspaceId,
          primary: entry.primary,
          trusted,
          trustMaterialization: String(trusted),
          generationGuard,
        }),
      );
    const drainRuntime = vi.fn(async () => undefined);
    const disposeRuntime = vi.fn(async () => undefined);
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => nextPolicy,
      buildRuntime,
      drainRuntime,
      disposeRuntime,
    });

    await reconciler.reconcile(nextPolicy);
    expect(registry.primaryEntry.state).toBe('blocked');
    expect(registry.primaryEntry.current).toBeUndefined();

    await reconciler.reconcile(nextPolicy);

    expect(drainRuntime).toHaveBeenCalledOnce();
    expect(disposeRuntime).toHaveBeenCalledOnce();
    expect(buildRuntime).toHaveBeenCalledTimes(2);
    expect(registry.primary.trusted).toBe(false);
  });
});
