/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-dingtalk-adapter.ts の ManagedDingtalkAdapter（マネージド経路の
// DingTalk アダプター）の振る舞いを、外部 I/O をすべて偽物にして検証する大きなテスト群。
// アダプターの仕事は 3 つ: 1. DingTalk Stream で受けたメッセージを受信イベントとしてコントロールプレーンへ投入
// （submitInbound）、2. コントロールプレーンの送信キューから返信を引き取り（claimDeliveries）、
// 3. sessionWebhook（テキスト）またはインタラクティブカードで送って、結果を receipt で報告する。
// 偽物にしているもの:
// - fakeControlPlane(): コントロールプレーン（packages/managed-agent-server の Java サービス）の代役。
// - fakeDeps(): Stream クライアント（push() でメッセージ受信を再現）と sendWebhook（送信内容を記録）の代役。
// 状態ファイル（managed-state.ts）は本物を一時ディレクトリに書くので、再起動後の再送・重複排除も検証できる。
// テスト名の (R1-19) や (#17173) などはレビュー指摘番号・Issue 番号で、どの不具合修正の回帰テストかを示す。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_INBOUND_TRUNCATION_NOTICE,
  MANAGED_OUTBOUND_LIMIT,
  type ManagedChannelControlPlane,
  type ManagedClaimedDelivery,
  type ManagedInboundEvent,
} from '@qwen-code/channel-base';
import {
  ManagedDingtalkAdapter,
  dingtalkSettings,
  dingtalkCardTemplateId,
  managedCardOutTrackId,
  MANAGED_CARD_CONTENT_LIMIT,
  type ManagedDingtalkAdapterDeps,
  type DingtalkWebhookFailure,
} from './managed-dingtalk-adapter.js';
import {
  MANAGED_CARD_PROGRESS_LIMIT,
  MANAGED_DINGTALK_PENDING_LIMIT,
  RECENT_LIMIT,
  WEBHOOK_LIMIT,
} from './managed-state.js';

// Ceiling for the cap-fill cases (R3-4, R2-1, R1-20): each drives hundreds of
// fsync-backed state writes, so disk latency decides the runtime. Measured
// per-write latency swung from ~1.6ms to ~17ms minutes apart, and ~39ms per
// write outlasts the old flat 30s (#17558, #17834); 120s is 4x that worst case.
// It outranks the autofix lane's --testTimeout=60000, so a hang runs to 120s,
// not 60s. Each case pins ctx.task.timeout to this constant so a dropped or
// altered argument fails there, not in CI. The argument stays a literal: an
// identifier there makes prettier expand the whole call.
//
// 日本語
// 上限まで埋めるケース（R3-4, R2-1, R1-20）の時間上限。それぞれ fsync 付きの状態書き込みを数百回行うので、
// 実行時間はディスクの遅延で決まる。測定した 1 回あたりの書き込み遅延は数分の間に約 1.6ms〜約 17ms と揺れ、
// 1 回約 39ms だと旧来の一律 30 秒を超える（#17558, #17834）。120 秒はその最悪値の 4 倍。
// 自動修正レーンの --testTimeout=60000 より優先されるので、ハングすると 60 秒ではなく 120 秒まで走る。
// 各ケースは ctx.task.timeout がこの定数と一致することを確かめるので、引数を落としたり変えたりするとCI ではなく
// そこで失敗する。引数はリテラルのままにしている: 識別子にすると prettier が呼び出し全体を展開してしまうため。
const FILL_CEILING = 120_000;

// 【補足】テストで使うアダプター設定。allowedUsers の staff-1 だけが許可リストの送信者。
// dispatchMode 'followup' はコントロールプレーン側の配送方式（ポリシーとして登録される）。
const CONFIG = {
  type: 'dingtalk',
  clientId: 'robot-app',
  clientSecret: 'secret',
  allowedUsers: ['staff-1'],
  dispatchMode: 'followup',
};

// 【補足】DingTalk Stream が届けるロボット宛メッセージ（JSON 文字列）を作る。既定は 1 対 1 会話
// （conversationType '1'）の許可済み送信者 staff-1 からのテキスト。overrides で項目を上書き／undefined で削除できる。
function messageData(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    msgId: 'msg-1',
    msgtype: 'text',
    conversationId: 'conv-1',
    conversationType: '1',
    sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
    senderStaffId: 'staff-1',
    senderNick: 'Alice',
    text: { content: 'hello agent' },
    ...overrides,
  });
}

// 【補足】コントロールプレーン（ManagedChannelControlPlane）の代役を作る。
// - register / submit / receipts に呼び出し内容を記録する。
// - admitted で platformEventId ごとの投入済み状態を持ち、同じイベントの再投入には replayed: true を返す
//   （本物のサーバーの冪等性 idempotency を再現）。
// - failNextSubmit / failNextRegister は次の 1 回だけ失敗させ、setRefuseSubmit は解除するまで毎回拒否させ、
//   setSubmitErrorFor / setReceiptError はイベント・配信ごとに失敗を選べる。
// - enqueue() で入れた配信が、次の claimDeliveries() で 1 回だけ返る（splice(0) で取り出して空にする）。
// `Error & { status?: number; code?: string }` は交差型（intersection type）で、「Error でありかつ status/code を持つ」型。
function fakeControlPlane(destinationKey = 'cp|tenant-a|chan-1') {
  const register: unknown[] = [];
  const submit: ManagedInboundEvent[] = [];
  const receipts: Array<{ deliveryId: string; receipt: unknown }> = [];
  const admitted = new Map<string, string>();
  let queue: ManagedClaimedDelivery[] = [];
  let disconnectCalls = 0;
  let submitError: (Error & { status?: number; code?: string }) | undefined;
  let registerError: (Error & { status?: number; code?: string }) | undefined;
  let refuseSubmit: { status: number; code?: string } | undefined;
  let submitErrorFor:
    | ((
        eventId: string,
      ) => (Error & { status?: number; code?: string }) | undefined)
    | undefined;
  let submitAttempts = 0;
  let receiptError:
    | ((
        deliveryId: string,
      ) => (Error & { status?: number; code?: string }) | undefined)
    | undefined;
  let receiptResponse:
    | ((deliveryId: string, receipt: unknown) => unknown)
    | undefined;
  const controlPlane: ManagedChannelControlPlane = {
    destinationKey,
    register: async (request) => {
      if (registerError) {
        const error = registerError;
        registerError = undefined;
        throw error;
      }
      register.push(request);
    },
    disconnect: async () => {
      disconnectCalls += 1;
    },
    submitInbound: async (event) => {
      submitAttempts += 1;
      const perEvent = submitErrorFor?.(event.platformEventId);
      if (perEvent) throw perEvent;
      if (refuseSubmit) {
        throw Object.assign(new Error(`HTTP ${refuseSubmit.status}`), {
          status: refuseSubmit.status,
          code: refuseSubmit.code,
        });
      }
      if (submitError) {
        const error = submitError;
        submitError = undefined;
        throw error;
      }
      submit.push(event);
      const existing = admitted.get(event.platformEventId);
      if (existing)
        return { inputId: existing, sessionId: 'session-1', replayed: true };
      const inputId = `input-${admitted.size + 1}`;
      admitted.set(event.platformEventId, inputId);
      return { inputId, sessionId: 'session-1', replayed: false };
    },
    claimDeliveries: async () => queue.splice(0),
    receipt: async (deliveryId, receipt) => {
      const error = receiptError?.(deliveryId);
      if (error) throw error;
      receipts.push({ deliveryId, receipt });
      return receiptResponse?.(deliveryId, receipt);
    },
  };
  return {
    controlPlane,
    register,
    submit,
    receipts,
    disconnectCalls: () => disconnectCalls,
    enqueue: (deliveries: ManagedClaimedDelivery[]) => {
      queue = deliveries;
    },
    failNextSubmit: (error: Error & { status?: number; code?: string }) => {
      submitError = error;
    },
    failNextRegister: (error: Error & { status?: number; code?: string }) => {
      registerError = error;
    },
    submitAttempts: () => submitAttempts,
    // Simulate an admission the server committed but whose answer was lost:
    // the next re-submission of this event answers replayed, not fresh.
    // サーバーは投入をコミットしたが、その応答が失われた状況を再現する: このイベントの次の再投入は、
    // 新規ではなく replayed（再実行）として応答される。
    markAdmitted: (eventId: string) => {
      admitted.set(eventId, `input-${admitted.size + 1}`);
    },
    setRefuseSubmit: (value: { status: number; code?: string } | undefined) => {
      refuseSubmit = value;
    },
    setSubmitErrorFor: (
      fn:
        | ((
            eventId: string,
          ) => (Error & { status?: number; code?: string }) | undefined)
        | undefined,
    ) => {
      submitErrorFor = fn;
    },
    setReceiptError: (
      fn:
        | ((
            deliveryId: string,
          ) => (Error & { status?: number; code?: string }) | undefined)
        | undefined,
    ) => {
      receiptError = fn;
    },
    // Surface a settled delivery view from the receipt answer, as the real
    // control plane does (H5e R1-4 prune-on-delivered).
    // 本物のコントロールプレーンと同じく、receipt の応答から確定済みの配信ビューを返す（H5e R1-4 の配信済みで削除）。
    setReceiptResponse: (
      fn: ((deliveryId: string, receipt: unknown) => unknown) | undefined,
    ) => {
      receiptResponse = fn;
    },
  };
}

// 【補足】アダプターに注入する依存（ManagedDingtalkAdapterDeps）の代役を作る。
// - createStreamClient: 受信コールバック（onMessage）を保持し、push() から呼べるようにする。push の戻り値は
//   アダプターが受け付けたか（true=ACK SUCCESS / false=LATER で再配信待ち）。
// - sendWebhook: 送信内容を sent に記録し、setBehavior で 'definitive'（確定的拒否）/'transient'（不明）の失敗にできる。
// - lock: プロセス間ロックは何もしない、now: 時刻は固定。
function fakeDeps(
  hooks: { log?: (line: string) => void; beforeSend?: () => void } = {},
) {
  let handler: ((messageId: string, data: string) => boolean) | undefined;
  const sent: Array<{ webhook: string; text: string }> = [];
  let behavior: 'ok' | 'definitive' | 'transient' = 'ok';
  const deps: ManagedDingtalkAdapterDeps = {
    createStreamClient: (_settings, onMessage) => {
      handler = onMessage;
      return { connect: async () => {}, disconnect: () => {} };
    },
    sendWebhook: async (webhook, text) => {
      sent.push({ webhook, text });
      hooks.beforeSend?.();
      if (behavior !== 'ok') {
        const error = new Error(
          behavior === 'definitive' ? 'refused' : 'timeout',
        ) as DingtalkWebhookFailure;
        error.definitive = behavior === 'definitive';
        throw error;
      }
    },
    lock: async () => async () => {},
    now: () => 1_750_000_000_000,
    log: hooks.log ?? (() => {}),
  };
  return {
    deps,
    sent,
    push: (messageId: string, data: string) => handler!(messageId, data),
    setBehavior: (value: 'ok' | 'definitive' | 'transient') => {
      behavior = value;
    },
  };
}

// 【補足】コントロールプレーンから引き取る配信（返信）を作る。segments 個のセグメントを持ち、
// replyContext には返信先（会話・sessionWebhook・送信者・ロボット）が入る。
function delivery(
  deliveryId: string,
  segments: number,
): ManagedClaimedDelivery {
  return {
    deliveryId,
    replyContext: {
      conversationId: 'conv-1',
      sessionWebhook:
        'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
      senderId: 'staff-1',
      robotCode: 'robot-app',
    },
    segments: Array.from({ length: segments }, (_, ordinal) => ({
      ordinal,
      segmentId: `${deliveryId}:${ordinal}`,
      text: `segment ${ordinal}`,
    })),
  };
}

const tempDirs: string[] = [];
function tempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'managed-dingtalk-'));
  tempDirs.push(dir);
  return dir;
}
// The state store lives under getGlobalQwenDir(), not the workspace cwd; keep
// it inside the sandbox so a run never writes channel state (with live
// sessionWebhook URLs) into the real global Qwen directory.
// 状態ストアはワークスペースの cwd ではなく getGlobalQwenDir() の下に置かれる。サンドボックス内に置き、
// テスト実行がチャンネル状態（有効な sessionWebhook URL を含む）を本物のグローバル Qwen ディレクトリに書かないようにする。
// 【補足】vi.stubEnv で環境変数 QWEN_HOME を一時ディレクトリに向け、afterEach で元に戻して一時ディレクトリを消す。
beforeEach(() => {
  vi.stubEnv('QWEN_HOME', tempCwd());
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// 【補足】接続済みのアダプターを作るヘルパー。pollLoop: false で自動ポーリングを止め、テストが
// adapter.tick() を明示的に呼んで 1 周ずつ処理を進める。cwd を共有すれば「再起動」を再現できる。
async function connectedAdapter(
  cwd = tempCwd(),
  hooks: { log?: (line: string) => void; beforeSend?: () => void } = {},
) {
  const plane = fakeControlPlane();
  const fake = fakeDeps(hooks);
  const adapter = new ManagedDingtalkAdapter({
    name: 'ding-1',
    cwd,
    config: CONFIG,
    controlPlane: plane.controlPlane,
    deps: fake.deps,
    pollLoop: false,
  });
  await adapter.connect();
  return { adapter, plane, fake };
}

// 【補足】受信側（DingTalk → コントロールプレーン）の検証群。受信フレームの受付条件、重複排除、
// Webhook キャッシュ、本文の切り詰め、投入失敗時の再試行／破棄／停止（stall）を確認する。
describe('managed DingTalk adapter inbound', () => {
  // 【補足】受信メッセージが platformEventId 'dingtalk:<msgId>' の受信イベントとして 1 回だけ投入され、
  // 同じメッセージの再配信は重複排除されることの確認。
  it('admits a robot message once and dedupes a redelivery', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('msg-1', messageData());
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.platformEventId).toBe('dingtalk:msg-1');
    expect(plane.submit[0]!.chatId).toBe('conv-1');
    expect(plane.submit[0]!.text).toBe('hello agent');
    expect(plane.submit[0]!.senderId).toBe('staff-1');
    // The same platform event redelivered admits nothing new.
    // 同じプラットフォームイベントが再配信されても、新たには何も投入しない。
    fake.push('msg-1', messageData());
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】connect() 時にコントロールプレーンへ登録する内容（プラットフォーム・clientId をアカウント ID・世代・
  // 設定から解決したポリシー）の確認。
  it('registers the dingtalk platform, clientId account and resolved policy (R1-19)', async () => {
    const { adapter, plane } = await connectedAdapter();
    expect(plane.register).toHaveLength(1);
    expect(plane.register[0]).toEqual({
      platform: 'dingtalk',
      accountId: 'robot-app',
      accountGeneration: 1,
      policy: {
        adapter: 'dingtalk',
        senderPolicy: 'allowlist',
        allowedSenders: ['staff-1'],
        dispatchMode: 'followup',
      },
    });
    await adapter.disconnect();
  });

  // 【補足】返信先（sessionWebhook）を決められないフレームは投入しないことの確認。フレーム自身に無くても、
  // 同じ会話で以前に受けた Webhook のキャッシュがあればそれを使う。
  it('admits only frames with a usable reply target (R1-32)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // A conversationId naming an Object.prototype member must not resolve on
    // an empty cache (R2-2): without own-key membership the inherited value
    // reads truthy and the frame would be admitted.
    // Object.prototype のメンバー名（constructor など）を conversationId にしても、空のキャッシュで解決されては
    // ならない（R2-2）: 自身のキー（own key）かどうかを確認しないと、継承した値が真と読まれてフレームが投入されてしまう。
    fake.push(
      'proto',
      messageData({
        msgId: 'proto',
        conversationId: 'constructor',
        sessionWebhook: '',
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    // No committed webhook and none cached: the frame can never be answered,
    // so it is dropped at admission rather than staged as a claim.
    // 確定した Webhook もキャッシュも無い: このフレームには決して返信できないので、取得（claim）として
    // 溜めずに受付の時点で捨てる。
    fake.push('no-hook', messageData({ msgId: 'no-hook', sessionWebhook: '' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    // A later frame commits a webhook for the conversation; a subsequent frame
    // without its own webhook is admitted against the cached target.
    // 後のフレームがこの会話の Webhook を確定させる。その後の Webhook を持たないフレームは、キャッシュした返信先で投入される。
    fake.push('with-hook', messageData({ msgId: 'with-hook' }));
    await adapter.tick();
    fake.push(
      'cached-hook',
      messageData({ msgId: 'cached-hook', sessionWebhook: '' }),
    );
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:with-hook',
      'dingtalk:cached-hook',
    ]);
    await adapter.disconnect();
  });

  // 【補足】Webhook キャッシュには件数上限（WEBHOOK_LIMIT）がある。捨てられるフレーム（グループ会話・拒否された送信者）が
  // その枠を消費しないことを、永続化された状態ファイルを直接読んで確認する。
  it('a group frame does not spend the webhook cache budget (R3-2)', async () => {
    const { adapter, fake } = await connectedAdapter();
    fake.push(
      'priv',
      messageData({ msgId: 'priv', conversationId: 'conv-private' }),
    );
    await adapter.tick();
    // A group frame carrying a webhook must be dropped without caching it.
    // Webhook を持つグループ会話のフレームは、キャッシュせずに捨てなければならない。
    fake.push(
      'grp',
      messageData({
        msgId: 'grp',
        conversationId: 'conv-group',
        conversationType: '2',
      }),
    );
    await adapter.tick();
    const store = (adapter as unknown as { store: { file: string } }).store;
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(Object.hasOwn(persisted.webhooks, 'conv-group')).toBe(false);
    expect(Object.hasOwn(persisted.webhooks, 'conv-private')).toBe(true);
    await adapter.disconnect();
  });

  it('a refused sender does not spend the webhook cache budget (R4-2)', async () => {
    const { adapter, fake } = await connectedAdapter();
    // An intruder outside the allowlist DMs with a webhook; the frame must be
    // dropped without caching its conversation.
    // 許可リスト外の侵入者が Webhook 付きで DM してくる。そのフレームは会話をキャッシュせずに捨てなければならない。
    fake.push(
      'intruder',
      messageData({
        msgId: 'intruder',
        conversationId: 'conv-intruder',
        senderStaffId: 'intruder',
      }),
    );
    await adapter.tick();
    const store = (adapter as unknown as { store: { file: string } }).store;
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(Object.hasOwn(persisted.webhooks, 'conv-intruder')).toBe(false);
    await adapter.disconnect();
  });

  // 【補足】キャッシュした Webhook で投入されたフレームは、その時点の Webhook を受信イベントの replyContext に
  // 写し取る（snapshot）。後でキャッシュが変わっても、返信先がぶれないようにするため。
  it('a frame admitted on a cached webhook snapshots it into the claim (R3-3)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'first',
      messageData({ msgId: 'first', conversationId: 'conv-A' }),
    );
    await adapter.tick();
    fake.push(
      'second',
      messageData({
        msgId: 'second',
        conversationId: 'conv-A',
        sessionWebhook: '',
      }),
    );
    await adapter.tick();
    const second = plane.submit.find(
      (event) => event.platformEventId === 'dingtalk:second',
    );
    expect(
      (second!.replyContext as { sessionWebhook: string }).sessionWebhook,
    ).toBe('https://oapi.dingtalk.com/robot/sendBySession?session=abc');
    await adapter.disconnect();
  });

  // 【補足】キャッシュを上限まで埋めてから、Webhook 無しのフレームで conv-0 を再訪し、さらに新しい会話を 1 つ追加する。
  // キャッシュは LRU（最近使ったものを残す）なので、再訪で「最近使った」扱いになった conv-0 は追い出されないはず。
  it('a webhook-less frame admitted on the cache refreshes recency (R3-4)', async (ctx) => {
    expect(ctx.task.timeout).toBe(FILL_CEILING);
    const { adapter, fake } = await connectedAdapter();
    const hook = (session: string): string =>
      `https://oapi.dingtalk.com/robot/sendBySession?session=${session}`;
    for (let i = 0; i < WEBHOOK_LIMIT; i++) {
      expect(
        fake.push(
          `fill-${i}`,
          messageData({
            msgId: `fill-${i}`,
            conversationId: `conv-${i}`,
            sessionWebhook: hook(`w${i}`),
          }),
        ),
      ).toBe(true);
      if ((i + 1) % MANAGED_DINGTALK_PENDING_LIMIT === 0) await adapter.tick();
    }
    // Re-seen conv-0 through webhook-less frames admitted on its cached entry.
    // Webhook 無しのフレームを conv-0 のキャッシュ済みエントリで投入して、conv-0 を再訪する。
    for (let k = 0; k < 3; k++) {
      expect(
        fake.push(
          `revisit-${k}`,
          messageData({
            msgId: `revisit-${k}`,
            conversationId: 'conv-0',
            sessionWebhook: '',
          }),
        ),
      ).toBe(true);
      await adapter.tick();
    }
    expect(
      fake.push(
        'overflow',
        messageData({
          msgId: 'overflow',
          conversationId: 'conv-256',
          sessionWebhook: hook('w256'),
        }),
      ),
    ).toBe(true);
    await adapter.tick();
    const store = (adapter as unknown as { store: { file: string } }).store;
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(Object.hasOwn(persisted.webhooks, 'conv-0')).toBe(true);
    await adapter.disconnect();
  }, 120_000);

  // 【補足】'__proto__' という特別なキー名の会話でも、プロトタイプ汚染を起こさず通常のキーとして保存されることの確認。
  it('a __proto__ conversationId with its own webhook is admitted and cached as an own key (R3-5)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'proto',
      messageData({ msgId: 'proto', conversationId: '__proto__' }),
    );
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:proto',
    ]);
    const store = (adapter as unknown as { store: { file: string } }).store;
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(Object.hasOwn(persisted.webhooks, '__proto__')).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】senderStaffId が無いときは senderId を送信者 ID として使うことの確認。
  it('falls back to senderId when senderStaffId is absent (R4)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'fallback',
      messageData({
        msgId: 'fallback',
        senderStaffId: undefined,
        senderId: 'staff-1',
      }),
    );
    await adapter.tick();
    expect(plane.submit.map((event) => event.senderId)).toEqual(['staff-1']);
    await adapter.disconnect();
  });

  // 【補足】instanceRefusals フィールドが追加される前の古い状態ファイルを読んでも、カウンターが NaN にならず 1 から
  // 数え始めること（後方互換）の確認。
  it('upgrades a pre-field state file without poisoning instanceRefusals (R2-8)', async () => {
    const cwd = tempCwd();
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    // A state file written before instanceRefusals existed: the field is absent. （instanceRefusals が存在する前に書かれた状態ファイル: このフィールドが無い）
    const store = (
      adapter as unknown as { store: { directory: string; file: string } }
    ).store;
    mkdirSync(store.directory, { recursive: true });
    writeFileSync(
      store.file,
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
        webhooks: {},
      }),
    );
    await adapter.connect();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m1', messageData({ msgId: 'm1' }));
    await adapter.tick();
    // The first refusal increments the absent counter to 1, never NaN. （最初の拒否で、存在しないカウンターは NaN ではなく 1 になる）
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(persisted.instanceRefusals).toBe(1);
    await adapter.disconnect();
  });

  // 【補足】許可リスト外の送信者、テキスト以外のメッセージは投入しないことの確認。
  it('skips a sender outside the allowlist', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'msg-2',
      messageData({ msgId: 'msg-2', senderStaffId: 'stranger' }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  it('skips a non-text message', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('msg-3', messageData({ msgId: 'msg-3', msgtype: 'picture' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】投入の応答が失われた（503）場合、受け付けた取得（claim）を保持し、次の tick で同一のイベントを再投入する。
  it('re-drives a lost admission answer without rebuilding the event', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    fake.push('msg-4', messageData({ msgId: 'msg-4' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    // The claim survives; the next tick re-drives the identical event. （取得は残る。次の tick で同一のイベントを再投入する）
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.platformEventId).toBe('dingtalk:msg-4');
    await adapter.disconnect();
  });

  // 【補足】再起動をまたいでも、永続化した取得から再投入できることの確認（同じ cwd で 2 つ目のアダプターを作る）。
  it('re-drives a persisted admission after a restart, without a stream redelivery', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.failNextSubmit(
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.fake.push('msg-9', messageData({ msgId: 'msg-9' }));
    await first.adapter.tick();
    expect(first.plane.submit).toHaveLength(0);
    await first.adapter.disconnect();

    // A fresh process loads the same state. The stream message was acked on
    // receipt and is never redelivered, so the re-drive must come from the
    // event persisted in the claim — nothing is pushed to this stream.
    // 新しいプロセスが同じ状態を読み込む。Stream のメッセージは受信時に ACK 済みで再配信されないので、再投入は
    // 取得に永続化したイベントから来なければならない — この Stream には何も push しない。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit).toHaveLength(1);
    expect(second.plane.submit[0]!.platformEventId).toBe('dingtalk:msg-9');
    expect(second.plane.submit[0]!.text).toBe('hello agent');
    expect(
      (second.plane.submit[0]!.replyContext as { conversationId: string })
        .conversationId,
    ).toBe('conv-1');
    await second.adapter.disconnect();
  });

  // 【補足】受信本文がコントロールプレーンの上限（32,000 文字）を超えたら、捨てずに切り詰め、末尾に切り詰め通知を付ける。
  it('truncates an over-long inbound text to the wire bound instead of dropping it', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'msg-long',
      messageData({ msgId: 'msg-long', text: { content: 'x'.repeat(32_001) } }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    // The notice is reserved inside the char cap, so the marked result still
    // fits the 32,000-unit bound and ends with the notice.
    // 通知の分は文字数の上限の内側で確保されるので、印を付けた結果も 32,000 単位の上限に収まり、通知で終わる。
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(text).toBe(
      'x'.repeat(32_000 - CHANNEL_INBOUND_TRUNCATION_NOTICE.length) +
        CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    expect(text).toHaveLength(32_000);
    await adapter.disconnect();
  });

  // 【補足】文字数だけでなくバイト数の上限（64KiB - 4096）でも切り詰めることの確認。UTF-8 で 3 バイトの漢字や
  // 4 バイトの絵文字を、文字（コードポイント）の途中で切らないことを正確な期待値で固定している。
  it('clamps a CJK text to the byte envelope even under the character bound', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // The leading ASCII byte makes the reduced byte budget land MID-code-point
    // for the 3-byte CJK char, so the code-point walk must actually reject a
    // partial character instead of landing on an exact boundary (#17173 R2-6).
    // 先頭の ASCII 1 バイトのせいで、減らしたバイト予算が 3 バイトの CJK 文字の「途中」に当たる。なので
    // コードポイント単位の走査は、ちょうど境界に着地するのではなく、途中までの文字を実際に除外しなければならない（#17173 R2-6）。
    fake.push(
      'msg-cjk',
      messageData({
        msgId: 'msg-cjk',
        text: { content: 'a' + '中'.repeat(25_000) },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(
      64 * 1024 - 4096,
    );
    // The notice's escaped bytes (73) are reserved from the 61,440-byte budget,
    // leaving 61,367 for the core: 'a' + floor((61367-1)/3) = 20,455 CJK chars.
    // 通知のエスケープ後のバイト数（73）を 61,440 バイトの予算から確保し、本文には 61,367 が残る:
    // 'a' + floor((61367-1)/3) = 20,455 文字の CJK。
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(text).toBe(
      'a' + '中'.repeat(20_455) + CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    await adapter.disconnect();
  });

  it('the byte cut keeps astral code points whole at a mid-pair budget', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // 4-byte astral chars at a budget with a remainder: the exact expected
    // string pins the maximal whole-code-point fit, so an off-by-one in the
    // walk or a miscomputed byte budget reds it (#17173 R2-6).
    // 余りが出る予算での 4 バイトのアストラル文字（絵文字など、UTF-16 ではサロゲートペア）: 期待する正確な文字列で
    // 丸ごとのコードポイントが最大限入ることを固定するので、走査の off-by-one やバイト予算の計算違いがあれば失敗する（#17173 R2-6）。
    fake.push(
      'msg-astral',
      messageData({
        msgId: 'msg-astral',
        text: { content: 'a' + '😀'.repeat(20_000) },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    // Core budget 61,367 bytes: 'a' + floor((61367-1)/4) = 15,341 astral chars.
    // 本文の予算 61,367 バイト: 'a' + floor((61367-1)/4) = 15,341 個のアストラル文字。
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(text).toBe(
      'a' + '😀'.repeat(15_341) + CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    await adapter.disconnect();
  });

  // 【補足】400 のような確定的な拒否を受けたイベントは、ログで運用者に知らせて破棄し、二度と再投入しないことの確認。
  // ログに sessionWebhook（持っていれば送信できる権限）やユーザー本文を出さないことも確認する。
  it('drops a deterministically refused admission visibly, never re-driving it', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    plane.setRefuseSubmit({ status: 400 });
    fake.push('msg-poison', messageData({ msgId: 'msg-poison' }));
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(1);
    expect(plane.submit).toHaveLength(0);
    // "Visibly" is the half a silent drop would also satisfy: the operator must
    // be told which event was skipped, without the payload being echoed.
    // 「見える形で」の部分は、黙って捨てる実装でも満たしてしまうもう半分の条件: どのイベントを飛ばしたかを運用者に
    // 伝えねばならず、しかもペイロードは出力しない。
    const refusalLines = () =>
      lines.filter((line) =>
        line.includes('admission of dingtalk:msg-poison was refused (400)'),
      );
    expect(refusalLines()).toHaveLength(1);
    // Neither half of the payload may reach the operator log: the webhook is a
    // bearer capability and the text is user content. Scope this to the whole
    // captured log, not the refusal line alone — an echo added to an adjacent
    // line on the same path (the persist-failure arm, a new stall diagnostic)
    // would otherwise ship green.
    // ペイロードのどちらの半分も運用ログに出してはならない: Webhook は持参人に権限を与える（bearer capability）もので、
    // 本文はユーザーのコンテンツ。拒否の行だけでなく取得したログ全体を対象にする — 同じ経路の隣の行（永続化失敗の分岐、
    // 新しい停止の診断）に出力が足されても、そうしないと見逃して通ってしまう。
    expect(lines.join('\n')).not.toContain('session=');
    expect(lines.join('\n')).not.toContain('hello agent');
    // The claim is gone, so a later tick never re-drives it.
    // 取得は消えたので、後の tick で再投入されることはない。
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(1);
    // A provider redelivery after a lost ack must be deduped by the recent
    // window the drop appended to, not refused a second time — otherwise every
    // redelivery costs another submit and another operator line.
    // ACK が失われた後のプロバイダーの再配信は、破棄の際に追記した recent ウィンドウで重複排除されねばならず、
    // 2 回目の拒否を受けてはならない — そうでないと再配信のたびに投入 1 回と運用ログ 1 行を余計に払う。
    fake.push('msg-poison', messageData({ msgId: 'msg-poison' }));
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(1);
    expect(refusalLines()).toHaveLength(1);
    // The rest of the inbound still flows once the refusal clears.
    // 拒否が解ければ、残りの受信は流れる。
    plane.setRefuseSubmit(undefined);
    fake.push('msg-fine', messageData({ msgId: 'msg-fine' }));
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(2);
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:msg-fine',
    ]);
    // Re-check across every line the whole flow emitted, including the
    // redelivery tick and the recovery tick above.
    // 上の再配信の tick と回復の tick も含め、フロー全体が出したすべての行で再確認する。
    expect(lines.join('\n')).not.toContain('session=');
    expect(lines.join('\n')).not.toContain('hello agent');
    await adapter.disconnect();
  });

  // 【補足】「未登録」（404 channel_not_found）で拒否されたら、イベントを保持したまま再登録し、その後で再投入することの確認。
  it('re-registers after an admission is refused as not registered, keeping the event', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('not registered'), {
        status: 404,
        code: 'channel_not_found',
      }),
    );
    fake.push('msg-reg', messageData({ msgId: 'msg-reg' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    const registersBefore = plane.register.length;
    // The claim is kept and the generation reset; the next tick re-registers
    // first, then re-drives the identical event.
    // 取得は保持され世代はリセットされる。次の tick はまず再登録し、その後で同一のイベントを再投入する。
    await adapter.tick();
    expect(plane.register.length).toBeGreaterThan(registersBefore);
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:msg-reg',
    ]);
    await adapter.disconnect();
  });

  // 【補足】workspace_not_found（このインスタンスの設定自体が誤っている）が連続したら、全メッセージを破棄するのではなく
  // 受信を「停止（stall）」することの確認。手順:
  // 1. 最初の拒否（m1）は「犠牲（sacrifice）」として破棄する（たまたまの 1 回かもしれないため）。
  // 2. 2 回目（m2）で停止に入り、m2 を保持（held）する。m3 以降は試行しない。
  // 3. 停止中は Stream の新しいフレームを受け付けず（push が false = ACK しない）、プロバイダーに再配信させる。
  // 4. 毎 tick、保持した 1 件だけで様子を見る（probe）。拒否が解けたら停止を解除し、溜まった分が流れる。
  it('stalls admission on consecutive workspace_not_found refusals instead of dropping every message', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m1', messageData({ msgId: 'm1', text: { content: 'first' } }));
    fake.push('m2', messageData({ msgId: 'm2', text: { content: 'second' } }));
    fake.push('m3', messageData({ msgId: 'm3', text: { content: 'third' } }));
    await adapter.tick();
    // The first refusal drops as the sacrifice; the second holds and stalls,
    // so the third message is never attempted.
    // 最初の拒否は犠牲として捨て、2 回目は保持して停止するので、3 通目のメッセージは試行されない。
    expect(plane.submitAttempts()).toBe(2);
    expect(plane.submit).toHaveLength(0);
    // During the stall the gate refuses new frames, leaving them unacked for
    // provider redelivery instead of acked-and-parked in memory.
    // 停止中、ゲートは新しいフレームを拒否し、ACK してメモリに溜めるのではなく、未 ACK のままプロバイダーの再配信に任せる。
    expect(
      fake.push(
        'm4',
        messageData({ msgId: 'm4', text: { content: 'fourth' } }),
      ),
    ).toBe(false);
    await adapter.tick();
    // One held-claim probe per tick; the mail behind the stall stays unattempted. （tick ごとに保持した取得で 1 回だけ様子を見る。停止の後ろのメッセージは試行されないまま）
    expect(plane.submitAttempts()).toBe(3);
    expect(plane.submit).toHaveLength(0);
    // The binding answers again: the held claim and the backlog flow. m3 was
    // persisted as a claim when the stall armed, so this tick lifts the stall
    // and re-drives it from pending; m4 is then redelivered by the provider (it
    // was left unacked during the stall) and admitted on the next tick.
    // 紐付け（binding）が再び応答する: 保持した取得と溜まった分が流れる。m3 は停止に入ったときに取得として永続化されて
    // いたので、この tick で停止が解除され pending から再投入される。m4 は（停止中に未 ACK のままだったので）プロバイダーが
    // 再配信し、次の tick で投入される。
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    fake.push('m4', messageData({ msgId: 'm4', text: { content: 'fourth' } }));
    await adapter.tick();
    expect(plane.submit.map((event) => event.text)).toEqual([
      'second',
      'third',
      'fourth',
    ]);
    await adapter.disconnect();
  });

  // 【補足】停止状態は再起動をまたいで復元される（永続化した「保持」の印から）ことの確認。
  it('restores the workspace stall from the persisted held claim across a restart', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    first.fake.push(
      'm1',
      messageData({ msgId: 'm1', text: { content: 'first' } }),
    );
    first.fake.push(
      'm2',
      messageData({ msgId: 'm2', text: { content: 'held' } }),
    );
    await first.adapter.tick();
    expect(first.plane.submitAttempts()).toBe(2);
    await first.adapter.disconnect();

    // The restart re-arms the stall from the persisted held marker. The held
    // re-drive meets a transient 503 (no verdict) while new mail arrives behind
    // the stall — that mail must not be admitted to the still-broken binding.
    // 再起動は永続化した保持の印から停止を再設定する。保持分の再投入は一時的な 503（判定なし）に当たり、その間に停止の
    // 後ろへ新しいメッセージが届く — そのメッセージを、まだ壊れたままの紐付けに投入してはならない。
    const second = await connectedAdapter(cwd);
    second.plane.setRefuseSubmit({ status: 503 });
    // The re-armed stall refuses new frames at the gate (left unacked). （再設定された停止はゲートで新しいフレームを拒否する（未 ACK のまま））
    expect(
      second.fake.push(
        'm3',
        messageData({ msgId: 'm3', text: { content: 'behind' } }),
      ),
    ).toBe(false);
    await second.adapter.tick();
    expect(second.plane.submitAttempts()).toBe(1);
    expect(second.plane.submit).toHaveLength(0);
    // The binding answers again: this tick lifts the stall and admits the held
    // claim; the mail behind it is then redelivered by the provider (it was left
    // unacked during the stall) and admitted on the next tick.
    // 紐付けが再び応答する: この tick で停止が解除され保持した取得が投入される。その後ろのメッセージは（停止中は
    // 未 ACK だったので）プロバイダーが再配信し、次の tick で投入される。
    second.plane.setRefuseSubmit(undefined);
    await second.adapter.tick();
    second.fake.push(
      'm3',
      messageData({ msgId: 'm3', text: { content: 'behind' } }),
    );
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual([
      'held',
      'behind',
    ]);
    await second.adapter.disconnect();
  });

  // 【補足】replayed（既に投入済み）の応答は紐付けが直ったことの証明にならないので、連続拒否の数（streak）を
  // リセットしないことの確認。
  it('a replayed admission answer does not reset the refusal streak (R1-26)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m1', messageData({ msgId: 'm1' }));
    fake.push('m2', messageData({ msgId: 'm2' }));
    await adapter.tick();
    // m1 dropped as the first-occurrence sacrifice; m2 held and the stall armed. （m1 は初回の犠牲として捨てられ、m2 は保持されて停止に入った）
    expect(plane.submitAttempts()).toBe(2);
    // The server actually committed m2's admission; only the answer was lost,
    // so the held claim's re-submission answers replayed rather than fresh.
    // サーバーは実際には m2 の投入をコミットしていて、応答だけが失われた。なので保持した取得の再投入は、新規ではなく replayed で応答される。
    plane.markAdmitted('dingtalk:m2');
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    // A replay proves nothing about the binding: the streak must stand. The
    // next instance-scoped refusal therefore re-stalls on its FIRST occurrence
    // instead of paying another sacrifice.
    // replayed は紐付けについて何も証明しない: 連続数はそのまま残らねばならない。したがって次のインスタンス単位の
    // 拒否は、もう一度犠牲を払うのではなく「最初の 1 回で」再停止する。
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m3', messageData({ msgId: 'm3' }));
    await adapter.tick();
    // The stall re-armed, so a further frame is refused at the gate. Had the
    // replay reset the streak, m3 would have dropped as a fresh sacrifice and
    // this frame would have been admitted.
    // 停止が再設定されたので、さらなるフレームはゲートで拒否される。もし replayed が連続数をリセットしていたら、
    // m3 は新たな犠牲として捨てられ、このフレームは投入されていたはず。
    expect(fake.push('m4', messageData({ msgId: 'm4' }))).toBe(false);
    await adapter.disconnect();
  });
});

// 【補足】送信側（コントロールプレーン → DingTalk）の検証群。引き取った配信をセグメント順に Webhook で送り、
// 結果を receipt（outcome: accepted / rejected / unknown）で報告する。送信台帳（outbound ledger）に記録して、
// receipt の報告が失われても再起動後に「再送せず receipt だけを再報告」できることも確認する。
describe('managed DingTalk adapter outbox', () => {
  // 【補足】3 セグメントの配信が順番どおりに送られ、セグメントごと（ordinal 0,1,2）に accepted で報告されること。
  it('sends each segment in order and receipts each by ordinal', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 3)]);
    await adapter.tick();
    expect(fake.sent.map((entry) => entry.text)).toEqual([
      'segment 0',
      'segment 1',
      'segment 2',
    ]);
    expect(plane.receipts).toHaveLength(3);
    expect(
      plane.receipts.map(
        (entry) => (entry.receipt as { ordinal: number }).ordinal,
      ),
    ).toEqual([0, 1, 2]);
    expect(
      plane.receipts.every(
        (entry) =>
          (entry.receipt as { outcome: string }).outcome === 'accepted',
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】途中のセグメントで一時的な失敗が起きたら、届いた前半は個別に accepted、配信全体は ordinal 無しの unknown で
  // 確定させること（R12）。後半は再送の対象として残る。
  it("a transient failure on a later segment settles the delivery unknown, keeping the prefix's per-ordinal receipts (R12)", async () => {
    const hooks: { beforeSend?: () => void } = {};
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), hooks);
    // beforeSend runs after the send is recorded and before the failure check,
    // so flipping the behaviour on the second call fails that segment alone.
    // A single behaviour flag set up front kills segment 0 instead, which is
    // why the partial-delivery shape had no witness.
    // beforeSend は送信を記録した後、失敗判定の前に実行されるので、2 回目の呼び出しで振る舞いを切り替えると
    // そのセグメントだけが失敗する。最初から 1 つの振る舞いフラグを立てるとセグメント 0 が失敗してしまう — それが
    // 部分配信の形に検証が無かった理由。
    hooks.beforeSend = () => {
      if (fake.sent.length >= 2) fake.setBehavior('transient');
    };
    plane.enqueue([delivery('d-partial', 3)]);
    await adapter.tick();

    expect(fake.sent.map((entry) => entry.text)).toEqual([
      'segment 0',
      'segment 1',
    ]);
    // The delivered prefix keeps its own per-ordinal receipt; this transient
    // failure settles the delivery unknown with no ordinal, so the tail stays
    // re-drivable instead of the whole reply being recorded as never sent. A
    // failure the deps leave definitive settles rejected instead — the class,
    // not the segment's position, decides the outcome; a definitive refusal
    // after one of that segment's chunks already landed is reclassified
    // unknown (R10-2).
    // 配信済みの前半はセグメントごとの receipt をそのまま保つ。この一時的な失敗は配信を ordinal 無しの unknown で
    // 確定させるので、返信全体が「一度も送っていない」と記録されるのではなく、後半が再送可能なまま残る。deps が
    // definitive のままにした失敗なら rejected で確定する — 結果を決めるのはセグメントの位置ではなく失敗の種類。
    // そのセグメントのチャンクの 1 つが既に届いた後の確定的拒否は unknown に分類し直される（R10-2）。
    expect(
      plane.receipts.map(
        (entry) =>
          [
            (entry.receipt as { ordinal?: number }).ordinal,
            (entry.receipt as { outcome: string }).outcome,
          ] as const,
      ),
    ).toEqual([
      [0, 'accepted'],
      [undefined, 'unknown'],
    ]);
    // The shape alone would also accept a receipt keyed to the wrong delivery,
    // which the control plane cannot match — leaving the whole reply unsettled.
    // 形だけだと、別の配信に紐付いた receipt も受け入れてしまう。コントロールプレーンはそれを照合できず、返信全体が未確定のまま残る。
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual([
      'd-partial',
      'd-partial',
    ]);
    // "Settles" is the other half of the title: the failed entry is stamped and
    // removed from the ledger in the same send, so a later tick must neither
    // resend nor replay a second settlement for it.
    // 「確定させる」がタイトルのもう半分: 失敗したエントリは同じ送信の中で印を付けられて台帳から外されるので、
    // 後の tick はそれを再送しても、2 回目の確定を再報告してもならない。
    await adapter.tick();
    expect(fake.sent).toHaveLength(2);
    expect(plane.receipts).toHaveLength(2);
    await adapter.disconnect();
  });

  // 【補足】receipt の応答が失われ続けても、永続化する送信台帳は共通の上限（MANAGED_OUTBOUND_LIMIT）で切られ、
  // 状態ファイルが検証で弾かれる（読み込めなくなる）ことが無いことの確認。
  it('caps the persisted outbound ledger at the shared limit (R1-3)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Receipt answers are lost so every sent segment stays in the ledger. （receipt の応答が失われるので、送ったセグメントはすべて台帳に残る）
    plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    plane.enqueue(
      Array.from({ length: MANAGED_OUTBOUND_LIMIT + 1 }, (_, i) =>
        delivery(`d-${i}`, 1),
      ),
    );
    await adapter.tick();
    expect(fake.sent).toHaveLength(MANAGED_OUTBOUND_LIMIT + 1);
    // The append slices to the cap, so the persisted ledger stays loadable. （追記時に上限で切るので、永続化された台帳は読み込み可能なまま）
    const store = (adapter as unknown as { store: { file: string } }).store;
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(persisted.outbound).toHaveLength(MANAGED_OUTBOUND_LIMIT);
    await adapter.disconnect();
  });

  // 【補足】重複排除用の recent ウィンドウも、書き込み側と検証側で同じ上限を使い、再起動後に読み込めることの確認。
  it('keeps the recent window loadable at the shared cap (R2-1)', async (ctx) => {
    expect(ctx.task.timeout).toBe(FILL_CEILING);
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // Drive one past the recent cap; the writer must slice to the same cap the
    // validator enforces, or the persisted state becomes unloadable on restart.
    // recent の上限を 1 つ超えるまで流す。書き込み側は検証側が強制するのと同じ上限で切らねばならず、そうでないと
    // 永続化した状態が再起動時に読み込めなくなる。
    for (let i = 0; i < RECENT_LIMIT + 1; i++) {
      expect(
        first.fake.push(
          `ev-${i}`,
          messageData({ msgId: `ev-${i}`, conversationId: `conv-${i}` }),
        ),
      ).toBe(true);
      if ((i + 1) % MANAGED_DINGTALK_PENDING_LIMIT === 0)
        await first.adapter.tick();
    }
    await first.adapter.tick();
    const store = (first.adapter as unknown as { store: { file: string } })
      .store;
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(persisted.recent).toHaveLength(RECENT_LIMIT);
    await first.adapter.disconnect();
    // Writer and validator share the cap, so the state still loads. （書き込み側と検証側が上限を共有しているので、状態はまだ読み込める）
    const second = await connectedAdapter(cwd);
    await second.adapter.disconnect();
  }, 120_000);

  // 【補足】確定的拒否は rejected、一時的失敗は unknown と報告し、どちらの場合も再送はしないことの確認
  // （届いたか不明なものを再送すると二重送信になりうるため。unknown の扱いはコントロールプレーン側が決める）。
  it('reports a definitive webhook refusal as rejected and never resends', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.setBehavior('definitive');
    plane.enqueue([delivery('d-2', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    // A later tick re-drives the persisted receipt, never the send. （後の tick は永続化した receipt を再報告するだけで、送信はやり直さない）
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    await adapter.disconnect();
  });

  it('reports a transient webhook failure as unknown and never resends', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.setBehavior('transient');
    plane.enqueue([delivery('d-3', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'unknown',
    );
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】返信先（会話 ID・Webhook）が欠けた配信は送らずに rejected にする。
  it('rejects a delivery whose committed target is missing', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const broken = delivery('d-4', 1);
    broken.replyContext = {
      conversationId: '',
      sessionWebhook: '',
      senderId: 'staff-1',
      robotCode: 'robot-app',
    };
    plane.enqueue([broken]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    await adapter.disconnect();
  });

  // 【補足】同じ会話で後から届いた受信メッセージの Webhook（最新のもの）で返信することの確認。
  it('uses the newest webhook learned from a later inbound message', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const hook = (session: string): string =>
      `https://oapi.dingtalk.com/robot/sendBySession?session=${session}`;
    // An older webhook must already be cached for the same conversation, or a
    // first-wins cache would pass this case too: one frame into an empty map
    // cannot tell newest-wins from first-wins.
    // 同じ会話の古い Webhook が既にキャッシュされていなければならない。そうでないと「最初のものを優先」するキャッシュでも
    // このケースが通ってしまう: 空のマップに 1 フレームだけでは「最新優先」と「最初優先」を区別できない。
    fake.push(
      'msg-4',
      messageData({ msgId: 'msg-4', sessionWebhook: hook('old') }),
    );
    await adapter.tick();
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).webhooks['conv-1'],
    ).toBe(hook('old'));
    fake.push(
      'msg-5',
      messageData({ msgId: 'msg-5', sessionWebhook: hook('new') }),
    );
    await adapter.tick();
    plane.enqueue([delivery('d-5', 1)]);
    await adapter.tick();
    expect(fake.sent[0]!.webhook).toBe(hook('new'));
    await adapter.disconnect();
  });

  // 【補足】Webhook キャッシュが上限に達したとき、最初に入れたものではなく「最も長く使われていない」ものを追い出す
  // （LRU）ことの確認。
  it('evicts the least-recently-seen webhook, not the first-inserted (R1-20)', async (ctx) => {
    expect(ctx.task.timeout).toBe(FILL_CEILING);
    const { adapter, plane, fake } = await connectedAdapter();
    const hook = (session: string): string =>
      `https://oapi.dingtalk.com/robot/sendBySession?session=${session}`;
    // Fill the webhook map to its cap with distinct conversations, asserting
    // each frame is durably admitted — a refused push would silently shorten
    // the fill. Pace the drain by the claim-table limit, not a literal batch.
    // 別々の会話で Webhook のマップを上限まで埋め、各フレームが永続的に受け付けられたことを確認する — 拒否された push が
    // あると埋める量が黙って減ってしまう。取り出しのペースはリテラルのバッチ数ではなく取得テーブルの上限で決める。
    for (let i = 0; i < WEBHOOK_LIMIT; i++) {
      expect(
        fake.push(
          `fill-${i}`,
          messageData({
            msgId: `fill-${i}`,
            conversationId: `conv-${i}`,
            sessionWebhook: hook(`w${i}`),
          }),
        ),
      ).toBe(true);
      if ((i + 1) % MANAGED_DINGTALK_PENDING_LIMIT === 0) await adapter.tick();
    }
    // Re-seen the first-inserted conversation: its recency must refresh. （最初に入れた会話を再訪: その「最近使った」時刻が更新されねばならない）
    fake.push(
      'revisit',
      messageData({
        msgId: 'revisit',
        conversationId: 'conv-0',
        sessionWebhook: hook('w0-new'),
      }),
    );
    await adapter.tick();
    // The 257th conversation overflows the map and evicts the least-recent key. （257 番目の会話でマップが溢れ、最も長く使われていないキーが追い出される）
    fake.push(
      'overflow',
      messageData({
        msgId: 'overflow',
        conversationId: 'conv-256',
        sessionWebhook: hook('w256'),
      }),
    );
    await adapter.tick();
    // The fill must have landed at the cap; a short fill would red here rather
    // than quietly letting the eviction go unexercised.
    // 埋める量は上限ちょうどに達していなければならない。足りないと、追い出しが試されないまま黙って通るのではなくここで失敗する。
    const store = (adapter as unknown as { store: { file: string } }).store;
    const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
    expect(Object.keys(persisted.webhooks)).toHaveLength(WEBHOOK_LIMIT);
    // conv-0 was re-seen, so its updated webhook must survive the eviction.
    // The delivery carries no webhook of its own and relies on the cache.
    // conv-0 は再訪されたので、更新後の Webhook は追い出しを生き延びていなければならない。
    // この配信は自前の Webhook を持たず、キャッシュに頼る。
    const probe = delivery('d-0', 1);
    probe.replyContext = {
      conversationId: 'conv-0',
      sessionWebhook: '',
      senderId: 'staff-1',
      robotCode: 'robot-app',
    };
    plane.enqueue([probe]);
    await adapter.tick();
    expect(fake.sent.map((entry) => entry.webhook)).toEqual([hook('w0-new')]);
    await adapter.disconnect();
  }, 120_000);

  // 【補足】孤立した receipt（送信済みだが報告が失われたもの）の再報告で、ある配信が確定的に拒否されても
  // （404 delivery_not_found）それを捨て、後ろの配信の報告を塞がないことの確認。
  it('drops a deterministically refused orphan receipt without wedging later ones', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Both sends land but their receipt answers are lost: both entries stay
    // outbound, each with a persisted accepted receipt.
    // どちらの送信も届いたが、receipt の応答が失われる: 両エントリは outbound に残り、それぞれ accepted の receipt が永続化される。
    plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    plane.enqueue([delivery('d-A', 1), delivery('d-B', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(2);
    expect(plane.receipts).toHaveLength(0);
    // d-A is now deterministically refused; d-B can settle. The dropped d-A
    // must not block d-B, which sits behind it in the orphan queue.
    // d-A は今や確定的に拒否され、d-B は確定できる。捨てた d-A が、孤立キューでその後ろにいる d-B を塞いではならない。
    plane.setReceiptError((id) =>
      id === 'd-A'
        ? Object.assign(new Error('gone'), {
            status: 404,
            code: 'delivery_not_found',
          })
        : undefined,
    );
    await adapter.tick();
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual(['d-B']);
    await adapter.disconnect();
  });

  // 【補足】捨てた孤立エントリが永続化された台帳からも消え、再起動後に再報告・再送されないことの確認。
  it('the dropped orphan entry is gone from persisted outbound (R1-14)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.plane.enqueue([delivery('d-A', 1), delivery('d-B', 1)]);
    await first.adapter.tick();
    expect(first.fake.sent).toHaveLength(2);
    first.plane.setReceiptError((id) =>
      id === 'd-A'
        ? Object.assign(new Error('gone'), {
            status: 404,
            code: 'delivery_not_found',
          })
        : undefined,
    );
    await first.adapter.tick();
    expect(first.plane.receipts.map((entry) => entry.deliveryId)).toEqual([
      'd-B',
    ]);
    await first.adapter.disconnect();
    // Settling d-B this tick is not enough: the dropped d-A must also be gone
    // from the persisted ledger, or a restart would re-drive it. Neither entry
    // remains, so the restart replays nothing and re-sends nothing.
    // この tick で d-B を確定させるだけでは足りない: 捨てた d-A も永続化した台帳から消えていなければならず、そうでないと
    // 再起動でまた再報告される。どちらのエントリも残っていないので、再起動は何も再報告せず、何も再送しない。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.receipts).toHaveLength(0);
    expect(second.fake.sent).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】孤立 receipt の再報告が「未登録」で拒否されたら、エントリを保持して再登録し、その後で再報告する。
  it('re-registers after an orphan receipt is refused as not registered', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    plane.enqueue([delivery('d-R', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(0);
    const registersBefore = plane.register.length;
    plane.setReceiptError(() =>
      Object.assign(new Error('not registered'), {
        status: 404,
        code: 'channel_not_found',
      }),
    );
    await adapter.tick();
    // The entry is kept and the generation reset; the next tick re-registers
    // first, then the re-driven receipt settles.
    // エントリは保持され世代はリセットされる。次の tick はまず再登録し、その後で再報告した receipt が確定する。
    plane.setReceiptError(undefined);
    await adapter.tick();
    expect(plane.register.length).toBeGreaterThan(registersBefore);
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual(['d-R']);
    await adapter.disconnect();
  });

  // 【補足】再起動後は、永続化したプロバイダーの結果（accepted）をそのまま再報告し、まとめて unknown にはしないことの確認。
  it('replays the persisted provider receipt on restart instead of settling unknown', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // The webhook accepted the segment and the receipt was persisted — only
    // the control plane's answer was lost.
    // Webhook はセグメントを受け入れ、receipt も永続化された — 失われたのはコントロールプレーンの応答だけ。
    first.plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.plane.enqueue([delivery('d-receipted', 1)]);
    await first.adapter.tick();
    expect(first.fake.sent).toHaveLength(1);
    expect(first.plane.receipts).toHaveLength(0);
    await first.adapter.disconnect();

    // The restart replays the committed accepted receipt verbatim, never a
    // blanket unknown, and never re-sends the segment.
    // 再起動はコミット済みの accepted の receipt をそのまま再報告し、一律の unknown にはせず、セグメントも再送しない。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.receipts).toHaveLength(1);
    expect(second.plane.receipts[0]!.deliveryId).toBe('d-receipted');
    expect(
      (second.plane.receipts[0]!.receipt as { outcome: string }).outcome,
    ).toBe('accepted');
    expect(second.fake.sent).toHaveLength(0);
    await second.adapter.disconnect();
  });

  // 【補足】キャッシュに Webhook が無い会話、プロトタイプのメンバー名（constructor）の会話は送らずに rejected にする。
  it('rejects a delivery whose conversation has no webhook without sending', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const noWebhook = delivery('d-nowebhook', 1);
    noWebhook.replyContext = {
      conversationId: 'conv-unknown',
      sessionWebhook: '',
      senderId: 'staff-1',
      robotCode: 'robot-app',
    };
    plane.enqueue([noWebhook]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    await adapter.disconnect();
  });

  it('rejects a delivery whose conversationId names a prototype member without sending (R3-1)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const proto = delivery('d-proto', 1);
    proto.replyContext = {
      conversationId: 'constructor',
      sessionWebhook: '',
      senderId: 'staff-1',
      robotCode: 'robot-app',
    };
    plane.enqueue([proto]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    await adapter.disconnect();
  });

  // 【補足】返信先の送信者が現在のポリシーで許可されていなければ送らない（rejected）。受信時ではなく送信時にも
  // ポリシーを確認するので、許可を取り消した相手には返信が届かない。
  it('refuses a reply whose sender the policy does not allow without sending', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const foreign = delivery('d-foreign', 1);
    foreign.replyContext = {
      conversationId: 'conv-1',
      sessionWebhook:
        'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
      senderId: 'mallory',
      robotCode: 'robot-app',
    };
    plane.enqueue([foreign]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    await adapter.disconnect();
  });

  // 【補足】複数セグメントの配信で accepted にならなかったセグメントがあれば、残りは送らない（順序が崩れた返信を避ける）。
  it('stops the rest of a multi-segment delivery after a non-accepted segment', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.setBehavior('definitive');
    plane.enqueue([delivery('d-multi', 3)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    await adapter.disconnect();
  });
});

// 【補足】レビュー指摘（R1-x など）で見つかった不具合の回帰テスト群。
describe('managed DingTalk adapter review fixes', () => {
  // 【補足】1 対 1 専用のポリシーでは、グループ会話のフレームを捨てる（ただし ACK はする）ことの確認。
  it('drops a group frame under the private-chat policy (R1-7)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // The drop is a policy decision, not an acceptance: no claim is staged, but
    // the frame is still acked — an unacked frame would be redelivered forever
    // and would also satisfy a bare "nothing was submitted" assertion.
    // 破棄はポリシーによる判断であり受付ではない: 取得は作らないが、フレームは ACK する — ACK しないフレームは
    // 永遠に再配信され、しかも「何も投入されなかった」という単純なアサーションも満たしてしまう。
    expect(
      fake.push(
        'msg-group',
        messageData({ msgId: 'msg-group', conversationType: '2' }),
      ),
    ).toBe(true);
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】409 channel_disconnected の拒否でも、イベントを保持したまま再登録して再投入することの確認。
  it('re-registers after a 409 channel_disconnected refusal, keeping the event (R1-1)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('disconnected'), {
        status: 409,
        code: 'channel_disconnected',
      }),
    );
    fake.push('msg-409', messageData({ msgId: 'msg-409' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    const registersBefore = plane.register.length;
    await adapter.tick();
    expect(plane.register.length).toBeGreaterThan(registersBefore);
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:msg-409',
    ]);
    await adapter.disconnect();
  });

  // 【補足】ACK 済みだがまだ投入していない受信（メモリ上の inbox）を、切断時に永続化して再起動後に投入することの確認。
  it('persists acked-but-unadmitted inbox messages on disconnect (R1-5)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.fake.push('msg-shutdown', messageData({ msgId: 'msg-shutdown' }));
    // No tick: the message is acked and parked in the in-memory inbox. （tick しない: メッセージは ACK 済みでメモリ上の inbox に置かれている）
    await first.adapter.disconnect();
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:msg-shutdown',
    ]);
    await second.adapter.disconnect();
  });

  // 【補足】再起動後のポリシーで許可を外された送信者の取得は、再投入せずに捨てることの確認（allowedUsers を空にして再起動）。
  it('drops a persisted claim whose sender the restarted policy revoked (R1-8)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.failNextSubmit(
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.fake.push('msg-rev', messageData({ msgId: 'msg-rev' }));
    await first.adapter.tick();
    expect(first.plane.submit).toHaveLength(0);
    await first.adapter.disconnect();

    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const second = new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd,
      config: { ...CONFIG, allowedUsers: [] },
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await second.connect();
    await second.tick();
    expect(plane.submit).toHaveLength(0);
    await second.disconnect();
  });

  // 【補足】停止中に保持していた取得が、メッセージ単位の判定（400）で捨てられたら停止を解除することの確認。
  it('lifts the stall when the held claim drops on a per-message verdict (R1-2)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('h1', messageData({ msgId: 'h1' }));
    fake.push('h2', messageData({ msgId: 'h2' }));
    await adapter.tick(); // h1 sacrificed, h2 held, admission stalled （h1 は犠牲、h2 は保持され、受信は停止）
    plane.setRefuseSubmit({ status: 400 });
    await adapter.tick(); // h2 drops on the per-message verdict, stall lifts （h2 はメッセージ単位の判定で捨てられ、停止は解除される）
    plane.setRefuseSubmit(undefined);
    fake.push('h3', messageData({ msgId: 'h3' }));
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:h3',
    ]);
    await adapter.disconnect();
  });

  // 【補足】停止中は、保持した取得（H）を、確定しない別の取得（X）より先に試す（probe）ことの確認。
  // X が先だと、X が毎回失敗するせいで H の様子見に永遠に到達しない。
  it('probes the held claim before an unheld claim that never settles (R1-3)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const lost = () => Object.assign(new Error('answer lost'), { status: 503 });
    plane.setSubmitErrorFor((id) => (id === 'dingtalk:X' ? lost() : undefined));
    fake.push('X', messageData({ msgId: 'X' }));
    await adapter.tick(); // X stays pending, unheld （X は pending のまま、保持はされていない）
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('A', messageData({ msgId: 'A' }));
    fake.push('H', messageData({ msgId: 'H' }));
    await adapter.tick(); // A sacrificed, H held, stalled; pending = [X, H] （A は犠牲、H は保持され停止。pending = [X, H]）
    plane.setRefuseSubmit(undefined);
    await adapter.tick(); // held-first probes H, whose success lifts the stall （保持分を優先して H を試し、その成功で停止が解除される）
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:H',
    ]);
    await adapter.disconnect();
  });

  // 【補足】終了時の inbox 書き出し（drain）が、上限（32 件）に達した取得テーブルから既存の永続化済み取得を
  // 追い出してはならないことの確認（新しい m33 のために古い m1 を捨てると、ACK 済みの m1 が失われる）。
  it('the shutdown drain never evicts an already-persisted claim (R2-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.setRefuseSubmit({ status: 503 });
    for (let i = 1; i <= 32; i += 1) {
      first.fake.push(`m${i}`, messageData({ msgId: `m${i}` }));
    }
    await first.adapter.tick(); // pending fills to the 32-claim cap （pending が 32 件の取得上限まで埋まる）
    first.fake.push('m33', messageData({ msgId: 'm33' })); // parks in the inbox （inbox に置かれる）
    await first.adapter.disconnect(); // bounded drain must not evict m1 （上限付きの書き出しで m1 を追い出してはならない）

    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.platformEventId)).toContain(
      'dingtalk:m1',
    );
    await second.adapter.disconnect();
  });

  // 【補足】JSON エスケープで膨らむ文字（制御文字 U+0001 は "\u0001" の 6 バイトになる）を含む本文は、
  // エスケープ後の長さで上限内に切り詰めることの確認（R3-2）。
  it('clamps escape-heavy text by its JSON-serialized length (R3-2)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // 32,000 U+0001 control chars are 32,000 raw bytes but ~192 KB once
    // JSON-escaped; the clamp must budget the escaped length, not the raw one.
    // U+0001 の制御文字 32,000 個は生のままなら 32,000 バイトだが、JSON エスケープすると約 192 KB になる。
    // 切り詰めは生の長さではなく、エスケープ後の長さで予算を取らねばならない。
    fake.push(
      'msg-esc',
      messageData({
        msgId: 'msg-esc',
        text: { content: '\u0001'.repeat(32_000) },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(text), 'utf8')).toBeLessThanOrEqual(
      64 * 1024,
    );
    expect(text.length).toBeLessThan(32_000);
    await adapter.disconnect();
  });

  // 【補足】文字数上限の境界がサロゲートペア（絵文字など UTF-16 で 2 単位の文字）の途中に当たっても、片割れ
  // （lone surrogate）だけを残さないことの確認。isWellFormed() は不正なサロゲートが無いかを調べる標準メソッド。
  it('does not admit a lone surrogate at the character-cap boundary (F1)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // 31,001 ASCII + 1,000 emoji: the reduced core char cap lands inside a
    // surrogate pair; the admitted text must stay well-formed and marked.
    // ASCII 31,001 文字 + 絵文字 1,000 個: 減らした本文の文字数上限がサロゲートペアの内側に当たる。投入される本文は
    // 正しい形のまま、切り詰めの印が付いていなければならない。
    fake.push(
      'msg-astral',
      messageData({
        msgId: 'msg-astral',
        text: { content: 'x'.repeat(31_001) + '😀'.repeat(1_000) },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.text.isWellFormed()).toBe(true);
    expect(
      plane.submit[0]!.text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】永続的な取得の枠（32 件）が空いているときだけ ACK することの確認（R4-1）。枠が無いのに ACK すると、
  // メモリにしか無いフレームはプロセス終了で失われ、プロバイダーも再配信しない。
  it('acks only when a durable claim slot exists (R4-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.setRefuseSubmit({ status: 503 });
    for (let i = 1; i <= 32; i += 1) {
      first.fake.push(`m${i}`, messageData({ msgId: `m${i}` }));
    }
    await first.adapter.tick(); // pending fills to the 32-claim cap （pending が 32 件の取得上限まで埋まる）
    // The 33rd frame has no durable claim slot: it must be left unacked for
    // provider redelivery, not acked and parked in memory to be discarded.
    // 33 番目のフレームには永続的な取得の枠が無い: ACK してメモリに置いて捨てるのではなく、未 ACK のまま
    // プロバイダーの再配信に任せなければならない。
    const accepted = first.fake.push('m33', messageData({ msgId: 'm33' }));
    expect(accepted).toBe(false);
    await first.adapter.disconnect();
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(
      second.plane.submit.map((event) => event.platformEventId),
    ).not.toContain('dingtalk:m33');
    await second.adapter.disconnect();
  });

  // 【補足】同じバッチ内で、先頭の配信の rejected の receipt 報告が失敗しても、後ろの配信の送信は続けることの確認（R5-3）。
  it('a refused rejection receipt does not abort the claimed batch (R5-3)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // d-targetless has no usable target (takes the rejection arm); d-behind is
    // sendable and sits behind it in the same claimed batch.
    // d-targetless には使える返信先が無い（拒否の分岐に入る）。d-behind は送信可能で、同じ取得バッチでその後ろにある。
    const targetless = delivery('d-targetless', 1);
    targetless.replyContext = {
      conversationId: '',
      sessionWebhook: '',
      senderId: 'staff-1',
      robotCode: 'robot-app',
    };
    plane.enqueue([targetless, delivery('d-behind', 1)]);
    plane.setReceiptError((id) =>
      id === 'd-targetless'
        ? Object.assign(new Error('refused'), { status: 500 })
        : undefined,
    );
    await adapter.tick();
    // The rejection receipt is refused, but the delivery behind it must still
    // send — the tick must not escape and settle the whole batch unknown.
    // 拒否の receipt は拒まれるが、その後ろの配信はそれでも送られねばならない — tick が例外で抜けて、バッチ全体を
    // unknown で確定させてはならない。
    expect(fake.sent.map((entry) => entry.text)).toEqual(['segment 0']);
    await adapter.disconnect();
  });

  // 【補足】停止に入る時点で、ACK 済みで inbox にある後続のフレームも永続化しておき、強制終了（hard restart）後に
  // 再投入できることの確認（R5-1）。
  it('persists the acked inbox backlog when the stall arms, so a hard restart re-drives it (R5-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    // Three frames are acked into the inbox before the stall arms. （停止に入る前に 3 フレームが ACK され inbox に入る）
    first.fake.push(
      'm1',
      messageData({ msgId: 'm1', text: { content: 'first' } }),
    );
    first.fake.push(
      'm2',
      messageData({ msgId: 'm2', text: { content: 'second' } }),
    );
    first.fake.push(
      'm3',
      messageData({ msgId: 'm3', text: { content: 'third' } }),
    );
    await first.adapter.tick();
    // m1 drops as the sacrifice, m2 holds and arms the stall. m3 was already
    // acked; it must be persisted as a claim even though admission is stalled.
    // m1 は犠牲として捨てられ、m2 は保持されて停止に入る。m3 は既に ACK 済みなので、受信が停止していても取得として永続化されねばならない。
    expect(first.plane.submitAttempts()).toBe(2);
    // Hard restart: no graceful disconnect, so drainInboxOnShutdown never runs
    // and the first adapter is abandoned mid-stall. A fresh process reads only
    // what was persisted to the state file — an in-memory inbox frame is lost.
    // 強制再起動: 正常な disconnect は無いので drainInboxOnShutdown は実行されず、1 つ目のアダプターは停止中のまま
    // 放置される。新しいプロセスは状態ファイルに永続化されたものしか読まない — メモリ上の inbox のフレームは失われる。
    const second = await connectedAdapter(cwd);
    second.plane.setRefuseSubmit(undefined);
    await second.adapter.tick();
    // The held claim and the acked backlog both re-drive from durable state. （保持した取得も ACK 済みの溜まった分も、永続的な状態から再投入される）
    expect(second.plane.submit.map((event) => event.text)).toEqual([
      'second',
      'third',
    ]);
    await second.adapter.disconnect();
  });

  // 【補足】未登録の拒否で inbox の書き出しが中断されても、ACK 済みの後続フレームを永続化することの確認（R5-1）。
  it('persists the acked inbox backlog when a registration refusal interrupts the drain (R5-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // msgA's admission is refused as not-registered (resets the generation);
    // msgB is already acked into the inbox behind it.
    // msgA の投入は未登録として拒否される（世代がリセットされる）。msgB はその後ろで既に ACK され inbox にある。
    first.plane.setSubmitErrorFor((id) =>
      id === 'dingtalk:msgA'
        ? Object.assign(new Error('not registered'), {
            status: 404,
            code: 'channel_not_found',
          })
        : undefined,
    );
    first.fake.push(
      'msgA',
      messageData({ msgId: 'msgA', text: { content: 'A' } }),
    );
    first.fake.push(
      'msgB',
      messageData({ msgId: 'msgB', text: { content: 'B' } }),
    );
    await first.adapter.tick();
    // Hard restart: no graceful disconnect. A fresh process reads only the
    // persisted state; an inbox frame left in memory is lost.
    // 強制再起動: 正常な disconnect は無い。新しいプロセスは永続化された状態だけを読み、メモリに残った inbox のフレームは失われる。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual(['A', 'B']);
    await second.adapter.disconnect();
  });

  // 【補足】再登録が失敗し続ける障害中は、新しいフレームを受け付けない（ACK しない）ことの確認（R5-1）。
  // 受け付けると、書き出しに到達しない inbox に ACK 済みのまま溜まって失われるため。
  it('refuses new frames during a re-registration outage so none is acked-and-lost (R5-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // A channel_not_found admission resets the generation. （channel_not_found の投入拒否で世代がリセットされる）
    first.plane.setSubmitErrorFor((id) =>
      id === 'dingtalk:trigger'
        ? Object.assign(new Error('not registered'), {
            status: 404,
            code: 'channel_not_found',
          })
        : undefined,
    );
    first.fake.push(
      'trigger',
      messageData({ msgId: 'trigger', text: { content: 'trigger' } }),
    );
    await first.adapter.tick();
    // Re-registration now keeps failing (control-plane recovery outage), so
    // ensureRegistered throws before drainInbox on every following tick.
    // 再登録はこれ以降失敗し続ける（コントロールプレーンの復旧中の障害）ので、以降の tick ではいずれも
    // ensureRegistered が drainInbox の前に例外を投げる。
    first.plane.controlPlane.register = async () => {
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    };
    // Frames arriving during the outage must be left unacked for provider
    // redelivery, not acked into an inbox the drain never reaches.
    // 障害中に届いたフレームは、書き出しが到達しない inbox に ACK して入れるのではなく、未 ACK のままプロバイダーの再配信に任せねばならない。
    expect(
      first.fake.push(
        'n1',
        messageData({ msgId: 'n1', text: { content: 'n1' } }),
      ),
    ).toBe(false);
    expect(
      first.fake.push(
        'n2',
        messageData({ msgId: 'n2', text: { content: 'n2' } }),
      ),
    ).toBe(false);
    expect(
      first.fake.push(
        'n3',
        messageData({ msgId: 'n3', text: { content: 'n3' } }),
      ),
    ).toBe(false);
    await first.adapter.tick().catch(() => {});
    await first.adapter.tick().catch(() => {});
    // Hard restart: the acked trigger survives; the refused frames are the
    // provider's to redeliver, not lost claims.
    // 強制再起動: ACK 済みの trigger は生き残る。拒否したフレームはプロバイダーが再配信するもので、失われた取得ではない。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual(['trigger']);
    await second.adapter.disconnect();
  });

  // 【補足】世代がリセットされる直前（drainInbox と pullOutbox の間）に ACK されたフレームも、その後の再登録失敗時に
  // 永続化されることの確認（R5-1）。claimDeliveries の差し替えでその隙間を作っている。
  it('persists a frame acked just before the generation reset when re-registration then fails (R5-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // The outbox claim reports the channel gone (resetting the generation), but
    // a frame is acked into the inbox after this tick's drain already ran — the
    // window between drainInbox and pullOutbox. It is acked while the generation
    // is still live, so the gate admits it; only the next tick's failed
    // re-registration can make it durable.
    // 送信キューの取得がチャンネル消失を報告する（世代をリセットする）が、この tick の書き出しが既に終わった後に
    // フレームが inbox に ACK される — drainInbox と pullOutbox の間の隙間。ACK の時点では世代はまだ有効なので
    // ゲートはそれを受け付ける。それを永続化できるのは、次の tick の失敗した再登録だけ。
    first.plane.controlPlane.claimDeliveries = async () => {
      first.fake.push(
        'race',
        messageData({ msgId: 'race', text: { content: 'race' } }),
      );
      throw Object.assign(new Error('channel gone'), {
        status: 404,
        code: 'channel_not_found',
      });
    };
    await first.adapter.tick();
    // Re-registration now keeps failing, so ensureRegistered throws before the
    // drain; the registration-failure path must persist the acked backlog.
    // 再登録はこれ以降失敗し続けるので、ensureRegistered が書き出しの前に例外を投げる。登録失敗の経路が、ACK 済みの溜まった分を永続化せねばならない。
    first.plane.controlPlane.register = async () => {
      throw Object.assign(new Error('HTTP 503'), { status: 503 });
    };
    await first.adapter.tick().catch(() => {});
    // Hard restart: the acked frame must survive, not be lost to the outage. （強制再起動: ACK 済みのフレームは障害で失われず、生き残らねばならない）
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual(['race']);
    await second.adapter.disconnect();
  });

  // 【補足】tick の途中で停止（disconnect）されたら、新しい配信を取得しないことの確認（R7-1）。
  // submitInbound を Promise のゲートで止めておき、その間に disconnect してから解放する、という手順で
  // 「tick の途中で停止が来た」状況を再現する。
  it('does not claim deliveries when a stop lands mid-tick (R7-1)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d-1', 1), delivery('d-2', 1)]);
    // Park the tick inside submitInbound so a stop can land mid-tick. （停止が tick の途中に来るよう、tick を submitInbound の中で止めておく）
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    const originalSubmit = plane.controlPlane.submitInbound.bind(
      plane.controlPlane,
    );
    plane.controlPlane.submitInbound = async (event) => {
      await submitGate;
      return originalSubmit(event);
    };
    let claimCalls = 0;
    const originalClaim = plane.controlPlane.claimDeliveries.bind(
      plane.controlPlane,
    );
    plane.controlPlane.claimDeliveries = async (limit) => {
      claimCalls += 1;
      return originalClaim(limit);
    };
    fake.push('m1', messageData({ msgId: 'm1' }));
    // 【補足】setImmediate を 1 回待つことで、tick が submitInbound の await に到達するまでイベントループを進める。
    const ticking = adapter.tick();
    await new Promise((resolve) => setImmediate(resolve));
    await adapter.disconnect(); // stop while the tick is parked （tick が止まっている間に停止する）
    releaseSubmit();
    await ticking;
    // The claim itself moves deliveries to sending server-side; a stopped tick
    // must not claim a batch it would abandon to settle unknown.
    // 取得そのものがサーバー側で配信を「送信中」に移す。停止した tick は、放棄して unknown で確定させることになるバッチを取得してはならない。
    expect(claimCalls).toBe(0);
    // The deliveries are still queued, re-claimable on the next start. （配信はまだキューにあり、次の起動で再取得できる）
    const leftover = await originalClaim(16);
    expect(leftover).toHaveLength(2);
  });

  // 【補足】状態ディレクトリのロックが奪われた（compromised = 別プロセスが所有者になった）後は、状態ファイルを
  // 書かないことの確認（R7-2）。書くと 2 つのプロセスが同じ状態を上書きし合って壊れる。
  it('stops persisting after the state lock is compromised (R7-2)', async () => {
    const cwd = tempCwd();
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    let compromise!: () => void;
    const deps: ManagedDingtalkAdapterDeps = {
      ...fake.deps,
      lock: async (_directory, onCompromised) => {
        compromise = onCompromised;
        return async () => {};
      },
    };
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps,
      pollLoop: false,
    });
    await adapter.connect();
    const store = (
      adapter as unknown as { store: { save: (state: unknown) => void } }
    ).store;
    const saveSpy = vi.spyOn(store, 'save');
    // Park the tick inside submitInbound so its post-answer persist lands after
    // the compromise — the in-flight tick, not a shutdown drain, is the writer
    // the ownership guard must silence.
    // 投入の応答後の永続化がロック喪失の後に来るよう、tick を submitInbound の中で止めておく — 所有権の確認で黙らせる
    // べき書き手は、終了時の書き出しではなく実行中の tick である。
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    const originalSubmit = plane.controlPlane.submitInbound.bind(
      plane.controlPlane,
    );
    plane.controlPlane.submitInbound = async (event) => {
      await submitGate;
      return originalSubmit(event);
    };
    fake.push('m1', messageData({ msgId: 'm1' }));
    const ticking = adapter.tick();
    await new Promise((resolve) => setImmediate(resolve));
    saveSpy.mockClear();
    compromise(); // a second owner won the state directory mid-tick （tick の途中で、2 番目の所有者が状態ディレクトリを奪った）
    releaseSubmit();
    await ticking;
    expect(saveSpy).not.toHaveBeenCalled();
  });

  // 【補足】受け付けた時点でフレームを永続化するので、次の tick の前に強制終了しても失われないことの確認（R8-1）。
  it('persists the frame at acceptance so a hard kill before the next tick does not lose it (R8-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.fake.push(
      'm1',
      messageData({ msgId: 'm1', text: { content: 'hello' } }),
    );
    // Hard-kill shape: no tick and no disconnect on the first adapter. A fresh
    // process reads only the persisted state file; an in-memory inbox frame is
    // lost because the provider was already told SUCCESS and never redelivers.
    // 強制終了の形: 1 つ目のアダプターは tick も disconnect もしない。新しいプロセスは永続化した状態ファイルしか読まず、
    // メモリ上の inbox のフレームは失われる。プロバイダーには既に SUCCESS を返しているので再配信もされないため。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual(['hello']);
    await second.adapter.disconnect();
  });

  // 【補足】connect() の登録待ちの間にロックを失ったら、connect() を reject することの確認（R9-1）。
  it('rejects connect when the lock is compromised during registration (R9-1)', async () => {
    const cwd = tempCwd();
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    let compromise!: () => void;
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => {
      releaseRegister = resolve;
    });
    const originalRegister = plane.controlPlane.register.bind(
      plane.controlPlane,
    );
    plane.controlPlane.register = async (request) => {
      await registerGate;
      return originalRegister(request);
    };
    const deps: ManagedDingtalkAdapterDeps = {
      ...fake.deps,
      lock: async (_directory, onCompromised) => {
        compromise = onCompromised;
        return async () => {};
      },
    };
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps,
      pollLoop: false,
    });
    const connecting = adapter.connect();
    await new Promise((resolve) => setImmediate(resolve));
    compromise(); // lock lost while connect() awaits register （connect() が register を待つ間にロックを失う）
    releaseRegister();
    // The CLI treats a resolved connect() as a healthy start; a compromised
    // adapter must reject so a supervisor can restart it, not park deaf.
    // CLI は resolve した connect() を正常起動とみなす。ロックを失ったアダプターは、何も受信しないまま居座るのではなく、
    // 監視役（supervisor）が再起動できるよう reject しなければならない。
    await expect(connecting).rejects.toThrow('stopped during connection');
  });

  // 【補足】取得が pending（未投入）の間に同じフレームが再配信されても、二重に積まないことの確認（R10-3）。
  it('a frame redelivered while its claim is pending is not staged twice (R10-3)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('m1', messageData({ msgId: 'm1' }));
    // The claim is staged (pending) but not yet submitted — no tick has run. （取得は pending に積まれたが、まだ投入されていない — tick は実行していない）
    const state = (adapter as unknown as { state: { pending: unknown[] } })
      .state;
    expect(state.pending).toHaveLength(1);
    // The provider redelivers the same frame (its admission answer was lost). （プロバイダーが同じフレームを再配信する（受付の応答が失われたため））
    fake.push('m1', messageData({ msgId: 'm1' }));
    expect(state.pending).toHaveLength(1); // not staged a second time （二重には積まれない）
    await adapter.tick();
    expect(plane.submit).toHaveLength(1); // submitted exactly once （ちょうど 1 回だけ投入される）
    await adapter.disconnect();
  });

  // 【補足】取得の保存に失敗したら、メモリ上の取得も巻き戻し（rollback）、LATER で ACK して再配信させることの確認（R11-1）。
  // 巻き戻さないと、再配信時に「既に取得済み」と判定して SUCCESS を返し、永続化されていないのに受付済み扱いになる。
  it('a failed claim save leaves no in-memory claim, so redelivery re-stages instead of acking SUCCESS (R11-1)', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // Seed the conversation's webhook and settle the seed claim, so the probe
    // frame below passes the reply-target gate (R1-32) against the cached
    // webhook without committing one of its own.
    // 会話の Webhook を先に登録し、その種（seed）の取得を確定させておく。そうすれば下の確認用フレームは、自前の Webhook を
    // 確定させずに、キャッシュした Webhook で返信先のゲート（R1-32）を通過する。
    first.fake.push('seed', messageData({ msgId: 'seed' }));
    await first.adapter.tick();
    const store = (
      first.adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store;
    // The webhook-less probe frame hits the recency-refresh persist first
    // (claim table empty), then the claim-write persist (claim table non-empty).
    // Fail only the claim write so the rollback under test is actually reached
    // (#17173 R4-1).
    // Webhook 無しの確認用フレームは、まず「最近使った」時刻の更新の永続化（取得テーブルは空）に当たり、次に取得の書き込みの
    // 永続化（取得テーブルは空でない）に当たる。取得の書き込みだけを失敗させ、検証対象の巻き戻しに実際に到達させる（#17173 R4-1）。
    const realSave = store.save.bind(store);
    const saveSpy = vi
      .spyOn(store, 'save')
      .mockImplementation((state: unknown) => {
        if ((state as { pending: unknown[] }).pending.length > 0) {
          throw new Error('disk full');
        }
        realSave(state);
      });
    const frame = messageData({ msgId: 'm1', sessionWebhook: '' });
    // The claim write fails: ack LATER, and no claim may remain in memory. （取得の書き込みが失敗する: LATER で ACK し、メモリに取得が残ってはならない）
    expect(first.fake.push('m1', frame)).toBe(false);
    // The rollback must have cleared the in-memory claim table; without it the
    // leftover claim survives the failed save (#17173 R4-1).
    // 巻き戻しがメモリ上の取得テーブルを空にしていなければならない。それが無いと、保存に失敗しても取得が残ってしまう（#17173 R4-1）。
    const stateAfterFail = (
      first.adapter as unknown as { state: { pending: unknown[] } }
    ).state;
    expect(stateAfterFail.pending).toHaveLength(0);
    // Redelivery while the save still fails must also be LATER, never SUCCESS. （保存がまだ失敗している間の再配信も、SUCCESS ではなく LATER でなければならない）
    expect(first.fake.push('m1', frame)).toBe(false);
    saveSpy.mockRestore();
    // The save succeeds now: the redelivery is staged durably and acked. （今度は保存が成功する: 再配信は永続的に積まれ ACK される）
    expect(first.fake.push('m1', frame)).toBe(true);
    // A fresh process on the same cwd re-drives the durable claim. （同じ cwd の新しいプロセスが永続的な取得を再投入する）
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual([
      'hello agent',
    ]);
    await second.adapter.disconnect();
    await first.adapter.disconnect();
  });
});

// 【補足】Webhook キャッシュの信頼性（#17173 round 5）: 送信で確定的に拒否された Webhook はキャッシュから外し、
// 受付時の返信先判定でもう信用しないことの検証群。
describe('managed DingTalk webhook cache authority (#17173 round 5)', () => {
  it('a definitively refused webhook is evicted so admission stops trusting it', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.push('seed', messageData({ msgId: 'seed' }));
    await adapter.tick();
    fake.setBehavior('definitive');
    plane.enqueue([delivery('d-evict', 1)]);
    await adapter.tick();
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    // The dead target is gone from the persisted cache the gate trusts, and
    // the eviction itself is visible (R1-1).
    // 死んだ返信先は、ゲートが信用する永続化したキャッシュから消え、追い出し自体もログで見える（R1-1）。
    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(Object.hasOwn(persisted.webhooks, 'conv-1')).toBe(false);
    expect(
      lines.some(
        (line) =>
          line.includes('evicted the cached webhook') &&
          line.includes('conv-1'),
      ),
    ).toBe(true);
    // A webhook-less frame can no longer be admitted against the dead target;
    // the acked drop is logged once for the burst, never the webhook (R1-1).
    // Webhook 無しのフレームは、もう死んだ返信先で投入できない。ACK した上での破棄は、連続した分について 1 回だけ
    // ログに出し、Webhook そのものは決して出さない（R1-1）。
    fake.push('after', messageData({ msgId: 'after', sessionWebhook: '' }));
    fake.push('after-2', messageData({ msgId: 'after-2', sessionWebhook: '' }));
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:seed',
    ]);
    const gateDrops = lines.filter(
      (line) =>
        line.includes('no sessionWebhook and none cached') &&
        line.includes('conv-1'),
    );
    expect(gateDrops).toHaveLength(1);
    expect(gateDrops[0]).toContain('after');
    expect(lines.join('\n')).not.toContain('session=abc');
    // A fresh webhook re-commits the conversation. （新しい Webhook で会話が再び確定する）
    fake.push(
      'recommit',
      messageData({
        msgId: 'recommit',
        sessionWebhook:
          'https://oapi.dingtalk.com/robot/sendBySession?session=fresh',
      }),
    );
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:seed',
      'dingtalk:recommit',
    ]);
    await adapter.disconnect();
  });

  // 【補足】一時的な送信失敗（unknown）ではキャッシュした Webhook を消さないことの確認（まだ有効かもしれないため）。
  it('a transient webhook failure keeps the cached webhook', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('seed', messageData({ msgId: 'seed' }));
    await adapter.tick();
    fake.setBehavior('transient');
    plane.enqueue([delivery('d-keep', 1)]);
    await adapter.tick();
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'unknown',
    );
    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(Object.hasOwn(persisted.webhooks, 'conv-1')).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】送信中に新しい Webhook が確定した場合、古い Webhook での確定的拒否が新しいエントリを消さないことの確認。
  it('a fresher webhook committed mid-send survives a definitive refusal', async () => {
    const hooks: { beforeSend?: () => void } = {};
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), hooks);
    fake.push('seed', messageData({ msgId: 'seed' }));
    await adapter.tick();
    const fresh = 'https://oapi.dingtalk.com/robot/sendBySession?session=fresh';
    // A new frame commits a fresher webhook while the send is in flight; the
    // refusal below used the OLD webhook, so the fresh entry must stay.
    // 送信中に新しいフレームがより新しい Webhook を確定させる。下の拒否は「古い」Webhook を使ったものなので、新しいエントリは残らねばならない。
    hooks.beforeSend = () => {
      fake.push('mid', messageData({ msgId: 'mid', sessionWebhook: fresh }));
    };
    fake.setBehavior('definitive');
    plane.enqueue([delivery('d-mid', 1)]);
    await adapter.tick();
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(persisted.webhooks['conv-1']).toBe(fresh);
    await adapter.disconnect();
  });
});

// 【補足】受付まわりの診断ログ（#17173 R10/R12）の検証群。障害中にログが洪水にならないよう「障害 1 回につき 1 行」
// （ラッチ）で出し、回復後は再び出せる状態に戻す（re-arm）ことを確認する。
describe('managed DingTalk admission diagnostics (#17173 R10/R12)', () => {
  // 【補足】停止中で取得の枠が無いために拒否したフレームのログは、障害 1 回につき 1 行。回復後の次の障害でまた 1 行出る。
  it('the no-claim-slot refusal logs once per outage and re-arms on recovery', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    const noSlot = () =>
      lines.filter((line) => line.includes('no durable claim slot'));
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('f1', messageData({ msgId: 'f1' }));
    fake.push('f2', messageData({ msgId: 'f2' }));
    await adapter.tick();
    // f1 paid the first-occurrence drop; f2 is held and the stall engaged. （f1 は初回の破棄を払い、f2 は保持され停止が働いている）
    expect(fake.push('f3', messageData({ msgId: 'f3' }))).toBe(false);
    expect(fake.push('f4', messageData({ msgId: 'f4' }))).toBe(false);
    expect(noSlot()).toHaveLength(1);
    // The held probe converges and the stall lifts; the next accepted frame
    // re-arms the line for a future outage.
    // 保持分の様子見が収束して停止が解除される。次に受け付けたフレームが、将来の障害に備えてログ行を再び出せる状態に戻す。
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    expect(fake.push('f3', messageData({ msgId: 'f3' }))).toBe(true);
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('f5', messageData({ msgId: 'f5' }));
    await adapter.tick();
    expect(fake.push('f6', messageData({ msgId: 'f6' }))).toBe(false);
    expect(noSlot()).toHaveLength(2);
    await adapter.disconnect();
  });

  // 【補足】再接続（disconnect → connect）でもログのラッチがリセットされることの確認。
  it('a reconnect re-arms the no-claim-slot line', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    const noSlot = () =>
      lines.filter((line) => line.includes('no durable claim slot'));
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('f1', messageData({ msgId: 'f1' }));
    fake.push('f2', messageData({ msgId: 'f2' }));
    await adapter.tick();
    expect(fake.push('f3', messageData({ msgId: 'f3' }))).toBe(false);
    expect(noSlot()).toHaveLength(1);
    await adapter.disconnect();
    await adapter.connect();
    // The persisted held claim re-arms the stall on connect; the outage line
    // must be armed again too, not inherited latched from the last session.
    // 永続化した保持中の取得が connect 時に停止を再設定する。障害のログ行も、前回のセッションからラッチされたまま
    // 引き継ぐのではなく、再び出せる状態にならねばならない。
    expect(fake.push('f4', messageData({ msgId: 'f4' }))).toBe(false);
    expect(noSlot()).toHaveLength(2);
    await adapter.disconnect();
  });

  // 【補足】テキスト以外のフレームや必須項目の欠けたフレームを捨てたとき、理由が分かるログが出ることの確認。
  it('a non-text drop leaves a visible log line', async () => {
    const lines: string[] = [];
    const { adapter, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    expect(
      fake.push('pic', messageData({ msgId: 'pic', msgtype: 'picture' })),
    ).toBe(true);
    await adapter.tick();
    // The common trigger — a non-text frame carrying both ids — must be
    // diagnosed as non-text, not as a malformed frame (R1-4).
    // よくある原因 — 両方の ID を持つテキスト以外のフレーム — は、壊れたフレームではなくテキスト以外として診断されねばならない（R1-4）。
    const picLine = lines.find((line) => line.includes('pic'));
    expect(picLine).toContain('not a text frame');
    expect(picLine).toContain('picture');
    expect(picLine).not.toContain('conversationId');
    // A genuinely missing field names that field instead. （本当に項目が欠けている場合は、その項目名を示す）
    expect(
      fake.push(
        'nosender',
        messageData({ msgId: 'nosender', senderStaffId: '', senderId: '' }),
      ),
    ).toBe(true);
    await adapter.tick();
    const noSenderLine = lines.find((line) => line.includes('nosender'));
    expect(noSenderLine).toContain('missing senderId');
    expect(noSenderLine).not.toContain('not a text frame');
    await adapter.disconnect();
  });

  // 【補足】pollInterval（ポーリング間隔）の設定値が不正で既定値（2000ms）に置き換えたときだけログで知らせ、
  // 正しい値（数値・数値文字列）なら何も出さないことの確認。
  it('a rewritten pollInterval is announced; a valid one is silent', () => {
    const lines: string[] = [];
    const fake = fakeDeps({ log: (line) => lines.push(line) });
    const plane = fakeControlPlane();
    const make = (pollInterval: unknown) =>
      new ManagedDingtalkAdapter({
        name: 'ding-1',
        cwd: tempCwd(),
        config: { ...CONFIG, pollInterval },
        controlPlane: plane.controlPlane,
        deps: fake.deps,
        pollLoop: false,
      });
    const rewritten = make('fast');
    expect(rewritten.settings.pollInterval).toBe(2_000);
    expect(rewritten.settings.pollIntervalRewritten).toBe(true);
    const announced = lines.filter((line) => line.includes('pollInterval'));
    expect(announced).toHaveLength(1);
    // The message must state the bounds the clamp actually enforces: the
    // production line derives them from the shared constants, so moving a
    // bound moves the message and reds this pin (R1-3).
    // メッセージは、範囲の制限（clamp）が実際に強制する境界を示さねばならない: 本番の行は共通の定数から境界を
    // 導くので、境界を動かすとメッセージも動いてこの固定が失敗する（R1-3）。
    expect(announced[0]).toContain('[250, 2147483647]');
    lines.length = 0;
    expect(make(500).settings.pollInterval).toBe(500);
    expect(make(500).settings.pollIntervalRewritten).toBe(false);
    expect(make('2000').settings.pollInterval).toBe(2_000);
    expect(make('2000').settings.pollIntervalRewritten).toBe(false);
    expect(lines).toHaveLength(0);
  });

  // 【補足】取得の保存失敗はログに出る（黙って失敗しない）こと、ストアの障害中は再配信のたびではなく 1 回だけ出ることの確認。
  it('a failed claim save is logged, not silent', async () => {
    const lines: string[] = [];
    const { adapter, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.push('seed', messageData({ msgId: 'seed' }));
    await adapter.tick();
    const store = (
      adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store;
    const realSave = store.save.bind(store);
    let failing = true;
    const saveSpy = vi
      .spyOn(store, 'save')
      .mockImplementation((state: unknown) => {
        if (failing) throw new Error('disk full');
        realSave(state);
      });
    const acceptFailures = () =>
      lines.filter((line) => line.includes('could not durably accept'));
    expect(fake.push('m1', messageData({ msgId: 'm1' }))).toBe(false);
    expect(acceptFailures()).toHaveLength(1);
    expect(acceptFailures()[0]).toContain('m1');
    // A persistent store outage redelivers every frame; the line is latched
    // to one per episode, not one per redelivery (R1-2).
    // ストアの障害が続くとすべてのフレームが再配信される。ログ行は再配信ごとではなく、障害 1 回につき 1 回にラッチされる（R1-2）。
    expect(fake.push('m2', messageData({ msgId: 'm2' }))).toBe(false);
    expect(acceptFailures()).toHaveLength(1);
    // Recovery re-arms the line: an accepted frame clears the latch, so the
    // next outage episode logs again.
    // 回復でログ行が再び出せる状態に戻る: 受け付けたフレームがラッチを解除するので、次の障害ではまたログが出る。
    failing = false;
    expect(fake.push('m3', messageData({ msgId: 'm3' }))).toBe(true);
    failing = true;
    expect(fake.push('m4', messageData({ msgId: 'm4' }))).toBe(false);
    expect(acceptFailures()).toHaveLength(2);
    saveSpy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】送信台帳のエントリは Webhook 送信の「前」に永続化されていることの確認（R4）。beforeSend の時点で
  // 状態ファイルを読み、エントリが既にあることを見る。これが無いと送信直後のクラッシュで二重送信が起きうる。
  it('the outbound ledger entry is durable before the webhook send (R4)', async () => {
    const hooks: { beforeSend?: () => void } = {};
    const { adapter, plane } = await connectedAdapter(tempCwd(), hooks);
    let ledgerAtSend: Array<{ deliveryId: string; ordinal: number }> = [];
    hooks.beforeSend = () => {
      ledgerAtSend = JSON.parse(
        readFileSync(adapter.stateFile, 'utf8'),
      ).outbound;
    };
    plane.enqueue([delivery('d-pre', 1)]);
    await adapter.tick();
    expect(ledgerAtSend).toEqual([
      expect.objectContaining({ deliveryId: 'd-pre', ordinal: 0 }),
    ]);
    await adapter.disconnect();
  });
});

// 【補足】ライフサイクル（起動・ポーリング・停止）の固定テスト群（#17173 R2-7/R2-9/R4）。
describe('managed DingTalk lifecycle pins (#17173 R2-7/R2-9/R4)', () => {
  // 【補足】pollLoop を省略すると自動でポーリングすることの確認。vi.waitFor で条件が満たされるまで待つ。
  it('polls by default when the caller omits pollLoop (R2-7)', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    // The production CLI caller omits pollLoop; the adapter must drive its
    // own tick instead of waiting for a manual one.
    // 本番の CLI の呼び出し側は pollLoop を省略する。アダプターは手動の tick を待つのではなく、自分で tick を回さねばならない。
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
    });
    await adapter.connect();
    fake.push('auto', messageData({ msgId: 'auto' }));
    await vi.waitFor(
      () => {
        expect(plane.submit.map((event) => event.platformEventId)).toEqual([
          'dingtalk:auto',
        ]);
      },
      { timeout: 5_000 },
    );
    await adapter.disconnect();
  }, 10_000);

  // 【補足】ポーリング間隔が非常に長くても、停止時に待機（delay）を AbortSignal で中断して即座に終了できることの確認。
  it('stop() aborts the in-flight poll delay so a large interval cannot hang shutdown (R2-9)', async () => {
    vi.useFakeTimers();
    try {
      const plane = fakeControlPlane();
      const fake = fakeDeps();
      const adapter = new ManagedDingtalkAdapter({
        name: 'ding-1',
        cwd: tempCwd(),
        config: { ...CONFIG, pollInterval: 2_147_483_647 },
        controlPlane: plane.controlPlane,
        deps: fake.deps,
      });
      await adapter.connect();
      // Let the loop's first tick finish so it is actually parked in the
      // poll delay; a disconnect that lands before the first tick completes
      // would exit the loop without ever exercising the abort.
      // ループの最初の tick を終わらせ、実際にポーリングの待機で止まった状態にする。最初の tick が終わる前に disconnect が
      // 来ると、中断の処理を一度も通らずにループを抜けてしまう。
      await vi.advanceTimersByTimeAsync(0);
      // The loop is parked in a ~24.8-day delay; without the abort in stop()
      // this disconnect never resolves and the test times out.
      // ループは約 24.8 日の待機で止まっている。stop() での中断が無いと、この disconnect は永遠に resolve せずテストがタイムアウトする。
      await adapter.disconnect();
      expect(plane.disconnectCalls()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  }, 10_000);

  // 【補足】disconnect() でコントロールプレーンの接続も閉じることの確認。
  it('disconnect() closes the control plane (R4)', async () => {
    const { adapter, plane } = await connectedAdapter();
    expect(plane.disconnectCalls()).toBe(0);
    await adapter.disconnect();
    expect(plane.disconnectCalls()).toBe(1);
  });
});

// 【補足】設定値の検証（#17173 R2-11）の固定テスト群。
describe('managed DingTalk settings pins (#17173 R2-11)', () => {
  // 【補足】資格情報に改行・制御文字・NUL が含まれる、空・空白のみの場合は例外にし、前後の空白はトリムして受け入れることの確認。
  it('rejects credentials with whitespace edges or embedded control characters', () => {
    const base = { clientId: 'robot-app', clientSecret: 'secret' };
    expect(() =>
      dingtalkSettings({ ...base, clientId: 'robot-app\n' }),
    ).toThrow(/clientId/);
    expect(() =>
      dingtalkSettings({ ...base, clientSecret: 'sec\rret' }),
    ).toThrow(/clientSecret/);
    expect(() =>
      dingtalkSettings({ ...base, clientSecret: 'sec\0ret' }),
    ).toThrow(/clientSecret/);
    expect(() => dingtalkSettings({ ...base, clientId: '   ' })).toThrow(
      /clientId/,
    );
    expect(() => dingtalkSettings({ ...base, clientSecret: '' })).toThrow(
      /clientSecret/,
    );
    const ok = dingtalkSettings(base);
    expect(ok.clientId).toBe('robot-app');
    expect(ok.clientSecret).toBe('secret');
    // Copy-paste surrounding spaces are trimmed, not rejected. （コピー＆ペーストで付いた前後の空白は拒否せず取り除く）
    expect(
      dingtalkSettings({ ...base, clientId: ' robot-app ' }).clientId,
    ).toBe('robot-app');
  });

  // 【補足】マネージド経路では privatePolicy 'pairing' を未対応として例外にし、黙って別のポリシーに置き換えないことの確認。
  it('refuses privatePolicy pairing instead of silently coercing it', () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    expect(
      () =>
        new ManagedDingtalkAdapter({
          name: 'ding-1',
          cwd: tempCwd(),
          config: { ...CONFIG, privatePolicy: 'pairing' },
          controlPlane: plane.controlPlane,
          deps: fake.deps,
          pollLoop: false,
        }),
    ).toThrow(/pairing/);
  });
});

// 【補足】状態の永続化（save）が失敗した場合の安全策（#17173 R10）の検証群。store.save をスパイして、特定の書き込みだけを
// 失敗させ、メモリ・ディスク・ログ・送信の各状態が安全側に保たれることを確認する。
// storeOf / stateOf は private なフィールドを `as unknown as` で覗くためのヘルパー。
describe('managed DingTalk persist-failure guards (#17173 R10)', () => {
  type StoreLike = {
    save: (s: unknown) => void;
    directory: string;
  };
  const storeOf = (adapter: ManagedDingtalkAdapter): StoreLike =>
    (adapter as unknown as { store: StoreLike }).store;
  const stateOf = (
    adapter: ManagedDingtalkAdapter,
  ): { pending: unknown[]; outbound: unknown[] } =>
    (
      adapter as unknown as {
        state: { pending: unknown[]; outbound: unknown[] };
      }
    ).state;

  // 【補足】投入成功後の確定の書き込みが失敗したら、取得をメモリにもディスクにも残し、次の tick で再投入して
  // （サーバーは冪等に replayed を返す）確定させることの確認。
  it('a failed settle persist rolls back so the claim re-drives into the replayed answer', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.push('m1', messageData({ msgId: 'm1' }));
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    let failSettle = false;
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      if (failSettle && (state as { pending: unknown[] }).pending.length === 0)
        throw new Error('disk full');
      realSave(state);
    });
    failSettle = true;
    await adapter.tick();
    // The admission answer arrived but the settle write failed: the claim
    // must stay in memory AND on disk, not vanish from this process's
    // re-drive while disk still holds it.
    // 投入の応答は届いたが確定の書き込みが失敗した: 取得はメモリにも「かつ」ディスクにも残らねばならない。ディスクには
    // まだ残っているのに、このプロセスの再投入対象から消えてはならない。
    expect(stateOf(adapter).pending).toHaveLength(1);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).pending,
    ).toHaveLength(1);
    expect(
      lines.some((line) => line.includes('could not persist the admission')),
    ).toBe(true);
    failSettle = false;
    await adapter.tick();
    // The re-drive meets the idempotent replayed answer and settles. （再投入は冪等な replayed の応答に当たり、確定する）
    expect(plane.submitAttempts()).toBe(2);
    expect(stateOf(adapter).pending).toHaveLength(0);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】送信台帳の書き込みが失敗したら、送信（副作用）の前に諦めることの確認。台帳が無いまま送ると、
  // 再起動後に二重送信を防げないため。
  it('a failed ledger persist abandons the send before the side effect', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      if ((state as { outbound: unknown[] }).outbound.length > 0)
        throw new Error('disk full');
      realSave(state);
    });
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    // No ledger on disk means no send may happen: the entry is the
    // double-send guard, and the rollback must clear memory too.
    // ディスクに台帳が無いなら送信してはならない: そのエントリこそが二重送信の防止策であり、巻き戻しでメモリからも消さねばならない。
    expect(fake.sent).toHaveLength(0);
    expect(stateOf(adapter).outbound).toHaveLength(0);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).outbound,
    ).toHaveLength(0);
    expect(lines.some((line) => line.includes('outbound ledger'))).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】receipt の書き込みが失敗しても、結果はコントロールプレーンへ報告することの確認。
  it('a failed receipt persist still reports the outcome to the control plane', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const outbound = (state as { outbound: Array<{ receipt?: unknown }> })
        .outbound;
      if (outbound.some((entry) => entry.receipt)) throw new Error('disk full');
      realSave(state);
    });
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    // The send already happened: the server-side settle is the durable
    // record, so the outcome must still be reported.
    // 送信は既に行われた: サーバー側の確定が永続的な記録になるので、結果はやはり報告しなければならない。
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'accepted',
    );
    expect(
      lines.some((line) => line.includes('could not persist the receipt')),
    ).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】「保持」の書き込みが失敗しても、このプロセスのメモリ上では停止を維持することの確認。
  it('a failed hold persist keeps the stall armed in memory', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const pending = (state as { pending: Array<{ held?: boolean }> }).pending;
      if (pending.some((entry) => entry.held)) throw new Error('disk full');
      realSave(state);
    });
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('f1', messageData({ msgId: 'f1' }));
    fake.push('f2', messageData({ msgId: 'f2' }));
    await adapter.tick();
    // f1 paid the first-occurrence drop; f2's hold write failed but the
    // stall must still gate admission in this process.
    // f1 は初回の破棄を払った。f2 の保持の書き込みは失敗したが、このプロセスでは停止が受付を塞ぎ続けねばならない。
    expect(fake.push('f3', messageData({ msgId: 'f3' }))).toBe(false);
    expect(lines.some((line) => line.includes('held claim'))).toBe(true);
    expect(lines.some((line) => line.includes('tick failed'))).toBe(false);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】拒否による破棄の書き込みが失敗しても、tick 全体を例外で中断しないことの確認。
  it('a failed refusal-drop persist never aborts the tick', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.push('f1', messageData({ msgId: 'f1' }));
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    let failing = false;
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      if (failing) throw new Error('disk full');
      realSave(state);
    });
    plane.setRefuseSubmit({ status: 400 });
    failing = true;
    await adapter.tick();
    expect(stateOf(adapter).pending).toHaveLength(0);
    expect(lines.some((line) => line.includes('refused admission'))).toBe(true);
    expect(lines.some((line) => line.includes('tick failed'))).toBe(false);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】起動時の孤立エントリの削除の書き込みが失敗しても、残りの孤立エントリの報告を続けることの確認。
  // 状態ファイルに孤立エントリ 2 件を直接書いてから connect する。
  it('a failed orphan removal persist continues the remaining orphans', async () => {
    const lines: string[] = [];
    const plane = fakeControlPlane();
    const fake = fakeDeps({ log: (line) => lines.push(line) });
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    const store = storeOf(adapter);
    mkdirSync(store.directory, { recursive: true });
    store.save({
      version: 1,
      generation: 1,
      pending: [],
      outbound: [
        { deliveryId: 'o-1', ordinal: 0, messageId: 'm-1' },
        { deliveryId: 'o-2', ordinal: 0, messageId: 'm-2' },
      ],
      recent: [],
      webhooks: {},
    });
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      if ((state as { outbound: unknown[] }).outbound.length === 1)
        throw new Error('disk full');
      realSave(state);
    });
    await adapter.connect();
    // The first removal write fails; the second orphan must still be
    // reported, not abandoned with the escaped throw.
    // 最初の削除の書き込みが失敗する。2 番目の孤立エントリも、抜け出した例外で放棄されずに報告されねばならない。
    expect(plane.receipts.map((receipt) => receipt.deliveryId)).toEqual([
      'o-1',
      'o-2',
    ]);
    expect(lines.some((line) => line.includes('orphan removal'))).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】保持中の取得を外す確定の書き込みに、連続拒否数のリセット（instanceRefusals）も同時に含まれることの確認（R1-2）。
  // 別々の書き込みにすると、間でクラッシュしたときに「取得は消えたが連続数は残る」不整合が起きる。
  it('the settle write that removes a held claim carries the streak reset (R1-2)', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('f1', messageData({ msgId: 'f1' }));
    fake.push('f2', messageData({ msgId: 'f2' }));
    await adapter.tick(); // stall armed, f2 held, streak 2 （停止に入り、f2 は保持、連続数は 2）
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    const settleWrites: Array<{ pending: number; refusals?: number }> = [];
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as { pending: unknown[]; instanceRefusals?: number };
      if (s.pending.length === 0)
        settleWrites.push({
          pending: s.pending.length,
          refusals: s.instanceRefusals,
        });
      realSave(state);
    });
    plane.setRefuseSubmit(undefined);
    await adapter.tick(); // held probe admitted fresh （保持分の様子見が新規として投入される）
    // ONE write removes the claim AND carries the reset streak: a split
    // would let a crash leave disk with pending:[] and the stale streak,
    // so the first transient refusal after a restart would re-hold at once.
    // 「1 回の」書き込みで取得を外し、「かつ」リセットした連続数も含める: 分けると、クラッシュでディスクに pending:[] と
    // 古い連続数が残り、再起動後の最初の一時的な拒否で即座にまた保持してしまう。
    expect(settleWrites).toEqual([{ pending: 0, refusals: 0 }]);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】確定の書き込みが失敗したら、連続数と停止状態も含めて巻き戻すことの確認（R1-2）。
  it('a failed settle write rolls back the streak and the stall too (R1-2)', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('f1', messageData({ msgId: 'f1' }));
    fake.push('f2', messageData({ msgId: 'f2' }));
    await adapter.tick(); // stall armed, f2 held, streak 2 （停止に入り、f2 は保持、連続数は 2）
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    let failedOnce = false;
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as { pending: unknown[] };
      if (!failedOnce && s.pending.length === 0) {
        failedOnce = true;
        throw new Error('disk full');
      }
      realSave(state);
    });
    plane.setRefuseSubmit(undefined);
    await adapter.tick(); // the settle write fails （確定の書き込みが失敗する）
    // Everything the settle touched is rolled back: the claim stays held,
    // the streak stands, and the stall still gates admission.
    // 確定が触れたものはすべて巻き戻される: 取得は保持されたまま、連続数はそのまま、停止は引き続き受付を塞ぐ。
    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(persisted.pending).toHaveLength(1);
    expect(persisted.instanceRefusals).toBe(2);
    expect(stateOf(adapter).pending).toHaveLength(1);
    expect(fake.push('f3', messageData({ msgId: 'f3' }))).toBe(false);
    spy.mockRestore();
    await adapter.tick(); // re-drive converges and lifts the stall （再投入が収束して停止が解除される）
    expect(stateOf(adapter).pending).toHaveLength(0);
    expect(fake.push('f4', messageData({ msgId: 'f4' }))).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】確定の書き込み失敗のログは、障害 1 回につき 1 行（ラッチ）であることの確認（R1-1）。
  it('the settle-failure line is latched per outage episode (R1-1)', async () => {
    const lines: string[] = [];
    const { adapter, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.push('m1', messageData({ msgId: 'm1' }));
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    let failing = false;
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as { pending: unknown[] };
      if (failing && s.pending.length === 0) throw new Error('disk full');
      realSave(state);
    });
    const settleLines = () =>
      lines.filter((line) => line.includes('could not persist the admission'));
    failing = true;
    await adapter.tick();
    await adapter.tick(); // the rollback keeps m1 pending; it re-drives （巻き戻しで m1 は pending のまま残り、再投入される）
    expect(settleLines()).toHaveLength(1);
    failing = false;
    await adapter.tick(); // m1 settles; the latch clears （m1 が確定し、ラッチが解除される）
    fake.push('m2', messageData({ msgId: 'm2' }));
    failing = true;
    await adapter.tick(); // a second outage episode logs again （2 回目の障害ではまたログが出る）
    expect(settleLines()).toHaveLength(2);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】ポリシーによる破棄の書き込みが失敗しても、残りの取得の処理を続けることの確認（R1-4）。
  // 状態ファイルに「許可を外された送信者の取得」と「許可された送信者の取得」を直接書いてから起動する。
  it('a failed policy-drop persist continues with the remaining claims (R1-4)', async () => {
    const lines: string[] = [];
    const plane = fakeControlPlane();
    const fake = fakeDeps({ log: (line) => lines.push(line) });
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd: tempCwd(),
      config: CONFIG, // allowedUsers: ['staff-1'] （許可リストは staff-1 のみ）
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    const store = storeOf(adapter);
    mkdirSync(store.directory, { recursive: true });
    // 【補足】永続化される取得（pending の 1 件）の形を手で組み立てるヘルパー。event はコントロールプレーンへ投入する受信イベントそのもの。
    const claim = (msgId: string, sender: string) => ({
      eventId: `dingtalk:${msgId}`,
      event: {
        accountGeneration: 1,
        platformEventId: `dingtalk:${msgId}`,
        semanticRevision: 1,
        scope: {
          kind: 'chat_thread',
          senderId: null,
          chatId: 'conv-1',
          threadId: 'conv-1',
        },
        senderId: sender,
        chatId: 'conv-1',
        threadId: 'conv-1',
        subject: null,
        text: 'hello',
        attachments: [],
        replyContext: {
          conversationId: 'conv-1',
          sessionWebhook:
            'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
          senderId: sender,
          robotCode: 'robot-app',
        },
      },
    });
    store.save({
      version: 1,
      generation: 1,
      pending: [claim('revoked', 'intruder'), claim('kept', 'staff-1')],
      outbound: [],
      recent: [],
      webhooks: {
        'conv-1': 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
      },
    });
    const realSave = store.save.bind(store);
    let failedOnce = false;
    await adapter.connect();
    // Install after connect: the policy-drop write is the first write of the
    // tick, and connect's own initial persist must succeed.
    // connect の後で差し替える: ポリシー破棄の書き込みは tick の最初の書き込みで、connect 自身の最初の永続化は成功させねばならないため。
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('disk full');
      }
      realSave(state);
    });
    await adapter.tick();
    // The revoked claim drops in memory despite the failed write, and the
    // loop CONTINUES: the second claim still reaches the control plane.
    // 許可を外された取得は書き込みが失敗してもメモリ上では捨てられ、ループは「続行する」: 2 番目の取得はコントロールプレーンに届く。
    expect(stateOf(adapter).pending).toHaveLength(0);
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'dingtalk:kept',
    ]);
    expect(lines.some((line) => line.includes('policy drop'))).toBe(true);
    expect(lines.some((line) => line.includes('tick failed'))).toBe(false);
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】確定したセグメントを台帳から外す書き込みが失敗しても、取得したバッチの残りの処理を続けることの確認（R1-5）。
  it('a failed settled-segment removal persist continues the claimed batch (R1-5)', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    let failedOnce = false;
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as { outbound: unknown[] };
      // The first removal write shrinks outbound to empty; fail it once. （最初の削除の書き込みで outbound が空になる。それを 1 回だけ失敗させる）
      if (!failedOnce && s.outbound.length === 0) {
        failedOnce = true;
        throw new Error('disk full');
      }
      realSave(state);
    });
    plane.enqueue([delivery('d-1', 1), delivery('d-2', 1)]);
    await adapter.tick();
    // Both deliveries send and report; the failed removal must not abandon
    // the second delivery the control plane already moved to sending.
    // 両方の配信が送られ報告される。削除の失敗で、コントロールプレーンが既に「送信中」に移した 2 番目の配信を放棄してはならない。
    expect(fake.sent).toHaveLength(2);
    expect(plane.receipts.map((receipt) => receipt.deliveryId)).toEqual([
      'd-1',
      'd-2',
    ]);
    expect(lines.some((line) => line.includes('settled segment'))).toBe(true);
    expect(lines.some((line) => line.includes('tick failed'))).toBe(false);
    spy.mockRestore();
    await adapter.disconnect();
  });
});

// 【補足】インタラクティブカードでの返信（H5e, #17716）の検証群。設定に cardTemplateId があり、deps に sendCardSegment
// があるとき、返信はテキストではなくカードで送られる。仕組み:
// - 1 つの配信（deliveryId）に 1 枚のカード（識別子 outTrackId = managedCardOutTrackId(deliveryId)）を対応させる。
// - 最初のセグメントでカードを作成（create: true）し、以降のセグメントは本文を連結して全体で更新（create: false）する。
// - 進捗（連結した本文・mode）は状態ファイルの cards に保存し、再起動後も同じカードの更新を続ける。
// - 本文がカードの上限（MANAGED_CARD_CONTENT_LIMIT）を超えると、残りはテキスト送信に切り替える（mode: 'text'）。
describe('managed DingTalk card surfaces (H5e, #17716)', () => {
  type CardCall = {
    create: boolean;
    outTrackId: string;
    templateId: string;
    target: { chatId: string; isGroup: boolean };
    body: string;
  };
  type StoreLike = { save: (s: unknown) => void; file: string };
  const storeOf = (adapter: ManagedDingtalkAdapter): StoreLike =>
    (adapter as unknown as { store: StoreLike }).store;
  const fileOf = (adapter: ManagedDingtalkAdapter): string =>
    storeOf(adapter).file;
  const stateOf = (
    adapter: ManagedDingtalkAdapter,
  ): { outbound: unknown[]; cards?: Record<string, { mode: string }> } =>
    (
      adapter as unknown as {
        state: {
          outbound: unknown[];
          cards?: Record<string, { mode: string }>;
        };
      }
    ).state;
  const persistedOf = (adapter: ManagedDingtalkAdapter) =>
    JSON.parse(readFileSync(fileOf(adapter), 'utf8')) as {
      outbound: Array<{ receipt?: { outcome: string } }>;
      webhooks: Record<string, string>;
      cards?: Record<
        string,
        { outTrackId: string; body: string; mode: string }
      >;
    };

  // 【補足】sendCardSegment の代役。呼び出し内容を calls に記録し、setBehavior で確定的／一時的な失敗にできる。
  // `NonNullable<ManagedDingtalkAdapterDeps['sendCardSegment']>` は「省略可能なプロパティの型から undefined を除いた型」。
  function cardSink() {
    const calls: CardCall[] = [];
    let behavior: 'ok' | 'definitive' | 'transient' = 'ok';
    const sendCardSegment: NonNullable<
      ManagedDingtalkAdapterDeps['sendCardSegment']
    > = async (input) => {
      calls.push({
        create: input.create,
        outTrackId: input.outTrackId,
        templateId: input.templateId,
        target: input.target,
        body: input.body,
      });
      if (behavior !== 'ok') {
        const error = new Error(
          behavior === 'definitive' ? 'card refused' : 'card timeout',
        ) as DingtalkWebhookFailure;
        error.definitive = behavior === 'definitive';
        throw error;
      }
    };
    return {
      sendCardSegment,
      calls,
      setBehavior: (value: 'ok' | 'definitive' | 'transient') => {
        behavior = value;
      },
    };
  }

  const CARD_CONFIG = { ...CONFIG, cardTemplateId: 'tpl-1.schema' };

  // 【補足】セグメントの ordinal と本文を自由に指定できる配信を作る（delivery() は本文が固定）。
  function cardDelivery(
    deliveryId: string,
    segments: Array<{ ordinal: number; text: string }>,
  ): ManagedClaimedDelivery {
    return {
      deliveryId,
      replyContext: {
        conversationId: 'conv-1',
        sessionWebhook:
          'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
        senderId: 'staff-1',
        robotCode: 'robot-app',
      },
      segments: segments.map((segment) => ({
        ordinal: segment.ordinal,
        segmentId: `${deliveryId}:${segment.ordinal}`,
        text: segment.text,
      })),
    };
  }

  // 【補足】カード送信を有効にした接続済みアダプターを作るヘルパー。
  async function connectedCardAdapter(
    cwd = tempCwd(),
    config: Readonly<Record<string, unknown>> = CARD_CONFIG,
    hooks: { log?: (line: string) => void } = {},
  ) {
    const plane = fakeControlPlane();
    const fake = fakeDeps(hooks);
    const card = cardSink();
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-card',
      cwd,
      config,
      controlPlane: plane.controlPlane,
      deps: { ...fake.deps, sendCardSegment: card.sendCardSegment },
      pollLoop: false,
    });
    await adapter.connect();
    return { adapter, plane, fake, card };
  }

  // 【補足】A1: 1 セグメントの配信は 1 枚のカード作成になり、receipt の providerMessageId に outTrackId が入る。
  it('A1 renders a single-segment delivery as one card and receipts the outTrackId', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect(card.calls).toHaveLength(1);
    expect(card.calls[0]).toMatchObject({
      create: true,
      templateId: 'tpl-1.schema',
      target: { chatId: 'staff-1', isGroup: false },
      body: 'segment 0',
    });
    expect(card.calls[0]!.outTrackId).toBe(managedCardOutTrackId('d-1'));
    expect(plane.receipts).toHaveLength(1);
    expect(plane.receipts[0]!.receipt).toMatchObject({
      outcome: 'accepted',
      ordinal: 0,
      providerMessageId: managedCardOutTrackId('d-1'),
    });
    await adapter.disconnect();
  });

  // 【補足】A2/A4: 作成は 1 回だけで、後のセグメントは「それまでの本文 + 新しいセグメント」で更新する。
  it('A2/A4 creates once, edits per later segment, and the body concatenates back to the reply', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    plane.enqueue([delivery('d-1', 3)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect(card.calls.map((call) => call.create)).toEqual([true, false, false]);
    expect(card.calls.map((call) => call.body)).toEqual([
      'segment 0',
      'segment 0segment 1',
      'segment 0segment 1segment 2',
    ]);
    // The concatenation invariant: the final card body is the joined reply. （連結の不変条件: 最終的なカード本文は返信全体をつないだもの）
    expect(card.calls[2]!.body).toBe('segment 0segment 1segment 2');
    expect(
      plane.receipts.map(
        (entry) => (entry.receipt as { ordinal: number }).ordinal,
      ),
    ).toEqual([0, 1, 2]);
    expect(
      plane.receipts.every(
        (entry) =>
          (entry.receipt as { providerMessageId: string }).providerMessageId ===
          managedCardOutTrackId('d-1'),
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】A3: 同じ配信が複数回の取得に分かれて届いても、同じ outTrackId のカードに本文を積み上げる。
  it('A3 accumulates the body across claims under the same outTrackId', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: 'alpha' }])]);
    await adapter.tick();
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 1, text: 'beta' }])]);
    await adapter.tick();
    expect(card.calls.map((call) => call.create)).toEqual([true, false]);
    expect(card.calls[1]!.body).toBe('alphabeta');
    expect(
      card.calls.every(
        (call) => call.outTrackId === managedCardOutTrackId('d-1'),
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】A5: 最初のセグメントがカードの上限を超えるなら、カードは作らずテキストで送る。
  it('A5 sends an over-bound first segment as text and creates no card', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    const big = 'x'.repeat(MANAGED_CARD_CONTENT_LIMIT + 1);
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: big }])]);
    await adapter.tick();
    expect(card.calls).toHaveLength(0);
    expect(fake.sent.map((entry) => entry.text)).toEqual([big]);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'accepted',
    );
    await adapter.disconnect();
  });

  // 【補足】A6: 途中で上限を超えたら、残りをテキストに切り替え、mode 'text' を永続化する。
  it('A6 switches the tail to text on overflow and persists mode text', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    const seg0 = 'x'.repeat(MANAGED_CARD_CONTENT_LIMIT - 10);
    const seg1 = 'y'.repeat(20);
    const seg2 = 'z'.repeat(5);
    plane.enqueue([
      cardDelivery('d-1', [
        { ordinal: 0, text: seg0 },
        { ordinal: 1, text: seg1 },
        { ordinal: 2, text: seg2 },
      ]),
    ]);
    await adapter.tick();
    expect(card.calls).toHaveLength(1);
    expect(card.calls[0]!.body).toBe(seg0);
    expect(fake.sent.map((entry) => entry.text)).toEqual([seg1, seg2]);
    expect(persistedOf(adapter).cards?.['d-1']?.mode).toBe('text');
    // The text switch drops the dead accumulated body rather than re-serialising
    // it on every later persist (R3-1). Removing body:'' reds this.
    // テキストへの切り替えでは、もう使わない積み上げ本文を捨て、以降の永続化のたびに直列化し直さない（R3-1）。body:'' を消すとこれが失敗する。
    expect(persistedOf(adapter).cards?.['d-1']?.body).toBe('');
    expect(
      plane.receipts.map(
        (entry) => (entry.receipt as { ordinal: number }).ordinal,
      ),
    ).toEqual([0, 1, 2]);
    await adapter.disconnect();
  });

  // 【補足】A6b: ちょうど上限の長さはカードに収まる（境界値の確認）。
  it('A6b renders a first segment at exactly the card bound (deferred round-3)', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    const exact = 'x'.repeat(MANAGED_CARD_CONTENT_LIMIT);
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: exact }])]);
    await adapter.tick();
    // Exactly at the bound still fits (the check is > LIMIT, not >=). （ちょうど上限ならまだ収まる（判定は >= ではなく > LIMIT））
    expect(card.calls).toHaveLength(1);
    expect(card.calls[0]!.body).toBe(exact);
    expect(fake.sent).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】A7: 再起動後も、永続化した積み上げ本文と同じ outTrackId でカードの更新を続ける。
  it('A7 resumes the accumulated body and the same outTrackId after a restart', async () => {
    const cwd = tempCwd();
    const first = await connectedCardAdapter(cwd);
    first.plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: 'alpha' }])]);
    await first.adapter.tick();
    await first.adapter.disconnect();
    const second = await connectedCardAdapter(cwd);
    second.plane.enqueue([cardDelivery('d-1', [{ ordinal: 1, text: 'beta' }])]);
    await second.adapter.tick();
    expect(second.card.calls).toHaveLength(1);
    expect(second.card.calls[0]).toMatchObject({
      create: false,
      body: 'alphabeta',
      outTrackId: managedCardOutTrackId('d-1'),
    });
    await second.adapter.disconnect();
  });

  // 【補足】A8: カードの進捗が（LRU で）追い出されていたら、カードを作り直さず残りをテキストで送る（重複カードを避ける）。
  it('A8 sends the tail as text when the progress was evicted, never re-creating the card', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: 'alpha' }])]);
    await adapter.tick();
    // Simulate least-recently-touched eviction of the in-flight progress. （実行中の進捗が、最も長く触れられていないものとして追い出されたことを再現する）
    delete stateOf(adapter).cards?.['d-1'];
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 1, text: 'beta' }])]);
    await adapter.tick();
    expect(card.calls).toHaveLength(1);
    expect(fake.sent.map((entry) => entry.text)).toEqual(['beta']);
    await adapter.disconnect();
  });

  // 【補足】A9/A10: カードの確定的拒否は rejected、一時的失敗は unknown で報告し、どちらもカードを再送しない。
  it('A9 receipts a definitive card refusal rejected and never re-sends', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    card.setBehavior('definitive');
    plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    plane.enqueue([delivery('d-1', 2)]);
    await adapter.tick();
    expect(card.calls).toHaveLength(1);
    expect(fake.sent).toHaveLength(0);
    expect(plane.receipts).toHaveLength(0);
    expect(persistedOf(adapter).outbound[0]!.receipt?.outcome).toBe('rejected');
    plane.setReceiptError(undefined);
    await adapter.tick();
    // The orphan re-drive replays the persisted receipt, never a second card. （孤立エントリの再報告は永続化した receipt を再報告するだけで、2 枚目のカードは送らない）
    expect(card.calls).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'rejected',
    );
    await adapter.disconnect();
  });

  it('A10 receipts an ambiguous card failure unknown and never re-sends', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    card.setBehavior('transient');
    plane.enqueue([delivery('d-1', 2)]);
    await adapter.tick();
    expect(card.calls).toHaveLength(1);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'unknown',
    );
    // The send path itself prunes on unknown, read here before any second tick
    // or restart so the orphan re-drive's prune cannot mask it (R2-4).
    // unknown の場合は送信経路そのものが進捗を削除する。2 回目の tick や再起動の前にここで読むので、孤立エントリの再報告での削除がそれを覆い隠すことはない（R2-4）。
    expect(persistedOf(adapter).cards?.['d-1']).toBeUndefined();
    await adapter.tick();
    expect(card.calls).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】A11: 送信前の永続化に失敗したら、カードを呼ばずにその配信を諦め、メモリ上の台帳・カード進捗も残さない。
  it('A11 abandons the delivery when the pre-send persist fails, with no card call', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      if ((state as { outbound: unknown[] }).outbound.length > 0) {
        throw new Error('disk full');
      }
      realSave(state);
    });
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    expect(card.calls).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    expect(plane.receipts).toHaveLength(0);
    expect(stateOf(adapter).outbound).toHaveLength(0);
    expect(stateOf(adapter).cards).toBeUndefined();
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】A11b: 送信前の永続化の失敗で、カード進捗のマップは失敗前の状態に巻き戻る（他の配信 d-1 の進捗は無傷）。
  it('A11b rolls back to the prior card map when a pre-send persist fails', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    expect(persistedOf(adapter).cards?.['d-1']).toBeDefined();
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as { outbound: Array<{ deliveryId: string }> };
      if (s.outbound.some((entry) => entry.deliveryId === 'd-2')) {
        throw new Error('disk full');
      }
      realSave(state);
    });
    plane.enqueue([delivery('d-2', 1)]);
    await adapter.tick();
    // No side effect for d-2; d-1's progress survives the rollback intact. （d-2 の副作用は無く、d-1 の進捗は巻き戻し後も無傷）
    expect(card.calls).toHaveLength(1);
    expect(stateOf(adapter).cards?.['d-1']).toBeDefined();
    expect(stateOf(adapter).cards?.['d-2']).toBeUndefined();
    spy.mockRestore();
    await adapter.disconnect();
  });

  // 【補足】A12: 届いたと証明できないカードのセグメントは、再起動後に unknown として再報告する（カードは再送しない）。
  it('A12 replays an unproved card segment as unknown after a restart', async () => {
    const cwd = tempCwd();
    const first = await connectedCardAdapter(cwd);
    first.card.setBehavior('transient');
    first.plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.plane.enqueue([delivery('d-1', 1)]);
    await first.adapter.tick();
    expect(first.card.calls).toHaveLength(1);
    await first.adapter.disconnect();
    const second = await connectedCardAdapter(cwd);
    await second.adapter.tick();
    expect(second.card.calls).toHaveLength(0);
    expect(second.plane.receipts).toHaveLength(1);
    expect(
      (second.plane.receipts[0]!.receipt as { outcome: string }).outcome,
    ).toBe('unknown');
    // The replayed unknown settles the delivery terminal: its card body is
    // pruned, not retained on disk (R1-4).
    // 再報告した unknown で配信は終端状態として確定する: そのカード本文はディスクに残さず削除される（R1-4）。
    expect(persistedOf(second.adapter).cards?.['d-1']).toBeUndefined();
    await second.adapter.disconnect();
  });

  // 【補足】A13: accepted 以外の receipt（ここでは確定的拒否）で、そのカードの進捗を削除する。
  it('A13 prunes the card progress on a non-accepted receipt', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    card.setBehavior('definitive');
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    expect(persistedOf(adapter).cards?.['d-1']).toBeUndefined();
    await adapter.disconnect();
  });

  // 【補足】A14〜A16: テンプレート未設定・capabilities.cards が false・カード用の deps が無い、のいずれでも
  // 従来どおりテキストで送ることの確認（カード機能が既存のテキスト経路を壊さないこと）。
  it('A14 keeps the text path byte-for-byte without a template', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter(
      tempCwd(),
      CONFIG,
    );
    plane.enqueue([delivery('d-1', 2)]);
    await adapter.tick();
    expect(card.calls).toHaveLength(0);
    expect(fake.sent.map((entry) => entry.text)).toEqual([
      'segment 0',
      'segment 1',
    ]);
    await adapter.disconnect();
  });

  it('A15 keeps the text path when the adapter declares cards false', async () => {
    const { adapter, plane, fake, card } = await connectedCardAdapter();
    (
      adapter as unknown as { capabilities: { cards: boolean } }
    ).capabilities.cards = false;
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    expect(card.calls).toHaveLength(0);
    expect(fake.sent).toHaveLength(1);
    await adapter.disconnect();
  });

  it('A16 keeps the text path when the card deps are absent', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-card',
      cwd: tempCwd(),
      config: CARD_CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await adapter.connect();
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】A17: 再送用の配信（'d-1:r1' のように deliveryId が違う）は別のカード（別の outTrackId）として新規作成する。
  it('A17 derives a distinct card for a resend delivery', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    expect(managedCardOutTrackId('d-1')).not.toBe(
      managedCardOutTrackId('d-1:r1'),
    );
    plane.enqueue([cardDelivery('d-1:r1', [{ ordinal: 0, text: 'resend' }])]);
    await adapter.tick();
    expect(card.calls[0]!.outTrackId).toBe(managedCardOutTrackId('d-1:r1'));
    expect(card.calls[0]!.create).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】カード進捗のマップにも件数上限（MANAGED_CARD_PROGRESS_LIMIT）があり、上限を超えたら最も古いものを追い出し、
  // 状態ファイルが読み込める大きさに保たれることの確認。
  it('bounds the card progress map and keeps the state loadable at the cap', async () => {
    const cwd = tempCwd();
    const { adapter, plane } = await connectedCardAdapter(cwd);
    plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    plane.enqueue(
      Array.from({ length: MANAGED_CARD_PROGRESS_LIMIT + 1 }, (_, i) =>
        delivery(`d-${i}`, 1),
      ),
    );
    await adapter.tick();
    const persisted = persistedOf(adapter);
    expect(Object.keys(persisted.cards ?? {}).length).toBeLessThanOrEqual(
      MANAGED_CARD_PROGRESS_LIMIT,
    );
    // Identity, not just cardinality (R1-6): the least-recently-touched entry
    // (d-0) is evicted and the freshest (d-64) survives. Deleting the last key
    // instead would evict the delivery's own fresh progress and reds this.
    // 件数だけでなく、どれが残るかも確認する（R1-6）: 最も長く触れられていないエントリ（d-0）が追い出され、最新（d-64）は
    // 残る。代わりに最後のキーを消す実装だと、その配信自身の新しい進捗を追い出してしまい、これが失敗する。
    expect(persisted.cards?.['d-0']).toBeUndefined();
    expect(persisted.cards?.['d-64']).toBeDefined();
    // Writer and validator share the cap, so a fresh process loads the state. （書き込み側と検証側が上限を共有しているので、新しいプロセスでも状態を読み込める）
    const second = await connectedCardAdapter(cwd);
    await second.adapter.disconnect();
    await adapter.disconnect();
  });

  // 【補足】R1-6: 再び触れた（新しいセグメントが届いた）配信は「最近使った」扱いになり、追い出しを免れる（LRU の確認）。
  it('R1-6: a re-touched delivery survives eviction of the least-recently-touched', async () => {
    const { adapter, plane } = await connectedCardAdapter();
    // Fill the map with 64 single-segment card deliveries. Receipts are
    // accepted but no delivered state is surfaced, so progress is retained.
    // 1 セグメントのカード配信 64 件でマップを埋める。receipt は accepted だが配信済みの状態は返さないので、進捗は保持される。
    plane.enqueue(
      Array.from({ length: MANAGED_CARD_PROGRESS_LIMIT }, (_, i) =>
        delivery(`d-${i}`, 1),
      ),
    );
    await adapter.tick();
    expect(Object.keys(persistedOf(adapter).cards ?? {})).toHaveLength(
      MANAGED_CARD_PROGRESS_LIMIT,
    );
    // Re-touch d-0 with a second segment: it moves to most-recently-touched. （2 番目のセグメントで d-0 に再び触れる: d-0 は最も最近触れたものに移る）
    plane.enqueue([cardDelivery('d-0', [{ ordinal: 1, text: 'more' }])]);
    await adapter.tick();
    // A 65th delivery evicts the least-recently-touched (now d-1), not d-0. （65 番目の配信は、d-0 ではなく最も長く触れられていないもの（今は d-1）を追い出す）
    plane.enqueue([delivery(`d-${MANAGED_CARD_PROGRESS_LIMIT}`, 1)]);
    await adapter.tick();
    const cards = persistedOf(adapter).cards ?? {};
    expect(cards['d-0']).toBeDefined();
    expect(cards['d-1']).toBeUndefined();
    expect(cards[`d-${MANAGED_CARD_PROGRESS_LIMIT}`]).toBeDefined();
    await adapter.disconnect();
  });

  // 【補足】cardTemplateId の解析は資格情報と同じ規則（前後の空白はトリム、空・改行・NUL・文字列以外は無効）であることの確認。
  it('parses the card template id with the credential rule', () => {
    expect(dingtalkCardTemplateId({ cardTemplateId: '  tpl.schema  ' })).toBe(
      'tpl.schema',
    );
    expect(dingtalkCardTemplateId({})).toBeUndefined();
    expect(dingtalkCardTemplateId({ cardTemplateId: '' })).toBeUndefined();
    expect(dingtalkCardTemplateId({ cardTemplateId: 'a\nb' })).toBeUndefined();
    expect(dingtalkCardTemplateId({ cardTemplateId: 'tpl\n' })).toBeUndefined();
    expect(dingtalkCardTemplateId({ cardTemplateId: 'a\0b' })).toBeUndefined();
    expect(dingtalkCardTemplateId({ cardTemplateId: 42 })).toBeUndefined();
  });

  // 【補足】outTrackId は deliveryId から決定的に（同じ入力なら同じ値に）作られ、プロバイダーの上限（64 文字）以内であること。
  // 決定的なので、再起動後も同じカードを特定して更新できる。
  it('derives a deterministic outTrackId inside the provider bound', () => {
    const id = managedCardOutTrackId('chin-abc:reply');
    expect(id).toBe(managedCardOutTrackId('chin-abc:reply'));
    expect(id.startsWith('qwen-managed-')).toBe(true);
    expect(id.length).toBeLessThanOrEqual(64);
  });

  // 【補足】R1-3: カード API の確定的拒否は Webhook の有効性とは無関係なので、キャッシュした Webhook を追い出さないことの確認。
  it('R1-3: a definitive card refusal does not evict the cached webhook', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake, card } = await connectedCardAdapter(
      tempCwd(),
      CARD_CONFIG,
      { log: (line) => lines.push(line) },
    );
    // Seed the conversation's webhook cache via an inbound frame, so the
    // eviction would be observable (the card helper alone never populates it).
    // 受信フレームで会話の Webhook キャッシュを先に埋め、追い出しが起きたら観測できるようにする（カード用ヘルパーだけではキャッシュは埋まらない）。
    fake.push('seed', messageData({ msgId: 'seed' }));
    await adapter.tick();
    expect(Object.hasOwn(persistedOf(adapter).webhooks, 'conv-1')).toBe(true);
    card.setBehavior('definitive');
    plane.enqueue([delivery('d-card', 1)]);
    await adapter.tick();
    expect(
      (plane.receipts.at(-1)!.receipt as { outcome: string }).outcome,
    ).toBe('rejected');
    // The card API's verdict says nothing about the webhook: the live cache
    // stays, and no eviction is logged. Removing the card.render === 'text'
    // guard would delete conv-1 and reds this.
    // カード API の判定は Webhook について何も語らない: 有効なキャッシュは残り、追い出しのログも出ない。
    // card.render === 'text' のガードを外すと conv-1 が消えてこれが失敗する。
    expect(Object.hasOwn(persistedOf(adapter).webhooks, 'conv-1')).toBe(true);
    expect(
      lines.some((line) => line.includes('evicted the cached webhook')),
    ).toBe(false);
    // The definitive card refusal is diagnosable (deferred round-2 note). （カードの確定的拒否はログで診断できる（deferred round-2 の指摘））
    expect(
      lines.some((line) =>
        line.includes('card send for d-card was definitively refused'),
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】R1-4: receipt の応答で配信全体が delivered（配信完了）と分かったら、そのカード本文を削除する
  // （LRU で追い出されるまで残さない）。partial（途中）なら次のセグメントのために残す。
  it('R1-4: a delivered receipt prunes the completed delivery card body', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    // Surface the settled state as the real control plane does: partial while
    // segments remain, delivered with the last.
    // 本物のコントロールプレーンと同じく確定状態を返す: セグメントが残っている間は partial、最後のセグメントで delivered。
    plane.setReceiptResponse((_deliveryId, receipt) => {
      const r = receipt as { outcome: string; ordinal?: number };
      if (r.outcome !== 'accepted') return undefined;
      return { state: r.ordinal === 1 ? 'delivered' : 'partial' };
    });
    plane.enqueue([delivery('d-1', 2)]);
    await adapter.tick();
    expect(card.calls.map((call) => call.create)).toEqual([true, false]);
    expect(plane.receipts).toHaveLength(2);
    // The delivered receipt proves the delivery terminal: its body is dropped,
    // not retained until LRU eviction. Removing the prune reds this.
    // delivered の receipt は配信が終端に達したことを証明する: 本文は LRU の追い出しまで保持されず、削除される。削除処理を外すとこれが失敗する。
    expect(persistedOf(adapter).cards?.['d-1']).toBeUndefined();
    await adapter.disconnect();
  });

  it('R1-4: a partial receipt keeps the card progress for the next segment', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    plane.setReceiptResponse((_deliveryId, receipt) =>
      (receipt as { outcome: string }).outcome === 'accepted'
        ? { state: 'partial' }
        : undefined,
    );
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: 'alpha' }])]);
    await adapter.tick();
    expect(persistedOf(adapter).cards?.['d-1']).toBeDefined();
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 1, text: 'beta' }])]);
    await adapter.tick();
    expect(card.calls.map((call) => call.create)).toEqual([true, false]);
    expect(card.calls[1]!.body).toBe('alphabeta');
    await adapter.disconnect();
  });

  // 【補足】R1-4: 永続化の失敗で残ってしまったカード進捗も、再起動後の孤立エントリの終端確定（unknown）で削除されることの確認。
  it('R1-4: an orphan terminal settle prunes progress a failed persist retained', async () => {
    const cwd = tempCwd();
    const first = await connectedCardAdapter(cwd);
    first.card.setBehavior('definitive');
    // The receipt answer is lost, so the entry stays outbound and no removal
    // persist runs; the receipt persist also fails, so disk keeps the pre-send
    // progress. A hard kill (no disconnect) leaves that state for the restart.
    // receipt の応答が失われるので、エントリは outbound に残り削除の永続化は走らない。receipt の永続化も失敗するので、
    // ディスクには送信前の進捗が残る。強制終了（disconnect なし）でその状態を再起動に残す。
    first.plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    const store = storeOf(first.adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as { outbound: Array<{ receipt?: unknown }> };
      if (s.outbound.some((entry) => entry.receipt)) {
        throw new Error('disk full');
      }
      realSave(state);
    });
    first.plane.enqueue([delivery('d-1', 1)]);
    await first.adapter.tick();
    spy.mockRestore();
    expect(persistedOf(first.adapter).cards?.['d-1']).toBeDefined();
    const second = await connectedCardAdapter(cwd);
    await second.adapter.tick();
    // The orphan replays unknown (no persisted receipt) and prunes the body the
    // failed persist retained. Removing the orphan prune reds this.
    // 孤立エントリは（永続化した receipt が無いので）unknown を再報告し、失敗した永続化が残した本文を削除する。孤立側の削除を外すとこれが失敗する。
    expect(persistedOf(second.adapter).cards?.['d-1']).toBeUndefined();
    await second.adapter.disconnect();
  });

  // 【補足】R2-1: 再起動後に孤立エントリの accepted を再報告し、応答が delivered なら残っていたカード本文を削除することの確認。
  it('R2-1: an orphan replayed accepted+delivered receipt prunes the retained card body', async () => {
    const cwd = tempCwd();
    const first = await connectedCardAdapter(cwd);
    // The send path sees partial, so it keeps the progress; the removal persist
    // is then lost, leaving the accepted receipt + card body on disk.
    // 送信経路は partial を受け取るので進捗を保持する。その後の削除の永続化が失われ、accepted の receipt とカード本文がディスクに残る。
    first.plane.setReceiptResponse(() => ({ state: 'partial' }));
    const store = storeOf(first.adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as {
        outbound: unknown[];
        cards?: Record<string, unknown>;
      };
      if (
        s.outbound.length === 0 &&
        s.cards &&
        Object.keys(s.cards).length > 0
      ) {
        throw new Error('disk full');
      }
      realSave(state);
    });
    first.plane.enqueue([delivery('d-1', 1)]);
    await first.adapter.tick();
    spy.mockRestore();
    expect(persistedOf(first.adapter).cards?.['d-1']).toBeDefined();
    expect(persistedOf(first.adapter).outbound).toHaveLength(1);
    // Hard kill (no disconnect); the restart replays the accepted receipt and
    // the answer now reports delivered, so the orphan's delivered disjunct must
    // prune. Removing that disjunct reds this while the send-path sibling stays
    // green. The faked answer uses the real top-level `state` field.
    // Hard kill (no disconnect). The restart's connect() itself re-drives the
    // orphan, so the delivered answer must be configured before connect. The
    // faked answer uses the real top-level `state` field.
    // 日本語
    // 強制終了（disconnect なし）。再起動で accepted の receipt を再報告し、今度の応答は delivered を返すので、孤立側の
    // 「delivered の場合」の条件で削除されねばならない。その条件を外すと、送信経路側の兄弟テストは通ったままこれが失敗する。
    // 偽の応答は本物と同じトップレベルの `state` フィールドを使う。
    // 強制終了（disconnect なし）。再起動の connect() 自体が孤立エントリを再報告するので、delivered の応答は connect の前に
    // 設定しておかねばならない。偽の応答は本物と同じトップレベルの `state` フィールドを使う。
    const plane2 = fakeControlPlane();
    plane2.setReceiptResponse(() => ({ state: 'delivered' }));
    const fake2 = fakeDeps();
    const card2 = cardSink();
    const second = new ManagedDingtalkAdapter({
      name: 'ding-card',
      cwd,
      config: CARD_CONFIG,
      controlPlane: plane2.controlPlane,
      deps: { ...fake2.deps, sendCardSegment: card2.sendCardSegment },
      pollLoop: false,
    });
    await second.connect();
    // Removing the orphan's delivered disjunct reds this while the send-path
    // sibling stays green.
    // 孤立側の「delivered の場合」の条件を外すと、送信経路側の兄弟テストは通ったままこれが失敗する。
    expect(persistedOf(second).cards?.['d-1']).toBeUndefined();
    await second.disconnect();
  });

  // 【補足】R2-1b: 孤立エントリの再報告の応答が partial なら、カード本文を残し、次のセグメントで同じカードを更新することの確認（R3-2）。
  it('R2-1b: an orphan replayed accepted+partial receipt keeps the card body (R3-2)', async () => {
    const cwd = tempCwd();
    const first = await connectedCardAdapter(cwd);
    first.plane.setReceiptResponse(() => ({ state: 'partial' }));
    const store = storeOf(first.adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as {
        outbound: unknown[];
        cards?: Record<string, unknown>;
      };
      if (
        s.outbound.length === 0 &&
        s.cards &&
        Object.keys(s.cards).length > 0
      ) {
        throw new Error('disk full');
      }
      realSave(state);
    });
    first.plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: 'alpha' }])]);
    await first.adapter.tick();
    spy.mockRestore();
    expect(persistedOf(first.adapter).cards?.['d-1']).toBeDefined();
    // Hard kill; the restart replays the accepted receipt but the answer is
    // partial, so the orphan must KEEP the body and the next segment edits it
    // under the same outTrackId. Pruning unconditionally reds this while R2-1
    // and the send-path partial test stay green.
    // 強制終了。再起動で accepted の receipt を再報告するが応答は partial なので、孤立側は本文を「保持」し、次のセグメントは
    // 同じ outTrackId でそれを更新せねばならない。無条件に削除すると、R2-1 と送信経路側の partial のテストは通ったままこれが失敗する。
    const plane2 = fakeControlPlane();
    plane2.setReceiptResponse(() => ({ state: 'partial' }));
    plane2.enqueue([cardDelivery('d-1', [{ ordinal: 1, text: 'beta' }])]);
    const fake2 = fakeDeps();
    const card2 = cardSink();
    const second = new ManagedDingtalkAdapter({
      name: 'ding-card',
      cwd,
      config: CARD_CONFIG,
      controlPlane: plane2.controlPlane,
      deps: { ...fake2.deps, sendCardSegment: card2.sendCardSegment },
      pollLoop: false,
    });
    await second.connect();
    expect(persistedOf(second).cards?.['d-1']).toBeDefined();
    await second.tick();
    expect(card2.calls).toHaveLength(1);
    expect(card2.calls[0]).toMatchObject({
      create: false,
      body: 'alphabeta',
      outTrackId: managedCardOutTrackId('d-1'),
    });
    await second.disconnect();
  });

  // 【補足】R3-3: 孤立エントリが 404 delivery_not_found で確定的に捨てられたときも、カード本文を削除することの確認。
  it('R3-3: an orphan deterministically dropped (404) prunes the card body (deferred round-3)', async () => {
    const cwd = tempCwd();
    const first = await connectedCardAdapter(cwd);
    first.plane.setReceiptResponse(() => ({ state: 'partial' }));
    const store = storeOf(first.adapter);
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      const s = state as {
        outbound: unknown[];
        cards?: Record<string, unknown>;
      };
      if (
        s.outbound.length === 0 &&
        s.cards &&
        Object.keys(s.cards).length > 0
      ) {
        throw new Error('disk full');
      }
      realSave(state);
    });
    first.plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: 'alpha' }])]);
    await first.adapter.tick();
    spy.mockRestore();
    expect(persistedOf(first.adapter).cards?.['d-1']).toBeDefined();
    // Hard kill; the restart replays the accepted receipt but the delivery is
    // gone (404 delivery_not_found), so the orphan drops the entry AND prunes
    // the body. Removing the dropped disjunct reds this.
    // 強制終了。再起動で accepted の receipt を再報告するが配信は既に無い（404 delivery_not_found）ので、孤立側はエントリを
    // 捨て「かつ」本文を削除する。「捨てた場合」の条件を外すとこれが失敗する。
    const plane2 = fakeControlPlane();
    plane2.setReceiptError(() =>
      Object.assign(new Error('not found'), {
        status: 404,
        code: 'delivery_not_found',
      }),
    );
    const fake2 = fakeDeps();
    const card2 = cardSink();
    const second = new ManagedDingtalkAdapter({
      name: 'ding-card',
      cwd,
      config: CARD_CONFIG,
      controlPlane: plane2.controlPlane,
      deps: { ...fake2.deps, sendCardSegment: card2.sendCardSegment },
      pollLoop: false,
    });
    await second.connect();
    expect(persistedOf(second).cards?.['d-1']).toBeUndefined();
    await second.disconnect();
  });

  // 【補足】R3-4: 送信前に拒否された（使える Webhook が無い）場合も、残っていたカード本文を削除することの確認。
  it('R3-4: a pre-send rejection prunes a retained card body (deferred round-3)', async () => {
    const { adapter, plane, card } = await connectedCardAdapter();
    // First segment creates the card and keeps progress (partial answer). （最初のセグメントでカードを作り、進捗を保持する（partial の応答））
    plane.setReceiptResponse(() => ({ state: 'partial' }));
    plane.enqueue([cardDelivery('d-1', [{ ordinal: 0, text: 'alpha' }])]);
    await adapter.tick();
    expect(persistedOf(adapter).cards?.['d-1']).toBeDefined();
    // A later claim of the same delivery has no usable webhook (none cached,
    // empty in the reply context), so send() rejects before the loop; the
    // retained card body must be pruned. Removing that prune reds this.
    // 同じ配信の後の取得には使える Webhook が無い（キャッシュに無く、返信コンテキストでも空）ので、send() はループの前に
    // 拒否する。残っていたカード本文は削除されねばならない。その削除を外すとこれが失敗する。
    plane.enqueue([
      {
        deliveryId: 'd-1',
        replyContext: {
          conversationId: 'conv-1',
          sessionWebhook: '',
          senderId: 'staff-1',
          robotCode: 'robot-app',
        },
        segments: [{ ordinal: 1, segmentId: 'd-1:1', text: 'beta' }],
      },
    ]);
    await adapter.tick();
    expect(card.calls).toHaveLength(1); // only the first segment's create （最初のセグメントの作成だけ）
    expect(persistedOf(adapter).cards?.['d-1']).toBeUndefined();
    await adapter.disconnect();
  });

  // 【補足】R1-10: cardTemplateId が設定されているが不正な値なら、起動時にログで知らせ（値そのものは出さない）、テキストで送る。
  it('R1-10: a configured-but-unusable template id is announced and stays text', async () => {
    const lines: string[] = [];
    const plane = fakeControlPlane();
    const fake = fakeDeps({ log: (line) => lines.push(line) });
    const card = cardSink();
    const adapter = new ManagedDingtalkAdapter({
      name: 'ding-card',
      cwd: tempCwd(),
      config: { ...CARD_CONFIG, cardTemplateId: 'tpl\n1' },
      controlPlane: plane.controlPlane,
      deps: { ...fake.deps, sendCardSegment: card.sendCardSegment },
      pollLoop: false,
    });
    // The refusal is announced once at construction (the fact, not the value). （拒否は生成時に 1 回だけ知らせる（値ではなく、その事実を））
    expect(
      lines.some((line) =>
        line.includes('cardTemplateId is configured but unusable'),
      ),
    ).toBe(true);
    await adapter.connect();
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    // Non-fatal: cards disabled, the reply still sends as text. （致命的ではない: カードは無効になり、返信はテキストで送られる）
    expect(card.calls).toHaveLength(0);
    expect(fake.sent).toHaveLength(1);
    await adapter.disconnect();
  });
});

// 【補足】登録 ID（送信先 destinationKey = コントロールプレーン・テナント・チャンネルの組）の分離の検証群。
// 同じ設定エントリでも送信先が変われば別の状態ファイル（台帳）を使い、あるテナントの未投入イベントを別のテナントへ
// 流さないことを確認する。マルチテナント環境での情報漏えい防止が目的。
describe('managed DingTalk adapter registration-identity isolation', () => {
  // 【補足】アダプター内部の pending（未投入の取得）の eventId 一覧を覗くヘルパー。
  function pendingOf(adapter: ManagedDingtalkAdapter): string[] {
    const state = (
      adapter as unknown as { state: { pending: Array<{ eventId: string }> } }
    ).state;
    return state.pending.map((entry) => entry.eventId);
  }

  // 【補足】指定したコントロールプレーンの代役（destinationKey 込み）でアダプターを作るヘルパー。
  // `ReturnType<typeof fakeControlPlane>` は関数の戻り値の型を取り出すユーティリティ型。
  function adapterFor(
    cwd: string,
    plane: ReturnType<typeof fakeControlPlane>,
    fake: ReturnType<typeof fakeDeps>,
    lock?: ManagedDingtalkAdapterDeps['lock'],
  ) {
    return new ManagedDingtalkAdapter({
      name: 'ding-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: lock ? { ...fake.deps, lock } : fake.deps,
      pollLoop: false,
    });
  }

  // 【補足】送信先（テナント）を変えて再起動しても、A の未投入イベントが B へ流れず、A に戻せば A の状態が復元されることの確認。
  it('a destination change never replays one tenant pending into another', async () => {
    const cwd = tempCwd();
    // Tenant A stages a pending claim (its admission answer has not landed). （テナント A が pending の取得を積む（その受付の応答はまだ届いていない））
    const planeA = fakeControlPlane('cp|tenant-a|chan-1');
    const fakeA = fakeDeps();
    const adapterA = adapterFor(cwd, planeA, fakeA);
    await adapterA.connect();
    fakeA.push('m1', messageData({ msgId: 'm1' }));
    expect(pendingOf(adapterA)).toEqual(['dingtalk:m1']);
    const stateFileA = adapterA.stateFile;
    await adapterA.disconnect();

    // Restart the SAME configured entry against tenant B: a different
    // destination keys a different ledger FILE beneath the SAME entry directory
    // (the directory is the per-entry connection lock, not per-destination), so
    // A's pending claim is never loaded into B nor submitted under B's tenant
    // header.
    // 同じ設定エントリをテナント B 向けに再起動する: 送信先が違えば、同じエントリのディレクトリの下で別の台帳「ファイル」を
    // 使う（ディレクトリはエントリごとの接続ロックであり、送信先ごとではない）。なので A の pending の取得が B に読み込まれたり、
    // B のテナントヘッダーで投入されたりすることはない。
    const planeB = fakeControlPlane('cp|tenant-b|chan-1');
    const fakeB = fakeDeps();
    const adapterB = adapterFor(cwd, planeB, fakeB);
    await adapterB.connect();
    expect(adapterB.stateFile).not.toBe(stateFileA);
    expect(dirname(adapterB.stateFile)).toBe(dirname(stateFileA));
    expect(pendingOf(adapterB)).toEqual([]);
    await adapterB.tick();
    expect(planeB.submit).toHaveLength(0);
    await adapterB.disconnect();

    // A's pending claim is still available to A on its own restart. （A の pending の取得は、A 自身の再起動ではまだ使える）
    const planeA2 = fakeControlPlane('cp|tenant-a|chan-1');
    const fakeA2 = fakeDeps();
    const adapterA2 = adapterFor(cwd, planeA2, fakeA2);
    await adapterA2.connect();
    expect(adapterA2.stateFile).toBe(stateFileA);
    expect(pendingOf(adapterA2)).toEqual(['dingtalk:m1']);
    await adapterA2.disconnect();
  });

  // 【補足】同じテナント・チャンネルでもワークスペースが違えば別の台帳を使うことの確認。
  it('a workspace change within one tenant never replays the prior owner pending', async () => {
    const cwd = tempCwd();
    const planeA = fakeControlPlane('cp|tenant-a|chan-1|actor|ws-a|.');
    const fakeA = fakeDeps();
    const adapterA = adapterFor(cwd, planeA, fakeA);
    await adapterA.connect();
    fakeA.push('m1', messageData({ msgId: 'm1' }));
    expect(pendingOf(adapterA)).toEqual(['dingtalk:m1']);
    const stateFileA = adapterA.stateFile;
    await adapterA.disconnect();

    // Same tenant/channel, different workspace: the ledger follows the owning
    // workspace, so B loads nothing and submits nothing of A's.
    // テナント・チャンネルは同じでワークスペースが違う: 台帳は所有するワークスペースに従うので、B は A のものを何も読み込まず何も投入しない。
    const planeB = fakeControlPlane('cp|tenant-a|chan-1|actor|ws-b|.');
    const fakeB = fakeDeps();
    const adapterB = adapterFor(cwd, planeB, fakeB);
    await adapterB.connect();
    expect(adapterB.stateFile).not.toBe(stateFileA);
    expect(dirname(adapterB.stateFile)).toBe(dirname(stateFileA));
    expect(pendingOf(adapterB)).toEqual([]);
    await adapterB.tick();
    expect(planeB.submit).toHaveLength(0);
    await adapterB.disconnect();
  });

  // 【補足】同じロボットアプリの 2 つ目の送信先は、接続ロック（エントリ単位）を取れずに起動を拒否されることの確認。
  // lockFake はディレクトリ単位の排他を Set で再現した代役。
  it('a second destination of the same robot app is refused the connection lock', async () => {
    const cwd = tempCwd();
    const locked = new Set<string>();
    const lockFake: ManagedDingtalkAdapterDeps['lock'] = async (directory) => {
      if (locked.has(directory)) throw new Error('ELOCKED');
      locked.add(directory);
      return async () => {
        locked.delete(directory);
      };
    };
    const planeA = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fakeA = fakeDeps();
    const adapterA = adapterFor(cwd, planeA, fakeA, lockFake);
    await adapterA.connect();
    // Same robot app, different destination: the connection lock is per entry,
    // so the second instance is refused before it can run concurrently and
    // duplicate inbound processing.
    // 同じロボットアプリで送信先が違う: 接続ロックはエントリ単位なので、2 つ目のインスタンスは同時に動いて受信処理を
    // 重複させる前に拒否される。
    const planeB = fakeControlPlane('cp|tenant-b|chan-1|actor|ws|.');
    const fakeB = fakeDeps();
    const adapterB = adapterFor(cwd, planeB, fakeB, lockFake);
    await expect(adapterB.connect()).rejects.toThrow(
      /owned by another process/,
    );
    await adapterA.disconnect();
  });

  // 【補足】旧形式（送信先ごとに分かれる前の単一の managed-state.json）の台帳がアップグレード後に残っていたら、
  // 黙って捨てずにログで知らせ、引き継がず（再投入せず）、退避用の名前（.stranded-…）にリネームして保管することの確認。
  it('logs the stranded legacy ledger on upgrade rather than dropping it silently', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const plane = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fake = fakeDeps({ log: (l) => lines.push(l) });
    const adapter = adapterFor(cwd, plane, fake);
    // Seed the pre-upgrade single ledger in the entry directory before connect. （connect の前に、アップグレード前の単一の台帳をエントリのディレクトリに置く）
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        // Asymmetric counts (2 pending, 3 outbound) so swapping the two count
        // assignments or the two interpolations reds this test (R2-2).
        // 件数を非対称（pending 2 件、outbound 3 件）にして、2 つの件数の代入や 2 つの埋め込みを取り違えるとこのテストが失敗するようにしている（R2-2）。
        pending: [
          {
            eventId: 'dingtalk:legacy',
            event: { platformEventId: 'dingtalk:legacy' },
          },
          {
            eventId: 'dingtalk:legacy2',
            event: { platformEventId: 'dingtalk:legacy2' },
          },
        ],
        outbound: [
          { deliveryId: 'd-1', ordinal: 0, messageId: 'm-1' },
          { deliveryId: 'd-2', ordinal: 1, messageId: 'm-2' },
          { deliveryId: 'd-3', ordinal: 2, messageId: 'm-3' },
        ],
        recent: [],
        webhooks: {},
      }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    // The notice names the legacy path and both consequences separately:
    // inbound claims lost AND outbound segments dropped (R2-1 split clauses).
    // 通知は旧台帳のパスと 2 つの影響を別々に示す: 受信の取得が失われた「こと」、および outbound のセグメントが捨てられたこと（R2-1 で文を分割）。
    expect(stranded[0]).toContain(join(dir, 'managed-state.json'));
    expect(stranded[0]).toContain('2 pending');
    expect(stranded[0]).toContain('3 outbound');
    expect(stranded[0]).toContain('are lost');
    expect(stranded[0]).toContain(
      'un-receipted outbound segments were dropped',
    );
    // Not adopted: the legacy pending never enters this registration's state.
    // Assert the state itself, not plane.submit — connect() never drives
    // resubmitPending(), so an empty submit list could not discriminate an
    // adoption mutant (R2-3).
    // 引き継がない: 旧台帳の pending はこの登録の状態に入らない。plane.submit ではなく状態そのものを確認する —
    // connect() は resubmitPending() を走らせないので、投入一覧が空でも「引き継いでしまう」変異を区別できない（R2-3）。
    expect(pendingOf(adapter)).toEqual([]);
    // Archive contract (R3-3): after a successful start the legacy file is
    // renamed — not deleted — to a .stranded- sibling that still holds the
    // seeded claims, and a second start does not re-announce it. Assert the
    // effects, not a shared path prefix that both names satisfy.
    // 退避の約束（R3-3）: 起動に成功したら、旧ファイルは削除ではなく、取得をそのまま保持する .stranded- の兄弟ファイルにリネーム
    // され、2 回目の起動では再び知らせない。両方の名前が満たしてしまう共通のパス接頭辞ではなく、結果そのものを確認する。
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(false);
    const archived = readdirSync(dir).filter((f) =>
      f.startsWith('managed-state.json.stranded-'),
    );
    expect(archived).toHaveLength(1);
    const archivedState = JSON.parse(
      readFileSync(join(dir, archived[0]), 'utf8'),
    );
    expect(archivedState.pending).toHaveLength(2);
    expect(archivedState.outbound).toHaveLength(3);
    // A log line names the archived path, so an operator following the notice
    // (which names the pre-rename path) can still find the claims (R4-1).
    // ログ行が退避後のパスを示すので、（リネーム前のパスを示す）通知を見た運用者も取得を見つけられる（R4-1）。
    expect(lines.some((l) => l.includes(join(dir, archived[0])))).toBe(true);
    await adapter.disconnect();
    lines.length = 0;
    const adapter2 = adapterFor(cwd, plane, fake);
    await adapter2.connect();
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(0);
    await adapter2.disconnect();
  });

  // 【補足】中身が空（0/0）の旧台帳でも 1 行は知らせるが、「失われた」という警告は出さないことの確認。
  it('a quiescent legacy ledger (0/0) is reported without a loss alarm', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const plane = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fake = fakeDeps({ log: (l) => lines.push(l) });
    const adapter = adapterFor(cwd, plane, fake);
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [],
        outbound: [],
        recent: [],
        webhooks: {},
      }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    // The design doc requires one line naming the path and counts even for a
    // quiescent upgrade, but nothing was lost, so no loss alarm (R2-1).
    // 設計文書は、何も無いアップグレードでもパスと件数を示す 1 行を求めているが、何も失われていないので損失の警告は出さない（R2-1）。
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 pending');
    expect(stranded[0]).toContain('0 outbound');
    expect(stranded[0]).not.toContain('are lost');
    await adapter.disconnect();
  });

  // 【補足】既に新形式の台帳があっても、ロールバック（旧バージョンへ戻して動かした）で新たにできた旧台帳は再び知らせることの確認。
  it('a legacy ledger staged after a rollback is still reported (keyed ledger exists)', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const plane = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fake = fakeDeps({ log: (l) => lines.push(l) });
    const adapter = adapterFor(cwd, plane, fake);
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    // The entry already upgraded once: a keyed ledger exists. （このエントリは既に 1 度アップグレード済み: 新形式の台帳がある）
    await adapter.connect();
    await adapter.disconnect();
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(0);
    // A rollback stages fresh legacy claims; the next upgrade must report them
    // even though the keyed ledger exists (R2-6).
    // ロールバックで旧形式の新しい取得ができる。新形式の台帳があっても、次のアップグレードはそれを知らせねばならない（R2-6）。
    lines.length = 0;
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [
          {
            eventId: 'dingtalk:rollback',
            event: { platformEventId: 'dingtalk:rollback' },
          },
        ],
        outbound: [],
        recent: [],
        webhooks: {},
      }),
    );
    const adapter2 = adapterFor(cwd, plane, fake);
    await adapter2.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('1 pending');
    expect(stranded[0]).toContain('are lost');
    // A pending-only strand staged no outbound segment, so the outbound
    // consequence must be absent — the symmetric negative of the outbound-only
    // case, killing an `if (true)` outbound guard (R4-2).
    // pending だけの取り残しは outbound のセグメントを持たないので、outbound の影響は書かれてはならない — outbound だけの
    // ケースと対称の否定の確認で、outbound のガードを `if (true)` にする変異を検出する（R4-2）。
    expect(stranded[0]).not.toContain(
      'un-receipted outbound segments were dropped',
    );
    expect(pendingOf(adapter2)).toEqual([]);
    await adapter2.disconnect();
  });

  // 【補足】旧台帳が壊れていて読めない場合は、件数を 0 ではなく「不明」とし、損失の可能性を知らせることの確認。
  it('an unreadable legacy ledger reports unknown counts and a possible loss, not an empty one', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const plane = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fake = fakeDeps({ log: (l) => lines.push(l) });
    const adapter = adapterFor(cwd, plane, fake);
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    // A crash-truncated legacy: the parse fails, so the counts are unknown. （クラッシュで途中までしか書かれなかった旧台帳: 解析に失敗するので件数は不明）
    writeFileSync(join(dir, 'managed-state.json'), '{not json');
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    // Not rendered as a quiescent "0 pending / 0 outbound, nothing lost"
    // (R3-1): the counts are unknown and a possible loss is named.
    // 何も無い「0 pending / 0 outbound、何も失われていない」とは表示しない（R3-1）: 件数は不明で、損失の可能性が示される。
    expect(stranded[0]).toContain('unknown pending');
    expect(stranded[0]).toContain('unknown outbound');
    expect(stranded[0]).toContain('could not be read');
    expect(stranded[0]).not.toContain('0 pending');
    await adapter.disconnect();
  });

  // 【補足】outbound だけの旧台帳では、outbound への影響だけを書き、「受信の取得が失われた」とは書かないことの確認。
  it('an outbound-only legacy strand names the outbound consequence, not lost inbound claims', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const plane = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fake = fakeDeps({ log: (l) => lines.push(l) });
    const adapter = adapterFor(cwd, plane, fake);
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [],
        outbound: [
          { deliveryId: 'd-1', ordinal: 0, messageId: 'm-1' },
          { deliveryId: 'd-2', ordinal: 1, messageId: 'm-2' },
          { deliveryId: 'd-3', ordinal: 2, messageId: 'm-3' },
        ],
        recent: [],
        webhooks: {},
      }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 pending');
    expect(stranded[0]).toContain('3 outbound');
    // The outbound consequence is named; no inbound "claims … are lost" is
    // claimed for a ledger that staged no inbound claims (R2-1 fix-induced).
    // outbound の影響は示され、受信の取得を何も持たない台帳について「取得…が失われた」とは書かない（R2-1 の修正で生じた問題）。
    expect(stranded[0]).toContain(
      'un-receipted outbound segments were dropped',
    );
    expect(stranded[0]).not.toContain('are lost');
    await adapter.disconnect();
  });

  // 【補足】初回起動が失敗したら旧台帳は退避（リネーム）しないことの確認。旧バージョンへロールバックしたときに取り戻せるようにするため。
  it('a failed first start leaves the legacy ledger unarchived for a rollback to recover', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const plane = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fake = fakeDeps({ log: (l) => lines.push(l) });
    // The stream cannot connect: the ordinary failed-first-start shape. （Stream に接続できない: よくある初回起動失敗の形）
    fake.deps.createStreamClient = () => ({
      connect: async () => {
        throw new Error('stream unreachable');
      },
      disconnect: () => {},
    });
    const adapter = adapterFor(cwd, plane, fake);
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [
          {
            eventId: 'dingtalk:legacy',
            event: { platformEventId: 'dingtalk:legacy' },
          },
        ],
        outbound: [],
        recent: [],
        webhooks: {},
      }),
    );
    await expect(adapter.connect()).rejects.toThrow('stream unreachable');
    // The strand was reported, but the archive is deferred until the start
    // succeeds (R3-2): the legacy file is still present so a rollback to the
    // pre-upgrade build can recover it.
    // 取り残しは知らせたが、退避は起動の成功まで延期される（R3-2）: 旧ファイルはまだあるので、アップグレード前のビルドへの
    // ロールバックで取り戻せる。
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(1);
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
    expect(
      readdirSync(dir).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】登録が拒否されて初回起動が失敗した場合も、旧台帳を退避しないことの確認。
  it('a register-refused first start also leaves the legacy ledger unarchived', async () => {
    const cwd = tempCwd();
    const lines: string[] = [];
    const plane = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fake = fakeDeps({ log: (l) => lines.push(l) });
    const adapter = adapterFor(cwd, plane, fake);
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [
          {
            eventId: 'dingtalk:legacy',
            event: { platformEventId: 'dingtalk:legacy' },
          },
        ],
        outbound: [],
        recent: [],
        webhooks: {},
      }),
    );
    // The stream connects, but the control plane refuses registration. The
    // archive must stay deferred past ensureRegistered, not just past
    // stream.connect — hoisting it above registration would red this (R4-3).
    // Stream は接続できるが、コントロールプレーンが登録を拒否する。退避は stream.connect の後だけでなく ensureRegistered の
    // 後まで延期されねばならない — 登録より前に移すとこれが失敗する（R4-3）。
    plane.failNextRegister(
      Object.assign(new Error('channel_disconnected'), {
        status: 409,
        code: 'channel_disconnected',
      }),
    );
    await expect(adapter.connect()).rejects.toThrow('channel_disconnected');
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
    expect(
      readdirSync(dir).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】Webhook キャッシュも登録 ID ごとに分かれていることの確認。ID が変わると、以前の ID でキャッシュした Webhook は使えない。
  it('a webhook-less frame after an identity change is dropped (cache is identity-scoped)', async () => {
    const cwd = tempCwd();
    // Identity A admits a frame carrying a sessionWebhook, caching it for conv-1. （ID A は sessionWebhook 付きのフレームを受け付け、conv-1 用にキャッシュする）
    const planeA = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fakeA = fakeDeps();
    const adapterA = adapterFor(cwd, planeA, fakeA);
    await adapterA.connect();
    fakeA.push('a1', messageData({ msgId: 'a1' }));
    await adapterA.tick();
    expect(planeA.submit).toHaveLength(1);
    await adapterA.disconnect();

    // Identity B (same entry, different registration) starts with an empty
    // webhook cache: a webhook-less frame for the known conversation conv-1 has
    // no reply target and is dropped (acked + deduped), not admitted. This pins
    // the identity-scoped partition of the webhook cache (R1-5): hoisting the
    // cache to entry scope would admit this frame and red this test.
    // ID B（同じエントリで別の登録）は空の Webhook キャッシュから始まる: 既知の会話 conv-1 宛でも Webhook 無しのフレームには
    // 返信先が無く、投入されずに捨てられる（ACK + 重複排除）。これは Webhook キャッシュが ID 単位で分割されていることを固定する
    // （R1-5）: キャッシュをエントリ単位に引き上げると、このフレームが投入されてテストが失敗する。
    const planeB = fakeControlPlane('cp|tenant-b|chan-1|actor|ws|.');
    const fakeB = fakeDeps();
    const adapterB = adapterFor(cwd, planeB, fakeB);
    await adapterB.connect();
    fakeB.push('b1', messageData({ msgId: 'b1', sessionWebhook: '' }));
    await adapterB.tick();
    expect(planeB.submit).toHaveLength(0);
    await adapterB.disconnect();
  });
});
