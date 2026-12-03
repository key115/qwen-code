// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedMcpManagementSnapshot } from './managed-mcp-management-types';
import { useManagedMcpManagement } from './use-managed-mcp-management';

// 【補足】このファイルの役割: use-managed-mcp-management.ts の useManagedMcpManagement フック
// （MCP サーバーの有効化/無効化/再起動などの管理コマンドを送信し、サーバー側の非同期オペレーションを
// 追跡する。ManagedMcpManagerPage.tsx から利用）を検証するテスト。
// 1 行目の `@vitest-environment jsdom` は DOM と sessionStorage を使える環境で実行させる指定。
// 用語:
// - コマンド（attempt）: 送信したが完了を確認できていない管理コマンド。requestId と冪等キー
//   （idempotencyKey）を持ち、応答喪失時は同じキーで再送してサーバー側の二重実行を防ぐ。
// - needsRetry: 再試行ボタンを出すべき状態 / canResume: このタブが元のコマンドを保持しており再送できる状態。
// - operation.state: pending（処理中）、recovery_required（復旧が必要）、settled（完了）、failed（失敗）。
// - revision: 楽観的排他制御（optimistic locking）の版番号。コマンドは expectedRevision を付けて送り、
//   成功すると revision が 1 増える。

// 【補足】テスト共通データ。pin は MCP サーバー docs を特定する情報（ID・版・定義のダイジェスト）、
// snapshot() はサーバーが返す MCP 管理状態（revision 0、docs が利用可能かつ有効）を作るファクトリ。
const pin = {
  serverId: 'docs',
  serverRevision: 1,
  definitionDigest: 'a'.repeat(64),
};
const snapshot = (sessionId = 'session-a'): ManagedMcpManagementSnapshot => ({
  sessionId,
  revision: 0,
  supported: true,
  availableServers: [{ ...pin, transport: 'stdio' }],
  servers: [{ ...pin, state: 'enabled' }],
});
// 【補足】フックへの入力。各テストで書き換えてから render() し直すことで props 変更を再現する。
let root: Root;
let provider: ManagedAgentProvider;
let sessionId: string | undefined;
let workspaceId: string | undefined;
let clientId: string;
let current: ReturnType<typeof useManagedMcpManagement>;
// 【補足】フックを呼んで戻り値を current に保存するだけの検証用コンポーネント。
function Probe() {
  current = useManagedMcpManagement(provider, clientId, workspaceId, sessionId);
  return null;
}
// 【補足】strict=true のときだけ StrictMode（開発時にエフェクトを二重実行する）で描画する。
const render = (strict = false) =>
  act(async () =>
    root.render(
      strict ? (
        <StrictMode>
          <Probe />
        </StrictMode>
      ) : (
        <Probe />
      ),
    ),
  );

// 【補足】provider.mcpManagement は query（状態取得）・submit（コマンド送信）・operation（オペレーション照会）、
// provider.mcp.list は MCP カタログ取得のモック。storageScope は既定では無いので、コマンドは
// メモリ上（モジュールスコープの WeakMap）にだけ保持され、sessionStorage には保存されない。
beforeEach(() => {
  sessionStorage.clear();
  root = createRoot(document.createElement('div'));
  sessionId = 'session-a';
  workspaceId = 'workspace';
  clientId = 'client';
  provider = {
    storageKey: 'tenant:actor',
    mcpManagement: {
      query: vi.fn().mockImplementation(async (id: string) => snapshot(id)),
      submit: vi.fn(),
      operation: vi.fn(),
    },
    mcp: {
      list: vi.fn().mockImplementation(async (id: string) => ({
        object: 'agent.mcp_catalog',
        session_id: id,
        servers: [],
      })),
    },
  } as unknown as ManagedAgentProvider;
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

// 【補足】StrictMode の二重実行下でも初回読み込みで管理状態（snapshot）とカタログ（catalog）を
// 別々に取得・保持すること、読み込みだけでコマンドを送信しないことを確認する。
it('loads the target under StrictMode and keeps catalog metadata separate', async () => {
  await render(true);
  expect(current.snapshot).toEqual(snapshot());
  expect(current.catalog?.session_id).toBe(sessionId);
  expect(current.busy).toBe(false);
  expect(current.error).toBeUndefined();
  expect(provider.mcpManagement!.submit).not.toHaveBeenCalled();
});

// 【補足】submit / operation の応答は availableServers（利用可能なサーバー一覧）を空で返すことがあるため、
// そうした応答の後も直前の一覧を保持すること、一方で refresh（query による全量取得）が空を返した場合は
// 一覧を空に更新することを確認する。途中の retry では operation 照会 → 元コマンドの再送が行われる。
it('retains inventory after operation responses and allows a full refresh to clear it', async () => {
  const pending: ManagedMcpManagementSnapshot = {
    ...snapshot(),
    availableServers: [],
    revision: 1,
    operation: {
      operationId: 'original',
      action: 'restart',
      serverId: pin.serverId,
      revision: 1,
      state: 'recovery_required',
    },
  };
  const settled: ManagedMcpManagementSnapshot = {
    ...pending,
    operation: { ...pending.operation!, state: 'settled' },
  };
  vi.mocked(provider.mcpManagement!.submit)
    .mockResolvedValueOnce(pending)
    .mockResolvedValueOnce(settled);
  vi.mocked(provider.mcpManagement!.operation).mockResolvedValue(pending);
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  expect(current.snapshot?.availableServers).toEqual(
    snapshot().availableServers,
  );
  await act(async () => current.retry());
  expect(provider.mcpManagement!.operation).toHaveBeenCalledTimes(1);
  expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(2);
  expect(current.snapshot?.availableServers).toEqual(
    snapshot().availableServers,
  );
  vi.mocked(provider.mcpManagement!.query).mockResolvedValue(settled);
  await act(async () => current.refresh());
  expect(current.snapshot?.availableServers).toEqual([]);
});

// 【補足】一覧の引き継ぎはセッションをまたがないこと（session-b の query が空なら空のまま）を確認する。
it('does not reuse inventory from another Session when its query is empty', async () => {
  await render();
  expect(current.snapshot?.availableServers).toEqual(
    snapshot().availableServers,
  );
  sessionId = 'session-b';
  vi.mocked(provider.mcpManagement!.query).mockResolvedValue({
    ...snapshot('session-b'),
    availableServers: [],
  });
  await render();
  expect(current.snapshot?.sessionId).toBe('session-b');
  expect(current.snapshot?.availableServers).toEqual([]);
});

// 【補足】手順:
// 1. 送信の応答が失われる（TypeError）と needsRetry になりエラーを表示する。
// 2. retry で、同じコマンド内容・同じ冪等キー・同じ requestId のまま再送する（新しい操作を作らない）。
//    初回コマンドが expectedRevision: 0 で送られていることも確認する。
// 3. 再送で operationId を得た後の retry は、再送ではなく operation 照会を行い、settled なら
//    完了として needsRetry を解除し、応答の状態（disabled）を反映する。一覧は保持される。
it('reuses the command identity after a lost reply, then accepts its settled original operation without resubmitting', async () => {
  const pending: ManagedMcpManagementSnapshot = {
    ...snapshot(),
    revision: 1,
    servers: [{ ...pin, state: 'disabled' }],
    operation: {
      operationId: 'original-operation',
      action: 'disable',
      serverId: pin.serverId,
      revision: 1,
      state: 'pending',
    },
  };
  vi.mocked(provider.mcpManagement!.submit)
    .mockRejectedValueOnce(new TypeError('reply lost'))
    .mockResolvedValueOnce(pending);
  vi.mocked(provider.mcpManagement!.operation).mockResolvedValue({
    ...pending,
    availableServers: [],
    operation: { ...pending.operation!, state: 'settled' },
  });
  await render();
  await act(async () => current.submit('disable', pin.serverId));
  expect(current.needsRetry).toBe(true);
  expect(current.error).toContain('reply lost');
  const first = vi.mocked(provider.mcpManagement!.submit).mock.calls[0];
  await act(async () => current.retry());
  const second = vi.mocked(provider.mcpManagement!.submit).mock.calls[1];
  expect(second[1]).toEqual(first[1]);
  expect(second[2].idempotencyKey).toBe(first[2].idempotencyKey);
  expect(second[2].requestId).toBe(first[2].requestId);
  expect(first[1]).toEqual({
    action: 'disable',
    serverId: pin.serverId,
    expectedRevision: 0,
  });
  await act(async () => current.retry());
  expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(2);
  expect(provider.mcpManagement!.operation).toHaveBeenCalledWith(
    'session-a',
    'original-operation',
    expect.objectContaining({ clientId }),
  );
  expect(current.needsRetry).toBe(false);
  expect(current.snapshot?.servers[0].state).toBe('disabled');
  expect(current.snapshot?.availableServers).toEqual(
    snapshot().availableServers,
  );
});

// 【補足】オペレーションが pending / recovery_required のままの場合:
// - refresh（状態の読み直し）だけでは元コマンドを再送しない（勝手に再実行しない）。
// - ユーザーが retry したときに、まず operation 照会が成功してから（invocationCallOrder で順序を確認）
//   元のコマンドを同じ requestId / 冪等キーで再送し、settled になれば再試行導線を消す。
it.each(['pending', 'recovery_required'] as const)(
  'explicitly resumes a %s operation using the original command only after its status query succeeds',
  async (state) => {
    const pending: ManagedMcpManagementSnapshot = {
      ...snapshot(),
      revision: 1,
      operation: {
        operationId: 'original',
        action: 'restart',
        serverId: pin.serverId,
        revision: 1,
        state,
      },
    };
    const settled = {
      ...pending,
      operation: { ...pending.operation!, state: 'settled' as const },
    };
    vi.mocked(provider.mcpManagement!.submit)
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(settled);
    vi.mocked(provider.mcpManagement!.operation).mockResolvedValue(pending);
    await render();
    await act(async () => current.submit('restart', pin.serverId));
    const first = vi.mocked(provider.mcpManagement!.submit).mock.calls[0];
    expect(current.canResume).toBe(true);
    vi.mocked(provider.mcpManagement!.query).mockResolvedValue(pending);
    await act(async () => current.refresh());
    expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(1);
    await act(async () => current.retry());
    const second = vi.mocked(provider.mcpManagement!.submit).mock.calls[1];
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toEqual(first[1]);
    expect(second[2].requestId).toBe(first[2].requestId);
    expect(second[2].idempotencyKey).toBe(first[2].idempotencyKey);
    expect(
      vi.mocked(provider.mcpManagement!.operation).mock.invocationCallOrder[0],
    ).toBeLessThan(
      vi.mocked(provider.mcpManagement!.submit).mock.invocationCallOrder[1],
    );
    expect(current.snapshot?.operation?.state).toBe('settled');
    expect(current.needsRetry).toBe(false);
    expect(current.canResume).toBe(false);
  },
);

// 【補足】応答喪失後に管理画面を閉じて開き直しても（アンマウント → 再描画）、同じプロバイダーなら
// モジュールスコープの attempts キャッシュからコマンドが復元され、同じ冪等キーで再試行できることを確認する。
it('retains a lost command identity when the manager is closed and reopened', async () => {
  vi.mocked(provider.mcpManagement!.submit).mockRejectedValue(
    new TypeError('offline'),
  );
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  const first = vi.mocked(provider.mcpManagement!.submit).mock.calls[0];
  await act(async () => root.render(null));
  await render();
  expect(current.needsRetry).toBe(true);
  await act(async () => current.retry());
  const retried = vi.mocked(provider.mcpManagement!.submit).mock.calls[1];
  expect(retried[1]).toEqual(first[1]);
  expect(retried[2].idempotencyKey).toBe(first[2].idempotencyKey);
});

// 【補足】送信の応答が別セッション（session-b）のオペレーションだった場合は identity mismatch として
// 拒否し、その operationId を元コマンドに結び付けないこと。retry では照会（operation）ではなく
// 元コマンドを同じ冪等キーで再送することを確認する。
it('does not attach another Session operation to the saved original command', async () => {
  vi.mocked(provider.mcpManagement!.submit)
    .mockResolvedValueOnce({
      ...snapshot('session-b'),
      revision: 1,
      operation: {
        operationId: 'another-session-operation',
        action: 'restart',
        serverId: pin.serverId,
        revision: 1,
        state: 'pending',
      },
    })
    .mockRejectedValueOnce(new TypeError('offline'));
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  expect(current.error).toContain('identity mismatch');
  await act(async () => current.retry());
  const calls = vi.mocked(provider.mcpManagement!.submit).mock.calls;
  expect(calls[1][1]).toEqual(calls[0][1]);
  expect(calls[1][2].idempotencyKey).toBe(calls[0][2].idempotencyKey);
  expect(provider.mcpManagement!.operation).not.toHaveBeenCalled();
});

// 【補足】初回送信が 409（revision 競合など、再試行しても無駄な 4xx）で確定的に拒否された場合は、
// サーバーが受理していないと確定するのでコマンドを破棄し、次の新しいコマンドを新しい冪等キーで送れることを確認する。
it('allows a new command after its first submission was definitively rejected', async () => {
  vi.mocked(provider.mcpManagement!.submit).mockRejectedValue(
    Object.assign(new Error('stale revision'), { status: 409 }),
  );
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  expect(current.needsRetry).toBe(false);
  expect(current.canResume).toBe(false);
  await act(async () => current.submit('reload', pin.serverId));
  const calls = vi.mocked(provider.mcpManagement!.submit).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[1][2].idempotencyKey).not.toBe(calls[0][2].idempotencyKey);
});

// 【補足】storageScope ありでコマンドを sessionStorage に保存する構成。手順:
// 1. 初回送信は応答喪失、retry は 403（権限変更）で拒否されるが、結果不明のコマンドは破棄しない
//    （実装上、再開（resume）時のエラーではコマンドを破棄しない。【推測】初回応答が失われた時点で
//    サーバーが受理済みの可能性があり、後の拒否だけでは未受理と確定できないため）。
// 2. プロバイダーを作り直す（WeakMap のキャッシュが効かない状況）と、sessionStorage から復元される。
// 3. 未完了コマンドがある間は新しいコマンド（remove）を送らない。
// 4. retry では元のコマンドを同じ冪等キー・requestId で再送する。
it('preserves an unknown original command across a refused retry and provider rebuild', async () => {
  provider = {
    ...provider,
    mcpManagement: { ...provider.mcpManagement!, storageScope: 'tenant:actor' },
  };
  vi.mocked(provider.mcpManagement!.submit)
    .mockRejectedValueOnce(new TypeError('reply lost'))
    .mockRejectedValueOnce(
      Object.assign(new Error('permission changed'), { status: 403 }),
    )
    .mockRejectedValueOnce(new TypeError('still offline'));
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  const first = vi.mocked(provider.mcpManagement!.submit).mock.calls[0];
  await act(async () => current.retry());
  expect(current.needsRetry).toBe(true);
  expect(sessionStorage.length).toBe(1);
  await act(async () => root.render(null));
  provider = { ...provider, mcpManagement: { ...provider.mcpManagement! } };
  await render();
  await act(async () => current.submit('remove', pin.serverId));
  expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(2);
  await act(async () => current.retry());
  const retried = vi.mocked(provider.mcpManagement!.submit).mock.calls[2];
  expect(retried[1]).toEqual(first[1]);
  expect(retried[2].idempotencyKey).toBe(first[2].idempotencyKey);
  expect(retried[2].requestId).toBe(first[2].requestId);
});

// 【補足】オペレーション ID を得た状態（pending / recovery_required）でプロバイダーを作り直した場合、
// sessionStorage から復元して canResume になり、retry で照会と元コマンドの再送を行い、
// 終端状態（settled / failed）になったら保存内容を消す（sessionStorage が空になる）ことを確認する。
it.each([
  ['pending', 'settled'],
  ['recovery_required', 'settled'],
  ['pending', 'failed'],
] as const)(
  'restores a %s command after rebuilding the provider and retains its identity until %s',
  async (state, terminal) => {
    provider = {
      ...provider,
      mcpManagement: {
        ...provider.mcpManagement!,
        storageScope: 'tenant:actor',
      },
    };
    const pending: ManagedMcpManagementSnapshot = {
      ...snapshot(),
      revision: 1,
      operation: {
        operationId: '00000000-0000-4000-8000-000000000001',
        action: 'restart',
        serverId: pin.serverId,
        revision: 1,
        state,
      },
    };
    vi.mocked(provider.mcpManagement!.submit)
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce({
        ...pending,
        operation: { ...pending.operation!, state: terminal },
      });
    vi.mocked(provider.mcpManagement!.operation).mockResolvedValue(pending);
    await render();
    await act(async () => current.submit('restart', pin.serverId));
    const first = vi.mocked(provider.mcpManagement!.submit).mock.calls[0];
    expect(sessionStorage.length).toBe(1);
    await act(async () => root.render(null));
    provider = { ...provider, mcpManagement: { ...provider.mcpManagement! } };
    vi.mocked(provider.mcpManagement!.query).mockResolvedValue(pending);
    await render();
    expect(current.canResume).toBe(true);
    expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(1);
    await act(async () => current.retry());
    const second = vi.mocked(provider.mcpManagement!.submit).mock.calls[1];
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toEqual(first[1]);
    expect(second[2].requestId).toBe(first[2].requestId);
    expect(second[2].idempotencyKey).toBe(first[2].idempotencyKey);
    expect(provider.mcpManagement!.operation).toHaveBeenCalledWith(
      'session-a',
      pending.operation!.operationId,
      expect.anything(),
    );
    expect(current.needsRetry).toBe(false);
    expect(sessionStorage.length).toBe(0);
  },
);

// 【補足】setItem が SecurityError を投げる（ストレージ無効）環境でも、コマンドはメモリ上に保持され、
// 同じ冪等キーで再試行できることを確認する。
it('retains the command in memory if this tab cannot save to storage', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage disabled', 'SecurityError');
  });
  provider = {
    ...provider,
    mcpManagement: { ...provider.mcpManagement!, storageScope: 'tenant:actor' },
  };
  vi.mocked(provider.mcpManagement!.submit).mockRejectedValue(
    new TypeError('offline'),
  );
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  await act(async () => current.retry());
  const calls = vi.mocked(provider.mcpManagement!.submit).mock.calls;
  expect(calls[1][1]).toEqual(calls[0][1]);
  expect(calls[1][2].idempotencyKey).toBe(calls[0][2].idempotencyKey);
  expect(current.canResume).toBe(true);
});

// 【補足】未完了オペレーションの照会が 403 で拒否されても、コマンドを破棄せず再試行導線を残し、
// エラーを表示すること、その間は新しいコマンド（remove）も送らないことを確認する。
it('does not clear an unsettled command when its status query is refused', async () => {
  const pending: ManagedMcpManagementSnapshot = {
    ...snapshot(),
    operation: {
      operationId: 'original',
      action: 'restart',
      serverId: pin.serverId,
      revision: 1,
      state: 'pending',
    },
  };
  vi.mocked(provider.mcpManagement!.submit).mockResolvedValue(pending);
  vi.mocked(provider.mcpManagement!.operation).mockRejectedValue(
    Object.assign(new Error('permission changed'), { status: 403 }),
  );
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  await act(async () => current.retry());
  expect(current.needsRetry).toBe(true);
  expect(current.canResume).toBe(true);
  expect(current.error).toContain('permission changed');
  expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(1);
  await act(async () => current.submit('remove', pin.serverId));
  expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(1);
});

// 【補足】retry の照会中にセッションを切り替えると照会が中断され、遅れて届いた応答で
// 元コマンドを再送しないこと、表示は新しいセッション（session-b）のものになることを確認する。
it('does not resume an original command after a Session switch during its status query', async () => {
  const pending: ManagedMcpManagementSnapshot = {
    ...snapshot(),
    revision: 1,
    operation: {
      operationId: 'original',
      action: 'restart',
      serverId: pin.serverId,
      revision: 1,
      state: 'recovery_required',
    },
  };
  let release!: (value: ManagedMcpManagementSnapshot) => void;
  vi.mocked(provider.mcpManagement!.submit).mockResolvedValue(pending);
  vi.mocked(provider.mcpManagement!.operation).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await render();
  await act(async () => current.submit('restart', pin.serverId));
  let retry!: Promise<void>;
  await act(async () => {
    retry = current.retry();
  });
  const signal = vi.mocked(provider.mcpManagement!.operation).mock.calls[0][2]
    .signal!;
  sessionId = 'session-b';
  await render();
  expect(signal.aborted).toBe(true);
  await act(async () => {
    release(pending);
    await retry;
  });
  expect(provider.mcpManagement!.submit).toHaveBeenCalledTimes(1);
  expect(current.snapshot?.sessionId).toBe('session-b');
  expect(current.needsRetry).toBe(false);
});

// 【補足】送信中にセッションを切り替えた場合、遅れて届いた送信応答（revision 20）を session-b の表示に
// 反映しないこと。session-a に戻るとコマンドは未完了として残っており、retry は session-a に対して
// 同じ冪等キーで再送されることを確認する（コマンドはセッションごとに保持される）。
it('discards a late mutation response and keeps its retry on the original Session', async () => {
  let release!: (value: ManagedMcpManagementSnapshot) => void;
  vi.mocked(provider.mcpManagement!.submit).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await render();
  let pending!: Promise<void>;
  await act(async () => {
    pending = current.submit('restart', pin.serverId);
  });
  const first = vi.mocked(provider.mcpManagement!.submit).mock.calls[0];
  sessionId = 'session-b';
  await render();
  expect(first[2].signal?.aborted).toBe(true);
  await act(async () => {
    release({
      ...snapshot(),
      revision: 20,
      operation: {
        operationId: 'original',
        action: 'restart',
        serverId: pin.serverId,
        revision: 20,
        state: 'settled',
      },
    });
    await pending;
  });
  expect(current.snapshot?.sessionId).toBe('session-b');
  expect(current.snapshot?.revision).toBe(0);
  sessionId = 'session-a';
  vi.mocked(provider.mcpManagement!.submit).mockRejectedValueOnce(
    new TypeError('offline'),
  );
  await render();
  expect(current.needsRetry).toBe(true);
  await act(async () => current.retry());
  const retried = vi.mocked(provider.mcpManagement!.submit).mock.calls[1];
  expect(retried[0]).toBe('session-a');
  expect(retried[2].idempotencyKey).toBe(first[2].idempotencyKey);
});

// 【補足】5 通りのスコープ変化（セッション・プロバイダー・クライアント ID・ワークスペースの変更、アンマウント）で、
// 実行中の query が中断され、遅れて届いた応答（revision 99）を表示に反映しないこと、
// 変化前に取得した古い submit 関数を呼んでも古い API に送信されないことを確認する。
it.each(['session', 'provider', 'client', 'workspace', 'unmount'] as const)(
  'aborts a query and discards its late response after %s changes',
  async (change) => {
    let release!: (value: ManagedMcpManagementSnapshot) => void;
    vi.mocked(provider.mcpManagement!.query).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await render();
    const previous = current;
    const oldApi = provider.mcpManagement!;
    const signal = vi.mocked(oldApi.query).mock.calls[0][1].signal!;
    if (change === 'session') sessionId = 'session-b';
    if (change === 'provider') provider = { ...provider };
    if (change === 'client') clientId = 'new-client';
    if (change === 'workspace') workspaceId = 'new-workspace';
    if (change === 'unmount') await act(async () => root.render(null));
    else await render();
    expect(signal.aborted).toBe(true);
    await act(async () => release({ ...snapshot(), revision: 99 }));
    if (change !== 'unmount') {
      expect(current.snapshot?.revision).toBe(0);
      expect(current.snapshot?.sessionId).toBe(sessionId);
      expect(current.error).toBeUndefined();
    }
    await act(async () => previous.submit('restart', pin.serverId));
    expect(oldApi.submit).not.toHaveBeenCalled();
  },
);

// 【補足】このタブが送信していない（元コマンドを持たない）recovery_required のオペレーションがある場合:
// 新しいコマンドは送らず、retry ではオペレーション照会だけを行うこと。元コマンドが無いので
// 再送はできず canResume は false、needsRetry は true のままであることを確認する。
it('queries a recovery-required original command and prevents fresh mutations', async () => {
  const pending = {
    ...snapshot(),
    operation: {
      operationId: 'recover-original',
      action: 'restart' as const,
      serverId: pin.serverId,
      revision: 0,
      state: 'recovery_required' as const,
    },
  };
  vi.mocked(provider.mcpManagement!.query).mockResolvedValue(pending);
  vi.mocked(provider.mcpManagement!.operation).mockResolvedValue(pending);
  await render();
  await act(async () => current.submit('remove', pin.serverId));
  expect(provider.mcpManagement!.submit).not.toHaveBeenCalled();
  await act(async () => current.retry());
  expect(provider.mcpManagement!.operation).toHaveBeenCalledWith(
    'session-a',
    'recover-original',
    expect.anything(),
  );
  expect(current.needsRetry).toBe(true);
  expect(current.canResume).toBe(false);
});

// 【補足】セッション未選択・ワークスペース未選択・プロバイダーが MCP 管理 API を持たない場合は、
// リクエストを一切出さず snapshot も undefined であることを確認する。
it('does not issue requests without the selected Session, Workspace or provider capability', async () => {
  sessionId = undefined;
  await render();
  expect(provider.mcpManagement!.query).not.toHaveBeenCalled();
  sessionId = 'session-a';
  workspaceId = undefined;
  await render();
  expect(provider.mcpManagement!.query).not.toHaveBeenCalled();
  provider = { ...provider, mcpManagement: undefined };
  workspaceId = 'workspace';
  await render();
  expect(current.snapshot).toBeUndefined();
});
