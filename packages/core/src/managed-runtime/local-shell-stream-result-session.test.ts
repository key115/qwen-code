/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { LocalToolResultSegmentStore } from './local-managed-tool-result-store.js';
import { LocalShellStreamResultSession } from './local-shell-stream-result-session.js';

// monitor_run and the shell kind are enabled by the H3 enablement slice
// (#13856): this suite admits captures through the real gates, no lift.
//
// 日本語
// monitor_run と shell 種別は H3 有効化スライス（#13856）で有効になっている: このテストスイートは
// ゲートを解除せず、本物のゲートを通してキャプチャを受理する。
//
// 【補足】このファイルの役割: local-shell-stream-result-session.ts の LocalShellStreamResultSession
// （バックグラウンド Shell / Monitor の継続キャプチャの受理クラス）の prepare() を検証する。
// prepare() は、セッションに記録された拡張レコード（child_run または monitor_run）が「同じ実行呼び出しが
// 開始済み（dispatch_started）」であることを証明している場合にだけキャプチャを受け付ける。
// 本番での利用元は packages/cli/src/serve/hosted-shell-publisher.ts。
// 検証内容: shell の child_run と monitor_run の正常受理、子エージェント（child_agent）のレコードや
// 別ドメインのレコードでの拒否、レコード欠落・セッション不一致での拒否。

// 【補足】afterAll でまとめて削除する一時ディレクトリの集合（各テストが fixture() で 1 つずつ作る）。
const roots = new Set<string>();

afterAll(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
  roots.clear();
});

const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
};

// 【補足】UTF-8 文字列を資源として公開する小さなヘルパー。
function publish(
  store: LocalManagedSessionResourceStore,
  kind: string,
  body: string,
) {
  return store.publish(kind, Buffer.from(body, 'utf8'));
}

// 【補足】テストの土台: 書き込みリースを取得し、新規マネージドセッションを開き、セグメントストアを書き込み可能で
// 開いて、ハーネスを実行可能（ensureRunnable）にする。openManagedSession などは動的 import（await import(...)）で
// 必要になった時点で読み込んでいる。
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-stream-session-'));
  roots.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', 'session.jsonl');
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const lease = await LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId: sessionKey.sessionId,
    transcriptPath,
  });
  const store = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const { openManagedSession } = await import('./managed-session-assembly.js');
  const session = await openManagedSession({
    runtimeBaseDir,
    sessionId: sessionKey.sessionId,
    transcriptPath,
    sessionKey,
    cwd: root,
    version: 'test',
    workerId: 'worker-a',
    activationLeaseDurationMs: 60_000,
    lease,
    create: {
      definitionRef: await publish(store, 'managed-definition', '{}'),
      rootSnapshotRef: await publish(store, 'managed-root', '{}'),
      createdBy: 'test',
    },
  });
  const segments = await LocalToolResultSegmentStore.openWritable({
    lease,
    sessionKey,
  });
  const { createManagedHarnessHandle } = await import(
    './managed-harness-factory.js'
  );
  await createManagedHarnessHandle(session).ensureRunnable();
  return { session, sessionResources: store, segments, lease };
}

// 【補足】拡張レコードのコミット時に渡す書き込みクラス（信頼された入口からの書き込み）。
// command() は commitExtensionRecord 用のコマンド記述子を作る（contentDigest は 1 文字を 64 回繰り返した固定値）。
const TRUSTED = { class: 'trusted_entry' } as const;

function command(commandId: string, digest = 'd') {
  return {
    operation: 'commitExtensionRecord',
    commandId,
    sessionKey,
    contentDigest: digest.repeat(64),
  };
}

// 【補足】バックグラウンド Shell の child_run レコードを 2 段階でコミットする:
//   1. admitted / execution: 'intent'（受理済み・まだ起動していない）
//   2. running / execution: 'dispatch_started'（起動済み、ランタイムバインディング binding-1 世代 1）
// prepare() は 2 の状態（開始が証明済み）でなければキャプチャを受け付けない。
async function admitChildRun(
  fix: Awaited<ReturnType<typeof fixture>>,
  executionCallId: string,
): Promise<void> {
  const argsRef = await publish(
    fix.sessionResources,
    'managed-tool-args',
    '{"command":"yes"}',
  );
  const authority = fix.session.authority;
  await authority.commitExtensionRecord(
    command(`${executionCallId}:admit`),
    {
      domain: 'child_run',
      record: {
        kind: 'shell',
        shellId: executionCallId,
        ownerScopeId: sessionKey.sessionId,
        commandRef: argsRef,
        startReceiptRef: null,
        stopRequested: false,
        outputRef: null,
        stopReason: null,
        exitCode: null,
        exitSignal: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: null,
          executionCallId,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'intent',
          runtime: null,
          delivery: null,
        },
      },
    },
    TRUSTED,
  );
  await authority.commitExtensionRecord(
    command(`${executionCallId}:admit:2`),
    {
      domain: 'child_run',
      record: {
        kind: 'shell',
        shellId: executionCallId,
        ownerScopeId: sessionKey.sessionId,
        commandRef: argsRef,
        startReceiptRef: null,
        stopRequested: false,
        outputRef: null,
        stopReason: null,
        exitCode: null,
        exitSignal: null,
        run: {
          state: 'running',
          reason: null,
          definition: null,
          executionCallId,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'dispatch_started',
          runtime: { runtimeBindingId: 'binding-1', generation: '1' },
          delivery: null,
        },
      },
    },
    TRUSTED,
  );
}

// 【補足】prepare() に渡すキャプチャ要求の組み立て。capturePolicy は 'complete_required'、background は true
// でなければならない（そうでないと「別のセッションまたはバインディング」として拒否される）。
// reference.sessionId はランタイムセッション ID で、受理側の構築時引数 'runtime-a' と一致させている。
function captureBody(executionCallId: string) {
  return {
    tenantId: sessionKey.tenantId,
    sessionId: sessionKey.sessionId,
    turnId: 'turn',
    executionCallId,
    bindingGeneration: '1',
    capturePolicy: 'complete_required' as const,
    background: true,
  };
}

function requestFor(executionCallId: string) {
  return {
    reference: {
      sessionId: 'runtime-a',
      promptId: 'prompt',
      callId: 'worker-call',
      argsDigest: `sha256:${'a'.repeat(64)}`,
    },
    capture: captureBody(executionCallId),
  };
}

describe('LocalShellStreamResultSession record admission', () => {
  // 【補足】開始済みの shell 種別 child_run レコードがあれば、既定ドメイン（child_run）の受理側で
  // prepare() が成功し、identity に executionCallId と revision 1 が入ることを検証する（従来どおりの動作）。
  it('admits a shell capture from its child_run record as before', async () => {
    const fix = await fixture();
    await admitChildRun(fix, 'shell-1');
    const admission = new LocalShellStreamResultSession(
      fix.session,
      fix.segments,
      '1',
      async () => {},
      'runtime-a',
    );
    const prepared = await admission.prepare(requestFor('shell-1'));
    expect(prepared.identity).toMatchObject({
      executionCallId: 'shell-1',
      revision: 1,
    });
    await fix.segments.close();
    await fix.session.close();
  });

  // 【補足】受理側をドメイン 'monitor_run' 指定で構築すると、開始済みの monitor_run レコードを根拠に
  // Monitor の監視出力キャプチャを受理できることを検証する（第 6 引数 undefined は captureResources を既定値にする）。
  it('admits a monitor watch from its monitor_run record under the domain flag', async () => {
    const fix = await fixture();
    await admitMonitor(fix, 'monitor-1');
    const admission = new LocalShellStreamResultSession(
      fix.session,
      fix.segments,
      '1',
      async () => {},
      'runtime-a',
      undefined,
      'monitor_run',
    );
    const prepared = await admission.prepare(requestFor('monitor-1'));
    expect(prepared.identity.executionCallId).toBe('monitor-1');
    await fix.segments.close();
    await fix.session.close();
  });

  // 【補足】同じ child_run ドメイン・同じ呼び出し ID でも、子エージェント（kind: 'child_agent'）のレコードは
  // バックグラウンド Shell の開始証明にならず、「kind must be 'shell'」で拒否されることを検証する。
  // agent() は run 部分だけを差し替えられる子エージェントレコードのファクトリ。
  it('refuses a child agent record as a Background Shell start', async () => {
    const fix = await fixture();
    const inputRef = await publish(
      fix.sessionResources,
      'managed-input',
      '{"prompt":"audit"}',
    );
    const agent = (run: Record<string, unknown>) => ({
      kind: 'child_agent',
      childRunId: 'agent-1',
      ownerScopeId: sessionKey.sessionId,
      rootSessionId: sessionKey.sessionId,
      depth: 1,
      completion: 'sent',
      inputRef,
      workspaceMode: 'shared',
      workingDirectory: '.',
      childSessionId: null,
      predecessorChildRunId: null,
      resultVersion: 1,
      resultRef: null,
      terminalReceiptRef: null,
      stopReason: null,
      stopRequested: false,
      run: {
        state: 'admitted',
        reason: null,
        definition: {
          definitionId: 'agent-1',
          definitionRevision: 1,
          definitionDigest: 'f'.repeat(64),
        },
        executionCallId: 'agent-1',
        effectId: null,
        dispatchId: null,
        deliveryId: null,
        execution: 'intent',
        runtime: null,
        delivery: { target: 'session', state: 'planned' },
        ...run,
      },
    });
    const authority = fix.session.authority;
    await authority.commitExtensionRecord(
      command('agent-1:1'),
      { domain: 'child_run', record: agent({}) },
      TRUSTED,
    );
    await authority.commitExtensionRecord(
      command('agent-1:2'),
      {
        domain: 'child_run',
        record: agent({
          state: 'running',
          execution: 'dispatch_started',
          dispatchId: 'dispatch-1',
          runtime: { runtimeBindingId: 'binding-1', generation: '1' },
        }),
      },
      TRUSTED,
    );
    const admission = new LocalShellStreamResultSession(
      fix.session,
      fix.segments,
      '1',
      async () => {},
      'runtime-a',
    );
    // Same record domain and call id, but a child agent's run is not a
    // Background Shell's proven start.
    // レコードのドメインも呼び出し ID も同じだが、子エージェントの run はバックグラウンド Shell の
    // 証明済み開始ではない。
    await expect(admission.prepare(requestFor('agent-1'))).rejects.toThrow(
      "Child run kind must be 'shell' for this consumer",
    );
    await fix.segments.close();
    await fix.session.close();
  });

  // 【補足】開始済みの monitor_run レコードがあっても、受理側が既定の child_run ドメインで構築されていれば
  // child_run レコードが見つからず「record is missing」で拒否されることを検証する（ドメインの取り違え防止）。
  it('refuses a proven start in the wrong record domain', async () => {
    const fix = await fixture();
    await admitMonitor(fix, 'monitor-1');
    const admission = new LocalShellStreamResultSession(
      fix.session,
      fix.segments,
      '1',
      async () => {},
      'runtime-a',
    );
    await expect(admission.prepare(requestFor('monitor-1'))).rejects.toThrow(
      'Background Shell record is missing',
    );
    await fix.segments.close();
    await fix.session.close();
  });

  // 【補足】レコードが無い呼び出し ID は「record is missing」で、要求の sessionId がこのセッションと違う場合は
  // （レコード参照より前の検証で）「belongs to another Session or binding」で拒否されることを検証する。
  it('refuses a missing record and a mismatched binding', async () => {
    const fix = await fixture();
    const admission = new LocalShellStreamResultSession(
      fix.session,
      fix.segments,
      '1',
      async () => {},
      'runtime-a',
    );
    await expect(admission.prepare(requestFor('shell-0'))).rejects.toThrow(
      'Background Shell record is missing',
    );
    await expect(
      admission.prepare({
        reference: requestFor('shell-0').reference,
        capture: {
          ...captureBody('shell-0'),
          sessionId: 'another-session',
        },
      }),
    ).rejects.toThrow('belongs to another Session or binding');
    await fix.segments.close();
    await fix.session.close();
  });
});

// 【補足】Monitor の monitor_run レコードを 2 段階でコミットする（intent → dispatch_started）。
// 監視パラメータ（最大イベント数・アイドルタイムアウト・デバウンス）も併せて記録する。
// 関数宣言は巻き上げ（hoisting）されるので、describe より後ろに定義していても上のテストから呼べる。
async function admitMonitor(
  fix: Awaited<ReturnType<typeof fixture>>,
  monitorId: string,
): Promise<void> {
  const argsRef = await publish(
    fix.sessionResources,
    'managed-tool-args',
    '{"command":"du -sh ."}',
  );
  const authority = fix.session.authority;
  await authority.commitExtensionRecord(
    command(`${monitorId}:admit`),
    {
      domain: 'monitor_run',
      record: {
        monitorId,
        ownerScopeId: sessionKey.sessionId,
        commandRef: argsRef,
        maxEvents: 100,
        idleTimeoutMs: 60_000,
        debounceMs: 1_000,
        startReceiptRef: null,
        observationSequence: 0,
        lastObservationRef: null,
        notifiedThrough: 0,
        stopReason: null,
        outputRef: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: null,
          executionCallId: monitorId,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'intent',
          runtime: null,
          delivery: null,
        },
      },
    },
    TRUSTED,
  );
  await authority.commitExtensionRecord(
    command(`${monitorId}:dispatch`),
    {
      domain: 'monitor_run',
      record: {
        monitorId,
        ownerScopeId: sessionKey.sessionId,
        commandRef: argsRef,
        maxEvents: 100,
        idleTimeoutMs: 60_000,
        debounceMs: 1_000,
        startReceiptRef: null,
        observationSequence: 0,
        lastObservationRef: null,
        notifiedThrough: 0,
        stopReason: null,
        outputRef: null,
        run: {
          state: 'admitted',
          reason: null,
          definition: null,
          executionCallId: monitorId,
          effectId: null,
          dispatchId: null,
          deliveryId: null,
          execution: 'dispatch_started',
          runtime: { runtimeBindingId: 'binding-1', generation: '1' },
          delivery: null,
        },
      },
    },
    TRUSTED,
  );
}
