/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-monitor-runtime.ts の ManagedMonitorRuntime
// （Monitor（バックグラウンドで動き続ける監視プロセス）の status/stop 要求にワーカー側で応答する層）のテスト。
// 本物の子プロセスは起動せず、EventEmitter で作った偽の ChildProcess と、
// 出力保存先（sink/publisher）のテストダブルを ManagedMonitorRegistry に登録して検証する。
// 主な検証観点:
// 1. 決められた形以外の要求（不正な kind・余分なフィールド等）を拒否すること
// 2. 状態は「レジストリが物理的に把握している事実」だけを答えること（running / exited / unknown）
// 3. 終了を証明する証拠（exitCode/exitSignal）が無ければ「終了した」と主張せず unknown とすること
// 4. セッション（Session）をまたいで他人の Monitor を見たり止めたりできないこと

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import type {
  ChildRunExitEvidence,
  ManagedChildRunProcess,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { monitorUnitNameOf } from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import type {
  ManagedShellCapturePublisher,
  ManagedShellCaptureSink,
} from './managed-runtime-tool-executor.js';
import { ManagedMonitorRegistry } from './managed-monitor-registry.js';
import {
  ManagedMonitorError,
  ManagedMonitorRuntime,
} from './managed-monitor-runtime.js';

// 【補足】SESSION はランタイムのセッション ID、TARGET は対象 Monitor の操作 ID、
// UNIT はそこから導出される実行単位名（プロセスを識別する名前）。
const SESSION = 'runtime-session-1';
const TARGET = 'watch.call-1';
const UNIT = monitorUnitNameOf(TARGET);
const SCOPE = { tenantId: 'tenant', sessionId: 'session' };

// 【補足】runtime.control() に渡す要求（monitor-status / monitor-stop など）を組み立てるヘルパー。
// extra で任意のフィールドを足せる（不正形のテストに使う）。
function operation(kind: string, extra: Record<string, unknown> = {}) {
  return {
    kind,
    sessionKey: SCOPE,
    operationId: TARGET,
    targetOperationId: TARGET,
    ...extra,
  };
}

// 【補足】偽の子プロセス。EventEmitter を ChildProcess として扱い（型だけのキャスト）、
// stdout/stderr には既に終了済みの PassThrough ストリームを付ける。
// resume() で流しっぱなしにしておかないと、読み手のいないストリームが終了イベントを出さず
// レジストリ側の後始末が進まないため。
function fakeChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.resume();
  stderr.resume();
  stdout.end();
  stderr.end();
  child.stdout = stdout as ChildProcess['stdout'];
  child.stderr = stderr as ChildProcess['stderr'];
  return child;
}

// 【補足】偽の ManagedChildRunProcess（監視対象プロセスのハンドル）。
// - preExited: 最初から終了済みとして扱う証拠
// - terminateEvidence: terminate() 時に発火させる終了情報。null を渡すと
//   「停止を試みたが終了を証明できなかった」状況を再現する（exit を発火しない）
// - 'exit' イベントを受け取ると current に終了証拠を記録し、exited/evidence に反映される
// `get exited()` はゲッター（Java の getter メソッドに相当し、プロパティとして読める）。
function fakeWatch(
  spec: {
    unitName?: string;
    terminateEvidence?: ChildRunExitEvidence | null;
    preExited?: ChildRunExitEvidence | null;
  } = {},
): ManagedChildRunProcess {
  const child = fakeChild();
  let current = spec.preExited ?? null;
  child.on('exit', (code, signal) => {
    current = {
      exitCode: typeof code === 'number' ? code : null,
      exitSignal: typeof signal === 'string' ? signal : null,
    };
  });
  return {
    unitName: spec.unitName ?? UNIT,
    child,
    get exited() {
      return current !== null;
    },
    get evidence() {
      return current;
    },
    async terminate(): Promise<ChildRunExitEvidence | null> {
      if (current === null && spec.terminateEvidence !== null) {
        const next = spec.terminateEvidence ?? {
          exitCode: 0,
          exitSignal: null,
        };
        child.emit('exit', next.exitCode, next.exitSignal);
      }
      return current;
    },
    async settleOnEmpty(): Promise<ChildRunExitEvidence | null> {
      return current;
    },
  } as unknown as ManagedChildRunProcess;
}

// 【補足】出力の保存先（sink）と公開処理（publisher）のテストダブル。
// 本テストは出力内容ではなく状態応答を検証するので、ほぼ何もしない実装でよい。
// publisher.prepare/accept は呼ばれない想定なので、呼ばれたら 'unused' で失敗させて気付けるようにしている。
function doubles() {
  const sink: ManagedShellCaptureSink & { identity: unknown } = {
    identity: {
      tenantId: 'tenant',
      sessionId: 'session',
      turnId: 'turn',
      executionCallId: 'exec',
      callId: 'call',
      invocationDigest: 'sh',
      bindingGeneration: '1',
      captureId: 'capture-1',
      revision: 1,
    },
    async write() {},
    setStarted() {},
    setProcessResult() {},
    setStopRequested() {},
    failCapture() {},
    async finish() {},
    async finalize(
      executionStatus: ToolResultEnvelope['executionStatus'],
      responseParts: readonly unknown[],
    ): Promise<ToolResultEnvelope> {
      return { executionStatus, responseParts, capture: null };
    },
  };
  const publisher = {
    async prepare() {
      throw new Error('unused');
    },
    async finish() {},
    async accept() {
      throw new Error('unused');
    },
  };
  return {
    sink,
    publisher: publisher as unknown as ManagedShellCapturePublisher,
  };
}

// 【補足】偽プロセスとテストダブルをレジストリに登録し、プロセスと completion
// （監視が終わったときに解決する Promise）を返す。
// Parameters<typeof fakeWatch>[0] は「fakeWatch の第 1 引数の型」を取り出す TS のユーティリティ型。
function register(
  registry: ManagedMonitorRegistry,
  spec: Parameters<typeof fakeWatch>[0] & { sessionId?: string } = {},
) {
  const process = fakeWatch(spec);
  const stored = doubles();
  const completion = registry.register({
    unitName: spec.unitName ?? UNIT,
    sessionId: spec.sessionId ?? SESSION,
    process,
    sink: stored.sink as ManagedShellCaptureSink,
    publisher: stored.publisher,
    identity: stored.sink.identity as Parameters<
      typeof registry.register
    >[0]['identity'],
  });
  return { process, completion };
}

describe('ManagedMonitorRuntime', () => {
  // 【補足】空の operationId、未知の kind、余分なフィールド、必須項目の欠落、不完全な sessionKey を
  // すべて ManagedMonitorError で拒否することを検証する（閉じたスキーマ＝想定外の形を一切受け付けない）。
  it('refuses envelopes and kinds outside the closed shape', async () => {
    const runtime = new ManagedMonitorRuntime(new ManagedMonitorRegistry());
    for (const candidate of [
      { ...operation('monitor-status'), operationId: '' },
      { ...operation('monitor-status'), kind: 'monitor-erase' },
      { ...operation('monitor-status'), extra: true },
      { kind: 'monitor-status' },
      { ...operation('monitor-status'), sessionKey: { tenantId: 'tenant' } },
    ]) {
      await expect(runtime.control(SESSION, candidate)).rejects.toBeInstanceOf(
        ManagedMonitorError,
      );
    }
  });

  // 【補足】レジストリに登録されていない Monitor については推測で答えず unknown を返すことを検証する。
  it('answers unknown for a watch it does not hold physically', async () => {
    const runtime = new ManagedMonitorRuntime(new ManagedMonitorRegistry());
    expect(await runtime.control(SESSION, operation('monitor-status'))).toEqual(
      { operationId: TARGET, state: 'unknown' },
    );
  });

  // 【補足】実行中の Monitor は登録したセッションからの問い合わせにだけ running と答え、
  // 別セッションからは unknown に見えること（他セッションの存在すら漏らさない）を検証する。
  // hasHolds() は「そのセッションがまだ保持中の Monitor があるか」。
  it('answers running only for the registered Session scope', async () => {
    const registry = new ManagedMonitorRegistry();
    register(registry);
    const runtime = new ManagedMonitorRuntime(registry);
    expect(await runtime.control(SESSION, operation('monitor-status'))).toEqual(
      { operationId: TARGET, state: 'running', unitName: UNIT },
    );
    expect(
      await runtime.control('another-session', operation('monitor-status')),
    ).toEqual({ operationId: TARGET, state: 'unknown' });
    expect(registry.hasHolds(SESSION)).toBe(true);
  });

  // 【補足】プロセスが自然終了（exit code 7）した後は、保持している終了証拠をもとに exited を返す。
  // status を何度聞いても、終了済みに stop を送っても同じ答え（冪等）になること、
  // 保持（hold）が解放されていること、別セッションからは unknown であることを検証する。
  it('answers exited from evidence after a natural end, idempotently', async () => {
    const registry = new ManagedMonitorRegistry();
    const { process, completion } = register(registry);
    (process.child as EventEmitter).emit('exit', 7, null);
    await completion;
    const runtime = new ManagedMonitorRuntime(registry);
    const answered = {
      operationId: TARGET,
      state: 'exited',
      unitName: UNIT,
      evidence: { exitCode: 7, exitSignal: null },
    };
    expect(await runtime.control(SESSION, operation('monitor-status'))).toEqual(
      answered,
    );
    expect(registry.hasHolds(SESSION)).toBe(false);
    expect(await runtime.control(SESSION, operation('monitor-stop'))).toEqual(
      answered,
    );
    expect(
      await runtime.control('another-session', operation('monitor-status')),
    ).toEqual({ operationId: TARGET, state: 'unknown' });
  });

  // 【補足】monitor-stop の 2 パターンを検証する:
  // 1. proven: 停止後に終了証拠が得られた → exited を返し、保持も解放される
  // 2. unproven: 停止を試みても終了を証明できない（terminateEvidence: null）→ unknown を返し、
  //    まだ生きている可能性があるので保持を解放しない（プロセスの取りこぼし防止）
  it('stops with evidence, and keeps an unproven end unknown', async () => {
    const proven = new ManagedMonitorRegistry();
    const { completion } = register(proven, {
      terminateEvidence: { exitCode: 0, exitSignal: null },
    });
    const runtime = new ManagedMonitorRuntime(proven);
    expect(await runtime.control(SESSION, operation('monitor-stop'))).toEqual({
      operationId: TARGET,
      state: 'exited',
      unitName: UNIT,
      evidence: { exitCode: 0, exitSignal: null },
    });
    await completion;
    expect(proven.hasHolds(SESSION)).toBe(false);

    const unproven = new ManagedMonitorRegistry();
    register(unproven, { terminateEvidence: null });
    const second = new ManagedMonitorRuntime(unproven);
    expect(await second.control(SESSION, operation('monitor-stop'))).toEqual({
      operationId: TARGET,
      state: 'unknown',
    });
    expect(unproven.hasHolds(SESSION)).toBe(true);
  });

  // 【補足】exit イベントが引数なし（終了コードもシグナルも不明）で届いた場合、
  // 監視は終わる（保持は解放される）が、状態は exited と断定せず unknown のままであることを検証する。
  // fakeWatch ではなく、evidence が常に null のプロセスをその場で組み立てている。
  it('stay unknown when a natural end carried no evidence', async () => {
    const registry = new ManagedMonitorRegistry();
    const child = fakeChild();
    const stored = doubles();
    const evidence: ChildRunExitEvidence | null = null;
    const completion = registry.register({
      unitName: UNIT,
      sessionId: SESSION,
      process: {
        unitName: UNIT,
        child,
        get exited() {
          return evidence !== null;
        },
        get evidence() {
          return evidence;
        },
        async terminate() {
          return evidence;
        },
      } as unknown as ManagedChildRunProcess,
      sink: stored.sink as ManagedShellCaptureSink,
      publisher: stored.publisher,
      identity: stored.sink.identity as Parameters<
        typeof registry.register
      >[0]['identity'],
    });
    child.emit('exit');
    await completion;
    const runtime = new ManagedMonitorRuntime(registry);
    expect(await runtime.control(SESSION, operation('monitor-status'))).toEqual(
      { operationId: TARGET, state: 'unknown' },
    );
    expect(registry.hasHolds(SESSION)).toBe(false);
  });

  // 【補足】registry.stopSession(セッション, 猶予ms) が指定セッションの Monitor だけを停止し、
  // 他セッションの Monitor には触れないことを検証する。終了後は describeFinished() で
  // 終了証拠（receipt.evidence）を参照できる。other-session 側は終了を証明できない設定なので、
  // stopSession 後も保持が残る（＝勝手に「止まった」扱いにしない）。
  it('stopSession drains one Session and leaves another alone', async () => {
    const registry = new ManagedMonitorRegistry();
    const own = register(registry, { sessionId: SESSION });
    register(registry, {
      unitName: 'qwen-mon-other',
      sessionId: 'other-session',
      terminateEvidence: null,
    });
    await registry.stopSession(SESSION, 100);
    await own.completion;
    expect(registry.hasHolds(SESSION)).toBe(false);
    expect((await registry.describeFinished(UNIT))?.receipt.evidence).toEqual({
      exitCode: 0,
      exitSignal: null,
    });
    await registry.stopSession('other-session', 100);
    expect(registry.hasHolds('other-session')).toBe(true);
  });
});
