/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * End-to-end over a real socket: a frame written by the client comes out
 * of the gate and lands in the submit function, wrapped and attributed.
 *
 * 日本語
 * 本物のソケットを使ったエンドツーエンド（end-to-end）テスト: クライアントが書き込んだフレームが
 * ゲート（受信可否の判定）を通り抜け、封筒（envelope）で包まれ送信元が明記された形で submit 関数に届くことを確かめる。
 *
 * 【補足】このファイルの役割: ./peer-messaging.ts の PeerMessaging クラス（セッション間メッセージングの
 * 受信側の司令塔）のテスト。モックで済ませず、一時ディレクトリに実際の Unix ドメインソケットを作り、
 * core の sendPeerFrame() で本当にフレームを送って検証する。主な観点:
 *   - 受理/保留（held）/拒否の判定と、送信者へ返す受領通知（receipt: delivered/held/expired/dropped 等）
 *   - 宛先セッション id の照合（pin）、複数セッションをホストする ACP 構成
 *   - トークン認証（ピア用・子プロセス用・コントローラー用）と送信元の種別（origin）の扱い
 *   - 起動直後のバッファ、終了時（close）の後始末、保留の期限切れ、レート制限時の受領通知の集約
 * Windows では名前付きパイプでパーミッション等の挙動が異なるため、各 describe は skipIf(isWindows) で除外している。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  addPeerController,
  ApprovalMode,
  buildDeliveryStatusFrame,
  buildUserFrame,
  MAX_HELD_MESSAGES,
  MAX_SETTLED_IDS,
  parsePeerFrame,
  PEER_ADMISSION_LIMITS,
  PeerAdmission,
  setSendPacerClockForTest,
  removePeerController,
  resetPeerControllerRegistryPathForTest,
  resetSendPacerForTest,
  resetSentPeerMessagesForTest,
  sendPeerFrame,
  startPeerInbox,
  trackSentPeerMessageForTest,
  type InboundPolicy,
  type PolicyScope,
  type PeerControlFrame,
  type PeerFrame,
  type PeerInbox,
} from '@qwen-code/qwen-code-core';
import {
  MAX_ACCEPTED_BACKLOG,
  MESSAGING_SOCKET_ENV,
  MESSAGING_TOKEN_ENV,
  PeerMessaging,
  type PeerQueuedDelivery,
} from './peer-messaging.js';

// Holds the inbox's post-listen socket chmod, keeping startPeerInbox
// pending while the socket already accepts connections.
// 受信箱（inbox）がソケットを listen した後に行う chmod を一時停止させ、ソケットは既に接続を
// 受け付けているのに startPeerInbox がまだ完了していない状態（バインド直後の隙間）を作り出す。
// 【補足】node:fs/promises を部分モックし、2 回目の chmod 呼び出し（＝受信箱ソケットへの chmod）で
// holdSocketChmod が true なら release() が呼ばれるまで待たせる。「起動完了前に届いたフレーム」のテストで使う。
const chmodControl = vi.hoisted(() => ({
  holdSocketChmod: false,
  calls: 0,
  release: null as (() => void) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    chmod: async (...args: Parameters<typeof actual.chmod>) => {
      chmodControl.calls += 1;
      if (chmodControl.holdSocketChmod && chmodControl.calls === 2) {
        await new Promise<void>((r) => (chmodControl.release = r));
      }
      return actual.chmod(...args);
    },
  };
});

// 【補足】Windows ではソケットが名前付きパイプになり権限やパスの扱いが違うため、テストを丸ごとスキップする判定。
const isWindows = process.platform === 'win32';

/**
 * Injected through the `ipcToken` seam so every staged sender — including
 * one racing the bind window, where the generated token would not be
 * observable yet — can authenticate to the inbox under test.
 *
 * 日本語
 * `ipcToken` の差し込み口（seam）から注入するトークン。これにより、バインド中の隙間と競合する
 * 送信者（その時点では生成されたトークンをまだ観測できない）も含め、用意したすべての送信者が
 * テスト対象の受信箱に認証できる。
 */
const TEST_TOKEN = 'test-inbox-token';
/** The token children get; see `childToken` on PeerMessagingOptions. （子プロセスに渡されるトークン。PeerMessagingOptions の `childToken` を参照） */
const TEST_CHILD_TOKEN = 'test-child-token';

// 【補足】既定でテスト用トークンを付けてフレームを送る薄いラッパー。認証なしの送信を試すテストでは options を上書きする。
function send(
  socketPath: string,
  frame: PeerFrame,
  options: { authToken?: string } = { authToken: TEST_TOKEN },
): Promise<void> {
  return sendPeerFrame(socketPath, frame, options);
}

/**
 * A frame from a peer in the same review class as the receiver under test
 * (every test starts it prompting unless it says otherwise). The gate holds
 * a frame that asserts no class, so the tests about everything *after* the
 * gate assert one; the tests about the gate itself build their own.
 *
 * 日本語
 * テスト対象の受信者と同じ「レビュー区分（review class）」に属する peer からのフレーム
 * （特に断りがなければ、各テストは受信側を prompting＝都度確認モードで起動する）。ゲートは区分を
 * 名乗らないフレームを保留するので、ゲート「以降」の処理を調べるテストでは区分を名乗らせる。
 * ゲート自体を調べるテストは自前でフレームを組み立てる。
 * 【補足】fromMode は送信者の承認モード。'prompting'＝ツール実行のたびに確認する、'bypass'＝確認なし（YOLO 等）。
 * 受信側と区分が違うと「パリティ規則（parity rule）」で保留される。
 */
function peerFrame(
  fields: Parameters<typeof buildUserFrame>[0],
): ReturnType<typeof buildUserFrame> {
  return buildUserFrame({ fromMode: 'prompting', ...fields });
}

// 【補足】以下はテスト間で共有する状態。beforeEach で毎回初期化し、afterEach で後始末する。
// receipts は送信者役の受信箱が受け取った受領通知、drained/forgotten/refunded/tokenRefunded は
// 送信ペーサー（送信レートの鏡像 mirror）への調整呼び出しを記録するスパイ代わりの配列。
let tmpDir: string;
let messaging: PeerMessaging | null = null;
/** Stands in for the peer that sent us something, to collect receipts. （何かを送ってきた peer の代役。受領通知を集めるために使う） */
let senderInbox: PeerInbox | null = null;
let receipts: PeerFrame[];
/** Addresses whose send-side mirror a receipt emptied. （受領通知によって送信側ミラーが空にされた宛先） */
let drained: string[];
let forgotten: Array<{ ipcPath: string; messageIds: readonly string[] }>;
let refunded: Array<{ ipcPath: string; messageIds: readonly string[] }>;
let tokenRefunded: Array<{ ipcPath: string; messageIds: readonly string[] }>;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-peer-msg-'));
  receipts = [];
  drained = [];
  forgotten = [];
  refunded = [];
  tokenRefunded = [];
  chmodControl.holdSocketChmod = false;
  chmodControl.calls = 0;
  chmodControl.release = null;
  // The ledger and the pacer are module singletons shared by every test
  // in this file.
  // 台帳（ledger: 自分が送ったメッセージの記録）とペーサー（pacer: 送信レートの調整器）は、
  // このファイルの全テストで共有されるモジュール単位のシングルトンなので、毎回リセットする。
  resetSentPeerMessagesForTest();
  resetSendPacerForTest();
});

afterEach(async () => {
  await messaging?.close();
  messaging = null;
  await senderInbox?.close();
  senderInbox = null;
  for (const socket of slowSockets) socket.destroy();
  slowSockets.clear();
  if (slowServer) {
    const server = slowServer;
    slowServer = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// 【補足】ソケット越しの非同期処理（送信 → 受信 → ゲート → 受領通知）が一段落するまで 40ms 待つ。
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 40));
}

// 【補足】送信者役の受信箱を起動する。テスト対象から返ってくる受領通知を receipts に集めるため。
async function startSenderInbox(): Promise<PeerInbox> {
  const inbox = await startPeerInbox({
    socketPath: path.join(tmpDir, 'socks', 'sender.sock'),
    onFrame: (frame) => receipts.push(frame),
  });
  if (!inbox) throw new Error('sender inbox failed to start');
  senderInbox = inbox;
  return inbox;
}

let slowServer: net.Server | null = null;
const slowSockets = new Set<net.Socket>();

/**
 * A peer inbox that reads nothing until `delayMs` after each connection
 * arrives, mirroring a peer whose event loop is busy: receipts addressed
 * to it still land, just late.
 *
 * 日本語
 * 接続が来てから `delayMs` 経過するまで何も読まない peer 受信箱。イベントループが忙しい peer を模している:
 * その peer 宛ての受領通知は、遅れはするが届く。
 * 【補足】net.createServer で素のソケットサーバーを立て、改行区切りの JSON フレームを parsePeerFrame で解釈する。
 */
async function startSlowSenderInbox(
  delayMs: number,
): Promise<{ socketPath: string; received: PeerFrame[] }> {
  const received: PeerFrame[] = [];
  const socketPath = path.join(tmpDir, 'socks', 'slow-sender.sock');
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
  const server = net.createServer((socket) => {
    slowSockets.add(socket);
    socket.on('close', () => slowSockets.delete(socket));
    setTimeout(() => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const frame = parsePeerFrame(buffer.slice(0, newline));
          if (frame) received.push(frame);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
      });
      socket.on('end', () => socket.end());
    }, delayMs);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  slowServer = server;
  return { socketPath, received };
}

/** A meter that admits everything, so policy tests stay policy tests. （すべてを通す計測器。ポリシーのテストがレート制限に邪魔されないようにする） */
function unmeteredAdmission(): PeerAdmission {
  return new PeerAdmission({
    limits: {
      bucketCapacity: 1e6,
      refillPerSecond: 1e6,
      globalBucketCapacity: 1e6,
      globalRefillPerSecond: 1e6,
      dedupWindowMs: 0,
    },
  });
}

// 【補足】テスト対象の PeerMessaging を起動する共通ヘルパー。
// 1. 一時ディレクトリにソケットを作り、承認モード mode を返す getApprovalMode などを渡して start() する。
// 2. ペーサーのミラー調整コールバックは上の配列に記録するだけにする。
// 3. extra で個別テストが必要な設定（getSessionId、settleSentMessage、admission 等）を上書きできる。
// 4. submit 関数を配線し、モデルへ渡ったテキストを submitted に集めて返す。
async function start(
  mode: ApprovalMode | null = ApprovalMode.DEFAULT,
  extra: {
    getSessionId?: () => string;
    ownsSessionId?: (id: string) => boolean;
    settleSentMessage?: (
      msgId: string,
      status: string,
    ) =>
      | {
          address: string;
          ipcPath: string;
          previous: 'pending' | 'held';
          ageMs: number;
        }
      | undefined;
    reassertSessionRecord?: () => Promise<void>;
    getApprovalMode?: (sessionId?: string) => ApprovalMode | null;
    getPolicySetting?: (sessionId?: string) => InboundPolicy | undefined;
    getHeldExpiryMs?: (sessionId?: string) => number | null;
    getPolicyScope?: (sessionId?: string) => PolicyScope | undefined;
    controllerRegistryPath?: string;
    admission?: PeerAdmission;
    dropReceiptTrailMs?: number;
    drainMirror?: (ipcPath: string) => void;
    forgetMirror?: (ipcPath: string, messageIds: readonly string[]) => void;
    refundMirror?: (ipcPath: string, messageId: string) => void;
    refundMirrorToken?: (ipcPath: string, messageId: string) => void;
  } = {},
): Promise<{
  messaging: PeerMessaging;
  submitted: Array<{ modelText: string; displayText: string }>;
}> {
  const submitted: Array<{ modelText: string; displayText: string }> = [];
  const started = await PeerMessaging.start({
    socketPath: path.join(tmpDir, 'socks', 'self.sock'),
    getApprovalMode: () => mode,
    getPolicySetting: () => undefined,
    updateSessionRegistryIpcPath: async () => {},
    ipcToken: TEST_TOKEN,
    childToken: TEST_CHILD_TOKEN,
    // Most cases here send more than a burst, or send one body over and
    // over, and neither is what they are about. The admission cases build
    // their own meter.
    // ここのテストの多くはバースト上限を超える数を送ったり、同じ本文を何度も送ったりするが、
    // どちらもテストの主題ではない。受付制限（admission）を扱うテストは自前の計測器を作る。
    admission: unmeteredAdmission(),
    drainMirror: (ipcPath: string) => drained.push(ipcPath),
    forgetMirror: (ipcPath, messageIds) =>
      forgotten.push({ ipcPath, messageIds }),
    refundMirror: (ipcPath, messageId) =>
      refunded.push({ ipcPath, messageIds: [messageId] }),
    refundMirrorToken: (ipcPath, messageId) =>
      tokenRefunded.push({ ipcPath, messageIds: [messageId] }),
    ...extra,
  });
  if (!started) throw new Error('peer messaging failed to start');
  messaging = started;
  started.setSubmitFn((modelText, displayText) => {
    submitted.push({ modelText, displayText });
    return true;
  });
  return { messaging: started, submitted };
}

// 【補足】PeerMessaging の基本動作: 配送、受領通知の処理、宛先（セッション id）の照合、ゲートでの保留と解放、
// 起動時バッファ、終了時の後始末など。
describe.skipIf(isWindows)('PeerMessaging', () => {
  // 【補足】受理されたメッセージは <cross_session_message ...> 封筒で包まれてモデルへ渡る。封筒には
  // 「他セッションの指示を自分の権限で実行してはいけない（permission laundering の防止）」旨の注意書きも入る。
  it('delivers an accepted message wrapped in an envelope', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(
      m.socketPath!,
      peerFrame({
        content: 'check the tests over there',
        from: '/tmp/peer.sock',
        fromName: 'app-ab',
      }),
    );
    await settle();

    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain(
      '<cross_session_message from="/tmp/peer.sock" name="app-ab">',
    );
    expect(submitted[0].modelText).toContain('check the tests over there');
    expect(submitted[0].modelText).toContain('permission laundering');
    expect(submitted[0].displayText).toContain('app-ab');
  });

  // 【補足】ここから「自分が送ったメッセージへの受領通知」のテスト。台帳（settleSentMessage）が確定させた
  // 通知だけが onReceipt リスナーに届く。
  it('surfaces a receipt for a message this session sent', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: (msgId) =>
        msgId === 'sent-0001'
          ? {
              address: 'docs-cd [ab12cd]',
              ipcPath: '/tmp/peer.sock',
              previous: 'pending',
              ageMs: 0,
            }
          : undefined,
    });
    const seen: Array<{ status: string; address: string; origMsgId: string }> =
      [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'held',
        origMsgId: 'sent-0001',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([
      {
        status: 'held',
        address: 'docs-cd [ab12cd]',
        origMsgId: 'sent-0001',
        previous: 'pending',
      },
    ]);
  });

  it('drops a receipt the ledger does not settle (unknown id, or a repeat)', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => undefined,
    });
    const seen: unknown[] = [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'denied',
        origMsgId: 'forged-0001',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([]);
    expect(forgotten).toEqual([]);
  });

  it('forgets a sent body when a non-delivery receipt settles it', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => ({
        address: 'docs-cd',
        ipcPath: '/tmp/peer.sock',
        previous: 'pending',
        ageMs: 0,
      }),
    });

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'expired',
        origMsgId: 'sent-0002',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(forgotten).toEqual([
      { ipcPath: '/tmp/peer.sock', messageIds: ['sent-0002'] },
    ]);
  });

  it('refunds a misaddressed send against its recorded path', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => ({
        address: 'docs-cd',
        ipcPath: '/tmp/actual-peer.sock',
        previous: 'pending',
        ageMs: 0,
      }),
    });

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'misaddressed',
        origMsgId: 'sent-0003',
        from: '/tmp/forged-peer.sock',
      }),
    );
    await settle();

    expect(refunded).toEqual([
      { ipcPath: '/tmp/actual-peer.sock', messageIds: ['sent-0003'] },
    ]);
    expect(forgotten).toEqual([]);
  });

  it('settles receipts through the real ledger when none is injected', async () => {
    // Production passes no settleSentMessage, so the default
    // settleSentPeerMessage runs — a path every other receipt test stubs
    // out. The ledger's own outcomes are covered in peer-send.test.ts;
    // what needs pinning here is that the default is wired at all, so an
    // id this session never sent settles to nothing and the frame is
    // dropped rather than announced or thrown on.
    // 本番では settleSentMessage を渡さないので、既定の settleSentPeerMessage が動く — 他の受領通知テストは
    // すべてここをスタブ化している経路だ。台帳自体の結果は peer-send.test.ts で検証済み。ここで固定すべきは
    // 既定値がそもそも配線されていることであり、このセッションが送っていない id は何にも確定せず、
    // フレームは通知も例外もなく捨てられることを確かめる。
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const seen: unknown[] = [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'denied',
        origMsgId: 'never-sent-by-this-session',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([]);
  });

  it('surfaces a real-ledger receipt with the address the send recorded', async () => {
    // The case above only proves the default drops what it should. A
    // default swapped for a no-op returning undefined passes it just as
    // happily — and in production that silently loses every receipt, since
    // `startInteractiveUI` injects no `settleSentMessage`. This drives the
    // other direction through the same unstubbed default: an id the real
    // ledger holds must come back out of `onReceipt` carrying the ledger's
    // own `address` and `previous`, neither of which the frame supplies.
    // 上のケースは「既定値が捨てるべきものを捨てる」ことしか証明しない。undefined を返すだけの
    // 何もしない実装に差し替えられても同じように通ってしまう — しかも本番では `startInteractiveUI` が
    // `settleSentMessage` を注入しないので、それはすべての受領通知を黙って失うことを意味する。
    // そこで同じスタブなしの既定経路で逆方向を検証する: 本物の台帳が保持する id は、フレームには
    // 含まれない台帳自身の `address` と `previous` を伴って `onReceipt` から出てこなければならない。
    trackSentPeerMessageForTest('sent-real-0001', 'docs-cd [ab12cd]');
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const seen: unknown[] = [];
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'held',
        origMsgId: 'sent-real-0001',
        from: '/tmp/peer.sock',
      }),
    );
    await settle();

    expect(seen).toEqual([
      {
        status: 'held',
        address: 'docs-cd [ab12cd]',
        origMsgId: 'sent-real-0001',
        previous: 'pending',
      },
    ]);
  });

  // 【補足】リスナーの 1 つが例外を投げても、他のリスナーへの通知が止まらないことを確認する。
  it('keeps delivering receipts when one listener throws', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      settleSentMessage: () => ({
        address: 'docs-cd',
        ipcPath: '/tmp/peer.sock',
        previous: 'pending',
        ageMs: 0,
      }),
    });
    const seen: unknown[] = [];
    m.onReceipt(() => {
      throw new Error('listener bug');
    });
    m.onReceipt((receipt) => seen.push(receipt));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({ status: 'expired', origMsgId: 'sent-0002' }),
    );
    await settle();

    expect(seen).toHaveLength(1);
  });

  // 【補足】ここから宛先セッション id（toSessionId、ピン留め pin）の照合テスト。プロセス id は再利用され得るので、
  // 「以前その pid にいた別セッション宛て」のメッセージは 'misaddressed' 受領通知で拒否する。
  it('refuses a message pinned to another session id, with a receipt', async () => {
    const sender = await startSenderInbox();
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    const frame = peerFrame({
      content: 'meant for whoever had this pid before',
      from: sender.socketPath,
      toSessionId: 'session-before',
    });
    await send(m.socketPath!, frame);
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(0);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'misaddressed',
      origMsgId: frame.msgId,
      from: m.socketPath,
    });
  });

  // 【補足】ACP のように 1 プロセスで複数セッションをホストする場合（ownsSessionId）。保持しているセッション宛てなら配送し、
  // 知らないセッション宛ては拒否する。また、この構成ではソケットとトークンを環境変数に公開しない。
  it('delivers to a host of several sessions only when the frame names one it holds', async () => {
    const sender = await startSenderInbox();
    const hosted = new Set(['session-a', 'session-b']);
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      ownsSessionId: (id) => hosted.has(id),
    });
    expect(process.env[MESSAGING_SOCKET_ENV]).toBeUndefined();
    expect(process.env[MESSAGING_TOKEN_ENV]).toBeUndefined();

    const mine = peerFrame({
      content: 'for session-b',
      from: sender.socketPath,
      fromMode: 'prompting',
      toSessionId: 'session-b',
    });
    await send(m.socketPath!, mine);
    await settle();
    expect(submitted).toHaveLength(1);

    const stranger = peerFrame({
      content: 'for nobody here',
      from: sender.socketPath,
      fromMode: 'prompting',
      toSessionId: 'session-gone',
    });
    await send(m.socketPath!, stranger);
    await settle();

    expect(submitted).toHaveLength(1);
    expect(receipts.at(-1)).toMatchObject({
      status: 'misaddressed',
      origMsgId: stranger.msgId,
    });
  });

  it('refuses an unpinned frame at a host of several sessions', async () => {
    // The one place the two rules differ. A process holding one session
    // takes an unpinned frame — it could only have meant that one. A
    // process hosting several has nothing to guess from, and the
    // protocol page tells senders to always pin for exactly this reason.
    // 2 つの規則が異なる唯一の場所。セッションを 1 つだけ持つプロセスは、ピンのないフレームを受け取る
    // — 宛先はその 1 つしかあり得ないからだ。複数をホストするプロセスには推測の手がかりが無く、
    // プロトコルのドキュメントが送信者に「常にピン留めせよ」と求めているのはまさにこのためだ。
    const sender = await startSenderInbox();
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      ownsSessionId: () => true,
    });
    const unpinned = peerFrame({
      content: 'to whom it may concern',
      from: sender.socketPath,
      fromMode: 'prompting',
    });
    await send(m.socketPath!, unpinned);
    await settle();

    expect(submitted).toHaveLength(0);
    expect(receipts.at(-1)).toMatchObject({
      status: 'misaddressed',
      origMsgId: unpinned.msgId,
    });
  });

  it('refuses to be wired as both one session and a host of several', async () => {
    // A configuration mistake, not a runtime condition: a process that
    // answered both would judge pins by whichever check ran first.
    // 実行時の状況ではなく設定ミス: 両方に答えるプロセスは、先に走ったチェック次第でピンを判定してしまう。
    await expect(
      start(ApprovalMode.DEFAULT, {
        getSessionId: () => 'session-now',
        ownsSessionId: () => true,
      }),
    ).rejects.toThrow('getSessionId or ownsSessionId');
  });

  // 【補足】照合に使うセッション id が無い（どちらも渡されない）場合は、ピンがあっても受け入れる。
  it('admits a pinned message when it has no session id to judge it against', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(
      m.socketPath!,
      peerFrame({
        content: 'hello',
        from: '/tmp/peer.sock',
        toSessionId: 'some-session',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  // 【補足】ピンが外れた＝送信者が古いレジストリ情報を見ている可能性があるので、自分のレコードを書き直す。
  it('re-asserts its registry record when a pinned frame misses', async () => {
    const reassert = vi.fn().mockResolvedValue(undefined);
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
      reassertSessionRecord: reassert,
    });
    await send(
      m.socketPath!,
      peerFrame({
        content: 'stale',
        from: '/tmp/peer.sock',
        toSessionId: 'session-before',
      }),
    );
    await settle();
    expect(reassert).toHaveBeenCalledTimes(1);
  });

  it('judges a frame that arrives before bind completes against the pin too', async () => {
    // startPeerInbox resolves only after its post-listen chmod; frames
    // dispatched in that window must already see the session id.
    // The sender inbox first, so its own chmods do not race for the
    // held slot; the hold engages on the inbox's post-listen chmod.
    // startPeerInbox は listen 後の chmod を終えてから resolve する。その隙間に配送されたフレームも
    // すでにセッション id を見て判定されなければならない。
    // 送信者側の受信箱を先に起動するのは、そちらの chmod が一時停止の枠を奪い合わないようにするため。
    // 一時停止はテスト対象の受信箱の listen 後の chmod でかかる。
    const sender = await startSenderInbox();
    chmodControl.calls = 0;
    chmodControl.holdSocketChmod = true;
    const submitted: string[] = [];
    const starting = PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      getSessionId: () => 'session-now',
    });
    // Wait until the listener exists and its chmod is being held.
    // リスナーが存在し、その chmod が一時停止されるまで待つ。
    for (let i = 0; i < 100 && chmodControl.release === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (chmodControl.release === null) throw new Error('chmod hold missed');
    const frame = peerFrame({
      content: 'early and misaddressed',
      from: sender.socketPath,
      toSessionId: 'session-before',
    });
    await send(path.join(tmpDir, 'socks', 'self.sock'), frame);
    await settle();
    chmodControl.release?.();
    const started = await starting;
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    await settle();

    expect(submitted).toHaveLength(0);
    expect(started.getHeld()).toHaveLength(0);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'misaddressed',
      origMsgId: frame.msgId,
    });
  });

  it('admits a message pinned to its own session id', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    await send(
      m.socketPath!,
      peerFrame({
        content: 'hello',
        from: '/tmp/peer.sock',
        toSessionId: 'session-now',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  it('admits an unpinned message from an older sender', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    await send(
      m.socketPath!,
      peerFrame({ content: 'hello', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  // 【補足】/clear 等でセッション id が変わることがあるため、起動時ではなく「今」の id と照合する。
  it('judges the pin against the id this session holds now, not at start', async () => {
    let current = 'session-a';
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => current,
    });
    current = 'session-b';
    await send(
      m.socketPath!,
      peerFrame({
        content: 'after /clear',
        from: '/tmp/peer.sock',
        toSessionId: 'session-b',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(1);
  });

  it('starts a fresh admission conversation after the session id changes', async () => {
    let current = 'session-a';
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => current,
      admission: new PeerAdmission(),
    });
    await send(
      m.socketPath!,
      peerFrame({
        content: 'same words',
        from: '/tmp/peer.sock',
        toSessionId: 'session-a',
      }),
    );
    current = 'session-b';
    await send(
      m.socketPath!,
      peerFrame({
        content: 'same words',
        from: '/tmp/peer.sock',
        toSessionId: 'session-b',
      }),
    );
    await settle();

    expect(submitted).toHaveLength(2);
  });

  // 【補足】保留中にセッション id が変わったら、再評価時にそのフレームを捨てる（旧セッション宛てだったため）。
  it('drops a held frame when the session id swaps before reevaluation', async () => {
    const sender = await startSenderInbox();
    let mode = ApprovalMode.YOLO;
    let current = 'session-a';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      getSessionId: () => current,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    const frame = peerFrame({
      content: 'held before /clear',
      from: sender.socketPath,
      fromMode: 'prompting',
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, frame);
    await settle();
    expect(started.getHeld()).toHaveLength(1);

    current = 'session-b';
    mode = ApprovalMode.DEFAULT;
    expect(started.reevaluate('approval-mode-changed')).toBe(0);
    expect(started.getHeld()).toHaveLength(0);
    expect(submitted).toHaveLength(0);
    await settle();
    const statuses = receipts
      .filter((receipt) => receipt.type === 'control')
      .filter((receipt) => receipt.origMsgId === frame.msgId)
      .map((receipt) => receipt.status);
    expect(statuses).toEqual(['held', 'misaddressed']);
  });

  // 【補足】キューに積まれた後でセッション id が変わった場合も、取り出し（drain）時に再確認して捨てる。
  it('drops a queued envelope whose pin the session outgrew at drain', async () => {
    const sender = await startSenderInbox();
    let current = 'session-a';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      getSessionId: () => current,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const queued: PeerQueuedDelivery[] = [];
    started.setSubmitFn((_modelText, _displayText, delivery) => {
      if (delivery) queued.push(delivery);
      return true;
    });
    const frame = peerFrame({
      content: 'queued before /clear',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, frame);
    await settle();
    expect(queued).toEqual([
      {
        msgId: frame.msgId,
        admissionKey: `peer:${sender.socketPath}`,
        from: sender.socketPath,
        toSessionId: 'session-a',
      },
    ]);

    current = 'session-b';
    expect(started.drainQueuedFrame(queued[0])).toBe(false);
    await settle();
    const statuses = receipts
      .filter((receipt) => receipt.type === 'control')
      .map((receipt) => receipt.status);
    expect(statuses).toEqual(['delivered', 'misaddressed']);

    current = 'session-a';
    await send(
      started.socketPath!,
      peerFrame({
        content: 'queued before /clear',
        from: sender.socketPath,
        toSessionId: 'session-a',
      }),
    );
    await settle();
    expect(queued).toHaveLength(2);
  });

  it('drains a matching or unpinned queued envelope', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-a',
    });
    expect(m.drainQueuedFrame({ msgId: 'm1', toSessionId: 'session-a' })).toBe(
      true,
    );
    expect(m.drainQueuedFrame({ msgId: 'm2' })).toBe(true);
    expect(m.drainQueuedFrame(undefined)).toBe(true);
  });

  // 【補足】保留を表示できないホスト（presentsHolds: false、ACP 想定）の総合テスト:
  // 受理したものは宛先セッション付きでキューへ、保留すべきものは 'refused' で拒否、
  // 読まれずに終わったもの（expireQueued / close）は 'expired' を送る。
  it('serves a host of several sessions: routes accepts, refuses holds, expires what was never read', async () => {
    const sender = await startSenderInbox();
    const queued: PeerQueuedDelivery[] = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      ownsSessionId: (id) => id === 'session-a',
      presentsHolds: false,
      // A real meter: the repeat window is what the correction has to
      // give back.
      // 本物の計測器を使う: 補正で取り消さなければならないのは、重複判定の時間窓（repeat window）だからだ。
      admission: new PeerAdmission(),
      submit: (_modelText, _displayText, delivery) => {
        if (delivery) queued.push(delivery);
        return true;
      },
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const statusesOf = (msgId: string) =>
      receipts
        .filter((receipt) => receipt.type === 'control')
        .filter((receipt) => receipt.origMsgId === msgId)
        .map((receipt) => receipt.status);

    const accepted = peerFrame({
      content: 'build finished',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    // No review class asserted: a host that can show holds would park it.
    // レビュー区分を名乗らない: 保留を表示できるホストなら保留にするはずのフレーム。
    const wouldHold = buildUserFrame({
      content: 'unclassed',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, accepted);
    await send(started.socketPath!, wouldHold);
    await settle();
    expect(queued.map((delivery) => delivery.msgId)).toEqual([accepted.msgId]);
    expect(queued[0]!.toSessionId).toBe('session-a');
    expect(started.getHeld()).toEqual([]);
    expect(statusesOf(wouldHold.msgId)).toEqual(['refused']);

    await started.expireQueued(queued);
    await settle();
    expect(statusesOf(accepted.msgId)).toEqual(['delivered', 'expired']);

    // The same words again, under a fresh id, land rather than being
    // turned away as a repeat of a message nobody read.
    // 同じ文面を新しい id で再送すると、誰も読まなかったメッセージの重複として拒否されずに届く。
    const again = peerFrame({
      content: 'build finished',
      from: sender.socketPath,
      toSessionId: 'session-a',
    });
    await send(started.socketPath!, again);
    await settle();
    expect(statusesOf(again.msgId)).toEqual(['delivered']);
    expect(queued).toHaveLength(2);

    await started.close([queued[1]!]);
    await settle();
    expect(statusesOf(again.msgId)).toEqual(['delivered', 'expired']);
  });

  // 【補足】遅い相手への 'expired' 送信が終わるのを待たずに、別の相手への通知を独立して送れること。
  it('sends an independent expiry while a previous receiver is slow', async () => {
    const slow = await startSlowSenderInbox(800);
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const slowDone = vi.fn();
    const first = m
      .expireQueued([{ msgId: 'slow', from: slow.socketPath }])
      .then(slowDone);
    try {
      await m.expireQueued([{ msgId: 'ready', from: sender.socketPath }]);
      expect(receipts).toContainEqual(
        expect.objectContaining({ status: 'expired', origMsgId: 'ready' }),
      );
      expect(slowDone).not.toHaveBeenCalled();
    } finally {
      await first;
    }
  });

  // 【補足】ここからゲートの保留テスト。受信側が YOLO（確認なし）で、送信者が区分を名乗らない場合は保留する
  // （確認なしで他セッションの指示を実行してしまうのを防ぐ）。
  it('holds a message when the receiver bypasses prompts and the sender says nothing', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      buildUserFrame({ content: 'run the deploy', from: '/tmp/peer.sock' }),
    );
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(1);
    expect(m.getHeld()[0].cause).toBe('no-mode-asserted');
  });

  // 【補足】受信ポリシー設定 'hold' による保留では、その設定の出所スコープ（workspace 等）が記録される。
  it('carries the configured policy scope through the session gate', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'hold',
      getPolicyScope: () => 'workspace',
    });
    await send(
      m.socketPath!,
      peerFrame({ content: 'review me', from: '/tmp/peer.sock' }),
    );
    await settle();

    expect(m.getHeld()).toMatchObject([
      { cause: 'explicit-setting', policyScope: 'workspace' },
    ]);
  });

  // 【補足】パリティ規則: 送信者が bypass、受信者が prompting なら保留。受信者も YOLO に切り替わると
  // reevaluate('mode-changed') で解放される。
  it('holds a bypassing sender when the receiver prompts, until the receiver bypasses too', async () => {
    let mode = ApprovalMode.DEFAULT;
    const submitted: string[] = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    await send(
      started.socketPath!,
      buildUserFrame({
        content: 'apply the migration',
        from: '/tmp/peer.sock',
        fromMode: 'bypass',
      }),
    );
    await settle();
    expect(submitted).toHaveLength(0);
    expect(started.getHeld()).toMatchObject([{ cause: 'mode-mismatch' }]);

    mode = ApprovalMode.YOLO;
    expect(started.reevaluate('mode-changed')).toBe(1);
    expect(submitted).toHaveLength(1);
    expect(started.getHeld()).toHaveLength(0);
  });

  it('releases a held message when approved', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      peerFrame({ content: 'run the deploy', from: '/tmp/peer.sock' }),
    );
    await settle();

    const msgId = m.getHeld()[0].frame.msgId;
    expect(m.decide(msgId, 'approve')).toBe('done');
    expect(submitted).toHaveLength(1);
    expect(m.getHeld()).toHaveLength(0);
  });

  // 【補足】ここから起動直後のバッファと受領通知のテスト。
  it('admits a frame that lands while startup is still settling', async () => {
    chmodControl.holdSocketChmod = true;
    const socketPath = path.join(tmpDir, 'socks', 'self.sock');
    const startPromise = PeerMessaging.start({
      socketPath,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });

    await vi.waitFor(() => {
      expect(fsSync.existsSync(socketPath)).toBe(true);
    });
    await send(
      socketPath,
      peerFrame({ content: 'early frame', from: '/tmp/peer.sock' }),
    );
    await settle();

    chmodControl.release?.();
    const started = await startPromise;
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain('early frame');
  });

  it('buffers a message that arrives before the queue is wired', async () => {
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(
      started.socketPath!,
      peerFrame({ content: 'early bird', from: '/tmp/peer.sock' }),
    );
    await settle();

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain('early bird');
    expect(submitted[0]).not.toContain('origin="own-process"');
  });

  it('sends a delivery receipt back to the sender', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT);

    const frame = peerFrame({
      content: 'hi',
      from: sender.socketPath,
    });
    await send(m.socketPath!, frame);
    await settle();

    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'delivered',
      origMsgId: frame.msgId,
    });
  });

  it('reports held, then delivered, as the decision is made', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.YOLO);

    const frame = peerFrame({ content: 'hi', from: sender.socketPath });
    await send(m.socketPath!, frame);
    await settle();
    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'held',
    ]);

    m.decide(frame.msgId, 'approve');
    await settle();
    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'held',
      'delivered',
    ]);
  });

  it('expires held messages on close so the sender is not left waiting', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.YOLO);

    const frame = peerFrame({ content: 'hi', from: sender.socketPath });
    await send(m.socketPath!, frame);
    await settle();

    await m.close();
    messaging = null;
    await settle();

    expect(receipts.at(-1)).toMatchObject({
      status: 'expired',
      origMsgId: frame.msgId,
    });
  });

  it('does not try to answer a sender that gave no reply address', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    await expect(
      send(m.socketPath!, peerFrame({ content: 'anonymous' })),
    ).resolves.toBeUndefined();
    await settle();
    expect(receipts).toHaveLength(0);
  });

  it('ignores an inbound control frame instead of treating it as a message', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(m.socketPath!, {
      msgV: 1,
      msgId: 'c1',
      type: 'control',
      action: 'delivery_status',
      status: 'delivered',
      origMsgId: 'whatever',
    });
    await settle();
    expect(submitted).toHaveLength(0);
  });

  // 【補足】承認モードの変更で保留理由が解消したメッセージは自動的に解放される。
  it('releases held messages when the approval mode changes', async () => {
    let mode = ApprovalMode.YOLO;
    const submitted: string[] = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    await send(
      started.socketPath!,
      peerFrame({ content: 'later', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(submitted).toHaveLength(0);

    mode = ApprovalMode.DEFAULT;
    expect(started.reevaluate('approval-mode-changed')).toBe(1);
    expect(submitted).toHaveLength(1);
  });

  it('replays already-held messages to a late subscriber', async () => {
    // start() binds the socket before it returns, so a hold can park
    // before the UI subscribes; the subscriber must still hear about it.
    // start() は戻る前にソケットをバインドするので、UI が購読する前に保留が発生し得る。
    // その場合でも、後から購読したリスナーにその保留が伝わらなければならない。
    const { messaging: m } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      peerFrame({ content: 'early hold', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(m.getHeld()).toHaveLength(1);

    const seen: number[] = [];
    m.onHeldChange((held) => seen.push(held.length));
    expect(seen).toEqual([1]);
  });

  it('caps the accepted backlog and receipts the overflow as dropped', async () => {
    // Accepted frames drain at one per model turn but arrive at socket
    // speed; once the backlog is full the gate must refuse with an honest
    // receipt instead of growing the queue without bound. The receipt is
    // a drop naming the queue, not an expiry: no decision was pending.
    // 受理されたフレームはモデルの 1 ターンにつき 1 件しか消費されないのに、到着はソケットの速度。
    // バックログが満杯になったら、キューを際限なく伸ばすのではなく、正直な受領通知とともに拒否しなければならない。
    // その通知は「キューを理由とする破棄（dropped）」であって期限切れ（expired）ではない: 保留中の判断は無かったからだ。
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
      // Above the burst's own spread, so five drops arriving over several
      // socket round trips still fold into one batch, and well under the
      // wait loop's ceiling so that batch lands inside the test.
      // バースト自体のばらつきより長くして、ソケットの往復をまたいで届く 5 件の破棄も 1 つのバッチに
      // まとまるようにし、かつ待機ループの上限よりは十分短くしてそのバッチがテスト内に届くようにする。
      dropReceiptTrailMs: 250,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    let accepted = 0;
    started.setSubmitFn(() => {
      // Model a queue that already holds MAX_ACCEPTED_BACKLOG pending
      // submissions, the way AppContainer's wiring reports it.
      // AppContainer の配線が報告するのと同じように、すでに MAX_ACCEPTED_BACKLOG 件の送信待ちを抱えたキューを模す。
      if (accepted >= MAX_ACCEPTED_BACKLOG) return false;
      accepted += 1;
      return true;
    });

    const overflow = 5;
    for (let i = 0; i < MAX_ACCEPTED_BACKLOG + overflow; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    // Waits on what the assertions below need. Folding means the old
    // condition — one receipt per message — can never hold, so the loop
    // used to burn its whole ceiling and the exact counts passed by
    // accident of timing rather than by synchronisation.
    // 以下のアサーションが必要とする状態を待つ。集約（folding）があるので、以前の条件
    // —「1 メッセージにつき 1 通知」— は決して成立せず、ループは上限まで空回りしていた。
    // そのため正確な件数の検証は、同期ではなくタイミングの偶然で通っていた。
    const droppedReceipts = () =>
      receipts.filter((r) => r.type === 'control' && r.status === 'dropped');
    for (let waits = 0; waits < 50 && droppedReceipts().length < 2; waits++) {
      await settle();
    }

    expect(accepted).toBe(MAX_ACCEPTED_BACKLOG);
    // Five drops, two receipts: the first answers at once and the rest
    // are folded, so a flood costs the receiver connections it can spare.
    // 破棄 5 件に受領通知 2 通: 最初の 1 件は即座に答え、残りはまとめられる。
    // こうして大量送信（flood）でも受信側が使う接続数を抑えられる。
    const dropped = receipts.filter(
      (r): r is PeerControlFrame =>
        r.type === 'control' && r.status === 'dropped',
    );
    expect(dropped).toHaveLength(2);
    expect(dropped.every((r) => r.dropReason === 'queue-full')).toBe(true);
    expect(dropped[0]?.droppedMsgIds).toBeUndefined();
    expect(dropped[1]?.droppedMsgIds).toHaveLength(overflow - 2);
    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'expired'),
    ).toHaveLength(0);
  });

  // 【補足】submit 関数が配線される前のバッファにも上限があり、配線後は届いた順に流し出す。
  it('bounds the pre-wiring buffer and flushes it in order once wired', async () => {
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const overflow = 5;
    for (let i = 0; i < MAX_ACCEPTED_BACKLOG + overflow; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `early ${i}`, from: sender.socketPath }),
      );
    }
    for (
      let waits = 0;
      waits < 50 &&
      receipts.filter(
        (r) => r.type === 'control' && r.dropReason === 'queue-full',
      ).length < 1;
      waits++
    ) {
      await settle();
    }

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    expect(submitted).toHaveLength(MAX_ACCEPTED_BACKLOG);
    expect(submitted[0]).toContain('early 0');
    expect(submitted[MAX_ACCEPTED_BACKLOG - 1]).toContain(
      `early ${MAX_ACCEPTED_BACKLOG - 1}`,
    );
    // The buffer filling up is the same wall as the queue filling up, so
    // the overflow is receipted the same way: dropped, naming the queue.
    // バッファが満杯になるのはキューが満杯になるのと同じ壁なので、あふれた分も同じく
    // 「キューを理由とする dropped」として通知する。
    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'expired'),
    ).toHaveLength(0);
    expect(
      receipts.filter(
        (r): r is PeerControlFrame =>
          r.type === 'control' && r.dropReason === 'queue-full',
      ).length,
    ).toBeGreaterThan(0);
  });

  it('delivers every shutdown expiry receipt past the send cap', async () => {
    // close() must await the expiry receipts and the cap must not drop the
    // flush's tail: a session can hold MAX_HELD_MESSAGES messages, and
    // each one's sender is owed the expiry receipt before the process
    // exits.
    // close() は期限切れ通知の送信を待たなければならず、同時送信数の上限で末尾を取りこぼしてもいけない:
    // セッションは最大 MAX_HELD_MESSAGES 件を保留でき、プロセス終了前にそれぞれの送信者へ
    // 期限切れ通知を届ける義務がある。
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.YOLO);

    const heldCount = 40;
    for (let i = 0; i < heldCount; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `hold ${i}`, from: sender.socketPath }),
      );
    }
    await vi.waitFor(() => expect(m.getHeld()).toHaveLength(heldCount));

    await m.close();
    messaging = null;

    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'expired'),
    ).toHaveLength(heldCount);
  });

  // 【補足】終了時、大量の保留の期限切れ通知が、配送済み通知の訂正（backlog の補正）を押し出さないこと。
  it('does not let held expiry receipts crowd out backlog corrections', async () => {
    const slow = await startSlowSenderInbox(800);
    const sender = await startSenderInbox();
    let policy: InboundPolicy | undefined = 'hold';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => policy,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    for (let i = 0; i < MAX_HELD_MESSAGES; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `held ${i}`, from: slow.socketPath }),
      );
    }
    await vi.waitFor(() =>
      expect(started.getHeld()).toHaveLength(MAX_HELD_MESSAGES),
    );

    policy = undefined;
    for (let i = 0; i < MAX_ACCEPTED_BACKLOG; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `buffered ${i}`, from: sender.socketPath }),
      );
    }
    await vi.waitFor(() =>
      expect(
        receipts.filter(
          (frame) => frame.type === 'control' && frame.status === 'delivered',
        ),
      ).toHaveLength(MAX_ACCEPTED_BACKLOG),
    );

    await started.close();
    messaging = null;

    expect(
      receipts.filter(
        (frame) => frame.type === 'control' && frame.status === 'expired',
      ),
    ).toHaveLength(MAX_ACCEPTED_BACKLOG);
  });

  // 【補足】'delivered' を返したのに実際には読まれず終了した場合、'expired' で訂正する（送信者に嘘をつかない）。
  it('corrects the delivered receipt of a buffered message dropped at exit', async () => {
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    // No submit function wired: the frame is accepted into the buffer.
    // submit 関数が未配線: フレームは受理されてバッファに入る。

    const frame = peerFrame({
      content: 'early bird',
      from: sender.socketPath,
    });
    await send(started.socketPath!, frame);
    await settle();
    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'delivered',
    ]);

    await started.close();
    messaging = null;

    expect(receipts.map((r) => (r as { status: string }).status)).toEqual([
      'delivered',
      'expired',
    ]);

    // Wiring after close must not resurrect a corrected message.
    // close 後に配線しても、訂正済みのメッセージが復活してはならない。
    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(0);
  });

  it('corrects delivered receipts for messages still queued at exit', async () => {
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const queued: string[] = [];
    started.setSubmitFn((modelText) => {
      queued.push(modelText);
      return true;
    });
    started.setQueuedPeerCount(() => queued.length);

    const consumed = peerFrame({
      content: 'consumed',
      from: sender.socketPath,
    });
    const waiting = peerFrame({
      content: 'waiting',
      from: sender.socketPath,
    });
    await send(started.socketPath!, consumed);
    await send(started.socketPath!, waiting);
    await settle();
    expect(queued).toHaveLength(2);

    // The session consumed the first message; the second dies in the queue.
    // セッションは 1 件目を消費し、2 件目はキューの中で終わる。
    queued.shift();

    await started.close();
    messaging = null;

    const statusesFor = (msgId: string) =>
      receipts
        .filter((r) => r.type === 'control' && r.origMsgId === msgId)
        .map((r) => (r as { status: string }).status);
    expect(statusesFor(consumed.msgId)).toEqual(['delivered']);
    expect(statusesFor(waiting.msgId)).toEqual(['delivered', 'expired']);
  });

  it('asks each setting reader about the session a message is addressed to', async () => {
    const sender = await startSenderInbox();
    const asked: Record<string, Array<string | undefined>> = {
      policy: [],
      mode: [],
      expiry: [],
      scope: [],
    };
    // An explicit setting decides on its own, so it is the path that
    // reads the scope and arms the expiry; parity is the path that reads
    // the approval mode. One message each covers all four readers.
    // 明示的な設定はそれ単独で判定するので、スコープを読み期限切れタイマーを仕掛けるのはこの経路。
    // パリティは承認モードを読む経路。それぞれ 1 件ずつ送れば 4 つの読み取り関数すべてを網羅できる。
    // 【補足】4 つ = getApprovalMode / getPolicySetting / getHeldExpiryMs / getPolicyScope。
    let policy: InboundPolicy | undefined = 'hold';
    const { submitted } = await start(null, {
      ownsSessionId: (id) => id === 'hosted-1',
      getPolicySetting: (id) => {
        asked['policy']!.push(id);
        return policy;
      },
      getApprovalMode: (id) => {
        asked['mode']!.push(id);
        return ApprovalMode.DEFAULT;
      },
      getHeldExpiryMs: (id) => {
        asked['expiry']!.push(id);
        return 60_000;
      },
      getPolicyScope: (id) => {
        asked['scope']!.push(id);
        return 'workspace';
      },
    });
    await send(
      messaging!.socketPath!,
      peerFrame({
        content: 'held by the setting',
        from: sender.socketPath,
        toSessionId: 'hosted-1',
      }),
    );
    await settle();
    policy = undefined;
    await send(
      messaging!.socketPath!,
      peerFrame({
        content: 'delivered by parity',
        from: sender.socketPath,
        toSessionId: 'hosted-1',
      }),
    );
    await settle();

    expect(submitted).toHaveLength(1);
    expect(messaging!.getHeld()).toHaveLength(1);
    // Every reader that judges a message is asked about the session it
    // is addressed to, never about the process.
    // メッセージを判定する読み取り関数はすべて、プロセスではなく宛先セッションについて問い合わせを受ける。
    for (const [reader, ids] of Object.entries(asked)) {
      expect([reader, ids.length > 0]).toEqual([reader, true]);
      expect([reader, new Set(ids)]).toEqual([reader, new Set(['hosted-1'])]);
    }
  });

  it('settles a partially flushed buffer alongside queued frames at exit', async () => {
    // deliver() flushes the buffer before admitting anything new, so the
    // unflushed tail of the buffer always sits after every queued frame in
    // the outstanding set; close must correct both groups, not just one.
    // deliver() は新しいものを受け入れる前にバッファを流し出すので、バッファの未送出の末尾は
    // 未処理集合（outstanding）の中で常にキュー内のどのフレームよりも後ろにある。close は片方だけでなく両方を訂正しなければならない。
    const sender = await startSenderInbox();
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const frames = [0, 1, 2].map((i) =>
      peerFrame({ content: `mixed ${i}`, from: sender.socketPath }),
    );
    for (const frame of frames) {
      await send(started.socketPath!, frame);
    }
    await settle();

    // The queue takes only the first flush; the rest stay buffered.
    // キューは最初に流し出した 1 件だけを受け取り、残りはバッファに留まる。
    const queue: string[] = [];
    started.setSubmitFn((modelText) => {
      if (queue.length >= 1) return false;
      queue.push(modelText);
      return true;
    });
    started.setQueuedPeerCount(() => queue.length);

    await started.close();
    messaging = null;

    const statusesFor = (msgId: string) =>
      receipts
        .filter((r) => r.type === 'control' && r.origMsgId === msgId)
        .map((r) => (r as { status: string }).status);
    for (const frame of frames) {
      expect(statusesFor(frame.msgId)).toEqual(['delivered', 'expired']);
    }
  });

  it('flags a re-admitted body under a reviewed id once its tombstone prunes', async () => {
    // The listing guard must bind to the entries, not just their ids: an
    // evicted id's tombstone is pruned after MAX_SETTLED_IDS further
    // settlements, making the id re-admittable — the same ids in the same
    // order can then mask a swapped body at decide time.
    // 一覧のガードは id だけでなくエントリ自体に結び付ける必要がある: 追い出された id の墓標（tombstone）は
    // さらに MAX_SETTLED_IDS 件が確定した後に刈り取られ、その id は再受理可能になる。
    // すると同じ id が同じ順序で並び、判断時に中身がすり替わっていても見抜けなくなる。
    // 【補足】ユーザーが `/peers` で見た一覧と、承認時点の実体が違えば「一覧が古い（stale）」として承認を拒む仕組みの検証。
    const sender = await startSenderInbox();
    let mode = ApprovalMode.YOLO;
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => mode,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: unmeteredAdmission(),
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    started.setSubmitFn(() => true);

    const target = peerFrame({
      content: 'BODY-1',
      from: sender.socketPath,
    });
    await send(started.socketPath!, target);
    await settle();
    started.recordHeldListing(started.getHeld());

    // Evict the target with newer holds, then release them again.
    // 新しい保留で対象を追い出し、それらを再び解放する。
    for (let i = 0; i < MAX_HELD_MESSAGES; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `evict ${i}`, from: sender.socketPath }),
      );
    }
    mode = ApprovalMode.DEFAULT;
    started.reevaluate('test');
    expect(started.getHeld()).toHaveLength(0);

    // Prune the target's tombstone with MAX_SETTLED_IDS fresh settlements.
    // MAX_SETTLED_IDS 件の新たな確定で、対象の墓標を刈り取る。
    for (let i = 0; i < MAX_SETTLED_IDS; i++) {
      await send(
        started.socketPath!,
        peerFrame({ content: `churn ${i}`, from: sender.socketPath }),
      );
    }

    // The id is re-admittable now; ids and order match the old listing.
    // これで id は再受理可能。id と順序は古い一覧と一致している。
    mode = ApprovalMode.YOLO;
    await send(started.socketPath!, {
      ...target,
      message: { role: 'user', content: 'BODY-2' },
    });
    await vi.waitFor(() => expect(started.getHeld()).toHaveLength(1));

    expect(started.heldSetChangedSinceListing()).toBe(true);
  });

  // 【補足】close() を 2 回呼んでも例外にならない（冪等）。終了処理が複数経路から呼ばれ得るため。
  it('is safe to close twice', async () => {
    const { messaging: m } = await start();
    await m.close();
    await expect(m.close()).resolves.toBeUndefined();
    messaging = null;
  });
});

// 【補足】受信箱の認証まわりのテスト。受信箱は接続の最初にトークンを要求し、どのトークンで認証されたかで
// 送信元の種別が決まる: 公開トークン（ピア）、子プロセス用トークン（自セッションが起動したプロセス）。
// トークンは環境変数 MESSAGING_TOKEN_ENV / ソケットパスは MESSAGING_SOCKET_ENV で子プロセスへ渡す。
describe.skipIf(isWindows)('inbox auth wiring', () => {
  it('drops an unauthenticated frame before the gate sees it', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);
    await send(
      m.socketPath!,
      peerFrame({ content: 'no token', from: '/tmp/peer.sock' }),
      {},
    ).catch(() => {
      // The inbox may reset the connection mid-write.
      // 受信箱が書き込み途中で接続をリセットすることがある。
    });
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(0);
  });

  it('publishes the token alongside the socket path, and clears both', async () => {
    const published: Array<[string | undefined, string | undefined]> = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async (ipcPath, ipcToken) => {
        published.push([ipcPath, ipcToken]);
      },
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    expect(published).toEqual([[started.socketPath, TEST_TOKEN]]);
    expect(process.env[MESSAGING_SOCKET_ENV]).toBe(started.socketPath);
    // Children are handed the child token, never the published one.
    // 子プロセスには公開トークンではなく、子プロセス用トークンだけを渡す。
    expect(process.env[MESSAGING_TOKEN_ENV]).toBe(TEST_CHILD_TOKEN);

    await started.close();
    messaging = null;
    expect(published[1]).toEqual([undefined, undefined]);
    expect(process.env[MESSAGING_SOCKET_ENV]).toBeUndefined();
    expect(process.env[MESSAGING_TOKEN_ENV]).toBeUndefined();
  });

  it('drops an inherited address and token when the inbox never binds', async () => {
    // A session that binds no inbox of its own must not hand an ancestor's
    // capability to its children: a hook following the documented injection
    // pattern would authenticate to the ANCESTOR's inbox and land its
    // message in the wrong session's context, reporting success.
    // 自分の受信箱をバインドしないセッションは、祖先のケイパビリティ（capability: 接続権）を子に渡してはならない:
    // ドキュメント記載の注入パターンに従うフックは「祖先」の受信箱に認証し、別セッションのコンテキストに
    // メッセージを届けた上で成功を報告してしまう。
    process.env[MESSAGING_SOCKET_ENV] = '/inherited/ancestor.sock';
    process.env[MESSAGING_TOKEN_ENV] = 'inherited-ancestor-token';

    // A regular file where the socket's parent directory should be: the
    // inbox cannot create the directory, so it never binds.
    // ソケットの親ディレクトリがあるべき場所に普通のファイルを置く: 受信箱はディレクトリを作れず、バインドできない。
    const blocker = path.join(tmpDir, 'not-a-dir');
    await fs.writeFile(blocker, '');

    const started = await PeerMessaging.start({
      socketPath: path.join(blocker, 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
    });

    expect(started).toBeNull();
    expect(process.env[MESSAGING_SOCKET_ENV]).toBeUndefined();
    expect(process.env[MESSAGING_TOKEN_ENV]).toBeUndefined();
  });

  it('authenticates receipts with the reply token the frame offered', async () => {
    // The sender's inbox requires its own token; a receipt can only land
    // if it carries the replyToken from the original frame.
    // 送信者の受信箱は自分のトークンを要求する。受領通知が届くのは、元フレームの replyToken を伴う場合だけ。
    const SENDER_TOKEN = 'sender-inbox-token';
    const sender = await startPeerInbox({
      socketPath: path.join(tmpDir, 'socks', 'sender.sock'),
      requiredToken: SENDER_TOKEN,
      onFrame: (frame) => receipts.push(frame),
    });
    if (!sender) throw new Error('sender inbox failed to start');
    senderInbox = sender;

    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getSessionId: () => 'session-now',
    });
    const withToken = peerFrame({
      content: 'stale pin',
      from: sender.socketPath,
      replyToken: SENDER_TOKEN,
      toSessionId: 'session-before',
    });
    await send(m.socketPath!, withToken);
    await settle();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      type: 'control',
      status: 'misaddressed',
      origMsgId: withToken.msgId,
    });

    // Without a replyToken the receipt bounces off the sender's own auth.
    // replyToken が無いと、受領通知は送信者自身の認証に弾かれる。
    const withoutToken = peerFrame({
      content: 'stale pin, old sender',
      from: sender.socketPath,
      toSessionId: 'session-before',
    });
    await send(m.socketPath!, withoutToken);
    await settle();
    expect(receipts).toHaveLength(1);
  });

  it('authenticates a held receipt, not only the misaddressed one', async () => {
    // The gate's own reportStatus path — held/denied/delivered — is the one
    // a real peer meets first. Without the replyToken the hold signal never
    // reaches the sender's token-required inbox and its ledger sits on
    // 'pending' forever, with nothing to show the user.
    // ゲート自身の reportStatus 経路 — held/denied/delivered — は本物の peer が最初に出会うもの。
    // replyToken が無いと保留の知らせはトークン必須の送信者受信箱に届かず、その台帳は永遠に 'pending' のままで、
    // ユーザーに見せるものが何も無い。
    const SENDER_TOKEN = 'held-sender-token';
    const sender = await startPeerInbox({
      socketPath: path.join(tmpDir, 'socks', 'sender.sock'),
      requiredToken: SENDER_TOKEN,
      onFrame: (frame) => receipts.push(frame),
    });
    if (!sender) throw new Error('sender inbox failed to start');
    senderInbox = sender;

    // Policy 'hold' parks the message and reports it back.
    // ポリシー 'hold' がメッセージを保留し、その旨を送信者に返す。
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'hold',
    });
    const frame = peerFrame({
      content: 'please review',
      from: sender.socketPath,
      replyToken: SENDER_TOKEN,
    });
    await send(m.socketPath!, frame);
    await settle();

    expect(m.getHeld()).toHaveLength(1);
    expect(receipts).toMatchObject([
      { type: 'control', status: 'held', origMsgId: frame.msgId },
    ]);
  });

  it('generates a 64-hex inbox token when none is injected', async () => {
    // Every other test injects the token through the seam, so the default
    // is the one branch that ships to users: a constant or truncated value
    // here would hand every session the same guessable capability.
    // 他のテストはすべて差し込み口からトークンを注入するので、既定の生成処理こそが利用者に届く唯一の分岐だ:
    // ここが定数や切り詰めた値だと、全セッションに同じ推測可能なケイパビリティを配ることになる。
    const published: Array<[string | undefined, string | undefined]> = [];
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'generated.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async (ipcPath, ipcToken) => {
        published.push([ipcPath, ipcToken]);
      },
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    const token = published[0][1];
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const childToken = process.env[MESSAGING_TOKEN_ENV];
    expect(childToken).toMatch(/^[0-9a-f]{64}$/);
    // Two independent draws: a child must not be able to pass as a peer.
    // 独立した 2 回の乱数生成: 子プロセスが peer になりすませてはならない。
    expect(childToken).not.toBe(token);

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });

    // Both generated capabilities are the ones the inbox actually accepts.
    // 生成した 2 つのケイパビリティは、どちらも受信箱が実際に受け付けるものである。
    await sendPeerFrame(
      started.socketPath!,
      peerFrame({ content: 'with the generated token' }),
      { authToken: token },
    );
    await sendPeerFrame(
      started.socketPath!,
      peerFrame({ content: 'with the generated child token' }),
      { authToken: childToken },
    );
    await settle();
    expect(submitted).toHaveLength(2);
    expect(submitted[0]).not.toContain('origin="own-process"');
    expect(submitted[1]).toContain('origin="own-process"');
  });

  // 【補足】子プロセス用トークンで届いたメッセージは「自セッション自身のもの（own-process）」として扱われ、
  // パリティ規則では保留されるはずの状況でも配送される。同じフレームでも公開トークンなら保留される（次のテスト）。
  it("delivers a child-token message the parity rule would hold, as the session's own", async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(m.socketPath!, peerFrame({ content: 'build finished' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    expect(m.getHeld()).toHaveLength(0);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain(
      '<cross_session_message from="own process" origin="own-process">',
    );
    expect(submitted[0].modelText).not.toContain('another Qwen Code session');
    expect(submitted[0].displayText).toBe(
      'Message from a process this session started (own process): build finished',
    );
  });

  it('holds the same frame when it arrives on the published token', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.YOLO);
    await send(
      m.socketPath!,
      peerFrame({ content: 'build finished', from: '/tmp/peer.sock' }),
    );
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(1);
    expect(m.getHeld()[0].selfSent).toBeUndefined();
  });

  it('parks a child-token message under an explicit hold', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'hold',
    });
    await send(m.socketPath!, peerFrame({ content: 'build finished' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ selfSent: true }]);
    // Released as itself: the envelope still says whose process it was.
    // 自分自身として解放される: 封筒には依然として誰のプロセスだったかが書かれている。
    expect(m.decide(m.getHeld()[0].frame.msgId, 'approve')).toBe('done');
    expect(submitted[0].modelText).toContain('origin="own-process"');
  });

  it("keeps a child-token message's origin across the pre-submit buffer", async () => {
    // start() wires the submit function at once; here it is withheld so
    // the message waits in the buffer, and the origin must survive the wait.
    // start() は通常すぐに submit 関数を配線するが、ここではそれを保留してメッセージをバッファで待たせる。
    // 待っている間も送信元の種別（origin）が失われてはならない。
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.YOLO,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    await send(started.socketPath!, peerFrame({ content: 'early' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain('origin="own-process"');
  });

  it('keeps both origins when a later arrival retries a partial flush', async () => {
    const policy = { value: undefined as InboundPolicy | undefined };
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.YOLO,
      getPolicySetting: () => policy.value,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(started.socketPath!, peerFrame({ content: 'buffered child' }), {
      authToken: TEST_CHILD_TOKEN,
    });
    await settle();
    policy.value = 'accept';
    await send(
      started.socketPath!,
      peerFrame({ content: 'buffered peer', from: '/tmp/peer.sock' }),
    );
    await settle();

    const submitted: string[] = [];
    let refuseOnce = true;
    started.setSubmitFn((modelText) => {
      if (refuseOnce) {
        refuseOnce = false;
        return false;
      }
      submitted.push(modelText);
      return true;
    });

    await send(
      started.socketPath!,
      peerFrame({ content: 'trigger drain', from: '/tmp/peer.sock' }),
    );
    await settle();

    expect(submitted).toHaveLength(3);
    expect(submitted[0]).toContain('buffered child');
    expect(submitted[0]).toContain('origin="own-process"');
    expect(submitted[1]).toContain('buffered peer');
    expect(submitted[1]).not.toContain('origin="own-process"');
  });
});

// 【補足】保留メッセージの期限切れ（getHeldExpiryMs で設定）のテスト。期限が来たら保留から外し、
// 送信者に通知する。あわせて `/peers` の一覧が古くなったかの判定（stale 判定）との関係も検証する。
describe.skipIf(isWindows)('held message expiry', () => {
  it('reports the configured lifetime for the /peers listing', async () => {
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => 90_000,
    });
    expect(messaging.getHeldExpiryMs()).toBe(90_000);
  });

  it('reports null when holds do not expire', async () => {
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => null,
    });
    expect(messaging.getHeldExpiryMs()).toBeNull();
  });

  it('expires a held message and receipts the sender', async () => {
    const sender = await startSenderInbox();
    const { messaging, submitted } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      // Real timers: the waits below outlast this window, so it only has
      // to be short, not exact.
      // 実タイマーを使う: 以下の待ち時間はこの窓より長いので、窓は短ければよく、正確である必要はない。
      getHeldExpiryMs: () => 250,
    });

    await sendPeerFrame(
      messaging.socketPath!,
      buildUserFrame({ content: 'anyone there?', from: sender.socketPath }),
      { authToken: TEST_TOKEN },
    );
    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(1));

    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(0));

    expect(submitted).toHaveLength(0);
    await vi.waitFor(() =>
      expect(
        receipts
          .filter((frame) => frame.type === 'control')
          .map((frame) => (frame as { status: string }).status),
      ).toContain('expired'),
    );
  });

  it('does not call a listing stale when only an expiry removed an entry', async () => {
    // The expiry timer is a fourth mover of the held set, alongside the
    // arrivals, evictions and releases the guard was written for. A
    // removal cannot make a printed handle resolve to a different
    // message -- `resolveHeld` prefix-matches over the current set, so
    // shrinking only narrows it -- and bouncing it refuses a decision
    // that would have been correct.
    // 期限切れタイマーは、ガードが想定していた到着・追い出し・解放に続く、保留集合を動かす 4 つ目の要因。
    // 削除によって表示済みのハンドルが別のメッセージを指すことはない -- `resolveHeld` は現在の集合に対して
    // 前方一致するので、縮めば候補が狭まるだけ -- よってそれを跳ね返すと、正しかったはずの判断を拒むことになる。
    const sender = await startSenderInbox();
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => 250,
    });

    await sendPeerFrame(
      messaging.socketPath!,
      buildUserFrame({ content: 'first', from: sender.socketPath }),
      { authToken: TEST_TOKEN },
    );
    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(1));
    messaging.recordHeldListing(messaging.getHeld());
    expect(messaging.heldSetChangedSinceListing()).toBe(false);

    await vi.waitFor(() => expect(messaging.getHeld()).toHaveLength(0));

    expect(messaging.heldSetChangedSinceListing()).toBe(false);
  });

  it('calls a listing stale when an expiry lets a handle reassign', async () => {
    // The exception to the rule above. `msgId` is peer-chosen and only
    // shape-checked, so a peer can park `abc` beside `abc12345`. While
    // both are held the handles are distinct and `resolveHeld`'s
    // exact-match tier gives `abc` to the shorter one. Once `abc`
    // expires, that handle falls through to prefix-matching and would
    // release `abc12345` -- a different message than the user reviewed.
    // 上の規則の例外。`msgId` は peer が選び、形式しか検査されないので、peer は `abc` と `abc12345` を並べて保留させられる。
    // 両方が保留中ならハンドルは区別でき、`resolveHeld` の完全一致の段で `abc` は短い方に割り当たる。
    // `abc` が期限切れになると、そのハンドルは前方一致に落ちて `abc12345` を解放してしまう
    // -- ユーザーがレビューしたのとは別のメッセージを。
    const sender = await startSenderInbox();
    const { messaging } = await start(ApprovalMode.YOLO, {
      getPolicySetting: () => 'hold',
      getHeldExpiryMs: () => 3000,
    });

    await sendPeerFrame(
      messaging.socketPath!,
      {
        ...buildUserFrame({ content: 'short', from: sender.socketPath }),
        msgId: 'abc',
      },
      { authToken: TEST_TOKEN },
    );
    await settle();
    // Parked later, so it outlives the shorter id's window. The gap is
    // half the lifetime, so the first assertion below still has ~1.4s of
    // slack: on a loaded CI runner these sleeps overshoot by hundreds of
    // ms, and a tighter gap expires `abc` before the assertion runs.
    // 後から保留させるので、短い id の窓より長生きする。間隔は寿命の半分なので、最初のアサーションには
    // まだ約 1.4 秒の余裕がある: 負荷の高い CI ランナーではこれらの sleep が数百 ms 超過するので、
    // 間隔を詰めるとアサーションの前に `abc` が期限切れになってしまう。
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await sendPeerFrame(
      messaging.socketPath!,
      {
        ...buildUserFrame({ content: 'long', from: sender.socketPath }),
        msgId: 'abc12345',
      },
      { authToken: TEST_TOKEN },
    );
    await settle();
    expect(messaging.getHeld().map((e) => e.frame.msgId)).toEqual([
      'abc',
      'abc12345',
    ]);
    messaging.recordHeldListing(messaging.getHeld());
    expect(messaging.heldSetChangedSinceListing()).toBe(false);

    // `abc` ages past 3000ms while `abc12345` still has ~1.1s left.
    // `abc` は 3000ms を過ぎるが、`abc12345` にはまだ約 1.1 秒残っている。
    await new Promise((resolve) => setTimeout(resolve, 1800));
    await settle();
    expect(messaging.getHeld().map((e) => e.frame.msgId)).toEqual(['abc12345']);

    expect(messaging.heldSetChangedSinceListing()).toBe(true);
  });

  // 【補足】ポリシーによる拒否（refuse）は、ユーザーの却下（denied）と区別して 'refused' で通知する。
  it('receipts a refusal as refused rather than denied', async () => {
    const sender = await startSenderInbox();
    const { messaging } = await start(ApprovalMode.DEFAULT, {
      getPolicySetting: () => 'refuse',
    });

    await sendPeerFrame(
      messaging.socketPath!,
      buildUserFrame({ content: 'hello', from: sender.socketPath }),
      { authToken: TEST_TOKEN },
    );
    await settle();

    const statuses = receipts
      .filter((frame) => frame.type === 'control')
      .map((frame) => (frame as { status: string }).status);
    expect(statuses).toEqual(['refused']);
  });
});

// 【補足】コントローラー権限（controller grant）のテスト。addPeerController() でレジストリファイルに登録した
// 外部プログラム（例: 音声ブリッジ）は専用トークンで接続でき、ユーザーの代理として扱われるため
// パリティ規則による保留を受けずに配送される。トークンは失効させると再起動なしで即座に無効になる。
describe.skipIf(isWindows)('controller grants', () => {
  let registryPath: string;

  beforeEach(() => {
    registryPath = path.join(tmpDir, 'peer-controllers.json');
  });

  async function grant(label: string): Promise<{ id: string; token: string }> {
    const { record, token } = await addPeerController(label, registryPath);
    return { id: record.id, token };
  }

  it('delivers a message the parity rule would hold, and says which grant let it in', async () => {
    // No fromMode at all — an external program has no review class — into
    // a prompting receiver, which holds exactly this under parity alone.
    // fromMode を一切付けない — 外部プログラムにはレビュー区分が無い — フレームを prompting の受信者へ送る。
    // パリティ規則だけなら、まさにこれは保留される。
    const { token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(m.getHeld()).toHaveLength(0);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain(
      '<cross_session_message from="controller" origin="controller" controller="voice bridge">',
    );
    expect(submitted[0].modelText).toContain(
      "relaying your user's instructions",
    );
    expect(submitted[0].displayText).toBe(
      'Message from a trusted controller (voice bridge): open the diff',
    );
  });

  it('holds the same frame when it arrives on the published peer token', async () => {
    // The grant is a fact about the connection, not about the sender: the
    // same bytes on an ordinary peer token are held as before.
    // 権限は送信者ではなく接続についての事実: 同じバイト列でも普通の peer トークンで届けば従来どおり保留される。
    await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }));
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ cause: 'no-mode-asserted' }]);
    expect(m.getHeld()[0].controller).toBeUndefined();
  });

  it('stops admitting a revoked token at once, with no restart', async () => {
    const { id, token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'first' }), {
      authToken: token,
    });
    await settle();
    expect(submitted).toHaveLength(1);

    expect(await removePeerController(id, registryPath)).not.toBeNull();

    // The connection is now dropped at the auth line: nothing is
    // submitted, nothing is held, and no receipt comes back — the same
    // as any other unknown token.
    // 接続は今や認証行で切られる: 何も送信されず、何も保留されず、受領通知も返らない — 他の未知トークンと同じ。
    await send(m.socketPath!, buildUserFrame({ content: 'second' }), {
      authToken: token,
    }).catch(() => {});
    await settle();
    expect(submitted).toHaveLength(1);
    expect(m.getHeld()).toHaveLength(0);
  });

  it('admits a grant minted after the session started', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });
    const { token } = await grant('voice bridge');

    await send(m.socketPath!, buildUserFrame({ content: 'later' }), {
      authToken: token,
    });
    await settle();
    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).toContain('origin="controller"');
  });

  // 【補足】相対パスで渡されたレジストリパスは、起動時に絶対パスへ固定する（後で cwd が変わっても同じファイルを読む）。
  it('pins a relative controller registry path before the cwd changes', async () => {
    const originalCwd = process.cwd();
    const originalHome = process.env['QWEN_HOME'];
    const relativeHome = 'relative-qwen-home';
    try {
      process.env['QWEN_HOME'] = relativeHome;
      process.chdir(tmpDir);
      resetPeerControllerRegistryPathForTest();
      const expectedRegistry = path.join(
        tmpDir,
        relativeHome,
        'peer-controllers.json',
      );
      const { token } = await addPeerController(
        'voice bridge',
        expectedRegistry,
      );
      const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT);

      process.chdir(path.dirname(tmpDir));
      await send(m.socketPath!, buildUserFrame({ content: 'after cd' }), {
        authToken: token,
      });
      await settle();

      expect(submitted).toHaveLength(1);
      expect(submitted[0].modelText).toContain('origin="controller"');
    } finally {
      process.chdir(originalCwd);
      if (originalHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalHome;
      resetPeerControllerRegistryPathForTest();
    }
  });

  it('keeps controller attribution while waiting for the UI submitter', async () => {
    const { token } = await grant('voice bridge');
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
      controllerRegistryPath: registryPath,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(started.socketPath!, buildUserFrame({ content: 'buffered' }), {
      authToken: token,
    });
    await settle();

    const submitted: string[] = [];
    started.setSubmitFn((modelText) => {
      submitted.push(modelText);
      return true;
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain(
      'origin="controller" controller="voice bridge"',
    );
  });

  it('parks a controller message under an explicit hold and releases it as itself', async () => {
    const { token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
      getPolicySetting: () => 'hold',
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([
      { cause: 'explicit-setting', controller: { label: 'voice bridge' } },
    ]);
    expect(m.decide(m.getHeld()[0].frame.msgId, 'approve')).toBe('done');
    expect(submitted[0].modelText).toContain(
      'origin="controller" controller="voice bridge"',
    );
  });

  it('keeps a revoked controller message parked without controller authority', async () => {
    let policy: 'hold' | undefined = 'hold';
    const { id, token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
      getPolicySetting: () => policy,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(await removePeerController(id, registryPath)).not.toBeNull();
    expect(m.forgetController(id)).toBe(1);
    expect(m.getHeld()[0].controller).toBeUndefined();

    policy = undefined;
    expect(m.reevaluate('setting cleared')).toBe(0);
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ cause: 'no-mode-asserted' }]);
  });

  it('keeps an externally revoked controller message parked without controller authority', async () => {
    let policy: 'hold' | undefined = 'hold';
    const { id, token } = await grant('voice bridge');
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
      getPolicySetting: () => policy,
    });

    await send(m.socketPath!, buildUserFrame({ content: 'open the diff' }), {
      authToken: token,
    });
    await settle();

    expect(await removePeerController(id, registryPath)).not.toBeNull();
    policy = undefined;
    expect(m.reevaluate('setting cleared')).toBe(0);
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toMatchObject([{ cause: 'no-mode-asserted' }]);
    expect(m.getHeld()[0].controller).toBeUndefined();
  });

  it('removes revoked controller authority from startup-buffered messages', async () => {
    const { id, token } = await grant('voice bridge');
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => undefined,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      childToken: TEST_CHILD_TOKEN,
      controllerRegistryPath: registryPath,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;

    await send(started.socketPath!, buildUserFrame({ content: 'buffered' }), {
      authToken: token,
    });
    await settle();
    expect(await removePeerController(id, registryPath)).not.toBeNull();

    expect(started.reevaluate('controller removed')).toBe(0);
    const submitted: Array<{ modelText: string; displayText: string }> = [];
    started.setSubmitFn((modelText, displayText) => {
      submitted.push({ modelText, displayText });
      return true;
    });

    expect(submitted).toHaveLength(1);
    expect(submitted[0].modelText).not.toContain('origin="controller"');
    expect(submitted[0].displayText).toBe(
      'Message from another session (unknown session): buffered',
    );
  });

  it('is unavailable when this home has minted nothing', async () => {
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      controllerRegistryPath: registryPath,
    });
    await send(m.socketPath!, buildUserFrame({ content: 'let me in' }), {
      authToken: `qpc_${'f'.repeat(64)}`,
    }).catch(() => {});
    await settle();
    expect(submitted).toHaveLength(0);
    expect(m.getHeld()).toHaveLength(0);
  });
});

// 【補足】レート制限（PeerAdmission のトークンバケット）で破棄したときの受領通知のテスト。
// 大量送信には「最初の 1 通は即時、残りは後でまとめて 1 通（folding）」で答え、受信側の負荷を抑える。
// 送信者側では、受け取った dropped 通知に応じて送信ペーサーのミラー（相手のバケット残量の推定）を補正する。
describe.skipIf(isWindows)('PeerMessaging drops', () => {
  it('answers a flood with one receipt now and one folding the rest', async () => {
    const sender = await startSenderInbox();
    const { messaging: m, submitted } = await start(ApprovalMode.DEFAULT, {
      admission: new PeerAdmission({ limits: { bucketCapacity: 2 } }),
      dropReceiptTrailMs: 250,
    });

    for (let i = 0; i < 6; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    for (let waits = 0; waits < 50 && receipts.length < 4; waits++) {
      await settle();
    }

    expect(submitted).toHaveLength(2);
    const dropped = receipts.filter(
      (r): r is PeerControlFrame =>
        r.type === 'control' && r.status === 'dropped',
    );
    expect(dropped).toHaveLength(2);
    expect(dropped[0]?.dropReason).toBe('rate-limited');
    expect(dropped[0]?.droppedMsgIds).toBeUndefined();
    expect(dropped[1]?.droppedMsgIds).toHaveLength(2);
  });

  it('tells this session user once, with the count it stands for', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      admission: new PeerAdmission({ limits: { bucketCapacity: 0 } }),
    });
    const notices: Array<{ reason: string; suppressed: number }> = [];
    m.onDropped(({ reason, suppressed }) =>
      notices.push({ reason, suppressed }),
    );

    for (let i = 0; i < 5; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    await settle();

    expect(notices).toHaveLength(1);
    expect(notices[0]).toEqual({ reason: 'rate-limited', suppressed: 0 });
  });

  it('settles every id a folded receipt names, and reports once', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const emitted: Array<{
      status: string;
      dropped?: number;
      dropReason?: string;
      address: string;
    }> = [];
    m.onReceipt(({ status, dropped, dropReason, address }) =>
      emitted.push({ status, dropped, dropReason, address }),
    );

    // The receipt's `from` is the receiver's own socket path, which is
    // exactly what the send-side mirror is keyed by — so this also pins
    // that the drain reaches the right bucket.
    // 受領通知の `from` は受信者自身のソケットパスで、送信側のミラーのキーもまさにそれ — なので、
    // 排出（drain）が正しいバケットに届くこともここで固定している。
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    trackSentPeerMessageForTest('sent-a', 'app-ab', receiverPath);
    trackSentPeerMessageForTest('sent-b', 'app-ab', receiverPath);
    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'sent-a',
        from: receiverPath,
        dropReason: 'rate-limited',
        // One this session never sent: answered for nothing, like every
        // other receipt naming a stranger's id.
        // このセッションが送っていない 1 件: 他人の id を名指す他の受領通知と同様、何にも対応しない。
        droppedMsgIds: ['sent-b', 'never-sent'],
      }),
    );
    await settle();

    expect(emitted).toEqual([
      {
        status: 'dropped',
        dropped: 2,
        dropReason: 'rate-limited',
        address: 'app-ab',
      },
    ]);
    expect(drained).toEqual([receiverPath]);
    expect(forgotten).toEqual([
      { ipcPath: receiverPath, messageIds: ['sent-a', 'sent-b'] },
    ]);
  });

  it('corrects the per-message baseline for every dropped receipt', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    trackSentPeerMessageForTest('sent-c', 'app-ab', receiverPath);
    trackSentPeerMessageForTest('sent-d', 'app-ab', receiverPath);

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'sent-c',
        from: receiverPath,
        dropReason: 'queue-full',
      }),
    );
    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'sent-d',
        from: receiverPath,
        dropReason: 'duplicate',
      }),
    );
    await settle();

    // Queue-full never retained the body. Duplicate did retain the same
    // body and charged no token, so its mirror record stays as the baseline.
    // キュー満杯（queue-full）では本文は保持されなかった。重複（duplicate）は同じ本文を保持していて
    // トークンを消費していないので、そのミラー記録が基準としてそのまま残る。
    expect(drained).toEqual([]);
    expect(forgotten).toEqual([
      { ipcPath: receiverPath, messageIds: ['sent-c'] },
    ]);
    expect(tokenRefunded).toEqual([
      { ipcPath: receiverPath, messageIds: ['sent-d'] },
    ]);
  });

  it('does not empty the mirror for a wall the receiver has refilled past', async () => {
    // A receipt can wait: when the window's receipt budget is spent, a
    // drop is parked in a trailing batch and answered later. By then the
    // bucket it describes may have refilled completely, and emptying the
    // mirror against it would hold this session back from sends the
    // receiver would take — the one thing a mirror must never do.
    // 受領通知は待たされることがある: 時間窓の通知予算を使い切ると、破棄は後続のバッチに回され後で答えられる。
    // その頃には、通知が述べているバケットは完全に補充されているかもしれず、それに合わせてミラーを空にすると、
    // 受信者が受け入れるはずの送信をこのセッションが控えてしまう — ミラーが決してしてはならないことだ。
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    const refillMs =
      (PEER_ADMISSION_LIMITS.bucketCapacity /
        PEER_ADMISSION_LIMITS.refillPerSecond) *
      1000;
    let wall = 0;
    setSendPacerClockForTest(undefined, () => wall);
    try {
      trackSentPeerMessageForTest('sent-old', 'app-ab', receiverPath);
      wall = refillMs + 1;

      await send(
        m.socketPath!,
        buildDeliveryStatusFrame({
          status: 'dropped',
          origMsgId: 'sent-old',
          from: receiverPath,
          dropReason: 'rate-limited',
        }),
      );
      await settle();

      // The sender still learns the message is gone; only the throttle
      // computed from a stale level is withheld.
      // 送信者はメッセージが失われたことは知る。古い残量から計算した送信抑制だけが見送られる。
      expect(forgotten).toEqual([
        { ipcPath: receiverPath, messageIds: ['sent-old'] },
      ]);
      expect(drained).toEqual([]);
    } finally {
      setSendPacerClockForTest();
    }
  });

  it('empties the mirror for a receipt that still describes the level now', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const receiverPath = path.join(tmpDir, 'socks', 'receiver.sock');
    let wall = 0;
    setSendPacerClockForTest(undefined, () => wall);
    try {
      trackSentPeerMessageForTest('sent-fresh', 'app-ab', receiverPath);
      wall = 1_000;

      await send(
        m.socketPath!,
        buildDeliveryStatusFrame({
          status: 'dropped',
          origMsgId: 'sent-fresh',
          from: receiverPath,
          dropReason: 'rate-limited',
        }),
      );
      await settle();

      expect(drained).toEqual([receiverPath]);
    } finally {
      setSendPacerClockForTest();
    }
  });

  it('ignores a dropped receipt for messages it never sent', async () => {
    const { messaging: m } = await start(ApprovalMode.DEFAULT);
    const emitted: string[] = [];
    m.onReceipt(({ status }) => emitted.push(status));

    await send(
      m.socketPath!,
      buildDeliveryStatusFrame({
        status: 'dropped',
        origMsgId: 'never-sent',
        dropReason: 'duplicate',
      }),
    );
    await settle();

    expect(emitted).toHaveLength(0);
  });

  // 【補足】ここから終了時（close）に未送信の集約バッチを流し出すテスト。
  it('sends a batch still waiting when the session closes', async () => {
    const sender = await startSenderInbox();
    const { messaging: m } = await start(ApprovalMode.DEFAULT, {
      admission: new PeerAdmission({ limits: { bucketCapacity: 0 } }),
      // Long enough that only the close path can flush it.
      // 十分長くして、close の経路でしか流し出せないようにする。
      dropReceiptTrailMs: 60_000,
    });

    for (let i = 0; i < 3; i++) {
      await send(
        m.socketPath!,
        peerFrame({ content: `flood ${i}`, from: sender.socketPath }),
      );
    }
    await settle();
    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'dropped'),
    ).toHaveLength(1);

    await m.close();
    messaging = null;
    for (let waits = 0; waits < 50 && receipts.length < 2; waits++) {
      await settle();
    }

    expect(
      receipts.filter((r) => r.type === 'control' && r.status === 'dropped'),
    ).toHaveLength(2);
  });

  it('receipts or refuses a drop that arrives while the session closes', async () => {
    // A drop noted while close() runs must not vanish: either the sender
    // gets its folded receipt, or the inbox is already gone and the send
    // itself fails. A frame accepted into silence is the one outcome
    // close() must not have.
    // close() 実行中に記録された破棄は消えてはならない: 送信者がまとめた受領通知を受け取るか、
    // 受信箱がすでに無くて送信自体が失敗するかのどちらか。「受理されたのに無言」だけは close() が起こしてはならない結果だ。
    const slow = await startSlowSenderInbox(800);
    const sender = await startSenderInbox();
    let policy: InboundPolicy | undefined = 'hold';
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => policy,
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: new PeerAdmission({ limits: { bucketCapacity: 2 } }),
      // Long enough that only the close path can flush it.
      // 十分長くして、close の経路でしか流し出せないようにする。
      dropReceiptTrailMs: 60_000,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const m = started;

    // a1 parks, so settling held messages at close takes the slow path;
    // a2 lands but is never consumed, so settling the backlog does too.
    // a1 は保留されるので、close 時の保留の確定は遅い経路を通る。a2 は届くが消費されないので、バックログの確定も同様。
    await send(
      m.socketPath!,
      peerFrame({ content: 'a1', from: slow.socketPath }),
    );
    policy = undefined;
    await send(
      m.socketPath!,
      peerFrame({ content: 'a2', from: slow.socketPath }),
    );
    // b1 and b2 spend the fast sender's bucket, b3 answers at once, and
    // b4 folds into a batch only close can flush.
    // b1 と b2 で速い送信者のバケットを使い切り、b3 は即座に答えられ、b4 は close でしか流せないバッチにまとまる。
    await send(
      m.socketPath!,
      peerFrame({ content: 'b1', from: sender.socketPath }),
    );
    await send(
      m.socketPath!,
      peerFrame({ content: 'b2', from: sender.socketPath }),
    );
    await send(
      m.socketPath!,
      peerFrame({ content: 'b3', from: sender.socketPath }),
    );
    const b4 = peerFrame({ content: 'b4', from: sender.socketPath });
    await send(m.socketPath!, b4);

    const closing = m.close();
    messaging = null;
    // Shutdown is over once the held message's expiry reaches the slow
    // inbox; the settle window — its own slow expiry receipt — is still
    // open, and the probe lands inside it.
    // 保留メッセージの期限切れ通知が遅い受信箱に届いた時点で終了処理は終わるが、確定の窓
    // — それ自身の遅い期限切れ通知 — はまだ開いていて、探り（probe）のフレームはその中に届く。
    for (
      let waits = 0;
      waits < 50 &&
      !slow.received.some(
        (r) => r.type === 'control' && r.status === 'expired',
      );
      waits++
    ) {
      await settle();
    }
    // No further settles: the two that used to sit here let close() get
    // far enough that the listener was always gone, so the 'sent' arm
    // below could never run and a regression that really did accept a
    // frame into silence would have left this test green.
    // これ以上 settle しない: 以前ここにあった 2 回の settle で close() が十分進み、リスナーが常に消えていたため、
    // 下の 'sent' 分岐は決して実行されず、本当に「無言で受理」してしまう退行があってもこのテストは通っていた。
    const probeFrame = peerFrame({ content: 'late', from: sender.socketPath });
    const probe = await send(m.socketPath!, probeFrame).then(
      () => 'sent' as const,
      () => 'refused' as const,
    );
    await closing;

    // The folded batch close flushed still reached the fast sender.
    // close が流し出した集約バッチは、依然として速い送信者に届いている。
    expect(
      receipts.some(
        (r) =>
          r.type === 'control' &&
          r.status === 'dropped' &&
          r.origMsgId === b4.msgId,
      ),
    ).toBe(true);

    if (probe === 'sent') {
      // The inbox took the late frame, so its drop is owed a receipt —
      // either addressed for it, or naming it among the ids a batch it
      // joined folded in. A drop noted while a batch is pending always
      // rides in `droppedMsgIds`, never in `origMsgId`.
      // 受信箱は遅れて来たフレームを受け取ったので、その破棄には受領通知の義務がある —
      // それ宛ての通知か、合流したバッチがまとめた id 群の中で名指されるかのどちらか。
      // バッチ保留中に記録された破棄は、常に `origMsgId` ではなく `droppedMsgIds` に載る。
      const answered = () =>
        receipts.some(
          (r) =>
            r.type === 'control' &&
            r.status === 'dropped' &&
            (r.origMsgId === probeFrame.msgId ||
              r.droppedMsgIds?.includes(probeFrame.msgId) === true),
        );
      for (let waits = 0; waits < 10 && !answered(); waits++) {
        await settle();
      }
      expect(answered()).toBe(true);
    }
  });

  it('flushes a folded batch whose receipt is slow before close resolves', async () => {
    // A slow-but-alive peer is still owed what was folded before close()
    // resolves: the flush waits inside the cleanup budget rather than
    // giving up while the receipt is mid-write.
    // 遅いが生きている peer には、close() が resolve する前にまとめた分を届ける義務がある:
    // 受領通知の書き込み途中で諦めず、後始末の時間予算の範囲内で流し出しを待つ。
    const slow = await startSlowSenderInbox(600);
    const started = await PeerMessaging.start({
      socketPath: path.join(tmpDir, 'socks', 'self.sock'),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPolicySetting: () => 'hold',
      updateSessionRegistryIpcPath: async () => {},
      ipcToken: TEST_TOKEN,
      admission: new PeerAdmission({ limits: { bucketCapacity: 1 } }),
      // Long enough that only the close path can flush it.
      // 十分長くして、close の経路でしか流し出せないようにする。
      dropReceiptTrailMs: 60_000,
    });
    if (!started) throw new Error('peer messaging failed to start');
    messaging = started;
    const m = started;

    // a1 parks; a2 and a3 are turned away by the meter — the first
    // answers at once, the second folds into a batch only close flushes.
    // a1 は保留。a2 と a3 は計測器に弾かれる — 前者は即座に答えられ、後者は close でしか流せないバッチにまとまる。
    await send(
      m.socketPath!,
      peerFrame({ content: 'a1', from: slow.socketPath }),
    );
    await send(
      m.socketPath!,
      peerFrame({ content: 'a2', from: slow.socketPath }),
    );
    const a3 = peerFrame({ content: 'a3', from: slow.socketPath });
    await send(m.socketPath!, a3);

    await m.close();
    messaging = null;

    // The folded receipt took the slow path (~800 ms, outside the stock
    // flush bound) and is still there when close() resolves.
    // まとめた受領通知は遅い経路（約 800ms、通常の流し出し上限の外）を通り、close() が resolve した時点で届いている。
    expect(
      slow.received.some(
        (r) =>
          r.type === 'control' &&
          r.status === 'dropped' &&
          r.origMsgId === a3.msgId,
      ),
    ).toBe(true);
  });
});
