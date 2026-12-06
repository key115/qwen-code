/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {
  coreEvents,
  ExitCodes,
  resolveLatestSameRepoTranscriptSession,
  resolveSameRepoTranscriptSession,
  TranscriptSessionError,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import { resolveHeadlessResume } from './sessionResume.js';
import { buildResumedSessionData } from '../utils/resumeSessionData.js';
import { runExitCleanupWithTimeout } from '../utils/cleanup.js';

// 【補足】このファイルの役割: ./sessionResume.ts の resolveHeadlessResume() のテスト。
// ヘッドレス（-p）実行で --resume <ID> / --continue（同じリポジトリの最新セッション）/
// --fork-session が指定されたとき、再開するトランスクリプト（会話履歴）を探して
// 再開用データ（buildResumedSessionData の結果）を作る。失敗時はエラーを通知して
// 終了コード 42（ExitCodes.FATAL_INPUT_ERROR）で終わる。呼び出し元は ./headlessSession.ts。
// トランスクリプトの検索関数・終了時クリーンアップ・再開データ構築はすべてモックしている。

// 【補足】トランスクリプト検索の 2 関数だけを vi.fn() に差し替え、残りは本物を使う。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    resolveSameRepoTranscriptSession: vi.fn(),
    resolveLatestSameRepoTranscriptSession: vi.fn(),
  };
});

vi.mock('../utils/cleanup.js', () => ({
  runExitCleanupWithTimeout: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../utils/resumeSessionData.js', () => ({
  buildResumedSessionData: vi.fn(),
}));

const WORKSPACE = '/workspace/demo';

function args(overrides: Partial<CliArgs> = {}): CliArgs {
  return { print: true, ...overrides } as unknown as CliArgs;
}

// 【補足】process.exit を本当に呼ぶとテストランナーごと終了してしまうため、
// exit を「ExitSignal を throw する」実装に差し替える（beforeEach 参照）。
class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

describe('resolveHeadlessResume', () => {
  let exitSpy: MockInstance<
    (code?: string | number | null | undefined) => never
  >;
  let feedbackSpy: MockInstance<typeof coreEvents.emitFeedback>;

  beforeEach(() => {
    vi.mocked(resolveSameRepoTranscriptSession).mockReset();
    vi.mocked(resolveLatestSameRepoTranscriptSession).mockReset();
    vi.mocked(buildResumedSessionData).mockReset();
    vi.mocked(runExitCleanupWithTimeout).mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as never);
    feedbackSpy = vi.spyOn(coreEvents, 'emitFeedback');
  });

  afterEach(() => {
    exitSpy.mockRestore();
    feedbackSpy.mockRestore();
  });

  // 【補足】--remote-session は対話モード専用なので、ヘッドレスでは入力エラー（42）にし、
  // エラーメッセージを通知した上で終了時クリーンアップを実行する。
  it('rejects a remote session in headless mode', async () => {
    await expect(
      resolveHeadlessResume({
        cliArgs: args({ remoteSession: 'remote-id' }),
        workspaceRoot: WORKSPACE,
      }),
    ).rejects.toMatchObject({ code: ExitCodes.FATAL_INPUT_ERROR });

    expect(feedbackSpy).toHaveBeenCalledWith(
      'error',
      '--remote-session currently requires interactive mode.',
    );
    expect(runExitCleanupWithTimeout).toHaveBeenCalled();
  });

  // 【補足】--resume の値が空白だけなら ID なしとみなしてエラー。
  it('requires a session identifier for --resume', async () => {
    await expect(
      resolveHeadlessResume({
        cliArgs: args({ resume: '  ' }),
        workspaceRoot: WORKSPACE,
      }),
    ).rejects.toMatchObject({ code: ExitCodes.FATAL_INPUT_ERROR });

    expect(feedbackSpy).toHaveBeenCalledWith(
      'error',
      expect.stringContaining('--resume requires a session identifier'),
    );
  });

  // 【補足】セッションが見つからない等の解決失敗は "Error resuming session: ..." として通知し、
  // 終了コード 42（= ExitCodes.FATAL_INPUT_ERROR）で終わる。
  it('reports resume resolution failures and exits 42', async () => {
    vi.mocked(resolveSameRepoTranscriptSession).mockRejectedValue(
      new Error('Session not found'),
    );

    await expect(
      resolveHeadlessResume({
        cliArgs: args({ resume: 'missing-id' }),
        workspaceRoot: WORKSPACE,
      }),
    ).rejects.toMatchObject({ code: ExitCodes.FATAL_INPUT_ERROR });

    expect(feedbackSpy).toHaveBeenCalledWith(
      'error',
      'Error resuming session: Session not found',
    );
  });

  // 【補足】--continue で続きのセッションが 1 つも無い（NO_SESSIONS_FOUND）場合は、
  // 専用の分かりやすいメッセージを出す。
  it('reports an empty --continue history', async () => {
    vi.mocked(resolveLatestSameRepoTranscriptSession).mockRejectedValue(
      new TranscriptSessionError('NO_SESSIONS_FOUND', 'none'),
    );

    await expect(
      resolveHeadlessResume({
        cliArgs: args({ continue: true }),
        workspaceRoot: WORKSPACE,
      }),
    ).rejects.toMatchObject({ code: ExitCodes.FATAL_INPUT_ERROR });

    expect(feedbackSpy).toHaveBeenCalledWith(
      'error',
      'No conversation found to continue',
    );
  });

  // 【補足】--continue では最新セッションを探し、--session-id（current-id）を新しいセッション ID
  // （targetSessionId）として、fork 指定とともに再開データ構築へ渡す。
  // resumeSessionAt などの履歴位置指定は渡さない。
  it('builds resumed data for --continue without plan copying', async () => {
    const resolved = { sessionInfo: { id: 'source-id' } };
    const resumed = { sessionId: 'source-id' };
    vi.mocked(resolveLatestSameRepoTranscriptSession).mockResolvedValue(
      resolved as never,
    );
    vi.mocked(buildResumedSessionData).mockResolvedValue(resumed as never);

    const result = await resolveHeadlessResume({
      cliArgs: args({ continue: true, sessionId: 'current-id', forkSession: true }),
      workspaceRoot: WORKSPACE,
    });

    expect(result).toBe(resumed);
    expect(resolveLatestSameRepoTranscriptSession).toHaveBeenCalledWith(
      WORKSPACE,
      'current-id',
    );
    expect(buildResumedSessionData).toHaveBeenCalledWith(
      {
        transcriptStore: expect.anything(),
        sessionId: 'current-id',
        sessionArtifactProjectRoot: WORKSPACE,
      },
      resolved,
      { forkSession: true, targetSessionId: 'current-id' },
    );
  });

  // 【補足】--resume では前後空白を除いた ID でセッションを探し、
  // 「どのターン時点から再開するか（resumeSessionAt）」「どのターンを捨てるか（resumeDropsTurn）」
  // といった履歴オプションをそのまま再開データ構築に渡す。
  it('builds resumed data for --resume with historical options', async () => {
    const resolved = { sessionInfo: { id: 'source-id' } };
    const resumed = { sessionId: 'source-id' };
    vi.mocked(resolveSameRepoTranscriptSession).mockResolvedValue(
      resolved as never,
    );
    vi.mocked(buildResumedSessionData).mockResolvedValue(resumed as never);

    const result = await resolveHeadlessResume({
      cliArgs: args({
        resume: '  source-id  ',
        resumeSessionAt: 'turn-3',
        resumeDropsTurn: 'turn-4',
      }),
      workspaceRoot: WORKSPACE,
    });

    expect(result).toBe(resumed);
    expect(resolveSameRepoTranscriptSession).toHaveBeenCalledWith(
      WORKSPACE,
      'source-id',
      expect.any(String),
    );
    expect(buildResumedSessionData).toHaveBeenCalledWith(
      expect.objectContaining({ sessionArtifactProjectRoot: WORKSPACE }),
      resolved,
      {
        forkSession: undefined,
        resumeSessionAt: 'turn-3',
        resumeDropsTurn: 'turn-4',
        targetSessionId: undefined,
      },
    );
  });

  // 【補足】再開系のフラグが無ければ何も探さず undefined（＝新規セッション）を返す。
  it('returns undefined when no resume flag is present', async () => {
    await expect(
      resolveHeadlessResume({ cliArgs: args(), workspaceRoot: WORKSPACE }),
    ).resolves.toBeUndefined();
    expect(resolveSameRepoTranscriptSession).not.toHaveBeenCalled();
    expect(resolveLatestSameRepoTranscriptSession).not.toHaveBeenCalled();
  });
});
