/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as atomicWriter from '@qwen-code/qwen-code-core/atomicFileWrite';
import type * as vscode from 'vscode';
import { ConversationStore, type Conversation } from './conversationStore.js';

// 【補足】このファイルの役割: ConversationStore（conversationStore.ts）のユニットテスト。
// ConversationStore は VS Code 拡張のチャット画面の会話履歴を、拡張専用ストレージの
// conversations/ ディレクトリへ「1 会話 = 1 JSON ファイル（ファイル名は ID の SHA-256）」で保存する。
// 利用元は webview/providers/WebViewProvider.ts や MessageHandler.ts。
// このテストは実ファイルシステム（OS の一時ディレクトリ）を使い、次の観点を検証する:
//   - 旧形式（VS Code の globalState に全会話を保存）からファイルへの移行と、失敗時の安全性
//   - メッセージ 0 件の下書き（draft）はファイルを作らないこと
//   - 複数インスタンスからの同時更新が直列化され、取りこぼしが無いこと
//   - 書き込み・リネーム失敗時に既存データを壊さないこと、壊れた JSON を上書きしないこと
// fs の障害（ディスクフル等）は vi.spyOn で特定の呼び出しだけ失敗させて再現している。

// 【補足】本物の node:fs/promises をそのまま再エクスポートするだけのモック。
// ESM のモジュール名前空間オブジェクトのプロパティは書き換え不可なので、そのままでは
// vi.spyOn(fs, 'link') などで差し替えられない。vi.mock を通すと差し替え可能なオブジェクトになり、
// テストごとに特定の関数だけ失敗させられるようになる。下の atomicFileWrite も同じ目的。
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

vi.mock(
  '@qwen-code/qwen-code-core/atomicFileWrite',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/atomicFileWrite')
    >()),
  }),
);

// 【補足】テストごとに作る一時ディレクトリ（拡張の globalStorageUri の代わり）。
let directory: string;

// 【補足】ユーザーメッセージ 1 件を持つ会話のテストデータを作る。
function conversation(id = 'session-1'): Conversation {
  return {
    id,
    title: 'Conversation',
    messages: [{ role: 'user', content: 'first', timestamp: 1 }],
    createdAt: 1,
    updatedAt: 1,
  };
}

// 【補足】会話 ID から保存先ファイルパスを計算する（本体と同じ規則: SHA-256 の 16 進文字列 + .json）。
// テスト側でファイルを直接読んだり壊したりするために使う。
function filePath(id: string): string {
  return path.join(
    directory,
    'conversations',
    `${createHash('sha256').update(id).digest('hex')}.json`,
  );
}

// 【補足】偽の vscode.ExtensionContext を作り、ConversationStore を生成する。
//   - globalState は Map で再現。legacy を渡すと旧形式の 'conversations' キーに会話配列を入れておく
//   - 'qwenCodeInfoMessageShown' は移行と無関係なフラグで、移行後も消えないことの確認に使う
//   - get/update で structuredClone（深いコピー）するのは、本物の globalState が
//     値をシリアライズして保存するのを真似て、参照の共有による誤検出を防ぐため
// 戻り値の context を使って new ConversationStore(context) し直すと、
// 「拡張を再起動して読み直した」状況を再現できる。
function createStore(legacy?: Conversation[]) {
  const state = new Map<string, unknown>([['qwenCodeInfoMessageShown', true]]);
  if (legacy) state.set('conversations', structuredClone(legacy));
  const update = vi.fn(async (key: string, value: unknown) => {
    if (value === undefined) state.delete(key);
    else state.set(key, structuredClone(value));
  });
  const context = {
    globalStorageUri: { fsPath: directory },
    globalState: {
      get: (key: string) => structuredClone(state.get(key)),
      update,
    },
  } as unknown as vscode.ExtensionContext;
  return { store: new ConversationStore(context), context, state, update };
}

describe('ConversationStore', () => {
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-conversations-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  // 【補足】旧形式からの移行の正常系。メッセージのある会話はファイルへ書き出され、
  // 移行完了後に globalState の 'conversations' キーだけが 1 回削除される（他のフラグは残る）。
  // 新しいインスタンス（再起動相当）からもファイル経由で読めることを確認する。
  // 空の会話（messages: []）も一覧には含まれる。
  it('migrates existing records and preserves flags', async () => {
    const saved = conversation();
    const { store, context, state, update } = createStore([
      saved,
      { ...conversation('empty'), messages: [] },
    ]);

    expect(await store.getAllConversations()).toEqual(
      expect.arrayContaining([
        saved,
        { ...conversation('empty'), messages: [] },
      ]),
    );
    expect(JSON.parse(await fs.readFile(filePath(saved.id), 'utf8'))).toEqual(
      saved,
    );
    expect(update).toHaveBeenCalledExactlyOnceWith('conversations', undefined);
    expect(state.get('qwenCodeInfoMessageShown')).toBe(true);
    expect(
      await new ConversationStore(context).getConversation(saved.id),
    ).toEqual(saved);
  });

  // 【補足】移行の途中失敗と再試行。手順:
  //   1. fs.link（一時ファイルを本来の名前で公開する操作）を 2 件目だけ「disk full」で失敗させる
  //   2. 移行はエラーになり、旧データ（globalState）は消されずに残る。1 件目のファイルだけ出来ている
  //   3. 1 件目のファイルを「別ウィンドウが更新した新しい内容」に書き換えてから再実行する
  //   4. 再移行では既存ファイル（新しい内容）を旧データで上書きせず、残りを移行して旧キーを消す
  // 旧データを先に消すとデータ消失、既存ファイルを上書きすると他ウィンドウの更新が失われるため重要。
  it('retains legacy data on migration failure and retries without replacing newer files', async () => {
    const first = conversation('first');
    const second = conversation('second');
    const { store, state, update } = createStore([first, second]);
    const link = fs.link;
    const publish = vi
      .spyOn(fs, 'link')
      .mockImplementation(async (source, target) => {
        if (target === filePath('second')) throw new Error('disk full');
        return link(source, target);
      });

    await expect(store.getAllConversations()).rejects.toThrow('disk full');
    expect(state.get('conversations')).toEqual([first, second]);
    expect(update).not.toHaveBeenCalled();
    expect(
      await fs.readdir(path.join(directory, 'conversations')),
    ).toHaveLength(1);
    publish.mockRestore();

    const newer = { ...first, title: 'updated by another window' };
    await fs.writeFile(filePath('first'), JSON.stringify(newer));
    expect(await store.getAllConversations()).toEqual(
      expect.arrayContaining([newer, second]),
    );
    expect(state.has('conversations')).toBe(false);
  });

  // 【補足】移行先に壊れた JSON ファイルが既にある場合は、エラーにして旧データを残す
  // （壊れたファイルを正しいものとみなして旧データを消すと、会話が失われるため）。
  it('keeps legacy messages when a migration destination is corrupt', async () => {
    const { store, state } = createStore([conversation()]);
    await fs.mkdir(path.join(directory, 'conversations'));
    await fs.writeFile(filePath('session-1'), '{broken');
    await expect(store.getAllConversations()).rejects.toThrow();
    expect(state.get('conversations')).toEqual([conversation()]);
  });

  // 【補足】ファイルへの書き出しは成功したが、globalState の旧キー削除（update）が失敗したケース。
  // 次回アクセスで再試行して旧キーを消せること、その際ファイルは既にあるので
  // 再書き込み（writeFile）は 1 回しか起きないことを確認する。
  it('can retry when clearing the legacy key fails', async () => {
    const { store, update, state } = createStore([conversation()]);
    const write = vi.spyOn(fs, 'writeFile');
    update.mockRejectedValueOnce(new Error('state write failed'));
    await expect(store.getConversation('session-1')).rejects.toThrow(
      'state write failed',
    );
    expect(state.has('conversations')).toBe(true);
    expect(await store.getConversation('session-1')).toEqual(conversation());
    expect(state.has('conversations')).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  });

  // 【補足】旧形式にあった「メッセージ 0 件の会話」に、移行後にメッセージを追加できること。
  // 空会話も移行時にファイルへ書き出されるので、下書き扱いで消えたりせず、
  // 後から追記した内容が再起動後（新しいインスタンス）でも読めることを確認する。
  it('preserves an empty legacy session for messages after upgrading', async () => {
    const record = { ...conversation(), messages: [] };
    const { store, context, state } = createStore([record]);
    await store.addMessage(record.id, conversation().messages[0]!);
    expect(state.has('conversations')).toBe(false);
    expect(
      await new ConversationStore(context).getConversation(record.id),
    ).toEqual(expect.objectContaining({ messages: conversation().messages }));
  });

  // 【補足】下書き（draft）の扱い。新規会話を何度作っても、保持されるのは最新の空の下書き 1 件だけで、
  // ディスクには何も書かれない（空ファイルが溜まるのを防ぐ）。最初のメッセージを追加した時点で
  // ファイルへ保存される。1MB の大きなメッセージでも globalState（update）は使わず
  // ファイルに保存されることも確認している（globalState は大きなデータに不向き）。
  it('keeps only the current empty draft and persists its first message on disk', async () => {
    const { store, context, update } = createStore();
    for (let i = 0; i < 10; i++) await store.createConversation();
    const draft = await store.createConversation();
    expect(await store.getAllConversations()).toEqual([draft]);
    expect(await fs.readdir(directory)).toEqual([]);

    await store.addMessage(draft.id, {
      role: 'user',
      content: 'x'.repeat(1024 * 1024),
      timestamp: 1,
    });
    await store.addMessage(draft.id, {
      role: 'assistant',
      content: 'done',
      timestamp: 2,
    });
    expect(update).not.toHaveBeenCalled();
    const reopened = await new ConversationStore(context).getAllConversations();
    expect(reopened).toHaveLength(1);
    expect(
      reopened[0]?.messages.map((message) => message.content.length),
    ).toEqual([1024 * 1024, 4]);
  });

  // 【補足】並行更新の直列化。別々の ConversationStore インスタンス（サイドバーとエディタタブの
  // チャット画面を想定）から同じ会話へ Promise.all で同時に追記しても、両方のメッセージが
  // 順番どおり残ること（後勝ちで片方が消えない）を確認する。
  // また無関係な会話 'other' のファイルは触られない（stat の結果が変わらない）ことも見る。
  it('updates only the selected conversation and serializes concurrent store mutations', async () => {
    const { store, context } = createStore();
    await store.upsertConversation(conversation('other'));
    await store.upsertConversation(conversation());
    const otherBefore = await fs.stat(filePath('other'));
    const secondStore = new ConversationStore(context);
    await Promise.all([
      store.addMessage('session-1', {
        role: 'assistant',
        content: 'reply',
        timestamp: 2,
      }),
      secondStore.addMessage('session-1', {
        role: 'user',
        content: 'next',
        timestamp: 3,
      }),
    ]);
    expect(
      (await store.getConversation('session-1'))?.messages.map(
        (message) => message.content,
      ),
    ).toEqual(['first', 'reply', 'next']);
    expect(await fs.stat(filePath('other'))).toEqual(otherBefore);
  });

  // 【補足】既存会話の上書きはアトミック書き込み（atomicWriteFile: 一時ファイルに書いてから
  // rename で置き換える方式）で行う。それを 1 回だけ失敗させ、
  //   - 元のファイル内容がそのまま残る（中途半端な内容にならない）
  //   - 一時ファイルのゴミが残らない（ディレクトリ内は 1 ファイルのみ）
  //   - その後の再試行は成功する
  // ことを確認する。
  it('preserves the previous disk record and can retry after a failed atomic replacement', async () => {
    const { store } = createStore();
    await store.upsertConversation(conversation());
    const rename = vi
      .spyOn(atomicWriter, 'atomicWriteFile')
      .mockRejectedValueOnce(new Error('write failed'));
    await expect(
      store.addMessage('session-1', {
        role: 'assistant',
        content: 'reply',
        timestamp: 2,
      }),
    ).rejects.toThrow('write failed');
    rename.mockRestore();
    expect(await store.getConversation('session-1')).toEqual(conversation());
    expect(
      await fs.readdir(path.join(directory, 'conversations')),
    ).toHaveLength(1);
    await store.addMessage('session-1', {
      role: 'assistant',
      content: 'retry',
      timestamp: 3,
    });
    expect((await store.getConversation('session-1'))?.messages).toHaveLength(
      2,
    );
  });

  // 【補足】replaceMessages() は渡された配列をコピーして保存するので、呼び出し側が後から
  // 配列の中身を書き換えても保存内容に影響しない。存在しない会話には false を返す。
  // `'user' as const` はリテラル型 'user' として扱わせる指定（string に広がると型エラーになるため）。
  it('replaces messages without retaining caller references', async () => {
    const { store } = createStore([conversation()]);
    const replacement = [
      { role: 'user' as const, content: 'replacement', timestamp: 3 },
    ];
    expect(await store.replaceMessages('session-1', replacement)).toBe(true);
    replacement[0]!.content = 'mutated';
    expect(
      (await store.getConversation('session-1'))?.messages[0]?.content,
    ).toBe('replacement');
    expect(await store.replaceMessages('missing', [])).toBe(false);
  });

  // 【補足】会話 ID の付け替え。チャット画面では仮 ID（draft）で会話を始め、CLI 側で
  // セッション ID が確定した後に本来の ID へリネームする。メッセージと「現在の会話 ID」が
  // 新 ID に引き継がれること、同じ ID へのリネームは成功扱い、存在しない ID は false を確認する。
  it('renames a persisted ID, preserving messages and current ID', async () => {
    const { store } = createStore([conversation('draft')]);
    store.setCurrentConversationId('draft');
    expect(await store.renameConversationId('draft', 'session-1')).toBe(true);
    expect(await store.getConversation('draft')).toBeNull();
    expect((await store.getConversation('session-1'))?.messages).toEqual(
      conversation().messages,
    );
    expect(store.getCurrentConversationId()).toBe('session-1');
    expect(await store.renameConversationId('session-1', 'session-1')).toBe(
      true,
    );
    expect(await store.renameConversationId('missing', 'new')).toBe(false);
  });

  // 【補足】リネームの安全性。リネーム先 ID が既に存在するなら上書きせず false を返す。
  // 新ファイルの公開（fs.link）が失敗した場合は例外になり、元の会話も現在の会話 ID も変わらない。
  it('does not overwrite an existing rename target or remove the source on failure', async () => {
    const { store } = createStore([
      conversation('source'),
      conversation('target'),
    ]);
    store.setCurrentConversationId('source');
    expect(await store.renameConversationId('source', 'target')).toBe(false);
    const publish = vi
      .spyOn(fs, 'link')
      .mockRejectedValueOnce(new Error('disk full'));
    await expect(store.renameConversationId('source', 'new')).rejects.toThrow(
      'disk full',
    );
    publish.mockRestore();
    expect(await store.getConversation('source')).toEqual(
      conversation('source'),
    );
    expect(await store.getConversation('target')).toEqual(
      conversation('target'),
    );
    expect(store.getCurrentConversationId()).toBe('source');
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
  // リネーム後の後片付け（一時ファイル .tmp の削除 / 旧 ID ファイルの削除）が失敗しても、
  // 新 ID での保存は完了しているのでリネームは成功扱いにする。後片付けの失敗は警告ログだけで済ませる。
  // 旧ファイルの削除に失敗した場合は、旧 ID の会話がそのまま読める状態で残る。
  it.each(['temporary', 'source'])(
    'completes an ID rename when %s file cleanup fails',
    async (failure) => {
      const { store } = createStore([conversation('source')]);
      await store.getConversation('source');
      store.setCurrentConversationId('source');
      const remove = fs.rm;
      vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (
          failure === 'temporary'
            ? String(target).endsWith('.tmp')
            : target === filePath('source')
        ) {
          throw new Error('file busy');
        }
        return remove(target, options);
      });
      expect(await store.renameConversationId('source', 'target')).toBe(true);
      expect(store.getCurrentConversationId()).toBe('target');
      expect((await store.getConversation('target'))?.messages).toEqual(
        conversation().messages,
      );
      expect(await store.getConversation('source')).toEqual(
        failure === 'source' ? conversation('source') : null,
      );
    },
  );

  // 【補足】2 つの観点を検証する:
  //   - 空の下書きをリネームしてもファイルは作られない（メモリ上の ID が変わるだけ）
  //   - ID に '../../escape' のようなパス文字が含まれても、ファイル名は ID のハッシュなので
  //     conversations/ ディレクトリの外にファイルが作られない（パストラバーサル対策）
  it('renames an empty draft without persisting it and keeps ID paths contained', async () => {
    const { store } = createStore();
    const draft = await store.createConversation();
    expect(await store.renameConversationId(draft.id, '../../escape')).toBe(
      true,
    );
    expect(await fs.readdir(directory)).toEqual([]);
    await store.addMessage('../../escape', conversation().messages[0]!);
    expect((await store.getConversation('../../escape'))?.id).toBe(
      '../../escape',
    );
    expect(await fs.readdir(path.join(directory, 'conversations'))).toEqual([
      path.basename(filePath('../../escape')),
    ]);
  });

  // 【補足】upsert（無ければ作成、あれば更新）と削除の検証。保存後に呼び出し側のオブジェクトを
  // 書き換えても保存内容は変わらないこと、削除すると現在の会話 ID もクリアされること、
  // 存在しない ID の削除はエラーにならないことを確認する。
  it('upserts and deletes persisted conversations', async () => {
    const { store, context } = createStore();
    const record = conversation();
    await store.upsertConversation(record);
    record.title = 'new title';
    record.messages = [{ role: 'assistant', content: 'new', timestamp: 2 }];
    await store.upsertConversation(record);
    record.title = 'mutated';
    expect((await store.getConversation('session-1'))?.title).toBe('new title');
    expect(await store.getAllConversations()).toHaveLength(1);
    await store.deleteConversation('session-1');
    expect(store.getCurrentConversationId()).toBeNull();
    expect(await new ConversationStore(context).getAllConversations()).toEqual(
      [],
    );
    await store.deleteConversation('missing');
  });

  // 【補足】truncateFromUserTurn(id, n) は n 番目（0 始まり）のユーザー発言以降を削除する
  // （過去の発言を編集して再送信する機能で使う）。例: [user0, asst, user1, asst] で n=1 → [user0, asst]。
  //   - 存在しないターン番号（4）や存在しない会話は false
  //   - n=0（最初の発言から巻き戻し）ではメッセージ 0 件になるが、ファイルは削除せず空のまま残る。
  //     残しておかないと、直後に replaceMessages() で元に戻す（ロールバック）ことができない
  it('truncates user turns and preserves an empty persisted record for first-turn rollback', async () => {
    const record = conversation();
    record.messages.push(
      { role: 'assistant', content: 'reply', timestamp: 2 },
      { role: 'user', content: 'second', timestamp: 3 },
      { role: 'assistant', content: 'second reply', timestamp: 4 },
    );
    const { store, context } = createStore([record]);
    expect(await store.truncateFromUserTurn(record.id, 1)).toBe(true);
    expect((await store.getConversation(record.id))?.messages).toEqual(
      record.messages.slice(0, 2),
    );
    expect(await store.truncateFromUserTurn(record.id, 4)).toBe(false);
    expect(await store.truncateFromUserTurn(record.id, 0)).toBe(true);
    expect(
      (await new ConversationStore(context).getConversation(record.id))
        ?.messages,
    ).toEqual([]);
    expect(await store.replaceMessages(record.id, record.messages)).toBe(true);
    expect((await store.getConversation(record.id))?.messages).toEqual(
      record.messages,
    );
    expect(await store.truncateFromUserTurn('missing', 0)).toBe(false);
  });

  // 【補足】ファイルが壊れた JSON になっている場合、「履歴なし」とみなして新しい内容で
  // 上書きすると元の会話を復旧できなくなる。そこでエラーにし、ファイルは壊れたまま残すことを確認する。
  it('reports corrupt JSON instead of overwriting it with empty history', async () => {
    const { store } = createStore([conversation()]);
    await store.getConversation('session-1');
    await fs.writeFile(filePath('session-1'), '{broken');
    await expect(
      store.addMessage('session-1', conversation().messages[0]!),
    ).rejects.toThrow();
    expect(await fs.readFile(filePath('session-1'), 'utf8')).toBe('{broken');
  });
});
