/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranscriptRepository } from './repository.js';
import { beginResumeRead } from './resume-read-budget.js';
import { createTestTranscriptWriter } from './testing/fixtures.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】このファイルの役割: 過去のバージョンが書いた（形の古い・一部壊れた）transcript を読むときの互換性テスト。
// 対象は TranscriptRepository（repository.ts）の readForResume（セッション再開用の読み取り）と
// resolveBoundedSession / loadBoundedIndex（有界読み取り）。共通する方針:
//   - 現在の会話チェーン上に無い分岐の不正データは無視してよい（ただしグラフ上の uuid は保持する）
//   - 古い形式（content が文字列など）は読み取り結果の投影（projection）でだけ正規化し、ファイルは書き換えない
//   - 現在のチェーン上に読めないデータがあれば、黙って捨てずに RESUME_READ_UNSAFE エラーで止める
//   - どのテストでも元ファイルが変更されていない（読み取りに副作用が無い）ことを確認する
//
// 【補足】ログ出力をモックに差し替え、警告ログが出たかを検証できるようにする（実際のログファイルにも書かせない）。
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

// 【補足】以下はテスト共通の固定データ。user → assistant の 2 メッセージと、assistant を現在の末端とする active-leaf マーカー。
const directories: string[] = [];
const sessionId = 'legacy-session';
const repository = new TranscriptRepository();
const fields = {
  sessionId,
  timestamp: '2026-01-01T00:00:00.000Z',
  isSidechain: false,
};
const user = {
  ...fields,
  type: 'user',
  uuid: 'user',
  parentUuid: null,
  message: { role: 'user', content: 'question' },
};
const assistant = {
  ...fields,
  type: 'assistant',
  uuid: 'assistant',
  parentUuid: 'user',
  message: {
    id: 'answer-id',
    role: 'assistant',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'answer' }],
  },
};
const marker = {
  type: 'active-leaf',
  sessionId,
  leafUuid: 'assistant',
  explicit: true,
  timestamp: 1,
};

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

// 【補足】エントリ配列を一時ディレクトリの JSONL ファイルに書き、そのパスを返す。
async function fixture(entries: readonly unknown[]) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'transcript-compatibility-'),
  );
  directories.push(directory);
  const filePath = path.join(directory, `${sessionId}.jsonl`);
  await fs.writeFile(
    filePath,
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  );
  return filePath;
}

// 【補足】readForResume を呼ぶヘルパー。読み取り許可（beginResumeRead）を取得し、終わったら finally で必ず解放する。
// resumeSessionAt を指定すると、その uuid の時点から再開する。
async function resume(filePath: string, resumeSessionAt?: string) {
  const attempt = await beginResumeRead();
  try {
    return await repository.readForResume(filePath, {
      sessionId,
      attempt,
      resumeSessionAt,
    });
  } finally {
    attempt.finish();
  }
}

describe('historical transcript read compatibility', () => {
  it.each(['resume', 'bounded'] as const)(
    // 【補足】'resume' と 'bounded' の 2 つの読み取り経路で同じ検証を行う（as const で文字列リテラル型に固定）。
    // 親が null の非アクティブな分岐に content が null などの不正メッセージを置いても、現在のチェーン（user → assistant）は読める。
    // 一方で完全インデックスには不正メッセージの uuid も残る（グラフの同一性を失わない）。
    '%s ignores invalid content on inactive branches without losing graph identities',
    async (mode) => {
      const filePath = await fixture([
        user,
        assistant,
        {
          ...assistant,
          uuid: 'inactive-assistant',
          parentUuid: null,
          message: { ...assistant.message, id: 'inactive-id', content: null },
        },
        {
          ...user,
          uuid: 'inactive-user',
          parentUuid: null,
          message: { role: 'user', content: [null] },
        },
        {
          ...fields,
          type: 'system',
          uuid: 'inactive-system',
          parentUuid: null,
          subtype: 'informational',
          content: null,
        },
        marker,
      ]);
      const original = await fs.readFile(filePath, 'utf8');
      const result =
        mode === 'resume'
          ? await resume(filePath)
          : await repository.resolveBoundedSession(filePath, { sessionId });
      expect(result?.chain.map((entry) => entry.uuid)).toEqual([
        'user',
        'assistant',
      ]);
      const index = await repository.loadBoundedIndex(filePath);
      expect(index?.messagesByUuid.has('inactive-assistant')).toBe(true);
      expect(await fs.readFile(filePath, 'utf8')).toBe(original);
    },
  );

  // 【補足】古い形式（assistant の content が配列でなく文字列）の場合、再開結果の messages では
  // [{ type: 'text', ... }] 形式に正規化されるが、chain（生データ）は元のまま。
  // その後 writer で追記すると、元ファイルの内容はそのまま（startsWith(original)）で、新メッセージの親が 'assistant' になり、
  // 再度 resume すると 3 件のチェーンになることを確認する。
  it('normalizes legacy assistant text only in the projection and can append after recovery', async () => {
    const legacy = {
      ...assistant,
      message: { ...assistant.message, content: 'legacy answer' },
    };
    const filePath = await fixture([user, legacy, marker]);
    const original = await fs.readFile(filePath, 'utf8');
    const result = await resume(filePath);
    expect(result?.messages.at(-1)).toMatchObject({
      message: { content: [{ type: 'text', text: 'legacy answer' }] },
    });
    expect(result?.chain.at(-1)).toEqual(legacy);
    expect(result?.writerState.mainParentUuid).toBe('assistant');
    const { writer, store } = await createTestTranscriptWriter({
      filePath,
      sessionId,
      cwd: path.dirname(filePath),
      entrypoint: 'test',
    });
    const next = createUserMessage('continue');
    try {
      await writer.recordMessages([next], undefined, { immediate: true });
    } finally {
      await writer.close();
      await store.close();
    }
    const written = await fs.readFile(filePath, 'utf8');
    expect(written.startsWith(original)).toBe(true);
    const persisted = written
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(persisted.find((entry) => entry.uuid === next.uuid).parentUuid).toBe(
      'assistant',
    );
    expect((await resume(filePath))?.chain.map((entry) => entry.uuid)).toEqual([
      'user',
      'assistant',
      next.uuid,
    ]);
  });

  // 【補足】同じ uuid の行が複数あるときは、最後の行だけを有効とみなしてから中身を検査する。
  // 壊れた版の後に正しい版があれば読めるが、さらに後ろに壊れた版を追記すると（古い正しい版に戻らず）RESUME_READ_UNSAFE になる。
  it('uses the last UUID version before inspecting content and does not resurrect overwritten data', async () => {
    const broken = {
      ...assistant,
      message: { ...assistant.message, content: null },
    };
    const filePath = await fixture([user, broken, assistant, marker]);
    expect((await resume(filePath))?.chain).toEqual([user, assistant]);
    await fs.appendFile(filePath, JSON.stringify(broken) + '\n');
    await expect(resume(filePath)).rejects.toMatchObject({
      code: 'RESUME_READ_UNSAFE',
    });
  });

  // 【補足】file-history-snapshot（ファイル変更の巻き戻し用スナップショット）や content-replacement は任意の付加情報なので、
  // 不正なものはスキップして再開を続ける（警告ログを出す）。ただし最新のスナップショットが不正なとき、
  // それより古い正常なスナップショットを代わりに使うことはしない（古い状態への誤った巻き戻しを防ぐ）。
  // replacements 配列の中の null や {} だけを捨て、正しい要素は残すことも確認する。
  it('skips unusable optional snapshots and replacements without reviving stale snapshots', async () => {
    const replacement = {
      messageUuid: 'assistant',
      blockIndex: 0,
      originalType: 'text',
      stubContent: 'stub',
    };
    const filePath = await fixture([
      user,
      assistant,
      marker,
      {
        type: 'file-history-snapshot',
        messageId: 'assistant',
        isSnapshotUpdate: false,
        snapshot: { trackedFileBackups: {}, timestamp: '2026-01-01' },
      },
      // The latest invalid snapshot must not resurrect an older rollback state.
      // 最新のスナップショットが不正でも、それより古い巻き戻し状態を復活させてはならない。
      {
        type: 'file-history-snapshot',
        messageId: 'assistant',
        isSnapshotUpdate: true,
        snapshot: { trackedFileBackups: { 'file.txt': null } },
      },
      {
        type: 'content-replacement',
        sessionId,
        replacements: [null, {}, replacement],
      },
    ]);
    const original = await fs.readFile(filePath, 'utf8');
    const result = await resume(filePath);
    expect(result?.fileHistorySnapshots).toEqual([]);
    expect(result?.contentReplacements.get(sessionId)).toEqual([replacement]);
    expect(result?.chain.map((entry) => entry.uuid)).toEqual(['user', 'assistant']);
    expect(runLogger.warn).toHaveBeenCalledWith(
      'transcript.resume.invalid_file_snapshot_skipped',
      { messageId: 'assistant' },
    );
    expect(await fs.readFile(filePath, 'utf8')).toBe(original);
  });

  it.each([null, [null]])(
    // 【補足】現在のチェーン上の assistant の content が null や [null] の場合、メッセージを黙って落とさず、
    // どのメッセージのどのフィールドが不正か（'assistant assistant, message.content'）を含むエラーで止めることを確認する。
    'reports the selected invalid content precisely without silently losing a message: %j',
    async (content) => {
      const filePath = await fixture([
        user,
        { ...assistant, message: { ...assistant.message, content } },
        marker,
      ]);
      const original = await fs.readFile(filePath, 'utf8');
      await expect(resume(filePath)).rejects.toMatchObject({
        code: 'RESUME_READ_UNSAFE',
        message: expect.stringContaining(
          'assistant assistant, message.content',
        ),
      });
      expect(await fs.readFile(filePath, 'utf8')).toBe(original);
    },
  );

  // 【補足】resumeSessionAt で 'user' の時点から再開する場合、その先にある壊れた assistant は投影対象外なのでエラーにならない。
  // 書き込み状態の親（mainParentUuid）も 'user' になる。存在しない uuid を指定すると RESUME_READ_UNSAFE。
  it('selects a historical resume point before projecting malformed future messages', async () => {
    const filePath = await fixture([
      user,
      { ...assistant, message: { ...assistant.message, content: null } },
      marker,
    ]);
    const result = await resume(filePath, 'user');
    expect(result?.chain.map((entry) => entry.uuid)).toEqual(['user']);
    expect(result?.writerState.mainParentUuid).toBe('user');
    await expect(resume(filePath, 'missing')).rejects.toMatchObject({
      code: 'RESUME_READ_UNSAFE',
    });
  });

});
