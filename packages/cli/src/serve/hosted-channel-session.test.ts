/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  CHANNEL_CAPACITY_NOTICE,
  CHANNEL_TRUNCATION_NOTICE,
  MANAGED_CHANNEL_LIMITS,
  channelInputId,
  channelRouteId,
  encodeChannelReply,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';
import {
  ChannelGenerationStaleError,
  HostedChannelSession,
  type ChannelSubmitInputParams,
} from './hosted-channel-session.js';

// 【補足】このファイルの役割: hosted-channel-session.ts の HostedChannelSession
// （メールなど外部メッセージングの「チャネル」とセッションをつなぐ集約口）の単体テスト。
// - 受信側（inbound）: submitInput() がルート（channel_route）を開き、入力をジャーナルに
//   コミットすること、再配送の冪等性、世代（accountGeneration）の切り替え、アダプター
//   ゲート、添付の取り込みとサイズ制限を検証する。
// - 送信側（outbound）: Turn 確定後の planReply() で返信（channel_delivery）を計画し、
//   claim → receipt / settle / cancel / resend と状態機械を進める流れ、長文の分割
//   （segments）、サイズ上限、クラッシュ後の reconcileReplies() を検証する。
// 本物の LocalManagedSessionAuthority とリソースストアを一時ディレクトリ上で使い、
// トランスクリプト（sink）だけを配列 harness.records で代用する。

// The H5 gates are real: both domains are enabled and the email adapter is
// admitted, so this suite drives the hosted funnel with no enablement mock.
//
// 日本語
// H5 のゲートは本物を使う: 両方のドメイン（channel_route / channel_delivery）が有効で、
// email アダプターも許可されているので、このスイートは有効化のモックなしで
// ホスト側の集約口を動かす。
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

// 【補足】テスト用の作業環境。records はトランスクリプト（チャット記録）の代用品で、
// HostedChannelSession は sink 経由でここを読み書きする。now は authority の時計。
interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  readonly records: ChatRecord[];
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-channel-'));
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
    records: [],
    now: 1_000,
  };
}

// 【補足】セッションを開いて HostedChannelSession を組み立て、run を実行するヘルパー:
// 1. 書き込みリースを取得（同一セッションへの同時書き込みを防ぐ排他ロック）
// 2. options.create !== false なら新規作成用の定義を公開し、authority を新規作成。
//    create: false なら既存ジャーナルを読み直して開く（= プロセス再起動を模擬）
// 3. sink を配列で実装。write() で turn_result 系の systemPayload（promptId と state）を
//    受け取ったら settleInJournal() でジャーナル側の turn.settled も書く。
//    【補足】settleInterruptedWake() が書く記録を本番同様にジャーナルへ反映させるため。
// 4. 終了時はリースを解放する。
async function withSession<T>(
  harness: Harness,
  run: (
    channels: HostedChannelSession,
    authority: LocalManagedSessionAuthority,
  ) => Promise<T>,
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
    const channels = new HostedChannelSession(
      {
        authority,
        resources: harness.store,
        sink: {
          project: async () => [...harness.records],
          write: async (record: ChatRecord) => {
            harness.records.push(record);
            const payload = record.systemPayload as
              | { promptId?: string; state?: string }
              | undefined;
            if (payload?.promptId && typeof payload.state === 'string') {
              await settleInJournal(
                harness,
                authority,
                payload.promptId,
                payload.state as 'completed' | 'error' | 'cancelled',
              );
            }
          },
        },
      },
      sessionKey,
    );
    return await run(channels, authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】受信イベントの同一性を決める要素。channelInputId() はこれらから入力 ID を
// 決定的に導出するので、同じ IDENTITY の再送は同じ入力 ID（= 再配送）になる。
// platformEventId や accountGeneration を変えると別の入力になる。
const IDENTITY = {
  tenantId: 'tenant-1',
  channelInstanceId: 'mail-1',
  accountGeneration: 1,
  platformEventId: '1700:42',
  semanticRevision: 1,
};

// 【補足】会話の範囲（スコープ）。chat_thread は「相手 × スレッド」単位でルートを分ける。
// `as const` はリテラル型 'chat_thread' のまま推論させるための指定（付けないと string に広がる）。
const SCOPE = {
  kind: 'chat_thread' as const,
  senderId: null,
  chatId: 'alice@example.com',
  threadId: 'thread-1',
};

// 【補足】submitInput() に渡す受信メッセージのテスト用ファクトリ。既定は「alice から
// 許可リスト（allowlist）経由で届いた email、添付なし」。overrides で一部を差し替える。
// accountGeneration / platformEventId を上書きした場合は入力 ID の計算にも反映させる。
// Partial<T> は T の全プロパティを省略可能にした型（Java にはない TypeScript の型変換）。
function inbound(
  overrides: Partial<ChannelSubmitInputParams> = {},
): ChannelSubmitInputParams {
  const identity = {
    ...IDENTITY,
    ...(overrides.accountGeneration !== undefined
      ? { accountGeneration: overrides.accountGeneration }
      : {}),
    ...(overrides.platformEventId !== undefined
      ? { platformEventId: overrides.platformEventId }
      : {}),
  };
  return {
    inputId: channelInputId(identity),
    channelInstanceId: 'mail-1',
    accountId: 'agent@example.com',
    accountGeneration: identity.accountGeneration,
    platformEventId: identity.platformEventId,
    semanticRevision: 1,
    scope: SCOPE,
    policy: {
      adapter: 'email',
      senderPolicy: 'allowlist',
      allowedSenders: ['alice@example.com'],
      dispatchMode: 'followup',
    },
    senderId: 'alice@example.com',
    chatId: 'alice@example.com',
    threadId: 'thread-1',
    subject: 'Build status',
    text: 'Please check the build.',
    attachments: [],
    replyContext: {
      parent: '<a@example.com>',
      references: ['<a@example.com>'],
    },
    ...overrides,
  };
}

// 【補足】上記のチャネル・アカウント・スコープから導出される期待ルート ID。
const ROUTE_ID = channelRouteId({
  channelInstanceId: 'mail-1',
  accountId: 'agent@example.com',
  scope: SCOPE,
});

/** The turn the wake pump would run, settled as the harness records it. （wake ポンプが実行するはずの Turn を、Harness が記録する形で確定させる） */
// 【補足】トランスクリプト側に user / assistant / turn_result の 3 レコードを積む。
// parts を渡すと assistant の本文を細かく指定できる（thought パートの除外テスト用）。
// ジャーナル側の確定は別途 settleInJournal() で行う。
function settleTurn(
  harness: Harness,
  turnId: string,
  text: string,
  state: 'completed' | 'error' | 'cancelled' = 'completed',
  parts?: Array<{ text: string; thought?: boolean }>,
): void {
  const base = {
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    cwd: '/workspace',
    version: 'hosted-harness/1',
  };
  harness.records.push(
    {
      ...base,
      uuid: `${turnId}:user`,
      type: 'user',
      daemonPromptId: turnId,
      message: { role: 'user', parts: [{ text: 'channel' }] },
    } as ChatRecord,
    {
      ...base,
      uuid: `${turnId}:assistant`,
      type: 'assistant',
      daemonPromptId: turnId,
      message: { role: 'model', parts: parts ?? [{ text }] },
    } as ChatRecord,
    {
      ...base,
      uuid: `${turnId}:result`,
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: turnId,
        state,
        stopReason: state === 'completed' ? 'end_turn' : state,
        endedAt: Date.now(),
      },
    } as ChatRecord,
  );
}

async function settleInJournal(
  harness: Harness,
  authority: LocalManagedSessionAuthority,
  turnId: string,
  outcome: 'completed' | 'error' | 'cancelled' = 'completed',
): Promise<void> {
  // The wake turn's journal settle, as `commitTurnComplete` records it:
  // the only thing that consumes a pending input. The commit-time fence
  // refuses a turn.settled whose result is not a published reader-facing
  // record, so the settle publishes one first.
  //
  // 日本語
  // `commitTurnComplete` が記録するのと同じ、wake Turn のジャーナル上の確定処理。
  // 保留中の入力を消費するのはこれだけ。コミット時の検査（fence）は、結果が公開済みの
  // 読み手向けレコードでない turn.settled を拒否するので、先に結果を公開しておく。
  const resultRef = await harness.store.publish(
    'managed-turn-result',
    Buffer.from(
      JSON.stringify({
        uuid: `${turnId}:result`,
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'turn_result',
        cwd: '/workspace',
        version: 'hosted-harness/1',
        systemPayload: {
          promptId: turnId,
          state: outcome,
          stopReason: outcome === 'completed' ? 'end_turn' : outcome,
          endedAt: Date.now(),
        },
      }),
      'utf8',
    ),
  );
  await authority.appendExecution(
    {
      operation: 'settleTurn',
      commandId: `${turnId}:settle`,
      sessionKey,
      contentDigest: 'd'.repeat(64),
    },
    [
      {
        v: 1,
        sequence: authority.committedSequence + 1,
        eventId: `${turnId}:settled`,
        sessionKey,
        kind: 'turn.settled',
        occurredAt: 5_000,
        subject: { type: 'turn', turnId },
        payload: {
          turnId,
          outcome,
          stopReason: outcome === 'completed' ? 'end_turn' : outcome,
          resultRef,
          usageRef: null,
          pendingOwnersRef: null,
        },
      },
    ],
    { class: 'authority' },
  );
}

// 【補足】メールプロバイダーが送信を受け付けた証拠（受領証）のダミー。receipt() に渡す。
const RECEIPT = {
  providerMessageId: '<reply-1@example.com>',
  acceptedAt: 1_750_000_000_000,
  proofRef: null,
};

// 【補足】受信側のテスト群。外部から届いたメッセージをセッション入力に変換する部分。
describe('HostedChannelSession inbound', () => {
  // 【補足】(1) 最初の入力でルートがリビジョン 1 で作られ、入力が 'channel' ソースの
  // 保留入力になる、(2) 同一 ID の再配送は replayed=true でジャーナルに何も足さない、
  // (3) 本文が同じでも別イベントなら別入力になり、ルートは動かない、を検証する。
  it('opens the route with the first input, admits a redelivery once, and keeps two events apart', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = await channels.submitInput(inbound());
      expect(first).toMatchObject({
        routeId: ROUTE_ID,
        routeRevision: 1,
        replayed: false,
        turnId: first.inputId,
      });
      const route = channels.route(ROUTE_ID);
      expect(route).toMatchObject({
        accountGeneration: 1,
        routeRevision: 1,
        sessionId,
        rootSessionId: sessionId,
        scope: SCOPE,
        run: { state: 'admitted' },
      });
      const pending = pendingSessionInputs(
        authority.eventsInSequenceRange(1, authority.committedSequence),
      );
      expect(pending.map((input) => [input.inputId, input.source])).toEqual([
        [first.inputId, 'channel'],
      ]);
      expect(await channels.turnText(first.inputId)).toContain(
        '<text>Please check the build.</text>',
      );

      // A provider redelivery: the same identity answers the committed
      // admission, with nothing new in the journal.
      //
      // 日本語
      // プロバイダーによる再配送: 同じ同一性を持つ入力には、コミット済みの受付結果を
      // そのまま返し、ジャーナルには何も追加しない。
      const before = authority.committedSequence;
      const again = await channels.submitInput(inbound());
      expect(again).toMatchObject({ inputId: first.inputId, replayed: true });
      expect(authority.committedSequence).toBe(before);

      // A second real message with identical text is a second input on the
      // same route, committed alone — the binding does not move.
      //
      // 日本語
      // 本文が同じでも実際に 2 通目のメッセージなら、同じルート上の 2 つ目の入力として
      // 単独でコミットされる。ルートの束縛は動かない（リビジョン 1 のまま）。
      const second = await channels.submitInput(
        inbound({ platformEventId: '1700:43' }),
      );
      expect(second.inputId).not.toBe(first.inputId);
      expect(second).toMatchObject({ routeId: ROUTE_ID, routeRevision: 1 });
      expect(
        authority.extensionRecord('channel_route', ROUTE_ID)?.revision,
      ).toBe(1);
      expect(
        pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        ).length,
      ).toBe(2);
    });
  });

  // 【補足】アカウントの世代（accountGeneration、例: 認証情報の再設定で増える）が
  // 上がるとルートがリビジョン 2 に更新され、古い世代のメッセージは
  // ChannelGenerationStaleError で拒否され何もコミットされないこと。
  it('rolls the route over on a newer generation and refuses an older one', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      await channels.submitInput(inbound());
      const rolled = await channels.submitInput(
        inbound({ accountGeneration: 2, platformEventId: '1800:1' }),
      );
      expect(rolled).toMatchObject({ routeRevision: 2, replayed: false });
      expect(channels.route(ROUTE_ID)).toMatchObject({
        accountGeneration: 2,
        routeRevision: 2,
      });
      expect(
        authority.extensionRecord('channel_route', ROUTE_ID)?.revision,
      ).toBe(2);
      const before = authority.committedSequence;
      await expect(
        channels.submitInput(
          inbound({ accountGeneration: 1, platformEventId: '1700:99' }),
        ),
      ).rejects.toThrow(ChannelGenerationStaleError);
      expect(authority.committedSequence).toBe(before);
    });
  });

  // 【補足】有効化ゲートで許可されていないアダプター（ここでは telegram）からの入力は
  // 拒否され、ルートも作られないこと。
  it('refuses an adapter the gate does not admit, committing nothing', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const before = authority.committedSequence;
      await expect(
        channels.submitInput(
          inbound({
            policy: {
              adapter: 'telegram',
              senderPolicy: 'open',
              allowedSenders: [],
              dispatchMode: 'followup',
            },
          }),
        ),
      ).rejects.toThrow(/adapter telegram is not enabled/);
      expect(authority.committedSequence).toBe(before);
      expect(channels.route(ROUTE_ID)).toBeUndefined();
    });
  });

  // 【補足】添付ファイルの扱い: 64 KiB 以下はリソースストアに保存（staged）してダイジェスト付き
  // 参照を返し、超えるものは omitted='too_large' として一覧にだけ載せる。Turn に渡す
  // テキストにも両方が記載されることを確認する。
  it('stages inline attachments and lists oversized ones as omitted', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels) => {
      const small = Buffer.from('hello');
      const large = Buffer.alloc(64 * 1024 + 1, 1);
      const result = await channels.submitInput(
        inbound({
          attachments: [
            { fileName: 'notes.txt', mimeType: 'text/plain', bytes: small },
            {
              fileName: 'big.bin',
              mimeType: 'application/octet-stream',
              bytes: large,
            },
          ],
        }),
      );
      expect(result.attachments).toHaveLength(2);
      const [staged, omitted] = result.attachments;
      expect(staged).toMatchObject({
        fileName: 'notes.txt',
        byteLength: 5,
        digest: createHash('sha256').update(small).digest('hex'),
      });
      if (!('ref' in staged!)) throw new Error('first attachment not staged');
      expect((await harness.store.read(staged.ref)).toString()).toBe('hello');
      expect(omitted).toMatchObject({
        fileName: 'big.bin',
        byteLength: large.byteLength,
        omitted: 'too_large',
      });
      const text = await channels.turnText(result.inputId);
      expect(text).toContain('name="notes.txt"');
      expect(text).toContain('omitted="too_large"');
    });
  });

  it('refuses an over-byte envelope before any attachment byte is staged', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels) => {
      const publishes = vi.spyOn(harness.store, 'publish');
      // 30,000 €-characters fit the documented 32,000-char line, yet at
      // three UTF-8 bytes each they overflow the envelope's 64 KiB byte
      // bound. The refuse must land before anything is staged (R10 P1).
      //
      // 日本語
      // 30,000 個の「€」は文書化された 32,000 文字の上限には収まるが、UTF-8 で 1 文字
      // 3 バイトなので、エンベロープの 64 KiB というバイト上限を超える。拒否は何かを
      // 保存する前に起きなければならない（R10 P1）。
      // 【補足】文字数とバイト数の違いを突くケース。先に添付を保存してから拒否すると、
      // 誰も参照しないゴミのリソースが残ってしまう。publish の spy が未呼び出しで確認する。
      await expect(
        channels.submitInput(
          inbound({
            text: '€'.repeat(30_000),
            attachments: [
              {
                fileName: 'a.txt',
                mimeType: 'text/plain',
                bytes: Buffer.from('note'),
              },
            ],
          }),
        ),
      ).rejects.toThrow(/byte_limit/);
      expect(publishes).not.toHaveBeenCalled();
      // The route admits the next valid input normally.
      // ルートは次の正当な入力を通常どおり受け付ける。
      const second = (
        await channels.submitInput(inbound({ platformEventId: '1700:77' }))
      ).inputId;
      expect(second).toMatch(/^chin-/);
      expect(publishes.mock.calls.length).toBeGreaterThan(0);
    });
  });
});

// 【補足】送信側のテスト群。Turn の回答を外部（メール）への返信として配信する部分。
// 返信（delivery）の状態: planned（計画済み）→ sending（送信中、claim 後）→
// partial（一部セグメント送信済み）→ delivered（全送信済み）。異常系として
// unknown（送れたか不明）・rejected（拒否）・cancelled（取消）がある。
describe('HostedChannelSession outbound', () => {
  // 【補足】(1) 確定前の Turn には返信を計画しない、(2) 確定後は 1 件だけ計画し、
  // 再度呼んでも同じもの（リビジョン 1 のまま）、(3) 再オープン後の
  // reconcileReplies() は計画済みのものを二重に作らない、を検証する。
  // 1 回目の withSession で入力を作り、2 回目は create:false で開き直している。
  it('plans one reply per settled turn, idempotently, and reconciles on open', async () => {
    const harness = await createHarness();
    const inputId = (await withSession(
      harness,
      async (channels) => (await channels.submitInput(inbound())).inputId,
    ))!;
    await withSession(
      harness,
      async (channels, authority) => {
        // Nothing settled yet: nothing to plan.
        // まだ何も確定していないので、計画するものはない。
        expect(await channels.planReply(inputId)).toBeUndefined();
        settleTurn(harness, inputId, 'The build is green.');
        await settleInJournal(harness, authority, inputId);
        const planned = await channels.planReply(inputId);
        expect(planned).toMatchObject({
          deliveryId: `${inputId}:reply`,
          routeId: ROUTE_ID,
          routeRevision: 1,
          sourceTurnId: inputId,
          run: { state: 'admitted', delivery: { state: 'planned' } },
        });
        expect(planned!.segments).toHaveLength(1);
        // Planning again is the same chain, not a second one.
        // もう一度計画しても同じチェーンが返り、2 つ目は作られない。
        const again = await channels.planReply(inputId);
        expect(again).toEqual(planned);
        expect(
          authority.extensionRecord('channel_delivery', planned!.deliveryId)
            ?.revision,
        ).toBe(1);
        expect(channels.pendingDeliveries().map((d) => d.deliveryId)).toEqual([
          planned!.deliveryId,
        ]);
        expect(await channels.reconcileReplies()).toEqual([]);
      },
      { create: false },
    );
  });

  // 【補足】エラーで終わった Turn や、回答が空白だけの Turn には返信を計画しないこと
  // （空メールや途中までの回答を送らないため）。
  it('plans nothing for a turn that did not complete with an answer', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const errored = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, errored, 'partial', 'error');
      await settleInJournal(harness, authority, errored, 'error');
      expect(await channels.planReply(errored)).toBeUndefined();
      const empty = (
        await channels.submitInput(inbound({ platformEventId: '1700:50' }))
      ).inputId;
      settleTurn(harness, empty, '   ');
      await settleInJournal(harness, authority, empty);
      expect(await channels.planReply(empty)).toBeUndefined();
      expect(await channels.reconcileReplies()).toEqual([]);
    });
  });

  // 【補足】計画できない Turn（ルートの世代が変わった後の古い Turn）が 1 つあっても、
  // その後ろの Turn の返信計画が止まらないこと。reconcileReplies() は計画できたものの
  // ID だけを返す。
  it('plans from the journal settle of the production wiring, and one unplannable turn breaks nothing behind it', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      // A completed turn whose route then re-keys: its own reply can never
      // plan (the pin refuses), but every turn behind it must still get one.
      //
      // 日本語
      // 完了後にルートが再キー（re-key）された Turn: その返信は決して計画できない
      // （ピン留めしたリビジョンの検査が拒否する）が、後続の Turn はすべて返信を得なければならない。
      const stuck = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, stuck, 'Late answer.');
      await settleInJournal(harness, authority, stuck);
      const rolled = (
        await channels.submitInput(
          inbound({ accountGeneration: 2, platformEventId: '1800:1' }),
        )
      ).inputId;
      settleTurn(harness, rolled, 'Fresh answer.');
      await settleInJournal(harness, authority, rolled);
      // No turn_result record exists in the projection — none arrives
      // through the production sink — so this settle gate is journal-only.
      // A re-keyed pin no longer publishes behind its own refuse: the plan
      // simply never happens (R10 P2).
      //
      // 日本語
      // 射影（projection）には turn_result レコードが存在しない（本番の sink 経由では
      // 届かない）ので、この確定判定はジャーナルだけを見る。再キーされたピンは、
      // 拒否の裏で何かを公開することはもうない。計画は単に起きない（R10 P2）。
      // 【補足】ここでは harness.records に turn_result を積んでいるが、判定はジャーナルの
      // turn.settled に基づくことを示している。
      expect(await channels.planReply(stuck)).toBeUndefined();
      expect(await channels.reconcileReplies()).toEqual([rolled]);
      expect(channels.delivery(`${rolled}:reply`)).toMatchObject({
        run: { delivery: { state: 'planned' } },
      });
      expect(channels.delivery(`${stuck}:reply`)).toBeUndefined();
      // A second open replays nothing and aborts nothing.
      // 2 回目のオープンは何も再実行せず、何も中断しない。
      expect(await channels.reconcileReplies()).toEqual([]);
    });
  });

  // 【補足】モデルの思考（thought: true のパート）が返信メール本文に混ざらないこと。
  // 内部推論の漏えいを防ぐための検証。
  it('excludes thought parts from the planned reply', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'unused', 'completed', [
        { text: 'private reasoning marker', thought: true },
        { text: 'Public answer.' },
      ]);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      // Reasoning the model marked as thinking never becomes mail text.
      // モデルが「思考」と印を付けた推論は、決してメール本文にならない。
      expect(claimed.reply.text).toBe('Public answer.');
      expect(claimed.segments).toEqual([
        {
          ordinal: 0,
          segmentId: `${planned.deliveryId}:0`,
          text: 'Public answer.',
        },
      ]);
    });
  });

  // 【補足】100,000 文字の長い回答が 3 つの順序付きセグメントに分割され、連結すると
  // 元の全文に戻ること。一方、代表返信（reply）はエンベロープ上限 64 KiB に収まるよう
  // 切り詰められ「Reply truncated」の注記が付くこと。
  it('plans a long reply as ordered segments the ledger can carry', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      const text = 'x'.repeat(100_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      // The segments carry the full answer in order; the representative
      // reply stays envelope-fitted, so publishing it stays inside the
      // inline bound even though the turn is 100 KB.
      //
      // 日本語
      // セグメント群は回答全体を順番どおりに運ぶ。代表返信はエンベロープに収まる
      // サイズのままなので、Turn が 100 KB あっても公開はインライン上限内に収まる。
      expect(claimed.segments).toHaveLength(3);
      expect(claimed.segments.map((segment) => segment.segmentId)).toEqual([
        `${planned.deliveryId}:0`,
        `${planned.deliveryId}:1`,
        `${planned.deliveryId}:2`,
      ]);
      expect(claimed.segments.map((segment) => segment.ordinal)).toEqual([
        0, 1, 2,
      ]);
      expect(claimed.segments.map((segment) => segment.text).join('')).toBe(
        text,
      );
      expect(encodeChannelReply(claimed.reply).byteLength).toBeLessThanOrEqual(
        64 * 1024,
      );
      expect(claimed.reply.text).toContain('Reply truncated');
    });
  });

  // 【補足】複数セグメントの返信は、最後のセグメントの受領証が付くまで partial のまま。
  // partial 中の再 claim は未送信セグメント（1, 2）だけを返し、受領済みは再送しない。
  it('receipts a multi-segment delivery partial until the last segment', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'x'.repeat(100_000));
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.segments).toHaveLength(3);
      const first = await channels.receipt(planned.deliveryId, 0, RECEIPT);
      expect(first.run.delivery?.state).toBe('partial');
      // A claim of the partial delivery answers only the proven-unsent
      // segments — the receipted one is never offered again.
      //
      // 日本語
      // partial 状態の配信を claim すると、未送信と証明されたセグメントだけが返る。
      // 受領証の付いたものが再び提示されることはない。
      const resumed = await channels.claim(planned.deliveryId);
      expect(resumed.segments.map((segment) => segment.ordinal)).toEqual([
        1, 2,
      ]);
      const second = await channels.receipt(planned.deliveryId, 1, RECEIPT);
      expect(second.run.delivery?.state).toBe('partial');
      const delivered = await channels.receipt(planned.deliveryId, 2, RECEIPT);
      expect(delivered.run.delivery?.state).toBe('delivered');
      expect(channels.pendingDeliveries()).toEqual([]);
    });
  });

  // 【補足】JSON にすると膨らむ文字（改行・ダブルクォートは \n, \" の 2 文字になる）と
  // サロゲートペアの絵文字を大量に含む回答で、(1) シリアライズ後のサイズで上限判定して
  // いること、(2) 切り詰め位置で絵文字が半分（孤立サロゲート）に割れないこと、を検証する。
  it('plans an escape-heavy reply the serialized envelope bound can take', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      // Newlines and quotes double in the reply's JSON: the raw plan
      // serializes far past the inline envelope bound, so the
      // representative reply must shrink while the segments keep the
      // full answer.
      //
      // 日本語
      // 改行と引用符は返信の JSON で 2 倍になる: 生のままの計画はシリアライズすると
      // インラインエンベロープの上限を大きく超えるので、代表返信は縮める必要があり、
      // 一方でセグメント群は回答全体を保持する。
      const text = '\n"'.repeat(50_000) + '🙂'.repeat(40_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(encodeChannelReply(claimed.reply).byteLength).toBeLessThanOrEqual(
        64 * 1024,
      );
      expect(claimed.segments.length).toBeGreaterThan(1);
      // The turn projection trims the answer before planning, so the
      // segments concatenate back to the trimmed text, losslessly.
      //
      // 日本語
      // Turn の射影は計画前に回答の前後空白を取り除く（trim）ので、セグメントを連結すると
      // trim 後のテキストに欠損なく戻る。
      expect(claimed.segments.map((segment) => segment.text).join('')).toBe(
        text.trim(),
      );
      expect(claimed.reply.text.length).toBeLessThan(48 * 1024);
      // A further shrink still carries the truncation notice, and an emoji
      // at the cut point is dropped whole — never split into U+D83D that
      // the SMTP text would render as U+FFFD.
      //
      // 日本語
      // さらに縮めても切り詰め注記は残り、切断位置の絵文字は丸ごと落とされる。
      // U+D83D（サロゲートペアの前半だけ）に割れて、SMTP のテキストで U+FFFD（文字化け記号）
      // として表示されることは決してない。
      // 【補足】下のループの正規表現は「後ろに下位サロゲートが続かない上位サロゲート」または
      // 「前に上位サロゲートが無い下位サロゲート」＝孤立サロゲートを検出する。
      // JavaScript の文字列は UTF-16 なので、絵文字 1 つが 2 コード単位になる。
      expect(claimed.reply.text.endsWith(CHANNEL_TRUNCATION_NOTICE)).toBe(true);
      for (const piece of [
        claimed.reply.text,
        ...claimed.segments.map((segment) => segment.text),
      ]) {
        expect(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
            piece,
          ),
        ).toBe(false);
      }
    });
  });

  // 【補足】セグメント数の上限は 64。それを超える回答は 64 個目の末尾に容量超過の注記
  // （CHANNEL_CAPACITY_NOTICE）を付けて打ち切り、黙って欠落させないこと。
  // 1 回の claim は転送予算に制限されるので先頭の一部しか返らない点も確認する。
  it('plans at most 64 segments and marks an overflowing reply', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      const text = 'x'.repeat(64 * 48 * 1024 + 1_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      expect(planned.segments).toHaveLength(64);
      // The claim is bounded by the transport budget, so it carries only the
      // leading segments; read the plan's resources for the full picture.
      //
      // 日本語
      // claim は転送予算で制限されるため先頭のセグメントしか運ばない。全体を見るには
      // 計画のリソース（各セグメントの contentRef）を読む。
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.segments.length).toBeGreaterThan(0);
      expect(claimed.segments.length).toBeLessThan(64);
      // The representative reply keeps the capacity wording too — the shrink
      // must not swap it for the per-segment size notice.
      //
      // 日本語
      // 代表返信も容量超過の文言を保持する。縮める処理が、それをセグメント単位の
      // サイズ注記（切り詰め注記）に置き換えてはならない。
      expect(claimed.reply.text.endsWith(CHANNEL_CAPACITY_NOTICE)).toBe(true);
      const texts = await Promise.all(
        planned.segments.map(async (segment) =>
          (await harness.store.read(segment.contentRef)).toString('utf8'),
        ),
      );
      expect(texts[63]!.endsWith(CHANNEL_CAPACITY_NOTICE)).toBe(true);
      // The overflow is visible, never silent: the join is a strict prefix
      // of the answer plus the notice.
      //
      // 日本語
      // 超過は目に見える形で示され、黙って起きることはない: 連結結果は
      // 「回答の真の接頭辞（全体より短い先頭部分）+ 注記」になる。
      const join = texts.join('');
      const kept = join.slice(0, join.length - CHANNEL_CAPACITY_NOTICE.length);
      expect(text.startsWith(kept)).toBe(true);
      expect(kept.length).toBeLessThan(text.length);
    });
  });

  // 【補足】claim 1 回分のサイズが転送予算（maxClaimTextBytes、および制御面の 1 MiB JSON
  // 上限）に収まり、残りは再 claim で続きから取得できることを検証する。
  // ループ: claim → 返ってきた各セグメントに receipt → delivered になるまで繰り返す
  // （最大 64 回）。最後に、集めたテキストが元の回答（trim 後）と一致し、claim が
  // 2 回以上必要だったことを確認する。
  it('bounds a claim to the transport budget and resumes the rest by re-claim', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      // Escape-heavy so raw bytes and serialized bytes diverge ~2x: a raw-byte
      // cost model would over-pack a claim past the transport bound, while the
      // escaped-cost model keeps each answer under it.
      //
      // 日本語
      // エスケープの多い文字列にして、生のバイト数とシリアライズ後のバイト数が約 2 倍
      // ずれるようにする。生バイトでコストを見積もると claim を詰め込みすぎて転送上限を
      // 超えるが、エスケープ後のコストで見積もれば各応答が上限内に収まる。
      const text = '\n"'.repeat(250_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      expect(planned.segments.length).toBeGreaterThan(1);
      const collected: string[] = [];
      let delivery = planned;
      let claims = 0;
      while (claims++ < 64) {
        const claimed = await channels.claim(delivery.deliveryId);
        expect(claimed.segments.length).toBeGreaterThan(0);
        const claimBytes = claimed.segments.reduce(
          (sum, segment) =>
            sum + Buffer.byteLength(JSON.stringify(segment.text), 'utf8'),
          0,
        );
        expect(claimBytes).toBeLessThanOrEqual(
          MANAGED_CHANNEL_LIMITS.maxClaimTextBytes,
        );
        // The answer the control plane actually reads must stay under its
        // 1 MiB JSON cap (HttpSupport.MAXIMUM_JSON_BYTES) — measured on the
        // whole serialized claim, independent of the implementation's cost
        // formula.
        //
        // 日本語
        // 制御面が実際に読む応答は、その 1 MiB の JSON 上限
        // （HttpSupport.MAXIMUM_JSON_BYTES）を下回らなければならない。実装側のコスト計算式とは
        // 独立に、シリアライズした claim 全体で測る。
        expect(
          Buffer.byteLength(JSON.stringify(claimed), 'utf8'),
        ).toBeLessThanOrEqual(1024 * 1024);
        for (const segment of claimed.segments) {
          collected[segment.ordinal] = segment.text;
          delivery = await channels.receipt(
            delivery.deliveryId,
            segment.ordinal,
            RECEIPT,
          );
        }
        if (delivery.run.delivery?.state === 'delivered') break;
      }
      expect(delivery.run.delivery?.state).toBe('delivered');
      expect(claims).toBeGreaterThan(1);
      expect(collected.join('')).toBe(text.trim());
    });
  });

  // 【補足】存在しないセグメント番号（5）への受領証は拒否され、配信は sending のまま
  // リビジョンも変わらないこと。その後の正しい受領証は通常どおり delivered にする。
  it('refuses an out-of-range receipt without committing anything', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.segments).toHaveLength(1);
      const revision = () =>
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision;
      const before = revision();
      await expect(
        channels.receipt(planned.deliveryId, 5, RECEIPT),
      ).rejects.toThrow(/has no segment 5/);
      // The refusal committed nothing: the line is still sending at the
      // revision the claim left it on.
      //
      // 日本語
      // 拒否は何もコミットしていない: 配信行は claim が残したリビジョンのまま sending である。
      expect(revision()).toBe(before);
      expect(channels.delivery(planned.deliveryId)!.run.delivery?.state).toBe(
        'sending',
      );
      await expect(
        channels.receipt(planned.deliveryId, 0, RECEIPT),
      ).resolves.toMatchObject({ run: { delivery: { state: 'delivered' } } });
    });
  });

  // 【補足】既に終端（rejected）の配信に cancel() すると、エラーにせず現状のまま返すこと。
  // 拒否を返すと呼び出し側が永遠に再試行し続けるため（R10 P1）。
  it('cancels a terminally run delivery unchanged instead of refusing endlessly (R10 P1)', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      await channels.claim(planned.deliveryId);
      await channels.settle(planned.deliveryId, 'rejected');
      expect(channels.delivery(planned.deliveryId)!.run.delivery?.state).toBe(
        'rejected',
      );
      const before = authority.extensionRecord(
        'channel_delivery',
        planned.deliveryId,
      )?.revision;
      // The terminal-run line admits no further revision: answering
      // unchanged is the only idempotent cancel.
      //
      // 日本語
      // 終端状態の行はこれ以上リビジョンを受け付けない。変更せずに返すことが唯一の
      // 冪等なキャンセルである。
      const cancelled = await channels.cancel(planned.deliveryId);
      expect(cancelled.run.delivery?.state).toBe('rejected');
      expect(cancelled.cancelRequested).toBe(false);
      expect(
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision,
      ).toBe(before);
    });
  });

  // 【補足】Turn 確定後にルートが再キーされた場合、planReply() / reconcileReplies() とも
  // 計画せず、リソースストアへの publish も一切行わないこと（孤立リソースを作らない）。
  it('plans nothing after a route re-keys, publishing nothing behind the stale pin (R10 P2)', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, first, 'Late answer.');
      await settleInJournal(harness, authority, first);
      // The account re-key rolls the route forward: the settled turn's
      // reply may not plan, or every retry orphans a fresh resource pair.
      //
      // 日本語
      // アカウントの再キーでルートが先に進む: 確定済み Turn の返信は計画してはならない。
      // さもないと再試行のたびに新しいリソースの組が孤立して残る。
      await channels.submitInput(
        inbound({ accountGeneration: 2, platformEventId: '1800:2' }),
      );
      const publishes = vi.spyOn(harness.store, 'publish');
      expect(await channels.planReply(first)).toBeUndefined();
      expect(publishes).not.toHaveBeenCalled();
      expect(await channels.reconcileReplies()).toEqual([]);
      expect(publishes).not.toHaveBeenCalled();
    });
  });

  // 【補足】チャネル入力で起動された（wake）Turn が途中で中断された場合、
  // settleInterruptedWake() が返信なしの cancelled として 1 回だけ確定させ、セッションが
  // 固まらずに次の入力を処理できること。2 回呼んでも turn.settled は 1 件だけ。
  it('settles an interrupted channel wake turn instead of freezing the Session', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = (await channels.submitInput(inbound())).inputId;
      // The wake turn began — its user record is minted — and the Harness
      // died before the model ever answered.
      //
      // 日本語
      // wake Turn は始まった（user レコードは作られた）が、モデルが回答する前に
      // Harness が死んだ。
      harness.records.push({
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        cwd: '/workspace',
        version: 'hosted-harness/1',
        uuid: `${first}:user`,
        type: 'user',
        daemonPromptId: first,
        message: { role: 'user', parts: [{ text: 'channel' }] },
      } as ChatRecord);
      // The recovery fleet's channel settlement: terminal, always, without
      // a reply — and exactly once, whatever races it.
      //
      // 日本語
      // 回復処理群によるチャネルの確定: 常に終端で、返信は無く、何と競合しても
      // ちょうど 1 回だけ行われる。
      expect(await channels.settleInterruptedWake(first)).toBe(true);
      expect(await channels.settleInterruptedWake(first)).toBe(true);
      const settles = authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .filter(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === first,
        );
      expect(settles).toHaveLength(1);
      expect(settles[0]!.payload).toMatchObject({
        turnId: first,
        outcome: 'cancelled',
      });
      // The interrupted input never plans, and the pump owes nothing for it.
      // 中断された入力は返信を計画せず、wake ポンプがそれに対して負う処理も残らない。
      expect(await channels.planReply(first)).toBeUndefined();
      expect(
        pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        ),
      ).toEqual([]);
      // The thread resumes: the next input of the same route admits, its
      // turn settles, its reply plans.
      //
      // 日本語
      // スレッドは再開する: 同じルートの次の入力が受け付けられ、その Turn が確定し、
      // 返信が計画される。
      const second = (
        await channels.submitInput(inbound({ platformEventId: '1700:50' }))
      ).inputId;
      settleTurn(harness, second, 'Recovered.');
      await settleInJournal(harness, authority, second);
      const planned = await channels.planReply(second);
      expect(planned).toMatchObject({ deliveryId: `${second}:reply` });
      expect(await channels.reconcileReplies()).toEqual([]);
    });
  });

  // 【補足】「Turn 確定後、planReply() 前にプロセスが死んだ」クラッシュ窓を、次のオープン時の
  // reconcileReplies() が拾って返信を計画すること（1 回目は [inputId]、2 回目は空）。
  it('reconciles a settle → plan crash window on the next open', async () => {
    const harness = await createHarness();
    const inputId = (await withSession(harness, async (channels, authority) => {
      const id = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, id, 'Answer.');
      await settleInJournal(harness, authority, id);
      // The process died before planReply ran.
      // planReply が走る前にプロセスが死んだ。
      return id;
    }))!;
    await withSession(
      harness,
      async (channels) => {
        expect(await channels.reconcileReplies()).toEqual([inputId]);
        expect(channels.delivery(`${inputId}:reply`)).toMatchObject({
          run: { delivery: { state: 'planned' } },
        });
        expect(await channels.reconcileReplies()).toEqual([]);
      },
      { create: false },
    );
  });

  // 【補足】1 セグメントの返信の基本フロー: claim で sending になり本文と返信先情報
  // （replyContext: メールの In-Reply-To / References 相当）を返す → receipt で delivered。
  // 同じ受領証の再送は同じ結果、別の providerMessageId の受領証は拒否、配信済みは
  // 再 claim できない、を検証する。
  it('claims, receipts and delivers; a receipt replay answers the same state', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.delivery.run).toMatchObject({
        state: 'running',
        delivery: { state: 'sending' },
      });
      expect(claimed.reply).toEqual({
        text: 'Done.',
        replyContext: {
          parent: '<a@example.com>',
          references: ['<a@example.com>'],
        },
      });
      expect(claimed.segments).toEqual([
        { ordinal: 0, segmentId: `${planned.deliveryId}:0`, text: 'Done.' },
      ]);
      // A second claim of a sending delivery restates, never re-revises.
      // sending 中の配信を再度 claim しても現状を返すだけで、新しいリビジョンは作らない。
      const revision = authority.extensionRecord(
        'channel_delivery',
        planned.deliveryId,
      )?.revision;
      expect((await channels.claim(planned.deliveryId)).delivery).toEqual(
        claimed.delivery,
      );
      expect(
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision,
      ).toBe(revision);
      const delivered = await channels.receipt(planned.deliveryId, 0, RECEIPT);
      expect(delivered.run).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      expect(delivered.segments[0]!.receipt).toEqual(RECEIPT);
      expect(await channels.receipt(planned.deliveryId, 0, RECEIPT)).toEqual(
        delivered,
      );
      await expect(
        channels.receipt(planned.deliveryId, 0, {
          ...RECEIPT,
          providerMessageId: '<other@example.com>',
        }),
      ).rejects.toThrow(/already has a receipt/);
      expect(channels.pendingDeliveries()).toEqual([]);
      await expect(channels.claim(planned.deliveryId)).rejects.toThrow(
        /cannot be claimed/,
      );
    });
  });

  // 【補足】送信結果が分からない（unknown）ケース。メールの二重送信を避けるため:
  // 1. settle('unknown', operationId) は operationId をコマンド ID としてコミットする
  //    （commitExtensionRecord を spy して確認）。状態は waiting / unknown。
  // 2. unknown は自動では再送されない（pendingDeliveries に出ず、claim も不可）。
  // 3. 明示的な resend() で ':r1', ':r2' という新しいチェーンが作られる。
  // 4. 遅れて届いた受領証は元のチェーンを delivered にする。以後の resend は拒否。
  // 5. 終端後の矛盾する settle は、新リビジョンを作らず確定済みの状態を返す。
  it('records a claim-fenced unknown after a send, never resends by itself, and resends only on request', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      await channels.claim(planned.deliveryId);
      const operationId = `channel-reconcile:${'a'.repeat(64)}`;
      const commit = vi.spyOn(authority, 'commitExtensionRecord');
      const unknown = await channels.settle(
        planned.deliveryId,
        'unknown',
        operationId,
      );
      expect(commit.mock.calls.at(-1)?.[0]).toMatchObject({
        commandId: operationId,
        operation: 'acceptChannelReceipt',
      });
      expect(unknown.run).toMatchObject({
        state: 'waiting',
        reason: null,
        delivery: { state: 'unknown' },
      });
      expect(await channels.settle(planned.deliveryId, 'unknown')).toEqual(
        unknown,
      );
      // Unknown is not pending work: no dispatcher picks it up again.
      // unknown は保留中の作業ではない: どのディスパッチャーも再び拾わない。
      expect(channels.pendingDeliveries()).toEqual([]);
      await expect(channels.claim(planned.deliveryId)).rejects.toThrow(
        /cannot be claimed/,
      );
      // An explicit resend is a new chain with the unsent segment.
      // 明示的な再送は、未送信セグメントを持つ新しいチェーンになる。
      const resent = await channels.resend(planned.deliveryId);
      expect(resent.deliveryId).toBe(`${planned.deliveryId}:r1`);
      expect(resent.segments.map((segment) => segment.segmentId)).toEqual([
        `${planned.deliveryId}:0`,
      ]);
      expect(channels.delivery(planned.deliveryId)).toEqual(unknown);
      expect(channels.pendingDeliveries().map((d) => d.deliveryId)).toEqual([
        resent.deliveryId,
      ]);
      const second = await channels.resend(planned.deliveryId);
      expect(second.deliveryId).toBe(`${planned.deliveryId}:r2`);
      // A late provider proof still completes the original chain.
      // プロバイダーからの遅れた証拠でも、元のチェーンを完了させる。
      const late = await channels.receipt(planned.deliveryId, 0, RECEIPT);
      expect(late.run).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      await expect(channels.resend(planned.deliveryId)).rejects.toThrow(
        /cannot be resent/,
      );
      // The chain is terminal now: a conflicting settle is answered with
      // the committed chain, never a new revision — the caller's ledger
      // follows the authority instead of looping on a refusal.
      //
      // 日本語
      // チェーンは今や終端: 矛盾する settle にはコミット済みのチェーンで答え、新しい
      // リビジョンは決して作らない。呼び出し側の台帳は、拒否で再試行ループに陥る代わりに
      // 権威ストアの状態に追従する。
      const revision = authority.extensionRecord(
        'channel_delivery',
        planned.deliveryId,
      )?.revision;
      expect(
        (await channels.settle(planned.deliveryId, 'unknown')).run,
      ).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      expect(
        (await channels.settle(planned.deliveryId, 'rejected')).run,
      ).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      expect(
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision,
      ).toBe(revision);
    });
  });

  // 【補足】cancel() の挙動が状態で変わることを検証:
  // - planned（未送信）なら即 cancelled に確定（冪等）。
  // - sending（送信中）ならメールが既に出ている可能性があるので、cancelRequested=true を
  //   記録するだけで sending のまま。その後 rejected で settle すると failed になり、
  //   resend() で ':r1' チェーンを作れる。
  it('rejects, cancels a planned delivery, and only records a cancel request while sending', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, first, 'One.');
      await settleInJournal(harness, authority, first);
      const planned = (await channels.planReply(first))!;
      const cancelled = await channels.cancel(planned.deliveryId);
      expect(cancelled.run).toMatchObject({
        state: 'cancelled',
        delivery: { state: 'cancelled' },
      });
      expect(cancelled.cancelRequested).toBe(true);
      expect(await channels.cancel(planned.deliveryId)).toEqual(cancelled);

      const second = (
        await channels.submitInput(inbound({ platformEventId: '1700:60' }))
      ).inputId;
      settleTurn(harness, second, 'Two.');
      await settleInJournal(harness, authority, second);
      const other = (await channels.planReply(second))!;
      await channels.claim(other.deliveryId);
      const requested = await channels.cancel(other.deliveryId);
      expect(requested).toMatchObject({
        cancelRequested: true,
        run: { delivery: { state: 'sending' } },
      });
      const rejected = await channels.settle(other.deliveryId, 'rejected');
      expect(rejected.run).toMatchObject({
        state: 'failed',
        delivery: { state: 'rejected' },
      });
      const resent = await channels.resend(other.deliveryId);
      expect(resent.deliveryId).toBe(`${other.deliveryId}:r1`);
    });
  });

  // 【補足】入力の後・Turn 確定の前にルートが再キーされた場合も、返信を計画せず
  // publish もしないこと。
  it('refuses a reply against a route re-keyed since the input', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      await channels.submitInput(
        inbound({ accountGeneration: 2, platformEventId: '1800:1' }),
      );
      settleTurn(harness, inputId, 'Late answer.');
      await settleInJournal(harness, authority, inputId);
      // The plan pins the input's revision; the binding has moved on, so
      // the old generation creates no new effect AND no orphan byte pair
      // (R10 P2: the pin is checked before anything is published).
      //
      // 日本語
      // 計画は入力時点のリビジョンにピン留めされる。束縛は既に先へ進んでいるので、
      // 古い世代は新しい効果も孤立したバイト列の組も作らない（R10 P2: ピンの検査は
      // 何かを公開する前に行われる）。
      const publishes = vi.spyOn(harness.store, 'publish');
      expect(await channels.planReply(inputId)).toBeUndefined();
      expect(publishes).not.toHaveBeenCalled();
      expect(channels.delivery(`${inputId}:reply`)).toBeUndefined();
    });
  });
});
