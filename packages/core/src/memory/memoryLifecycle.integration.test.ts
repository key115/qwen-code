/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ（managed auto-memory）のライフサイクル全体を通しで確かめる結合テスト。
// 抽出（MemoryManager.scheduleExtract → extract）→ インデックス再構築（indexer.ts）→ 整理・重複排除
// （dream.ts の runManagedAutoMemoryDream）→ 想起（recall.ts の resolveRelevantAutoMemoryPromptForQuery）→
// 忘却（forget.ts）までを、実ファイルシステム上の一時ディレクトリで実行する。
// LLM を呼ぶ 2 つのエージェント（抽出エージェント extractionAgentPlanner.ts と dream エージェント
// dreamAgentPlanner.ts）だけを vi.mock で差し替え、「エージェントがファイルを書いた結果」を決め打ちで再現する。
// それ以外（キュー制御、スキャン、インデックス、想起スコアリング）は本物のコードが動く。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import { runManagedAutoMemoryDream } from './dream.js';
import { DREAM_OPERATIONS_FILENAME } from './dream-operations.js';
import { planManagedAutoMemoryDreamByAgent } from './dreamAgentPlanner.js';
import { MemoryManager } from './manager.js';
import { rebuildManagedAutoMemoryIndex } from './indexer.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryFilePath,
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
} from './paths.js';
import {
  forgetManagedAutoMemoryMatches,
  selectManagedAutoMemoryForgetCandidates,
} from './forget.js';
import { resolveRelevantAutoMemoryPromptForQuery } from './recall.js';
import { scanAutoMemoryTopicDocuments } from './scan.js';
import { ensureAutoMemoryScaffold } from './store.js';

// 【補足】vi.mock はモジュール全体をテスト用の偽物に置き換える（import より先に巻き上げ（hoist）られて評価される）。
// ここでは LLM 呼び出しを伴う関数を vi.fn() にし、beforeEach で mockImplementation を与える。
vi.mock('./extractionAgentPlanner.js', () => ({
  runAutoMemoryExtractionByAgent: vi.fn(),
}));

vi.mock('./dreamAgentPlanner.js', () => ({
  planManagedAutoMemoryDreamByAgent: vi.fn(),
}));

/** A topic file: frontmatter followed by a blank line and the body lines. （トピックファイルの内容: frontmatter、空行、本文の行を順に連結する） */
const memoryDoc = (
  type: string,
  name: string,
  description: string,
  ...body: string[]
) =>
  [
    '---',
    `type: ${type}`,
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    ...body,
  ].join('\n');

// 【補足】メモリルート配下の相対パスにトピックファイルを書き込み（親ディレクトリも作成）、絶対パスを返すヘルパー。
async function writeMemoryDoc(
  root: string,
  relativePath: string,
  content: string,
) {
  const filePath = getAutoMemoryFilePath(root, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf-8');
  return filePath;
}

// 【補足】会話履歴の 1 ターン（Gemini API 形式の Content: role と parts）を作るヘルパー。
const userTurn = (text: string) => ({ role: 'user', parts: [{ text }] });

describe('managed auto-memory lifecycle integration', () => {
  const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  let tempDir: string;
  let projectRoot: string;
  let mockConfig: Config;
  let extractionCount: number;
  let mgr: MemoryManager;

  // 【補足】前準備:
  // 1. QWEN_CODE_MEMORY_BASE_DIR を一時ディレクトリへ向け、clearAutoMemoryRootCache() でパス解決のキャッシュを消す。
  // 2. 最低限のメソッドだけを持つ Config のスタブを `as Config` で型を合わせて作る（TypeScript の型アサーション。
  //    Java のキャストと違い実行時チェックは無い）。
  // 3. 抽出エージェントのモック: 1 回目は user/terse-responses.md、2 回目以降は reference/latency-dashboard.md を書く。
  // 4. dream エージェントのモック: 正規版の user トピックを frontmatter 拡充して書き直し、重複ファイル
  //    user/terse-duplicate.md を削除・統合（dedupe）する操作ファイル（DREAM_OPERATIONS_FILENAME）を書く。
  beforeEach(async () => {
    mgr = new MemoryManager();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-lifecycle-int-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    await ensureAutoMemoryScaffold(
      projectRoot,
      new Date('2026-04-01T00:00:00.000Z'),
    );
    mockConfig = {
      getSessionId: () => 'session-1',
      getModel: () => 'qwen3-coder-plus',
      getMemoryRecallMode: () => 'structured',
      getStructuredMemoryRecallEnabled: () => true,
      isTrustedFolder: () => true,
    } as Config;
    vi.clearAllMocks();
    extractionCount = 0;
    vi.mocked(runAutoMemoryExtractionByAgent).mockImplementation(
      async (_config, root: string) => {
        extractionCount += 1;
        const topic = extractionCount > 1 ? 'reference' : 'user';
        const relativePath =
          topic === 'reference'
            ? path.join('reference', 'latency-dashboard.md')
            : path.join('user', 'terse-responses.md');
        const description =
          topic === 'reference'
            ? 'https://grafana.example/d/api-latency'
            : 'I prefer terse responses.';
        await writeMemoryDoc(
          root,
          relativePath,
          memoryDoc(
            topic,
            topic === 'reference' ? 'Latency Dashboard' : 'Terse Responses',
            description,
            description,
            '',
          ),
        );

        return {
          touchedTopics: [topic],
          touchedProjectScope: true,
          touchedUserScope: false,
          hasToolActivity: true,
          systemMessage: undefined,
        };
      },
    );
    vi.mocked(planManagedAutoMemoryDreamByAgent).mockImplementation(
      async () => {
        const canonicalPath = getAutoMemoryFilePath(
          projectRoot,
          path.join('user', 'terse-responses.md'),
        );
        await fs.writeFile(
          canonicalPath,
          [
            '---',
            'type: user',
            'name: Terse Responses',
            'description: I prefer terse responses.',
            'category: communication_preference',
            'keywords:',
            '  - concise responses',
            '  - response style',
            'usage_scenarios:',
            '  - Writing responses',
            '---',
            '',
            'I prefer terse responses.',
            '',
            'Why: User repeatedly asks for concise replies.',
          ].join('\n'),
          'utf-8',
        );
        await fs.writeFile(
          path.join(getAutoMemoryRoot(projectRoot), DREAM_OPERATIONS_FILENAME),
          `${JSON.stringify({
            version: 1,
            delete: ['user/terse-duplicate.md'],
            operations: [
              {
                type: 'dedupe',
                sources: ['user/terse-duplicate.md'],
                target: 'user/terse-responses.md',
              },
            ],
          })}\n`,
          'utf-8',
        );
        return {
          status: 'completed',
          finalText: 'Consolidated duplicate terse-response memories.',
          filesTouched: [canonicalPath],
        };
      },
    );
  });

  /**
   * Writes 200 filler reference docs plus a target doc with the oldest mtime,
   * and checks that the capped scan drops the target.
   *
   * 日本語
   * 無関係な reference ドキュメント 200 件と、最も古い更新時刻（mtime）を持つ対象ドキュメントを書き込み、
   * 件数上限付きのスキャン（scanAutoMemoryTopicDocuments）では対象が漏れることを確認する。
   * 【補足】通常スキャンは新しい順に 200 件までしか読まない。このヘルパーで「上限外」の状態を作り、
   * 想起・忘却が上限に関係なく対象を見つけられるかを後続のテストで検証する。戻り値は対象のパス。
   */
  async function seedTargetBeyondScanCap(
    fillerBody: string,
    targetDescription: string,
  ) {
    await Promise.all(
      Array.from({ length: 200 }, (_, index) =>
        writeMemoryDoc(
          projectRoot,
          `reference/filler-${String(index).padStart(3, '0')}.md`,
          memoryDoc(
            'reference',
            `Filler ${index}`,
            'Unrelated historical note',
            fillerBody,
          ),
        ),
      ),
    );

    const targetPath = await writeMemoryDoc(
      projectRoot,
      'reference/overflow-target.md',
      memoryDoc(
        'reference',
        'Overflow Zephyr Marker',
        targetDescription,
        'The saved codeword is OVERFLOW-ZEPHYR-7040.',
      ),
    );
    // Oldest mtime, so the target ranks 201st and the capped scan drops it.
    // （mtime を最古にすることで対象は 201 番目になり、上限付きスキャンから外れる。）
    await fs.utimes(targetPath, new Date(0), new Date(0));

    const cappedDocs = await scanAutoMemoryTopicDocuments(projectRoot);
    expect(cappedDocs).toHaveLength(200);
    expect(cappedDocs.some((doc) => doc.filePath === targetPath)).toBe(false);
    return targetPath;
  }

  afterEach(async () => {
    // A failed or timed-out attempt can leave an extraction running, and a
    // finishing extraction starts its queued successor from a finally block,
    // after drain() has snapshotted the in-flight set. Wait until no extract
    // work is left, or teardown deletes a live extraction's tree and the
    // writes surface as ENOENT — even when a retry passed.
    //
    // 日本語
    // 失敗またはタイムアウトした試行が抽出を実行中のまま残すことがある。また、終了する抽出は
    // finally ブロックからキュー待ちの後続を開始するが、それは drain() が実行中の集合をスナップショットした後になる。
    // 抽出の作業が残らなくなるまで待たないと、後片付けが実行中の抽出のディレクトリツリーを削除してしまい、
    // （リトライで成功した場合でさえ）書き込みが ENOENT として表面化する。
    while (
      mgr
        .listTasksByType('extract', projectRoot)
        .some((task) => task.status === 'running' || task.status === 'pending')
    ) {
      await mgr.drain();
    }
    // Pin the wait loop: extract work must be terminal before fs.rm runs, and
    // any failure while waiting has only its task record as a trace (the
    // debugLogger is a no-op without a bound session).
    //
    // 日本語
    // 待機ループの結果を固定する: fs.rm の前に抽出の作業はすべて終了状態でなければならない。
    // 待機中に起きた失敗の痕跡はタスクレコードにしか残らない（セッションに紐付かない debugLogger は何もしない）ため、
    // ここで failed タスクのエラーが空であることも確認する。
    const extractTasks = mgr.listTasksByType('extract', projectRoot);
    expect(
      extractTasks.filter(
        (task) => task.status === 'running' || task.status === 'pending',
      ),
    ).toEqual([]);
    expect(
      extractTasks
        .filter((task) => task.status === 'failed')
        .map((task) => task.error),
    ).toEqual([]);
    mgr.resetExtractStateForTests();
    if (originalMemoryBase === undefined) {
      delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    } else {
      process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
    }
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】メインシナリオ:
  // 1. 抽出を 2 回スケジュール。1 回目の実行中に呼んだ 2 回目は即座に skippedReason='queued'（キュー待ち）で返る。
  // 2. drain() で 2 回目（キュー待ち）の完了まで待つ → user と reference のトピックができる。
  // 3. 手動で project トピックと重複 user トピックを追加し、インデックスを再構築する。
  // 4. dream を実行し、重複 1 件が統合（dedupedEntries=1）されて重複ファイルが削除されることを確認する。
  // 5. 想起（recall）で関連トピック（user/terse-responses、reference/latency-dashboard）がプロンプトに入り、
  //    一方で一時的な project メモの本文や「Why:」行（根拠の説明）はプロンプトに含まれないことを確認する。
  it('supports a durable memory lifecycle across extraction, recall, and dream', async () => {
    const firstExtraction = mgr.scheduleExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [userTurn('I prefer terse responses.')],
    });

    const queuedExtraction = await mgr.scheduleExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [
        userTurn('I prefer terse responses.'),
        { role: 'model', parts: [{ text: 'Understood.' }] },
        userTurn(
          'The latency dashboard is https://grafana.example/d/api-latency',
        ),
      ],
    });

    expect(queuedExtraction.skippedReason).toBe('queued');

    const firstResult = await firstExtraction;
    expect(firstResult.touchedTopics).toEqual(['user']);

    const drained = await mgr.drain({
      timeoutMs: 1_000,
    });
    expect(drained).toBe(true);

    const latency =
      'The latency dashboard is https://grafana.example/d/api-latency';
    await writeMemoryDoc(
      projectRoot,
      path.join('project', 'latency-dashboard.md'),
      memoryDoc(
        'project',
        'Latency Dashboard',
        latency,
        latency,
        '',
        'Why: This is temporary for this task.',
      ),
    );
    await rebuildManagedAutoMemoryIndex(projectRoot);

    const duplicateUserPath = await writeMemoryDoc(
      projectRoot,
      path.join('user', 'terse-duplicate.md'),
      memoryDoc(
        'user',
        'User Memory Duplicate',
        'Duplicate terse preference',
        'I prefer terse responses.',
        '',
        'Why: User repeatedly asks for concise replies.',
      ),
    );
    await rebuildManagedAutoMemoryIndex(projectRoot);

    const dreamResult = await runManagedAutoMemoryDream(
      projectRoot,
      new Date('2026-04-01T03:00:00.000Z'),
      mockConfig,
    );
    expect(dreamResult.touchedTopics).toContain('user');
    expect(dreamResult.dedupedEntries).toBe(1);
    await expect(fs.stat(duplicateUserPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const indexContent = await fs.readFile(
      getAutoMemoryIndexPath(projectRoot),
      'utf-8',
    );
    const docs = await scanAutoMemoryTopicDocuments(projectRoot);
    const userDoc = docs.find((doc) => doc.type === 'user');
    const projectDoc = docs.find((doc) => doc.type === 'project');
    const referenceDoc = docs.find((doc) => doc.type === 'reference');

    expect(userDoc?.body).toContain('I prefer terse responses.');
    expect(userDoc?.body).toContain(
      'Why: User repeatedly asks for concise replies.',
    );
    expect(referenceDoc?.body).toContain('grafana.example/d/api-latency');
    expect(projectDoc?.body).toContain('This is temporary for this task.');
    expect(indexContent).toContain('user/');

    const recall = await resolveRelevantAutoMemoryPromptForQuery(
      projectRoot,
      'Check the latency dashboard and use a terse answer.',
      { config: mockConfig },
    );
    expect(recall.strategy).toBe('heuristic');
    expect(recall.prompt).toContain('## Memory focus for this turn');
    expect(recall.prompt).toContain('project:user/terse-responses.md');
    expect(recall.prompt).toContain('project:reference/latency-dashboard.md');
    expect(recall.prompt).not.toContain('This is temporary for this task.');
    expect(recall.prompt).not.toContain('Why: User repeatedly asks');
  });

  // 【補足】afterEach の待機ループ自体の回帰テスト。1 回目の抽出は Promise（firstRun）で止めておき、
  // drain() の spy から解放する。1 回目が終わると finally から 2 回目（キュー待ち）が始まるので、
  // drain を 1 回呼ぶだけでは足りず、ループで「実行中/待機中が無くなるまで」待つ必要があることを示す。
  it('waits for a queued extraction that starts during teardown', async () => {
    let releaseFirst = () => {};
    const firstRun = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(runAutoMemoryExtractionByAgent).mockImplementationOnce(
      async (_config, root: string) => {
        await firstRun;
        await writeMemoryDoc(
          root,
          path.join('user', 'first.md'),
          memoryDoc('user', 'First', 'First extraction.'),
        );
        return {
          touchedTopics: ['user'],
          touchedProjectScope: true,
          touchedUserScope: false,
          hasToolActivity: true,
          systemMessage: undefined,
        };
      },
    );

    // Release the running extraction only once teardown starts draining, so
    // the wait loop is what lets both runs finish before fs.rm.
    // （実行中の抽出は、後片付けが drain を始めた時点で初めて解放する。そうすることで、fs.rm の前に
    // 2 回分の実行を両方終わらせているのが afterEach の待機ループであることを確かめられる。）
    const drain = mgr.drain.bind(mgr);
    vi.spyOn(mgr, 'drain').mockImplementation(async (options) => {
      releaseFirst();
      return drain(options);
    });

    void mgr.scheduleExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [userTurn('Remember the first thing.')],
    });
    const queued = await mgr.scheduleExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [userTurn('Remember the second thing.')],
    });
    expect(queued.skippedReason).toBe('queued');
    // The body returns with the first extraction running and the second
    // queued; afterEach must drain the first and the successor it starts.
    // （本体は 1 回目が実行中・2 回目がキュー待ちの状態で終わる。afterEach が 1 回目と、
    // それが開始する後続の両方を drain しなければならない。）
  });

  // 【補足】想起は通常スキャンの 200 件上限を超えた古いトピックでも、クエリに関連すれば選び出して
  // プロンプトに含める（上限なしのスキャンを使う）ことを確認する。
  it('recalls a relevant topic beyond the general 200-document scan cap', async () => {
    const targetPath = await seedTargetBeyondScanCap(
      'No matching content.',
      'Unique recall target beyond the general scan cap',
    );

    const recall = await resolveRelevantAutoMemoryPromptForQuery(
      projectRoot,
      'What is the overflow zephyr codeword?',
      // No trust answer now reads as untrusted (empty project universe in
      // local-memory mode); declare the trusted folder as production does.
      // （信頼の回答が無い場合は「信頼されていない」と解釈されるようになった（ローカルメモリモードでは
      // プロジェクト側の対象が空になる）。本番と同様に、信頼済みフォルダであることを宣言する。）
      { config: { isTrustedFolder: () => true } as Config },
    );

    expect(recall.strategy).toBe('heuristic');
    expect(recall.selectedDocs.map((doc) => doc.filePath)).toContain(
      targetPath,
    );
    expect(recall.prompt).toContain('OVERFLOW-ZEPHYR-7040');
  });

  // 【補足】想起で見つけられるトピックは忘却（forget）でも見つけて削除できる、という一貫性の検証。
  // 候補選択（selectManagedAutoMemoryForgetCandidates）が上限外のトピックを含み、削除後にファイルが消えることを確認する。
  it('forgets a topic beyond the general 200-document scan cap', async () => {
    // Hermetic: forget deletes files, so the user-level scan must never reach
    // the real `~/.qwen/memories`.
    // （外部環境に依存させない（hermetic）: forget はファイルを削除するので、ユーザーレベルのスキャンが
    // 実際の `~/.qwen/memories` に決して届かないようにする。）
    const originalMemoryBase = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'memory');
    clearAutoMemoryRootCache();
    try {
      await ensureAutoMemoryScaffold(
        projectRoot,
        new Date('2026-04-01T00:00:00.000Z'),
      );
      const targetPath = await seedTargetBeyondScanCap(
        'Unrelated historical note.',
        'Unique forget target beyond the general scan cap',
      );

      // Recall can surface it (uncapped scan), so forget must be able to
      // remove it.
      // （想起は（上限なしのスキャンで）これを提示できるので、忘却もこれを削除できなければならない。）
      const recall = await resolveRelevantAutoMemoryPromptForQuery(
        projectRoot,
        'What is the overflow zephyr codeword?',
        // No trust answer now reads as untrusted (empty project universe in
        // local-memory mode); declare the trusted folder as production does.
        // （信頼の回答が無いと「信頼されていない」扱いになる。本番と同様に信頼済みフォルダを宣言する。）
        { config: { isTrustedFolder: () => true } as Config },
      );
      expect(recall.selectedDocs.map((doc) => doc.filePath)).toContain(
        targetPath,
      );

      const selection = await selectManagedAutoMemoryForgetCandidates(
        projectRoot,
        'overflow-zephyr-7040',
      );
      expect(selection.matches.map((match) => match.filePath)).toContain(
        targetPath,
      );

      await forgetManagedAutoMemoryMatches(projectRoot, selection.matches);
      await expect(fs.access(targetPath)).rejects.toThrow();
    } finally {
      if (originalMemoryBase === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBase;
      }
      clearAutoMemoryRootCache();
    }
  });
});
