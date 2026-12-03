/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { restoreAttachment } from './transcript-conversion.js';
import { normalizeAttachmentsForAPI } from './normalize.js';
import type { AttachmentMessage } from './types.js';

// 【補足】このファイルの役割: transcript-conversion.ts の restoreAttachment() が、
// 過去のバージョンで保存された「廃止済み（retired）」の添付種別をどう扱うかのテスト。
// 古いトランスクリプトからセッションを再開したとき、廃止済みの種別で例外になったり
// 意味不明なテキストが LLM に送られたりしないよう、黙って無視（undefined）する必要がある。
// 一方で、現役の種別は引き続き復元されることも確認する。
describe('retired transcript attachments', () => {
  it.each([
    'plan_mode_event',
    'output_token_usage',
    'deferred_tools_delta',
    'task_status',
    'diagnostics',
    'skill_discovery',
    'output_style',
    'budget_usd',
    'ultrathink_effort',
    'companion_intro',
    'async_hook_response',
    'teammate_shutdown_batch',
    'dynamic_skill',
    'command_permissions',
    'context_efficiency',
    'structured_output',
    'max_turns_reached',
    'bagel_console',
    'pen_mode_enter',
    'pen_mode_exit',
  // 【補足】↑ 列挙された廃止済み種別はいずれも復元結果が undefined（無視）になること。
  ])('ignores historical %s payloads during restoration', (type) => {
    expect(restoreAttachment({ type })).toBeUndefined();
  });

  // 【補足】廃止済みの添付（output_style）と現役の添付（critical_system_reminder）が混在した
  // 履歴を normalizeAttachmentsForAPI() に通すと、廃止済みは捨てられ、現役の分だけが
  // <system-reminder> として出力されること（廃止済みが後続の処理を巻き込んで壊さないこと）。
  // `as unknown as AttachmentMessage[]` は型チェックを意図的にすり抜ける二段キャストで、
  // 現在の型定義には存在しない古い形のデータを渡すために使っている。
  it('projects surviving context after a retired historical attachment', () => {
    const messages = [
      {
        type: 'attachment',
        uuid: 'old',
        timestamp: '2026-10-16T00:00:00.000Z',
        attachment: { type: 'output_style', style: 'retired style' },
      },
      {
        type: 'attachment',
        uuid: 'current',
        timestamp: '2026-10-16T00:00:01.000Z',
        attachment: { type: 'critical_system_reminder', content: 'continue' },
      },
    ] as unknown as AttachmentMessage[];

    expect(normalizeAttachmentsForAPI(messages)).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<system-reminder>\ncontinue\n</system-reminder>',
          },
        ],
      },
    ]);
  });

  it.each([
    { type: 'token_usage', used: 10, total: 100, remaining: 90 },
    { type: 'compaction_reminder' },
    {
      type: 'compact_file_reference',
      filename: '/large.txt',
      displayPath: 'large.txt',
    },
    { type: 'current_session_memory', snapshot: 'session summary' },
  // 【補足】↑ 名前が似ていたり古くからあったりするが現役の種別（トークン使用量・圧縮関連・
  // セッションメモリ）は復元され、プロバイダー向けメッセージを 1 件生成すること。
  // 誤って廃止扱いにすると、再開後に必要な文脈が LLM から消えてしまう。
  ])('retains provider context for $type', (payload) => {
    const attachment = restoreAttachment(payload);
    expect(attachment?.type).toBe(payload.type);
    expect(attachment?.toUserMessages()).toHaveLength(1);
  });
});
