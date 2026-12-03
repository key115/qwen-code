/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionTranscriptWriterImpl（session-transcript-writer-impl.ts）の単体テスト。
// このクラスは 1 セッション分の transcript（会話記録）を、メッセージ・メタデータのエントリに変換して
// 追記チャネル（AppendChannelLease）へ流し込む書き込み役。ここではチャネルをモックに差し替え、
// 実ファイルを使わずに「どんなエントリがどの順で append されたか」だけを観察する。
// 実運用では DefaultSessionTranscriptStore.acquireWriter() の内部で生成される。
import { describe, expect, it, vi } from 'vitest';
import { SessionTranscriptWriterImpl } from './session-transcript-writer-impl.js';
import { buildMessage } from '../../../factory/message-factory.js';
import type { AppendChannelLease } from '../../../infra/writer/append-channel-lease.js';
import type { TranscriptEntry } from '../../../infra/entry/transcript-entry.js';

// 【補足】追記チャネルの偽物。append されたエントリを entries 配列に溜めるだけで、
// 読み出し系（readTail / readAll）は空バッファを返す＝「既存ファイルが空」の状態を表す。
// vi.fn() は呼び出し回数や引数を記録できるモック関数（Java の Mockito の mock に相当）。
function createMockLease(): AppendChannelLease & { entries: TranscriptEntry[] } {
  const entries: TranscriptEntry[] = [];
  return {
    filePath: '/tmp/s.jsonl',
    entries,
    append: vi.fn(async (e) => {
      entries.push(...e);
    }),
    barrier: vi.fn().mockResolvedValue(undefined),
    flush: vi.fn().mockResolvedValue(undefined),
    readTail: vi.fn().mockResolvedValue(Buffer.alloc(0)),
    readAll: vi.fn().mockResolvedValue(Buffer.alloc(0)),
    release: vi.fn().mockResolvedValue(undefined),
  };
}

describe('SessionTranscriptWriterImpl', () => {
  // 【補足】ユーザー・アシスタントのメッセージがそれぞれ type 'user' / 'assistant' のエントリになり、
  // sessionId・promptId が付き、アシスタントの parentUuid が直前のユーザーメッセージ（u1）を指すこと。
  it('records user and assistant messages as transcript entries', async () => {
    const lease = createMockLease();
    const writer = new SessionTranscriptWriterImpl({
      channel: lease,
      sessionId: 's1',
      cwd: '/project',
      entrypoint: 'cli',
    });

    await writer.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        promptId: 'p1',
        payload: { content: 'hello' },
      }),
      buildMessage({
        uuid: 'a1',
        role: 'assistant',
        promptId: 'p1',
        payload: { content: 'hi there' },
      }),
    ]);
    await writer.flush();

    const messageEntries = lease.entries.filter(
      (e) => e.type === 'user' || e.type === 'assistant',
    );
    expect(messageEntries).toHaveLength(2);
    expect(messageEntries[0]).toMatchObject({
      type: 'user',
      uuid: 'u1',
      sessionId: 's1',
      promptId: 'p1',
    });
    expect(messageEntries[1]).toMatchObject({
      type: 'assistant',
      uuid: 'a1',
      sessionId: 's1',
      promptId: 'p1',
      parentUuid: 'u1',
    });
  });

  // 【補足】タイトル・最後のプロンプト・タグ・ワークスペースのディレクトリといったメタデータも
  // エントリとして書かれること。last-prompt はアシスタント応答後に書き直されるため 1 件以上になりうる。
  // (e): e is {...} は型ガード（type predicate）で、filter 後の配列要素の型を絞り込む TypeScript の構文。
  it('writes metadata entries and refreshes them after assistant message', async () => {
    const lease = createMockLease();
    const writer = new SessionTranscriptWriterImpl({
      channel: lease,
      sessionId: 's1',
      cwd: '/project',
      entrypoint: 'cli',
    });

    await writer.recordCustomTitle('my title');
    await writer.recordLastPrompt('last prompt');
    await writer.recordTag('todo');
    await writer.recordWorkspaceDirectories(['/a', '/b']);
    await writer.recordMessages([
      buildMessage({
        uuid: 'u1',
        role: 'user',
        promptId: 'p1',
        payload: { content: 'hello' },
      }),
      buildMessage({
        uuid: 'a1',
        role: 'assistant',
        promptId: 'p1',
        payload: { content: 'ok' },
      }),
    ]);
    await writer.flush();

    const types = lease.entries.map((e) => e.type);
    expect(types).toContain('custom-title');
    expect(types).toContain('last-prompt');
    expect(types).toContain('tag');
    expect(types).toContain('workspace-directories');

    const lastPromptEntries = lease.entries.filter(
      (e): e is { type: 'last-prompt'; sessionId: string; lastPrompt: string } =>
        e.type === 'last-prompt',
    );
    expect(lastPromptEntries.length).toBeGreaterThanOrEqual(1);
  });

  // 【補足】同じ UUID のメッセージを再度記録しても 2 回目は書かれない（再送や再開時の二重記録防止）。
  it('deduplicates already recorded message uuids', async () => {
    const lease = createMockLease();
    const writer = new SessionTranscriptWriterImpl({
      channel: lease,
      sessionId: 's1',
      cwd: '/project',
      entrypoint: 'cli',
    });

    await writer.recordMessages([
      buildMessage({ uuid: 'u1', role: 'user', payload: { content: 'a' } }),
    ]);
    await writer.recordMessages([
      buildMessage({ uuid: 'u1', role: 'user', payload: { content: 'a' } }),
    ]);
    await writer.flush();

    const userEntries = lease.entries.filter((e) => e.type === 'user');
    expect(userEntries).toHaveLength(1);
  });

  // 【補足】writer を close するとチャネルのリースが release（返却）されること。
  // 返却しないとコーディネーター側でファイルの書き込み口が開きっぱなしになる。
  it('closes the channel on close', async () => {
    const lease = createMockLease();
    const writer = new SessionTranscriptWriterImpl({
      channel: lease,
      sessionId: 's1',
      cwd: '/project',
      entrypoint: 'cli',
    });

    await writer.close();
    expect(lease.release).toHaveBeenCalled();
  });
});
