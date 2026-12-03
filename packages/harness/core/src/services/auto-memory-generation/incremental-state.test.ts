/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ生成（auto memory: 会話から「覚えておくべきこと」を
// 抽出してメモリファイルに保存する機能）の「増分処理の状態」（./incremental-state.ts）のテスト。
// 増分処理では、前回どのメッセージまで処理したか（committed_message_uuid = カーソル）と
// 前回生成したメモリ内容を保存し、次回は新しいメッセージだけを処理対象にする。
// 状態は SessionStateStore（../session-state-store.ts、セッションごとの状態ファイル）に保存される。
// この状態は ./independent-model-incremental-agent.ts から読み書きされる。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Message } from '../../protocol/transcript/message.js';
import { SessionStateStore } from '../session-state-store.js';
import {
  AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY,
  commitAutoMemoryIncrementalState,
  getMessagesAfterCommittedCursor,
  loadAutoMemoryIncrementalState,
} from './incremental-state.js';

const tempDirs: string[] = [];

// 【補足】テスト中に作った一時ディレクトリを全部削除する。splice(0) は配列を空にしつつ中身を取り出す書き方。
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true })),
  );
});

describe('incremental memory state', () => {
  // 【補足】保存した状態を読み戻せること（往復の一致）に加え、状態ファイルの生 JSON を直接読んで:
  //   - 平文領域（data）には保存されていない
  //   - 暗号化領域（items）に保存されている
  //   - メモリ内容の文字列 'remember this' が平文で現れない
  // ことを確認する。メモリには個人的な情報が含まれ得るため、ディスク上で暗号化して保存する設計。
  it('persists only cursor and previous memory in an encrypted segment', async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'auto-memory-incremental-state-'),
    );
    tempDirs.push(tempDir);
    const store = new SessionStateStore({
      projectRoot: tempDir,
      sessionId: 'session-1',
      configHomeDir: tempDir,
    });

    await commitAutoMemoryIncrementalState(store, {
      committed_message_uuid: 'message-2',
      previous_generated_memories: [
        { filePath: '/memory/preference.md', content: 'remember this' },
      ],
    });

    expect(await loadAutoMemoryIncrementalState(store)).toEqual({
      committed_message_uuid: 'message-2',
      previous_generated_memories: [
        { filePath: '/memory/preference.md', content: 'remember this' },
      ],
    });
    const raw = JSON.parse(
      await fs.readFile(store.getSessionStatePath(), 'utf8'),
    ) as { data: Record<string, unknown>; items: Record<string, unknown> };
    expect(raw.data[AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY]).toBeUndefined();
    expect(raw.items[AUTO_MEMORY_INCREMENTAL_STATE_SEGMENT_KEY]).toBeDefined();
    expect(JSON.stringify(raw)).not.toContain('remember this');
  });

  // 【補足】カーソル（処理済みの最後のメッセージ UUID）より後ろのメッセージだけを返すこと。
  // カーソルが見つからない場合（会話の圧縮や履歴の書き換えで消えた等）は、取りこぼしを防ぐため全メッセージを返す。
  it('returns every raw lineage message after the committed UUID', () => {
    const messages = [
      { uuid: 'message-1', type: 'user' },
      { uuid: 'message-2', type: 'assistant' },
      { uuid: 'message-3', type: 'user' },
    ] as Message[];

    expect(getMessagesAfterCommittedCursor(messages, 'message-1')).toEqual([
      messages[1],
      messages[2],
    ]);
    expect(getMessagesAfterCommittedCursor(messages, 'missing')).toEqual(
      messages,
    );
  });
});
