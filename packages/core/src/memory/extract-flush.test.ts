/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MemoryManager.flushPendingExtract()（manager.ts）を検証するテスト。
// 抽出スキップの実験（#13004）でスキップされたターンは「保留（pending）」として記録され、ACP セッションのクローズ時に
// flushPendingExtract() でまとめて抽出される（呼び出し元: packages/cli/src/acp-integration/acpAgent.ts）。
// 永続化されたカーソル（処理済みオフセット）が保留分より先へ進んでいても、未抽出の分（replay debt）を
// 失わずに flush で再生（replay）することを確認する。抽出エージェント本体はモック化している。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { MemoryManager } from './manager.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import { getAutoMemoryExtractCursorPath } from './paths.js';

// 【補足】LLM を使う抽出エージェントをモック化し、呼び出し回数と渡された履歴だけを検証する。
vi.mock('./extractionAgentPlanner.js', () => ({
  runAutoMemoryExtractionByAgent: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

// 【補足】シナリオ:
//  1. QWEN_HOME を一時ディレクトリにし、スキップ予算を 1 ターンに設定（vi.stubEnv は afterEach の unstubAllEnvs で戻る）。
//  2. 1 回目の schedule(first) で抽出が実行される（何も保存しないがメモリに取り組んだ → 次ターンのスキップが有効化）。
//  3. 2 回目の schedule(parked) は 'cadence' でスキップされ、スナップショットが保留される（owed 部分が未抽出）。
//  4. 3 回目の schedule でカーソルは 6 まで進むが、エージェント呼び出しは 1 回のまま（owed は未抽出の「負債」として残る）。
//  5. flush 1 回目: エージェントが何もしなかった（extractorEngaged: false）ので false。保留は残り、カーソルも変わらない。
//     このときエージェントに渡された履歴（第 3 引数）が owed 部分だけであることを確認する。
//  6. flush 2 回目: 抽出が成功し true。再び owed が渡される。
//  7. flush 3 回目: 保留が無いのでエージェントを呼ばずに true。
it('retains unconsumed replay debt even when the persisted cursor is ahead', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-flush-'));
  vi.stubEnv('QWEN_HOME', path.join(tempDir, 'home'));
  vi.stubEnv('QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS', '1');
  const projectRoot = path.join(tempDir, 'project');
  await fs.mkdir(projectRoot);
  const manager = new MemoryManager();
  const config = {
    getSessionId: () => 'session-1',
    getProjectRoot: () => projectRoot,
  } as Config;
  const agent = vi.mocked(runAutoMemoryExtractionByAgent);
  agent.mockResolvedValue({
    touchedTopics: [],
    touchedProjectScope: false,
    touchedUserScope: false,
    hasToolActivity: true,
    extractorEngaged: true,
    systemMessage: undefined,
  });
  const first: Content[] = [
    { role: 'user', parts: [{ text: 'Hello' }] },
    { role: 'model', parts: [{ text: 'Hello' }] },
  ];
  const owed: Content[] = [
    {
      role: 'user',
      parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }],
    },
    { role: 'model', parts: [{ text: 'Image received' }] },
  ];
  const parked = [...first, ...owed];
  const schedule = (history: Content[]) =>
    manager.scheduleExtract({
      projectRoot,
      sessionId: 'session-1',
      history,
      config,
      belowCompactionWarn: true,
    });
  // 【補足】抽出カーソルファイルから処理済みオフセット（何件目まで処理したか）を読み出すヘルパー。
  const offset = async () =>
    (
      JSON.parse(
        await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf8'),
      ) as { processedOffset: number }
    ).processedOffset;

  try {
    await schedule(first);
    expect((await schedule(parked)).skippedReason).toBe('cadence');
    await schedule([...parked, ...owed]);
    expect(agent).toHaveBeenCalledTimes(1);
    expect(await offset()).toBe(6);

    agent.mockResolvedValueOnce({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: false,
      extractorEngaged: false,
      systemMessage: undefined,
    });
    const flushed = await manager.flushPendingExtract('session-1', 5_000);
    expect(await offset()).toBe(6);
    expect(agent).toHaveBeenCalledTimes(2);
    expect(agent.mock.calls[1][2]).toEqual(owed);
    expect(flushed).toBe(false);

    expect(await manager.flushPendingExtract('session-1', 5_000)).toBe(true);
    expect(agent).toHaveBeenCalledTimes(3);
    expect(agent.mock.calls[2][2]).toEqual(owed);
    expect(await offset()).toBe(6);
    expect(await manager.flushPendingExtract('session-1', 5_000)).toBe(true);
    expect(agent).toHaveBeenCalledTimes(3);
  } finally {
    // 【補足】drain() で実行中の抽出をすべて待ってから一時ディレクトリを削除する（後片付け中の書き込み競合を防ぐ）。
    await manager.drain();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
