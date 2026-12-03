/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（メール等の外部メッセージング連携）用の 2 つの
// Stage H ドメインを LocalManagedSessionAuthority でコミットしたときの規則を検証するテスト。
//   - channel_route: 外部アカウント／チャット範囲とセッションを結び付ける「経路」の束縛。
//     ポリシー（policyRef）でアダプター（email など）や送信者許可リストを指定する。
//   - channel_delivery: セッションの出力をセグメントに分けて外部へ送る「配送」。
//     セグメントごとにプロバイダーの受領（receipt）を記録し、ACK 喪失時は 'unknown' で再送を禁止する。
// 主な検証: リビジョンチェーン（世代の後退禁止）、配送状態の遷移、参照リソースの閉包、
// アダプターの有効化ゲート、配送と経路リビジョンの結合、再オープン時の復元とリプレイ。
// レコード形式: ./managed-channel-record.ts、操作: ./managed-channel-operations.ts。

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

// H5b/H5c enabled both domains for the email adapter: this suite drives the
// real gates — the adapter named by the route's committed policy, and the
// delivery's binding to its committed route.
// 日本語
// H5b/H5c でメールアダプター向けに両ドメインが有効化された: このスイートは本物のゲート
// （経路のコミット済みポリシーが指定するアダプター、および配送とコミット済み経路の結合）を通して動かす。
const temporaryDirectories = new Set<string>();

afterEach(async () => {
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

// 【補足】テスト用環境（一時ディレクトリ・リソースストア・疑似時計 now）。本番の Harness とは別物。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-channel-'),
  );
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

// 【補足】リースを取得して authority を開き、run 実行後に必ず解放する。
// options.create === false なら既存ジャーナルを再オープンする（復旧の模擬）。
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
      now: () => harness.now,
      resources: harness.store,
      cwd: '/workspace',
      version: 'test',
      ...(create === undefined ? {} : { create }),
    });
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】経路ポリシーの内容: メールアダプター、許可リスト方式で sender-1 のみ受け付け、
// 'followup' モードで配送する。
const EMAIL_POLICY = {
  adapter: 'email',
  senderPolicy: 'allowlist',
  allowedSenders: ['sender-1'],
  dispatchMode: 'followup',
};

interface ChannelRefs {
  readonly policy: ManagedSessionDurableRef;
  readonly result: ManagedSessionDurableRef;
  readonly seg1: ManagedSessionDurableRef;
  readonly seg2: ManagedSessionDurableRef;
  readonly proof: ManagedSessionDurableRef;
}

// The writer-side closure reads every reference a body names, so the test
// publishes real content and builds records from the returned refs.
// 日本語
// 書き込み側の閉包検査はレコード本体が指すすべての参照を読み込むので、テストは
// 実際の内容を公開し、返された参照からレコードを組み立てる。
async function publishRefs(harness: Harness): Promise<ChannelRefs> {
  return {
    policy: await harness.store.publish(
      'managed-channel-policy',
      Buffer.from(JSON.stringify(EMAIL_POLICY), 'utf8'),
    ),
    result: await harness.store.publish(
      'managed-tool-result',
      Buffer.from('{"text":"ok"}', 'utf8'),
    ),
    seg1: await harness.store.publish(
      'channel-delivery-segment',
      Buffer.from('part one', 'utf8'),
    ),
    seg2: await harness.store.publish(
      'channel-delivery-segment',
      Buffer.from('part two', 'utf8'),
    ),
    proof: await harness.store.publish(
      'channel-delivery-receipt',
      Buffer.from('{"250":"ok"}', 'utf8'),
    ),
  };
}

// 【補足】プロバイダー（メールサーバ等）が受理したことを示す受領情報の雛形。proofRef は
// 受理の証拠（例: SMTP 応答）を保存したリソースへの参照で、null も可。
const RECEIPT_1 = {
  providerMessageId: 'provider-msg-1',
  acceptedAt: 1_750_000_000_000,
  proofRef: null,
};

// 【補足】channel_route レコードの雛形（routeRevision 3、accountGeneration 7、admitted）。
// overrides でトップレベル、runOverrides で run（実行状態）を上書きする。
function route(
  refs: ChannelRefs,
  overrides: Record<string, unknown> = {},
  runOverrides: Record<string, unknown> = {},
) {
  return {
    routeId: 'route-1',
    channelInstanceId: 'instance-1',
    accountId: 'account-1',
    accountGeneration: 7,
    routeRevision: 3,
    rootSessionId: sessionId,
    sessionId,
    scope: {
      kind: 'user',
      senderId: 'sender-1',
      chatId: 'chat-1',
      threadId: null,
    },
    policyRef: refs.policy,
    run: {
      state: 'admitted',
      reason: null,
      definition: null,
      executionCallId: null,
      effectId: 'route-1',
      dispatchId: null,
      deliveryId: null,
      execution: null,
      runtime: null,
      delivery: null,
      ...runOverrides,
    },
    ...overrides,
  };
}

// 【補足】channel_delivery レコードの雛形。2 セグメント固定で、receipts[i] が i 番目の
// セグメントの受領（null = 未受領）。runState は run.state、lineState は配送ライン
// （run.delivery.state: planned / sending / unknown / delivered 等）の状態。
// `receipts[index] ?? null` の `??` は左辺が null/undefined のときだけ右辺を使う演算子。
function delivery(
  refs: ChannelRefs,
  receipts: ReadonlyArray<object | null>,
  runState: string,
  lineState: string,
  overrides: Record<string, unknown> = {},
  runOverrides: Record<string, unknown> = {},
) {
  return {
    deliveryId: 'delivery-1',
    routeId: 'route-1',
    routeRevision: 3,
    sourceTurnId: 'turn-1',
    contentRef: refs.result,
    segments: [refs.seg1, refs.seg2].map((contentRef, index) => ({
      segmentId: `seg-${index + 1}`,
      ordinal: index,
      contentRef,
      receipt: receipts[index] ?? null,
    })),
    cancelRequested: false,
    run: {
      state: runState,
      reason: null,
      definition: null,
      executionCallId: null,
      effectId: 'delivery-1',
      dispatchId: null,
      deliveryId: 'delivery-1',
      execution: null,
      runtime: null,
      delivery: { target: 'channel', state: lineState },
      ...runOverrides,
    },
    ...overrides,
  };
}

// 【補足】ドメインに応じた操作名（commitChannelRoute / commitChannelDelivery）のコマンドを作る。
function command(
  domain: 'channel_route' | 'channel_delivery',
  commandId: string,
) {
  return {
    operation:
      domain === 'channel_route'
        ? 'commitChannelRoute'
        : 'commitChannelDelivery',
    commandId,
    sessionKey,
    contentDigest: 'd'.repeat(64),
  };
}

const TRUSTED = { class: 'trusted_entry' } as const;

/** Every delivery goes out through a committed route at its revision. （すべての配送は、そのリビジョンのコミット済み経路を通じて送り出される） */
// 【補足】配送テストの前提として route-1 の初回リビジョンをコミットするヘルパー。
async function bindRoute(
  authority: LocalManagedSessionAuthority,
  refs: ChannelRefs,
): Promise<void> {
  await authority.commitExtensionRecord(
    command('channel_route', 'route-1:1'),
    { domain: 'channel_route', record: route(refs) },
    TRUSTED,
  );
}

describe('managed session authority channel records', () => {
  // 【補足】経路のリビジョンを admitted → running → 世代繰り上げ（routeRevision 4 / generation 8）と
  // 連鎖させられること、operationId は最初のコマンド ID のままであること、経路はタスクとして
  // 投影されないことを検証する。
  it('chains route revisions including a generation rollover and projects no task', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      const first = await authority.commitExtensionRecord(
        command('channel_route', 'route-1:1'),
        { domain: 'channel_route', record: route(refs) },
        TRUSTED,
      );
      expect(first).toMatchObject({
        domain: 'channel_route',
        recordId: 'route-1',
        revision: 1,
        receipt: { replayed: false },
      });
      expect(first.recordRef.kind).toBe('managed-channel_route');
      expect(authority.taskViews()).toEqual([]);

      harness.now = 2_000;
      await authority.commitExtensionRecord(
        command('channel_route', 'route-1:2'),
        {
          domain: 'channel_route',
          record: route(refs, {}, { state: 'running' }),
        },
        TRUSTED,
      );

      // A provider re-key rolls the account generation forward with the
      // binding revision; the old generation admits nothing new because the
      // chain keying forbids a rollback.
      // 日本語
      // プロバイダー側の鍵の再発行（re-key）で、束縛リビジョンとともにアカウント世代が
      // 進む。チェーンのキー付けが巻き戻しを禁じるので、古い世代は新しいものを何も受け付けない。
      harness.now = 3_000;
      const rolled = await authority.commitExtensionRecord(
        command('channel_route', 'route-1:3'),
        {
          domain: 'channel_route',
          record: route(
            refs,
            { routeRevision: 4, accountGeneration: 8 },
            { state: 'running' },
          ),
        },
        TRUSTED,
      );
      expect(rolled.revision).toBe(3);
      expect(
        authority.extensionRecord('channel_route', 'route-1'),
      ).toMatchObject({
        revision: 3,
        operationId: 'route-1:1',
      });
      expect(authority.taskViews()).toEqual([]);
    });
  });

  // 【補足】アカウント世代を後退させる（7 → 6）繰り上げは拒否され、何もコミットされないことを検証。
  it('refuses a route rollover that moves the generation backwards', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('channel_route', 'route-1:1'),
        { domain: 'channel_route', record: route(refs) },
        TRUSTED,
      );
      const before = authority.committedSequence;
      await expect(
        authority.commitExtensionRecord(
          command('channel_route', 'route-1:2'),
          {
            domain: 'channel_route',
            record: route(refs, { routeRevision: 4, accountGeneration: 6 }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/cannot follow|successor|revision/im);
      expect(authority.committedSequence).toBe(before);
    });
  });

  // 【補足】routeRevision を上げずに束縛先（sessionId）だけ変える再束縛は拒否されることを検証。
  it('refuses a same-revision rebind', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('channel_route', 'route-1:1'),
        { domain: 'channel_route', record: route(refs) },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('channel_route', 'route-1:2'),
          {
            domain: 'channel_route',
            record: route(refs, { sessionId: 'session-2' }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/cannot follow|successor|revision/im);
    });
  });

  // 【補足】配送が planned → sending（1 つ目受領）→ unknown（2 つ目の ACK 喪失）→ delivered
  // （両方受領）と進められること、配送が経路セッションのタスク（channel_delivery, completed）として
  // 投影されることを検証する。
  it('chains a delivery from plan through a lost ACK to proven delivery', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await bindRoute(authority, refs);
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:1'),
        {
          domain: 'channel_delivery',
          record: delivery(refs, [null, null], 'admitted', 'planned'),
        },
        TRUSTED,
      );
      harness.now = 2_000;
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:2'),
        {
          domain: 'channel_delivery',
          record: delivery(refs, [RECEIPT_1, null], 'running', 'sending'),
        },
        TRUSTED,
      );
      // The second segment's ACK is lost: the record says the provider may
      // hold it, and nothing may resend it.
      // 日本語
      // 2 つ目のセグメントの ACK が失われた: レコードは「プロバイダーが保持しているかもしれない」
      // ことを表し、何者もそれを再送してはならない（二重送信の防止）。
      harness.now = 3_000;
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:3'),
        {
          domain: 'channel_delivery',
          record: delivery(refs, [RECEIPT_1, null], 'waiting', 'unknown'),
        },
        TRUSTED,
      );
      harness.now = 4_000;
      const last = await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:4'),
        {
          domain: 'channel_delivery',
          record: delivery(
            refs,
            [RECEIPT_1, { ...RECEIPT_1, providerMessageId: 'provider-msg-2' }],
            'settled',
            'delivered',
          ),
        },
        TRUSTED,
      );
      expect(last.revision).toBe(4);
      // A delivery is a task of its route Session (#13746 F3).
      // 配送は、その経路が属するセッションのタスクである（#13746 F3）。
      expect(authority.taskViews()).toEqual([
        expect.objectContaining({
          kind: 'channel_delivery',
          state: 'completed',
        }),
      ]);
      expect(
        authority.extensionRecord('channel_delivery', 'delivery-1'),
      ).toMatchObject({ revision: 4 });
    });
  });

  // 【補足】一度 'unknown'（届いたか不明）になった配送は 'sending' へ戻れない（再送禁止）ことを検証。
  it('never lets an unknown delivery return to sending', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await bindRoute(authority, refs);
      for (const [index, record] of [
        delivery(refs, [null, null], 'admitted', 'planned'),
        delivery(refs, [RECEIPT_1, null], 'running', 'sending'),
        delivery(refs, [RECEIPT_1, null], 'waiting', 'unknown'),
      ].entries()) {
        await authority.commitExtensionRecord(
          command('channel_delivery', `delivery-1:${index + 1}`),
          { domain: 'channel_delivery', record },
          TRUSTED,
        );
      }
      const before = authority.committedSequence;
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-1:4'),
          {
            domain: 'channel_delivery',
            record: delivery(refs, [RECEIPT_1, null], 'running', 'sending'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/cannot follow|successor|revision/im);
      expect(authority.committedSequence).toBe(before);
    });
  });

  // 【補足】同じ commandId の再送がリプレイになること、再オープン後に経路・配送の両チェーンと
  // タスク（pending）が復元されることを検証する。
  it('rebuilds both chains on reopen and replays a repeated command', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await authority.commitExtensionRecord(
        command('channel_route', 'route-1:1'),
        { domain: 'channel_route', record: route(refs) },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:1'),
        {
          domain: 'channel_delivery',
          record: delivery(refs, [null, null], 'admitted', 'planned'),
        },
        TRUSTED,
      );
      const replay = await authority.commitExtensionRecord(
        command('channel_route', 'route-1:1'),
        { domain: 'channel_route', record: route(refs) },
        TRUSTED,
      );
      expect(replay.revision).toBe(1);
      expect(replay.receipt.replayed).toBe(true);
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(
          authority.extensionRecord('channel_route', 'route-1'),
        ).toMatchObject({ revision: 1 });
        expect(
          authority.extensionRecord('channel_delivery', 'delivery-1'),
        ).toMatchObject({ revision: 1 });
        expect(authority.taskViews()).toEqual([
          expect.objectContaining({
            kind: 'channel_delivery',
            state: 'pending',
          }),
        ]);
      },
      { create: false },
    );
  });

  // 【補足】未公開のリソース参照を含む経路・配送はどちらも拒否されることを検証する。
  it('refuses a record whose reference was never published', async () => {
    const harness = await createHarness();
    const unpublished: ManagedSessionDurableRef = {
      resourceId: 'never-published',
      kind: 'channel-delivery-segment',
      schemaVersion: 1,
      byteLength: 2,
      digest: 'f'.repeat(64),
    };
    const refs: ChannelRefs = {
      policy: unpublished,
      result: unpublished,
      seg1: unpublished,
      seg2: unpublished,
      proof: unpublished,
    };
    await withAuthority(harness, async (authority) => {
      await expect(
        authority.commitExtensionRecord(
          command('channel_route', 'route-1:1'),
          { domain: 'channel_route', record: route(refs) },
          TRUSTED,
        ),
      ).rejects.toThrow(/never-published|channel-policy|resource|reference/im);
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-1:1'),
          {
            domain: 'channel_delivery',
            record: delivery(refs, [null, null], 'admitted', 'planned'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(
        /never-published|channel-delivery-segment|resource|reference/im,
      );
    });
  });

  // 【補足】受領に証拠参照（proofRef）を持つ配送もコミットでき、再オープン後も復元されることを検証。
  it('commits a delivery whose receipt carries a proof reference', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    await withAuthority(harness, async (authority) => {
      await bindRoute(authority, refs);
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:1'),
        {
          domain: 'channel_delivery',
          record: delivery(refs, [null, null], 'admitted', 'planned'),
        },
        TRUSTED,
      );
      harness.now = 2_000;
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:2'),
        {
          domain: 'channel_delivery',
          record: delivery(
            refs,
            [{ ...RECEIPT_1, proofRef: refs.proof }, null],
            'running',
            'sending',
          ),
        },
        TRUSTED,
      );
      harness.now = 3_000;
      const last = await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:3'),
        {
          domain: 'channel_delivery',
          record: delivery(
            refs,
            [
              { ...RECEIPT_1, proofRef: refs.proof },
              { ...RECEIPT_1, providerMessageId: 'provider-msg-2' },
            ],
            'settled',
            'delivered',
          ),
        },
        TRUSTED,
      );
      expect(last.revision).toBe(3);
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(
          authority.extensionRecord('channel_delivery', 'delivery-1'),
        ).toMatchObject({ revision: 3 });
      },
      { create: false },
    );
  });

  // 【補足】参照の種類（結果本体・セグメント・受領の証拠・経路ポリシー）ごとに、1 つだけ欠けても
  // 個別に拒否されることを検証する（どの参照も閉包検査の対象であることの確認）。
  it('refuses each unpublished reference kind on its own', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const unpublished = (resourceId: string, kind: string) => ({
      resourceId,
      kind,
      schemaVersion: 1,
      byteLength: 2,
      digest: 'f'.repeat(64),
    });
    await withAuthority(harness, async (authority) => {
      // Only the formal result is missing.
      // 正式な結果本体だけが欠けている場合。
      const noResult = {
        ...refs,
        result: unpublished('no-result', 'managed-tool-result'),
      };
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-no-result'),
          {
            domain: 'channel_delivery',
            record: delivery(noResult, [null, null], 'admitted', 'planned'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/no-result|resource|reference/im);
      // Only one segment's bytes are missing.
      // 1 つのセグメントの内容だけが欠けている場合。
      const noSeg = {
        ...refs,
        seg2: unpublished('no-seg-2', 'channel-delivery-segment'),
      };
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-no-seg'),
          {
            domain: 'channel_delivery',
            record: delivery(noSeg, [null, null], 'admitted', 'planned'),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/no-seg-2|resource|reference/im);
      // Only the receipt's proof is missing.
      // 受領の証拠だけが欠けている場合。
      const noProof = {
        ...refs,
        proof: unpublished('no-proof', 'channel-delivery-receipt'),
      };
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-no-proof'),
          {
            domain: 'channel_delivery',
            record: delivery(
              noProof,
              [{ ...RECEIPT_1, proofRef: noProof.proof }, null],
              'running',
              'sending',
            ),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/no-proof|resource|reference/im);
      // Only the route's policy is missing.
      // 経路のポリシーだけが欠けている場合。
      const noPolicy = {
        ...refs,
        policy: unpublished('no-policy', 'channel-policy'),
      };
      await expect(
        authority.commitExtensionRecord(
          command('channel_route', 'route-no-policy'),
          { domain: 'channel_route', record: route(noPolicy) },
          TRUSTED,
        ),
      ).rejects.toThrow(/no-policy|resource|reference/im);
    });
  });

  // 【補足】ポリシーが未有効化のアダプター（telegram）を指す経路や、形式不正なポリシーは拒否されること、
  // このゲートは初回だけでなく世代繰り上げの再束縛でも適用されることを検証する。
  it('refuses a route whose committed policy names an adapter that is not enabled', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const foreign = {
      ...refs,
      policy: await harness.store.publish(
        'managed-channel-policy',
        Buffer.from(
          JSON.stringify({ ...EMAIL_POLICY, adapter: 'telegram' }),
          'utf8',
        ),
      ),
    };
    const malformed = {
      ...refs,
      policy: await harness.store.publish(
        'managed-channel-policy',
        Buffer.from('{"allowed":["sender-1"]}', 'utf8'),
      ),
    };
    await withAuthority(harness, async (authority) => {
      const before = authority.committedSequence;
      await expect(
        authority.commitExtensionRecord(
          command('channel_route', 'route-1:1'),
          { domain: 'channel_route', record: route(foreign) },
          TRUSTED,
        ),
      ).rejects.toThrow(/adapter telegram is not enabled/);
      await expect(
        authority.commitExtensionRecord(
          command('channel_route', 'route-1:1'),
          { domain: 'channel_route', record: route(malformed) },
          TRUSTED,
        ),
      ).rejects.toThrow(ManagedSessionRecordError);
      expect(authority.committedSequence).toBe(before);
      // The gate runs on every revision: a rollover rebind that rebinds the
      // policy cannot carry an adapter the enablement list does not admit,
      // for a chain opened by email or anyone else.
      // 日本語
      // ゲートはすべてのリビジョンで実行される: ポリシーを束縛し直す繰り上げ再束縛は、
      // メールで開かれたチェーンであれ他のものであれ、有効化リストが認めないアダプターを持ち込めない。
      await bindRoute(authority, refs);
      const opened = authority.committedSequence;
      await expect(
        authority.commitExtensionRecord(
          command('channel_route', 'route-1:2'),
          {
            domain: 'channel_route',
            record: route(foreign, {
              routeRevision: 4,
              accountGeneration: 8,
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/adapter telegram is not enabled/);
      expect(authority.committedSequence).toBe(opened);
    });
  });

  // 【補足】配送は「ピン留めしたリビジョンのコミット済み経路」が必要: 経路なし・古いリビジョンは拒否、
  // 正しいリビジョンなら計画をコミットでき、その後経路が改訂されても既存の計画は取り消されない。
  // 経路が廃止（cancelled）されると新しい配送は受け付けないことを検証する。
  it('refuses a delivery without its committed route at the pinned revision', async () => {
    const harness = await createHarness();
    const refs = await publishRefs(harness);
    const planned = () => delivery(refs, [null, null], 'admitted', 'planned');
    await withAuthority(harness, async (authority) => {
      // No route at all.
      // 経路がまったく存在しない場合。
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-1:1'),
          { domain: 'channel_delivery', record: planned() },
          TRUSTED,
        ),
      ).rejects.toThrow(/committed route at the pinned revision/);
      await bindRoute(authority, refs);
      // The route exists at revision 3; a plan against 2 is stale.
      // 経路はリビジョン 3 で存在する。リビジョン 2 に対する計画は古い。
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-1:1'),
          {
            domain: 'channel_delivery',
            record: delivery(refs, [null, null], 'admitted', 'planned', {
              routeRevision: 2,
            }),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/committed route at the pinned revision/);
      // The pinned revision commits; a later route revision does not undo
      // a committed plan.
      // 日本語
      // ピン留めしたリビジョンならコミットできる。後の経路リビジョンがコミット済みの計画を
      // 取り消すことはない。
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:1'),
        { domain: 'channel_delivery', record: planned() },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('channel_route', 'route-1:2'),
        {
          domain: 'channel_route',
          record: route(refs, { routeRevision: 4, accountGeneration: 8 }),
        },
        TRUSTED,
      );
      await authority.commitExtensionRecord(
        command('channel_delivery', 'delivery-1:2'),
        {
          domain: 'channel_delivery',
          record: delivery(refs, [RECEIPT_1, null], 'running', 'sending'),
        },
        TRUSTED,
      );
      // A retired route admits no new delivery.
      // 廃止された経路は新しい配送を受け付けない。
      await authority.commitExtensionRecord(
        command('channel_route', 'route-1:3'),
        {
          domain: 'channel_route',
          record: route(
            refs,
            { routeRevision: 4, accountGeneration: 8 },
            { state: 'cancelled' },
          ),
        },
        TRUSTED,
      );
      await expect(
        authority.commitExtensionRecord(
          command('channel_delivery', 'delivery-2:1'),
          {
            domain: 'channel_delivery',
            record: delivery(
              refs,
              [null, null],
              'admitted',
              'planned',
              { deliveryId: 'delivery-2', routeRevision: 4 },
              { effectId: 'delivery-2', deliveryId: 'delivery-2' },
            ),
          },
          TRUSTED,
        ),
      ).rejects.toThrow(/committed route at the pinned revision/);
    });
  });
});
