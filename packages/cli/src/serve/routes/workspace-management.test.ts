/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// routes/workspace-management.ts（registerWorkspaceManagementRoutes）の単体・結合テスト。
// qwen serve デーモンのワークスペース管理機能を、WorkspaceRegistry や永続ストア
// （WorkspaceRegistrationStore）・ランタイム削除コントローラをモックに差し替え、supertest で検証する。
// 主な対象:
// - 戻り値ハンドルの publishOwnedRuntime / quarantineOwnedRuntime（デーモン所有の Conversations ランタイム）
// - POST /workspaces（動的登録・スクラッチ作成・永続化・表示名）、PATCH / DELETE /workspaces/:workspace
// - ワークスペース並び順、永続登録の一覧・forget、パス補完候補、ネイティブのディレクトリ選択ダイアログ
// - 別ホストのデーモンへのプロキシ、Git clone 先の予約（reservation）
// 本番での呼び出し元は packages/cli/src/serve/server.ts の registerWorkspaceManagementRoutes(app, {...})。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { _setSandboxMountExistsForTest } from '@qwen-code/acp-bridge/workspacePaths';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import {
  registerWorkspaceManagementRoutes,
  type WorkspaceManagementRouteDeps,
  type WorkspaceRuntimeRemovalController,
} from './workspace-management.js';
import { NativeDirectoryPickerUnavailableError } from '../native-directory-picker.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { tmpdir } from 'node:os';
import { createServer, get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  workspaceRegistrationId,
  WorkspaceRegistrationStoreCommittedError,
  WorkspaceRegistrationStoreLimitError,
  WorkspaceRegistrationStoreTooLargeError,
  type WorkspaceRegistrationStore,
} from '../workspace-registration-store.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { prepareManagedScratchRoot } from '../managed-scratch-workspace.js';
import {
  createWorkspaceGitCloner,
  type GitCloneProcess,
} from '../workspace-git-clone.js';

// 【補足】stderr への診断ログ出力をモック化する。テスト出力を汚さず、
// 「どんなログを出したか」を writeStderrLine の呼び出し履歴で検証できるようにする。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

// Use the canonical tmpdir so the test path matches what
// realpathSync.native resolves (e.g. /tmp → /private/tmp on macOS).
// 正規化済み（実パス）の一時ディレクトリを使い、テスト中のパスが
// realpathSync.native の解決結果（例: macOS では /tmp → /private/tmp）と一致するようにする。
const REAL_DIR = realpathSync.native(tmpdir());
// 【補足】WorkspaceRegistry（workspace-registry.ts）の簡易モック。
// cwd / ID の 2 つのマップでランタイムを引けるようにし、draining 集合で「ドレイン中」を表す。
// - list / getBy* は公開中（ドレイン中を除く）のランタイムだけを返す
// - listManaged / getManagedBy* はドレイン中も含む管理下の全ランタイムを返す
// - beginDrain / cancelDrain / completeDrain / commitDrain / add / syncRuntimeMetadata は
//   vi.fn でラップし、呼び出し有無・引数を検証できるようにしている
// primary は配列の先頭要素とみなす。
function createMockRegistry(
  runtimes: WorkspaceRuntime[] = [],
): WorkspaceRegistry {
  const byCwd = new Map(runtimes.map((r) => [r.workspaceCwd, r]));
  const byId = new Map(runtimes.map((r) => [r.workspaceId, r]));
  const draining = new Set<WorkspaceRuntime>();
  const add = vi.fn((runtime: WorkspaceRuntime) => {
    runtimes.push(runtime);
    byCwd.set(runtime.workspaceCwd, runtime);
    byId.set(runtime.workspaceId, runtime);
  });
  return {
    primary: runtimes[0]!,
    list: () =>
      Object.freeze(
        runtimes.filter((runtime) => !draining.has(runtime)),
      ) as readonly WorkspaceRuntime[],
    listManaged: () =>
      Object.freeze([...runtimes]) as readonly WorkspaceRuntime[],
    getByWorkspaceCwd: (cwd: string) => {
      const runtime = byCwd.get(cwd);
      return runtime && !draining.has(runtime) ? runtime : undefined;
    },
    getManagedByWorkspaceCwd: (cwd: string) => byCwd.get(cwd),
    getByWorkspaceId: (id: string) => {
      const runtime = byId.get(id);
      return runtime && !draining.has(runtime) ? runtime : undefined;
    },
    getManagedByWorkspaceId: (id: string) => byId.get(id),
    syncRuntimeMetadata: vi.fn((runtime: WorkspaceRuntime) => {
      const current = byCwd.get(runtime.workspaceCwd);
      if (!current || current === runtime) return;
      if (runtime.displayName === undefined) {
        delete current.displayName;
      } else {
        current.displayName = runtime.displayName;
      }
      current.registrationIds = [...(runtime.registrationIds ?? [])];
    }),
    resolveWorkspaceCwd: () => undefined,
    resolveLiveSessionOwner: () => ({ kind: 'not_found' }),
    beginDrain: vi.fn((runtime: WorkspaceRuntime) => {
      if (draining.has(runtime)) return false;
      draining.add(runtime);
      return true;
    }),
    cancelDrain: vi.fn((runtime: WorkspaceRuntime) => draining.delete(runtime)),
    commitDrain: vi.fn(),
    completeDrain: vi.fn((runtime: WorkspaceRuntime) => {
      draining.delete(runtime);
      const index = runtimes.indexOf(runtime);
      if (index < 0) return false;
      runtimes.splice(index, 1);
      byCwd.delete(runtime.workspaceCwd);
      byId.delete(runtime.workspaceId);
      return true;
    }),
    add,
  } as unknown as WorkspaceRegistry;
}

// 【補足】テスト用 WorkspaceRuntime を作る。既定は「非プライマリ・信頼済み・削除可能・
// セッション 0 件」のランタイムで、ACP ブリッジは shutdown / killAllSync だけを持つモック。
// overrides で provenance（由来: 'existing' / 'managed-scratch' / 'live-conversation' 等）などを上書きする。
// `Partial<T>` は T の全プロパティを省略可能にしたユーティリティ型。
function makeRuntime(
  cwd: string,
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId: `id-${cwd}`,
    workspaceCwd: cwd,
    primary: false,
    trusted: true,
    removable: true,
    bridge: {
      sessionCount: 0,
      activePromptCount: 0,
      shutdown: vi.fn().mockResolvedValue(undefined),
      killAllSync: vi.fn(),
    },
    ...overrides,
  } as unknown as WorkspaceRuntime;
}

// 【補足】テスト用 Express アプリにルートを登録し、app・依存（deps）・戻り値ハンドルを返す。
// 既定の依存: REAL_DIR をプライマリとするレジストリ、認可ミドルウェア mutate は素通し、
// safeBody はそのまま req.body を返し、createWorkspaceRuntime は makeRuntime(cwd) を返すモック。
// 各テストは overrides で必要な依存（永続ストア・削除コントローラ・予約ルート等）だけを差し替える。
function createApp(overrides?: Partial<WorkspaceManagementRouteDeps>) {
  const app = express();
  app.use(express.json());
  const deps: WorkspaceManagementRouteDeps = {
    workspaceRegistry: createMockRegistry([makeRuntime(REAL_DIR)]),
    mutate: () => (_req: Request, _res: Response, next: () => void) => next(),
    safeBody: (req: Request) => (req.body ?? {}) as Record<string, unknown>,
    createWorkspaceRuntime: vi
      .fn()
      .mockImplementation((cwd: string) => Promise.resolve(makeRuntime(cwd))),
    ...overrides,
  };
  const handle = registerWorkspaceManagementRoutes(app, deps);
  return { app, deps, handle };
}

// 【補足】WorkspaceRuntimeRemovalController（ランタイムのドレイン・破棄を担う。本番実装は
// run-qwen-serve.ts 側）のモック。getActivity は「開始待ちセッション数」だけを引数で変えられ、
// 進行中作業がある（busy）状態を模擬するのに使う。
function createRemovalController(
  pendingSessionStarts = 0,
): WorkspaceRuntimeRemovalController {
  return {
    beginDrain: vi.fn(),
    cancelDrain: vi.fn(),
    completeDrain: vi.fn(),
    getActivity: vi.fn(() => ({
      pendingSessionStarts,
      channelWorkers: 0,
      voiceSessions: 0,
    })),
    disposeRuntime: vi.fn().mockResolvedValue(undefined),
  };
}

// 【補足】handle.publishOwnedRuntime()（デーモン自身が所有するランタイムの生成・公開）のテスト群。
// 本番では server.ts の ConversationRuntimeManager が Live 会話用の Conversations ランタイムを
// 'live-conversation' 由来で公開するときに呼ぶ。入れ子の可否・登録上限・失敗時の破棄・
// トポロジーロック（runWorkspaceTrustOperation）との関係を検証する。
describe('owned workspace runtime publication', () => {
  // 【補足】通常ワークスペースは入れ子（親子関係のパス）を禁止しているが、Live ランタイム
  // （~/Documents/Qwen Code/Conversations）だけはプライマリ（ホーム）配下に置けることを検証する。
  it('allows only the daemon-owned Live runtime to nest under the primary workspace', async () => {
    const registry = createMockRegistry([
      makeRuntime('/Users/test', { primary: true }),
    ]);
    const runtime = makeRuntime(
      '/Users/test/Documents/Qwen Code/Conversations',
      {
        provenance: 'live-conversation',
        removable: false,
      },
    );
    const runtimeRemoval = createRemovalController();
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval,
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        () => undefined,
      ),
    ).resolves.toBe(runtime);
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
  });

  // 【補足】Live 以外（managed-scratch）の所有ランタイムは入れ子を許されず、
  // ランタイム生成（createWorkspaceRuntime）前の受付チェックで拒否されることを検証する。
  it('keeps nested owned runtimes blocked for non-Live provenance', async () => {
    const registry = createMockRegistry([
      makeRuntime('/Users/test', { primary: true }),
    ]);
    const runtime = makeRuntime('/Users/test/nested-scratch', {
      provenance: 'managed-scratch',
    });
    const createWorkspaceRuntime = vi.fn().mockResolvedValue(runtime);
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime,
      runtimeRemoval: createRemovalController(),
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'managed-scratch',
        () => undefined,
      ),
    ).rejects.toThrow('nests with an existing workspace');
    expect(createWorkspaceRuntime).not.toHaveBeenCalled();
  });

  // 【補足】逆方向の入れ子（Live ルートの配下に既存ワークスペースがある）は Live でも拒否される。
  it('does not let the Live root contain an existing workspace', async () => {
    const registry = createMockRegistry([
      makeRuntime('/Users/test/Documents/Qwen Code/Conversations/project', {
        primary: true,
      }),
    ]);
    const runtime = makeRuntime(
      '/Users/test/Documents/Qwen Code/Conversations',
      {
        provenance: 'live-conversation',
        removable: false,
      },
    );
    const createWorkspaceRuntime = vi.fn().mockResolvedValue(runtime);
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime,
      runtimeRemoval: createRemovalController(),
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        () => undefined,
      ),
    ).rejects.toThrow('nests with an existing workspace');
    expect(createWorkspaceRuntime).not.toHaveBeenCalled();
  });

  // 【補足】公開成功時は、検証コールバックに生成済みランタイムが渡り、registry 登録と
  // runtimeRemoval.runtimeAdded フック（POST /workspaces と共通の後処理）が呼ばれ、破棄はされない。
  it('shares registry publication and runtime-added hooks', async () => {
    const registry = createMockRegistry([
      makeRuntime('/primary', { primary: true }),
    ]);
    const runtime = makeRuntime('/owned-live', {
      provenance: 'live-conversation',
      removable: false,
    });
    const runtimeRemoval = createRemovalController();
    runtimeRemoval.runtimeAdded = vi.fn().mockResolvedValue(undefined);
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval,
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        (candidate) => {
          expect(candidate).toBe(runtime);
        },
      ),
    ).resolves.toBe(runtime);

    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
    expect(runtimeRemoval.runtimeAdded).toHaveBeenCalledWith(runtime);
    expect(runtimeRemoval.disposeRuntime).not.toHaveBeenCalled();
  });

  // 【補足】検証コールバックが例外を投げたら、未公開の候補ランタイムは即座に破棄
  // （disposeRuntime(…, 'workspace_removed')）され、ACP 子プロセス等が残らないことを検証する。
  it('immediately disposes a candidate rejected before publication', async () => {
    const registry = createMockRegistry([
      makeRuntime('/primary', { primary: true }),
    ]);
    const runtime = makeRuntime('/owned-invalid', {
      provenance: 'live-conversation',
      removable: false,
    });
    const runtimeRemoval = createRemovalController();
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval,
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        () => {
          throw new Error('ownership rejected');
        },
      ),
    ).rejects.toThrow('ownership rejected');

    expect(registry.getManagedByWorkspaceCwd(runtime.workspaceCwd)).toBe(
      undefined,
    );
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      runtime,
      'workspace_removed',
    );
  });

  // 【補足】生成されたランタイムが primary だった場合（ファクトリの不整合）は登録せず拒否・破棄する。
  it('rejects and disposes a primary owned-runtime candidate', async () => {
    const registry = createMockRegistry([
      makeRuntime('/primary', { primary: true }),
    ]);
    const runtime = makeRuntime('/owned-primary', {
      primary: true,
      provenance: 'live-conversation',
      removable: false,
    });
    const runtimeRemoval = createRemovalController();
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval,
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        () => undefined,
      ),
    ).rejects.toThrow('Daemon-owned workspace runtime must not be primary');

    expect(registry.add).not.toHaveBeenCalled();
    expect(registry.getManagedByWorkspaceCwd(runtime.workspaceCwd)).toBe(
      undefined,
    );
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      runtime,
      'workspace_removed',
    );
  });

  // 【補足】非同期の検証（Promise を reject）で失敗した場合も同様に破棄され、
  // runtimeAdded フックは呼ばれないことを検証する。
  it('disposes a candidate rejected by final pre-publication validation', async () => {
    const registry = createMockRegistry([
      makeRuntime('/primary', { primary: true }),
    ]);
    const runtime = makeRuntime('/owned-invalid-before-publication', {
      provenance: 'live-conversation',
      removable: false,
    });
    const runtimeRemoval = createRemovalController();
    runtimeRemoval.runtimeAdded = vi.fn().mockResolvedValue(undefined);
    const validate = vi
      .fn()
      .mockRejectedValueOnce(new Error('root changed before publication'));
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval,
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        validate,
      ),
    ).rejects.toThrow('root changed before publication');

    expect(validate).toHaveBeenCalledOnce();
    expect(registry.getManagedByWorkspaceCwd(runtime.workspaceCwd)).toBe(
      undefined,
    );
    expect(runtimeRemoval.runtimeAdded).not.toHaveBeenCalled();
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      runtime,
      'workspace_removed',
    );
  });

  // 【補足】検証が終わるまで（validationGate の Promise を解放するまで）は候補を registry に載せず、
  // トポロジーロック（runWorkspaceTrustOperation）も取らないことを検証する。
  // 遅い検証の間に他の登録・信頼変更を止めてしまわないための設計。
  // vi.waitFor は条件が満たされるまで繰り返し評価して待つヘルパー。
  it('keeps a candidate unpublished and the topology lock free during final validation', async () => {
    const registry = createMockRegistry([
      makeRuntime('/primary', { primary: true }),
    ]);
    const runtime = makeRuntime('/owned-pending-validation', {
      provenance: 'live-conversation',
      removable: false,
    });
    let releaseValidation: (() => void) | undefined;
    const validationGate = new Promise<void>((resolve) => {
      releaseValidation = resolve;
    });
    const validate = vi.fn(async () => validationGate);
    const runWorkspaceTrustOperation = vi.fn(async (operation) => operation());
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval: createRemovalController(),
      runWorkspaceTrustOperation,
    });

    const publication = handle.publishOwnedRuntime(
      runtime.workspaceCwd,
      'live-conversation',
      validate,
    );
    await vi.waitFor(() => expect(validate).toHaveBeenCalledOnce());
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBeUndefined();
    expect(
      registry.getManagedByWorkspaceCwd(runtime.workspaceCwd),
    ).toBeUndefined();
    expect(registry.add).not.toHaveBeenCalled();
    expect(runWorkspaceTrustOperation).not.toHaveBeenCalled();

    releaseValidation?.();
    await expect(publication).resolves.toBe(runtime);
    expect(registry.add).toHaveBeenCalledOnce();
    expect(runWorkspaceTrustOperation).toHaveBeenCalledTimes(1);
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
  });
});

// 【補足】handle.quarantineOwnedRuntime()（所有 Conversations ランタイムの隔離・破棄）と、
// 所有ランタイムに対する登録上限の扱いのテスト群。本番では server.ts の
// ConversationRuntimeManager が Conversations ルートの改ざん等を検知したときに呼ぶ。
describe('owned Conversations runtime quarantine', () => {
  // 【補足】隔離はドレイン開始 → 確定 → 破棄 → 完了の順で進み、永続ストアへの書き込みや
  // ドレインの取り消し（rollback）を行わず、onWorkspaceRemoved 通知まで届くことを検証する。
  it('drains and disposes the internal runtime without persistence or rollback', async () => {
    const runtime = makeRuntime('/owned-live', {
      provenance: 'live-conversation',
      removable: false,
    });
    const registry = createMockRegistry([runtime]);
    const runtimeRemoval = createRemovalController();
    const onWorkspaceRemoved = vi.fn();
    const { handle } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      onWorkspaceRemoved,
    });

    await expect(
      handle.quarantineOwnedRuntime(runtime),
    ).resolves.toBeUndefined();

    expect(registry.beginDrain).toHaveBeenCalledWith(runtime);
    expect(runtimeRemoval.beginDrain).toHaveBeenCalledWith(runtime);
    expect(registry.commitDrain).toHaveBeenCalledWith(runtime);
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      runtime,
      'workspace_removed',
    );
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledWith(runtime);
    expect(registry.completeDrain).toHaveBeenCalledWith(runtime);
    expect(onWorkspaceRemoved).toHaveBeenCalledWith(runtime.workspaceCwd);
    expect(runtimeRemoval.cancelDrain).not.toHaveBeenCalled();
    expect(registry.cancelDrain).not.toHaveBeenCalled();
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
  });

  // 【補足】破棄に失敗した（子プロセスが確実に止まったと証明できない）場合は、
  // ドレイン状態のまま残す（公開一覧からは消えるが管理下には残る）ことを検証する。
  // 危険な可能性のあるランタイムを再び公開してしまわないための安全側の動作。
  it('keeps the runtime draining when disposal cannot be proven', async () => {
    const runtime = makeRuntime('/owned-live', {
      provenance: 'live-conversation',
      removable: false,
    });
    const registry = createMockRegistry([runtime]);
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.disposeRuntime).mockRejectedValueOnce(
      new Error('dispose failed'),
    );
    const { handle } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
    });

    await expect(handle.quarantineOwnedRuntime(runtime)).rejects.toThrow(
      'Failed to quarantine the Conversations runtime',
    );

    expect(runtimeRemoval.completeDrain).not.toHaveBeenCalled();
    expect(registry.completeDrain).not.toHaveBeenCalled();
    expect(runtimeRemoval.cancelDrain).not.toHaveBeenCalled();
    expect(registry.cancelDrain).not.toHaveBeenCalled();
    expect(registry.getByWorkspaceId(runtime.workspaceId)).toBeUndefined();
    expect(registry.getManagedByWorkspaceId(runtime.workspaceId)).toBe(runtime);
  });

  // 【補足】通常のユーザーワークスペースは隔離対象外で、ドレイン状態に触れる前に拒否される。
  it('rejects non-Conversations runtimes before touching drain state', async () => {
    const runtime = makeRuntime('/ordinary', {
      provenance: 'existing',
      removable: true,
    });
    const registry = createMockRegistry([runtime]);
    const runtimeRemoval = createRemovalController();
    const { handle } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
    });

    await expect(handle.quarantineOwnedRuntime(runtime)).rejects.toThrow(
      'Only the owned Conversations runtime may be quarantined',
    );
    expect(registry.beginDrain).not.toHaveBeenCalled();
    expect(runtimeRemoval.beginDrain).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーワークスペースで登録上限（256 件、MAX_REGISTERED_WORKSPACES）が埋まっていても、
  // 内部用の Live ランタイムは上限に数えず公開できることを検証する。
  it('publishes the owned Live runtime when user workspaces fill the registration limit', async () => {
    const runtimes = [makeRuntime('/primary', { primary: true })];
    for (let index = 1; index < 256; index++) {
      runtimes.push(makeRuntime(`/user-${index}`));
    }
    const registry = createMockRegistry(runtimes);
    const runtime = makeRuntime('/owned-live-at-limit', {
      provenance: 'live-conversation',
      removable: false,
    });
    const { handle } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      runtimeRemoval: createRemovalController(),
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'live-conversation',
        () => undefined,
      ),
    ).resolves.toBe(runtime);
    expect(registry.getByWorkspaceCwd(runtime.workspaceCwd)).toBe(runtime);
  });

  // 【補足】一方 managed-scratch 由来は上限の対象で、上限到達時はランタイム生成前に拒否される。
  it('keeps the registration limit binding for non-owned provenance', async () => {
    const runtimes = [makeRuntime('/primary', { primary: true })];
    for (let index = 1; index < 256; index++) {
      runtimes.push(makeRuntime(`/user-${index}`));
    }
    const runtime = makeRuntime('/scratch-at-limit', {
      provenance: 'managed-scratch',
    });
    const createWorkspaceRuntime = vi.fn().mockResolvedValue(runtime);
    const { handle } = createApp({
      workspaceRegistry: createMockRegistry(runtimes),
      createWorkspaceRuntime,
      runtimeRemoval: createRemovalController(),
    });

    await expect(
      handle.publishOwnedRuntime(
        runtime.workspaceCwd,
        'managed-scratch',
        () => undefined,
      ),
    ).rejects.toThrow('Workspace registration limit reached');
    expect(createWorkspaceRuntime).not.toHaveBeenCalled();
  });
});

// 【補足】POST /workspaces（ワークスペースの動的登録）のテスト群。
// body は { cwd, persist?, displayName? }（既存ディレクトリの登録）か { kind: 'scratch' }
// （デーモン管理下の一時ワークスペース作成）のいずれか。入力検証・予約パス・登録上限・
// スクラッチ作成・表示名・永続ストアへの保存（persist）とロールバックを検証する。
// beforeEach の vi.clearAllMocks() で、モック化した writeStderrLine 等の呼び出し履歴をテストごとに消す。
describe('POST /workspaces', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】reservedWorkspaceRoots（Conversations のルート）自身・その子・未作成の子・
  // そこを指すシンボリックリンクはすべて 409 conversation_workspace_reserved で拒否され、
  // 親ディレクトリは登録できることを検証する（実パス解決後に予約判定していることの確認）。
  it('reserves the Conversations root and its children but allows its parent', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-conversations-reserved-'));
    const reserved = join(parent, 'conversations');
    const child = join(reserved, 'child');
    const missingChild = join(reserved, 'missing');
    const alias = join(parent, 'conversation-alias');
    await mkdir(child, { recursive: true });
    await symlink(reserved, alias, 'dir');
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/unrelated-primary', { primary: true }),
        ]),
        reservedWorkspaceRoots: [reserved],
        runtimeRemoval: createRemovalController(),
      });

      for (const cwd of [reserved, child, missingChild, alias]) {
        const response = await request(app)
          .post('/workspaces')
          .send({ cwd, persist: false });
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({
          code: 'conversation_workspace_reserved',
        });
      }

      await expect(
        request(app).post('/workspaces').send({ cwd: parent, persist: false }),
      ).resolves.toMatchObject({ status: 201 });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】トークン未設定のループバック開発環境を模擬し、mutate({ strict: true }) が 401 を返す設定にする。
  // スクラッチ作成は通常の mutate() で通る（任意パスに触れないため）一方、既存パスの登録は
  // strict 認可が必要で 401 になることを検証する。既存ディレクトリを登録させる操作の方が危険なため。
  it('allows scratch creation but protects existing paths in loopback development', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const mutate = vi.fn(
        (options?: { strict?: boolean }) =>
          (_req: Request, res: Response, next: () => void) => {
            if (options?.strict) {
              res.status(401).json({ code: 'token_required' });
              return;
            }
            next();
          },
      );
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([makeRuntime('/workspace')]),
        managedScratchRoot: root,
        runtimeRemoval: createRemovalController(),
        mutate,
      });

      const scratch = await request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' });
      const existing = await request(app)
        .post('/workspaces')
        .send({ cwd: REAL_DIR });

      expect(scratch.status).toBe(201);
      expect(existing.status).toBe(401);
      expect(mutate).toHaveBeenCalledWith();
      expect(mutate).toHaveBeenCalledWith({ strict: true });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】内部用（live-conversation）ランタイムがスクラッチのルートにあっても、
  // 入れ子判定の対象外としてスクラッチ作成を妨げないことを検証する。
  it('does not let the internal Conversations runtime block scratch creation', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-live-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const internal = makeRuntime(root.canonicalRoot, {
        provenance: 'live-conversation',
      });
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/workspace', { primary: true }),
          internal,
        ]),
        managedScratchRoot: root,
        runtimeRemoval: createRemovalController(),
      });

      const response = await request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' });

      expect(response.status).toBe(201);
      expect(response.body.cwd).toMatch(/scratch-/u);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】primary 1 + 内部 1 + ユーザー 254 = 256 件の状態で、内部ランタイムを数えなければ
  // ユーザー分は 255 件なので、もう 1 件登録できる（201）ことを検証する。
  it('does not count the internal Conversations runtime against the user workspace limit', async () => {
    const runtimes = [makeRuntime('/primary', { primary: true })];
    runtimes.push(
      makeRuntime('/owned-live', {
        provenance: 'live-conversation',
        removable: false,
      }),
    );
    for (let index = 1; index <= 254; index++) {
      runtimes.push(makeRuntime(`/user-${index}`));
    }
    const added = await mkdtemp(join(REAL_DIR, 'qws-limit-'));
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry(runtimes),
        runtimeRemoval: createRemovalController(),
      });

      const response = await request(app)
        .post('/workspaces')
        .send({ cwd: added, persist: false });

      expect(response.status).toBe(201);
    } finally {
      await rm(added, { recursive: true, force: true });
    }
  });

  // 【補足】ユーザー分が 256 件（primary + 255）に達していれば、内部ランタイムの有無に関係なく
  // 409 workspace_limit_reached になることを検証する（上限が緩みすぎていないことの確認）。
  it('keeps the user workspace limit binding with the internal runtime published', async () => {
    const runtimes = [makeRuntime('/primary', { primary: true })];
    runtimes.push(
      makeRuntime('/owned-live', {
        provenance: 'live-conversation',
        removable: false,
      }),
    );
    for (let index = 1; index <= 255; index++) {
      runtimes.push(makeRuntime(`/user-${index}`));
    }
    const added = await mkdtemp(join(REAL_DIR, 'qws-limit-full-'));
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry(runtimes),
        runtimeRemoval: createRemovalController(),
      });

      const response = await request(app)
        .post('/workspaces')
        .send({ cwd: added, persist: false });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'workspace_limit_reached',
      });
    } finally {
      await rm(added, { recursive: true, force: true });
    }
  });

  // 【補足】Live ランタイムの公開がランタイム生成待ち（releaseCreation を呼ぶまで未解決の Promise）の
  // 状態でも、その進行中の内部公開をユーザー上限の見込み件数に数えないことを検証する。
  it('does not count an in-flight owned publication against the user workspace limit', async () => {
    const runtimes = [makeRuntime('/primary', { primary: true })];
    for (let index = 1; index <= 254; index++) {
      runtimes.push(makeRuntime(`/user-${index}`));
    }
    const ownedRuntime = makeRuntime('/owned-live-inflight', {
      provenance: 'live-conversation',
      removable: false,
    });
    let releaseCreation: ((runtime: WorkspaceRuntime) => void) | undefined;
    const createWorkspaceRuntime = vi.fn().mockImplementation((cwd: string) =>
      cwd === ownedRuntime.workspaceCwd
        ? new Promise<WorkspaceRuntime>((resolve) => {
            releaseCreation = resolve;
          })
        : Promise.resolve(makeRuntime(cwd)),
    );
    const added = await mkdtemp(join(REAL_DIR, 'qws-limit-inflight-'));
    const { app, handle } = createApp({
      workspaceRegistry: createMockRegistry(runtimes),
      createWorkspaceRuntime,
      runtimeRemoval: createRemovalController(),
    });
    try {
      const publication = handle.publishOwnedRuntime(
        ownedRuntime.workspaceCwd,
        'live-conversation',
        () => undefined,
      );
      await vi.waitFor(() => {
        expect(createWorkspaceRuntime).toHaveBeenCalledWith(
          ownedRuntime.workspaceCwd,
          { provenance: 'live-conversation' },
        );
      });

      const response = await request(app)
        .post('/workspaces')
        .send({ cwd: added, persist: false });

      expect(response.status).toBe(201);
      releaseCreation?.(ownedRuntime);
      await expect(publication).resolves.toBe(ownedRuntime);
    } finally {
      releaseCreation?.(ownedRuntime);
      await rm(added, { recursive: true, force: true });
    }
  });

  // 【補足】ランタイムファクトリが注入されていない構成では動的登録自体が未対応（501）。
  it('returns 501 when createWorkspaceRuntime is not provided', async () => {
    const { app } = createApp({ createWorkspaceRuntime: undefined });
    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: '/some/path' });
    expect(res.status).toBe(501);
    expect(res.body.code).toBe('not_implemented');
  });

  // 【補足】cwd 未指定は 400 invalid_path。
  it('returns 400 for missing cwd', async () => {
    const { app } = createApp();
    const res = await request(app).post('/workspaces').send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
  });

  // 【補足】kind による判別共用体（discriminated union）形式のリクエストの検証。
  // 未知の kind や、scratch に cwd / persist / displayName / 余分なフィールドを付けたものは
  // 400 invalid_workspace_request。%j は値を JSON 文字列としてテスト名に埋め込む書式。
  it.each([
    { kind: 'unknown' },
    { kind: 'scratch', cwd: REAL_DIR },
    { kind: 'scratch', persist: false },
    { kind: 'scratch', displayName: 'Scratch' },
    { kind: 'scratch', extra: true },
  ])('rejects invalid discriminated requests: %j', async (body) => {
    const { app } = createApp();
    const res = await request(app).post('/workspaces').send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_workspace_request');
  });

  // 【補足】スクラッチ作成には managedScratchRoot と runtimeRemoval の両方（所有・後始末の契約）が
  // 必要で、欠けていれば 501 scratch_not_available になる。
  it('returns 501 when the complete scratch ownership contract is absent', async () => {
    const { app } = createApp();
    const res = await request(app)
      .post('/workspaces')
      .send({ kind: 'scratch' });
    expect(res.status).toBe(501);
    expect(res.body.code).toBe('scratch_not_available');
  });

  // 【補足】スクラッチは provenance 'managed-scratch' で生成された信頼済み・一時的（ephemeral）な
  // ランタイムとして registry にだけ登録され、永続ストア（store.add）には保存されないことを検証する。
  it('creates a trusted ephemeral runtime with managed provenance', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const runtimeRemoval = createRemovalController();
      const factory = vi.fn((cwd: string) =>
        Promise.resolve(makeRuntime(cwd, { trusted: true })),
      );
      const storeAdd = vi.fn();
      const { app, deps } = createApp({
        workspaceRegistry: createMockRegistry([makeRuntime('/workspace')]),
        createWorkspaceRuntime: factory,
        managedScratchRoot: root,
        runtimeRemoval,
        workspaceRegistrationStore: {
          add: storeAdd,
        } as unknown as WorkspaceRegistrationStore,
      });

      const res = await request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        primary: false,
        trusted: true,
        persisted: false,
      });
      expect(factory).toHaveBeenCalledWith(res.body.cwd, {
        provenance: 'managed-scratch',
      });
      expect(deps.workspaceRegistry.add).toHaveBeenCalledOnce();
      expect(storeAdd).not.toHaveBeenCalled();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】スクラッチルート配下に残ったディレクトリを cwd 指定で再登録すると、provenance は
  // 'existing' 扱いになり、スクラッチ時の自動信頼は復元されない（trusted=false）ことを検証する。
  // 新規スクラッチ（kind: 'scratch'）のほうは引き続き managed-scratch で信頼済みになる。
  it('re-registers a scratch child as existing without restoring managed trust', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const retained = join(root.canonicalRoot, 'scratch-retained');
      await mkdir(retained);
      const factory = vi.fn((cwd: string, options: { provenance: string }) =>
        Promise.resolve(
          makeRuntime(cwd, {
            trusted: options.provenance === 'managed-scratch',
          }),
        ),
      );
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([makeRuntime('/workspace')]),
        createWorkspaceRuntime: factory,
        managedScratchRoot: root,
        runtimeRemoval: createRemovalController(),
      });

      const existing = await request(app)
        .post('/workspaces')
        .send({ cwd: retained });
      const sibling = await request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' });

      expect(existing.status).toBe(201);
      expect(existing.body.trusted).toBe(false);
      expect(sibling.status).toBe(201);
      expect(sibling.body.trusted).toBe(true);
      expect(factory).toHaveBeenNthCalledWith(1, retained, {
        provenance: 'existing',
      });
      expect(factory).toHaveBeenNthCalledWith(2, sibling.body.cwd, {
        provenance: 'managed-scratch',
      });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】スクラッチルート配下でも scratch-* 形式でないディレクトリの登録は、
  // 409 scratch_root_conflict で拒否される（管理領域の汚染を防ぐ）。
  it('rejects ordinary registration inside a reserved non-scratch descendant', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const reserved = join(root.canonicalRoot, 'project');
      await mkdir(reserved);
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([makeRuntime('/workspace')]),
        managedScratchRoot: root,
      });

      const res = await request(app)
        .post('/workspaces')
        .send({ cwd: reserved });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('scratch_root_conflict');
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】スクラッチ用ディレクトリ作成後にランタイム生成が失敗しても、ディレクトリは削除せず残し、
  // その場所を stderr に "retained directory: …" と記録することを検証する（データ消失を避ける設計）。
  it('preserves a created directory when runtime construction fails', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([makeRuntime('/workspace')]),
        createWorkspaceRuntime: vi
          .fn()
          .mockRejectedValue(new Error('construction failed')),
        managedScratchRoot: root,
        runtimeRemoval: createRemovalController(),
      });

      const res = await request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' });

      expect(res.status).toBe(500);
      const [retained] = await readdir(root.canonicalRoot);
      expect(retained).toMatch(/^scratch-/);
      expect(writeStderrLine).toHaveBeenCalledWith(
        expect.stringContaining(
          `retained directory: ${join(root.canonicalRoot, retained!)}`,
        ),
      );
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】登録上限の枠取りの競合テスト。255 件登録済みの状態でスクラッチ作成を開始し、
  // ファイル操作（await で制御が他へ移る）中に別の登録が来ても、スクラッチが先に 1 枠を
  // 確保しているため後者は 409 になり、最終的に 256 件ちょうどになることを検証する。
  // `let releaseFactory!:` の `!` は確定代入アサーション（後で必ず代入されるとコンパイラに伝える）。
  it('reserves capacity before scratch filesystem work can yield', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    const existingDir = await mkdtemp(join(REAL_DIR, 'qws-existing-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const registry = createMockRegistry(
        Array.from({ length: 255 }, (_, index) =>
          makeRuntime(`/workspace-${index}`),
        ),
      );
      let releaseFactory!: () => void;
      const blocked = new Promise<void>((resolve) => {
        releaseFactory = resolve;
      });
      const { app } = createApp({
        workspaceRegistry: registry,
        createWorkspaceRuntime: vi.fn(async (cwd: string) => {
          await blocked;
          return makeRuntime(cwd);
        }),
        managedScratchRoot: root,
        runtimeRemoval: createRemovalController(),
      });

      const scratchPromise = request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' })
        .then((response) => response);
      await vi.waitFor(async () => {
        expect(await readdir(root.canonicalRoot)).toHaveLength(1);
      });
      const existing = await request(app)
        .post('/workspaces')
        .send({ cwd: existingDir });
      releaseFactory();

      expect(existing.status).toBe(409);
      expect(existing.body.code).toBe('workspace_limit_reached');
      expect((await scratchPromise).status).toBe(201);
      expect(registry.listManaged()).toHaveLength(256);
    } finally {
      await Promise.all([
        rm(parent, { recursive: true, force: true }),
        rm(existingDir, { recursive: true, force: true }),
      ]);
    }
  });

  // 【補足】デーモン終了時のシール（handle.sealAndWait()）は、生成途中のランタイムを待ってから完了し、
  // 生成されたランタイムは登録せずに 1 回だけ破棄し、リクエストには 503 を返すことを検証する。
  // `await Promise.resolve()` でマイクロタスクを 1 周させ、シールがまだ完了していないことを確認している。
  it('sealing waits for construction and disposes an unregistered runtime once', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const runtimeRemoval = createRemovalController();
      let releaseFactory!: () => void;
      const blocked = new Promise<void>((resolve) => {
        releaseFactory = resolve;
      });
      const runtime = makeRuntime('/placeholder');
      const factory = vi.fn(async (cwd: string) => {
        await blocked;
        return { ...runtime, workspaceCwd: cwd } as WorkspaceRuntime;
      });
      const registry = createMockRegistry([makeRuntime('/workspace')]);
      const { app, handle } = createApp({
        workspaceRegistry: registry,
        createWorkspaceRuntime: factory,
        managedScratchRoot: root,
        runtimeRemoval,
      });
      const responsePromise = request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' })
        .then((response) => response);
      await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
      let sealed = false;
      const sealPromise = handle.sealAndWait().then(() => {
        sealed = true;
      });
      await Promise.resolve();
      expect(sealed).toBe(false);
      releaseFactory();
      await sealPromise;

      expect((await responsePromise).status).toBe(503);
      expect(registry.add).not.toHaveBeenCalled();
      expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】スクラッチ用に生成したランタイムが未信頼（契約違反）なら登録せず破棄し 500 を返す。
  // ディレクトリ自体は残る（1 件のまま）。
  it('disposes a runtime that violates the managed scratch contract', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-scratch-route-'));
    try {
      const root = prepareManagedScratchRoot(join(parent, 'root'), []);
      const runtimeRemoval = createRemovalController();
      const { app, deps } = createApp({
        workspaceRegistry: createMockRegistry([makeRuntime('/workspace')]),
        createWorkspaceRuntime: vi.fn((cwd: string) =>
          Promise.resolve(makeRuntime(cwd, { trusted: false })),
        ),
        managedScratchRoot: root,
        runtimeRemoval,
      });

      const res = await request(app)
        .post('/workspaces')
        .send({ kind: 'scratch' });

      expect(res.status).toBe(500);
      expect(deps.workspaceRegistry.add).not.toHaveBeenCalled();
      expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
      expect(await readdir(root.canonicalRoot)).toHaveLength(1);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】以下 4 件は cwd / persist の基本的な入力検証（空白のみ・相対パス・非 boolean・長すぎるパス）。
  it('returns 400 for empty cwd', async () => {
    const { app } = createApp();
    const res = await request(app).post('/workspaces').send({ cwd: '   ' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
  });

  it('returns 400 for relative path', async () => {
    const { app } = createApp();
    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: 'relative/path' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
  });

  it('returns 400 for a non-boolean persist flag', async () => {
    const { app } = createApp();
    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: 'yes' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_persist_flag');
  });

  it('returns 400 for path exceeding max length', async () => {
    const { app } = createApp();
    const longPath = '/' + 'a'.repeat(5000);
    const res = await request(app).post('/workspaces').send({ cwd: longPath });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
  });

  // #7139 wiring: with a container sandbox active, a Windows-shaped cwd is
  // translated to its bind mount BEFORE the absolute-path guard — the 400
  // moves from the isAbsolute rejection to the (deeper) existence check,
  // because the root-level translated mount cannot exist in a test.
  //
  // 日本語
  // #7139 の配線確認: コンテナサンドボックスが有効なとき、Windows 形式の cwd は絶対パス検査の
  // 「前に」バインドマウント先へ変換される。そのため 400 の原因は isAbsolute による拒否から、
  // より後段の存在確認へと移る（変換後のルート直下のマウントはテスト環境には存在し得ないため）。
  // 【補足】SANDBOX 環境変数を vi.stubEnv で設定し、_setSandboxMountExistsForTest で
  // '/c/qwen-repro' のマウントが存在するとみなさせる。it.skipIf で Windows 上ではスキップする。
  it.skipIf(process.platform === 'win32')(
    'translates a Windows-shaped cwd past the absolute-path guard in a sandbox',
    async () => {
      vi.stubEnv('SANDBOX', 'qwen-code-sandbox-0');
      _setSandboxMountExistsForTest((p) => p === '/c/qwen-repro');
      try {
        const { app } = createApp();
        const res = await request(app)
          .post('/workspaces')
          .send({ cwd: 'C:\\qwen-repro' });
        expect(res.status).toBe(400);
        // Past the guard: the failure is now the realpath existence check,
        // not the absolute-path rejection.
        // 検査は通過済み: 失敗理由は絶対パスの拒否ではなく、realpath による存在確認になっている。
        expect(res.body.error).toBe('Path does not exist or is not accessible');
      } finally {
        vi.unstubAllEnvs();
        _setSandboxMountExistsForTest(undefined);
      }
    },
  );

  // 【補足】サンドボックス外（SANDBOX が空）では変換されず、従来どおり「絶対パスでない」として拒否される。
  it.skipIf(process.platform === 'win32')(
    'still rejects a Windows-shaped cwd outside a sandbox',
    async () => {
      vi.stubEnv('SANDBOX', '');
      try {
        const { app } = createApp();
        const res = await request(app)
          .post('/workspaces')
          .send({ cwd: 'C:\\qwen-repro' });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('`cwd` must be an absolute path');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】存在しないパスは 400 invalid_path（realpath 解決に失敗する）。
  it('returns 400 when path does not exist', async () => {
    const { app } = createApp();
    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: '/nonexistent_path_abc123xyz' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
  });

  // 【補足】正規化後に同じパスのワークスペースが既にあれば 409 workspace_exists。
  it('returns 409 for duplicate workspace (same canonical path)', async () => {
    // Registry already has REAL_DIR; posting it again should 409.
    // レジストリには既に REAL_DIR がある。もう一度 POST すると 409 になるはず。
    const { app } = createApp();
    const res = await request(app).post('/workspaces').send({ cwd: REAL_DIR });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('workspace_exists');
  });

  it('returns 201 on successful registration', async () => {
    // Use /tmp (exists, is a dir) but ensure it's NOT in the registry.
    // /tmp（存在するディレクトリ）を使うが、レジストリには入っていない状態にしておく。
    // 【補足】persist 未指定ならプロセス内だけの登録で、応答に persisted プロパティは付かない。
    // 生成時の provenance は 'existing'（ユーザーの既存ディレクトリ）になる。
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([makeRuntime('/some-other-dir')]),
    });
    const res = await request(app).post('/workspaces').send({ cwd: REAL_DIR });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: expect.any(String),
      cwd: expect.any(String),
      primary: false,
      trusted: true,
    });
    expect(res.body).not.toHaveProperty('persisted');
    expect(deps.createWorkspaceRuntime).toHaveBeenCalledWith(REAL_DIR, {
      provenance: 'existing',
    });
  });

  // 【補足】非公開の Live ランタイム（Documents/Qwen Code/Conversations）を含む親ディレクトリは
  // 登録できる（入れ子判定で Live ランタイムを考慮しない）ことを検証する。
  // ホームディレクトリをワークスペースとして登録できなくなるのを防ぐため。
  it('does not expose the hidden Live runtime to workspace nesting checks', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-live-parent-'));
    const liveRoot = join(parent, 'Documents', 'Qwen Code', 'Conversations');
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/some-other-dir', { primary: true }),
          makeRuntime(liveRoot, {
            provenance: 'live-conversation',
            removable: false,
          }),
        ]),
      });

      const res = await request(app).post('/workspaces').send({ cwd: parent });

      expect(res.status).toBe(201);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】一方、Live ランタイムの内側にユーザーワークスペースを作ることは 409 workspace_nested で禁止。
  it('still blocks a user workspace inside the hidden Live runtime', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-live-parent-'));
    const liveRoot = join(parent, 'Documents', 'Qwen Code', 'Conversations');
    const child = join(liveRoot, 'conversation');
    try {
      await mkdir(child, { recursive: true });
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/some-other-dir', { primary: true }),
          makeRuntime(liveRoot, {
            provenance: 'live-conversation',
            removable: false,
          }),
        ]),
      });

      const res = await request(app).post('/workspaces').send({ cwd: child });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('workspace_nested');
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】persist なしの登録でも表示名（displayName）はランタイムに設定されるが、
  // 永続ストアには一切アクセスしない（add も read も呼ばれない）ことを検証する。
  it('sets a display name on a process-local registration', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
    const add = vi.fn();
    const read = vi.fn();
    const { app } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      workspaceRegistrationStore: {
        add,
        read,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      displayName: 'Qwen SDK',
    });

    expect(res.status).toBe(201);
    expect(res.body.displayName).toBe('Qwen SDK');
    expect(runtime.displayName).toBe('Qwen SDK');
    expect(registry.getByWorkspaceCwd(REAL_DIR)).toBe(runtime);
    expect(add).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  // 【補足】persist: true なら store.add(cwd, 表示名, 上限 256) で永続化し、ランタイムに
  // 表示名と registrationIds（永続ストア上の登録 ID。workspaceRegistrationId(cwd) で導出）を設定する。
  it('registers and persists an optional display name', async () => {
    const add = vi.fn().mockResolvedValue(true);
    const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
    const { app } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: 'Qwen SDK',
    });

    expect(res.status).toBe(201);
    expect(res.body.displayName).toBe('Qwen SDK');
    expect(add).toHaveBeenCalledWith(REAL_DIR, 'Qwen SDK', 256);
    expect(registry.getByWorkspaceCwd(REAL_DIR)?.displayName).toBe('Qwen SDK');
    expect(registry.getByWorkspaceCwd(REAL_DIR)?.registrationIds).toEqual([
      workspaceRegistrationId(REAL_DIR),
    ]);
  });

  // 【補足】既に永続ストアにある（が現在は非アクティブな）登録を再度 persist 付きで登録すると、
  // store.add は false（新規追加なし）を返し、保存済みの表示名がランタイムに復元されることを検証する。
  it('restores the name of an inactive persisted registration', async () => {
    const registrationId = workspaceRegistrationId(REAL_DIR);
    const runtime = makeRuntime(REAL_DIR);
    const add = vi.fn().mockResolvedValue(false);
    const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
    const { app } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({
          workspaces: [REAL_DIR],
          displayNames: { [registrationId]: 'Persisted name' },
        }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(201);
    expect(res.body.displayName).toBe('Persisted name');
    expect(runtime.displayName).toBe('Persisted name');
    expect(runtime.registrationIds).toEqual([registrationId]);
    expect(add).toHaveBeenCalledWith(REAL_DIR, undefined, 256);
  });

  // 【補足】表示名の検証: null・257 文字以上・NUL 文字などの制御文字を含むものは
  // 400 invalid_display_name で、ランタイム生成前に拒否される。$displayName はテスト名への値埋め込み。
  it.each([
    { displayName: null },
    { displayName: 'a'.repeat(257) },
    { displayName: 'bad\u0000name' },
  ])('rejects an invalid display name: $displayName', async (body) => {
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([makeRuntime('/some-other-dir')]),
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, ...body });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_display_name');
    expect(deps.createWorkspaceRuntime).not.toHaveBeenCalled();
  });

  // 【補足】「昇格（promotion）」= プロセス内だけで登録済みのワークスペースに persist: true で
  // POST し、永続登録へ切り替えること。新規作成ではないので 200 を返し、指定した表示名で
  // 永続化してランタイムの表示名・registrationIds も更新することを検証する。
  it('persists a display name when promoting a process-local workspace', async () => {
    const runtime = makeRuntime(REAL_DIR, { displayName: 'Old name' });
    const add = vi.fn().mockResolvedValue(true);
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: 'Promoted name',
    });

    expect(res.status).toBe(200);
    expect(add).toHaveBeenCalledWith(REAL_DIR, 'Promoted name', 256);
    expect(runtime.displayName).toBe('Promoted name');
    expect(runtime.registrationIds).toEqual([
      workspaceRegistrationId(REAL_DIR),
    ]);
  });

  // 【補足】空白だけの表示名で昇格すると「名前なし」として保存し、既存の表示名も消える。
  it('clears a process-local name when promoting with an empty name', async () => {
    const runtime = makeRuntime(REAL_DIR, { displayName: 'Old name' });
    const add = vi.fn().mockResolvedValue(true);
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: '   ',
    });

    expect(res.status).toBe(200);
    expect(add).toHaveBeenCalledWith(REAL_DIR, undefined, 256);
    expect(res.body).not.toHaveProperty('displayName');
    expect(runtime.displayName).toBeUndefined();
  });

  // 【補足】永続ストアは複数デーモンで共有され得る。昇格前の read では未登録だったが、
  // add が false（他デーモンが先に登録した）を返した場合、再読込した保存済みの名前
  // （'Stored winner'）を正として採用することを検証する。mockResolvedValueOnce を連ねて
  // 1 回目・2 回目の read の結果を変えている。
  it('uses the stored name when another daemon wins a promotion race', async () => {
    const runtime = makeRuntime(REAL_DIR, { displayName: 'Old name' });
    const registrationId = workspaceRegistrationId(REAL_DIR);
    const add = vi.fn().mockResolvedValue(false);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ workspaces: [] })
      .mockResolvedValueOnce({
        workspaces: [REAL_DIR],
        displayNames: { [registrationId]: 'Stored winner' },
      });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add,
        read,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: 'Requested name',
    });

    expect(res.status).toBe(200);
    expect(add).toHaveBeenCalledWith(REAL_DIR, 'Requested name', 256);
    expect(res.body.displayName).toBe('Stored winner');
    expect(runtime.displayName).toBe('Stored winner');
  });

  // 【補足】同じ競合で、勝った側が名前なしで保存していた場合は、ランタイムの古い表示名も消す。
  it('clears a stale name when another daemon persists no name', async () => {
    const runtime = makeRuntime(REAL_DIR, { displayName: 'Old name' });
    const add = vi.fn().mockResolvedValue(false);
    const read = vi
      .fn()
      .mockResolvedValueOnce({ workspaces: [] })
      .mockResolvedValueOnce({ workspaces: [REAL_DIR] });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add,
        read,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: 'Requested name',
    });

    expect(res.status).toBe(200);
    expect(add).toHaveBeenCalledWith(REAL_DIR, 'Requested name', 256);
    expect(res.body).not.toHaveProperty('displayName');
    expect(runtime.displayName).toBeUndefined();
  });

  // 【補足】昇格時の永続化が失敗（disk full）したら 500 workspace_registration_store_error を返し、
  // ランタイムの表示名は変更しない（保存とメモリ上の状態を食い違わせない）。
  it('does not change a runtime name when promotion persistence fails', async () => {
    const runtime = makeRuntime(REAL_DIR, { displayName: 'Old name' });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add: vi.fn().mockRejectedValue(new Error('disk full')),
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: 'Promoted name',
    });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_registration_store_error');
    expect(runtime.displayName).toBe('Old name');
  });

  // 【補足】公開前の信頼検証（validateWorkspaceRuntimeForPublication）がトポロジーゲート
  // （runWorkspaceTrustOperation）の内側で実行され、検証が返した置き換え後のランタイム
  // （trusted=false）が登録されることを、events 配列に記録した実行順で検証する。
  // 登録後は app.locals.requestTrustReconcile（信頼状態の再調整要求）が 1 回呼ばれる。
  it('validates trust under the topology gate before publishing a runtime', async () => {
    const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
    const created = makeRuntime(REAL_DIR, { trusted: true });
    const validated = makeRuntime(REAL_DIR, { trusted: false });
    const events: string[] = [];
    const validateWorkspaceRuntimeForPublication = vi.fn(async (runtime) => {
      expect(runtime).toBe(created);
      events.push('validated');
      return validated;
    });
    const runWorkspaceTrustOperation = vi.fn(async (operation) => {
      expect(registry.getByWorkspaceCwd(REAL_DIR)).toBeUndefined();
      events.push('gate-entered');
      const result = await operation();
      events.push('gate-exited');
      return result;
    });
    const { app } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(created),
      validateWorkspaceRuntimeForPublication,
      runWorkspaceTrustOperation,
    });
    const requestTrustReconcile = vi.fn().mockResolvedValue(undefined);
    app.locals['requestTrustReconcile'] = requestTrustReconcile;

    const res = await request(app).post('/workspaces').send({ cwd: REAL_DIR });

    expect(res.status).toBe(201);
    expect(res.body.trusted).toBe(false);
    expect(registry.getByWorkspaceCwd(REAL_DIR)).toBe(validated);
    expect(events).toEqual(['gate-entered', 'validated', 'gate-exited']);
    expect(requestTrustReconcile).toHaveBeenCalledOnce();
  });

  // 【補足】254 件登録済みの状態で 1 件目を登録し、その runtimeAdded フックが保留中の間に
  // 2 件目を登録する。1 件目は「registry 登録済み」かつ「進行中の追加」の両方に見えるが、
  // 二重に数えずに 2 件目も成功し、合計 256 件になることを検証する。
  it('does not double-count a runtime while its addition hook is pending', async () => {
    const firstDir = await mkdtemp(join(REAL_DIR, 'qws-capacity-a-'));
    const secondDir = await mkdtemp(join(REAL_DIR, 'qws-capacity-b-'));
    try {
      const registry = createMockRegistry(
        Array.from({ length: 254 }, (_, index) =>
          makeRuntime(`/registered-${index}`),
        ),
      );
      let releaseAddition!: () => void;
      const additionPending = new Promise<void>((resolve) => {
        releaseAddition = resolve;
      });
      const runtimeRemoval = createRemovalController();
      runtimeRemoval.runtimeAdded = vi
        .fn()
        .mockReturnValueOnce(additionPending)
        .mockResolvedValue(undefined);
      const { app } = createApp({
        workspaceRegistry: registry,
        runtimeRemoval,
      });

      const first = request(app).post('/workspaces').send({ cwd: firstDir });
      const firstResult = first.then((response) => response);
      await vi.waitFor(() => {
        expect(runtimeRemoval.runtimeAdded).toHaveBeenCalledOnce();
      });
      const second = await request(app)
        .post('/workspaces')
        .send({ cwd: secondDir });
      releaseAddition();

      expect((await firstResult).status).toBe(201);
      expect(second.status).toBe(201);
      expect(registry.listManaged()).toHaveLength(256);
    } finally {
      await Promise.all([
        rm(firstDir, { recursive: true, force: true }),
        rm(secondDir, { recursive: true, force: true }),
      ]);
    }
  });

  // 【補足】runtimeAdded フック（任意アダプタの接続。【推測】チャネルワーカー等）が失敗しても、
  // 登録済みのランタイムは破棄せず 201 を返す（ログ出力のみのベストエフォート扱い）。
  it('keeps a registered runtime when an optional adapter fails to attach', async () => {
    const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
    const runtimeRemoval = createRemovalController();
    runtimeRemoval.runtimeAdded = vi
      .fn()
      .mockRejectedValue(new Error('worker unavailable'));
    const { app } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
    });

    const res = await request(app).post('/workspaces').send({ cwd: REAL_DIR });

    expect(res.status).toBe(201);
    expect(registry.getByWorkspaceCwd(REAL_DIR)).toBeDefined();
    expect(runtimeRemoval.disposeRuntime).not.toHaveBeenCalled();
  });

  // 【補足】409 のエラーメッセージに解決済みの実パスを含めない（内部のパス構成を漏らさない）。
  it('does not echo resolved paths in 409 error messages', async () => {
    const { app } = createApp();
    const res = await request(app).post('/workspaces').send({ cwd: REAL_DIR });
    // Generic error message — does not reveal canonical/internal paths.
    // 汎用的なエラーメッセージ。正規化後のパスや内部パスを漏らさない。
    expect(res.body.error).toBe('Workspace already registered');
  });

  // 【補足】新規登録 + persist: true では、成功応答の前に永続化が完了し persisted: true が返る。
  it('persists a newly registered workspace before returning success', async () => {
    const add = vi.fn().mockResolvedValue(true);
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([makeRuntime('/some-other-dir')]),
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
      } as unknown as WorkspaceRegistrationStore,
    });
    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });
    expect(res.status).toBe(201);
    expect(res.body.persisted).toBe(true);
    expect(add).toHaveBeenCalledWith(REAL_DIR, undefined, 256);
    expect(deps.workspaceRegistry.add).toHaveBeenCalledTimes(1);
  });

  // 【補足】既に永続化済みのワークスペースへ別の表示名付きで POST を繰り返しても、
  // store.add は呼ばれず、保存済みの名前（'Stored name'）がランタイムに同期されることを検証する。
  // 名前の変更は PATCH /workspaces/:workspace の役割で、POST は名前を上書きしない。
  it('does not rename an already-persisted workspace on repeated POST', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      displayName: 'Process-local name',
    });
    const add = vi.fn();
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({
          workspaces: [REAL_DIR],
          displayNames: {
            [workspaceRegistrationId(REAL_DIR)]: 'Stored name',
          },
        }),
      } as unknown as WorkspaceRegistrationStore,
    });
    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: 'Renamed',
    });
    expect(res.status).toBe(200);
    expect(res.body.persisted).toBe(true);
    expect(res.body.displayName).toBe('Stored name');
    expect(runtime.displayName).toBe('Stored name');
    expect(runtime.registrationIds).toEqual([
      workspaceRegistrationId(REAL_DIR),
    ]);
    expect(add).not.toHaveBeenCalled();
  });

  // 【補足】永続済みレコードに名前が無い場合は、プロセス内でだけ付けていた表示名を消して
  // 永続側に合わせる（永続ストアを正とする）。
  it('clears a process-local name when the persisted record has no name', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      displayName: 'Process-local name',
    });
    const add = vi.fn();
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({ workspaces: [REAL_DIR] }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).post('/workspaces').send({
      cwd: REAL_DIR,
      persist: true,
      displayName: 'Renamed',
    });

    expect(res.status).toBe(200);
    expect(res.body.persisted).toBe(true);
    expect(res.body).not.toHaveProperty('displayName');
    expect(runtime.displayName).toBeUndefined();
    expect(add).not.toHaveBeenCalled();
  });

  // 【補足】ランタイムが別名（alias。シンボリックリンク等の生パス）経由で既に永続登録されている
  // （registrationIds に alias の ID がある）場合、昇格しても重複レコードを追加しない。
  it('does not duplicate a persisted alias when promoting its runtime', async () => {
    const alias = '/raw/workspace-alias';
    const add = vi.fn();
    const runtime = makeRuntime(REAL_DIR, {
      registrationIds: [workspaceRegistrationId(alias)],
    });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({ workspaces: [alias] }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(200);
    expect(res.body.persisted).toBe(true);
    expect(add).not.toHaveBeenCalled();
  });

  // 【補足】昇格は新しいランタイムを作らないので、createWorkspaceRuntime が無い構成でも可能。
  it('promotes an existing workspace without a dynamic runtime factory', async () => {
    const add = vi.fn().mockResolvedValue(true);
    const { app } = createApp({
      createWorkspaceRuntime: undefined,
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
      } as unknown as WorkspaceRegistrationStore,
    });
    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(200);
    expect(res.body.persisted).toBe(true);
    expect(add).toHaveBeenCalledWith(REAL_DIR, undefined, 256);
  });

  // 【補足】Live ランタイムを内側に含むワークスペースも、入れ子判定に引っかからず昇格できる。
  it('promotes a workspace that contains the hidden Live runtime', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qws-live-parent-'));
    const liveRoot = join(parent, 'Documents', 'Qwen Code', 'Conversations');
    const add = vi.fn().mockResolvedValue(true);
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/some-other-dir', { primary: true }),
          makeRuntime(parent),
          makeRuntime(liveRoot, {
            provenance: 'live-conversation',
            removable: false,
          }),
        ]),
        workspaceRegistrationStore: {
          add,
          read: vi.fn().mockResolvedValue({ workspaces: [] }),
        } as unknown as WorkspaceRegistrationStore,
      });

      const res = await request(app)
        .post('/workspaces')
        .send({ cwd: parent, persist: true });

      expect(res.status).toBe(200);
      expect(add).toHaveBeenCalledWith(parent, undefined, 256);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】プライマリ（デーモン起動時の作業ディレクトリ）は常に存在するため永続登録の対象外で、
  // 400 invalid_persist_target になる。
  it('rejects persistence for the primary workspace', async () => {
    const primary = { ...makeRuntime(REAL_DIR), primary: true };
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([primary]),
      workspaceRegistrationStore: {} as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_persist_target');
  });

  // 【補足】ルート（/）のワークスペース配下にある REAL_DIR は入れ子なので、永続化（昇格）を拒否する。
  // 【推測】起動時に静的に読み込まれた入れ子構成は許容しつつ、それを永続化して固定化するのは防ぐため。
  it('rejects promotion of a nested active workspace', async () => {
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([
        makeRuntime(realpathSync.native('/')),
        makeRuntime(REAL_DIR),
      ]),
      workspaceRegistrationStore: {} as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('workspace_nested');
  });

  // 【補足】永続ストアが既に 255 件（+ プライマリで上限 256）なら、store.add を呼ぶ前に
  // 409 workspace_limit_reached を返す（API ドキュメントどおりのエラーコード）。
  it('returns the documented limit error when promoting at store capacity', async () => {
    const add = vi.fn();
    const { app } = createApp({
      workspaceRegistrationStore: {
        add,
        read: vi.fn().mockResolvedValue({
          workspaces: Array.from({ length: 255 }, (_, index) => `/w/${index}`),
        }),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('workspace_limit_reached');
    expect(add).not.toHaveBeenCalled();
  });

  // 【補足】事前確認では空きがあったが、他プロセスが同時に書き込んで store.add が
  // WorkspaceRegistrationStoreLimitError を投げた場合も、同じ 409 に変換されることを検証する。
  it('returns the limit error when a concurrent writer fills the store', async () => {
    const { app } = createApp({
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        add: vi
          .fn()
          .mockRejectedValue(
            new WorkspaceRegistrationStoreLimitError('limit reached'),
          ),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('workspace_limit_reached');
  });

  // 【補足】永続ストアが注入されていなければ persist: true は 501 persistence_not_available。
  it('rejects persist when no registration store is available', async () => {
    const { app } = createApp();
    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });
    expect(res.status).toBe(501);
    expect(res.body.code).toBe('persistence_not_available');
  });

  // 【補足】ストアファイルがサイズ上限（8 MiB）を超えて書き込みを拒否した場合、
  // 409 workspace_registration_store_too_large を返し、原因を stderr に記録することを検証する。
  it('logs the store diagnostic when promoting an existing registration is refused', async () => {
    const { app } = createApp({
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        add: vi
          .fn()
          .mockRejectedValue(
            new WorkspaceRegistrationStoreTooLargeError(
              'Workspace registration store exceeds 8388608 bytes',
            ),
          ),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('workspace_registration_store_too_large');
    expect(writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: failed to persist existing workspace registration: Workspace registration store exceeds 8388608 bytes',
    );
  });

  // 【補足】依存で注入した上限（maxRegisteredWorkspaces: 2）が、永続・一時のどちらの登録でも
  // ストアやレジストリに触れる前に適用されることを検証する（既に 2 件登録済みなので 409）。
  it.each([
    ['a persisted registration', { cwd: REAL_DIR, persist: true }],
    ['a transient registration', { cwd: REAL_DIR }],
  ])(
    'enforces the injected registration cap on %s before touching the store',
    async (_label, body) => {
      const add = vi.fn();
      const registry = createMockRegistry([
        makeRuntime('/primary', { primary: true }),
        makeRuntime('/user-1'),
      ]);
      const { app } = createApp({
        maxRegisteredWorkspaces: 2,
        workspaceRegistry: registry,
        workspaceRegistrationStore: {
          read: vi.fn().mockResolvedValue({ workspaces: [] }),
          add,
        } as unknown as WorkspaceRegistrationStore,
      });

      const res = await request(app).post('/workspaces').send(body);

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('workspace_limit_reached');
      expect(add).not.toHaveBeenCalled();
      expect(registry.add).not.toHaveBeenCalled();
    },
  );

  // 【補足】新規登録の永続化がストア起因（上限到達・サイズ超過）で拒否された場合、
  // 生成済みランタイムを破棄し、確保していた登録枠も解放することを検証する。
  // 枠が解放されていることは、直後の再試行が 201 で成功することで確認している。
  it.each([
    [
      new WorkspaceRegistrationStoreLimitError('full'),
      'workspace_limit_reached',
    ],
    [
      new WorkspaceRegistrationStoreTooLargeError('too large'),
      'workspace_registration_store_too_large',
    ],
  ])(
    'releases the new runtime and slot after store rejection %s',
    async (error, code) => {
      const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
      const runtimeRemoval = createRemovalController();
      const add = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(true);
      const { app } = createApp({
        maxRegisteredWorkspaces: 2,
        workspaceRegistry: registry,
        runtimeRemoval,
        workspaceRegistrationStore: {
          read: vi.fn().mockResolvedValue({ workspaces: [] }),
          add,
        } as unknown as WorkspaceRegistrationStore,
      });
      const rejected = await request(app)
        .post('/workspaces')
        .send({ cwd: REAL_DIR, persist: true });
      expect(rejected.status).toBe(409);
      expect(rejected.body.code).toBe(code);
      expect(registry.add).not.toHaveBeenCalled();
      expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledOnce();
      const retry = await request(app)
        .post('/workspaces')
        .send({ cwd: REAL_DIR, persist: true });
      expect(retry.status).toBe(201);
      expect(add).toHaveBeenLastCalledWith(REAL_DIR, undefined, 2);
    },
  );

  // 【補足】一般的な I/O エラー（disk full）での永続化失敗は 500 workspace_registration_store_error で、
  // ランタイムは registry に登録されない（永続化 → 登録の順序であることの確認）。
  it('reports filesystem persistence failures without registering runtime', async () => {
    const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
    const { app } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        add: vi.fn().mockRejectedValue(new Error('disk full')),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_registration_store_error');
    expect(registry.add).not.toHaveBeenCalled();
  });

  // 【補足】ランタイム生成の失敗は永続化より前に起き、500 runtime_creation_failed として
  // そのまま報告され、ストアには何も書かれない。
  it('preserves runtime creation failures before persistence begins', async () => {
    const add = vi.fn();
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([makeRuntime('/some-other-dir')]),
      createWorkspaceRuntime: vi
        .fn()
        .mockRejectedValue(new Error('runtime failed')),
      workspaceRegistrationStore: {
        add,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('runtime_creation_failed');
    expect(add).not.toHaveBeenCalled();
  });

  // 【補足】永続化には成功したが registry.add が失敗（ID 衝突）した場合、補償処理として
  // 新規に書いたレコードを removeById（16 桁 16 進の登録 ID）で取り消し、ランタイムを shutdown する。
  it('rolls back a newly persisted record when runtime registration fails', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const registry = createMockRegistry([makeRuntime('/some-other-dir')]);
    registry.add = vi.fn(() => {
      throw new Error('workspace id collision');
    });
    const removeById = vi.fn().mockResolvedValue(true);
    const { app } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn().mockResolvedValue(runtime),
      workspaceRegistrationStore: {
        add: vi.fn().mockResolvedValue(true),
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        removeById,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR, persist: true });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('runtime_creation_failed');
    expect(removeById).toHaveBeenCalledWith(
      expect.stringMatching(/^[a-f0-9]{16}$/),
    );
    expect(runtime.bridge.shutdown).toHaveBeenCalledTimes(1);
  });
});

// 【補足】PATCH /workspaces/:workspace（表示名の変更）のテスト群。:workspace にはワークスペース ID か
// URL エンコードした絶対パス（cwd）を指定できる。永続登録があればストア側（全エイリアス）を先に更新し、
// その後ランタイムへ反映する。削除・終了処理との直列化も検証する。
describe('PATCH /workspaces/:workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】プロセス内だけの登録（registrationIds なし）は、ストアに触れず（壊れたストアでも成功）
  // ランタイムの表示名だけを更新する。前後の空白はトリムされる。
  it('updates a process-local workspace by id', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const setDisplayNameByIds = vi.fn().mockRejectedValue(new Error('broken'));
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        setDisplayNameByIds,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ displayName: '  Payments  ' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: runtime.workspaceId,
      cwd: REAL_DIR,
      displayName: 'Payments',
      primary: false,
      trusted: true,
    });
    expect(runtime.displayName).toBe('Payments');
    expect(setDisplayNameByIds).not.toHaveBeenCalled();
  });

  // 【補足】内部用の Conversations ランタイムは ID 指定でも見つからない扱い（400 workspace_mismatch）で、
  // 表示名を変更できない（内部ランタイムの存在を外部 API に露出しない）。
  it('does not expose the internal Conversations runtime by id', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      provenance: 'live-conversation',
      displayName: 'Live',
    });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
    });

    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ displayName: 'Renamed' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
    expect(runtime.displayName).toBe('Live');
  });

  // 【補足】cwd（URL エンコードしたパス）指定でも対象を解決でき、displayName: null で名前を消せる。
  it('clears a workspace display name by cwd', async () => {
    const runtime = makeRuntime(REAL_DIR, { displayName: 'Payments' });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
    });

    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(REAL_DIR)}`)
      .send({ displayName: null });

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('displayName');
    expect(runtime.displayName).toBeUndefined();
  });

  // 【補足】ランタイムに複数の永続登録 ID（エイリアス）がある場合、setDisplayNameByIds で
  // 全エイリアスをまとめて更新し、その完了「後に」ランタイムの表示名を変える順序を検証する
  // （モック内で、ストア更新時点ではまだ 'Old name' であることを expect している）。
  it('updates every persistent registration alias before the runtime', async () => {
    const aliases = ['alias-a', 'alias-b'];
    const runtime = makeRuntime(REAL_DIR, {
      displayName: 'Old name',
      registrationIds: aliases,
    });
    const setDisplayNameByIds = vi.fn(
      async (_ids: readonly string[], _displayName?: string) => {
        expect(runtime.displayName).toBe('Old name');
        return 2;
      },
    );
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        setDisplayNameByIds,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ displayName: 'New name' });

    expect(res.status).toBe(200);
    expect(setDisplayNameByIds).toHaveBeenCalledWith(aliases, 'New name');
    expect(runtime.displayName).toBe('New name');
  });

  // 【補足】PATCH 本体の検証: 空・未対応フィールド（正当なフィールドとの混在も含む）・
  // 文字列以外・257 文字以上・DEL（\u007f）などの制御文字は、それぞれのコードで 400 になり、
  // ランタイムは変更されない。%# はテストケースの通し番号をテスト名に埋め込む書式。
  it.each([
    [{}, 'empty_patch'],
    [{ unsupported: true }, 'unsupported_field'],
    [{ displayName: 'New name', unsupported: true }, 'unsupported_field'],
    [{ displayName: 42 }, 'invalid_display_name'],
    [{ displayName: 'x'.repeat(257) }, 'invalid_display_name'],
    [{ displayName: 'bad\u007fname' }, 'invalid_display_name'],
  ])('rejects an invalid update %#', async (body, code) => {
    const runtime = makeRuntime(REAL_DIR, { displayName: 'Old name' });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
    });

    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.code).toBe(code);
    expect(runtime.displayName).toBe('Old name');
  });

  // 【補足】永続登録のあるワークスペースでストア更新が失敗したら 500 で、ランタイムの名前は変えない。
  it('leaves the runtime unchanged when persistence fails', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      displayName: 'Old name',
      registrationIds: [workspaceRegistrationId(REAL_DIR)],
    });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        setDisplayNameByIds: vi.fn().mockRejectedValue(new Error('disk full')),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ displayName: 'New name' });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_registration_store_error');
    expect(runtime.displayName).toBe('Old name');
  });

  // 【補足】WorkspaceRegistrationStoreCommittedError は「書き込みは成功したがロック解放に失敗した」
  // ことを表す。変更は既にディスクに反映済みなので成功（200）として扱い、ランタイムも更新し、
  // 解放失敗だけを stderr に記録することを検証する。
  it('keeps a committed update when lock release fails', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      displayName: 'Old name',
      registrationIds: [workspaceRegistrationId(REAL_DIR)],
    });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      workspaceRegistrationStore: {
        setDisplayNameByIds: vi
          .fn()
          .mockRejectedValue(
            new WorkspaceRegistrationStoreCommittedError('release failed'),
          ),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ displayName: 'New name' });

    expect(res.status).toBe(200);
    expect(runtime.displayName).toBe('New name');
    expect(writeStderrLine).toHaveBeenCalledWith('qwen serve: release failed');
  });

  // 【補足】表示名の更新（ストア書き込み）が保留中の間は、同じワークスペースの DELETE を
  // 409 workspace_registration_in_progress で拒否し、シール（sealAndWait）も更新完了まで
  // 待つことを検証する。同一ワークスペースへの管理操作を直列化して状態の食い違いを防ぐ。
  it('serializes removal and shutdown behind a pending update', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      registrationIds: [workspaceRegistrationId(REAL_DIR)],
    });
    let finishUpdate!: () => void;
    const pendingUpdate = new Promise<number>((resolve) => {
      finishUpdate = () => resolve(1);
    });
    const setDisplayNameByIds = vi.fn().mockReturnValue(pendingUpdate);
    const { app, handle } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval: createRemovalController(),
      workspaceRegistrationStore: {
        setDisplayNameByIds,
      } as unknown as WorkspaceRegistrationStore,
    });

    const pendingUpdateResult = request(app)
      .patch(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ displayName: 'New name' });
    const updateResult = pendingUpdateResult.then((res) => res);
    await vi.waitFor(() => expect(setDisplayNameByIds).toHaveBeenCalledOnce());

    const removal = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );
    expect(removal.status).toBe(409);
    expect(removal.body.code).toBe('workspace_registration_in_progress');

    let sealed = false;
    const seal = handle.sealAndWait().then(() => {
      sealed = true;
    });
    await Promise.resolve();
    expect(sealed).toBe(false);

    finishUpdate();
    expect((await updateResult).status).toBe(200);
    await seal;
    expect(sealed).toBe(true);
  });
});

// 【補足】DELETE /workspaces/:workspace（ワークスペースの登録解除とランタイム破棄）のテスト群。
// 処理の流れ（workspace-management.ts の削除ハンドラー）:
// 1. 対象解決と保護チェック（primary / 静的ランタイムは削除不可）、force フラグの検証
// 2. 進行中の作業（セッション・プロンプト・Voice 等）の簡易チェック。busy なら 409（force で強制可）
// 3. 各ゲート（ACP ハンドル・runtimeRemoval・registry）でドレイン開始し、凍結した最終スナップショットで再確認
// 4. 永続ストアから全エイリアスを削除 → ランタイム破棄 → registry から除去
// 途中で失敗した場合のロールバック（ドレイン取り消し）と、永続化確定後は戻さない方針を検証する。
describe('DELETE /workspaces/:workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】force が boolean 以外なら 400、primary は 409 primary_workspace_removal_forbidden、
  // removable=false の静的ランタイム（起動時の設定由来）は 409 static_workspace_removal_forbidden。
  it('validates force and protects primary and static runtimes', async () => {
    const primary = makeRuntime(REAL_DIR, {
      primary: true,
      removable: false,
    });
    const runtimeRemoval = createRemovalController();
    const primaryApp = createApp({
      workspaceRegistry: createMockRegistry([primary]),
      runtimeRemoval,
    }).app;

    const invalid = await request(primaryApp)
      .delete(`/workspaces/${encodeURIComponent(primary.workspaceId)}`)
      .send({ force: 'yes' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_force_flag');

    const forbidden = await request(primaryApp).delete(
      `/workspaces/${encodeURIComponent(primary.workspaceId)}`,
    );
    expect(forbidden.status).toBe(409);
    expect(forbidden.body.code).toBe('primary_workspace_removal_forbidden');

    const staticRuntime = makeRuntime(REAL_DIR, { removable: false });
    const staticApp = createApp({
      workspaceRegistry: createMockRegistry([staticRuntime]),
      runtimeRemoval,
    }).app;
    const staticResult = await request(staticApp).delete(
      `/workspaces/${encodeURIComponent(staticRuntime.workspaceId)}`,
    );
    expect(staticResult.status).toBe(409);
    expect(staticResult.body.code).toBe('static_workspace_removal_forbidden');
  });

  // 【補足】runtimeRemoval が注入されていなければ削除は未対応（501）。
  it('returns 501 when runtime removal is unavailable', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval: undefined,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('workspace_runtime_removal_unsupported');
  });

  // 【補足】未知のセレクタでは 400 workspace_mismatch を返し、ワークスペース数などの内部情報を応答に含めない。
  it('does not expose workspace counts for an unknown removal selector', async () => {
    const { app } = createApp({
      runtimeRemoval: createRemovalController(),
    });

    const res = await request(app).delete('/workspaces/unknown-workspace');

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
    expect(res.body).not.toHaveProperty('workspaceCount');
  });

  // 【補足】内部用の Conversations ランタイムは ID 指定でも削除対象として見えず、ドレインも始まらない。
  it('does not expose the internal Conversations runtime by id', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      provenance: 'live-conversation',
    });
    const runtimeRemoval = createRemovalController();
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
    expect(runtimeRemoval.beginDrain).not.toHaveBeenCalled();
  });

  // 【補足】セッション・実行中プロンプトがあれば、ドレインを始める前の簡易スナップショットで
  // 即座に 409 workspace_busy（activity に内訳）を返し、各ゲートには一切触れないことを検証する。
  // Object.assign でモックブリッジのカウンタを上書きしている。
  it('returns the fast busy snapshot without disturbing runtime gates', async () => {
    const runtime = makeRuntime(REAL_DIR);
    Object.assign(runtime.bridge, { sessionCount: 1, activePromptCount: 1 });
    const runtimeRemoval = createRemovalController();
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'workspace_busy',
      activity: { sessions: 1, activePrompts: 1 },
    });
    expect(runtimeRemoval.beginDrain).not.toHaveBeenCalled();
    expect(deps.workspaceRegistry.beginDrain).not.toHaveBeenCalled();
  });

  // 【補足】セッションが 0 件でも、ワークスペースランタイム自体が作業中（ライフサイクル
  // スナップショットの activeWork=true）なら busy（workspaceRuntime: 1）として拒否する。
  it('blocks non-force removal during zero-session workspace runtime work', async () => {
    const runtime = makeRuntime(REAL_DIR);
    Object.assign(runtime.bridge, {
      getWorkspaceRuntimeLifecycleSnapshot: () => ({
        state: 'active',
        runtimeLive: true,
        runtimeEpoch: 1,
        activeWork: true,
      }),
    });
    const runtimeRemoval = createRemovalController();
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'workspace_busy',
      activity: { sessions: 0, workspaceRuntime: 1 },
    });
    expect(runtimeRemoval.beginDrain).not.toHaveBeenCalled();
  });

  // 【補足】Voice（音声）セッションが動作中でも busy として拒否する。
  it('blocks non-force removal while a Voice operation is active', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.getActivity).mockReturnValue({
      pendingSessionStarts: 0,
      channelWorkers: 0,
      voiceSessions: 1,
    });
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'workspace_busy',
      activity: { voiceSessions: 1 },
    });
    expect(runtimeRemoval.beginDrain).not.toHaveBeenCalled();
    expect(deps.workspaceRegistry.beginDrain).not.toHaveBeenCalled();
  });

  // 【補足】1 回目の getActivity（簡易チェック）は idle、ドレイン開始後の 2 回目（凍結スナップショット）で
  // 開始待ちセッションが現れた場合、ACP ハンドル・runtimeRemoval・registry すべてのドレインを
  // 取り消して（cancel）ランタイムを公開状態に戻し、信頼の再調整も要求することを検証する。
  // `as never` は任意の型へ代入できる never 型へのキャストで、部分モックを型チェック抜きで渡す手法。
  it('rolls every gate back when the final frozen snapshot becomes busy', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.getActivity)
      .mockReturnValueOnce({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })
      .mockReturnValueOnce({
        pendingSessionStarts: 1,
        channelWorkers: 0,
        voiceSessions: 0,
      });
    const acpHandle = {
      beginWorkspaceDrain: vi.fn(),
      cancelWorkspaceDrain: vi.fn(),
      getWorkspaceActivity: vi.fn(() => ({
        acpConnections: 0,
        memoryTasks: 0,
      })),
    };
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
      getAcpHandle: () => acpHandle as never,
    });
    const requestTrustReconcile = vi.fn().mockResolvedValue(undefined);
    app.locals['requestTrustReconcile'] = requestTrustReconcile;

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(409);
    expect(res.body.activity.pendingSessionStarts).toBe(1);
    expect(acpHandle.beginWorkspaceDrain).toHaveBeenCalledWith(
      runtime.workspaceId,
    );
    expect(acpHandle.cancelWorkspaceDrain).toHaveBeenCalledWith(
      runtime.workspaceId,
    );
    expect(runtimeRemoval.cancelDrain).toHaveBeenCalledWith(runtime);
    expect(deps.workspaceRegistry.cancelDrain).toHaveBeenCalledWith(runtime);
    expect(deps.workspaceRegistry.getByWorkspaceId(runtime.workspaceId)).toBe(
      runtime,
    );
    expect(requestTrustReconcile).toHaveBeenCalledOnce();
  });

  // 【補足】ロールバック中に一部の cancel フック（ACP・runtimeRemoval）が例外を投げても、
  // 残りのゲート（registry）の取り消しまで続行することを検証する（1 つの失敗で他が戻らない事態を防ぐ）。
  it('continues rolling gates back when cancel hooks throw', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.getActivity)
      .mockReturnValueOnce({
        pendingSessionStarts: 0,
        channelWorkers: 0,
        voiceSessions: 0,
      })
      .mockReturnValueOnce({
        pendingSessionStarts: 1,
        channelWorkers: 0,
        voiceSessions: 0,
      });
    vi.mocked(runtimeRemoval.cancelDrain).mockImplementation(() => {
      throw new Error('controller rollback failed');
    });
    const acpHandle = {
      beginWorkspaceDrain: vi.fn(),
      cancelWorkspaceDrain: vi.fn(() => {
        throw new Error('ACP rollback failed');
      }),
      getWorkspaceActivity: vi.fn(() => ({
        acpConnections: 0,
        memoryTasks: 0,
      })),
    };
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
      getAcpHandle: () => acpHandle as never,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(409);
    expect(acpHandle.cancelWorkspaceDrain).toHaveBeenCalledWith(
      runtime.workspaceId,
    );
    expect(runtimeRemoval.cancelDrain).toHaveBeenCalledWith(runtime);
    expect(deps.workspaceRegistry.cancelDrain).toHaveBeenCalledWith(runtime);
    expect(deps.workspaceRegistry.getByWorkspaceId(runtime.workspaceId)).toBe(
      runtime,
    );
  });

  // 【補足】永続ストアからの削除（removeByIds）が失敗したら 500 workspace_persist_failed とし、
  // ドレインを取り消してランタイムを破棄せず元に戻す（永続化前ならロールバック可能）。
  it('rolls drain back when persistent identity removal fails', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const runtimeRemoval = createRemovalController();
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
      workspaceRegistrationStore: {
        removeByIds: vi.fn().mockRejectedValue(new Error('disk full')),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_persist_failed');
    expect(runtimeRemoval.cancelDrain).toHaveBeenCalledWith(runtime);
    expect(runtimeRemoval.disposeRuntime).not.toHaveBeenCalled();
    expect(deps.workspaceRegistry.getByWorkspaceId(runtime.workspaceId)).toBe(
      runtime,
    );
  });

  // 【補足】ライフサイクル API 対応のブリッジでは WorkspaceRuntimeCoordinator（runtimeCoordinator）も
  // ドレインされる。永続化失敗時にそのドレインも取り消され、ensure()（ランタイム確保）が再び
  // 成功することを検証する。
  it('cancels the runtime coordinator drain when persistence removal fails', async () => {
    const runtime = makeRuntime(REAL_DIR);
    Object.assign(runtime.bridge, {
      preheat: vi.fn().mockResolvedValue(undefined),
      getWorkspaceRuntimeLifecycleSnapshot: () => ({
        state: 'idle',
        runtimeLive: true,
        runtimeEpoch: 1,
        activeWork: false,
      }),
    });
    const runtimeRemoval = createRemovalController();
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
      workspaceRegistrationStore: {
        removeByIds: vi.fn().mockRejectedValue(new Error('disk full')),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_persist_failed');
    expect(runtime.runtimeCoordinator).toBeDefined();
    await expect(runtime.runtimeCoordinator!.ensure()).resolves.toMatchObject({
      runtimeLive: true,
    });
  });

  // 【補足】force: true での強制削除の正常系。作業中（セッション 2・プロンプト 1・開始待ち 1・
  // ACP 接続 1・メモリタスク 1）でも削除でき、応答の activity に削除時点の内訳を返す。
  // 永続ストアからは生エイリアスと正規化パス由来の ID をまとめて削除し、ACP 側の確定・破棄、
  // onWorkspaceRemoved 通知、registry からの除去まで行うことを検証する。
  // invocationCallOrder（モックの全体通し呼び出し順）で、registry の commitDrain が
  // disposeRuntime より先であること（破棄前に公開一覧から確実に外す）も確認している。
  it('force-removes activity, aliases, runtime resources, and registry state', async () => {
    const runtime = makeRuntime(REAL_DIR, {
      registrationIds: ['raw-alias-a', 'raw-alias-b'],
    });
    Object.assign(runtime.bridge, { sessionCount: 2, activePromptCount: 1 });
    const runtimeRemoval = createRemovalController(1);
    const removeByIds = vi.fn().mockResolvedValue(2);
    const onWorkspaceRemoved = vi.fn();
    const acpHandle = {
      beginWorkspaceDrain: vi.fn(),
      cancelWorkspaceDrain: vi.fn(),
      getWorkspaceActivity: vi.fn(() => ({
        acpConnections: 1,
        memoryTasks: 1,
      })),
      commitWorkspaceRemoval: vi.fn(),
      disposeWorkspace: vi.fn(),
    };
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
      getAcpHandle: () => acpHandle as never,
      onWorkspaceRemoved,
      workspaceRegistrationStore: {
        removeByIds,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: true });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      removed: true,
      workspaceId: runtime.workspaceId,
      forced: true,
      persistedRegistrationRemoved: true,
      activity: {
        sessions: 2,
        activePrompts: 1,
        pendingSessionStarts: 1,
        acpConnections: 1,
        memoryTasks: 1,
      },
    });
    expect(removeByIds).toHaveBeenCalledWith(
      expect.arrayContaining([
        'raw-alias-a',
        'raw-alias-b',
        workspaceRegistrationId(runtime.workspaceCwd),
      ]),
    );
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      runtime,
      'workspace_removed',
    );
    expect(deps.workspaceRegistry.commitDrain).toHaveBeenCalledWith(runtime);
    expect(
      vi.mocked(deps.workspaceRegistry.commitDrain).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(runtimeRemoval.disposeRuntime).mock.invocationCallOrder[0]!,
    );
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledWith(runtime);
    expect(acpHandle.commitWorkspaceRemoval).toHaveBeenCalledWith(
      runtime.workspaceId,
    );
    expect(acpHandle.disposeWorkspace).toHaveBeenCalledWith(
      runtime.workspaceId,
    );
    expect(onWorkspaceRemoved).toHaveBeenCalledWith(runtime.workspaceCwd);
    expect(
      deps.workspaceRegistry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
  });

  // 【補足】永続ストアからの削除が確定した「後」の後片付け（disposeRuntime・ACP の commit/dispose・
  // stderr 出力まで）がすべて失敗しても、ランタイムを復活させず（cancelDrain しない）200 を返し、
  // 最後の手段として killAllSync で子プロセスを同期的に強制終了することを検証する。
  // 永続側は既に消えているので、メモリ側だけ戻すと不整合になるため。
  it('does not reactivate a runtime when cleanup fails after persistence commits', async () => {
    const runtime = makeRuntime(REAL_DIR);
    Object.assign(runtime.bridge, { sessionCount: 1 });
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.disposeRuntime).mockRejectedValueOnce(
      new Error('bridge cleanup failed'),
    );
    vi.mocked(writeStderrLine).mockImplementationOnce(() => {
      throw new Error('stderr closed');
    });
    const acpHandle = {
      beginWorkspaceDrain: vi.fn(),
      cancelWorkspaceDrain: vi.fn(),
      getWorkspaceActivity: vi.fn(() => ({
        acpConnections: 0,
        memoryTasks: 0,
      })),
      commitWorkspaceRemoval: vi.fn(() => {
        throw new Error('commit cleanup failed');
      }),
      disposeWorkspace: vi.fn(() => {
        throw new Error('mount cleanup failed');
      }),
    };
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
      getAcpHandle: () => acpHandle as never,
      workspaceRegistrationStore: {
        removeByIds: vi.fn().mockResolvedValue(1),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: true });

    expect(res.status).toBe(200);
    expect(res.body.forced).toBe(true);
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      runtime,
      'workspace_removed',
    );
    expect(runtimeRemoval.cancelDrain).not.toHaveBeenCalled();
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledWith(runtime);
    expect(acpHandle.cancelWorkspaceDrain).not.toHaveBeenCalled();
    expect(runtime.bridge.killAllSync).toHaveBeenCalledOnce();
    expect(deps.workspaceRegistry.cancelDrain).not.toHaveBeenCalled();
    expect(
      deps.workspaceRegistry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
  });

  // 【補足】永続化確定後に registry.commitDrain が失敗しても、ログを出して後続の破棄・
  // ドレイン完了・registry からの除去を続行することを検証する。
  it('continues cleanup when registry drain commit fails after persistence commits', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const registry = createMockRegistry([runtime]);
    vi.mocked(registry.commitDrain).mockImplementationOnce(() => {
      throw new Error('registry commit failed');
    });
    const runtimeRemoval = createRemovalController();
    const { app } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval,
      workspaceRegistrationStore: {
        removeByIds: vi.fn().mockResolvedValue(1),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app)
      .delete(`/workspaces/${encodeURIComponent(runtime.workspaceId)}`)
      .send({ force: true });

    expect(res.status).toBe(200);
    expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
      runtime,
      'workspace_removed',
    );
    expect(runtimeRemoval.completeDrain).toHaveBeenCalledWith(runtime);
    expect(registry.completeDrain).toHaveBeenCalledWith(runtime);
    expect(registry.cancelDrain).not.toHaveBeenCalled();
    expect(
      registry.getManagedByWorkspaceId(runtime.workspaceId),
    ).toBeUndefined();
    expect(writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: failed to commit workspace registry drain: registry commit failed',
    );
  });

  // 【補足】:workspace に URL エンコードした絶対パスを指定しても削除できる。
  it('accepts a URL-encoded absolute cwd selector', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval: createRemovalController(),
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceCwd)}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.workspaceCwd).toBe(runtime.workspaceCwd);
    expect(
      deps.workspaceRegistry.getManagedByWorkspaceCwd(runtime.workspaceCwd),
    ).toBeUndefined();
  });

  // 【補足】シンボリックリンク経由のパスを指定しても実パスに正規化して対象を特定する。
  // Windows ではディレクトリリンクに 'junction'（管理者権限不要の種類）を使う。
  it('canonicalizes a symlink cwd selector before removal', async () => {
    const selectorRoot = await mkdtemp(join(REAL_DIR, 'qws-selector-'));
    const selector = join(selectorRoot, 'workspace-alias');
    await symlink(
      REAL_DIR,
      selector,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const runtime = makeRuntime(REAL_DIR);
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval: createRemovalController(),
    });

    try {
      const res = await request(app).delete(
        `/workspaces/${encodeURIComponent(selector)}`,
      );

      expect(res.status).toBe(200);
      expect(res.body.workspaceCwd).toBe(runtime.workspaceCwd);
      expect(
        deps.workspaceRegistry.getManagedByWorkspaceCwd(runtime.workspaceCwd),
      ).toBeUndefined();
    } finally {
      await rm(selectorRoot, { recursive: true, force: true });
    }
  });

  // 【補足】削除処理（disposeRuntime が未完了）の間は、同じ cwd への重複 DELETE も再登録 POST も
  // 409 workspace_removal_in_progress で拒否し、削除完了後なら再登録できることを検証する。
  it('reserves the cwd against concurrent remove and add operations', async () => {
    const runtime = makeRuntime(REAL_DIR);
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.disposeRuntime).mockReturnValue(cleanup);
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
    });

    const firstRemoval = request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );
    const firstResult = firstRemoval.then((res) => res);
    await vi.waitFor(() => {
      expect(runtimeRemoval.disposeRuntime).toHaveBeenCalledWith(
        runtime,
        'workspace_removed',
      );
    });

    const duplicateRemoval = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );
    expect(duplicateRemoval.status).toBe(409);
    expect(duplicateRemoval.body.code).toBe('workspace_removal_in_progress');

    const concurrentAdd = await request(app)
      .post('/workspaces')
      .send({ cwd: runtime.workspaceCwd });
    expect(concurrentAdd.status).toBe(409);
    expect(concurrentAdd.body.code).toBe('workspace_removal_in_progress');

    finishCleanup();
    expect((await firstResult).status).toBe(200);
    const replacement = await request(app)
      .post('/workspaces')
      .send({ cwd: runtime.workspaceCwd });
    expect(replacement.status).toBe(201);
  });

  // 【補足】シール後は新しい登録を 503 で拒否しつつ、既に進行中の削除が終わるまで
  // sealAndWait() が完了しないことを検証する（終了時に中途半端な状態を残さない）。
  it('waits for an in-flight removal after sealing and rejects new work', async () => {
    const runtime = makeRuntime(REAL_DIR);
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const runtimeRemoval = createRemovalController();
    vi.mocked(runtimeRemoval.disposeRuntime).mockReturnValue(cleanup);
    const { app, handle } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval,
    });
    const removal = request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );
    const removalResult = removal.then((res) => res);
    await vi.waitFor(() => {
      expect(runtimeRemoval.disposeRuntime).toHaveBeenCalled();
    });

    let sealed = false;
    const seal = handle.sealAndWait().then(() => {
      sealed = true;
    });
    await Promise.resolve();
    expect(sealed).toBe(false);
    const rejected = await request(app)
      .post('/workspaces')
      .send({ cwd: runtime.workspaceCwd });
    expect(rejected.status).toBe(503);

    finishCleanup();
    expect((await removalResult).status).toBe(200);
    await seal;
    expect(sealed).toBe(true);
  });

  // 【補足】進行中の削除が失敗（永続化の Promise が reject）しても、シールは完了する
  // （失敗した操作が終了処理を永久に止めない）ことを検証する。
  it('finishes sealing when an in-flight removal fails', async () => {
    const runtime = makeRuntime(REAL_DIR);
    let failPersistence!: (error: Error) => void;
    const persistence = new Promise<number>((_resolve, reject) => {
      failPersistence = reject;
    });
    const removeByIds = vi.fn().mockReturnValue(persistence);
    const { app, handle } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval: createRemovalController(),
      workspaceRegistrationStore: {
        removeByIds,
      } as unknown as WorkspaceRegistrationStore,
    });
    const removal = request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );
    const removalResult = removal.then((res) => res);
    await vi.waitFor(() => expect(removeByIds).toHaveBeenCalledOnce());

    let sealed = false;
    const seal = handle.sealAndWait().then(() => {
      sealed = true;
    });
    await Promise.resolve();
    expect(sealed).toBe(false);

    failPersistence(new Error('disk full'));
    const result = await removalResult;
    expect(result.status).toBe(500);
    expect(result.body.code).toBe('workspace_persist_failed');
    await seal;
    expect(sealed).toBe(true);
  });

  // 【補足】永続化前の段階（registry のドレイン開始）で想定外の例外が出た場合は、
  // 500 workspace_runtime_removal_failed というコード付きのエラーを返す。
  it('returns a coded error when removal fails before persistence commits', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const registry = createMockRegistry([runtime]);
    vi.mocked(registry.beginDrain).mockImplementationOnce(() => {
      throw new Error('drain failed');
    });
    const { app } = createApp({
      workspaceRegistry: registry,
      runtimeRemoval: createRemovalController(),
    });

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_runtime_removal_failed');
  });

  // 【補足】シール済み（デーモン終了中）なら削除は 503 daemon_shutting_down。
  it('rejects removal after workspace management is sealed', async () => {
    const runtime = makeRuntime(REAL_DIR);
    const { app, handle } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval: createRemovalController(),
    });
    await handle.sealAndWait();

    const res = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('daemon_shutting_down');
  });
});

// 【補足】GET / POST /workspace-order（UI 上のワークスペース表示順）のテスト群。
// 表示順はプロセス全体（process-global）の設定として永続ストアの workspaceOrder に保存され、
// ランタイムの登録内容には影響しない。
describe('workspace order', () => {
  // 【補足】プライマリと 2 つ目のワークスペースを持つレジストリと、保存済みの表示順を返す
  // ストアのモックを用意する共通セットアップ。
  function setup(overrides?: Partial<WorkspaceManagementRouteDeps>) {
    const registry = createMockRegistry([
      makeRuntime('/work/primary', { primary: true }),
      makeRuntime('/work/second', { trusted: false }),
    ]);
    const store = {
      read: vi.fn().mockResolvedValue({
        workspaceOrder: ['/work/second', '/work/primary'],
      }),
      setWorkspaceOrder: vi.fn().mockResolvedValue(undefined),
    };
    const fixture = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore:
        store as unknown as WorkspaceRegistrationStore,
      ...overrides,
    });
    return { ...fixture, registry, store };
  }

  // 【補足】保存済みの順序を読み出し、新しい順序を書き込めるが、registry の並びや登録は変わらない。
  it('reads and writes process-global presentation order without changing runtimes', async () => {
    const { app, registry, store } = setup();
    expect((await request(app).get('/workspace-order')).body).toEqual({
      cwds: ['/work/second', '/work/primary'],
    });
    const response = await request(app)
      .post('/workspace-order')
      .send({ cwds: ['/work/primary', '/work/second'] });
    expect(response.status).toBe(200);
    expect(response.body.cwds).toEqual(['/work/primary', '/work/second']);
    expect(store.setWorkspaceOrder).toHaveBeenCalledWith(response.body.cwds);
    expect(
      registry.listManaged().map((runtime) => runtime.workspaceCwd),
    ).toEqual(['/work/primary', '/work/second']);
    expect(registry.add).not.toHaveBeenCalled();
  });

  // 【補足】配列でない・相対パス・重複は 400 invalid_workspace_order、未登録パスは
  // 400 workspace_mismatch で、いずれもストアへは書き込まない。
  it('rejects invalid and unknown paths without touching persistence', async () => {
    const { app, store } = setup();
    for (const [cwds, code] of [
      [null, 'invalid_workspace_order'],
      [['relative'], 'invalid_workspace_order'],
      [['/work/primary', '/work/primary'], 'invalid_workspace_order'],
      [['/work/unknown'], 'workspace_mismatch'],
    ] as const) {
      const response = await request(app)
        .post('/workspace-order')
        .send({ cwds });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe(code);
    }
    expect(store.setWorkspaceOrder).not.toHaveBeenCalled();
  });

  // 【補足】保存済み順序に既に登録解除されたパス（/work/gone）があれば読み出し時に除外する。
  // そうしないと、クライアントが読んだ値をそのまま書き戻したときに workspace_mismatch で
  // 失敗してしまうため（読み取り結果が常に書き込み可能であることを保証する）。
  it('omits stored paths that are no longer registered so a read can be written back', async () => {
    const { app, store } = setup();
    store.read.mockResolvedValueOnce({
      workspaceOrder: ['/work/gone', '/work/primary'],
    });
    const read = await request(app).get('/workspace-order');
    expect(read.body).toEqual({ cwds: ['/work/primary'] });
    const write = await request(app).post('/workspace-order').send(read.body);
    expect(write.status).toBe(200);
    expect(write.body.cwds).toEqual(['/work/primary']);
    expect(store.setWorkspaceOrder).toHaveBeenCalledWith(['/work/primary']);
  });

  // 【補足】順序の書き込みは mutate({ strict: true })（厳格な認可ゲート）を通り、
  // 認可失敗（401）ならストアに触れないことを検証する。
  it('runs the strict mutation gate before touching persistence', async () => {
    const mutate = vi.fn((options?: { strict?: boolean }) =>
      options?.strict
        ? (_req: Request, res: Response, _next: () => void) => {
            res
              .status(401)
              .json({ error: 'Unauthorized', code: 'token_required' });
          }
        : (_req: Request, _res: Response, next: () => void) => next(),
    );
    const { app, store } = setup({ mutate });
    const response = await request(app)
      .post('/workspace-order')
      .send({ cwds: [] });
    expect(response.status).toBe(401);
    expect(mutate).toHaveBeenCalledWith({ strict: true });
    expect(store.setWorkspaceOrder).not.toHaveBeenCalled();
  });

  // 【補足】ストア未注入なら GET / POST とも 501。読み込み・書き込みの I/O エラーは 500 で
  // 原因を stderr に記録し、CommittedError（書き込み済み・ロック解放のみ失敗）は 200 扱いで
  // ログだけ出すことを、1 つのテスト内で順に検証する。
  it('reports unavailable persistence and logs storage errors', async () => {
    const { app: unavailable } = createApp();
    expect((await request(unavailable).get('/workspace-order')).status).toBe(
      501,
    );
    expect(
      (await request(unavailable).post('/workspace-order').send({ cwds: [] }))
        .status,
    ).toBe(501);
    vi.mocked(writeStderrLine).mockClear();
    const { app, store } = setup();
    store.read.mockRejectedValueOnce(new Error('disk unavailable'));
    expect((await request(app).get('/workspace-order')).status).toBe(500);
    expect(writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: failed to read workspace order: disk unavailable',
    );
    store.setWorkspaceOrder.mockRejectedValueOnce(new Error('disk full'));
    expect(
      (await request(app).post('/workspace-order').send({ cwds: [] })).status,
    ).toBe(500);
    expect(writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: failed to persist workspace order: disk full',
    );
    store.setWorkspaceOrder.mockRejectedValueOnce(
      new WorkspaceRegistrationStoreCommittedError('lock release failed'),
    );
    expect(
      (await request(app).post('/workspace-order').send({ cwds: [] })).status,
    ).toBe(200);
    expect(writeStderrLine).toHaveBeenCalledWith(
      'qwen serve: lock release failed',
    );
  });

  // 【補足】書き込み中にシールすると、シールは書き込み完了を待ち、その後の書き込みは 503 で拒否される。
  it('waits for pending writes on shutdown and rejects later writes', async () => {
    const { app, store, handle } = setup();
    let complete!: () => void;
    store.setWorkspaceOrder.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const pending = request(app)
      .post('/workspace-order')
      .send({ cwds: [] })
      .then((response) => response);
    await vi.waitFor(() => expect(store.setWorkspaceOrder).toHaveBeenCalled());
    let sealed = false;
    const seal = handle.sealAndWait().then(() => {
      sealed = true;
    });
    await Promise.resolve();
    expect(sealed).toBe(false);
    expect(
      (await request(app).post('/workspace-order').send({ cwds: [] })).status,
    ).toBe(503);
    complete();
    expect((await pending).status).toBe(200);
    await seal;
  });
});

// 【補足】GET /workspace-registrations（永続登録の一覧）と DELETE /workspace-registrations/:id
// （永続登録の「forget」= 次回起動時に復元しないようストアから消すだけで、稼働中のランタイムは
// 止めない）のテスト群。forget とランタイム削除・追加・シールとの直列化も検証する。
describe('persistent workspace registrations', () => {
  // 【補足】ストア未注入なら一覧・forget とも 501 persistence_not_available。
  it('returns 501 for registration management without a store', async () => {
    const { app } = createApp();

    const list = await request(app).get('/workspace-registrations');
    expect(list.status).toBe(501);
    expect(list.body.code).toBe('persistence_not_available');

    const remove = await request(app).delete(
      '/workspace-registrations/missing',
    );
    expect(remove.status).toBe(501);
    expect(remove.body.code).toBe('persistence_not_available');
  });

  // 【補足】一覧は「ストアに保存された（次回起動時に復元したい）登録」を列挙し、それぞれが
  // 現在稼働中か（active）を付ける。正規化パスでの登録も、ランタイムの registrationIds に
  // 含まれる別名（エイリアス）での登録も active=true、該当ランタイムが無いものは active=false。
  it('lists desired registrations and whether they are active', async () => {
    const alias = '/raw/symlink-alias';
    const aliasId = workspaceRegistrationId(alias);
    const read = vi.fn().mockResolvedValue({
      schemaVersion: 1,
      primaryWorkspace: '/primary',
      workspaces: [REAL_DIR, alias, '/currently-unavailable'],
      displayNames: {
        [workspaceRegistrationId(REAL_DIR)]: 'Canonical workspace',
        [aliasId]: 'Alias workspace',
      },
    });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([
        makeRuntime(REAL_DIR, { registrationIds: [aliasId] }),
      ]),
      workspaceRegistrationStore: {
        read,
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).get('/workspace-registrations');

    expect(res.status).toBe(200);
    expect(res.body.entries).toEqual([
      expect.objectContaining({
        id: workspaceRegistrationId(REAL_DIR),
        cwd: REAL_DIR,
        displayName: 'Canonical workspace',
        active: true,
        persisted: true,
      }),
      expect.objectContaining({
        id: aliasId,
        cwd: alias,
        displayName: 'Alias workspace',
        active: true,
        persisted: true,
      }),
      expect.objectContaining({
        cwd: '/currently-unavailable',
        active: false,
        persisted: true,
      }),
    ]);
  });

  // 【補足】旧バージョンで Conversations の予約ルートが通常ワークスペースとして永続登録されていた場合、
  // 内部ランタイムが稼働していても一覧では active=false とし、forget してもストアのレコードを
  // 消すだけで内部ランタイム（registrationIds・registry の状態）には一切触れないことを検証する。
  it('keeps legacy Conversations registrations inactive and only forgets the stored record', async () => {
    const reserved = '/reserved/qwen-code/conversations';
    const registrationId = workspaceRegistrationId(reserved);
    const internal = makeRuntime(reserved, {
      provenance: 'live-conversation',
      removable: false,
      registrationIds: [registrationId],
    });
    const registry = createMockRegistry([internal]);
    const removeById = vi.fn().mockResolvedValue(true);
    const store = {
      read: vi.fn().mockResolvedValue({
        schemaVersion: 1,
        primaryWorkspace: '/primary',
        workspaces: [reserved],
      }),
      removeById,
    } as unknown as WorkspaceRegistrationStore;
    const { app } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: store,
      reservedWorkspaceRoots: [reserved],
    });

    const listed = await request(app).get('/workspace-registrations');
    expect(listed.status).toBe(200);
    expect(listed.body.entries).toEqual([
      expect.objectContaining({
        id: registrationId,
        cwd: reserved,
        active: false,
        persisted: true,
      }),
    ]);

    const removed = await request(app).delete(
      `/workspace-registrations/${registrationId}`,
    );
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({
      removed: true,
      active: false,
      restartRequired: false,
    });
    expect(removeById).toHaveBeenCalledWith(registrationId);
    expect(internal.registrationIds).toEqual([registrationId]);
    expect(registry.listManaged()).toContain(internal);
    expect(registry.syncRuntimeMetadata).not.toHaveBeenCalled();
  });

  // 【補足】稼働中ランタイムの登録を forget してもランタイムは止めず、restartRequired: true
  // （ワークスペースを完全に外すにはデーモン再起動が必要、という意味）を返す。
  // エイリアス ID を forget するとランタイムの registrationIds からも取り除かれる。
  it('forgets persistence without unloading an active runtime', async () => {
    const aliasId = workspaceRegistrationId('/raw/symlink-alias');
    const active = makeRuntime(REAL_DIR, { registrationIds: [aliasId] });
    const removeById = vi.fn().mockResolvedValue(true);
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([active]),
      workspaceRegistrationStore: {
        removeById,
      } as unknown as WorkspaceRegistrationStore,
    });
    const registrationId = workspaceRegistrationId(REAL_DIR);

    const res = await request(app).delete(
      `/workspace-registrations/${registrationId}`,
    );

    expect(res.status).toBe(200);
    expect(removeById).toHaveBeenCalledWith(registrationId);
    expect(res.body).toEqual({
      removed: true,
      active: true,
      restartRequired: true,
    });

    const aliasResult = await request(app).delete(
      `/workspace-registrations/${aliasId}`,
    );
    expect(aliasResult.status).toBe(200);
    expect(aliasResult.body).toMatchObject({
      removed: true,
      active: true,
      restartRequired: true,
    });
    expect(active.registrationIds).toEqual([]);
  });

  // 【補足】静的ランタイム（removable=false。起動時の指定で常に読み込まれる）のエイリアスを forget しても、
  // 再起動後も同じく読み込まれるので restartRequired: false になる。
  it('does not require restart when forgetting an alias of a static runtime', async () => {
    const aliasId = workspaceRegistrationId('/raw/static-alias');
    const active = makeRuntime(REAL_DIR, {
      removable: false,
      registrationIds: [aliasId],
    });
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([active]),
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).delete(
      `/workspace-registrations/${aliasId}`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      active: true,
      restartRequired: false,
    });
    expect(active.registrationIds).toEqual([]);
  });

  // 【補足】ドレイン中（削除処理中で公開一覧からは外れている）のランタイムも、
  // 管理下にある限り active として扱う。
  it('treats a draining runtime registration as active', async () => {
    const active = makeRuntime(REAL_DIR);
    const registry = createMockRegistry([active]);
    expect(registry.beginDrain(active)).toBe(true);
    const { app } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: {
        removeById: vi.fn().mockResolvedValue(true),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).delete(
      `/workspace-registrations/${workspaceRegistrationId(REAL_DIR)}`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      active: true,
      restartRequired: true,
    });
  });

  // 【補足】removeById が false（該当なし）なら 404 workspace_registration_not_found。
  it('returns 404 when a registration does not exist', async () => {
    const { app } = createApp({
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        removeById: vi.fn().mockResolvedValue(false),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).delete('/workspace-registrations/missing');

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('workspace_registration_not_found');
  });

  // 【補足】以下 2 件は、ストアの読み込み・削除失敗がそれぞれ 500 workspace_registration_store_error になることの確認。
  it('returns a store error when registrations cannot be read', async () => {
    const { app } = createApp({
      workspaceRegistrationStore: {
        read: vi.fn().mockRejectedValue(new Error('read failed')),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).get('/workspace-registrations');

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_registration_store_error');
  });

  it('returns a store error when a registration cannot be forgotten', async () => {
    const { app } = createApp({
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        removeById: vi.fn().mockRejectedValue(new Error('write failed')),
      } as unknown as WorkspaceRegistrationStore,
    });

    const res = await request(app).delete('/workspace-registrations/id');

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('workspace_registration_store_error');
  });

  // 【補足】同じワークスペースに対する forget とランタイム削除の相互排他を、両方向で検証する。
  // 1. forget 中に DELETE /workspaces → 409 workspace_registration_in_progress
  // 2. 削除中に forget → 409 workspace_removal_in_progress
  // 各操作の完了は未解決の Promise（finishForget / finishRemoval で解放）で制御している。
  it('serializes forget and runtime removal for the same workspace', async () => {
    const registrationId = workspaceRegistrationId(REAL_DIR);
    const runtime = makeRuntime(REAL_DIR);
    let finishForget!: () => void;
    const forgetting = new Promise<boolean>((resolve) => {
      finishForget = () => resolve(true);
    });
    let finishRemoval!: () => void;
    const removing = new Promise<number>((resolve) => {
      finishRemoval = () => resolve(1);
    });
    const removeById = vi.fn().mockReturnValue(forgetting);
    const removeByIds = vi.fn().mockReturnValue(removing);
    const { app } = createApp({
      workspaceRegistry: createMockRegistry([runtime]),
      runtimeRemoval: createRemovalController(),
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        removeById,
        removeByIds,
      } as unknown as WorkspaceRegistrationStore,
    });

    const pendingForget = request(app).delete(
      `/workspace-registrations/${registrationId}`,
    );
    const forgetResult = pendingForget.then((res) => res);
    await vi.waitFor(() => expect(removeById).toHaveBeenCalledOnce());
    const removalWhileForgetting = await request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );
    expect(removalWhileForgetting.status).toBe(409);
    expect(removalWhileForgetting.body.code).toBe(
      'workspace_registration_in_progress',
    );
    finishForget();
    expect((await forgetResult).status).toBe(200);

    const pendingRemoval = request(app).delete(
      `/workspaces/${encodeURIComponent(runtime.workspaceId)}`,
    );
    const removalResult = pendingRemoval.then((res) => res);
    await vi.waitFor(() => expect(removeByIds).toHaveBeenCalledOnce());
    const forgetWhileRemoving = await request(app).delete(
      `/workspace-registrations/${registrationId}`,
    );
    expect(forgetWhileRemoving.status).toBe(409);
    expect(forgetWhileRemoving.body.code).toBe('workspace_removal_in_progress');
    finishRemoval();
    expect((await removalResult).status).toBe(200);
  });

  // 【補足】非アクティブな登録の forget 中に同じパスを POST /workspaces で追加しようとすると、
  // 409 workspace_exists で拒否され、ランタイム生成も行われないことを検証する
  // （forget と再登録が交錯してストアとメモリの状態が食い違うのを防ぐ）。
  it('serializes an inactive forget with adding the same workspace', async () => {
    const registrationId = workspaceRegistrationId(REAL_DIR);
    let finishForget!: () => void;
    const forgetting = new Promise<boolean>((resolve) => {
      finishForget = () => resolve(true);
    });
    const removeById = vi.fn().mockReturnValue(forgetting);
    const { app, deps } = createApp({
      workspaceRegistry: createMockRegistry([makeRuntime('/some-other-dir')]),
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [REAL_DIR] }),
        removeById,
      } as unknown as WorkspaceRegistrationStore,
    });

    const pendingForget = request(app).delete(
      `/workspace-registrations/${registrationId}`,
    );
    const forgetResult = pendingForget.then((res) => res);
    await vi.waitFor(() => expect(removeById).toHaveBeenCalledOnce());
    const addWhileForgetting = await request(app)
      .post('/workspaces')
      .send({ cwd: REAL_DIR });

    expect(addWhileForgetting.status).toBe(409);
    expect(addWhileForgetting.body.code).toBe('workspace_exists');
    expect(deps.createWorkspaceRuntime).not.toHaveBeenCalled();
    finishForget();
    expect((await forgetResult).status).toBe(200);
  });

  // 【補足】シール後は新しい forget を 503 daemon_shutting_down で拒否しつつ、
  // 進行中の forget の完了を待ってからシールが完了することを検証する。
  it('waits for an in-flight forget after sealing and rejects another one', async () => {
    let finishForget!: () => void;
    const forgetting = new Promise<boolean>((resolve) => {
      finishForget = () => resolve(true);
    });
    const removeById = vi.fn().mockReturnValueOnce(forgetting);
    const { app, handle } = createApp({
      workspaceRegistrationStore: {
        read: vi.fn().mockResolvedValue({ workspaces: [] }),
        removeById,
      } as unknown as WorkspaceRegistrationStore,
    });
    const first = request(app).delete('/workspace-registrations/first');
    const firstResult = first.then((res) => res);
    await vi.waitFor(() => expect(removeById).toHaveBeenCalledOnce());

    let sealed = false;
    const seal = handle.sealAndWait().then(() => {
      sealed = true;
    });
    await Promise.resolve();
    expect(sealed).toBe(false);
    const second = await request(app).delete('/workspace-registrations/second');
    expect(second.status).toBe(503);
    expect(second.body.code).toBe('daemon_shutting_down');

    finishForget();
    expect((await firstResult).status).toBe(200);
    await seal;
    expect(sealed).toBe(true);
  });

  // 【補足】非アクティブな登録の forget は、まずストアを read して対象を確認する。その read の
  // 待ち中にシールしても、シールは forget 全体（read → removeById）の完了まで待つことを検証する。
  // 操作の追跡が read の段階から始まっていないと、シール後に書き込みが走ってしまうため。
  it('waits for an inactive forget that is still reading its registration', async () => {
    let finishRead!: () => void;
    const reading = new Promise<{ workspaces: string[] }>((resolve) => {
      finishRead = () => resolve({ workspaces: [] });
    });
    const read = vi.fn().mockReturnValue(reading);
    const removeById = vi.fn().mockResolvedValue(true);
    const { app, handle } = createApp({
      workspaceRegistrationStore: {
        read,
        removeById,
      } as unknown as WorkspaceRegistrationStore,
    });
    const pendingForget = request(app).delete(
      '/workspace-registrations/inactive',
    );
    const forgetResult = pendingForget.then((res) => res);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());

    let sealed = false;
    const seal = handle.sealAndWait().then(() => {
      sealed = true;
    });
    await Promise.resolve();
    expect(sealed).toBe(false);
    expect(removeById).not.toHaveBeenCalled();

    finishRead();
    expect((await forgetResult).status).toBe(200);
    await seal;
    expect(sealed).toBe(true);
    expect(removeById).toHaveBeenCalledOnce();
  });

  // 【補足】その read が失敗した場合も forget は 500 で終わり、シールは完了する。
  it('finishes a sealed forget operation when registration reading fails', async () => {
    let failRead!: () => void;
    const reading = new Promise<never>((_resolve, reject) => {
      failRead = () => reject(new Error('read failed'));
    });
    const read = vi.fn().mockReturnValue(reading);
    const { app, handle } = createApp({
      workspaceRegistrationStore: {
        read,
      } as unknown as WorkspaceRegistrationStore,
    });
    const pendingForget = request(app).delete(
      '/workspace-registrations/inactive',
    );
    const forgetResult = pendingForget.then((res) => res);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());

    let sealed = false;
    const seal = handle.sealAndWait().then(() => {
      sealed = true;
    });
    await Promise.resolve();
    expect(sealed).toBe(false);

    failRead();
    expect((await forgetResult).status).toBe(500);
    await seal;
    expect(sealed).toBe(true);
  });
});

// 【補足】GET /workspace-path-suggestions?prefix=…（ワークスペース追加ダイアログでのパス入力補完）の
// テスト群。prefix の最後の区切り文字までを親ディレクトリ、残りを名前のフィルタとして扱い、
// 子ディレクトリ（シンボリックリンク先がディレクトリのものを含む）だけを候補として返す。
describe('GET /workspace-path-suggestions', () => {
  let base: string;

  // 【補足】一時ディレクトリに alpha / alpine / beta / .hidden（ディレクトリ）、
  // a-file.txt（通常ファイル）、beta-link（beta へのシンボリックリンク）を用意する。
  beforeEach(async () => {
    vi.clearAllMocks();
    base = await mkdtemp(join(REAL_DIR, 'qwen-suggest-'));
    await mkdir(join(base, 'alpha'));
    await mkdir(join(base, 'alpine'));
    await mkdir(join(base, 'beta'));
    await mkdir(join(base, '.hidden'));
    await writeFile(join(base, 'a-file.txt'), 'x');
    await symlink(join(base, 'beta'), join(base, 'beta-link'));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  // 【補足】区切り文字で終わる prefix ならそのディレクトリ直下の全ディレクトリを返し、
  // 各候補の path が親ディレクトリ + 名前になっていること、truncated（件数打ち切り）が false であることを検証する。
  it('lists only directories inside a prefix ending with a separator', async () => {
    const { app } = createApp();
    const res = await request(app)
      .get('/workspace-path-suggestions')
      .query({ prefix: `${base}/` });
    expect(res.status).toBe(200);
    expect(res.body.dir).toBe(base);
    const names = res.body.suggestions.map((s: { name: string }) => s.name);
    // Plain files are excluded; symlinked directories are navigable.
    // 通常ファイルは除外し、ディレクトリを指すシンボリックリンクは辿れる候補として含める。
    expect(names).toEqual(['alpha', 'alpine', 'beta', 'beta-link']);
    expect(res.body.truncated).toBe(false);
    for (const s of res.body.suggestions) {
      expect(s.path).toBe(join(base, s.name));
    }
  });

  // 【補足】最後のセグメント（'ALP'）で大文字小文字を区別せず前方一致フィルタする。
  it('filters by the case-insensitive final segment of the prefix', async () => {
    const { app } = createApp();
    const res = await request(app)
      .get('/workspace-path-suggestions')
      .query({ prefix: join(base, 'ALP') });
    expect(res.status).toBe(200);
    expect(res.body.dir).toBe(base);
    const names = res.body.suggestions.map((s: { name: string }) => s.name);
    expect(names).toEqual(['alpha', 'alpine']);
  });

  // 【補足】ドットで始まる隠しディレクトリは、フィルタ自体がドットで始まるときだけ候補に出す。
  it('hides dot-directories unless the filter starts with a dot', async () => {
    const { app } = createApp();
    const withoutDot = await request(app)
      .get('/workspace-path-suggestions')
      .query({ prefix: `${base}/` });
    expect(
      withoutDot.body.suggestions.map((s: { name: string }) => s.name),
    ).not.toContain('.hidden');

    const withDot = await request(app)
      .get('/workspace-path-suggestions')
      .query({ prefix: join(base, '.hi') });
    expect(
      withDot.body.suggestions.map((s: { name: string }) => s.name),
    ).toEqual(['.hidden']);
  });

  // 【補足】親ディレクトリが存在しなければエラーではなく空の候補を返す（入力途中は普通に起こるため）。
  it('returns an empty list for a nonexistent directory', async () => {
    const { app } = createApp();
    const res = await request(app)
      .get('/workspace-path-suggestions')
      .query({ prefix: join(base, 'no-such-dir', 'x') });
    expect(res.status).toBe(200);
    expect(res.body.suggestions).toEqual([]);
  });

  // 【補足】以下 3 件は prefix の入力検証（相対パス・未指定・長すぎる）。長すぎる場合は
  // ファイルシステムに触れる前に 400 invalid_prefix で弾く。
  it('rejects a relative prefix', async () => {
    const { app } = createApp();
    const res = await request(app)
      .get('/workspace-path-suggestions')
      .query({ prefix: 'relative/path' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_prefix');
  });

  it('rejects a missing prefix', async () => {
    const { app } = createApp();
    const res = await request(app).get('/workspace-path-suggestions');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_prefix');
  });

  it('rejects an over-long prefix before touching the filesystem', async () => {
    const { app } = createApp();
    const res = await request(app)
      .get('/workspace-path-suggestions')
      .query({ prefix: '/' + 'x'.repeat(5000) });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_prefix');
  });
});

// 【補足】POST /workspace-directory-picker（デーモンが動く PC 上で OS ネイティブのフォルダ選択
// ダイアログを開き、選ばれた絶対パスを返す）のテスト群。実際のダイアログは
// pickWorkspaceDirectory（本番は native-directory-picker.ts の pickNativeDirectory）をモックして代替する。
// クライアント切断時の中断（AbortSignal）の扱いも検証する。
describe('POST /workspace-directory-picker', () => {
  // 【補足】トークン未設定のループバック開発環境（strict 認可は 401）でも、ピッカーは
  // 通常の mutate() で利用可能であることを検証する（パスを選ぶだけで登録はしないため）。
  it('remains available in loopback development without a configured token', async () => {
    const mutate = vi.fn(
      (options?: { strict?: boolean }) =>
        (_req: Request, res: Response, next: () => void) => {
          if (options?.strict) {
            res.status(401).json({ code: 'token_required' });
            return;
          }
          next();
        },
    );
    const { app } = createApp({
      mutate,
      pickWorkspaceDirectory: vi.fn().mockResolvedValue(undefined),
    });

    const res = await request(app).post('/workspace-directory-picker');

    expect(res.status).toBe(200);
    expect(res.body.selected).toBe(false);
  });

  // 【補足】以下 2 件は正常系（選択あり → selected: true + path、キャンセル → selected: false）。
  it('returns the absolute path selected by the native picker', async () => {
    const pickWorkspaceDirectory = vi.fn().mockResolvedValue('/Users/me/code');
    const { app } = createApp({ pickWorkspaceDirectory });

    const res = await request(app).post('/workspace-directory-picker');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'workspace-directory-picker',
      selected: true,
      path: '/Users/me/code',
    });
  });

  it('returns selected=false when the user cancels', async () => {
    const { app } = createApp({
      pickWorkspaceDirectory: vi.fn().mockResolvedValue(undefined),
    });

    const res = await request(app).post('/workspace-directory-picker');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'workspace-directory-picker',
      selected: false,
    });
  });

  // 【補足】ネイティブピッカーが使えない環境（NativeDirectoryPickerUnavailableError。【推測】GUI の無い
  // サーバー等）では 501 directory_picker_unavailable、それ以外の例外は 500 directory_picker_failed。
  // どちらも原因を stderr に記録する。
  it('returns 501 when the native picker is unavailable', async () => {
    const { app } = createApp({
      pickWorkspaceDirectory: vi
        .fn()
        .mockRejectedValue(new NativeDirectoryPickerUnavailableError()),
    });

    const res = await request(app).post('/workspace-directory-picker');

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('directory_picker_unavailable');
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('native directory picker unavailable'),
    );
  });

  it('returns 500 when the picker fails unexpectedly', async () => {
    const { app } = createApp({
      pickWorkspaceDirectory: vi.fn().mockRejectedValue(new Error('boom')),
    });

    const res = await request(app).post('/workspace-directory-picker');

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('directory_picker_failed');
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('native directory picker failed: boom'),
    );
  });

  // 【補足】ピッカーには中断シグナル（AbortSignal）が渡される（クライアント切断時にダイアログを閉じるため）。
  it('passes an abort signal to the picker', async () => {
    const pickWorkspaceDirectory = vi.fn().mockResolvedValue('/tmp');
    const { app } = createApp({ pickWorkspaceDirectory });

    await request(app).post('/workspace-directory-picker');

    expect(pickWorkspaceDirectory).toHaveBeenCalledWith(
      expect.any(AbortSignal),
    );
  });

  it('does not abort the picker before it can resolve, for the body the Web Shell actually sends', async () => {
    // A real picker resolves only after the user interacts — model that with a
    // delay so an already-aborted signal surfaces as a rejection.
    // 実際のピッカーはユーザーが操作して初めて結果を返す。それを遅延で模擬し、
    // シグナルが既に中断済みなら reject として表面化するようにする。
    // 【補足】Web Shell は空の JSON body（{}）を送る。実装は res の 'close' で中断する。
    // 【推測】req の 'close' は body を読み終えた時点でも発火するため、それを監視すると
    // ピッカーが即座に中断されてしまう。その不具合が再発しないことを確かめる回帰テスト。
    const pickWorkspaceDirectory = vi.fn(
      (signal?: AbortSignal) =>
        new Promise<string | undefined>((resolve, reject) => {
          setTimeout(() => {
            if (signal?.aborted) {
              reject(new Error('The operation was aborted'));
              return;
            }
            resolve('/Users/me/code');
          }, 50);
        }),
    );
    const { app } = createApp({ pickWorkspaceDirectory });

    const res = await request(app).post('/workspace-directory-picker').send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'workspace-directory-picker',
      selected: true,
      path: '/Users/me/code',
    });
  });

  // 【補足】一方、ピッカーが本当に応答待ちの間にクライアントが接続を切った（req.abort()）場合は、
  // ピッカーに渡したシグナルが中断状態になることを検証する（ダイアログを開きっぱなしにしない）。
  it('still aborts a picker that is genuinely in flight when the client hangs up', async () => {
    let observed: AbortSignal | undefined;
    const { app } = createApp({
      pickWorkspaceDirectory: vi.fn((signal?: AbortSignal) => {
        observed = signal;
        return new Promise<string | undefined>(() => {});
      }),
    });
    const req = request(app).post('/workspace-directory-picker').send({});
    req.end(() => {});
    // Shared-runner scheduling can delay the handler beyond any fixed sleep;
    // wait for the picker to actually take the signal before hanging up.
    // 共有 CI ランナーのスケジューリング次第で、ハンドラーの実行は固定時間の sleep より遅れ得る。
    // 接続を切る前に、ピッカーが実際にシグナルを受け取るまで待つ。
    await vi.waitFor(() => {
      expect(observed).toBeDefined();
    });
    req.abort();
    await vi.waitFor(() => {
      expect(observed?.aborted).toBe(true);
    });
  });
});

// 【補足】別ホスト（リモート）のデーモンへ中継するプロキシルートのテスト群。
// - GET /remote-workspace-path-suggestions?daemon=…&prefix=… → リモートの /workspace-path-suggestions
// - POST /remote-workspaces { daemon, cwd, persist? } → リモートの POST /workspaces
// X-Daemon-Token ヘッダーの値はリモートへ Authorization: Bearer として転送される。
// 安全策（リダイレクト禁止・タイムアウト・応答サイズ上限 1 MiB・クライアント切断時の中断）と、
// リモートのエラーを正しいステータスで伝えることを検証する。
// グローバル fetch は vi.stubGlobal でモックに差し替え、afterEach で元に戻す。
describe('remote daemon proxy routes', () => {
  const REMOTE = 'http://127.0.0.1:5199';
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】JSON 本体を持つ fetch の Response を作るヘルパー。express の Response 型と
  // 区別するため、Web 標準の Response を globalThis.Response と明示している。
  function jsonResponse(body: unknown, status = 200): globalThis.Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  // 【補足】候補取得プロキシが正しい URL へ転送し、redirect: 'error'・AbortSignal（タイムアウト）付きで、
  // X-Daemon-Token を Bearer トークンとして転送することを検証する。
  it('bounds the suggestion proxy and forwards the target credential', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        dir: '/srv',
        sep: '/',
        suggestions: [],
        truncated: false,
      }),
    );
    const { app } = createApp();

    const res = await request(app)
      .get('/remote-workspace-path-suggestions')
      .query({ daemon: REMOTE, prefix: '/srv/' })
      .set('X-Daemon-Token', 'target-secret');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ dir: '/srv', truncated: false });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${REMOTE}/workspace-path-suggestions?prefix=%2Fsrv%2F`);
    // A 3xx would replay the forwarded bearer on an origin nobody named.
    // 3xx に従うと、転送した Bearer トークンを誰も指定していないオリジンへ再送してしまう。
    expect(init.redirect).toBe('error');
    // A caller-named origin that accepts and then goes quiet must not pin the
    // daemon request forever.
    // 呼び出し元が指定したオリジンが接続を受け付けた後に黙り込んでも、
    // デーモンのリクエストを永遠に拘束してはならない。
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer target-secret',
    );
  });

  // 【補足】登録プロキシも同じ安全策で転送し、body からは daemon を除いた cwd / persist だけを送る。
  // リモートの 201 と応答本体はそのまま返す。
  it('bounds the registration proxy the same way', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ workspaceId: 'w1' }, 201));
    const { app } = createApp();

    const res = await request(app)
      .post('/remote-workspaces')
      .set('X-Daemon-Token', 'target-secret')
      .send({ daemon: REMOTE, cwd: '/srv/shared-checkout/', persist: true });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ workspaceId: 'w1' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${REMOTE}/workspaces`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({
      cwd: '/srv/shared-checkout/',
      persist: true,
    });
  });

  // 【補足】リモートの応答本体が上限（1048576 バイト = 1 MiB）を超えたら、全部をメモリに
  // 溜め込まずに読み取りを打ち切り、502 remote_unreachable を返す（メモリ枯渇攻撃の防止）。
  it('refuses an upstream body over the byte cap instead of buffering it', async () => {
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024));
        controller.close();
      },
    });
    fetchMock.mockResolvedValue(new Response(oversized, { status: 200 }));
    const { app } = createApp();

    const res = await request(app)
      .get('/remote-workspace-path-suggestions')
      .query({ daemon: REMOTE, prefix: '/srv/' });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('remote_unreachable');
    expect(res.body.error).toContain('1048576-byte limit');
  });

  it('refuses an oversized body announced by content-length before reading it', async () => {
    // A stream body lets the declared length stand on its own, so the
    // precheck — not the byte counter — is what rejects this one.
    // ストリーム本体なら宣言された長さ（content-length）が実際の中身と独立して残るので、
    // これを拒否するのはバイト数カウンタではなく事前チェックである。
    // 【補足】実際の中身は小さいが content-length が 4 MiB と宣言されている応答を、
    // 本体を読む前に拒否できることを検証する。
    const small = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"dir":"/srv"}'));
        controller.close();
      },
    });
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.set('content-length', String(4 * 1024 * 1024));
    fetchMock.mockResolvedValue(new Response(small, { status: 200, headers }));
    const { app } = createApp();

    const res = await request(app)
      .get('/remote-workspace-path-suggestions')
      .query({ daemon: REMOTE, prefix: '/srv/' });

    expect(res.status).toBe(502);
    expect(res.body.error).toContain('1048576-byte limit');
  });

  it('reports a registration failure the target explained, not remote_unreachable', async () => {
    // A bodyless 401 from a wrong target token used to reach the caller as
    // `502 remote_unreachable` whose explanation was a JSON parse error.
    // 以前は、接続先トークンの誤りによる本体なしの 401 が、説明に JSON パースエラーを持つ
    // `502 remote_unreachable` として呼び出し元に届いていた。
    // 【補足】修正後は、リモートの実際のステータス（401）と remote_error コードで返すことを検証する。
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    const { app } = createApp();

    const res = await request(app)
      .post('/remote-workspaces')
      .send({ daemon: REMOTE, cwd: '/srv/shared-checkout/' });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('remote_error');
    expect(res.body.error).toBe('Remote daemon returned 401');
    expect(res.body.error).not.toContain('JSON');
  });

  // 【補足】リモート手前のゲートウェイが HTML のエラーページを返した場合も、実ステータス（502）と
  // remote_error で返し、HTML 本文はエラーメッセージに含めない。
  it('reports an HTML gateway failure with the real status', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const { app } = createApp();

    const res = await request(app)
      .post('/remote-workspaces')
      .send({ daemon: REMOTE, cwd: '/srv/shared-checkout/' });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('remote_error');
    expect(res.body.error).not.toContain('<html>');
  });

  // 【補足】リモートが JSON のエラー（error / code）を返した場合は、その内容とステータスをそのまま転送する。
  it('forwards the target error detail on the suggestion proxy', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: '`prefix` must be an absolute path', code: 'invalid_prefix' },
        400,
      ),
    );
    const { app } = createApp();

    const res = await request(app)
      .get('/remote-workspace-path-suggestions')
      .query({ daemon: REMOTE, prefix: '/srv/' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: '`prefix` must be an absolute path',
      code: 'invalid_prefix',
    });
  });

  // 【補足】呼び出し元が接続を切ったら、リモートへの外向きリクエストも中断することを検証する。
  // supertest では途中切断を再現しにくいため、実際に HTTP サーバーをポート 0（空きポート自動割当）で
  // 起動し、node:http の get で接続してから client.destroy() でソケットを破棄している。
  it('aborts the upstream request when the caller hangs up', async () => {
    let captured: AbortSignal | undefined;
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<globalThis.Response>((_resolve, reject) => {
          captured = init.signal as AbortSignal;
          captured.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const { app } = createApp();
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const client = httpGet({
        host: '127.0.0.1',
        port,
        path: `/remote-workspace-path-suggestions?daemon=${encodeURIComponent(
          REMOTE,
        )}&prefix=%2Fsrv%2F`,
      });
      client.on('error', () => {
        // The destroyed socket is the point of this test.
        // ソケットを破棄することこそがこのテストの目的（なのでエラーは無視する）。
      });
      await vi.waitFor(() => expect(captured).toBeInstanceOf(AbortSignal));
      expect(captured?.aborted).toBe(false);

      client.destroy();

      // Browse fires one suggestion request per debounced keystroke; a request
      // the browser discarded must not keep an outbound socket alive until the
      // 30s transfer timeout expires.
      // ブラウズ画面はデバウンスされたキー入力ごとに候補リクエストを 1 つ出す。ブラウザが破棄した
      // リクエストのために、30 秒の転送タイムアウトが切れるまで外向きソケットを生かしておいてはならない。
      await vi.waitFor(() => expect(captured?.aborted).toBe(true));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// 【補足】POST /workspaces { kind: 'git', url, target }（Git リポジトリを clone してワークスペースにする
// 非同期ジョブ。開始時は 202 を返す）における clone 先パスの予約（reservation）のテスト群。
// clone 中の target は他の clone・登録と重なってはならず、予約ルート（Conversations）・
// スクラッチルート・既存ワークスペースとの重なりも、シンボリックリンクや大文字小文字の違いを含めて拒否する。
describe('git clone target reservations', () => {
  // 【補足】git プロセスの代わりに使うランナー。中断シグナルが来るまで永遠に完了せず、
  // 中断されたら GitCloneCancelledError として reject する。clone ジョブを「実行中」のまま保つために使う。
  const blockingRunner: GitCloneProcess = {
    run({ signal }) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            const error = new Error('cancelled');
            error.name = 'GitCloneCancelledError';
            reject(error);
          },
          { once: true },
        );
      });
    },
  };

  // 【補足】clone ジョブ実行中は、その target 配下への別の clone（409 target_nested）や
  // 通常登録（409 workspace_nested）を拒否し、DELETE /workspace-git-clone-jobs/:jobId で
  // ジョブをキャンセルすると予約が解放され、同じ target へ再度 clone を開始できることを検証する。
  it('rejects overlapping clones and registrations until the outer job settles', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-reserve-'));
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
      });
      const outer = join(root, 'outer');

      const started = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target: outer,
      });
      expect(started.status).toBe(202);

      const nested = await request(app)
        .post('/workspaces')
        .send({
          kind: 'git',
          url: 'https://example.com/org/repo.git',
          target: join(outer, 'child'),
        });
      expect(nested.status).toBe(409);
      expect(nested.body.code).toBe('target_nested');

      const child = join(outer, 'child');
      await mkdir(child);
      const registration = await request(app).post('/workspaces').send({
        cwd: child,
        persist: false,
      });
      expect(registration.status).toBe(409);
      expect(registration.body.code).toBe('workspace_nested');

      const cancelled = await request(app).delete(
        `/workspace-git-clone-jobs/${started.body.jobId}`,
      );
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.status).toBe('cancelled');

      // The reservation is released with the job.
      // 予約はジョブの終了とともに解放される。
      const again = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target: outer,
      });
      expect(again.status).toBe(202);
      await cloner.cancel(again.body.jobId);
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】clone 開始処理は target ディレクトリを作成（claim）してから実パスを解決する
  // （resolveClaimedTarget）。その解決待ちの間、つまりディレクトリがファイルシステム上に
  // 見えた時点で既に予約が効いており、そのパスの登録が拒否されることを検証する。
  // ディレクトリの出現は existsSync を 10ms 間隔で最大 100 回ポーリングして待つ。
  // 最後にキャンセルすると作成した target ディレクトリも片付けられる。
  it('reserves the claim before the target becomes visible to registration', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-claim-'));
    const target = join(root, 'repo');
    let releaseClaim!: () => void;
    const claimHeld = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const cloner = createWorkspaceGitCloner({
      runner: blockingRunner,
      resolveClaimedTarget: async (value) => {
        await claimHeld;
        return value;
      },
    });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
      });
      const startPromise = request(app)
        .post('/workspaces')
        .send({
          kind: 'git',
          url: 'https://example.com/org/repo.git',
          target,
        })
        .then((response) => response);

      for (let attempt = 0; attempt < 100 && !existsSync(target); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(target)).toBe(true);

      const registration = await request(app).post('/workspaces').send({
        cwd: target,
        persist: false,
      });
      expect(registration.status).toBe(409);
      expect(registration.body.code).toBe('workspace_nested');

      releaseClaim();
      const started = await startPromise;
      expect(started.status).toBe(202);
      await cloner.cancel(started.body.jobId);
      expect(existsSync(target)).toBe(false);
    } finally {
      releaseClaim?.();
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】以下は予約ルート（Conversations）との重なり判定のテスト。いずれも 409 target_reserved で、
  // ディレクトリを一切作らない（stat が失敗する）ことまで確認する。
  // まずは予約ルートの内側を clone 先にした場合。
  it('rejects a clone target inside a reserved root', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-reserved-'));
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
        reservedWorkspaceRoots: [root],
      });
      const res = await request(app)
        .post('/workspaces')
        .send({
          kind: 'git',
          url: 'https://example.com/org/repo.git',
          target: join(root, 'repo'),
        });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_reserved');
      await expect(stat(join(root, 'repo'))).rejects.toBeDefined();
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】clone 先が（まだ存在しない）予約ルートを内側に含む場合も拒否する。
  // ここに clone すると、後で Conversations ルートがリポジトリ内に作られてしまうため。
  it('rejects a clone target that contains a reserved root', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-reserved-parent-'));
    const target = join(root, 'Qwen Code');
    const conversations = join(target, 'Conversations');
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
        reservedWorkspaceRoots: [conversations],
      });
      const res = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_reserved');
      await expect(stat(conversations)).rejects.toBeDefined();
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】予約ルートの祖先（Documents）がシンボリックリンクの場合でも、リンクを解決して
  // 重なりを検出する（リンク経由の target が実ディレクトリ側に作られないこと）。
  it('rejects a symlinked ancestor of a missing reserved root', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-symlink-'));
    const realDocuments = join(root, 'real-documents');
    const linkedDocuments = join(root, 'Documents');
    await mkdir(realDocuments);
    await symlink(realDocuments, linkedDocuments);
    const target = join(linkedDocuments, 'Qwen Code');
    const conversations = join(target, 'Conversations');
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
        reservedWorkspaceRoots: [conversations],
      });
      const res = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_reserved');
      await expect(
        stat(join(realDocuments, 'Qwen Code')),
      ).rejects.toBeDefined();
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】大文字小文字だけが違うパス（'qwen code' と 'Qwen Code'）も同一とみなして拒否する。
  // macOS / Windows の既定のファイルシステムは大文字小文字を区別しないため。
  it('rejects a case-variant ancestor of a missing reserved root', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-case-'));
    const documents = join(root, 'Documents');
    await mkdir(documents);
    const target = join(documents, 'qwen code');
    const conversations = join(documents, 'Qwen Code', 'Conversations');
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
        reservedWorkspaceRoots: [conversations],
      });
      const res = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_reserved');
      await expect(stat(target)).rejects.toBeDefined();
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】予約ルートの祖先が「リンク先がまだ存在しない（dangling）」シンボリックリンクで、
  // clone 先がそのリンク先そのものである場合も拒否する。clone で target を作ると、
  // リンクが有効になり予約ルートの祖先になってしまうため。
  it('rejects a clone target reached through a dangling reserved-root symlink', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-dangling-'));
    const target = join(root, 'missing-documents');
    const documents = join(root, 'Documents');
    await symlink(target, documents);
    const conversations = join(documents, 'Qwen Code', 'Conversations');
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
        reservedWorkspaceRoots: [conversations],
      });
      const res = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_reserved');
      await expect(stat(target)).rejects.toBeDefined();
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】相対パスの dangling リンク（'../documents-storage'）は、論理パス（logical-home 経由）ではなく
  // リンクが実際に置かれている物理的な親ディレクトリ（storage/user）を基準に解決する必要がある。
  // 正しく解決すれば storage/documents-storage が予約ルートの祖先と分かり、拒否できることを検証する。
  it('resolves a relative dangling symlink from its physical parent', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-relative-link-'));
    const storage = join(root, 'storage');
    const userHome = join(storage, 'user');
    await mkdir(userHome, { recursive: true });
    const logicalHome = join(root, 'logical-home');
    await symlink(userHome, logicalHome);
    await symlink('../documents-storage', join(userHome, 'Documents'));
    const target = join(storage, 'documents-storage');
    const conversations = join(
      logicalHome,
      'Documents',
      'Qwen Code',
      'Conversations',
    );
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
        reservedWorkspaceRoots: [conversations],
      });
      const res = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_reserved');
      await expect(stat(target)).rejects.toBeDefined();
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】逆方向: 実行中の clone 先の内側に Live ランタイムを公開しようとすると、
  // publishOwnedRuntime がランタイム生成前に入れ子として拒否することを検証する。
  it('keeps the Live runtime outside an active clone target', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-live-clone-'));
    const target = join(root, 'Qwen Code');
    const conversations = join(target, 'Conversations');
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    const registry = createMockRegistry([
      makeRuntime('/Users/test', { primary: true }),
    ]);
    const runtime = makeRuntime(conversations, {
      provenance: 'live-conversation',
      removable: false,
    });
    const createWorkspaceRuntime = vi.fn().mockResolvedValue(runtime);
    try {
      const { app, handle } = createApp({
        workspaceRegistry: registry,
        workspaceGitCloner: cloner,
        createWorkspaceRuntime,
        runtimeRemoval: createRemovalController(),
      });
      const started = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(started.status).toBe(202);

      await expect(
        handle.publishOwnedRuntime(
          conversations,
          'live-conversation',
          () => undefined,
        ),
      ).rejects.toThrow('nests with an existing workspace');
      expect(createWorkspaceRuntime).not.toHaveBeenCalled();

      await cloner.cancel(started.body.jobId);
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】git 形式のリクエストに許可されていないフィールド（persist）があれば 400。
  it('rejects extra fields on a git clone request', async () => {
    const { app } = createApp({
      workspaceGitCloner: createWorkspaceGitCloner({ runner: blockingRunner }),
    });
    const res = await request(app).post('/workspaces').send({
      kind: 'git',
      url: 'https://example.com/org/repo.git',
      target: '/tmp/qwen-extra-key-repo',
      persist: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_workspace_request');
  });

  // 【補足】スクラッチルート配下（scratch-* 形式の名前でも）への clone は 409 scratch_root_conflict。
  // スクラッチ領域はデーモンが管理するため、clone ジョブには使わせない。
  it('rejects a clone target inside the managed scratch root', async () => {
    const parent = await mkdtemp(join(REAL_DIR, 'qwen-clone-scratch-'));
    const scratchRoot = prepareManagedScratchRoot(join(parent, 'root'), []);
    await mkdir(scratchRoot.canonicalRoot, { recursive: true });
    const target = join(scratchRoot.canonicalRoot, 'scratch-foreign');
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
        ]),
        workspaceGitCloner: cloner,
        managedScratchRoot: scratchRoot,
      });
      const res = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('scratch_root_conflict');
      await expect(stat(target)).rejects.toBeDefined();
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】既存ワークスペースと同じパスへの clone も重なり（409 target_nested）として拒否する。
  it('rejects a clone target equal to a registered workspace', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-equal-'));
    const target = join(root, 'workspace');
    await mkdir(target);
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const { app } = createApp({
        workspaceRegistry: createMockRegistry([
          makeRuntime('/Users/test', { primary: true }),
          makeRuntime(target),
        ]),
        workspaceGitCloner: cloner,
      });
      const res = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_nested');
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  // 【補足】clone 実行中の target 配下に（何らかの経緯で）登録済みのワークスペースがあっても、
  // それを永続化（昇格）することは 409 workspace_nested で拒否する。
  it('rejects persisting an existing workspace under an active clone target', async () => {
    const root = await mkdtemp(join(REAL_DIR, 'qwen-clone-promotion-'));
    const outer = join(root, 'outer');
    const child = join(outer, 'child');
    const cloner = createWorkspaceGitCloner({ runner: blockingRunner });
    try {
      const registry = createMockRegistry([
        makeRuntime('/Users/test', { primary: true }),
      ]);
      const { app } = createApp({
        workspaceRegistry: registry,
        workspaceGitCloner: cloner,
        workspaceRegistrationStore: {} as unknown as WorkspaceRegistrationStore,
      });
      const started = await request(app).post('/workspaces').send({
        kind: 'git',
        url: 'https://example.com/org/repo.git',
        target: outer,
      });
      expect(started.status).toBe(202);

      await mkdir(child);
      registry.add(makeRuntime(child));

      const res = await request(app).post('/workspaces').send({
        cwd: child,
        persist: true,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('workspace_nested');

      await cloner.cancel(started.body.jobId);
    } finally {
      await cloner.sealAndWait().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});
