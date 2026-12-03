/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertManagedConfigInstallSuccessor,
  managedConfigBinding,
  managedExtensionCompensationOperationId,
  parseManagedConfigInstallContent,
  parseManagedConfigInstallRecord,
  type ManagedConfigInstallContent,
  type ManagedConfigInstallRecord,
} from './managed-config-install.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

// 【補足】このファイルの役割: managed-config-install.ts（拡張機能設定のインストール操作を記録する
// `managed-config_install` レコード。preparing → prepared → committed → active と進む 2 フェーズコミット風の状態機械）のテスト。
// 構成:
// 1. 共有フィクスチャ（contracts/managed-config-install-v1.fixtures.json）のリプレイ
// 2. レコード単体の検証規則（ACK 証跡、リビジョンの区別、後継判定、補償操作）
// 3. 実際のローカル権威（LocalManagedSessionAuthority）に対して、意図（intent）と設定バインディングが
//    1 トランザクションでコミットされることの統合的な検証

// 【補足】テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。

const directories: string[] = [];
const sharedFixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-config-install-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  valid: Array<{ name: string; content: unknown }>;
  invalid: Array<{ name: string; content: unknown }>;
  successors: Array<{
    name: string;
    previous: string | null;
    next: string;
    valid: boolean;
  }>;
  phaseOperationIds: Array<{ operationId: string; expected: string }>;
};
// 【補足】共有フィクスチャの各ケースから動的にテストを生成する（for ループ内で it を呼ぶ）。
// - successors: previous（null なら初回）→ next の遷移が許されるか
// - phaseOperationIds: 補償操作のフェーズ操作 ID が元の操作 ID から決定的に導出されるか
// - valid / invalid: 内容単体のパースが成功 / 失敗するか
describe('shared Managed configuration fixtures', () => {
  for (const fixture of sharedFixtures.successors)
    it(`${fixture.name}`, () => {
      const find = (name: string) =>
        parseManagedConfigInstallContent(
          sharedFixtures.valid.find((value) => value.name === name)!.content,
        );
      const check = () =>
        assertManagedConfigInstallSuccessor(
          fixture.previous === null
            ? undefined
            : record(find(fixture.previous)),
          find(fixture.next),
        );
      if (fixture.valid) expect(check).not.toThrow();
      else expect(check).toThrow();
    });
  for (const fixture of sharedFixtures.phaseOperationIds)
    it(`derives phase identity ${fixture.operationId}`, () => {
      expect(managedExtensionCompensationOperationId(fixture.operationId)).toBe(
        fixture.expected,
      );
    });
  for (const fixture of sharedFixtures.valid)
    it(`${fixture.name}`, () => {
      expect(() =>
        parseManagedConfigInstallContent(fixture.content),
      ).not.toThrow();
    });
  for (const fixture of sharedFixtures.invalid)
    it(`${fixture.name}`, () => {
      expect(() => parseManagedConfigInstallContent(fixture.content)).toThrow();
    });
});
// 【補足】splice(0) で配列を空にしつつ中身を取り出し、全ディレクトリを並行削除する。
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

// 【補足】テスト用の永続リソース参照（durable ref）を作るヘルパー。ID 以外は固定値。
function ref(resourceId: string): ManagedSessionDurableRef {
  return {
    resourceId,
    kind: 'managed-test',
    schemaVersion: 1,
    byteLength: 2,
    digest: 'a'.repeat(64),
  };
}

// 【補足】指定フェーズとして妥当なインストール内容を作るヘルパー。フェーズに応じて
// ステージ ACK（prepared 以降で 2 件）、有効化 ACK（active で 2 件）、エラー（失敗系フェーズ）を埋める。
// ACK を 2 件にするのは、検証規則がそれらのフェーズで 2 件以上を要求するため（h / r は 2 つの参加者を表す命名【推測】）。
function content(
  phase: ManagedConfigInstallContent['phase'] = 'preparing',
): ManagedConfigInstallContent {
  return {
    kind: 'hosted-extension-config',
    formatVersion: 1,
    command: {
      operationId: '11111111-1111-4111-8111-111111111111',
      actorKey: 'b'.repeat(64),
      expectedRevision: 0,
      extensions: [],
    },
    mode: 'apply',
    phaseOperationId: '11111111-1111-4111-8111-111111111111',
    configRevision: 1,
    previousConfigRevision: 0,
    phase,
    previousBundleRef: null,
    restoresBundleRef: null,
    bundleRef: ref('bundle'),
    rootSnapshotRef: ref('root'),
    stageAckRefs: phase === 'preparing' ? [] : [ref('h-stage'), ref('r-stage')],
    enableAckRefs: phase === 'active' ? [ref('h-enable'), ref('r-enable')] : [],
    error:
      phase === 'recovery_required' || phase === 'failed'
        ? { code: 'runtime_unavailable' }
        : null,
  };
}

// 【補足】内容に、レコードとしての封筒（リビジョン・操作 ID・前レコード参照）を付けたものを作る。
function record(
  value: ManagedConfigInstallContent,
): ManagedConfigInstallRecord {
  return {
    ...value,
    revision: 1,
    operationId: value.command.operationId,
    previousRecordRef: null,
  };
}

describe('Managed configuration install records', () => {
  // 【補足】active には有効化 ACK が 2 件とも、committed にはステージ ACK が必要で、
  // 証跡が欠けると例外になることを確認する（証跡なしにフェーズが進むのを防ぐ）。
  it('requires both stage and enable evidence before active', () => {
    expect(parseManagedConfigInstallContent(content('active')).phase).toBe(
      'active',
    );
    expect(() =>
      parseManagedConfigInstallContent({
        ...content('active'),
        enableAckRefs: [ref('h-enable')],
      }),
    ).toThrow();
    expect(() =>
      parseManagedConfigInstallContent({
        ...content('committed'),
        stageAckRefs: [],
      }),
    ).toThrow();
  });

  // 【補足】レコード封筒の revision（8: レコードの版数）と設定の configRevision（1）を取り違えないこと、
  // 未知のキー（settings）を含むレコードを拒否することを確認する。
  it('does not confuse the phase envelope revision with configuration revision', () => {
    const value = {
      ...record(content('active')),
      revision: 8,
      previousRecordRef: {
        ...ref('previous-phase'),
        kind: 'managed-config_install',
      },
    };
    expect(parseManagedConfigInstallRecord(value).configRevision).toBe(1);
    expect(() =>
      parseManagedConfigInstallRecord({ ...value, settings: {} }),
    ).toThrow();
  });

  // 【補足】現在の操作が committed（まだ active / failed などで決着していない）の間は、
  // 別の操作 ID による新しいインストール開始を拒否する（同時に 2 つの設定変更が走らないようにする）。
  it('refuses a new operation until the current binding settles', () => {
    const previous = record(content('committed'));
    expect(() =>
      assertManagedConfigInstallSuccessor(previous, {
        ...content(),
        command: {
          ...content().command,
          operationId: '22222222-2222-4222-8222-222222222222',
        },
      }),
    ).toThrow();
  });

  // 【補足】再開したフェーズで別のバンドル（パッケージ内容）に差し替えることは許されない。
  it('does not allow a resumed phase to substitute a different package view', () => {
    expect(() =>
      assertManagedConfigInstallSuccessor(record(content()), {
        ...content('prepared'),
        bundleRef: ref('other-package-content'),
      }),
    ).toThrow();
  });

  // 【補足】補償（compensation）: recovery_required から 'recoverPrevious' モードで直前のバンドルへ戻す操作を、
  // 新しい設定リビジョン（2）として記録できることを確認する。フェーズ操作 ID は元の操作 ID から導出し、
  // restoresBundleRef は直前の previousBundleRef と一致しなければならない（無関係なバンドルは拒否）。
  it('records compensation as a newer binding of saved content', () => {
    const old = ref('old-bundle');
    const previous = record({
      ...content('recovery_required'),
      previousBundleRef: old,
    });
    const restored = {
      ...content(),
      mode: 'recoverPrevious' as const,
      phaseOperationId: managedExtensionCompensationOperationId(
        previous.command.operationId,
      ),
      configRevision: 2,
      previousConfigRevision: 1,
      bundleRef: ref('old-content-new-hook-revision'),
      previousBundleRef: previous.bundleRef,
      restoresBundleRef: old,
    };
    expect(parseManagedConfigInstallContent(restored).configRevision).toBe(2);
    expect(() =>
      assertManagedConfigInstallSuccessor(previous, restored),
    ).not.toThrow();
    expect(() =>
      assertManagedConfigInstallSuccessor(previous, {
        ...restored,
        restoresBundleRef: ref('unrelated-bundle'),
      }),
    ).toThrow();
  });
});

// 【補足】一時ディレクトリにローカルのセッション権威（LocalManagedSessionAuthority）を開くヘルパー。
// 1. 書き込みリース（writer lease）を取得し、JSONL ジャーナルとローカルのリソースストアを用意する
// 2. セッションを作成して開く
// 3. commit(body, binding): config_install ドメインのレコードをコミットする関数。
//    binding = true のときは managedConfigBinding() による設定バインディングも同じトランザクションに含める
async function open() {
  const directory = await mkdtemp(path.join(tmpdir(), 'qwen-config-install-'));
  directories.push(directory);
  const runtimeBaseDir = path.join(directory, 'runtime');
  await mkdir(runtimeBaseDir);
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: 'session',
  };
  const lease = await LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId: sessionKey.sessionId,
    transcriptPath: path.join(runtimeBaseDir, 'session.jsonl'),
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const authority = await LocalManagedSessionAuthority.open({
    journal: LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),
    sessionKey,
    cwd: '/workspace',
    version: 'test',
    resources,
    create: {
      definitionRef: ref('definition'),
      rootSnapshotRef: ref('root'),
      createdBy: 'daemon',
    },
  });
  const commit = (body: ManagedConfigInstallContent, binding = false) =>
    authority.commitDomainRecord(
      {
        operation: `extensionConfig.${body.mode}.${body.phase}`,
        commandId: body.command.operationId,
        sessionKey,
        contentDigest: 'c'.repeat(64),
      },
      {
        domain: 'config_install',
        content: { ...body },
        ...(binding ? { configBinding: managedConfigBinding(body) } : {}),
      },
      { class: 'trusted_entry' },
    );
  return { authority, resources, commit };
}

describe('Managed configuration binding commits', () => {
  // 【補足】committed フェーズのコミットで 'domain.committed' と 'config.bound' の 2 イベントが
  // 同じトランザクション（連続したシーケンス範囲）に書かれること、
  // 同じコマンドを再送すると新規書き込みせず replayed = true の既存レシートが返る（冪等）ことを確認する。
  it('commits intent and binding in one transaction and replays it once', async () => {
    const { authority, commit } = await open();
    try {
      await commit(content());
      await commit(content('prepared'));
      const receipt = await commit(content('committed'), true);
      const events = authority.eventsInSequenceRange(
        receipt.receipt.firstSequence,
        receipt.receipt.lastSequence,
      );
      expect(events.map((event) => event.kind)).toEqual([
        'domain.committed',
        'config.bound',
      ]);
      expect(events[1].payload['revision']).toBe(1);
      expect(receipt.revision).toBe(3);
      expect((await commit(content('committed'), true)).receipt.replayed).toBe(
        true,
      );
      expect(authority.domainRecord('config_install')?.revision).toBe(3);
    } finally {
      await authority.close();
    }
  });

  // 【補足】committed フェーズなのに設定バインディングを付けずにコミットすると 'binding conflicts' で拒否され、
  // しかもリソースを publish する前に拒否される（spyOn で publish 未呼び出しを確認）こと、
  // レコードのリビジョンが 2 のまま進まないことを確認する。
  it('refuses a commit without its atomic binding before publishing it', async () => {
    const { authority, resources, commit } = await open();
    try {
      await commit(content());
      await commit(content('prepared'));
      const publish = vi.spyOn(resources, 'publish');
      await expect(commit(content('committed'))).rejects.toThrow(
        /binding conflicts/u,
      );
      expect(publish).not.toHaveBeenCalled();
      expect(authority.domainRecord('config_install')?.revision).toBe(2);
    } finally {
      await authority.close();
    }
  });
});
