/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSessionTranscriptPath } from './transcript-paths.js';
import { migrateLegacyWorktreeTranscript } from './legacyWorktreeTranscriptMigration.js';
import { _resetConfigHomeDirCache } from '../utils/paths.js';
import { createTestTranscriptWriter } from './transcript/testing/fixtures.js';
import { createUserMessage } from '../protocol/index.js';
import {
  getSubagentTranscriptPath,
  readSubagentTranscript,
  createSubagentTranscriptRecorder,
} from './subagent-transcript.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { readAgentTaskRecord } from '../agents/agent-task-runtime.js';

// 【補足】このファイルの役割: legacyWorktreeTranscriptMigration.ts の
// migrateLegacyWorktreeTranscript() の統合寄りテスト（実ファイルを一時ディレクトリに作って検証）。
// 旧バージョンではワークツリー内で開始したセッションの会話ログ（JSONL）が
// ワークツリー側のバケット（プロジェクトごとの保存場所）に置かれていた。
// この関数は、それを元のプロジェクト（originalCwd）側のバケットへ移す。ただし安全第一で、
//   - 移動先に別の JSONL が既にあれば上書きしない
//   - I/O 失敗時は元の JSONL を残し、例外も投げない（ログだけ）
//   - サブエージェントの記録など関連成果物（artifacts）があるセッションは移動せず丸ごと残す
// という方針になっている。実際の移動は呼び出し側から渡される relocate コールバック
// （TranscriptWriter.relocate）が排他的に行う。

// 【補足】HOME 環境変数を一時ディレクトリに差し替え（vi.stubEnv）、設定ホームのキャッシュもリセットして
// 本物の ~/.qwen 配下を汚さないようにしている。afterEach で元に戻す。

describe('legacyWorktreeTranscriptMigration', () => {
  let tempHome: string;
  let originalCwd: string;

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'test-legacy-jsonl-'));
    originalCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'test-source-'));
    vi.stubEnv('HOME', tempHome);
    _resetConfigHomeDirCache();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    _resetConfigHomeDirCache();
    await fs.rm(tempHome, { recursive: true, force: true });
    await fs.rm(originalCwd, { recursive: true, force: true });
  });

  // 【補足】移動先に既にファイルがある場合の 2 パターン:
  // - different-copy: 中身の違う別ファイル（'existing'）→ 上書きせず、Writer は元のパスのまま
  // - same-inode: ハードリンク（fs.link）で同じ実体を指している → 実質同じファイルなので
  //   移動が成立し、元パスは消え、Writer は移動先パスを指す
  // どちらも例外を投げず resolves.toBeUndefined() になることを確認する。
  it.each(['different-copy', 'same-inode'] as const)(
    'handles an existing destination without overwriting another transcript: %s',
    async (kind) => {
      const sessionId = 'session-conflict';
      const selectedPath = path.join(
        tempHome,
        'selected',
        `${sessionId}.jsonl`,
      );
      const targetPath = getSessionTranscriptPath(originalCwd, sessionId);
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      const { writer, store } = await createTestTranscriptWriter({
        filePath: selectedPath,
        sessionId,
        cwd: originalCwd,
        entrypoint: 'cli',
      });
      await writer.recordMessages([createUserMessage('selected history')]);
      await writer.flush();
      if (kind === 'same-inode') {
        await fs.link(selectedPath, targetPath);
      } else {
        await fs.writeFile(targetPath, 'existing');
      }

      await expect(
        migrateLegacyWorktreeTranscript({
          sessionId,
          selectedPath,
          originalCwd,
          relocate: (cwd) =>
            writer.relocate({
              filePath: targetPath,
              cwd,
              worktreeSession: null,
            }),
        }),
      ).resolves.toBeUndefined();
      try {
        if (kind === 'same-inode') {
          expect(writer.getSessionFilePath()).toBe(
            await fs.realpath(targetPath),
          );
          await expect(fs.stat(selectedPath)).rejects.toMatchObject({
            code: 'ENOENT',
          });
          expect(await fs.readFile(targetPath, 'utf8')).toContain(
            'selected history',
          );
        } else {
          expect(writer.getSessionFilePath()).toBe(
            await fs.realpath(selectedPath),
          );
          await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe(
            'existing',
          );
        }
      } finally {
        await writer.close();
        await store.close();
      }
    },
  );

  // 【補足】relocate が I/O エラーで失敗しても、例外を外へ漏らさない（セッション再開を止めない）ことを確認。
  it('keeps the selected JSONL when exclusive relocation fails', async () => {
    const sessionId = 'session-io-failure';
    const selectedPath = path.join(tempHome, 'selected', `${sessionId}.jsonl`);

    await expect(
      migrateLegacyWorktreeTranscript({
        sessionId,
        selectedPath,
        originalCwd,
        relocate: vi.fn().mockRejectedValue(new Error('I/O failure')),
      }),
    ).resolves.toBeUndefined();
  });

  // 【補足】正常系。関連成果物が無ければ relocate が originalCwd を引数に呼ばれることを確認。
  it('relocates to the original bucket after exclusive relocation succeeds', async () => {
    const sessionId = 'session-migrated';
    const selectedPath = path.join(tempHome, 'selected', `${sessionId}.jsonl`);
    const relocate = vi.fn().mockResolvedValue(undefined);

    await expect(
      migrateLegacyWorktreeTranscript({
        sessionId,
        selectedPath,
        originalCwd,
        relocate,
      }),
    ).resolves.toBeUndefined();
    expect(relocate).toHaveBeenCalledWith(originalCwd);
  });

  // 【補足】サブエージェント（子エージェント）の記録を持つ旧セッションのケース。
  // メイン JSONL とサブエージェントの記録・タスクレコード（task-*.json）は一体なので、
  // 一部だけ移すと復元元を失ったり、移動先の同じ ID の別コピーと混ざったりする。そこで:
  //   1. 旧バケットにメイン会話とサブエージェント会話、完了済みタスクレコードを作る
  //   2. 移動先の状態を 3 通り用意（空 / 実行中タスクレコードあり / 別の JSONL あり）
  //   3. 移行を実行 → 関連成果物があるので移動されず、Writer は旧パスのまま
  //   4. Writer の正確なパスからタスクレコード・サブエージェント記録を読め、追記（再開）もできる
  //   5. 移動先の既存ファイルは一切変更されていない
  // ことを確認する。
  it.each(['empty-target', 'existing-task', 'different-transcript'] as const)(
    'keeps a legacy session and its subagents together without mixing copies (%s)',
    async (target) => {
      const existingTaskRecord = target !== 'empty-target';
      const sessionId = 'session-with-agent';
      const agentId = 'historical-agent';
      const selectedPath = getSessionTranscriptPath(tempHome, sessionId);
      const sourceAgentPath = getSubagentTranscriptPath(
        tempHome,
        sessionId,
        agentId,
      );
      const targetPath = getSessionTranscriptPath(originalCwd, sessionId);
      const main = await createTestTranscriptWriter({
        filePath: selectedPath,
        sessionId,
        cwd: tempHome,
        entrypoint: 'cli',
      });
      const child = await createTestTranscriptWriter({
        filePath: sourceAgentPath,
        sessionId,
        cwd: tempHome,
        entrypoint: 'cli',
      });
      const taskName = 'task-historical-agent.json';
      const targetTaskPath = path.join(
        path.dirname(
          getSubagentTranscriptPath(originalCwd, sessionId, agentId),
        ),
        taskName,
      );
      try {
        await main.writer.recordMessages([createUserMessage('main history')]);
        await child.writer.recordSidechainMessages(
          [createUserMessage('agent history')],
          agentId,
        );
        await child.writer.close();
        await fs.writeFile(
          path.join(path.dirname(sourceAgentPath), taskName),
          '{"status":"completed"}',
        );
        if (existingTaskRecord) {
          await fs.mkdir(path.dirname(targetTaskPath), { recursive: true });
          await fs.writeFile(targetTaskPath, '{"status":"running"}');
        }
        if (target === 'different-transcript') {
          await fs.writeFile(targetPath, 'another copy');
        }
        await migrateLegacyWorktreeTranscript({
          sessionId,
          selectedPath,
          originalCwd,
          relocate: (cwd) =>
            main.writer.relocate({
              filePath: targetPath,
              cwd,
              worktreeSession: null,
            }),
        });
        // 精确选择是关联产物的身份来源，不能从 originalCwd 的同 ID 副本混读。
        // （訳）正確に選ばれた JSONL のパスこそが関連成果物の出所を決める。originalCwd 側にある
        // 同じ ID の別コピーから混ぜて読んではならない。
        // 【補足】そのため config に「現在の会話ログのパス＝Writer の実パス」を返すバインディングを登録し、
        // readAgentTaskRecord / readSubagentTranscript がそこを基準に読むことを検証している。
        const config = makeFakeConfig({
          targetDir: originalCwd,
          cwd: originalCwd,
          sessionId,
          transcriptStore: main.store,
        });
        config.registerSessionRuntimeBinding({
          refreshRuntimeContext: async () => undefined,
          getTranscriptPath: () => main.writer.getSessionFilePath(),
        });
        const source = {
          sessionTranscriptPath: config.getActiveSessionTranscriptPath(),
        };
        expect(
          await readAgentTaskRecord(source, sessionId, 'historical-agent'),
        ).toMatchObject({ status: 'completed' });
        const transcript = await readSubagentTranscript(
          source,
          sessionId,
          agentId,
        );
        expect(transcript?.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              message: expect.objectContaining({ content: 'agent history' }),
            }),
          ]),
        );
        expect(main.writer.getSessionFilePath()).toBe(
          await fs.realpath(selectedPath),
        );
        const recorder = await createSubagentTranscriptRecorder(
          config,
          agentId,
          'resumed-task',
          () => {},
        );
        await recorder.recordSidechainMessages(
          [createUserMessage('continued agent history')],
          agentId,
          transcript!.leafUuid,
        );
        await recorder.close();
        const continued = await readSubagentTranscript(
          source,
          sessionId,
          agentId,
        );
        expect(continued?.messages).toHaveLength(2);
        if (existingTaskRecord) {
          expect(await fs.readFile(targetTaskPath, 'utf8')).toBe(
            '{"status":"running"}',
          );
        } else {
          await expect(fs.stat(targetTaskPath)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        }
        if (target === 'different-transcript') {
          expect(await fs.readFile(targetPath, 'utf8')).toBe('another copy');
        }
        expect(
          await fs.readFile(
            path.join(path.dirname(sourceAgentPath), taskName),
            'utf8',
          ),
        ).toBe('{"status":"completed"}');
      } finally {
        await main.writer.close();
        await main.store.close();
        await child.store.close();
      }
    },
  );
});
