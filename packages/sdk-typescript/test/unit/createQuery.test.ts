/**
 * Unit tests for query() option mapping
 *
 * 日本語
 * query() のオプション変換（QueryOptions → TransportOptions）の単体テスト。
 */

// 【補足】このファイルの役割: SDK の公開関数 query()（src/query/createQuery.ts）が、
// 利用者から受け取った QueryOptions を、CLI 子プロセスを起動する ProcessTransport の
// TransportOptions へ正しく写し替えるかを検証する。
// 実際にプロセスを起動しないよう、ProcessTransport・Query・prepareSpawnInfo をモックに差し替え、
// 「ProcessTransport のコンストラクタに何が渡されたか」だけを見る。

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { QueryOptions } from '../../src/query/createQuery.js';

const mockProcessTransport = vi.fn();
const mockQuery = vi.fn();
const mockPrepareSpawnInfo = vi.fn();

// 【補足】vi.mock はモジュール読み込みを差し替える（vitest がファイル先頭へ巻き上げる）。
// 各テストで createQuery.js を動的 import（await import）しているので、その時点でモックが適用される。
vi.mock('../../src/transport/ProcessTransport.js', () => ({
  ProcessTransport: mockProcessTransport,
}));

vi.mock('../../src/query/Query.js', () => ({
  Query: mockQuery,
}));

vi.mock('../../src/utils/cliPath.js', () => ({
  prepareSpawnInfo: mockPrepareSpawnInfo,
}));

describe('query()', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // 【補足】CLI 実行ファイルの探索結果は不要なので undefined を返す。
    // ProcessTransport / Query は query() が触るメソッド・プロパティだけを持つ最小のスタブにする。
    mockPrepareSpawnInfo.mockReturnValue(undefined);
    mockProcessTransport.mockImplementation(() => ({
      write: vi.fn(),
      readMessages: vi.fn(),
      close: vi.fn(),
      waitForExit: vi.fn(),
      endInput: vi.fn(),
      exitError: null,
    }));
    mockQuery.mockImplementation(() => ({
      initialized: Promise.resolve(),
      getSessionId: () => 'test-session-id',
      streamInput: vi.fn(),
    }));
  });

  it('maps string systemPrompt to TransportOptions.systemPrompt', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        systemPrompt: 'You are a strict reviewer.',
      } satisfies QueryOptions,
    });

    expect(mockProcessTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: 'You are a strict reviewer.',
      }),
    );
  });

  // 【補足】{ type: 'preset', append } 形式は「既定のシステムプロンプトを残したまま末尾に追記する」指定。
  // systemPrompt（全置換）ではなく appendSystemPrompt に入ることを確認する。
  it('maps preset systemPrompt append to TransportOptions.appendSystemPrompt', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        systemPrompt: {
          type: 'preset',
          preset: 'qwen_code',
          append: 'Be terse.',
        },
      } satisfies QueryOptions,
    });

    const transportOptions = mockProcessTransport.mock.calls[0]?.[0];

    expect(transportOptions.appendSystemPrompt).toBe('Be terse.');
    expect(transportOptions.systemPrompt).toBeUndefined();
  });

  // 【補足】preset は 'qwen_code' のみ有効。型では弾かれる値を as never で無理やり渡し、
  // 実行時バリデーション（型チェックを経ない JS 利用者向け）でも例外になり、
  // プロセス起動前に止まる（ProcessTransport が呼ばれない）ことを確認する。
  it('rejects non-qwen preset names at runtime validation', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    expect(() =>
      query({
        prompt: 'hello',
        options: {
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            append: 'Be terse.',
          } as never,
        } satisfies QueryOptions,
      }),
    ).toThrow(/systemPrompt/);
    expect(mockProcessTransport).not.toHaveBeenCalled();
  });

  // 【補足】追加されたオプション群がそのまま TransportOptions へ渡ること。
  // 末尾の sessionId の検証: forkSession（再開元セッションを分岐して新しいセッションにする）のときは、
  // resume で指定した ID を流用せず、新しい UUID が採番されることを確認している。
  it('passes new option fields through to TransportOptions', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        forkSession: true,
        resume: '123e4567-e89b-12d3-a456-426614174000',
        maxToolCalls: 10,
        maxSubagentDepth: 3,
        includeDirectories: ['/tmp/a', '/tmp/b'],
        extraArgs: ['--verbose'],
        extensions: ['ext1'],
        allowedMcpServerNames: ['server1'],
        fallbackModel: ['model-a', 'model-b'],
        proxy: 'http://localhost:8080',
        sandbox: true,
        safeMode: true,
        insecure: false,
        worktree: false,
        disabledSlashCommands: ['cmd1'],
      } satisfies QueryOptions,
    });

    const transportOptions = mockProcessTransport.mock.calls[0]?.[0];

    expect(transportOptions.forkSession).toBe(true);
    expect(transportOptions.maxToolCalls).toBe(10);
    expect(transportOptions.maxSubagentDepth).toBe(3);
    expect(transportOptions.includeDirectories).toEqual(['/tmp/a', '/tmp/b']);
    expect(transportOptions.extraArgs).toEqual(['--verbose']);
    expect(transportOptions.extensions).toEqual(['ext1']);
    expect(transportOptions.allowedMcpServerNames).toEqual(['server1']);
    expect(transportOptions.fallbackModel).toEqual(['model-a', 'model-b']);
    expect(transportOptions.proxy).toBe('http://localhost:8080');
    expect(transportOptions.sandbox).toBe(true);
    expect(transportOptions.safeMode).toBe(true);
    expect(transportOptions.insecure).toBe(false);
    expect(transportOptions.worktree).toBe(false);
    expect(transportOptions.disabledSlashCommands).toEqual(['cmd1']);
    expect(transportOptions.sessionId).not.toBe(
      '123e4567-e89b-12d3-a456-426614174000',
    );
    expect(transportOptions.sessionId).toMatch(/^[0-9a-f]{8}-/);
  });

  // 【補足】fork 時でも利用者が sessionId を明示したら、自動採番ではなくその値を使うこと。
  it('uses explicit sessionId when forkSession is true', async () => {
    const { query } = await import('../../src/query/createQuery.js');

    query({
      prompt: 'hello',
      options: {
        forkSession: true,
        resume: '123e4567-e89b-12d3-a456-426614174000',
        sessionId: '234e5678-e89b-12d3-a456-426614174001',
      } satisfies QueryOptions,
    });

    const transportOptions = mockProcessTransport.mock.calls[0]?.[0];
    expect(transportOptions.sessionId).toBe(
      '234e5678-e89b-12d3-a456-426614174001',
    );
    expect(transportOptions.sessionId).not.toBe(
      '123e4567-e89b-12d3-a456-426614174000',
    );
  });
});
