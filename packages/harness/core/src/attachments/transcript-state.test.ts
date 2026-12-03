/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { InvokedSkillsAttachment } from './models/skill-attachments.js';
import { SkillListingAttachment } from './models/skill-attachments.js';
import { FileAttachment } from './models/file-attachments.js';
import {
  McpInstructionsDeltaAttachment,
  McpLazyToolsDeltaAttachment,
} from './models/mcp-attachments.js';
import { AgentListingDeltaAttachment } from './models/agent-attachments.js';
import { CriticalSystemReminderAttachment } from './models/system-attachments.js';
import { RelevantMemoriesAttachment } from './models/memory-attachments.js';
import { CurrentSessionMemoryAttachment } from './models/memory-attachments.js';
import { DateChangeAttachment } from './models/system-attachments.js';
import { TeamContextAttachment } from './models/agent-attachments.js';
import { HookOutputAttachment } from './models/hook-attachments.js';
import { AlreadyReadFileAttachment } from './models/file-attachments.js';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { HookEventName } from '../hooks/types.js';
import type { Message } from '../protocol/transcript/message.js';
import { sha1 } from '../utils/paths.js';
import { createAttachmentMessage } from './factory.js';
import { createAttachmentContext } from './get-attachments.js';
import { getChangedFiles } from './generators/file-generators.js';
import {
  readFileStateFromResult,
  restoreAttachmentTranscriptState,
  restoreInvokedSkillsFromTranscript,
  sessionStartHookOutputFingerprint,
  snapshotAttachmentDeltaState,
} from './transcript-state.js';
import { isFullFileRead } from '../utils/fileStateCache.js';

// 【補足】このファイルの役割: transcript-state.ts の各関数のテスト。
//   - restoreInvokedSkillsFromTranscript(): 圧縮時に保存された「呼び出し済みスキル本文」を復元
//   - readFileStateFromResult(): Read ツールの結果 1 件からファイル既読状態（FileState）を作る
//   - restoreAttachmentTranscriptState(): 履歴全体を再生して添付コンテキストの状態を復元
//   - snapshotAttachmentDeltaState(): 添付生成前の状態を保存し、破棄時にロールバックする
//   - sessionStartHookOutputFingerprint(): SessionStart フック出力の重複判定用の指紋
// ファイル既読状態は、Edit/Write ツールが「事前に全文 Read 済みか」「外部で変更されていないか」を
// 判定する基準（baseline）になる。再開後にこれが過大（読んでいないのに全文読んだ扱い）だと
// 古い内容に基づく危険な編集を許してしまい、過小だと無駄な再読み込みや変更通知漏れが起きる。
// そのため「確信できないときは部分読み（partial）扱いにする」という保守的な方針が多くのテストで確認されている。
describe('Invoked Skill restoration', () => {
  // 【補足】invoked_skills 添付に保存された 2 つのスキル本文が、まず main エージェントの
  // 既存状態をクリアした上で、順番どおり activateSkill() で登録し直されること。
  // skill_listing 添付（一覧の告知）は対象外で無視される。skillManager は呼び出しを記録するだけのモック。
  it('replaces active state with Skill bodies persisted by compaction', () => {
    const skillManager = {
      activateSkill: vi.fn(),
      clearInvokedSkillsForAgent: vi.fn(),
    };
    const messages = [
      createAttachmentMessage(
        new InvokedSkillsAttachment({
          type: 'invoked_skills',
          skills: [
            {
              name: 'review',
              path: '/skills/review/SKILL.md',
              content: 'Rendered review body',
            },
            {
              name: 'explain',
              path: '/skills/explain/SKILL.md',
              content: 'Rendered explain body',
            },
          ],
        }),
      ),
      createAttachmentMessage(
        new SkillListingAttachment({
          type: 'skill_listing',
          content: '- review: Review changes',
          names: ['review'],
          skillCount: 1,
          isInitial: true,
        }),
      ),
    ];

    restoreInvokedSkillsFromTranscript(
      skillManager,
      messages as unknown as Message[],
      'main',
    );

    expect(skillManager.clearInvokedSkillsForAgent).toHaveBeenCalledWith(
      'main',
    );
    expect(skillManager.activateSkill).toHaveBeenNthCalledWith(
      1,
      'review',
      'Rendered review body',
      'main',
    );
    expect(skillManager.activateSkill).toHaveBeenNthCalledWith(
      2,
      'explain',
      'Rendered explain body',
      'main',
    );
  });
});

// 【補足】Read ツールの結果から「どの範囲を読んだか」を復元する処理のテスト群。
// フック（hook）が Read の出力を差し替えた場合のメタデータ（readOutputReplacement）や、
// 行範囲情報（startLine / numLines / totalLines）が壊れている場合の扱いを確認する。
describe('Read result range restoration', () => {
  it.each([
    { replacement: '/unrelated.txt' },
    { replacement: ['/unrelated.txt'] },
    { replacement: ['/unrelated.txt', null, null] },
    { replacement: 42 },
  ])(
    // 【補足】2 つの Read 結果を持つメッセージに、形式が不正な差し替えメタデータ（配列の長さ不一致・
    // 文字列・数値など）が付いている場合、無関係なパス（/unrelated.txt）を登録せず、
    // a.txt と b.txt をそれぞれ「部分読み・内容はモデルのコンテキストに無い
    // （contentNotInModelContext）」として登録すること。信頼できない情報で全文読み扱いにしない。
    'keeps separate partial baselines for malformed replacement metadata: $replacement',
    ({ replacement }) => {
      const ctx = createAttachmentContext('/cwd');
      const calls = ['a', 'b'].map((id) => ({
        type: 'tool_use',
        id,
        name: 'Read',
        input: { file_path: id + '.txt' },
      }));
      restoreAttachmentTranscriptState(ctx, [
        { type: 'assistant', message: { content: calls } },
        {
          type: 'user',
          timestamp: '2026-01-01T00:00:00.000Z',
          readOutputReplacement: replacement,
          message: {
            role: 'user',
            content: calls.map((call) => ({
              type: 'tool_result',
              tool_use_id: call.id,
              content: '1\tvisible',
            })),
          },
          toolUseResult: calls.map((call) => ({
            file: { filePath: call.input.file_path, content: 'visible' },
          })),
        },
      ] as unknown as Message[]);
      expect(ctx.fileReadState.has('/unrelated.txt')).toBe(false);
      for (const id of ['a', 'b']) {
        expect(ctx.fileReadState.get(`/cwd/${id}.txt`)).toMatchObject({
          isPartialView: true,
          contentNotInModelContext: true,
        });
      }
    },
  );

  // 【補足】差し替えメタデータ [null, '/actual.txt'] は結果の位置と対応する:
  //   - 1 件目（a.txt）は差し替えなし → 全文読み扱い
  //   - 2 件目は b.txt ではなく /actual.txt の内容に差し替えられた → b.txt は登録せず、
  //     /actual.txt を部分読み扱いで登録（モデルが見た内容と一致する保証がないため）
  // その後、/actual.txt を普通に全文 Read した履歴を足して再生すると、全文読み扱いに更新されること。
  it('pairs replacement metadata with the corresponding result and lets a later full Read replace it', () => {
    const ctx = createAttachmentContext('/cwd');
    const timestamp = '2026-01-01T00:00:00.000Z';
    const calls = ['a', 'b'].map((id) => ({
      type: 'tool_use',
      id,
      name: 'Read',
      input: { file_path: id + '.txt' },
    }));
    const history = [
      { type: 'assistant', timestamp, message: { content: calls } },
      {
        type: 'user',
        timestamp,
        readOutputReplacement: [null, '/actual.txt'],
        message: {
          role: 'user',
          content: calls.map((call) => ({
            type: 'tool_result',
            tool_use_id: call.id,
            content: '1\tvisible',
          })),
        },
        toolUseResult: [
          { file: { filePath: 'a.txt', content: 'visible' } },
          '1\tvisible',
        ],
      },
    ] as unknown as Message[];
    restoreAttachmentTranscriptState(ctx, history);
    expect(isFullFileRead(ctx.fileReadState.get('/cwd/a.txt')!)).toBe(true);
    expect(ctx.fileReadState.has('/cwd/b.txt')).toBe(false);
    expect(ctx.fileReadState.get('/actual.txt')).toMatchObject({
      isPartialView: true,
      contentNotInModelContext: true,
    });
    restoreAttachmentTranscriptState(ctx, [
      ...history,
      {
        type: 'assistant',
        timestamp,
        message: {
          content: [
            { ...calls[0], id: 'full', input: { file_path: '/actual.txt' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'full', content: '1\tvisible' },
          ],
        },
        toolUseResult: {
          file: { filePath: '/actual.txt', content: 'visible' },
        },
      },
    ] as Message[]);
    expect(isFullFileRead(ctx.fileReadState.get('/actual.txt')!)).toBe(true);
  });

  it.each([
    {},
    { cells: null },
    { cells: [{}] },
    {
      cells: [{ cell_id: 'a', cellType: 'code', source: 'x', outputs: [null] }],
    },
  // 【補足】↑ Jupyter ノートブックの Read 結果が壊れている（cells が無い・null・要素不正など）場合、
  // 状態を作らず undefined を返すこと（推測で状態を作らない）。
  ])('ignores malformed Notebook Read payloads: %j', (file) => {
    expect(
      readFileStateFromResult({}, { type: 'notebook', file }, 'text', 1),
    ).toBeUndefined();
  });

  it.each([
    {
      name: 'hook narrows limit',
      input: {},
      start: 1,
      count: 1,
      total: 3,
      offset: 1,
      limit: 1,
      full: false,
    },
    {
      name: 'hook moves offset',
      input: {},
      start: 2,
      count: 2,
      total: 3,
      offset: 2,
      limit: 2,
      full: false,
    },
    {
      name: 'hook expands to full Read',
      input: { offset: 2, limit: 1 },
      start: 1,
      count: 3,
      total: 3,
      offset: 1,
      limit: undefined,
      full: true,
    },
    {
      name: 'ordinary full Read',
      input: {},
      start: 1,
      count: 3,
      total: 3,
      offset: 1,
      limit: undefined,
      full: true,
    },
    {
      name: 'ordinary exact limit',
      input: { limit: 3 },
      start: 1,
      count: 3,
      total: 3,
      offset: 1,
      limit: 3,
      full: false,
    },
    {
      name: 'ordinary limit beyond EOF',
      input: { limit: 4 },
      start: 1,
      count: 3,
      total: 3,
      offset: 1,
      limit: 4,
      full: true,
    },
    {
      name: 'zero-based first line',
      input: { offset: 0 },
      start: 0,
      count: 3,
      total: 3,
      offset: 0,
      limit: undefined,
      full: true,
    },
  // 【補足】↑ 表形式のケースで、Read の入力（offset/limit）と実際に返った範囲から
  // offset・limit・全文読みかどうか（isFullFileRead）が正しく決まることを確認する。
  // ポイント:
  //   - フックが範囲を狭めたり移動したりしたら、入力ではなく実際の結果の範囲を記録する
  //   - フックが全文に広げたら、入力に limit があっても全文読み扱い
  //   - limit がちょうど総行数（3）だと「続きがあるかもしれない」ので全文扱いにしない。
  //     総行数を超える limit（4）なら EOF まで読めているので全文扱い
  //   - 0 始まりの offset（0）も先頭行として扱う
  ])('$name', ({ input, start, count, total, offset, limit, full }) => {
    const lines = Array.from({ length: count }, (_, i) => `line ${i}`);
    const state = readFileStateFromResult(
      input,
      {
        file: {
          content: lines.join('\n'),
          startLine: start,
          numLines: count,
          totalLines: total,
        },
      },
      lines.map((line, i) => `${start + i}\t${line}`).join('\n'),
      1,
    )!;
    expect(state).toMatchObject({ offset, limit, isPartialView: false });
    expect(isFullFileRead(state)).toBe(full);
  });

  it.each([
    { startLine: 1 },
    { startLine: 1, numLines: 1, totalLines: '2' },
    { startLine: 1, numLines: 3, totalLines: 2 },
    { startLine: -1, numLines: 1, totalLines: 2 },
  // 【補足】↑ 行範囲のメタデータが欠けている・型が違う・矛盾している（numLines > totalLines、
  // 負の startLine）場合でも状態自体は作るが、全文読みとはみなさないこと。
  ])('retains a partial baseline for malformed metadata %j', (range) => {
    const state = readFileStateFromResult(
      {},
      { file: { content: 'first', ...range } },
      '1\tfirst',
      1,
    )!;
    expect(state).toBeDefined();
    expect(isFullFileRead(state)).toBe(false);
  });
});

// 【補足】履歴全体の再生による状態復元のテスト群。
describe('restoreAttachmentTranscriptState', () => {
  // 【補足】行範囲（offset/limit）付きのファイル添付は、readFileState（添付側）と
  // fileReadState（ツール側）の両方に部分読みとして登録されること。
  it('restores a ranged file attachment as a partial read in both caches', () => {
    const ctx = createAttachmentContext('/cwd');
    restoreAttachmentTranscriptState(ctx, [
      createAttachmentMessage(
        new FileAttachment({
          type: 'file',
          filename: '/cwd/a.ts',
          displayPath: 'a.ts',
          content: 'line two',
          mtime: 123,
          offset: 2,
          limit: 1,
        }),
      ),
    ] as unknown as Message[]);
    for (const cache of [ctx.readFileState, ctx.fileReadState]) {
      const state = cache.get('/cwd/a.ts')!;
      expect(state).toMatchObject({
        content: 'line two',
        offset: 2,
        limit: 1,
        isPartialView: true,
      });
      expect(isFullFileRead(state)).toBe(false);
    }
  });

  // 【補足】様々な差分（delta）添付を時系列に並べて再生し、各ジェネレーターの
  // 「告知済み」状態が最終的に正しくなることをまとめて確認する（フォークしたセッション
  // 'fork-session' のスコープで復元）。例:
  //   - スキル: 初回一覧 [inspect, review] + 差分 [ship] → 3 つ
  //   - MCP サーバーの指示: repo, docs を追加 → docs を削除 → [repo]
  //   - 遅延 MCP ツール: 古いカタログ → 新カタログでリセット → 差分で search 追加・write 削除
  //   - 関連メモリのパス、最後の日付、チーム状態のハッシュ（sha1）、SessionStart フック出力の指紋
  // これらが復元されないと、再開直後のターンで同じ告知がもう一度 LLM に送られてしまう。
  it('rebuilds delta generators from ordered persisted attachments', () => {
    const messages = [
      createAttachmentMessage(
        new SkillListingAttachment({
          type: 'skill_listing',
          content: 'initial skills',
          names: ['inspect', 'review'],
          skillCount: 2,
          isInitial: true,
        }),
      ),
      createAttachmentMessage(
        new SkillListingAttachment({
          type: 'skill_listing',
          content: 'new skill',
          names: ['ship'],
          skillCount: 1,
          isInitial: false,
        }),
      ),
      createAttachmentMessage(
        new McpInstructionsDeltaAttachment({
          type: 'mcp_instructions_delta',
          addedNames: ['repo', 'docs'],
          addedBlocks: ['repo instructions', 'docs instructions'],
          removedNames: [],
        }),
      ),
      createAttachmentMessage(
        new McpInstructionsDeltaAttachment({
          type: 'mcp_instructions_delta',
          addedNames: [],
          addedBlocks: [],
          removedNames: ['docs'],
        }),
      ),
      createAttachmentMessage(
        new AgentListingDeltaAttachment({
          type: 'agent_listing_delta',
          addedTypes: ['Explore', 'Plan'],
          addedLines: ['Explore', 'Plan'],
          removedTypes: [],
          isInitial: true,
          showConcurrencyNote: true,
        }),
      ),
      createAttachmentMessage(
        new CriticalSystemReminderAttachment({
          type: 'critical_system_reminder',
          content: 'legacy lazy MCP catalog',
        }),
      ),
      createAttachmentMessage(
        new McpLazyToolsDeltaAttachment({
          type: 'mcp_lazy_tools_delta',
          content: 'stale catalog',
          isInitial: true,
          addedNames: ['mcp__old__read'],
          removedNames: [],
        }),
      ),
      createAttachmentMessage(
        new McpLazyToolsDeltaAttachment({
          type: 'mcp_lazy_tools_delta',
          content: 'lazy MCP catalog',
          isInitial: true,
          addedNames: ['mcp__repo__read', 'mcp__repo__write'],
          removedNames: [],
        }),
      ),
      createAttachmentMessage(
        new McpLazyToolsDeltaAttachment({
          type: 'mcp_lazy_tools_delta',
          content: 'lazy MCP delta',
          isInitial: false,
          addedNames: ['mcp__repo__search'],
          removedNames: ['mcp__repo__write'],
        }),
      ),
      createAttachmentMessage(
        new RelevantMemoriesAttachment({
          type: 'relevant_memories',
          files: [
            {
              filePath: '/workspace/AGENTS.md',
              content: 'instructions',
              memoryType: 'project',
            },
          ],
        }),
      ),
      createAttachmentMessage(
        new CurrentSessionMemoryAttachment({
          type: 'current_session_memory',
          snapshot: 'session summary',
        }),
      ),
      createAttachmentMessage(
        new DateChangeAttachment({
          type: 'date_change',
          newDate: '2026-09-15',
        }),
      ),
      createAttachmentMessage(
        new TeamContextAttachment({
          type: 'team_context',
          agents: [
            {
              agentName: 'worker',
              state: 'running',
              recentActivity: [],
            },
          ],
        }),
      ),
      createAttachmentMessage(
        new HookOutputAttachment({
          type: 'hook_output',
          hookEventName: HookEventName.SessionStart,
          output: 'workspace ready',
        }),
      ),
    ] as unknown as Message[];
    const ctx = createAttachmentContext('/workspace', 'fork-session');

    restoreAttachmentTranscriptState(ctx, messages);

    expect([...ctx.sentSkillNames.get('fork-session')!]).toEqual([
      'inspect',
      'review',
      'ship',
    ]);
    expect([...ctx.announcedMcpInstructionServers]).toEqual(['repo']);
    expect([...ctx.announcedLazyMcpTools].sort()).toEqual([
      'mcp__repo__read',
      'mcp__repo__search',
    ]);
    expect([...ctx.announcedAgentTypes]).toEqual(['Explore', 'Plan']);
    expect(ctx.loadedNestedMemoryPaths).toContain('/workspace/AGENTS.md');
    expect(ctx.lastDateSeen).toBe('2026-09-15');
    expect(ctx.lastSubagentHash).toBe(
      sha1(
        JSON.stringify([
          {
            agentName: 'worker',
            state: 'running',
            recentActivity: [],
          },
        ]),
      ),
    );
    expect(ctx.seenSessionStartHookOutputs).toContain(
      sessionStartHookOutputFingerprint('workspace ready'),
    );
  });

  // 【補足】後から来た初回一覧（isInitial: true）は差分ではなく全置換として扱われること。
  it('replaces restored skill state at a later full listing', () => {
    const messages = [
      createAttachmentMessage(
        new SkillListingAttachment({
          type: 'skill_listing',
          content: 'old skills',
          names: ['old'],
          skillCount: 1,
          isInitial: true,
        }),
      ),
      createAttachmentMessage(
        new SkillListingAttachment({
          type: 'skill_listing',
          content: 'current skills',
          names: ['current'],
          skillCount: 1,
          isInitial: true,
        }),
      ),
    ] as unknown as Message[];
    const ctx = createAttachmentContext('/workspace', 'session');

    restoreAttachmentTranscriptState(ctx, messages);

    expect([...ctx.sentSkillNames.get('session')!]).toEqual(['current']);
  });

  // 【補足】実ファイルを使用。トランスクリプトには古い内容と古い mtime（1）が記録されているが、
  // 実ファイルは再開前に変更済み。復元後に getChangedFiles() を呼ぶと
  // edited_text_file として変更が検出され、readFileState も最新内容に更新されること。
  // 「セッションを閉じている間に編集されたファイル」を LLM に知らせるための仕組み。
  it('rebuilds file state so edits after resume are detected', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'attachment-resume-'));
    const filename = path.join(dir, 'example.txt');
    try {
      await fs.writeFile(filename, 'changed after resume');
      const messages = [
        createAttachmentMessage(
          new FileAttachment({
            type: 'file',
            filename,
            content: 'content stored in transcript',
            displayPath: 'example.txt',
            mtime: 1,
          }),
        ),
      ] as unknown as Message[];
      const ctx = createAttachmentContext(dir, 'session');

      restoreAttachmentTranscriptState(ctx, messages);
      const changes = await getChangedFiles(ctx);

      expect(ctx.readFileState.get(filename)?.content).toBe(
        'changed after resume',
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        type: 'edited_text_file',
        filename,
        content: 'changed after resume',
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['full', 'partial', 'orphan'] as const)(
    // 【補足】already_read_file（既読通知、古い抜粋のみ）は、既存の基準を格上げ・上書きしないこと:
    //   - full: 全文読みの基準（mtime 10）はそのまま
    //   - partial: 切り詰め（truncated）で部分読みの基準は部分読みのまま（全文に格上げしない）
    //   - orphan: 元の読み込みが履歴に無い場合だけ、通知の内容を部分読みとして登録する
    'does not upgrade or overwrite a %s baseline from an already-read notice',
    (kind) => {
      const original = createAttachmentMessage(
        new FileAttachment({
          type: 'file',
          filename: '/workspace/file.txt',
          displayPath: 'file.txt',
          content: 'observed',
          mtime: 10,
          truncated: kind === 'partial',
        }),
      );
      const notice = createAttachmentMessage(
        new AlreadyReadFileAttachment({
          type: 'already_read_file',
          filename: '/workspace/file.txt',
          displayPath: 'file.txt',
          content: 'old excerpt',
          mtime: 1,
        }),
      );
      const ctx = createAttachmentContext('/workspace');
      restoreAttachmentTranscriptState(
        ctx,
        (kind === 'orphan'
          ? [notice]
          : [original, notice]) as unknown as Message[],
      );
      for (const cache of [ctx.readFileState, ctx.fileReadState]) {
        expect(cache.get('/workspace/file.txt')).toMatchObject({
          content: kind === 'orphan' ? 'old excerpt' : 'observed',
          timestamp: kind === 'orphan' ? 1 : 10,
          isPartialView: kind !== 'full',
        });
      }
    },
  );

  // 【補足】attachment が null の壊れたメッセージがあっても例外を投げず、何も登録しないこと。
  it('ignores malformed attachment payloads from an existing transcript', () => {
    const malformed = {
      type: 'attachment',
      uuid: 'malformed-attachment',
      timestamp: new Date().toISOString(),
      attachment: null,
    } as unknown as Message;
    const ctx = createAttachmentContext('/workspace', 'session');

    expect(() =>
      restoreAttachmentTranscriptState(ctx, [malformed]),
    ).not.toThrow();
    expect(ctx.readFileState.size).toBe(0);
  });

  // 【補足】フック出力が長すぎて一時ファイルに退避（spill）されると、出力末尾にランダムな
  // 保存先パスが付く。指紋（重複判定用ハッシュ）を取る前にそのパスを正規化し、
  // 内容が同じなら同じ指紋になること。でないと同じ SessionStart 出力が毎回「新規」とみなされる。
  it('normalizes random hook spill paths before fingerprinting', () => {
    const first = sessionStartHookOutputFingerprint(
      'same output\nFull output saved to: /tmp/test-hook-output/first.txt]',
    );
    const second = sessionStartHookOutputFingerprint(
      'same output\nFull output saved to: /tmp/test-hook-output/second.txt]',
    );

    expect(first).toBe(second);
  });
});

// 【補足】添付を生成した後、それを履歴に入れずに捨てる経路（入力のキャンセル等）では、
// ジェネレーターが進めた「告知済み」状態も元に戻す必要がある。
// snapshotAttachmentDeltaState() はその時点の状態を保存し、ロールバック関数を返す。
describe('snapshotAttachmentDeltaState', () => {
  // 【補足】スナップショット後に、Set への追加・clear、Map の値変更、入れ子の Set への追加
  // （in-place な変更 = 同じオブジェクトの中身を書き換える）、新しいキーの追加、保留キューの null 化
  // を行っても、restore() ですべて元どおりになること。Set/Map を参照ではなくコピーで保存して
  // いないと、in-place な変更までスナップショットに反映されてしまい戻せない。
  it('restores every delta baseline, including in-place mutations', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    ctx.announcedLazyMcpTools.add('mcp__files__read');
    ctx.announcedMcpInstructionServers.add('files');
    ctx.announcedAgentTypes.add('explore');
    ctx.announcedAgentDescriptions = new Map([['explore', 'old']]);
    ctx.sentSkillNames.set('main', new Set(['skill-a']));
    ctx.sentSkillListingFingerprints = new Map([['main', 'fp-a']]);
    const queued = new DateChangeAttachment({
      type: 'date_change',
      newDate: '2026-10-17',
    });
    ctx.pendingPostCompactDeltaAttachments = [queued];

    const restore = snapshotAttachmentDeltaState(ctx);

    ctx.announcedLazyMcpTools.add('mcp__files__write');
    ctx.announcedMcpInstructionServers.clear();
    ctx.announcedAgentTypes.add('plan');
    ctx.announcedAgentDescriptions.set('explore', 'new');
    ctx.sentSkillNames.get('main')?.add('skill-b');
    ctx.sentSkillNames.set('sub', new Set(['skill-c']));
    ctx.sentSkillListingFingerprints.set('main', 'fp-b');
    ctx.pendingPostCompactDeltaAttachments = null;

    restore();

    expect([...ctx.announcedLazyMcpTools]).toEqual(['mcp__files__read']);
    expect([...ctx.announcedMcpInstructionServers]).toEqual(['files']);
    expect([...ctx.announcedAgentTypes]).toEqual(['explore']);
    expect([...ctx.announcedAgentDescriptions]).toEqual([['explore', 'old']]);
    expect([...ctx.sentSkillNames]).toEqual([['main', new Set(['skill-a'])]]);
    expect(ctx.pendingPostCompactDeltaAttachments).toEqual([queued]);
    expect([...ctx.sentSkillListingFingerprints]).toEqual([['main', 'fp-a']]);
  });

  // 【補足】保留キューが null（空）の状態を保存した場合、後で [] にされても null に戻ること。
  it('keeps an empty deferred queue empty', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    ctx.pendingPostCompactDeltaAttachments = null;
    const restore = snapshotAttachmentDeltaState(ctx);
    ctx.pendingPostCompactDeltaAttachments = [];
    restore();
    expect(ctx.pendingPostCompactDeltaAttachments).toBeNull();
  });
});

// 【補足】ツール呼び出し履歴（assistant の tool_use と user の tool_result の組）から
// ファイル既読状態（fileReadState）を再構築する処理のテスト群。
describe('tool file baseline history', () => {
  // 【補足】assistant の tool_use メッセージ（既定は file.txt を Read）を作るヘルパー。
  const call = (
    id: string,
    name = 'Read',
    input: Record<string, unknown> = { file_path: 'file.txt' },
  ): Message =>
    ({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name, input }] },
    }) as unknown as Message;
  // 【補足】tool_result を含む user メッセージを作るヘルパー。content はモデルに見えた出力
  // （行番号付き "1\t..."）、body は toolUseResult に記録された実際のファイル内容。
  const result = (
    id: string,
    content: string,
    body: string,
    timestamp = '2026-09-09T00:00:00.000Z',
  ): Message =>
    ({
      type: 'user',
      timestamp,
      message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
      toolUseResult: { file: { content: body } },
    }) as unknown as Message;
  // 【補足】ツール結果と添付が混在する場合、タイムスタンプではなく履歴に並んだ順で適用され、
  // 後に来たファイル添付の内容（'later'）が最終状態になること。
  it('restores successful tools and attachments in transcript order, not mixed timestamps', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    restoreAttachmentTranscriptState(ctx, [
      call('r'),
      result('r', '1\tfirst', 'first'),
      createAttachmentMessage(
        new FileAttachment({
          type: 'file',
          filename: '/workspace/file.txt',
          content: 'later',
          displayPath: 'file.txt',
          mtime: 1,
        }) as never,
      ) as unknown as Message,
    ]);
    expect(ctx.fileReadState.get('/workspace/file.txt')?.content).toBe('later');
  });
  // 【補足】モデルに見えた出力が実際の内容と一致しない（フックで差し替えられた）場合は
  // 部分読み・コンテキスト外として登録し、一致する場合は全文読み扱いにすること。
  // 内容の前後の空白も削らずに保持する（空白の違いで Edit の一致判定が狂わないように）。
  it('preserves spaces and refuses to claim replaced/truncated Read output as complete', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    restoreAttachmentTranscriptState(ctx, [
      call('r'),
      result('r', 'hook replaced output', '  original  '),
    ]);
    expect(ctx.fileReadState.get('/workspace/file.txt')).toMatchObject({
      content: '  original  ',
      isPartialView: true,
      contentNotInModelContext: true,
    });
    restoreAttachmentTranscriptState(ctx, [
      call('r'),
      result('r', '1\t  original  ', '  original  '),
    ]);
    expect(ctx.fileReadState.get('/workspace/file.txt')).toMatchObject({
      content: '  original  ',
      isPartialView: false,
    });
  });
  // 【補足】エラーになった Read（is_error: true）や、タイムスタンプが不正な結果からは
  // 既読状態を作らないこと（読めていないのに読んだことにしない）。
  // `Extract<Message, { type: 'user' }>` はユニオン型 Message から type が 'user' の型だけを取り出す TS の型操作。
  it('skips failures and illegal timestamps instead of fabricating a read', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    const failure = result('r', 'error', 'not read');
    const failedUser = failure as Extract<Message, { type: 'user' }>;
    const failedBlock = Array.isArray(failedUser.message.content)
      ? failedUser.message.content[0]
      : undefined;
    if (failedBlock?.type === 'tool_result') failedBlock.is_error = true;
    restoreAttachmentTranscriptState(ctx, [
      call('r'),
      failure,
      call('bad'),
      result('bad', '1\tbad', 'bad', 'invalid'),
    ]);
    expect(ctx.fileReadState.size).toBe(0);
  });
  // 【補足】toolUseResult が無い古い形式の履歴では、行番号付き出力から行番号を取り除いて
  // 内容を復元すること。その際、各行の前後の空白は削らない。
  it('restores legacy numbered results without trimming file whitespace', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    const legacy = result('r', '1\t  a\n2\tb  ', 'unused');
    delete (legacy as Extract<Message, { type: 'user' }>).toolUseResult;
    restoreAttachmentTranscriptState(ctx, [call('r'), legacy]);
    expect(ctx.fileReadState.get('/workspace/file.txt')?.content).toBe(
      '  a\nb  ',
    );
  });
  // 【補足】1 つの user メッセージに複数の Read 結果がある場合、toolUseResult の配列の位置で
  // 対応付けること（a → 'a'、b → 'b'）。
  it('pairs multiple structured Read results by position', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    const first = result('a', '1\ta', 'a');
    const user = first as Extract<Message, { type: 'user' }>;
    user.message.content = [
      { type: 'tool_result', tool_use_id: 'a', content: '1\ta' },
      { type: 'tool_result', tool_use_id: 'b', content: '1\tb' },
    ];
    user.toolUseResult = [
      { file: { content: 'a' } },
      { file: { content: 'b' } },
    ];
    restoreAttachmentTranscriptState(ctx, [
      call('a', 'Read', { file_path: 'a' }),
      call('b', 'Read', { file_path: 'b' }),
      first,
    ]);
    expect(ctx.fileReadState.get('/workspace/a')?.content).toBe('a');
    expect(ctx.fileReadState.get('/workspace/b')?.content).toBe('b');
  });
  // 【補足】当時の cwd（'/old'）でパスを解決すること。フックが読む対象を
  // 'actual.txt'（相対パス）に差し替えた場合も、現在の cwd（'/new'）ではなく当時の cwd で解決し、
  // 元々要求されたパス（requested.txt）は登録しないこと。
  it('resolves relative Read results using historical cwd, including hook targets', () => {
    const ctx = createAttachmentContext('/new', 'session');
    const request = call('r', 'Read', { file_path: '/old/requested.txt' });
    request.cwd = '/old';
    const response = result('r', '1\tactual', 'actual') as Extract<
      Message,
      { type: 'user' }
    >;
    response.cwd = '/old';
    response.toolUseResult = {
      file: { filePath: 'actual.txt', content: 'actual' },
    };
    restoreAttachmentTranscriptState(ctx, [request, response]);
    expect(ctx.fileReadState.get('/old/actual.txt')?.content).toBe('actual');
    expect(ctx.fileReadState.has('/new/actual.txt')).toBe(false);
    expect(ctx.fileReadState.has('/old/requested.txt')).toBe(false);
  });
  // 【補足】入力フックが Write の書き込み先と本文を書き換えた場合、モデルが指定した
  // 'original' ではなく実際の書き込み先 '/workspace/actual' と実際の本文 'hook text' を記録する。
  // モデルはその本文を見ていないので contentNotInModelContext: true になる。
  it('restores the actual Write target and body after an input hook rewrites them', () => {
    const ctx = createAttachmentContext('/workspace', 'session');
    const writeCall = call('w', 'Write', {
      file_path: 'original',
      content: 'model text',
    });
    const output = result('w', 'written', 'unused') as Extract<
      Message,
      { type: 'user' }
    >;
    output.toolUseResult = {
      filePath: '/workspace/actual',
      content: 'hook text',
    };
    restoreAttachmentTranscriptState(ctx, [writeCall, output]);
    expect(ctx.fileReadState.has('/workspace/original')).toBe(false);
    expect(ctx.fileReadState.get('/workspace/actual')).toMatchObject({
      content: 'hook text',
      contentNotInModelContext: true,
    });
  });
});
