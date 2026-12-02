/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: managed-shell-publisher.ts の ManagedShellPublisherRegistry（Shell ツールの
// 出力を外部の「Shell パブリッシャー」へ HTTP RPC で中継・確定するレジストリ）のテスト。
// 主な観点:
//   1. publisher 登録ルートの書き手世代（writerGeneration）によるフェンス（古い書き手の拒否）
//   2. publisher が消えた（接続拒否）とき、「キャンセル済みかつプロセスグループが確実に停止した」と
//      証明できる場合に限り、出力不明（producer_lost）のキャンセル結果として確定させること
//   3. 証明条件が 1 つでも欠けた場合や、publisher が生きていて HTTP エラーで拒否した場合は
//      例外にして確定させない（誤った「停止済み」報告を防ぐ fail-closed 設計）
// Windows ではプロセスグループの概念が異なるため、多くのテストが skipIf でスキップされる。
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import type { ShellExecutionResult } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import type { ToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';
import {
  HOSTED_SHELL_PUBLISHER_PATH,
  MANAGED_SHELL_PUBLISHER_ROUTE,
  ManagedShellPublisherRegistry,
} from './managed-shell-publisher.js';

// 【補足】各テストで使うリソース。afterEach で必ず後始末する（プロセスグループの強制終了、
// executor・HTTP サーバーのクローズ、モック復元、一時ディレクトリ削除）。
let directory: string | undefined;
let executor: ManagedToolExecutor | undefined;
let publisher: Server | undefined;
let worker: Server | undefined;
let pgid: number | undefined;
// 【補足】HTTP サーバーを閉じるヘルパー。closeAllConnections() で keep-alive 接続も切ってから
// close() の完了コールバックを Promise 化して待つ。テスト内で「publisher 喪失」を再現するのにも使う。
async function close(server: Server | undefined): Promise<void> {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
// 【補足】プロセスグループが生存しているかを調べる。process.kill(-pgid, 0) は負の PID で
// グループ全体を対象にし、シグナル 0 は実際には何も送らず存在確認だけを行う（POSIX の慣習）。
// ESRCH（該当プロセスなし）なら消滅、それ以外のエラーは再送出。
function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}
afterEach(async () => {
  if (pgid && groupAlive(pgid)) process.kill(-pgid, 'SIGKILL');
  await executor?.close();
  await close(publisher);
  await close(worker);
  vi.restoreAllMocks();
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
  executor = undefined;
  publisher = undefined;
  worker = undefined;
  pgid = undefined;
});

// 【補足】テスト用の環境一式を組み立てるフィクスチャ:
//   1. 偽の publisher（Express アプリ）を起動。prepare には要求どおりの identity を、finalize には
//      finalized 引数（指定時）を、それ以外には accepted: true を返す。refusal 指定時は該当
//      operation に指定ステータスで拒否応答を返す
//   2. ワーカー側の Express アプリに ManagedShellPublisherRegistry.register() で内部ルートを設置
//      （第 3 引数はセッション 'runtime-a' のみ有効とする判定関数）
//   3. ワーカーの publisher 登録ルートへ POST して偽 publisher を runtime-a に登録
// 戻り値の prepares()/refusals() はクロージャで呼び出し回数を参照するための関数。
async function registryFixture(
  finalized?: ToolResultEnvelope,
  refusal?: { operation: 'finalize' | 'accept'; status: number },
) {
  const publisherApp = express();
  publisherApp.use(express.json());
  let prepares = 0;
  let refusals = 0;
  publisherApp.post(HOSTED_SHELL_PUBLISHER_PATH, (request, response) => {
    response.set('Cache-Control', 'no-store');
    response.set('Connection', 'close');
    if (refusal && request.body.operation === refusal.operation) {
      refusals++;
      response.status(refusal.status).json({
        code: 'hosted_shell_publication_failed',
      });
      return;
    }
    if (request.body.operation === 'prepare') {
      prepares++;
      const { reference, capture } = request.body.request;
      response.json({
        tenantId: capture.tenantId,
        sessionId: capture.sessionId,
        turnId: capture.turnId,
        executionCallId: capture.executionCallId,
        callId: reference.callId,
        invocationDigest: reference.argsDigest,
        bindingGeneration: capture.bindingGeneration,
        captureId: 'capture-original',
        revision: 1,
      });
    } else if (request.body.operation === 'finalize' && finalized) {
      response.json({
        ...finalized,
        executionStatus: request.body.executionStatus,
      });
    } else response.json({ accepted: true });
  });
  publisher = createServer(publisherApp);
  await new Promise<void>((resolve) =>
    publisher!.listen(0, '127.0.0.1', resolve),
  );
  const registry = new ManagedShellPublisherRegistry();
  const workerApp = express();
  registry.register(
    workerApp,
    { token: 'runtime-token', leaseId: 'lease-a', epoch: 1 },
    (sessionId) => sessionId === 'runtime-a',
  );
  worker = createServer(workerApp);
  await new Promise<void>((resolve) => worker!.listen(0, '127.0.0.1', resolve));
  const installed = await fetch(
    `http://127.0.0.1:${(worker.address() as AddressInfo).port}${MANAGED_SHELL_PUBLISHER_ROUTE.path}`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer runtime-token',
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json',
        'X-Qwen-Managed-Lease-Id': 'lease-a',
        'X-Qwen-Managed-Lease-Epoch': '1',
      },
      body: JSON.stringify({
        protocolVersion: 3,
        toolResult: 'managed-tool-result/1',
        sessionId: 'runtime-a',
        publisher: {
          url: `http://127.0.0.1:${(publisher.address() as AddressInfo).port}${HOSTED_SHELL_PUBLISHER_PATH}`,
          token: 'a'.repeat(43),
        },
      }),
    },
  );
  expect(installed.status).toBe(200);
  await installed.body?.cancel();
  return { registry, prepares: () => prepares, refusals: () => refusals };
}
// 【補足】観測モード無しでも、publisher の置き換えが書き手世代でフェンスされることを検証する。
// expectInstall(トークン, 世代, 期待ステータス) の流れ:
//   - 世代なしで a を登録 → 200。世代なしで別の b → 409（記述子が異なる）
//   - 世代 0 → 400（不正値）。世代 1 で a → 200、世代 2 で b → 200、同じ世代 2 の再送 → 200
//   - 古い世代 1 や世代なしの a → 409
//   - detachSession も古い世代（1）や世代なしでは false、最新世代 2 なら true
//   - detach 後も最高水位は残るため世代なし登録は 409、より新しい世代 3 なら 200
it('fences Shell publisher replacement even without Runtime observation', async () => {
  const registry = new ManagedShellPublisherRegistry();
  const workerApp = express();
  registry.register(
    workerApp,
    { token: 'runtime-token', leaseId: 'lease-a', epoch: 1 },
    (sessionId) => sessionId === 'runtime-a',
  );
  worker = createServer(workerApp);
  await new Promise<void>((resolve) => worker!.listen(0, '127.0.0.1', resolve));
  const install = (token: string, writerGeneration: unknown) =>
    fetch(
      `http://127.0.0.1:${(worker!.address() as AddressInfo).port}${MANAGED_SHELL_PUBLISHER_ROUTE.path}`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer runtime-token',
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json',
          'X-Qwen-Managed-Lease-Id': 'lease-a',
          'X-Qwen-Managed-Lease-Epoch': '1',
        },
        body: JSON.stringify({
          protocolVersion: 3,
          toolResult: 'managed-tool-result/1',
          sessionId: 'runtime-a',
          publisher: {
            url: `http://127.0.0.1:4001${HOSTED_SHELL_PUBLISHER_PATH}`,
            token,
          },
          writerGeneration,
        }),
      },
    );

  const expectInstall = async (
    token: string,
    writerGeneration: number | undefined,
    status: number,
  ) => {
    const response = await install(token.repeat(43), writerGeneration);
    expect(response.status).toBe(status);
    if (status === 200)
      expect(await response.json()).not.toHaveProperty('observation');
    else await response.body?.cancel();
  };
  await expectInstall('a', undefined, 200);
  await expectInstall('b', undefined, 409);
  await expectInstall('a', 0, 400);
  await expectInstall('a', 1, 200);
  await expectInstall('b', 2, 200);
  await expectInstall('b', 2, 200);
  await expectInstall('a', 1, 409);
  await expectInstall('a', undefined, 409);
  expect(registry.detachSession('runtime-a', 1)).toBe(false);
  expect(registry.detachSession('runtime-a')).toBe(false);
  expect(registry.hasSession('runtime-a')).toBe(true);
  expect(registry.detachSession('runtime-a', 2)).toBe(true);
  await expectInstall('a', undefined, 409);
  await expectInstall('a', 3, 200);
});
// 【補足】実プロセスを使った end-to-end 寄りのテスト:
//   1. 子プロセスを 1 つ spawn して待機し続ける Node プログラムを run_shell_command で実行
//      （once.txt に 1 回だけ追記し、親子の PID を pids.json に書く）
//   2. pids.json が出るまで待ち、ps コマンドでプロセスグループ ID（pgid）を取得
//   3. publisher を閉じて喪失させた状態で cancelV3() し、プロセスグループ全体が消えるのを待つ
//   4. 結果が cancelled + capture.captureReason 'producer_lost'（出力不明・配信ブロック）で確定し、
//      statusV3 でも同じ値、prepare は 1 回だけ（再実行されない）ことを検証
// Storage.getGlobalQwenDir をモックしてグローバル設定ディレクトリを一時ディレクトリに隔離している。
it.skipIf(process.platform === 'win32')(
  'settles a physically stopped foreground Shell when its original publisher is lost',
  async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'qwen-publisher-lost-'));
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'global'),
    );
    const { registry, prepares } = await registryFixture();
    const prepare = vi.spyOn(registry, 'prepare');
    const program = [
      'const fs=require("node:fs"),cp=require("node:child_process");',
      'const child=cp.spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{stdio:"ignore"});',
      'fs.appendFileSync("once.txt","once\\n");',
      'fs.writeFileSync("pids.json",JSON.stringify({parent:process.pid,child:child.pid}));',
      'const timer=setTimeout(()=>process.exit(0),60000);',
      'const stop=()=>{clearTimeout(timer);child.kill("SIGTERM")};',
      'process.on("SIGTERM",stop);process.on("SIGINT",stop);',
      'child.on("exit",()=>process.exit(0));',
    ].join('');
    const input = {
      command: `"${process.execPath}" -e '${program}'`,
      timeout: 60_000,
      is_background: false,
    };
    const reference = {
      sessionId: 'runtime-a',
      promptId: 'prompt-a',
      callId: 'call-original',
      argsDigest: managedToolDigest(input),
    };
    const tools = createManagedToolSet(directory, 'runtime-a');
    executor = new ManagedToolExecutor(async () => tools, registry);
    const pending = executor.executeV3({
      reference,
      toolName: 'run_shell_command',
      input,
      capture: {
        tenantId: 'tenant-a',
        sessionId: 'session-a',
        turnId: 'turn-a',
        executionCallId: 'execution-original',
        bindingGeneration: '1',
        capturePolicy: 'complete_required',
      },
    });
    // 【補足】PID フィクスチャが書かれる前に実行が確定してしまった場合（コマンド失敗など）を検出して
    // 原因を分かりやすく報告するための変数。`void` は Promise を意図的に待たないことを示す。
    let earlyView: unknown;
    void pending.then((view) => {
      earlyView = view;
    });
    let pids: { parent: number; child: number } | undefined;
    await vi.waitFor(
      async () => {
        if (earlyView)
          throw new Error(
            'Execution settled before PID fixture: ' +
              JSON.stringify(earlyView),
          );
        pids = JSON.parse(
          await readFile(path.join(directory!, 'pids.json'), 'utf8'),
        );
        expect(pids?.parent).toBeGreaterThan(1);
      },
      { timeout: 5000 },
    );
    pgid = Number(
      execFileSync('ps', ['-p', String(pids!.parent), '-o', 'pgid='], {
        encoding: 'utf8',
      }).trim(),
    );
    expect(groupAlive(pgid)).toBe(true);
    expect(prepares()).toBe(1);
    await close(publisher);
    executor.cancelV3(reference);
    const view = await pending;
    await vi.waitFor(() => expect(groupAlive(pgid!)).toBe(false));
    expect(await readFile(path.join(directory, 'once.txt'), 'utf8')).toBe(
      'once\n',
    );
    console.info('publisher-loss-physical-observation', {
      pids,
      pgid,
      processGroupGone: !groupAlive(pgid),
      prepares: prepares(),
      view,
    });
    expect(view.state).toBe('settled');
    expect(view.result).toMatchObject({
      executionStatus: 'cancelled',
      capture: {
        captureStatus: 'unavailable',
        captureReason: 'producer_lost',
        manifest: null,
        deliveryStatus: 'blocked',
      },
    });
    expect(executor.statusV3(reference)).toEqual(view);
    expect(prepares()).toBe(1);
    expect(prepare).toHaveBeenCalledTimes(1);
  },
);

// 【補足】以下のテストは実プロセスを使わず、registry.prepare() で得たシンク（sink）に開始 PID と
// 物理的なプロセス結果を直接与えて、証明条件の各要素を個別に検証する。captureRequest はその共通入力。
const captureRequest: LocalShellCaptureRequest = {
  reference: {
    sessionId: 'runtime-a',
    promptId: 'prompt-a',
    callId: 'call-original',
    argsDigest: 'a'.repeat(64),
  },
  capture: {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    turnId: 'turn-a',
    executionCallId: 'execution-original',
    bindingGeneration: '1',
    capturePolicy: 'complete_required',
  },
};
// 【補足】physicalResult() は「シグナル 15（SIGTERM）で中断（aborted）された child_process 実行」という、
// 停止証明の条件をすべて満たす物理結果を返す。各テストはここから 1 項目だけ崩して挙動を確かめる。
const recordedPid = 424242;
function physicalResult(): ShellExecutionResult {
  return {
    rawOutput: Buffer.alloc(0),
    output: '',
    exitCode: null,
    signal: 15,
    error: null,
    aborted: true,
    promoted: false,
    pid: recordedPid,
    executionMethod: 'child_process',
  };
}
// 【補足】process.kill をスパイし、recordedPid のグループに対する生存確認（kill(-pid, 0)）だけを
// 制御された結果に差し替える: 'gone' は ESRCH（消滅）、'alive' は成功（生存）、'denied' は EPERM
// （権限なしで判定不能）。それ以外の呼び出しは本物の process.kill に委譲する。
function groupProbe(outcome: 'gone' | 'alive' | 'denied') {
  const original = process.kill.bind(process);
  return vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid !== -recordedPid || signal !== 0) return original(pid, signal);
    if (outcome === 'alive') return true;
    throw Object.assign(new Error('controlled group probe'), {
      code: outcome === 'gone' ? 'ESRCH' : 'EPERM',
    });
  });
}

// 【補足】publisher 喪失時に「停止済みキャンセル」と証明してはいけないケースの網羅テスト。
// 物理結果なし / 中断されていない / バックグラウンド昇格済み / PID 不一致 / PID 不明で child_process 以外
// （none・node-pty・lydell-node-pty）/ 開始 PID が 0・1・NaN / グループ生存 / 生存確認が権限不足 /
// そもそも成功ステータス、のいずれでも finalize は例外で失敗しなければならない。
it
  .skipIf(process.platform === 'win32')
  .each([
    'missing-physical',
    'not-aborted',
    'promoted',
    'wrong-pid',
    'undefined-none',
    'undefined-node-pty',
    'undefined-lydell-pty',
    'started-zero',
    'started-one',
    'started-nan',
    'group-alive',
    'group-denied',
    'ordinary-success',
  ])('does not certify publisher loss with %s', async (missing) => {
  const { registry } = await registryFixture();
  const { sink } = await registry.prepare(captureRequest);
  let started = recordedPid;
  if (missing === 'started-zero') started = 0;
  if (missing === 'started-one') started = 1;
  if (missing === 'started-nan') started = Number.NaN;
  sink.setStarted(started);
  const physical = physicalResult();
  if (missing === 'not-aborted') physical.aborted = false;
  if (missing === 'promoted') physical.promoted = true;
  if (missing === 'wrong-pid') physical.pid = recordedPid + 1;
  if (missing.startsWith('undefined-')) {
    physical.pid = undefined;
    physical.executionMethod =
      missing === 'undefined-none'
        ? 'none'
        : missing === 'undefined-node-pty'
          ? 'node-pty'
          : 'lydell-node-pty';
  }
  if (missing !== 'missing-physical') sink.setProcessResult(physical);
  await close(publisher);
  groupProbe(
    missing === 'group-alive'
      ? 'alive'
      : missing === 'group-denied'
        ? 'denied'
        : 'gone',
  );
  await expect(
    sink.finalize(missing === 'ordinary-success' ? 'success' : 'cancelled', []),
  ).rejects.toThrow();
});

// 【補足】証明が成立して producer_lost の結果が作られた場合、registry.accept() が受け付けるのは
// finalize が返した「そのオブジェクト自身」（参照の同一性）だけで、structuredClone した複製や
// 形だけ似せたオブジェクトは拒否することを検証。外部から偽の「喪失結果」を持ち込ませないため。
// また同じ executionCallId の再 prepare では同じシンクと identity が再利用されることも確認する。
it.skipIf(process.platform === 'win32')(
  'accepts only the original private lost-capture result, never its clone or matching shape',
  async () => {
    const { registry, prepares } = await registryFixture();
    const prepare = vi.spyOn(registry, 'prepare');
    const { sink, identity } = await registry.prepare(captureRequest);
    sink.setStarted(recordedPid);
    sink.setProcessResult({ ...physicalResult(), pid: undefined });
    const retry = await registry.prepare(captureRequest);
    expect(retry.sink).toBe(sink);
    expect(retry.identity).toEqual(identity);
    await close(publisher);
    groupProbe('gone');
    const result = await sink.finalize('cancelled', []);
    expect(result).toMatchObject({
      executionStatus: 'cancelled',
      capture: {
        captureStatus: 'unavailable',
        captureReason: 'producer_lost',
        manifest: null,
        deliveryStatus: 'blocked',
      },
    });
    await expect(registry.accept(identity, result)).resolves.toEqual({
      executionCallId: 'execution-original',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    await expect(
      registry.accept(identity, structuredClone(result)),
    ).rejects.toThrow();
    await expect(
      registry.accept(identity, { ...result, responseParts: [] }),
    ).rejects.toThrow();
    expect(prepares()).toBe(2);
    expect(prepare).toHaveBeenCalledTimes(2);
  },
);

// 【補足】publisher 喪失時のキャンセル結果に含めるエラー詳細のサイズ上限を検証:
// message は UTF-8 で 1024 バイト以内（絵文字のようなマルチバイト文字を途中で切らない）、
// type は 128 文字以内に切り詰める。expect.soft は失敗してもテストを継続する（複数の失敗をまとめて報告）。
// `%#` はテスト名にケースの番号を埋め込むプレースホルダー。
it.skipIf(process.platform === 'win32').each([
  { message: 'x'.repeat(4096), expectedMessage: 'x'.repeat(1024) },
  { message: 'x'.repeat(1023) + '😀', expectedMessage: 'x'.repeat(1023) },
])(
  'bounds cancellation error details when its original publisher is lost (%#)',
  async ({ message, expectedMessage }) => {
    const { registry } = await registryFixture();
    const { sink, identity } = await registry.prepare(captureRequest);
    sink.setStarted(recordedPid);
    sink.setProcessResult(physicalResult());
    await close(publisher);
    groupProbe('gone');
    const result = await sink.finalize('cancelled', [], {
      message,
      type: 'y'.repeat(512),
    });
    expect(result.error?.message).toBeTruthy();
    expect
      .soft(Buffer.byteLength(result.error!.message))
      .toBeLessThanOrEqual(1024);
    expect.soft(result.error?.type?.length).toBeLessThanOrEqual(128);
    expect(result.error).toEqual({
      message: expectedMessage,
      type: 'y'.repeat(128),
    });
    await expect(registry.accept(identity, result)).resolves.toMatchObject({
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
  },
);

// 【補足】publisher が finalize に返す「完了済み capture（manifest 付き）」の結果フィクスチャ。
const finalizedFixture: ToolResultEnvelope = {
  executionStatus: 'cancelled',
  responseParts: [{ text: 'fixture preview' }],
  capture: {
    captureStatus: 'complete',
    captureReason: null,
    previewTruncated: false,
    deliveryStatus: 'pending',
    manifest: {
      resourceId: 'fixture-manifest',
      kind: 'managed-tool-result-manifest',
      schemaVersion: 1,
      byteLength: 2,
      digest: 'b'.repeat(64),
    },
  },
};

// 【補足】publisher が生きていて HTTP エラー（409/503/401）で finalize を拒否した場合は、
// 「接続不能（喪失）」ではないので producer_lost 扱いにせず、例外で失敗することを検証。
// .then(成功時, 失敗時) で結果を { value } / { error } に変換して比較している。
it.skipIf(process.platform === 'win32').each([409, 503, 401])(
  'rejects finalize when a live publisher refuses with HTTP %i',
  async (status) => {
    const { registry, refusals } = await registryFixture(undefined, {
      operation: 'finalize',
      status,
    });
    const { sink } = await registry.prepare(captureRequest);
    sink.setStarted(recordedPid);
    sink.setProcessResult(physicalResult());
    groupProbe('gone');
    const outcome = await sink.finalize('cancelled', []).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect(publisher?.listening).toBe(true);
    expect(refusals()).toBe(1);
    expect(outcome).toEqual({
      error: expect.objectContaining({
        message: 'Shell publisher refused the request.',
      }),
    });
  },
);

// 【補足】同様に accept を publisher が HTTP エラーで拒否した場合も例外になることを検証。
it.skipIf(process.platform === 'win32').each([409, 503, 401])(
  'rejects accept when a live publisher refuses with HTTP %i',
  async (status) => {
    const { registry, refusals } = await registryFixture(finalizedFixture, {
      operation: 'accept',
      status,
    });
    const { sink, identity } = await registry.prepare(captureRequest);
    sink.setStarted(recordedPid);
    sink.setProcessResult(physicalResult());
    groupProbe('gone');
    const finalized = await sink.finalize('cancelled', []);
    const outcome = await registry.accept(identity, finalized).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect(publisher?.listening).toBe(true);
    expect(refusals()).toBe(1);
    expect(outcome).toEqual({
      error: expect.objectContaining({
        message: 'Shell publisher refused the request.',
      }),
    });
  },
);

// 【補足】finalize は成功（manifest 確定）した後、accept の前に publisher が消えた場合:
// finalize が返したオブジェクト自身なら manifest を保持したまま deliveryStatus 'blocked' で受理し、
// 複製（structuredClone / スプレッドコピー）は拒否する。結果オブジェクトが改変されないことも確認。
it.skipIf(process.platform === 'win32')(
  'keeps a finalized manifest when the publisher disappears before its cancellation receipt',
  async () => {
    const { registry, prepares } = await registryFixture(finalizedFixture);
    const { sink, identity } = await registry.prepare(captureRequest);
    sink.setStarted(recordedPid);
    sink.setProcessResult(physicalResult());
    groupProbe('gone');
    const finalized = await sink.finalize('cancelled', []);
    expect(finalized.capture).toEqual(finalizedFixture.capture);
    await close(publisher);
    await expect(
      registry.accept(identity, structuredClone(finalized)),
    ).rejects.toThrow();
    await expect(registry.accept(identity, { ...finalized })).rejects.toThrow();
    await expect(registry.accept(identity, finalized)).resolves.toEqual({
      executionCallId: 'execution-original',
      manifest: finalizedFixture.capture!.manifest,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    expect(finalized.capture).toEqual(finalizedFixture.capture);
    expect(prepares()).toBe(1);
  },
);
// 【補足】finalize 済み結果の accept 時に publisher が消えた場合でも、停止証明の条件が欠けていれば
// （成功ステータス、物理結果なし、未中断、昇格済み、PID 不一致、グループ生存/判定不能）
// blocked として受理せず例外にすることを検証。
it
  .skipIf(process.platform === 'win32')
  .each([
    'ordinary-success',
    'missing-physical',
    'not-aborted',
    'promoted',
    'wrong-pid',
    'group-alive',
    'group-denied',
  ])('rejects a finalized lost-publisher receipt with %s', async (missing) => {
  const { registry } = await registryFixture(finalizedFixture);
  const { sink, identity } = await registry.prepare(captureRequest);
  sink.setStarted(recordedPid);
  const physical = physicalResult();
  if (missing === 'not-aborted') physical.aborted = false;
  if (missing === 'promoted') physical.promoted = true;
  if (missing === 'wrong-pid') physical.pid = recordedPid + 1;
  if (missing !== 'missing-physical') sink.setProcessResult(physical);
  groupProbe(
    missing === 'group-alive'
      ? 'alive'
      : missing === 'group-denied'
        ? 'denied'
        : 'gone',
  );
  const finalized = await sink.finalize(
    missing === 'ordinary-success' ? 'success' : 'cancelled',
    [],
  );
  expect(finalized.capture?.manifest).toEqual(
    finalizedFixture.capture!.manifest,
  );
  await close(publisher);
  await expect(registry.accept(identity, finalized)).rejects.toThrow();
});
