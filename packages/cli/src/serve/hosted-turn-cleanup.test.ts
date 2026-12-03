/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';
import { HostedMonitorSession } from './hosted-monitor-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
  hostedRuntimeSessionId,
} from './hosted-workspace-broker.js';
import {
  backgroundSuspensionCertificate,
  hasBlockingHostedCleanupDebt,
  hasHostedCleanupDebt,
  hasHostedCleanupDebtExcluding,
  oweHostedTurnCleanup,
  reconcileHostedTurnCleanup,
} from './hosted-turn-cleanup.js';

// 【補足】このファイルの役割: hosted-turn-cleanup.ts の「後片付け負債（cleanup debt）」処理のテスト。
// Hosted の Turn は外部 Runtime Broker のワークスペース（Runtime セッション）を使う。Turn 終了後は
// それを解放（release）する必要があり、まだ解放していない状態を `hosted.cleanup` イベント
// （state: 'owed' = 未解放 / 'confirmed' = 解放確認済み）としてジャーナルに残す。
// ただしバックグラウンドのシェルや Monitor（監視）がまだ動いていると、Broker は解放を
// 409 runtime_session_held（使用中）で断る。そのとき「本当に正当なバックグラウンド実行が
// 握っている（held）」と証明できる場合だけ、負債を「停止（suspension）を妨げないもの」と分類してよい。
// このテストは、その証明が厳密であること（他人の証拠・不完全な証拠・古い分類を流用しないこと）を検証する。

// 【補足】afterEach で、各テストが積んだ後片付け（一時ディレクトリ削除・セッションを閉じる）を
// 積んだ順の逆（LIFO）に実行する。セッションを閉じてからディレクトリを消すため。
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type BackgroundKind = 'shell' | 'monitor';

// 【補足】テスト環境を作るヘルパー。手順:
// 1. マネージドセッションを作り、入力を投入して Turn（promptId）を開始する
// 2. Broker（Runtime の貸し出し元への HTTP クライアント。実通信はしない）に binding/世代を設定し、
//    oweHostedTurnCleanup() でその Turn の後片付け負債（owed）を記録する
// 3. background(kind, over) で、バックグラウンドのシェル/Monitor の実行記録を作る。over で
//    Runtime セッション ID・ハーネスセッション ID・binding・世代・入力リソース種別を「他人のもの」に
//    変えたり、attach しない/intent を書かない、といった不完全な証拠を作れる
// 4. terminal() で Turn の終了（turn_result）を書き、reconcile() で負債の解消を試みる
//    （drain = true はサーバー停止時など、実際の解放が必須のモード）
// 5. reopen() はセッションを閉じて別ワーカーとして開き直す（メモリ上の状態を失った再起動の再現）
// debt() は最新の hosted.cleanup イベントを返す。
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'hosted-turn-cleanup-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const promptId = 'monitor:wake:cleanup';
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const options = {
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'session.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    activationLeaseDurationMs: 60_000,
  };
  let session = await openManagedSession({
    ...options,
    workerId: 'original',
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
  cleanups.push(() => session.close());
  const content = Buffer.from('[]');
  await session.authority.submitInput(
    {
      operation: 'submitInput',
      commandId: promptId,
      sessionKey,
      contentDigest: createHash('sha256').update(content).digest('hex'),
    },
    {
      inputId: promptId,
      turnId: promptId,
      source: 'test',
      contentRef: await resources.publish('managed-input', content),
      admissionRef: await resources.publish(
        'managed-admission',
        Buffer.from('{}'),
      ),
      deadline: null,
      wakeReason: 'input',
    },
  );
  await createManagedHarnessHandle(session).ensureRunnable();
  const brokerOptions = { baseUrl: 'http://127.0.0.1:1', token: 'test' };
  const broker = new HostedWorkspaceBroker(
    brokerOptions,
    sessionKey,
    hostedRuntimeSessionId(promptId),
  );
  broker.runtime = {
    bindingId: 'binding',
    generation: '7',
    workspaceGeneration: '3',
  };
  await oweHostedTurnCleanup(session, promptId, broker);
  const shells = new HostedChildRunSession(session, sessionKey);
  const monitors = new HostedMonitorSession(session, sessionKey);
  const debt = () =>
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .findLast((event) => event.kind === 'hosted.cleanup')!;
  let nextRun = 0;
  const background = async (
    kind: BackgroundKind,
    over: {
      runtimeSessionId?: string;
      harnessSessionId?: string;
      bindingId?: string;
      generation?: string;
      inputKind?: string;
      attached?: boolean;
      intent?: boolean;
    } = {},
  ) => {
    const id = `${kind}-${++nextRun}`;
    const args = {
      command: 'sleep 60',
      runtimeSessionId: broker.runtimeSessionId,
    };
    const inputRef = await resources.publish(
      over.inputKind ?? 'managed-tool-input',
      Buffer.from(
        JSON.stringify({
          harnessSessionId: over.harnessSessionId ?? sessionKey.sessionId,
          runtimeSessionId: over.runtimeSessionId ?? broker.runtimeSessionId,
          payloadJson: JSON.stringify({
            toolName: kind === 'shell' ? 'run_shell_command' : 'watch',
            input: args,
          }),
        }),
      ),
    );
    const definitionRef = await resources.publish(
      'managed-tool-definition',
      Buffer.from(JSON.stringify({ name: kind })),
    );
    if (over.intent !== false) {
      const activation = session.activation;
      await session.authority.appendExecutionEvent(
        {
          operation: 'toolIntent',
          commandId: `intent:${id}`,
          sessionKey,
          contentDigest: inputRef.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `intent:${id}`,
          sessionKey,
          kind: 'tool.intent',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            ...activation,
          },
          payload: {
            executionCallId: id,
            batchId: `batch:${id}`,
            ordinal: 0,
            toolDefinitionRef: definitionRef,
            argsRef: inputRef,
            outcomeSource: 'runtime',
          },
        }),
        { class: 'harness', activation },
      );
    }
    const runtime = {
      runtimeBindingId: over.bindingId ?? 'binding',
      generation: over.generation ?? '7',
    };
    if (kind === 'shell') {
      await shells.admit({
        shellId: id,
        ownerScopeId: sessionKey.sessionId,
        executionCallId: id,
        args,
      });
      await shells.dispatchStarted(id, runtime);
      if (over.attached !== false)
        await shells.attach(id, runtime, { executionCallId: id });
    } else {
      await monitors.admit({
        monitorId: id,
        ownerScopeId: sessionKey.sessionId,
        executionCallId: id,
        args,
        maxEvents: 100,
        idleTimeoutMs: 60_000,
        debounceMs: 1000,
      });
      await monitors.dispatchStarted(id, runtime);
      if (over.attached !== false)
        await monitors.attach(id, runtime, { executionCallId: id });
    }
    return id;
  };
  return {
    get session() {
      return session;
    },
    promptId,
    broker,
    brokerOptions,
    shells,
    monitors,
    background,
    debt,
    terminal: () =>
      session.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'turn_result',
        cwd: root,
        version: 'test',
        systemPayload: {
          promptId,
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.now(),
        },
      }),
    reconcile: (drain = false) =>
      reconcileHostedTurnCleanup(session, brokerOptions, undefined, drain),
    reopen: async () => {
      await session.close();
      session = await openManagedSession({
        ...options,
        workerId: 'replacement',
      });
    },
  };
}

// 【補足】Broker の release() を「409 runtime_session_held（バックグラウンド実行が使用中）」で
// 失敗させるスパイ。prototype を差し替えるので、テスト内で作られる全 Broker に効く。
function heldRelease() {
  return vi
    .spyOn(HostedWorkspaceBroker.prototype, 'release')
    .mockRejectedValue(
      new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
    );
}

// 【補足】Turn がまだ終わっていなければ、解放も分類も試みない（release を呼ばない）。負債は停止を妨げるまま。
it('does not release or classify background holds before the owning turn settles', async () => {
  const f = await fixture();
  await f.background('shell');
  const release = heldRelease();
  expect(await f.reconcile()).toEqual({
    states: new Map([[f.promptId, 'owed']]),
    held: new Map(),
  });
  expect(release).not.toHaveBeenCalled();
  expect(await hasBlockingHostedCleanupDebt(f.session)).toBe(true);
});

// 【補足】Turn 終了後、正当なバックグラウンド実行が握っている場合: release を 1 回試み、409 を受けて
// held に分類する。負債自体は owed のまま残し（confirmed にはしない）、この held 情報を渡せば
// 停止を妨げない扱いになる。判定ではジャーナルに何も書かず、release を再度呼ばないことも確認する。
it.each<BackgroundKind>(['shell', 'monitor'])(
  'retains a proved %s hold without confirming release',
  async (kind) => {
    const f = await fixture();
    await f.background(kind);
    await f.terminal();
    const release = heldRelease();
    const result = await f.reconcile();
    expect(release).toHaveBeenCalledExactlyOnceWith({
      bindingId: 'binding',
      generation: '7',
    });
    expect(result.states).toEqual(new Map([[f.promptId, 'owed']]));
    expect(result.held.get(f.promptId)).toEqual({
      cleanupId: f.debt().payload['cleanupId'],
      descriptorRef: f.debt().payload['descriptorRef'],
      runtimeSessionId: f.broker.runtimeSessionId,
    });
    expect(hasHostedCleanupDebt(f.session)).toBe(true);
    const sequence = f.session.authority.committedSequence;
    expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(
      false,
    );
    expect(f.session.authority.committedSequence).toBe(sequence);
    expect(release).toHaveBeenCalledTimes(1);
    expect(f.debt().payload['state']).toBe('owed');
  },
);

// 【補足】held の分類はその負債専用。別の Turn（other-prompt）の負債を、同じ分類で免除しないこと。
it('does not use a hold classification to exempt a different cleanup debt', async () => {
  const f = await fixture();
  await f.background('shell');
  await f.terminal();
  heldRelease();
  const result = await f.reconcile();
  expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(
    false,
  );
  const other = new HostedWorkspaceBroker(
    f.brokerOptions,
    f.session.authority.sessionHeader.sessionKey,
    'other-prompt',
  );
  other.runtime = f.broker.runtime;
  await oweHostedTurnCleanup(f.session, 'other-prompt', other);
  expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(true);
});

// 【補足】バックグラウンド実行の証拠が他人のもの（別の Runtime セッション / ハーネスセッション /
// binding / 世代）や不完全（入力リソース種別が違う・attach していない・tool.intent が無い）なら、
// held とは分類せず 409 エラーをそのまま投げ、負債は停止を妨げるまま残す。
it.each([
  { runtimeSessionId: 'other-runtime' },
  { harnessSessionId: 'other-harness' },
  { bindingId: 'other-binding' },
  { generation: '8' },
  { inputKind: 'managed-tool-args' },
  { attached: false },
  { intent: false },
])(
  'does not classify incomplete or foreign background evidence (%j)',
  async (over) => {
    const f = await fixture();
    await f.background('shell', over);
    await f.terminal();
    heldRelease();
    await expect(f.reconcile()).rejects.toMatchObject({
      status: 409,
      code: 'runtime_session_held',
    });
    expect(await hasBlockingHostedCleanupDebt(f.session)).toBe(true);
    expect(f.debt().payload['state']).toBe('owed');
  },
);

// 【補足】バックグラウンド実行が無い・既に終了した・状態不明（Runtime 喪失）の場合も held ではない。
// 「過去に実行があった」だけでは、今まさに握っている証明にならないため。
it.each(['none', 'exited', 'unknown'] as const)(
  'does not treat historical or unproven runs as held (%s)',
  async (state) => {
    const f = await fixture();
    if (state === 'exited') {
      const id = await f.background('shell');
      await f.shells.settleExited(id, { exitCode: 0, exitSignal: null });
    } else if (state === 'unknown') {
      const id = await f.background('monitor');
      await f.monitors.blockedRuntimeLost(id);
    }
    await f.terminal();
    heldRelease();
    await expect(f.reconcile()).rejects.toMatchObject({
      code: 'runtime_session_held',
    });
    expect(await hasBlockingHostedCleanupDebt(f.session)).toBe(true);
  },
);

// 【補足】同じ所有者の下に健全な実行と状態不明の実行が混在するなら、健全な方で隠さず held と認めない。
it('does not let a healthy run mask another unknown hold under the same owner', async () => {
  const f = await fixture();
  await f.background('shell');
  const monitorId = await f.background('monitor');
  await f.monitors.blockedRuntimeLost(monitorId);
  await f.terminal();
  heldRelease();
  await expect(f.reconcile()).rejects.toMatchObject({
    code: 'runtime_session_held',
  });
});

// 【補足】同じ所有者なのに binding や世代が食い違う実行があれば、証拠が矛盾しているので held と認めない。
it.each([{ bindingId: 'other-binding' }, { generation: '8' }])(
  'does not let a healthy run mask conflicting same-owner binding evidence (%j)',
  async (runtime) => {
    const f = await fixture();
    await f.background('shell');
    await f.background('monitor', runtime);
    await f.terminal();
    heldRelease();
    await expect(f.reconcile()).rejects.toMatchObject({
      code: 'runtime_session_held',
    });
    expect(await hasBlockingHostedCleanupDebt(f.session)).toBe(true);
  },
);

// 【補足】逆に、まったく別の所有者（別の Runtime セッション）の実行は無関係として無視し、
// 一致する健全な実行だけで held と分類できること。
it('does not let a different owner block a matching healthy hold', async () => {
  const f = await fixture();
  await f.background('shell');
  await f.background('monitor', {
    runtimeSessionId: 'other-runtime',
    bindingId: 'other-binding',
    generation: '8',
  });
  await f.terminal();
  heldRelease();
  const result = await f.reconcile();
  expect(result.held.size).toBe(1);
  expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(
    false,
  );
});

// 【補足】409 runtime_session_held 以外の失敗（別コード、別ステータス、ネットワーク断、
// 同じ値を持つだけの素のオブジェクト）は held と分類せず、元のエラーをそのまま投げる。
// 素のオブジェクトを拒否するのは、HostedWorkspaceBrokerRejection のインスタンスであることまで確認しているため。
it.each([
  new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
  new HostedWorkspaceBrokerRejection(503, 'runtime_session_held'),
  new Error('network disconnected'),
  { status: 409, code: 'runtime_session_held' },
])(
  'preserves release failures instead of classifying them as held (%s)',
  async (failure) => {
    const f = await fixture();
    await f.background('shell');
    await f.terminal();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockRejectedValue(
      failure,
    );
    await expect(f.reconcile()).rejects.toBe(failure);
    expect(f.debt().payload['state']).toBe('owed');
    expect(await hasBlockingHostedCleanupDebt(f.session)).toBe(true);
  },
);

// 【補足】drain（排出）モードでは held の分類は許されず、実際の解放が必須（drain: true で release）。
// 409 なら失敗し負債は owed のまま、再試行で release が成功して初めて confirmed になり負債が消える。
it('requires actual release on drain and confirms only its successful retry', async () => {
  const f = await fixture();
  await f.background('shell');
  await f.terminal();
  const release = heldRelease();
  await expect(f.reconcile(true)).rejects.toMatchObject({
    code: 'runtime_session_held',
  });
  expect(release).toHaveBeenLastCalledWith({
    bindingId: 'binding',
    generation: '7',
    drain: true,
  });
  expect(f.debt().payload['state']).toBe('owed');
  release.mockResolvedValue();
  expect(await f.reconcile(true)).toEqual({
    states: new Map([[f.promptId, 'confirmed']]),
    held: new Map(),
  });
  expect(hasHostedCleanupDebt(f.session)).toBe(false);
});

// 【補足】held の分類はメモリ上だけのもので、ジャーナルには残さない。再起動（reopen）後は分類が無いので
// 負債は停止を妨げる扱いに戻り、改めて reconcile() して証拠を確認し直して初めて免除される。
it('rebuilds hold classification after a cold read instead of trusting durable history alone', async () => {
  const f = await fixture();
  await f.background('shell');
  await f.terminal();
  heldRelease();
  expect((await f.reconcile()).held.size).toBe(1);
  await f.reopen();
  expect(await hasBlockingHostedCleanupDebt(f.session)).toBe(true);
  expect(await hasBlockingHostedCleanupDebt(f.session, new Map())).toBe(true);
  const result = await f.reconcile();
  expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(
    false,
  );
  expect(f.debt().payload['state']).toBe('owed');
});

// 【補足】分類後にバックグラウンド実行が終了または状態不明になったら、その分類は無効になり、
// 負債は再び停止を妨げる。判定のたびに最新の永続状態と突き合わせていることの確認。
it.each(['terminal', 'unknown'] as const)(
  'invalidates classification after its durable run becomes %s',
  async (state) => {
    const f = await fixture();
    const id = await f.background('monitor');
    await f.terminal();
    heldRelease();
    const result = await f.reconcile();
    expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(
      false,
    );
    if (state === 'unknown') await f.monitors.blockedRuntimeLost(id);
    else await f.monitors.settleQuiet(id, 'exited');
    expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(
      true,
    );
  },
);

// 【補足】負債の記述子（解放対象の binding など）が新しいイベントで差し替えられたら、
// 古い記述子に対する分類は無効になること。
it('invalidates classification when the latest cleanup descriptor changes', async () => {
  const f = await fixture();
  await f.background('shell');
  await f.terminal();
  heldRelease();
  const result = await f.reconcile();
  const event = f.debt();
  const ref = assertManagedSessionDurableRef(
    event.payload['descriptorRef'],
    'descriptor',
  );
  const descriptor = JSON.parse(
    (await f.session.resources.read(ref)).toString('utf8'),
  );
  const descriptorRef = await f.session.resources.publish(
    'hosted-turn-cleanup',
    Buffer.from(
      JSON.stringify({ ...descriptor, bindingId: 'replacement-binding' }),
    ),
  );
  const activation = f.session.activation;
  const eventId = randomUUID();
  await f.session.authority.appendExecutionEvent(
    {
      operation: 'changedCleanup',
      commandId: eventId,
      sessionKey: event.sessionKey,
      contentDigest: descriptorRef.digest,
    },
    (sequence) => ({
      ...event,
      sequence,
      eventId,
      payload: { ...event.payload, descriptorRef },
    }),
    { class: 'harness', activation },
  );
  expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(true);
});

// 【補足】証拠を読んでいる途中（入力リソースの読み出し中）に実行が終了して状態が動いた場合、
// その揺れた証拠では免除しない。release も追加で呼ばないこと。
it('rejects a moving evidence view without releasing or admitting through it', async () => {
  const f = await fixture();
  const id = await f.background('shell');
  await f.terminal();
  const release = heldRelease();
  const result = await f.reconcile();
  const read = f.session.resources.read.bind(f.session.resources);
  let changed = false;
  vi.spyOn(f.session.resources, 'read').mockImplementation(async (ref) => {
    const bytes = await read(ref);
    if (!changed && ref.kind === 'managed-tool-input') {
      changed = true;
      await f.shells.settleExited(id, { exitCode: 0, exitSignal: null });
    }
    return bytes;
  });
  expect(await hasBlockingHostedCleanupDebt(f.session, result.held)).toBe(true);
  expect(release).toHaveBeenCalledTimes(1);
});

// Phase 3b §4.8: only a verified background hold on a binding whose worker
// owns the observation pull may be exempted from suspension eligibility and
// certified at the seal. Everything else keeps the Session resident.
// Phase 3b §4.8: 観測 pull（バックグラウンド実行の出力取得）をワーカーが担う binding 上の、
// 検証済みのバックグラウンド保持だけが、停止（suspension）可否の判定から除外され、封印（seal）時に
// 証明（certify）される。それ以外はすべてセッションをメモリ上に常駐させたままにする。
// 【補足】backgroundSuspensionCertificate の第 2 引数は、観測 pull に対応した binding の集合
// （'<bindingId>@<世代>' 形式）。セッションを停止しても、ワーカー側が出力を受け持てるなら安全に停止できる。
it.each<BackgroundKind>(['shell', 'monitor'])(
  'certifies a proved %s hold on an observation-capable binding',
  async (kind) => {
    const f = await fixture();
    await f.background(kind);
    await f.terminal();
    expect(
      await backgroundSuspensionCertificate(f.session, new Set(['binding@7'])),
    ).toBe(true);
  },
);

// 【補足】世代が違う（binding@6）、または対応 binding の情報が無いなら、ワーカーが出力取得を
// 引き継いだ証明にならないので証明しない。
it('does not certify a hold whose worker never took over the capture', async () => {
  const f = await fixture();
  await f.background('shell');
  await f.terminal();
  expect(
    await backgroundSuspensionCertificate(f.session, new Set(['binding@6'])),
  ).toBe(false);
  expect(await backgroundSuspensionCertificate(f.session, undefined)).toBe(
    false,
  );
});

// 【補足】attach されていない（実行中と確認できない）実行は証明しない。
it('does not certify a run that is not running attached', async () => {
  const f = await fixture();
  await f.background('shell', { attached: false });
  await f.terminal();
  expect(
    await backgroundSuspensionCertificate(f.session, new Set(['binding@7'])),
  ).toBe(false);
});

// 【補足】未決着のバックグラウンド実行が 1 つも無いなら、証明すべきものが無いので false。
it('does not certify a Session with no unsettled background run', async () => {
  const f = await fixture();
  await f.terminal();
  expect(
    await backgroundSuspensionCertificate(f.session, new Set(['binding@7'])),
  ).toBe(false);
});

// 【補足】hasHostedCleanupDebtExcluding は、指定した（保留 park 中の）Turn の負債だけを除外して判定する。
// 自分の Turn を除けば負債なし、別の Turn を除いても自分の負債が残る。
it('exempts only the parked prompt from cleanup eligibility', async () => {
  const f = await fixture();
  expect(await hasHostedCleanupDebtExcluding(f.session, f.promptId)).toBe(
    false,
  );
  expect(await hasHostedCleanupDebtExcluding(f.session, 'another-prompt')).toBe(
    true,
  );
  expect(await hasHostedCleanupDebt(f.session)).toBe(true);
});

// 【補足】記述子を読んでいる最中に別 Turn の負債が新たにコミットされても、それを見落とさずに
// 「負債あり」と報告すること（読み取り開始時点のスナップショットだけで判断しない）。
it('reports debt committed while cleanup descriptors are read', async () => {
  const f = await fixture();
  const read = f.session.resources.read.bind(f.session.resources);
  let intercepted = false;
  vi.spyOn(f.session.resources, 'read').mockImplementation(async (ref) => {
    const bytes = await read(ref);
    if (!intercepted && ref.kind === 'hosted-turn-cleanup') {
      intercepted = true;
      const broker = new HostedWorkspaceBroker(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        f.session.authority.sessionHeader.sessionKey,
        hostedRuntimeSessionId('another-prompt'),
      );
      broker.runtime = {
        bindingId: 'binding',
        generation: '7',
        workspaceGeneration: '3',
      };
      await oweHostedTurnCleanup(f.session, 'another-prompt', broker);
    }
    return bytes;
  });
  expect(await hasHostedCleanupDebtExcluding(f.session, f.promptId)).toBe(true);
});
