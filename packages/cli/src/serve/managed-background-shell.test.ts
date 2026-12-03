/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import {
  registerSessionProjectDir,
  sessionIdContext,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import type {
  ChildRunExitEvidence,
  ManagedChildRunProcess,
  ManagedChildRunSupervisor,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { HookCommandIsolationUnavailableError } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-supervisor.js';
import { ManagedBackgroundShellRegistry } from './managed-background-shell-registry.js';
import {
  ManagedToolExecutor,
  type ManagedShellCapturePublisher,
  type ManagedShellCaptureSink,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';

// 【補足】このファイルの役割: managed runtime ワーカーの ManagedToolExecutor（managed-runtime-tool-executor.ts）が
// バックグラウンド Shell（is_background: true）と Monitor ウォッチ（is_monitor: true）を起動・追跡・停止する
// 経路の単体テスト。後半は ManagedBackgroundShellRegistry（managed-background-shell-registry.ts）を直接検証する。
// 本物のプロセスや cgroup は使わず、次の偽物で置き換える:
// - fakeChild / fakeProcess: スーパーバイザー（Linux cgroup v2 で子プロセスを隔離・管理する仕組み）が返す
//   プロセスの偽物。emitExit() で任意のタイミングで終了させられる。
// - fakeSink: 出力キャプチャのシンク（write / finish / finalize の呼び出しを記録するだけ）。
// - publisher: キャプチャを準備（prepare）・確定（finish）する相手の偽物。
// executeV3() の戻り値（view）は「ツール実行の記録（ジャーナル）」の状態で、バックグラウンド実行は
// 起動できた時点で settled（captureStatus: 'detached'）として即座に返り、プロセス本体は裏で走り続ける。
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'managed-background-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

// 【補足】ChildProcess の偽物。EventEmitter に stdout/stderr（PassThrough ストリーム）を付けたもの。
// 生成時に stdout へ 1 行書いておき、emitExit() でストリームを閉じて 'exit' を発火する。kill() も終了扱いにする。
function fakeChild(unitName: string): ChildProcess & {
  emitExit: (code: number | null, signal: string | null) => void;
} {
  const child = new EventEmitter() as ChildProcess & {
    emitExit: (code: number | null, signal: string | null) => void;
  };
  (child as unknown as { pid: number }).pid = 4242;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  child.stdout = stdout as ChildProcess['stdout'];
  child.stderr = stderr as ChildProcess['stderr'];
  stdout.resume();
  stderr.resume();
  stdout.write(`out:${unitName}\n`);
  stderr.write('');
  child.emitExit = (code, signal) => {
    stdout.end();
    stderr.end();
    child.emit('exit', code, signal ?? null);
  };
  child.kill = (signal) => {
    child.emitExit(null, typeof signal === 'string' ? signal : 'SIGKILL');
    return true;
  };
  return child;
}

// 【補足】スーパーバイザーが返す ManagedChildRunProcess の偽物。'exit' を受けて「終了の証拠（evidence:
// 終了コード / シグナル）」を記録する。terminate() は SIGTERM で終了させて証拠を返すが、
// proveTerminate: false のときは「止めたが終了を証明できない」（null）を返す。
function fakeProcess(
  unitName: string,
  options?: { readonly proveTerminate?: boolean },
): ManagedChildRunProcess {
  const child = fakeChild(unitName);
  let evidence: ChildRunExitEvidence | null = null;
  child.on('exit', (code, signal) => {
    evidence = {
      exitCode: typeof code === 'number' ? code : null,
      exitSignal: typeof signal === 'string' ? signal : null,
    };
  });
  const process = {
    unitName,
    child,
    get exited() {
      return evidence !== null;
    },
    get evidence() {
      return evidence;
    },
    async terminate(_graceMs: number): Promise<ChildRunExitEvidence | null> {
      if (evidence === null) {
        if (options?.proveTerminate === false) return null;
        child.emitExit(null, 'SIGTERM');
      }
      return evidence;
    },
    async settleOnEmpty(): Promise<ChildRunExitEvidence | null> {
      return evidence;
    },
  };
  return process as unknown as ManagedChildRunProcess;
}

// 【補足】キャプチャシンクの偽物の型。呼び出し内容（writes / finishes）と状態フラグを外から検査できるようにする。
interface FakeSink extends ManagedShellCaptureSink {
  readonly writes: Array<readonly [string, string]>;
  readonly finishes: Array<readonly [string, boolean]>;
  pid: number;
  started: boolean;
  failed: boolean;
  stopRequested: boolean;
}

function fakeSink(): FakeSink {
  const writes: Array<readonly [string, string]> = [];
  const finishes: Array<readonly [string, boolean]> = [];
  const sink = {
    writes,
    finishes,
    pid: 0,
    started: false,
    failed: false,
    stopRequested: false,
    async write(id: 'stdout' | 'stderr', chunk: Buffer) {
      writes.push([id, chunk.toString()]);
    },
    setStarted(pid: number) {
      sink.started = true;
      sink.pid = pid;
    },
    setProcessResult(_result: unknown) {},
    setStopRequested() {
      sink.stopRequested = true;
    },
    failCapture() {
      sink.failed = true;
    },
    async finish(id: 'stdout' | 'stderr', complete: boolean) {
      finishes.push([id, complete]);
    },
    async finalize(
      executionStatus: ToolResultEnvelope['executionStatus'],
      responseParts: readonly unknown[],
      error?: { readonly message: string },
    ): Promise<ToolResultEnvelope> {
      return {
        executionStatus,
        responseParts,
        ...(error ? { error } : {}),
        capture: {
          captureStatus: 'complete',
          captureReason: null,
          manifest: null,
          previewTruncated: false,
          deliveryStatus: 'pending',
        },
      } as ToolResultEnvelope;
    },
    identity: {
      captureId: 'capture-1',
      revision: 1,
    } as unknown as ToolResultExpectedIdentity,
  };
  return sink;
}

// 【補足】キャプチャの識別子（固定値）。`as ToolResultExpectedIdentity` は必要な項目だけ埋めた型アサーション。
const IDENTITY = {
  captureId: 'capture-1',
  revision: 1,
} as ToolResultExpectedIdentity;

// 【補足】テスト環境一式（rig）の型。executor がテスト対象、その他は検査用の偽物。
interface Rig {
  readonly executor: ManagedToolExecutor;
  readonly sink: FakeSink;
  readonly publisher: ManagedShellCapturePublisher & {
    readonly prepares: number;
    readonly preparedRequests: unknown[];
    readonly finished: ToolResultEnvelope[];
  };
  readonly supervisor: {
    start: ReturnType<typeof vi.fn>;
  };
  readonly process: ManagedChildRunProcess;
}

// 【補足】ManagedToolExecutor を偽物の依存で組み立てるヘルパー。
// - withSupervisor: false → スーパーバイザー無し（cgroup が委譲されていない Runtime を再現）
// - prepareRejects: true → publisher.prepare() が失敗（パブリッシャーのルートが消えた状態を再現）
// - sleepBlocked: true → ShellTool の「単独の sleep をフォアグラウンドで実行させない」検証を再現
// supervisor.start() は unitName が 'qwen-bg-call-1' のときだけ事前に作った process を返し、それ以外は新しい偽プロセスを返す。
function rig(
  options: {
    withSupervisor?: boolean;
    prepareRejects?: boolean;
    sleepBlocked?: boolean;
  } = {},
): Rig {
  const process = fakeProcess('qwen-bg-call-1');
  const sink = fakeSink();
  const publisher = {
    prepares: 0,
    preparedRequests: [] as unknown[],
    finished: [] as ToolResultEnvelope[],
    async prepare(request: unknown) {
      publisher.prepares += 1;
      publisher.preparedRequests.push(request);
      if (options.prepareRejects === true) {
        throw new Error('publisher route is gone');
      }
      return { identity: IDENTITY, sink, publisher: undefined };
    },
    async finish(_identity: unknown, envelope: ToolResultEnvelope) {
      publisher.finished.push(envelope);
    },
  };
  const supervisor = {
    start: vi.fn(
      (spec: { readonly unitName: string; readonly onOutput: unknown }) =>
        spec.unitName === 'qwen-bg-call-1'
          ? process
          : fakeProcess(spec.unitName),
    ),
  };
  const tool = {
    validateToolParams: (params: Record<string, unknown>) => {
      const command = params['command'];
      if (
        options.sleepBlocked === true &&
        typeof command === 'string' &&
        /^\s*sleep\s/.test(command)
      )
        return 'commands cannot run a standalone sleep as a foreground call';
      return null;
    },
  };
  const tools: ManagedToolSet = {
    sessionId: 'runtime-session-1',
    directory,
    tools: new Map([['run_shell_command', tool]]),
    admitsDirectory: (each: string) => each.startsWith(directory),
  } as unknown as ManagedToolSet;
  const executor = new ManagedToolExecutor(
    async () => tools,
    publisher as unknown as ManagedShellCapturePublisher,
    undefined,
    undefined,
    undefined,
    options.withSupervisor === false
      ? undefined
      : (supervisor as unknown as ManagedChildRunSupervisor),
  );
  return {
    executor,
    sink,
    publisher: publisher as unknown as Rig['publisher'],
    supervisor,
    process,
  };
}

// 【補足】既定の入力（バックグラウンド Shell）と、呼び出しの参照情報・キャプチャ要求。
// argsDigest は入力のダイジェストで、入力と一致しないと executor が拒否する（改ざん防止）。
const INPUT = { command: 'echo hi', is_background: true };
const REFERENCE = {
  sessionId: 'rs-1',
  promptId: 'prompt-1',
  callId: 'call-1',
  argsDigest: `sha256:${managedToolDigest(INPUT)}`,
};
const CAPTURE = {
  tenantId: 'tenant-1',
  sessionId: 'session-1',
  turnId: 'turn-1',
  executionCallId: 'exec-1',
  bindingGeneration: '1',
  capturePolicy: 'complete_required' as const,
};

// 【補足】executeV3() を呼ぶヘルパー。callId を変えると別のツール呼び出しとして扱われる。
function execute(
  ctx: Rig,
  input: Record<string, unknown> = INPUT,
  callId = 'call-1',
) {
  return ctx.executor.executeV3({
    reference: {
      ...REFERENCE,
      callId,
      argsDigest: `sha256:${managedToolDigest(input)}`,
    },
    capture: CAPTURE,
    toolName: 'run_shell_command',
    input,
  });
}

// 【補足】Monitor ウォッチ（is_monitor: true）: `tail -f` のような終わらないコマンドを裏で走らせ、
// 出力を監視してモデルに通知する機能。起動はバックグラウンド Shell と同じ仕組みで、unitName が 'qwen-mon-...' になる。
describe('managed v3 Monitor watch', () => {
  const MONITOR_INPUT = { command: 'tail -f build.log', is_monitor: true };

  // 【補足】起動したウォッチは即 settled（detached ハンドル）で返り、セッションごとの Monitor 数に数えられる
  // （セッションを「保持」＝ウォッチが生きている間はセッションを解放しない）。出力はそのままのバイト列でシンクに書かれる。
  it('settles a started watch with its detached handle and holds the Session', async () => {
    const ctx = rig();
    const view = await execute(ctx, MONITOR_INPUT);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'success',
        capture: { captureStatus: 'detached', manifest: null },
      },
    });
    expect(ctx.supervisor.start).toHaveBeenCalledWith(
      expect.objectContaining({ unitName: 'qwen-mon-call-1' }),
    );
    expect(ctx.publisher.preparedRequests[0]).toMatchObject({
      capture: { background: true, monitoring: true },
    });
    expect(
      (
        ctx.executor as unknown as {
          monitorRegistry: { countBySession(id: string): number };
        }
      ).monitorRegistry.countBySession('rs-1'),
    ).toBe(1);

    // Watch output lands on the open-ended capture byte for byte — never
    // rebuilt from lines (round-5 finding), and never line-split.
    // ウォッチの出力は終わりの無いキャプチャへバイト単位でそのまま書かれる — 行から再構成したり
    // （レビュー 5 回目の指摘）、行に分割したりはしない。
    const spec = ctx.supervisor.start.mock.calls[0]![0] as unknown as {
      onOutput: (stream: 'stdout' | 'stderr', chunk: Buffer) => unknown;
    };
    spec.onOutput('stdout', Buffer.from('size 1\nsize 2\ntail'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.sink.writes).toEqual([['stdout', 'size 1\nsize 2\ntail']]);
  });

  // 【補足】1 セッションで同時に動かせるウォッチは 4 つまで。5 つ目は not_started で拒否される。
  it('refuses a fifth live watch of one Session', async () => {
    const ctx = rig();
    await execute(ctx, MONITOR_INPUT, 'call-1');
    await execute(ctx, MONITOR_INPUT, 'call-2');
    await execute(ctx, MONITOR_INPUT, 'call-3');
    await execute(ctx, MONITOR_INPUT, 'call-4');
    const fifth = await execute(ctx, MONITOR_INPUT, 'call-5');
    expect(fifth).toMatchObject({
      result: {
        executionStatus: 'not_started',
        error: { message: 'Session already runs 4 Monitor watches.' },
      },
    });
  });

  // 【補足】通常の Shell では単独の `sleep` は拒否されるが、Monitor はまさに「長く待つ」ための仕組みなので許可される。
  it('admits an is_monitor long wait past the foreground sleep gate', async () => {
    const ctx = rig({ sleepBlocked: true });
    // Mirror the ShellTool foreground guard the wire shape cannot see: a
    // standalone sleep would be blocked as a foreground long wait, but the
    // monitor family exists so that wait is durable rather than refused.
    // ワイヤー形式からは見えない ShellTool のフォアグラウンド防御を再現する: 単独の sleep はフォアグラウンドの
    // 長い待機として拒否されるが、Monitor 系はその待機を拒否するのではなく永続化するために存在する。
    const sleepInput = { command: 'sleep 3600', is_monitor: true };
    const view = await ctx.executor.executeV3({
      reference: {
        ...REFERENCE,
        argsDigest: `sha256:${managedToolDigest(sleepInput)}`,
      },
      capture: CAPTURE,
      toolName: 'run_shell_command',
      input: sleepInput,
    });
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'success',
        capture: { captureStatus: 'detached', manifest: null },
      },
    });
    expect(ctx.supervisor.start).toHaveBeenCalledWith(
      expect.objectContaining({ unitName: 'qwen-mon-call-1' }),
    );
  });

  // 【補足】ワークスペース外のディレクトリ指定は、キャプチャを準備する前（prepares=0）に拒否する。
  it('refuses a workspace-foreign monitor directory before any capture exists', async () => {
    const ctx = rig();
    const view = await execute(ctx, {
      command: 'tail -f build.log',
      is_monitor: true,
      directory: '/tmp/elsewhere-qwen-watch',
    });
    expect(view).toMatchObject({
      result: {
        executionStatus: 'not_started',
        error: {
          message:
            "Directory '/tmp/elsewhere-qwen-watch' is not within any of the registered workspace directories.",
        },
      },
    });
    expect(ctx.publisher.prepares).toBe(0);
  });

  // 【補足】プロセス隔離に必要な cgroup v2 が委譲されていない（スーパーバイザー無し）Runtime ではウォッチを拒否する。
  it('refuses the watch when the Runtime owns no delegated cgroup', async () => {
    const ctx = rig({ withSupervisor: false });
    const view = await execute(ctx, MONITOR_INPUT);
    expect(view).toMatchObject({
      result: {
        executionStatus: 'not_started',
        error: {
          message:
            'Monitor watch requires a delegated Linux cgroup v2 root on this Runtime.',
        },
      },
    });
  });

  // 【補足】stderr も stdout と同様にバイト単位でキャプチャされる。
  it('captures the watch’s stderr byte for byte, like the Shell path', async () => {
    const ctx = rig();
    await execute(ctx, MONITOR_INPUT);
    const spec = ctx.supervisor.start.mock.calls[0]![0] as unknown as {
      onOutput: (stream: 'stdout' | 'stderr', chunk: Buffer) => unknown;
    };
    spec.onOutput('stdout', Buffer.from('size 42\n'));
    spec.onOutput('stderr', Buffer.from('du: cannot read\n'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.sink.writes).toEqual([
      ['stdout', 'size 42\n'],
      ['stderr', 'du: cannot read\n'],
    ]);
  });

  // 【補足】キャプチャの準備に失敗したら、受け入れを「保留（park）」のまま放置せず not_started で確定させる。
  // 保留のままだと、同じ呼び出しの再試行が何も起きないエントリーを待ち続けてしまう。
  it('settles the admission instead of parking it when the capture cannot be prepared', async () => {
    const ctx = rig({ prepareRejects: true });
    const view = await execute(ctx, MONITOR_INPUT);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: {
          message:
            'Monitor watch capture could not be prepared: publisher route is gone',
        },
      },
    });
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
    // The same call re-answers from the settled journal, never as a parked
    // 'prepared' entry waiting on nothing.
    // 同じ呼び出しには確定済みのジャーナルから答え直す。何も起きないのを待つ「prepared」状態の
    // エントリーとして返すことは決してない。
    const again = await execute(ctx, MONITOR_INPUT);
    expect(again.state).toBe('settled');
  });

  // 【補足】stopBackgroundSession()（セッション解放ルート）で生きているウォッチを停止・確定し、保持を解く。
  it('holds and drains a live watch on the release route', async () => {
    const ctx = rig();
    await execute(ctx, MONITOR_INPUT);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(true);
    await ctx.executor.stopBackgroundSession('rs-1');
    expect(ctx.publisher.finished).toHaveLength(1);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
  });

  // 【補足】ワーカー終了（close）時にも生きているウォッチを停止・確定する（取り残さない）。
  it('drains a live watch when the worker closes', async () => {
    const ctx = rig();
    await execute(ctx, MONITOR_INPUT);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(true);
    await ctx.executor.close();
    expect(ctx.publisher.finished).toHaveLength(1);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
  });
});

// 【補足】バックグラウンド Shell（is_background: true）の起動・受け入れ拒否・背圧・停止の検証。
describe('managed v3 background Shell', () => {
  // 【補足】Monitor 側と同じく、キャプチャ準備に失敗したら not_started で確定させる。
  it('settles the admission instead of parking it when the capture cannot be prepared', async () => {
    const ctx = rig({ prepareRejects: true });
    const view = await execute(ctx);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: {
          message:
            'Background Shell capture could not be prepared: publisher route is gone',
        },
      },
    });
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
    const again = await execute(ctx);
    expect(again.state).toBe('settled');
  });

  // 【補足】受け入れ処理の途中（prepare 直後）でワーカーが閉じ始めた場合も、not_started で確定させる。
  it('settles the start when the worker closes mid-admission', async () => {
    const ctx = rig();
    // The close lands between the entry gate and the admission recheck:
    // it must never park the entry either.
    // close は入口のゲートと受け入れの再確認の間に起きる: その場合もエントリーを保留にしてはならない。
    vi.spyOn(ctx.publisher, 'prepare').mockImplementationOnce(async () => {
      (ctx.executor as unknown as { closing: boolean }).closing = true;
      return { identity: IDENTITY, sink: ctx.sink, publisher: undefined };
    });
    const view = await execute(ctx);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: { message: 'Managed Runtime worker is no longer active.' },
      },
    });
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
  });

  // 【補足】背圧（backpressure）制御: シンクへの書き込みが追いつかず未処理が 16MiB 以上溜まったら stdout を pause し、
  // 4MiB 以下まで減ったら resume する（managed-runtime-tool-executor.ts の PAUSE / RESUME 定数）。
  // シンクの write を「resolve 関数を deferred に積むだけ」に差し替えて、書き込み完了のタイミングを手動で制御する。
  // 1MiB × 17 個で pause 1 回、12 個完了（残り 5MiB）ではまだ resume せず、全部完了で resume 1 回。
  it('slows the pipes while the bounded capture drains', async () => {
    const ctx = rig();
    const stdout = ctx.process.child.stdout!;
    const pauseSpy = vi.spyOn(stdout, 'pause');
    const resumeSpy = vi.spyOn(stdout, 'resume');
    pauseSpy.mockClear();
    resumeSpy.mockClear();

    const deferred: Array<() => void> = [];
    ctx.sink.write = async (id: 'stdout' | 'stderr', chunk: Buffer) => {
      ctx.sink.writes.push([id, chunk.toString()]);
      await new Promise<void>((resolve) => deferred.push(resolve));
    };
    await execute(ctx);

    const spec = ctx.supervisor.start.mock.calls[0]![0] as unknown as {
      onOutput: (stream: 'stdout' | 'stderr', chunk: Buffer) => unknown;
    };
    const oneMiB = Buffer.alloc(1024 * 1024, 0x61);
    for (let count = 0; count < 17; count++) spec.onOutput('stdout', oneMiB);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(deferred).toHaveLength(17);

    for (let drained = 0; drained < 12; drained++) deferred.shift()!();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    // 5 MiB still in flight: above the resume watermark.
    // まだ 5 MiB が処理中: 再開の基準値（4 MiB）より上。
    expect(resumeSpy).not.toHaveBeenCalled();
    while (deferred.length > 0) deferred.shift()!();
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(resumeSpy).toHaveBeenCalledTimes(1);
  });

  // 【補足】pause 中に何者か（起動プロセス終了時の flushStdio）がパイプを resume してしまっても、
  // 次のチャンクが届いた時点で pause をかけ直すことを確認。
  it('re-asserts the pause when a launcher-exit flush resumes the pipes', async () => {
    // flushStdio resumes the paused pipes when the launcher exits; a writer
    // that outlives its launcher would then balloon the queue, so the next
    // delivered chunk must re-assert the pause.
    // flushStdio は起動プロセス（launcher）の終了時に一時停止中のパイプを再開してしまう。launcher より長生きする
    // 書き込み側がいるとキューが膨れ上がるので、次に届いたチャンクで一時停止をかけ直さなければならない。
    const ctx = rig();
    const stdout = ctx.process.child.stdout!;
    const pauseSpy = vi.spyOn(stdout, 'pause');
    pauseSpy.mockClear();

    const deferred: Array<() => void> = [];
    ctx.sink.write = async (id: 'stdout' | 'stderr', chunk: Buffer) => {
      ctx.sink.writes.push([id, chunk.toString()]);
      await new Promise<void>((resolve) => deferred.push(resolve));
    };
    await execute(ctx);

    const spec = ctx.supervisor.start.mock.calls[0]![0] as unknown as {
      onOutput: (stream: 'stdout' | 'stderr', chunk: Buffer) => unknown;
    };
    const oneMiB = Buffer.alloc(1024 * 1024, 0x61);
    for (let count = 0; count < 17; count++) spec.onOutput('stdout', oneMiB);
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    // The launcher exits: its exit flush resumes the pipe underneath the
    // pause. The next delivered chunk must pause it again.
    // launcher が終了: その終了時フラッシュが pause の裏でパイプを再開する。次に届くチャンクで再び pause しなければならない。
    stdout.resume();
    expect(stdout.isPaused()).toBe(false);
    spec.onOutput('stdout', oneMiB);
    expect(pauseSpy).toHaveBeenCalledTimes(2);
    expect(stdout.isPaused()).toBe(true);

    while (deferred.length > 0) deferred.shift()!();
  });

  // 【補足】基本経路: 起動結果は即 settled（detached）で返る一方、プロセスが終了するまではセッションを保持する。
  // スーパーバイザーにはシェル実行ファイル + 引数 + 作業ディレクトリが渡され、出力はシンクへ流れる。
  // プロセス終了後、レジストリの receipt（受領記録）に終了の証拠が入り、ストリームが完了扱いで閉じられ、
  // publisher.finish で確定し、セッションの保持が解かれる。
  it('settles the start result and holds the Runtime until the process exits', async () => {
    const ctx = rig();
    const view = await execute(ctx);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'success',
        capture: { captureStatus: 'detached', manifest: null },
      },
    });
    expect(ctx.supervisor.start).toHaveBeenCalledWith(
      expect.objectContaining({
        unitName: 'qwen-bg-call-1',
        executable: getShellConfiguration().executable,
        args: [...getShellConfiguration().argsPrefix, 'echo hi'],
        cwd: directory,
      }),
    );
    expect(ctx.publisher.prepares).toBe(1);
    expect(ctx.publisher.preparedRequests[0]).toMatchObject({
      capture: { background: true },
    });
    expect(ctx.sink.pid).toBe(4242);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(true);

    // Every pipe chunk lands in the bounded capture sink.
    // パイプのチャンクはすべて上限付きキャプチャシンクに届く。
    const spec = ctx.supervisor.start.mock.calls[0]![0] as unknown as {
      onOutput: (stream: 'stdout' | 'stderr', chunk: Buffer) => unknown;
    };
    spec.onOutput('stdout', Buffer.from('hello bytes'));
    spec.onOutput('stderr', Buffer.from('warn'));
    expect(ctx.sink.writes).toEqual([
      ['stdout', 'hello bytes'],
      ['stderr', 'warn'],
    ]);

    (ctx.process.child as unknown as ReturnType<typeof fakeChild>).emitExit(
      0,
      null,
    );
    const receipt = await (
      ctx.executor as unknown as {
        backgroundRegistry: {
          receipt: (unitName: string) => Promise<{
            evidence: ChildRunExitEvidence | null;
            captureError: string | null;
          }>;
        };
      }
    ).backgroundRegistry.receipt('qwen-bg-call-1')!;
    expect(receipt).toMatchObject({
      evidence: { exitCode: 0, exitSignal: null },
      captureError: null,
    });
    expect(ctx.sink.finishes).toEqual([
      ['stdout', true],
      ['stderr', true],
    ]);
    expect(ctx.publisher.finished).toHaveLength(1);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
  });

  // 【補足】子プロセスに渡す環境変数（QWEN_CODE_SESSION_ID / QWEN_CODE_PROJECT_DIR）は、ツールセットの
  // sessionId（ワーカー内の複合キー）で引いた値になることを確認。
  it('spawns the background child with this Session’s own shell context', async () => {
    // The worker registers the tool set under its composite runtime
    // session key (managed-context-worker.ts: runtimeSessionKey), so the
    // spawn must resolve by tools.sessionId — resolving by the call's
    // raw reference.sessionId would pick that other registration, and a
    // lookup finding nothing would fall back to the worker's
    // first-session global slot.
    // ワーカーはツールセットを複合ランタイムセッションキー（managed-context-worker.ts の runtimeSessionKey）で
    // 登録するので、spawn は tools.sessionId で解決しなければならない — 呼び出しの生の reference.sessionId で
    // 解決すると別の登録を拾ってしまい、何も見つからなければワーカーの「最初のセッション」用グローバル枠に
    // フォールバックしてしまう。
    registerSessionProjectDir('runtime-session-1', '/proj/runtime-session-1');
    registerSessionProjectDir('rs-1', '/proj/rs-1');
    try {
      const ctx = rig();
      await execute(ctx);
      const env = (
        ctx.supervisor.start.mock.calls[0]![0] as unknown as {
          env: NodeJS.ProcessEnv;
        }
      ).env;
      expect(env['QWEN_CODE_SESSION_ID']).toBe('runtime-session-1');
      expect(env['QWEN_CODE_PROJECT_DIR']).toBe('/proj/runtime-session-1');
    } finally {
      unregisterSessionProjectDir('runtime-session-1');
      unregisterSessionProjectDir('rs-1');
    }
  });

  // 【補足】sessionIdContext（AsyncLocalStorage による「現在のセッション」の暗黙コンテキスト）が別セッションを
  // 指していても、呼び出し自身のセッションが優先されることを確認。
  it('prefers the call’s own session over an ambient context for the environment', async () => {
    registerSessionProjectDir('runtime-session-1', '/proj/runtime-session-1');
    registerSessionProjectDir('rs-ambient', '/proj/rs-ambient');
    try {
      const ctx = rig();
      await sessionIdContext.run('rs-ambient', () => execute(ctx));
      const env = (
        ctx.supervisor.start.mock.calls[0]![0] as unknown as {
          env: NodeJS.ProcessEnv;
        }
      ).env;
      expect(env['QWEN_CODE_SESSION_ID']).toBe('runtime-session-1');
      expect(env['QWEN_CODE_PROJECT_DIR']).toBe('/proj/runtime-session-1');
    } finally {
      unregisterSessionProjectDir('runtime-session-1');
      unregisterSessionProjectDir('rs-ambient');
    }
  });

  // 【補足】スーパーバイザーが隔離不可（HookCommandIsolationUnavailableError）を投げた場合、not_started として記録する。
  it('records an admission refusal when isolation is unavailable', async () => {
    const ctx = rig();
    ctx.supervisor.start.mockImplementation(() => {
      throw new HookCommandIsolationUnavailableError();
    });
    const view = await execute(ctx);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: {
          message:
            'Background Shell requires a delegated Linux cgroup v2 directory on this Runtime.',
        },
      },
    });
    expect(ctx.publisher.prepares).toBe(1);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
  });

  // 【補足】スーパーバイザー自体が無い場合は、キャプチャ準備前に拒否し、エラー種別 managed_isolation_root_missing を付ける。
  it('records an admission refusal when no supervisor is configured', async () => {
    const ctx = rig({ withSupervisor: false });
    const view = await execute(ctx);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: {
          message:
            'Background Shell requires a delegated Linux cgroup v2 root on this Runtime.',
          type: 'managed_isolation_root_missing',
        },
      },
    });
    expect(ctx.publisher.prepares).toBe(0);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
  });

  // 【補足】同名のユニットにまだプロセスが残っている場合（unit_not_empty）は、root 欠如とは別のエラー種別を付ける。
  it('records a distinct cause discriminator for a pre-existing non-empty unit', async () => {
    // One message and no code cannot tell a name collision from a broken
    // deployment: the recorded refusal carries the discriminator, so the
    // model and the task surface branch on what actually failed.
    // メッセージ 1 つでコードが無いと、名前の衝突なのか配備の不備なのか区別できない: 記録される拒否には
    // 判別子（type）が付くので、モデルやタスク画面は実際に何が失敗したかで分岐できる。
    const ctx = rig();
    ctx.supervisor.start.mockImplementation(() => {
      throw new HookCommandIsolationUnavailableError('unit_not_empty');
    });
    const view = await execute(ctx);
    expect(view).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: {
          message:
            'Background Shell requires a delegated Linux cgroup v2 directory: another unit still holds processes under that name on this Runtime.',
          type: 'managed_isolation_unit_not_empty',
        },
      },
    });
    expect(ctx.publisher.prepares).toBe(1);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
    const missing = rig({ withSupervisor: false });
    const missingView = await execute(missing);
    expect(missingView).toMatchObject({
      result: {
        error: { type: 'managed_isolation_root_missing' },
      },
    });
  });

  // 【補足】ワークスペース外のディレクトリでは、キャプチャ準備もプロセス起動もせずに拒否する。
  it('records an admission refusal for a directory outside the workspace', async () => {
    const ctx = rig();
    const view = await execute(ctx, {
      command: 'echo hi',
      is_background: true,
      directory: '/somewhere-else',
    });
    expect(view).toMatchObject({
      state: 'settled',
      result: { executionStatus: 'not_started', capture: null },
    });
    expect(ctx.publisher.prepares).toBe(0);
    expect(ctx.supervisor.start).not.toHaveBeenCalled();
  });

  // 【補足】1 セッションで同時に動かせるバックグラウンド Shell は 8 つまで。9 つ目は確定済みの拒否として記録する。
  it('refuses the ninth live background Shell as a committed quota refusal', async () => {
    const ctx = rig();
    for (let index = 0; index < 8; index++) {
      const view = await execute(ctx, INPUT, `call-bg-${index}`);
      expect(view.state).toBe('settled');
    }
    expect(ctx.publisher.prepares).toBe(8);
    const ninth = await execute(ctx, INPUT, 'call-bg-9');
    expect(ninth).toMatchObject({
      state: 'settled',
      result: {
        executionStatus: 'not_started',
        capture: null,
        error: { message: 'Session already runs 8 background Shells.' },
      },
    });
    expect(ctx.publisher.prepares).toBe(8);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(true);
  });

  // 【補足】同じ呼び出しの再実行（再試行）は 2 つ目のプロセスを起動せず、最初の結果を返す（冪等）。
  it('joins a repeated start call without a second process', async () => {
    const ctx = rig();
    const first = await execute(ctx);
    const again = await execute(ctx);
    expect(again.result).toEqual(first.result);
    expect(ctx.supervisor.start).toHaveBeenCalledTimes(1);
    expect(ctx.publisher.prepares).toBe(1);
  });

  // 【補足】起動ハンドルの確認応答（acknowledgeV3）は manifest: null と完全一致する場合のみ受け付け、
  // 別のマニフェストを持つ応答は「矛盾（conflicts）」として例外にする。
  it('acknowledges the start handle exactly with a null manifest', async () => {
    const ctx = rig();
    await execute(ctx);
    const accepted = ctx.executor.acknowledgeV3(REFERENCE, {
      executionCallId: 'exec-1',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    expect(accepted.state).toBe('settled');
    expect(() =>
      ctx.executor.acknowledgeV3(REFERENCE, {
        executionCallId: 'exec-1',
        manifest: {
          resourceId: 'other-manifest',
          kind: 'managed-tool-result-manifest',
          schemaVersion: 1,
          byteLength: 2,
          digest: 'f'.repeat(64),
        },
        deliveryStatus: 'blocked',
        historyRevision: null,
      }),
    ).toThrow(/conflicts/);
  });

  // 【補足】起動時に 'error' イベント（spawn 失敗）が来た場合、終了の証拠は無いがキャプチャエラーとして記録し、
  // セッションの保持を解く（永遠に待ち続けない）。
  it('drains a spawn-time process error instead of holding forever', async () => {
    const ctx = rig();
    await execute(ctx);
    const child = ctx.process.child as unknown as ReturnType<typeof fakeChild>;
    (child.stdout as unknown as PassThrough).end();
    (child.stderr as unknown as PassThrough).end();
    child.emit('error', new Error('spawn refused'));
    const receipt = await (
      ctx.executor as unknown as {
        backgroundRegistry: {
          receipt: (unitName: string) => Promise<{
            evidence: ChildRunExitEvidence | null;
            captureError: string | null;
          }>;
        };
      }
    ).backgroundRegistry.receipt('qwen-bg-call-1')!;
    expect(receipt).toMatchObject({
      evidence: null,
      captureError: 'spawn refused',
    });
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
  });

  // 【補足】ワーカー close 時は動いているプロセスを SIGTERM で止め、確定させ、保持を解く。
  // 停止が証明できたので sink.stopRequested（「外部から停止した」印）が付く。
  it('drains the registry on close and releases the hold', async () => {
    const ctx = rig();
    await execute(ctx);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(true);
    await ctx.executor.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.process.evidence).toEqual({
      exitCode: null,
      exitSignal: 'SIGTERM',
    });
    expect(ctx.publisher.finished).toHaveLength(1);
    expect(ctx.executor.hasActiveSession('rs-1')).toBe(false);
    // The proven platform stop marks the capture before it finalizes
    // (#13930 R1-15): deleting the terminate-side mark turns this red.
    // 証明されたプラットフォーム側の停止は、確定（finalize）の前にキャプチャへ印を付ける
    // （#13930 R1-15）: terminate 側の印付けを消すとこの検証が失敗する。
    expect(ctx.sink.stopRequested).toBe(true);
  });

  // 【補足】ここからはレジストリを直接使う。terminate が終了を証明できなかった場合は stopRequested の印を外す。
  // 後でプロセスが自然終了したとき、記録が「停止要求による終了」ではなく本当の終了（exit 0, success）になるため。
  // ManagedBackgroundShellRegistry(25) の 25 は EOF 待ちの猶予時間（ms、既定 5 秒）をテスト用に短縮したもの。
  it('unmarks the stop request when the stop proves nothing (#13930 R1-42)', async () => {
    // The supervisor's terminate can answer without proof — a run whose
    // unit the grace never empties survives the stop. The caller keeps
    // the hold, and when the run later ends on its own the record must
    // carry its real exit, not a requested stop nobody observed: without
    // the unmark the sink below ends up marked.
    // スーパーバイザーの terminate は証明なしに応答することがある — 猶予時間内にユニットが空にならない実行は、
    // 停止をくぐり抜けて生き残る。呼び出し側は保持を続け、後でその実行が自力で終わったときには、記録は誰も
    // 観測していない停止要求ではなく本当の終了を持たなければならない: 印の取り消しが無いと、下のシンクに
    // 印が付いたままになる。
    const process = fakeProcess('qwen-bg-survivor', {
      proveTerminate: false,
    });
    const sink = fakeSink();
    const publisher = {
      finished: [] as ToolResultEnvelope[],
      async finish(_identity: unknown, envelope: ToolResultEnvelope) {
        publisher.finished.push(envelope);
      },
    };
    const registry = new ManagedBackgroundShellRegistry(25);
    const receipt = registry.register({
      unitName: 'qwen-bg-survivor',
      sessionId: 'rs-1',
      process,
      sink,
      publisher: publisher as unknown as ManagedShellCapturePublisher,
      identity: IDENTITY,
    });
    expect(await registry.terminate('qwen-bg-survivor', 5_000)).toEqual({
      unitName: 'qwen-bg-survivor',
      evidence: null,
      captureError: null,
    });
    expect(registry.hasHolds('rs-1')).toBe(true);
    (
      process.child as unknown as ChildProcess & {
        emitExit: (code: number | null, signal: string | null) => void;
      }
    ).emitExit(0, null);
    expect((await receipt).evidence).toEqual({
      exitCode: 0,
      exitSignal: null,
    });
    expect(sink.stopRequested).toBe(false);
    expect(publisher.finished).toHaveLength(1);
    expect(publisher.finished[0].executionStatus).toBe('success');
  });

  // 【補足】同じユニットへの同時停止要求は、スーパーバイザーへの停止試行 1 回に統合され、全員が同じ結果を受け取る。
  // gate（手動で開く Promise）で terminate を止めておき、その間に 2 回 terminate を呼んで試行回数を数える。
  it('merges a concurrent stop into the unit\u2019s shared supervisor attempt (#14464 P2)', async () => {
    // Two callers stop the same unit at once. Under a per-call stop each
    // caller owns an independent supervisor attempt, and the unproven
    // one's unmark erases the marker the proven one needs to keep: with
    // the merge present there is exactly one shared attempt per unit, so
    // every caller settles on the same answer. Reverting this case to a
    // per-call terminate turns the supervisor-call count below red.
    // 2 つの呼び出し元が同じユニットを同時に停止する。呼び出しごとの停止だと各呼び出し元が独立した
    // スーパーバイザーの試行を持ち、証明できなかった側の印取り消しが、証明できた側が残すべき印を消してしまう:
    // 統合があればユニットごとに共有の試行がちょうど 1 つなので、全呼び出し元が同じ答えで確定する。
    // 呼び出しごとの terminate に戻すと、下のスーパーバイザー呼び出し回数の検証が失敗する。
    const child = fakeChild('qwen-bg-paired');
    let evidence: ChildRunExitEvidence | null = null;
    child.on('exit', (code, signal) => {
      evidence = {
        exitCode: typeof code === 'number' ? code : null,
        exitSignal: typeof signal === 'string' ? signal : null,
      };
    });
    let terminateCalls = 0;
    let releaseStop!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStop = () => resolve();
    });
    const process = {
      unitName: 'qwen-bg-paired',
      child,
      get exited() {
        return evidence !== null;
      },
      get evidence() {
        return evidence;
      },
      async terminate(): Promise<ChildRunExitEvidence | null> {
        terminateCalls += 1;
        await gate;
        if (evidence === null) child.emitExit(null, 'SIGTERM');
        return evidence;
      },
      async settleOnEmpty(): Promise<ChildRunExitEvidence | null> {
        return evidence;
      },
    } as unknown as ManagedChildRunProcess;
    const sink = fakeSink();
    const publisher = {
      finished: [] as ToolResultEnvelope[],
      async finish(_identity: unknown, envelope: ToolResultEnvelope) {
        publisher.finished.push(envelope);
      },
    };
    const registry = new ManagedBackgroundShellRegistry(25);
    const registered = registry.register({
      unitName: 'qwen-bg-paired',
      sessionId: 'rs-1',
      process,
      sink,
      publisher: publisher as unknown as ManagedShellCapturePublisher,
      identity: IDENTITY,
    });
    const first = registry.terminate('qwen-bg-paired', 5_000);
    const second = registry.terminate('qwen-bg-paired', 5_000);
    // One shared supervisor attempt, not two.
    // 共有のスーパーバイザー試行は 1 回だけで、2 回ではない。
    expect(terminateCalls).toBe(1);
    releaseStop();
    const [firstReceipt, secondReceipt] = await Promise.all([first, second]);
    expect(firstReceipt).toBe(secondReceipt);
    expect(firstReceipt).toBe(await registered);
    expect(secondReceipt?.evidence).toEqual({
      exitCode: null,
      exitSignal: 'SIGTERM',
    });
    // The proven stop keeps its marker.
    // 証明された停止は印を保持する。
    expect(sink.stopRequested).toBe(true);
    expect(publisher.finished).toHaveLength(1);
  });

  // 【補足】プロセス本体は終了したのに、孫プロセス（デーモン化したもの）がパイプを開いたままにしている場合、
  // EOF を永遠に待たず、猶予時間後にストリームを「不完全（finish(..., false)）」として打ち切り確定する。
  it('caps a pipe that a surviving descendant keeps open', async () => {
    // Evidence exists, but the pipes never end — inherited by a daemon.
    // 終了の証拠はあるが、パイプが終わらない — デーモンに引き継がれている。
    const process = fakeProcess('qwen-bg-capped');
    (process.child as unknown as EventEmitter).emit('exit', 0, null);
    const sink = fakeSink();
    const publisher = {
      finished: [] as ToolResultEnvelope[],
      async finish(_identity: unknown, envelope: ToolResultEnvelope) {
        publisher.finished.push(envelope);
      },
    };
    const registry = new ManagedBackgroundShellRegistry(25);
    const receipt = await registry.register({
      unitName: 'qwen-bg-capped',
      sessionId: 'rs-1',
      process,
      sink,
      publisher: publisher as unknown as ManagedShellCapturePublisher,
      identity: IDENTITY,
    });
    expect(receipt.evidence).toEqual({ exitCode: 0, exitSignal: null });
    expect(sink.finishes).toEqual([
      ['stdout', false],
      ['stderr', false],
    ]);
    expect(publisher.finished).toHaveLength(1);
    expect(registry.hasHolds('rs-1')).toBe(false);
    // A run that ends on its own is never marked — the reverse arm of the
    // drain-case marking (#13930 R1-15).
    // 自力で終わった実行には決して印が付かない — ドレイン時の印付け（#13930 R1-15）の逆側の確認。
    expect(sink.stopRequested).toBe(false);
  });
});
