/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createAttachmentMessage } from '../factory.js';
import { normalizeMessagesForAPI } from '../../protocol/provider/request-converter.js';
import {
  SessionContextAttachment,
  type SessionContextReason,
} from './session-context-attachment.js';

// 【補足】このファイルの役割: SessionContextAttachment（models/session-context-attachment.ts）
// の API 向け投影（projection）のテスト。この添付は「ユーザーのメールアドレス・接続中の
// プロジェクト・git の状態」などのセッション文脈を LLM に伝えるもので、セッション開始時に
// 送られ、途中で値が変わった（圧縮・アカウント変更など）ときは「以前の値を置き換える」旨の
// 文言付きで再送される。その文言・フィールド順・トランスクリプト往復を固定している。
//
// 【補足】text(): 添付を AttachmentMessage に包み（factory.ts の createAttachmentMessage）、
// 送信直前の変換（protocol/provider/request-converter.ts の normalizeMessagesForAPI）を
// 通した結果を JSON 文字列にして返すヘルパー。実際にプロバイダーへ渡る形で検証するため。
// `ConstructorParameters<typeof X>[0]` は「X のコンストラクタ第 1 引数の型」を取り出す TS の型操作。
const text = (
  data: ConstructorParameters<typeof SessionContextAttachment>[0],
) =>
  JSON.stringify(
    normalizeMessagesForAPI([
      createAttachmentMessage(new SessionContextAttachment(data)),
    ]),
  );

describe('session context change projection', () => {
  // 【補足】全フィールドがあるとき、前置きの定型文が付き、各見出しが
  // userEmail → attachedProject → gitStatus → perforceMode の固定順で並ぶこと。
  // 入力オブジェクトのキー順に依存しない安定した順序にしておくと、同じ内容なら
  // 毎回同じテキストになり、プロンプトキャッシュも効きやすい（【推測】）。
  it('renders a complete snapshot in stable field order', () => {
    const output = text({
      type: 'session_context',
      context: {
        perforceMode: 'Perforce workspace',
        gitStatus: 'Git snapshot',
        attachedProject: 'Project',
        userEmail: 'user@example.test',
      },
    });
    expect(output).toContain("As you answer the user's questions");
    expect(output.indexOf('# userEmail')).toBeLessThan(
      output.indexOf('# attachedProject'),
    );
    expect(output.indexOf('# attachedProject')).toBeLessThan(
      output.indexOf('# gitStatus'),
    );
    expect(output.indexOf('# gitStatus')).toBeLessThan(
      output.indexOf('# perforceMode'),
    );
  });

  // 【補足】再読み込みの理由（reason）ごとに、「セッション文脈は〜の後に再読み込みされた。
  // これらの値が以前の値を置き換える」という説明文が正しく生成されることを表形式で確認する。
  // LLM が「なぜ値が変わったのか」を理解できるようにするための文面。
  it.each([
    ['session_start', 'when this session started'],
    ['compaction', 'after the conversation was compacted'],
    ['policy_refresh', "after the organization's managed settings changed"],
    ['managed_folder_check', "after a check of this machine's managed folder"],
    ['directory_added', 'after a working directory was added'],
    ['settings_sync', 'after settings were synced onto this machine'],
    ['account_change', 'after the account changed'],
    ['hooks_invalidate', 'after a plugin had the context re-read'],
    ['policy_verdict', "after the organization's policy arrived"],
    ['project_reread', 'after an earlier read of the attached project failed'],
    ['memory_paused', 'after memory was paused for this session'],
    ['memory_resumed', 'after memory was resumed for this session'],
    ['auto_memory_off', 'after auto-memory was turned off for this session'],
    [
      'auto_memory_back_on',
      'after auto-memory was turned back on for this session',
    ],
  ] as const)('renders the %s refresh reason', (reason, description) => {
    const output = text({
      type: 'session_context',
      context: { gitStatus: 'Current values' },
      changed: true,
      reason,
    });
    expect(output).toContain(
      `The session context was re-read ${description}; these values replace the earlier ones:`,
    );
    expect(output).toContain('Current values');
  });

  // 【補足】reason が無い場合や、将来追加された未知の reason（古いコードで新しい
  // トランスクリプトを読むケースを想定）でも落ちず、汎用の「文脈が変わった」文言にフォールバックすること。
  it.each([undefined, 'future_reason' as SessionContextReason])(
    'uses a generic replacement notice for unavailable reason %s',
    (reason) => {
      expect(
        text({
          type: 'session_context',
          context: { attachedProject: 'New project' },
          changed: true,
          reason,
        }),
      ).toContain(
        'The session context has changed; these values replace the earlier ones:',
      );
    },
  );

  // 【補足】変更後の文脈が空（すべて取れなくなった）の場合、何も送らないと LLM は古い値を
  // 信じ続けてしまう。そこで「以前の値はもう適用されない」と明示的に告げることを確認する。
  // 一方、初回（changed なし）で空なら何も出力しない（'[]'）ことも併せて確認。
  it('announces an empty replacement instead of silently retaining old values', () => {
    expect(
      text({
        type: 'session_context',
        context: {},
        changed: true,
        reason: 'account_change',
      }),
    ).toContain(
      'The session context was re-read after the account changed; the values announced earlier (account, project, git status) no longer apply.',
    );
    expect(text({ type: 'session_context', context: {} })).toBe('[]');
  });

  // 【補足】JSON で保存→復元（セッション再開を模擬）しても changed と reason が失われず、
  // 復元後の API 向け出力が元と完全に一致することを確認する。
  it('round-trips changed and reason through transcript serialization', () => {
    const original = [
      createAttachmentMessage(
        new SessionContextAttachment({
          type: 'session_context',
          context: { gitStatus: 'Retained' },
          changed: true,
          reason: 'compaction',
        }),
      ),
    ];
    const restored = JSON.parse(JSON.stringify(original));
    expect(restored[0].attachment).toMatchObject({
      changed: true,
      reason: 'compaction',
    });
    expect(normalizeMessagesForAPI(restored)).toEqual(
      normalizeMessagesForAPI(original),
    );
  });
});
