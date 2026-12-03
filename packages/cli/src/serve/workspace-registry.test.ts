/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: serve/workspace-registry.ts（serve デーモンが扱う複数ワークスペースの
// ランタイムを管理するインメモリのレジストリ）の単体テスト。主に次を検証する:
// - プロジェクトメモリディレクトリの衝突検出（WorkspaceMemoryPathCollisionError）
// - createSingleWorkspaceRegistry（単一ワークスペース用。serve/server.ts で使用）の参照・世代差し替え
// - createWorkspaceRegistry（複数ワークスペース用。serve/run-qwen-serve.ts で使用）の内部ランタイム隠蔽、
//   セッション所有者の解決（resolveLiveSessionOwner）、ドレイン（段階的削除）の状態遷移
// ランタイムは実物を起動せず、makeRuntime() で必要最小限のフィールドだけ持つダミーを作る。
// 注: `vi` は import されていないが、vitest のグローバル（globals）設定で利用できる。
import { describe, expect, it } from 'vitest';
import { SessionNotFoundError } from './acp-session-bridge.js';
import {
  createWorkspaceSessionOwnerIndex,
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  createSingleWorkspaceRegistry,
  WorkspaceMemoryPathCollisionError,
  type WorkspaceRuntime,
} from './workspace-registry.js';

// 【補足】ACP セッションブリッジ（AcpSessionBridge）のうち getSessionSummary だけを持つダミーを作る。
// レジストリはセッション所有者を確認する際にこのメソッドだけを呼ぶため、他は不要。
// `as unknown as` は TypeScript の二段キャスト（Java の強制キャストに近い）で、型の不一致を意図的に無視している。
function bridgeWithSummary(
  getSessionSummary: (sessionId: string) => unknown,
): WorkspaceRuntime['bridge'] {
  return { getSessionSummary } as unknown as WorkspaceRuntime['bridge'];
}

// 【補足】テスト用の WorkspaceRuntime を生成する。既定ではブリッジは常に SessionNotFoundError を投げ
// （＝どのセッションも持っていない）、primary=false・trusted=true。overrides で任意のフィールドを上書きできる
// （Partial<T> は全プロパティを省略可能にした型。スプレッド構文 `...overrides` で後勝ちマージ）。
function makeRuntime(
  workspaceCwd: string,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  const bridge = bridgeWithSummary(() => {
    throw new SessionNotFoundError('missing');
  });
  return {
    workspaceId: `id:${workspaceCwd}`,
    workspaceCwd,
    sessionRuntimeBaseDir: '/runtime',
    primary: false,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge,
    workspaceService: {},
    routeFileSystemFactory: {},
    clientMcpSenderRegistry: {},
    ...overrides,
  } as WorkspaceRuntime;
}

// 【補足】プロジェクトメモリのディレクトリ名は cwd を sanitizeCwd でエンコードして作るため、
// '/work/apps/api' と '/work/apps-api' はどちらも同じ名前（例: -work-apps-api）になり得る。
// 同じ保存先（sessionRuntimeBaseDir）を共有するとメモリが混ざるので、レジストリが登録を拒否することを検証する。
describe('workspace project memory path collisions', () => {
  const primary = () => makeRuntime('/work/apps/api', { primary: true });
  const secondary = (sessionRuntimeBaseDir = '/runtime') =>
    makeRuntime('/work/apps-api', { sessionRuntimeBaseDir });

  // 【補足】起動時の一括生成でも、後からの add() でも衝突を検出して例外になること。
  // 失敗した add() はレジストリを変更しない（件数 1 のまま）こと、保存先を別にすれば登録できることも確認する。
  it('rejects colliding encoded paths at startup and on dynamic registration', () => {
    expect(() => createWorkspaceRegistry([primary(), secondary()])).toThrow(
      WorkspaceMemoryPathCollisionError,
    );
    const registry = createWorkspaceRegistry([primary()]);
    expect(() => registry.add(secondary())).toThrow(
      WorkspaceMemoryPathCollisionError,
    );
    expect(registry.list()).toHaveLength(1);
    registry.add(secondary('/isolated-runtime'));
    expect(registry.list()).toHaveLength(2);
  });

  // 【補足】ランタイムの差し替え（beginReplacement → activateReplacement）時にも衝突チェックが働くこと。
  // 元は別の保存先だったランタイムを、衝突する保存先のランタイムに差し替えようとすると拒否される。
  it('rejects runtime replacement that would begin sharing a memory directory', () => {
    const other = secondary('/isolated-runtime');
    const registry = createWorkspaceRegistry([primary(), other]);
    const entry = registry.getEntryByWorkspaceId(other.workspaceId)!;
    expect(registry.beginReplacement(entry, 'policy-2')).toBe(true);
    expect(() =>
      registry.activateReplacement(entry, secondary(), 'policy-2'),
    ).toThrow(WorkspaceMemoryPathCollisionError);
  });

  // 【補足】macOS のみ実行（it.runIf は条件が真のときだけテストを実行する vitest の API）。
  // 大文字小文字を区別しないボリュームでは 'apps-API' と 'apps-api' が同じディレクトリになるため衝突扱いにする。
  it.runIf(process.platform === 'darwin')(
    'rejects case aliases that a macOS volume could resolve to the same path',
    () => {
      const alias = makeRuntime('/work/apps-API');
      expect(() => createWorkspaceRegistry([primary(), alias])).toThrow(
        WorkspaceMemoryPathCollisionError,
      );
    },
  );
});

// 【補足】単一ワークスペース用レジストリ（createSingleWorkspaceRegistry）のテスト。
// 渡したランタイムがそのまま primary になること、参照 API の厳密さ、世代差し替えの挙動を確認する。
describe('createSingleWorkspaceRegistry', () => {
  // 【補足】渡したランタイムが同一参照（toBe）のまま primary および唯一の一覧要素になること。
  it('exposes the supplied runtime as the primary and only runtime', () => {
    const runtime = makeRuntime('/work/primary', { primary: true });

    const registry = createSingleWorkspaceRegistry(runtime);

    expect(registry.primary).toBe(runtime);
    expect(registry.list()).toEqual([runtime]);
    expect(registry.list()[0]).toBe(runtime);
  });

  // 【補足】cwd による検索は正規化済み文字列の完全一致のみ。親ディレクトリ・子ディレクトリ・末尾スラッシュ付きは
  // ヒットしない（呼び出し側で事前に正規化する前提。曖昧一致で別ワークスペースに誤ルーティングしないため）。
  it('looks up only the exact canonical workspace string', () => {
    const runtime = makeRuntime('/work/primary', { primary: true });

    const registry = createSingleWorkspaceRegistry(runtime);

    expect(registry.getByWorkspaceCwd('/work/primary')).toBe(runtime);
    expect(registry.getByWorkspaceCwd('/work')).toBeUndefined();
    expect(registry.getByWorkspaceCwd('/work/primary/child')).toBeUndefined();
    expect(registry.getByWorkspaceCwd('/work/primary/')).toBeUndefined();
    expect(registry.getByWorkspaceCwd('/other')).toBeUndefined();
  });

  // 【補足】ID 検索と、resolveWorkspaceCwd(undefined)（リクエストでワークスペース未指定）が primary に解決されること。
  it('looks up by workspace id and resolves omitted workspace to primary', () => {
    const runtime = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });

    const registry = createSingleWorkspaceRegistry(runtime);

    expect(registry.getByWorkspaceId('ws-primary')).toBe(runtime);
    expect(registry.getByWorkspaceId('missing')).toBeUndefined();
    expect(registry.resolveWorkspaceCwd(undefined)).toBe(runtime);
    expect(registry.resolveWorkspaceCwd('/work/primary')).toBe(runtime);
    expect(registry.resolveWorkspaceCwd('/work/primary/')).toBeUndefined();
  });

  // 【補足】差し替えの 2 段階を検証する。
  // 1. beginReplacement: 旧世代のガードを閉じ（assertOpen が例外）、差し替え中は一覧から消える。
  // 2. activateReplacement: 新ランタイムを世代 ID +1 で有効化し、appliedRevision を更新する。
  it('closes the old generation and atomically activates a replacement', () => {
    const runtime = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });
    const replacement = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      trusted: false,
    });
    const registry = createSingleWorkspaceRegistry(runtime);
    const entry = registry.primaryEntry;
    const oldGeneration = entry.current!;

    expect(registry.beginReplacement(entry, 'policy-2')).toBe(true);
    expect(oldGeneration.guard.closed).toBe(true);
    expect(() => oldGeneration.guard.assertOpen()).toThrow(/no longer active/);
    expect(registry.list()).toEqual([]);

    const next = registry.activateReplacement(entry, replacement, 'policy-2');
    expect(next.generationId).toBe(oldGeneration.generationId + 1);
    expect(registry.primary).toBe(replacement);
    expect(registry.list()).toEqual([replacement]);
    expect(entry.appliedRevision).toBe('policy-2');
  });

  // 【補足】表示名（displayName）や永続登録 ID（registrationIds）は差し替え後のランタイムにも引き継がれること。
  // さらに syncRuntimeMetadata で旧ランタイム経由の変更をエントリと現行ランタイムへ反映できることを確認する。
  it('preserves updated workspace metadata across a replacement', () => {
    const runtime = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      displayName: 'Original',
      registrationIds: ['registration-1'],
    });
    const replacement = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      trusted: false,
    });
    const registry = createSingleWorkspaceRegistry(runtime);
    const entry = registry.primaryEntry;

    expect(registry.beginReplacement(entry, 'policy-2')).toBe(true);
    registry.activateReplacement(entry, replacement, 'policy-2');

    expect(replacement.displayName).toBe('Original');
    expect(replacement.registrationIds).toEqual(['registration-1']);

    runtime.displayName = 'Renamed';
    runtime.registrationIds = ['registration-2'];
    registry.syncRuntimeMetadata(runtime);

    expect(entry.displayName).toBe('Renamed');
    expect(entry.registrationIds).toEqual(['registration-2']);
    expect(replacement.displayName).toBe('Renamed');
    expect(replacement.registrationIds).toEqual(['registration-2']);
  });

  // 【補足】差し替えに失敗（blockReplacement）したエントリは blocked 状態で残り、公開一覧からは消えるが
  // 管理向け API（listManaged / listEntries / getEntryByWorkspaceId）では参照できること。
  // primary へのアクセスは「利用不可」で例外になり、後から再度差し替えれば回復できる（世代 ID は 2）。
  it('keeps a failed replacement as a queryable blocked entry', () => {
    const runtime = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });
    const registry = createSingleWorkspaceRegistry(runtime);
    const entry = registry.primaryEntry;

    expect(registry.beginReplacement(entry, 'policy-2')).toBe(true);
    registry.blockReplacement(entry, 'runtime_build_failed');

    expect(registry.list()).toEqual([]);
    expect(registry.listManaged()).toEqual([runtime]);
    expect(registry.listEntries()).toEqual([entry]);
    expect(registry.getEntryByWorkspaceId('ws-primary')).toBe(entry);
    expect(entry.state).toBe('blocked');
    expect(entry.applyError).toBe('runtime_build_failed');
    expect(() => registry.primary).toThrow(/unavailable/);

    const replacement = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      trusted: false,
    });
    expect(registry.beginReplacement(entry, 'policy-3')).toBe(true);
    const recovered = registry.activateReplacement(
      entry,
      replacement,
      'policy-3',
    );
    expect(recovered.generationId).toBe(2);
  });
});

// 【補足】複数ワークスペース用レジストリ（createWorkspaceRegistry）のテスト。
// セッション所有者索引（sessionOwnerIndex）と scanUnindexedOwners（索引に無いとき全ランタイムを走査するか）の
// 組み合わせで resolveLiveSessionOwner の結果（found / not_found / unavailable）がどう変わるかが中心。
describe('createWorkspaceRegistry', () => {
  // 【補足】内部ランタイム（provenance: 'live-conversation'）は公開向け API（list / getBy* / resolveWorkspaceCwd）
  // からは見えないが、管理向け API（listAll / getManaged*）とセッション所有者の解決では見えること。
  // 差し替え中は unavailable を返し（別の所有者へフォールバックしない）、索引のエントリは保持されること。
  // また、内部ランタイムを公開ランタイム（provenance なし）で差し替えようとすると同一性不一致で拒否されること。
  it('hides internal runtimes from ordinary selectors and preserves owner routing', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });
    const internal = makeRuntime('/work/conversations', {
      workspaceId: 'ws-conversations',
      provenance: 'live-conversation',
      removable: false,
      bridge: bridgeWithSummary((sessionId: string) => ({
        sessionId,
        workspaceCwd: '/work/conversations',
      })),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register('live-session', internal.workspaceCwd);
    const registry = createWorkspaceRegistry([primary, internal], {
      sessionOwnerIndex,
      scanUnindexedOwners: false,
    });

    expect(registry.list()).toEqual([primary]);
    expect(registry.listEntries()).toEqual([registry.primaryEntry]);
    expect(registry.getByWorkspaceId(internal.workspaceId)).toBeUndefined();
    expect(registry.getByWorkspaceCwd(internal.workspaceCwd)).toBeUndefined();
    expect(
      registry.getEntryByWorkspaceId(internal.workspaceId),
    ).toBeUndefined();
    expect(registry.resolveWorkspaceCwd(internal.workspaceCwd)).toBeUndefined();
    expect(registry.listAll()).toEqual([primary, internal]);
    expect(registry.getManagedByWorkspaceId(internal.workspaceId)).toBe(
      internal,
    );
    expect(registry.resolveLiveSessionOwner('live-session')).toEqual({
      kind: 'found',
      runtime: internal,
    });

    const entry = registry.getManagedEntryByWorkspaceId(internal.workspaceId)!;
    expect(registry.beginReplacement(entry, 'policy-2')).toBe(true);
    expect(registry.resolveLiveSessionOwner('live-session')).toEqual({
      kind: 'unavailable',
    });
    expect(sessionOwnerIndex.getWorkspaceCwds('live-session')).toEqual([
      internal.workspaceCwd,
    ]);
    expect(() =>
      registry.activateReplacement(
        entry,
        makeRuntime(internal.workspaceCwd, {
          workspaceId: internal.workspaceId,
        }),
        'policy-2',
      ),
    ).toThrow(/identity does not match/);
  });

  // 【補足】同じセッション ID を primary と内部ランタイムの両方が持つ状況で、内部ランタイムが差し替え中なら
  // primary にフォールバックせず unavailable を返すこと（誤ったワークスペースへセッション操作を送らないため）。
  // scanUnindexedOwners=true でも走査に進まないことを確認している。
  it('does not fall back to an ordinary duplicate while an indexed internal owner is unavailable', () => {
    const sessionId = 'duplicate-session';
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary(() => ({
        sessionId,
        workspaceCwd: '/work/primary',
      })),
    });
    const internal = makeRuntime('/work/conversations', {
      workspaceId: 'ws-conversations',
      provenance: 'live-conversation',
      removable: false,
      bridge: bridgeWithSummary(() => ({
        sessionId,
        workspaceCwd: '/work/conversations',
      })),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register(sessionId, primary.workspaceCwd);
    sessionOwnerIndex.register(sessionId, internal.workspaceCwd);
    const registry = createWorkspaceRegistry([primary, internal], {
      sessionOwnerIndex,
      scanUnindexedOwners: true,
    });

    expect(
      registry.beginReplacement(
        registry.getManagedEntryByWorkspaceId(internal.workspaceId)!,
        'policy-2',
      ),
    ).toBe(true);
    expect(registry.resolveLiveSessionOwner(sessionId)).toEqual({
      kind: 'unavailable',
    });
    expect(sessionOwnerIndex.getWorkspaceCwds(sessionId)).toEqual([
      primary.workspaceCwd,
      internal.workspaceCwd,
    ]);
  });

  // 【補足】内部ランタイムをドレイン完了まで進めても（beginDrain → commitDrain → completeDrain）、
  // commitDrain で索引上「利用不可」とマークされているため、ブリッジの removed イベントが来ても索引の cwd は残り、
  // 結果は unavailable のままであること（primary の重複セッションへ誤って解決しない）。
  it('keeps an internal owner unavailable after terminal drain completes', () => {
    const sessionId = 'duplicate-session';
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary(() => ({
        sessionId,
        workspaceCwd: '/work/primary',
      })),
    });
    const internal = makeRuntime('/work/conversations', {
      workspaceId: 'ws-conversations',
      provenance: 'live-conversation',
      removable: false,
      bridge: bridgeWithSummary(() => ({
        sessionId,
        workspaceCwd: '/work/conversations',
      })),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register(sessionId, primary.workspaceCwd);
    sessionOwnerIndex.register(sessionId, internal.workspaceCwd);
    const registry = createWorkspaceRegistry([primary, internal], {
      sessionOwnerIndex,
      scanUnindexedOwners: true,
    });

    expect(registry.beginDrain(internal)).toBe(true);
    registry.commitDrain(internal);
    sessionOwnerIndex.handleBridgeSessionLifecycle({
      type: 'removed',
      sessionId,
      workspaceCwd: internal.workspaceCwd,
    });
    registry.completeDrain(internal);

    expect(registry.listAll()).toEqual([primary]);
    expect(sessionOwnerIndex.getWorkspaceCwds(sessionId)).toEqual([
      primary.workspaceCwd,
      internal.workspaceCwd,
    ]);
    expect(registry.resolveLiveSessionOwner(sessionId)).toEqual({
      kind: 'unavailable',
    });
  });

  // 【補足】list() は登録順を保った凍結（Object.freeze）配列を返し、push すると TypeError になること。
  // primary: true が付いたランタイムが primary として扱われることも確認する。
  it('keeps runtime order frozen and uses the marked primary runtime', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
    });

    const registry = createWorkspaceRegistry([primary, secondary], {
      scanUnindexedOwners: false,
    });

    expect(registry.primary).toBe(primary);
    expect(registry.list()).toEqual([primary, secondary]);
    expect(() => (registry.list() as WorkspaceRuntime[]).push(primary)).toThrow(
      TypeError,
    );
    expect(registry.getByWorkspaceCwd('/work/secondary')).toBe(secondary);
    expect(registry.getByWorkspaceId('ws-secondary')).toBe(secondary);
    expect(registry.resolveWorkspaceCwd('/work/missing')).toBeUndefined();
  });

  // 【補足】不正な構成での生成拒否: 空配列、primary が 0 個または 2 個以上、cwd の重複、ID の重複。
  it('rejects invalid registry construction', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });
    const otherPrimary = makeRuntime('/work/other', {
      workspaceId: 'ws-other',
      primary: true,
    });

    expect(() => createWorkspaceRegistry([])).toThrow(
      /at least one workspace runtime/,
    );
    expect(() =>
      createWorkspaceRegistry([makeRuntime('/work/no-primary')]),
    ).toThrow(/exactly one primary workspace runtime/);
    expect(() => createWorkspaceRegistry([primary, otherPrimary])).toThrow(
      /exactly one primary workspace runtime/,
    );
    expect(() =>
      createWorkspaceRegistry([
        primary,
        makeRuntime('/work/primary', { workspaceId: 'ws-duplicate-cwd' }),
      ]),
    ).toThrow(/Duplicate workspace runtime cwd/);
    expect(() =>
      createWorkspaceRegistry([
        primary,
        makeRuntime('/work/secondary', { workspaceId: 'ws-primary' }),
      ]),
    ).toThrow(/Duplicate workspace runtime id/);
  });

  // 【補足】scanUnindexedOwners=false では索引が唯一の情報源（authoritative）となり、
  // 実際には secondary のブリッジがセッションを持っていても走査せず not_found を返すこと。
  it('does not scan bridges when the authoritative owner index is empty', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary(() => {
        throw new SessionNotFoundError('sess-secondary');
      }),
    });
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      bridge: bridgeWithSummary((sessionId: string) => {
        if (sessionId !== 'sess-secondary') {
          throw new SessionNotFoundError(sessionId);
        }
        return { sessionId, workspaceCwd: '/work/secondary' };
      }),
    });

    const registry = createWorkspaceRegistry([primary, secondary], {
      scanUnindexedOwners: false,
    });

    expect(registry.resolveLiveSessionOwner('sess-secondary')).toEqual({
      kind: 'not_found',
    });
    expect(registry.resolveLiveSessionOwner('missing')).toEqual({
      kind: 'not_found',
    });
  });

  // 【補足】互換モード（scanUnindexedOwners=true）では索引に無いセッションを全ブリッジ走査で見つけ、
  // 見つけた所有者を索引に登録すること。2 回目は索引経由で解決されるため primary のブリッジは
  // 1 回しか呼ばれない（vi.fn() の呼び出し回数で走査が繰り返されないことを確認）。
  it('scans unindexed injected bridges when compatibility mode is enabled', () => {
    const primarySummary = vi.fn(() => {
      throw new SessionNotFoundError('missing');
    });
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      primary: false,
      bridge: bridgeWithSummary((sessionId: string) => ({
        sessionId,
        workspaceCwd: '/work/secondary',
      })),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    const registry = createWorkspaceRegistry(
      [
        makeRuntime('/work/primary', {
          workspaceId: 'ws-primary',
          primary: true,
          bridge: bridgeWithSummary(primarySummary),
        }),
        secondary,
      ],
      { sessionOwnerIndex, scanUnindexedOwners: true },
    );

    expect(registry.resolveLiveSessionOwner('legacy-session')).toEqual({
      kind: 'found',
      runtime: secondary,
    });
    expect(sessionOwnerIndex.getWorkspaceCwds('legacy-session')).toEqual([
      secondary.workspaceCwd,
    ]);

    expect(registry.resolveLiveSessionOwner('legacy-session')).toEqual({
      kind: 'found',
      runtime: secondary,
    });
    expect(primarySummary).toHaveBeenCalledTimes(1);
  });

  // 【補足】索引に所有者があれば、そのランタイムのブリッジだけを確認し、他（primary）のブリッジは呼ばないこと。
  it('uses the session owner index before scanning runtime bridges', () => {
    const primarySummary = vi.fn(() => {
      throw new SessionNotFoundError('sess-secondary');
    });
    const secondarySummary = vi.fn((sessionId: string) => ({
      sessionId,
      workspaceCwd: '/work/secondary',
    }));
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary(primarySummary),
    });
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      bridge: bridgeWithSummary(secondarySummary),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register('sess-secondary', '/work/secondary');

    const registry = createWorkspaceRegistry([primary, secondary], {
      sessionOwnerIndex,
      scanUnindexedOwners: false,
    });

    expect(registry.resolveLiveSessionOwner('sess-secondary')).toEqual({
      kind: 'found',
      runtime: secondary,
    });
    expect(primarySummary).not.toHaveBeenCalled();
    expect(secondarySummary).toHaveBeenCalledWith('sess-secondary');
  });

  // 【補足】索引の所有者のブリッジが SessionNotFoundError を返したら、その古い（stale）索引エントリを削除して
  // not_found とすること。2 回目は索引が空なのでどのブリッジも呼ばれない。
  it('drops stale indexed owners without scanning unrelated runtimes', () => {
    const primarySummary = vi.fn((sessionId: string) => ({
      sessionId,
      workspaceCwd: '/work/primary',
    }));
    const secondarySummary = vi.fn(() => {
      throw new SessionNotFoundError('stale');
    });
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary(primarySummary),
    });
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      bridge: bridgeWithSummary(secondarySummary),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register('stale', '/work/secondary');

    const registry = createWorkspaceRegistry([primary, secondary], {
      sessionOwnerIndex,
      scanUnindexedOwners: false,
    });

    expect(registry.resolveLiveSessionOwner('stale')).toEqual({
      kind: 'not_found',
    });
    expect(primarySummary).not.toHaveBeenCalled();
    expect(secondarySummary).toHaveBeenCalledTimes(1);

    expect(registry.resolveLiveSessionOwner('stale')).toEqual({
      kind: 'not_found',
    });
    expect(primarySummary).not.toHaveBeenCalled();
    expect(secondarySummary).toHaveBeenCalledTimes(1);
  });

  // 【補足】索引が既に存在しないワークスペース（/work/removed）を指していた場合は索引から外し、
  // scanUnindexedOwners=true なら走査で実際の所有者（primary）を見つけて索引を正しい cwd に更新すること。
  it('scans live owners after dropping a stale indexed owner', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary((sessionId: string) => ({
        sessionId,
        workspaceCwd: '/work/primary',
      })),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register('stale', '/work/removed');
    const registry = createWorkspaceRegistry([primary], {
      sessionOwnerIndex,
      scanUnindexedOwners: true,
    });

    expect(registry.resolveLiveSessionOwner('stale')).toEqual({
      kind: 'found',
      runtime: primary,
    });
    expect(sessionOwnerIndex.getWorkspaceCwds('stale')).toEqual([
      primary.workspaceCwd,
    ]);
  });

  // 【補足】両方のブリッジがセッションを持つと答える状況でも、走査無効なら推測で ambiguous を返さず not_found になること。
  it('does not infer ambiguous ownership by scanning bridges', () => {
    const first = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary((sessionId: string) => ({
        sessionId,
        workspaceCwd: '/work/primary',
      })),
    });
    const second = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      bridge: bridgeWithSummary((sessionId: string) => ({
        sessionId,
        workspaceCwd: '/work/secondary',
      })),
    });

    const registry = createWorkspaceRegistry([first, second], {
      scanUnindexedOwners: false,
    });

    expect(registry.resolveLiveSessionOwner('sess-ambiguous')).toEqual({
      kind: 'not_found',
    });
  });

  // 【補足】走査無効時は、ブリッジが例外（SessionNotFoundError 以外）を投げる状態でも呼ばれないため、
  // 例外が漏れずに not_found が返ること。
  it('does not consult bridge summaries for an unindexed session', () => {
    const lookupError = new Error('bridge unavailable');
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary(() => {
        throw lookupError;
      }),
    });

    const registry = createWorkspaceRegistry([primary], {
      scanUnindexedOwners: false,
    });

    expect(registry.resolveLiveSessionOwner('sess')).toEqual({
      kind: 'not_found',
    });
  });

  // 【補足】索引に無いセッションを問い合わせても索引が変化しない（空のまま）こと、どのブリッジも呼ばれないこと。
  it('leaves the index unchanged when an unindexed session is queried', () => {
    const lookupError = new Error('bridge unavailable');
    const primarySummary = vi.fn((sessionId: string) => ({
      sessionId,
      workspaceCwd: '/work/primary',
    }));
    const secondarySummary = vi.fn(() => {
      throw lookupError;
    });
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary(primarySummary),
    });
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      bridge: bridgeWithSummary(secondarySummary),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    const registry = createWorkspaceRegistry([primary, secondary], {
      sessionOwnerIndex,
      scanUnindexedOwners: false,
    });

    expect(registry.resolveLiveSessionOwner('sess')).toEqual({
      kind: 'not_found',
    });
    expect(sessionOwnerIndex.getWorkspaceCwds('sess')).toEqual([]);

    expect(registry.resolveLiveSessionOwner('sess')).toEqual({
      kind: 'not_found',
    });
    expect(primarySummary).not.toHaveBeenCalled();
    expect(secondarySummary).not.toHaveBeenCalled();
  });

  // 【補足】ドレイン（ワークスペース削除）の一連の状態遷移を検証する。
  // 1. primary はドレインできない（beginDrain が false）。
  // 2. ドレイン中は公開一覧から消えるが管理向け一覧には残る。
  // 3. cancelDrain で公開一覧に戻る（ロールバック）。
  // 4. completeDrain で管理一覧からも消え、世代ガードが閉じ、索引からセッションが外れる。
  // 5. 同じ cwd を新しいランタイムとして再登録（add）できる。
  it('hides draining runtimes, rolls back, and releases cwd ownership on completion', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });
    const generationGuard = createWorkspaceGenerationGuard();
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      removable: true,
      generationGuard,
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register('session-secondary', secondary.workspaceCwd);
    const registry = createWorkspaceRegistry([primary, secondary], {
      sessionOwnerIndex,
      scanUnindexedOwners: false,
    });

    expect(registry.beginDrain(primary)).toBe(false);
    expect(registry.beginDrain(secondary)).toBe(true);
    expect(registry.list()).toEqual([primary]);
    expect(registry.listManaged()).toEqual([primary, secondary]);
    expect(registry.getByWorkspaceId(secondary.workspaceId)).toBeUndefined();
    expect(registry.getManagedByWorkspaceId(secondary.workspaceId)).toBe(
      secondary,
    );

    registry.cancelDrain(secondary);
    expect(registry.list()).toEqual([primary, secondary]);
    expect(registry.beginDrain(secondary)).toBe(true);
    registry.completeDrain(secondary);
    expect(registry.listManaged()).toEqual([primary]);
    expect(generationGuard.closed).toBe(true);
    expect(() => generationGuard.assertOpen()).toThrow(/no longer active/);
    expect(sessionOwnerIndex.getWorkspaceCwds('session-secondary')).toEqual([]);

    const replacement = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      removable: true,
    });
    registry.add(replacement);
    expect(registry.getByWorkspaceCwd('/work/secondary')).toBe(replacement);
  });

  // 【補足】commitDrain（削除確定）の時点で世代ガードが閉じること、その後の cancelDrain では
  // 復活しない（ガードが閉じているため active に戻らず、公開検索にも現れない）こと。
  it('closes the generation when removal commits and cannot reactivate it', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
    });
    const generationGuard = createWorkspaceGenerationGuard();
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      removable: true,
      generationGuard,
    });
    const registry = createWorkspaceRegistry([primary, secondary]);

    expect(registry.beginDrain(secondary)).toBe(true);
    registry.commitDrain(secondary);

    expect(generationGuard.closed).toBe(true);
    expect(() => generationGuard.assertOpen()).toThrow(
      'Workspace runtime generation is no longer active.',
    );
    registry.cancelDrain(secondary);
    expect(registry.getByWorkspaceCwd(secondary.workspaceCwd)).toBeUndefined();
  });

  // 【補足】ドレイン中の公開ランタイムはセッション所有者の解決対象から外れる（not_found）が、
  // 索引エントリは消されないこと。cancelDrain 後は索引経由で再び found になることを確認する。
  // （公開ランタイムなので内部ランタイムと違い unavailable ではなく not_found になる点に注意。）
  it('excludes draining owners from indexed and fallback session resolution', () => {
    const primary = makeRuntime('/work/primary', {
      workspaceId: 'ws-primary',
      primary: true,
      bridge: bridgeWithSummary((sessionId: string) => {
        throw new SessionNotFoundError(sessionId);
      }),
    });
    const secondary = makeRuntime('/work/secondary', {
      workspaceId: 'ws-secondary',
      removable: true,
      bridge: bridgeWithSummary((sessionId: string) => ({
        sessionId,
        workspaceCwd: '/work/secondary',
      })),
    });
    const sessionOwnerIndex = createWorkspaceSessionOwnerIndex();
    sessionOwnerIndex.register('indexed', secondary.workspaceCwd);
    const registry = createWorkspaceRegistry([primary, secondary], {
      sessionOwnerIndex,
      scanUnindexedOwners: false,
    });

    expect(registry.beginDrain(secondary)).toBe(true);
    expect(registry.resolveLiveSessionOwner('indexed')).toEqual({
      kind: 'not_found',
    });
    expect(registry.resolveLiveSessionOwner('fallback')).toEqual({
      kind: 'not_found',
    });
    expect(sessionOwnerIndex.getWorkspaceCwds('indexed')).toEqual([
      secondary.workspaceCwd,
    ]);

    registry.cancelDrain(secondary);
    expect(registry.resolveLiveSessionOwner('indexed')).toEqual({
      kind: 'found',
      runtime: secondary,
    });
    expect(registry.resolveLiveSessionOwner('fallback')).toEqual({
      kind: 'not_found',
    });
    expect(sessionOwnerIndex.getWorkspaceCwds('indexed')).toEqual([
      secondary.workspaceCwd,
    ]);
    expect(sessionOwnerIndex.getWorkspaceCwds('fallback')).toEqual([]);
  });
});
