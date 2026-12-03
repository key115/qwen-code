/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { beforeEach, expect, it, vi } from 'vitest';
import type { CompletedToolCall, Config } from '@qwen-code/qwen-code-core';
import { observeInteractiveModTool } from './interactive-mod-tool-observer.js';
// 【補足】このファイルの役割: observeInteractiveModTool（./interactive-mod-tool-observer.ts）の単体テスト。
// この関数は、Mod のツールミドルウェア経由で行われた「実際のツール実行（native attempt）」を 1 回ごとに観察し、
// LLM クライアントへの完了記録と、メモリ/コンテキストファイル（QWEN.md 等）書き込み後のシステム指示の
// 再読込（refresh）を行う。Mod が結果を error/cancelled に書き換えても、実際に成功した書き込みの後処理は
// 失われてはならない、という点を中心に検証する。
//
// 【補足】vi.hoisted() はモック関数を vi.mock のファクトリより先に用意するための仕組み
// （vi.mock はファイル先頭に巻き上げられるため、通常の const はまだ初期化されていない）。
// ここでは core のメモリ再読込モジュール（memory/refresh.js）を丸ごと偽物に差し替え、
// 「何回・どんな引数で呼ばれたか」だけを確認する。
const mocks = vi.hoisted(() => ({
  managed: vi.fn(),
  context: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/memory/refresh.js', () => ({
  refreshMemoryAfterManagedWrite: mocks.managed,
  didWriteProjectContextFile: mocks.context,
  refreshMemoryInstruction: mocks.refresh,
}));
// 【補足】既定値: 「プロジェクトのコンテキストファイルへの書き込みあり」(true)、
// 「管理メモリのリフレッシュは行われなかった」(false)。この組み合わせだと refreshMemoryInstruction に進む。
beforeEach(() => {
  vi.resetAllMocks();
  mocks.context.mockReturnValue(true);
  mocks.managed.mockResolvedValue(false);
});
// 【補足】実行自体は成功（executionStatus: 'success'）したが、post フック等で最終ステータスが
// error / cancelled になったケース。`it.each` は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。
// 検証内容:
// 1. 同じ callId で 2 回観察しても、毎回記録・リフレッシュする（重複排除で 2 回目を捨てない）
// 2. refresh.ts へ渡す候補のステータスは実行結果に基づく 'success'
// 3. 観察対象の call オブジェクト自体（status）は書き換えない
it.each(['error', 'cancelled'] as const)(
  'preserves successful writes followed by native %s',
  async (status) => {
    const record = vi.fn();
    const config = {
      getLlmClient: () => ({ recordCompletedToolCall: record }),
      getProjectRoot: () => '/workspace',
    } as unknown as Config;
    const call: CompletedToolCall = {
      status,
      request: {
        callId: 'same',
        name: 'write_file',
        args: { file_path: '/workspace/QWEN.md' },
        isClientInitiated: false,
        prompt_id: 'turn',
      },
      response: {
        callId: 'same',
        responseParts: [],
        resultDisplay: 'post hook stopped',
        error: new Error('post hook stopped'),
        errorType: undefined,
        executionStatus: 'success',
      },
    };
    await observeInteractiveModTool(config, call, true);
    await observeInteractiveModTool(config, call, true);
    expect(record).toHaveBeenCalledTimes(2);
    expect(mocks.managed).toHaveBeenCalledTimes(2);
    expect(mocks.managed.mock.calls[0][1][0].status).toBe('success');
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(call.status).toBe(status);
  },
);
// 【補足】引数検証で弾かれて実行されなかった（executionStatus: 'not_started'）呼び出しは「書き込み」と
// みなさず 'error' として渡し、システム指示の再読込もしない。さらにクライアント起点の呼び出し
// （isClientInitiated: true）は観察対象外で、LLM クライアントへの記録も増えないことを確認する。
it('does not turn validation rejection or client calls into writes', async () => {
  const record = vi.fn();
  const config = {
    getLlmClient: () => ({ recordCompletedToolCall: record }),
    getProjectRoot: () => '/workspace',
  } as unknown as Config;
  const call: CompletedToolCall = {
    status: 'error',
    request: {
      callId: 'call',
      name: 'write_file',
      args: {},
      isClientInitiated: false,
      prompt_id: 'turn',
    },
    response: {
      callId: 'call',
      responseParts: [],
      resultDisplay: undefined,
      error: new Error('invalid'),
      errorType: undefined,
      executionStatus: 'not_started',
    },
  };
  await observeInteractiveModTool(config, call, true);
  expect(mocks.managed.mock.calls[0][1][0].status).toBe('error');
  expect(mocks.refresh).not.toHaveBeenCalled();
  call.request.isClientInitiated = true;
  await observeInteractiveModTool(config, call, true);
  expect(record).toHaveBeenCalledOnce();
});
