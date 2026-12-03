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
import type {
  ActiveLeafEntry,
  Entry,
  TranscriptMessage,
} from '../../protocol/transcript/entry.js';
import { buildTranscriptIndex } from './index.js';
import { EntryScanner } from './scanner.js';

// 【補足】このファイルの役割: index.ts の buildTranscriptIndex（スキャン結果から transcript のインデックスを構築する関数）の単体テスト。
// EntryScanner（scanner.ts）でファイルを 1 行ずつ読み、その結果から以下を作る:
//   - entriesInFileOrder: 物理的な行の順のエントリ一覧
//   - messagesByUuid / orderByUuid / childrenByParentUuid / leafUuids: 会話グラフ（親子関係と末端）
//   - metadata: タイトル・現在の末端（active-leaf）・作業ディレクトリ移動・worktree 状態などの「最新値」への集約
//   - diagnostics: 重複 uuid・親の欠落・壊れた行などの診断情報
// TranscriptRepository（repository.ts）の loadIndex から使われ、resume や一覧表示の基礎になる。
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】ユーザーメッセージを作るヘルパー。
function user(
  uuid: string,
  parentUuid: string | null,
  content: string,
): TranscriptMessage {
  return {
    type: 'user',
    uuid,
    parentUuid,
    isSidechain: false,
    timestamp: '2026-07-10T00:00:00.000Z',
    cwd: '/workspace/project',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.0.0',
    message: { role: 'user', content },
  };
}

describe('buildTranscriptIndex', () => {
  // 【補足】1 つのファイルに様々なエントリを混ぜて書き、最後に壊れた行（'{'）を付け足して以下を一度に確認する:
  //   1. 物理順の一覧には正しいエントリがすべてその順で残る（壊れた行は除外）
  //   2. 同じ uuid が 2 回あれば後の行（duplicate）が勝ち、順番も後の位置（3）になる
  //   3. 親が見つからない message-3 も末端候補として残る
  //   4. custom-title や active-leaf は「ファイル上で後に書かれたもの」が最新値になる
  //      （lastActiveLeaf は timestamp が古いが、ファイル順で後なので採用される点に注意）
  //   5. 重複・親欠落・壊れた行が diagnostics に記録される
  it('preserves file order, uses the last duplicate UUID and reduces metadata', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-index-'));
    tempDirs.push(root);
    const filePath = path.join(root, 'session.jsonl');
    const first = user('message-1', null, 'first value');
    const duplicate = user('message-1', null, 'last value');
    const child = user('message-2', 'message-1', 'child');
    const broken = user('message-3', 'missing-parent', 'broken');
    const firstActiveLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: 'message-2',
      explicit: false,
      timestamp: 1_754_300_000_100,
    };
    const lastActiveLeaf: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: 'session-1',
      leafUuid: 'message-1',
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    const relocated: Entry = {
      type: 'relocated',
      sessionId: 'session-1',
      relocatedCwd: '/workspace/project-worktree',
    };
    const worktreeState: Entry = {
      type: 'worktree-state',
      sessionId: 'session-1',
      worktreeSession: {
        originalCwd: '/workspace/project',
        preEnterOriginalCwd: '/workspace/project',
        worktreePath: '/workspace/project-worktree',
        worktreeName: 'feature',
        worktreeBranch: 'worktree-feature',
        sessionId: 'session-1',
      },
    };
    const entries: Entry[] = [
      first,
      { type: 'custom-title', sessionId: 'session-1', customTitle: 'old' },
      firstActiveLeaf,
      duplicate,
      child,
      broken,
      { type: 'custom-title', sessionId: 'session-1', customTitle: 'new' },
      lastActiveLeaf,
      relocated,
      worktreeState,
    ];
    await fs.writeFile(
      filePath,
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n{\n`,
      'utf8',
    );

    const index = buildTranscriptIndex(await new EntryScanner().scan(filePath));

    expect(index.entriesInFileOrder.map((item) => item.entry)).toEqual(entries);
    expect(index.messagesByUuid.get('message-1')).toEqual(duplicate);
    expect(index.orderByUuid.get('message-1')).toBe(3);
    expect(index.childrenByParentUuid.get('message-1')).toEqual(['message-2']);
    expect(index.leafUuids).toEqual(new Set(['message-2', 'message-3']));
    expect(index.metadata.customTitles.get('session-1')).toBe('new');
    expect(index.metadata.activeLeaves.get('session-1')).toEqual(
      lastActiveLeaf,
    );
    expect(index.metadata.latestActiveLeaf).toEqual(lastActiveLeaf);
    expect(index.metadata.relocatedCwds.get('session-1')).toBe(
      '/workspace/project-worktree',
    );
    expect(index.metadata.worktreeSessions.get('session-1')).toEqual(
      worktreeState.worktreeSession,
    );
    expect(index.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'duplicate-uuid',
          uuid: 'message-1',
          orders: [0, 3],
          winningOrder: 3,
        }),
        expect.objectContaining({
          kind: 'broken-parent',
          uuid: 'message-3',
          parentUuid: 'missing-parent',
        }),
        expect.objectContaining({ kind: 'malformed' }),
      ]),
    );
  });
});
