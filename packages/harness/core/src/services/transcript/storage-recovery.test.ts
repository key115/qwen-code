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
import { TranscriptStore } from './store.js';
import { nodeTranscriptFileSystem } from './append-channel.js';
import type { Message } from '../../protocol/transcript/message.js';

// 【補足】このファイルの役割: トランスクリプト（会話履歴 JSONL）の書き込みが、ディスク容量不足
// （ENOSPC）・権限エラー（EACCES）・ファイル削除などのストレージ障害から回復できるかを確かめる
// 結合寄りのテスト。TranscriptStore（store.ts）→ セッション Writer（session-writer.ts）→
// 追記チャネル（append-channel.ts）を本物の一時ファイルで動かし、fs 操作の一部だけを差し替えて
// 障害を注入する。主に確認しているのは次の 3 点:
//   1. 失敗した書き込みが中途半端な行（torn write）としてファイルに残らないこと
//      （append-channel.ts が書き込み前のサイズまで切り詰めるロールバックを行う）
//   2. 再試行してもメッセージが重複せず、parentUuid の親子の鎖が壊れないこと
//   3. 回復後に resolveSession() で再開（resume）すると正しい会話の鎖が得られること

// 【補足】テストごとに作った一時ディレクトリと Store を記録し、afterEach で必ず close/削除する。
// close の失敗は後片付けなので握りつぶす（.catch(() => {})）。
const directories: string[] = [];
const stores: TranscriptStore[] = [];
afterEach(async () => {
  await Promise.all(
    stores.splice(0).map((store) => store.close().catch(() => {})),
  );
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】最小限のユーザーメッセージを作るヘルパー。parentUuid は Writer が書き込み時に自動で付ける。
function user(uuid: string, content: string): Message {
  return {
    type: 'user',
    uuid,
    timestamp: '2026-10-09T00:00:00.000Z',
    message: { role: 'user', content },
  };
}

// 【補足】障害注入可能な Store と Writer を用意する共通フィクスチャ。
// fileSystem.appendFile を差し替え、setFailure() で渡した述語（predicate）が true を返す書き込みでは
//   1. データの前半だけを実際にファイルへ書き込み（＝途中で容量が尽きた状況を再現）
//   2. ENOSPC エラーを投げる
// という動きをする。flushIntervalMs: 0 は書き込みをバッファに溜めずに即時実行させる設定。
// entries() はファイルを読み、1 行ずつ JSON.parse した配列を返す。
async function fixture() {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'transcript-recovery-'),
  );
  directories.push(directory);
  const filePath = path.join(directory, 'session.jsonl');
  let fail: (text: string) => boolean = () => false;
  const failure = Object.assign(
    new Error('ENOSPC: no space left on device, write'),
    { code: 'ENOSPC', syscall: 'write' },
  );
  const store = new TranscriptStore({
    coordinatorOptions: {
      flushIntervalMs: 0,
      fileSystem: {
        ...nodeTranscriptFileSystem,
        realpath: fs.realpath,
        appendFile: async (target, data, options) => {
          if (fail(Buffer.from(data).toString('utf8'))) {
            await fs.appendFile(
              target,
              data.subarray(0, Math.floor(data.length / 2)),
            );
            throw failure;
          }
          await fs.appendFile(target, data, options);
        },
      },
    },
  });
  stores.push(store);
  const writer = await store.acquireSessionWriter({
    filePath,
    sessionId: 'session',
    cwd: directory,
    entrypoint: 'cli',
    initialWorkspaceDirectories: [directory],
  });
  const entries = async () =>
    (await fs.readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return {
    store,
    writer,
    filePath,
    entries,
    failure,
    setFailure: (predicate: typeof fail) => {
      fail = predicate;
    },
  };
}

describe('transcript storage recovery', () => {
  // 【補足】書き込み中にトランスクリプトファイルが外部から削除されても、Writer は書き続けられ、
  // 既に書いた古いメッセージ（first）を再度書き出さない（replay しない）ことを確認する。
  // 新しいファイルの先頭 next の親は削除前の first のまま（parentUuid の鎖は Writer が記憶している）。
  it('continues an active writer after transcript deletion without replaying old messages', async () => {
    const f = await fixture();
    const first = user('first', 'start');
    await f.writer.recordMessages([first]);
    await fs.unlink(f.filePath);

    const next = user('next', 'continue');
    await f.writer.recordMessages([first, next]);
    await f.writer.recordMessages([first, next, user('after', 'finish')]);
    await f.writer.close();

    const entries = (await f.entries()).filter((entry) => entry.uuid);
    expect(entries.map((entry) => [entry.uuid, entry.parentUuid])).toEqual([
      ['next', 'first'],
      ['after', 'next'],
    ]);
  });

  // 【補足】「materialization（実体化）」はセッションファイルを初めて作って書き込むこと。
  // 最初の書き込みが容量不足で失敗しても、ファイル先頭に書くべき初期メタデータ
  // （workspace-directories など）を失わず、再試行時に first とともに 1 回だけ書かれることを確認する。
  it('retains initial metadata when first materialization runs out of space', async () => {
    const f = await fixture();
    f.setFailure(() => true);
    const first = user('first', 'start');
    await expect(f.writer.recordMessages([first])).rejects.toBe(f.failure);
    f.setFailure(() => false);
    await f.writer.recordMessages([first]);
    const entries = await f.entries();
    expect(entries.filter((entry) => entry.uuid === 'first')).toHaveLength(1);
    expect(
      entries.some((entry) => entry.type === 'workspace-directories'),
    ).toBe(true);
  });

  // 【補足】ツール実行結果（tool_result）の書き込みが失敗したとき:
  //   - ファイルは失敗前と完全に同じ内容（前半だけ書かれた部分はロールバック済み）
  //   - 再試行で result は 1 回だけ書かれ、親は tool_use を出した assistant（call）のまま
  //   - その後のメッセージ（next）も正しく result にぶら下がる
  // ことを確認する。tool_use と tool_result の対応が崩れると、再開後に LLM API へ送る履歴が不正になる。
  // `resumed!` の `!` は「null/undefined ではない」と型チェッカーに伝える非 null アサーション。
  it('retries saved tool results without duplicating history or changing their parent chain', async () => {
    const f = await fixture();
    const first = user('first', 'run a command');
    await f.writer.recordMessages([first]);
    const assistant = {
      type: 'assistant',
      uuid: 'call',
      timestamp: first.timestamp,
      message: {
        role: 'assistant',
        id: 'assistant-call',
        stop_reason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'Bash',
            input: { command: 'echo done' },
          },
        ],
      },
    } as unknown as Message;
    await f.writer.recordMessages([assistant]);
    const before = await fs.readFile(f.filePath, 'utf8');
    const result = {
      ...user('result', ''),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool-1', content: 'done' },
        ],
      },
    } as unknown as Message;
    f.setFailure(() => true);
    await expect(f.writer.recordMessages([result])).rejects.toBe(f.failure);
    expect(await fs.readFile(f.filePath, 'utf8')).toBe(before);
    f.setFailure(() => false);
    await f.writer.recordMessages([result]);
    await f.writer.recordMessages([user('next', 'continue')]);
    await f.writer.close();
    const entries = (await f.entries()).filter((entry) => entry.uuid);
    expect(entries.map((entry) => [entry.uuid, entry.parentUuid])).toEqual([
      ['first', null],
      ['call', 'first'],
      ['result', 'call'],
      ['next', 'result'],
    ]);
    const resumed = await f.store
      .repository()
      .resolveSession(f.filePath, { sessionId: 'session' });
    expect(resumed!.chain.map((entry) => entry.uuid)).toEqual([
      'first',
      'call',
      'result',
      'next',
    ]);
  });

  // 【補足】ストリーミング中の途中経過（stop_reason: null の assistant 断片）を書いた後、
  // 最終メッセージ（stop_reason: 'end_turn'）の書き込みが失敗しても、断片は消えずに残り、
  // 再試行した最終メッセージが断片の子として正しくつながることを確認する。
  // Extract<Message, { type: 'assistant' }> はユニオン型から assistant の型だけを取り出す TypeScript の型。
  it('preserves streaming fragments when the terminal assistant append fails', async () => {
    const f = await fixture();
    await f.writer.recordMessages([user('first', 'start')]);
    const fragment = {
      type: 'assistant',
      uuid: 'fragment',
      timestamp: '2026-10-09T00:00:00.000Z',
      message: {
        role: 'assistant',
        id: 'assistant-stream',
        stop_reason: null,
        content: [{ type: 'text', text: 'working' }],
      },
    } as unknown as Extract<Message, { type: 'assistant' }>;
    const terminal = {
      ...fragment,
      uuid: 'terminal',
      message: { ...fragment.message, stop_reason: 'end_turn' },
    } as unknown as Message;
    await f.writer.recordMessages([fragment]);
    f.setFailure(() => true);
    await expect(f.writer.recordMessages([terminal])).rejects.toBe(f.failure);
    f.setFailure(() => false);
    await f.writer.recordMessages([terminal]);
    expect(
      (await f.entries())
        .filter((entry) => entry.uuid)
        .map((entry) => [entry.uuid, entry.parentUuid]),
    ).toEqual([
      ['first', null],
      ['fragment', 'first'],
      ['terminal', 'fragment'],
    ]);
  });

  // 【補足】ファイルを開く（open）こと自体が EACCES（権限なし）/ EBUSY / ETXTBSY（使用中）で失敗する
  // ケースを、エラーコードごとに繰り返し検証する。同じファイルを 2 つの Writer（writer と、
  // acquireExistingSessionWriter で得た shared）が共有している状況で:
  //   1. 失敗中はどちらの Writer も書き込みを拒否し、メッセージを「書いた」扱いにしない（hasMessageUuid が false）
  //   2. 復旧後はどちらから書いても重複せず、片方の書き込みがもう片方にも見える
  //   3. worktree（git ワークツリー）の cwd / ブランチ情報やファイル履歴スナップショット
  //      （file-history-snapshot）など、失敗前に設定した Writer の状態が失われない
  //   4. 最終的に再開（resolveSession）すると first → next → after の鎖になる
  // ことを確認する。Windows などでファイルが一時的にロックされる環境を想定した回復処理のテスト。
  it.each(['EACCES', 'EBUSY', 'ETXTBSY'])('recovers shared handles after %s without losing writer state or the resume chain', async (code) => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'transcript-permission-recovery-'),
    );
    directories.push(directory);
    const filePath = path.join(directory, 'session.jsonl');
    const worktreeCwd = path.join(directory, 'worktree');
    let deny = true;
    const failure = Object.assign(
      new Error(`${code}: open failed '${filePath}'`),
      { code, syscall: 'open', path: filePath },
    );
    const store = new TranscriptStore({
      coordinatorOptions: {
        flushIntervalMs: 0,
        fileSystem: {
          ...nodeTranscriptFileSystem,
          realpath: fs.realpath,
          open: async (target, flags, mode) => {
            if (deny) throw failure;
            return nodeTranscriptFileSystem.open(target, flags, mode);
          },
        },
      },
    });
    stores.push(store);
    const options = {
      filePath,
      sessionId: 'session',
      cwd: directory,
      entrypoint: 'cli',
      initialWorkspaceDirectories: [directory],
    };
    const writer = await store.acquireSessionWriter(options);
    const shared = (await store.acquireExistingSessionWriter(options))!;
    expect(shared).toBeDefined();
    writer.synchronizeWorktreeRuntimeState({
      originalCwd: directory,
      worktreePath: worktreeCwd,
      worktreeCwd,
      worktreeName: 'recovery',
      worktreeBranch: 'recovery-branch',
      sessionId: 'session',
    });
    const checkpoint = {
      messageId: 'first',
      snapshot: {
        messageId: 'first',
        trackedFileBackups: {},
        timestamp: new Date('2026-10-09T00:00:00.000Z'),
        cwd: worktreeCwd,
      },
      isSnapshotUpdate: false,
    };
    await writer.recordFileHistorySnapshot(checkpoint);
    const first = user('first', 'start');
    await expect(writer.recordMessages([first])).rejects.toBe(failure);
    await expect(shared.recordMessages([first])).rejects.toBe(failure);
    expect(writer.hasMessageUuid('first')).toBe(false);

    deny = false;
    await writer.recordMessages([first]);
    expect(shared.hasMessageUuid('first')).toBe(true);
    const before = await fs.readFile(filePath, 'utf8');
    const next = user('next', 'continue');
    deny = true;
    await expect(writer.recordMessages([next])).rejects.toBe(failure);
    await expect(shared.recordMessages([next])).rejects.toBe(failure);
    expect(await fs.readFile(filePath, 'utf8')).toBe(before);
    expect(shared.hasMessageUuid('next')).toBe(false);

    deny = false;
    await shared.recordMessages([next]);
    await writer.recordMessages([first, next]);
    await writer.recordMessages([user('after', 'finish')]);
    expect(shared.hasMessageUuid('after')).toBe(true);
    expect(writer.filePath).toBe(shared.filePath);
    await writer.close();
    await shared.close();

    const entries = (await fs.readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(
      entries.filter((entry) => entry.type === 'file-history-snapshot'),
    ).toEqual([
      {
        type: 'file-history-snapshot',
        ...checkpoint,
        snapshot: {
          ...checkpoint.snapshot,
          timestamp: checkpoint.snapshot.timestamp.toISOString(),
        },
      },
    ]);
    expect(entries).toContainEqual({
      type: 'workspace-directories',
      sessionId: 'session',
      directories: [directory],
    });
    expect(
      entries
        .filter((entry) => entry.uuid)
        .map((entry) => [
          entry.uuid,
          entry.parentUuid,
          entry.cwd,
          entry.gitBranch,
        ]),
    ).toEqual([
      ['first', null, worktreeCwd, 'recovery-branch'],
      ['next', 'first', worktreeCwd, 'recovery-branch'],
      ['after', 'next', worktreeCwd, 'recovery-branch'],
    ]);
    const resumed = await store.repository().resolveSession(writer.filePath, {
      sessionId: 'session',
    });
    expect(resumed!.chain.map((entry) => entry.uuid)).toEqual([
      'first',
      'next',
      'after',
    ]);
  });

  // 【補足】メッセージ本体の書き込みは成功（コミット済み）し、その後に追記されるメタデータ末尾
  // （last-prompt など）の更新だけが失敗した場合のテスト。呼び出し元にはエラーが返るが、
  //   - 続けて別のメッセージを書けば、親はコミット済みの summary になる
  //   - 同じ [next, summary] を再送しても next は重複しない
  // ことを確認する。「エラー＝何も書かれていない」と決めつけて再送すると重複する問題を防ぐ。
  it('does not duplicate committed messages when only the metadata tail failed', async () => {
    const f = await fixture();
    await f.writer.recordMessages([user('first', 'start')]);
    const next = user('next', 'continue');
    // Force a metadata refresh after the message batch has committed.
    // （訳）メッセージのバッチがコミットされた後にメタデータの更新が走るよう強制する。
    await f.writer.recordCustomTitle('title');
    f.setFailure((text) => text.includes('"type":"last-prompt"'));
    // A completed assistant triggers the separate metadata-tail refresh.
    // （訳）完了した assistant メッセージが、別処理としてのメタデータ末尾の更新を引き起こす。
    const summary = {
      type: 'assistant',
      uuid: 'summary',
      timestamp: next.timestamp,
      message: {
        role: 'assistant',
        id: 'assistant-final',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
      },
    } as unknown as Message;
    await expect(f.writer.recordMessages([next, summary])).rejects.toBe(
      f.failure,
    );
    f.setFailure(() => false);
    // Even a caller that proceeds directly has the committed parent cursor.
    // （訳）（再送せずに）そのまま次へ進む呼び出し元でも、コミット済みの親カーソル（直前メッセージの位置）を使える。
    await f.writer.recordMessages([user('after', 'another request')]);
    expect(
      (await f.entries()).find((entry) => entry.uuid === 'after')?.parentUuid,
    ).toBe('summary');
    await f.writer.recordMessages([next, summary]);
    await f.writer.flush();
    expect(
      (await f.entries()).filter((entry) => entry.uuid === 'next'),
    ).toHaveLength(1);
  });
});
