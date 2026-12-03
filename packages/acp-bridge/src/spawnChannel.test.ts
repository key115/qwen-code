/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for `defaultSpawnChannelFactory`'s security-critical env
 * scrubbing (wenshao #4319 Critical fold-in). The wider 174-test
 * `httpAcpBridge.test.ts` suite uses mock channels and never spawns a
 * real child, so none of those tests exercise `defaultSpawnChannelFactory`
 * or `scrubChildEnv` directly. These tests close that gap.
 *
 * Why this matters: now that `defaultSpawnChannelFactory` is a public
 * export of `@qwen-code/acp-bridge`, channels (`packages/channels/base/
 * AcpBridge.ts`) and the VSCode IDE companion will consume it directly
 * and cannot rely on cli-package integration tests for env-scrubbing
 * guarantees. The scrubbing logic protects against:
 *
 *   - `QWEN_SERVER_TOKEN` (the daemon's own bearer token) leaking into
 *     the spawned agent's environment, where prompt-injection could
 *     turn the agent into an authenticated client of its own daemon.
 *   - `QWEN_CODE_SIMPLE` leaking from the daemon/IDE process into
 *     per-session ACP children, where it would silently suppress skills.
 *   - An `overrides` map smuggling a scrubbed key BACK into the child
 *     env (defense-in-depth — operators / embedders can pass overrides,
 *     but the denylist still wins).
 *   - An `overrides` map with `undefined` value silently failing to
 *     delete a stale inherited var (PR 14 fix #4247 wenshao R5 —
 *     the `run-qwen-serve.ts:216` use case).
 *
 * Each branch listed below is now regression-guarded by an assertion.
 *
 * 日本語
 * `defaultSpawnChannelFactory` の、セキュリティ上重要な環境変数の除去（scrub）に対する単体テスト
 * （wenshao による #4319 の Critical 指摘の取り込み）。より大きな 174 件のテストを持つ
 * `httpAcpBridge.test.ts` はモックのチャネルを使い実際の子プロセスを起動しないため、
 * `defaultSpawnChannelFactory` や `scrubChildEnv` を直接検証するテストが無かった。ここでその穴を塞ぐ。
 *
 * なぜ重要か: `defaultSpawnChannelFactory` は `@qwen-code/acp-bridge` の公開 export になったので、
 * channels（`packages/channels/base/AcpBridge.ts`）や VSCode IDE コンパニオンがこれを直接使い、
 * 環境変数除去の保証を cli パッケージの統合テストに頼れない。除去ロジックは次を防ぐ:
 *
 *   - `QWEN_SERVER_TOKEN`（デーモン自身の Bearer トークン）が起動したエージェントの環境へ漏れること。
 *     漏れるとプロンプトインジェクションでエージェントを自分のデーモンの認証済みクライアントに
 *     仕立てられてしまう。
 *   - `QWEN_CODE_SIMPLE` がデーモン/IDE プロセスからセッションごとの ACP 子プロセスへ漏れること。
 *     漏れるとスキルが黙って無効化される。
 *   - `overrides` マップで除去済みのキーを子の環境へ「こっそり戻す」こと（多層防御 — 運用者や
 *     埋め込み側は overrides を渡せるが、それでも拒否リストが優先される）。
 *   - `overrides` マップの値が `undefined` のとき、継承した古い変数の削除が黙って失敗すること
 *     （PR 14 の修正 #4247 wenshao R5 — `run-qwen-serve.ts:216` のユースケース）。
 *
 * 上に挙げた各分岐は、それぞれアサーションで回帰が防がれている。
 * 【補足】このファイルの役割: packages/acp-bridge/src/spawnChannel.ts の単体テスト。上記の環境変数ポリシーに加え、
 * - 子プロセス起動オプション（detached / windowsHide / 引数 / sourceEnv）とプロセスツリー所有での登録
 * - NDJSON 流量ガード（pipeLimits: フレーム上限・キュー上限・準備済みレスポンス予算）違反時の子の終了
 * - 起動中の AbortSignal による強制終了、spawn エラー時の exited の決着
 * - 子ヒープポリシー（child-heap-policy.ts の off/observe/admit/enforce）による同時起動数制御と
 *   アイドル子プロセスの回収（reclaimIdleChild）、予約（ProcessRegistry）のリーク防止
 * - stderr 転送（createStderrForwarder）の行分割・切り詰め・資格情報の伏せ字化
 * - getAcpMemoryArgs() の Node ヒープ引数
 * を検証する。実際の子プロセスは起動せず、node:child_process をモックして偽の ChildProcess を返す。
 */

import { makeBridge } from './internal/testUtils.js';
import type { ChannelFactoryStartupContext } from './channel.js';
import { AcpChildCapacityExceededError } from './bridgeErrors.js';
import { EventEmitter, getEventListeners } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { ClientSideConnection } from '@agentclientprotocol/sdk';
import { ProcessRegistry } from './process-registry.js';
import { createChildHeapPolicy } from './child-heap-policy.js';
import { resolveDaemonMemoryBudget } from './daemon-memory-budget.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() のファクトリーはファイル先頭へ巻き上げ（hoist）られて import より先に実行されるため、
// そこで使うモック関数も vi.hoisted() で先に作っておく必要がある。
// spawn: 子プロセス起動、execFile / spawnSync: プロセスツリー終了時の `ps` 等によるプロセス表取得。
const { mockExecFile, mockSpawn, mockSpawnSync } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockSpawn: vi.fn(),
  mockSpawnSync: vi.fn(),
}));
// 【補足】node:child_process を部分モックする。importOriginal() で本物を取り込み、3 関数だけ差し替える。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mockExecFile,
    spawn: mockSpawn,
    spawnSync: mockSpawnSync,
  };
});

import {
  DAEMON_ACP_NDJSON_LIMITS,
  createSpawnChannelFactory,
  createStderrForwarder,
  getAcpMemoryArgs,
  scrubChildEnv,
} from './spawnChannel.js';
import { DAEMON_ACP_NDJSON_LIMITS as LEAF_DAEMON_ACP_NDJSON_LIMITS } from './ndJsonStream.js';

// 【補足】偽の ChildProcess を作る。EventEmitter に stdin/stdout/stderr（PassThrough = 書いた内容が
// そのまま読める双方向ストリーム）、pid、kill を付けたもの。kill() が呼ばれると即 'exit' を発火し、
// 実プロセスの終了を模擬する。`as unknown as ChildProcess` は型を強制変換する二段キャスト。
function createFakeChildProcess(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 12345,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
  child.kill.mockImplementation((signal?: NodeJS.Signals | number) => {
    const signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
    child.emit('exit', null, signalCode);
    return true;
  });
  return child as unknown as ChildProcess;
}

// 【補足】全テスト共通の前準備。プロセス表の取得（execFile / spawnSync）は常に ENOENT で失敗させ、
// process.kill は負の pid（= プロセスグループ宛て）だけ ESRCH（該当プロセスなし）で失敗させる。
// これにより、ツリー終了処理はグループへのシグナルを諦めて子プロセスへ直接 kill するフォールバック経路を通る。
beforeEach(() => {
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const callback = args[3] as (
      error: Error | null,
      stdout: string,
      stderr: string,
    ) => void;
    callback(
      Object.assign(new Error('mock process lookup failure'), {
        code: 'ENOENT',
      }),
      '',
      '',
    );
    return new EventEmitter();
  });
  mockSpawnSync.mockReturnValue({
    error: Object.assign(new Error('mock process lookup failure'), {
      code: 'ENOENT',
    }),
    status: null,
    stderr: '',
    stdout: '',
  });
  vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
    if (pid < 0) {
      throw Object.assign(new Error('missing fake process group'), {
        code: 'ESRCH',
      });
    }
    return true;
  }) as typeof process.kill);
});

afterEach(() => {
  vi.restoreAllMocks();
  mockExecFile.mockReset();
  mockSpawnSync.mockReset();
});

// 【補足】上記フォールバック経路で子へ直接送られるシグナル。Windows では猶予付き終了が無いので SIGKILL、
// それ以外は SIGTERM（猶予後に SIGKILL へ格上げ）。【推測】process-registry.ts の TrackedChild の挙動に対応。
function expectedTreeFallbackSignal(): NodeJS.Signals {
  return process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM';
}

// 【補足】ファクトリー経由で起動した子プロセスの環境変数・引数・ストリームの扱いを検証するグループ。
// process.env / process.argv を書き換えるため、beforeEach で退避し afterEach で必ず元に戻す
// （他テストへの汚染防止）。
describe('createSpawnChannelFactory env policy', () => {
  const originalArgv1 = process.argv[1];
  let originalSimple: string | undefined;
  let originalServerToken: string | undefined;
  let originalGuardToken: string | undefined;
  let originalBrokerToken: string | undefined;
  let originalCliEntry: string | undefined;
  let originalRuntimeOnlyForTest: string | undefined;

  beforeEach(() => {
    mockSpawn.mockReset();
    originalSimple = process.env['QWEN_CODE_SIMPLE'];
    originalServerToken = process.env['QWEN_SERVER_TOKEN'];
    originalGuardToken = process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    originalBrokerToken = process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'];
    originalCliEntry = process.env['QWEN_CLI_ENTRY'];
    originalRuntimeOnlyForTest = process.env['RUNTIME_ONLY_FOR_TEST'];
    process.argv[1] = '/tmp/qwen.js';
    process.env['QWEN_CODE_SIMPLE'] = '1';
    process.env['QWEN_SERVER_TOKEN'] = 'secret';
    process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = 'guard-secret';
    process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = 'broker-secret';
  });

  afterEach(() => {
    process.argv[1] = originalArgv1;
    if (originalSimple === undefined) {
      delete process.env['QWEN_CODE_SIMPLE'];
    } else {
      process.env['QWEN_CODE_SIMPLE'] = originalSimple;
    }
    if (originalServerToken === undefined) {
      delete process.env['QWEN_SERVER_TOKEN'];
    } else {
      process.env['QWEN_SERVER_TOKEN'] = originalServerToken;
    }
    if (originalGuardToken === undefined) {
      delete process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'];
    } else {
      process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'] = originalGuardToken;
    }
    if (originalBrokerToken === undefined) {
      delete process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'];
    } else {
      process.env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] = originalBrokerToken;
    }
    if (originalCliEntry === undefined) {
      delete process.env['QWEN_CLI_ENTRY'];
    } else {
      process.env['QWEN_CLI_ENTRY'] = originalCliEntry;
    }
    if (originalRuntimeOnlyForTest === undefined) {
      delete process.env['RUNTIME_ONLY_FOR_TEST'];
    } else {
      process.env['RUNTIME_ONLY_FOR_TEST'] = originalRuntimeOnlyForTest;
    }
  });

  // 【補足】process.env と overrides の両方に秘密を入れても、子の env から QWEN_CODE_SIMPLE / 各種トークンが
  // 除去されること、QWEN_CODE_NO_RELAUNCH=true が付くこと、spawn オプション（windowsHide、POSIX では
  // detached = 新しいプロセスグループで起動）を確認する。mock.calls[0]?.[2] は spawn の第 3 引数（options）。
  it('scrubs daemon-only env vars from the spawned ACP child', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory();
    await factory('/tmp/project', {
      QWEN_CODE_SIMPLE: '1',
      QWEN_SERVER_TOKEN: 'override-secret',
      QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'override-guard-secret',
      QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'override-broker-secret',
    });

    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | {
          detached?: boolean;
          env?: NodeJS.ProcessEnv;
          windowsHide?: boolean;
        }
      | undefined;
    expect(spawnOptions?.windowsHide).toBe(true);
    expect(spawnOptions?.detached).toBe(process.platform !== 'win32');
    expect(spawnOptions?.env).not.toHaveProperty('QWEN_CODE_SIMPLE');
    expect(spawnOptions?.env).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(spawnOptions?.env).not.toHaveProperty(
      'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
    );
    expect(spawnOptions?.env).not.toHaveProperty(
      'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
    );
    expect(spawnOptions?.env?.['QWEN_CODE_NO_RELAUNCH']).toBe('true');
  });

  it('merges non-scrubbed overrides into the spawned child env', async () => {
    // Pins the behavior the forwarding attestation claims: the factory's
    // second argument actually reaches the child. Dropping the overrides
    // argument from the `scrubChildEnv` call must turn this red. The key must
    // sit outside SCRUBBED_CHILD_ENV_KEYS — a scrubbed key would assert
    // absence rather than forwarding.
    //
    // 日本語
    // 転送の証明（forwarding attestation）が主張する挙動を固定する: ファクトリーの第 2 引数は実際に子へ届く。
    // `scrubChildEnv` 呼び出しから overrides 引数を落としたら、このテストが失敗しなければならない。
    // キーは SCRUBBED_CHILD_ENV_KEYS の外にある必要がある — 除去対象のキーだと「転送された」ではなく
    // 「存在しない」を確認することになってしまうため。
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory();
    await factory('/tmp/project', {
      QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME: '1',
    });

    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | { env?: NodeJS.ProcessEnv }
      | undefined;
    expect(spawnOptions?.env?.['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME']).toBe(
      '1',
    );
  });

  // 【補足】子の env に QWEN_CODE_SERVE=1 が付き、テレメトリでデーモン起動の子と識別できることを確認する。
  it('marks the spawned ACP child as daemon-spawned for telemetry', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory();
    await factory('/tmp/project');

    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | { env?: NodeJS.ProcessEnv }
      | undefined;
    expect(spawnOptions?.env?.['QWEN_CODE_SERVE']).toBe('1');
  });

  // 【補足】ProcessRegistry の reserve() と、その戻り値の attach() をスパイで横取りし、子が
  // { ownsProcessTree: true }（子孫プロセスも含めて終了させる対象）として登録されることを確認する。
  // bind() で本物のメソッドを保持し、スパイ内から本来の処理も呼んでいる。
  it('attaches the spawned ACP child as an owned process tree', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const registry = new ProcessRegistry();
    const reserve = registry.reserve.bind(registry);
    let attachmentOptions:
      | Parameters<ReturnType<ProcessRegistry['reserve']>['attach']>[1]
      | undefined;
    vi.spyOn(registry, 'reserve').mockImplementation(() => {
      const reservation = reserve();
      const attach = reservation.attach.bind(reservation);
      vi.spyOn(reservation, 'attach').mockImplementation(
        (attachedChild, options) => {
          attachmentOptions = options;
          return attach(attachedChild, options);
        },
      );
      return reservation;
    });

    await createSpawnChannelFactory({ processRegistry: registry })(
      '/tmp/project',
    );

    expect(attachmentOptions).toEqual({ ownsProcessTree: true });
  });

  // 【補足】extraArgs が `--acp` の後ろに付くことを確認する（mock.calls[0]?.[1] は spawn の引数配列）。
  it('passes optional child args after --acp', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());

    const factory = createSpawnChannelFactory({
      extraArgs: ['--experimental-lsp'],
    });
    await factory('/tmp/project');

    const args = mockSpawn.mock.calls[0]?.[1] as string[] | undefined;
    expect(args?.slice(-2)).toEqual(['--acp', '--experimental-lsp']);
  });

  // 【補足】sourceEnv を渡すと、process.env ではなく sourceEnv から子の env と CLI エントリ（QWEN_CLI_ENTRY）を
  // 作ること、その場合も秘密のトークンは除去されることを確認する（ワークスペースごとのランタイム環境用）。
  it('builds child env and cli entry from sourceEnv when provided', async () => {
    mockSpawn.mockReturnValue(createFakeChildProcess());
    process.env['QWEN_CLI_ENTRY'] = '/process/qwen.js';
    process.env['RUNTIME_ONLY_FOR_TEST'] = 'from-process';

    const factory = createSpawnChannelFactory({
      sourceEnv: {
        QWEN_CLI_ENTRY: '/runtime/qwen.js',
        RUNTIME_ONLY_FOR_TEST: 'from-runtime',
        QWEN_SERVER_TOKEN: 'runtime-secret',
        QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'runtime-guard-secret',
      },
    });
    await factory('/tmp/project');

    const args = mockSpawn.mock.calls[0]?.[1] as string[] | undefined;
    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as
      | { env?: NodeJS.ProcessEnv }
      | undefined;
    expect(args).toContain('/runtime/qwen.js');
    expect(args).not.toContain('/process/qwen.js');
    expect(spawnOptions?.env?.['RUNTIME_ONLY_FOR_TEST']).toBe('from-runtime');
    expect(spawnOptions?.env).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(spawnOptions?.env).not.toHaveProperty(
      'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
    );
  });

  // 【補足】pipeHooks（送受信メッセージのバイト数を観測するフック）がチャネルまで渡ることを確認する。
  // デーモン→子の書き込みで onMessageSent、偽の子の stdout に 1 行の JSON を書くと読み取り側で
  // onMessageReceived がシリアライズ後のバイト数で呼ばれる。
  it('threads NDJSON pipe hooks through daemon-side spawned channels', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const onMessageSent = vi.fn();
    const onMessageReceived = vi.fn();
    const factory = createSpawnChannelFactory({
      pipeHooks: { onMessageSent, onMessageReceived },
    });
    const channel = await factory('/tmp/project');
    // The published pid is the link that switches the liveness busy grace
    // on; losing it silently reverts the feature to pre-grace accounting.
    // 公開される pid は、生存確認（liveness）の「処理中猶予」を有効にする鍵となる情報。これを失うと
    // その機能は黙って猶予導入前の集計方式に戻ってしまう。
    expect(channel.pid).toBe(12345);
    const writer = channel.stream.writable.getWriter();
    const reader = channel.stream.readable.getReader();

    await writer.write({ jsonrpc: '2.0', method: 'daemon-to-child' });
    (child.stdout as PassThrough).write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'child-to-daemon' })}\n`,
    );
    await expect(reader.read()).resolves.toMatchObject({
      value: { jsonrpc: '2.0', method: 'child-to-daemon' },
      done: false,
    });

    expect(onMessageSent).toHaveBeenCalledWith(
      Buffer.byteLength(
        JSON.stringify({ jsonrpc: '2.0', method: 'daemon-to-child' }),
      ),
    );
    expect(onMessageReceived).toHaveBeenCalledWith(
      Buffer.byteLength(
        JSON.stringify({ jsonrpc: '2.0', method: 'child-to-daemon' }),
      ),
    );

    reader.releaseLock();
    writer.releaseLock();
  });

  // 【補足】maxFrameBytes=16 に対して 17 バイトの（改行なし）フレームを送ると、読み取り側が閉じ、
  // transportFailed が ndjson_frame_too_large で解決し、子が終了させられることを確認する
  // （巨大な出力を返す暴走した子からデーモンのメモリを守る）。vi.waitFor は条件が成立するまで再試行する。
  it('terminates the tracked child when a bounded pipe fails', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const factory = createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 16,
        maxQueuedMessages: 2,
        maxQueuedBytes: 32,
      },
    });
    const channel = await factory('/tmp/project');
    const reader = channel.stream.readable.getReader();

    (child.stdout as PassThrough).write('x'.repeat(17));

    await expect(reader.closed).resolves.toBeUndefined();
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_frame_too_large',
    });
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
    reader.releaseLock();
  });

  // 【補足】既知のメソッド（terminal/create）のパラメータが不正（args が文字列配列でない）な受信メッセージは、
  // ACP SDK のリクエスト処理に届く前にトランスポート層で ndjson_invalid_message として拒否されることを確認する。
  // console.error は 'Failed to parse JSON message:' の 1 回だけで、SDK の 'Error handling request' が出ないこと
  // （= SDK まで到達していないこと）も確認する。
  it('rejects invalid known-method params before ACP SDK validation', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 4,
        maxQueuedBytes: 16_384,
      },
    })('/tmp/project');
    const connection = new ClientSideConnection(
      () => ({}) as never,
      channel.stream,
    );

    (child.stdout as PassThrough).write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'terminal/create',
        params: { command: 'true', sessionId: 'session', args: [1] },
      })}\n`,
    );

    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_invalid_message',
    });
    await expect(connection.closed).resolves.toBeUndefined();
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0]?.[0]).toBe('Failed to parse JSON message:');
    expect(JSON.stringify(stderr.mock.calls)).not.toContain(
      'Error handling request',
    );
    stderr.mockRestore();
  });

  // 【補足】子が終了しないまま stdout だけを閉じた場合、ndjson_unexpected_eof として失敗扱いにし、
  // 子を終了させる（通信できない子が残り続けるのを防ぐ）。
  it('terminates a bounded child that closes stdout without exiting', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 4,
        maxQueuedBytes: 16_384,
      },
    })('/tmp/project');
    const connection = new ClientSideConnection(
      () => ({}) as never,
      channel.stream,
    );

    (child.stdout as PassThrough).end();

    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_unexpected_eof',
    });
    await expect(connection.closed).resolves.toBeUndefined();
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
  });

  // 【補足】送信側で循環参照を含むオブジェクトを書くと JSON.stringify が TypeError を投げる。
  // その場合も書き込みは reject され、子が終了させられることを確認する。
  it('terminates the tracked child when outbound serialization fails', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const factory = createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 1024,
        maxQueuedMessages: 2,
        maxQueuedBytes: 2048,
      },
    });
    const channel = await factory('/tmp/project');
    const writer = channel.stream.writable.getWriter();
    const cyclic: Record<string, unknown> = {
      jsonrpc: '2.0',
      method: 'cycle',
    };
    cyclic['self'] = cyclic;

    await expect(writer.write(cyclic as never)).rejects.toBeInstanceOf(
      TypeError,
    );
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
    writer.releaseLock();
  });

  // 【補足】transportGuard.reservePreparedResponse() は「これから子へ返すレスポンス」のサイズ見積もりを
  // 送信完了まで予算（maxQueuedBytes=5000）として確保する。1 件目は送信済みで解放され、2 件目は確保中、
  // 3 件目で上限超過となり、budget: 'prepared_response' の失敗として子が終了させられることを確認する。
  it('holds prepared response bytes until the response is written', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const factory = createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 2,
        maxQueuedBytes: 5000,
      },
    });
    const channel = await factory('/tmp/project');
    const writer = channel.stream.writable.getWriter();
    const first = { text: 'x'.repeat(1000) };
    const second = { text: 'y'.repeat(1000) };
    const third = { text: 'z'.repeat(1000) };

    const releaseOutbound = channel.transportGuard?.reserveOutboundOperation([
      'method',
      { optional: undefined },
    ]);
    releaseOutbound?.();
    expect(() =>
      channel.transportGuard?.reservePreparedResponse(first),
    ).not.toThrow();
    await writer.write({ jsonrpc: '2.0', id: 1, result: first });
    expect(() =>
      channel.transportGuard?.reservePreparedResponse(second),
    ).not.toThrow();
    expect(() =>
      channel.transportGuard?.reservePreparedResponse(third),
    ).toThrow('NDJSON prepared_response queue limit exceeded');

    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
      budget: 'prepared_response',
    });
    await vi.waitFor(() =>
      expect(child.kill).toHaveBeenCalledWith(expectedTreeFallbackSignal()),
    );
    writer.releaseLock();
  });

  // 【補足】送信操作の予約（reserveOutboundOperation）が maxQueuedMessages=1 を超えると、どの予算が尽きたか
  // （budget: 'outbound_operation'）を付けて失敗することを確認する。
  it('attributes outbound operation budget failures', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 4096,
        maxQueuedMessages: 1,
        maxQueuedBytes: 4096,
      },
    })('/tmp/project');

    const release = channel.transportGuard?.reserveOutboundOperation([
      'first',
      {},
    ]);
    expect(() =>
      channel.transportGuard?.reserveOutboundOperation(['second', {}]),
    ).toThrow('NDJSON outbound_operation queue limit exceeded');
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
      budget: 'outbound_operation',
      maxQueuedMessages: 1,
    });
    release?.();
  });

  // 【補足】Proxy で配列要素の読み取り回数を数え、サイズ見積もりが予算超過の時点で打ち切られる
  // （1 万要素すべてを走査しない）ことを確認する。巨大なレスポンスで CPU を浪費しないため。
  it('stops estimating a large response once its byte budget is exceeded', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 64_000,
        maxQueuedMessages: 2,
        maxQueuedBytes: 5_000,
      },
    })('/tmp/project');
    let elementReads = 0;
    const response = new Proxy(
      Array.from({ length: 10_000 }, () => 0),
      {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/u.test(property)) {
            elementReads++;
          }
          return Reflect.get(target, property, receiver);
        },
        getOwnPropertyDescriptor(target, property) {
          if (typeof property === 'string' && /^\d+$/u.test(property)) {
            elementReads++;
          }
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
      },
    );

    expect(() =>
      channel.transportGuard?.reservePreparedResponse(response),
    ).toThrow('NDJSON prepared_response queue limit exceeded');
    expect(elementReads).toBeLessThan(1_000);
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
    });
  });

  // 【補足】制御文字 \u0001 は JSON では `\u0001`（6 バイト）にエスケープされる。700 文字でも 4200 バイト超になり、
  // 見積もりがエスケープ後のサイズで計算されていれば 6000 バイト予算を超えて拒否される、という検証。
  it('charges JSON string escaping before admitting prepared responses', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory({
      pipeLimits: {
        maxFrameBytes: 64_000,
        maxQueuedMessages: 2,
        maxQueuedBytes: 6_000,
      },
    })('/tmp/project');
    const response = {
      content: '\u0001'.repeat(700),
    };

    expect(() =>
      channel.transportGuard?.reservePreparedResponse(response),
    ).toThrow('NDJSON prepared_response queue limit exceeded');
    await expect(channel.transportFailed).resolves.toMatchObject({
      code: 'ndjson_queue_limit_exceeded',
    });
  });

  it('re-exports the daemon limits that Managed Runtime workers read from the leaf module', () => {
    // Workers import the limits from ndJsonStream so they do not load this
    // module; both names must stay one object.
    // ワーカーはこのモジュールを読み込まずに済むよう ndJsonStream から上限値を import する。
    // 両方の名前は同一のオブジェクトであり続けなければならない。
    expect(DAEMON_ACP_NDJSON_LIMITS).toBe(LEAF_DAEMON_ACP_NDJSON_LIMITS);
    expect(Object.isFrozen(LEAF_DAEMON_ACP_NDJSON_LIMITS)).toBe(true);
  });

  // 【補足】デーモン用上限の値を固定し、pipeLimits なしのファクトリーは例外を投げないこと、
  // 不正な上限（maxFrameBytes=0）はファクトリー作成時点（起動前）に TypeError 相当で弾かれることを確認する。
  it('keeps the default factory unbounded and validates opt-in limits early', () => {
    expect(DAEMON_ACP_NDJSON_LIMITS).toEqual({
      maxFrameBytes: 64 * 1024 * 1024,
      maxQueuedMessages: 256,
      maxQueuedBytes: 64 * 1024 * 1024,
    });
    expect(() => createSpawnChannelFactory()).not.toThrow();
    expect(() =>
      createSpawnChannelFactory({
        pipeLimits: {
          maxFrameBytes: 0,
          maxQueuedMessages: 1,
          maxQueuedBytes: 1,
        },
      }),
    ).toThrow('maxFrameBytes must be a positive safe integer');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  // 【補足】pid が無い（= プロセスが作られなかった）状態で 'error' が来たら、exited は解決する
  // （起動失敗を終了として扱い、待ち手を解放する）。
  it('settles exited on an async spawn error only when no process exists', async () => {
    const child = createFakeChildProcess();
    Object.defineProperty(child, 'pid', { value: undefined });
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory()('/tmp/project');

    child.emit('error', new Error('ENOENT'));

    await expect(channel.exited).resolves.toBeUndefined();
  });

  // 【補足】'spawn' 後の 'error' は終了ではない（プロセスはまだ動いている）ので exited は未決着のまま、
  // 実際の 'exit' で初めて終了コードとともに解決することを確認する。
  it('does not treat a post-spawn error as process exit', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const channel = await createSpawnChannelFactory()('/tmp/project');
    let settled = false;
    void channel.exited.then(() => {
      settled = true;
    });

    child.emit('spawn');
    child.emit('error', new Error('transport error'));
    await Promise.resolve();
    expect(settled).toBe(false);

    child.emit('exit', 1, null);
    await expect(channel.exited).resolves.toEqual({
      exitCode: 1,
      signalCode: null,
    });
  });

  // 【補足】起動用の AbortSignal が spawn 後に中断されたら子を SIGKILL すること、子の終了後に
  // abort リスナーが外れること（getEventListeners で個数を確認）を検証する。リスナー残りはメモリリークの元。
  it('force-kills the child when the startup signal aborts after spawn', async () => {
    const child = createFakeChildProcess();
    mockSpawn.mockReturnValue(child);
    const controller = new AbortController();

    const channel = await createSpawnChannelFactory()(
      '/tmp/project',
      undefined,
      controller.signal,
    );

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    controller.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    await expect(channel.exited).resolves.toEqual({
      exitCode: null,
      signalCode: 'SIGKILL',
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  // 【補足】呼び出し時点で既に中断済みなら、spawn せずに中断理由のエラーで reject する。
  it('rejects without spawning when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('startup cancelled'));

    await expect(
      createSpawnChannelFactory()('/tmp/project', undefined, controller.signal),
    ).rejects.toThrow('startup cancelled');
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

// 【補足】子ヒープポリシー（child-heap-policy.ts）との連携を検証するグループ。モード:
// - off: 何もしない / observe: 上限超過を数えるだけで起動は止めず、引数も変えない
// - admit: 同時起動数の上限で受け入れ制御 / enforce: admit に加えて --max-old-space-size を強制
// budget はデーモンのメモリ予算（resolveDaemonMemoryBudget）で、利用可能メモリから子 1 つあたりの
// ヒープ上限と最大同時起動数を導く。2048MB では最大同時起動数が 1 になる（下のテストで利用）。
describe('createSpawnChannelFactory child-heap observation', () => {
  const originalArgv1 = process.argv[1];
  const budget = resolveDaemonMemoryBudget({ availableMemoryMb: 8_192 });

  beforeEach(() => {
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue(createFakeChildProcess());
    process.argv[1] = '/tmp/qwen.js';
    process.env['QWEN_CLI_ENTRY'] = '/tmp/qwen.js';
  });
  afterEach(() => {
    process.argv[1] = originalArgv1;
    delete process.env['QWEN_CLI_ENTRY'];
  });

  // 【補足】enforce モードでは、process.execArgv や NODE_OPTIONS から継承したヒープ指定（--max-old-space-size 等）や
  // --inspect を取り除き、ポリシーが算出した値（ここでは 544MB）を子の引数に設定することを確認する。
  // NODE_OPTIONS からはヒープ指定だけを除いて残りを引き継ぎ、元の sourceEnv オブジェクトは変更しない
  // （呼び出し側の環境を破壊しない）。
  it('applies the fixed partition below inherited heap limits without changing the source environment', async () => {
    const originalExecArgv = process.execArgv;
    const sourceEnv = {
      QWEN_CLI_ENTRY: '/tmp/qwen.js',
      NODE_OPTIONS: '--max-old-space-size=4096 --trace-warnings',
    };
    try {
      process.execArgv = ['--max_old_space_size', '8192', '--inspect=9229'];
      const registry = new ProcessRegistry();
      const policy = createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 7265 }),
        mode: 'enforce',
      });
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
        sourceEnv,
      });
      await factory('/tmp/a');
      await factory('/tmp/b', {
        NODE_OPTIONS: '--max_old_space_size=2048 --trace-warnings',
      });
      for (const call of mockSpawn.mock.calls) {
        expect(call[1]).toEqual([
          '--max-old-space-size=544',
          '--expose-gc',
          '/tmp/qwen.js',
          '--acp',
        ]);
        expect(call[2].env.NODE_OPTIONS).toBe('"--trace-warnings"');
      }
      expect(sourceEnv.NODE_OPTIONS).toBe(
        '--max-old-space-size=4096 --trace-warnings',
      );
      expect(registry.committedProcessCount).toBe(2);
    } finally {
      process.execArgv = originalExecArgv;
    }
  });

  // 【補足】--max_old_space_size_percentage（割合指定）は固定値の上限と矛盾するため拒否する。
  // sourceEnv にあればファクトリー作成時に、overrides で渡されたら起動時に失敗し、その際に予約した枠を
  // リークしない（committedProcessCount が増えない）こと、回収も spawn もしないことを確認する。
  it('rejects percentage conflicts at construction and after child environment overrides without leaking capacity', async () => {
    const registry = new ProcessRegistry();
    const policy = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
      mode: 'enforce',
    });
    const sourceEnv = {
      QWEN_CLI_ENTRY: '/tmp/qwen.js',
      NODE_OPTIONS: '--max_old_space_size_percentage=50',
    };
    expect(() =>
      createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
        sourceEnv,
      }),
    ).toThrow('percentage');
    const occupied = registry.reserve();
    const reclaim = vi.fn();
    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
      reclaimIdleChild: reclaim,
    });
    await expect(
      factory('/tmp/a', { NODE_OPTIONS: sourceEnv.NODE_OPTIONS }),
    ).rejects.toThrow('percentage');
    expect(registry.committedProcessCount).toBe(1);
    expect(reclaim).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    occupied.cancel();
    await expect(factory('/tmp/a')).resolves.toBeDefined();
  });

  // 【補足】enforce なのにヒープ上限（perChildCeilingMb）が算出されていない矛盾したポリシーは、
  // ファクトリー作成時に拒否する。
  it('rejects an unmodeled enforcing policy before spawning', () => {
    const snapshot = createChildHeapPolicy({
      budget,
      mode: 'observe',
    }).snapshot();
    expect(() =>
      createSpawnChannelFactory({
        processRegistry: new ProcessRegistry(),
        childHeapPolicy: {
          decide: () => ({ refuse: false }),
          snapshot: () => ({
            ...snapshot,
            mode: 'enforce',
            perChildCeilingMb: null,
            maxConcurrentChildren: 0,
          }),
        },
      }),
    ).toThrow('positive heap ceiling');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  // 【補足】spawn の失敗には「同期的に例外」と「pid 無しで返り、後から 'error' イベント」の 2 種類がある。
  // どちらでも最終的に予約が解放され committedProcessCount が 0 に戻ることを確認する。
  it.each(['sync', 'async'] as const)(
    'releases an enforcing reservation after a %s spawn failure',
    async (failure) => {
      const registry = new ProcessRegistry();
      const child = createFakeChildProcess();
      if (failure === 'sync')
        mockSpawn.mockImplementationOnce(() => {
          throw new Error('spawn failed');
        });
      else {
        Object.defineProperty(child, 'pid', { value: undefined });
        mockSpawn.mockReturnValueOnce(child);
      }
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: createChildHeapPolicy({ budget, mode: 'enforce' }),
      });
      const pending = factory('/tmp/a');
      if (failure === 'sync')
        await expect(pending).rejects.toThrow('spawn failed');
      else {
        await pending;
        expect(registry.committedProcessCount).toBe(1);
        child.emit('error', new Error('spawn failed'));
      }
      expect(registry.committedProcessCount).toBe(0);
    },
  );

  // 【補足】受け入れ制御が有効な 2 モードで同じテスト群を実行する（describe.each はパラメータ化された describe）。
  describe.each(['admit', 'enforce'] as const)('admission mode %s', (mode) => {
    // 【補足】同じレジストリを共有する 2 つのファクトリーから同時に起動すると、最後の 1 枠は片方だけが取り、
    // もう片方は AcpChildCapacityExceededError（acp_child_capacity_exhausted）で拒否される。子が終了して
    // 枠が空けば再度起動できることを確認する。Promise.allSettled は全 Promise の成否をまとめて待つ。
    it('shares the final slot across factories and releases rejected reservations', async () => {
      const registry = new ProcessRegistry();
      const policy = createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode,
      });
      const first = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
      });
      const second = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
      });
      const results = await Promise.allSettled([
        first('/tmp/a'),
        second('/tmp/b'),
      ]);
      expect(results[0].status).toBe('fulfilled');
      expect(results[1]).toMatchObject({
        status: 'rejected',
        reason: {
          code: 'acp_child_capacity_exhausted',
          maxConcurrentChildren: 1,
          committedAcpChildren: 1,
        },
      });
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(registry.committedProcessCount).toBe(1);
      expect(policy.snapshot().refusals).toBe(1);
      await expect(second('/tmp/b')).rejects.toBeInstanceOf(
        AcpChildCapacityExceededError,
      );
      expect(registry.committedProcessCount).toBe(1);
      const child = mockSpawn.mock.results[0].value as ChildProcess;
      child.emit('exit', 0, null);
      expect(registry.committedProcessCount).toBe(0);
      await expect(second('/tmp/b')).resolves.toBeDefined();
      expect(mockSpawn).toHaveBeenCalledTimes(2);
    });

    // 【補足】満杯時は、まず自分の予約を取り消してから reclaimIdleChild（アイドル子の回収）を呼び
    // （回収中の committedProcessCount は 1 = 既存の子のみ）、回収で枠が空いた後でだけ spawn することを確認する。
    // `let release!: () => void` の `!` は「後で必ず代入される」と型検査に伝える明確な代入アサーション。
    it('cancels the rejected reservation before reclamation and retries only after release', async () => {
      const registry = new ProcessRegistry();
      const policy = createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode,
      });
      const occupied = registry.reserve();
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reclaim = vi.fn(async () => {
        expect(registry.committedProcessCount).toBe(1);
        await waiting;
        occupied.cancel();
      });
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: policy,
        reclaimIdleChild: reclaim,
      });
      const controller = new AbortController();
      const startup: ChannelFactoryStartupContext = {};
      const pending = factory(
        '/tmp/new',
        undefined,
        controller.signal,
        startup,
      );
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(registry.committedProcessCount).toBe(1);
      release();
      await pending;
      expect(reclaim).toHaveBeenCalledTimes(1);
      expect(reclaim).toHaveBeenCalledWith(controller.signal);
      expect(startup.getTimeoutError).toBeUndefined();
      expect(policy.snapshot().refusals).toBe(1);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(registry.committedProcessCount).toBe(1);
    });

    // 【補足】回収の結果が「枠が空かない / 回収が例外 / 空いた枠を他者が先取り / 回収中に中断」のどれでも、
    // 回収を連鎖的に繰り返したり spawn したりせず、容量超過エラー（中断時は中断理由）で終わることを確認する。
    it.each(['occupied', 'failed', 'competing', 'aborted'] as const)(
      'does not cascade reclamation or spawn after %s reclamation',
      async (outcome) => {
        const registry = new ProcessRegistry();
        const policy = createChildHeapPolicy({
          budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
          mode,
        });
        const occupied = registry.reserve();
        const controller = new AbortController();
        const reclaim = vi.fn(async () => {
          expect(registry.committedProcessCount).toBe(1);
          if (outcome === 'failed') throw new Error('teardown failed');
          if (outcome === 'competing') {
            occupied.cancel();
            registry.reserve();
          }
          if (outcome === 'aborted') {
            occupied.cancel();
            controller.abort(new Error('cancelled during reclaim'));
          }
        });
        const factory = createSpawnChannelFactory({
          processRegistry: registry,
          childHeapPolicy: policy,
          reclaimIdleChild: reclaim,
        });
        const pending = factory('/tmp/new', undefined, controller.signal);
        if (outcome === 'aborted') {
          await expect(pending).rejects.toThrow('cancelled during reclaim');
        } else {
          await expect(pending).rejects.toBeInstanceOf(
            AcpChildCapacityExceededError,
          );
          await expect(pending).rejects.toMatchObject({
            code: 'acp_child_capacity_exhausted',
            maxConcurrentChildren: 1,
            committedAcpChildren: 1,
          });
        }
        expect(reclaim).toHaveBeenCalledTimes(1);
        expect(reclaim).toHaveBeenCalledWith(controller.signal);
        expect(mockSpawn).not.toHaveBeenCalled();
        expect(registry.committedProcessCount).toBe(
          outcome === 'aborted' ? 0 : 1,
        );
      },
    );

    // 【補足】回収処理が例外を投げても、レジストリ上の枠が実際に空いていれば起動を許可し、
    // 例外は onDiagnosticLine に警告として流すだけであることを確認する。
    it('admits after the registry releases even if teardown reports an unclean exit', async () => {
      const registry = new ProcessRegistry();
      const occupied = registry.reserve();
      const diagnostic = vi.fn();
      const factory = createSpawnChannelFactory({
        processRegistry: registry,
        childHeapPolicy: createChildHeapPolicy({
          budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
          mode,
        }),
        reclaimIdleChild: async () => {
          occupied.cancel();
          throw new Error('unclean exit after release');
        },
        onDiagnosticLine: diagnostic,
      });
      await expect(factory('/tmp/new')).resolves.toBeDefined();
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(registry.committedProcessCount).toBe(1);
      expect(diagnostic).toHaveBeenCalledWith(
        expect.stringContaining('unclean exit after release'),
        'warn',
      );
    });

    // 【補足】ブリッジ（makeBridge）の初期化タイムアウトが回収待ちの最中に来た場合、汎用のタイムアウトではなく
    // 容量超過エラーとして報告されること（startup.getTimeoutError の仕組み）、起動シグナルが中断され、
    // 回収完了後もファクトリーは spawn せず同じ理由で reject することを確認する。
    it.each([20, 80])(
      'preserves capacity errors at the bridge startup deadline (%s ms)',
      async (initializeTimeoutMs) => {
        const registry = new ProcessRegistry();
        const occupied = registry.reserve();
        let finish!: () => void;
        const waiting = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const factory = createSpawnChannelFactory({
          processRegistry: registry,
          childHeapPolicy: createChildHeapPolicy({
            budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
            mode,
          }),
          reclaimIdleChild: async () => {
            await waiting;
            occupied.cancel();
          },
        });
        let startupSignal: AbortSignal | undefined;
        let pendingFactory: ReturnType<typeof factory> | undefined;
        const bridge = makeBridge({
          initializeTimeoutMs,
          channelFactory: (...args) => {
            startupSignal = args[2];
            pendingFactory = factory(...args);
            return pendingFactory;
          },
        });
        try {
          await expect(bridge.preheat()).rejects.toMatchObject({
            code: 'acp_child_capacity_exhausted',
            maxConcurrentChildren: 1,
            committedAcpChildren: 1,
          });
          expect(startupSignal?.aborted).toBe(true);
          expect(startupSignal?.reason).toBeInstanceOf(
            AcpChildCapacityExceededError,
          );
          finish();
          await expect(pendingFactory).rejects.toBe(startupSignal?.reason);
          expect(mockSpawn).not.toHaveBeenCalled();
          expect(registry.committedProcessCount).toBe(0);
        } finally {
          finish();
          await bridge.shutdown();
        }
      },
    );
  });

  // 【補足】admit モードはヒープ上限を強制しないので、子の引数はポリシーなしの従来起動と完全に同じになる。
  it('keeps the admitted child arguments identical to legacy spawning', async () => {
    const policy = createChildHeapPolicy({ budget, mode: 'admit' });
    await createSpawnChannelFactory({
      processRegistry: new ProcessRegistry(),
      childHeapPolicy: policy,
    })('/tmp/a');
    const admittedArgs = mockSpawn.mock.calls[0][1];
    await createSpawnChannelFactory()('/tmp/a');
    expect(mockSpawn.mock.calls[1][1]).toEqual(admittedArgs);
  });

  // 【補足】observe モードでは満杯でも回収を呼ばず、そのまま起動する。
  it('never reclaims in observe mode', async () => {
    const registry = new ProcessRegistry();
    registry.reserve();
    const reclaim = vi.fn();
    await createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: createChildHeapPolicy({
        budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
        mode: 'observe',
      }),
      reclaimIdleChild: reclaim,
    })('/tmp/new');
    expect(reclaim).not.toHaveBeenCalled();
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  // 【補足】受け入れ制御モードで processRegistry を渡さないと、ファクトリー作成時に例外になる
  // （自前のレジストリでは同時起動数が常に 1 に見え、制御が成り立たないため）。
  it.each(['admit', 'enforce'] as const)(
    'requires explicit shared registry wiring for %s',
    (mode) => {
      const policy = createChildHeapPolicy({ budget, mode });
      expect(() =>
        createSpawnChannelFactory({ childHeapPolicy: policy }),
      ).toThrow('shared process registry');
      expect(mockSpawn).not.toHaveBeenCalled();
    },
  );

  it('leaves argv byte-identical while counting what it would have refused', async () => {
    const policy = createChildHeapPolicy({ budget, mode: 'observe' });
    const registry = new ProcessRegistry();
    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
    });
    // Non-null because the mode is `observe`; `off` publishes no limit.
    // モードが `observe` なので null ではない。`off` は上限を公開しない。
    const limit = policy.snapshot().maxConcurrentChildren!;

    for (let i = 0; i < limit + 2; i++) await factory(`/tmp/w${i}`);
    const observed = mockSpawn.mock.calls.at(-1)?.[1] as string[];

    mockSpawn.mockClear();
    await createSpawnChannelFactory({ processRegistry: new ProcessRegistry() })(
      '/tmp/w0',
    );
    const bare = mockSpawn.mock.calls[0]?.[1] as string[];

    // Nothing applied: passing a derived --max-old-space-size would change the
    // child's GC and OOM behaviour, which an observing mode may not do.
    // 何も適用されない: 導出した --max-old-space-size を渡すと子の GC やメモリ不足（OOM）時の挙動が
    // 変わってしまい、観測するだけのモードがそれをしてはならない。
    expect(observed).toEqual(bare);
    // Every spawn still went through — and the two past the modeled limit are
    // counted, which is the whole product of this mode.
    // すべての起動はそのまま通り、さらにモデル上の上限を超えた 2 件が数えられる — それがこのモードの成果のすべて。
    expect(registry.committedProcessCount).toBe(limit + 2);
    expect(policy.snapshot().refusals).toBe(2);
  });

  it('releases the reservation when a supplied policy throws', async () => {
    // `childHeapPolicy` is a public factory option, so `decide()` is caller
    // code and may throw. The reservation is taken before it runs; if the
    // throw escapes without cancelling, the token is held for the process
    // lifetime and every later spawn sees an inflated committed count.
    // `childHeapPolicy` はファクトリーの公開オプションなので、`decide()` は呼び出し側のコードであり
    // 例外を投げ得る。予約はその実行前に取られるので、例外が取り消しなしに抜けると、トークンが
    // プロセスの生存期間中ずっと保持され、以後のすべての起動で確定数が水増しされて見える。
    const registry = new ProcessRegistry();
    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: {
        decide: () => {
          throw new Error('policy exploded');
        },
        snapshot: () =>
          createChildHeapPolicy({ budget, mode: 'observe' }).snapshot(),
      },
    });

    await expect(factory('/tmp/w0')).rejects.toThrow('policy exploded');

    // Nothing was spawned, so nothing may remain committed. A leak shows up
    // here as 1 — the reservation that outlived its own spawn.
    // 何も起動していないので、確定済みのものが残ってはならない。リークがあればここで 1 になる
    // — 自分の起動より長生きした予約。
    expect(registry.committedProcessCount).toBe(0);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

// 【補足】子の stderr 転送器のテスト。process.stderr.write をスパイで差し替えて出力を捕捉する
// （mockReturnValue(true) で実際には書かない）。各テスト末尾の mockRestore() で元に戻す。
describe('createStderrForwarder', () => {
  // 【補足】改行で区切られた各行が、プレフィックス付き・レベル 'warn' で onDiagnosticLine に渡され、
  // 同時に process.stderr にも書かれることを確認する。
  it('calls onDiagnosticLine for each complete line', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[test] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('hello\nworld\n');
    expect(captured).toEqual([
      { line: '[test] hello', level: 'warn' },
      { line: '[test] world', level: 'warn' },
    ]);
    // Also writes to process.stderr
    // process.stderr にも書き込む
    expect(stderrSpy).toHaveBeenCalledWith('[test] hello\n');
    expect(stderrSpy).toHaveBeenCalledWith('[test] world\n');
    stderrSpy.mockRestore();
  });

  // 【補足】ストリームのデータは行の途中で分割されて届くことがあるため、改行が来るまでバッファする。
  it('buffers partial lines until newline arrives', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('partial');
    expect(captured).toHaveLength(0); // no newline yet （まだ改行が来ていない）
    forwarder.onData(' more\n');
    expect(captured).toEqual([{ line: '[p] partial more', level: 'warn' }]);
    stderrSpy.mockRestore();
  });

  // 【補足】ストリーム終了（onEnd）時に、改行で終わっていない残りも 1 行として出力する。
  it('flushes buffered content on end', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('partial');
    expect(captured).toHaveLength(0);
    forwarder.onEnd();
    expect(captured).toEqual([{ line: '[p] partial', level: 'warn' }]);
    stderrSpy.mockRestore();
  });

  it('does not call onDiagnosticLine for empty lines', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('\n\n');
    expect(captured).toHaveLength(0);
    stderrSpy.mockRestore();
  });

  // 【補足】改行のない巨大な出力でバッファが無制限に伸びないよう、64 KiB を超えたら [truncated] 付きで強制出力する。
  it('force-flushes with [truncated] when buffer exceeds 64 KiB cap', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[x] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    // Write 65 KiB without a newline — exceeds the 64 KiB cap
    // 改行なしで 65 KiB を書く — 64 KiB の上限を超える
    const bigChunk = 'A'.repeat(65 * 1024);
    forwarder.onData(bigChunk);
    // Should have force-flushed the first 64 KiB with [truncated]
    // 先頭 64 KiB が [truncated] 付きで強制出力されているはず
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[0]!.line).toContain('[truncated]');
    expect(captured[0]!.level).toBe('warn');
    // The flushed line should have the prefix
    // 出力された行にはプレフィックスが付いているはず
    expect(captured[0]!.line).toMatch(/^\[x\] /);
    stderrSpy.mockRestore();
  });

  // 【補足】以下 3 件は資格情報の伏せ字化（logRedaction.ts の redactLogCredentials）を、通常行・強制切り詰め行・
  // onEnd での残り出力の 3 経路それぞれで確認する。どの経路でもトークンがログや stderr に漏れてはならない。
  it('redacts credentials from forwarded lines', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('Authorization: Bearer eyJsecret123\n');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.line).not.toContain('eyJsecret123');
    expect(captured[0]!.line).toContain('<redacted>');
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('<redacted>'),
    );
    expect(stderrSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('eyJsecret123'),
    );
    stderrSpy.mockRestore();
  });

  it('redacts credentials in force-truncated lines', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[x] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    const bigChunk = 'Bearer secrettoken123 ' + 'A'.repeat(65 * 1024);
    forwarder.onData(bigChunk);
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[0]!.line).toContain('<redacted>');
    expect(captured[0]!.line).not.toContain('secrettoken123');
    stderrSpy.mockRestore();
  });

  it('redacts credentials flushed via onEnd (partial line)', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('Bearer secrettoken123');
    expect(captured).toHaveLength(0);
    forwarder.onEnd();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.line).not.toContain('secrettoken123');
    expect(captured[0]!.line).toContain('<redacted>');
    stderrSpy.mockRestore();
  });

  // 【補足】onDiagnosticLine は省略可能で、省略しても stderr への転送は行われる。
  it('works without onDiagnosticLine (still writes to stderr)', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[no-cb] ',
    });
    forwarder.onData('line1\n');
    expect(stderrSpy).toHaveBeenCalledWith('[no-cb] line1\n');
    stderrSpy.mockRestore();
  });
});

// Decoupled canary: we deliberately hand-roll the test set instead of
// importing `SCRUBBED_CHILD_ENV_KEYS` from `spawnChannel.ts` so the
// helper's behavior (clone + scrub + override + denylist-wins ordering)
// is tested as a pure function with parameterized input, independent
// of any current production denylist. The multi-key test below
// forward-guards expansion when a future sandboxed-agent mode grows
// the production set per the WARNING on `SCRUBBED_CHILD_ENV_KEYS`.
//
// 日本語
// 本番から切り離したカナリア: `spawnChannel.ts` の `SCRUBBED_CHILD_ENV_KEYS` を import せず、あえてテスト用の
// 集合を手書きしている。これにより、ヘルパーの挙動（複製 + 除去 + 上書き + 拒否リスト優先の順序）を、
// 現在の本番の拒否リストとは独立に、パラメータ化された入力を取る純粋関数としてテストできる。
// 下の複数キーのテストは、将来のサンドボックス化エージェントモードで `SCRUBBED_CHILD_ENV_KEYS` の
// WARNING どおり本番の集合が拡張されたときに備えた先回りのガード。
const SCRUBBED = new Set<string>([
  'QWEN_SERVER_TOKEN',
  'QWEN_CODE_SIMPLE',
  'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
]);

// 【補足】scrubChildEnv(source, scrubbed, overrides?) の純粋関数としての仕様:
// 1. source を浅いコピー（shallow clone）する  2. scrubbed のキーを削除する
// 3. overrides を適用する（文字列なら追加/置換、undefined なら削除）。ただし scrubbed のキーは無視
describe('scrubChildEnv (defaultSpawnChannelFactory env policy)', () => {
  // 【補足】戻り値を変更しても元の source（本番では process.env）が変わらないこと。
  it('shallow-clones source — never aliases into the live process.env', () => {
    const source = { FOO: 'bar' };
    const result = scrubChildEnv(source, SCRUBBED);
    result['MUTATED'] = 'yes';
    expect(source).not.toHaveProperty('MUTATED');
  });

  it('strips QWEN_SERVER_TOKEN from the child env', () => {
    const source = { QWEN_SERVER_TOKEN: 'super-secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('strips QWEN_CODE_SIMPLE from the child env', () => {
    const source = { QWEN_CODE_SIMPLE: '1', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).not.toHaveProperty('QWEN_CODE_SIMPLE');
    expect(result['PATH']).toBe('/usr/bin');
  });

  // 【補足】除去対象外の変数（プロバイダーの API キー等、子が必要とするもの）はそのまま渡す。
  it('passes through non-scrubbed env vars unchanged', () => {
    const source = {
      OPENAI_API_KEY: 'sk-test',
      DASHSCOPE_API_KEY: 'ds-test',
      HOME: '/home/user',
    };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).toEqual(source);
  });

  it('overrides with a string value ADD the key', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, { NEW_KEY: 'new-value' });
    expect(result['NEW_KEY']).toBe('new-value');
  });

  it('overrides with a string value REPLACE an existing key', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, { PATH: '/override/bin' });
    expect(result['PATH']).toBe('/override/bin');
  });

  // 【補足】overrides の値 undefined は「削除」を意味する（継承した古い変数を子に渡さないため）。
  it('overrides with undefined value DELETE the key from the child env (PR 14 fix #4247 wenshao R5)', () => {
    const source = { STALE_VAR: 'leftover', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, { STALE_VAR: undefined });
    expect(result).not.toHaveProperty('STALE_VAR');
    expect(result['PATH']).toBe('/usr/bin');
  });

  // 【補足】以下は多層防御の確認: overrides 経由でも除去対象キーを子へ戻せない。
  it('overrides CANNOT re-introduce a scrubbed key (defense in depth)', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_SERVER_TOKEN: 'sneaky-attempt-via-override',
    });
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
  });

  it('overrides CANNOT re-introduce QWEN_CODE_SIMPLE', () => {
    const source = { PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_CODE_SIMPLE: '1',
    });
    expect(result).not.toHaveProperty('QWEN_CODE_SIMPLE');
  });

  it('overrides CANNOT undo the scrub by setting undefined for a scrubbed key', () => {
    // Edge case: `undefined` value would normally delete; but for a
    // scrubbed key, the `continue` in the loop short-circuits BEFORE
    // the undefined-vs-string check. The key stays deleted (by the
    // earlier scrub pass) regardless of what overrides says.
    // 境界ケース: 値が `undefined` なら通常は削除になるが、除去対象キーの場合はループ内の `continue` が
    // undefined か文字列かの判定より「前に」処理を打ち切る。overrides が何を指定しても、キーは
    // （先に行われた除去処理によって）削除されたままになる。
    const source = { QWEN_SERVER_TOKEN: 'secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_SERVER_TOKEN: undefined,
    });
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
  });

  it('overrides are applied AFTER scrub — the denylist always wins', () => {
    // Verifies the documented ordering invariant: even if the scrub
    // and override touch the same key in conflicting ways, scrub wins.
    // 文書化された順序の不変条件を検証する: 除去と上書きが同じキーに矛盾する操作をしても、除去が勝つ。
    const source = { QWEN_SERVER_TOKEN: 'from-process-env' };
    const result = scrubChildEnv(source, SCRUBBED, {
      QWEN_SERVER_TOKEN: 'from-override',
    });
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
  });

  it('empty overrides leaves scrub-only behavior intact', () => {
    const source = { QWEN_SERVER_TOKEN: 'secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED, {});
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('no overrides arg works the same as empty overrides', () => {
    const source = { QWEN_SERVER_TOKEN: 'secret', PATH: '/usr/bin' };
    const result = scrubChildEnv(source, SCRUBBED);
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result['PATH']).toBe('/usr/bin');
  });

  it('multi-key scrub set strips every listed key', () => {
    // Forward-compat: if a future sandboxed-agent mode expands the
    // denylist (as the WARNING comment on SCRUBBED_CHILD_ENV_KEYS
    // anticipates), this verifies the loop handles multiple keys.
    // 前方互換: 将来のサンドボックス化エージェントモードで拒否リストが拡張された場合
    // （SCRUBBED_CHILD_ENV_KEYS の WARNING コメントが想定しているとおり）、ループが複数キーを
    // 扱えることを検証する。
    const sandboxScrub = new Set<string>([
      'QWEN_SERVER_TOKEN',
      'QWEN_CODE_SIMPLE',
      'AWS_SECRET_ACCESS_KEY',
      'OPENAI_API_KEY',
    ]);
    const source = {
      QWEN_SERVER_TOKEN: 't1',
      QWEN_CODE_SIMPLE: 't2',
      AWS_SECRET_ACCESS_KEY: 't3',
      OPENAI_API_KEY: 't4',
      PATH: '/usr/bin',
    };
    const result = scrubChildEnv(source, sandboxScrub);
    expect(result).not.toHaveProperty('QWEN_SERVER_TOKEN');
    expect(result).not.toHaveProperty('QWEN_CODE_SIMPLE');
    expect(result).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
    expect(result).not.toHaveProperty('OPENAI_API_KEY');
    expect(result['PATH']).toBe('/usr/bin');
  });
});

// 【補足】getAcpMemoryArgs() はポリシーなし起動時の子の Node 引数を返す。--expose-gc（global.gc() を使えるようにする）を
// 常に含み、ホストのヒープ上限から導いた --max-old-space-size を付ける場合は 16GB を上限とする。
// 結果は実行環境のメモリに依存するため、値の範囲だけを確認している。
describe('getAcpMemoryArgs', () => {
  it('always includes --expose-gc and optionally --max-old-space-size', () => {
    const args = getAcpMemoryArgs();
    expect(args).toContain('--expose-gc');
    const heapArg = args.find((a) => a.startsWith('--max-old-space-size='));
    if (heapArg) {
      const sizeMB = Number(heapArg.split('=')[1]);
      expect(sizeMB).toBeGreaterThan(0);
      expect(sizeMB).toBeLessThanOrEqual(16_384);
    }
  });

  it('respects the 16GB cap', () => {
    const args = getAcpMemoryArgs();
    const heapArg = args.find((a) => a.startsWith('--max-old-space-size='));
    if (heapArg) {
      const sizeMB = Number(heapArg.split('=')[1]);
      expect(sizeMB).toBeLessThanOrEqual(16_384);
    }
  });
});
