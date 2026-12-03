/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ（auto-memory）抽出の入口 runAutoMemoryExtract()
// （packages/core/src/memory/extract.ts）が、config を渡されたときに「フォークしたエージェント」による
// 抽出経路 runAutoMemoryExtractionByAgent()（./extractionAgentPlanner.ts）へ処理を委譲することを検証する。
// エージェント本体（LLM 呼び出し）はモックに差し替え、モック内で実際にトピックファイルを書き込むことで、
// 抽出結果がメモリディレクトリに反映され scanAutoMemoryTopicDocuments()（./scan.ts）で読めることまで確認する。
// 実ファイルシステムを使うため、一時ディレクトリを作成・削除する。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import { runAutoMemoryExtract } from './extract.js';
import { getAutoMemoryRoot, type ProjectMemoryOwner } from './paths.js';
import { scanAutoMemoryTopicDocuments } from './scan.js';
import { ensureAutoMemoryScaffold } from './store.js';

// 【補足】エージェント抽出関数をモック関数（vi.fn()）に置き換える。vi.mock はファイル先頭へ巻き上げ（hoist）られ、
// import より先に評価されるため、上で import した runAutoMemoryExtractionByAgent もこのモックになる。
// 実際の LLM サブエージェントを起動させず、テストごとに mockImplementation で振る舞いを決める狙い。
vi.mock('./extractionAgentPlanner.js', () => ({
  runAutoMemoryExtractionByAgent: vi.fn(),
}));

describe('auto-memory extraction with agent planner', () => {
  let tempDir: string;
  let projectRoot: string;
  let owner: ProjectMemoryOwner;
  // 【補足】Config の全メソッドは不要なので、抽出処理が参照する 2 メソッドだけを持つオブジェクトを
  // `as Config` で型アサーション（Java のキャストに近いが実行時チェックは無い）している。
  // getProjectMemoryOwner はメモリの保存先（memoryBaseDir）を一時ディレクトリに向けるために使う。
  const mockConfig = {
    getSessionId: () => 'session-1',
    getProjectMemoryOwner: () => owner,
  } as Config;

  // 【補足】各テスト前に一時ディレクトリを作り、プロジェクトのメモリ用スキャフォールド（カーソル・メタデータ等の
  // 初期ファイル群）を用意する。runAutoMemoryExtract はプロジェクト側スキャフォールドを前提にしているため。
  // vi.clearAllMocks() で前のテストの呼び出し記録をリセットする。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'auto-memory-extract-agent-'),
    );
    projectRoot = path.join(tempDir, 'project');
    owner = { cwd: path.join(tempDir, 'workspace'), memoryBaseDir: tempDir };
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(projectRoot, undefined, owner);
    vi.clearAllMocks();
  });

  // 【補足】一時ディレクトリを削除する。maxRetries/retryDelay は、ファイルハンドルの解放待ちなどで
  // 削除が一時的に失敗する環境（主に Windows）向けの再試行設定。
  afterEach(async () => {
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】config ありで runAutoMemoryExtract を呼ぶと、エージェント抽出関数が正しい引数
  // （config, projectRoot, skippedHistory=undefined, abortSignal=undefined, owner）で呼ばれ、
  // その戻り値の touchedTopics が結果に反映され、エージェントが書いたファイルが scan で読めることを検証する。
  // 履歴に「新しい空でないユーザー発言」があるので、早期スキップ（カーソルだけ進める経路）には入らない。
  it('uses the forked-agent execution path when config is provided', async () => {
    // 【補足】モック実装: 本物のエージェントの代わりに user トピックのファイル（YAML フロントマター付き Markdown）を
    // 書き込み、エージェントの結果オブジェクト（更新トピック、更新スコープ、ツール実行の有無、システムメッセージ）を返す。
    vi.mocked(runAutoMemoryExtractionByAgent).mockImplementation(async () => {
      const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
      const userPath = path.join(memoryRoot, 'user', 'terse-responses.md');
      await fs.mkdir(path.dirname(userPath), { recursive: true });
      await fs.writeFile(
        userPath,
        [
          '---',
          'name: Terse responses',
          'description: User prefers terse responses.',
          'type: user',
          '---',
          '',
          '- User prefers terse responses.',
          '',
        ].join('\n'),
        'utf-8',
      );

      return {
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: 'Managed auto-memory updated: user.md',
      };
    });

    const result = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [
        {
          role: 'user',
          parts: [{ text: 'I prefer terse responses.' }],
        },
      ],
    });

    expect(result.touchedTopics).toEqual(['user']);
    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledWith(
      mockConfig,
      projectRoot,
      undefined,
      undefined,
      owner,
    );

    const docs = await scanAutoMemoryTopicDocuments(projectRoot, owner);
    expect(docs.find((doc) => doc.type === 'user')?.body).toContain(
      'User prefers terse responses.',
    );
  });
});
