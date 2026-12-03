/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Managed セッションの「メタデータ系ドメインレコード」
// （session_metadata = タイトル、session_source = 作成元）のコミットと読み取りを、実ファイルを使って
// 結合テストする。主な対象:
// - ./managed-session-authority.ts の LocalManagedSessionAuthority.commitDomainRecord()
//   （改訂番号の連鎖・コマンド再試行の冪等リプレイ・ホスト側タイトルの順序フェンス）
// - ../utils/sessionStorageUtils.ts の readManagedSessionTitleInfoSync / readManagedSessionSourceSync
//   （セッション一覧用の同期読み取り。コミットマーカーが揃った記録だけを見る）
// - ../services/sessionService.ts の SessionService（従来 = legacy の rename/fork を Managed セッションで
//   拒否すること、削除時のリソース掃除、封印（sealed）済みセッションでの保守操作）
// 一時ディレクトリに runtime/ と chats/ を作り、ジャーナル（JSONL）とリソースストアを本物で動かす。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '../services/sessionService.js';
import {
  getSessionWriterLockPath,
  SessionWriterLease,
} from '../services/session-writer-lease.js';
import { Storage } from '../config/storage.js';
import { isManagedSessionTranscriptSync } from '../utils/sessionStorageUtils.js';
import {
  readManagedSessionTitleInfoSync,
  readManagedSessionSourceSync,
  readSessionTitleInfoFromFileSync,
} from '../utils/sessionStorageUtils.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る（vi.mock はファイル先頭へ
// 巻き上げられるため、普通の const はまだ初期化されていない）。テストから有効/無効を切り替える旗。
const enablement = vi.hoisted(() => ({ sessionMetadata: true }));

// Lets a test disable session_metadata as a build that removed the domain
// would: the enabled list is a constant, so enablement flips only here.
//
// 日本語
// ドメインを取り除いたビルドと同じように、テストから session_metadata を無効化できるようにする。
// 有効ドメインの一覧は定数なので、有効/無効を切り替えられるのはこのモックだけである。
// 【補足】assertManagedSessionDomainEnabled だけを差し替え、他のエクスポートは本物（importOriginal）を使う。
vi.mock('./managed-session-records.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-session-records.js')>();
  return {
    ...actual,
    assertManagedSessionDomainEnabled: (
      domain: Parameters<typeof actual.assertManagedSessionDomainEnabled>[0],
    ) => {
      if (domain === 'session_metadata' && !enablement.sessionMetadata) {
        throw new actual.ManagedSessionRecordError(
          `domain ${domain} is registered but not enabled for submission.`,
        );
      }
      actual.assertManagedSessionDomainEnabled(domain);
    },
  };
});

// 【補足】各テストが作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// 有効化フラグも毎回 true に戻して、テスト間で状態が漏れないようにする。
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  enablement.sessionMetadata = true;
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};

// 【補足】テスト用の作業環境。runtimeBaseDir はロック・リソースの置き場、transcriptPath は
// セッションのジャーナル（JSONL）、store はドメインレコード本体などを保存するリソースストア。
interface Harness {
  runtimeBaseDir: string;
  transcriptPath: string;
  store: LocalManagedSessionResourceStore;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-meta-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
  };
}

// 【補足】書き込みリース（SessionWriterLease = セッションへの排他的な書き込み権）を取得して
// LocalManagedSessionAuthority を開き、run を実行してからリースを解放するヘルパー。
// options.create === false のときは既存ジャーナルを開き直すだけ（「コールドリオープン」= プロセス再起動後の
// 再オープンの再現）。それ以外は definition / root スナップショットを発行して新規作成する。
// Java の try-finally と同様、例外時もリースは必ず解放される。
async function withAuthority<T>(
  harness: Harness,
  run: (authority: LocalManagedSessionAuthority) => Promise<T>,
  options: { create?: boolean } = {},
): Promise<T> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: harness.runtimeBaseDir,
    sessionId,
    transcriptPath: harness.transcriptPath,
  });
  try {
    const create =
      options.create === false
        ? undefined
        : {
            definitionRef: await harness.store.publish(
              'managed-definition',
              Buffer.from('{}', 'utf8'),
            ),
            rootSnapshotRef: await harness.store.publish(
              'managed-root',
              Buffer.from('{}', 'utf8'),
            ),
            createdBy: 'daemon',
          };
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: harness.store,
      ...(create === undefined ? {} : { create }),
    });
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】タイトル変更コマンドの雛形。commandId がコマンドの冪等キー（同じ ID の再送はリプレイ扱い）、
// contentDigest は内容のダイジェスト（同じ ID で内容が違えば拒否される）。
function renameCommand(commandId: string) {
  return {
    operation: 'renameSession',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}

describe('managed session metadata', () => {
  // 【補足】ホスト側から遅れて届いたタイトル（managedRenameRevision が古いもの）をフェンスで拒否することを検証する。
  // 1. 改訂 '2' の後に '1' を書くと managed_session_title_superseded で拒否され、シーケンスは進まない。
  // 2. 同じ改訂 '2' の再送は冪等リプレイ扱い（同じコマンド ID）でシーケンスは進まない。
  // 3. 改訂番号なしのローカル（recorder）による改名後も、保存済みの改訂番号（ウォーターマーク）が引き継がれる。
  // 4. コールドリオープン後も '1' は拒否され、より新しい '3' は受理されてタイトルに反映される。
  // これが無いと、ネットワーク遅延で古いタイトルが新しいタイトルを上書きしてしまう。
  it('fences delayed hosted titles across cold reopen and recorder renames', async () => {
    const harness = await createHarness();
    const write = (
      authority: LocalManagedSessionAuthority,
      revision: string,
      title: string,
    ) =>
      authority.commitDomainRecord(
        renameCommand(`hosted-title:${revision}`),
        {
          domain: 'session_metadata',
          content: { title, managedRenameRevision: revision },
        },
        { class: 'trusted_entry' },
      );
    await withAuthority(harness, async (authority) => {
      await write(authority, '2', 'B');
      const sequence = authority.committedSequence;
      await expect(write(authority, '1', 'A')).rejects.toMatchObject({
        code: 'managed_session_title_superseded',
      });
      expect(authority.committedSequence).toBe(sequence);
      await write(authority, '2', 'B');
      expect(authority.committedSequence).toBe(sequence);
      await authority.commitDomainRecord(
        renameCommand('recorder-title'),
        { domain: 'session_metadata', content: { title: 'Manual' } },
        { class: 'trusted_entry' },
      );
    });
    await withAuthority(harness, async (authority) => {
      const sequence = authority.committedSequence;
      await expect(write(authority, '1', 'A')).rejects.toMatchObject({
        code: 'managed_session_title_superseded',
      });
      expect(authority.committedSequence).toBe(sequence);
      await write(authority, '3', 'A');
    });
    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      )?.title,
    ).toBe('A');
  });
  // 【補足】タイトルをコミットすると revision 1 の managed-session_metadata レコードになり、
  // セッション一覧が使う同期読み取り（readManagedSessionTitleInfoSync）にそのまま反映されることを確認する。
  it('projects a renamed title into the synchronous directory read', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const committed = await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        {
          domain: 'session_metadata',
          content: { title: 'Design review notes', titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      );
      expect(committed.revision).toBe(1);
      expect(committed.recordRef.kind).toBe('managed-session_metadata');
    });

    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toEqual({ title: 'Design review notes', source: 'manual' });
  });

  // 【補足】2 回改名すると最新のタイトルが読まれ、2 つ目の本体が revision 2 と、1 つ目への参照
  // （previousRecordRef）を持つ = 改訂が連結リストのように鎖でつながっていることを確認する。
  it('projects the latest title and chains each revision', async () => {
    const harness = await createHarness();
    const refs: ManagedSessionDurableRef[] = [];
    await withAuthority(harness, async (authority) => {
      refs.push(
        (
          await authority.commitDomainRecord(
            renameCommand('cmd-rename-1'),
            {
              domain: 'session_metadata',
              content: { title: 'First title', titleSource: 'auto' },
            },
            { class: 'trusted_entry' },
          )
        ).recordRef,
      );
      const second = await authority.commitDomainRecord(
        renameCommand('cmd-rename-2'),
        {
          domain: 'session_metadata',
          content: { title: 'Second title', titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      );
      expect(second.revision).toBe(2);
      refs.push(second.recordRef);
    });

    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toEqual({ title: 'Second title', source: 'manual' });

    const body = JSON.parse(
      (await harness.store.read(refs[1])).toString('utf8'),
    ) as { revision: number; previousRecordRef: { resourceId: string } | null };
    expect(body.revision).toBe(2);
    expect(body.previousRecordRef?.resourceId).toBe(refs[0].resourceId);
  });

  // 【補足】同じコマンド ID の再試行（リトライ）は、新しい本体を発行せず、コミット済みの結果を
  // replayed: true として返す（冪等性）。後の改訂が入った後でも元の revision 1 を返すこと、
  // 同じ ID で内容ダイジェストが違うと /different content/ で拒否され、本体も増えないことを検証する。
  // resources/<sessionId>/managed-session_metadata 内のファイル数で「発行されていない」ことを確かめている。
  it('replays a retried domain record command without publishing again', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const content = {
        title: 'First title',
        titleSource: 'auto',
      } as const;
      const first = await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        { domain: 'session_metadata', content },
        { class: 'trusted_entry' },
      );
      const sequence = authority.committedSequence;
      const bodies = path.join(
        harness.runtimeBaseDir,
        'resources',
        sessionId,
        'managed-session_metadata',
      );
      const published = (await fs.readdir(bodies)).length;

      const replay = await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        { domain: 'session_metadata', content },
        { class: 'trusted_entry' },
      );
      expect(replay.revision).toBe(1);
      expect(replay.recordRef).toEqual(first.recordRef);
      expect(replay.receipt).toMatchObject({ replayed: true });
      expect(authority.committedSequence).toBe(sequence);
      expect((await fs.readdir(bodies)).length).toBe(published);

      // A retry still returns its own committed revision after a later one.
      // 後の改訂がコミットされた後でも、再試行は自分自身のコミット済み改訂を返す。
      const second = await authority.commitDomainRecord(
        renameCommand('cmd-rename-2'),
        {
          domain: 'session_metadata',
          content: { title: 'Second title', titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      );
      expect(second.revision).toBe(2);
      const stale = await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        { domain: 'session_metadata', content },
        { class: 'trusted_entry' },
      );
      expect(stale.revision).toBe(1);
      expect(stale.recordRef).toEqual(first.recordRef);
      expect(stale.receipt).toMatchObject({ replayed: true });
      expect((await fs.readdir(bodies)).length).toBe(published + 1);

      await expect(
        authority.commitDomainRecord(
          { ...renameCommand('cmd-rename-1'), contentDigest: 'e'.repeat(64) },
          { domain: 'session_metadata', content },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/different content/);
      // Refused before publishing: no third body beside the two committed.
      // 発行前に拒否される: コミット済みの 2 つ以外に 3 つ目の本体は作られない。
      expect((await fs.readdir(bodies)).length).toBe(published + 1);
    });
  });

  // 【補足】プロセス再起動相当のコールドリオープン後でも、ジャーナルから復元した情報で
  // 同じコマンド ID の再試行をリプレイとして解決できることを確認する（クラッシュ後の再送への備え）。
  it('replays a retried domain record command after a cold reopen', async () => {
    const harness = await createHarness();
    let firstRef: ManagedSessionDurableRef | undefined;
    await withAuthority(harness, async (authority) => {
      firstRef = (
        await authority.commitDomainRecord(
          renameCommand('cmd-rename-1'),
          {
            domain: 'session_metadata',
            content: { title: 'First title', titleSource: 'auto' },
          },
          { class: 'trusted_entry' },
        )
      ).recordRef;
    });

    await withAuthority(
      harness,
      async (authority) => {
        const replay = await authority.commitDomainRecord(
          renameCommand('cmd-rename-1'),
          {
            domain: 'session_metadata',
            content: { title: 'First title', titleSource: 'auto' },
          },
          { class: 'trusted_entry' },
        );
        expect(replay.revision).toBe(1);
        expect(replay.recordRef).toEqual(firstRef);
        expect(replay.receipt).toMatchObject({ replayed: true });
      },
      { create: false },
    );
  });

  // 【補足】ドメインが後から無効化されても、既にコミット済みのコマンドの再試行はリプレイとして成功する
  // （有効化チェックより先に冪等リプレイを判定する）。一方、新しいコマンドは
  // /not enabled for submission/ で拒否され、本体も発行されない。
  it('replays a committed domain record after its domain was disabled', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const first = await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        {
          domain: 'session_metadata',
          content: { title: 'First title', titleSource: 'auto' },
        },
        { class: 'trusted_entry' },
      );
      const bodies = path.join(
        harness.runtimeBaseDir,
        'resources',
        sessionId,
        'managed-session_metadata',
      );
      const published = (await fs.readdir(bodies)).length;
      enablement.sessionMetadata = false;
      await expect(
        authority.commitDomainRecord(
          renameCommand('cmd-rename-1'),
          {
            domain: 'session_metadata',
            content: { title: 'First title', titleSource: 'auto' },
          },
          { class: 'trusted_entry' },
        ),
      ).resolves.toMatchObject({
        recordRef: first.recordRef,
        receipt: { replayed: true },
      });
      await expect(
        authority.commitDomainRecord(
          renameCommand('cmd-rename-2'),
          {
            domain: 'session_metadata',
            content: { title: 'Second title', titleSource: 'manual' },
          },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/not enabled for submission/);
      // Refused before publishing: the refusal leaves no body behind.
      // 発行前に拒否される: 拒否によって本体が残ることはない。
      expect((await fs.readdir(bodies)).length).toBe(published);
    });
  });

  // 【補足】楽観的並行制御: expectedSequence がコミット済みシーケンスと一致しないコマンドや、
  // 別セッションの sessionKey を持つコマンドは、リソースを発行する前に拒否されることを検証する。
  // 既存コマンド ID を別セッションのキーで再送しても、リプレイとして解決されてはいけない。
  it('refuses a stale or foreign command before publishing it', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        {
          domain: 'session_metadata',
          content: { title: 'First title', titleSource: 'auto' },
        },
        { class: 'trusted_entry' },
      );
      const bodies = path.join(
        harness.runtimeBaseDir,
        'resources',
        sessionId,
        'managed-session_metadata',
      );
      const published = (await fs.readdir(bodies)).length;
      await expect(
        authority.commitDomainRecord(
          { ...renameCommand('cmd-rename-2'), expectedSequence: 99 },
          {
            domain: 'session_metadata',
            content: { title: 'Stale title', titleSource: 'manual' },
          },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/does not match the committed sequence/);
      await expect(
        authority.commitDomainRecord(
          {
            ...renameCommand('cmd-rename-3'),
            sessionKey: { ...sessionKey, sessionId: 'another-session' },
          },
          {
            domain: 'session_metadata',
            content: { title: 'Foreign title', titleSource: 'manual' },
          },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/does not match this session/);
      // A committed command retried under a foreign session key must not
      // resolve as a replay of this session's record either.
      //
      // 日本語
      // コミット済みのコマンドを別セッションのキーで再試行した場合も、
      // このセッションのレコードのリプレイとして解決してはならない。
      await expect(
        authority.commitDomainRecord(
          {
            ...renameCommand('cmd-rename-1'),
            sessionKey: { ...sessionKey, sessionId: 'another-session' },
          },
          {
            domain: 'session_metadata',
            content: { title: 'Foreign title', titleSource: 'manual' },
          },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/does not match this session/);
      expect((await fs.readdir(bodies)).length).toBe(published);
    });
  });

  // 【補足】コマンド ID が既に入力（submitInput）で使われている場合、その ID でドメインレコードを
  // コミットしようとすると、リプレイすべきドメインレコードが無いため
  // /committed without a domain record/ で拒否されることを検証する（コマンド ID の使い回し防止）。
  it('refuses a retry of a command committed without a domain record', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        {
          domain: 'session_metadata',
          content: { title: 'First title', titleSource: 'auto' },
        },
        { class: 'trusted_entry' },
      );
      const bodies = path.join(
        harness.runtimeBaseDir,
        'resources',
        sessionId,
        'managed-session_metadata',
      );
      const published = (await fs.readdir(bodies)).length;
      // The command key is spent on an input, so its transaction holds no
      // domain record for the retried commit to replay.
      //
      // 日本語
      // コマンドキーは入力に使われ済みなので、そのトランザクションには再試行されたコミットが
      // リプレイできるドメインレコードが含まれていない。
      const shared = renameCommand('cmd-shared-input');
      await authority.submitInput(shared, {
        inputId: 'shared-1',
        turnId: 'shared-1',
        source: 'user',
        contentRef: await harness.store.publish(
          'managed-input',
          Buffer.from('{"text":"hello"}', 'utf8'),
        ),
        deadline: null,
        admissionRef: await harness.store.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        wakeReason: 'input',
      });
      const sequence = authority.committedSequence;
      await expect(
        authority.commitDomainRecord(
          shared,
          {
            domain: 'session_metadata',
            content: { title: 'Shared title', titleSource: 'manual' },
          },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/committed without a domain record/);
      expect(authority.committedSequence).toBe(sequence);
      expect((await fs.readdir(bodies)).length).toBe(published);
    });
  });

  // 【補足】session_metadata で使った コマンド ID を別ドメイン（goal_state）で再送すると拒否され、
  // goal_state 側にレコードが作られないことを確認する。
  it('refuses a retry of a committed command under a different domain', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        {
          domain: 'session_metadata',
          content: { title: 'First title', titleSource: 'auto' },
        },
        { class: 'trusted_entry' },
      );
      // The command identity is spent on session_metadata: retrying it for
      // another domain refuses rather than resolving with that record.
      //
      // 日本語
      // コマンドの識別子は session_metadata で使用済み: 別ドメインで再試行すると、
      // そのレコードで解決するのではなく拒否される。
      await expect(
        authority.commitDomainRecord(
          renameCommand('cmd-rename-1'),
          { domain: 'goal_state', content: { goal: 'another domain' } },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/committed without a domain record/);
      expect(authority.domainRecord('goal_state')).toBeUndefined();
    });
  });

  // 【補足】content に revision / previousRecordRef / operationId といった予約キーを紛れ込ませても、
  // authority が組み立てるエンベロープ（封筒部分）の値が優先されることを確認する
  // （実装はスプレッド構文で envelope を最後に置き、後勝ちで上書きする）。改訂連鎖の改ざん防止。
  it('keeps the authority-composed envelope over colliding content keys', async () => {
    const harness = await createHarness();
    let recordRef!: ManagedSessionDurableRef;
    await withAuthority(harness, async (authority) => {
      recordRef = (
        await authority.commitDomainRecord(
          renameCommand('cmd-rename-collide'),
          {
            domain: 'session_metadata',
            content: {
              title: 'x',
              revision: 999,
              previousRecordRef: 'bogus',
              operationId: 'caller-chosen',
            },
          },
          { class: 'trusted_entry' },
        )
      ).recordRef;
    });

    const body = JSON.parse(
      (await harness.store.read(recordRef)).toString('utf8'),
    ) as {
      operationId: string;
      revision: number;
      previousRecordRef: unknown;
      title: string;
    };
    expect(body.operationId).toBe('cmd-rename-collide');
    expect(body.revision).toBe(1);
    expect(body.previousRecordRef).toBeNull();
    expect(body.title).toBe('x');
  });

  // 【補足】ジャーナルでは各トランザクションの最後にコミットマーカー行（managed_session_commit_v1）が書かれる。
  // 2 件コミットした後、最後のマーカー行を削除（missing）するか、末尾の改行を落として行を不完全に
  // （incomplete）すると、2 件目は未コミット扱いになり、読み取りは 1 件目（'committed'）を返すべきである。
  // 書き込み途中のクラッシュで半端な記録が見えてしまわないことを、タイトルと作成元の両方で検証する。
  // `as const` は配列要素をリテラル型のタプルとして扱わせ、it.each の引数型を絞り込む。
  it.each([
    ['session_metadata', 'missing'],
    ['session_metadata', 'incomplete'],
    ['session_source', 'missing'],
    ['session_source', 'incomplete'],
  ] as const)(
    'hides %s until its marker is complete (%s)',
    async (domain, tail) => {
      const harness = await createHarness();
      await withAuthority(harness, async (authority) => {
        for (const value of ['committed', 'uncommitted']) {
          await authority.commitDomainRecord(
            renameCommand(`cmd-${value}`),
            {
              domain,
              content:
                domain === 'session_metadata'
                  ? { title: value, titleSource: 'manual' }
                  : {
                      record: {
                        uuid: `rec-source-${value}`,
                        parentUuid: null,
                        sessionId,
                        timestamp: '2026-09-01T10:00:00.000Z',
                        type: 'system',
                        subtype: 'session_source',
                        cwd: '/workspace',
                        version: 'test',
                        systemPayload: { sourceType: 'fork', sourceId: value },
                      },
                    },
            },
            { class: 'trusted_entry' },
          );
        }
      });
      const text = await fs.readFile(harness.transcriptPath, 'utf8');
      const lines = text.trimEnd().split('\n');
      if (tail === 'missing') lines.pop();
      await fs.writeFile(
        harness.transcriptPath,
        lines.join('\n') + (tail === 'missing' ? '\n' : ''),
      );

      expect(
        domain === 'session_metadata'
          ? readManagedSessionTitleInfoSync(
              harness.transcriptPath,
              harness.runtimeBaseDir,
            )
          : readManagedSessionSourceSync(
              harness.transcriptPath,
              harness.runtimeBaseDir,
            ),
      ).toEqual(
        domain === 'session_metadata'
          ? { title: 'committed', source: 'manual' }
          : { sourceType: 'fork', sourceId: 'committed' },
      );
    },
  );

  // 【補足】64 件の改名でログを 64KiB（読み取りバッファ LITE_READ_BUF_SIZE）より大きくし、最後のマーカーを
  // 削除する。読み取りは末尾ウィンドウ（tail window）だけを走査して、最後のコミット済みタイトル
  // 'Title 62' を見つけられること（ファイル全体を読まずに済むこと）を確認する。
  it('finds the committed title in the bounded tail window of a long log', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      for (let index = 0; index < 64; index++) {
        await authority.commitDomainRecord(
          renameCommand(`cmd-${index}`),
          {
            domain: 'session_metadata',
            content: { title: `Title ${index}`, titleSource: 'manual' },
          },
          { class: 'trusted_entry' },
        );
      }
    });
    const text = await fs.readFile(harness.transcriptPath, 'utf8');
    expect(Buffer.byteLength(text)).toBeGreaterThan(64 * 1024);
    const lines = text.trimEnd().split('\n');
    lines.pop();
    await fs.writeFile(harness.transcriptPath, `${lines.join('\n')}\n`);

    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toEqual({
      title: 'Title 62',
      source: 'manual',
    });
  });

  // 【補足】リソースストア上のタイトル本体を書き換え、記録された byteLength または digest（SHA-256）と
  // 合わなくなった場合は、改ざん・破損とみなしてタイトルを表示しない（{} を返す）ことを確認する。
  // 'longer title' は長さが変わるケース、'tampered' は同じ長さで内容（ダイジェスト）だけ変わるケース。
  it.each(['length', 'digest'] as const)(
    'hides a title resource with a mismatched %s',
    async (mismatch) => {
      const harness = await createHarness();
      const ref = await withAuthority(
        harness,
        async (authority) =>
          (
            await authority.commitDomainRecord(
              renameCommand('cmd-rename'),
              {
                domain: 'session_metadata',
                content: { title: 'original', titleSource: 'manual' },
              },
              { class: 'trusted_entry' },
            )
          ).recordRef,
      );
      const resourcePath = path.join(
        harness.store.sessionRoot,
        ref.kind,
        ref.resourceId,
      );
      const original = await fs.readFile(resourcePath, 'utf8');
      await fs.writeFile(
        resourcePath,
        original.replace(
          'original',
          mismatch === 'length' ? 'longer title' : 'tampered',
        ),
      );

      expect(
        readManagedSessionTitleInfoSync(
          harness.transcriptPath,
          harness.runtimeBaseDir,
        ),
      ).toEqual({});
    },
  );

  // 【補足】コールドリオープン後、authority がジャーナルから最新の session_metadata（revision 1）を復元し、
  // 次のコミットが revision 2 として連鎖を継続できることを確認する。
  it('recovers the revision chain across a cold reopen', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        {
          domain: 'session_metadata',
          content: { title: 'Before reopen', titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      );
    });

    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.domainRecord('session_metadata')?.revision).toBe(1);
        const next = await authority.commitDomainRecord(
          renameCommand('cmd-rename-2'),
          {
            domain: 'session_metadata',
            content: { title: 'After reopen', titleSource: 'manual' },
          },
          { class: 'trusted_entry' },
        );
        expect(next.revision).toBe(2);
      },
      { create: false },
    );

    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toEqual({ title: 'After reopen', source: 'manual' });
  });

  // 【補足】一度も改名されていない Managed セッションでは undefined ではなく {} を返す
  // （「Managed だがタイトルなし」= 従来形式の読み取りにフォールバックしない、という区別）。
  it('reports no custom title for a managed session never renamed', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async () => undefined);

    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toEqual({});
  });

  // 【補足】従来形式（custom_title 行を持つ非 Managed）のトランスクリプトでは undefined を返し、
  // 呼び出し元に従来の読み取り処理を使わせることを確認する。
  it('defers to the legacy reader for a non-managed transcript', async () => {
    const harness = await createHarness();
    await fs.writeFile(
      harness.transcriptPath,
      `${JSON.stringify({
        uuid: 'legacy-1',
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'custom_title',
        customTitle: 'Legacy title',
        titleSource: 'manual',
      })}\n`,
      'utf8',
    );

    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toBeUndefined();
  });

  it('defers to the legacy reader when marker text is glued onto a legacy line', async () => {
    const harness = await createHarness();
    // A torn append can glue unparseable marker-looking text onto a valid
    // legacy line; quoted marker text is not a Managed header record.
    //
    // 日本語
    // 途中で切れた追記（torn append）により、パースできないマーカー風の文字列が正しい従来形式の行に
    // くっつくことがある。引用されたマーカー文字列は Managed のヘッダーレコードではない。
    // 【補足】単なる文字列一致ではなく、パースできたヘッダーレコードで Managed かどうかを判定することの検証。
    const customTitle = JSON.stringify({
      uuid: 'legacy-1',
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'custom_title',
      customTitle: 'Legacy title',
      titleSource: 'manual',
    });
    await fs.writeFile(
      harness.transcriptPath,
      `${customTitle} and the raw bytes "subtype":"managed_session_header_v1" landed here\n`,
      'utf8',
    );

    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ),
    ).toBeUndefined();
    // The callers compose managed ?? legacy, so the custom title survives.
    // 呼び出し元は managed ?? legacy の形で合成するので、カスタムタイトルは失われない。
    // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。
    expect(
      readManagedSessionTitleInfoSync(
        harness.transcriptPath,
        harness.runtimeBaseDir,
      ) ?? readSessionTitleInfoFromFileSync(harness.transcriptPath),
    ).toEqual({ title: 'Legacy title', source: 'manual' });
  });

  // 【補足】ドメインの語彙には登録されているが有効化されていないドメイン（team_message）の
  // コミットは /registered but not enabled for submission/ で拒否されることを確認する。
  it('refuses a registered domain that is not enabled', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitDomainRecord(
          renameCommand('cmd-team-message'),
          // team_message is in the domain vocabulary but not in the
          // enabled list. child_run is per-kind exempt here; every
          // H-family body hits the extension funnel first instead.
          //
          // 日本語
          // team_message はドメインの語彙にあるが、有効一覧には無い。child_run はここでは
          // 種別（kind）ごとに判定されるため対象外で、H 系の本体はどれも先に拡張（extension）用の
          // 集約経路（funnel）に入るので、このドメインゲート単体の検証には使えない。
          { domain: 'team_message', content: {} },
          { class: 'trusted_entry' },
        ),
      ).rejects.toThrow(/registered but not enabled for submission/);
    });
  });

  // 【補足】resources（リソースストア）を渡さずに authority を開いた場合、ドメインレコード本体を
  // 保存できないので /resource store is required/ で拒否されることを確認する。
  it('refuses a domain record when no resource store is available', async () => {
    const harness = await createHarness();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionId,
      transcriptPath: harness.transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      create: {
        definitionRef: await harness.store.publish(
          'managed-definition',
          Buffer.from('{}', 'utf8'),
        ),
        rootSnapshotRef: await harness.store.publish(
          'managed-root',
          Buffer.from('{}', 'utf8'),
        ),
        createdBy: 'daemon',
      },
    });
    await expect(
      authority.commitDomainRecord(
        renameCommand('cmd-rename-1'),
        {
          domain: 'session_metadata',
          content: { title: 'No store', titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      ),
    ).rejects.toThrow(/resource store is required/);
    await lease.release();
  });
});

// 【補足】従来（legacy）の SessionService 経由の保守操作（改名・フォーク・削除）が、Managed セッションに対して
// 正しく振る舞うかを検証するグループ。Storage を使って本番と同じ chats/ の配置を作る。
describe('legacy maintenance on a managed session', () => {
  interface ProjectHarness {
    projectRoot: string;
    runtimeBaseDir: string;
    transcriptPath: string;
    service: SessionService;
  }

  async function createProject(): Promise<ProjectHarness> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-rn-'));
    temporaryDirectories.add(root);
    const projectRoot = path.join(root, 'project');
    const runtimeBaseDir = path.join(root, 'runtime');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    const storage = new Storage(projectRoot, runtimeBaseDir);
    const transcriptPath = path.join(
      storage.getProjectDir(),
      'chats',
      `${sessionId}.jsonl`,
    );
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    return {
      projectRoot,
      runtimeBaseDir,
      transcriptPath,
      service: new SessionService(projectRoot, { runtimeBaseDir }),
    };
  }

  // 【補足】Managed セッションに対する従来の実行・改名・フォークは /belongs to managed/ で拒否され、
  // トランスクリプトは一切変化せず、フォーク先ファイルも作られないことを確認する。
  // タイトルの権威（authority）を session_metadata レコード 1 つに保つための保護。
  it('refuses legacy rename and fork of a managed session without changing files', async () => {
    const harness = await createProject();
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionId,
      transcriptPath: harness.transcriptPath,
    });
    await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: harness.projectRoot,
      version: 'test',
      resources: store,
      create: {
        definitionRef: await store.publish(
          'managed-definition',
          Buffer.from('{}', 'utf8'),
        ),
        rootSnapshotRef: await store.publish(
          'managed-root',
          Buffer.from('{}', 'utf8'),
        ),
        createdBy: 'daemon',
      },
    });
    await lease.release();

    expect(isManagedSessionTranscriptSync(harness.transcriptPath)).toBe(true);
    const before = await fs.readFile(harness.transcriptPath, 'utf8');

    expect(() =>
      harness.service.assertLegacySessionExecution(sessionId),
    ).toThrow(/belongs to managed/);

    await expect(
      harness.service.renameSession(sessionId, 'Renamed by the legacy path'),
    ).rejects.toThrow(/belongs to managed/);

    /* The legacy path would have appended a custom_title record, standing up a
       second title authority beside the committed session_metadata record. */
    // 日本語
    // 従来の経路だと custom_title レコードを追記してしまい、コミット済みの session_metadata
    // レコードの横に 2 つ目のタイトルの権威を作ってしまう。
    const after = await fs.readFile(harness.transcriptPath, 'utf8');
    expect(after).toBe(before);
    expect(after).not.toContain('custom_title');
    const targetId = '650e8400-e29b-41d4-a716-446655440000';
    await expect(
      harness.service.forkSession(sessionId, targetId),
    ).rejects.toThrow(/belongs to managed/);
    await expect(
      fs.stat(
        path.join(path.dirname(harness.transcriptPath), `${targetId}.jsonl`),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(harness.transcriptPath, 'utf8')).toBe(before);
  });

  // 【補足】SessionService.removeSession() でセッションを削除すると、トランスクリプトだけでなく
  // そのセッション専用のリソースディレクトリ（store.sessionRoot）も削除されることを確認する。
  it('removes the private resources when the session is deleted', async () => {
    const harness = await createProject();
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionId,
      transcriptPath: harness.transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: harness.projectRoot,
      version: 'test',
      resources: store,
      create: {
        definitionRef: await store.publish(
          'managed-definition',
          Buffer.from('{}', 'utf8'),
        ),
        rootSnapshotRef: await store.publish(
          'managed-root',
          Buffer.from('{}', 'utf8'),
        ),
        createdBy: 'daemon',
      },
    });
    await authority.commitDomainRecord(
      renameCommand('cmd-rename-1'),
      {
        domain: 'session_metadata',
        content: { title: 'Doomed session', titleSource: 'manual' },
      },
      { class: 'trusted_entry' },
    );
    await lease.release();

    await expect(fs.stat(store.sessionRoot)).resolves.toBeDefined();

    await expect(harness.service.removeSession(sessionId)).resolves.toBe(true);

    await expect(fs.stat(harness.transcriptPath)).rejects.toThrow();
    /* Leaving these behind would orphan every event body the session wrote. */
    // （これらを残すと、セッションが書いたすべてのイベント本体が孤児（参照元のないゴミ）になる）
    await expect(fs.stat(store.sessionRoot)).rejects.toThrow();
  });

  // 【補足】回帰防止: 従来形式のセッションは引き続き従来の経路で改名でき、custom_title が追記されることを確認する。
  it('still renames a legacy session', async () => {
    const harness = await createProject();
    await fs.writeFile(
      harness.transcriptPath,
      `${JSON.stringify({
        uuid: 'legacy-1',
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: harness.projectRoot,
      })}\n`,
      'utf8',
    );

    expect(isManagedSessionTranscriptSync(harness.transcriptPath)).toBe(false);
    expect(() =>
      harness.service.assertLegacySessionExecution(sessionId),
    ).not.toThrow();
    await expect(
      harness.service.renameSession(sessionId, 'Legacy rename'),
    ).resolves.toBe(true);
    expect(await fs.readFile(harness.transcriptPath, 'utf8')).toContain(
      'custom_title',
    );
  });
});

// 【補足】authority を close() して書き込みロックが「封印（sealed）」された Managed セッションに対する
// 一覧・改名・アーカイブ・削除の振る舞いを検証するグループ。封印されたロックは、他の書き手が
// 勝手に書き込まないための障壁（barrier）として残る。
describe('maintenance on a sealed managed session', () => {
  interface SealedHarness {
    projectRoot: string;
    runtimeBaseDir: string;
    transcriptPath: string;
    service: SessionService;
    store: LocalManagedSessionResourceStore;
  }

  // 【補足】Managed セッションを作成し、タイトル（session_metadata）と作成元（session_source = channel）を
  // コミットしてから close() で封印した状態を用意する。
  async function createSealed(): Promise<SealedHarness> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-seal-'));
    temporaryDirectories.add(root);
    const projectRoot = path.join(root, 'project');
    const runtimeBaseDir = path.join(root, 'runtime');
    await fs.mkdir(projectRoot, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
    const storage = new Storage(projectRoot, runtimeBaseDir);
    const transcriptPath = path.join(
      storage.getProjectDir(),
      'chats',
      `${sessionId}.jsonl`,
    );
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });

    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });
    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir,
      sessionId,
      transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: projectRoot,
      version: 'test',
      resources: store,
      create: {
        definitionRef: await store.publish(
          'managed-definition',
          Buffer.from('{}', 'utf8'),
        ),
        rootSnapshotRef: await store.publish(
          'managed-root',
          Buffer.from('{}', 'utf8'),
        ),
        createdBy: 'daemon',
      },
    });
    await authority.commitDomainRecord(
      renameCommand('cmd-rename-1'),
      {
        domain: 'session_metadata',
        content: { title: 'Sealed session', titleSource: 'manual' },
      },
      { class: 'trusted_entry' },
    );
    await authority.commitDomainRecord(
      renameCommand('cmd-source-1'),
      {
        domain: 'session_source',
        content: {
          record: {
            uuid: 'rec-source-channel',
            parentUuid: null,
            sessionId,
            timestamp: '2026-09-01T10:00:00.000Z',
            type: 'system',
            subtype: 'session_source',
            cwd: '/workspace',
            version: 'test',
            systemPayload: { sourceType: 'channel', sourceId: 'managed' },
          },
        },
      },
      { class: 'trusted_entry' },
    );
    /* Closing seals the lock, which is what leaves a barrier behind. Every
       maintenance path below now meets that sealed lock. */
    // 日本語
    // close するとロックが封印され、それが障壁として残る。以下のすべての保守経路は
    // この封印されたロックに出会うことになる。
    await authority.close();

    return {
      projectRoot,
      runtimeBaseDir,
      transcriptPath,
      service: new SessionService(projectRoot, { runtimeBaseDir }),
      store,
    };
  }

  // 【補足】封印後も listSessions / getSessionListItem / getSessionTitleInfo がタイトルと作成元を
  // 正しく投影する（読み取りはロックに阻まれない）ことを確認する。
  it('still lists the session and projects its title', async () => {
    const harness = await createSealed();
    const listed = await harness.service.listSessions();
    expect(listed.items).toEqual([
      expect.objectContaining({
        sessionId,
        customTitle: 'Sealed session',
        titleSource: 'manual',
        sourceType: 'channel',
        sourceId: 'managed',
      }),
    ]);
    expect(await harness.service.getSessionListItem(sessionId)).toEqual(
      expect.objectContaining({
        customTitle: 'Sealed session',
        titleSource: 'manual',
        sourceType: 'channel',
        sourceId: 'managed',
      }),
    );
    expect(harness.service.getSessionTitleInfo(sessionId)).toEqual({
      title: 'Sealed session',
      source: 'manual',
    });
  });

  // 【補足】封印後も従来の改名は Managed セッションとして拒否され続けることを確認する。
  it('still refuses a legacy rename', async () => {
    const harness = await createSealed();
    await expect(
      harness.service.renameSession(sessionId, 'Renamed'),
    ).rejects.toThrow(/belongs to managed/);
  });

  // 【補足】封印後でもアーカイブとその解除がエラーなく行えることを確認する。
  it('still archives and unarchives', async () => {
    const harness = await createSealed();
    const archived = await harness.service.archiveSessions([sessionId]);
    expect(archived.errors).toEqual([]);
    expect(archived.archived).toEqual([sessionId]);

    const restored = await harness.service.unarchiveSessions([sessionId]);
    expect(restored.errors).toEqual([]);
  });

  // 【補足】封印済みセッション用の保守リース（acquireSealedManagedMaintenanceLease）について検証する:
  // 1. 保守リース保持中は、2 つ目の保守リースも書き手（acquireWriter）も取得できない（排他）。
  // 2. リースの検査コールバック（assertStorageUnchanged / assertCleanupOwned）を渡してアーカイブ・解除できる。
  // 3. リース解放後もロックファイルの内容は封印時のまま（書き手フェンスが消えない）。
  // 4. その後、正規の書き手は取得でき、authority を開き直せる。
  it('archives and unarchives under a sealed maintenance claim without removing the writer fence', async () => {
    const harness = await createSealed();
    const lockPath = getSessionWriterLockPath(
      harness.runtimeBaseDir,
      sessionId,
    );
    const sealedLock = await fs.readFile(lockPath, 'utf8');
    const archiveLease =
      await harness.service.acquireSealedManagedMaintenanceLease(sessionId);
    expect(archiveLease).toBeDefined();
    await expect(
      harness.service.acquireSealedManagedMaintenanceLease(sessionId),
    ).rejects.toThrow();
    await expect(
      LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionId,
        transcriptPath: harness.transcriptPath,
      }),
    ).rejects.toThrow();
    const archived = await harness.service.archiveSessions([sessionId], {
      assertStorageUnchanged: () => archiveLease!.assertOwnedAndUnchanged(),
      assertCleanupOwned: () => archiveLease!.assertCleanupOwned(),
    });
    expect(archived.errors).toEqual([]);
    expect(archived.archived).toEqual([sessionId]);
    await archiveLease!.release();
    expect(await fs.readFile(lockPath, 'utf8')).toBe(sealedLock);

    const restoreLease =
      await harness.service.acquireSealedManagedMaintenanceLease(sessionId);
    expect(restoreLease).toBeDefined();
    const restored = await harness.service.unarchiveSessions([sessionId], {
      assertStorageUnchanged: () => restoreLease!.assertOwnedAndUnchanged(),
      assertCleanupOwned: () => restoreLease!.assertCleanupOwned(),
    });
    expect(restored.errors).toEqual([]);
    expect(restored.unarchived).toEqual([sessionId]);
    await restoreLease!.release();
    expect(await fs.readFile(lockPath, 'utf8')).toBe(sealedLock);

    const writer = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionId,
      transcriptPath: harness.transcriptPath,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        writer,
        sessionKey,
      ),
      sessionKey,
      cwd: harness.projectRoot,
      version: 'test',
      resources: harness.store,
    });
    await authority.close();
  });

  // 【補足】保守リースを保持した状態で removeSession を呼ぶと、トランスクリプトとリソースが削除されることを確認する。
  it('deletes a sealed Managed session under a maintenance claim', async () => {
    const harness = await createSealed();
    const maintenance =
      await harness.service.acquireSealedManagedMaintenanceLease(sessionId);
    expect(maintenance).toBeDefined();
    await expect(
      harness.service.removeSession(sessionId, {
        assertStorageUnchanged: () => maintenance!.assertOwnedAndUnchanged(),
        assertCleanupOwned: () => maintenance!.assertCleanupOwned(),
      }),
    ).resolves.toBe(true);
    await maintenance!.release();
    await expect(fs.stat(harness.transcriptPath)).rejects.toThrow();
    await expect(fs.stat(harness.store.sessionRoot)).rejects.toThrow();
  });

  // 【補足】保守リース保持中にトランスクリプトが別ファイルに差し替えられる（コピー→rename で inode が変わる）と、
  // assertOwnedAndUnchanged が例外を投げて検出することを確認する（他プロセスによるすり替えへの防御）。
  it('rejects a replaced transcript while a sealed maintenance claim is held', async () => {
    const harness = await createSealed();
    const maintenance =
      await harness.service.acquireSealedManagedMaintenanceLease(sessionId);
    expect(maintenance).toBeDefined();
    const replacement = `${harness.transcriptPath}.replacement`;
    await fs.copyFile(harness.transcriptPath, replacement);
    await fs.rename(replacement, harness.transcriptPath);
    await expect(maintenance!.assertOwnedAndUnchanged()).rejects.toThrow();
    await maintenance!.release();
  });

  // 【補足】保守リースなしでも、封印済みセッションをその専用リソースごと削除できることを確認する。
  it('still deletes the session and its resources', async () => {
    const harness = await createSealed();
    await expect(fs.stat(harness.store.sessionRoot)).resolves.toBeDefined();
    await expect(harness.service.removeSession(sessionId)).resolves.toBe(true);
    await expect(fs.stat(harness.transcriptPath)).rejects.toThrow();
    await expect(fs.stat(harness.store.sessionRoot)).rejects.toThrow();
  });
});
