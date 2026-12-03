/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cloneUsage } from '../../protocol/provider/empty-usage.js';
import { SkillListingAttachment } from '../../attachments/models/skill-attachments.js';
import { HookOutputAttachment } from '../../attachments/models/hook-attachments.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AttachmentMessage,
  AssistantMessage,
  Message,
  SystemMessage,
} from '../../protocol/transcript/message.js';
import type {
  ActiveLeafEntry,
  TranscriptMessage,
} from '../../protocol/transcript/entry.js';
import {
  createToolResultMessage,
  createUserMessage,
} from '../../protocol/transcript/conversions.js';
import { createTestTranscriptWriter } from './testing/fixtures.js';
import { TranscriptRepository } from './repository.js';
import { computeLeafUuids, resolveTranscriptChain } from './graph-resolver.js';
import { filterUnresolvedToolUses } from './resume-projector.js';
import { planHistoricalConversationRewind } from './conversation-rewind.js';
import { runLogger } from '../../utils/runLogger.js';
import { createAttachmentMessage } from '../../attachments/factory.js';
import { HookEventName } from '../../hooks/types.js';

// 【補足】このファイルの役割: TranscriptRepository（repository.ts）が過去の transcript の意味（セマンティクス）を
// 正しく再現できるかを網羅的に確認する互換性テスト。読み取り層を作り直した際に、旧実装のテストを
// RepositoryCompatibilityHarness（下記）経由で新しい層に当てはめて維持している。
// 主な検証テーマ:
//   - 添付（attachment）やタスクリマインダーを含む会話チェーンの復元
//   - active-leaf マーカー（現在の会話の末端）の解釈とフォールバック
//   - compact（会話圧縮）境界をまたぐ runtime ビュー／historical ビューの投影
//   - 未解決の tool_use の除去、並列ツール結果の復元
//   - 旧形式（message.id を親に指す・Go 版が書いた transcript など）の正規化
//   - 大きな行・壊れた行・末尾改行なしのファイルの読み込み
// 「runtime ビュー」は LLM に送る実行時の会話（圧縮後）、「historical ビュー」は圧縮前も含めた完全な履歴を指す。
//
// 【補足】テストで作った一時ディレクトリ。afterEach で spy を戻し、ディレクトリを削除する。
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】アシスタントメッセージを作るヘルパー。uuid と message.id は毎回ランダム。
// stopReason を明示的に undefined にした場合は既定の 'end_turn' になる点に注意（null を渡すと未完了扱い）。
function makeAssistantMessage(options?: {
  text?: string;
  content?: AssistantMessage['message']['content'];
  stopReason?: AssistantMessage['message']['stop_reason'];
}): AssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: randomUUID(),

      model: 'test-model',
      stop_reason:
        options?.stopReason === undefined ? 'end_turn' : options.stopReason,

      usage: {
        ...cloneUsage(),
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      content: options?.content ?? [
        { type: 'text', text: options?.text ?? 'assistant' },
      ],
    },
  };
}

// 【補足】一時ディレクトリ内の session.jsonl のパスを返す（ファイルは未作成）。
async function createTempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-reader-'));
  tempDirs.push(dir);
  return path.join(dir, 'session.jsonl');
}

// 【補足】ランタイムの Message に transcript 保存時の付帯情報（parentUuid, sessionId など）を付けて TranscriptMessage にする。
// writer を通さずに任意の親子関係・壊れたデータを直接ファイルに書くテストで使う。
function toTranscriptMessage(
  message: Message,
  parentUuid: string | null,
  overrides: Partial<TranscriptMessage> = {},
): TranscriptMessage {
  return {
    ...message,
    parentUuid,
    isSidechain: false,
    cwd: '/workspace/project',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.2.3',
    timestamp: message.timestamp,
    ...overrides,
  } as TranscriptMessage;
}

/**
 * 将新 Reader 分层架构组合成旧测试使用的观察面。
 *
 * 这个适配器只存在于测试中，用于逐项验证历史 transcript 语义；生产代码不再
 * 提供旧测试观察面。
 *
 * 日本語
 * 新しい Reader の階層型アーキテクチャを組み合わせ、旧テストが使っていた観察用インターフェースを再現する。
 *
 * このアダプターはテスト専用で、過去の transcript の意味を 1 項目ずつ検証するために存在する。
 * 本番コードはもう旧テスト向けのインターフェースを提供しない。
 * 【補足】readTranscriptForLoad は resolveSession の結果を旧形式（entries / messages / leafUuids / 各種メタデータ）に詰め替え、
 * buildConversationChain は resolveTranscriptChain（graph-resolver.ts）を、filterUnresolvedToolUses は
 * resume-projector.ts の同名関数を呼ぶだけの薄いラッパー。
 */
class RepositoryCompatibilityHarness {
  private readonly repository = new TranscriptRepository();

  async readTranscriptForLoad(filePath: string) {
    const projected = await this.repository.resolveSession(filePath);
    if (!projected) {
      return {
        entries: [],
        messages: new Map<string, TranscriptMessage>(),
        leafUuids: new Set<string>(),
        summaries: new Map<string, string>(),
        customTitles: new Map<string, string>(),
        aiTitles: new Map<string, string>(),
        lastPrompts: new Map<string, string>(),
        tags: new Map<string, string>(),
        workspaceDirectories: new Map<string, readonly string[]>(),
        runtimeConfigs: new Map(),
        modes: new Map(),
        fileHistorySnapshots: [],
        contentReplacements: new Map(),
        hasCompactBoundary: false,
        compatibilityDiagnostics: [],
      };
    }
    const { index, compatible } = projected;
    return {
      entries: index.entriesInFileOrder.map((indexed) => indexed.entry),
      messages: compatible.messagesByUuid,
      leafUuids: computeLeafUuids(compatible),
      ...index.metadata,
      fileHistorySnapshots: projected.fileHistorySnapshots,
      contentReplacements: projected.contentReplacements,
      hasCompactBoundary: compatible.hasCompactBoundary,
      compatibilityDiagnostics: compatible.diagnostics,
    };
  }

  buildConversationChain(
    messages: ReadonlyMap<string, TranscriptMessage>,
    leafUuid?: string,
  ): readonly TranscriptMessage[] {
    return resolveTranscriptChain(
      {
        messagesByUuid: messages,
        orderByUuid: new Map(
          [...messages.keys()].map((uuid, order) => [uuid, order]),
        ),
      },
      leafUuid,
    ).messages;
  }

  filterUnresolvedToolUses(messages: readonly Message[]): readonly Message[] {
    return filterUnresolvedToolUses(messages);
  }
}

describe('transcript repository compatibility', () => {
  // 【補足】writer で user → 添付 3 種（スキル一覧・フック出力・旧形式の dynamic_skill）→ assistant を記録し、
  // 再読込した messages に添付が元の位置・順序のまま残ることを確認する（添付がターンの境界からずれるとモデルの文脈が変わる）。
  it('resumes all attachments at their original turn boundary', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });
    const user = createUserMessage('inspect the repository');
    const skills = createAttachmentMessage(
      new SkillListingAttachment({
        type: 'skill_listing',
        content: '- inspect: Inspect a repository',
        names: ['inspect'],
        skillCount: 1,
        isInitial: true,
      }),
    ) as unknown as Message;
    const hook = createAttachmentMessage(
      new HookOutputAttachment({
        type: 'hook_output',
        hookEventName: HookEventName.UserPromptSubmit,
        output: 'follow repository policy',
      }),
    ) as unknown as Message;
    // Historical attachments remain readable without a runtime model.
    // 過去の添付は、対応する実行時モデル（クラス）が無くても読み込めるままでなければならない。
    const dynamicSkill = {
      type: 'attachment',
      uuid: 'historical-dynamic-skill',
      timestamp: new Date().toISOString(),
      attachment: {
        type: 'dynamic_skill',
        skillDir: '/workspace/.skills',
        skillNames: ['inspect'],
        displayPath: '.skills',
      },
    } as unknown as Message;
    const assistant = makeAssistantMessage({ text: 'done' });

    await writer.recordMessages([user, skills, hook, dynamicSkill, assistant]);
    await writer.flush();

    const projected = await new TranscriptRepository().resolveSession(filePath);

    expect(projected?.messages.map((message) => message.uuid)).toEqual([
      user.uuid,
      skills.uuid,
      hook.uuid,
      dynamicSkill.uuid,
      assistant.uuid,
    ]);
    expect(projected?.messages.map((message) => message.type)).toEqual([
      'user',
      'attachment',
      'attachment',
      'attachment',
      'assistant',
    ]);
  });

  // 【補足】途中の添付が壊れている（attachment: null）場合、その添付だけを落とし、
  // 後続の assistant の親を壊れた添付の親（user）に繋ぎ替えて会話を保つことを確認する。
  it('drops a malformed persisted attachment without losing later conversation messages', async () => {
    const filePath = await createTempFile();
    const user = createUserMessage('continue after a damaged attachment');
    const assistant = makeAssistantMessage({ text: 'conversation recovered' });
    const userEntry = toTranscriptMessage(user, null);
    const malformedEntry = {
      ...toTranscriptMessage(
        createAttachmentMessage(
          new SkillListingAttachment({
            type: 'skill_listing',
            content: 'placeholder',
            names: [],
            skillCount: 0,
            isInitial: true,
          }),
        ) as unknown as Message,
        user.uuid,
      ),
      attachment: null,
    } as unknown as TranscriptMessage;
    const assistantEntry = toTranscriptMessage(assistant, malformedEntry.uuid);
    await fs.writeFile(
      filePath,
      `${[userEntry, malformedEntry, assistantEntry]
        .map((entry) => JSON.stringify(entry))
        .join('\n')}\n`,
      'utf8',
    );

    const projected = await new TranscriptRepository().resolveSession(filePath);

    expect(projected?.messages.map((message) => message.uuid)).toEqual([
      user.uuid,
      assistant.uuid,
    ]);
    expect(projected?.chain.map((message) => message.uuid)).toEqual([
      user.uuid,
      assistant.uuid,
    ]);
    expect(projected?.chain[1]?.parentUuid).toBe(user.uuid);
    expect(projected?.leafUuid).toBe(assistant.uuid);
  });

  // 【補足】会話の途中に task_reminder（タスク一覧のリマインダー添付）が挟まっていても、チェーンが途切れずに全件復元される。
  it('keeps the complete resume chain across a durable task reminder', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });

    const firstUser = createUserMessage('original request');
    const firstAssistant = makeAssistantMessage({ text: 'working' });
    const reminder: AttachmentMessage = {
      type: 'attachment',
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      attachment: {
        type: 'task_reminder',
        content: [
          {
            id: '1',
            subject: 'finish the work',
            description: 'resume-chain regression task',
            status: 'pending',
            blocks: [],
            blockedBy: [],
          },
        ],
        itemCount: 1,
      },
    };
    const secondUser = createUserMessage('continue');
    const secondAssistant = makeAssistantMessage({ text: 'continued' });

    await writer.recordMessages([
      firstUser,
      firstAssistant,
      reminder,
      secondUser,
      secondAssistant,
    ]);
    await writer.flush();

    const projected = await new TranscriptRepository().resolveSession(filePath);

    expect(projected?.chain.map((message) => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
      reminder.uuid,
      secondUser.uuid,
      secondAssistant.uuid,
    ]);
    expect(projected?.messages.map((message) => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
      reminder.uuid,
      secondUser.uuid,
      secondAssistant.uuid,
    ]);
  });

  // 【補足】末尾が task_reminder の場合、会話の末端（leafUuid）と次に書き込むときの親（mainParentUuid）は
  // 直前の user に正規化される（リマインダーは会話の本体ではないため）。表示用 messages にはリマインダーも残る。
  it('normalizes a task-reminder leaf to its user ancestor', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });

    const user = createUserMessage('continue tracked work');
    const reminder: AttachmentMessage = {
      type: 'attachment',
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      attachment: {
        type: 'task_reminder',
        content: [
          {
            id: '1',
            subject: 'finish the work',
            description: 'terminal reminder regression task',
            status: 'pending',
            blocks: [],
            blockedBy: [],
          },
        ],
        itemCount: 1,
      },
    };

    await writer.recordMessages([user, reminder]);
    await writer.flush();

    const repository = new TranscriptRepository();
    const projected = await repository.resolveSession(filePath);
    const writerState = await repository.loadSessionWriterState(
      filePath,
      'session-1',
    );

    expect(projected?.leafUuid).toBe(user.uuid);
    expect(projected?.messages.map((message) => message.uuid)).toEqual([
      user.uuid,
      reminder.uuid,
    ]);
    expect(writerState.mainParentUuid).toBe(user.uuid);
  });

  // 【補足】user の子に「完了した応答」と「未完了の応答（stop_reason: null）」の 2 分岐があり、
  // 未完了側の末尾にリマインダーが付いている。リマインダーがあるからといって未完了分岐を安定した末端とみなさず、
  // 完了した stableAssistant を末端として選ぶことを確認する。
  it('does not let a terminal task reminder make an incomplete branch stable', async () => {
    const filePath = await createTempFile();
    const user = createUserMessage('choose the stable branch');
    user.uuid = 'user-uuid';
    user.timestamp = '2026-08-04T00:00:00.000Z';

    const stableAssistant = makeAssistantMessage({ text: 'stable answer' });
    stableAssistant.uuid = 'stable-assistant-uuid';
    (stableAssistant as AssistantMessage & { parentUuid: string }).parentUuid =
      user.uuid;
    stableAssistant.timestamp = '2026-08-04T00:01:00.000Z';

    const incompleteAssistant = makeAssistantMessage({
      content: [{ type: 'text', text: 'incomplete' }],
      stopReason: undefined,
    });
    incompleteAssistant.message = {
      ...incompleteAssistant.message,
      stop_reason: null,
    };
    incompleteAssistant.uuid = 'incomplete-assistant-uuid';
    (
      incompleteAssistant as AssistantMessage & { parentUuid: string }
    ).parentUuid = user.uuid;
    incompleteAssistant.timestamp = '2026-08-04T00:02:00.000Z';

    const reminder: Extract<TranscriptMessage, { type: 'attachment' }> = {
      type: 'attachment',
      uuid: 'task-reminder-uuid',
      parentUuid: incompleteAssistant.uuid,
      isSidechain: false,
      cwd: '/workspace/project',
      sessionId: 'session-1',
      userType: 'external',
      version: '1.2.3',
      timestamp: '2026-08-04T00:03:00.000Z',
      attachment: {
        type: 'task_reminder',
        content: [],
        itemCount: 0,
      },
    };

    await fs.writeFile(
      filePath,
      [user, stableAssistant, incompleteAssistant, reminder]
        .map((line) => JSON.stringify(line))
        .join('\n') + '\n',
      'utf8',
    );

    const repository = new TranscriptRepository();
    const projected = await repository.resolveSession(filePath);
    const writerState = await repository.loadSessionWriterState(
      filePath,
      'session-1',
    );

    expect(projected?.leafUuid).toBe(stableAssistant.uuid);
    expect(projected?.messages.map((message) => message.uuid)).toEqual([
      user.uuid,
      stableAssistant.uuid,
    ]);
    expect(writerState.mainParentUuid).toBe(stableAssistant.uuid);
  });

  // 【補足】user → assistant → compact_boundary → resumedAssistant を記録し、last-prompt と workspace-directories の
  // メタデータを追記する。期待値:
  //   1. compact 境界の存在・最後のプロンプト・ワークスペースディレクトリがメタデータとして読める
  //   2. 既定の会話チェーンは境界以降（boundary → resumedAssistant）だけになる（圧縮前は runtime には不要）
  //   3. 境界の物理的な親は null に付け替えられ、logicalParentUuid に元の親（assistant）が残る
  it('reads transcript entries and rebuilds the latest conversation chain', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });

    const user = createUserMessage('hello');
    const assistant = makeAssistantMessage({ text: 'world' });
    const compactBoundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      subtype: 'compact_boundary',
      content: 'compacted',
      level: 'info',
      isCompactSummary: true,
    };
    const resumedAssistant = makeAssistantMessage({ text: 'after compact' });

    await writer.recordMessages([
      user,
      assistant,
      compactBoundary,
      resumedAssistant,
    ]);
    await writer.flush();

    await fs.appendFile(
      filePath,
      `${JSON.stringify({
        type: 'last-prompt',
        sessionId: 'session-1',
        lastPrompt: 'hello',
      })}\n`,
      'utf8',
    );
    await fs.appendFile(
      filePath,
      `${JSON.stringify({
        type: 'workspace-directories',
        sessionId: 'session-1',
        directories: ['/workspace/project', '/workspace/extra'],
      })}\n`,
      'utf8',
    );
    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);

    expect(result.hasCompactBoundary).toBe(true);
    expect(result.lastPrompts.get('session-1')).toBe('hello');
    expect(result.workspaceDirectories.get('session-1')).toEqual([
      '/workspace/project',
      '/workspace/extra',
    ]);
    expect(result.runtimeConfigs.get('session-1')).toBeUndefined();
    expect(result.leafUuids.has(resumedAssistant.uuid)).toBe(true);

    const chain = reader.buildConversationChain(result.messages);
    expect(chain.map((message) => message.uuid)).toEqual([
      compactBoundary.uuid,
      resumedAssistant.uuid,
    ]);
    expect(chain[1]?.type).toBe('assistant');
    expect((chain[1] as AssistantMessage).message.content).toEqual(
      resumedAssistant.message.content,
    );

    const relinkedBoundary = result.messages.get(compactBoundary.uuid);
    expect(relinkedBoundary?.parentUuid).toBeNull();
    expect(relinkedBoundary?.logicalParentUuid).toBe(assistant.uuid);
  });

  // 【補足】runtime-config（モデル名・推論強度・コンテキストウィンドウ）を 2 回記録した場合、後から書いた値が採用される。
  // null も「未設定に戻した」という有効な値として保持される（contextWindow: null）。
  it('keeps the latest runtime config metadata for each session', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });

    await writer.recordRuntimeConfig({
      model: 'model-a',
      reasoningEffort: null,
      contextWindow: 256000,
    });
    await writer.recordMessages([createUserMessage('hello')]);
    await writer.recordRuntimeConfig({
      model: 'model-a',
      reasoningEffort: 'medium',
      contextWindow: null,
    });
    await writer.close();

    const result =
      await new RepositoryCompatibilityHarness().readTranscriptForLoad(
        filePath,
      );

    expect(result.runtimeConfigs.get('session-1')).toMatchObject({
      type: 'runtime-config',
      sessionId: 'session-1',
      model: 'model-a',
      reasoningEffort: 'medium',
      contextWindow: null,
    });
  });

  // 【補足】recordMessages の第 2 引数（親 uuid）付きで同じメッセージを再記録しても重複せず、
  // buildConversationChain に末端を明示すればその地点までのチェーンが得られることを確認する。
  it('uses explicit leafUuid when provided', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });

    const firstUser = createUserMessage('first');
    const firstAssistant = makeAssistantMessage({ text: 'first reply' });
    const secondUser = createUserMessage('second');
    const secondAssistant = makeAssistantMessage({ text: 'second reply' });

    await writer.recordMessages([firstUser, firstAssistant]);
    await writer.recordMessages(
      [firstUser, firstAssistant, secondUser, secondAssistant],
      firstAssistant.uuid,
    );
    await writer.flush();

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);

    const chain = reader.buildConversationChain(
      result.messages,
      firstAssistant.uuid,
    );
    expect(chain.map((message) => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ]);
  });

  // 【補足】Rewind 後の状態を再現: 2 往復の会話の後、firstAssistant を末端とする active-leaf マーカー（rewound: true）がある。
  // 期待値:
  //   1. 再開時の messages はマーカーの地点（firstUser, firstAssistant）まで
  //   2. file-history-snapshot や content-replacement も、アクティブなチェーン上のメッセージに対応するものだけが残る
  //   3. 呼び出し側が leafUuid を明示すれば、マーカーより優先される（巻き戻された分岐も読める）
  //   4. 次に書き込むときの親（mainParentUuid）はマーカーの地点になる
  it('resumes from the latest active leaf marker for the requested session', async () => {
    const filePath = await createTempFile();
    const firstUser = createUserMessage('first');
    const firstAssistant = makeAssistantMessage({ text: 'first reply' });
    const secondUser = createUserMessage('second');
    const secondAssistant = makeAssistantMessage({ text: 'second reply' });
    const firstUserEntry = toTranscriptMessage(firstUser, null);
    const firstAssistantEntry = toTranscriptMessage(
      firstAssistant,
      firstUser.uuid,
    );
    const secondUserEntry = toTranscriptMessage(
      secondUser,
      firstAssistant.uuid,
    );
    const secondAssistantEntry = toTranscriptMessage(
      secondAssistant,
      secondUser.uuid,
    );
    const activeLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: firstAssistant.uuid,
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    const entries = [
      firstUserEntry,
      firstAssistantEntry,
      secondUserEntry,
      secondAssistantEntry,
      {
        type: 'file-history-snapshot',
        messageId: firstUser.uuid,
        snapshot: {
          messageId: firstUser.uuid,
          timestamp: '2026-08-04T00:00:00.000Z',
          trackedFileBackups: {},
        },
        isSnapshotUpdate: false,
      },
      {
        type: 'file-history-snapshot',
        messageId: secondUser.uuid,
        snapshot: {
          messageId: secondUser.uuid,
          timestamp: '2026-08-04T00:00:01.000Z',
          trackedFileBackups: {},
        },
        isSnapshotUpdate: false,
      },
      {
        type: 'content-replacement',
        sessionId: 'session-1',
        replacements: [
          {
            messageUuid: firstAssistant.uuid,
            blockIndex: 0,
            originalType: 'text',
            stubContent: 'active replacement',
          },
          {
            messageUuid: secondAssistant.uuid,
            blockIndex: 0,
            originalType: 'text',
            stubContent: 'inactive replacement',
          },
        ],
      },
      activeLeaf,
    ];
    await fs.writeFile(
      filePath,
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
    const repository = new TranscriptRepository();

    const resumed = await repository.resolveSession(filePath, {
      sessionId: 'session-1',
    });

    expect(resumed?.messages.map(({ uuid }) => uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ]);
    expect(
      resumed?.fileHistorySnapshots.map(({ messageId }) => messageId),
    ).toEqual([firstUser.uuid]);
    expect(resumed?.contentReplacements.get('session-1')).toEqual([
      expect.objectContaining({
        messageUuid: firstAssistant.uuid,
        stubContent: 'active replacement',
      }),
    ]);

    const callerOverride = await repository.resolveSession(filePath, {
      sessionId: 'session-1',
      leafUuid: secondAssistant.uuid,
    });
    expect(callerOverride?.messages.map(({ uuid }) => uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
      secondUser.uuid,
      secondAssistant.uuid,
    ]);
    await expect(
      repository.loadSessionWriterState(filePath, 'session-1'),
    ).resolves.toMatchObject({ mainParentUuid: firstAssistant.uuid });
  });

  // 【補足】leafUuid: null のマーカーは「最初まで巻き戻した」ことを表し、既存メッセージがあっても空の会話として再開する。
  // 次の書き込みの親も null（新しい根）になる。
  it('treats an active null marker as an explicitly empty conversation', async () => {
    const filePath = await createTempFile();
    const existing = toTranscriptMessage(createUserMessage('existing'), null);
    const activeLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: null,
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    await fs.writeFile(
      filePath,
      `${JSON.stringify(existing)}\n${JSON.stringify(activeLeaf)}\n`,
      'utf8',
    );
    const repository = new TranscriptRepository();

    const resumed = await repository.resolveSession(filePath, {
      sessionId: 'session-1',
    });

    expect(resumed?.messages).toEqual([]);
    await expect(
      repository.loadSessionWriterState(filePath, 'session-1'),
    ).resolves.toMatchObject({ mainParentUuid: null });
  });

  // 【補足】マーカーが存在しない uuid を指している場合、再開を失敗させず既定の末端にフォールバックし、
  // 理由付きの警告ログ（reason=missing）を出す。vi.spyOn(...).mockImplementation で実際のログ出力は抑止している。
  it('records a diagnostic and falls back when the persisted active leaf is missing', async () => {
    const filePath = await createTempFile();
    const existing = toTranscriptMessage(createUserMessage('existing'), null);
    const invalidActiveLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: 'missing',
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    await fs.writeFile(
      filePath,
      `${JSON.stringify(existing)}\n${JSON.stringify(invalidActiveLeaf)}\n`,
      'utf8',
    );
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const repository = new TranscriptRepository();

    const resumed = await repository.resolveSession(filePath, {
      sessionId: 'session-1',
    });

    expect(resumed?.messages.map(({ uuid }) => uuid)).toEqual([existing.uuid]);
    await expect(
      repository.loadSessionWriterState(filePath, 'session-1'),
    ).resolves.toMatchObject({ mainParentUuid: existing.uuid });
    expect(warn).toHaveBeenCalledWith(
      'transcript.active_leaf.invalid',
      'session=session-1',
      'leaf=missing',
      'reason=missing',
      'fallback=default-leaf',
    );
  });

  // 【補足】マーカーが「親が欠落した system メッセージ」を指している場合は、正常な会話の末端（existing）にフォールバックする。
  it('falls back to a healthy conversation when the active system leaf has a dangling parent', async () => {
    const filePath = await createTempFile();
    const existing = toTranscriptMessage(
      createUserMessage('existing conversation'),
      null,
      { timestamp: '2026-08-04T00:00:00.000Z' },
    );
    const warning = toTranscriptMessage(
      {
        type: 'system',
        uuid: randomUUID(),
        timestamp: '2026-08-04T00:01:00.000Z',
        subtype: 'informational',
        content: 'startup command conflict',
        level: 'info',
        isMeta: false,
      },
      'missing-parent',
    );
    const activeLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: warning.uuid,
      explicit: false,
      timestamp: 1_754_300_000_000,
    };
    await fs.writeFile(
      filePath,
      `${JSON.stringify(existing)}\n${JSON.stringify(warning)}\n${JSON.stringify(activeLeaf)}\n`,
      'utf8',
    );
    const repository = new TranscriptRepository();

    const resumed = await repository.resolveSession(filePath, {
      sessionId: 'session-1',
    });

    expect(resumed?.leafUuid).toBe(existing.uuid);
    expect(resumed?.messages.map(({ uuid }) => uuid)).toEqual([existing.uuid]);
    await expect(
      repository.loadSessionWriterState(filePath, 'session-1'),
    ).resolves.toMatchObject({ mainParentUuid: existing.uuid });
  });

  // 【補足】マーカーが別セッション（session-2）のメッセージを指している場合も、不正として既定の末端にフォールバックし
  // reason=session-mismatch の警告を出す（別セッションの会話を誤って再開しないため）。
  it('records a diagnostic and falls back when the active leaf belongs to another session', async () => {
    const filePath = await createTempFile();
    const localLeaf = toTranscriptMessage(createUserMessage('local'), null, {
      timestamp: '2026-08-04T00:00:02.000Z',
    });
    const foreignLeaf = toTranscriptMessage(
      createUserMessage('foreign'),
      null,
      {
        sessionId: 'session-2',
        timestamp: '2026-08-04T00:00:01.000Z',
      },
    );
    const invalidActiveLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: foreignLeaf.uuid,
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    await fs.writeFile(
      filePath,
      `${JSON.stringify(localLeaf)}\n${JSON.stringify(foreignLeaf)}\n${JSON.stringify(invalidActiveLeaf)}\n`,
      'utf8',
    );
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const repository = new TranscriptRepository();

    const resumed = await repository.resolveSession(filePath, {
      sessionId: 'session-1',
    });

    expect(resumed?.messages.map(({ uuid }) => uuid)).toEqual([localLeaf.uuid]);
    await expect(
      repository.loadSessionWriterState(filePath, 'session-1'),
    ).resolves.toMatchObject({ mainParentUuid: localLeaf.uuid });
    expect(warn).toHaveBeenCalledWith(
      'transcript.active_leaf.invalid',
      'session=session-1',
      `leaf=${foreignLeaf.uuid}`,
      'reason=session-mismatch',
      'fallback=default-leaf',
    );
  });

  // 【補足】active-leaf マーカーが無い古いファイルでは、従来どおり最新の末端を選ぶ（後方互換性）。
  it('preserves legacy default leaf selection when no marker exists', async () => {
    const filePath = await createTempFile();
    const first = toTranscriptMessage(createUserMessage('first'), null);
    const second = toTranscriptMessage(createUserMessage('second'), first.uuid);
    await fs.writeFile(
      filePath,
      `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`,
      'utf8',
    );

    const resumed = await new TranscriptRepository().resolveSession(filePath, {
      sessionId: 'session-1',
    });

    expect(resumed?.messages.map(({ uuid }) => uuid)).toEqual([
      first.uuid,
      second.uuid,
    ]);
  });

  // 【補足】最後のマーカー行が書き込み途中で切れている（クラッシュ等）場合、その行は malformed として診断に記録し、
  // 直前の完全なマーカーを採用する。line: 6 は 1 始まりの行番号で、6 行目が途中で切れた行。
  it('honors the last complete marker when a later active leaf line is truncated', async () => {
    const filePath = await createTempFile();
    const firstUser = createUserMessage('first');
    const firstAssistant = makeAssistantMessage({ text: 'first reply' });
    const laterUser = createUserMessage('later');
    const laterAssistant = makeAssistantMessage({ text: 'later reply' });
    const marker: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: firstAssistant.uuid,
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    const entries = [
      toTranscriptMessage(firstUser, null),
      toTranscriptMessage(firstAssistant, firstUser.uuid),
      marker,
      toTranscriptMessage(laterUser, firstAssistant.uuid),
      toTranscriptMessage(laterAssistant, laterUser.uuid),
    ];
    const truncatedMarker =
      '{"type":"active-leaf","sessionId":"session-1","leafUuid":';
    await fs.writeFile(
      filePath,
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n${truncatedMarker}`,
      'utf8',
    );
    const repository = new TranscriptRepository();

    const index = await repository.loadIndex(filePath);
    expect(index?.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'malformed', line: 6 }),
      ]),
    );
    expect(index?.metadata.activeLeaves.get('session-1')).toEqual(marker);

    const resumed = await repository.resolveSession(filePath, {
      sessionId: 'session-1',
    });
    expect(resumed?.messages.map(({ uuid }) => uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ]);
  });

  // 【補足】compact 処理は「境界を書く → active-leaf マーカーで確定する」の 2 段階。requiresActiveLeafCommit: true の境界が
  // 書かれたが確定マーカーが無い（途中で中断した）場合、未確定の圧縮は無視して以前の末端（retainedUser）から再開する。
  // 6MiB のメッセージを使うのは、大きなファイル向けの読み取り経路（圧縮前の読み飛ばし）でも同じ判断になることを確かめるため【推測】。
  it('resumes the previous active leaf when compaction stops before its commit marker', async () => {
    const filePath = await createTempFile();
    const retainedUser = createUserMessage('x'.repeat(6 * 1024 * 1024));
    const retainedEntry = toTranscriptMessage(retainedUser, null);
    const marker: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: retainedUser.uuid,
      explicit: false,
      timestamp: 1_754_300_000_000,
    };
    const interruptedBoundary = toTranscriptMessage(
      {
        type: 'system',
        uuid: randomUUID(),
        timestamp: '2026-08-04T00:00:01.000Z',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        level: 'info',
        isCompactSummary: true,
        requiresActiveLeafCommit: true,
        compactMetadata: { trigger: 'auto', preTokens: 100 },
      },
      null,
      { logicalParentUuid: retainedUser.uuid },
    );
    await fs.writeFile(
      filePath,
      `${[retainedEntry, marker, interruptedBoundary]
        .map((entry) => JSON.stringify(entry))
        .join('\n')}\n`,
      'utf8',
    );

    const resumed = await new TranscriptRepository().resolveSession(filePath, {
      sessionId: 'session-1',
    });

    expect(resumed?.messages.map(({ uuid }) => uuid)).toEqual([
      retainedUser.uuid,
    ]);
  });

  // 【補足】ユーザーが打った原文（連続空白や改行を含む humanInput）が保存→再読込で 1 文字も変わらないことを確認する（Rewind の再入力に使うため）。
  it('round-trips exact human input whitespace through transcript projection', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });
    const input = '/skill   original\n  second line';
    const message = createUserMessage('expanded model prompt', {
      humanInput: { text: input, mode: 'prompt' },
    });

    await writer.recordMessages([message]);
    await writer.close();

    const resumed = await new TranscriptRepository().resolveSession(filePath, {
      sessionId: 'session-1',
    });
    expect(resumed?.messages[0]).toMatchObject({
      uuid: message.uuid,
      humanInput: { text: input, mode: 'prompt' },
    });
  });

  // 【補足】思考（thinking）ブロックだけで中断された未完了の応答は末端候補（leafUuids）には含まれるが、
  // 再開用のチェーン選択では飛ばし、完了した stableAssistant を選ぶ（中途半端な応答から再開すると API エラーの原因になる）。
  it('skips dangling thinking-only assistant leaves when selecting resume chain', async () => {
    const filePath = await createTempFile();
    const user = createUserMessage('hello');
    user.uuid = 'user-uuid';
    user.timestamp = '2026-05-12T00:00:00.000Z';

    const stableAssistant = makeAssistantMessage({ text: 'stable answer' });
    stableAssistant.uuid = 'stable-assistant-uuid';
    (stableAssistant as AssistantMessage & { parentUuid: string }).parentUuid =
      user.uuid;
    stableAssistant.timestamp = '2026-05-12T00:01:00.000Z';

    const danglingThinking = makeAssistantMessage({
      content: [
        {
          type: 'thinking',
          thinking: 'interrupted before the response completed',
          signature: '',
        },
      ],
      stopReason: undefined,
    });
    danglingThinking.message = {
      ...danglingThinking.message,
      stop_reason: null,
    };
    danglingThinking.uuid = 'dangling-thinking-uuid';
    (danglingThinking as AssistantMessage & { parentUuid: string }).parentUuid =
      user.uuid;
    danglingThinking.timestamp = '2026-05-12T00:02:00.000Z';

    await fs.writeFile(
      filePath,
      [user, stableAssistant, danglingThinking]
        .map((line) => JSON.stringify(line))
        .join('\n') + '\n',
      'utf8',
    );

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);
    const chain = reader.buildConversationChain(result.messages);

    expect(result.leafUuids.has(danglingThinking.uuid)).toBe(true);
    expect(chain.map((message) => message.uuid)).toEqual([
      user.uuid,
      stableAssistant.uuid,
    ]);
  });

  // 【補足】テキストはあるが stop_reason が終了を示さない（途中で切れた）応答も、再開チェーンの選択では飛ばすことを確認する。
  it('skips dangling non-terminal assistant leaves when selecting resume chain', async () => {
    const filePath = await createTempFile();
    const user = createUserMessage('hello');
    user.uuid = 'user-uuid';
    user.timestamp = '2026-05-12T00:00:00.000Z';

    const stableAssistant = makeAssistantMessage({ text: 'stable answer' });
    stableAssistant.uuid = 'stable-assistant-uuid';
    (stableAssistant as AssistantMessage & { parentUuid: string }).parentUuid =
      user.uuid;
    stableAssistant.timestamp = '2026-05-12T00:01:00.000Z';

    const danglingText = makeAssistantMessage({
      content: [{ type: 'text', text: 'partial text' }],
      stopReason: undefined,
    });
    danglingText.message = { ...danglingText.message, stop_reason: null };
    danglingText.uuid = 'dangling-text-uuid';
    (danglingText as AssistantMessage & { parentUuid: string }).parentUuid =
      user.uuid;
    danglingText.timestamp = '2026-05-12T00:02:00.000Z';

    await fs.writeFile(
      filePath,
      [user, stableAssistant, danglingText]
        .map((line) => JSON.stringify(line))
        .join('\n') + '\n',
      'utf8',
    );

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);
    const chain = reader.buildConversationChain(result.messages);

    expect(result.leafUuids.has(danglingText.uuid)).toBe(true);
    expect(chain.map((message) => message.uuid)).toEqual([
      user.uuid,
      stableAssistant.uuid,
    ]);
  });

  // 【補足】5MB を超える大きなファイルで compact 境界がある場合、境界より前の古いメッセージは
  // runtime 用の読み込みから除外（prune）して、メモリと時間を節約する。期待値:
  //   1. 除外した件数が diagnostics（pre-compact-message-pruned）に記録される
  //   2. タイトルやタグなどのメタデータは境界より前に書かれていても失われない
  //   3. 古いメッセージに紐づく file-history-snapshot / content-replacement も除外され、境界以降の分だけが残る
  it('prunes pre-compact transcript messages for large resume loads', async () => {
    const filePath = await createTempFile();
    const largeText = 'x'.repeat(700 * 1024);
    const lines: unknown[] = [
      {
        type: 'custom-title',
        sessionId: 'session-1',
        customTitle: 'Large compacted session',
      },
      {
        type: 'tag',
        sessionId: 'session-1',
        tag: 'important',
      },
    ];

    let parentUuid: string | null = null;
    const oldMessageUuids: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const oldMessage = createUserMessage(`old ${index} ${largeText}`);
      oldMessageUuids.push(oldMessage.uuid);
      lines.push(toTranscriptMessage(oldMessage, parentUuid));
      parentUuid = oldMessage.uuid;
    }

    lines.push({
      type: 'file-history-snapshot',
      messageId: oldMessageUuids[0],
      snapshot: {
        messageId: oldMessageUuids[0],
        timestamp: new Date('2026-04-16T00:00:00.000Z'),
        trackedFileBackups: {},
      },
      isSnapshotUpdate: false,
    });
    lines.push({
      type: 'content-replacement',
      sessionId: 'session-1',
      replacements: [
        {
          messageUuid: oldMessageUuids[0],
          blockIndex: 0,
          originalType: 'tool_result',
          stubContent: 'old replacement',
        },
      ],
    });

    const boundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: new Date('2026-05-12T00:03:00.000Z').toISOString(),
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
    };
    const summary = createUserMessage('summary after compact');
    summary.isCompactSummary = true;
    const postAssistant = makeAssistantMessage({ text: 'post compact reply' });

    lines.push(
      toTranscriptMessage(boundary, null, { logicalParentUuid: parentUuid }),
      toTranscriptMessage(summary, boundary.uuid),
      toTranscriptMessage(postAssistant, summary.uuid),
      {
        type: 'content-replacement',
        sessionId: 'session-1',
        replacements: [
          {
            messageUuid: summary.uuid,
            blockIndex: 0,
            originalType: 'tool_result',
            stubContent: 'post replacement',
          },
        ],
      },
      {
        type: 'file-history-snapshot',
        messageId: summary.uuid,
        snapshot: {
          messageId: summary.uuid,
          timestamp: new Date('2026-04-16T00:00:01.000Z'),
          trackedFileBackups: {},
        },
        isSnapshotUpdate: false,
      },
    );

    await fs.writeFile(
      filePath,
      lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
      'utf8',
    );

    const stat = await fs.stat(filePath);
    expect(stat.size).toBeGreaterThan(5 * 1024 * 1024);

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);
    const chain = reader.buildConversationChain(result.messages);

    expect(result.compatibilityDiagnostics).toContainEqual({
      kind: 'pre-compact-message-pruned',
      count: oldMessageUuids.length,
    });
    expect(result.hasCompactBoundary).toBe(true);
    expect(result.customTitles.get('session-1')).toBe(
      'Large compacted session',
    );
    expect(result.tags.get('session-1')).toBe('important');
    expect(result.messages.has(oldMessageUuids[0])).toBe(false);
    expect(chain.map((message) => message.uuid)).toEqual([
      boundary.uuid,
      summary.uuid,
      postAssistant.uuid,
    ]);
    expect(
      result.fileHistorySnapshots.map((snapshot) => snapshot.messageId),
    ).toEqual([summary.uuid]);
    expect(result.contentReplacements.get('session-1')).toEqual([
      {
        messageUuid: summary.uuid,
        blockIndex: 0,
        originalType: 'tool_result',
        stubContent: 'post replacement',
      },
    ]);
  });

  // 【補足】圧縮が 2 回行われた履歴で、2 種類のビューを比較する:
  //   - runtime: 最後の境界以降（secondBoundary → secondSummary → finalAssistant）だけ
  //   - historical の chain: logicalParentUuid をたどって最初から最後まで全部つながる
  //   - historical の messages: 境界と要約（圧縮の産物）を除いた実際の会話メッセージだけ
  it('projects runtime and historical views across multiple Compact boundaries', async () => {
    const filePath = await createTempFile();
    const oldUser = createUserMessage('old user');
    oldUser.timestamp = '2026-05-12T00:00:00.000Z';
    const oldAssistant = makeAssistantMessage({ text: 'old assistant' });
    oldAssistant.timestamp = '2026-05-12T00:01:00.000Z';
    const boundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: '2026-05-12T00:02:00.000Z',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
      isCompactSummary: true,
    };
    const summary = createUserMessage('summary');
    summary.timestamp = '2026-05-12T00:03:00.000Z';
    summary.isCompactSummary = true;
    const postAssistant = makeAssistantMessage({ text: 'post compact' });
    postAssistant.timestamp = '2026-05-12T00:04:00.000Z';
    const secondBoundary: SystemMessage = {
      ...boundary,
      uuid: randomUUID(),
      timestamp: '2026-05-12T00:05:00.000Z',
    };
    const secondSummary = createUserMessage('second summary');
    secondSummary.timestamp = '2026-05-12T00:06:00.000Z';
    secondSummary.isCompactSummary = true;
    const finalAssistant = makeAssistantMessage({ text: 'final reply' });
    finalAssistant.timestamp = '2026-05-12T00:07:00.000Z';

    const entries = [
      toTranscriptMessage(oldUser, null),
      toTranscriptMessage(oldAssistant, oldUser.uuid),
      toTranscriptMessage(boundary, null, {
        logicalParentUuid: oldAssistant.uuid,
      }),
      toTranscriptMessage(summary, boundary.uuid),
      toTranscriptMessage(postAssistant, summary.uuid),
      toTranscriptMessage(secondBoundary, null, {
        logicalParentUuid: postAssistant.uuid,
      }),
      toTranscriptMessage(secondSummary, secondBoundary.uuid),
      toTranscriptMessage(finalAssistant, secondSummary.uuid),
    ];
    await fs.writeFile(
      filePath,
      entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    );

    const repository = new TranscriptRepository();
    const runtime = await repository.resolveSession(filePath);
    const historical = await repository.resolveSession(filePath, {
      view: 'historical',
    });

    expect(runtime?.messages.map((message) => message.uuid)).toEqual([
      secondBoundary.uuid,
      secondSummary.uuid,
      finalAssistant.uuid,
    ]);
    expect(historical?.chain.map((message) => message.uuid)).toEqual([
      oldUser.uuid,
      oldAssistant.uuid,
      boundary.uuid,
      summary.uuid,
      postAssistant.uuid,
      secondBoundary.uuid,
      secondSummary.uuid,
      finalAssistant.uuid,
    ]);
    expect(historical?.messages.map((message) => message.uuid)).toEqual([
      oldUser.uuid,
      oldAssistant.uuid,
      postAssistant.uuid,
      finalAssistant.uuid,
    ]);
  });

  // 【補足】5MB 超でも historical ビューを明示した場合は、圧縮前の古いメッセージを除外せずに先頭から読むことを確認する。
  // profile: { kind: 'compact-tail' } を指定しても、view: 'historical' が優先される。
  it('keeps pre-compact nodes in historical view for transcripts over 5 MB', async () => {
    const filePath = await createTempFile();
    const largeText = 'x'.repeat(900 * 1024);
    const entries: TranscriptMessage[] = [];
    let parentUuid: string | null = null;
    const oldUuids: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const message = createUserMessage(`old ${index} ${largeText}`);
      message.timestamp = `2026-05-12T00:0${index}:00.000Z`;
      oldUuids.push(message.uuid);
      entries.push(toTranscriptMessage(message, parentUuid));
      parentUuid = message.uuid;
    }
    const boundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: '2026-05-12T00:07:00.000Z',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
      isCompactSummary: true,
    };
    const summary = createUserMessage('summary');
    summary.timestamp = '2026-05-12T00:08:00.000Z';
    summary.isCompactSummary = true;
    const postAssistant = makeAssistantMessage({ text: 'post compact' });
    postAssistant.timestamp = '2026-05-12T00:09:00.000Z';
    entries.push(
      toTranscriptMessage(boundary, null, {
        logicalParentUuid: parentUuid,
      }),
      toTranscriptMessage(summary, boundary.uuid),
      toTranscriptMessage(postAssistant, summary.uuid),
    );
    await fs.writeFile(
      filePath,
      entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    );

    expect((await fs.stat(filePath)).size).toBeGreaterThan(5 * 1024 * 1024);
    const historical = await new TranscriptRepository().resolveSession(
      filePath,
      { profile: { kind: 'compact-tail' }, view: 'historical' },
    );

    expect(historical?.messages[0]?.uuid).toBe(oldUuids[0]);
    expect(historical?.messages.at(-1)?.uuid).toBe(postAssistant.uuid);
  });

  // 【補足】高速化のため境界をテキスト検索で探す実装でも、タイトルや最終プロンプトの値に 'compact_boundary' という文字列が
  // 含まれているだけの行を境界と誤認しないこと、そうしたメタデータも失わないことを確認する。
  it('keeps pre-compact metadata whose value contains compact boundary marker', async () => {
    const filePath = await createTempFile();
    const largeText = 'x'.repeat(700 * 1024);
    const boundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: new Date('2026-05-12T00:03:00.000Z').toISOString(),
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
    };
    const summary = createUserMessage('summary after compact');
    summary.isCompactSummary = true;
    const postAssistant = makeAssistantMessage({ text: 'post compact reply' });

    const lines: unknown[] = [
      {
        type: 'custom-title',
        sessionId: 'session-1',
        customTitle: 'compact_boundary',
      },
      {
        type: 'last-prompt',
        sessionId: 'session-1',
        lastPrompt: 'compact_boundary',
      },
    ];

    let parentUuid: string | null = null;
    for (let index = 0; index < 8; index += 1) {
      const message = createUserMessage(`old ${index} ${largeText}`);
      lines.push(toTranscriptMessage(message, parentUuid));
      parentUuid = message.uuid;
    }

    lines.push(
      toTranscriptMessage(boundary, null, { logicalParentUuid: parentUuid }),
      toTranscriptMessage(summary, boundary.uuid),
      toTranscriptMessage(postAssistant, summary.uuid),
    );

    await fs.writeFile(
      filePath,
      lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
      'utf8',
    );

    const stat = await fs.stat(filePath);
    expect(stat.size).toBeGreaterThan(5 * 1024 * 1024);

    const result =
      await new RepositoryCompatibilityHarness().readTranscriptForLoad(
        filePath,
      );

    expect(result.compatibilityDiagnostics).toContainEqual(
      expect.objectContaining({ kind: 'pre-compact-message-pruned' }),
    );
    expect(result.customTitles.get('session-1')).toBe('compact_boundary');
    expect(result.lastPrompts.get('session-1')).toBe('compact_boundary');
  });

  // 【補足】大きなファイルでも compact 境界が無ければ、どこも除外せず全メッセージを読む（除外してよい根拠が無いため）。
  it('keeps full transcript for large resume loads without compact boundary', async () => {
    const filePath = await createTempFile();
    const largeText = 'x'.repeat(700 * 1024);
    const lines: TranscriptMessage[] = [];

    let parentUuid: string | null = null;
    for (let index = 0; index < 8; index += 1) {
      const oldMessage = createUserMessage(`old ${index} ${largeText}`);
      lines.push(toTranscriptMessage(oldMessage, parentUuid));
      parentUuid = oldMessage.uuid;
    }

    await fs.writeFile(
      filePath,
      lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
      'utf8',
    );

    const stat = await fs.stat(filePath);
    expect(stat.size).toBeGreaterThan(5 * 1024 * 1024);

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);

    expect(result.hasCompactBoundary).toBe(false);
    expect(result.messages.size).toBe(lines.length);
    expect(result.messages.has(lines[0].uuid)).toBe(true);
  });

  // 【補足】preservedSegment（圧縮時に要約せず原文のまま残した直近のメッセージ区間）を持つ境界のケース。
  // ファイル上では preservedUser の親は oldAssistant だが、再開時には次のように付け替える:
  //   - preservedUser の親 → summary（anchorUuid）
  //   - 境界の後に続く postAssistant の親 → preservedAssistant（tailUuid）
  // 結果のチェーンは boundary → summary → preservedUser → preservedAssistant → postAssistant となり、
  // 圧縮前の oldUser/oldAssistant とそれに紐づく content-replacement は除外される。
  it('relinks preserved segment after compact boundary on resume', async () => {
    const filePath = await createTempFile();
    const oldUser = createUserMessage('old user');
    const oldAssistant = makeAssistantMessage({ text: 'old assistant' });
    const preservedUser = createUserMessage('preserved user');
    const preservedAssistant = makeAssistantMessage({
      text: 'preserved assistant',
    });
    const boundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: new Date('2026-05-12T00:03:00.000Z').toISOString(),
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
      compactMetadata: {
        trigger: 'auto',
        preTokens: 1000,
        messagesSummarized: 2,
        preservedSegment: {
          headUuid: preservedUser.uuid,
          anchorUuid: '',
          tailUuid: preservedAssistant.uuid,
        },
      },
    };
    const summary = createUserMessage('summary after compact');
    summary.isCompactSummary = true;
    boundary.compactMetadata!.preservedSegment!.anchorUuid = summary.uuid;
    const postAssistant = makeAssistantMessage({ text: 'post compact reply' });

    const lines: unknown[] = [
      toTranscriptMessage(oldUser, null),
      toTranscriptMessage(oldAssistant, oldUser.uuid),
      {
        type: 'content-replacement',
        sessionId: 'session-1',
        replacements: [
          {
            messageUuid: oldAssistant.uuid,
            blockIndex: 0,
            originalType: 'tool_result',
            stubContent: 'old replacement',
          },
        ],
      },
      toTranscriptMessage(preservedUser, oldAssistant.uuid),
      toTranscriptMessage(preservedAssistant, preservedUser.uuid),
      {
        type: 'content-replacement',
        sessionId: 'session-1',
        replacements: [
          {
            messageUuid: preservedAssistant.uuid,
            blockIndex: 0,
            originalType: 'tool_result',
            stubContent: 'preserved replacement',
          },
        ],
      },
      toTranscriptMessage(boundary, null, {
        logicalParentUuid: preservedAssistant.uuid,
      }),
      toTranscriptMessage(summary, boundary.uuid),
      toTranscriptMessage(postAssistant, summary.uuid),
    ];

    await fs.writeFile(
      filePath,
      lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
      'utf8',
    );

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);
    const chain = reader.buildConversationChain(result.messages);

    expect(result.messages.has(oldUser.uuid)).toBe(false);
    expect(result.messages.has(oldAssistant.uuid)).toBe(false);
    expect(result.messages.get(preservedUser.uuid)?.parentUuid).toBe(
      summary.uuid,
    );
    expect(result.messages.get(postAssistant.uuid)?.parentUuid).toBe(
      preservedAssistant.uuid,
    );
    expect(chain.map((message) => message.uuid)).toEqual([
      boundary.uuid,
      summary.uuid,
      preservedUser.uuid,
      preservedAssistant.uuid,
      postAssistant.uuid,
    ]);
    expect(result.contentReplacements.get('session-1')).toEqual([
      {
        messageUuid: preservedAssistant.uuid,
        blockIndex: 0,
        originalType: 'tool_result',
        stubContent: 'preserved replacement',
      },
    ]);
  });

  // 【補足】2 回目の圧縮が preservedSegment を持つ履歴で、historical の系譜と Rewind 計画が正しく作れるかを確認する。
  //   1. runtime は「境界 → 要約 → 保存区間 → 圧縮後の会話」
  //   2. historical の chain は最初の境界から中断された最後の入力（abortedUser）まで全部
  //   3. Rewind 先によって残る部分が変わる:
  //      - 圧縮後の abortedUser へ戻す → runtime と同じ並び（compactRuntime）が残る
  //      - 保存区間の preservedUser へ戻す → 境界と要約だけが残る
  //      - 圧縮前の oldUser へ戻す → 1 回目の境界と要約だけが残る
  //   4. historical の chain をそのままコピーした fork ファイルも、同じ chain として読み直せる
  it('keeps a preserved-segment boundary on the historical lineage for rewind', async () => {
    const filePath = await createTempFile();
    // 【補足】分を指定して 2 桁ゼロ埋め（padStart）の ISO 時刻文字列を作るヘルパー。
    const at = (minute: number) =>
      `2026-05-12T00:${String(minute).padStart(2, '0')}:00.000Z`;
    const olderBoundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: at(0),
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
      isCompactSummary: true,
    };
    const olderSummary = createUserMessage('older summary');
    olderSummary.timestamp = at(1);
    olderSummary.isCompactSummary = true;
    const oldUser = createUserMessage('old user');
    oldUser.timestamp = at(2);
    const oldAssistant = makeAssistantMessage({ text: 'old assistant' });
    oldAssistant.timestamp = at(3);
    const preservedUser = createUserMessage('preserved user');
    preservedUser.timestamp = at(4);
    const preservedAssistant = makeAssistantMessage({
      text: 'preserved assistant',
    });
    preservedAssistant.timestamp = at(5);
    const summary = createUserMessage('summary after compact');
    summary.timestamp = at(7);
    summary.isCompactSummary = true;
    const boundary: SystemMessage = {
      type: 'system',
      uuid: randomUUID(),
      timestamp: at(6),
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
      isCompactSummary: true,
      compactMetadata: {
        trigger: 'auto',
        preTokens: 1000,
        messagesSummarized: 2,
        preservedSegment: {
          headUuid: preservedUser.uuid,
          anchorUuid: summary.uuid,
          tailUuid: preservedAssistant.uuid,
          messageUuids: [preservedUser.uuid, preservedAssistant.uuid],
        },
      },
    };
    const postUser = createUserMessage('post compact question');
    postUser.timestamp = at(8);
    const postAssistant = makeAssistantMessage({ text: 'post compact reply' });
    postAssistant.timestamp = at(9);
    const abortedUser = createUserMessage('aborted question');
    abortedUser.timestamp = at(10);

    const entries = [
      toTranscriptMessage(olderBoundary, null),
      toTranscriptMessage(olderSummary, olderBoundary.uuid),
      toTranscriptMessage(oldUser, olderSummary.uuid),
      toTranscriptMessage(oldAssistant, oldUser.uuid),
      toTranscriptMessage(preservedUser, oldAssistant.uuid),
      toTranscriptMessage(preservedAssistant, preservedUser.uuid),
      toTranscriptMessage(boundary, null, {
        logicalParentUuid: preservedAssistant.uuid,
      }),
      toTranscriptMessage(summary, boundary.uuid),
      // Post-compact records continue from the preserved tail on disk.
      // ディスク上では、圧縮後のレコードは保存区間の末尾（preservedAssistant）から続く。
      toTranscriptMessage(postUser, preservedAssistant.uuid),
      toTranscriptMessage(postAssistant, postUser.uuid),
      toTranscriptMessage(abortedUser, postAssistant.uuid),
    ];
    await fs.writeFile(
      filePath,
      entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    );

    const repository = new TranscriptRepository();
    const runtime = await repository.resolveSession(filePath);
    const historical = await repository.resolveSession(filePath, {
      view: 'historical',
    });
    const compactRuntime = [
      boundary.uuid,
      summary.uuid,
      preservedUser.uuid,
      preservedAssistant.uuid,
      postUser.uuid,
      postAssistant.uuid,
    ];

    expect(runtime?.messages.map((message) => message.uuid)).toEqual([
      ...compactRuntime,
      abortedUser.uuid,
    ]);
    expect(historical?.chain.map((message) => message.uuid)).toEqual([
      olderBoundary.uuid,
      olderSummary.uuid,
      oldUser.uuid,
      oldAssistant.uuid,
      boundary.uuid,
      summary.uuid,
      preservedUser.uuid,
      preservedAssistant.uuid,
      postUser.uuid,
      postAssistant.uuid,
      abortedUser.uuid,
    ]);

    const chain = historical!.chain;
    const afterCompact = planHistoricalConversationRewind(
      chain,
      abortedUser.uuid,
    );
    expect(afterCompact.retainedMessages.map((message) => message.uuid)).toEqual(
      compactRuntime,
    );
    expect(afterCompact.retainedLeafUuid).toBe(postAssistant.uuid);

    const intoPreserved = planHistoricalConversationRewind(
      chain,
      preservedUser.uuid,
    );
    expect(
      intoPreserved.retainedMessages.map((message) => message.uuid),
    ).toEqual([boundary.uuid, summary.uuid]);

    const beforeCompact = planHistoricalConversationRewind(
      chain,
      oldUser.uuid,
    );
    expect(
      beforeCompact.retainedMessages.map((message) => message.uuid),
    ).toEqual([olderBoundary.uuid, olderSummary.uuid]);

    // A forked copy already stores the relinked parents and logical parent.
    // fork したコピーには、付け替え済みの親と論理的な親がすでに保存されている。
    const forkedPath = await createTempFile();
    await fs.writeFile(
      forkedPath,
      chain.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    );
    const forkedHistorical = await repository.resolveSession(forkedPath, {
      view: 'historical',
    });
    expect(forkedHistorical?.chain.map((message) => message.uuid)).toEqual(
      chain.map((message) => message.uuid),
    );
  });

  // 【補足】（テスト名の訳）file-history-snapshot の更新を畳み込み、最終的なスナップショット列にする。
  // file-history-snapshot は、各ユーザー入力の時点で追跡中ファイルのバックアップ版を記録するエントリ（ファイル変更の巻き戻しに使う）。
  // 同じ messageId に対する isSnapshotUpdate: true の更新は、別の 1 件として増やさず直前のスナップショットに上書き（畳み込み）する。
  // 期待値:
  //   1. ファイル上の最初のエントリには promptId / sessionId といった余分なフィールドが書かれない
  //   2. 読み込み結果は 2 件（user の最終版 v1 と secondUser の v2）になる
  it('将 file-history-snapshot 更新折叠成最终快照链', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });

    const user = createUserMessage('hello');
    const assistant = makeAssistantMessage({ text: 'world' });
    const secondUser = createUserMessage('again');
    const secondAssistant = makeAssistantMessage({ text: 'done' });
    await writer.recordMessages([user, assistant, secondUser, secondAssistant]);
    await writer.recordFileHistorySnapshot({
      messageId: user.uuid,
      snapshot: {
        messageId: user.uuid,
        timestamp: new Date('2026-04-16T00:00:00.000Z'),
        trackedFileBackups: {},
      },
      isSnapshotUpdate: false,
    });
    await writer.recordFileHistorySnapshot({
      messageId: user.uuid,
      snapshot: {
        messageId: user.uuid,
        timestamp: new Date('2026-04-16T00:00:01.000Z'),
        trackedFileBackups: {
          'src/app.ts': {
            backupFileName: 'abcd@v1',
            version: 1,
            backupTime: new Date('2026-04-16T00:00:01.000Z'),
          },
        },
      },
      isSnapshotUpdate: true,
    });
    await writer.recordFileHistorySnapshot({
      messageId: secondUser.uuid,
      snapshot: {
        messageId: secondUser.uuid,
        timestamp: new Date('2026-04-16T00:00:02.000Z'),
        trackedFileBackups: {
          'src/app.ts': {
            backupFileName: 'abcd@v2',
            version: 2,
            backupTime: new Date('2026-04-16T00:00:02.000Z'),
          },
        },
      },
      isSnapshotUpdate: false,
    });
    await writer.flush();

    const fileHistoryEntries = (await fs.readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry['type'] === 'file-history-snapshot');
    expect(fileHistoryEntries[0]).toMatchObject({
      type: 'file-history-snapshot',
      messageId: user.uuid,
      isSnapshotUpdate: false,
      snapshot: { messageId: user.uuid },
    });
    expect(fileHistoryEntries[0]).not.toHaveProperty('promptId');
    expect(fileHistoryEntries[0]).not.toHaveProperty('sessionId');

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);

    expect(result.fileHistorySnapshots).toHaveLength(2);
    expect(result.fileHistorySnapshots[0]).toMatchObject({
      messageId: user.uuid,
      trackedFileBackups: {
        'src/app.ts': {
          backupFileName: 'abcd@v1',
          version: 1,
        },
      },
    });
    expect(result.fileHistorySnapshots[1]).toMatchObject({
      messageId: secondUser.uuid,
      trackedFileBackups: {
        'src/app.ts': {
          backupFileName: 'abcd@v2',
          version: 2,
        },
      },
    });
  });

  // 【補足】対応する tool_result が無い tool_use（ツール実行途中で中断したもの）は再開時に除去する。
  // LLM API は tool_use の後に必ず対応する tool_result を要求するため、残したまま送るとエラーになる。
  it('filters unresolved tool_use assistant messages', () => {
    const reader = new RepositoryCompatibilityHarness();

    const unresolvedAssistant = makeAssistantMessage({
      stopReason: 'tool_use',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_unresolved',
          name: 'ReadFile',
          input: { file_path: 'a.ts' },
        },
      ],
    });
    const resolvedAssistant = makeAssistantMessage({
      stopReason: 'tool_use',
      content: [
        {
          type: 'tool_use',
          id: 'toolu_resolved',
          name: 'ReadFile',
          input: { file_path: 'b.ts' },
        },
      ],
    });
    const resolvedToolResult = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_resolved',
          content: 'done',
          is_error: false,
        },
      ],
      resolvedAssistant.uuid,
    );
    const trailingUser = createUserMessage('next prompt');

    const filtered = reader.filterUnresolvedToolUses([
      unresolvedAssistant,
      resolvedAssistant,
      resolvedToolResult,
      trailingUser,
    ] as Message[]);

    expect(filtered.map((message) => message.uuid)).toEqual([
      resolvedAssistant.uuid,
      resolvedToolResult.uuid,
      trailingUser.uuid,
    ]);
  });

  // 【補足】テキストと未解決 tool_use が混在する応答は、メッセージ全体を捨てずに tool_use ブロックだけを取り除く。
  // 元のオブジェクト（mixedAssistant）は変更せず、新しいオブジェクトを返す（イミュータブル）ことも確認している。
  // if (filtered[0]?.type === 'assistant') は型の絞り込み（narrowing）で、ブロック内では assistant 型として扱える。
  it('preserves assistant text while removing unresolved tool_use blocks', () => {
    const reader = new RepositoryCompatibilityHarness();

    const mixedAssistant = makeAssistantMessage({
      stopReason: 'tool_use',
      content: [
        {
          type: 'text',
          text: 'Let me inspect the repository first.',
        },
        {
          type: 'tool_use',
          id: 'toolu_pending',
          name: 'ReadFile',
          input: { file_path: 'README.md' },
        },
      ],
    });

    const filtered = reader.filterUnresolvedToolUses([
      mixedAssistant,
    ] as Message[]);

    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.type).toBe('assistant');
    expect(mixedAssistant.message.content).toHaveLength(2);
    if (filtered[0]?.type === 'assistant') {
      expect(filtered[0].message.content).toEqual([
        {
          type: 'text',
          text: 'Let me inspect the repository first.',
        },
      ]);
    }
  });

  // 【補足】並列ツール呼び出しでは、1 つの LLM 応答（同じ message.id）が tool_use ごとに別メッセージ（A, B）として記録される。
  // 結果が B → A の順に返ってきても、チェーン再構築で取りこぼし（親から辿れない孤立した結果）が出ず、全件がつながることを確認する。
  it('recovers orphaned parallel tool results after chain reconstruction', async () => {
    const filePath = await createTempFile();
    const { writer } = await createTestTranscriptWriter({
      filePath,
      sessionId: 'session-1',
      cwd: '/workspace/project',
      entrypoint: 'cli',
      version: '1.2.3',
      flushIntervalMs: 0,
    });

    const user = createUserMessage('parallel tools');
    const sharedMessageId = randomUUID();
    const assistantA = makeAssistantMessage({
      content: [
        {
          type: 'tool_use',
          id: 'toolu_a',
          name: 'ReadFile',
          input: { file_path: 'a.ts' },
        },
      ],
      stopReason: 'tool_use',
    });
    assistantA.message = { ...assistantA.message, id: sharedMessageId };

    const assistantB = makeAssistantMessage({
      content: [
        {
          type: 'tool_use',
          id: 'toolu_b',
          name: 'ReadFile',
          input: { file_path: 'b.ts' },
        },
      ],
      stopReason: 'tool_use',
    });
    assistantB.message = { ...assistantB.message, id: sharedMessageId };

    const toolResultB = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_b',
          content: 'done-b',
          is_error: false,
        },
      ],
      assistantB.uuid,
    );
    const toolResultA = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_a',
          content: 'done-a',
          is_error: false,
        },
      ],
      assistantA.uuid,
    );
    const nextUser = createUserMessage('next');

    await writer.recordMessages([
      user,
      assistantA,
      assistantB,
      toolResultB,
      toolResultA,
      nextUser,
    ]);
    await writer.flush();

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);
    const chain = reader.buildConversationChain(result.messages);

    expect(chain.map((message) => message.uuid)).toEqual([
      user.uuid,
      assistantA.uuid,
      assistantB.uuid,
      toolResultB.uuid,
      toolResultA.uuid,
      nextUser.uuid,
    ]);
  });

  // 【補足】旧バージョン（v0.1.33）では parentUuid に親の uuid ではなく message.id を書いていた。
  // 読み込み時に message.id → uuid の対応を引いて正しい親に付け替え、usage などの既存フィールドも保持することを確認する。
  // parentUuid: '' は旧形式での「親なし」。
  it('normalizes legacy parentUuid links that point to message.id', async () => {
    const filePath = await createTempFile();
    const lines = [
      {
        uuid: 'legacy-user-uuid',
        parentUuid: '',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.33',
        type: 'user',
        timestamp: '2026-04-23T09:53:21.228Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'hihi' }],
          id: 'legacy-user-message-id',
        },
        isMeta: false,
      },
      {
        uuid: 'legacy-assistant-uuid',
        parentUuid: 'legacy-user-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.33',
        type: 'assistant',
        timestamp: '2026-04-23T09:53:21.247Z',
        message: {
          role: 'assistant',
          id: 'legacy-assistant-message-id',
          content: [{ type: 'text', text: 'reply', citations: null }],
          usage: {
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
          },
        },
        isMeta: false,
      },
    ];

    await fs.writeFile(
      filePath,
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
      'utf8',
    );

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);
    const chain = reader.buildConversationChain(result.messages);

    expect(result.messages.get('legacy-assistant-uuid')?.parentUuid).toBe(
      'legacy-user-uuid',
    );
    expect(
      (result.messages.get('legacy-assistant-uuid') as AssistantMessage)
        .message,
    ).toHaveProperty('usage');
    expect(chain.map((message) => message.uuid)).toEqual([
      'legacy-user-uuid',
      'legacy-assistant-uuid',
    ]);
  });

  // 【補足】旧形式で並列ツール呼び出しの 2 メッセージが同じ message.id を共有している場合、message.id だけでは親を一意に決められない。
  // tool_result の tool_use_id と、assistant 側の tool_use の id を突き合わせて、正しい親（A の結果は A、B の結果は B）に付け替える。
  it('matches legacy shared message.id parents by tool_use_id', async () => {
    const filePath = await createTempFile();
    const lines = [
      {
        uuid: 'legacy-user-uuid',
        parentUuid: '',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.33',
        type: 'user',
        timestamp: '2026-04-23T09:53:21.228Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'parallel tools' }],
          id: 'legacy-user-message-id',
        },
        isMeta: false,
      },
      {
        uuid: 'legacy-assistant-a-uuid',
        parentUuid: 'legacy-user-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.33',
        type: 'assistant',
        timestamp: '2026-04-23T09:53:21.247Z',
        message: {
          role: 'assistant',
          id: 'legacy-shared-assistant-message-id',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_a',
              name: 'ReadFile',
              input: { file_path: 'a.ts' },
            },
          ],
          usage: {
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
          },
        },
        isMeta: false,
      },
      {
        uuid: 'legacy-assistant-b-uuid',
        parentUuid: 'legacy-user-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.33',
        type: 'assistant',
        timestamp: '2026-04-23T09:53:21.248Z',
        message: {
          role: 'assistant',
          id: 'legacy-shared-assistant-message-id',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_b',
              name: 'ReadFile',
              input: { file_path: 'b.ts' },
            },
          ],
          usage: {
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            input_tokens: 0,
            output_tokens: 0,
          },
        },
        isMeta: false,
      },
      {
        uuid: 'legacy-tool-result-a-uuid',
        parentUuid: 'legacy-shared-assistant-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.33',
        type: 'user',
        timestamp: '2026-04-23T09:53:21.249Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_a',
              content: 'done-a',
              is_error: false,
            },
          ],
        },
        isMeta: false,
      },
      {
        uuid: 'legacy-tool-result-b-uuid',
        parentUuid: 'legacy-shared-assistant-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.33',
        type: 'user',
        timestamp: '2026-04-23T09:53:21.250Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_b',
              content: 'done-b',
              is_error: false,
            },
          ],
        },
        isMeta: false,
      },
    ];

    await fs.writeFile(
      filePath,
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
      'utf8',
    );

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);

    expect(result.messages.get('legacy-tool-result-a-uuid')?.parentUuid).toBe(
      'legacy-assistant-a-uuid',
    );
    expect(result.messages.get('legacy-tool-result-b-uuid')?.parentUuid).toBe(
      'legacy-assistant-b-uuid',
    );
  });

  // 【補足】Go 実装の旧版（v0.1.44）が書いた transcript では、1 つの応答が複数行に分割され、各行が同じ message.id を共有し、
  // 子は message.id を親として指している（同じ親を持つ兄弟が並ぶ形）。読み込み時に、ファイル順で兄弟を直列につなぎ直して
  // user → tool_use A → tool_use B → result A → result B → thinking → text → ローカルコマンド の 1 本のチェーンにすることを確認する
  // （thinking の親が、結果の最後の行 tool-result-b に付け替わる点がポイント）。
  it('rebuilds Go transcript chains split across shared message ids', async () => {
    const filePath = await createTempFile();
    const lines = [
      {
        uuid: 'user-uuid',
        parentUuid: '',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.44',
        type: 'user',
        timestamp: '2026-04-25T09:32:33.058Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'inspect project' }],
          id: 'user-message-id',
        },
        isMeta: false,
      },
      {
        uuid: 'tool-use-a-uuid',
        parentUuid: 'user-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.44',
        type: 'assistant',
        timestamp: '2026-04-25T09:32:34.000Z',
        message: {
          role: 'assistant',
          id: 'assistant-tools-message-id',
          content: [
            { type: 'tool_use', id: 'toolu_a', name: 'Read', input: {} },
          ],
        },
        isMeta: false,
      },
      {
        uuid: 'tool-use-b-uuid',
        parentUuid: 'user-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.44',
        type: 'assistant',
        timestamp: '2026-04-25T09:32:34.000Z',
        message: {
          role: 'assistant',
          id: 'assistant-tools-message-id',
          content: [
            { type: 'tool_use', id: 'toolu_b', name: 'Read', input: {} },
          ],
        },
        isMeta: false,
      },
      {
        uuid: 'tool-result-a-uuid',
        parentUuid: 'assistant-tools-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.44',
        type: 'user',
        timestamp: '2026-04-25T09:32:35.000Z',
        message: {
          role: 'user',
          id: 'tool-results-message-id',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_a',
              content: 'done-a',
              is_error: false,
            },
          ],
        },
        isMeta: false,
      },
      {
        uuid: 'tool-result-b-uuid',
        parentUuid: 'assistant-tools-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.44',
        type: 'user',
        timestamp: '2026-04-25T09:32:35.000Z',
        message: {
          role: 'user',
          id: 'tool-results-message-id',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_b',
              content: 'done-b',
              is_error: false,
            },
          ],
        },
        isMeta: false,
      },
      {
        uuid: 'thinking-uuid',
        parentUuid: 'tool-results-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.44',
        type: 'assistant',
        timestamp: '2026-04-25T09:32:36.000Z',
        message: {
          role: 'assistant',
          id: 'assistant-final-message-id',
          content: [{ type: 'thinking', thinking: 'thinking first' }],
        },
        isMeta: false,
      },
      {
        uuid: 'text-uuid',
        parentUuid: 'tool-results-message-id',
        isSidechain: false,
        userType: 'external',
        cwd: '/workspace/project',
        sessionId: 'session-1',
        version: 'v0.1.44',
        type: 'assistant',
        timestamp: '2026-04-25T09:32:36.000Z',
        message: {
          role: 'assistant',
          id: 'assistant-final-message-id',
          content: [{ type: 'text', text: 'final answer' }],
        },
        isMeta: false,
      },
      {
        type: 'user',
        uuid: 'local-command-uuid',
        timestamp: '2026-04-25T09:32:37.000Z',
        message: { role: 'user', content: 'local command' },
        isMeta: true,
        parentUuid: 'thinking-uuid',
        isSidechain: false,
        cwd: '/workspace/project',
        sessionId: 'session-1',
        userType: 'external',
        entrypoint: 'cli',
        version: '0.2.0',
      },
    ];

    await fs.writeFile(
      filePath,
      `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
      'utf8',
    );

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);
    const chain = reader.buildConversationChain(result.messages);

    expect(result.messages.get('thinking-uuid')?.parentUuid).toBe(
      'tool-result-b-uuid',
    );
    expect(chain.map((message) => message.uuid)).toEqual([
      'user-uuid',
      'tool-use-a-uuid',
      'tool-use-b-uuid',
      'tool-result-a-uuid',
      'tool-result-b-uuid',
      'thinking-uuid',
      'text-uuid',
      'local-command-uuid',
    ]);
  });

  // 【補足】ファイルが存在しない場合は例外ではなく空の状態を返す（新規セッションなど、まだ何も書いていないケース）。
  it('returns empty state for missing transcript files', async () => {
    const reader = new RepositoryCompatibilityHarness();
    const filePath = path.join(await createTempFile(), '..', 'missing.jsonl');

    const result = await reader.readTranscriptForLoad(filePath);

    expect(result.entries).toEqual([]);
    expect(result.messages.size).toBe(0);
    expect(result.leafUuids.size).toBe(0);
  });

  // 【補足】最終行に改行が無くても、JSON として完全なら 1 件として読み込む。
  it('loads a final JSONL entry without a trailing newline', async () => {
    const filePath = await createTempFile();
    const user = createUserMessage('hello');
    await fs.writeFile(filePath, JSON.stringify(user), 'utf8');

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);

    expect(result.entries).toHaveLength(1);
    expect(result.messages.get(user.uuid)).toMatchObject({
      type: 'user',
      uuid: user.uuid,
    });
  });

  // 【補足】2MiB を超える行も読み込み、JSON として壊れた行（'not json'）はスキップしてその後ろの行の読み込みを続ける。
  // entries は 2 件（巨大行と user）で、壊れた行は含まれない。
  it('loads JSONL entries larger than 2 MiB and continues after malformed lines', async () => {
    const filePath = await createTempFile();
    const user = createUserMessage('after large line');
    const oversizedLine = JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: 'x'.repeat(2 * 1024 * 1024 + 1),
      },
    });

    await fs.writeFile(
      filePath,
      `${oversizedLine}\nnot json\n${JSON.stringify(user)}\n`,
      'utf8',
    );

    const reader = new RepositoryCompatibilityHarness();
    const result = await reader.readTranscriptForLoad(filePath);

    expect(result.entries).toHaveLength(2);
    expect(result.messages.size).toBe(2);
    expect(result.messages.get(user.uuid)).toMatchObject({
      type: 'user',
      uuid: user.uuid,
    });
  });
});
