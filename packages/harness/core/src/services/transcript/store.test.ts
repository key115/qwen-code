/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ActiveLeafEntry,
  TranscriptMessage,
} from '../../protocol/transcript/entry.js';
import type {
  AssistantMessage,
  SystemMessage,
  UserMessage,
} from '../../protocol/transcript/message.js';
import {
  TranscriptStore,
  type AcquireSessionWriterOptions,
  type SessionWriterStateSource,
} from './store.js';
import {
  TranscriptRepository,
  createBoundedResumeReadState,
} from './repository.js';
import {
  beginResumeRead,
  type ResumeReadAttempt,
} from './resume-read-budget.js';
import { SessionTranscriptWriter } from './session-writer.js';
import { EntryScanner } from './scanner.js';
import {
  createSessionResumeWriterBinding,
  type SessionResumeData,
} from '../sessionResumeData.js';

// 【補足】このファイルの役割: transcript/store.ts の TranscriptStore（セッション履歴 JSONL ファイルへの
// 書き込み担当 Writer を、ファイルパスごとに 1 つだけ共有・管理するクラス）の単体テスト。
// 主に次の観点を、OS の一時ディレクトリに実ファイルを作って検証する:
//   1. 再開（resume）時に、既に読み込んだ履歴を再利用して二重スキャンを避けられるか
//   2. 「冷恢復（cold resume）」= ディスクから読み直す再開が、稼働中の Writer と衝突したとき安全に拒否されるか
//   3. 再開途中でファイルが変化した場合、中途半端な状態を公開（commit）しないか
//   4. 会話の巻き戻し（rewind）・アクティブリーフ（active leaf）・worktree 情報が再起動後も保たれるか
// 関連: transcript/repository.ts（読み込み）、session-writer.ts（追記）、resume-read-budget.ts
// （同時に走る再開読み込みを 1 件に制限する入場制御）、../sessionResumeData.ts（再開データと Writer の紐付け）。
// 【補足】node:fs/promises の stat だけを vi.fn でラップし、本物の動作を保ったまま
// 特定テストで戻り値を差し替えられるようにしている（Windows のデバイス ID 差異の再現用）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

// 【補足】テストごとに作った一時ディレクトリと再開読み込み試行（attempt）を記録しておき、
// afterEach で必ず後始末する。attempt を finish しないと、resume-read-budget のグローバルな
// 入場枠が埋まったままになり、次のテストの beginResumeRead() が待ち続けてしまう。
const tempDirs: string[] = [];
const resumeAttempts: ResumeReadAttempt[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const attempt of resumeAttempts.splice(0)) attempt.finish();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】以下はテスト用メッセージを組み立てるヘルパー。user/assistant は会話メッセージ、
// persisted は JSONL に保存される形（parentUuid や sessionId などのメタデータ付き）へ変換する。
// parentUuid は「直前のメッセージの uuid」を指し、履歴を木構造（分岐可能なチェーン）として表す。
function user(uuid: string, content: string): UserMessage {
  return {
    type: 'user',
    uuid,
    timestamp: '2026-07-10T00:00:00.000Z',
    message: { role: 'user', content },
  };
}

function assistant(uuid: string, content: string): AssistantMessage {
  return {
    type: 'assistant',
    uuid,
    timestamp: '2026-07-10T00:00:01.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: `provider-${uuid}`,

      model: 'test-model',
      content: [{ type: 'text', text: content }],
      stop_reason: 'end_turn',
    },
  };
}

function persisted(
  message: UserMessage | AssistantMessage,
  parentUuid: string | null,
): TranscriptMessage {
  return {
    ...message,
    parentUuid,
    isSidechain: false,
    cwd: '/workspace/project',
    sessionId: 'session-1',
    userType: 'external',
    version: '1.0.0',
  };
}

// 【補足】一時ディレクトリ内の session.jsonl を対象とする Writer 取得オプションを作る。
async function createOptions(): Promise<AcquireSessionWriterOptions> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-store-'));
  tempDirs.push(root);
  return {
    filePath: path.join(root, 'session.jsonl'),
    sessionId: 'session-1',
    cwd: '/workspace/project',
    entrypoint: 'cli',
    version: '1.0.0',
  };
}

// 【補足】「既存メッセージなし」を返すダミーの状態ソース。onLoad で呼ばれたことを検知したり、
// 例外を投げて「このソースは使われてはいけない」ことを検証したりする。
function emptyStateSource(onLoad?: () => void): SessionWriterStateSource {
  return {
    loadSessionWriterState: async () => {
      onLoad?.();
      return { messageUuids: [] };
    },
  };
}

// 【補足】指定エントリを JSONL に書き出し、通常の再開（resume）で得られるのと同じ
// SessionResumeData（メッセージ一覧 + 読み込み時点のファイル状態 transcriptReadState）を作る。
// transcriptReadState は「読んだときのファイルサイズ等」の記録で、Writer 取得時に
// ファイルが変わっていないか判定し、変わっていなければ再スキャンを省略するのに使われる。
async function createResumeFixture(
  entries: readonly TranscriptMessage[] = [
    persisted(user('first', 'first'), null),
  ],
) {
  const options = await createOptions();
  await fs.writeFile(
    options.filePath,
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  );
  const repository = new TranscriptRepository();
  const loaded = (await repository.resolveSession(options.filePath))!;
  const data: SessionResumeData = {
    sessionId: options.sessionId,
    sessionPath: options.filePath,
    messages: [...loaded.messages],
    transcriptReadState: repository.createResumeReadState(
      loaded,
      options.sessionId,
    ),
  };
  return { options, data };
}

// 【補足】再開読み込みの入場枠（同時に 1 件だけ）を取得し、後始末リストに登録する。
async function startAttempt(): Promise<ResumeReadAttempt> {
  const attempt = await beginResumeRead();
  resumeAttempts.push(attempt);
  return attempt;
}

// 【補足】冷恢復（cold resume: ディスクからの上限付き読み込みによる再開）用のフィクスチャ。
// readForResume は読み込み量の上限（budget）付きで履歴を読み、attempt を保持したままの
// SessionResumeData を返す。attempt を持つ再開は「明示的な冷恢復」として扱われる。
async function createColdResumeFixture() {
  const fixture = await createResumeFixture();
  const attempt = await startAttempt();
  const repository = new TranscriptRepository();
  const loaded = (await repository.readForResume(fixture.options.filePath, {
    sessionId: fixture.options.sessionId,
    attempt,
  }))!;
  const data: SessionResumeData = {
    ...fixture.data,
    messages: [...loaded.messages],
    transcriptReadState: createBoundedResumeReadState(loaded),
    resumeAttempt: attempt,
  };
  return { options: fixture.options, data, attempt };
}

// 【補足】既に稼働中で、再開時点より先までメッセージを書き進めた Writer がある状態で冷恢復を要求すると、
// 'conflict' で拒否されること。古いスナップショット（seed）の有無どちらでも、
// 再開データもファイル内容も書き換えずに拒否する必要がある（さもないと履歴が巻き戻って壊れる）。
// 一方、冷恢復の意図を持たない通常の再開なら稼働中 Writer を共有でき、parent も最新に続くことも確認する。
it.each([false, true])(
  'rejects cold reuse without touching an advanced writer (seed: %s)',
  async (hasSeed) => {
    const { options, data } = await createResumeFixture();
    const store = new TranscriptStore();
    const active = await store.acquireSessionWriter({
      ...options,
      resume: createSessionResumeWriterBinding(data, options.cwd),
    });
    await active.recordMessages([user('advanced', 'advanced')]);
    const attempt = await startAttempt();
    const before = await fs.readFile(options.filePath, 'utf8');
    try {
      await expect(
        store.acquireSessionWriter({
          ...options,
          coldResume: { attempt },
          ...(hasSeed
            ? { resume: createSessionResumeWriterBinding(data, options.cwd) }
            : {}),
        }),
      ).rejects.toMatchObject({ reason: 'conflict' });
      expect(data.messages.map(({ uuid }) => uuid)).toEqual(['first']);
      expect(await fs.readFile(options.filePath, 'utf8')).toBe(before);
      // 普通 fork/旧种子不带冷恢复意图，仍可复用活跃 Writer。
      // （訳）通常の fork や古い seed は冷恢復の意図を持たないので、稼働中の Writer をそのまま再利用できる。
      const reused = await store.acquireSessionWriter({
        ...options,
        resume: createSessionResumeWriterBinding(data, options.cwd),
      });
      await active.close();
      expect(reused.hasMessageUuid('advanced')).toBe(true);
      await reused.recordMessages([user('next', 'next')]);
      await reused.close();
      expect((await readMessageEntries(options.filePath)).at(-1)).toMatchObject(
        {
          uuid: 'next',
          parentUuid: 'advanced',
        },
      );
    } finally {
      attempt.finish();
      await active.close();
      await store.close();
    }
  },
);

// 【補足】別の Writer が初期化中（状態ソースの読み込み待ち）のときに冷恢復を要求すると、
// 初期化完了を待たずに即 'conflict' で拒否すること。待ってしまうと入場枠を握ったまま
// 長時間ブロックし、他の再開要求まで詰まるため。loadGate という Promise で初期化を意図的に止めている。
it('rejects cold acquisition during another writer initialization without waiting for it', async () => {
  const options = await createOptions();
  let releaseLoad!: () => void;
  let started!: () => void;
  const loading = new Promise<void>((resolve) => {
    started = resolve;
  });
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const store = new TranscriptStore({
    stateSource: {
      loadSessionWriterState: async () => {
        started();
        await loadGate;
        return { messageUuids: [] };
      },
    },
  });
  const opening = store.acquireSessionWriter(options);
  await loading;
  const attempt = await startAttempt();
  try {
    await expect(
      store.acquireSessionWriter({
        ...options,
        coldResume: { attempt },
      }),
    ).rejects.toMatchObject({ reason: 'conflict' });
    releaseLoad();
    const active = await opening;
    const reused = await store.acquireSessionWriter(options);
    await active.close();
    await reused.recordMessages([user('accepted', 'accepted')]);
    await reused.close();
    expect(await readMessageEntries(options.filePath)).toMatchObject([
      { uuid: 'accepted', parentUuid: null },
    ]);
  } finally {
    releaseLoad();
    attempt.finish();
    await store.close();
  }
});

// 【補足】既存 Writer が close 処理中のとき、冷恢復は close の完了を待ったり乗っ取ったりせず
// 'conflict' で拒否すること。close を prototype の spy で一時停止させて「close 中」の状態を作っている。
it('rejects cold acquisition while another writer closes without taking over its lifecycle', async () => {
  const options = await createOptions();
  const store = new TranscriptStore({ stateSource: emptyStateSource() });
  const active = await store.acquireSessionWriter(options);
  await active.recordMessages([user('first', 'first')]);
  let releaseClose!: () => void;
  let started!: () => void;
  const closing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const originalClose = SessionTranscriptWriter.prototype.close;
  const close = vi
    .spyOn(SessionTranscriptWriter.prototype, 'close')
    .mockImplementation(async function (this: SessionTranscriptWriter) {
      started();
      await closeGate;
      await originalClose.call(this);
    });
  const shutdown = active.close();
  await closing;
  const attempt = await startAttempt();
  try {
    await expect(
      store.acquireSessionWriter({
        ...options,
        coldResume: { attempt },
      }),
    ).rejects.toMatchObject({ reason: 'conflict' });
    releaseClose();
    await shutdown;
    close.mockRestore();
    const reopened = await store.acquireSessionWriter(options);
    await reopened.close();
  } finally {
    releaseClose();
    attempt.finish();
    await shutdown;
    close.mockRestore();
    await store.close();
  }
});

// 【補足】冷恢復で seed（事前読み込みデータ）が無い場合、通常の状態ソース（上限なしの全読み込み）ではなく、
// 上限付きの repository.readForResume で読むこと。巨大な履歴でメモリを使い果たさないための保証。
it('reads a missing cold seed through the bounded repository rather than the ordinary state source', async () => {
  const { options } = await createResumeFixture();
  const attempt = await startAttempt();
  const stateSource = emptyStateSource(() => {
    throw new Error('unbounded fallback');
  });
  const store = new TranscriptStore({ stateSource });
  const reads = vi.spyOn(store.repository(), 'readForResume');
  const fullReads = vi.spyOn(store.repository(), 'resolveSession');
  try {
    const writer = await store.acquireSessionWriter({
      ...options,
      coldResume: { attempt },
    });
    expect(writer.hasMessageUuid('first')).toBe(true);
    expect(fullReads).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledWith(
      await fs.realpath(options.filePath),
      expect.objectContaining({ attempt }),
    );
    await writer.close();
  } finally {
    attempt.finish();
    await store.close();
  }
});

// 【補足】読み込み直後にファイルが消えた場合、「空の履歴」として Writer を作ってしまわず
// 'snapshot' エラーで失敗し、ファイルも勝手に再作成しないこと。また Store 自身が取得した
// attempt を解放し、次の beginResumeRead() がすぐ入場できることも確認する。
it('does not turn a disappeared unseeded transcript into an empty writer and releases its owned attempt', async () => {
  const { options } = await createResumeFixture();
  const store = new TranscriptStore();
  const repository = store.repository();
  const originalRead = repository.readForResume.bind(repository);
  vi.spyOn(repository, 'readForResume').mockImplementation(async (...args) => {
    const result = await originalRead(...args);
    if (result) await fs.rm(options.filePath);
    return result;
  });
  try {
    await expect(store.acquireSessionWriter(options)).rejects.toMatchObject({
      reason: 'snapshot',
    });
    await expect(fs.access(options.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const nextAttempt = await startAttempt();
    nextAttempt.check();
    nextAttempt.finish();
  } finally {
    await store.close();
  }
});

// 【補足】seed 取得後にファイルへ追記され seed が古くなった場合、同じ attempt（入場枠）のまま読み直すこと。
// 枠を一度手放すと待機中の別 attempt が先に入ってしまうため、admitted が false のままであることを確認する。
// また読み直した結果は既存の messages 配列オブジェクトに反映され（同一参照）、次の書き込みの parent が
// 追記された 'concurrent' になることも確認する。
it('rereads an invalidated seed with the same admission while another attempt waits', async () => {
  const { options, data, attempt } = await createColdResumeFixture();
  await fs.appendFile(
    options.filePath,
    JSON.stringify(persisted(user('concurrent', 'concurrent'), 'first')) + '\n',
  );
  let admitted = false;
  const waiting = beginResumeRead().then((next) => {
    resumeAttempts.push(next);
    admitted = true;
    return next;
  });
  const store = new TranscriptStore();
  const reads = vi.spyOn(store.repository(), 'readForResume');
  try {
    const messages = data.messages;
    const writer = await store.acquireSessionWriter({
      ...options,
      coldResume: { attempt },
      resume: createSessionResumeWriterBinding(data, options.cwd),
    });
    expect(admitted).toBe(false);
    expect(data.messages).toBe(messages);
    expect(messages.map(({ uuid }) => uuid)).toEqual(['first', 'concurrent']);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledWith(
      await fs.realpath(options.filePath),
      expect.objectContaining({ attempt }),
    );
    attempt.finish();
    const nextAttempt = await waiting;
    nextAttempt.check();
    nextAttempt.finish();
    await writer.recordMessages([user('next', 'next')]);
    await writer.close();
    expect(
      (await readMessageEntries(options.filePath)).at(-1)?.parentUuid,
    ).toBe('concurrent');
  } finally {
    attempt.finish();
    (await waiting).finish();
    await store.close();
  }
});

// 【補足】読み直しの準備（onRefresh）後の最終スナップショット検証でファイルが再び変わっていた場合、
// 準備したデータを公開せず（messages・transcriptReadState は元のまま）'snapshot' で失敗すること。
// onRefresh 内でわざと改行を追記して検証失敗を起こしている。
it('fails final validation without publishing prepared data and releases a waiting attempt', async () => {
  const { options, data, attempt } = await createColdResumeFixture();
  await fs.appendFile(
    options.filePath,
    JSON.stringify(persisted(user('concurrent', 'concurrent'), 'first')) + '\n',
  );
  const messages = data.messages;
  const oldState = data.transcriptReadState;
  const binding = createSessionResumeWriterBinding(data, options.cwd)!;
  const waiting = beginResumeRead().then((next) => {
    resumeAttempts.push(next);
    return next;
  });
  const store = new TranscriptStore();
  const reads = vi.spyOn(store.repository(), 'readForResume');
  try {
    await expect(
      store.acquireSessionWriter({
        ...options,
        coldResume: { attempt },
        resume: {
          state: binding.state,
          onRefresh: async (fresh, state) => {
            const commit = await binding.onRefresh(fresh, state);
            await fs.appendFile(options.filePath, '\n');
            return commit;
          },
        },
      }),
    ).rejects.toMatchObject({ reason: 'snapshot' });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(data.messages).toBe(messages);
    expect(messages.map(({ uuid }) => uuid)).toEqual(['first']);
    expect(data.transcriptReadState).toBe(oldState);
    expect(await readMessageEntries(options.filePath)).toMatchObject([
      { uuid: 'first' },
      { uuid: 'concurrent' },
    ]);
    expect(
      (await fs.readFile(options.filePath, 'utf8')).trim().split('\n'),
    ).toHaveLength(2);
    attempt.finish();
    (await waiting).finish();
  } finally {
    attempt.finish();
    (await waiting).finish();
    await store.close();
  }
});

// 【補足】ファイルが未変更なら、再開時に読んだ結果を再利用し EntryScanner.scan（全行のデコード）を
// 一度も呼ばないこと。別のファイルハンドルで開いたままでも再利用できることも確認する。
// 既存 UUID と同じメッセージ 'first' を書いても重複追記されない（UUID 重複排除）ことも検証している。
it('reuses a resume read while the unchanged transcript stays open for reading', async () => {
  const { options, data } = await createResumeFixture();
  const reader = await fs.open(options.filePath, 'r');
  const originalContent = await reader.readFile('utf8');
  const scans = vi.spyOn(EntryScanner.prototype, 'scan');
  const store = new TranscriptStore();
  try {
    const writer = await store.acquireSessionWriter({
      ...options,
      resume: {
        state: data.transcriptReadState!,
        onRefresh: () => () => undefined,
      },
    });
    // 完整解码次数是本次优化的性能契约；后续写入仍需保留历史 UUID 去重和 parent。
    // （訳）全件デコードの回数はこの最適化の性能上の約束事。その後の書き込みでも
    // 既存 UUID の重複排除と parent の引き継ぎは維持されなければならない。
    expect(scans).not.toHaveBeenCalled();
    expect(writer.hasMessageUuid('first')).toBe(true);
    expect(await fs.readFile(options.filePath, 'utf8')).toBe(originalContent);
    await writer.recordMessages([user('first', 'first'), user('next', 'next')]);
    await writer.close();
    expect(await readMessageEntries(options.filePath)).toMatchObject([
      { type: 'user', uuid: 'first', parentUuid: null },
      { type: 'user', uuid: 'next', parentUuid: 'first' },
    ]);
  } finally {
    await reader.close();
    await store.close();
  }
});

// 【補足】パス経由の stat とファイルディスクリプタ経由の stat でデバイス ID（dev）が食い違っても
// 再開できること。dev の差で「別ファイル」と誤判定すると Windows で再開に失敗するため。
// ファイルが変わった/変わっていない両方のケースで、正しく読み直し・再利用されるかを見る。
it.each([false, true])(
  'resumes an open transcript when path and descriptor stats report different devices (file changed: %s)',
  async (fileChanged) => {
    const { options, data } = await createResumeFixture();
    const reader = await fs.open(options.filePath, 'r');
    if (fileChanged) {
      await fs.appendFile(
        options.filePath,
        JSON.stringify(persisted(user('concurrent', 'concurrent'), 'first')) +
          '\n',
      );
    }
    const actualFs = await vi.importActual<typeof fs>('node:fs/promises');
    // Windows path stat and descriptor stat can expose different volume IDs.
    // Windows ではパスでの stat とディスクリプタでの stat が異なるボリューム ID を返すことがある。
    vi.mocked(fs.stat).mockImplementation(async (...args) => {
      const stat = await actualFs.stat(...args);
      stat.dev = stat.dev === 0 ? 1 : 0;
      return stat;
    });
    const store = new TranscriptStore();
    try {
      const writer = await store.acquireSessionWriter({
        ...options,
        resume: createSessionResumeWriterBinding(data, options.cwd),
      });
      expect(data.messages.map((message) => message.uuid)).toEqual(
        fileChanged ? ['first', 'concurrent'] : ['first'],
      );
      expect(writer.hasMessageUuid('first')).toBe(true);
      expect(writer.hasMessageUuid('concurrent')).toBe(fileChanged);
      await writer.close();
    } finally {
      await reader.close();
      await store.close();
    }
  },
);

// 【補足】再開データ取得後にファイルが変わっていたら、エンジン側のメッセージ一覧（projection）と
// Writer の内部状態（既知 UUID・parent）を同時に更新すること。片方だけ更新されると、
// 画面に見える履歴と次に書く parent がずれてしまう。
it('refreshes the resume projection and writer together when the file changed', async () => {
  const { options, data } = await createResumeFixture();
  await fs.appendFile(
    options.filePath,
    JSON.stringify(persisted(user('concurrent', 'concurrent'), 'first')) + '\n',
  );
  const engineMessages = data.messages;
  const store = new TranscriptStore();
  try {
    const writer = await store.acquireSessionWriter({
      ...options,
      resume: createSessionResumeWriterBinding(data, options.cwd),
    });
    expect(engineMessages.map((message) => message.uuid)).toEqual([
      'first',
      'concurrent',
    ]);
    expect(writer.hasMessageUuid('concurrent')).toBe(true);
    await writer.recordMessages([user('next', 'next')]);
    await writer.close();
    expect(
      (await readMessageEntries(options.filePath)).at(-1)?.parentUuid,
    ).toBe('concurrent');
  } finally {
    await store.close();
  }
});

// 【補足】再開中もファイルが変化し続ける場合は 'snapshot' で拒否し（データは元のまま）、
// 書き込みが止まった後の再試行では正常に再開できることを確認する。
it('rejects resume while the transcript keeps changing and recovers once writes stop', async () => {
  const { options, data } = await createResumeFixture();
  await fs.appendFile(
    options.filePath,
    JSON.stringify(persisted(user('concurrent', 'concurrent'), 'first')) + '\n',
  );
  const resume = createSessionResumeWriterBinding(data, options.cwd)!;
  const store = new TranscriptStore();
  try {
    await expect(
      store.acquireSessionWriter({
        ...options,
        resume: {
          state: resume.state,
          onRefresh: async (fresh, state) => {
            const commit = await resume.onRefresh(fresh, state);
            // 域外准备后真实追加，使最终快照校验失败；不能半提交旧数据。
            // （訳）準備処理の後に実際に追記して最終スナップショット検証を失敗させる。古いデータを中途半端にコミットしてはならない。
            await fs.appendFile(options.filePath, '\n');
            return commit;
          },
        },
      }),
    ).rejects.toMatchObject({ reason: 'snapshot' });
    expect(data.messages.map(({ uuid }) => uuid)).toEqual(['first']);

    const writer = await store.acquireSessionWriter({
      ...options,
      resume: createSessionResumeWriterBinding(data, options.cwd),
    });
    expect(data.messages.map((message) => message.uuid)).toEqual([
      'first',
      'concurrent',
    ]);
    expect(writer.hasMessageUuid('concurrent')).toBe(true);
    await writer.recordMessages([user('next', 'next')]);
    await writer.close();
    expect((await readMessageEntries(options.filePath)).at(-1)).toMatchObject({
      uuid: 'next',
      parentUuid: 'concurrent',
    });
  } finally {
    await store.close();
  }
});

// 【補足】最後のアシスタントメッセージが未完了のツール呼び出し（tool_use に対応する結果がない）の場合、
// 再開時の表示用メッセージ一覧からは除外（修復）されるが、Writer の parent はその未完了メッセージのまま
// 保つこと。これにより再スキャンなしで再利用でき、ファイル上の履歴チェーンも途切れない。
it('reuses the repaired runtime projection while retaining an unresolved tool call as the writer parent', async () => {
  const interrupted = assistant('interrupted', '');
  interrupted.message = {
    ...interrupted.message,
    content: [
      { type: 'tool_use', id: 'pending-read', name: 'Read', input: {} },
    ],
  };
  const { options, data } = await createResumeFixture([
    persisted(user('first', 'first'), null),
    persisted(assistant('reply', 'reply'), 'first'),
    persisted(interrupted, 'reply'),
  ]);
  expect(data.messages.map(({ uuid }) => uuid)).toEqual(['first', 'reply']);
  // 正常恢复过滤未完成工具调用不等于用户主动截断历史。
  // （訳）通常の再開で未完了のツール呼び出しを除外するのは、ユーザーが意図的に履歴を切り詰めたのとは別物。
  // 【補足】逆に messages を途中で切った（= 履歴を巻き戻した）データは再利用不可（undefined）になる。
  expect(
    createSessionResumeWriterBinding(
      { ...data, messages: data.messages.slice(0, 1) },
      options.cwd,
    ),
  ).toBeUndefined();
  const scans = vi.spyOn(EntryScanner.prototype, 'scan');
  const store = new TranscriptStore();
  try {
    const writer = await store.acquireSessionWriter({
      ...options,
      resume: createSessionResumeWriterBinding(data, options.cwd),
    });
    expect(scans).not.toHaveBeenCalled();
    await writer.recordMessages([user('next', 'next')]);
    await writer.close();
    expect((await readMessageEntries(options.filePath)).at(-1)).toMatchObject({
      uuid: 'next',
      parentUuid: 'interrupted',
    });
  } finally {
    await store.close();
  }
});

// 【補足】別パス・fork（sourceSessionId あり）・過去時点からの再開（messages を切り詰めたもの）では、
// createSessionResumeWriterBinding が undefined を返し、読み込み結果を Writer に流用しないこと。
it('does not reuse a read from a different transcript path, fork, or historical resume point', async () => {
  const { options, data } = await createResumeFixture();
  expect(
    createSessionResumeWriterBinding(
      { ...data, sessionPath: options.filePath + '.other' },
      options.cwd,
    ),
  ).toBeUndefined();
  expect(
    createSessionResumeWriterBinding(
      { ...data, sourceSessionId: 'source' },
      options.cwd,
    ),
  ).toBeUndefined();
  expect(
    createSessionResumeWriterBinding({ ...data, messages: [] }, options.cwd),
  ).toBeUndefined();
});

// 【補足】設定読み込み後にワークスペースディレクトリ（workspace-directories エントリ）が変わっていたら、
// 再開をエラーにしてユーザーに選び直させること。古いワークスペース設定のまま続行するのを防ぐ。
it('requires reselecting when workspace roots changed after configuration was loaded', async () => {
  const { options, data } = await createResumeFixture();
  await fs.appendFile(
    options.filePath,
    JSON.stringify({
      type: 'workspace-directories',
      sessionId: options.sessionId,
      directories: ['/workspace/added'],
    }) + '\n',
  );
  const store = new TranscriptStore();
  try {
    await expect(
      store.acquireSessionWriter({
        ...options,
        resume: createSessionResumeWriterBinding(data, options.cwd),
      }),
    ).rejects.toThrow('Workspace directories changed during resume');
  } finally {
    await store.close();
  }
});

// 【補足】再開中に会話がクリアされた（ファイルが空、または worktree の null マーカーだけになった）場合、
// 黙って空の会話として再開せずエラーにすること。
it.each([false, true])(
  'does not silently resume a cleared conversation (null marker: %s)',
  async (nullMarker) => {
    const { options, data } = await createResumeFixture();
    await fs.writeFile(
      options.filePath,
      nullMarker
        ? JSON.stringify({
            type: 'worktree-state',
            sessionId: options.sessionId,
            worktreeSession: null,
          }) + '\n'
        : '',
    );
    const store = new TranscriptStore();
    try {
      await expect(
        store.acquireSessionWriter({
          ...options,
          resume: createSessionResumeWriterBinding(data, options.cwd),
        }),
      ).rejects.toThrow('The transcript was cleared during resume');
    } finally {
      await store.close();
    }
  },
);

// 【補足】worktree 状態だけが記録された（メッセージがない）ファイルを開き直した直後でも、
// worktree からの退出（recordWorktreeState(null)）がすぐにファイルへ永続化されること。
it('persists exit immediately after reopening a worktree-only transcript', async () => {
  const options = await createOptions();
  const store = new TranscriptStore();
  try {
    const initial = await store.acquireSessionWriter(options);
    await initial.recordWorktreeState({
      originalCwd: options.cwd,
      worktreePath: '/workspace/worktree',
      worktreeName: 'feature',
      sessionId: options.sessionId,
      lifecycle: 'owner',
    });
    await initial.close();
    const resumed = await store.acquireSessionWriter(options);
    await resumed.recordWorktreeState(null);
    const index = await new TranscriptRepository().loadIndex(options.filePath);
    expect(index!.metadata.worktreeSessions.get(options.sessionId)).toBeNull();
    await resumed.close();
  } finally {
    await store.close();
  }
});

// 【補足】JSONL ファイルを読み、メッセージ系エントリだけを（type/uuid/parentUuid として）取り出すヘルパー。
async function readMessageEntries(filePath: string): Promise<
  Array<{
    type: string;
    uuid: string;
    parentUuid: string | null;
  }>
> {
  const content = await fs.readFile(filePath, 'utf8');
  return content
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => 'uuid' in entry) as Array<{
    type: string;
    uuid: string;
    parentUuid: string | null;
  }>;
}

// 【補足】TranscriptStore の基本機能（ハンドル共有・圧縮後の UUID・巻き戻し・削除・ファイル移動・worktree 状態）の検証。
// 【補足】flushIntervalMs: 0 は書き込みバッファを即時フラッシュさせる設定で、テストでファイル内容をすぐ確認するため。
describe('TranscriptStore', () => {
  // 【補足】同じファイルに対して 2 つのハンドル（例: TUI 用と query API 用）を同時取得しても、
  // 内部では 1 つの Writer を共有し、状態ソースの読み込みは 1 回だけ・同じメッセージの重複書き込みは
  // 1 回にまとめられ・parent チェーンも共有されることを確認する。
  it('shares deduplication and parent state across independent handles', async () => {
    const options = await createOptions();
    let stateLoads = 0;
    const store = new TranscriptStore({
      stateSource: emptyStateSource(() => stateLoads++),
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const [tuiHandle, queryHandle] = await Promise.all([
      store.acquireSessionWriter(options),
      store.acquireSessionWriter(options),
    ]);
    const first = user('00000000-0000-4000-8000-000000000001', 'question');
    const second = assistant('00000000-0000-4000-8000-000000000002', 'answer');

    await tuiHandle.recordMessages([first]);
    await queryHandle.recordMessages([first]);
    await queryHandle.recordMessages([second]);
    await Promise.all([tuiHandle.close(), queryHandle.close()]);

    expect(stateLoads).toBe(1);
    expect(await readMessageEntries(options.filePath)).toEqual([
      expect.objectContaining({ uuid: first.uuid, parentUuid: null }),
      expect.objectContaining({ uuid: second.uuid, parentUuid: first.uuid }),
    ]);
    await store.close();
  });

  // 【補足】一方のハンドルを close しても共有 Writer は生き続け、閉じたハンドルからの書き込みだけが例外になること
  // （参照カウント的な管理）。
  it('keeps the shared writer active when one handle closes', async () => {
    const options = await createOptions();
    const store = new TranscriptStore({ stateSource: emptyStateSource() });
    const firstHandle = await store.acquireSessionWriter(options);
    const secondHandle = await store.acquireSessionWriter(options);

    await firstHandle.close();
    expect(() =>
      firstHandle.recordMessages([
        user('00000000-0000-4000-8000-000000000003', 'rejected'),
      ]),
    ).toThrow('TranscriptWriterHandle is closed');
    await secondHandle.recordMessages([
      user('00000000-0000-4000-8000-000000000004', 'accepted'),
    ]);
    await secondHandle.close();

    expect(await readMessageEntries(options.filePath)).toMatchObject([
      { uuid: '00000000-0000-4000-8000-000000000004' },
    ]);
    await store.close();
  });

  // 【補足】会話圧縮（compact）より前のメッセージは再開時の表示一覧に含まれないが、Writer は
  // それらの UUID も「既知」として読み込む（hydrate）こと。でないと同じ UUID を再度書いて重複してしまう。
  // 5MB の巨大メッセージで、大きな行でも正しく扱えることも兼ねて確認している。
  it('hydrates pre-compact UUIDs that are absent from the resumed message projection', async () => {
    const options = await createOptions();
    const store = new TranscriptStore({
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    const preCompactUser = user(
      '00000000-0000-4000-8000-000000000007',
      `old question ${'x'.repeat(5 * 1024 * 1024)}`,
    );
    const compactBoundary: SystemMessage = {
      type: 'system',
      uuid: '00000000-0000-4000-8000-000000000008',
      timestamp: '2026-07-10T00:00:02.000Z',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      level: 'info',
    };
    const compactSummary = user(
      '00000000-0000-4000-8000-000000000009',
      'summary after compact',
    );
    compactSummary.isCompactSummary = true;

    await handle.recordMessages([
      preCompactUser,
      compactBoundary,
      compactSummary,
    ]);
    await handle.close();

    const resumed = await store.repository().resolveSession(options.filePath);
    expect(resumed?.messages.map((message) => message.uuid)).toEqual([
      compactBoundary.uuid,
      compactSummary.uuid,
    ]);

    const resumedHandle = await store.acquireSessionWriter(options);
    expect(resumedHandle.hasMessageUuid(preCompactUser.uuid)).toBe(true);
    expect(resumedHandle.hasMessageUuid(compactSummary.uuid)).toBe(true);
    await resumedHandle.close();
    await store.close();
  });

  // 【補足】recordMessages の第 2 引数で parent を指定して「巻き戻し」後の分岐を書いた場合、再読み込みすると
  // 残した枝（retained → branched）だけが会話として復元され、削除した枝（removed）は含まれないこと。
  it('persists a rewound turn on the retained branch for restart recovery', async () => {
    const options = await createOptions();
    const store = new TranscriptStore({
      stateSource: emptyStateSource(),
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    const retainedUser = user(
      '00000000-0000-4000-8000-000000000010',
      'retained question',
    );
    const retainedAssistant = assistant(
      '00000000-0000-4000-8000-000000000011',
      'retained answer',
    );
    const removedUser = user(
      '00000000-0000-4000-8000-000000000012',
      'removed question',
    );
    const removedAssistant = assistant(
      '00000000-0000-4000-8000-000000000013',
      'removed answer',
    );
    const branchedUser = user(
      '00000000-0000-4000-8000-000000000014',
      'branched question',
    );
    const branchedAssistant = assistant(
      '00000000-0000-4000-8000-000000000015',
      'branched answer',
    );

    await handle.recordMessages([
      retainedUser,
      retainedAssistant,
      removedUser,
      removedAssistant,
    ]);
    await handle.recordMessages(
      [branchedUser, branchedAssistant],
      retainedAssistant.uuid,
    );
    await handle.close();

    const resumed = await new TranscriptRepository().resolveSession(
      options.filePath,
    );
    expect(resumed?.messages.map((message) => message.uuid)).toEqual([
      retainedUser.uuid,
      retainedAssistant.uuid,
      branchedUser.uuid,
      branchedAssistant.uuid,
    ]);
    expect(
      resumed?.messages.some(({ uuid }) => uuid === removedUser.uuid),
    ).toBe(false);
    await store.close();
  });

  // 【補足】A→B→C と書いた後に A まで巻き戻し（active leaf を A に設定）、Store を 2 回作り直しても
  // 選んだ枝（A→D）が維持されること。古い枝 B・C は論理的に外れるだけで物理ファイルからは消えない（追記専用）ことも確認する。
  it('keeps the selected branch across two real store restarts without deleting old branches', async () => {
    const options = await createOptions();
    const firstStore = new TranscriptStore({
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const firstHandle = await firstStore.acquireSessionWriter(options);
    const aUser = user('00000000-0000-4000-8000-000000000040', 'question A');
    const aAssistant = assistant(
      '00000000-0000-4000-8000-000000000041',
      'answer A',
    );
    const bUser = user('00000000-0000-4000-8000-000000000042', 'question B');
    const bAssistant = assistant(
      '00000000-0000-4000-8000-000000000043',
      'answer B',
    );
    const cUser = user('00000000-0000-4000-8000-000000000044', 'question C');
    const cAssistant = assistant(
      '00000000-0000-4000-8000-000000000045',
      'answer C',
    );

    await firstHandle.recordMessages([
      aUser,
      aAssistant,
      bUser,
      bAssistant,
      cUser,
      cAssistant,
    ]);
    await firstHandle.recordActiveLeaf(aAssistant.uuid, {
      explicit: true,
      rewound: true,
      durable: true,
    });
    await firstHandle.close();
    await firstStore.close();

    const firstRestartRepository = new TranscriptRepository();
    const afterRewind = await firstRestartRepository.resolveSession(
      options.filePath,
      { sessionId: options.sessionId },
    );
    expect(afterRewind?.messages.map(({ uuid }) => uuid)).toEqual([
      aUser.uuid,
      aAssistant.uuid,
    ]);

    const secondStore = new TranscriptStore({
      repository: firstRestartRepository,
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const secondHandle = await secondStore.acquireSessionWriter(options);
    const dUser = user('00000000-0000-4000-8000-000000000046', 'question D');
    const dAssistant = assistant(
      '00000000-0000-4000-8000-000000000047',
      'answer D',
    );
    await secondHandle.recordMessages([dUser, dAssistant]);
    await secondHandle.close();
    await secondStore.close();

    const secondRestartRepository = new TranscriptRepository();
    const afterNewBranch = await secondRestartRepository.resolveSession(
      options.filePath,
      { sessionId: options.sessionId },
    );
    expect(afterNewBranch?.messages.map(({ uuid }) => uuid)).toEqual([
      aUser.uuid,
      aAssistant.uuid,
      dUser.uuid,
      dAssistant.uuid,
    ]);

    const physicalMessages = await readMessageEntries(options.filePath);
    expect(physicalMessages.map(({ uuid }) => uuid)).toEqual(
      expect.arrayContaining([
        bUser.uuid,
        bAssistant.uuid,
        cUser.uuid,
        cAssistant.uuid,
      ]),
    );
  });

  // 【補足】active leaf を明示的に null（= 全履歴を巻き戻した空の会話）にした場合、再起動後も空の会話として復元されること。
  it('persists an explicit null active leaf across restart', async () => {
    const options = await createOptions();
    const store = new TranscriptStore({
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    await handle.recordMessages([
      user('00000000-0000-4000-8000-000000000035', 'removed root'),
    ]);

    await handle.recordActiveLeaf(null, {
      explicit: true,
      rewound: true,
      durable: true,
    });
    await handle.close();

    const resumed = await store.repository().resolveSession(options.filePath, {
      sessionId: options.sessionId,
    });
    expect(resumed?.messages).toEqual([]);
    await store.close();
  });

  // 【補足】ファイル末尾の active-leaf マーカーを Writer が読み取り、次に書くメッセージの parent を
  // マーカーが指すメッセージ（retainedAssistant）にすること。ファイル最後のメッセージ（removedAssistant）ではない点が肝。
  it('hydrates a resumed writer from the session active leaf marker', async () => {
    const options = await createOptions();
    const retainedUser = user(
      '00000000-0000-4000-8000-000000000020',
      'retained question',
    );
    const retainedAssistant = assistant(
      '00000000-0000-4000-8000-000000000021',
      'retained answer',
    );
    const removedUser = user(
      '00000000-0000-4000-8000-000000000022',
      'removed question',
    );
    const removedAssistant = assistant(
      '00000000-0000-4000-8000-000000000023',
      'removed answer',
    );
    const marker: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: options.sessionId,
      leafUuid: retainedAssistant.uuid,
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    await fs.writeFile(
      options.filePath,
      [
        persisted(retainedUser, null),
        persisted(retainedAssistant, retainedUser.uuid),
        persisted(removedUser, retainedAssistant.uuid),
        persisted(removedAssistant, removedUser.uuid),
        marker,
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n',
      'utf8',
    );
    const store = new TranscriptStore({
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    const branchedUser = user(
      '00000000-0000-4000-8000-000000000024',
      'branched question',
    );

    await handle.recordMessages([branchedUser]);
    await handle.close();

    expect(await readMessageEntries(options.filePath)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uuid: branchedUser.uuid,
          parentUuid: retainedAssistant.uuid,
        }),
      ]),
    );
    await store.close();
  });

  // 【補足】null の active-leaf マーカーがある場合、次のメッセージは parent=null の新しいルートとして書かれること。
  it('hydrates an explicit null active leaf as a root writer cursor', async () => {
    const options = await createOptions();
    const existing = user(
      '00000000-0000-4000-8000-000000000025',
      'existing question',
    );
    const marker: ActiveLeafEntry = {
      type: 'active-leaf',
      sessionId: options.sessionId,
      leafUuid: null,
      explicit: true,
      rewound: true,
      timestamp: 1_754_300_000_000,
    };
    await fs.writeFile(
      options.filePath,
      `${JSON.stringify(persisted(existing, null))}\n${JSON.stringify(marker)}\n`,
      'utf8',
    );
    const store = new TranscriptStore({
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    const newRoot = user('00000000-0000-4000-8000-000000000026', 'new root');

    await handle.recordMessages([newRoot]);
    await handle.close();

    expect(await readMessageEntries(options.filePath)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uuid: newRoot.uuid, parentUuid: null }),
      ]),
    );
    await store.close();
  });

  // 【補足】deleteTranscript は稼働中の Writer を先に閉じてからファイルを削除すること。
  // 閉じないと削除後の書き込みでファイルが再作成されてしまうため、削除後の書き込みが例外になることを確認する。
  it('closes active writer state before deleting a transcript', async () => {
    const options = await createOptions();
    const store = new TranscriptStore({ stateSource: emptyStateSource() });
    const handle = await store.acquireSessionWriter(options);
    await handle.recordMessages([
      user('00000000-0000-4000-8000-000000000005', 'before delete'),
    ]);

    await store.deleteTranscript(options.filePath);

    await expect(fs.access(options.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      handle.recordMessages([
        user('00000000-0000-4000-8000-000000000006', 'after delete'),
      ]),
    ).rejects.toThrow('SessionTranscriptWriter is closed');
    await handle.close();
    await store.close();
  });

  // 【補足】relocate（worktree へ入る際の履歴ファイル移動）の検証。元ファイルが消え、移動先ファイルに
  // 'relocated' → 'worktree-state' の順でマーカーが書かれ、その後のメッセージに新しい cwd・gitBranch が付くことを確認する。
  it('moves an active transcript and stamps later messages with the new worktree context', async () => {
    const options = await createOptions();
    const targetPath = path.join(
      path.dirname(options.filePath),
      'worktree',
      'session.jsonl',
    );
    const store = new TranscriptStore({
      stateSource: emptyStateSource(),
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    await handle.recordMessages([
      user('00000000-0000-4000-8000-000000000030', 'enter worktree'),
    ]);

    await handle.relocate({
      filePath: targetPath,
      cwd: '/workspace/project/.qwen/worktrees/feature',
      gitBranch: 'worktree-feature',
      worktreeSession: {
        originalCwd: '/workspace/project',
        preEnterOriginalCwd: '/workspace/project',
        worktreePath: '/workspace/project/.qwen/worktrees/feature',
        worktreeName: 'feature',
        worktreeBranch: 'worktree-feature',
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
        sessionId: options.sessionId,
        lifecycle: 'owner',
      },
    });
    await handle.recordMessages([
      assistant('00000000-0000-4000-8000-000000000031', 'inside worktree'),
    ]);
    await handle.close();

    await expect(fs.access(options.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const entries = (await fs.readFile(targetPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const relocatedIndex = entries.findIndex(
      (entry) => entry['type'] === 'relocated',
    );
    const stateIndex = entries.findIndex(
      (entry) => entry['type'] === 'worktree-state',
    );
    const assistantIndex = entries.findIndex(
      (entry) => entry['uuid'] === '00000000-0000-4000-8000-000000000031',
    );
    expect(relocatedIndex).toBeGreaterThanOrEqual(0);
    expect(stateIndex).toBe(relocatedIndex + 1);
    expect(assistantIndex).toBeGreaterThan(stateIndex);
    expect(entries[assistantIndex]).toMatchObject({
      cwd: '/workspace/project/.qwen/worktrees/feature',
      gitBranch: 'worktree-feature',
    });
    expect(handle.getSessionFilePath()).toBe(await fs.realpath(targetPath));
    await store.close();
  });

  // 【補足】移動先に既にファイルがある場合は EEXIST で失敗し、両方のファイルを保持したまま元ファイルへの
  // 書き込みを続けられること。inode が信頼できない値（0 や安全な整数範囲外。一部のファイルシステムで起こる）でも
  // 「同じファイル」と誤判定して上書き・削除しないことを、stat の差し替えで確認している。
  it.each([undefined, 0, Number.MAX_SAFE_INTEGER + 1])(
    'preserves both transcripts on relocation conflict with inode %s',
    async (unreliableInode) => {
      const options = await createOptions();
      const targetPath = path.join(
        path.dirname(options.filePath),
        'occupied.jsonl',
      );
      await fs.writeFile(targetPath, '{"sentinel":true}\n', 'utf8');
      const store = new TranscriptStore({
        stateSource: emptyStateSource(),
        coordinatorOptions: { flushIntervalMs: 0 },
      });
      const handle = await store.acquireSessionWriter(options);
      await handle.recordMessages([
        user('00000000-0000-4000-8000-000000000032', 'do not lose me'),
      ]);

      if (unreliableInode !== undefined) {
        const actualStat = fs.stat;
        const canonicalPaths = new Set(
          await Promise.all([
            fs.realpath(options.filePath),
            fs.realpath(targetPath),
          ]),
        );
        vi.spyOn(fs, 'stat').mockImplementation(async (...args) => {
          const stat = await actualStat(...args);
          if (canonicalPaths.has(String(args[0]))) {
            stat.dev = 1;
            stat.ino = unreliableInode;
          }
          return stat;
        });
      }

      try {
        await expect(
          handle.relocate({
            filePath: targetPath,
            cwd: '/workspace/occupied',
            worktreeSession: null,
          }),
        ).rejects.toMatchObject({ code: 'EEXIST' });
        await handle.recordMessages([
          assistant('00000000-0000-4000-8000-000000000033', 'still writable'),
        ]);

        expect(await fs.readFile(targetPath, 'utf8')).toBe(
          '{"sentinel":true}\n',
        );
        expect(await readMessageEntries(options.filePath)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              uuid: '00000000-0000-4000-8000-000000000032',
            }),
            expect.objectContaining({
              uuid: '00000000-0000-4000-8000-000000000033',
            }),
          ]),
        );
      } finally {
        await handle.close();
        await store.close();
      }
    },
  );

  // 【補足】移動は「ハードリンク作成 → 元ファイルの unlink」の 2 段階で行われる。その間でクラッシュした状態
  // （両パスが同じファイルを指す）を fs.link で再現し、次の relocate が移動を完了させてデータを失わないことを確認する。
  it('finishes a relocation left between hard-link and source unlink', async () => {
    const options = await createOptions();
    const targetPath = path.join(
      path.dirname(options.filePath),
      'crash-recovery',
      'session.jsonl',
    );
    const store = new TranscriptStore({
      stateSource: emptyStateSource(),
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    await handle.recordMessages([
      user('00000000-0000-4000-8000-000000000036', 'before crash window'),
    ]);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.link(options.filePath, targetPath);

    await handle.relocate({
      filePath: targetPath,
      cwd: '/workspace/recovered-worktree',
      worktreeSession: null,
    });
    await handle.recordMessages([
      assistant(
        '00000000-0000-4000-8000-000000000037',
        'continued after recovery',
      ),
    ]);
    await handle.close();

    await expect(fs.access(options.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readMessageEntries(targetPath)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uuid: '00000000-0000-4000-8000-000000000036',
        }),
        expect.objectContaining({
          uuid: '00000000-0000-4000-8000-000000000037',
        }),
      ]),
    );
    await store.close();
  });

  // 【補足】ファイル移動は成功したがマーカー追記に失敗した場合でも、Store 内の Writer の登録キーを
  // 移動先パスに付け替えること。旧パスで取得しようとすると undefined、新パスなら同じ Writer が得られる。
  // fileSystem オプションで appendFile だけを失敗させるよう差し替えている。
  it('re-keys the active writer when marker append fails after the file move', async () => {
    const options = await createOptions();
    const targetPath = path.join(
      path.dirname(options.filePath),
      'marker-failure',
      'session.jsonl',
    );
    const markerFailure = new Error('injected marker append failure');
    let failTargetAppend = false;
    const store = new TranscriptStore({
      stateSource: emptyStateSource(),
      coordinatorOptions: {
        flushIntervalMs: 0,
        fileSystem: {
          realpath: (filePath) => fs.realpath(filePath),
          mkdir: (directoryPath, mkdirOptions) =>
            fs.mkdir(directoryPath, mkdirOptions),
          open: (filePath, flags, mode) => fs.open(filePath, flags, mode),
          appendFile: (filePath, data, appendOptions) => {
            if (
              failTargetAppend &&
              filePath.endsWith(path.join('marker-failure', 'session.jsonl'))
            ) {
              return Promise.reject(markerFailure);
            }
            return fs.appendFile(filePath, data, appendOptions);
          },
          rm: (filePath, rmOptions) => fs.rm(filePath, rmOptions),
        },
      },
    });
    const handle = await store.acquireSessionWriter(options);
    await handle.recordMessages([
      user('00000000-0000-4000-8000-000000000038', 'move before markers'),
    ]);
    failTargetAppend = true;

    await expect(
      handle.relocate({
        filePath: targetPath,
        cwd: '/workspace/marker-failure-worktree',
        worktreeSession: null,
      }),
    ).rejects.toBe(markerFailure);

    expect(handle.getSessionFilePath()).toBe(await fs.realpath(targetPath));
    await expect(
      store.acquireExistingSessionWriter({
        filePath: options.filePath,
        sessionId: options.sessionId,
      }),
    ).resolves.toBeUndefined();
    const targetHandle = await store.acquireExistingSessionWriter({
      filePath: targetPath,
      sessionId: options.sessionId,
    });
    expect(targetHandle?.getSessionFilePath()).toBe(
      await fs.realpath(targetPath),
    );

    await Promise.allSettled([handle.close(), targetHandle?.close()]);
    await store.close().catch(() => undefined);
  });

  // 【補足】起動時に worktree 状態を記録すると、最初のユーザーメッセージより前にファイルへ書かれること。
  it('persists startup worktree state before the first real message', async () => {
    const options = await createOptions();
    const store = new TranscriptStore({
      stateSource: emptyStateSource(),
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    await handle.recordWorktreeState({
      originalCwd: '/workspace/project',
      preEnterOriginalCwd: '/workspace/project',
      worktreePath: '/workspace/project/.qwen/worktrees/start',
      worktreeName: 'start',
      sessionId: options.sessionId,
    });
    await handle.recordMessages([
      user('00000000-0000-4000-8000-000000000034', 'first prompt'),
    ]);
    await handle.close();

    const entries = (await fs.readFile(options.filePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries[0]).toMatchObject({
      type: 'worktree-state',
      sessionId: options.sessionId,
    });
    expect(
      entries.findIndex((entry) => entry['type'] === 'user'),
    ).toBeGreaterThan(0);
    await store.close();
  });

  // 【補足】relocate せずに worktree 状態を何度も更新した場合、ファイルは移動せず元のまま、
  // 最後に記録した状態（second）が index のメタデータに反映されること。
  it('keeps the latest worktree state in the original writer file', async () => {
    const options = await createOptions();
    const store = new TranscriptStore({
      stateSource: emptyStateSource(),
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    const originalFilePath = handle.getSessionFilePath();

    await handle.recordWorktreeState({
      originalCwd: '/workspace/project',
      preEnterOriginalCwd: '/workspace/project',
      worktreePath: '/workspace/project/.qwen/worktrees/first',
      worktreeCwd: '/workspace/project/.qwen/worktrees/first',
      worktreeName: 'first',
      sessionId: options.sessionId,
    });
    await handle.recordWorktreeState(null);
    await handle.recordWorktreeState({
      originalCwd: '/workspace/project',
      preEnterOriginalCwd: '/workspace/project',
      worktreePath: '/workspace/project/.qwen/worktrees/second',
      worktreeCwd: '/workspace/project/.qwen/worktrees/second/apps/desktop',
      worktreeName: 'second',
      sessionId: options.sessionId,
    });

    expect(handle.getSessionFilePath()).toBe(originalFilePath);
    await handle.flush();
    await handle.close();

    const resolved = await new TranscriptRepository().resolveSession(
      options.filePath,
    );
    expect(
      resolved?.index.metadata.worktreeSessions.get(options.sessionId),
    ).toEqual(
      expect.objectContaining({
        worktreePath: '/workspace/project/.qwen/worktrees/second',
        worktreeCwd: '/workspace/project/.qwen/worktrees/second/apps/desktop',
      }),
    );
    await store.close();
  });

  // 【補足】最初のプロンプト前にバッファされている起動時メタデータ（runtime-config）が、
  // relocate 後も失われず、移動先ファイルで 'relocated' より前に並ぶこと。
  it('keeps buffered startup metadata when the host relocates before the first prompt', async () => {
    const options = await createOptions();
    const targetPath = path.join(
      path.dirname(options.filePath),
      'preflight-worktree',
      'session.jsonl',
    );
    const store = new TranscriptStore({
      stateSource: emptyStateSource(),
      coordinatorOptions: { flushIntervalMs: 0 },
    });
    const handle = await store.acquireSessionWriter(options);
    await handle.recordRuntimeConfig({ model: 'startup-model' });

    await handle.relocate({
      filePath: targetPath,
      cwd: '/workspace/preflight-worktree',
      worktreeSession: {
        originalCwd: '/workspace/project',
        preEnterOriginalCwd: '/workspace/project',
        worktreePath: '/workspace/preflight-worktree',
        worktreeName: 'preflight',
        sessionId: options.sessionId,
      },
    });
    await handle.recordMessages([
      user('00000000-0000-4000-8000-000000000035', 'first prompt'),
    ]);
    await handle.close();

    const entryTypes = (await fs.readFile(targetPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as Record<string, unknown>)['type']);
    expect(entryTypes).toEqual(
      expect.arrayContaining([
        'runtime-config',
        'relocated',
        'worktree-state',
        'user',
      ]),
    );
    expect(entryTypes.indexOf('runtime-config')).toBeLessThan(
      entryTypes.indexOf('relocated'),
    );
    await store.close();
  });
});
