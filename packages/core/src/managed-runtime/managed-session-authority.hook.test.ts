/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LocalManagedSessionAuthority.commitExtensionRecord() で
// Hook 関連の Stage H レコード（hook_registration = Hook カタログ登録、hook_execution = Hook の
// 1 回の実行）をコミットする際の整合性ルールを、実ファイルのジャーナルで検証するテスト。
// 検証ロジックの本体は ./managed-session-authority.ts の拡張レコード検査部
// （'Hook execution must bind to its settled committed registration.' 等のエラー）。
// レコード形式は ./managed-hook-record.ts、テンプレートは
// ./contracts/managed-hook-record-v1.fixtures.json から読み込む。
// 大規模ケースは managed-session-authority.hook-scale.test.ts 側にある。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  type HookExecution,
  type HookRegistration,
} from './managed-hook-record.js';

// 【補足】directories: テストで作成した一時ディレクトリ（afterEach で削除）。
// actor: コミットを行う主体。'trusted_entry'（信頼された入口 = デーモン等）として扱う。
// `as const` はリテラル型 'trusted_entry' のまま固定するための TypeScript 構文
// （Java の定数とは異なり、型そのものを狭める）。
// templates: 契約フィクスチャ JSON から読み込んだ正しい形のレコード雛形。
const directories: string[] = [];
const sessionKey = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: '550e8400-e29b-41d4-a716-446655440001',
};
const actor = { class: 'trusted_entry' } as const;
const templates = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-hook-record-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
).templates as {
  hook_registration: HookRegistration;
  hook_execution: HookExecution;
};
// 【補足】commitHookRecord 操作のコマンド。commandId が冪等性キーになり、同じ ID の再送は
// リプレイ（replayed: true）として以前の結果が返る。
function command(commandId: string) {
  return {
    operation: 'commitHookRecord',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
// 【補足】テスト環境の構築。open(create) は書き込みリースを取得して authority を開く関数で、
// create=true なら新規セッションを作成、false なら既存ジャーナルを読み直して再構築する
// （プロセス再起動後の復旧を模擬）。開くのに失敗した場合はリースを解放してから例外を再送出する。
// registration / execution はテンプレートの参照（catalogRef / planRef / inputRef）を、
// 実際にリソースストアへ公開した data に差し替えたもの（参照先が存在しないと拒否されるため）。
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-hook-authority-'));
  directories.push(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(
    root,
    'chats',
    `${sessionKey.sessionId}.jsonl`,
  );
  await mkdir(runtimeBaseDir, { recursive: true });
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const open = async (create: boolean) => {
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    try {
      const authority = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: '/workspace',
        version: 'test',
        resources,
        ...(create
          ? {
              create: {
                definitionRef: await resources.publish(
                  'definition',
                  Buffer.from('{}'),
                ),
                rootSnapshotRef: await resources.publish(
                  'root',
                  Buffer.from('{}'),
                ),
                createdBy: 'daemon',
              },
            }
          : {}),
      });
      return { lease, authority };
    } catch (error) {
      await lease.release();
      throw error;
    }
  };
  const data = await resources.publish('hook-data', Buffer.from('{}'));
  const registration: HookRegistration = {
    ...templates.hook_registration,
    catalogRef: data,
  };
  const execution: HookExecution = {
    ...templates.hook_execution,
    planRef: data,
    inputRef: data,
  };
  return { resources, open, data, registration, execution };
}

// 【補足】Hook レコードの一連の規則を 1 本のシナリオで検証する:
//   1. 未登録のまま実行を書くと拒否される（settled な登録が必須）。
//   2. 登録は admitted → running → settled と進められ、タスク（taskId）は生成されない。
//   3. 同じ定義ピンに別のダイジェストを持つ登録は拒否（'two definition digests'）。
//   4. 登録と異なる定義リビジョンを指す実行や、存在しないリソース参照は拒否。
//   5. 同じ onceKey を持つ 2 つの実行を並行コミットすると、片方だけが成功する（原子的な消費）。
//      同じ commandId の再送はリプレイになる。
//   6. 同一 occurrence 内で ordinal 重複・イベント名違い・プラン違いは拒否（'unique ordinals'）。
//   7. 実行を running → recovery_blocked（outcome_unknown）にしてもタスクビューは空のまま。
//   8. 再オープン後も状態が復元され、onceKey の消費も保たれ、遅れて届いた結果で settled にできる。
//      settled 後の改変は 'cannot follow' で拒否。
//   9. 参照リソースのファイルを消すと、再オープン自体が 'not present' で失敗する。
it('pins Hook plans, consumes once intents atomically and recovers unknown execution without tasks', async () => {
  const { open, data, registration, execution, resources } = await setup();
  const first = await open(true);
  let blocked: HookExecution;
  const commit = (id: string, record: HookExecution) =>
    first.authority.commitExtensionRecord(
      command(id),
      { domain: 'hook_execution', record },
      actor,
    );
  // 【補足】実行レコードを別 ID（hookExecutionId / effectId）で複製し、patch で一部を上書きする。
  // Partial<HookExecution> は「全プロパティを省略可能にした型」（TypeScript のユーティリティ型）。
  const another = (
    id: string,
    patch: Partial<HookExecution> = {},
  ): HookExecution => ({
    ...execution,
    ...patch,
    hookExecutionId: id,
    run: { ...execution.run, effectId: id },
  });
  try {
    await expect(commit('not-registered', execution)).rejects.toThrow(
      'settled committed registration',
    );
    for (const state of ['admitted', 'running', 'settled'] as const) {
      const receipt = await first.authority.commitExtensionRecord(
        command(`register-${state}`),
        {
          domain: 'hook_registration',
          record: { ...registration, run: { ...registration.run, state } },
        },
        actor,
      );
      expect(receipt.taskId).toBeNull();
    }
    await expect(
      first.authority.commitExtensionRecord(
        command('conflicting-definition'),
        {
          domain: 'hook_registration',
          record: {
            ...registration,
            registrationId: 'other',
            run: {
              ...registration.run,
              effectId: 'other',
              definition: {
                ...registration.run.definition!,
                definitionDigest: 'c'.repeat(64),
              },
            },
          },
        },
        actor,
      ),
    ).rejects.toThrow('two definition digests');
    await expect(
      commit('wrong-pin', {
        ...execution,
        run: {
          ...execution.run,
          definition: { ...execution.run.definition!, definitionRevision: 2 },
        },
      }),
    ).rejects.toThrow('settled committed registration');
    for (const field of ['planRef', 'inputRef'] as const) {
      await expect(
        commit(`missing-${field}`, {
          ...execution,
          [field]: { ...data, resourceId: 'missing' },
        }),
      ).rejects.toThrow('not present');
    }
    // 【補足】Promise.allSettled は成功・失敗の両方の結果を待つ（Promise.all と違い 1 つの
    // 失敗で全体が reject されない）。authority は書き込みを直列化するので、同じ onceKey の
    // 2 件目は 1 件目のコミット後に検査され、拒否される。
    const intents = await Promise.allSettled([
      commit('execution-1', execution),
      commit(
        'execution-2',
        another('execution-2', { occurrenceId: 'occurrence-2' }),
      ),
    ]);
    expect(intents.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect((intents[1] as PromiseRejectedResult).reason.message).toContain(
      'onceKey',
    );
    expect((await commit('execution-1', execution)).receipt.replayed).toBe(
      true,
    );
    const differentPlan = await resources.publish(
      'hook-plan',
      Buffer.from('{}'),
    );
    // 【補足】同一 occurrence に対して、ordinal 重複・eventName 変更・planRef 変更のどれでも
    // 拒否されることを確認する（onceKey は null にして onceKey 検査を回避している）。
    for (const patch of [
      { ordinal: 0 },
      { ordinal: 1, eventName: 'AfterTool' },
      { ordinal: 1, planRef: differentPlan },
    ]) {
      await expect(
        commit(
          'bad-occurrence',
          another('bad-occurrence', { ...patch, onceKey: null }),
        ),
      ).rejects.toThrow('unique ordinals');
    }
    const running: HookExecution = {
      ...execution,
      run: {
        ...execution.run,
        state: 'running',
        execution: 'dispatch_started',
      },
    };
    await commit('execution-dispatch', running);
    // 【補足】結果が不明（outcome_unknown）のまま中断した実行を recovery_blocked で記録する。
    // Hook 実行はタスクとして投影されないため taskViews() は空のまま。
    blocked = {
      ...running,
      run: {
        ...running.run,
        state: 'recovery_blocked',
        execution: 'outcome_unknown',
        reason: 'outcome_unknown',
      },
    };
    await commit('execution-unknown', blocked);
    expect(first.authority.taskViews()).toEqual([]);
  } finally {
    await first.lease.release();
  }
  // 【補足】リースを解放して再オープンし、ジャーナルから状態が復元されることを確認する。
  // `blocked!` の `!` は非 null アサーション（TypeScript に「ここでは代入済み」と伝える）。
  const reopened = await open(false);
  try {
    expect(
      reopened.authority.extensionRecord('hook_execution', 'execution-1'),
    ).toMatchObject({ record: blocked!, task: null });
    await expect(
      reopened.authority.commitExtensionRecord(
        command('once-after-recovery'),
        {
          domain: 'hook_execution',
          record: another('once-after-recovery', {
            occurrenceId: 'occurrence-2',
          }),
        },
        actor,
      ),
    ).rejects.toThrow('onceKey');
    const settled: HookExecution = {
      ...blocked!,
      resultRef: data,
      run: {
        ...blocked!.run,
        state: 'settled',
        execution: 'settled',
        reason: null,
      },
    };
    await reopened.authority.commitExtensionRecord(
      command('late-result'),
      { domain: 'hook_execution', record: settled },
      actor,
    );
    await expect(
      reopened.authority.commitExtensionRecord(
        command('rewrite-result'),
        {
          domain: 'hook_execution',
          record: { ...settled, cancelRequested: true },
        },
        actor,
      ),
    ).rejects.toThrow('cannot follow');
    expect(reopened.authority.taskViews()).toEqual([]);
  } finally {
    await reopened.lease.release();
  }
  const final = await open(false);
  try {
    expect(
      final.authority.extensionRecord('hook_execution', 'execution-1')?.run,
    ).toMatchObject({ state: 'settled', runtime: null });
  } finally {
    await final.lease.release();
  }
  // 【補足】参照先リソースを物理削除すると、オープン時のリソース検証で失敗することを確認。
  await rm(path.join(resources.sessionRoot, data.kind, data.resourceId));
  await expect(open(false)).rejects.toThrow('not present');
});
