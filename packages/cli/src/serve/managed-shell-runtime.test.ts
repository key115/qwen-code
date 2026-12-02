/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-shell-runtime.ts の ManagedShellRuntime（バックグラウンドシェルの
// 状態照会 shell-status と終了 shell-terminate に応答するワーカー側実装）と、その土台である
// managed-background-shell-registry.ts の ManagedBackgroundShellRegistry の単体テスト。
// 中心となる設計原則は「証明できない終了は unknown と答え、終了したと主張しない」こと。
// 実プロセスの代わりに EventEmitter と PassThrough ストリームで作った偽の子プロセス（fakeChild）と、
// 何もしないキャプチャシンク/パブリッシャー（doubles）を使う。

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import type {
  ChildRunExitEvidence,
  ManagedChildRunProcess,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { shellUnitNameOf } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-protocol.js';
import type {
  ManagedShellCapturePublisher,
  ManagedShellCaptureSink,
} from './managed-runtime-tool-executor.js';
import { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';
import {
  ManagedShellError,
  ManagedShellRuntime,
} from './managed-shell-runtime.js';

// 【補足】テスト共通の定数。UNIT は操作 ID から導出されるユニット名（shellUnitNameOf）で、
// レジストリはこの名前でバックグラウンドシェルを識別する。
const SESSION = 'runtime-session-1';
const TARGET = 'abc.def-ghi';
const UNIT = shellUnitNameOf(TARGET);
const SCOPE = { tenantId: 'tenant', sessionId: 'session' };

// 【補足】shell 保守ルートに送る操作エンベロープ（kind = 'shell-status' / 'shell-terminate' 等）を作る。
function operation(kind: string, extra: Record<string, unknown> = {}) {
  return {
    kind,
    sessionKey: SCOPE,
    operationId: 'abc.def-ghi',
    targetOperationId: TARGET,
    ...extra,
  };
}

// 【補足】偽の ChildProcess。stdout/stderr は即座に終端（end）した PassThrough で、resume() により
// データを読み捨てる。'exit' イベントはテスト側から emit して終了を模擬する。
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

// 【補足】すでに終了済み（exited = true）で、終了証拠（exitCode/exitSignal）を常に返す監視対象プロセスの偽物。
// `as unknown as T` は互換性のない型への二段階キャスト（テスト用に必要なメンバーだけ実装しているため）。
function fakeProcess(evidence: ChildRunExitEvidence): ManagedChildRunProcess {
  return {
    unitName: UNIT,
    child: fakeChild(),
    get exited() {
      return true;
    },
    get evidence() {
      return evidence;
    },
    async terminate(): Promise<ChildRunExitEvidence | null> {
      return evidence;
    },
    async settleOnEmpty(): Promise<ChildRunExitEvidence | null> {
      return evidence;
    },
  } as unknown as ManagedChildRunProcess;
}

// 【補足】テストダブル（スタブ）の組を返す。sink は書き込み等を全て無視し、finalize は capture なしの
// 結果を返すだけ。publisher の prepare/accept はこのテストでは使われない想定なので例外を投げる。
function doubles() {
  const sink: ManagedShellCaptureSink & {
    identity: unknown;
  } = {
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

// 【補足】レジストリに監視対象プロセスを登録するヘルパー（既定は終了コード 0 の終了済みプロセス）。
function registerLive(
  registry: ManagedBackgroundShellRegistry,
  sessionId = SESSION,
  evidence: ChildRunExitEvidence = { exitCode: 0, exitSignal: null },
): ManagedChildRunProcess {
  const process = fakeProcess(evidence);
  const stored = doubles();
  registry.register({
    unitName: UNIT,
    sessionId,
    process,
    sink: stored.sink as ManagedShellCaptureSink,
    publisher: stored.publisher,
    identity: stored.sink.identity as Parameters<
      typeof registry.register
    >[0]['identity'],
  });
  return process;
}

describe('ManagedShellRuntime', () => {
  // 【補足】入力検証: 空の operationId、kind と操作の不一致、未知のキー（extra）、必須項目の欠落、
  // sessionKey の不完全さなど、閉じたキー集合（closed key set）から外れる入力はすべて
  // ManagedShellError で拒否されることを検証。
  it('refuses envelopes and operations outside the closed key set', async () => {
    const runtime = new ManagedShellRuntime(
      new ManagedBackgroundShellRegistry(),
    );
    for (const candidate of [
      { ...operation('shell-status'), operationId: '' },
      { ...operation('shell-status'), kind: 'shell-kill' },
      { ...operation('shell-status'), extra: true },
      { kind: 'shell-status' },
      { ...operation('shell-status'), sessionKey: { tenantId: 'tenant' } },
    ]) {
      await expect(runtime.control(SESSION, candidate)).rejects.toBeInstanceOf(
        ManagedShellError,
      );
    }
  });

  // 【補足】レジストリが物理的に把握していない対象への shell-status は unknown になる。
  it('answers unknown for anything it does not own physically', async () => {
    const runtime = new ManagedShellRuntime(
      new ManagedBackgroundShellRegistry(),
    );
    const view = await runtime.control(SESSION, operation('shell-status'));
    expect(view).toEqual({ operationId: 'abc.def-ghi', state: 'unknown' });
  });

  // 【補足】登録したセッションからの照会には running を返すが、別セッションからは unknown
  // （他セッションのシェルの存在を漏らさない）。
  it('answers running only for the registered Session scope', async () => {
    const registry = new ManagedBackgroundShellRegistry();
    registerLive(registry);
    const runtime = new ManagedShellRuntime(registry);
    expect(await runtime.control(SESSION, operation('shell-status'))).toEqual({
      operationId: 'abc.def-ghi',
      state: 'running',
      unitName: UNIT,
    });
    expect(
      await runtime.control('another-session', operation('shell-status')),
    ).toEqual({ operationId: 'abc.def-ghi', state: 'unknown' });
  });

  // 【補足】shell-terminate で終了証拠（exitCode 7）が得られれば exited とその証拠を返し、
  // セッションの保持（hold: Runtime を解放させないための参照）も外れることを検証。
  it('terminates with evidence and answers exited with it', async () => {
    const registry = new ManagedBackgroundShellRegistry();
    registerLive(registry, SESSION, { exitCode: 7, exitSignal: null });
    const runtime = new ManagedShellRuntime(registry);
    const view = await runtime.control(SESSION, operation('shell-terminate'));
    expect(view).toEqual({
      operationId: 'abc.def-ghi',
      state: 'exited',
      unitName: UNIT,
      evidence: { exitCode: 7, exitSignal: null },
    });
    expect(registry.hasHolds(SESSION)).toBe(false);
  });

  // 【補足】terminate が証拠を返せない（null）場合は exited と主張せず unknown を返し、
  // 保持も残したままにすることを検証。
  it('never claims an unproven end, and the hold survives it', async () => {
    const registry = new ManagedBackgroundShellRegistry();
    const stored = doubles();
    registry.register({
      unitName: UNIT,
      sessionId: SESSION,
      process: {
        unitName: UNIT,
        child: fakeChild(),
        exited: false,
        evidence: null,
        terminate: async () => null,
      } as unknown as ManagedChildRunProcess,
      sink: stored.sink as ManagedShellCaptureSink,
      publisher: stored.publisher,
      identity: stored.sink.identity as Parameters<
        typeof registry.register
      >[0]['identity'],
    });
    const runtime = new ManagedShellRuntime(registry);
    const view = await runtime.control(SESSION, operation('shell-terminate'));
    expect(view).toEqual({ operationId: 'abc.def-ghi', state: 'unknown' });
    // An unproven terminate refuses to settle: the hold is still there.
    // 証明できない terminate は確定を拒む。保持はまだ残っている。
    expect(registry.hasHolds(SESSION)).toBe(true);
  });

  // 【補足】stopSession(セッション, 猶予ミリ秒) は指定セッションのシェルだけを停止（drain）し、
  // 他セッションには影響しないこと、停止したシェルの受領記録（SIGTERM で終了）が残ることを検証。
  // 別セッション側は terminate が証拠を返さないため、自分の stopSession でも保持が残る。
  it('stopSession drains one Session and leaves another alone', async () => {
    const registry = new ManagedBackgroundShellRegistry(10);
    const stored = doubles();
    const otherStored = doubles();
    const targetChild = fakeChild();
    let targetEvidence: ChildRunExitEvidence | null = null;
    targetChild.on('exit', (code, signal) => {
      targetEvidence = {
        exitCode: typeof code === 'number' ? code : null,
        exitSignal: typeof signal === 'string' ? signal : null,
      };
    });
    const target = {
      unitName: 'qwen-bg-target',
      child: targetChild,
      get exited() {
        return targetEvidence !== null;
      },
      get evidence() {
        return targetEvidence;
      },
      async terminate(): Promise<ChildRunExitEvidence | null> {
        targetChild.emit('exit', null, 'SIGTERM');
        return targetEvidence;
      },
      async settleOnEmpty(): Promise<ChildRunExitEvidence | null> {
        return targetEvidence;
      },
    } as unknown as ManagedChildRunProcess;
    registry.register({
      unitName: 'qwen-bg-target',
      sessionId: SESSION,
      process: target,
      sink: stored.sink as ManagedShellCaptureSink,
      publisher: stored.publisher,
      identity: stored.sink.identity as Parameters<
        typeof registry.register
      >[0]['identity'],
    });
    registry.register({
      unitName: UNIT,
      sessionId: 'other-session',
      process: {
        unitName: UNIT,
        child: fakeChild(),
        exited: false,
        evidence: null,
        terminate: async () => null,
      } as unknown as ManagedChildRunProcess,
      sink: otherStored.sink as ManagedShellCaptureSink,
      publisher: otherStored.publisher,
      identity: otherStored.sink.identity as Parameters<
        typeof registry.register
      >[0]['identity'],
    });

    await registry.stopSession(SESSION, 100);
    expect(registry.hasHolds(SESSION)).toBe(false);
    expect(registry.hasHolds('other-session')).toBe(true);
    expect(
      (await registry.describeFinished('qwen-bg-target'))?.receipt.evidence,
    ).toEqual({ exitCode: null, exitSignal: 'SIGTERM' });

    // And the surviving entry answers only its own drain.
    // そして残ったエントリーは、自分自身の drain にだけ応答する。
    await registry.stopSession('other-session', 100);
    expect(registry.hasHolds('other-session')).toBe(true);
  });

  // 【補足】自然終了（register の戻り値 Promise が受領記録で解決）した後も、受領記録が保持されるため
  // shell-status / shell-terminate のどちらにも exited と証拠を返すことを検証（別セッションには unknown）。
  it('answers exited from the retained receipt after a natural end', async () => {
    const registry = new ManagedBackgroundShellRegistry();
    const process = fakeProcess({ exitCode: 3, exitSignal: null });
    const stored = doubles();
    const completion = registry.register({
      unitName: UNIT,
      sessionId: SESSION,
      process,
      sink: stored.sink as ManagedShellCaptureSink,
      publisher: stored.publisher,
      identity: stored.sink.identity as Parameters<
        typeof registry.register
      >[0]['identity'],
    });
    const receipt = await completion;
    expect(receipt.evidence).toEqual({ exitCode: 3, exitSignal: null });
    // The hold dropped with the end; the receipt stays answerable anyway.
    // 保持は終了とともに外れたが、受領記録はそれでも照会に答えられる。
    expect(registry.hasHolds(SESSION)).toBe(false);

    const runtime = new ManagedShellRuntime(registry);
    const exited = {
      operationId: 'abc.def-ghi',
      state: 'exited',
      unitName: UNIT,
      evidence: { exitCode: 3, exitSignal: null },
    };
    expect(await runtime.control(SESSION, operation('shell-status'))).toEqual(
      exited,
    );
    expect(
      await runtime.control(SESSION, operation('shell-terminate')),
    ).toEqual(exited);
    expect(
      await runtime.control('another-session', operation('shell-status')),
    ).toEqual({ operationId: 'abc.def-ghi', state: 'unknown' });
  });

  // 【補足】ルートプロセス（デーモンの親）が終了しても、同じユニット内に生きたメンバー（子孫プロセス）が
  // 残っていれば確定しないことを検証:
  //   1. settleOnEmpty() は membership Promise が解決される（drain() 呼び出し）まで待つ
  //   2. 'exit' 発火後 50ms 待っても保持は残り、受領記録は未作成
  //   3. drain() 後に初めて完了し、保持が外れ、受領記録が作られる
  it('supervises a natural end until its unit proves empty, never settling exited over live members', async () => {
    const registry = new ManagedBackgroundShellRegistry(10);
    const daemonChild = fakeChild();
    let evidence: ChildRunExitEvidence | null = null;
    daemonChild.on('exit', (code, signal) => {
      evidence = {
        exitCode: typeof code === 'number' ? code : null,
        exitSignal: typeof signal === 'string' ? signal : null,
      };
    });
    let drain: () => void = () => undefined;
    const membership = new Promise<void>((resolve) => {
      drain = resolve;
    });
    // The H7b/H5 shape: the root exits while the unit still holds members —
    // the settle waits for the drain, never claims exited over live members.
    // H7b/H5 の形: ユニットにまだメンバーが残っているのにルートが終了する。
    // 確定処理は drain を待ち、生きたメンバーがいるのに exited と主張することはない。
    const daemon = {
      unitName: 'qwen-bg-daemon',
      child: daemonChild,
      get exited() {
        return evidence !== null;
      },
      get evidence() {
        return evidence;
      },
      async terminate(): Promise<ChildRunExitEvidence | null> {
        return evidence;
      },
      async settleOnEmpty(): Promise<ChildRunExitEvidence | null> {
        await membership;
        return evidence;
      },
    } as unknown as ManagedChildRunProcess;
    const stored = doubles();
    const completion = registry.register({
      unitName: 'qwen-bg-daemon',
      sessionId: SESSION,
      process: daemon,
      sink: stored.sink as ManagedShellCaptureSink,
      publisher: stored.publisher,
      identity: stored.sink.identity as Parameters<
        typeof registry.register
      >[0]['identity'],
    });
    daemonChild.emit('exit', 0, null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The root's exit alone answered nothing: the hold and the record wait.
    // ルートの終了だけでは何も確定しない。保持も記録も待機したまま。
    expect(registry.hasHolds(SESSION)).toBe(true);
    expect(
      (await registry.describeFinished('qwen-bg-daemon'))?.receipt,
    ).toBeUndefined();
    drain();
    const finished = await completion;
    expect(finished.evidence).toEqual({ exitCode: 0, exitSignal: null });
    expect(registry.hasHolds(SESSION)).toBe(false);
    expect(
      (await registry.describeFinished('qwen-bg-daemon'))?.receipt.evidence,
    ).toEqual({ exitCode: 0, exitSignal: null });
  });

  // 【補足】終了はしたが保存できる証拠が無かった（evidence が null）場合、受領記録の証拠は null で、
  // shell-status は unknown のまま。ただしプロセス自体は終わったので保持は外れる。
  it('stays unknown when the end carried no evidence it could keep', async () => {
    const registry = new ManagedBackgroundShellRegistry();
    const child = fakeChild();
    const stored = doubles();
    const completion = registry.register({
      unitName: UNIT,
      sessionId: SESSION,
      process: {
        unitName: UNIT,
        child,
        exited: false,
        evidence: null,
        terminate: async () => null,
      } as unknown as ManagedChildRunProcess,
      sink: stored.sink as ManagedShellCaptureSink,
      publisher: stored.publisher,
      identity: stored.sink.identity as Parameters<
        typeof registry.register
      >[0]['identity'],
    });
    child.emit('exit');
    const receipt = await completion;
    expect(receipt.evidence).toBeNull();

    const runtime = new ManagedShellRuntime(registry);
    expect(await runtime.control(SESSION, operation('shell-status'))).toEqual({
      operationId: 'abc.def-ghi',
      state: 'unknown',
    });
    expect(registry.hasHolds(SESSION)).toBe(false);
  });
});
