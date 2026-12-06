/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: readFileExecution.ts の runReadFileExecution() / readFileStage() のテスト。
// これは Read ツール（packages/harness/core/src/tools/read-file.ts）の実行全体に
// 60 秒（READ_FILE_TIMEOUT_MS）の合計タイムアウトをかけ、各段階（stat / read_file など）の
// 進捗を診断ログ（emitReadFileDiagnostic）へ記録する仕組み。
// ここでは次を検証する:
//   - 止まった I/O をタイムアウトで打ち切り、後から完了しても結果を捨てる（終了ログは 1 回だけ）
//   - 親の中断（AbortSignal）の理由をそのまま伝える
//   - 診断ログにファイル内容やパスを含めない（情報漏えい防止）
// vi.useFakeTimers() で時間を仮想化し、60 秒待たずにタイムアウトを再現している。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitReadFileDiagnostic } from './diagnosticInterceptors.js';
import { runWithToolCallContext } from './toolCallContext.js';
import { runWithAgentContext } from './agentContext.js';
import { sessionIdContext } from './sessionIdContext.js';
import { promptIdContext } from './promptIdContext.js';
import {
  READ_FILE_TIMEOUT_MS,
  ReadFileTimeoutError,
  readFileStage,
  runReadFileExecution,
} from './readFileExecution.js';

// 【補足】診断ログ出力関数をモックに差し替え、どんなイベントが記録されたかを呼び出し履歴で検証する。
vi.mock('./diagnosticInterceptors.js', () => ({
  emitReadFileDiagnostic: vi.fn(),
}));
// 【補足】正常終了時に operation が返すダミーのツール結果（ToolResult）。
const result = { llmContent: 'ok', returnDisplay: 'ok' };

// 保护单次总预算、取消语义和单终态；阶段日志不得泄露文件内容或路径。
// （訳）1 回の実行全体の時間予算、キャンセルの意味、終了状態が 1 つだけであることを守る。
// 段階ごとのログにファイル内容やパスを漏らしてはならない。
describe('Read execution deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】各段階で I/O が永久に止まった場合を想定。
  //   1. 解決されない Promise（stalled）を段階内で待たせる
  //   2. 仮想時間を 60 秒進め、ReadFileTimeoutError で失敗することを確認
  //   3. タイムアウトは子の AbortController だけを中断し、親シグナルは中断しない
  //   4. その後 I/O が遅れて完了しても、'finished' ログは 1 回のままで 'late_settlement' が記録される
  //   5. タイマーが残っていない（リーク無し）
  it.each(['stat', 'read_file', 'context_discovery'] as const)(
    'bounds a stalled %s and discards late settlement',
    async (phase) => {
      let resolve!: () => void;
      const stalled = new Promise<void>((done) => {
        resolve = done;
      });
      const parent = new AbortController();
      const execution = runReadFileExecution(parent.signal, async () => {
        await readFileStage(phase, () => stalled);
        return result;
      });
      const outcome = execution.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(READ_FILE_TIMEOUT_MS);
      expect(await outcome).toBeInstanceOf(ReadFileTimeoutError);
      expect(parent.signal.aborted).toBe(false);
      expect(emitReadFileDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            event: 'finished',
            status: 'timeout',
            phases: [phase],
            operation_pending: true,
          }),
        }),
      );
      resolve();
      await vi.advanceTimersByTimeAsync(0);
      const terminal = vi
        .mocked(emitReadFileDiagnostic)
        .mock.calls.filter(([event]) => event.data.event === 'finished');
      expect(terminal).toHaveLength(1);
      expect(emitReadFileDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { event: 'late_settlement', status: 'discarded' },
        }),
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  // 【補足】タイムアウトは段階ごとではなく実行全体の合計であることを確認。
  // stat で 30 秒使い、read_file が止まれば、残り 30 秒（合計 60 秒）でタイムアウトする。
  it('does not reset the budget between phases', async () => {
    const execution = runReadFileExecution(
      new AbortController().signal,
      async () => {
        await readFileStage(
          'stat',
          () =>
            new Promise<void>((resolve) =>
              setTimeout(resolve, READ_FILE_TIMEOUT_MS / 2),
            ),
        );
        await readFileStage('read_file', () => new Promise<never>(() => {}));
        return result;
      },
    );
    const outcome = execution.then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(READ_FILE_TIMEOUT_MS);
    expect(await outcome).toBeInstanceOf(ReadFileTimeoutError);
  });

  // 【補足】ユーザー操作などで親が中断されたら、その中断理由（reason）をそのまま投げる。
  // 中断後に I/O が遅れて reject しても未処理の Promise 拒否（unhandled rejection）にならず、
  // 終了ログの status は 'cancelled' になることを確認する。
  it('preserves parent cancellation and observes a late I/O rejection', async () => {
    const parent = new AbortController();
    const reason = new Error('cancelled by user');
    let reject!: (error: Error) => void;
    const execution = runReadFileExecution(
      parent.signal,
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const outcome = execution.then(
      () => undefined,
      (error: unknown) => error,
    );
    parent.abort(reason);
    expect(await outcome).toBe(reason);
    reject(new Error('late I/O failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(emitReadFileDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          event: 'finished',
          status: 'cancelled',
        }),
      }),
    );
  });

  // 【補足】AsyncLocalStorage ベースの各コンテキスト（セッション ID / プロンプト ID / エージェント / ツール呼び出し）
  // の値が診断ログに紐付けられること、かつエラーメッセージ本文（パスや内容を含みうる）は記録せず
  // エラーコード（'EIO'）だけを残すことを検証する。呼び出し側には元のエラーがそのまま返る。
  it('correlates diagnostics without recording raw errors or file data', async () => {
    const execution = sessionIdContext.run('session', () =>
      promptIdContext.run('turn', () =>
        runWithAgentContext(
          { agentId: 'agent-id', agentType: 'explorer' },
          () =>
            runWithToolCallContext(
              { callId: 'call', toolCallScopeId: 'scheduler' },
              () =>
                runReadFileExecution(new AbortController().signal, async () => {
                  await readFileStage('stat', async () => {
                    throw Object.assign(
                      new Error('/private/secret-file.txt: secret content'),
                      { code: 'EIO' },
                    );
                  });
                  return result;
                }),
            ),
        ),
      ),
    );
    await expect(execution).rejects.toThrow('secret');
    expect(emitReadFileDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        turnId: 'turn',
        toolCallId: 'call',
        agentId: 'agent-id',
        data: expect.objectContaining({
          phase: 'stat',
          error_code: 'EIO',
          status: 'failed',
        }),
      }),
    );
    expect(
      JSON.stringify(vi.mocked(emitReadFileDiagnostic).mock.calls),
    ).not.toContain('secret');
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】診断ログの出力が例外を投げても、ツール結果には影響しない（ログは補助機能のため）。
  it('returns normal results even when diagnostic logging fails', async () => {
    vi.mocked(emitReadFileDiagnostic).mockImplementationOnce(() => {
      throw new Error('logger unavailable');
    });
    await expect(
      runReadFileExecution(new AbortController().signal, async () => result),
    ).resolves.toBe(result);
    expect(vi.getTimerCount()).toBe(0);
  });
});
