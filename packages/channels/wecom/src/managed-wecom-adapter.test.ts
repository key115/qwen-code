/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  ManagedWecomAdapter,
  wecomSettings,
  type ManagedWecomAdapterDeps,
} from './managed-wecom-adapter.js';
import { MANAGED_WECOM_PENDING_LIMIT, RECENT_LIMIT } from './managed-state.js';

// Mirror the DingTalk reference suite, minus the webhook-cache cases (a WeCom
// reply rides the live WebSocket keyed by chatid — no bearer capability to
// cache), plus the WeCom divergences: the provider never redelivers, so a
// failed save loses the frame (logged), and every send failure is unknown
// until a verified errcode table exists.
//
// 日本語
// DingTalk の参照テスト群と同じ構成にする。ただし Webhook キャッシュのケースは除く（WeCom の返信は
// chatid をキーに常時接続の WebSocket で送るので、キャッシュすべき送信用の権限情報が無い）。
// 代わりに WeCom 固有の違いを加える: プロバイダーは再配信しないので、保存に失敗したフレームは
// 失われる（ログに残す）。また、検証済みの errcode 表ができるまでは、送信失敗はすべて unknown とする。
//
// 【補足】このファイルの役割: managed-wecom-adapter.ts の ManagedWecomAdapter の振る舞いテスト。
// SDK（fakeDeps）とコントロールプレーン（fakeControlPlane）をどちらも偽物にし、adapter.tick() を
// 手動で呼んで 1 周ずつ進めることで、次のような性質を固定する:
//   1. 受信: 1 回だけ受け付け（claim）→ 永続化 → コントロールプレーンへ投入（submit）。重複は捨てる
//   2. 拒否応答の分類: 一時的（503 等）なら保持して再試行、決定的（400 等）なら捨てる、
//      未登録/世代違いなら再登録、ワークスペース不在が続けば受信を止める（stall）
//   3. 送信: 送信箱（outbox）から claim → 台帳に書いてから送信 → 受領（receipt）を報告。二重送信しない
//   4. 再起動・ロック喪失・kick（追い出し）・保存失敗などの障害時に、二重入力/二重送信/他人の状態の上書きをしない
// 後半の describe は、レビュー指摘ごとに追加された回帰テスト群（round 2〜4、P1）。

// 【補足】テスト共通のチャネル設定。allowedUsers により既定の送信者ポリシーは allowlist（user-1 のみ）、
// dispatchMode 'followup' はコントロールプレーン側での入力の扱い方の指定。
const CONFIG = {
  type: 'wecom',
  botId: 'bot-1',
  secret: 'secret',
  allowedUsers: ['user-1'],
  dispatchMode: 'followup',
};

// 【補足】SDK から届く受信フレーム本体（JSON 文字列）を作る。既定は user-1 からの 1 対 1 テキスト。
// overrides で msgid・chattype・from などを差し替えて各ケースを作る。
function messageData(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    msgid: 'msg-1',
    msgtype: 'text',
    chattype: 'single',
    aibotid: 'bot-1',
    from: { userid: 'user-1' },
    text: { content: 'hello agent' },
    ...overrides,
  });
}

// 【補足】コントロールプレーン（ManagedChannelControlPlane: 受信の投入・送信箱の claim・受領報告を受ける
// サーバー側 API）の偽物。呼び出しを配列に記録し、テストから挙動を切り替えられるようにしている:
// - submit / attempts: 受け付けたイベント / 投入が試みられたイベント ID（拒否されたものも含む）
// - admitted: platformEventId → inputId。同じ ID の再投入には replayed: true を返す（冪等性の再現）
// - failNextSubmit: 次の 1 回だけ投入を失敗させる / setRefuseSubmit: 解除するまで毎回 HTTP エラーで拒否する
// - enqueue: claimDeliveries が返す送信待ちの配信を積む（limit 件ずつ取り出される）
// - setReceiptError: 受領報告を deliveryId ごとに失敗させる
// destinationKey は宛先（テナント/チャネル）の識別子で、状態ファイルの分離キーにもなる。
function fakeControlPlane(destinationKey = 'cp|tenant-a|chan-1') {
  const register: unknown[] = [];
  const submit: ManagedInboundEvent[] = [];
  const attempts: string[] = [];
  const receipts: Array<{ deliveryId: string; receipt: unknown }> = [];
  const admitted = new Map<string, string>();
  let queue: ManagedClaimedDelivery[] = [];
  let disconnectCalls = 0;
  let submitError: (Error & { status?: number; code?: string }) | undefined;
  let refuseSubmit: { status: number; code?: string } | undefined;
  let submitAttempts = 0;
  let receiptError:
    | ((
        deliveryId: string,
      ) => (Error & { status?: number; code?: string }) | undefined)
    | undefined;
  const controlPlane: ManagedChannelControlPlane = {
    destinationKey,
    register: async (request) => {
      register.push(request);
    },
    disconnect: async () => {
      disconnectCalls += 1;
    },
    submitInbound: async (event) => {
      submitAttempts += 1;
      attempts.push(event.platformEventId);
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
    claimDeliveries: async (limit) => queue.splice(0, limit),
    receipt: async (deliveryId, receipt) => {
      const error = receiptError?.(deliveryId);
      if (error) throw error;
      receipts.push({ deliveryId, receipt });
    },
  };
  return {
    controlPlane,
    register,
    submit,
    attempts,
    receipts,
    disconnectCalls: () => disconnectCalls,
    enqueue: (deliveries: ManagedClaimedDelivery[]) => {
      queue = deliveries;
    },
    failNextSubmit: (error: Error & { status?: number; code?: string }) => {
      submitError = error;
    },
    submitAttempts: () => submitAttempts,
    // Simulate an admission the server committed but whose answer was lost:
    // the next re-submission of this event answers replayed, not fresh.
    // サーバーは受け付けを確定したが、その応答が失われた状況を模擬する:
    // このイベントの次の再投入は、新規ではなく replayed（再実行済み）として応答される。
    markAdmitted: (eventId: string) => {
      admitted.set(eventId, `input-${admitted.size + 1}`);
    },
    setRefuseSubmit: (value: { status: number; code?: string } | undefined) => {
      refuseSubmit = value;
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
  };
}

// 【補足】ManagedWecomAdapterDeps（SDK 接続・送信・ロック・時刻・ログ）の偽物。
// - push(): SDK からメッセージが届いたことを模擬（アダプターが渡した onMessage を直接呼ぶ）
// - kick(): サーバーからの強制切断を模擬（onStopped を呼ぶ）
// - setBehavior('fail'): sendMessage を失敗させる / setConnected: 接続状態を切り替える
// now() は固定時刻を返し、テスト結果を時刻に依存させない。
function fakeDeps(hooks: { log?: (line: string) => void } = {}) {
  let handler: ((messageId: string, data: string) => void) | undefined;
  let stopped: ((reason: string) => void) | undefined;
  const sent: Array<{ chatId: string; text: string }> = [];
  let behavior: 'ok' | 'fail' = 'ok';
  let connected = false;
  const deps: ManagedWecomAdapterDeps = {
    createStreamClient: (_settings, onMessage, onStopped) => {
      handler = onMessage;
      stopped = onStopped;
      return {
        connect: async () => {
          connected = true;
        },
        disconnect: () => {
          connected = false;
        },
      };
    },
    sendMessage: async (chatId, text) => {
      sent.push({ chatId, text });
      if (behavior === 'fail') {
        throw new Error('send failed');
      }
    },
    isConnected: () => connected,
    lock: async () => async () => {},
    now: () => 1_750_000_000_000,
    log: hooks.log ?? (() => {}),
  };
  return {
    deps,
    sent,
    push: (messageId: string, data: string) => handler!(messageId, data),
    kick: (reason = 'a new connection displaced this one (server kick)') =>
      stopped!(reason),
    setBehavior: (value: 'ok' | 'fail') => {
      behavior = value;
    },
    setConnected: (value: boolean) => {
      connected = value;
    },
  };
}

// 【補足】送信箱から claim される配信 1 件を作る。segments 個の断片（ordinal 0, 1, ...）を持ち、
// 宛先（replyContext）は user-1。
function delivery(
  deliveryId: string,
  segments: number,
): ManagedClaimedDelivery {
  return {
    deliveryId,
    replyContext: {
      chatId: 'user-1',
      senderId: 'user-1',
      botId: 'bot-1',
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
  const dir = mkdtempSync(join(tmpdir(), 'managed-wecom-'));
  tempDirs.push(dir);
  return dir;
}
// The state store lives under getGlobalQwenDir(), not the workspace cwd; keep
// it inside the sandbox so a run never writes channel state into the real
// global Qwen directory.
// 状態ストアは作業ディレクトリ cwd ではなく getGlobalQwenDir() の下に置かれる。
// テスト実行が本物のグローバル Qwen ディレクトリにチャネル状態を書かないよう、一時ディレクトリ内に閉じ込める。
beforeEach(() => {
  vi.stubEnv('QWEN_HOME', tempCwd());
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// 【補足】偽物の依存でアダプターを作り connect() まで済ませる共通ヘルパー。
// pollLoop: false で自動ポーリングを止め、テストが adapter.tick() を明示的に呼んで 1 周ずつ進める。
// 同じ cwd を渡すと同じ状態ファイルを使うので、「再起動」を 2 回呼び出すことで再現できる。
async function connectedAdapter(
  cwd = tempCwd(),
  hooks: { log?: (line: string) => void } = {},
) {
  const plane = fakeControlPlane();
  const fake = fakeDeps(hooks);
  const adapter = new ManagedWecomAdapter({
    name: 'wecom-1',
    cwd,
    config: CONFIG,
    controlPlane: plane.controlPlane,
    deps: fake.deps,
    pollLoop: false,
  });
  await adapter.connect();
  return { adapter, plane, fake };
}

// 【補足】アダプターの private な state から、受付済み未投入（pending）のイベント ID 一覧を取り出す。
// `as unknown as {...}` は型チェックを回避して内部状態を覗くためのキャスト（テスト専用の手法）。
function pendingOf(adapter: ManagedWecomAdapter): string[] {
  const state = (
    adapter as unknown as { state: { pending: Array<{ eventId: string }> } }
  ).state;
  return state.pending.map((entry) => entry.eventId);
}

// 【補足】受信側: フレームの受付・重複排除・ポリシー判定・本文の切り詰め・投入失敗時の分類
// （一時的/決定的/再登録/ワークスペース停止）・再起動とロック喪失の扱いを検証する。
// 用語: claim = 処理を引き受けて状態ファイルに記録すること、stage = 受付、submit = コントロールプレーンへの投入、
// stall = 同じ原因の拒否が続いたため受信を一時停止すること、held = 停止の原因になった保持中の claim。
describe('managed WeCom adapter inbound', () => {
  // 【補足】基本形: フレームが 1 回だけ投入され、platformEventId は 'wecom:' + msgid になる。
  // 同じ msgid が再び届いても recent（最近処理した ID の窓）で重複と判定され、投入されない。
  it('admits a bot message once and dedupes a redelivery', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('msg-1', messageData());
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.platformEventId).toBe('wecom:msg-1');
    expect(plane.submit[0]!.chatId).toBe('user-1');
    expect(plane.submit[0]!.text).toBe('hello agent');
    expect(plane.submit[0]!.senderId).toBe('user-1');
    // The same platform event pushed again admits nothing new.
    // 同じプラットフォームイベントがもう一度届いても、新たには何も受け付けない。
    fake.push('msg-1', messageData());
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】connect() 時のコントロールプレーンへの登録内容（プラットフォーム・アカウント・送信者ポリシー）を固定する。
  it('registers the wecom platform, botId account and resolved policy', async () => {
    const { adapter, plane } = await connectedAdapter();
    expect(plane.register).toHaveLength(1);
    expect(plane.register[0]).toEqual({
      platform: 'wecom',
      accountId: 'bot-1',
      accountGeneration: 1,
      policy: {
        adapter: 'wecom',
        senderPolicy: 'allowlist',
        allowedSenders: ['user-1'],
        dispatchMode: 'followup',
      },
    });
    await adapter.disconnect();
  });

  it(
    'routes a single-chat frame without chatid on the sender userid',
    { timeout: 20_000 },
    async () => {
      const { adapter, plane, fake } = await connectedAdapter();
      // The SDK's send contract addresses a single chat by the user's userid;
      // the frame carries no chatid, so scope, reply context and the send target
      // must all carry the fallback id.
      // SDK の送信の契約では、1 対 1 チャットはユーザーの userid で宛先指定する。
      // フレームに chatid が無いので、scope・返信コンテキスト・送信先のすべてが代替 ID（userid）を持つ必要がある。
      fake.push('msg-1', messageData());
      await adapter.tick();
      const event = plane.submit[0]!;
      expect(event.chatId).toBe('user-1');
      expect(event.threadId).toBe('user-1');
      expect(event.scope).toEqual({
        kind: 'chat_thread',
        senderId: null,
        chatId: 'user-1',
        threadId: 'user-1',
      });
      expect(event.replyContext).toEqual({
        chatId: 'user-1',
        senderId: 'user-1',
        botId: 'bot-1',
      });
      plane.enqueue([delivery('d1', 1)]);
      await adapter.tick();
      expect(fake.sent).toEqual([{ chatId: 'user-1', text: 'segment 0' }]);
      await adapter.disconnect();
    },
  );

  it('uses an explicit chatid when the frame carries one', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('msg-1', messageData({ chatid: 'chat-explicit' }));
    await adapter.tick();
    expect(plane.submit[0]!.chatId).toBe('chat-explicit');
    expect((plane.submit[0]!.replyContext as { chatId: string }).chatId).toBe(
      'chat-explicit',
    );
    await adapter.disconnect();
  });

  it('drops a group frame under the private-chat policy', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.push(
      'grp',
      messageData({ msgid: 'grp', chattype: 'group', chatid: 'group-1' }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(pendingOf(adapter)).toEqual([]);
    expect(lines.some((line) => line.includes('private chats only'))).toBe(
      true,
    );
    await adapter.disconnect();
  });

  it('skips a non-text message with a msgtype diagnostic', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.push(
      'img',
      messageData({ msgid: 'img', msgtype: 'image', text: undefined }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(
      lines.some((line) =>
        line.includes('is not a text frame (msgtype image)'),
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  it('skips a frame without a sender userid', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('nouser', messageData({ msgid: 'nouser', from: {} }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  it('skips a sender outside the allowlist', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'intruder',
      messageData({ msgid: 'intruder', from: { userid: 'intruder' } }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  it('an open policy admits any sender; disabled admits none', async () => {
    const openPlane = fakeControlPlane();
    const openFake = fakeDeps();
    const open = new ManagedWecomAdapter({
      name: 'wecom-open',
      cwd: tempCwd(),
      config: { ...CONFIG, privatePolicy: 'open' },
      controlPlane: openPlane.controlPlane,
      deps: openFake.deps,
      pollLoop: false,
    });
    await open.connect();
    openFake.push(
      'stranger',
      messageData({ msgid: 'stranger', from: { userid: 'stranger' } }),
    );
    await open.tick();
    expect(openPlane.submit.map((event) => event.senderId)).toEqual([
      'stranger',
    ]);
    await open.disconnect();

    const disabledPlane = fakeControlPlane();
    const disabledFake = fakeDeps();
    const disabled = new ManagedWecomAdapter({
      name: 'wecom-disabled',
      cwd: tempCwd(),
      config: { ...CONFIG, privatePolicy: 'disabled' },
      controlPlane: disabledPlane.controlPlane,
      deps: disabledFake.deps,
      pollLoop: false,
    });
    await disabled.connect();
    disabledFake.push('m1', messageData({ msgid: 'm1' }));
    await disabled.tick();
    expect(disabledPlane.submit).toHaveLength(0);
    await disabled.disconnect();
  });

  it('re-drives a lost admission answer without rebuilding the event', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    fake.push('msg-4', messageData({ msgid: 'msg-4' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    // The claim survives; the next tick re-drives the identical event.
    // claim は残る。次の tick でまったく同じイベントを再投入する。
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.platformEventId).toBe('wecom:msg-4');
    await adapter.disconnect();
  });

  it('re-drives a persisted admission after a restart, without a stream redelivery', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.failNextSubmit(
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.fake.push('msg-9', messageData({ msgid: 'msg-9' }));
    await first.adapter.tick();
    expect(first.plane.submit).toHaveLength(0);
    await first.adapter.disconnect();

    // A fresh process loads the same state. The SDK pushed the message once
    // and the provider never redelivers, so the re-drive must come from the
    // event persisted in the claim — nothing is pushed to this stream.
    // 新しいプロセスが同じ状態を読み込む。SDK はメッセージを 1 回しか届けず、プロバイダーも再配信しないので、
    // 再投入は claim に永続化されたイベントから行わなければならない — このストリームには何も届かない。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit).toHaveLength(1);
    expect(second.plane.submit[0]!.platformEventId).toBe('wecom:msg-9');
    expect(second.plane.submit[0]!.text).toBe('hello agent');
    expect(
      (second.plane.submit[0]!.replyContext as { chatId: string }).chatId,
    ).toBe('user-1');
    await second.adapter.disconnect();
  });

  it('persists the frame at acceptance so a hard kill before the next tick does not lose it', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.fake.push('m1', messageData({ msgid: 'm1' }));
    // Hard-kill shape: no tick and no disconnect on the first adapter. A fresh
    // process reads only the persisted state file.
    // 強制終了（hard kill）の再現: 1 つ目のアダプターでは tick も disconnect もしない。
    // 新しいプロセスは永続化された状態ファイルだけを読む。
    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual([
      'hello agent',
    ]);
    await second.adapter.disconnect();
  });

  // 【補足】受信本文の上限は「文字数（UTF-16 単位）32,000」と「JSON にしたときのバイト数 61,440」の 2 つ。
  // 以下のテスト群は、どちらの上限でも切り詰めが正しく、文字（コードポイント）を途中で割らず、
  // 末尾に切り詰め注記（CHANNEL_INBOUND_TRUNCATION_NOTICE）が付くことを確認する。
  it('truncates an over-long inbound text to the wire bound and marks it', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'msg-long',
      messageData({ msgid: 'msg-long', text: { content: 'x'.repeat(32_001) } }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    // The notice is reserved inside the char cap: the core shrinks by the
    // notice's length so the marked result still fits the 32,000-unit bound.
    // 切り詰め注記の分は文字数上限の内側に確保される: 本体は注記の長さだけ短くされるので、
    // 注記を付けた結果も 32,000 単位（UTF-16 コード単位）の上限に収まる。
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(text).toBe(
      'x'.repeat(32_000 - CHANNEL_INBOUND_TRUNCATION_NOTICE.length) +
        CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    expect(text).toHaveLength(32_000);
    await adapter.disconnect();
  });

  it('admits a fitting inbound text unchanged, with no truncation notice', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const content = 'a short message that fits both bounds';
    fake.push('msg-fit', messageData({ msgid: 'msg-fit', text: { content } }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.text).toBe(content);
    expect(plane.submit[0]!.text).not.toContain(
      CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    await adapter.disconnect();
  });

  it('clamps a CJK text to the byte envelope even under the character bound', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // The leading ASCII byte makes the 61,440-byte budget land MID-code-point
    // for the 3-byte CJK char, so the code-point walk must actually reject a
    // partial character instead of landing on an exact boundary.
    // 先頭の ASCII 1 バイトのせいで、61,440 バイトの予算が 3 バイトの CJK 文字の「途中」に来る。
    // そのためコードポイント単位の走査は、ちょうど境界に止まるのではなく、途中までの文字を実際に除外する必要がある。
    fake.push(
      'msg-cjk',
      messageData({
        msgid: 'msg-cjk',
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
    // 注記のエスケープ後バイト数（73）を 61,440 バイトの予算から差し引くと、本体用は 61,367 バイト:
    // 'a' + floor((61367-1)/3) = 20,455 文字の CJK 文字になる。
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(text).toBe(
      'a' + '中'.repeat(20_455) + CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    await adapter.disconnect();
  });

  it('the byte cut keeps astral code points whole at a mid-pair budget', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'msg-astral',
      messageData({
        msgid: 'msg-astral',
        text: { content: 'a' + '😀'.repeat(20_000) },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    // Core budget 61,367 bytes: 'a' + floor((61367-1)/4) = 15,341 astral chars
    // (4 bytes each), whole pairs, then the notice.
    // 本体の予算 61,367 バイト: 'a' + floor((61367-1)/4) = 15,341 個のアストラル文字（BMP 外の文字、
    // 各 4 バイト）をサロゲートペアごと丸ごと残し、その後に注記を付ける。
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    // The exact prefix pins whole astral pairs (a lone surrogate would change
    // the repeated '😀' run); no separate surrogate regex here, since valid
    // astral characters are themselves surrogate pairs.
    // 接頭辞を完全一致で確認することで、アストラル文字のペアが丸ごと残っていることを固定する（孤立サロゲートが
    // あれば '😀' の繰り返しが変わってしまう）。正しいアストラル文字自体がサロゲートペアなので、
    // ここでは別途サロゲートの正規表現は使わない。
    expect(text).toBe(
      'a' + '😀'.repeat(15_341) + CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    await adapter.disconnect();
  });

  it('clamps escape-heavy text by its JSON-serialized length', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Each control character costs six bytes in the JSON envelope but one
    // UTF-16 unit; the raw length sits far under the byte budget while the
    // serialized length overflows it.
    // 制御文字は UTF-16 では 1 単位だが、JSON にすると \u0001 のように 6 バイトになる。
    // 生の長さはバイト予算よりはるかに小さいが、シリアライズ後の長さは予算を超える。
    fake.push(
      'msg-esc',
      messageData({
        msgid: 'msg-esc',
        text: { content: '\u0001'.repeat(20_000) },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    expect(text.length).toBeLessThan(20_000);
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    // Core budget 61,367 escaped bytes: floor(61367/6) = 10,227 control chars
    // (six escaped bytes each), then the notice.
    // 本体の予算 61,367 エスケープ後バイト: floor(61367/6) = 10,227 個の制御文字
    // （それぞれエスケープ後 6 バイト）、その後に注記。
    expect(text).toBe(
      String.fromCharCode(1).repeat(10_227) + CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    expect(
      Buffer.byteLength(JSON.stringify(text), 'utf8') - 2,
    ).toBeLessThanOrEqual(64 * 1024 - 4096);
    // Maximality (lower bound): one more control character would overflow the
    // escaped-byte budget, so the clamp is the largest fitting prefix. An
    // over-truncation by even one code point still satisfies the upper bound
    // above but fails here.
    // 最大性（下限）: もう 1 文字制御文字を足すとエスケープ後バイト予算を超えるので、切り詰め結果は
    // 収まる中で最長の接頭辞である。1 コードポイントでも切り詰めすぎると、上の上限チェックは通るが
    // ここで失敗する。
    expect(
      Buffer.byteLength(JSON.stringify(text + String.fromCharCode(1)), 'utf8') -
        2,
    ).toBeGreaterThan(64 * 1024 - 4096);
    await adapter.disconnect();
  });

  it('does not admit a lone surrogate at the character-cap boundary', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Over-long content whose core slice (at the reduced char cap) lands on a
    // high surrogate: the clamp must back it off rather than admit a lone
    // surrogate, then append the notice. The astral run keeps the total past
    // the char cap so truncation actually fires.
    // 長すぎる本文で、（縮めた文字数上限での）本体の切り出し位置がちょうど上位サロゲートに来るケース:
    // 切り詰めは孤立サロゲートを受け入れずに 1 つ手前へ戻し、その後に注記を付けなければならない。
    // アストラル文字の連続で全体を文字数上限より長くし、実際に切り詰めが発生するようにしている。
    const coreCharLimit = 32_000 - CHANNEL_INBOUND_TRUNCATION_NOTICE.length;
    fake.push(
      'msg-surr',
      messageData({
        msgid: 'msg-surr',
        text: {
          content: 'x'.repeat(coreCharLimit - 1) + '\u{1F600}'.repeat(100),
        },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    expect(text.endsWith(CHANNEL_INBOUND_TRUNCATION_NOTICE)).toBe(true);
    expect(text).toBe(
      'x'.repeat(coreCharLimit - 1) + CHANNEL_INBOUND_TRUNCATION_NOTICE,
    );
    expect(/[\uD800-\uDFFF]/.test(text)).toBe(false);
    await adapter.disconnect();
  });

  // 【補足】投入が決定的に拒否された（再試行しても結果が変わらない）場合は、claim を捨ててログに残し、
  // 以降の tick で再投入しない。ここからは拒否の種類ごとの扱いを確認するテストが続く。
  it('drops a deterministically refused admission visibly, never re-driving it', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 400 });
    fake.push('msg-poison', messageData({ msgid: 'msg-poison' }));
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(1);
    expect(plane.submit).toHaveLength(0);
    // The claim is gone, so a later tick never re-drives it.
    // claim は消えているので、後の tick で再投入されることはない。
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(1);
    // The rest of the inbound still flows once the refusal clears.
    // 拒否が解消されれば、残りの受信は通常どおり流れる。
    plane.setRefuseSubmit(undefined);
    fake.push('msg-fine', messageData({ msgid: 'msg-fine' }));
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(2);
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:msg-fine',
    ]);
    await adapter.disconnect();
  });

  it('re-registers after an admission is refused as not registered, keeping the event', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('not registered'), {
        status: 404,
        code: 'channel_not_found',
      }),
    );
    fake.push('msg-reg', messageData({ msgid: 'msg-reg' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    const registersBefore = plane.register.length;
    // The claim is kept and the generation reset; the next tick re-registers
    // first, then re-drives the identical event.
    // claim は保持され、世代（generation）はリセットされる。次の tick はまず再登録し、
    // それからまったく同じイベントを再投入する。
    await adapter.tick();
    expect(plane.register.length).toBeGreaterThan(registersBefore);
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:msg-reg',
    ]);
    await adapter.disconnect();
  });

  it('re-registers after a 409 channel_disconnected refusal, keeping the event', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('disconnected'), {
        status: 409,
        code: 'channel_disconnected',
      }),
    );
    fake.push('msg-disc', messageData({ msgid: 'msg-disc' }));
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:msg-disc',
    ]);
    await adapter.disconnect();
  });

  it('re-registers after a 409 channel_generation_unregistered refusal, keeping the event', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('generation mismatch'), {
        status: 409,
        code: 'channel_generation_unregistered',
      }),
    );
    fake.push('msg-gen', messageData({ msgid: 'msg-gen' }));
    await adapter.tick();
    // A generation mismatch is a registration refusal, not a per-message
    // verdict: the claim is kept and the generation reset, never dropped.
    // 世代の不一致は登録の拒否であって、メッセージ単位の判定ではない:
    // claim は保持され、世代はリセットされる。捨てられることはない。
    expect(plane.submit).toHaveLength(0);
    expect(pendingOf(adapter)).toEqual(['wecom:msg-gen']);
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:msg-gen',
    ]);
    await adapter.disconnect();
  });

  it('stalls admission on consecutive workspace_not_found refusals instead of dropping every message', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m1', messageData({ msgid: 'm1', text: { content: 'first' } }));
    fake.push('m2', messageData({ msgid: 'm2', text: { content: 'second' } }));
    fake.push('m3', messageData({ msgid: 'm3', text: { content: 'third' } }));
    await adapter.tick();
    // The first refusal drops as the sacrifice; the second holds and stalls,
    // so the third message is never attempted.
    // 最初の拒否は「犠牲」として捨てられ、2 回目は保持（held）されて受信が停止（stall）する。
    // そのため 3 通目は試行されない。
    expect(plane.submitAttempts()).toBe(2);
    expect(plane.submit).toHaveLength(0);
    // During the stall the gate drops new frames — the provider never
    // redelivers, so the loss is the price of the broken binding; the frame
    // must not be staged.
    // 停止中、ゲートは新しいフレームを捨てる — プロバイダーは再配信しないので、この消失は
    // 壊れた紐付け（binding）の代償である。フレームを受付（stage）してはならない。
    fake.push('m4', messageData({ msgid: 'm4', text: { content: 'fourth' } }));
    expect(pendingOf(adapter)).not.toContain('wecom:m4');
    await adapter.tick();
    // One held-claim probe per tick; the mail behind the stall stays unattempted.
    // 1 tick につき保持中の claim を 1 回だけ試す（probe）。停止の後ろに並ぶメッセージは試行されないまま。
    expect(plane.submitAttempts()).toBe(3);
    expect(plane.submit).toHaveLength(0);
    // The binding answers again: the held claim and the backlog flow. m3 was
    // persisted as a claim when the stall armed, so this tick lifts the stall
    // and re-drives it from pending; m4 was dropped during the stall and only
    // flows when the user sends it again.
    // 紐付けが再び応答するようになる: 保持中の claim と溜まった分が流れる。m3 は停止が始まったときに
    // claim として永続化されていたので、この tick で停止が解除され pending から再投入される。
    // m4 は停止中に捨てられたので、ユーザーがもう一度送ったときに初めて流れる。
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    fake.push('m4', messageData({ msgid: 'm4', text: { content: 'fourth' } }));
    await adapter.tick();
    expect(plane.submit.map((event) => event.text)).toEqual([
      'second',
      'third',
      'fourth',
    ]);
    await adapter.disconnect();
  });

  it('restores the workspace stall from the persisted held claim across a restart', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    first.fake.push(
      'm1',
      messageData({ msgid: 'm1', text: { content: 'first' } }),
    );
    first.fake.push(
      'm2',
      messageData({ msgid: 'm2', text: { content: 'held' } }),
    );
    await first.adapter.tick();
    expect(first.plane.submitAttempts()).toBe(2);
    await first.adapter.disconnect();

    // The restart re-arms the stall from the persisted held marker. The held
    // re-drive meets a transient 503 (no verdict) while new mail arrives behind
    // the stall — that mail must not be admitted to the still-broken binding.
    // 再起動時に、永続化された held 印から停止状態が復元される。保持中の claim の再投入が一時的な 503
    // （判定なし）に当たる間に、停止の後ろに新しいメッセージが届く — それをまだ壊れている紐付けに
    // 受け入れさせてはならない。
    const second = await connectedAdapter(cwd);
    second.plane.setRefuseSubmit({ status: 503 });
    second.fake.push(
      'm3',
      messageData({ msgid: 'm3', text: { content: 'behind' } }),
    );
    expect(pendingOf(second.adapter)).not.toContain('wecom:m3');
    await second.adapter.tick();
    expect(second.plane.submitAttempts()).toBe(1);
    expect(second.plane.submit).toHaveLength(0);
    // The binding answers again: this tick lifts the stall and admits the held
    // claim; the mail dropped during the stall flows when sent again.
    // 紐付けが再び応答する: この tick で停止が解除され、保持中の claim が受け付けられる。
    // 停止中に捨てられたメッセージは、再送されたときに流れる。
    second.plane.setRefuseSubmit(undefined);
    await second.adapter.tick();
    second.fake.push(
      'm3',
      messageData({ msgid: 'm3', text: { content: 'behind' } }),
    );
    await second.adapter.tick();
    expect(second.plane.submit.map((event) => event.text)).toEqual([
      'held',
      'behind',
    ]);
    await second.adapter.disconnect();
  });

  it('a replayed admission answer does not reset the refusal streak', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m1', messageData({ msgid: 'm1' }));
    fake.push('m2', messageData({ msgid: 'm2' }));
    await adapter.tick();
    // m1 dropped as the first-occurrence sacrifice; m2 held and the stall armed.
    // m1 は初回の犠牲として捨てられ、m2 は保持されて停止が始まった。
    expect(plane.submitAttempts()).toBe(2);
    // The server actually committed m2's admission; only the answer was lost,
    // so the held claim's re-submission answers replayed rather than fresh.
    // サーバーは実際には m2 の受け付けを確定していて、応答だけが失われた。
    // そのため保持中の claim の再投入は、新規ではなく replayed として応答される。
    plane.markAdmitted('wecom:m2');
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    // A replay proves nothing about the binding: the streak must stand. The
    // next instance-scoped refusal therefore re-stalls on its FIRST occurrence
    // instead of paying another sacrifice.
    // replay（再実行済み応答）は紐付けについて何も証明しない: 連続拒否カウント（streak）は維持されなければならない。
    // したがって次のインスタンス単位の拒否は、もう 1 通犠牲を払うのではなく、最初の 1 回目で再び停止する。
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m3', messageData({ msgid: 'm3' }));
    await adapter.tick();
    // The stall re-armed, so a further frame is dropped at the gate. Had the
    // replay reset the streak, m3 would have dropped as a fresh sacrifice and
    // this frame would have been staged.
    // 停止が再開したので、さらに届いたフレームはゲートで捨てられる。もし replay で streak がリセット
    // されていたら、m3 が新たな犠牲として捨てられ、このフレームは受付されていたはず。
    fake.push('m4', messageData({ msgid: 'm4' }));
    expect(pendingOf(adapter)).not.toContain('wecom:m4');
    await adapter.disconnect();
  });

  it('lifts the stall when the held claim drops on a per-message verdict', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m1', messageData({ msgid: 'm1' }));
    fake.push('m2', messageData({ msgid: 'm2' }));
    await adapter.tick();
    expect(plane.submitAttempts()).toBe(2);
    // The held claim meets a deterministic per-message verdict: it drops, no
    // probe remains, and the stall must lift so later mail flows.
    // 保持中の claim がメッセージ単位の決定的な判定に当たる: それは捨てられ、試す対象が無くなるので、
    // 停止は解除されて後のメッセージが流れなければならない。
    plane.setRefuseSubmit({ status: 400 });
    await adapter.tick();
    plane.setRefuseSubmit(undefined);
    fake.push('m3', messageData({ msgid: 'm3' }));
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:m3',
    ]);
    await adapter.disconnect();
  });

  it('probes the held claim before an unheld claim that never settles', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Seed an earlier UNHELD claim and a later HELD claim coexisting, with the
    // stall armed — the shape the held-first sort exists for. Without the
    // sort, the unheld m1 (whose answer never comes) would shadow the one
    // probe per tick and wedge the held claim's admission across ticks.
    // 先の「未保持（unheld）」の claim と後の「保持（held）」の claim が共存し、停止が有効な状態を用意する —
    // held を先に並べるソートが存在する理由となる形。ソートが無いと、応答が永遠に来ない未保持の m1 が
    // 1 tick 1 回の試行枠を奪い、保持中の claim の受け付けが tick をまたいで詰まってしまう。
    fake.push('m1', messageData({ msgid: 'm1' }));
    fake.push('m2', messageData({ msgid: 'm2' }));
    const priv = adapter as unknown as {
      state: {
        pending: Array<{ eventId: string; held?: boolean }>;
        instanceRefusals?: number;
      };
      instanceStalled: boolean;
    };
    priv.state.pending = priv.state.pending.map((entry) =>
      entry.eventId === 'wecom:m2' ? { ...entry, held: true } : entry,
    );
    priv.state.instanceRefusals = 2;
    priv.instanceStalled = true;
    // A transient refusal settles neither claim: the tick must probe exactly
    // the held one, and only it.
    // 一時的な拒否ではどちらの claim も決着しない: tick は保持中の claim だけを、ちょうど 1 回試さなければならない。
    plane.setRefuseSubmit({ status: 503 });
    await adapter.tick();
    expect(plane.attempts.slice(-1)).toEqual(['wecom:m2']);
    expect(plane.submitAttempts()).toBe(1);
    await adapter.disconnect();
  });

  it('drops a persisted claim whose sender the restarted policy revoked', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.failNextSubmit(
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.fake.push('m1', messageData({ msgid: 'm1' }));
    await first.adapter.tick();
    await first.adapter.disconnect();

    // The restarted policy no longer allows the sender: the persisted claim
    // drops visibly rather than drive a Session the current policy forbids.
    // 再起動後のポリシーではその送信者が許可されていない: 永続化された claim は、現在のポリシーが禁じる
    // Session を動かすのではなく、ログに残して（目に見える形で）捨てられる。
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const second = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: { ...CONFIG, allowedUsers: [] },
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await second.connect();
    await second.tick();
    expect(plane.submit).toHaveLength(0);
    expect(pendingOf(second)).toEqual([]);
    await second.disconnect();
  });

  it('a frame redelivered while its claim is pending is not staged twice', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push('m1', messageData({ msgid: 'm1' }));
    // The claim is staged (pending) but not yet submitted — no tick has run.
    // claim は受付済み（pending）だがまだ投入されていない — tick はまだ走っていない。
    expect(pendingOf(adapter)).toEqual(['wecom:m1']);
    // The SDK pushes the same frame again (its admission answer was lost).
    // SDK が同じフレームをもう一度届ける（受け付けの応答が失われた場合など）。
    fake.push('m1', messageData({ msgid: 'm1' }));
    expect(pendingOf(adapter)).toEqual(['wecom:m1']); // not staged twice （二重に受付されない）
    await adapter.tick();
    expect(plane.submit).toHaveLength(1); // submitted exactly once （投入はちょうど 1 回）
    await adapter.disconnect();
  });

  it('a failed claim save loses exactly one frame, logs the loss, and leaves no in-memory claim', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    const store = (
      adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store;
    const realSave = store.save.bind(store);
    const saveSpy = vi
      .spyOn(store, 'save')
      .mockImplementation((state: unknown) => {
        if ((state as { pending: unknown[] }).pending.length > 0) {
          throw new Error('disk full');
        }
        realSave(state);
      });
    // The claim write fails: the provider never redelivers, so the frame is
    // lost — but no claim may remain in memory, and the loss must be logged.
    // claim の書き込みが失敗する: プロバイダーは再配信しないので、フレームは失われる —
    // ただしメモリ上に claim が残ってはならず、消失はログに記録されなければならない。
    fake.push('m1', messageData({ msgid: 'm1' }));
    expect(pendingOf(adapter)).toEqual([]);
    expect(
      lines.some(
        (line) =>
          line.includes('could not durably accept message m1') &&
          line.includes('does not redeliver'),
      ),
    ).toBe(true);
    // A second push while the save still fails is also lost, never staged.
    // 保存が失敗し続けている間の 2 回目の受信も失われ、受付されることはない。
    fake.push('m1', messageData({ msgid: 'm1' }));
    expect(pendingOf(adapter)).toEqual([]);
    saveSpy.mockRestore();
    // The save succeeds now: a later copy of the frame is staged durably —
    // the failed save must not have poisoned the dedupe window.
    // 今度は保存が成功する: 後から届いた同じフレームは永続的に受付される —
    // 失敗した保存が重複排除の窓（recent）を汚染していてはならない。
    fake.push('m1', messageData({ msgid: 'm1' }));
    expect(pendingOf(adapter)).toEqual(['wecom:m1']);
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:m1',
    ]);
    await adapter.disconnect();
  });

  it('the no-claim-slot drop logs once per outage and re-arms on recovery', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    // Fill the claim table without settling anything.
    // 何も決着させずに claim の表を満杯にする。
    for (let i = 0; i < MANAGED_WECOM_PENDING_LIMIT; i += 1) {
      fake.push(`m${i}`, messageData({ msgid: `m${i}` }));
    }
    expect(pendingOf(adapter)).toHaveLength(MANAGED_WECOM_PENDING_LIMIT);
    fake.push('over', messageData({ msgid: 'over' }));
    fake.push('over2', messageData({ msgid: 'over2' }));
    const slotLines = lines.filter((line) =>
      line.includes('no durable claim slot'),
    );
    expect(slotLines).toHaveLength(1);
    expect(slotLines[0]).toContain('does not redeliver');
    // Recovery: one admission frees a slot and re-arms the line.
    // 回復: 1 件の受け付けで空きができ、ログ行の出力が再び有効になる（latch が再設定される）。
    await adapter.tick();
    fake.push('over', messageData({ msgid: 'over' }));
    expect(pendingOf(adapter)).toContain('wecom:over');
    await adapter.disconnect();
    expect(plane.submit.length).toBeGreaterThan(0);
  });

  it('refuses new frames during a re-registration outage so none is staged-and-lost', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.failNextSubmit(
      Object.assign(new Error('not registered'), {
        status: 404,
        code: 'channel_not_found',
      }),
    );
    fake.push('m1', messageData({ msgid: 'm1' }));
    await adapter.tick();
    // The generation reset gates new frames until re-registration succeeds.
    // 世代のリセット中は、再登録が成功するまで新しいフレームがゲートで止められる。
    fake.push('m2', messageData({ msgid: 'm2' }));
    expect(pendingOf(adapter)).toEqual(['wecom:m1']);
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:m1',
    ]);
    // Re-registration done: new frames flow again.
    // 再登録完了: 新しいフレームが再び流れる。
    fake.push('m3', messageData({ msgid: 'm3' }));
    await adapter.tick();
    expect(plane.submit.map((event) => event.platformEventId)).toEqual([
      'wecom:m1',
      'wecom:m3',
    ]);
    await adapter.disconnect();
  });

  // 【補足】WeCom はボット 1 つにつき 1 接続しか認めず、新しい接続が古い接続を kick する。
  // kick されたアダプターは再接続せずに停止する（再接続すると今度は新しい側を追い出してしまう）。
  it('a kick stops the adapter', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (line) => lines.push(line),
    });
    fake.kick();
    expect(lines.some((line) => line.includes('adapter stopped'))).toBe(true);
    // A stopped adapter stages nothing and claims nothing.
    // 停止したアダプターは何も受付せず、何も claim しない。
    fake.push('m1', messageData({ msgid: 'm1' }));
    plane.enqueue([delivery('d1', 1)]);
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    await adapter.disconnect();
  });

  it('rejects connect when the lock is compromised during registration', async () => {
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
    const deps: ManagedWecomAdapterDeps = {
      ...fake.deps,
      lock: async (_directory, onCompromised) => {
        compromise = onCompromised;
        return async () => {};
      },
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps,
      pollLoop: false,
    });
    const connecting = adapter.connect();
    await new Promise((resolve) => setImmediate(resolve));
    compromise(); // lock lost while connect() awaits register （connect() が登録を待っている間にロックを失う）
    releaseRegister();
    // The CLI treats a resolved connect() as a healthy start; a compromised
    // adapter must reject so a supervisor can restart it, not park deaf.
    // CLI は connect() が resolve したら正常起動とみなす。ロックを失ったアダプターは reject しなければならない。
    // そうすれば監視側（supervisor）が再起動でき、何も受信しないまま居座ることがない。
    await expect(connecting).rejects.toThrow('stopped during connection');
  });

  it('stops persisting after the state lock is compromised', async () => {
    const cwd = tempCwd();
    let compromise!: () => void;
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    const plane = fakeControlPlane();
    const originalSubmit = plane.controlPlane.submitInbound.bind(
      plane.controlPlane,
    );
    plane.controlPlane.submitInbound = async (event) => {
      await submitGate;
      return originalSubmit(event);
    };
    const fake = fakeDeps();
    const deps: ManagedWecomAdapterDeps = {
      ...fake.deps,
      lock: async (_directory, onCompromised) => {
        compromise = onCompromised;
        return async () => {};
      },
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps,
      pollLoop: false,
    });
    await adapter.connect();
    // Stage a claim, then start a tick that parks inside submit's await.
    // claim を受付し、submit の await の中で止まる tick を開始する。
    fake.push('m1', messageData({ msgid: 'm1' }));
    const stateFile = adapter.stateFile;
    const before = readFileSync(stateFile, 'utf8');
    const ticking = adapter.tick();
    await new Promise((resolve) => setImmediate(resolve));
    // The lock is lost WHILE the tick is in flight; the post-await persist on
    // submit's success path must not rewrite the file the new owner holds.
    // tick の実行中にロックが失われる。submit 成功後の await 後の永続化処理は、
    // 新しい所有者が保持しているファイルを書き換えてはならない。
    compromise();
    releaseSubmit();
    await ticking.catch(() => {});
    expect(readFileSync(stateFile, 'utf8')).toBe(before);
  });
});

// 【補足】送信側: 送信箱から claim した配信を順番に送り、セグメントごとに受領（accepted/unknown/rejected）を
// 報告する流れと、受領報告が失われた場合の取り残し（orphan）エントリの再報告を検証する。
// 原則は「送信前に台帳へ記録し、結果が不明なら unknown として報告し、決して再送しない」。
describe('managed WeCom adapter outbox', () => {
  it('sends each segment in order and receipts each by ordinal', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d1', 3)]);
    await adapter.tick();
    expect(fake.sent).toEqual([
      { chatId: 'user-1', text: 'segment 0' },
      { chatId: 'user-1', text: 'segment 1' },
      { chatId: 'user-1', text: 'segment 2' },
    ]);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: expect.any(String),
          acceptedAt: 1_750_000_000_000,
        },
      },
      {
        deliveryId: 'd1',
        receipt: {
          outcome: 'accepted',
          ordinal: 1,
          providerMessageId: expect.any(String),
          acceptedAt: 1_750_000_000_000,
        },
      },
      {
        deliveryId: 'd1',
        receipt: {
          outcome: 'accepted',
          ordinal: 2,
          providerMessageId: expect.any(String),
          acceptedAt: 1_750_000_000_000,
        },
      },
    ]);
    await adapter.disconnect();
  });

  // 【補足】送信エラーは「届いたかどうか分からない」ので unknown として報告し、再送はしない
  // （再送するとユーザーに同じ返信が 2 回届く恐れがあるため）。
  it('reports a send failure as unknown and never resends', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.setBehavior('fail');
    plane.enqueue([delivery('d1', 2)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1); // the failing segment only （失敗したセグメントだけ）
    expect(plane.receipts).toEqual([
      { deliveryId: 'd1', receipt: { outcome: 'unknown' } },
    ]);
    // The next tick re-drives the receipt, never the send; the remaining
    // segment waits behind the settled one.
    // 次の tick では送信ではなく受領報告だけを再実行する。残りのセグメントは、
    // 決着したセグメントの後ろで待つ。
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    await adapter.disconnect();
  });

  it('rejects a delivery whose committed chatId is missing, without sending', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const broken = delivery('d1', 1);
    broken.replyContext = { senderId: 'user-1', botId: 'bot-1' };
    plane.enqueue([broken, delivery('d2', 1)]);
    await adapter.tick();
    expect(fake.sent).toEqual([{ chatId: 'user-1', text: 'segment 0' }]);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd1', receipt: { outcome: 'rejected' } },
      {
        deliveryId: 'd2',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: expect.any(String),
          acceptedAt: 1_750_000_000_000,
        },
      },
    ]);
    await adapter.disconnect();
  });

  it('refuses a reply whose sender the policy does not allow without sending', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const intruder = delivery('d1', 1);
    intruder.replyContext = {
      chatId: 'intruder',
      senderId: 'intruder',
      botId: 'bot-1',
    };
    plane.enqueue([intruder]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd1', receipt: { outcome: 'rejected' } },
    ]);
    await adapter.disconnect();
  });

  it('a refused rejection receipt does not abort the claimed batch', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.setReceiptError((deliveryId) =>
      deliveryId === 'd1'
        ? Object.assign(new Error('receipt lost'), { status: 503 })
        : undefined,
    );
    const broken = delivery('d1', 1);
    broken.replyContext = { senderId: 'user-1', botId: 'bot-1' };
    plane.enqueue([broken, delivery('d2', 1)]);
    await adapter.tick();
    // d1's rejection could not be reported; d2 still sends.
    // d1 の拒否（rejected）は報告できなかったが、d2 は引き続き送信される。
    expect(fake.sent).toEqual([{ chatId: 'user-1', text: 'segment 0' }]);
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual(['d2']);
    await adapter.disconnect();
  });

  it('stops the rest of a multi-segment delivery after a non-accepted segment', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.setBehavior('fail');
    plane.enqueue([delivery('d1', 3)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd1', receipt: { outcome: 'unknown' } },
    ]);
    await adapter.disconnect();
  });

  it('replays the persisted provider receipt on restart instead of settling unknown', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // The send succeeds but the receipt answer is lost: the entry stays
    // outbound with the accepted receipt persisted.
    // 送信は成功したが受領の応答が失われる: エントリは accepted の受領を永続化したまま outbound に残る。
    first.plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    first.plane.enqueue([delivery('d1', 1)]);
    await first.adapter.tick();
    expect(first.fake.sent).toHaveLength(1);
    await first.adapter.disconnect();

    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    // The restart replays the persisted accepted receipt — never a second
    // send, never an unknown downgrade.
    // 再起動時は永続化された accepted の受領をそのまま再報告する — 二重送信も、unknown への格下げもしない。
    expect(second.fake.sent).toHaveLength(0);
    expect(second.plane.receipts).toEqual([
      {
        deliveryId: 'd1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: expect.any(String),
          acceptedAt: 1_750_000_000_000,
        },
      },
    ]);
    await second.adapter.disconnect();
  });

  it('settles an outcome-less outbound entry unknown on restart', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // Hard-kill shape: the outbound entry is persisted before the send, and
    // the process dies before any outcome exists.
    // 強制終了の再現: outbound のエントリは送信前に永続化され、結果が出る前にプロセスが死ぬ。
    const state = (
      first.adapter as unknown as {
        state: { outbound: unknown[] };
        store: { save: (s: unknown) => void };
      }
    ).state;
    state.outbound = [
      { deliveryId: 'd-orphan', ordinal: 0, messageId: 'm-orphan' },
    ];
    (
      first.adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store.save(state);
    await first.adapter.disconnect();

    const second = await connectedAdapter(cwd);
    await second.adapter.tick();
    expect(second.fake.sent).toHaveLength(0);
    expect(second.plane.receipts).toEqual([
      { deliveryId: 'd-orphan', receipt: { outcome: 'unknown' } },
    ]);
    await second.adapter.disconnect();
  });

  it('drops a deterministically refused orphan receipt without wedging later ones', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    const state = (
      first.adapter as unknown as {
        state: { outbound: unknown[] };
        store: { save: (s: unknown) => void };
      }
    ).state;
    state.outbound = [
      { deliveryId: 'd-poison', ordinal: 0, messageId: 'm-poison' },
      { deliveryId: 'd-fine', ordinal: 0, messageId: 'm-fine' },
    ];
    (
      first.adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store.save(state);
    await first.adapter.disconnect();

    // Arm the refusal BEFORE connect: connect() itself drains orphaned
    // outbound, so the poison verdict must already be in place.
    // connect の「前に」拒否を設定する: connect() 自体が取り残された outbound を処理する（drain）ので、
    // 毒（poison）となる判定は事前に仕込んでおく必要がある。
    const plane = fakeControlPlane();
    plane.setReceiptError((deliveryId) =>
      deliveryId === 'd-poison'
        ? Object.assign(new Error('gone'), {
            status: 404,
            code: 'delivery_not_found',
          })
        : undefined,
    );
    const fake = fakeDeps();
    const second = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await second.connect();
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual(['d-fine']);
    // The dropped entry is gone from persisted outbound.
    // 捨てられたエントリは永続化された outbound から消えている。
    const persisted = JSON.parse(readFileSync(second.stateFile, 'utf8'));
    expect(persisted.outbound).toEqual([]);
    await second.disconnect();
  });

  it('re-registers after an orphan receipt is refused as not registered', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Create the orphan live: the send succeeds but the receipt answer is
    // lost, so the entry stays outbound with no reported receipt.
    // 取り残し（orphan）をその場で作る: 送信は成功するが受領の応答が失われるので、
    // エントリは受領未報告のまま outbound に残る。
    plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    plane.enqueue([delivery('d-orphan', 1)]);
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
    // エントリは保持され、世代はリセットされる。次の tick はまず再登録し、その後に再実行した受領報告が決着する。
    plane.setReceiptError(undefined);
    await adapter.tick();
    expect(plane.register.length).toBeGreaterThan(registersBefore);
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual([
      'd-orphan',
    ]);
    await adapter.disconnect();
  });

  it('an orphan receipt met by a transient refusal keeps the entry and replays it accepted', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Tick 1: the send succeeds but the receipt answer is lost, leaving an
    // orphan entry with a persisted ACCEPTED receipt.
    // tick 1: 送信は成功するが受領の応答が失われ、ACCEPTED の受領が永続化された取り残しエントリができる。
    plane.setReceiptError(() =>
      Object.assign(new Error('answer lost'), { status: 503 }),
    );
    plane.enqueue([delivery('d1', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toEqual([]);
    // Tick 2: the orphan replay meets a transient refusal too. The transient
    // arm CONTAINS it (keep the entry, log, proceed) — it must not fall through
    // to the deterministic drop (a dropped accepted receipt would settle a
    // delivered reply unknown) and must not abort the tick before the outbox is
    // pulled. So the tick resolves and the outbox poll still runs.
    // tick 2: 取り残しの再報告も一時的な拒否に当たる。一時的拒否の分岐はそれを封じ込める（エントリを保持し、
    // ログに残して先へ進む）— 決定的な破棄に落ちてはならない（accepted の受領を捨てると、届いた返信が
    // unknown で決着してしまう）し、送信箱を引く前に tick を中断してもならない。
    // よって tick は resolve し、送信箱のポーリングも実行される。
    let claims = 0;
    const origClaim = plane.controlPlane.claimDeliveries.bind(
      plane.controlPlane,
    );
    plane.controlPlane.claimDeliveries = async (limit) => {
      claims += 1;
      return origClaim(limit);
    };
    await adapter.tick();
    expect(claims).toBe(1);
    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(persisted.outbound).toHaveLength(1);
    expect(persisted.outbound[0].receipt.outcome).toBe('accepted');
    // Tick 3: the refusal clears; the accepted receipt replays verbatim,
    // never a second send and never an unknown downgrade.
    // tick 3: 拒否が解消する。accepted の受領がそのまま再報告される — 二重送信も unknown への格下げもない。
    plane.setReceiptError(undefined);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd1',
        receipt: expect.objectContaining({ outcome: 'accepted', ordinal: 0 }),
      },
    ]);
    await adapter.disconnect();
  });

  it('re-registers after a claim is refused as not registered', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    const originalClaim = plane.controlPlane.claimDeliveries.bind(
      plane.controlPlane,
    );
    let once = true;
    plane.controlPlane.claimDeliveries = async (limit) => {
      if (once) {
        once = false;
        throw Object.assign(new Error('not registered'), {
          status: 404,
          code: 'channel_not_found',
        });
      }
      return originalClaim(limit);
    };
    plane.enqueue([delivery('d1', 1)]);
    // The claim refusal resets the generation instead of escaping the tick;
    // nothing is claimed-and-abandoned.
    // claim の拒否は tick の外へ例外を漏らすのではなく世代をリセットする。
    // claim したまま放置されるものは無い。
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    const registersBefore = plane.register.length;
    await adapter.tick();
    expect(plane.register.length).toBeGreaterThan(registersBefore);
    expect(fake.sent).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】「台帳に書いてから送る」順序の確認。送信処理の中から状態ファイルを読み、
  // その時点で既にエントリが書かれていることを確かめる。逆順だと、送信直後のクラッシュで二重送信が起きる。
  it('the outbound ledger entry is durable before the send', async () => {
    let durableAtSend: unknown;
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: {
        ...fake.deps,
        sendMessage: async (chatId, text) => {
          // Read the adapter's own state file at send time: the ledger entry
          // must already be on disk before the side effect.
          // 送信の時点でアダプター自身の状態ファイルを読む: 副作用（送信）の前に、
          // 台帳エントリがすでにディスク上にあるはず。
          durableAtSend = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
          return fake.deps.sendMessage(chatId, text);
        },
      },
      pollLoop: false,
    });
    await adapter.connect();
    plane.enqueue([delivery('d1', 1)]);
    await adapter.tick();
    expect(
      (durableAtSend as { outbound: Array<{ deliveryId: string }> }).outbound,
    ).toEqual([expect.objectContaining({ deliveryId: 'd1', ordinal: 0 })]);
    await adapter.disconnect();
  });
});

// 【補足】ポーリングループの既定動作と停止処理（長い待機中でも即座に止まるか）を固定する。
describe('managed WeCom adapter lifecycle pins', () => {
  it('polls by default when the caller omits pollLoop', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: { ...CONFIG, pollInterval: 250 },
      controlPlane: plane.controlPlane,
      deps: fake.deps,
    });
    await adapter.connect();
    fake.push('m1', messageData({ msgid: 'm1' }));
    // No manual tick: the default poll loop must admit the frame on its own.
    // 手動の tick は無し: 既定のポーリングループが自力でフレームを受け付けるはず。
    await vi.waitFor(() => expect(plane.submit).toHaveLength(1));
    await adapter.disconnect();
  });

  it('stop() aborts the in-flight poll delay so a large interval cannot hang shutdown', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: { ...CONFIG, pollInterval: 2_147_483_647 },
      controlPlane: plane.controlPlane,
      deps: fake.deps,
    });
    await adapter.connect();
    // Let the first tick finish and the loop enter the (maximum-interval)
    // delay, so disconnect must abort an in-flight sleep — not just exit via
    // the running guard before the delay is reached. Without the abort signal
    // this disconnect would hang ~24.8 days and the test times out.
    // 最初の tick を終わらせ、ループが（最大間隔の）待機に入るまで待つ。こうすると disconnect は
    // 待機に入る前の running チェックで抜けるのではなく、進行中のスリープを中断しなければならない。
    // 中断シグナル（AbortSignal）が無ければ、この disconnect は約 24.8 日ハングしてテストがタイムアウトする。
    await new Promise((resolve) => setTimeout(resolve, 150));
    const started = Date.now();
    await adapter.disconnect();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('disconnect() closes the control plane', async () => {
    const { adapter, plane } = await connectedAdapter();
    await adapter.disconnect();
    expect(plane.disconnectCalls()).toBe(1);
  });
});

// 【補足】wecomSettings()（設定の検証・正規化）のテスト。資格情報の空白・制御文字、wsUrl の形式、
// サポートしない privatePolicy、pollInterval の補正を確認する。
describe('managed WeCom settings pins', () => {
  it('rejects credentials with whitespace edges or embedded control characters', () => {
    expect(() => wecomSettings({ botId: 'bot', secret: 'ok' })).not.toThrow();
    for (const bad of ['bot\n', 'bot\rx', 'bot\0', '   ', 7]) {
      expect(() => wecomSettings({ botId: bad, secret: 'ok' })).toThrow(
        /botId/,
      );
      expect(() => wecomSettings({ botId: 'bot', secret: bad })).toThrow(
        /secret/,
      );
    }
    // Copy-paste surrounding spaces are trimmed, not rejected.
    // コピー＆ペーストで付いた前後の空白は、拒否ではなくトリムされる。
    expect(wecomSettings({ botId: ' bot ', secret: 'ok' }).botId).toBe('bot');
  });

  it('requires wsUrl to use wss:// when present', () => {
    expect(
      wecomSettings({
        botId: 'bot',
        secret: 'ok',
        wsUrl: 'wss://openws.work.weixin.qq.com',
      }).wsUrl,
    ).toBe('wss://openws.work.weixin.qq.com');
    expect(() =>
      wecomSettings({ botId: 'bot', secret: 'ok', wsUrl: 'ws://insecure' }),
    ).toThrow(/wss/);
    expect(() =>
      wecomSettings({ botId: 'bot', secret: 'ok', wsUrl: 'not a url' }),
    ).toThrow(/wss/);
    expect(wecomSettings({ botId: 'bot', secret: 'ok' }).wsUrl).toBeUndefined();
  });

  it('refuses privatePolicy pairing instead of silently coercing it', () => {
    expect(
      () =>
        new ManagedWecomAdapter({
          name: 'wecom-1',
          cwd: tempCwd(),
          config: { ...CONFIG, privatePolicy: 'pairing' },
          controlPlane: fakeControlPlane().controlPlane,
          deps: fakeDeps().deps,
          pollLoop: false,
        }),
    ).toThrow(/pairing/);
  });

  it('a rewritten pollInterval is announced; a valid one is silent', () => {
    const lines: string[] = [];
    const build = (pollInterval: unknown) =>
      new ManagedWecomAdapter({
        name: 'wecom-1',
        cwd: tempCwd(),
        config: { ...CONFIG, pollInterval },
        controlPlane: fakeControlPlane().controlPlane,
        deps: fakeDeps({ log: (line) => lines.push(line) }).deps,
        pollLoop: false,
      });
    build(100);
    expect(lines.some((line) => line.includes('pollInterval'))).toBe(true);
    expect(lines[0]).toContain('[250, 2147483647]');
    lines.length = 0;
    build(1_000);
    expect(lines).toEqual([]);
    // null is nullish and coalesces to the default silently (DingTalk parity).
    // null は nullish なので、黙って既定値に置き換わる（DingTalk と同じ挙動）。
    expect(
      wecomSettings({ ...CONFIG, pollInterval: null }).pollIntervalRewritten,
    ).toBe(false);
  });

  it('rejects a non-string or empty-host wsUrl', () => {
    expect(() => wecomSettings({ ...CONFIG, wsUrl: 42 })).toThrow(/wss/);
    expect(() => wecomSettings({ ...CONFIG, wsUrl: 'wss://' })).toThrow(/wss/);
  });
});

// 【補足】悪意ある・壊れた入力（JSON でないボディ、'__proto__' のような ID、孤立サロゲート）や、
// 送信途中の kick・ロック喪失、上限超過の状態ファイルに対する防御を検証する。
describe('managed WeCom adapter hostile inputs', () => {
  it('survives non-object JSON bodies without throwing or admitting', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    for (const body of ['[]', 'null', '"str"', '42', '{"from":"x","text":5}']) {
      expect(() => fake.push('m', body)).not.toThrow();
    }
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  it('drops a non-text frame even when text.content is present', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'img',
      messageData({
        msgid: 'img',
        msgtype: 'image',
        text: { content: 'sneaky' },
      }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    await adapter.disconnect();
  });

  it('treats prototype-member ids as plain strings end to end', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: { ...CONFIG, privatePolicy: 'open' },
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await adapter.connect();
    fake.push(
      'm',
      messageData({ chatid: '__proto__', from: { userid: 'constructor' } }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    expect(plane.submit[0]!.chatId).toBe('__proto__');
    expect(plane.submit[0]!.senderId).toBe('constructor');
    const d = delivery('d1', 1);
    d.replyContext = {
      chatId: '__proto__',
      senderId: 'constructor',
      botId: 'bot-1',
    };
    plane.enqueue([d]);
    await adapter.tick();
    // The send path addresses the literal string, never an inherited value.
    // 送信経路は（プロトタイプから）継承された値ではなく、文字列そのものを宛先にする。
    expect(fake.sent).toEqual([{ chatId: '__proto__', text: 'segment 0' }]);
    await adapter.disconnect();
  });

  it('admits a lone low surrogate mid-text as well-formed JSON', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    fake.push(
      'surr',
      messageData({ msgid: 'surr', text: { content: 'a\uD800b' } }),
    );
    await adapter.tick();
    expect(plane.submit).toHaveLength(1);
    const text = plane.submit[0]!.text;
    expect(JSON.parse(JSON.stringify(text))).toEqual(text);
    await adapter.disconnect();
  });

  it('a kick mid-send stops the remaining segments', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: {
        ...fake.deps,
        sendMessage: async (chatId, text) => {
          await gate;
          return fake.deps.sendMessage(chatId, text);
        },
      },
      pollLoop: false,
    });
    await adapter.connect();
    plane.enqueue([delivery('d1', 2)]);
    const ticking = adapter.tick();
    await new Promise((resolve) => setImmediate(resolve));
    fake.kick();
    release();
    await ticking;
    // Segment 0 was in flight when the kick landed; segment 1 must not send.
    // kick が来たときセグメント 0 は送信中だった。セグメント 1 は送信してはならない。
    expect(fake.sent.length).toBeLessThanOrEqual(1);
    await adapter.disconnect();
  });

  it('a lock compromise mid-send never rewrites the state file', async () => {
    let release!: () => void;
    let compromise!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: {
        ...fake.deps,
        sendMessage: async (chatId, text) => {
          await gate;
          return fake.deps.sendMessage(chatId, text);
        },
        lock: async (_directory, onCompromised) => {
          compromise = onCompromised;
          return async () => {};
        },
      },
      pollLoop: false,
    });
    await adapter.connect();
    plane.enqueue([delivery('d1', 1)]);
    const ticking = adapter.tick();
    await new Promise((resolve) => setImmediate(resolve));
    // The pre-send persist legitimately ran while ownership was held;
    // snapshot here, then lose the lock mid-send.
    // 送信前の永続化は、所有権を持っている間に正当に実行された。
    // ここでファイルのスナップショットを取り、送信途中でロックを失わせる。
    const before = readFileSync(adapter.stateFile, 'utf8');
    expect(before).toContain('"outbound":[{"deliveryId":"d1"');
    compromise();
    release();
    await ticking;
    // The post-send receipt persist is suppressed: bytes unchanged, entry
    // still carries no receipt.
    // 送信後の受領の永続化は抑止される: ファイルのバイト列は変わらず、エントリにも受領は付かないまま。
    expect(readFileSync(adapter.stateFile, 'utf8')).toBe(before);
  });

  it('refuses an over-cap state file at connect', async () => {
    const cwd = tempCwd();
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    mkdirSync(dirname(adapter.stateFile), { recursive: true });
    writeFileSync(
      adapter.stateFile,
      JSON.stringify({
        version: 1,
        generation: 1,
        pending: [],
        outbound: Array.from(
          { length: MANAGED_OUTBOUND_LIMIT + 1 },
          (_, i) => ({
            deliveryId: `d${i}`,
            ordinal: 0,
            messageId: `m${i}`,
          }),
        ),
        recent: [],
      }),
    );
    await expect(adapter.connect()).rejects.toThrow(/is invalid/);
  });
});

// 【補足】ここから下はコードレビューの指摘ごとに追加された回帰テスト群。
// round 2: 設定・接続の二重化・ログの latch（一度だけ出すフラグ）・台帳の上限・ポーリングの例外封じ込めなど。
describe('managed WeCom adapter review fixes (round 2)', () => {
  it('treats a blank or null wsUrl as absent, still refuses a non-string', () => {
    expect(wecomSettings({ ...CONFIG, wsUrl: null }).wsUrl).toBeUndefined();
    expect(wecomSettings({ ...CONFIG, wsUrl: '' }).wsUrl).toBeUndefined();
    expect(wecomSettings({ ...CONFIG, wsUrl: '   ' }).wsUrl).toBeUndefined();
    expect(() => wecomSettings({ ...CONFIG, wsUrl: 42 })).toThrow(/wss/);
    expect(() => wecomSettings({ ...CONFIG, wsUrl: 'http://x' })).toThrow(
      /wss/,
    );
  });

  it('connect rejects with the ownership sentence when the lock refuses, writing no state', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: {
        ...fake.deps,
        lock: async () => {
          throw new Error('ELOCKED');
        },
      },
      pollLoop: false,
    });
    await expect(adapter.connect()).rejects.toThrow(/owned by another process/);
    expect(plane.register).toHaveLength(0);
    const { existsSync } = await import('node:fs');
    expect(existsSync(adapter.stateFile)).toBe(false);
  });

  it('a second connect on one adapter rejects as already connected', async () => {
    const { adapter } = await connectedAdapter();
    await expect(adapter.connect()).rejects.toThrow(/already connected/);
    await adapter.disconnect();
  });

  it('a transient orphan-receipt refusal at connect does not keep the channel from starting', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    // Leave an outcome-less orphan entry persisted (hard-kill shape).
    // 結果の無い取り残しエントリを永続化したままにする（強制終了の再現）。
    const priv = first.adapter as unknown as {
      state: { outbound: unknown[] };
      store: { save: (s: unknown) => void };
    };
    priv.state.outbound = [
      { deliveryId: 'd-orphan', ordinal: 0, messageId: 'm-orphan' },
    ];
    priv.store.save(priv.state);
    await first.adapter.disconnect();

    const plane = fakeControlPlane();
    plane.setReceiptError(() =>
      Object.assign(new Error('service unavailable'), { status: 503 }),
    );
    const fake = fakeDeps();
    const lines: string[] = [];
    const second = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: { ...fake.deps, log: (l) => lines.push(l) },
      pollLoop: false,
    });
    // connect resolves despite the transient orphan refusal; the entry stays
    // and the containment is logged (the replay re-drives on the next tick).
    // 取り残しの一時的拒否があっても connect は resolve する。エントリは残り、
    // 封じ込めたことがログに出る（再報告は次の tick で再実行される）。
    await second.connect();
    expect(
      lines.some((l) =>
        l.includes('receipt for d-orphan could not be reported'),
      ),
    ).toBe(true);
    const persisted = JSON.parse(readFileSync(second.stateFile, 'utf8'));
    expect(persisted.outbound).toHaveLength(1);
    await second.disconnect();
  });

  it('a null JSON body is dropped as malformed and does not poison the loss latch', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    fake.push('nullmsg', 'null');
    await adapter.tick();
    expect(plane.submit).toHaveLength(0);
    expect(lines.some((l) => l.includes('is not a JSON object'))).toBe(true);
    expect(lines.some((l) => l.includes('could not durably accept'))).toBe(
      false,
    );
    // A genuine save failure on the NEXT frame must still log (latch unpoisoned).
    // 「次の」フレームでの本物の保存失敗は、やはりログに出なければならない（latch が汚染されていない）。
    const store = (
      adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store;
    const realSave = store.save.bind(store);
    const spy = vi.spyOn(store, 'save').mockImplementation((s: unknown) => {
      if ((s as { pending: unknown[] }).pending.length > 0)
        throw new Error('disk full');
      realSave(s);
    });
    fake.push('m1', messageData({ msgid: 'm1' }));
    expect(
      lines.some((l) => l.includes('could not durably accept message m1')),
    ).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });

  it('a store failure on the settle path is logged and rethrown, not swallowed', async () => {
    const lines: string[] = [];
    const { adapter, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    fake.push('m1', messageData({ msgid: 'm1' }));
    const store = (
      adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store;
    const realSave = store.save.bind(store);
    // Let staging persist, then fail the settle-path save (pending emptied).
    // 受付時の永続化は成功させ、決着時（pending を空にする）の保存を失敗させる。
    const spy = vi.spyOn(store, 'save').mockImplementation((s: unknown) => {
      if (
        (s as { pending: unknown[] }).pending.length === 0 &&
        (s as { recent: string[] }).recent.includes('wecom:m1')
      ) {
        throw new Error('disk full');
      }
      realSave(s);
    });
    await expect(adapter.tick()).rejects.toThrow('disk full');
    expect(
      lines.some((l) => l.includes('could not persist settled claim wecom:m1')),
    ).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });

  it('a persistent registration failure logs one latched line, re-arming on recovery', async () => {
    const lines: string[] = [];
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    let failRegister = true;
    const origRegister = plane.controlPlane.register.bind(plane.controlPlane);
    plane.controlPlane.register = async (req) => {
      if (failRegister)
        throw Object.assign(new Error('channel row deleted'), {
          status: 404,
          code: 'channel_not_found',
        });
      return origRegister(req);
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: { ...CONFIG, pollInterval: 250 },
      controlPlane: plane.controlPlane,
      deps: { ...fake.deps, log: (l) => lines.push(l) },
      pollLoop: true,
    });
    // connect's own ensureRegistered throws → connect rejects; drive via tick
    // instead by connecting against a registering plane then breaking it.
    // connect 自身の ensureRegistered が例外を投げると connect が reject されてしまう。代わりに、
    // 登録できるコントロールプレーンで接続してから壊し、tick で駆動する。
    failRegister = false;
    await adapter.connect();
    failRegister = true;
    // Force re-registration each tick by resetting the registered generation.
    // 登録済みの世代をリセットして、毎 tick 再登録を強制する。
    (
      adapter as unknown as { registeredGeneration: number }
    ).registeredGeneration = 0;
    await vi.waitFor(() => {
      expect(
        lines.filter((l) => l.includes('registration is failing')).length,
      ).toBeGreaterThanOrEqual(1);
    });
    await new Promise((r) => setTimeout(r, 700));
    expect(
      lines.filter((l) => l.includes('registration is failing')),
    ).toHaveLength(1);
    expect(lines.some((l) => l.includes('tick failed'))).toBe(false);
    failRegister = false;
    (
      adapter as unknown as { registeredGeneration: number }
    ).registeredGeneration = 0;
    await vi.waitFor(() => {
      expect(
        (adapter as unknown as { loggedRegistrationFailure: boolean })
          .loggedRegistrationFailure,
      ).toBe(false);
    });
    await adapter.disconnect();
  });

  it('admission diagnostics are visible: refusal, policy-drop and stall transition/resume lines', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    // A deterministic refusal names the status.
    // 決定的な拒否のログはステータスを明記する。
    plane.setRefuseSubmit({ status: 400 });
    fake.push('poison', messageData({ msgid: 'poison' }));
    await adapter.tick();
    expect(
      lines.filter((l) =>
        l.includes('admission of wecom:poison was refused (400)'),
      ),
    ).toHaveLength(1);
    // A policy drop names the sender.
    // ポリシーによる破棄のログは送信者を明記する。
    plane.setRefuseSubmit(undefined);
    fake.push(
      'intruder',
      messageData({ msgid: 'intruder', from: { userid: 'intruder' } }),
    );
    await adapter.tick();
    expect(
      lines.some((l) => l.includes('sender intruder is not allowed')),
    ).toBe(true);
    // Stall transition then resume, one line each.
    // 停止への移行と再開は、それぞれ 1 行ずつ。
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('s1', messageData({ msgid: 's1' }));
    fake.push('s2', messageData({ msgid: 's2' }));
    await adapter.tick();
    expect(lines.filter((l) => l.includes('stopped admitting'))).toHaveLength(
      1,
    );
    plane.setRefuseSubmit(undefined);
    await adapter.tick();
    const resume = lines.filter((l) => l.includes('admission resumed'));
    expect(resume).toHaveLength(1);
    // This resume came from the held claim's FRESH admission, which proves the
    // binding and resets the refusal streak (submit() clears instanceRefusals
    // before lifting). The line must state that reset, not claim the streak
    // still stands — the latter is only true on a drop/replayed-answer lift.
    // この再開は保持中の claim の「新規」の受け付けによるもので、紐付けが生きていることを証明し、
    // 連続拒否カウントをリセットする（submit() は解除の前に instanceRefusals をクリアする）。
    // ログ行はそのリセットを述べなければならず、streak が残っているとは書かない —
    // それが正しいのは、破棄や replayed 応答で解除された場合だけ。
    expect(resume[0]).toMatch(/refusal streak is reset/);
    await adapter.disconnect();
  });

  it('the no-claim-slot latch re-arms: a second outage after recovery logs again', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    const slotLines = () =>
      lines.filter((l) => l.includes('no durable claim slot'));
    for (let i = 0; i < MANAGED_WECOM_PENDING_LIMIT; i += 1) {
      fake.push(`m${i}`, messageData({ msgid: `m${i}` }));
    }
    fake.push('over', messageData({ msgid: 'over' }));
    expect(slotLines()).toHaveLength(1);
    // Recover: admit the backlog, freeing slots and re-arming the latch.
    // 回復: 溜まった分を受け付けて空きを作り、latch を再設定する。
    await adapter.tick();
    expect(plane.submit.length).toBe(MANAGED_WECOM_PENDING_LIMIT);
    // Refill and trip the gate a second time.
    // もう一度満杯にして、2 回目のゲート発動を起こす。
    for (let i = 0; i < MANAGED_WECOM_PENDING_LIMIT; i += 1) {
      fake.push(`n${i}`, messageData({ msgid: `n${i}` }));
    }
    fake.push('over2', messageData({ msgid: 'over2' }));
    expect(slotLines()).toHaveLength(2);
    await adapter.disconnect();
  });

  it(
    'the ledger cap keeps the newest entries (identity, not just count)',
    { timeout: 20_000 },
    async () => {
      const { adapter, plane, fake } = await connectedAdapter();
      plane.setReceiptError(() =>
        Object.assign(new Error('lost'), { status: 503 }),
      );
      const ids = Array.from(
        { length: MANAGED_OUTBOUND_LIMIT + 1 },
        (_, i) => `d-${i}`,
      );
      plane.enqueue(ids.map((id) => delivery(id, 1)));
      // A conforming control plane returns at most the requested batch limit per
      // claim, so draining 65 deliveries takes several ticks — never one.
      // 仕様どおりのコントロールプレーンは 1 回の claim で要求したバッチ上限までしか返さないので、
      // 65 件の配信を処理し切るには複数の tick が必要 — 1 回では終わらない。
      for (let i = 0; i < ids.length && fake.sent.length < ids.length; i += 1) {
        await adapter.tick();
      }
      expect(fake.sent).toHaveLength(MANAGED_OUTBOUND_LIMIT + 1);
      const state = (
        adapter as unknown as {
          state: { outbound: Array<{ deliveryId: string }> };
        }
      ).state;
      // The oldest is evicted; the newest (just appended) survives.
      // 最も古いものが追い出され、最新（追加したばかり）のものは残る。
      expect(state.outbound.map((e) => e.deliveryId)).toEqual(ids.slice(1));
      const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
      expect(
        persisted.outbound.map((e: { deliveryId: string }) => e.deliveryId),
      ).toEqual(ids.slice(1));
      await adapter.disconnect();
    },
  );

  it(
    'the recent window keeps the newest ids at exactly the cap',
    { timeout: 20_000 },
    async () => {
      const { adapter, plane, fake } = await connectedAdapter();
      const total = RECENT_LIMIT + 8;
      for (let i = 0; i < total; i += 1) {
        fake.push(`m${i}`, messageData({ msgid: `m${i}` }));
        await adapter.tick();
      }
      const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
      expect(persisted.recent).toHaveLength(RECENT_LIMIT);
      // The oldest ids are gone; the newest survive.
      // 最も古い ID は消え、最新のものは残る。
      expect(persisted.recent).not.toContain('wecom:m0');
      expect(persisted.recent).toContain(`wecom:m${total - 1}`);
      expect(plane.submit).toHaveLength(total);
      await adapter.disconnect();
    },
  );

  it('a settled segment is never re-sent: the orphan replay reports the receipt, not a send', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    // Fail the first receipt report so the entry stays in the ledger with its
    // ACCEPTED receipt persisted; the next report succeeds.
    // 最初の受領報告を失敗させ、エントリが ACCEPTED の受領を永続化したまま台帳に残るようにする。
    // 次の報告は成功する。
    let once = true;
    plane.setReceiptError(() => {
      if (once) {
        once = false;
        return Object.assign(new Error('lost'), { status: 503 });
      }
      return undefined;
    });
    plane.enqueue([delivery('d1', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(0);
    // The next tick replays the persisted accepted receipt; never a second send.
    // 次の tick は永続化された accepted の受領を再報告する。二重送信は決してしない。
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect(plane.receipts[0]!.receipt).toMatchObject({
      outcome: 'accepted',
      ordinal: 0,
    });
    await adapter.disconnect();
  });

  it('a stop before the pre-claim guard claims nothing', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    let claimCalls = 0;
    const origClaim = plane.controlPlane.claimDeliveries.bind(
      plane.controlPlane,
    );
    plane.controlPlane.claimDeliveries = async (limit) => {
      claimCalls += 1;
      return origClaim(limit);
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await adapter.connect();
    plane.enqueue([delivery('d1', 1)]);
    // Stop at an await that PRECEDES the pull (the submit phase), so the
    // pre-claim guard is reached with running=false.
    // 送信箱を引く（pull）より「前」の await（submit フェーズ）で停止させ、
    // claim 前のガードに running=false の状態で到達させる。
    const origSubmit = plane.controlPlane.submitInbound.bind(
      plane.controlPlane,
    );
    plane.controlPlane.submitInbound = async (e) => {
      fake.kick();
      return origSubmit(e);
    };
    fake.push('m1', messageData({ msgid: 'm1' }));
    await adapter.tick();
    expect(claimCalls).toBe(0);
    expect(fake.sent).toHaveLength(0);
    await adapter.disconnect();
  });

  it('the poll loop contains a transient tick error and recovers', async () => {
    const cwd = tempCwd();
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    // Seed an outcome-less orphan so reportOrphanedOutbound rethrows a 503.
    // 結果の無い取り残しを仕込み、reportOrphanedOutbound が 503 を再スローするようにする。
    const seeder = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await seeder.connect();
    const priv = seeder as unknown as {
      state: { outbound: unknown[] };
      store: { save: (s: unknown) => void };
    };
    priv.state.outbound = [
      { deliveryId: 'd-orphan', ordinal: 0, messageId: 'm' },
    ];
    priv.store.save(priv.state);
    await seeder.disconnect();

    const lines: string[] = [];
    const plane2 = fakeControlPlane();
    let fail = true;
    plane2.setReceiptError(() =>
      fail
        ? Object.assign(new Error('unavailable'), { status: 503 })
        : undefined,
    );
    let claims = 0;
    const origClaim2 = plane2.controlPlane.claimDeliveries.bind(
      plane2.controlPlane,
    );
    plane2.controlPlane.claimDeliveries = async (limit) => {
      claims += 1;
      return origClaim2(limit);
    };
    const fake2 = fakeDeps();
    // Same name + cwd → same state dir → connect loads the persisted orphan.
    // 同じ名前 + cwd → 同じ状態ディレクトリ → connect が永続化された取り残しを読み込む。
    const looped = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: { ...CONFIG, pollInterval: 250 },
      controlPlane: plane2.controlPlane,
      deps: { ...fake2.deps, log: (l) => lines.push(l) },
      pollLoop: true,
    });
    await looped.connect();
    // R1-14: a PERSISTENT orphan-receipt refusal must not starve the outbox —
    // the orphan replay contains its transient error, so the tick still reaches
    // claimDeliveries and the loop keeps polling instead of aborting each tick.
    // R1-14: 取り残しの受領報告が「持続的に」拒否されても送信箱を飢えさせてはならない —
    // 取り残しの再報告は一時的エラーを封じ込めるので、tick は claimDeliveries まで到達し、
    // ループは毎 tick 中断せずにポーリングを続ける。
    await vi.waitFor(() => {
      expect(claims).toBeGreaterThanOrEqual(1);
    });
    expect(lines.some((l) => l.includes('could not be reported'))).toBe(true);
    fail = false;
    await vi.waitFor(() => {
      expect(plane2.receipts.length).toBeGreaterThanOrEqual(1);
    });
    await looped.disconnect();
  });

  it('the claim batch is bounded and the socket connect/disconnect are observable', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const claimLimits: number[] = [];
    const origClaim = plane.controlPlane.claimDeliveries.bind(
      plane.controlPlane,
    );
    plane.controlPlane.claimDeliveries = async (limit) => {
      claimLimits.push(limit);
      return origClaim(limit);
    };
    let connects = 0;
    let disconnects = 0;
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps: {
        ...fake.deps,
        createStreamClient: (s, onMessage, onStopped) => {
          const inner = fake.deps.createStreamClient(s, onMessage, onStopped);
          return {
            connect: async () => {
              connects += 1;
              return inner.connect();
            },
            disconnect: () => {
              disconnects += 1;
              inner.disconnect();
            },
          };
        },
      },
      pollLoop: false,
    });
    await adapter.connect();
    expect(connects).toBe(1);
    // Enqueue more than the claim batch (16). The fake slices by the requested
    // limit, so one tick sends exactly the batch and leaves the rest queued —
    // witness the bounded send count, not just the limit argument.
    // claim のバッチ（16 件）より多く積む。偽物は要求された limit で切り出すので、1 tick でちょうど
    // 1 バッチ分を送り、残りはキューに残る — limit 引数だけでなく、送信数が制限されていることを確認する。
    plane.enqueue(Array.from({ length: 20 }, (_, i) => delivery(`d${i}`, 1)));
    await adapter.tick();
    expect(claimLimits).toEqual([16]);
    expect(fake.sent).toHaveLength(16);
    // The next tick drains the remaining four.
    // 次の tick で残りの 4 件を処理する。
    await adapter.tick();
    expect(fake.sent).toHaveLength(20);
    await adapter.disconnect();
    expect(disconnects).toBeGreaterThanOrEqual(1);
  });
});

// 【補足】round 3: kick された（追い出された）アダプターがロックを即解放し、共有のチャネル登録を解除しないこと、
// 受信を捨てたときのログが原因（停止・再登録中）を正しく示すことなど。
describe('ManagedWecomAdapter — round-3 review fixes', () => {
  it('a kicked adapter releases its lock while parked and never disconnects the shared channel row', async () => {
    const cwd = tempCwd();
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    // A lock fake that records when the releaser runs, so the witness can tell
    // the kick released the lock (while parked) from a later disconnect.
    // 解放関数が実行されたタイミングを記録する偽のロック。これで「kick が（停止中に）ロックを解放した」のか
    // 「後の disconnect で解放された」のかを区別できる。
    let releases = 0;
    let locked = false;
    const deps = {
      ...fake.deps,
      lock: async () => {
        locked = true;
        return async () => {
          releases += 1;
          locked = false;
        };
      },
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps,
      pollLoop: false,
    });
    await adapter.connect();
    expect(locked).toBe(true);
    expect(releases).toBe(0);
    // The server kicks this connection (a newer owner displaced it). The kick
    // must stop the adapter AND release the lock immediately — not hold it
    // until some later disconnect.
    // サーバーがこの接続を kick する（より新しい所有者が追い出した）。kick はアダプターを停止させ、
    // さらにロックを即座に解放しなければならない — 後の disconnect まで握り続けてはならない。
    fake.kick('new connection established');
    await vi.waitFor(() => {
      expect(releases).toBe(1);
    });
    expect(locked).toBe(false);
    // The row now belongs to the displacing owner. disconnect() must NOT call
    // controlPlane.disconnect() (that would 409 the new owner and drop frames
    // WeCom never redelivers); it only releases the (already released) lock.
    // チャネルの行（登録）は今や追い出した側の所有物。disconnect() は controlPlane.disconnect() を
    // 呼んではならない（呼ぶと新しい所有者に 409 を起こし、WeCom が再配信しないフレームを失わせる）。
    // 行うのは（すでに解放済みの）ロックの解放だけ。
    await adapter.disconnect();
    expect(plane.disconnectCalls()).toBe(0);
    expect(releases).toBe(1);
  });

  it('a normal disconnect still disconnects the channel row (the displaced guard is kick-only)', async () => {
    const { adapter, plane } = await connectedAdapter();
    await adapter.disconnect();
    expect(plane.disconnectCalls()).toBe(1);
  });

  it('a store failure on a skipped frame does not poison the durable-loss latch', async () => {
    const lines: string[] = [];
    const { adapter, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    const store = (
      adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store;
    const spy = vi.spyOn(store, 'save').mockImplementation(() => {
      throw new Error('disk full');
    });
    // A group frame is deliberately skipped; its recent-window persist fails
    // but must be contained — not thrown into the durable-loss catch, which
    // would latch loggedAcceptFailure and blame a skipped frame for the loss.
    // グループのフレームは意図的にスキップされる。その recent 窓の永続化は失敗するが、封じ込めなければならない —
    // 永続的消失の catch に投げ込むと loggedAcceptFailure の latch が立ち、スキップしたフレームのせいで
    // 消失が起きたことにされてしまう。
    fake.push(
      'grp',
      messageData({ msgid: 'grp', chattype: 'group', chatid: 'group-1' }),
    );
    expect(
      lines.some((l) =>
        l.includes('could not record skipped message wecom:grp'),
      ),
    ).toBe(true);
    expect(
      lines.some((l) => l.includes('could not durably accept message grp')),
    ).toBe(false);
    // The next admittable text frame genuinely fails to stage; its OWN loss
    // line must still appear (the latch was not poisoned by the skipped frame).
    // 次の受け付け可能なテキストフレームは本当に受付に失敗する。そのフレーム自身の消失ログは
    // やはり出なければならない（スキップしたフレームで latch が汚染されていない）。
    fake.push('m1', messageData({ msgid: 'm1' }));
    expect(
      lines.some((l) => l.includes('could not durably accept message m1')),
    ).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });

  it('the drop gate names the stall cause, not a claim slot', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    fake.push('m1', messageData({ msgid: 'm1' }));
    fake.push('m2', messageData({ msgid: 'm2' }));
    await adapter.tick(); // m1 sacrifice drop, m2 held + stall armed （m1 は犠牲として破棄、m2 は保持され停止開始）
    fake.push('drop', messageData({ msgid: 'drop' }));
    const dropLines = lines.filter((l) => l.includes('dropped message drop'));
    expect(dropLines).toHaveLength(1);
    expect(dropLines[0]).toContain(
      'admission is stalled (instance-scoped refusal)',
    );
    expect(dropLines[0]).not.toContain('no durable claim slot');
    await adapter.disconnect();
  });

  it('the drop gate names the re-registering cause, not a claim slot', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    plane.failNextSubmit(
      Object.assign(new Error('disconnected'), {
        status: 409,
        code: 'channel_disconnected',
      }),
    );
    fake.push('m1', messageData({ msgid: 'm1' }));
    await adapter.tick(); // registeredGeneration reset to 0 （登録済み世代が 0 にリセット）
    fake.push('drop', messageData({ msgid: 'drop' }));
    const dropLines = lines.filter((l) => l.includes('dropped message drop'));
    expect(dropLines).toHaveLength(1);
    expect(dropLines[0]).toContain('the channel is re-registering');
    expect(dropLines[0]).not.toContain('no durable claim slot');
    await adapter.disconnect();
  });

  it('a cause change mid-outage emits a second drop line (re-registering to stall)', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    // Cause 1: a registration refusal resets the generation; both claims stay
    // pending and the gate drops new frames as "re-registering".
    // 原因 1: 登録の拒否で世代がリセットされる。両方の claim は pending に残り、
    // ゲートは新しいフレームを「再登録中」として捨てる。
    plane.failNextSubmit(
      Object.assign(new Error('disconnected'), {
        status: 409,
        code: 'channel_disconnected',
      }),
    );
    fake.push('m1', messageData({ msgid: 'm1' }));
    fake.push('m2', messageData({ msgid: 'm2' }));
    await adapter.tick();
    fake.push('dropA', messageData({ msgid: 'dropA' }));
    // Cause 2: re-register, then consecutive instance-scoped refusals hold m2
    // and arm the stall. No frame is accepted between the two drops, so the
    // latch is still set and only the cause-change term can emit the 2nd line.
    // 原因 2: 再登録した後、インスタンス単位の拒否が続いて m2 が保持され、停止が始まる。2 回の破棄の間に
    // 受け付けられたフレームは無いので latch は立ったままであり、2 行目を出せるのは「原因が変わった」条件だけ。
    plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    await adapter.tick();
    fake.push('dropB', messageData({ msgid: 'dropB' }));
    const dropLines = lines.filter((l) => l.includes('dropped message drop'));
    expect(dropLines).toHaveLength(2);
    expect(dropLines[0]).toContain('the channel is re-registering');
    expect(dropLines[1]).toContain(
      'admission is stalled (instance-scoped refusal)',
    );
    await adapter.disconnect();
  });
});

// 【補足】round 4: ロック喪失・追い出し後に新しい所有者の登録や状態ファイルを壊さないこと、
// 取り残しの受領報告の拒否分類（一時的/決定的）と、ポーリングループの継続性。
describe('ManagedWecomAdapter — round-4 review fixes', () => {
  it('a lock-compromised adapter does not deregister the shared channel row', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    // Capture the compromise callback the adapter hands to the lock dep.
    // アダプターがロックの依存（deps.lock）に渡す「ロック喪失時のコールバック」を捕まえておく。
    let compromise!: () => void;
    const deps = {
      ...fake.deps,
      lock: async (_directory: string, onCompromised: () => void) => {
        compromise = onCompromised;
        return async () => {};
      },
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps,
      pollLoop: false,
    });
    await adapter.connect();
    // Another process reaped the stale lock and now owns the row. This process
    // must not deregister it on shutdown (the server's disconnect has no
    // generation guard); the lock belongs to the new owner and is not released.
    // 別プロセスが古いロックを回収し、今はその行を所有している。このプロセスは終了時に登録を解除しては
    // ならない（サーバーの disconnect には世代のチェックが無い）。ロックは新しい所有者のものなので解放もしない。
    compromise();
    await adapter.disconnect();
    expect(plane.disconnectCalls()).toBe(0);
  });

  it('a displaced adapter does not rewrite the state file the new owner holds', async () => {
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    // Gate sendMessage so a tick parks mid-send, after the pre-send persist.
    // sendMessage を待たせて、送信前の永続化の後・送信の途中で tick が止まるようにする。
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => (releaseSend = resolve));
    let sendStarted!: () => void;
    const started = new Promise<void>((resolve) => (sendStarted = resolve));
    const deps = {
      ...fake.deps,
      sendMessage: async (chatId: string, text: string) => {
        fake.sent.push({ chatId, text });
        sendStarted();
        await sendGate;
      },
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: CONFIG,
      controlPlane: plane.controlPlane,
      deps,
      pollLoop: false,
    });
    await adapter.connect();
    plane.enqueue([delivery('d1', 1)]);
    const tickPromise = adapter.tick();
    await started; // parked in sendMessage; the pre-send entry is on disk （sendMessage 内で停止中。送信前のエントリはディスク上にある）
    // The kick displaces this adapter and releases the lock; a restart (the
    // new owner) can now legitimately write the state file.
    // kick がこのアダプターを追い出してロックを解放する。再起動した側（新しい所有者）は
    // 状態ファイルを正当に書き込めるようになる。
    fake.kick();
    await new Promise((resolve) => setImmediate(resolve));
    const sentinel = Buffer.from('new-owner-state-sentinel');
    writeFileSync(adapter.stateFile, sentinel);
    // The in-flight send returns and tries its post-send persist; the displaced
    // guard must suppress it so the new owner's bytes survive.
    // 送信中だった処理が戻り、送信後の永続化を試みる。追い出し済みのガードがそれを抑止し、
    // 新しい所有者の書いた内容が残らなければならない。
    releaseSend();
    await tickPromise;
    expect(readFileSync(adapter.stateFile)).toEqual(sentinel);
  });

  it('a transient orphan-receipt refusal on one entry does not starve the next', async () => {
    const { adapter, plane } = await connectedAdapter();
    const priv = adapter as unknown as {
      state: { outbound: unknown[] };
      store: { save: (s: unknown) => void };
    };
    priv.state.outbound = [
      { deliveryId: 'd1', ordinal: 0, messageId: 'm1' },
      { deliveryId: 'd2', ordinal: 0, messageId: 'm2' },
    ];
    priv.store.save(priv.state);
    // Only d1's receipt is persistently refused; d2's must still be reported.
    // d1 の受領だけが持続的に拒否される。d2 の受領はそれでも報告されなければならない。
    plane.setReceiptError((deliveryId) =>
      deliveryId === 'd1'
        ? Object.assign(new Error('unavailable'), { status: 503 })
        : undefined,
    );
    await adapter.tick();
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual(['d2']);
    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(
      persisted.outbound.map(
        (entry: { deliveryId: string }) => entry.deliveryId,
      ),
    ).toEqual(['d1']);
    await adapter.disconnect();
  });

  it('a 400 orphan-receipt refusal is a deterministic drop, not a transient keep', async () => {
    const { adapter, plane } = await connectedAdapter();
    const priv = adapter as unknown as {
      state: { outbound: unknown[] };
      store: { save: (s: unknown) => void };
    };
    priv.state.outbound = [{ deliveryId: 'd1', ordinal: 0, messageId: 'm1' }];
    priv.store.save(priv.state);
    plane.setReceiptError(() =>
      Object.assign(new Error('bad request'), { status: 400 }),
    );
    await adapter.tick();
    // 400 is in the deterministic-drop set: the entry is dropped, not kept for
    // re-drive (a transient keep would leave it persisted).
    // 400 は決定的な破棄の集合に含まれる: エントリは再実行用に保持されず、捨てられる
    // （一時的な保持なら永続化されたまま残っているはず）。
    const persisted = JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
    expect(persisted.outbound).toEqual([]);
    await adapter.disconnect();
  });

  it('the poll loop contains a generic tick error and keeps polling', async () => {
    const lines: string[] = [];
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    let calls = 0;
    const origClaim = plane.controlPlane.claimDeliveries.bind(
      plane.controlPlane,
    );
    plane.controlPlane.claimDeliveries = async (limit) => {
      calls += 1;
      if (calls === 1) throw new Error('claim blew up');
      return origClaim(limit);
    };
    const adapter = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd: tempCwd(),
      config: { ...CONFIG, pollInterval: 250 },
      controlPlane: plane.controlPlane,
      deps: { ...fake.deps, log: (l) => lines.push(l) },
      pollLoop: true,
    });
    await adapter.connect();
    // The generic (non-registration) tick error is contained and logged, not
    // rethrown out of the loop (which would stop it via the outer finally).
    // 一般的な（登録以外の）tick エラーは封じ込めてログに出し、ループの外へ再スローしない
    // （再スローすると外側の finally でループが止まってしまう）。
    await vi.waitFor(() => {
      expect(lines.some((l) => l.includes('tick failed'))).toBe(true);
    });
    await vi.waitFor(() => {
      expect(calls).toBeGreaterThanOrEqual(2);
    });
    await adapter.disconnect();
  });

  it('the policy-branch drop lifts a stall when the held claim leaves', async () => {
    const cwd = tempCwd();
    const first = await connectedAdapter(cwd);
    first.plane.setRefuseSubmit({ status: 404, code: 'workspace_not_found' });
    first.fake.push('m1', messageData({ msgid: 'm1' }));
    first.fake.push('m2', messageData({ msgid: 'm2' }));
    await first.adapter.tick(); // m1 sacrifice, m2 held + stall armed （m1 は犠牲、m2 は保持され停止開始）
    const stallOf = (a: ManagedWecomAdapter) =>
      (a as unknown as { instanceStalled: boolean }).instanceStalled;
    expect(stallOf(first.adapter)).toBe(true);
    await first.adapter.disconnect();
    // Restart with a policy that no longer allows the held claim's sender: the
    // policy arm drops the held claim and must lift the stall — no probe remains
    // and a flag kept armed would gate every later tick.
    // 保持中の claim の送信者をもう許可しないポリシーで再起動する: ポリシー分岐は保持中の claim を捨て、
    // 停止を解除しなければならない — 試す対象が無くなるのに、フラグが立ったままだと以後のすべての tick が止まる。
    const plane = fakeControlPlane();
    const fake = fakeDeps();
    const second = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: { ...CONFIG, allowedUsers: ['other-user'] },
      controlPlane: plane.controlPlane,
      deps: fake.deps,
      pollLoop: false,
    });
    await second.connect(); // restores the held claim and the stall （保持中の claim と停止状態を復元する）
    expect(stallOf(second)).toBe(true);
    await second.tick();
    expect(stallOf(second)).toBe(false);
    expect(pendingOf(second)).toEqual([]);
    await second.disconnect();
  });
});

// 【補足】送信側の保存失敗ガード（P1 = 優先度の高い指摘）。台帳の保存に失敗したら送信しない、
// 送信後の保存に失敗しても受領は報告する、などの「二重送信も受領消失も起こさない」順序を確認する。
describe('ManagedWecomAdapter — outbound save-failure guards (P1)', () => {
  const storeOf = (a: ManagedWecomAdapter) =>
    (a as unknown as { store: { save: (s: unknown) => void } }).store;
  const stateOf = (a: ManagedWecomAdapter) =>
    (a as unknown as { state: { outbound: Array<{ receipt?: unknown }> } })
      .state;

  it('a failed ledger persist abandons the send before the side effect', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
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
    // No ledger on disk means no send may happen: the entry is the double-send
    // guard, and the rollback must clear memory too.
    // ディスクに台帳が無ければ送信してはならない: このエントリが二重送信を防ぐ番人であり、
    // ロールバックはメモリ上の状態も消さなければならない。
    expect(fake.sent).toHaveLength(0);
    expect(stateOf(adapter).outbound).toHaveLength(0);
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).outbound,
    ).toHaveLength(0);
    expect(lines.some((l) => l.includes('outbound ledger'))).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });

  it('a failed receipt persist still reports the accepted outcome', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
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
    // The send already happened: the server-side settle is the durable record,
    // so the accepted outcome must still be reported (never lost to unknown).
    // 送信はすでに行われた: サーバー側での決着が永続的な記録になるので、
    // accepted の結果はやはり報告されなければならない（unknown として失われてはならない）。
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect((plane.receipts[0]!.receipt as { outcome: string }).outcome).toBe(
      'accepted',
    );
    expect(lines.some((l) => l.includes('could not persist the receipt'))).toBe(
      true,
    );
    spy.mockRestore();
    await adapter.disconnect();
  });

  it('a failed settled-segment removal persist logs and keeps going', async () => {
    const lines: string[] = [];
    const { adapter, plane, fake } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    const store = storeOf(adapter);
    const realSave = store.save.bind(store);
    let saves = 0;
    const spy = vi.spyOn(store, 'save').mockImplementation((state: unknown) => {
      saves += 1;
      // For a one-segment delivery the tick saves the ledger append (1), the
      // post-send receipt (2), then the settled-segment removal (3).
      // 1 セグメントの配信では、tick は台帳への追加（1）、送信後の受領（2）、
      // 決着したセグメントの削除（3）の順に保存する。
      if (saves === 3) throw new Error('disk full');
      realSave(state);
    });
    plane.enqueue([delivery('d-1', 1)]);
    await adapter.tick();
    expect(fake.sent).toHaveLength(1);
    expect(plane.receipts).toHaveLength(1);
    expect(
      lines.some((l) => l.includes('could not persist the settled segment')),
    ).toBe(true);
    // The receipt is reported; disk keeps the entry for the orphan re-drive.
    // 受領は報告される。ディスクには、取り残しの再実行用にエントリが残る。
    expect(
      JSON.parse(readFileSync(adapter.stateFile, 'utf8')).outbound,
    ).toHaveLength(1);
    spy.mockRestore();
    await adapter.disconnect();
  });

  it('a failed orphan removal persist never aborts the remaining orphans', async () => {
    const lines: string[] = [];
    const { adapter, plane } = await connectedAdapter(tempCwd(), {
      log: (l) => lines.push(l),
    });
    const priv = adapter as unknown as {
      state: { outbound: unknown[] };
      store: { save: (s: unknown) => void };
    };
    priv.state.outbound = [
      {
        deliveryId: 'd1',
        ordinal: 0,
        messageId: 'm1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: 'p1',
          acceptedAt: 1_750_000_000_000,
        },
      },
      {
        deliveryId: 'd2',
        ordinal: 0,
        messageId: 'm2',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: 'p2',
          acceptedAt: 1_750_000_000_000,
        },
      },
    ];
    priv.store.save(priv.state);
    const spy = vi.spyOn(priv.store, 'save').mockImplementation(() => {
      throw new Error('disk full');
    });
    await adapter.tick();
    // Both orphan receipts are reported despite every removal persist failing.
    // 削除の永続化がすべて失敗しても、両方の取り残しの受領が報告される。
    expect(plane.receipts.map((r) => r.deliveryId)).toEqual(['d1', 'd2']);
    expect(lines.some((l) => l.includes('orphan removal'))).toBe(true);
    spy.mockRestore();
    await adapter.disconnect();
  });
});

// 【補足】接続断の間は配信を claim しないこと、宛先（テナント）やワークスペースが変わったときに
// 前の所有者の pending を別の宛先へ投入しないこと、同じボットの二重起動をロックで防ぐことを確認する。
describe('ManagedWecomAdapter — connection and destination guards (P1)', () => {
  it('pauses delivery claims while the connection is down, then delivers once after reconnect', async () => {
    const { adapter, plane, fake } = await connectedAdapter();
    plane.enqueue([delivery('d1', 1), delivery('d2', 1)]);
    // A transient SDK disconnect (reconnect backoff): the adapter stays running
    // but cannot send. The claim phase must pause, not claim batches it would
    // settle unknown.
    // 一時的な SDK の切断（再接続のバックオフ中）: アダプターは動き続けるが送信できない。
    // claim フェーズは、unknown で決着させるしかないバッチを claim せず、一時停止しなければならない。
    fake.setConnected(false);
    await adapter.tick();
    expect(fake.sent).toHaveLength(0);
    expect(plane.receipts).toHaveLength(0);
    // Reauthentication: both queued replies deliver exactly once, accepted.
    // 再認証: キューにあった 2 件の返信は、ちょうど 1 回ずつ accepted で配信される。
    fake.setConnected(true);
    await adapter.tick();
    expect(fake.sent).toHaveLength(2);
    expect(plane.receipts).toHaveLength(2);
    expect(
      plane.receipts.every(
        (r) => (r.receipt as { outcome: string }).outcome === 'accepted',
      ),
    ).toBe(true);
    await adapter.disconnect();
  });

  it('a destination change never replays one tenant pending into another', async () => {
    const cwd = tempCwd();
    // Tenant A stages a pending claim (its admission answer has not landed).
    // テナント A が pending の claim を受付する（受け付けの応答はまだ届いていない）。
    const planeA = fakeControlPlane('cp|tenant-a|chan-1');
    const fakeA = fakeDeps();
    const adapterA = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeA.controlPlane,
      deps: fakeA.deps,
      pollLoop: false,
    });
    await adapterA.connect();
    fakeA.push('m1', messageData({ msgid: 'm1' }));
    expect(pendingOf(adapterA)).toEqual(['wecom:m1']);
    const stateFileA = adapterA.stateFile;
    await adapterA.disconnect();

    // Restart the SAME configured entry against tenant B: a different
    // destination keys a different ledger FILE beneath the SAME entry directory
    // (the directory is the per-entry connection lock, not per-destination), so
    // A's pending claim is never loaded into B nor submitted under B's tenant
    // header.
    // 「同じ」設定エントリをテナント B に向けて再起動する: 宛先が違えば、同じエントリディレクトリの下の
    // 別の台帳「ファイル」がキーになる（ディレクトリは宛先単位ではなく、エントリ単位の接続ロックである）。
    // そのため A の pending claim が B に読み込まれたり、B のテナントヘッダーで投入されたりすることはない。
    const planeB = fakeControlPlane('cp|tenant-b|chan-1');
    const fakeB = fakeDeps();
    const adapterB = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeB.controlPlane,
      deps: fakeB.deps,
      pollLoop: false,
    });
    await adapterB.connect();
    expect(adapterB.stateFile).not.toBe(stateFileA);
    // The isolation is file-deep, not directory-deep: both ledgers sit beneath
    // the one per-entry connection-lock directory (moving the destination term
    // back into the directory hash would let two instances of one bot entry
    // each take a lock and self-displace).
    // 分離はディレクトリ単位ではなくファイル単位: 両方の台帳は 1 つのエントリ単位の接続ロック用ディレクトリの
    // 下にある（宛先の項をディレクトリのハッシュに戻すと、1 つのボットエントリの 2 インスタンスがそれぞれ
    // ロックを取れてしまい、互いに追い出し合う）。
    expect(dirname(adapterB.stateFile)).toBe(dirname(stateFileA));
    expect(pendingOf(adapterB)).toEqual([]);
    await adapterB.tick();
    expect(planeB.submit).toHaveLength(0);
    await adapterB.disconnect();

    // A's pending claim is still available to A on its own restart.
    // A の pending claim は、A 自身が再起動したときにはまだ利用できる。
    const planeA2 = fakeControlPlane('cp|tenant-a|chan-1');
    const fakeA2 = fakeDeps();
    const adapterA2 = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeA2.controlPlane,
      deps: fakeA2.deps,
      pollLoop: false,
    });
    await adapterA2.connect();
    expect(adapterA2.stateFile).toBe(stateFileA);
    expect(pendingOf(adapterA2)).toEqual(['wecom:m1']);
    await adapterA2.disconnect();
  });

  it('a second destination of the same bot entry is refused the connection lock', async () => {
    const cwd = tempCwd();
    const locked = new Set<string>();
    const lockFake = async (directory: string) => {
      if (locked.has(directory)) throw new Error('ELOCKED');
      locked.add(directory);
      return async () => {
        locked.delete(directory);
      };
    };
    const planeA = fakeControlPlane('cp|tenant-a|chan-1|actor|ws|.');
    const fakeA = fakeDeps();
    const adapterA = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeA.controlPlane,
      deps: { ...fakeA.deps, lock: lockFake },
      pollLoop: false,
    });
    await adapterA.connect();
    // Same bot entry, different destination: the connection lock is per entry,
    // so the second instance is refused before it can open a socket and displace
    // the first (WeCom admits one connection per bot and kicks the other).
    // 同じボットエントリで宛先だけ違う場合: 接続ロックはエントリ単位なので、2 つ目のインスタンスは
    // ソケットを開いて 1 つ目を追い出す前に拒否される（WeCom はボット 1 つにつき 1 接続しか認めず、もう一方を kick する）。
    const planeB = fakeControlPlane('cp|tenant-b|chan-1|actor|ws|.');
    const fakeB = fakeDeps();
    const adapterB = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeB.controlPlane,
      deps: { ...fakeB.deps, lock: lockFake },
      pollLoop: false,
    });
    await expect(adapterB.connect()).rejects.toThrow(
      'owned by another process',
    );
    expect(fakeB.sent).toHaveLength(0);
    await adapterA.disconnect();
  });

  it('a workspace change within one tenant never replays the prior owner pending', async () => {
    const cwd = tempCwd();
    const planeA = fakeControlPlane('cp|tenant-a|chan-1|actor|ws-a|.');
    const fakeA = fakeDeps();
    const adapterA = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeA.controlPlane,
      deps: fakeA.deps,
      pollLoop: false,
    });
    await adapterA.connect();
    fakeA.push('m1', messageData({ msgid: 'm1' }));
    expect(pendingOf(adapterA)).toEqual(['wecom:m1']);
    const stateFileA = adapterA.stateFile;
    await adapterA.disconnect();
    // Same tenant/channel, different workspace: the ledger follows the
    // registration ownership, so B opens a different ledger and submits nothing
    // of A's under B's actor/workspace.
    // 同じテナント/チャネルで、ワークスペースだけが違う場合: 台帳は登録の所有関係に従うので、
    // B は別の台帳を開き、A の分を B の実行者/ワークスペースとして投入することは一切ない。
    const planeB = fakeControlPlane('cp|tenant-a|chan-1|actor|ws-b|.');
    const fakeB = fakeDeps();
    const adapterB = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeB.controlPlane,
      deps: fakeB.deps,
      pollLoop: false,
    });
    await adapterB.connect();
    expect(adapterB.stateFile).not.toBe(stateFileA);
    // The isolation is file-deep, not directory-deep: both ledgers sit beneath
    // the one per-entry connection-lock directory (moving the destination term
    // back into the directory hash would let two instances of one bot entry
    // each take a lock and self-displace).
    // 分離はディレクトリ単位ではなくファイル単位: 両方の台帳は 1 つのエントリ単位の接続ロック用ディレクトリの
    // 下にある（宛先の項をディレクトリのハッシュに戻すと、1 つのボットエントリの 2 インスタンスがそれぞれ
    // ロックを取れてしまい、互いに追い出し合う）。
    expect(dirname(adapterB.stateFile)).toBe(dirname(stateFileA));
    expect(pendingOf(adapterB)).toEqual([]);
    await adapterB.tick();
    expect(planeB.submit).toHaveLength(0);
    await adapterB.disconnect();
    // A's pending claim is still available to A on its own restart.
    // A の pending claim は、A 自身が再起動したときにはまだ利用できる。
    const planeA2 = fakeControlPlane('cp|tenant-a|chan-1|actor|ws-a|.');
    const fakeA2 = fakeDeps();
    const adapterA2 = new ManagedWecomAdapter({
      name: 'wecom-1',
      cwd,
      config: CONFIG,
      controlPlane: planeA2.controlPlane,
      deps: fakeA2.deps,
      pollLoop: false,
    });
    await adapterA2.connect();
    expect(adapterA2.stateFile).toBe(stateFileA);
    expect(pendingOf(adapterA2)).toEqual(['wecom:m1']);
    await adapterA2.disconnect();
  });
});
