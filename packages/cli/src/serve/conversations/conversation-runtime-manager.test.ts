/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ConversationRuntimeManager（Live 会話用の専用ルートディレクトリに
// 対応するワークスペースランタイムを 1 つだけ生成・再利用・検証し、異常時に隔離する管理クラス、
// conversation-runtime-manager.ts）の単体テスト。
// 本物の ACP ブリッジやファイルシステムは使わず、ブリッジ・ワークスペース・publishRuntime 等の
// 依存をすべてモック（vi.fn）で注入し、レジストリ（登録簿）だけは本物の createWorkspaceRegistry() を使う。
// 主な検証観点:
// 1. single-flight（同時 ensure() が 1 回の生成にまとまる）と、生成済みランタイムの再利用
// 2. 所有条件（非プライマリ / provenance='live-conversation' / trusted / removable=false /
//    必須リース証明）を満たさないランタイムは 'conversation_root_compromised'（再試行不可）で拒否
// 3. ランタイムが drain・置換・削除された場合は 'conversation_runtime_unavailable'（再試行可）
// 4. quarantine（隔離）は終端状態で、以後の ensure()/assertCurrent() はすべて失敗する
import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { ConversationWorkspace } from './conversation-workspace.js';
import {
  ConversationRuntimeManager,
  type ConversationRuntimeManagerOptions,
} from './conversation-runtime-manager.js';

// 【補足】テスト用の「検証済みルートディレクトリ」情報。conversation-workspace.ts の
// revalidate()/assertExactRoot() が返す値の形（設定上のパス・正規化パス・デバイス番号・inode）。
const root = {
  configuredRoot: '/work/conversations',
  canonicalRoot: '/work/conversations',
  device: 1,
  inode: 2,
  inodeVerifiable: true,
};

// 【補足】ACP ブリッジ（子プロセスの qwen エージェントと通信する部品）のモック。
// mandatoryLeaseAttested は「必須リース（mandatory lease）が子プロセスに届くことを証明済みか」のフラグで、
// false にすると証明欠如のケースを再現できる。preheat / setLive*Handler は
// 「会話ランタイムはプリヒートや Live 用ハンドラ登録をしない」ことを確認するために spy として用意している。
// `as unknown as T` は TypeScript の二段キャストで、必要なメンバーだけ持つオブジェクトを型だけ偽装する
// （Java でいう Mockito の部分モックに近い）。
function createBridge(mandatoryLeaseAttested = true) {
  return {
    mandatoryLeaseAttested,
    preheat: vi.fn(async () => undefined),
    setLiveScreenContextCaptureHandler: vi.fn(),
    setLiveTaskToolRequestHandler: vi.fn(),
    setLiveSpeakToUserHandler: vi.fn(),
  } as unknown as AcpSessionBridge;
}

// 【補足】WorkspaceRuntime（ワークスペースごとの実行単位）のテスト用ファクトリ。
// provenance（生成元）と removable は省略可能で、省略時はプロパティ自体を持たせない。
// `...(cond ? { key: v } : {})` はスプレッド構文で「条件付きでプロパティを追加する」TS/JS の定石。
// これで「provenance が無い」「removable が無い」不正ランタイムを作れる。
function createRuntime(options: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  provenance?: WorkspaceRuntime['provenance'];
  trusted?: boolean;
  removable?: boolean;
  bridge?: AcpSessionBridge;
}): WorkspaceRuntime {
  return {
    workspaceId: options.workspaceId,
    workspaceCwd: options.workspaceCwd,
    sessionRuntimeBaseDir: '/runtime',
    primary: options.primary,
    trusted: options.trusted ?? true,
    ...(options.provenance ? { provenance: options.provenance } : {}),
    ...(options.removable !== undefined
      ? { removable: options.removable }
      : {}),
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: options.bridge ?? createBridge(),
    workspaceService: {} as DaemonWorkspaceService,
    routeFileSystemFactory: {} as WorkspaceFileSystemFactory,
    clientMcpSenderRegistry: {} as WorkspaceRuntime['clientMcpSenderRegistry'],
  };
}

// 【補足】プライマリ（daemon 起動ディレクトリ用）ランタイムを必ず含み、必要なら会話用ランタイムを
// 追加登録したレジストリを作る。実運用でも常にプライマリが存在するため、それに合わせている。
function createRegistry(
  conversationRuntime?: WorkspaceRuntime,
): WorkspaceRegistry {
  return createWorkspaceRegistry([
    createRuntime({
      workspaceId: 'primary',
      workspaceCwd: '/work/primary',
      primary: true,
    }),
    ...(conversationRuntime ? [conversationRuntime] : []),
  ]);
}

// 【補足】ConversationWorkspace のモック。revalidate() は常に root を返し、assertExactRoot() は
// 渡されたパスが root.canonicalRoot と一致しなければ例外を投げる（＝別ディレクトリ上のランタイムを弾く）。
// `satisfies` は「この型に適合するか検査しつつ、変数の型は推論結果（vi.fn のモック型）のまま保つ」演算子。
// `as` と違い型を偽装しないので、mockClear() などのモック API をそのまま呼べる。
function createWorkspace() {
  return {
    revalidate: vi.fn(async () => root),
    assertExactRoot: vi.fn(async (candidate: string) => {
      if (candidate !== root.canonicalRoot) {
        throw new Error('Workspace must be the exact Live conversation root');
      }
      return root;
    }),
  } satisfies Pick<ConversationWorkspace, 'revalidate' | 'assertExactRoot'>;
}

// 【補足】所有条件をすべて満たす「正しい」会話用ランタイムを作る。各テストの正常系の基準になる。
function createOwnedRuntime(bridge = createBridge()): WorkspaceRuntime {
  return createRuntime({
    workspaceId: 'conversations',
    workspaceCwd: root.canonicalRoot,
    primary: false,
    provenance: 'live-conversation',
    trusted: true,
    removable: false,
    bridge,
  });
}

// 【補足】テスト対象の生成ヘルパー。必須オプションの checkLegacyOwner / quarantineRuntime を
// 省略可能にし、省略時は何もしないモックを入れる。
// `Omit<T, K> & {...}` は「T から K を除き、別の定義で付け直す」型演算（Java には無い構造的型操作）。
function createManager(
  options: Omit<
    ConversationRuntimeManagerOptions,
    'checkLegacyOwner' | 'quarantineRuntime'
  > & {
    checkLegacyOwner?: () => Promise<void>;
    quarantineRuntime?: ConversationRuntimeManagerOptions['quarantineRuntime'];
  },
): ConversationRuntimeManager {
  return new ConversationRuntimeManager({
    ...options,
    quarantineRuntime:
      options.quarantineRuntime ?? vi.fn(async () => undefined),
    checkLegacyOwner: options.checkLegacyOwner ?? vi.fn(async () => undefined),
  });
}

describe('ConversationRuntimeManager', () => {
  // 【補足】旧方式の所有者チェック（checkLegacyOwner）が 1 回目に失敗しても、2 回目で回復できること、
  // そして一度ランタイムを取得した後は checkLegacyOwner を再度呼ばない（毎回問い合わせない）ことを検証する。
  // mockRejectedValueOnce → mockResolvedValue で「1 回目だけ失敗、以後成功」を表現している。
  it('retries legacy admission after failure but never polls a published runtime', async () => {
    const candidate = createOwnedRuntime();
    const checkLegacyOwner = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('legacy active'))
      .mockResolvedValue(undefined);
    const manager = createManager({
      workspace: createWorkspace(),
      registry: createRegistry(candidate),
      publishRuntime: vi.fn(),
      checkLegacyOwner,
    });
    await expect(manager.ensure()).rejects.toThrow('legacy active');
    await expect(manager.ensure()).resolves.toBe(candidate);
    await expect(manager.ensure()).resolves.toBe(candidate);
    expect(checkLegacyOwner).toHaveBeenCalledTimes(2);
  });

  // 【補足】旧所有者チェックが失敗したら、ルートディレクトリの検証もレジストリへの登録も一切行わないことを検証。
  // 別デーモンが所有中なのにディレクトリやレジストリを触ると競合・破壊の恐れがあるため、最初に止める必要がある。
  it('checks the legacy owner before touching the root or registry', async () => {
    const workspace = createWorkspace();
    const registry = createRegistry();
    const publishRuntime = vi.fn();
    const ownershipError = new Error('owner unavailable');
    const checkLegacyOwner = vi.fn(async () => Promise.reject(ownershipError));
    const manager = createManager({
      workspace,
      registry,
      publishRuntime,
      checkLegacyOwner,
    });

    await expect(manager.ensure()).rejects.toBe(ownershipError);
    expect(workspace.revalidate).not.toHaveBeenCalled();
    expect(workspace.assertExactRoot).not.toHaveBeenCalled();
    expect(publishRuntime).not.toHaveBeenCalled();
    expect(
      registry.getManagedEntryByWorkspaceCwd(root.canonicalRoot),
    ).toBeUndefined();
  });

  // 【補足】検証内容:
  // 1. 同時に呼んだ ensure() 2 回が同じ Promise を返し、publishRuntime は 1 回だけ（single-flight）
  // 2. キャッシュ済みランタイムを再利用する 3 回目の ensure() でもルート再検証は行われる
  //    （revalidate/assertExactRoot が 2 回 = 初回 + 再利用時）
  // 3. 会話用ランタイムではプリヒートや Live 用ハンドラ登録をしない
  // publicationGate は外から解放できる Promise で、publishRuntime を途中で止めて並行状態を作るための仕掛け。
  it('one-flights publication and revalidates cached reuse without preheating or binding Live', async () => {
    const workspace = createWorkspace();
    const registry = createRegistry();
    const bridge = createBridge();
    const candidate = createOwnedRuntime(bridge);
    let releasePublication: (() => void) | undefined;
    const publicationGate = new Promise<void>((resolve) => {
      releasePublication = resolve;
    });
    const publishRuntime = vi.fn(async (_cwd, validate) => {
      await publicationGate;
      await validate(candidate);
      registry.add(candidate);
      return candidate;
    });
    const manager = createManager({
      workspace,
      registry,
      publishRuntime,
    });

    const first = manager.ensure();
    const second = manager.ensure();
    expect(second).toBe(first);
    releasePublication?.();
    await expect(first).resolves.toBe(candidate);
    await expect(manager.ensure()).resolves.toBe(candidate);

    expect(publishRuntime).toHaveBeenCalledOnce();
    expect(workspace.revalidate).toHaveBeenCalledTimes(2);
    expect(workspace.assertExactRoot).toHaveBeenCalledTimes(2);
    expect(workspace.assertExactRoot).toHaveBeenCalledWith(root.canonicalRoot);
    expect(bridge.preheat).not.toHaveBeenCalled();
    expect(bridge.setLiveScreenContextCaptureHandler).not.toHaveBeenCalled();
    expect(bridge.setLiveTaskToolRequestHandler).not.toHaveBeenCalled();
    expect(bridge.setLiveSpeakToUserHandler).not.toHaveBeenCalled();
  });

  // 【補足】レジストリに条件を満たすランタイムが既に active で登録されていれば、新規生成せずそれを採用する。
  // （例: 以前の ensure() やデーモン内の別経路で登録済みのケース）
  it('adopts an active owned runtime without publishing another one', async () => {
    const candidate = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const workspace = createWorkspace();
    const publishRuntime = vi.fn();
    const manager = createManager({
      workspace,
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).resolves.toBe(candidate);
    expect(publishRuntime).not.toHaveBeenCalled();
    expect(workspace.assertExactRoot).toHaveBeenCalledWith(root.canonicalRoot);
  });

  // 【補足】assertCurrent() は同期・メモリ上の確認のみで、ディスク I/O（revalidate/assertExactRoot）を
  // 行わないことを検証。リクエストごとに呼ばれる軽量チェックなので、I/O をしないことが重要。
  it('asserts the cached current generation without root I/O', async () => {
    const candidate = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const workspace = createWorkspace();
    const manager = createManager({
      workspace,
      registry,
      publishRuntime: vi.fn(),
    });
    await manager.ensure();
    workspace.revalidate.mockClear();
    workspace.assertExactRoot.mockClear();

    expect(manager.assertCurrent(candidate)).toBe(candidate);
    expect(workspace.revalidate).not.toHaveBeenCalled();
    expect(workspace.assertExactRoot).not.toHaveBeenCalled();
  });

  // 【補足】レジストリ上でランタイムが別世代（replacement）に置き換えられた後、古い世代を assertCurrent() に
  // 渡すと再試行可能な 'conversation_runtime_unavailable' になることを検証（これも I/O なし）。
  // 古いランタイムに対して操作を続けると、破棄済みのブリッジに要求を送ってしまうため。
  it('rejects a stale expected runtime generation without root I/O', async () => {
    const candidate = createOwnedRuntime();
    const replacement = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const workspace = createWorkspace();
    const manager = createManager({
      workspace,
      registry,
      publishRuntime: vi.fn(),
    });
    await manager.ensure();
    const entry = registry.getManagedEntryByWorkspaceCwd(root.canonicalRoot)!;
    registry.beginReplacement(entry, 'replacement');
    registry.activateReplacement(entry, replacement, 'replacement');
    workspace.revalidate.mockClear();
    workspace.assertExactRoot.mockClear();

    let error: unknown;
    try {
      manager.assertCurrent(candidate);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
    expect(workspace.revalidate).not.toHaveBeenCalled();
    expect(workspace.assertExactRoot).not.toHaveBeenCalled();
  });

  // 【補足】隔離（quarantine）の検証:
  // 1. 同じランタイムへの 2 回の quarantine() は同じ Promise を返す（破棄は 1 回だけ）
  // 2. 観測者 onTerminalQuarantine は同期的に 1 回呼ばれる
  // 3. 隔離開始直後から assertCurrent() / ensure() は失敗する（終端状態）
  // 4. quarantineRuntime（実際の破棄処理）はマイクロタスクで非同期に 1 回呼ばれ、完了で Promise が解決する
  // quarantineGate で破棄処理を止め、「破棄完了前でも既に終端状態になっている」ことを確かめている。
  it('terminally quarantines the current runtime with one disposal', async () => {
    const candidate = createOwnedRuntime();
    const registry = createRegistry(candidate);
    let releaseQuarantine!: () => void;
    const quarantineGate = new Promise<void>((resolve) => {
      releaseQuarantine = resolve;
    });
    const quarantineRuntime = vi.fn(() => quarantineGate);
    const onTerminalQuarantine = vi.fn();
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime: vi.fn(),
      quarantineRuntime,
      onTerminalQuarantine,
    });
    await manager.ensure();

    const first = manager.quarantine(
      candidate,
      'standalone_session_containment_failed',
    );
    const second = manager.quarantine(
      candidate,
      'standalone_session_containment_failed',
    );

    expect(second).toBe(first);
    expect(onTerminalQuarantine).toHaveBeenCalledOnce();
    expect(() => manager.assertCurrent(candidate)).toThrowError(
      expect.objectContaining({ code: 'conversation_runtime_unavailable' }),
    );
    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
    });
    await vi.waitFor(() => expect(quarantineRuntime).toHaveBeenCalledOnce());
    releaseQuarantine();
    await expect(first).resolves.toBeUndefined();
  });

  // 【補足】現役でない（古い・別の）ランタイムを quarantine() しようとしても例外になるだけで、
  // 現役ランタイムは隔離されず、観測者も破棄処理も呼ばれないことを検証する。
  // 誤った対象の隔離要求で健全なランタイムまで止めてしまうのを防ぐため。
  it('does not terminalize for a stale quarantine target', async () => {
    const candidate = createOwnedRuntime();
    const stale = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const quarantineRuntime = vi.fn(async () => undefined);
    const onTerminalQuarantine = vi.fn();
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime: vi.fn(),
      quarantineRuntime,
      onTerminalQuarantine,
    });
    await manager.ensure();

    expect(() =>
      manager.quarantine(stale, 'standalone_session_containment_failed'),
    ).toThrowError(
      expect.objectContaining({ code: 'conversation_runtime_unavailable' }),
    );
    expect(manager.assertCurrent(candidate)).toBe(candidate);
    expect(onTerminalQuarantine).not.toHaveBeenCalled();
    expect(quarantineRuntime).not.toHaveBeenCalled();
  });

  // 【補足】観測者が例外を投げても、破棄処理が失敗しても、隔離（終端状態）は維持されることを検証。
  // 失敗したからといって隔離済みランタイムが再び使われると危険なため。
  it('keeps quarantine terminal when its observer or disposal fails', async () => {
    const candidate = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const disposalError = new Error('dispose failed');
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime: vi.fn(),
      onTerminalQuarantine: () => {
        throw new Error('observer failed');
      },
      quarantineRuntime: vi.fn(async () => Promise.reject(disposalError)),
    });
    await manager.ensure();

    await expect(
      manager.quarantine(candidate, 'standalone_session_containment_failed'),
    ).rejects.toBe(disposalError);
    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
    });
  });

  // 【補足】会話ルート上に primary=true のランタイムがあるのは異常（ルートが乗っ取られた可能性）なので、
  // 採用せず 'conversation_root_compromised'（再試行不可）で拒否し、新規生成もしない。
  it('rejects an adopted runtime marked as primary', async () => {
    const candidate = createRuntime({
      workspaceId: 'conversations',
      workspaceCwd: root.canonicalRoot,
      primary: true,
      provenance: 'live-conversation',
      trusted: true,
      removable: false,
    });
    const registry = createRegistry();
    registry.add(candidate);
    const publishRuntime = vi.fn();
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_root_compromised',
      retryable: false,
    });
    expect(publishRuntime).not.toHaveBeenCalled();
  });

  // 【補足】既存ランタイムの検証中（assertExactRoot の await 中）に drain が始まった場合、
  // 採用せず再試行可能エラーにすることを検証。mockImplementationOnce で検証処理の途中に状態変化を差し込み、
  // await をまたぐ競合（race condition）を再現している。
  it('rejects an adopted runtime that stops being active during validation', async () => {
    const candidate = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const workspace = createWorkspace();
    workspace.assertExactRoot.mockImplementationOnce(async () => {
      registry.beginDrain(candidate);
      return root;
    });
    const publishRuntime = vi.fn();
    const manager = createManager({
      workspace,
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
    expect(publishRuntime).not.toHaveBeenCalled();
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 所有条件のどれか 1 つ（provenance が 'existing'・trusted=false・removable=true・
  // provenance 欠落・removable 欠落）を破った既存ランタイムは採用されず、
  // 'conversation_root_compromised'（再試行不可）になることを検証する。テスト名の $name は各ケースの name に置換される。
  it.each([
    {
      name: 'provenance',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'existing',
        trusted: true,
        removable: false,
      }),
    },
    {
      name: 'trust',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'live-conversation',
        trusted: false,
        removable: false,
      }),
    },
    {
      name: 'removability',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'live-conversation',
        trusted: true,
        removable: true,
      }),
    },
    {
      name: 'missing provenance',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        trusted: true,
        removable: false,
      }),
    },
    {
      name: 'missing removability',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'live-conversation',
        trusted: true,
      }),
    },
  ])('rejects an existing runtime with invalid $name', async ({ runtime }) => {
    const publishRuntime = vi.fn();
    const manager = createManager({
      workspace: createWorkspace(),
      registry: createRegistry(runtime),
      publishRuntime,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_root_compromised',
      retryable: false,
    });
    expect(publishRuntime).not.toHaveBeenCalled();
  });

  // 【補足】新規生成した候補ランタイムに必須リース証明が無い場合、publishRuntime に渡した validate が
  // 例外を投げてレジストリに登録されないことを検証。validate が通ってしまうと 'unreachable' の
  // エラーが投げられ、テストが失敗する仕掛けになっている。
  it('rejects and does not publish a candidate missing the mandatory-lease attestation', async () => {
    const candidate = createOwnedRuntime(createBridge(false));
    const registry = createRegistry();
    const publishRuntime = vi.fn(
      async (_cwd: string, validate: (runtime: WorkspaceRuntime) => void) => {
        await validate(candidate);
        throw new Error('unreachable: validation must reject the candidate');
      },
    );
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_root_compromised',
      retryable: false,
    });
    expect(publishRuntime).toHaveBeenCalledOnce();
    expect(
      registry.getManagedEntryByWorkspaceCwd(root.canonicalRoot),
    ).toBeUndefined();
  });

  // 【補足】既にレジストリに登録されている（＝採用候補の）ランタイムに必須リース証明が無い場合は、
  // 拒否するだけでなく理由 'missing_mandatory_lease_attestation' で終端的に隔離されることを検証する。
  it('terminally quarantines a registered runtime missing the mandatory-lease attestation', async () => {
    const candidate = createOwnedRuntime(createBridge(false));
    const registry = createRegistry(candidate);
    const quarantineRuntime = vi.fn(async () => undefined);
    const onTerminalQuarantine = vi.fn();
    const publishRuntime = vi.fn();
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime,
      quarantineRuntime,
      onTerminalQuarantine,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_root_compromised',
      retryable: false,
    });
    expect(quarantineRuntime).toHaveBeenCalledWith(
      candidate,
      'missing_mandatory_lease_attestation',
    );
    expect(publishRuntime).not.toHaveBeenCalled();
    // The static contract violation keeps its non-retryable classification on
    // every later access instead of degrading to retryable
    // `conversation_runtime_unavailable`.
    // 静的な契約違反（リース証明の欠如）は、以後のアクセスでも再試行可能な
    // `conversation_runtime_unavailable` に格下げされず、再試行不可の分類を保ち続ける。
    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_root_compromised',
      retryable: false,
    });
    expect(() => manager.assertCurrent(candidate)).toThrowError(
      expect.objectContaining({ code: 'conversation_root_compromised' }),
    );
  });

  // 【補足】レジストリ上のエントリが drain 中、または置換がブロックされた状態なら、代わりのランタイムを
  // 新規生成せず再試行可能エラーを返すことを検証。途中状態のエントリに別ランタイムを重ねると二重所有になるため。
  it.each(['draining', 'blocked'] as const)(
    'rejects an existing %s entry without publishing a replacement',
    async (state) => {
      const candidate = createOwnedRuntime();
      const registry = createRegistry(candidate);
      const entry = registry.getManagedEntryByWorkspaceCwd(root.canonicalRoot)!;
      if (state === 'draining') {
        registry.beginDrain(candidate);
      } else {
        registry.beginReplacement(entry, 'next');
        registry.blockReplacement(entry, 'blocked');
      }
      const publishRuntime = vi.fn();
      const manager = createManager({
        workspace: createWorkspace(),
        registry,
        publishRuntime,
      });

      await expect(manager.ensure()).rejects.toMatchObject({
        code: 'conversation_runtime_unavailable',
        retryable: true,
      });
      expect(publishRuntime).not.toHaveBeenCalled();
    },
  );

  // 【補足】一度採用（adopt）したランタイムがレジストリから削除された後、ensure() は勝手に作り直さず
  // 再試行可能エラーを返すことを検証（publishRuntime は呼ばれない）。
  it('rejects a cached runtime after it is removed without publishing a replacement', async () => {
    const candidate = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const publishRuntime = vi.fn();
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime,
    });
    await manager.ensure();
    registry.beginDrain(candidate);
    registry.completeDrain(candidate);

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
    expect(publishRuntime).not.toHaveBeenCalled();
  });

  // 【補足】上のテストの「自分で publish したランタイム」版。削除後に再 publish しない（呼び出しは初回の 1 回のみ）。
  it('rejects a published cached runtime after it is removed without republishing', async () => {
    const candidate = createOwnedRuntime();
    const registry = createRegistry();
    const publishRuntime = vi.fn(async (_cwd, validate) => {
      await validate(candidate);
      registry.add(candidate);
      return candidate;
    });
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime,
    });
    await manager.ensure();
    registry.beginDrain(candidate);
    registry.completeDrain(candidate);

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
    expect(publishRuntime).toHaveBeenCalledOnce();
  });

  // 【補足】キャッシュしたランタイムが別世代に置換された場合も、新世代を勝手に採用せず再試行可能エラーにする。
  it('rejects a cached runtime replaced by another active generation', async () => {
    const candidate = createOwnedRuntime();
    const replacement = createOwnedRuntime();
    const registry = createRegistry(candidate);
    const publishRuntime = vi.fn();
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime,
    });
    await manager.ensure();
    const entry = registry.getManagedEntryByWorkspaceCwd(root.canonicalRoot)!;
    registry.beginReplacement(entry, 'next');
    registry.activateReplacement(entry, replacement, 'next');

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
    expect(publishRuntime).not.toHaveBeenCalled();
  });

  // 【補足】上の it.each と同じ不正パターン（＋primary）を、既存ランタイムではなく publishRuntime が
  // 新規生成した候補に対して検証する。validate で弾かれるためレジストリには何も登録されない。
  it.each([
    {
      name: 'primary status',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: true,
        provenance: 'live-conversation',
        trusted: true,
        removable: false,
      }),
    },
    {
      name: 'provenance',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'existing',
        trusted: true,
        removable: false,
      }),
    },
    {
      name: 'trust',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'live-conversation',
        trusted: false,
        removable: false,
      }),
    },
    {
      name: 'removability',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'live-conversation',
        trusted: true,
        removable: true,
      }),
    },
    {
      name: 'missing provenance',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        trusted: true,
        removable: false,
      }),
    },
    {
      name: 'missing removability',
      runtime: createRuntime({
        workspaceId: 'conversations',
        workspaceCwd: root.canonicalRoot,
        primary: false,
        provenance: 'live-conversation',
        trusted: true,
      }),
    },
  ])(
    'rejects a publication candidate with invalid $name',
    async ({ runtime }) => {
      const registry = createRegistry();
      const manager = createManager({
        workspace: createWorkspace(),
        registry,
        publishRuntime: async (_cwd, validate) => {
          await validate(runtime);
          return runtime;
        },
      });

      await expect(manager.ensure()).rejects.toMatchObject({
        code: 'conversation_root_compromised',
        retryable: false,
      });
      expect(registry.getByWorkspaceCwd(root.canonicalRoot)).toBeUndefined();
    },
  );

  // 【補足】1 回目の publish で別ディレクトリ（/work/wrong）のランタイムが返ると root_compromised で拒否されるが、
  // マネージャは壊れた状態にならず、2 回目の ensure() で正しい候補を採用できることを検証する。
  it('retries after rejecting a publication candidate outside the exact root', async () => {
    const registry = createRegistry();
    const workspace = createWorkspace();
    const wrongRuntime = createRuntime({
      workspaceId: 'wrong',
      workspaceCwd: '/work/wrong',
      primary: false,
      provenance: 'live-conversation',
      trusted: true,
      removable: false,
    });
    const candidate = createOwnedRuntime();
    const publishRuntime = vi
      .fn()
      .mockImplementationOnce(async (_cwd, validate) => {
        await validate(wrongRuntime);
        return wrongRuntime;
      })
      .mockImplementationOnce(async (_cwd, validate) => {
        await validate(candidate);
        registry.add(candidate);
        return candidate;
      });
    const manager = createManager({
      workspace,
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_root_compromised',
      retryable: false,
    });
    await expect(manager.ensure()).resolves.toBe(candidate);
    expect(registry.getByWorkspaceCwd('/work/wrong')).toBeUndefined();
    expect(publishRuntime).toHaveBeenCalledTimes(2);
  });

  // 【補足】publishRuntime には設定上のパス（configuredRoot）ではなく、revalidate() で得た
  // 正規化済みパス（canonicalRoot、シンボリックリンク解決後の実パス）が渡されることを検証する。
  it('publishes with the revalidated canonical root', async () => {
    const canonicalRoot = '/canonical/conversations';
    const revalidatedRoot = {
      ...root,
      configuredRoot: '/configured/conversations',
      canonicalRoot,
    };
    const workspace = {
      revalidate: vi.fn(async () => revalidatedRoot),
      assertExactRoot: vi.fn(async () => revalidatedRoot),
    } satisfies Pick<ConversationWorkspace, 'revalidate' | 'assertExactRoot'>;
    const registry = createRegistry();
    const candidate = createRuntime({
      workspaceId: 'conversations',
      workspaceCwd: canonicalRoot,
      primary: false,
      provenance: 'live-conversation',
      trusted: true,
      removable: false,
    });
    const publishRuntime = vi.fn(async (_cwd, validate) => {
      await validate(candidate);
      registry.add(candidate);
      return candidate;
    });
    const manager = createManager({
      workspace,
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).resolves.toBe(candidate);
    expect(publishRuntime).toHaveBeenCalledWith(
      canonicalRoot,
      expect.any(Function),
    );
  });

  // 【補足】publishRuntime が返る前に（登録直後に）そのランタイムが drain に入った場合は再試行可能エラーとし、
  // drain 完了後の次の ensure() で新しいランタイムを生成できることを検証する。
  it('retries after a published runtime stops being active before publication returns', async () => {
    const registry = createRegistry();
    const first = createOwnedRuntime();
    const second = createOwnedRuntime();
    const publishRuntime = vi
      .fn()
      .mockImplementationOnce(async (_cwd, validate) => {
        await validate(first);
        registry.add(first);
        registry.beginDrain(first);
        return first;
      })
      .mockImplementationOnce(async (_cwd, validate) => {
        await validate(second);
        registry.add(second);
        return second;
      });
    const manager = createManager({
      workspace: createWorkspace(),
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
    registry.completeDrain(first);
    await expect(manager.ensure()).resolves.toBe(second);
    expect(publishRuntime).toHaveBeenCalledTimes(2);
  });

  // 【補足】一時的な失敗からの回復を検証:
  // 1. 1 回目: revalidate 失敗 → 'conversation_root_compromised'（ルート検証失敗は再試行不可の分類）
  // 2. 2 回目: publishRuntime 失敗 → 'conversation_runtime_unavailable'（I/O 等の一般エラーは再試行可に包まれる）
  // 3. 3 回目: 成功
  // 「再試行不可」はクライアントへのエラー分類であって、マネージャ自体が終端状態になるわけではない点に注意。
  it('retries root revalidation and publication failures', async () => {
    const workspace = createWorkspace();
    workspace.revalidate
      .mockRejectedValueOnce(new Error('root unavailable'))
      .mockResolvedValue(root);
    const registry = createRegistry();
    const candidate = createOwnedRuntime();
    const publishRuntime = vi
      .fn()
      .mockRejectedValueOnce(new Error('publication unavailable'))
      .mockImplementationOnce(async (_cwd, validate) => {
        await validate(candidate);
        registry.add(candidate);
        return candidate;
      });
    const manager = createManager({
      workspace,
      registry,
      publishRuntime,
    });

    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_root_compromised',
      retryable: false,
    });
    await expect(manager.ensure()).rejects.toMatchObject({
      code: 'conversation_runtime_unavailable',
      retryable: true,
    });
    await expect(manager.ensure()).resolves.toBe(candidate);
    expect(publishRuntime).toHaveBeenCalledTimes(2);
  });
});
