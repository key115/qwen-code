/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-terminal-identity-store.ts の FileManagedTerminalIdentityStore
// （終端状態を「識別子ごとに 1 ファイル・書き込み 1 回限り」で固定する派生インデックス）を、実際の利用者である
// FileManagedActivationStore（managed-activation-store.ts）と FileManagedSessionInbox（managed-session-inbox.ts）の
// readTerminal / enqueue / admit を通して検証する。一時ディレクトリに実ファイルを作る結合寄りのテスト。
// 主な検証観点:
// - 終端状態の実体化（materialize）と再オープン後の読み出し、ファイル権限（0600 / 0700）。
// - 未終端・別ジャーナル由来（orphan）・別 ID のレコードを終端として扱わないこと。
// - インデックス破損（サイズ・ダイジェスト・識別子・結果の改ざん）を検出して拒否し、ジャーナルを変更しないこと。
// - 書き込み途中の障害（write / fsync / link / ディレクトリ fsync）でも、ジャーナル上の終端確定と再生（replay）が保たれること。
// - シンボリックリンク経由の書き込み・読み出しを拒否すること（セキュリティ）。
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FileManagedActivationStore,
  type ManagedActivationDescriptor,
} from './managed-activation-store.js';
import { ManagedPromptAdmissionController } from './managed-prompt-admission.js';
import {
  FileManagedSessionInbox,
  managedSessionPayloadRef,
} from './managed-session-inbox.js';

// 【補足】障害注入（fault injection）用の共有状態。vi.hoisted で vi.mock のファクトリより先に初期化する。
// phase に値を入れると、そのフェーズのファイル操作だけが失敗するようになる。
const fault = vi.hoisted(() => ({
  phase: undefined as
    | 'write'
    | 'file-sync'
    | 'link'
    | 'directory-sync'
    | undefined,
}));

// 【補足】node:fs/promises を部分的にモックする（他の関数は実物のまま）。
// - open: `.terminal-identities` 配下の `.pending-*` 一時ファイルを開いたときは、writeFile（'write' なら
//   'torn' と途中まで書いて失敗）と sync（'file-sync'）に障害を仕込む。ディレクトリ自体を開いた場合は
//   sync に 'directory-sync' の障害を仕込む。
// - link: 'link' フェーズでハードリンクによる公開を失敗させる。
// `.bind(handle)` は元メソッドの this を固定してから差し替えるため（Java のメソッド参照に近い）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>) => {
      const handle = await original.open(...args);
      const pending =
        path.basename(String(args[0])).startsWith('.pending-') &&
        path.dirname(String(args[0])).endsWith('.terminal-identities');
      const directory = String(args[0]).endsWith('.terminal-identities');
      const write = handle.writeFile.bind(handle);
      const sync = handle.sync.bind(handle);
      handle.writeFile = async (...writeArgs) => {
        if (pending && fault.phase === 'write') {
          await write('torn');
          throw new Error('terminal write failed');
        }
        return write(...writeArgs);
      };
      handle.sync = async () => {
        if (
          (pending && fault.phase === 'file-sync') ||
          (directory && fault.phase === 'directory-sync')
        ) {
          throw new Error(`terminal ${fault.phase} failed`);
        }
        return sync();
      };
      return handle;
    },
    link: async (...args: Parameters<typeof original.link>) => {
      if (fault.phase === 'link') throw new Error('terminal link failed');
      return original.link(...args);
    },
  };
});

// 【補足】共通のテストデータ。input は受信箱（inbox）メッセージの識別子、activation は同じ識別子に対応する
// 起動（activation）記述子。payloadRef は input から導出され、両者を結びつける。
const activationLimits = { maxQueued: 10, maxQueuedPerTenant: 10 };
const inboxLimits = { maxPending: 10, maxPendingPerTenant: 10 };
const input = { tenantId: 'tenant', sessionId: 'session', messageId: 'first' };
const activation: ManagedActivationDescriptor = {
  tenantId: input.tenantId,
  sessionId: input.sessionId,
  activationId: input.messageId,
  payloadRef: managedSessionPayloadRef(input),
  reason: 'user_message',
  recovery: 'replay_safe',
};

describe('durable terminal identity lookup', () => {
  let root: string;
  let activationPath: string;
  let inboxPath: string;

  // 【補足】テストごとに一時ディレクトリを作り、終了後に障害設定を解除してディレクトリを削除する。
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'managed-terminal-'));
    activationPath = path.join(root, 'activations.jsonl');
    inboxPath = path.join(root, 'inbox.jsonl');
  });

  afterEach(async () => {
    fault.phase = undefined;
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】ヘルパー: activation を enqueue → claim（ワーカーがリース取得）→ release（completed で完了）し、
  // 終端状態になった activation を持つストアを返す。`!` は claim の戻り値が undefined でないことの宣言。
  async function released() {
    const store = await FileManagedActivationStore.open(activationPath, {
      clock: () => 100,
    });
    await store.enqueue(activation, activationLimits);
    const lease = (await store.claim(activation, 'worker', 1000))!;
    await store.release(lease, 'completed');
    return store;
  }

  // 【補足】ヘルパー: `<ジャーナル>.terminal-identities/` にレコードがちょうど 1 件あり、ファイル名が
  // 「識別子の SHA-256（64 桁 hex）.json」であることを確認し、そのパスを返す。
  async function recordPath(file: string) {
    const directory = `${file}.terminal-identities`;
    const names = await readdir(directory);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[a-f0-9]{64}\.json$/);
    return path.join(directory, names[0]!);
  }

  // 【補足】終端状態が初回の readTerminal でファイル化され、内容がジャーナルの状態と一致（lease は含まない）、
  // 権限が 0600/0700 であること。返り値を呼び出し側が書き換えても保存内容に影響せず、再オープン後の
  // readTerminal・重複 enqueue（created: false）でも元の状態が返り、ジャーナルが一切追記されないこと。
  it('materializes an original terminal and reads it after reopening', async () => {
    const store = await released();
    const original = store.get(activation);
    const journal = await readFile(activationPath);
    const result = await store.readTerminal(activation);
    expect(result).toEqual(original);
    expect(result).not.toHaveProperty('lease');
    const file = await recordPath(activationPath);
    const record = JSON.parse(await readFile(file, 'utf8'));
    expect(record).toMatchObject({
      v: 1,
      kind: 'activation',
      identity: ['tenant', 'session', 'first'],
      terminal: original,
    });
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    }
    (result!.descriptor as { payloadRef: string }).payloadRef =
      'caller mutation';
    const reopened = await FileManagedActivationStore.open(activationPath);
    expect(await reopened.readTerminal(activation)).toEqual(original);
    expect(await reopened.enqueue(activation, activationLimits)).toEqual({
      created: false,
      activation: original,
    });
    expect(await readFile(activationPath)).toEqual(journal);
  });

  // 【補足】別ジャーナル（other）のインデックスにコピーされた孤児レコードは、そのジャーナルでは終端でないので無視され、
  // 新規 enqueue も通常どおり作成されること。テナント ID / セッション ID が異なる識別子も終端として返さないこと。
  it('does not expose active, missing or orphan identities as terminals', async () => {
    const store = await released();
    await store.readTerminal(activation);
    const orphan = await recordPath(activationPath);
    const otherPath = path.join(root, 'other.jsonl');
    const other = await FileManagedActivationStore.open(otherPath);
    await mkdir(`${otherPath}.terminal-identities`);
    await copyFile(
      orphan,
      path.join(`${otherPath}.terminal-identities`, path.basename(orphan)),
    );
    expect(await other.readTerminal(activation)).toBeUndefined();
    expect(await other.enqueue(activation, activationLimits)).toMatchObject({
      created: true,
    });
    expect(await other.readTerminal(activation)).toBeUndefined();
    expect(
      await store.readTerminal({ ...activation, tenantId: 'another' }),
    ).toBeUndefined();
    expect(
      await store.readTerminal({ ...activation, sessionId: 'another' }),
    ).toBeUndefined();
  });

  // 【補足】インデックスファイルが消えても、重複 enqueue 時にジャーナルの終端状態から同じバイト列で再構築され、
  // 再受理（runnable への追加）やジャーナル追記は起きないこと。
  it('rebuilds a missing index without admitting or appending again', async () => {
    const store = await released();
    const original = await store.readTerminal(activation);
    const file = await recordPath(activationPath);
    const bytes = await readFile(file);
    await rm(file);
    const journal = await readFile(activationPath);
    expect(await store.enqueue(activation, activationLimits)).toEqual({
      created: false,
      activation: original,
    });
    expect(await readFile(file)).toEqual(bytes);
    expect(await readFile(activationPath)).toEqual(journal);
    expect(store.listRunnable()).toEqual([]);
  });

  // 【補足】インデックスの改ざん 4 種（サイズ変更・ダイジェスト・識別子・結果）をそれぞれ検出し、
  // readTerminal と enqueue が 'Terminal identity' エラーで失敗すること（ジャーナルは不変、runnable も増えない）。
  // 元のバイト列に戻せば再び読めることも確認する（一時的な不整合からの回復）。
  it.each(['size', 'digest', 'identity', 'outcome'] as const)(
    'refuses a conflicting %s without another admission or journal mutation',
    async (damage) => {
      const store = await released();
      await store.readTerminal(activation);
      const file = await recordPath(activationPath);
      const original = await readFile(file);
      const record = JSON.parse(original.toString());
      if (damage === 'size') {
        await writeFile(file, Buffer.alloc(original.length + 1));
      } else {
        if (damage === 'digest') record.digest = '0'.repeat(64);
        if (damage === 'identity') record.identity[0] = 'xxxxxx';
        if (damage === 'outcome') record.terminal.outcome = 'failed';
        await writeFile(file, `${JSON.stringify(record)}\n`);
      }
      const journal = await readFile(activationPath);
      await expect(store.readTerminal(activation)).rejects.toThrow(
        /Terminal identity/,
      );
      await expect(store.enqueue(activation, activationLimits)).rejects.toThrow(
        /Terminal identity/,
      );
      expect(await readFile(activationPath)).toEqual(journal);
      expect(store.listRunnable()).toEqual([]);
      await writeFile(file, original);
      expect(await store.readTerminal(activation)).toEqual(
        store.get(activation),
      );
    },
  );

  // 【補足】インデックス公開の各フェーズで障害を起こしても、readTerminal は失敗するがストアは停止
  // （haltedError）せず、ジャーナルは変わらず、`.pending-*` 一時ファイルも残らないこと。障害解除後に再オープンすれば
  // 重複 enqueue は元の終端状態を返す（終端の確定はジャーナル側にあり、インデックスは派生物にすぎないため）。
  // Windows ではディレクトリの fsync ができないため 'directory-sync' を除外している。
  it.each(
    (['write', 'file-sync', 'link', 'directory-sync'] as const).filter(
      (phase) => phase !== 'directory-sync' || process.platform !== 'win32',
    ),
  )(
    'preserves terminal acknowledgement and replay when %s publication fails',
    async (phase) => {
      fault.phase = phase;
      const store = await released();
      const original = store.get(activation);
      const journal = await readFile(activationPath);
      await expect(store.readTerminal(activation)).rejects.toThrow(
        /terminal .* failed/,
      );
      expect(store.haltedError).toBeUndefined();
      expect(await readFile(activationPath)).toEqual(journal);
      expect(
        await readdir(`${activationPath}.terminal-identities`),
      ).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^\.pending-/)]),
      );
      fault.phase = undefined;
      const reopened = await FileManagedActivationStore.open(activationPath);
      expect(await reopened.enqueue(activation, activationLimits)).toEqual({
        created: false,
        activation: original,
      });
      expect(await readFile(activationPath)).toEqual(journal);
    },
  );

  // 【補足】インデックスのパスがディレクトリでない（通常ファイル）場合、readTerminal は 'real directory' エラーに
  // なるが、activation の release や inbox のキャンセルといった終端への状態変更自体は成功し、永続化されること。
  it('keeps terminal mutations independent of an unavailable index', async () => {
    await writeFile(`${activationPath}.terminal-identities`, 'not a directory');
    const store = await released();
    await expect(store.readTerminal(activation)).rejects.toThrow(
      /real directory/,
    );
    expect(store.get(activation)).toMatchObject({
      status: 'released',
      outcome: 'completed',
    });
    const reopened = await FileManagedActivationStore.open(activationPath);
    expect(reopened.get(activation)).toEqual(store.get(activation));

    await writeFile(`${inboxPath}.terminal-identities`, 'not a directory');
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    await inbox.admit({ ...input, payload: {} }, inboxLimits);
    await expect(inbox.requestCancel(input)).resolves.toMatchObject({
      state: 'finished',
    });
    await expect(inbox.readTerminal(input)).rejects.toThrow(/real directory/);
  });

  // 【補足】inbox のペイロードは正規化（canonical）して比較される: キー順の違いや -0 と 0 の違いは同一扱いで
  // 重複 admit は元のメッセージを返し、値が異なれば 'different data' で拒否する。
  // キャンセルで終端になったメッセージは fence を持たず、activationReady も false のままであること。
  it('replays canonical inbox payloads and preserves cancellation without a fence', async () => {
    const inbox = await FileManagedSessionInbox.open(inboxPath, {
      clock: () => 100,
    });
    await inbox.admit({ ...input, payload: { a: -0, b: 1 } }, inboxLimits);
    const original = await inbox.requestCancel(input);
    expect(await inbox.readTerminal(input)).toEqual(original);
    expect(original).not.toHaveProperty('fence');
    expect(original.activationReady).toBe(false);
    const reopened = await FileManagedSessionInbox.open(inboxPath);
    expect(
      await reopened.admit({ ...input, payload: { b: 1, a: 0 } }, inboxLimits),
    ).toEqual({
      created: false,
      message: original,
    });
    await expect(
      reopened.admit({ ...input, payload: { a: 1, b: 1 } }, inboxLimits),
    ).rejects.toThrow(/different data/);
    expect(await reopened.readTerminal(input)).toEqual(original);
  });

  // 【補足】inbox 側が未完了（activation 準備済み）のまま、activation 側は既に完了済みというクラッシュ後の状態を作り、
  // ManagedPromptAdmissionController.reconcile() が再投入しても新しい実行を作らず（readied: 0、runnable 空）、
  // 元の終端状態を返すことを確認する（二重実行の防止）。
  it('reconciles an unfinished inbox against the original released activation', async () => {
    const store = await released();
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    await inbox.admit(
      { ...input, payload: { prompt: 'original' } },
      inboxLimits,
    );
    await inbox.markActivationReady(input);
    const reopened = await FileManagedActivationStore.open(activationPath);
    const controller = new ManagedPromptAdmissionController(
      await FileManagedSessionInbox.open(inboxPath),
      { submit: (value) => reopened.enqueue(value, activationLimits) },
      inboxLimits,
    );
    expect(await controller.reconcile()).toEqual({ inspected: 1, readied: 0 });
    expect(reopened.listRunnable()).toEqual([]);
    expect(await reopened.readTerminal(activation)).toEqual(
      store.get(activation),
    );
    expect(inbox.listPending()).toHaveLength(1);
    await recordPath(activationPath);
  });

  // 【補足】inbox の重複 admit は永続インデックス（kind: 'inbox'）の終端レコードで応答し、
  // そのレコードが破損していれば拒否して、ジャーナル・メモリ上の状態・保留一覧を変えないこと。
  it('uses the durable inbox record for duplicate replay and refuses corruption', async () => {
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    const message = { ...input, payload: { prompt: 'original' } };
    await inbox.admit(message, inboxLimits);
    const original = await inbox.requestCancel(input);
    expect(await inbox.admit(message, inboxLimits)).toEqual({
      created: false,
      message: original,
    });
    const file = await recordPath(inboxPath);
    const record = JSON.parse(await readFile(file, 'utf8'));
    expect(record.kind).toBe('inbox');
    record.digest = '0'.repeat(64);
    await writeFile(file, `${JSON.stringify(record)}\n`);
    const journal = await readFile(inboxPath);
    await expect(inbox.admit(message, inboxLimits)).rejects.toThrow(
      /Terminal identity/,
    );
    expect(await readFile(inboxPath)).toEqual(journal);
    expect(inbox.get(input)).toEqual(original);
    expect(inbox.listPending()).toEqual([]);
  });

  // 【補足】非同期の順序保証: 進行中の状態変更（cancelQueued / requestCancel）の後に readTerminal が実行されること、
  // かつ呼び出し時点の識別子を複製して使うので、呼び出し後に引数オブジェクトを書き換えても結果に影響しないこと。
  // Promise を await せずに保持し、後から await することで実行順を検査している。
  it('orders lookup after pending mutations and captures the call-time identity', async () => {
    const store = await FileManagedActivationStore.open(activationPath);
    await store.enqueue(activation, activationLimits);
    const cancelling = store.cancelQueued(activation);
    const identity = { ...activation };
    const lookup = store.readTerminal(identity);
    identity.activationId = 'different';
    await cancelling;
    expect(await lookup).toEqual(store.get(activation));

    const inbox = await FileManagedSessionInbox.open(inboxPath);
    await inbox.admit({ ...input, payload: {} }, inboxLimits);
    const finishing = inbox.requestCancel(input);
    const messageIdentity = { ...input };
    const messageLookup = inbox.readTerminal(messageIdentity);
    messageIdentity.messageId = 'different';
    expect(await messageLookup).toEqual(await finishing);
  });

  // 【補足】レコードファイル自体がシンボリックリンクの場合、およびインデックスディレクトリがシンボリックリンクの場合の
  // 両方を拒否すること（リンク経由で外部ファイルを読み書きさせない）。Windows ではシンボリックリンク作成に
  // 権限が要るためスキップする。
  it.skipIf(process.platform === 'win32')(
    'refuses symlinked index directories and leaf records',
    async () => {
      const store = await released();
      await store.readTerminal(activation);
      const file = await recordPath(activationPath);
      const outside = path.join(root, 'outside.json');
      await copyFile(file, outside);
      await rm(file);
      await symlink(outside, file);
      await expect(store.readTerminal(activation)).rejects.toThrow();
      await rm(`${activationPath}.terminal-identities`, { recursive: true });
      const outsideDirectory = path.join(root, 'outside');
      await mkdir(outsideDirectory);
      await symlink(
        outsideDirectory,
        `${activationPath}.terminal-identities`,
        'dir',
      );
      await expect(store.readTerminal(activation)).rejects.toThrow(
        /real directory/,
      );
    },
  );
});
