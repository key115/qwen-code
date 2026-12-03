/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { createAttachmentContext } from './get-attachments.js';
import { restoreAttachment } from './transcript-conversion.js';
import { restoreAttachmentTranscriptState } from './transcript-state.js';
import { DateChangeAttachment } from './models/system-attachments.js';
import { getLazyMcpReminderAttachments } from './generators/mcp-lazy-generator.js';
import type { Message } from '../protocol/transcript/message.js';
import { sha1 } from '../utils/paths.js';

// 【補足】このファイルの役割: セッション再開（resume）・フォーク・巻き戻し（rewind）時に、
// トランスクリプト（保存済みの会話履歴）から添付コンテキスト（AttachmentToolUseContext）の
// 状態を復元する処理のテスト。対象は
//   - 各添付クラスの restoreAttachmentContext()（添付 1 件分の状態を ctx に反映）
//   - transcript-state.ts の restoreAttachmentTranscriptState()（履歴全体を先頭から再生）
// 復元される状態の例: ファイル既読状態（readFileState）、告知済みスキル名・MCP ツール名・
// エージェント種別、最後に見た日付など。これらが正しく戻らないと、再開後に
// 「同じ情報を二重に告知する」「変更の通知が漏れる」といった問題が起きる。
// 多くのテストを「プレーンな JSON データ（plain data）」と「クラスのインスタンス（instances）」の
// 両方の形で実行しているのは、ディスクから読んだ履歴とメモリ上の履歴の両方に対応するため。
describe('attachment context restoration', () => {
  const cwd = path.resolve('workspace');

  // 【補足】ファイル系の添付 5 種それぞれについて、restoreAttachmentContext() が readFileState に
  // 「タイムスタンプ 0・部分表示（isPartialView: true）」として登録すること。
  // タイムスタンプ 0 と部分表示扱いにするのは、履歴から復元した内容が現在のファイルと
  // 一致する保証がないため、Edit ツールなどが「読み込み済み」と誤信しないようにする【推測】。
  // image_file は内容（バイト列）を保持しない（want: ''）。fileReadState（ツール側の状態）は
  // 触らないことも確認する（そちらはツール呼び出し履歴から別途再構築される）。
  it.each([
    { type: 'file', content: 'text', want: 'text' },
    { type: 'already_read_file', content: 'excerpt', want: 'excerpt' },
    { type: 'edited_text_file', content: 'edited', want: 'edited' },
    { type: 'edited_image_file', content: 'changed', want: 'changed' },
    { type: 'image_file', content: 'image bytes', want: '' },
  ])(
    'restores $type file state independently of transcript replay',
    (fixture) => {
      const ctx = createAttachmentContext(cwd);
      const attachment = restoreAttachment({
        type: fixture.type,
        filename: 'a.txt',
        content: fixture.content,
        offset: 2,
      })!;

      attachment.restoreAttachmentContext(ctx);

      expect(ctx.readFileState.get(path.join(cwd, 'a.txt'))).toMatchObject({
        content: fixture.want,
        timestamp: 0,
        offset: 2,
        isPartialView: true,
      });
      expect(ctx.fileReadState.size).toBe(0);
    },
  );

  // 【補足】既に新しい状態（timestamp 20）がある場合、古い already_read_file 通知（mtime 1）で
  // 上書きしないこと。古い情報で新しい基準（baseline）を壊さないため。
  it('keeps an existing file baseline when restoring an already-read notice', () => {
    const ctx = createAttachmentContext(cwd);
    ctx.readFileState.set(path.join(cwd, 'a'), {
      content: 'current',
      timestamp: 20,
      offset: undefined,
      limit: undefined,
    });
    restoreAttachment({
      type: 'already_read_file',
      filename: 'a',
      content: 'old',
      mtime: 1,
    })!.restoreAttachmentContext(ctx, cwd);
    expect(ctx.readFileState.get(path.join(cwd, 'a'))).toEqual({
      content: 'current',
      timestamp: 20,
      offset: undefined,
      limit: undefined,
    });
  });

  // 【補足】スキル一覧の告知はエージェント（スコープ）ごとに記録される。'worker' の
  // 初回一覧 + 差分が積み上がり、その後「空の初回一覧」が来たら worker の記録が消え、
  // 他スコープ（'other'）の記録はそのまま残ること。
  it('restores scoped skill deltas and removes an empty initial listing', () => {
    const ctx = createAttachmentContext(cwd, 'worker');
    ctx.sentSkillNames.set('other', new Set(['keep']));
    for (const payload of [
      { names: ['old'], isInitial: true },
      { names: ['new'], isInitial: false },
    ]) {
      restoreAttachment({
        type: 'skill_listing',
        ...payload,
      })!.restoreAttachmentContext(ctx, cwd);
    }
    expect([...ctx.sentSkillNames.get('worker')!]).toEqual(['old', 'new']);
    restoreAttachment({
      type: 'skill_listing',
      names: [],
      isInitial: true,
    })!.restoreAttachmentContext(ctx, cwd);
    expect(ctx.sentSkillNames.has('worker')).toBe(false);
    expect([...ctx.sentSkillNames.get('other')!]).toEqual(['keep']);
  });

  // 【補足】スコープ指定が無ければ 'main' 扱いになり、names を持たない古い形式のデータでも
  // 例外にならず無視されること（後方互換）。
  it('defaults the skill scope to main and tolerates legacy missing names', () => {
    const ctx = createAttachmentContext(cwd);
    restoreAttachment({
      type: 'skill_listing',
      names: ['review'],
    })!.restoreAttachmentContext(ctx, cwd);
    restoreAttachment({ type: 'skill_listing' })!.restoreAttachmentContext(
      ctx,
      cwd,
    );
    expect([...ctx.sentSkillNames.get('main')!]).toEqual(['review']);
  });

  it.each(['plain data', 'instances'] as const)(
    // 【補足】遅延ロード MCP ツールの告知状態の復元。
    // 手順:
    //   1. 古いカタログ → 新しいカタログ（isInitial: true で基準をリセット）→ 差分（追加/削除）を再生
    //      → 告知済みは read と search になる（write は削除済み、old は新カタログでリセット）
    //   2. 現在のツール一覧と告知済みが一致するので、新たなリマインダーは出ない（カタログの重複告知なし）
    //   3. 古いリマインダーだけの履歴に巻き戻すと、告知済みが空になり、カタログ全体を 1 回送り直す
    'restores lazy MCP full/delta baselines from %s without repeating the catalog',
    (form) => {
      const ctx = createAttachmentContext(cwd, 'worker');
      const payloads = [
        {
          type: 'mcp_lazy_tools_delta',
          content: 'stale catalog',
          isInitial: true,
          addedNames: ['mcp__old__read'],
          removedNames: [],
        },
        {
          type: 'mcp_lazy_tools_delta',
          content: 'current catalog',
          isInitial: true,
          addedNames: ['mcp__repo__read', 'mcp__repo__write'],
          removedNames: [],
        },
        {
          type: 'mcp_lazy_tools_delta',
          content: 'current delta',
          isInitial: false,
          addedNames: ['mcp__repo__search'],
          removedNames: ['mcp__repo__write'],
        },
        // Old server-only reminders cannot overwrite a newer tool baseline.
        // 日本語
        // サーバー名だけを持つ古いリマインダーは、より新しいツールの基準（baseline）を上書きできない。
        { type: 'critical_system_reminder', serverNames: ['old'] },
      ];
      const messages = payloads.map((payload) => ({
        type: 'attachment',
        attachment:
          form === 'plain data' ? payload : restoreAttachment(payload),
      })) as unknown as Message[];

      restoreAttachmentTranscriptState(ctx, messages);

      expect([...ctx.announcedLazyMcpTools].sort()).toEqual([
        'mcp__repo__read',
        'mcp__repo__search',
      ]);
      const external = {
        mcpClientManager: {
          getConnectedServerInstructions: () => [],
          getLazyMcpServerSnapshot: () => [
            {
              serverName: 'repo',
              toolNames: ['mcp__repo__read', 'mcp__repo__search'],
            },
          ],
        },
      };
      expect(getLazyMcpReminderAttachments(ctx, external)).toEqual([]);

      // Rewind to history containing only an old reminder: send one full catalog.
      // 日本語
      // 古いリマインダーだけを含む履歴まで巻き戻す: カタログ全体を 1 回だけ送る。
      restoreAttachmentTranscriptState(ctx, messages.slice(-1));
      expect(getLazyMcpReminderAttachments(ctx, external)[0].isInitial).toBe(
        true,
      );
      expect(getLazyMcpReminderAttachments(ctx, external)).toEqual([]);
    },
  );

  // 【補足】添付インスタンスの restoreAttachmentContext() を直接呼んでも同じく復元されること。
  // isInitial: true で既存の告知済み（stale）が捨てられ、配列内の null や 42 といった
  // 不正な要素は読み飛ばされ、removedNames: null も許容されること（壊れた履歴への耐性）。
  it('restores lazy MCP deltas through the attachment instance itself', () => {
    const ctx = createAttachmentContext(cwd);
    ctx.announcedLazyMcpTools.add('mcp__stale__read');
    restoreAttachment({
      type: 'mcp_lazy_tools_delta',
      isInitial: true,
      addedNames: ['mcp__repo__read', null],
      removedNames: null,
    })!.restoreAttachmentContext(ctx);
    restoreAttachment({
      type: 'mcp_lazy_tools_delta',
      addedNames: ['mcp__repo__search', 42],
      removedNames: ['mcp__repo__read'],
    })!.restoreAttachmentContext(ctx);
    expect([...ctx.announcedLazyMcpTools]).toEqual(['mcp__repo__search']);
  });

  // 【補足】復元すべき状態を持たない添付（current_session_memory）は、基底クラスの
  // 何もしない実装を継承しており、ctx に何も変化を起こさないこと。
  it('inherits a no-op for attachments without restorable context', () => {
    const ctx = createAttachmentContext(cwd);
    restoreAttachment({
      type: 'current_session_memory',
      snapshot: 'summary',
    })!.restoreAttachmentContext(ctx, cwd);
    expect(ctx.readFileState.size).toBe(0);
    expect(ctx.sentSkillNames.size).toBe(0);
  });

  it.each(['plain data', 'instances'] as const)(
    // 【補足】履歴再生時の作業ディレクトリ（cwd）と順序の扱い。
    //   - 添付メッセージに記録された当時の cwd（historicalCwd）で相対パス 'a' を解決すること
    //     （現在の cwd で解決すると別ファイルになってしまう）
    //   - 添付（readFileState）とツール結果（Write ツールで書いた内容 → fileReadState）を
    //     それぞれ正しい状態キャッシュへ反映すること
    'replays %s with historical cwd and preserves tool-result ordering',
    (form) => {
      const ctx = createAttachmentContext(cwd);
      const historicalCwd = path.join(cwd, 'previous');
      const filename = path.join(historicalCwd, 'a');
      const data = {
        type: 'file',
        filename: 'a',
        content: 'attachment',
        mtime: 1,
      };
      const attachment =
        form === 'plain data' ? data : restoreAttachment(data)!;
      const messages = [
        { type: 'attachment', cwd: historicalCwd, attachment },
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'write',
                name: 'Write',
                input: { file_path: filename, content: 'written' },
              },
            ],
          },
        },
        {
          type: 'user',
          timestamp: '2026-10-16T00:00:00Z',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'write', content: 'ok' },
            ],
          },
        },
      ] as unknown as Message[];

      restoreAttachmentTranscriptState(ctx, messages);

      expect(ctx.readFileState.get(filename)?.content).toBe('attachment');
      expect(ctx.fileReadState.get(filename)?.content).toBe('written');
      expect(ctx.readFileState.has(path.join(cwd, 'a'))).toBe(false);
    },
  );

  // 【補足】古い形式・壊れた要素・未知の種別を含むプレーンなデータを再生しても例外にならず、
  // 正しい値だけが時系列順に反映されることをまとめて確認する。例:
  //   - mcp_instructions_delta: 42 や null は無視、'docs' は後の差分で削除 → ['repo']
  //   - agent_listing_delta: isInitial: true で古い 'old' がリセット → ['current']
  //   - relevant_memories: filePath が文字列の要素だけ採用 → ['AGENTS.md']
  //   - date_change: 数値の newDate は無視
  //   - hook_success（旧形式のフック出力）: SessionStart 系で空白でないものだけ指紋（sha1）を記録
  //   - unknown_plugin_attachment や null は無視
  it('keeps legacy validation and ordered deltas when replaying plain data', () => {
    const ctx = createAttachmentContext(cwd);
    const payloads = [
      {
        type: 'mcp_instructions_delta',
        addedNames: ['repo', 42, 'docs'],
        removedNames: null,
      },
      { type: 'mcp_instructions_delta', removedNames: ['docs'] },
      { type: 'agent_listing_delta', addedTypes: ['old'] },
      {
        type: 'agent_listing_delta',
        isInitial: true,
        addedTypes: ['current', null],
      },
      { type: 'critical_system_reminder', serverNames: ['old'] },
      { type: 'critical_system_reminder', serverNames: [123, 'repo'] },
      { type: 'critical_system_reminder' },
      {
        type: 'relevant_memories',
        files: [null, 42, {}, { filePath: 3 }, { filePath: 'AGENTS.md' }],
      },
      { type: 'date_change', newDate: '2026-10-16' },
      { type: 'date_change', newDate: 42 },
      { type: 'team_context', agents: [] },
      { type: 'team_context', agents: null },
      { type: 'hook_output', hookEventName: 'SessionStart', output: 'ready' },
      { type: 'hook_success', hookEvent: 'session_start', content: 'ready' },
      { type: 'hook_success', hookEvent: 'PostToolUse', content: 'ignored' },
      { type: 'hook_success', hookEvent: 'SessionStart', content: '  ' },
      { type: 'unknown_plugin_attachment', newDate: 'ignored' },
      null,
    ];
    restoreAttachmentTranscriptState(
      ctx,
      payloads.map((attachment) => ({
        type: 'attachment',
        attachment,
      })) as unknown as Message[],
    );
    expect([...ctx.announcedMcpInstructionServers]).toEqual(['repo']);
    expect([...ctx.announcedAgentTypes]).toEqual(['current']);
    expect([...ctx.announcedLazyMcpTools]).toEqual([]);
    expect([...ctx.loadedNestedMemoryPaths]).toEqual(['AGENTS.md']);
    expect(ctx.lastDateSeen).toBe('2026-10-16');
    expect(ctx.lastSubagentHash).toBe(sha1('[]'));
    expect([...ctx.seenSessionStartHookOutputs]).toEqual([sha1('ready')]);
  });

  // 【補足】空の履歴で再生すると、履歴から再構築される状態はすべてリセットされる一方、
  // 次のものは保持されること:
  //   - readFileState（添付側のファイルキャッシュ。現在のファイル内容に基づくので有効なまま）
  //   - sentSkillListingFingerprints（スキル一覧の指紋キャッシュ）
  //   - pendingHookOutputs（まだ送っていないフック出力のキュー。同一インスタンスのまま）
  // 何をリセットし何を残すかを固定し、再開時に古い状態が混ざることも、必要な状態が消えることも防ぐ。
  it('resets replayed state while preserving the existing attachment cache and pending hook queue', () => {
    const ctx = createAttachmentContext(cwd);
    const file = path.join(cwd, 'cached');
    const state = {
      content: 'cached',
      timestamp: 1,
      offset: undefined,
      limit: undefined,
    };
    ctx.fileReadState.set(file, state);
    ctx.readFileState.set(file, state);
    ctx.sentSkillNames.set('main', new Set(['old']));
    ctx.sentSkillListingFingerprints = new Map([['main', 'keep']]);
    ctx.announcedMcpInstructionServers.add('old');
    ctx.announcedAgentTypes.add('old');
    ctx.announcedAgentDescriptions?.set('old', 'description');
    ctx.announcedLazyMcpTools.add('mcp__old__read');
    ctx.loadedNestedMemoryPaths.add('old');
    ctx.seenSessionStartHookOutputs.add('old');
    ctx.lastDateSeen = 'old';
    ctx.lastSubagentHash = 'old';
    ctx.postCompactCandidates = [];
    const pending = ctx.pendingHookOutputs;

    restoreAttachmentTranscriptState(ctx, []);

    expect(ctx.fileReadState.size).toBe(0);
    expect(ctx.readFileState.get(file)?.content).toBe('cached');
    expect(ctx.sentSkillNames.size).toBe(0);
    expect(ctx.sentSkillListingFingerprints.get('main')).toBe('keep');
    expect(ctx.announcedMcpInstructionServers.size).toBe(0);
    expect(ctx.announcedAgentTypes.size).toBe(0);
    expect(ctx.announcedAgentDescriptions?.size).toBe(0);
    expect(ctx.announcedLazyMcpTools.size).toBe(0);
    expect(ctx.loadedNestedMemoryPaths.size).toBe(0);
    expect(ctx.seenSessionStartHookOutputs.size).toBe(0);
    expect(ctx.lastDateSeen).toBeUndefined();
    expect(ctx.lastSubagentHash).toBeUndefined();
    expect(ctx.postCompactCandidates).toBeNull();
    expect(ctx.pendingHookOutputs).toBe(pending);
  });

  // 【補足】履歴に添付クラスのインスタンスがそのまま入っている場合は、そのインスタンス自身の
  // restoreAttachmentContext()（ここではサブクラスでオーバーライドしたもの）が使われること。
  // `override` は TS で「親クラスのメソッドを上書きしている」ことを明示するキーワード
  // （Java の @Override に相当）。
  it('replays the behavior of an existing attachment instance', () => {
    class CustomDateAttachment extends DateChangeAttachment {
      override restoreAttachmentContext(
        ctx: ReturnType<typeof createAttachmentContext>,
      ): void {
        ctx.lastDateSeen = `restored:${this.newDate}`;
      }
    }
    const attachment = new CustomDateAttachment({
      type: 'date_change',
      newDate: '2026-10-16',
    });
    const ctx = createAttachmentContext(cwd);
    restoreAttachmentTranscriptState(ctx, [
      { type: 'attachment', attachment },
    ] as unknown as Message[]);
    expect(ctx.lastDateSeen).toBe('restored:2026-10-16');
  });

  // 【補足】セキュリティ寄りの確認: 保存データに 'restoreAttachmentContext' という同名フィールドが
  // 紛れ込んでいても、復元時にメソッドが文字列で上書きされず、正規の処理が動くこと。
  // また toTranscript() や JSON 化の結果に余計なフィールド（メソッドや不正フィールド）が
  // 含まれないこと。信頼できない永続データでオブジェクトの振る舞いを書き換えられないようにする。
  it('does not persist behavior or let historical data replace it', () => {
    const attachment = restoreAttachment({
      type: 'date_change',
      newDate: '2026-10-16',
      restoreAttachmentContext: 'untrusted persisted field',
    })!;
    const ctx = createAttachmentContext(cwd);
    attachment.restoreAttachmentContext(ctx, cwd);
    expect(ctx.lastDateSeen).toBe('2026-10-16');
    expect(attachment.toTranscript()).toEqual({
      type: 'date_change',
      newDate: '2026-10-16',
    });
    expect(JSON.parse(JSON.stringify(attachment))).toEqual({
      type: 'date_change',
      newDate: '2026-10-16',
    });
  });
});
