/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: post-compact-finalize.ts の単体テスト。
// 圧縮（compaction）で古い履歴が要約に置き換わると、そこに含まれていた「読んだファイルの内容」や
// 「呼び出した skill の指示」「利用可能な skill の一覧」がモデルから見えなくなる。
// finalizePostCompact() はそれらを添付（attachment）メッセージとして再提示する。ここでは:
//   - finalizePostCompact の skill 関連添付（invoked_skills / skill_listing）の作り方
//   - collectRecentReadFileCandidates: 履歴から「最近読んだファイル」の復元候補を集める処理
//   - collectPreservedReadFilePathsFromHistory: 圧縮後も履歴に残っている（＝復元不要な）ファイルパスの収集
// を検証する。

import { describe, expect, it } from 'vitest';
import {
  collectPreservedReadFilePathsFromHistory,
  collectRecentReadFileCandidates,
  finalizePostCompact,
} from './post-compact-finalize.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import type {
  AssistantMessage,
  Message,
  UserMessage,
  ToolResultBlockParam,
} from '../protocol/transcript/message.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { SkillManager } from '../skills/skillManager.js';
import type { Config } from '../config/config.js';
import { emptySnapshotSource } from '../test-utils/listed-model.js';

// ---------------------------------------------------------------------------
// CTX64: Post-compact file restoration candidate collection
//
// Applied synchronously at compaction time by post-compact-finalize.ts. The
// helpers consume runtime `Message[]` (Anthropic-shaped) — assistant
// tool_use blocks paired with user tool_result blocks, matched by id.
//
// 日本語
// CTX64: 圧縮後のファイル復元候補の収集
//
// post-compact-finalize.ts が圧縮時に同期的に適用する。ヘルパー群は実行時の `Message[]`
// （Anthropic 形式）を受け取る — assistant の tool_use ブロックと user の tool_result ブロックを
// ID で対応付けたもの。
// ---------------------------------------------------------------------------

// 【補足】以下はテスト用メッセージを作るヘルパー。uuid は連番で一意にする。
// assistantToolUse: ツール呼び出し（既定は Read ツール）、userToolResult: その実行結果、
// userText / assistantText: 普通のテキスト発話。

let uuidCounter = 0;
function nextUuid(): string {
  uuidCounter += 1;
  return `uuid-${uuidCounter}`;
}

function assistantToolUse(
  id: string,
  input: Record<string, unknown>,
  toolName: string = READ_FILE_TOOL_NAME,
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: nextUuid(),
    timestamp: '2026-04-20T00:00:00.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: 'msg_test',

      model: 'claude-test',
      stop_reason: 'tool_use',

      usage: cloneUsage(),
      content: [{ type: 'tool_use', id, name: toolName, input }],
    },
  };
}

function userToolResult(
  toolUseId: string,
  content: ToolResultBlockParam['content'],
): UserMessage {
  return {
    type: 'user',
    uuid: nextUuid(),
    timestamp: '2026-04-20T00:00:00.000Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content,
          is_error: false,
        },
      ],
    },
  };
}

function userText(text: string): UserMessage {
  return {
    type: 'user',
    uuid: nextUuid(),
    timestamp: '2026-04-20T00:00:00.000Z',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  };
}

function assistantText(text: string): AssistantMessage {
  return {
    type: 'assistant',
    uuid: nextUuid(),
    timestamp: '2026-04-20T00:00:00.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: 'msg_test',

      model: 'claude-test',
      stop_reason: 'end_turn',

      usage: cloneUsage(),
      content: [{ type: 'text', text }],
    },
  };
}

// 【補足】圧縮後に作られる skill 関連の添付と、それに伴う状態（キャッシュ・送信済み一覧）の扱いを検証する。
describe('finalizePostCompact attachment state', () => {
  // 【補足】メインエージェント（main=true）とサブエージェント（main=false）の両方で、以下を確認する:
  // 1. 呼び出し済み skill の本文が長すぎる場合、20,000 文字に切り詰めた本文で invoked_skills 添付を作り、
  //    その切り詰め版を「実行中エージェントの」キャッシュ（getRenderedBody）に保存する。
  //    アクティブ skill の一覧（タイムスタンプ）自体は変わらない。
  // 2. 2 回目の圧縮で、既にその添付が新しい履歴に残っていれば再び添付しない（重複防止）。
  // 3. skill を再度有効化し、本文が履歴に残っている状態で圧縮しても、キャッシュは全文のまま。
  //    別エージェント（otherAgent）のキャッシュには一切影響しない。
  // config は必要なメソッドだけを持つオブジェクトを `as unknown as Config` で型を偽装して渡している
  // （TypeScript では無関係な型への変換は unknown を経由する必要がある）。
  it.each([true, false])(
    'deduplicates a truncated skill across compactions in the executing agent cache (main=%s)',
    async (isMainAgent) => {
      const manager = new SkillManager();
      const skill = {
        name: 'inspect',
        description: 'Inspect a file',
        location: '/skills/inspect/SKILL.md',
        skillRoot: '/skills/inspect',
        body: 'static instructions',
      };
      manager.addSkills([skill]);
      const ctx = createAttachmentContext('/tmp/proj', 'session-or-child', {
        isMainAgent,
      });
      const agentId = isMainAgent ? 'main' : ctx.agentId!;
      const otherAgent = isMainAgent ? 'child' : 'main';
      const full = 'rendered instructions '.repeat(1200);
      manager.activateSkill(skill.name, full, agentId);
      manager.activateSkill(skill.name, 'other agent instructions', otherAgent);
      const before = manager.getActiveSkillsWithTimestamp(agentId);
      const config = {
        getSkillManager: () => manager,
        getApprovedPlanPath: () => null,
        isPlanMode: () => false,
        getToolRegistry: () => ({ hasToolEnabled: () => false }),
        getModelProviderManager: emptySnapshotSource.getModelProviderManager,
      } as unknown as Config;
      const compact = (workingHistory: Message[], newHistory: Message[]) =>
        finalizePostCompact({
          workingHistory,
          newHistory,
          ctx,
          config,
          targetDir: ctx.cwd,
        });

      // A discarded invocation body must not suppress the first recovery.
      // 捨てられる側（workingHistory）にある skill 呼び出し本文は、最初の復元を妨げてはならない。
      // 【補足】isMeta: true はモデル向けの内部メッセージ（ユーザーの発話ではない）を表すフラグ。
      const body = { ...userText(full), isMeta: true };
      const first = await compact([body], []);
      const reminder = first.attachmentMessages.find(
        (m) => m.attachment.type === 'invoked_skills',
      )!;
      const cached = manager.getRenderedBody(skill.name, agentId);
      expect(cached).toHaveLength(20_000);
      expect(reminder.attachment).toMatchObject({
        skills: [{ name: skill.name, content: cached }],
      });
      expect(manager.getActiveSkillsWithTimestamp(agentId)).toEqual(before);

      const second = await compact([reminder], [reminder]);
      expect(
        second.attachmentMessages.map((m) => m.attachment.type),
      ).not.toContain('invoked_skills');

      manager.activateSkill(skill.name, full, agentId);
      await compact([body], [body]);
      expect(manager.getRenderedBody(skill.name, agentId)).toBe(full);
      expect(manager.getRenderedBody(skill.name, otherAgent)).toBe(
        'other agent instructions',
      );
    },
  );

  // 【補足】圧縮後の skill 一覧（skill_listing）の再送を 3 状態で確認する:
  // - 'available': skill ツールが有効で skill がある → 初回扱い（isInitial: true）で一覧を再送し、送信済み集合を更新
  // - 'no-tool'  : skill ツールが無効 → 一覧を送らない
  // - 'empty'    : 見える skill が無い → 一覧を送らない
  // どの状態でも、圧縮対象のスコープ（main）の送信済み集合だけをリセットし、別スコープ（child）は残すことも確認する。
  // `as const` は配列要素をリテラル型（'available' | 'no-tool' | 'empty'）として扱わせる指定。
  it.each(['available', 'no-tool', 'empty'] as const)(
    'uses interactive discovery after resetting only the compacted scope: %s',
    async (state) => {
      const ctx = createAttachmentContext('/tmp/proj');
      ctx.sentSkillNames.set('main', new Set(['example:inspect']));
      ctx.sentSkillNames.set('child', new Set(['child-skill']));
      const skill = {
        name: 'example:inspect',
        description: 'x'.repeat(400),
        source: 'plugin',
        location: '/tmp/skills/inspect',
        body: '',
      };
      const config = {
        isWorkflowsEnabled: () => true,
        getModel: () => 'claude-sonnet-4-6',
        getEffectiveContextWindow: () => 200_000,
        getApprovedPlanPath: () => null,
        isPlanMode: () => false,
        getSkillManager: () => ({
          getActiveSkillsWithTimestamp: () => [],
          getModelVisibleSkills: () => (state === 'empty' ? [] : [skill]),
          isAdminEnabled: () => true,
          getSkillVisibilityOverride: () => 'on',
          getUsageScore: () => 0,
        }),
        getToolRegistry: () => ({ hasToolEnabled: () => state !== 'no-tool' }),
        getModelProviderManager: emptySnapshotSource.getModelProviderManager,
        getSkillListingMaxDescChars: () => 400,
        getSkillListingBudgetFraction: () => undefined,
        getSkillVisibilityOverrides: () => ({ [skill.name]: 'name-only' }),
      } as unknown as Config;
      const result = await finalizePostCompact({
        workingHistory: [userText('before compact')],
        newHistory: [userText('compacted summary')],
        targetDir: '/tmp/proj',
        ctx,
        config,
      });
      const listings = result.attachmentMessages.filter(
        (message) => message.attachment.type === 'skill_listing',
      );
      expect(listings).toEqual(
        state === 'available'
          ? [
              expect.objectContaining({
                attachment: expect.objectContaining({
                  content: `- ${skill.name}: ${skill.description}`,
                  names: [skill.name],
                  isInitial: true,
                }),
              }),
            ]
          : [],
      );
      expect([...(ctx.sentSkillNames.get('main') ?? [])]).toEqual(
        state === 'available' ? [skill.name] : [],
      );
      expect([...ctx.sentSkillNames.get('child')!]).toEqual(['child-skill']);
    },
  );

  // 【補足】圧縮前に既に送信済み（sentSkillNames に 'inspect'）でも、一覧は捨てられた履歴側にあったので、
  // 圧縮後に完全な一覧を初回扱いで再送することを確認する。再送しないとモデルが skill の存在を忘れてしまう。
  it('re-emits the complete model-visible skill listing after compaction', async () => {
    const ctx = createAttachmentContext('/tmp/proj', 'session');
    ctx.sentSkillNames.set('session', new Set(['inspect']));
    const skill = {
      name: 'inspect',
      description: 'Inspect a repository',
      location: '/tmp/skills/inspect',
      body: 'Inspect carefully.',
    };
    const config = {
      isWorkflowsEnabled: () => false,
      getModel: () => 'test-model',
      getApprovedPlanPath: () => null,
      isPlanMode: () => false,
      getToolRegistry: () => ({ hasToolEnabled: () => true }),
      getSkillManager: () => ({
        getActiveSkillsWithTimestamp: () => [],
        getModelVisibleSkills: () => [skill],
        getRenderedBody: () => skill.body,
        isAdminEnabled: () => true,
        getUsageScore: () => 0,
        getSkillVisibilityOverride: () => undefined,
      }),
      getModelProviderManager: emptySnapshotSource.getModelProviderManager,
      getSkillListingMaxDescChars: () => 160,
      getSkillListingBudgetFraction: () => 0.05,
      getSkillVisibilityOverrides: () => ({}),
    } as unknown as Config;

    const result = await finalizePostCompact({
      workingHistory: [userText('before compact')],
      newHistory: [userText('compacted summary')],
      targetDir: '/tmp/proj',
      ctx,
      config,
    });

    expect(
      result.attachmentMessages.find(
        (message) => message.attachment.type === 'skill_listing',
      )?.attachment,
    ).toMatchObject({
      type: 'skill_listing',
      names: ['inspect'],
      isInitial: true,
    });
  });
});

// 【補足】履歴中の Read ツール呼び出しとその結果のペアから、圧縮後に復元するファイル候補を集める処理を検証する。
// 第 2 引数 '/tmp/proj' は相対パスを解決する基準ディレクトリ（targetDir）、第 3 引数は除外するパスの集合。
// 戻り値は { filePath（絶対パス）, content（結果の本文）, truncated（切り詰めたか） } の配列。
describe('collectRecentReadFileCandidates [CTX64]', () => {
  it('returns empty array for empty history', () => {
    const result = collectRecentReadFileCandidates([], '/tmp/proj', new Set());
    expect(result).toEqual([]);
  });

  it('returns empty when no read_file tool_use exists', () => {
    const history: Message[] = [userText('hello'), assistantText('hi there')];
    expect(
      collectRecentReadFileCandidates(history, '/tmp/proj', new Set()),
    ).toEqual([]);
  });

  // 【補足】基本ケース: 1 組の呼び出し＋結果から 1 件の候補ができ、相対パスが絶対パスに解決される。
  it('returns a single candidate for one matched tool_use + tool_result pair', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/alpha.ts' }),
      userToolResult('r1', 'alpha content'),
    ];
    const result = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      filePath: '/tmp/proj/src/alpha.ts',
      content: 'alpha content',
      truncated: false,
    });
  });

  it('resolves relative file_path against targetDir', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: './src/rel.ts' }),
      userToolResult('r1', 'rel content'),
    ];
    const [candidate] = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(candidate.filePath).toBe('/tmp/proj/src/rel.ts');
  });

  // 【補足】入力パラメータ名が file_path ではなく path でも受け付ける（ツールやモデルによる表記ゆれへの対応）。
  it('accepts input.path as an alias for file_path', () => {
    const history: Message[] = [
      assistantToolUse('r1', { path: 'src/alias.ts' }),
      userToolResult('r1', 'alias content'),
    ];
    const [candidate] = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(candidate.filePath).toBe('/tmp/proj/src/alias.ts');
  });

  it('ignores read_file calls with no path input', () => {
    const history: Message[] = [
      assistantToolUse('r1', {}),
      userToolResult('r1', 'should not appear'),
    ];
    expect(
      collectRecentReadFileCandidates(history, '/tmp/proj', new Set()),
    ).toEqual([]);
  });

  // 【補足】最近読んだファイルほど先に並ぶ（復元件数に上限があるため、新しいものを優先する）。
  it('sorts candidates most-recent-first across multiple files', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/a.ts' }),
      userToolResult('r1', 'A'),
      assistantToolUse('r2', { file_path: 'src/b.ts' }),
      userToolResult('r2', 'B'),
      assistantToolUse('r3', { file_path: 'src/c.ts' }),
      userToolResult('r3', 'C'),
    ];
    const result = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(result.map((c) => c.filePath)).toEqual([
      '/tmp/proj/src/c.ts',
      '/tmp/proj/src/b.ts',
      '/tmp/proj/src/a.ts',
    ]);
  });

  // 【補足】同じファイルを複数回読んだ場合は 1 件にまとめ、最新の内容（'NEW'）を採用する。
  it('deduplicates by path, keeping the most recent read', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/dup.ts' }),
      userToolResult('r1', 'OLD'),
      assistantToolUse('r2', { file_path: 'src/other.ts' }),
      userToolResult('r2', 'other'),
      assistantToolUse('r3', { file_path: 'src/dup.ts' }),
      userToolResult('r3', 'NEW'),
    ];
    const result = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(result.map((c) => c.filePath)).toEqual([
      '/tmp/proj/src/dup.ts',
      '/tmp/proj/src/other.ts',
    ]);
    expect(result[0].content).toBe('NEW');
  });

  // 【補足】8 ファイル読んでも候補は最大 5 件（最新の f7〜f3）に制限される。
  // 復元しすぎると圧縮直後にまたコンテキストが膨らむため。
  it('caps returned candidates at POST_COMPACT_MAX_FILES_TO_RESTORE (5)', () => {
    const history: Message[] = [];
    for (let i = 0; i < 8; i++) {
      history.push(assistantToolUse(`r${i}`, { file_path: `src/f${i}.ts` }));
      history.push(userToolResult(`r${i}`, `content-${i}`));
    }
    const result = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(result).toHaveLength(5);
    expect(result.map((c) => c.filePath)).toEqual([
      '/tmp/proj/src/f7.ts',
      '/tmp/proj/src/f6.ts',
      '/tmp/proj/src/f5.ts',
      '/tmp/proj/src/f4.ts',
      '/tmp/proj/src/f3.ts',
    ]);
  });

  // 【補足】圧縮後も保持される末尾の履歴に既に内容があるファイル（skippedPaths）は、重複注入しないよう除外する。
  it('skips candidates already in skippedPaths (already preserved in the new tail)', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/a.ts' }),
      userToolResult('r1', 'A'),
      assistantToolUse('r2', { file_path: 'src/b.ts' }),
      userToolResult('r2', 'B'),
    ];
    const skipped = new Set(['/tmp/proj/src/a.ts']);
    const result = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      skipped,
    );
    expect(result.map((c) => c.filePath)).toEqual(['/tmp/proj/src/b.ts']);
  });

  // 【補足】1 ファイルあたりのトークン上限（5,000）を超える内容は切り詰められ、末尾に切り詰め注記が付く。
  it('truncates file content that exceeds the per-file token budget', () => {
    const hugeContent = 'x'.repeat(100_000);
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/big.ts' }),
      userToolResult('r1', hugeContent),
    ];
    const [candidate] = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(candidate.truncated).toBe(true);
    expect(
      candidate.content.endsWith('[Truncated for post-compact restore]'),
    ).toBe(true);
    expect(candidate.content.length).toBeLessThan(hugeContent.length);
  });

  // 【補足】CJK（1 文字 1 トークン）と ASCII が混在する内容で、ちょうど予算いっぱいになる prefix を作り、
  // その後ろに絵文字（UTF-16 のサロゲートペア＝2 コード単位で 1 文字）を続けたケース。確認すること:
  // 1. 切り詰め注記のトークン分も予算内に確保されている（結果が prefix + 注記 ちょうどになる）
  // 2. 絵文字を半分（片側のサロゲートだけ）で切って壊れた文字を残さない
  it('reserves the truncation notice inside a mixed-language file budget and preserves surrogate pairs', () => {
    const notice = '\n[Truncated for post-compact restore]';
    const prefix = '中'.repeat(4_900) + 'a'.repeat(400 - notice.length - 4);
    const file = 'src/mixed.txt';
    const [candidate] = collectRecentReadFileCandidates(
      [
        assistantToolUse('r1', { file_path: file }),
        userToolResult('r1', prefix + '😀'.repeat(100)),
      ],
      '/tmp/proj',
      new Set(),
    );
    expect(candidate.truncated).toBe(true);
    expect(candidate.content).toBe(prefix + notice);
  });

  // 【補足】呼び出しと結果の順序が入れ違っても（r1, r2 の呼び出し → r2, r1 の結果）、ID で正しく対応付ける。
  it('matches response to call by tool_use_id (interleaved pairs)', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/a.ts' }),
      assistantToolUse('r2', { file_path: 'src/b.ts' }),
      userToolResult('r2', 'B'),
      userToolResult('r1', 'A'),
    ];
    const result = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    const byPath = new Map(result.map((c) => [c.filePath, c.content]));
    expect(byPath.get('/tmp/proj/src/a.ts')).toBe('A');
    expect(byPath.get('/tmp/proj/src/b.ts')).toBe('B');
  });

  // 【補足】ID が空の古い形式では、先に出た呼び出しと先に出た結果を順に対応付ける（FIFO = 先入れ先出し）。
  it('falls back to FIFO matching when blocks lack tool_use_id', () => {
    const history: Message[] = [
      assistantToolUse('', { file_path: 'src/a.ts' }),
      userToolResult('', 'A'),
      assistantToolUse('', { file_path: 'src/b.ts' }),
      userToolResult('', 'B'),
    ];
    const result = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    const byPath = new Map(result.map((c) => [c.filePath, c.content]));
    expect(byPath.get('/tmp/proj/src/a.ts')).toBe('A');
    expect(byPath.get('/tmp/proj/src/b.ts')).toBe('B');
  });

  it('ignores non-read_file tool_use blocks', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/a.ts' }, 'some_other_tool'),
      userToolResult('r1', 'ignored'),
    ];
    expect(
      collectRecentReadFileCandidates(history, '/tmp/proj', new Set()),
    ).toEqual([]);
  });

  // 【補足】結果の content がテキストブロックの配列なら改行で連結して 1 つの本文にする。
  it('joins text parts when tool_result.content is an array', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/a.ts' }),
      userToolResult('r1', [
        { type: 'text', text: 'line one' },
        { type: 'text', text: 'line two' },
      ]),
    ];
    const [candidate] = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(candidate.content).toBe('line one\nline two');
  });

  // 【補足】結果に含まれる画像ブロックは復元対象のテキストに含めない。
  it('skips image parts within tool_result content arrays', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/a.ts' }),
      userToolResult('r1', [
        { type: 'text', text: 'visible' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'xxx' },
        },
      ]),
    ];
    const [candidate] = collectRecentReadFileCandidates(
      history,
      '/tmp/proj',
      new Set(),
    );
    expect(candidate.content).toBe('visible');
  });
});

// 【補足】圧縮後の履歴（要約＋保持された末尾）から、既に内容が含まれているファイルパスを集める処理を検証する。
// この集合は collectRecentReadFileCandidates の skippedPaths として使われ、重複復元を防ぐ。
describe('collectPreservedReadFilePathsFromHistory [CTX64]', () => {
  it('returns an empty set for empty history', () => {
    expect(collectPreservedReadFilePathsFromHistory([], '/tmp/proj')).toEqual(
      new Set(),
    );
  });

  it('collects read_file paths from tool_use + tool_result pairs', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/preserved.ts' }),
      userToolResult('r1', 'content'),
    ];
    const result = collectPreservedReadFilePathsFromHistory(
      history,
      '/tmp/proj',
    );
    expect(result).toEqual(new Set(['/tmp/proj/src/preserved.ts']));
  });

  // 【補足】以前の圧縮で復元されたファイル（<restored_files> 内の "Path: ..." 行）も「既に含まれている」とみなす。
  it('collects paths from <restored_files> text lines ("Path: xxx")', () => {
    const history: Message[] = [
      userText(
        '<restored_files>\nPath: /tmp/proj/src/from-restored.ts\nContent: snip\n</restored_files>',
      ),
    ];
    const result = collectPreservedReadFilePathsFromHistory(
      history,
      '/tmp/proj',
    );
    expect(result).toEqual(new Set(['/tmp/proj/src/from-restored.ts']));
  });

  // 【補足】ツール呼び出しペア由来と "Path:" テキスト由来のパスの和集合（union）を返す。
  it('unions paths from both tool pairs and restored text markers', () => {
    const history: Message[] = [
      assistantToolUse('r1', { file_path: 'src/from-tool.ts' }),
      userToolResult('r1', 'x'),
      userText('Path: /tmp/proj/src/from-text.ts'),
    ];
    const result = collectPreservedReadFilePathsFromHistory(
      history,
      '/tmp/proj',
    );
    expect(result).toEqual(
      new Set(['/tmp/proj/src/from-tool.ts', '/tmp/proj/src/from-text.ts']),
    );
  });

  // 【補足】null や message 欠落など壊れたレコードが混ざっていても例外を投げず無視する
  // （古い・破損したトランスクリプトを読み込んだ場合への備え）。
  it('ignores malformed content (missing message, non-record entries)', () => {
    const history = [
      null,
      {},
      { type: 'user' },
      { type: 'user', message: null },
      { type: 'user', message: { role: 'user', content: null } },
    ];
    expect(
      collectPreservedReadFilePathsFromHistory(
        history as unknown as Message[],
        '/tmp/proj',
      ),
    ).toEqual(new Set());
  });
});
