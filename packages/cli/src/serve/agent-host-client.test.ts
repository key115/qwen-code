/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-host-client.ts（Agent Host プロトコル v2 の Host 側）のテスト。
// Host はコーディネーター（別の qwen serve デーモン）のワークスペースに「ランタイム」として参加し、
// 登録（enroll）→ ハートビート → ターンの受け取り（pickup）→ アダプター（claude/qwen/codex）で実行 →
// イベント・結果の送信、を繰り返す。ここでは fetch をモックした偽コーディネーターを使い、次を検証する:
//   1. ターン実行: 権限リクエストの往復、同時実行数の上限、リース拒否・キャンセル時の中断、失敗の報告
//   2. qwen の隠しセッション ID と session_send 用リレー（relay）の扱い
//   3. 登録（enroll）: 登録用シークレットの事前保存、応答喪失時の再送、取り消し（revocation）後の新シークレット、
//      置き換え（Replace）、トークン消費の記録、ファイルロック、並行プロセスとの競合
//   4. 権限判定（decisions）のロングポーリングとキャンセルの伝搬
// 関連: agent-host-decisions.ts（判定の照合）、routes/agent-hosts.ts（コーディネーター側の実ルート）。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { describe, expect, it, vi } from 'vitest';
import type {
  AgentAdapter,
  AgentAdapterTurnInput,
  HostTurnAssignment,
  HostTurnEventBatch,
  HostTurnResult,
  SessionAgentPermissionPrompt,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import {
  isAgentHostConnectionRunning,
  isCancellation,
  isRevocation,
  MAX_CONCURRENT_HOST_TURNS,
  sessionSendServerFor,
  startAgentHostConnection,
  stopAgentHostConnection,
} from './agent-host-client.js';
import {
  decisionsForAwaited,
  type HostAwaitedPermission,
  type HostDecision,
} from './agent-host-decisions.js';
import {
  AGENT_HOST_ALREADY_ENROLLED,
  AGENT_HOST_CREDENTIAL_REJECTED,
  AGENT_HOST_ENROLLMENT_REFUSED,
  AGENT_HOST_ENROLLMENT_UNAVAILABLE,
  AGENT_HOST_REPLACEMENT_REQUIRED,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';

// 【補足】vi.mock() のファクトリから参照するモックは vi.hoisted() で先に作る（vi.mock は巻き上げられるため）。
// getAdapter: ターン実行に使うアダプターを各テストで差し替える。openRelay/hasRelay: qwen の session_send 用
// リレーの有無を制御する。hasRelay を `{ value }` のオブジェクトにしているのは、テストから値を書き換えるため。
const { getAdapter, openRelay, hasRelay } = vi.hoisted(() => ({
  getAdapter: vi.fn<(...args: unknown[]) => AgentAdapter>(),
  openRelay: vi.fn<(...args: unknown[]) => unknown>(),
  hasRelay: { value: true },
}));

// 【補足】実行可能プログラムの検出（プローブ）を固定値に置き換える。qwen と claude は利用可、codex は未導入。
// ハートビートで providers として送られる内容（['qwen', 'claude']）をテストで確認できる。
vi.mock('./agent-host-programs.js', () => ({
  getHostProgramProbe: async () => [
    { program: 'qwen', available: true },
    { program: 'claude', available: true, version: '2.1.0' },
    { program: 'codex', available: false, reason: 'not installed' },
  ],
  availablePrograms: (probes: Array<{ program: string; available: boolean }>) =>
    probes.filter((probe) => probe.available).map((probe) => probe.program),
}));
vi.mock('./session-agents/adapters/index.js', () => ({ getAdapter }));
// Passed through; some cases fail reading the saved enrollment secret or
// saving the credential.
// 日本語
// 本物の処理をそのまま通す（パススルー）。一部のケースでは、保存済みの登録用シークレットの読み込みや
// 認証情報の保存（rename）を失敗させるため、readFile と rename だけを差し替え可能なスパイにしておく。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    rename: vi.fn(actual.rename),
  };
});
vi.mock('./agent-host-relay.js', () => ({
  openAgentHostRelayRun: openRelay,
  hasAgentHostRelay: () => hasRelay.value,
}));
// A remote qwen turn writes a Host-local session-agents binding first; keep
// that off the real agent store in these tests.
// 日本語
// リモートの qwen ターンは、まず Host ローカルに session-agents のバインディングを書き込む。
// このテストでは本物のエージェントストアに書き込まないようにする。
vi.mock(
  '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js',
  () => ({ updateSessionAgents: vi.fn(async () => ({})) }),
);

// 【補足】コーディネーターから割り当てられるターン（HostTurnAssignment）のテストデータを作る。
// `Partial<T>` は T の全プロパティを省略可能にした型。overrides で必要な項目だけ上書きする。
// leaseId はこのターンを実行する権利（リース）の ID、attempt は同じ runId の何回目の試行か。
function assignment(
  runId: string,
  overrides: Partial<HostTurnAssignment> = {},
): HostTurnAssignment {
  return {
    protocol: 2,
    sessionId: 'chat-1',
    runId,
    attempt: 1,
    leaseId: `lease-${runId}`,
    leaseExpiresAt: Date.now() + 60_000,
    agent: { agentId: 'ag_claude', name: 'claude-mac', program: 'claude' },
    program: 'claude',
    prompt: 'Look at the bug.',
    ...overrides,
  };
}

/**
 * A fake coordinator: enroll, heartbeat (leases ok unless cancelled),
 * pickup from a queue (then idle 204s), a decisions long-poll filtered like
 * the real route, events and result recorded.
 *
 * 日本語
 * 偽のコーディネーター: 登録（enroll）、ハートビート（キャンセルされていなければリースは ok）、
 * キューからのターン受け取り（pickup。空になったら 204 で待機）、実ルートと同じように絞り込む判定の
 * ロングポーリング（decisions）、イベントと結果の記録を行う。
 * 【補足】fetch のモック（fetchMock）を URL の末尾で振り分ける。送られた内容は batches / results /
 * heartbeats / decisionPolls に記録され、テストから検証できる。state を書き換えると挙動を変えられる。
 */
function fakeCoordinator(queue: HostTurnAssignment[]) {
  const batches: HostTurnEventBatch[] = [];
  const results: HostTurnResult[] = [];
  const heartbeats: Array<Record<string, unknown>> = [];
  const decisionPolls: Array<{ awaiting: HostAwaitedPermission[] }> = [];
  const state: {
    eventStatus: number;
    /** Answer events (and results) with 409 `{cancelled: true}`. （イベント・結果に 409 `{cancelled: true}` で応答する） */
    cancelled: boolean;
    /** runIds the heartbeat reports cancelled. （ハートビートでキャンセル済みと報告する runId の集合） */
    cancelledLeases: Set<string>;
    decisions: HostDecision[];
  } = {
    eventStatus: 200,
    cancelled: false,
    cancelledLeases: new Set(),
    decisions: [],
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(init.body as string) : {};
    if (url.endsWith('/enroll')) {
      return Response.json({ host: { id: 'host-1' }, secret: 's'.repeat(43) });
    }
    if (url.endsWith('/heartbeat')) {
      heartbeats.push(body);
      return Response.json({
        host: { id: 'host-1' },
        leases: (body.runs ?? []).map((run: { runId: string }) =>
          state.cancelledLeases.has(run.runId)
            ? { runId: run.runId, ok: false, cancelled: true }
            : { runId: run.runId, ok: true },
        ),
        decisions: state.decisions,
      });
    }
    if (url.endsWith('/decisions')) {
      decisionPolls.push(body);
      // 【補足】判定ロングポーリングの模擬: Host が待っている権限（awaiting）に合う判定が見つかるか、
      // 2 秒経つまで 20ms 間隔で待つ。中断シグナル（AbortSignal）で打ち切られたら AbortError を投げる。
      const deadline = Date.now() + 2_000;
      for (;;) {
        if (init?.signal?.aborted) {
          throw new DOMException('aborted', 'AbortError');
        }
        const found = decisionsForAwaited(state.decisions, body.awaiting);
        if (found.length > 0 || Date.now() > deadline) {
          return Response.json({ decisions: found });
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    // 【補足】state.cancelled が true なら、イベント・結果の送信は 409 cancelled で拒否する（人が停止した状態）。
    const runRoute = url.endsWith('/events') || url.endsWith('/result');
    if (state.cancelled && runRoute) {
      if (url.endsWith('/result')) results.push(body);
      return Response.json(
        { error: 'cancelled', cancelled: true },
        { status: 409 },
      );
    }
    if (url.endsWith('/pickup')) {
      const next = queue.shift();
      if (next) return Response.json({ assignment: next });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/events')) {
      if (state.eventStatus !== 200) {
        return Response.json(
          { error: 'lease_mismatch' },
          { status: state.eventStatus },
        );
      }
      batches.push(body);
      return Response.json({ ok: true, decisions: state.decisions });
    }
    if (url.endsWith('/result')) {
      results.push(body);
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });
  return { fetchMock, batches, results, heartbeats, decisionPolls, state };
}

/** Set `getAdapter` before calling: the first pickup runs immediately. （呼ぶ前に `getAdapter` を設定すること: 最初の pickup はすぐに実行される） */
// 【補足】一時ディレクトリを QWEN_HOME にして認証情報の保存先を隔離し、fetch を偽コーディネーターに差し替えて
// Host 接続を開始し、body を実行する。finally で接続停止・モックとスタブの復元・一時ディレクトリ削除を必ず行う。
async function withHost(
  coordinator: ReturnType<typeof fakeCoordinator>,
  body: (workspaceCwd: string) => Promise<void>,
) {
  const qwenHome = await fs.mkdtemp(path.join(os.tmpdir(), 'host-v2-'));
  vi.stubEnv('QWEN_HOME', qwenHome);
  vi.stubGlobal('fetch', coordinator.fetchMock);
  const target = {
    serverUrl: 'http://127.0.0.1:18590',
    workspaceId: 'ws-test',
    workspaceCwd: qwenHome,
  };
  try {
    await startAgentHostConnection({
      ...target,
      bridge: {} as AcpSessionBridge,
      enrollmentToken: 'join-token',
    });
    await body(qwenHome);
  } finally {
    stopAgentHostConnection(target);
    getAdapter.mockReset();
    openRelay.mockReset();
    hasRelay.value = true;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(qwenHome, { recursive: true, force: true });
  }
}

// 【補足】isRevocation(): エラーが「コーディネーターが認証情報を取り消した」ことを示すかの判定。
// true なら Host は保存済み認証情報を捨てる必要がある。誤判定すると、再起動中の一時的な 401 で
// 有効な認証情報を消してしまうため、条件を厳密に検証している。
describe('isRevocation', () => {
  // The transport error carries the route's body text as its message.
  // 日本語: 通信エラーは、ルートが返した本文テキストをメッセージとして持つ。
  const withStatus = (status: number, message: string) =>
    Object.assign(new Error(message), { status });

  // 【補足】Agent Host ルート自身が返す 401（本文が 'Invalid Agent Host credential.'）だけが取り消し。
  it('matches the route 401 credential rejection', () => {
    expect(
      isRevocation(withStatus(401, 'Invalid Agent Host credential.')),
    ).toBe(true);
  });

  // 【補足】コーディネーター再起動中に Bearer 認証ゲートが返す 401 は取り消しではない（一時的なもの）。
  it('does not match the bearer gate 401 seen during a coordinator restart', () => {
    expect(isRevocation(withStatus(401, 'Unauthorized'))).toBe(false);
  });

  // 【補足】本文が違う 401 も取り消しとはみなさない。
  it('does not match a 401 with any other body', () => {
    expect(isRevocation(withStatus(401, 'Invalid Host header'))).toBe(false);
  });

  // 【補足】401 以外（403、ストアが混雑中の 503 など）は取り消しではない。
  it('does not match non-401 statuses', () => {
    expect(
      isRevocation(withStatus(403, 'Invalid Agent Host credential.')),
    ).toBe(false);
    expect(isRevocation(withStatus(503, 'Agent Host store busy.'))).toBe(false);
  });

  // 【補足】ネットワーク障害や undefined も取り消しではない。
  it('does not match plain network failures', () => {
    expect(isRevocation(new TypeError('fetch failed'))).toBe(false);
    expect(isRevocation(undefined)).toBe(false);
  });
});

// 【補足】ターン実行の基本経路を通しで確認する:
//   1. アダプターがイベント（text_delta → permission_request）を送る
//   2. 人の判定をコーディネーターの state.decisions に入れ、awaitPermission() で受け取る
//   3. 結果にプログラム固有の nativeSessionId（claude-1）が含まれ、次のターンで再開に使われる
// さらに、イベントバッチの sequence が 1 から欠番なく並ぶこと、最初のハートビートに protocol と
// 利用可能プログラム（providers）が含まれることも確認する。
it('runs a v2 turn through the adapter, round-trips a permission and returns the native session id', async () => {
  const prompt: SessionAgentPermissionPrompt = {
    requestId: 'perm-1',
    title: 'Bash: ls',
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  };
  let input: AgentAdapterTurnInput | undefined;
  const coordinator = fakeCoordinator([
    assignment('run-1', {
      nativeSessionId: 'claude-0',
      freshPrompt: 'The whole conversation.',
    }),
  ]);
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn(turn) {
      input = turn;
      turn.onEvent({ type: 'text_delta', text: 'Looking' });
      turn.onEvent({ type: 'permission_request', prompt });
      // The person answers; the coordinator hands the decision back.
      // 日本語: 人が回答し、コーディネーターがその判定を Host に返す。
      coordinator.state.decisions = [
        { runId: 'run-1', attempt: 1, requestId: 'perm-1', optionId: 'allow' },
      ];
      const optionId = await turn.awaitPermission(prompt);
      turn.onEvent({ type: 'permission_resolved', requestId: 'perm-1' });
      turn.onEvent({ type: 'session_send', text: '@codex-mac have a look' });
      return {
        status: 'completed',
        outputText: `chose ${optionId}`,
        nativeSessionId: 'claude-1',
      };
    },
  });
  await withHost(coordinator, async (workspaceCwd) => {
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1), {
      timeout: 5_000,
    });

    expect(getAdapter).toHaveBeenCalledWith('claude', {
      workspaceCwd,
      bridge: expect.anything(),
      agentId: 'ag_claude',
    });
    expect(input).toMatchObject({
      prompt: 'Look at the bug.',
      // Sent instead of `prompt` if the program refuses the resume.
      // 日本語: プログラムが再開（resume）を拒否した場合に `prompt` の代わりに送られる全文。
      freshPrompt: 'The whole conversation.',
      nativeSessionId: 'claude-0',
      cwd: workspaceCwd,
    });
    expect(coordinator.results[0]).toEqual({
      sessionId: 'chat-1',
      runId: 'run-1',
      attempt: 1,
      leaseId: 'lease-run-1',
      result: {
        status: 'completed',
        outputText: 'chose allow',
        nativeSessionId: 'claude-1',
      },
    });
    // Ordered, gap-free batches carrying every event before the result.
    // 日本語: 順序付き・欠番なしのバッチで、結果より前にすべてのイベントが送られていること。
    const sequences = coordinator.batches.map((batch) => batch.sequence);
    expect(sequences).toEqual(sequences.map((_, index) => index + 1));
    expect(
      coordinator.batches
        .flatMap((batch) => batch.events)
        .map((event) => event.type),
    ).toEqual([
      'text_delta',
      'permission_request',
      'permission_resolved',
      'session_send',
    ]);
    expect(coordinator.heartbeats[0]).toMatchObject({
      protocol: 2,
      providers: ['qwen', 'claude'],
    });
  });
});

// 【補足】同時実行数の上限（MAX_CONCURRENT_HOST_TURNS）を超えないこと。上限 +1 件のターンを用意し、
// 各ターンを releases の解放待ちで止めておく。上限分が動いている間は次を受け取らず、1 件解放すると
// 次のターンが始まる。peak（最大同時実行数）が上限に一致することを確認する。
it(`runs at most ${MAX_CONCURRENT_HOST_TURNS} turns at once`, async () => {
  const queue = Array.from({ length: MAX_CONCURRENT_HOST_TURNS + 1 }, (_, i) =>
    assignment(`run-${i}`, { sessionId: `chat-${i}` }),
  );
  let running = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const coordinator = fakeCoordinator(queue);
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn() {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running -= 1;
      return { status: 'completed', outputText: 'ok' };
    },
  });
  await withHost(coordinator, async () => {
    await vi.waitFor(() =>
      expect(releases).toHaveLength(MAX_CONCURRENT_HOST_TURNS),
    );
    // The fifth waits for a free slot.
    // 日本語: 5 件目は空きスロットを待つ。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(releases).toHaveLength(MAX_CONCURRENT_HOST_TURNS);
    releases[0]!();
    await vi.waitFor(() =>
      expect(releases).toHaveLength(MAX_CONCURRENT_HOST_TURNS + 1),
    );
    for (const release of releases) release();
    await vi.waitFor(() =>
      expect(coordinator.results).toHaveLength(MAX_CONCURRENT_HOST_TURNS + 1),
    );
    expect(peak).toBe(MAX_CONCURRENT_HOST_TURNS);
  });
});

// 【補足】イベント送信がリース不一致（409）で拒否されたら、そのターンを中断（AbortSignal を発火）し、
// 結果を送らないこと。リースを失った Host が勝手に結果を書き込むのを防ぐ。
it('aborts a turn whose lease the coordinator refuses and posts no result', async () => {
  let aborted = false;
  const coordinator = fakeCoordinator([assignment('run-1')]);
  coordinator.state.eventStatus = 409;
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn(turn) {
      turn.onEvent({ type: 'text_delta', text: 'working' });
      await new Promise<void>((resolve) =>
        turn.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      aborted = true;
      return { status: 'cancelled', outputText: '' };
    },
  });
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(coordinator.results).toEqual([]);
  });
});

// 【補足】アダプターが例外を投げたら、status: 'failed' とエラーメッセージを結果として報告すること。
it('reports an adapter that throws as a failed turn', async () => {
  const coordinator = fakeCoordinator([assignment('run-1')]);
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn() {
      throw new Error('claude: command not found');
    },
  });
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
    expect(coordinator.results[0]!.result).toEqual({
      status: 'failed',
      outputText: '',
      error: 'claude: command not found',
    });
  });
});

// 【補足】JSON-RPC エラー（ACP SDK の RequestError）の場合は、汎用の 'Internal error' ではなく
// data.details にあるプロバイダー由来の詳細（読めるエラー原因）を報告すること。
it('reports the provider detail of a JSON-RPC error a turn rejects with', async () => {
  const coordinator = fakeCoordinator([assignment('run-1')]);
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn() {
      // The ACP SDK's RequestError: an Error carrying JSON-RPC `data`.
      // 日本語: ACP SDK の RequestError は、JSON-RPC の `data` を持つ Error である。
      throw Object.assign(new Error('Internal error'), {
        code: -32603,
        data: { details: '400 PROVIDER_400_READABLE_CAUSE' },
      });
    },
  });
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
    expect(coordinator.results[0]!.result).toEqual({
      status: 'failed',
      outputText: '',
      error: '400 PROVIDER_400_READABLE_CAUSE',
    });
  });
});

// 【補足】qwen のターンでコーディネーターが nativeSessionId を持っていない場合、Host 側で隠しセッション
// （hidden session）の ID を UUID 形式で決めてアダプターに渡すこと。
it('plans the qwen hidden session id when the coordinator has none', async () => {
  let nativeSessionId: string | undefined;
  const coordinator = fakeCoordinator([
    assignment('run-1', { program: 'qwen' }),
  ]);
  getAdapter.mockReturnValue({
    program: 'qwen',
    async runTurn(turn) {
      nativeSessionId = turn.nativeSessionId;
      return { status: 'completed', outputText: 'ok' };
    },
  });
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
    expect(nativeSessionId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

// 【補足】qwen のバインディング用リレー（session_send を受ける中継口）はターン（run）より長く生き、
// 接続を停止したときに閉じられること。リレー ID は 'qs-' で始まる（qwen セッション単位）。
// sessionSend.rotate() はリレーのトークンを更新する操作【推測】。
it('keeps a qwen binding relay across its run and closes it with the connection', async () => {
  const closed: string[] = [];
  openRelay.mockImplementation((runId: unknown) => ({
    url: `http://127.0.0.1:1/agent-host-relay/runs/${String(runId)}/send`,
    token: 'tok',
    close: () => closed.push(String(runId)),
  }));
  const coordinator = fakeCoordinator([
    assignment('run-1', { program: 'qwen' }),
  ]);
  getAdapter.mockImplementation((_program, options) => ({
    program: 'qwen',
    async runTurn() {
      (
        options as { sessionSend?: { rotate(): unknown } }
      ).sessionSend?.rotate();
      return { status: 'completed', outputText: 'ok' };
    },
  }));
  await withHost(coordinator, async (workspaceCwd) => {
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
    expect(openRelay).toHaveBeenCalledTimes(1);
    const relayId = String(openRelay.mock.calls[0]![0]);
    expect(relayId).toMatch(/^qs-/);
    // The hidden session outlives the run, so its relay does too.
    // 日本語: 隠しセッションは run より長く存続するので、そのリレーも同様に残る。
    expect(closed).toEqual([]);
    stopAgentHostConnection({
      serverUrl: 'http://127.0.0.1:18590',
      workspaceId: 'ws-test',
      workspaceCwd,
    });
    await vi.waitFor(() => expect(closed).toEqual([relayId]));
  });
});

// 【補足】リレーを提供できないデーモン（hasRelay=false）でも、qwen のバインディングが「最新（current）」と
// 扱われること。トークンが無い場合に毎ターン古い扱いされると、隠しセッションを再利用できなくなる。
it('keeps a qwen binding current on a daemon that can offer no relay', async () => {
  hasRelay.value = false;
  openRelay.mockReturnValue(undefined);
  const current: unknown[] = [];
  const coordinator = fakeCoordinator([
    assignment('run-1', { program: 'qwen' }),
  ]);
  getAdapter.mockImplementation((_program, options) => ({
    program: 'qwen',
    async runTurn() {
      const send = (
        options as {
          sessionSend?: { rotate(): unknown; isCurrent(): boolean };
        }
      ).sessionSend;
      send?.rotate();
      // No token was ever issued, so none can be stale: reusing the hidden
      // session must not be refused on every turn.
      //
      // 日本語
      // トークンは一度も発行されていないので、古くなりようがない。隠しセッションの再利用が毎ターン
      // 拒否されてはならない。
      current.push(send?.isCurrent());
      return { status: 'completed', outputText: 'ok' };
    },
  }));
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
    expect(current).toEqual([true]);
  });
});

// 【補足】sessionSendServerFor(): リレーの URL とトークンから、session_send 用 MCP サーバーの起動コマンド
// （node <cli.js> agents session-send-mcp --url ...）を組み立てること。トークンはコマンドライン引数ではなく
// 環境変数 QWEN_SESSION_SEND_TOKEN で渡す（プロセス一覧から見えないようにするため【推測】）。
// リレーが無い（undefined）なら MCP サーバーも作らない。
it('builds the session_send MCP command from a relay run', () => {
  vi.stubEnv('QWEN_CLI_ENTRY', '/opt/qwen/cli.js');
  try {
    const server = sessionSendServerFor({
      url: 'http://127.0.0.1:4170/agent-host-relay/runs/run-1/send',
      token: 'tok',
    });
    expect(server?.command).toBe(process.execPath);
    expect(server?.args.slice(-5)).toEqual([
      '/opt/qwen/cli.js',
      'agents',
      'session-send-mcp',
      '--url',
      'http://127.0.0.1:4170/agent-host-relay/runs/run-1/send',
    ]);
    expect(server?.env).toEqual({ QWEN_SESSION_SEND_TOKEN: 'tok' });
    expect(sessionSendServerFor(undefined)).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

/** The files a Host keeps for one connection under `qwenHome`. （`qwenHome` 配下に Host が 1 接続分として保持するファイル） */
// 【補足】ファイル名はサーバー URL・ワークスペース ID・cwd を NUL 区切りで連結した SHA-256 ハッシュ。
// credential は登録済み認証情報（<key>.v2.json）、enrolling は登録途中のシークレット（<key>.enrolling.json）。
function hostFiles(
  qwenHome: string,
  serverUrl: string,
  workspaceId: string,
  workspaceCwd: string,
) {
  const key = createHash('sha256')
    .update(`${serverUrl}\0${workspaceId}\0${workspaceCwd}`)
    .digest('hex');
  const dir = path.join(qwenHome, 'agent-hosts');
  return {
    credential: path.join(dir, `${key}.v2.json`),
    enrolling: path.join(dir, `${key}.enrolling.json`),
  };
}

/** How a saved enrollment secret names the token it was saved for. （保存された登録用シークレットが、どのトークン用に保存されたかを示す形式＝トークンの SHA-256） */
const tokenHash = (token: string) =>
  createHash('sha256').update(token).digest('hex');

const readJson = async (file: string) =>
  JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;

// 【補足】登録（enroll）処理のテスト群。登録の流れ:
//   1. Host がシークレットを自分で生成し、まず enrolling ファイルに保存（登録トークンのハッシュも記録）
//   2. コーディネーターへ /enroll を送る（応答が失われても、同じシークレットで再送すれば同じ登録になる）
//   3. 成功したら credential ファイルに保存し、enrolling ファイルを削除する
// 応答喪失・取り消し・置き換え（Replace）・他プロセスとの競合など、障害時に識別情報を失わない／
// 古いシークレットを持ち出さないことを重点的に検証する。
describe('enrolling', () => {
  const serverUrl = 'http://127.0.0.1:18591';
  const workspaceId = 'ws-enroll';
  const workspaceCwd = '/enroll-test';
  const target = { serverUrl, workspaceId, workspaceCwd };

  /**
   * A coordinator that answers enrollment with `enroll` and every other
   * route as a quiet one; `sent` collects the secrets enrollments carried.
   *
   * 日本語
   * 登録には `enroll` で応答し、それ以外のルートには静かな（何も起きない）応答を返すコーディネーター。
   * `sent` には各登録リクエストが運んだシークレットが集められる。
   * 【補足】routes を渡すと特定のルートの応答を上書きできる（undefined を返せば既定の処理へ）。
   */
  async function withCoordinator(
    enroll: (secret: string, url: string) => Promise<Response> | Response,
    body: (
      files: ReturnType<typeof hostFiles>,
      sent: string[],
    ) => Promise<void>,
    routes: (
      url: string,
      input: Record<string, unknown>,
    ) => Response | Promise<Response> | undefined = () => undefined,
  ) {
    const qwenHome = await fs.mkdtemp(path.join(os.tmpdir(), 'host-enroll-'));
    const sent: string[] = [];
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const input = init?.body
          ? (JSON.parse(init.body as string) as Record<string, unknown>)
          : {};
        const answer = await routes(url, input);
        if (answer) return answer;
        if (url.endsWith('/enroll')) {
          sent.push(input['secret'] as string);
          return enroll(input['secret'] as string, url);
        }
        if (url.endsWith('/pickup')) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return new Response(null, { status: 204 });
        }
        return Response.json({
          host: { id: 'host-1' },
          leases: [],
          decisions: [],
        });
      }),
    );
    try {
      await body(
        hostFiles(qwenHome, serverUrl, workspaceId, workspaceCwd),
        sent,
      );
    } finally {
      stopAgentHostConnection(target);
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await fs.rm(qwenHome, { recursive: true, force: true });
    }
  }

  // 【補足】登録トークン 'join-token' で接続を開始するヘルパー。
  const connect = () =>
    startAgentHostConnection({
      ...target,
      bridge: {} as AcpSessionBridge,
      enrollmentToken: 'join-token',
    });

  // 【補足】応答喪失への耐性: 1 回目の /enroll はコーディネーター側で成功したが応答が届かない（fetch failed）。
  // その時点でシークレットは enrolling に保存済みで credential は無い。再接続すると同じシークレットで
  // 再送され、コーディネーターは「同じ登録の繰り返し」として応答し、credential が保存される。
  it('saves its secret before enrolling, and completes an enrollment whose answer was lost', async () => {
    let answerLost = true;
    await withCoordinator(
      async (secret) => {
        if (answerLost) {
          // The coordinator enrolled the Host, and the answer never came.
          // 日本語: コーディネーターは Host を登録したが、応答は届かなかった。
          answerLost = false;
          throw new TypeError('fetch failed');
        }
        // As the coordinator answers a repeat of an enrollment it took.
        // 日本語: コーディネーターが、受理済みの登録の繰り返しに応答するのと同じ形。
        return Response.json({ host: { id: 'host-1' }, secret });
      },
      async (files, sent) => {
        await expect(connect()).rejects.toThrow('fetch failed');
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
        await expect(readJson(files.enrolling)).resolves.toEqual({
          schemaVersion: 1,
          secret: sent[0],
          tokenHashes: [tokenHash('join-token')],
        });
        await expect(fs.access(files.credential)).rejects.toThrow();

        await connect();

        expect(sent).toEqual([sent[0], sent[0]]);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'host-1',
          secret: sent[0],
        });
        await expect(fs.access(files.enrolling)).rejects.toThrow();
      },
    );
  });

  // 【補足】古いコーディネーターは Host が提案したシークレットを使わず自前で発行する。その場合は
  // 返されたシークレット（'mmm…'）を保存し、自分の提案シークレット（enrolling）は破棄すること。
  it('keeps the secret an older coordinator minted, and drops its own', async () => {
    await withCoordinator(
      () => Response.json({ host: { id: 'host-1' }, secret: 'm'.repeat(43) }),
      async (files, sent) => {
        await connect();

        expect(sent).toHaveLength(1);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'host-1',
          secret: 'm'.repeat(43),
        });
        await expect(fs.access(files.enrolling)).rejects.toThrow();
      },
    );
  });

  // 【補足】取り消された認証情報と同じシークレットが enrolling に残っていても、再登録では使わず新しく作ること。
  // 取り消されたシークレットを持ち出すと、取り消しの意味がなくなるため。
  it('makes a new secret after a revocation, not the one the revoked credential held', async () => {
    const saved = 'o'.repeat(43);
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'host-2' }, secret }),
      async (files, sent) => {
        // A finished enrollment whose secret file stayed behind; the
        // coordinator has since revoked that Host.
        //
        // 日本語
        // 完了済みの登録なのにシークレットファイルが残っている状態。コーディネーターはその後この Host を取り消した。
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'old',
            secret: saved,
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: saved }),
        );

        await connect();

        expect(sent).toHaveLength(1);
        expect(sent[0]).not.toBe(saved);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'host-2',
          secret: sent[0],
        });
      },
      (url) =>
        url.includes('/old/')
          ? Response.json(
              { error: AGENT_HOST_CREDENTIAL_REJECTED },
              { status: 401 },
            )
          : undefined,
    );
  });

  // 【補足】置き換え（Replace）が必要な場合（旧認証情報で 409 REPLACEMENT_REQUIRED）も、旧認証情報と同じ
  // 保存済みシークレットは使わず新しく作ること。旧 Host と同じシークレットで新 Host を登録しないため。
  it('makes a new secret for a Replace when its saved credential holds the saved one', async () => {
    const saved = 'o'.repeat(43);
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'replacement' }, secret }),
      async (files, sent) => {
        // A finished enrollment whose secret file stayed behind.
        // 日本語: 完了済みの登録なのに、シークレットファイルが残っている状態。
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'old',
            secret: saved,
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: saved }),
        );

        await connect();

        expect(sent).toHaveLength(1);
        expect(sent[0]).not.toBe(saved);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'replacement',
          secret: sent[0],
        });
      },
      (url, input) =>
        url.includes('/old/') && input['enrollmentToken']
          ? Response.json(
              { error: AGENT_HOST_REPLACEMENT_REQUIRED },
              { status: 409 },
            )
          : undefined,
    );
  });

  // 【補足】コーディネーターが登録をはっきり拒否（ENROLLMENT_REFUSED）した場合は、保存したシークレットを
  // 削除すること。detail があればそれをエラーメッセージに使う。
  it.each([undefined, 'Pinned programs unavailable for ag_pinned.'])(
    'drops its saved secret when the coordinator refuses the enrollment (%s)',
    async (detail) => {
      await withCoordinator(
        () =>
          Response.json(
            { error: AGENT_HOST_ENROLLMENT_REFUSED, detail },
            { status: 401 },
          ),
        async (files, sent) => {
          await expect(connect()).rejects.toThrow(
            detail ?? AGENT_HOST_ENROLLMENT_REFUSED,
          );

          // Nothing holds it: a failed join leaves no identity behind.
          // 日本語: 誰もそれを保持していない。失敗した参加は識別情報を何も残さない。
          expect(sent).toHaveLength(1);
          await expect(fs.access(files.enrolling)).rejects.toThrow();
        },
      );
    },
  );

  // 【補足】登録が成功したか分からない／一時的な失敗の場合は、保存したシークレットを残すこと
  // （次回の再送で同じ登録を完了できるようにするため）。
  it.each([
    // A bare 401 from a coordinator still starting says nothing about it.
    // 日本語: 起動途中のコーディネーターが返す素の 401 は、登録について何も示していない。
    ['a bare 401', 401, 'Unauthorized'],
    // A busy or failing store says nothing of an earlier attempt either.
    // 日本語: ストアが混雑・失敗している場合も、以前の試行について何も示していない。
    [
      'an enrollment that did not complete',
      503,
      AGENT_HOST_ENROLLMENT_UNAVAILABLE,
    ],
    [
      'an enrolled staged program conflict',
      409,
      'Pinned programs unavailable for ag_pinned.',
    ],
  ])('keeps its saved secret through %s', async (_label, status, error) => {
    await withCoordinator(
      () => Response.json({ error }, { status }),
      async (files, sent) => {
        await expect(connect()).rejects.toThrow(error);

        expect(sent).toHaveLength(1);
        await expect(readJson(files.enrolling)).resolves.toEqual({
          schemaVersion: 1,
          secret: sent[0],
          tokenHashes: [tokenHash('join-token')],
        });
      },
    );
  });

  // 【補足】未知のエラー（認識できない拒否）は、enrollmentRefused マーカーや detail が付いていても
  // 信用せず、シークレットを残すこと。正規の拒否コード以外で識別情報を消さないため。
  it.each([true, false, 'true'])(
    'ignores an unrecognized refusal with wire marker %s and detail',
    async (enrollmentRefused) => {
      await withCoordinator(
        () =>
          Response.json(
            {
              error: 'Unknown conflict',
              detail: 'Untrusted detail',
              enrollmentRefused,
            },
            { status: 401 },
          ),
        async (files, sent) => {
          await expect(connect()).rejects.toThrow('Unknown conflict');
          expect(sent).toHaveLength(1);
          await expect(readJson(files.enrolling)).resolves.toMatchObject({
            secret: sent[0],
          });
        },
      );
    },
  );

  // 【補足】保存済みシークレットが既に登録済み（409 ALREADY_ENROLLED＝以前の応答喪失で Host が登録されたまま）
  // なら、置き換え用に新しいシークレットを作って再送し、その結果を credential に保存すること。
  it('makes a new secret for a Replace when its saved one is already enrolled', async () => {
    const stranded = 's'.repeat(43);
    await withCoordinator(
      (secret) =>
        secret === stranded
          ? Response.json(
              { error: AGENT_HOST_ALREADY_ENROLLED },
              { status: 409 },
            )
          : Response.json({ host: { id: 'replacement' }, secret }),
      async (files, sent) => {
        // An earlier join's answer was lost, and that Host stayed enrolled.
        // 日本語: 以前の参加の応答が失われ、その Host は登録されたままになっている。
        await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: stranded }),
        );

        await connect();

        expect(sent).toHaveLength(2);
        expect(sent[0]).toBe(stranded);
        expect(sent[1]).not.toBe(stranded);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'replacement',
          secret: sent[1],
        });
        await expect(fs.access(files.enrolling)).rejects.toThrow();
      },
    );
  });

  // 【補足】取り消された認証情報を捨てる際、同じシークレットを持つ enrolling ファイルが他プロセスにロック
  // されていて削除できないなら、認証情報も残すこと。片方だけ消すと、取り消されたシークレットが
  // enrolling 側に残って後で再利用される恐れがあるため。proper-lockfile でロックを再現している。
  it('keeps a revoked credential while its enrollment secret cannot be dropped', async () => {
    const saved = 'o'.repeat(43);
    let rejected = 0;
    await withCoordinator(
      () => Response.json({ error: 'unexpected' }, { status: 500 }),
      async (files) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'old',
            secret: saved,
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: saved }),
        );
        // Another process holds the secret file's lock.
        // 日本語: 別のプロセスがシークレットファイルのロックを保持している。
        const release = await lockfile.lock(files.enrolling, {
          realpath: false,
        });
        try {
          await startAgentHostConnection({
            ...target,
            bridge: {} as AcpSessionBridge,
          });
          await vi.waitFor(() => expect(rejected).toBeGreaterThan(0));
          await new Promise((resolve) => setTimeout(resolve, 1_500));

          // The credential stays for the next attempt to drop both.
          // 日本語: 次の試行で両方を削除できるよう、認証情報は残る。
          await expect(fs.access(files.credential)).resolves.toBeUndefined();
          await expect(readJson(files.enrolling)).resolves.toMatchObject({
            secret: saved,
          });
        } finally {
          await release();
        }
      },
      (url) => {
        if (!url.endsWith('/pickup')) return undefined;
        rejected++;
        return Response.json(
          { error: AGENT_HOST_CREDENTIAL_REJECTED },
          { status: 401 },
        );
      },
    );
  });

  // 【補足】取り消し時、enrolling ファイルが壊れていて（JSON でない）中身を確認できない場合も、
  // 取り消されたシークレットかもしれないので認証情報とともに削除すること。
  it('drops a revoked credential and a saved secret file that is not one', async () => {
    await withCoordinator(
      () => Response.json({ error: 'unexpected' }, { status: 500 }),
      async (files) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'old',
            secret: 'o'.repeat(43),
          }),
        );
        await fs.writeFile(files.enrolling, 'not json');

        await startAgentHostConnection({
          ...target,
          bridge: {} as AcpSessionBridge,
        });

        // It may hold the revoked secret, so it goes too, and the
        // credential with it.
        //
        // 日本語
        // 取り消されたシークレットを含んでいるかもしれないので、それも削除し、認証情報も一緒に削除する。
        await vi.waitFor(async () => {
          await expect(fs.access(files.credential)).rejects.toThrow();
          await expect(fs.access(files.enrolling)).rejects.toThrow();
        });
      },
      (url) =>
        url.endsWith('/pickup')
          ? Response.json(
              { error: AGENT_HOST_CREDENTIAL_REJECTED },
              { status: 401 },
            )
          : undefined,
    );
  });

  // 【補足】置き換えのため新シークレットを作ろうとした時点で、同じマシンの別デーモンが既に新しいシークレットを
  // 保存していたら、それを上書きせずに採用すること（同じ接続について 2 つの Replace が競合しないように）。
  it('takes the secret another process saved for a Replace meanwhile, rather than replacing it', async () => {
    const stranded = 's'.repeat(43);
    const other = 't'.repeat(43);
    await withCoordinator(
      async (secret) => {
        if (secret === stranded) {
          // Another daemon on this machine already made its own for it.
          // 日本語: このマシン上の別のデーモンが、既に自分用のシークレットを作っていた。
          const files = hostFiles(
            process.env['QWEN_HOME']!,
            serverUrl,
            workspaceId,
            workspaceCwd,
          );
          await fs.writeFile(
            files.enrolling,
            JSON.stringify({ schemaVersion: 1, secret: other }),
          );
          return Response.json(
            { error: AGENT_HOST_ALREADY_ENROLLED },
            { status: 409 },
          );
        }
        return Response.json({ host: { id: 'replacement' }, secret });
      },
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: stranded }),
        );

        await connect();

        expect(sent).toEqual([stranded, other]);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'replacement',
          secret: other,
        });
      },
    );
  });

  // 【補足】ここからは「保存済み認証情報があり、トークン付きで参加し直す（再参加）」ケース。Host はまず
  // トークン付きハートビートを送り、409 REPLACEMENT_REQUIRED なら置き換え登録、401 ならトークン無しで
  // 認証情報を再確認する（agent-host-client.ts の startAgentHostConnection 内の分岐）。
  // このテスト: 同じコマンド（同じトークン）で以前に送った Replace の応答が失われ、そのシークレットが
  // このトークンのハッシュ付きで enrolling に残っている。トークンは消費済み（401）だが認証情報は有効なので、
  // 残ったシークレットを再送して Replace を完了させ、新しい Host（h2）の認証情報を保存すること。
  it('finishes a Replace whose answer it lost while it held a credential, with the same command', async () => {
    const saved = 'x'.repeat(43);
    const pending = 'q'.repeat(43);
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'h2' }, secret }),
      async (files, sent) => {
        // The Replace's secret, saved for this command's token before the
        // answer that never came.
        //
        // 日本語
        // Replace のシークレット。応答が返ってこなかった送信の前に、このコマンドのトークン用として保存されたもの。
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: saved,
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({
            schemaVersion: 1,
            secret: pending,
            tokenHashes: [tokenHash('join-token')],
          }),
        );

        await connect();

        expect(sent).toEqual([pending]);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'h2',
          secret: pending,
        });
      },
      // The token was spent, and the credential still works.
      // 日本語: トークンは消費済みで、認証情報はまだ有効。
      (url, input) =>
        url.includes('/x/heartbeat') && input['enrollmentToken']
          ? Response.json({ error: 'refused' }, { status: 401 })
          : undefined,
    );
  });

  // 【補足】別のトークン（the-first-replace）用に保存されたシークレットを、このコマンドの Replace が再利用して送信し、
  // その応答を失った場合。1 回目の実行では enroll が fetch failed、再実行ではトークンが消費済み（401）になるが、
  // 同じシークレットを再送して完了できること（sent が同じシークレット 2 回）。
  it('finishes, with the same command, a Replace that reused a secret another command saved', async () => {
    // A first Replace saved it and got no answer; a refreshed one reused it,
    // went through, and lost its answer.
    //
    // 日本語
    // 最初の Replace がそれを保存したが応答を得られなかった。更新された別の Replace がそれを再利用して成功し、
    // その応答を失った。
    const reused = 'q'.repeat(43);
    let replaceAsked = 0;
    let enrolled = 0;
    await withCoordinator(
      (secret) => {
        if (enrolled++ === 0) throw new TypeError('fetch failed');
        return Response.json({ host: { id: 'h2' }, secret });
      },
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({
            schemaVersion: 1,
            secret: reused,
            tokenHashes: [tokenHash('the-first-replace')],
          }),
        );

        await expect(connect()).rejects.toThrow('fetch failed');
        await connect();

        expect(sent).toEqual([reused, reused]);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'h2',
          secret: reused,
        });
      },
      (url, input) => {
        if (!url.includes('/x/heartbeat') || !input['enrollmentToken']) {
          return undefined;
        }
        // Valid on the first run, spent on the rerun.
        // 日本語: 1 回目の実行では有効、再実行時には消費済み。
        return replaceAsked++ === 0
          ? Response.json(
              { error: AGENT_HOST_REPLACEMENT_REQUIRED },
              { status: 409 },
            )
          : Response.json(
              { error: AGENT_HOST_CREDENTIAL_REJECTED },
              { status: 401 },
            );
      },
    );
  });

  // 【補足】enrolling に残っているシークレットが「別のコマンド（別トークン）」用で、このトークンでは一度も
  // 送っていないなら、それを使わずに「トークン無効/期限切れ」とすること。認証情報と enrolling ファイルは変更しない。
  it('does not take a Replace secret another command saved', async () => {
    // Joined again with a new token since; this run has that token.
    // 日本語: その後、新しいトークンで再び参加した。今回の実行はそのトークンを持っている。
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'h2' }, secret }),
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
          }),
        );
        const pending = JSON.stringify({
          schemaVersion: 1,
          secret: 'q'.repeat(43),
          tokenHashes: [tokenHash('the-replace-token')],
        });
        await fs.writeFile(files.enrolling, pending);

        await expect(connect()).rejects.toThrow(
          'Invalid or expired Agent Host enrollment token.',
        );
        expect(sent).toEqual([]);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'x',
        });
        await expect(fs.readFile(files.enrolling, 'utf8')).resolves.toBe(
          pending,
        );
      },
      (url, input) =>
        url.includes('/x/heartbeat') && input['enrollmentToken']
          ? Response.json(
              { error: AGENT_HOST_CREDENTIAL_REJECTED },
              { status: 401 },
            )
          : undefined,
    );
  });

  // 【補足】自分自身を置き換える Replace の応答を失った場合。Replace の結果として旧 Host（x）は削除されて
  // いるので旧認証情報は取り消し扱い（401）になるが、この取り消し処理で enrolling の Replace 用シークレットまで
  // 消してはならない（それを再送して h2 の登録を完了する）。
  it('finishes a Replace of itself whose answer it lost, keeping that Replace’s secret through the revocation', async () => {
    const pending = 'q'.repeat(43);
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'h2' }, secret }),
      async (files, sent) => {
        // The Replace moved this Host's bindings and removed it.
        // 日本語: Replace によってこの Host のバインディングが移され、Host 自体は削除された。
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({
            schemaVersion: 1,
            secret: pending,
            tokenHashes: [tokenHash('join-token')],
          }),
        );

        await connect();

        expect(sent).toEqual([pending]);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'h2',
          secret: pending,
        });
      },
      (url) =>
        url.includes('/x/')
          ? Response.json(
              { error: AGENT_HOST_CREDENTIAL_REJECTED },
              { status: 401 },
            )
          : undefined,
    );
  });

  // 【補足】Replace が拒否されたとき、以前のシークレットを書き戻すのは「拒否された Replace が保存したもの」を
  // 上書きする場合だけであること。待っている間に別プロセスが自分のシークレット（other）を保存していたら、
  // それを消さずに残す。
  it.each([undefined, 'Pinned programs unavailable for ag_pinned.'])(
    'puts back the earlier secret only over the one its refused Replace saved (%s)',
    async (detail) => {
      const stranded = 's'.repeat(43);
      const other = 't'.repeat(43);
      await withCoordinator(
        async (secret) => {
          if (secret === stranded) {
            return Response.json(
              { error: AGENT_HOST_ALREADY_ENROLLED },
              { status: 409 },
            );
          }
          // Another process saved its own meanwhile; this Replace is refused.
          // 日本語: その間に別のプロセスが自分のものを保存した。この Replace は拒否される。
          const files = hostFiles(
            process.env['QWEN_HOME']!,
            serverUrl,
            workspaceId,
            workspaceCwd,
          );
          await fs.writeFile(
            files.enrolling,
            JSON.stringify({ schemaVersion: 1, secret: other }),
          );
          return Response.json(
            { error: AGENT_HOST_ENROLLMENT_REFUSED, detail },
            { status: 401 },
          );
        },
        async (files) => {
          await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
          await fs.writeFile(
            files.enrolling,
            JSON.stringify({ schemaVersion: 1, secret: stranded }),
          );

          await expect(connect()).rejects.toThrow(
            detail ?? AGENT_HOST_ENROLLMENT_REFUSED,
          );

          await expect(readJson(files.enrolling)).resolves.toEqual({
            schemaVersion: 1,
            secret: other,
          });
        },
      );
    },
  );

  // 【補足】登録で認証情報を保存した直後、最初のハートビートが混雑（503）で失敗した場合。エラーメッセージで
  // 「同じトークンで再実行」を案内し、認証情報にはトークンのハッシュ（enrollmentTokenHash）を記録する。
  // 再実行するとトークンは消費済みだが、記録があるので再登録せずにその認証情報で続行できること。
  it('goes on, run again, with the credential its enrollment saved before the connection failed', async () => {
    let busy = true;
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'host-1' }, secret }),
      async (files, sent) => {
        await expect(connect()).rejects.toThrow(
          'Agent Host could not confirm its connection to the coordinator. Check the callback URL and saved credential, then join again with the same token.',
        );
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'host-1',
          secret: sent[0],
          enrollmentTokenHash: tokenHash('join-token'),
        });

        // The same command: its token is spent, by this enrollment.
        // 日本語: 同じコマンド。トークンはこの登録によって消費済み。
        await connect();

        expect(sent).toHaveLength(1);
      },
      (url, input) => {
        if (!url.includes('/host-1/heartbeat')) return undefined;
        if (input['enrollmentToken']) {
          return Response.json({ error: 'refused' }, { status: 401 });
        }
        if (!busy) return undefined;
        // The first heartbeat meets a busy store.
        // 日本語: 最初のハートビートがストアの混雑（503）に当たる。
        busy = false;
        return Response.json({ error: 'busy' }, { status: 503 });
      },
    );
  });

  it.each([
    // 【補足】既存の認証情報（旧バージョンが保存したもの／別コマンドのトークンを記録したもの／旧ファイル名のもの）で
    // 再参加し、最初の確認ハートビートが失敗した場合。トークンは消費されたので、認証情報にこのトークンのハッシュを
    // 記録し直し、再実行すると再登録せずに続行できること（recorded: true、登録は送られない）。
    ['an older version saved', 'v2', undefined],
    ['another command recorded', 'v2', tokenHash('an-earlier-join')],
    ['an older version saved under the older name', 'legacy', undefined],
  ])(
    'goes on, run again, after a re-join whose first heartbeat failed, with a credential %s',
    async (_label, where, recorded) => {
      let spent = false;
      let busy = true;
      await withCoordinator(
        () => Response.json({ error: 'unexpected' }, { status: 500 }),
        async (files, sent) => {
          const saved =
            where === 'legacy'
              ? files.credential.replace(/\.v2\.json$/, '.json')
              : files.credential;
          await fs.mkdir(path.dirname(saved), { recursive: true });
          await fs.writeFile(
            saved,
            JSON.stringify({
              schemaVersion: 1,
              serverUrl,
              workspaceId,
              hostId: 'x',
              secret: 'x'.repeat(43),
              ...(recorded ? { enrollmentTokenHash: recorded } : {}),
            }),
          );

          await expect(connect()).rejects.toThrow(
            'Agent Host could not confirm its connection to the coordinator. Check the callback URL and saved credential, then join again with the same token.',
          );
          await expect(readJson(files.credential)).resolves.toMatchObject({
            hostId: 'x',
            enrollmentTokenHash: tokenHash('join-token'),
          });

          await expect(connect()).resolves.toEqual({ recorded: true });

          expect(sent).toEqual([]);
        },
        (url, input) => {
          if (!url.includes('/x/heartbeat')) return undefined;
          if (input['enrollmentToken']) {
            // The first re-join spends the token.
            // 日本語: 最初の再参加でトークンが消費される。
            if (!spent) {
              spent = true;
              return undefined;
            }
            return Response.json({ error: 'refused' }, { status: 401 });
          }
          if (!busy) return undefined;
          busy = false;
          return Response.json({ error: 'busy' }, { status: 503 });
        },
      );
    },
  );

  // 【補足】再参加は成功したが、トークンのハッシュを認証情報ファイルに記録できなかった（ディスク満杯 ENOSPC を
  // rename の失敗で再現）場合でも、接続自体は開始すること（戻り値 recorded: false）。記録失敗は stderr に警告し、
  // 認証情報ファイルは元のまま。
  it('starts on a re-join even when its credential cannot record the token', async () => {
    const saved = {
      schemaVersion: 1,
      serverUrl,
      workspaceId,
      hostId: 'x',
      secret: 'x'.repeat(43),
    };
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await withCoordinator(
        () => Response.json({ error: 'unexpected' }, { status: 500 }),
        async (files) => {
          await fs.mkdir(path.dirname(files.credential), { recursive: true });
          await fs.writeFile(files.credential, JSON.stringify(saved));

          // Starts, but a rerun of this join would be refused.
          // 日本語: 開始はするが、この参加を再実行すると拒否されることになる。
          await expect(connect()).resolves.toEqual({ recorded: false });

          expect(stderr.mock.calls.map(([line]) => String(line))).toContain(
            'Agent Host credential could not record its enrollment: ENOSPC: no space left on device\n',
          );
          // Only a rerun of this command would have needed it.
          // 日本語: その記録が必要だったのは、このコマンドを再実行する場合だけ。
          await expect(readJson(files.credential)).resolves.toEqual(saved);
        },
        (url, input) => {
          if (url.includes('/x/heartbeat') && input['enrollmentToken']) {
            // The next rename is the credential's save, after this answer.
            // 日本語: この応答の後に来る次の rename が、認証情報の保存処理である。
            vi.mocked(fs.rename).mockRejectedValueOnce(
              Object.assign(new Error('ENOSPC: no space left on device'), {
                code: 'ENOSPC',
              }),
            );
          }
          return undefined;
        },
      );
    } finally {
      stderr.mockRestore();
      // Back to the real rename, should the rejection above not be used.
      // 日本語: 上で仕込んだ失敗が使われなかった場合に備えて、本物の rename に戻す。
      vi.mocked(fs.rename).mockReset();
    }
  });

  // 【補足】トークンを記録できず、さらに確認ハートビートも失敗した場合は、「同じトークンで再実行」を案内しないこと
  // （記録が無いので再実行は拒否されるため、利用者を行き止まりに誘導してしまう）。
  it('does not point a re-join at a rerun when its credential could not record the token', async () => {
    const saved = {
      schemaVersion: 1,
      serverUrl,
      workspaceId,
      hostId: 'x',
      secret: 'x'.repeat(43),
    };
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await withCoordinator(
        () => Response.json({ error: 'unexpected' }, { status: 500 }),
        async (files) => {
          await fs.mkdir(path.dirname(files.credential), { recursive: true });
          await fs.writeFile(files.credential, JSON.stringify(saved));

          // The record did not land, so the rerun would be refused: the
          // advice must not send the operator into it.
          //
          // 日本語
          // 記録が保存されなかったので、再実行は拒否される。案内でオペレーターをそこへ誘導してはならない。
          await expect(connect()).rejects.toThrow(
            'Agent Host could not confirm its connection to the coordinator. Check the callback URL and saved credential.',
          );
          expect(stderr.mock.calls.map(([line]) => String(line))).toContain(
            'Agent Host credential could not record its enrollment: ENOSPC: no space left on device\n',
          );
          await expect(readJson(files.credential)).resolves.toEqual(saved);
        },
        (url, input) => {
          if (!url.includes('/x/heartbeat')) return undefined;
          if (input['enrollmentToken']) {
            // The next rename is the credential's save, after this answer.
            // 日本語: この応答の後に来る次の rename が、認証情報の保存処理である。
            vi.mocked(fs.rename).mockRejectedValueOnce(
              Object.assign(new Error('ENOSPC: no space left on device'), {
                code: 'ENOSPC',
              }),
            );
            return undefined;
          }
          // The confirmation heartbeat meets a busy store.
          // 日本語: 確認用のハートビートがストアの混雑（503）に当たる。
          return Response.json({ error: 'busy' }, { status: 503 });
        },
      );
    } finally {
      stderr.mockRestore();
      // Back to the real rename, should the rejection above not be used.
      // 日本語: 上で仕込んだ失敗が使われなかった場合に備えて、本物の rename に戻す。
      vi.mocked(fs.rename).mockReset();
    }
  });

  // 【補足】認証情報が既にこのトークンを記録しているなら、確認ハートビートが失敗しても「同じトークンで再実行」を
  // 案内してよいこと（再実行すれば記録により続行できるため）。
  it('still points a rerun at itself when the credential already records the token', async () => {
    let busy = true;
    await withCoordinator(
      () => Response.json({ error: 'unexpected' }, { status: 500 }),
      async (files) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
            enrollmentTokenHash: tokenHash('join-token'),
          }),
        );

        await expect(connect()).rejects.toThrow(
          'Agent Host could not confirm its connection to the coordinator. Check the callback URL and saved credential, then join again with the same token.',
        );
      },
      (url, input) => {
        if (!url.includes('/x/heartbeat')) return undefined;
        // Answered as a repeat of the enrollment it records: token unspent.
        // 日本語: 記録された登録の繰り返しとして応答される。トークンは未消費。
        if (input['enrollmentToken']) return undefined;
        if (!busy) return undefined;
        busy = false;
        return Response.json({ error: 'busy' }, { status: 503 });
      },
    );
  });

  // 【補足】再参加の応答を待つ間に、別プロセスが認証情報ファイルを削除した（取り消し等）場合、トークン記録のために
  // 認証情報を書き戻して復活させてはならないこと。stderr に記録できなかった旨を出し、ファイルは消えたまま。
  it('does not save a re-join’s token over a credential removed meanwhile', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await withCoordinator(
        () => Response.json({ error: 'unexpected' }, { status: 500 }),
        async (files) => {
          await fs.mkdir(path.dirname(files.credential), { recursive: true });
          await fs.writeFile(
            files.credential,
            JSON.stringify({
              schemaVersion: 1,
              serverUrl,
              workspaceId,
              hostId: 'x',
              secret: 'x'.repeat(43),
            }),
          );

          await connect();

          // Removed (revoked, say) by another process: not written back.
          // 日本語: 別のプロセスによって（例えば取り消しで）削除された。書き戻さない。
          expect(stderr.mock.calls.map(([line]) => String(line))).toContain(
            'Agent Host credential could not record its enrollment: Saved Agent Host credential was removed.\n',
          );
          await expect(fs.access(files.credential)).rejects.toThrow();
        },
        (url, input) => {
          if (url.includes('/x/heartbeat') && input['enrollmentToken']) {
            const files = hostFiles(
              process.env['QWEN_HOME']!,
              serverUrl,
              workspaceId,
              workspaceCwd,
            );
            return fs
              .rm(files.credential)
              .then(() =>
                Response.json({ host: { id: 'x' }, leases: [], decisions: [] }),
              );
          }
          return undefined;
        },
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】認証情報がこのトークンを記録していれば、同じトークン用のシークレットが enrolling に残っていても、
  // 消費済みトークンでそれを再送せず、既存の認証情報で続行すること（記録の判定が優先される）。
  it('goes on, run again, even with a secret its enrollment left behind', async () => {
    // An older coordinator minted its own secret, and the proposed one's
    // file could not be dropped: it still names this command's token.
    //
    // 日本語
    // 古いコーディネーターが自前でシークレットを発行し、提案したシークレットのファイルは削除できなかった。
    // そのファイルはまだこのコマンドのトークンを指している。
    await withCoordinator(
      () => Response.json({ error: 'unexpected' }, { status: 500 }),
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
            enrollmentTokenHash: tokenHash('join-token'),
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({
            schemaVersion: 1,
            secret: 'q'.repeat(43),
            tokenHashes: [tokenHash('join-token')],
          }),
        );

        await connect();

        // Not sent again with the spent token.
        // 日本語: 消費済みのトークンで再送されない。
        expect(sent).toEqual([]);
      },
      (url, input) =>
        url.includes('/x/heartbeat') && input['enrollmentToken']
          ? Response.json({ error: 'refused' }, { status: 401 })
          : undefined,
    );
  });

  // 【補足】同じ参加（同じトークン）が実行中にもう一度送られた場合、実行中の参加を打ち切らずにその完了を待ち、
  // 両方が同じ結果を受け取ること（登録の送信は 1 回だけ）。参加後に同じ参加を送っても接続を作り直さない。
  // 一方、別のトークンでの参加は別の参加として既存の接続を置き換える（トークン付きハートビートが送られる）。
  it('waits for the same join sent again while it runs, rather than cutting it off', async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const tokenHeartbeats: unknown[] = [];
    await withCoordinator(
      async (secret) => {
        // Its answer is on the way when the same join is sent again.
        // 日本語: 同じ参加がもう一度送られた時点で、その応答はまだ返送途中である。
        await answered;
        return Response.json({ host: { id: 'host-1' }, secret });
      },
      async (_files, sent) => {
        // One daemon: its connect route passes the same bridge each time.
        // 日本語: デーモンは 1 つ。その接続ルートは毎回同じ bridge を渡す。
        const bridge = {} as AcpSessionBridge;
        const join = (enrollmentToken = 'join-token') =>
          startAgentHostConnection({ ...target, bridge, enrollmentToken });
        const first = join();
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        const again = join();
        answer();

        // Both get what the one join did, record included.
        // 日本語: 両方とも、1 回の参加が得た結果（記録の有無も含む）を受け取る。
        await expect(Promise.all([first, again])).resolves.toEqual([
          { recorded: true },
          { recorded: true },
        ]);
        expect(sent).toHaveLength(1);
        // Joined, the same join sent again keeps the connection it made,
        // rather than starting it over.
        //
        // 日本語
        // 参加済みの状態で同じ参加をもう一度送っても、作り直さずに既存の接続をそのまま使う。
        await expect(join()).resolves.toEqual({ recorded: true });
        expect(sent).toHaveLength(1);
        expect(tokenHeartbeats).toEqual([]);

        // Another token is another join: it replaces the connection.
        // 日本語: 別のトークンは別の参加であり、接続を置き換える。
        await join('newer-token');
        expect(tokenHeartbeats).toEqual(['newer-token']);
      },
      (url, input) => {
        if (url.endsWith('/heartbeat') && input['enrollmentToken']) {
          tokenHeartbeats.push(input['enrollmentToken']);
        }
        return undefined;
      },
    );
  });

  // 【補足】トークン無しで開始（再起動時の再接続など）して確認できなかった場合は、エラーメッセージで
  // 「同じトークンで再参加」を求めないこと（そもそもトークンを使っていないため）。
  it('does not ask for the same token when a start without one cannot confirm', async () => {
    await withCoordinator(
      () => Response.json({ error: 'unexpected' }, { status: 500 }),
      async (files) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
          }),
        );

        await expect(
          startAgentHostConnection({
            ...target,
            bridge: {} as AcpSessionBridge,
          }),
        ).rejects.toThrow(
          /^Agent Host could not confirm its connection to the coordinator\. Check the callback URL and saved credential\.$/,
        );
      },
      (url) =>
        url.includes('/x/heartbeat')
          ? Response.json({ error: 'busy' }, { status: 503 })
          : undefined,
    );
  });

  // 【補足】認証情報が別のコマンドのトークン（an-earlier-join）を記録しており、このトークンが消費済みで、
  // 残った Replace 用シークレットも無い場合は、「トークン無効/期限切れ」と報告すること。
  it('still says the token is spent when another command spent it', async () => {
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'h2' }, secret }),
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
            enrollmentTokenHash: tokenHash('an-earlier-join'),
          }),
        );

        // A Replace refused outright, say: it did nothing.
        // 日本語: 例えば、即座に拒否された Replace の場合。それは何もしていない。
        await expect(connect()).rejects.toThrow(
          'Invalid or expired Agent Host enrollment token.',
        );
        expect(sent).toEqual([]);
      },
      (url, input) =>
        url.includes('/x/heartbeat') && input['enrollmentToken']
          ? Response.json({ error: 'refused' }, { status: 401 })
          : undefined,
    );
  });

  // 【補足】トークンが消費済みで、残った Replace 用シークレットも無い場合は「トークン無効/期限切れ」になり、
  // 登録は送らないこと。
  it('still says the token is spent when nothing of a Replace is saved', async () => {
    await withCoordinator(
      (secret) => Response.json({ host: { id: 'h2' }, secret }),
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'x',
            secret: 'x'.repeat(43),
          }),
        );

        await expect(connect()).rejects.toThrow(
          'Invalid or expired Agent Host enrollment token.',
        );
        expect(sent).toEqual([]);
      },
      (url, input) =>
        url.includes('/x/heartbeat') && input['enrollmentToken']
          ? Response.json({ error: 'refused' }, { status: 401 })
          : undefined,
    );
  });

  it.each([undefined, 'Pinned programs unavailable for ag_pinned.'])(
    // 【補足】保存済みシークレット（stranded）が 409 ALREADY_ENROLLED になり、新シークレットでの Replace が即座に
    // 拒否された（期限切れ・対象消失など）場合、元のシークレットを enrolling に書き戻すこと。
    // 書き戻すことで、それを登録した元の参加を後で完了できる。
    'puts back the earlier secret when a Replace is refused outright after its 409 (%s)',
    async (detail) => {
      const stranded = 's'.repeat(43);
      await withCoordinator(
        (secret) =>
          secret === stranded
            ? Response.json(
                { error: AGENT_HOST_ALREADY_ENROLLED },
                { status: 409 },
              )
            : // Expired, or its target gone: it did nothing. （期限切れ、または対象が無くなった: 何もしていない）
              Response.json(
                { error: AGENT_HOST_ENROLLMENT_REFUSED, detail },
                { status: 401 },
              ),
        async (files, sent) => {
          await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
          await fs.writeFile(
            files.enrolling,
            JSON.stringify({ schemaVersion: 1, secret: stranded }),
          );

          await expect(connect()).rejects.toThrow(
            detail ?? AGENT_HOST_ENROLLMENT_REFUSED,
          );

          expect(sent).toHaveLength(2);
          // The join that enrolled it can still be finished.
          // 日本語: それを登録した参加は、まだ完了させることができる。
          await expect(readJson(files.enrolling)).resolves.toEqual({
            schemaVersion: 1,
            secret: stranded,
            tokenHashes: [tokenHash('join-token')],
          });
        },
      );
    },
  );

  // 【補足】409 を受けた時点で接続が既に停止（stopAgentHostConnection）されていたら、Replace 用の新しい
  // シークレットを作らないこと。停止した接続が後から識別情報を書き換えないようにするため。
  it('makes no new secret for a Replace once its connection was stopped', async () => {
    const stranded = 's'.repeat(43);
    await withCoordinator(
      () => {
        stopAgentHostConnection(target);
        return Response.json(
          { error: AGENT_HOST_ALREADY_ENROLLED },
          { status: 409 },
        );
      },
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: stranded }),
        );

        await expect(connect()).rejects.toThrow();

        expect(sent).toEqual([stranded]);
        await expect(readJson(files.enrolling)).resolves.toEqual({
          schemaVersion: 1,
          secret: stranded,
          tokenHashes: [tokenHash('join-token')],
        });
      },
    );
  });

  // 【補足】古い接続（join-token）の 409 応答が遅れて届く間に、新しい参加（newer-token）が自分の Replace 用
  // シークレットを保存した場合。手順:
  //   1. 1 回目の接続が stranded を送り、409 応答を保留させる
  //   2. 新しいトークンで 2 回目の接続を開始 → stranded で 409 → 新シークレットで Replace（応答喪失）
  //   3. 保留していた 1 回目の 409 を返すと、置き換えられた古い接続は 'Agent Host connection replaced.' で止まる
  //   4. enrolling には 2 回目の Replace のシークレットが残っていること（古い接続が上書き・削除しない）
  it('leaves the secret a newer connection saved when a superseded one hears its 409 late', async () => {
    const stranded = 's'.repeat(43);
    let answerFirst!: () => void;
    const firstAnswered = new Promise<void>(
      (resolve) => (answerFirst = resolve),
    );
    let seen = 0;
    await withCoordinator(
      async (secret) => {
        if (secret === stranded) {
          // The first connection's 409 is held until the second is done.
          // 日本語: 1 回目の接続への 409 は、2 回目が終わるまで保留される。
          if (seen++ === 0) await firstAnswered;
          return Response.json(
            { error: AGENT_HOST_ALREADY_ENROLLED },
            { status: 409 },
          );
        }
        // The second connection's Replace went through; its answer is lost.
        // 日本語: 2 回目の接続の Replace は成功したが、その応答は失われる。
        throw new TypeError('fetch failed');
      },
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: stranded }),
        );
        // One daemon, so one bridge: only another token replaces the join.
        // 日本語: デーモンは 1 つなので bridge も 1 つ。参加を置き換えるのは別のトークンだけ。
        const bridge = {} as AcpSessionBridge;
        const first = startAgentHostConnection({
          ...target,
          bridge,
          enrollmentToken: 'join-token',
        });
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        // A newer join: the same one sent again would wait for the first.
        // 日本語: より新しい参加。同じ参加をもう一度送った場合は 1 回目を待つことになる。
        await expect(
          startAgentHostConnection({
            ...target,
            bridge,
            enrollmentToken: 'newer-token',
          }),
        ).rejects.toThrow('fetch failed');
        const own = sent[2];
        expect(own).not.toBe(stranded);

        // The superseded connection hears its 409 now, and stops there.
        // 日本語: 置き換えられた接続はここで 409 を受け取り、そこで停止する。
        answerFirst();
        await expect(first).rejects.toThrow('Agent Host connection replaced.');

        // Still the secret the Replace that went through holds.
        // 日本語: 依然として、成功した Replace が保持するシークレットのままである。
        await expect(readJson(files.enrolling)).resolves.toEqual({
          schemaVersion: 1,
          secret: own,
          tokenHashes: [tokenHash('newer-token')],
        });
      },
    );
  });

  // 【補足】接続中に認証情報が取り消された（pickup が 401 CREDENTIAL_REJECTED）場合、同じシークレットを持つ
  // enrolling ファイルも一緒に削除すること。
  it('drops a revoked credential’s enrollment secret with it', async () => {
    const saved = 'o'.repeat(43);
    await withCoordinator(
      () => Response.json({ error: 'unexpected' }, { status: 500 }),
      async (files, sent) => {
        // A finished enrollment whose secret file stayed behind.
        // 日本語: 完了済みの登録なのに、シークレットファイルが残っている状態。
        await fs.mkdir(path.dirname(files.credential), { recursive: true });
        await fs.writeFile(
          files.credential,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'old',
            secret: saved,
          }),
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: saved }),
        );

        await startAgentHostConnection({
          ...target,
          bridge: {} as AcpSessionBridge,
        });

        // Revoked while connected: enrolled again later, without the
        // credential to compare with, it would bring the secret back.
        //
        // 日本語
        // 接続中に取り消された。後で再登録するとき、比較する認証情報が無いので、残しておくと取り消された
        // シークレットを持ち出してしまう。
        await vi.waitFor(async () => {
          await expect(fs.access(files.credential)).rejects.toThrow();
          await expect(fs.access(files.enrolling)).rejects.toThrow();
        });
        expect(sent).toEqual([]);
      },
      (url) =>
        url.endsWith('/pickup')
          ? Response.json(
              { error: AGENT_HOST_CREDENTIAL_REJECTED },
              { status: 401 },
            )
          : undefined,
    );
  });

  it.each([
    // 【補足】保存済みシークレットのファイルが壊れている／新しいバージョンのもの／トークン数が上限超過／
    // ハッシュ形式が不正、のいずれでも、登録を送らず、ファイルを上書きもしないこと（Malformed エラーで停止）。
    // 内容を理解できないファイルを勝手に消すと、登録済みかもしれない識別情報を失うため。
    ['not JSON', 'not json'],
    [
      'from a newer version',
      JSON.stringify({ schemaVersion: 2, secret: 'k'.repeat(43) }),
    ],
    [
      'sent with more tokens than this version keeps',
      JSON.stringify({
        schemaVersion: 1,
        secret: 'k'.repeat(43),
        tokenHashes: Array.from({ length: 9 }, () => 'a'.repeat(64)),
      }),
    ],
    [
      'sent with a malformed token hash',
      JSON.stringify({
        schemaVersion: 1,
        secret: 'k'.repeat(43),
        tokenHashes: ['join-token'],
      }),
    ],
  ])(
    'does not enroll, nor replace its secret, when the saved one is %s',
    async (_label, content) => {
      await withCoordinator(
        () => Response.json({ host: { id: 'host-1' }, secret: 'm'.repeat(43) }),
        async (files, sent) => {
          await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
          await fs.writeFile(files.enrolling, content);

          await expect(connect()).rejects.toThrow(
            `Malformed Agent Host enrollment secret: ${files.enrolling}`,
          );

          expect(sent).toEqual([]);
          await expect(fs.readFile(files.enrolling, 'utf8')).resolves.toBe(
            content,
          );
        },
      );
    },
  );

  // 【補足】シークレットファイルを読めない（I/O エラー EIO）場合も、登録を送らずファイルを残すこと。
  // readFile をこのファイルに対してだけ失敗させるモックで再現している。
  it('does not enroll, nor replace its secret, when it cannot read it', async () => {
    const saved = 'k'.repeat(43);
    const actual = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    ).readFile;
    await withCoordinator(
      () => Response.json({ host: { id: 'host-1' }, secret: 'm'.repeat(43) }),
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
        const kept = JSON.stringify({ schemaVersion: 1, secret: saved });
        await fs.writeFile(files.enrolling, kept);
        vi.mocked(fs.readFile).mockImplementation(((file, ...rest) =>
          String(file) === files.enrolling
            ? Promise.reject(
                Object.assign(new Error('EIO: i/o error, read'), {
                  code: 'EIO',
                }),
              )
            : actual(file, ...rest)) as typeof fs.readFile);
        try {
          await expect(connect()).rejects.toThrow('EIO');
        } finally {
          vi.mocked(fs.readFile).mockImplementation(actual);
        }

        // An enrollment may have taken that secret: it stays, and the token
        // is unspent, so the same join can be retried.
        //
        // 日本語
        // 登録でそのシークレットが使われた可能性がある。そのため残しておき、トークンも未消費のままなので、
        // 同じ参加を再試行できる。
        expect(sent).toEqual([]);
        await expect(fs.readFile(files.enrolling, 'utf8')).resolves.toBe(kept);
      },
    );
  });

  // 【補足】登録完了後に自分の enrolling ファイルを消すとき、待っている間に同じ接続の別の登録が保存した
  // シークレット（other）なら消さずに残すこと（自分が保存したものだけを消す）。
  it('leaves a secret another enrollment of this connection saved meanwhile', async () => {
    const other = 'n'.repeat(43);
    await withCoordinator(
      async (secret) => {
        // Saved by another enrollment of this connection while this one
        // waited for its answer.
        //
        // 日本語
        // この登録が応答を待っている間に、同じ接続の別の登録が保存したもの。
        const files = hostFiles(
          process.env['QWEN_HOME']!,
          serverUrl,
          workspaceId,
          workspaceCwd,
        );
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: other }),
        );
        return Response.json({ host: { id: 'host-1' }, secret });
      },
      async (files) => {
        await connect();

        await expect(readJson(files.enrolling)).resolves.toEqual({
          schemaVersion: 1,
          secret: other,
        });
      },
    );
  });

  it.each([
    // A rerun of another command still finds its own token.
    // 日本語: 別のコマンドを再実行しても、自分のトークンを見つけられる。
    [
      'adds this command’s token beside another’s',
      [tokenHash('the-first-replace')],
      [tokenHash('the-first-replace'), tokenHash('join-token')],
    ],
    [
      'records this command’s token once',
      [tokenHash('join-token')],
      [tokenHash('join-token')],
    ],
    // At most what it reads back: the oldest goes.
    // 日本語: 最大でも読み戻せる件数まで。最も古いものが消える。
    [
      'keeps the latest eight tokens',
      Array.from({ length: 8 }, (_, i) => tokenHash(`command-${i}`)),
      [
        ...Array.from({ length: 7 }, (_, i) => tokenHash(`command-${i + 1}`)),
        tokenHash('join-token'),
      ],
    ],
  ])(
    // 【補足】保存済みシークレットを再送するとき、enrolling ファイルの tokenHashes にこのコマンドのトークンを
    // 追記すること（重複は 1 回だけ、最大 8 件で古いものから削除）。複数のコマンドが同じシークレットを
    // 再利用しても、それぞれの再実行が自分のトークンを見つけられるようにするため。
    '%s when it sends its saved secret again',
    async (_label, saved, expected) => {
      const kept = 'k'.repeat(43);
      await withCoordinator(
        () =>
          Response.json(
            { error: AGENT_HOST_ENROLLMENT_UNAVAILABLE },
            { status: 503 },
          ),
        async (files, sent) => {
          await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
          await fs.writeFile(
            files.enrolling,
            JSON.stringify({
              schemaVersion: 1,
              secret: kept,
              tokenHashes: saved,
            }),
          );

          await expect(connect()).rejects.toThrow(
            AGENT_HOST_ENROLLMENT_UNAVAILABLE,
          );
          await expect(readJson(files.enrolling)).resolves.toEqual({
            schemaVersion: 1,
            secret: kept,
            tokenHashes: expected,
          });

          // What it wrote, it reads back.
          // 日本語: 自分が書き込んだものは、自分で読み戻せる。
          await expect(connect()).rejects.toThrow(
            AGENT_HOST_ENROLLMENT_UNAVAILABLE,
          );
          expect(sent).toEqual([kept, kept]);
        },
      );
    },
  );

  // 【補足】登録は成功したが認証情報の保存（rename）がディスク満杯で失敗した場合、enrolling のシークレットを
  // 残すこと。コーディネーター側は登録済みなので、再試行で同じシークレットを再送して認証情報を得られる。
  it('keeps its saved secret when the credential cannot be saved after the enrollment', async () => {
    let failSave = true;
    await withCoordinator(
      (secret) => {
        if (failSave) {
          failSave = false;
          // The next rename is the credential's save, after this answer.
          // 日本語: この応答の後に来る次の rename が、認証情報の保存処理である。
          vi.mocked(fs.rename).mockRejectedValueOnce(
            Object.assign(new Error('ENOSPC: no space left on device'), {
              code: 'ENOSPC',
            }),
          );
        }
        return Response.json({ host: { id: 'host-1' }, secret });
      },
      async (files, sent) => {
        await expect(connect()).rejects.toThrow('ENOSPC');

        // The coordinator took the enrollment: the retry needs this secret.
        // 日本語: コーディネーターは登録を受理した。再試行にはこのシークレットが必要になる。
        await expect(fs.access(files.credential)).rejects.toThrow();
        await expect(readJson(files.enrolling)).resolves.toEqual({
          schemaVersion: 1,
          secret: sent[0],
          tokenHashes: [tokenHash('join-token')],
        });

        await connect();

        expect(sent).toEqual([sent[0], sent[0]]);
        await expect(readJson(files.credential)).resolves.toMatchObject({
          hostId: 'host-1',
          secret: sent[0],
        });
      },
    );
  });

  // 【補足】409 の後に新シークレットで送った Replace が、はっきりしない応答（503 混雑）しか得られなかった場合、
  // その新シークレットを enrolling に残すこと（Replace が実は成功していた可能性があるため）。
  it('keeps the new secret when a Replace retried after its 409 gets no definite answer', async () => {
    const stranded = 's'.repeat(43);
    await withCoordinator(
      (secret) =>
        secret === stranded
          ? Response.json(
              { error: AGENT_HOST_ALREADY_ENROLLED },
              { status: 409 },
            )
          : // Busy: the Replace may yet have gone through with this one. （混雑: この Replace がこのシークレットで成功している可能性もある）
            Response.json(
              { error: AGENT_HOST_ENROLLMENT_UNAVAILABLE },
              { status: 503 },
            ),
      async (files, sent) => {
        await fs.mkdir(path.dirname(files.enrolling), { recursive: true });
        await fs.writeFile(
          files.enrolling,
          JSON.stringify({ schemaVersion: 1, secret: stranded }),
        );

        await expect(connect()).rejects.toThrow(
          AGENT_HOST_ENROLLMENT_UNAVAILABLE,
        );

        expect(sent).toHaveLength(2);
        expect(sent[1]).not.toBe(stranded);
        await expect(readJson(files.enrolling)).resolves.toEqual({
          schemaVersion: 1,
          secret: sent[1],
          tokenHashes: [tokenHash('join-token')],
        });
      },
    );
  });

  // 【補足】登録後に enrolling ファイルを削除しようとしたが、別プロセスのロックで削除できなかった場合でも、
  // 新しい認証情報で接続を開始すること。残ったファイルは認証情報と同じシークレットなので再利用はされない。
  it('starts on its new credential when the saved secret cannot be dropped after it', async () => {
    let release: (() => Promise<void>) | undefined;
    await withCoordinator(
      async (secret) => {
        const files = hostFiles(
          process.env['QWEN_HOME']!,
          serverUrl,
          workspaceId,
          workspaceCwd,
        );
        // Another process holds the secret file's lock past its retries.
        // 日本語: 別のプロセスが、リトライ期間を過ぎてもシークレットファイルのロックを保持し続けている。
        release = await lockfile.lock(files.enrolling, { realpath: false });
        return Response.json({ host: { id: 'host-1' }, secret });
      },
      async (files, sent) => {
        try {
          await connect();

          await expect(readJson(files.credential)).resolves.toMatchObject({
            hostId: 'host-1',
            secret: sent[0],
          });
          // Left behind, it is not reused: the credential holds it.
          // 日本語: ファイルは残るが再利用はされない。認証情報がそのシークレットを持っているため。
          await expect(readJson(files.enrolling)).resolves.toMatchObject({
            secret: sent[0],
          });
        } finally {
          await release?.();
        }
      },
    );
  });
});

// 【補足】再参加時にコーディネーターが素の Bearer ゲート 401（'Unauthorized'。再起動中など）しか返さない場合、
// 取り消しとはみなさず、保存済み認証情報（旧ファイル名 <key>.json）を削除しないこと（PR #12582 の回帰テスト【推測】）。
it('retains a saved credential when rejoining sees only bare bearer 401s', async () => {
  const qwenDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pr12582-f1-'));
  const serverUrl = 'http://127.0.0.1:18582';
  const workspaceId = 'ws-test';
  const workspaceCwd = '/pr12582-test';
  const key = createHash('sha256')
    .update(`${serverUrl}\0${workspaceId}\0${workspaceCwd}`)
    .digest('hex');
  const file = path.join(qwenDir, 'agent-hosts', `${key}.json`);
  const credential = JSON.stringify({
    schemaVersion: 1,
    serverUrl,
    workspaceId,
    hostId: 'host-saved',
    secret: 'saved-test-secret',
  });
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, credential);
  const fetchMock = vi.fn(async () =>
    Response.json({ error: 'Unauthorized' }, { status: 401 }),
  );
  vi.stubEnv('QWEN_HOME', qwenDir);
  vi.stubGlobal('fetch', fetchMock);
  try {
    await expect(
      startAgentHostConnection({
        bridge: {} as AcpSessionBridge,
        serverUrl,
        workspaceId,
        workspaceCwd,
        enrollmentToken: 'the-original-ui-join-token',
      }),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalled();
    await expect(fs.readFile(file, 'utf8')).resolves.toBe(credential);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(qwenDir, { recursive: true, force: true });
  }
});

// 【補足】同じ cwd に旧形式（<key>.json）で保存された Host を、新しいトークンで明示的に置き換える流れ:
//   1. 旧認証情報のトークン付きハートビートが 409（置き換えが必要）→ replacement-token で再登録
//   2. 新しい認証情報を <key>.v2.json に保存し、旧ファイルは削除（移行）
//   3. pickup 時に別プロセスがさらに新しい認証情報（newer）を書き込み、その後 401（取り消し）が届く
//   4. 取り消し処理は、自分が持っていた認証情報でない newer を削除してはならない
// lockfile.lock をラップし、ロック解放時に「newer 書き込み後の後始末が終わった」ことを検知している。
it('re-enrolls a same-cwd saved Host for explicit replacement and protects its new credential from old revocation', async () => {
  const workspaceCwd = await fs.mkdtemp(
    path.join(os.tmpdir(), 'host-replacement-'),
  );
  const serverUrl = 'http://127.0.0.1:18584';
  const workspaceId = 'ws-replacement';
  const key = createHash('sha256')
    .update(`${serverUrl}\0${workspaceId}\0${workspaceCwd}`)
    .digest('hex');
  const file = path.join(workspaceCwd, 'agent-hosts', `${key}.json`);
  const currentFile = path.join(workspaceCwd, 'agent-hosts', `${key}.v2.json`);
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      serverUrl,
      workspaceId,
      hostId: 'old',
      secret: 'old-secret',
    }),
  );
  const bridge = {
    listWorkspaceSessions: () => [],
  } as unknown as AcpSessionBridge;
  let replacementEnrolled = false;
  let newerWritten = false;
  let cleanupDone = false;
  const lock = lockfile.lock;
  const lockSpy = vi
    .spyOn(lockfile, 'lock')
    .mockImplementation(async (filePath, options) => {
      const release = await lock(filePath, options);
      return async () => {
        await release();
        if (newerWritten) cleanupDone = true;
      };
    });
  vi.stubEnv('QWEN_HOME', workspaceCwd);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const input = init?.body
        ? (JSON.parse(init.body as string) as {
            enrollmentToken?: string;
            token?: string;
          })
        : {};
      if (url.endsWith('/old/heartbeat') && input.enrollmentToken) {
        return Response.json(
          { error: 'Agent Host replacement requires enrollment.' },
          { status: 409 },
        );
      }
      if (url.endsWith('/enroll')) {
        expect(input.token).toBe('replacement-token');
        replacementEnrolled = true;
        return Response.json({
          host: { id: 'replacement' },
          secret: 'replacement-secret',
        });
      }
      if (url.endsWith('/pickup')) {
        await fs.writeFile(
          currentFile,
          JSON.stringify({
            schemaVersion: 1,
            serverUrl,
            workspaceId,
            hostId: 'newer',
            secret: 'newer-secret',
          }),
        );
        newerWritten = true;
        return Response.json(
          { error: 'Invalid Agent Host credential.' },
          { status: 401 },
        );
      }
      // Simulate the legacy client's unconditional deletion after revocation.
      // 日本語: 旧クライアントが取り消し後に無条件で削除する挙動を模擬する。
      await fs.rm(file, { force: true });
      return Response.json({ host: { id: 'replacement' } });
    }),
  );
  try {
    await startAgentHostConnection({
      bridge,
      serverUrl,
      workspaceId,
      workspaceCwd,
      enrollmentToken: 'replacement-token',
    });
    await vi.waitFor(() => expect(newerWritten).toBe(true));
    await vi.waitFor(() => expect(cleanupDone).toBe(true));
    expect(await fs.readdir(path.dirname(file))).toEqual([`${key}.v2.json`]);
    expect(replacementEnrolled).toBe(true);
    expect(JSON.parse(await fs.readFile(currentFile, 'utf8'))).toMatchObject({
      hostId: 'newer',
      secret: 'newer-secret',
    });
  } finally {
    lockSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(workspaceCwd, { recursive: true, force: true });
  }
});

// 【補足】起動処理が旧い認証情報を読んだ後、ロックを取る前に別プロセスが置き換え（replacement）を完了させた場合。
// その後の 401（取り消し）で、置き換え後の新しい認証情報を消してはならないこと（旧形式・v2 形式の両方で確認）。
it.each(['legacy', 'v2'])(
  'preserves a replacement credential when a stale %s startup resumes',
  async (version) => {
    const workspaceCwd = await fs.mkdtemp(
      path.join(os.tmpdir(), 'host-stale-startup-'),
    );
    const serverUrl = 'http://127.0.0.1:18585';
    const workspaceId = 'ws-stale';
    const key = createHash('sha256')
      .update(`${serverUrl}\0${workspaceId}\0${workspaceCwd}`)
      .digest('hex');
    const directory = path.join(workspaceCwd, 'agent-hosts');
    await fs.mkdir(directory);
    const currentFile = path.join(directory, `${key}.v2.json`);
    const old = {
      schemaVersion: 1,
      serverUrl,
      workspaceId,
      hostId: 'old',
      secret: 'old-secret',
    };
    const replacement = {
      ...old,
      hostId: 'replacement',
      secret: 'replacement-secret',
    };
    await fs.writeFile(
      version === 'v2' ? currentFile : path.join(directory, `${key}.json`),
      JSON.stringify(old),
    );
    const lock = lockfile.lock;
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementationOnce(async (file, options) => {
        // The other process finishes replacement after this startup's read.
        // 日本語: この起動処理が読み込んだ後に、別プロセスが置き換えを完了させる。
        await fs.writeFile(currentFile, JSON.stringify(replacement));
        return lock(file, options);
      });
    vi.stubEnv('QWEN_HOME', workspaceCwd);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { error: 'Invalid Agent Host credential.' },
          { status: 401 },
        ),
      ),
    );
    try {
      await expect(
        startAgentHostConnection({
          bridge: {} as AcpSessionBridge,
          serverUrl,
          workspaceId,
          workspaceCwd,
        }),
      ).rejects.toThrow();
      expect(JSON.parse(await fs.readFile(currentFile, 'utf8'))).toEqual(
        replacement,
      );
    } finally {
      lockSpy.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await fs.rm(workspaceCwd, { recursive: true, force: true });
    }
  },
);

// 【補足】認証情報ファイルのロック（proper-lockfile）が途中で奪われた（compromised）場合、書き込み・削除の
// どちらの操作でも保存済み認証情報を変更せず、そのエラーで接続開始を失敗させること。ロックの所有権を失った
// 状態でファイルを触ると、別プロセスの書き込みを壊す恐れがあるため。release（解放）も呼ばない。
// write: 旧ファイル名からの移行書き込み、remove: 取り消し時の削除を想定【推測】。
it.each(['write', 'remove'] as const)(
  'preserves the saved credential when the %s lock is compromised',
  async (operation) => {
    const workspaceCwd = await fs.mkdtemp(
      path.join(os.tmpdir(), 'host-compromised-lock-'),
    );
    const serverUrl = 'http://127.0.0.1:18586';
    const workspaceId = 'ws-compromised';
    const key = createHash('sha256')
      .update(`${serverUrl}\0${workspaceId}\0${workspaceCwd}`)
      .digest('hex');
    const directory = path.join(workspaceCwd, 'agent-hosts');
    await fs.mkdir(directory);
    const file = path.join(
      directory,
      `${key}${operation === 'write' ? '' : '.v2'}.json`,
    );
    const credential = JSON.stringify({
      schemaVersion: 1,
      serverUrl,
      workspaceId,
      hostId: 'saved',
      secret: 'saved-secret',
    });
    await fs.writeFile(file, credential);
    const compromised = new Error('Credential lock ownership was lost.');
    const release = vi.fn().mockRejectedValue(new Error('ERELEASED'));
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementation(async (_file, options) => {
        options?.onCompromised?.(compromised);
        return release;
      });
    vi.stubEnv('QWEN_HOME', workspaceCwd);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { error: 'Invalid Agent Host credential.' },
          { status: 401 },
        ),
      ),
    );
    try {
      await expect(
        startAgentHostConnection({
          bridge: {} as AcpSessionBridge,
          serverUrl,
          workspaceId,
          workspaceCwd,
          ...(operation === 'remove' ? { enrollmentToken: 'token' } : {}),
        }),
      ).rejects.toBe(compromised);
      expect(await fs.readFile(file, 'utf8')).toBe(credential);
      expect(await fs.readdir(directory)).toEqual([path.basename(file)]);
      expect(release).not.toHaveBeenCalled();
    } finally {
      lockSpy.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await fs.rm(workspaceCwd, { recursive: true, force: true });
    }
  },
);

// 【補足】ここからはキャンセルと権限判定のテスト。PROMPT は共通の権限リクエスト（許可/拒否の 2 択）。
const PROMPT: SessionAgentPermissionPrompt = {
  requestId: 'perm-1',
  title: 'Bash: rm build',
  options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ],
};

/** An adapter that streams once, then waits for its turn to be aborted. （1 回だけイベントを送り、その後ターンが中断されるまで待つアダプター。中断時に order へ記録する） */
function adapterUntilAborted(order: string[]) {
  return {
    program: 'claude' as const,
    async runTurn(turn: AgentAdapterTurnInput) {
      turn.onEvent({ type: 'text_delta', text: 'working' });
      await new Promise<void>((resolve) =>
        turn.signal.addEventListener(
          'abort',
          () => {
            order.push('adapter aborted');
            resolve();
          },
          { once: true },
        ),
      );
      return { status: 'cancelled' as const, outputText: '' };
    },
  };
}

// 【補足】人がコーディネーター上で停止した run は、ハートビート応答のリース状態（cancelled）で Host に伝わる。
// そのとき、まずアダプターを中断し、次にリレーを閉じ（この順序）、結果は送らないこと。
// ハートビートは 5 秒間隔なので、タイムアウトを長め（テスト全体 15 秒）にしている。
it('stops a run the heartbeat reports cancelled: adapter first, then the relay, and no result', async () => {
  const order: string[] = [];
  const coordinator = fakeCoordinator([assignment('run-1')]);
  openRelay.mockReturnValue({
    url: 'http://127.0.0.1:1/agent-host-relay/runs/run-1/send',
    token: 'tok',
    close: () => order.push('relay closed'),
  });
  getAdapter.mockReturnValue(adapterUntilAborted(order));
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(coordinator.batches).toHaveLength(1));
    coordinator.state.cancelledLeases.add('run-1');
    // The next heartbeat (every 5 s) carries the cancellation.
    // 日本語: 次のハートビート（5 秒ごと）がキャンセルを運んでくる。
    await vi.waitFor(() => expect(order).toContain('relay closed'), {
      timeout: 8_000,
    });
    expect(order.slice(0, 2)).toEqual(['adapter aborted', 'relay closed']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(coordinator.results).toEqual([]);
  });
}, 15_000);

// 【補足】イベント送信が 409 cancelled で拒否された場合も、ハートビートを待たずにすぐ run を中断し、結果を送らないこと。
it('stops a run when events come back 409 cancelled', async () => {
  const order: string[] = [];
  const coordinator = fakeCoordinator([assignment('run-1')]);
  coordinator.state.cancelled = true;
  getAdapter.mockReturnValue(adapterUntilAborted(order));
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(order).toEqual(['adapter aborted']), {
      timeout: 5_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(coordinator.results).toEqual([]);
  });
});

// 【補足】アダプターの完了直後にキャンセルされ、結果送信が 409 cancelled で拒否された場合、その結果を破棄し
// 再送しないこと（2.5 秒待っても送信は 1 回のまま）。
it('discards a result the coordinator refuses as cancelled, without retrying', async () => {
  const coordinator = fakeCoordinator([assignment('run-1')]);
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn() {
      // Cancelled after the adapter already finished.
      // 日本語: アダプターが既に完了した後にキャンセルされた。
      coordinator.state.cancelled = true;
      return { status: 'completed', outputText: 'done' };
    },
  });
  await withHost(coordinator, async () => {
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(coordinator.results).toHaveLength(1);
  });
});

// 【補足】isCancellation(): 409 かつ本文に cancelled: true がある場合だけキャンセルとみなすこと。
it('recognizes the cancellation refusal', () => {
  expect(isCancellation({ status: 409, cancelled: true })).toBe(true);
  expect(isCancellation({ status: 409 })).toBe(false);
  expect(isCancellation(undefined)).toBe(false);
});

// 【補足】人の判定を待つ間は、判定用ロングポーリング（/decisions）だけで待ち、空のイベントバッチを送って
// ポーリングする（無駄な通信をする）ことはないこと。ロングポーリングには待っている権限（runId・attempt・
// requestId・使用済み判定 seen）が送られる。
it('waits on a person through one decisions long-poll, with no empty event batches', async () => {
  const coordinator = fakeCoordinator([assignment('run-1')]);
  let answer: string | undefined;
  getAdapter.mockReturnValue({
    program: 'claude',
    async runTurn(turn) {
      turn.onEvent({ type: 'permission_request', prompt: PROMPT });
      answer = await turn.awaitPermission(PROMPT);
      turn.onEvent({ type: 'permission_resolved', requestId: 'perm-1' });
      return { status: 'completed', outputText: answer };
    },
  });
  await withHost(coordinator, async () => {
    await vi.waitFor(() =>
      expect(coordinator.decisionPolls.length).toBeGreaterThan(0),
    );
    expect(coordinator.decisionPolls[0]!.awaiting).toEqual([
      { runId: 'run-1', attempt: 1, requestId: 'perm-1', seen: [] },
    ]);
    // Idle while the person decides: nothing is polled through events.
    // 日本語: 人が判断している間は待機し、イベント経由のポーリングは行わない。
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    coordinator.state.decisions = [
      { runId: 'run-1', attempt: 1, requestId: 'perm-1', optionId: 'allow' },
    ];
    await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
    expect(answer).toBe('allow');
    expect(
      coordinator.batches.filter((batch) => batch.events.length === 0),
    ).toEqual([]);
  });
});

it.each([
  // 【補足】同じ権限リクエストを再度待つ（bridge が 1 回目の回答を拒否した）場合、コーディネーターが再送し続ける
  // 1 回目の判定を再び渡さず、2 回目の新しい判定を渡すこと。判定 ID がある場合は 'id:<id>'、無い場合は
  // 回答内容 'option:<optionId>' を使用済み（seen）として記録し、次のポーリングで除外する。
  ['with decision ids', 'd1', 'd2'],
  ['without decision ids (keyed by the answer)', undefined, undefined],
])(
  'hands a re-armed wait the second answer, not the resent first one (%s)',
  async (_label, firstId, secondId) => {
    const coordinator = fakeCoordinator([assignment('run-1')]);
    const answers: string[] = [];
    getAdapter.mockReturnValue({
      program: 'claude',
      async runTurn(turn) {
        turn.onEvent({ type: 'permission_request', prompt: PROMPT });
        // The bridge refuses the first vote, so the adapter waits again.
        // 日本語: bridge が 1 回目の回答を拒否するので、アダプターは再び待つ。
        answers.push(await turn.awaitPermission(PROMPT));
        answers.push(await turn.awaitPermission(PROMPT));
        turn.onEvent({ type: 'permission_resolved', requestId: 'perm-1' });
        return { status: 'completed', outputText: answers.join(',') };
      },
    });
    const decision = (optionId: string, decisionId?: string) => ({
      runId: 'run-1',
      attempt: 1,
      requestId: 'perm-1',
      optionId,
      ...(decisionId ? { decisionId } : {}),
    });
    // Kept (and resent) until the coordinator sees permission_resolved.
    // 日本語: コーディネーターが permission_resolved を受け取るまで、判定は保持され（再送され）続ける。
    coordinator.state.decisions = [decision('allow', firstId)];
    await withHost(coordinator, async () => {
      await vi.waitFor(() => expect(answers).toEqual(['allow']));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(answers).toEqual(['allow']);
      // The second poll asks only for a decision it has not used.
      // 日本語: 2 回目のポーリングは、まだ使っていない判定だけを求める。
      expect(coordinator.decisionPolls.at(-1)!.awaiting[0]!.seen).toEqual([
        firstId ? `id:${firstId}` : 'option:allow',
      ]);
      // The person answers the re-armed request.
      // 日本語: 人が、再び待ち状態になったリクエストに回答する。
      coordinator.state.decisions = [decision('deny', secondId)];
      await vi.waitFor(() => expect(coordinator.results).toHaveLength(1));
      expect(answers).toEqual(['allow', 'deny']);
    });
  },
);

// 【補足】isAgentHostConnectionRunning(): 接続（サーバー URL・ワークスペース ID・cwd の組）が実行中かを返し、
// 停止後は false になること。
it('reports whether a connection is running', async () => {
  const coordinator = fakeCoordinator([]);
  await withHost(coordinator, async (workspaceCwd) => {
    const target = {
      serverUrl: 'http://127.0.0.1:18590',
      workspaceId: 'ws-test',
      workspaceCwd,
    };
    expect(isAgentHostConnectionRunning(target)).toBe(true);
    expect(
      isAgentHostConnectionRunning({ ...target, workspaceId: 'other' }),
    ).toBe(false);
    stopAgentHostConnection(target);
    expect(isAgentHostConnectionRunning(target)).toBe(false);
  });
});
