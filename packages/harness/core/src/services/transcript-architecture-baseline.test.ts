/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { UserMessage } from '../protocol/transcript/message.js';
import { TranscriptStore } from './transcript/store.js';

// 【補足】このファイルの役割: 会話履歴（transcript）保存の「振る舞いの基準線（baseline）」を固定するテスト。
// transcript はセッションごとの JSONL ファイル（1 行 = 1 JSON エントリ）に会話メッセージを追記したもの。
// TranscriptStore（transcript/store.ts）はプロセス全体で 1 つ持つ書き込み管理の入口で、
// packages/harness/core/src/config/config.ts の getTranscriptStore() 経由で各所から使われる。
// 内部アーキテクチャを作り替えても外から見た挙動が変わらないことを保証するため、次の 3 点を検証する:
//   1. 同じファイルに対する独立した 2 つの writer ハンドルから同じ UUID を書いても 1 行にまとまる（重複排除）
//   2. close 済みの writer ハンドルへの追記は例外になり、ファイルにも書かれない
//   3. 既存ファイルの最終行に改行（LF）が無くても、追記前に補修して JSONL が壊れない
// 実ファイルシステム上の一時ディレクトリを使い、afterEach で削除する。

// 【補足】テストで作った一時ディレクトリの一覧。afterEach で splice(0)（配列を空にしつつ中身を取り出す）して全部消す。

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】一時ディレクトリを作り、その中の session.jsonl のパスを返す（ファイル自体はまだ作らない）。
async function createTempTranscriptPath(): Promise<string> {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'transcript-architecture-baseline-'),
  );
  tempDirs.push(dir);
  return path.join(dir, 'session.jsonl');
}

function makeUserMessage(uuid: string, content: string): UserMessage {
  return {
    type: 'user',
    uuid,
    timestamp: '2026-07-10T00:00:00.000Z',
    message: {
      role: 'user',
      content,
    },
  };
}

// 【補足】指定パスのセッション用 writer ハンドルを取得する。同じ store・同じパスで複数回呼ぶと、
// 内部の書き込み状態は共有され、ハンドル（参照）だけが増える（参照カウント方式）。
function createWriter(filePath: string, store: TranscriptStore) {
  return store.acquireSessionWriter({
    filePath,
    sessionId: 'session-baseline',
    cwd: '/workspace/project',
    entrypoint: 'cli',
    version: '1.0.0',
  });
}

// 【補足】JSONL ファイルを読み、空行を除いて 1 行ずつ JSON.parse した配列を返す検証用ヘルパー。
async function readJsonLines(filePath: string): Promise<unknown[]> {
  const content = await fs.readFile(filePath, 'utf8');
  return content
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

describe('transcript architecture behavior baseline', () => {
  // 【補足】UI と別経路など、同じセッションに複数の書き手がいても同じメッセージが二重記録されないことを確認する。
  // flushIntervalMs: 0 はバッファリングせず即時フラッシュさせる設定（テストを決定的にするため）。
  it('deduplicates one UUID across independent handles for the same session path', async () => {
    const filePath = await createTempTranscriptPath();
    const store = new TranscriptStore({ coordinatorOptions: { flushIntervalMs: 0 } });
    const firstWriter = await createWriter(filePath, store);
    const secondWriter = await createWriter(filePath, store);
    const sharedMessage = makeUserMessage(
      '00000000-0000-4000-8000-000000000001',
      'shared message',
    );

    await Promise.all([
      firstWriter.recordMessages([sharedMessage]),
      secondWriter.recordMessages([sharedMessage]),
    ]);
    await Promise.all([firstWriter.close(), secondWriter.close()]);

    const entries = (await readJsonLines(filePath)) as Array<{
      uuid?: string;
    }>;
    expect(
      entries.filter((entry) => entry.uuid === sharedMessage.uuid),
    ).toHaveLength(1);
    await store.close();
  });

  // 【補足】close 後の誤用を黙って受け付けると、書き込み失敗に気付けずデータが失われるため、明示的に例外にする。
  // recordMessages は同期的に throw する（Promise の reject ではない）ので expect(() => ...).toThrow で検証している。
  it('rejects append after the writer handle closes', async () => {
    const filePath = await createTempTranscriptPath();
    const store = new TranscriptStore({ coordinatorOptions: { flushIntervalMs: 0 } });
    const writer = await createWriter(filePath, store);

    await writer.recordMessages([
      makeUserMessage('00000000-0000-4000-8000-000000000002', 'before close'),
    ]);
    await writer.close();
    expect(() =>
      writer.recordMessages([
        makeUserMessage(
          '00000000-0000-4000-8000-000000000003',
          'after close',
        ),
      ]),
    ).toThrow('TranscriptWriterHandle is closed');

    const entries = (await readJsonLines(filePath)) as Array<{
      uuid?: string;
    }>;
    expect(entries.filter((entry) => entry.uuid !== undefined)).toHaveLength(1);
    await store.close();
  });

  // 【補足】クラッシュ等で最終行の末尾改行が欠けたファイルにそのまま追記すると、2 つの JSON が 1 行に連結され
  // 両方とも読めなくなる。追記前に改行を補うことで、既存エントリと新エントリの 2 件が読めることを確認する。
  it('repairs a valid final line without LF before appending', async () => {
    const filePath = await createTempTranscriptPath();
    const existing = {
      parentUuid: null,
      isSidechain: false,
      userType: 'external',
      cwd: '/workspace/project',
      sessionId: 'session-baseline',
      version: '1.0.0',
      ...makeUserMessage(
        '00000000-0000-4000-8000-000000000004',
        'existing entry',
      ),
    };
    await fs.writeFile(filePath, JSON.stringify(existing), 'utf8');

    const store = new TranscriptStore({ coordinatorOptions: { flushIntervalMs: 0 } });
    const writer = await createWriter(filePath, store);
    await writer.recordMessages([
      makeUserMessage('00000000-0000-4000-8000-000000000005', 'new entry'),
    ]);
    await writer.close();

    const entries = (await readJsonLines(filePath)) as Array<{ uuid?: string }>;
    expect(entries.filter((entry) => entry.uuid !== undefined)).toHaveLength(2);
    await store.close();
  });
});
