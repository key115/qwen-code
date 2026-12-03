/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: H4d で導入された 2 つの機能を LocalManagedSessionAuthority 上で検証する。
//   1. session_message ドメイン — 親セッションと子セッション（子エージェント実行 child_run）の間で
//      交わすメッセージのレコード。送信側（outbound = outbox）と受信側（inbound = 受領記録）があり、
//      route は to_child（親 → 子）/ to_parent（子 → 親）。受信は「入力（input）＋起床（wake）」と
//      同一トランザクションでコミットされ、モデルの次のターンに渡される。
//   2. 子実行の継続（child continuation）— 完了した子実行の後に、同じスコープ・ツリー・ワークスペース・
//      定義で新しい子実行を開く（childContinuationBody）。前任者は高々 1 回しか継続できない。
// 被テスト本体: ./managed-session-authority.ts の commitExtensionRecord() と assertExtensionRevision()、
// レコード生成ヘルパー: ./managed-child-operations.ts、子実行レコード: ./managed-child-run-record.ts。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import {
  LocalManagedSessionAuthority,
  type ManagedSessionInputRequest,
} from './managed-session-authority.js';
import {
  childAttachBody,
  childContinuationBody,
  childDispatchBody,
  childFailBody,
  childLaunchBody,
  childSettleCompletedBody,
  childStopRequestedBody,
} from './managed-child-operations.js';
import { type ChildSessionRun } from './managed-child-run-record.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { type ManagedSessionDurableRef } from './managed-session-records.js';

// H4d-b enabled `session_message` and child continuations. The flags below
// close exactly those two gates again where a test pins that the authority
// consults them before anything publishes (and lift the shell/workflow kind
// gates for cross-kind plantings).
//
// 日本語
// H4d-b で `session_message` と子実行の継続が有効化された。下のフラグは、authority が
// 何かを公開する前にそれらのゲートを参照することをテストで確認する箇所に限って、
// その 2 つのゲートを再び閉じる（また、種類をまたいだレコードを仕込むために shell/workflow の
// 種類ゲートを開ける）。
// 【補足】vi.hoisted() で作るのは、ファイル先頭へ巻き上げ（hoist）られる vi.mock ファクトリから
// 参照できるようにするため。afterEach で既定値（両ゲート有効・shell 無効）に戻す。
// 下の vi.mock は managed-session-records.js の有効化チェック 3 関数だけを差し替え、
// 他は本物（importOriginal）を使う部分モック。
const enablement = vi.hoisted(() => ({
  sessionMessage: true,
  continuation: true,
  shellKind: false,
}));

vi.mock('./managed-session-records.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-session-records.js')>();
  return {
    ...actual,
    assertManagedSessionDomainEnabled: (domain: string) => {
      if (domain === 'session_message' && !enablement.sessionMessage) {
        throw new actual.ManagedSessionRecordError(
          'domain session_message is registered but not enabled for submission.',
        );
      }
      actual.assertManagedSessionDomainEnabled(
        domain as Parameters<
          typeof actual.assertManagedSessionDomainEnabled
        >[0],
      );
    },
    assertManagedSessionChildContinuationEnabled: () => {
      if (!enablement.continuation) {
        throw new actual.ManagedSessionRecordError(
          'child_run continuations are registered but not enabled for submission.',
        );
      }
      actual.assertManagedSessionChildContinuationEnabled();
    },
    assertManagedSessionChildRunKindEnabled: (kind: string) => {
      if (!(kind === 'shell' && enablement.shellKind)) {
        actual.assertManagedSessionChildRunKindEnabled(kind);
      }
    },
  };
});

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  enablement.sessionMessage = true;
  enablement.continuation = true;
  enablement.shellKind = false;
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
// 【補足】子実行がアタッチ（attach）した子セッションの ID。メッセージの宛先・送信元の照合に使う。
const CHILD_SESSION = 'session-child';

// 【補足】テスト用環境（一時ディレクトリ・リソースストア・疑似時計 now）。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-agent-'));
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
    now: 1_000,
  };
}

// 【補足】書き込みリース（SessionWriterLease）を取得して authority を開き、run 実行後に必ず解放する。
// options.create === false なら既存ジャーナルを再オープンする（プロセス再起動後の復元を模擬）。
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
      now: () => harness.now,
      ...(create === undefined ? {} : { create }),
    });
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】TRUSTED はコミット主体（信頼された入口）。DEFINITION は子エージェント定義のピン、
// BINDING はランタイム結合のダミー値。
const TRUSTED = { class: 'trusted_entry' } as const;
const DEFINITION = {
  definitionId: 'agent-def-1',
  definitionRevision: 1,
  definitionDigest: 'f'.repeat(64),
};
const BINDING = { runtimeBindingId: 'binding-1', generation: '1' };

// 【補足】commitSessionMessage 操作のコマンド。child_run のコミットにも同じ形を流用している。
function command(commandId: string) {
  return {
    operation: 'commitSessionMessage',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}

interface Refs {
  readonly input: ManagedSessionDurableRef;
  readonly result: ManagedSessionDurableRef;
  readonly receipt: ManagedSessionDurableRef;
  readonly content: ManagedSessionDurableRef;
}

// 【補足】レコードが参照する永続リソース（入力・子の結果・終了受領・メッセージ本文）をストアへ公開する。
// コミット時に参照先の存在が検査されるため、事前に公開しておく必要がある。
async function publishRefs(harness: Harness): Promise<Refs> {
  return {
    input: await harness.store.publish(
      'managed-input',
      Buffer.from('{"prompt":"audit the diff"}', 'utf8'),
    ),
    result: await harness.store.publish(
      'managed-child-result',
      Buffer.from('{"summary":"clean"}', 'utf8'),
    ),
    receipt: await harness.store.publish(
      'managed-runtime-receipt',
      Buffer.from('{"outcome":"settled"}', 'utf8'),
    ),
    content: await harness.store.publish(
      'managed-message-content',
      Buffer.from('also check the tests', 'utf8'),
    ),
  };
}

/** A child run's revisions, from launch to its settled result. （子実行の起動から結果確定までのリビジョン列） */
// 【補足】[0] launched（起動）→ [1] dispatched（ランタイムへ送出）→ [2] attached（子セッション確定）
// → [3] settled（完了・結果あり）の 4 リビジョン。commitChild(…, n) で先頭 n 個までコミットする。
function childLife(refs: Refs, childRunId = 'run-1'): ChildSessionRun[] {
  const launched = childLaunchBody({
    childRunId,
    ownerScopeId: 'scope-main',
    rootSessionId: sessionId,
    completion: 'sent',
    inputRef: refs.input,
    workspaceMode: 'shared',
    workingDirectory: '.',
    executionCallId: `call-${childRunId}`,
    definition: DEFINITION,
  });
  const dispatched = childDispatchBody(launched, {
    dispatchId: `dispatch-${childRunId}`,
    runtime: BINDING,
  });
  const attached = childAttachBody(dispatched, {
    childSessionId: CHILD_SESSION,
  });
  const settled = childSettleCompletedBody(attached, {
    resultRef: refs.result,
    terminalReceiptRef: refs.receipt,
  });
  return [launched, dispatched, attached, settled];
}

/** Commits the first `count` revisions of a child run. （子実行の先頭 `count` 個のリビジョンをコミットする） */
async function commitChild(
  authority: LocalManagedSessionAuthority,
  life: readonly ChildSessionRun[],
  count: number,
): Promise<void> {
  for (const [index, record] of life.slice(0, count).entries()) {
    await authority.commitExtensionRecord(
      command(`${record.childRunId}:${index + 1}`),
      { domain: 'child_run', record },
      TRUSTED,
    );
  }
}

// 【補足】session_message の run 部分。run.state は常に settled で、配送の進行は
// delivery.state（planned → accepting → accepted → consumed）で表す。
function messageRun(executionCallId: string | null, state: string) {
  return {
    state: 'settled',
    reason: null,
    definition: null,
    executionCallId,
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: null,
    runtime: null,
    delivery: { target: 'session', state },
  };
}

/** The parent's outbox entry for a message to its child run `run-1`. （子実行 `run-1` へのメッセージに対する親の送信箱エントリ） */
// 【補足】planned の間は宛先（targetSessionId）が未確定（null）で、引き渡し時に子セッションが入る。
// inputId は子側で入力として受理された（accepted/consumed）後にだけ付く。
// overrides で任意のフィールドを上書きして不正ケースを作る。
function toChild(
  refs: Refs,
  state = 'planned',
  overrides: Record<string, unknown> = {},
) {
  return {
    direction: 'outbound',
    messageId: 'message-1',
    route: 'to_child',
    childRunId: 'run-1',
    senderSessionId: sessionId,
    targetSessionId: state === 'planned' ? null : CHILD_SESSION,
    contentRef: refs.content,
    contentDigest: refs.content.digest,
    inputId:
      state === 'accepted' || state === 'consumed' ? 'message-1:input' : null,
    run: messageRun('call-send-1', state),
    ...overrides,
  };
}

/** The parent's receipt of a message its child run `run-1` sent. （子実行 `run-1` が送ったメッセージに対する親の受領記録） */
// 【補足】inbound の受領記録は accepted で開始し、consumed（モデルのターンで消費済み）へ進む。
function fromChild(
  refs: Refs,
  state: 'accepted' | 'consumed' = 'accepted',
  overrides: Record<string, unknown> = {},
) {
  return {
    direction: 'inbound',
    messageId: 'message-9',
    route: 'to_parent',
    childRunId: 'run-1',
    senderSessionId: CHILD_SESSION,
    targetSessionId: sessionId,
    contentRef: refs.content,
    contentDigest: refs.content.digest,
    inputId: 'message-9:input',
    run: messageRun(null, state),
    ...overrides,
  };
}

// 【補足】受領記録と同時にコミットする入力要求（ManagedSessionInputRequest）を作る。
// source が session_message、wakeReason が input なので、コミット時に input.accepted と
// wake.requested イベントが一緒に書かれる。
async function inputFor(
  harness: Harness,
  inputId: string,
): Promise<ManagedSessionInputRequest> {
  return {
    inputId,
    turnId: inputId,
    source: 'session_message',
    contentRef: await harness.store.publish(
      'managed-input',
      Buffer.from('{"text":"also check the tests"}', 'utf8'),
    ),
    deadline: null,
    admissionRef: await harness.store.publish(
      'managed-admission',
      Buffer.from('{}', 'utf8'),
    ),
    wakeReason: 'input',
  };
}

// 【補足】ドメインのレコード本体がリソースとして何個公開されたかをディレクトリから数える。
// 拒否時に「本体を公開する前に拒否した（孤立した本体が残らない）」ことの確認に使う。
// ディレクトリが無ければ（ENOENT）0 個とみなす。
async function publishedBodies(
  harness: Harness,
  domain: string,
): Promise<number> {
  try {
    return (
      await fs.readdir(
        path.join(
          harness.runtimeBaseDir,
          'resources',
          sessionId,
          `managed-${domain}`,
        ),
      )
    ).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

// 【補足】これまでにコミットされた input.accepted イベントの数。入力が二重に追加されていないことの確認用。
function inputEventsOf(authority: LocalManagedSessionAuthority): number {
  return authority
    .eventsInSequenceRange(1, authority.committedSequence)
    .filter((event) => event.kind === 'input.accepted').length;
}

// 【補足】session_message レコードの検証規則（送信者・宛先・子実行との結び付き・入力の同時コミット）を確認する。
describe('managed session authority session_message records (H4d)', () => {
  // 【補足】ドメインが無効なら、レコード本体をリソースへ公開する前に拒否されること（孤立本体を残さない）。
  it('refuses a message while the domain is disabled, publishing nothing', async () => {
    enablement.sessionMessage = false;
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          { domain: 'session_message', record: toChild(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'domain session_message is registered but not enabled for submission.',
      );
      expect(await publishedBodies(harness, 'session_message')).toBe(0);
    });
  });

  // 【補足】アタッチ済みの子への送信メッセージを planned → accepting → accepted → consumed と 4 リビジョン
  // 進められ、タスクは作られず（taskId: null）、再オープン後も最終リビジョンが復元されること。
  it('chains a message to an attached child from planned to consumed and rebuilds it', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      const states = ['planned', 'accepting', 'accepted', 'consumed'];
      for (const [index, state] of states.entries()) {
        const committed = await authority.commitExtensionRecord(
          command(`message-1:${index + 1}`),
          { domain: 'session_message', record: toChild(refs, state) },
          TRUSTED,
        );
        expect(committed).toMatchObject({
          domain: 'session_message',
          recordId: 'message-1',
          taskId: null,
          revision: index + 1,
        });
      }
      expect(
        authority.extensionRecord('session_message', 'message-1'),
      ).toMatchObject({ revision: 4, task: null });
    });
    await withAuthority(
      harness,
      async (authority) => {
        const rebuilt = authority.extensionRecord(
          'session_message',
          'message-1',
        );
        expect(rebuilt?.revision).toBe(4);
        expect(rebuilt?.record).toEqual(toChild(refs, 'consumed'));
      },
      { create: false },
    );
  });

  // 【補足】子がまだアタッチしていない（childSessionId が null）間は planned までしか進めず、
  // 子実行が dispatched → attached になった後で accepting に進められること。
  it('holds a message to an unattached child until the child attaches', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const life = childLife(refs);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, life, 1);
      await authority.commitExtensionRecord(
        command('message-1:1'),
        { domain: 'session_message', record: toChild(refs) },
        TRUSTED,
      );
      // The target is fixed only at handover, so nothing can claim the
      // message before the child Session exists.
      // 宛先は引き渡し時にはじめて確定するので、子 Session が存在する前に
      // このメッセージを受け取りにいける者はいない。
      await expect(
        authority.commitExtensionRecord(
          command('message-1:2'),
          { domain: 'session_message', record: toChild(refs, 'accepting') },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Session message to a child must target the Session its run attached.',
      );
      await authority.commitExtensionRecord(
        command('run-1:2'),
        { domain: 'child_run', record: life[1] },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('run-1:3'),
        { domain: 'child_run', record: life[2] },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('message-1:2'),
          { domain: 'session_message', record: toChild(refs, 'accepting') },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 2 });
    });
  });

  // 【補足】子がアタッチしたセッション以外（session-other）を宛先にした送信メッセージは拒否されること。
  it('refuses a message to another Session than the one the child attached', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          {
            domain: 'session_message',
            record: toChild(refs, 'planned', {
              targetSessionId: 'session-other',
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Session message to a child must target the Session its run attached.',
      );
    });
  });

  // 【補足】宛先の子実行が (1) 存在しない、(2) Session 型でない（shell 型の子実行）、
  // (3) 既に終了している、のいずれでも新規メッセージは拒否され、本体は 1 つも公開されないこと。
  // shell 型の子実行を仕込むため、一時的に enablement.shellKind を true にしている。
  it('refuses a message to a missing or ended child, and to a Shell', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          { domain: 'session_message', record: toChild(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Session message must name a child Session run of this Session.',
      );
      enablement.shellKind = true;
      await authority.commitExtensionRecord(
        command('shell-1:1'),
        {
          domain: 'child_run',
          record: {
            kind: 'shell',
            shellId: 'shell-1',
            ownerScopeId: 'scope-main',
            commandRef: refs.input,
            startReceiptRef: null,
            outputRef: null,
            stopReason: null,
            stopRequested: false,
            exitCode: null,
            exitSignal: null,
            run: {
              state: 'admitted',
              reason: null,
              definition: null,
              executionCallId: 'call-shell-1',
              effectId: null,
              dispatchId: null,
              deliveryId: null,
              execution: 'intent',
              runtime: null,
              delivery: null,
            },
          },
        },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          {
            domain: 'session_message',
            record: toChild(refs, 'planned', { childRunId: 'shell-1' }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Session message must name a child Session run of this Session.',
      );
      await commitChild(authority, childLife(refs), 4);
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          { domain: 'session_message', record: toChild(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Session message to a child must name a run that has not ended.',
      );
      expect(await publishedBodies(harness, 'session_message')).toBe(0);
    });
  });

  // 【補足】「終了済みの子には送れない」規則は開始リビジョンにだけ掛かる。子が終わる前に planned に
  // なったメッセージは、子の終了後も配送を続けられ（accepting へ進める）、再オープン時のリプレイも通ること。
  it('keeps delivering a message sent before its child ended', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const life = childLife(refs);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, life, 3);
      await authority.commitExtensionRecord(
        command('message-1:1'),
        { domain: 'session_message', record: toChild(refs) },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('run-1:4'),
        { domain: 'child_run', record: life[3] },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('message-1:2'),
          { domain: 'session_message', record: toChild(refs, 'accepting') },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 2 });
    });
    // The opening rule replays against the run as it stood then.
    // 開始時の規則は、リプレイ時にもその時点の実行の状態に対して評価される。
    await withAuthority(
      harness,
      async (authority) => {
        expect(
          authority.extensionRecord('session_message', 'message-1')?.revision,
        ).toBe(2);
      },
      { create: false },
    );
  });

  // 【補足】送信箱（outbound）のエントリは、このセッション自身が送信者でなければならないこと。
  it('refuses an outbox entry another Session sent', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          {
            domain: 'session_message',
            record: toChild(refs, 'planned', {
              senderSessionId: 'session-other',
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Outbound session message must be sent by this Session.',
      );
    });
  });

  // 【補足】子からの受信メッセージを受理すると、1 回のコミットで domain.committed・input.accepted・
  // wake.requested の 3 イベントが連続して書かれ（受領記録と入力と起床が原子的）、その後 consumed へ
  // 進めても入力イベントは 1 件のまま、再オープン後も consumed が復元されること。
  it('accepts a child message together with its input and wake, then consumes it', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      const accepted = await authority.commitExtensionRecord(
        command('message-9:accept'),
        {
          domain: 'session_message',
          record: fromChild(refs),
          input: await inputFor(harness, 'message-9:input'),
        },
        TRUSTED,
      );
      const events = authority.eventsInSequenceRange(
        accepted.receipt.firstSequence,
        accepted.receipt.lastSequence,
      );
      expect(events.map((event) => event.kind)).toEqual([
        'domain.committed',
        'input.accepted',
        'wake.requested',
      ]);
      expect(events[1].payload).toMatchObject({ inputId: 'message-9:input' });
      await expect(
        authority.commitExtensionRecord(
          command('message-9:consume'),
          { domain: 'session_message', record: fromChild(refs, 'consumed') },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 2 });
      expect(inputEventsOf(authority)).toBe(1);
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(
          authority.extensionRecord('session_message', 'message-9')?.record,
        ).toEqual(fromChild(refs, 'consumed'));
      },
      { create: false },
    );
  });

  // 【補足】受信メッセージの開始リビジョンは inputId が一致する入力と必ず一緒にコミットされ、
  // それ以外のリビジョン（再配送・送信箱）は入力を持てないこと。入力無し・別 inputId の入力は拒否、
  // 同じ入力での再配送はイベント ID の重複で拒否され、入力イベントは最終的に 1 件だけになる。
  it('binds the receipt to exactly its input, so a redelivery adds none', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const refusal =
      'An inbound session message opens together with its input, and no other revision carries one.';
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          { domain: 'session_message', record: fromChild(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(refusal);
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          {
            domain: 'session_message',
            record: fromChild(refs),
            input: await inputFor(harness, 'message-8:input'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(refusal);
      expect(await publishedBodies(harness, 'session_message')).toBe(0);
      await authority.commitExtensionRecord(
        command('message-9:accept'),
        {
          domain: 'session_message',
          record: fromChild(refs),
          input: await inputFor(harness, 'message-9:input'),
        },
        TRUSTED,
      );
      // A redelivery under a new command brings the same input, whose event
      // the log already holds.
      // 新しいコマンドでの再配送は同じ入力を持ってくるが、そのイベントはログに既にある。
      await expect(
        authority.commitExtensionRecord(
          command('message-9:redelivered'),
          {
            domain: 'session_message',
            record: fromChild(refs),
            input: await inputFor(harness, 'message-9:input'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'event id message-9:input:accepted is already committed.',
      );
      // Under any other input it finds the receipt: it cannot open the
      // message again, so it cannot bring an input at all.
      // 別の入力で来た場合は受領記録が見つかる: メッセージを再び開始することはできないので、
      // そもそも入力を持ち込むことができない。
      await expect(
        authority.commitExtensionRecord(
          command('message-9:redelivered'),
          {
            domain: 'session_message',
            record: fromChild(refs),
            input: await inputFor(harness, 'message-9:input-2'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(refusal);
      // Nor can any outbox entry carry an input.
      // 送信箱のエントリも入力を持つことはできない。
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          {
            domain: 'session_message',
            record: toChild(refs),
            input: await inputFor(harness, 'message-1:input'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(refusal);
      expect(inputEventsOf(authority)).toBe(1);
    });
  });

  // 【補足】同じ messageId で内容（contentRef/contentDigest）を変えた再配送はチェーン衝突として拒否され、
  // 同じコマンドの再試行はコミット済みの結果をリプレイ（replayed: true）として返すこと。
  it('refuses a redelivery that changes the message under its id', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      await authority.commitExtensionRecord(
        command('message-9:accept'),
        {
          domain: 'session_message',
          record: fromChild(refs),
          input: await inputFor(harness, 'message-9:input'),
        },
        TRUSTED,
      );
      const other = await harness.store.publish(
        'managed-message-content',
        Buffer.from('a different message', 'utf8'),
      );
      await expect(
        authority.commitExtensionRecord(
          command('message-9:changed'),
          {
            domain: 'session_message',
            record: fromChild(refs, 'consumed', {
              contentRef: other,
              contentDigest: other.digest,
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('session_message record message-9 cannot follow');
      // Carrying its own input changes nothing: the taken id answers as
      // the chain conflict, never as the input rule a redelivery meets.
      // 自前の入力を持ってきても何も変わらない: 使用済み ID はチェーン衝突として応答され、
      // 再配送が受ける入力規則のエラーにはならない。
      // 【補足】入力規則の検査はチェーン規則（assertExtensionRevision）の後に行われるため。
      await expect(
        authority.commitExtensionRecord(
          command('message-9:changed'),
          {
            domain: 'session_message',
            record: fromChild(refs, 'accepted', {
              contentRef: other,
              contentDigest: other.digest,
            }),
            input: await inputFor(harness, 'message-9:input-2'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('session_message record message-9 cannot follow');
      // A retried command answers with what it committed.
      // 再試行されたコマンドは、自分がコミットした内容で応答する。
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          {
            domain: 'session_message',
            record: fromChild(refs),
            input: await inputFor(harness, 'message-9:input'),
          },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 1, receipt: { replayed: true } });
    });
  });

  // 【補足】子からの受信は (1) 子実行が無ければ拒否、(2) アタッチ前は「まだ届かない」として拒否（偽造扱いではない）、
  // (3) 送信者がアタッチした子セッションと違えば拒否、(4) 宛先がこのセッションでなければ拒否、され、
  // どの拒否でも入力イベントが増えないこと。
  it('accepts a child message only from the Session its run attached', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const life = childLife(refs);
    const refusal =
      'Session message from a child must come from the Session its run attached.';
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          {
            domain: 'session_message',
            record: fromChild(refs),
            input: await inputFor(harness, 'message-9:input'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Session message must name a child Session run of this Session.',
      );
      await commitChild(authority, life, 2);
      // Before the attach the delivery waits; it is not a forgery.
      // アタッチ前の配送は待機中なのであって、偽造ではない。
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          {
            domain: 'session_message',
            record: fromChild(refs),
            input: await inputFor(harness, 'message-9:input'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Session message from a child arrives only once its run attached.',
      );
      await authority.commitExtensionRecord(
        command('run-1:3'),
        { domain: 'child_run', record: life[2] },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          {
            domain: 'session_message',
            record: fromChild(refs, 'accepted', {
              senderSessionId: 'session-other',
            }),
            input: await inputFor(harness, 'message-9:input'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(refusal);
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          {
            domain: 'session_message',
            record: fromChild(refs, 'accepted', {
              targetSessionId: 'session-other',
            }),
            input: await inputFor(harness, 'message-9:input'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Inbound session message must be addressed to this Session.',
      );
      expect(inputEventsOf(authority)).toBe(0);
    });
  });

  // 【補足】子実行が既に settled（終了）していても、終了前に子が送ったメッセージは受理できること
  // （受信側には「終了済みなら拒否」の規則は無い）。
  it('accepts a message its child sent before the child ended', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 4);
      await expect(
        authority.commitExtensionRecord(
          command('message-9:accept'),
          {
            domain: 'session_message',
            record: fromChild(refs),
            input: await inputFor(harness, 'message-9:input'),
          },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 1 });
    });
  });

  // 【補足】このセッション自身が「子」の立場のルート（親への送信 to_parent/outbound、親からの受信
  // to_child/inbound）は、親子の系譜をコントロールプレーン側だけが知るので、child_run との照合をせずに
  // コミットできること（送信者・宛先がこのセッションかどうかだけを検査する）。
  it("commits a child's own routes, whose lineage only the control plane holds", async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      const toParent = {
        ...toChild(refs, 'accepting'),
        messageId: 'message-2',
        route: 'to_parent',
        targetSessionId: 'session-parent',
      };
      await authority.commitExtensionRecord(
        command('message-2:1'),
        {
          domain: 'session_message',
          record: { ...toParent, run: messageRun('call-send-1', 'planned') },
        },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('message-2:2'),
          { domain: 'session_message', record: toParent },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 2 });
      await expect(
        authority.commitExtensionRecord(
          command('message-3:accept'),
          {
            domain: 'session_message',
            record: {
              ...fromChild(refs),
              messageId: 'message-3',
              route: 'to_child',
              senderSessionId: 'session-parent',
              inputId: 'message-3:input',
            },
            input: await inputFor(harness, 'message-3:input'),
          },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ revision: 1 });
    });
  });

  // 【補足】本文の参照（contentRef）がリソースストアに存在しない場合、コミット時のリソース検査
  // （verifyExtensionResources）で拒否されること。
  it('refuses a message whose content this Session does not hold', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await commitChild(authority, childLife(refs), 3);
      await expect(
        authority.commitExtensionRecord(
          command('message-1:1'),
          {
            domain: 'session_message',
            record: toChild(refs, 'planned', {
              contentRef: { ...refs.content, resourceId: 'never-published' },
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow('resource never-published is not present');
    });
  });
});

// 【補足】子実行の継続（continuation）の規則を確認する。継続は predecessorChildRunId で前任の
// 子実行を指す新しい child_run の開始リビジョンとして表される。
describe('managed session authority child continuations (H4d)', () => {
  // 【補足】run-1 を完了（settled）までコミットし、継続元となる前任者リビジョンを返す。
  async function completed(
    harness: Harness,
    authority: LocalManagedSessionAuthority,
  ): Promise<{ refs: Refs; predecessor: ChildSessionRun }> {
    const refs = await publishRefs(harness);
    const life = childLife(refs);
    await commitChild(authority, life, 4);
    return { refs, predecessor: life[3]! };
  }

  // 【補足】前任者を引き継ぐ継続の開始リビジョンを childContinuationBody() で作る。
  function continuation(
    predecessor: ChildSessionRun,
    refs: Refs,
    childRunId = 'run-2',
  ): ChildSessionRun {
    return childContinuationBody(predecessor, {
      childRunId,
      completion: 'sent',
      inputRef: refs.input,
      executionCallId: `call-${childRunId}`,
    });
  }

  // 【補足】継続ゲートが閉じていれば、child_run 本体を新たに公開する前に拒否されること。
  it('refuses a continuation while its gate is off, publishing nothing', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const { refs, predecessor } = await completed(harness, authority);
      enablement.continuation = false;
      const published = await publishedBodies(harness, 'child_run');
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          { domain: 'child_run', record: continuation(predecessor, refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'child_run continuations are registered but not enabled for submission.',
      );
      expect(await publishedBodies(harness, 'child_run')).toBe(published);
    });
  });

  // 【補足】完了した前任者は 1 回だけ継続でき（run-2）、2 つ目（run-3）は拒否されること。
  // 再オープン後も索引（childContinuations）が再構築され、同じ拒否が続くこと。
  it('continues a completed run once, and rebuilds the chain', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const { refs, predecessor } = await completed(harness, authority);
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          { domain: 'child_run', record: continuation(predecessor, refs) },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ recordId: 'run-2', revision: 1 });
      await expect(
        authority.commitExtensionRecord(
          command('run-3:1'),
          {
            domain: 'child_run',
            record: continuation(predecessor, refs, 'run-3'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Child continuation must name a predecessor no other run continues.',
      );
    });
    await withAuthority(
      harness,
      async (authority) => {
        const refs = await publishRefs(harness);
        const predecessor = childLife(refs)[3]!;
        expect(
          authority.extensionRecord('child_run', 'run-2')?.record,
        ).toMatchObject({ predecessorChildRunId: 'run-1' });
        // The rebuilt index still holds the chain linear.
        // 再構築された索引でも、チェーンは線形のまま保たれる。
        await expect(
          authority.commitExtensionRecord(
            command('run-3:1'),
            {
              domain: 'child_run',
              record: continuation(predecessor, refs, 'run-3'),
            },
            TRUSTED,
          ),
        ).rejects.toThrow(
          'Child continuation must name a predecessor no other run continues.',
        );
      },
      { create: false },
    );
  });

  // 【補足】前任者が (1) 存在しない、(2) 未完了（attached のまま）、(3) 失敗終了（child_failed）の
  // いずれでも継続は拒否されること。継続できるのは stopReason が completed の前任者だけ。
  it('refuses a continuation of a missing, unfinished or failed run', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const refs = await publishRefs(harness);
      const life = childLife(refs);
      const settled = life[3]!;
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          { domain: 'child_run', record: continuation(settled, refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Child continuation must name a child run of this Session of its own kind.',
      );
      await commitChild(authority, life, 3);
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          { domain: 'child_run', record: continuation(settled, refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Child continuation must follow a run that completed with its result.',
      );
      await authority.commitExtensionRecord(
        command('run-1:4'),
        {
          domain: 'child_run',
          record: childFailBody(life[2]!, {
            stopReason: 'child_failed',
            reason: null,
            started: true,
          }),
        },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          { domain: 'child_run', record: continuation(settled, refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Child continuation must follow a run that completed with its result.',
      );
    });
  });

  // 【補足】前任者（session 型）と異なる種類（workflow）の継続は拒否されること。
  it('refuses a continuation of another kind', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const { refs, predecessor } = await completed(harness, authority);
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          {
            domain: 'child_run',
            record: { ...continuation(predecessor, refs), kind: 'workflow' },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Child continuation must name a child run of this Session of its own kind.',
      );
    });
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。スコープ・深さ・
  // ワークスペースモード・作業ディレクトリのどれか 1 つでも前任者と変えた継続は拒否されること。
  // `%s` には各行の先頭要素（ラベル）が入る。
  it.each([
    ['scope', { ownerScopeId: 'scope-other' }],
    ['depth', { depth: 2 }],
    ['workspace mode', { workspaceMode: 'snapshot' }],
    ['working directory', { workingDirectory: 'packages' }],
  ])('refuses a continuation that changes its %s', async (_label, change) => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const { refs, predecessor } = await completed(harness, authority);
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          {
            domain: 'child_run',
            record: { ...continuation(predecessor, refs), ...change },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        "Child continuation must keep its predecessor's scope, tree, workspace and definition.",
      );
    });
  });

  // 【補足】定義ピンのダイジェストを変えた継続、定義を null にした継続のどちらも拒否されること。
  it('refuses a continuation that changes or drops the definition', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const { refs, predecessor } = await completed(harness, authority);
      const base = continuation(predecessor, refs);
      for (const definition of [
        { ...DEFINITION, definitionDigest: 'e'.repeat(64) },
        null,
      ]) {
        await expect(
          authority.commitExtensionRecord(
            command('run-2:1'),
            {
              domain: 'child_run',
              record: { ...base, run: { ...base.run, definition } },
            },
            TRUSTED,
          ),
        ).rejects.toThrow(
          "Child continuation must keep its predecessor's scope, tree, workspace and definition.",
        );
      }
    });
  });

  // 【補足】継続 run-2 が「一度も開始しなかった」と証明されて失敗（creation_failed, started: false →
  // execution が not_started_proven）すると前任者は解放され、別の継続 run-3 を開ける。ただし run-3 が
  // 前任者を取った後の run-4 は拒否され、再オープン後も run-3 が残っていること。
  it('releases a predecessor whose continuation never started', async () => {
    const harness = await createHarness();
    const taken =
      'Child continuation must name a predecessor no other run continues.';
    await withAuthority(harness, async (authority) => {
      const { refs, predecessor } = await completed(harness, authority);
      const first = continuation(predecessor, refs) as ChildSessionRun;
      await authority.commitExtensionRecord(
        command('run-2:1'),
        { domain: 'child_run', record: first },
        TRUSTED,
      );
      // While the continuation may still start, the predecessor is taken.
      // 継続がまだ開始しうる間は、前任者は使用中（取られた状態）である。
      await expect(
        authority.commitExtensionRecord(
          command('run-3:1'),
          {
            domain: 'child_run',
            record: continuation(predecessor, refs, 'run-3'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(taken);
      await authority.commitExtensionRecord(
        command('run-2:2'),
        {
          domain: 'child_run',
          record: childFailBody(first, {
            stopReason: 'creation_failed',
            reason: null,
            started: false,
          }),
        },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('run-3:1'),
          {
            domain: 'child_run',
            record: continuation(predecessor, refs, 'run-3'),
          },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ recordId: 'run-3' });
      await expect(
        authority.commitExtensionRecord(
          command('run-4:1'),
          {
            domain: 'child_run',
            record: continuation(predecessor, refs, 'run-4'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(taken);
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.extensionRecord('child_run', 'run-3')).toBeDefined();
      },
      { create: false },
    );
  });

  // 【補足】継続が実際に開始（dispatched → attached）してから失敗した場合は、前任者の状態に影響した
  // 可能性があるため【推測】前任者は解放されず、別の継続は拒否されたままであること。
  it('keeps a predecessor taken by a continuation that started and failed', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const { refs, predecessor } = await completed(harness, authority);
      const first = continuation(predecessor, refs) as ChildSessionRun;
      const dispatched = childDispatchBody(first, {
        dispatchId: 'dispatch-run-2',
        runtime: BINDING,
      });
      const attached = childAttachBody(dispatched, {
        childSessionId: 'session-child-2',
      });
      for (const [index, record] of [
        first,
        dispatched,
        attached,
        childFailBody(attached, {
          stopReason: 'child_failed',
          reason: null,
          started: true,
        }),
      ].entries()) {
        await authority.commitExtensionRecord(
          command(`run-2:${index + 1}`),
          { domain: 'child_run', record },
          TRUSTED,
        );
      }
      await expect(
        authority.commitExtensionRecord(
          command('run-3:1'),
          {
            domain: 'child_run',
            record: continuation(predecessor, refs, 'run-3'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Child continuation must name a predecessor no other run continues.',
      );
    });
  });

  // 【補足】停止要求（childStopRequestedBody）が出された後に完了した子実行は、completed であっても
  // 継続で「蘇らせる」ことはできないこと（停止の意思を覆さないため【推測】）。
  it('refuses to revive a run whose stop was requested', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const refs = await publishRefs(harness);
      const life = childLife(refs);
      const stopping = childStopRequestedBody(life[2]!);
      const settled = childSettleCompletedBody(stopping, {
        resultRef: refs.result,
        terminalReceiptRef: refs.receipt,
      });
      await commitChild(authority, [...life.slice(0, 3), stopping, settled], 5);
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          { domain: 'child_run', record: continuation(settled, refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(
        'Child continuation cannot revive a run whose stop was requested.',
      );
    });
  });

  // 【補足】深さ 2 以上の入れ子の子実行では rootSessionId がこのセッションではないので、
  // 継続規則（前任者と同じ rootSessionId）だけがツリーを保証する。別ツリーへの継続は拒否、同じツリーなら受理。
  it('keeps a nested run continuation in its own tree', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const refs = await publishRefs(harness);
      // Past the first level, the tree root is not this Session, so only
      // the continuation rule binds the continuation to it.
      // 第 1 階層より深いと、ツリーのルートはこの Session ではないので、
      // 継続をそのツリーに結び付けるのは継続規則だけである。
      const nested = childLife(refs).map((record) => ({
        ...record,
        depth: 2,
        rootSessionId: 'session-root',
      }));
      await commitChild(authority, nested, 4);
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          {
            domain: 'child_run',
            record: {
              ...continuation(nested[3]!, refs),
              rootSessionId: 'session-other',
            },
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        "Child continuation must keep its predecessor's scope, tree, workspace and definition.",
      );
      await expect(
        authority.commitExtensionRecord(
          command('run-2:1'),
          { domain: 'child_run', record: continuation(nested[3]!, refs) },
          TRUSTED,
        ),
      ).resolves.toMatchObject({ recordId: 'run-2' });
    });
  });
});
