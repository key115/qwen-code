/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: workerRuntime.ts の runWorkerCli()（CLI を Worker スレッドとして動かす入口）の
// 「ホストからの終了要求の扱い」を検証するユニットテスト。
// 本体は parentPort（親スレッドとの通信口）で 'runtime.close' メッセージを受けると、
// 'runtime.closing'（終了受付＋クリーンアップのタイムアウト値）を返信してから gracefulExit で後片付けして終了する。
// 依存モジュール（worker_threads・core・CLI 本体 main など）はすべてモックし、終了処理の流れだけを観察する。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// 【補足】モックが共有する状態。parentPort の代わり（on/postMessage/unref）、gracefulExit（exit）、
// クリーンアップのタイムアウト（17 秒固定）、cleanup モジュールの読み込みを失敗させるフラグなど。
// vi.hoisted で vi.mock より先に作り、ファクトリ内から参照できるようにしている。
const state = vi.hoisted(() => ({
  on: vi.fn(),
  postMessage: vi.fn(),
  unref: vi.fn(),
  exit: vi.fn(),
  timeout: vi.fn(() => 17_000),
  importFailure: false,
  enableGuard: vi.fn(),
}));
vi.mock('node:worker_threads', () => ({ parentPort: state, workerData: {} }));
vi.mock('@qwen-code/core', () => ({
  enableDetachedProcessGuard: state.enableGuard,
  traceStartupStepAsync: vi.fn((_step, action) => action()),
  runLogger: { error: vi.fn() },
}));
vi.mock('./workerCwdShim.js', () => ({ installWorkerCwdShim: vi.fn() }));
vi.mock('../qwen.js', () => ({ main: vi.fn() }));
vi.mock('../startup/sessionConfigHome.js', () => ({
  initializeSessionConfigHome: vi.fn(),
}));
vi.mock('../config/configDirFlag.js', () => ({
  applyConfigDirFlagFromArgv: vi.fn(),
}));
// 【補足】cleanup.js は本体内で動的 import されるので、importFailure が true なら読み込み時に例外を投げる。
vi.mock('../utils/cleanup.js', () => {
  if (state.importFailure) throw new Error('cleanup module unavailable');
  return {
    gracefulExit: state.exit,
    getExitCleanupTimeoutMs: state.timeout,
  };
});
const previousExitCode = process.exitCode;
// 【補足】resetModules でモジュールキャッシュを消し、テストごとに workerRuntime.js を読み直す
// （本体のモジュール内状態、例えば closing フラグをリセットするため）。exitCode は afterEach で元に戻す。
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.importFailure = false;
});
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
  vi.doUnmock('../utils/cleanup.js');
});

// 【補足】runWorkerCli() を実行し、parentPort.on('message', ...) に登録されたハンドラーを取り出して返すヘルパー。
// 同時に、切り離された子プロセスの監視（enableDetachedProcessGuard）が 1 回有効化されたことも確認する。
async function closeHandler() {
  const { runWorkerCli } = await import('./workerRuntime.js');
  await runWorkerCli();
  expect(state.enableGuard).toHaveBeenCalledOnce();
  return state.on.mock.calls.find(([event]) => event === 'message')![1] as (
    message: unknown,
  ) => void;
}

// 【補足】次の 3 点を確認する:
//   1. 無関係なメッセージ（type: 'irrelevant'）は無視する
//   2. cleanup モジュールの動的 import が終わる前に 'runtime.close' が 2 回届いても、終了処理は 1 回だけ
//      （closing フラグによる二重実行防止）。返信 'runtime.closing' も 1 回だけ
//   3. 事前に process.exitCode = 1（失敗）が設定されていれば、その終了コードを保って終了する
it('deduplicates host close before the import settles and preserves a prior failure', async () => {
  const close = await closeHandler();
  process.exitCode = 1;
  close({ type: 'irrelevant' });
  close({ type: 'runtime.close' });
  close({ type: 'runtime.close' });
  await vi.waitFor(() => expect(state.exit).toHaveBeenCalledOnce());
  expect(state.postMessage).toHaveBeenCalledExactlyOnceWith({
    type: 'runtime.closing',
    timeoutMs: 17_000,
  });
  expect(state.exit).toHaveBeenCalledWith(1, { exitReason: 'natural_end' });
});

// 【補足】cleanup モジュール自体の読み込みに失敗した場合、未処理の Promise 拒否にせず process.exit(1) で
// 失敗終了し、ホストへ「終了受付」を誤って返信しない（postMessage が呼ばれない）こと。
// vi.doMock は vi.mock と違い巻き上げられないため、このテストの中だけ差し替えが効く。
it('observes a failed cleanup import and exits with failure', async () => {
  const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
  state.importFailure = true;
  vi.doMock('../utils/cleanup.js', () => {
    throw new Error('cleanup module unavailable');
  });
  const close = await closeHandler();
  close({ type: 'runtime.close' });
  await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(1));
  expect(state.postMessage).not.toHaveBeenCalled();
});
