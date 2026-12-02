/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { PeerSendError } from './uds-client.js';

// 【補足】このファイルの役割: peer-send.ts（送信側のピアメッセージング処理）の単体テスト。
// sendToPeer() は packages/core/src/tools/send-message.ts（send_message ツール）から呼ばれ、
// 宛先名の解決 → フレーム組み立て → 送信ペーサー（受信側のトークンバケットの送信側ミラー）での
// 事前判定 → uds-client.ts の sendPeerFrame() による書き込み、を行う。
// 主な検証対象:
// - getOwnPeerIdentity / senderModeClass: 自セッションの身元と承認モード区分
// - sendToPeer: 宛先解決（自分自身・兄弟セッション・曖昧名・予約名）とフレーム内容
// - 送信済み台帳（ledger）と settleSentPeerMessage の状態機械（受領通知による状態遷移）
// - 送信ペーサー: 受信側で捨てられる送信（レート超過・本文の重複）を書く前に断り、
//   受領通知（drain / forget / refund）でミラーを受信側の実状態に合わせる
// 外部 I/O（セッションレジストリの読み込み、ピア一覧、ソケット書き込み）はすべてモックする。

// 【補足】テストごとに挙動を差し替えるモック関数。vi.mock のファクトリは巻き上げられるが、
// ここでは関数を「呼ぶだけ」のラッパーをファクトリ内に置き、実体は各テストで設定するので
// vi.hoisted を使わずに参照できている（ファクトリ実行時ではなく呼び出し時に評価されるため）。

const readOwnSessionRecord = vi.fn();
const listMessageablePeers = vi.fn();
const sendPeerFrame = vi.fn();

// 【補足】session-registry.js は readOwnSessionRecord だけ差し替え、他は本物を使う。
vi.mock('../services/session-registry.js', async () => ({
  ...(await vi.importActual<typeof import('../services/session-registry.js')>(
    '../services/session-registry.js',
  )),
  readOwnSessionRecord: (...args: unknown[]) => readOwnSessionRecord(...args),
}));
// 【補足】uds-client.js は実ソケットへの書き込み（sendPeerFrame）と生存確認（probePeerSocket）を差し替える。
// PeerSendError クラスは本物を使う（errno コードによる分岐をテストするため）。
vi.mock('./uds-client.js', async () => {
  const actual =
    await vi.importActual<typeof import('./uds-client.js')>('./uds-client.js');
  return {
    ...actual,
    sendPeerFrame: (...args: unknown[]) => sendPeerFrame(...args),
    probePeerSocket: vi.fn().mockResolvedValue(true),
  };
});
// 【補足】peer-directory.js はピア一覧の取得だけ差し替え、名前解決（resolvePeerTarget 等）は本物を使う。
vi.mock('./peer-directory.js', async () => {
  const actual = await vi.importActual<typeof import('./peer-directory.js')>(
    './peer-directory.js',
  );
  return {
    ...actual,
    listMessageablePeers: (...args: unknown[]) => listMessageablePeers(...args),
  };
});

// 【補足】モック登録後に動的 import して、テスト対象がモック版の依存を使うようにする。
const {
  describeSendFailure,
  drainSendPacer,
  forgetSendPacerMessages,
  getOwnPeerIdentity,
  lookupSentPeerMessageForTest,
  MAX_TRACKED_SENDS,
  refundSendPacerMessage,
  refundSendPacerToken,
  resetSendPacerForTest,
  resetSentPeerMessagesForTest,
  senderModeClass,
  sendToPeer,
  setSendPacerClockForTest,
  settleSentPeerMessage,
  trackSentPeerMessageForTest,
} = await import('./peer-send.js');
const { PEER_ADMISSION_LIMITS, PEER_BURST_WINDOW_MS } = await import(
  './peer-admission.js'
);
const { advertisablePeerAddress, peerRef, resolvePeerTarget } = await import(
  './peer-directory.js'
);

// 【補足】ピア一覧（listMessageablePeers の戻り値）の 1 要素を作るヘルパー。ipcPath は /tmp/<id>.sock。
function peer(
  sessionId: string,
  name: string,
  cwd = '/w/app',
  // Overridable so a test can stage the one shape the derived ref cannot
  // produce: two live sessions whose 6-hex refs collide.
  // 上書き可能にしているのは、導出される ref では作れない唯一の形 — 6 桁の 16 進 ref が衝突する
  // 2 つの生きたセッション — をテストで用意できるようにするため。
  ref = peerRef(sessionId),
) {
  return {
    sessionId,
    name,
    ref,
    cwd,
    pid: 100,
    kind: 'tui',
    ipcPath: `/tmp/${sessionId}.sock`,
    startedAt: 1_000,
  };
}

// 【補足】このセッション自身のレジストリレコード（readOwnSessionRecord の既定の戻り値）。
const SELF = {
  schemaVersion: 1,
  pid: 1,
  procStart: null,
  pidNs: null,
  sessionId: 'self',
  cwd: '/w/self',
  name: 'self-00',
  startedAt: 1,
  qwenVersion: null,
  ipcPath: '/tmp/self.sock',
};

beforeEach(() => {
  resetSentPeerMessagesForTest();
  // The mirror buckets are process-global like the ledger, so a test that
  // sends a lot would otherwise pace the one after it.
  // ミラーのバケットは台帳と同じくプロセス全体で共有されるので、たくさん送るテストがあると
  // 次のテストの送信ペースまで制限してしまう。
  resetSendPacerForTest();
  readOwnSessionRecord.mockReset();
  listMessageablePeers.mockReset();
  sendPeerFrame.mockReset();
  readOwnSessionRecord.mockResolvedValue(SELF);
  listMessageablePeers.mockResolvedValue([]);
  sendPeerFrame.mockResolvedValue(undefined);
});

// 【補足】Awaited<ReturnType<...>> は「async 関数の戻り値 Promise の中身の型」を取り出す型演算。
// CAP は受信側バケットの容量（PEER_ADMISSION_LIMITS.bucketCapacity、30 通）。
type Outcome = Awaited<ReturnType<typeof sendToPeer>>;
const settle = settleSentPeerMessage;
type State = Parameters<typeof settle>[1];
const CAP = PEER_ADMISSION_LIMITS.bucketCapacity;

/** A DEFAULT-mode send; `extra` overrides or adds any other option. （DEFAULT モードでの送信。`extra` で他のオプションを上書き・追加できる。） */
function sendTo(
  target: string,
  message = 'hi',
  extra: Partial<Parameters<typeof sendToPeer>[0]> = {},
) {
  return sendToPeer({
    target,
    message,
    approvalMode: ApprovalMode.DEFAULT,
    ...extra,
  });
}

function peers(...list: unknown[]): void {
  listMessageablePeers.mockResolvedValue(list);
}

// 【補足】sendToPeer() の結果（PeerSendOutcome）の期待値を作るヘルパー群。
const SENT = (address: string) => ({ kind: 'sent', address });
const NOT_FOUND = (...suggestions: string[]) => ({
  kind: 'not-found',
  suggestions,
});
/** The frame of the `index`th socket write, and the ledger entry for its id. （`index` 番目のソケット書き込みのフレームと、その ID に対応する台帳エントリ。） */
// 【補足】mock.calls[i][1] は sendPeerFrame(socketPath, frame, options) の第 2 引数（フレーム）。
// at(-1) のように負のインデックスで末尾から数えられる。
const frameAt = (index = 0) => sendPeerFrame.mock.calls.at(index)![1];
const ledgerAt = (index = 0) =>
  lookupSentPeerMessageForTest(frameAt(index).msgId);
const reasonOf = (outcome: Outcome) =>
  outcome.kind === 'failed' && outcome.reason;

// 【補足】送信ペーサーに断られた（kind: 'failed'）ことと、理由文に指定の文言が含まれることを確認する。
function expectRefused(outcome: Outcome, ...texts: string[]) {
  expect(outcome.kind).toBe('failed');
  for (const text of texts) expect(reasonOf(outcome)).toContain(text);
}

// 【補足】settleSentPeerMessage() の戻り値（SettledPeerReceipt）の期待値。ageMs は任意の数値でよい。
function receipt(
  previous: string,
  address = 'app-ab',
  ipcPath = '/tmp/s1.sock',
) {
  return { address, ageMs: expect.any(Number), ipcPath, previous };
}

/** The target both pacing describes send to, and a send of one body to it. （ペーシング系の 2 つの describe が送る宛先と、そこへ本文を 1 つ送る関数。） */
const PACED = peer('p1', 'app-a');
const send = (message: string) => sendTo('app-a', message);

/** Sends `${prefix} ${i}` for each i < count; `check` asserts each was sent. （i < count の各 i について `${prefix} ${i}` を送る。`check` なら各送信が成功したことを確認する。） */
// 【補足】本文を毎回変えるのは、本文の重複判定に引っかからずにトークンだけを消費させるため。
async function burst(
  count: number,
  prefix = 'message',
  check = false,
  target = 'app-a',
) {
  for (let i = 0; i < count; i++) {
    const outcome = await sendTo(target, `${prefix} ${i}`);
    if (check) expect(outcome.kind).toBe('sent');
  }
}

/** Runs `body` on a pacer clock it advances by hand, then restores the real one. （手動で進めるペーサー時計の上で `body` を実行し、その後本物の時計に戻す。） */
// 【補足】advance(ms) は時計を進め、進めた後の時刻を返す。try/finally で必ず本物の時計に戻す。
async function withClock(
  body: (advance: (ms: number) => number) => Promise<void>,
) {
  let clock = 0;
  setSendPacerClockForTest(() => clock);
  try {
    await body((ms) => (clock += ms));
  } finally {
    setSendPacerClockForTest();
  }
}

/** Makes the next write hang until `fail()` rejects it as ECONNREFUSED. （次の書き込みを、`fail()` が ECONNREFUSED で reject するまで止めておく。） */
// 【補足】送信が「書き込み中」の間に受領通知（drain）が割り込む競合状態を再現するために使う。
function stallNextWrite() {
  const stalled: { fail?: () => void } = {};
  sendPeerFrame.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        stalled.fail = () => reject(new PeerSendError('gone', 'ECONNREFUSED'));
      }),
  );
  return stalled;
}

// 【補足】getOwnPeerIdentity(): 自セッションのレジストリレコードから、ピアに見える身元を作る。
// 受信箱（ipcPath）が無ければ null で、これが送信側のゲート（メッセージング無効）を兼ねる。
describe('getOwnPeerIdentity', () => {
  it('is null when this session never registered', async () => {
    readOwnSessionRecord.mockResolvedValue(null);
    expect(await getOwnPeerIdentity()).toBeNull();
  });

  it('is null when this session has no inbox — the send-side gate', async () => {
    readOwnSessionRecord.mockResolvedValue({ ...SELF, ipcPath: undefined });
    expect(await getOwnPeerIdentity()).toBeNull();
  });

  // 【補足】名前に含まれる ESC（\u001b）などの制御文字は空白に平坦化され、ピアが見る名前と一致する。
  it('reports the flattened name peers see, not the raw record', async () => {
    readOwnSessionRecord.mockResolvedValue({
      ...SELF,
      name: 'self\u001b[31m-00',
    });
    expect((await getOwnPeerIdentity())?.name).toBe('self [31m-00');
  });

  it('returns the reply address, name, and the ref peers see', async () => {
    expect(await getOwnPeerIdentity()).toEqual({
      ipcPath: '/tmp/self.sock',
      name: 'self-00',
      sessionId: 'self',
      ref: peerRef('self'),
    });
  });
});

// 【補足】senderModeClass(): 承認モードを受信ゲートと同じ 2 区分に分類する。人の確認を経るモード
// （DEFAULT / PLAN）は 'prompting'、確認を省くモード（YOLO / AUTO_EDIT / AUTO）は 'bypass'。
describe('senderModeClass', () => {
  it('is prompting exactly when the receiving gate would still review', () => {
    expect(senderModeClass(ApprovalMode.DEFAULT)).toBe('prompting');
    expect(senderModeClass(ApprovalMode.PLAN)).toBe('prompting');
    expect(senderModeClass(ApprovalMode.YOLO)).toBe('bypass');
    expect(senderModeClass(ApprovalMode.AUTO_EDIT)).toBe('bypass');
    expect(senderModeClass(ApprovalMode.AUTO)).toBe('bypass');
  });
});

// 【補足】sendToPeer(): 宛先の解決とフレームの組み立て。結果は例外ではなく PeerSendOutcome の値で返る。
describe('sendToPeer', () => {
  const IS_SELF = { kind: 'self', name: 'self-00' };

  // 【補足】受信箱が無いと返信できないメッセージになるので、ピア一覧も見ずに 'disabled' を返す。
  it('reports disabled when this session has no inbox', async () => {
    readOwnSessionRecord.mockResolvedValue({ ...SELF, ipcPath: undefined });
    expect(await sendTo('app-ab')).toEqual({ kind: 'disabled' });
    expect(listMessageablePeers).not.toHaveBeenCalled();
    expect(sendPeerFrame).not.toHaveBeenCalled();
  });

  // 【補足】一意に解決できたら、そのピアの ipcPath へ書き込み、フレームの toSessionId で宛先セッションを
  // 固定する（同じソケットを共有する別セッションや、/clear 後の別 ID に誤配送しないため）。
  it('delivers to a uniquely named peer, pinned to its session id', async () => {
    peers(peer('s1', 'app-ab'));
    const outcome = await sendTo('app-ab', 'check the tests');
    expect(outcome).toMatchObject(SENT('app-ab'));
    expect(sendPeerFrame).toHaveBeenCalledTimes(1);
    const [socketPath, frame] = sendPeerFrame.mock.calls[0];
    expect(socketPath).toBe('/tmp/s1.sock');
    expect(frame).toMatchObject({
      type: 'user',
      from: '/tmp/self.sock',
      fromName: 'self-00',
      fromMode: 'prompting',
      toSessionId: 's1',
      message: { role: 'user', content: 'check the tests' },
    });
  });

  // 【補足】相手のレコードの ipcToken を接続認証（authToken）に使い、自分の ipcToken を replyToken として
  // フレームに載せる。受信側はそれを使ってこちらへ受領通知を送り返す。
  it('authenticates with the target token and offers its own for receipts', async () => {
    readOwnSessionRecord.mockResolvedValue({ ...SELF, ipcToken: 'own-token' });
    peers({ ...peer('s1', 'app-ab'), ipcToken: 'target-token' });
    await sendTo('app-ab');
    const [, frame, options] = sendPeerFrame.mock.calls[0];
    expect(frame).toMatchObject({ replyToken: 'own-token' });
    expect(options).toEqual({ authToken: 'target-token' });
  });

  // 【補足】トークン導入前の古いレコード（ipcToken なし）との後方互換。
  it('omits tokens for records written before tokens existed', async () => {
    peers(peer('s1', 'app-ab'));
    await sendTo('app-ab');
    const [, frame, options] = sendPeerFrame.mock.calls[0];
    expect(frame).not.toHaveProperty('replyToken');
    expect(options).toEqual({});
  });

  it('asserts bypass when this session no longer reviews its actions', async () => {
    peers(peer('s1', 'app-ab'));
    for (const mode of [
      ApprovalMode.YOLO,
      ApprovalMode.AUTO_EDIT,
      ApprovalMode.AUTO,
    ]) {
      sendPeerFrame.mockClear();
      await sendTo('app-ab', `hi in ${mode}`, { approvalMode: mode });
      expect(frameAt()).toMatchObject({ fromMode: 'bypass' });
    }
  });

  // 【補足】承認モードが不明（null）なら fromMode を付けない。根拠なく受信側と同じ区分だと主張しない。
  it('asserts nothing when the mode is unknown, rather than claiming parity', async () => {
    peers(peer('s1', 'app-ab'));
    await sendTo('app-ab', 'hi', { approvalMode: null });
    expect(frameAt()).not.toHaveProperty('fromMode');
  });

  it('names the mistake when the target is this session itself', async () => {
    // A record for this very session appears in the directory; sending
    // to it would loop a message back into our own queue.
    // このセッション自身のレコードがディレクトリに現れる。そこへ送るとメッセージが自分のキューへ
    // ループバックしてしまう。
    // 【補足】名前・ref・`name [ref]` のどの指定でも { kind: 'self' } になり、書き込みは行われない。
    peers(peer('self', 'self-00', '/w/self'), peer('s1', 'app-ab'));
    const ref = peerRef('self');
    for (const target of ['self-00', ref, `self-00 [${ref}]`]) {
      expect(await sendTo(target)).toEqual(IS_SELF);
    }
    expect(sendPeerFrame).not.toHaveBeenCalled();
  });

  it("delivers to a sibling session that shares this session's inbox", async () => {
    // A process hosting several sessions binds one inbox for all of
    // them, so a sibling's reply address is this session's own. It is
    // still a different session with its own id — excluding by address
    // would hide every sibling of the sending session from it.
    // 複数セッションをホストするプロセスは、全セッション用に 1 つの受信箱をバインドするので、兄弟
    // セッションの返信アドレスはこのセッション自身のものと同じになる。それでも独自の ID を持つ別の
    // セッションであり、アドレスで除外すると送信元セッションからすべての兄弟が見えなくなってしまう。
    peers({ ...peer('sibling', 'app-ab'), ipcPath: '/tmp/self.sock' });
    expect(await sendTo('app-ab')).toMatchObject(SENT('app-ab'));
    const [socketPath, frame] = sendPeerFrame.mock.calls[0];
    expect(socketPath).toBe('/tmp/self.sock');
    expect(frame.toSessionId).toBe('sibling');
  });

  it("re-reads a peer on this session's own inbox before believing it a sibling", async () => {
    // A patch to this session's own record — a /clear re-id, or the
    // re-assert a misaddressed inbound frame triggers — can land between
    // the own-record read and the directory read, and the stale id
    // filter then keeps this session's own record under its new id.
    // The address does not move on a re-id, so the entry is checked
    // against a fresh read before it is believed to be a sibling.
    //
    // 日本語
    // このセッション自身のレコードへの更新（/clear による ID 振り直しや、宛先違いの受信フレームが
    // 引き起こす再登録）が、自レコードの読み込みとディレクトリの読み込みの間に入り込むことがある。
    // すると古い ID によるフィルタは、新しい ID になったこのセッション自身のレコードを残してしまう。
    // ID が振り直されてもアドレスは変わらないので、兄弟だと信じる前に、そのエントリを読み直した
    // 最新のレコードと照合する。
    // 【補足】1 回目の readOwnSessionRecord は旧 ID 's1'、2 回目以降は新 ID 's2' を返すように仕込む。
    readOwnSessionRecord.mockResolvedValueOnce({ ...SELF, sessionId: 's1' });
    readOwnSessionRecord.mockResolvedValue({ ...SELF, sessionId: 's2' });
    peers({ ...peer('s2', 'self-00', '/w/self'), ipcPath: '/tmp/self.sock' });
    expect(await sendTo('self-00')).toEqual(IS_SELF);
    expect(sendPeerFrame).not.toHaveBeenCalled();
  });

  it('treats a differently named twin of this session as itself', async () => {
    // `qwen --resume <id>` from another directory runs this very session
    // id under a second process with another name. Its inbound gate would
    // accept a frame pinned to the shared id, so it must not be reachable.
    // 別ディレクトリからの `qwen --resume <id>` は、このセッションとまったく同じ ID を、別の名前の
    // 2 つ目のプロセスで動かす。その受信ゲートは共有された ID に固定されたフレームを受理してしまうので、
    // 到達可能にしてはならない。
    peers(
      { ...peer('self', 'self-old', '/w/old'), ipcPath: '/tmp/old.sock' },
      peer('s1', 'app-ab'),
    );
    expect(await sendTo('self-old')).toEqual(IS_SELF);
    expect(sendPeerFrame).not.toHaveBeenCalled();
  });

  // 【補足】同一 ID の分身（twin）は、近似候補（サジェスト）にも出さない。
  it('never suggests a twin of this session as a near miss', async () => {
    peers({ ...peer('self', 'self-old', '/w/old'), ipcPath: '/tmp/old.sock' });
    expect(await sendTo('self-ol')).toEqual(NOT_FOUND());
  });

  // 【補足】判定は名前ではなくセッション ID で行う。同名でも別 ID のピアには送れる。
  it("still reaches a peer that happens to share this session's name", async () => {
    peers(peer('self', 'self-00', '/w/self'), peer('s9', 'self-00', '/w/twin'));
    expect(await sendTo('self-00')).toMatchObject(SENT('self-00'));
    expect(sendPeerFrame.mock.calls[0][0]).toBe('/tmp/s9.sock');
  });

  // 【補足】同名ピアが複数いれば送らずに 'ambiguous' を返し、cwd と ref 付きの候補一覧を示す。
  it('refuses an ambiguous name and lists the candidates', async () => {
    peers(peer('s1', 'app-ab', '/w/one'), peer('s2', 'app-ab', '/w/two'));
    const outcome = await sendTo('app-ab');
    expect(outcome.kind).toBe('ambiguous');
    if (outcome.kind === 'ambiguous') {
      expect(outcome.matches).toHaveLength(2);
      expect(outcome.matches[0]).toContain('/w/one');
      expect(outcome.matches[0]).toContain(peerRef('s1'));
    }
    expect(sendPeerFrame).not.toHaveBeenCalled();
  });

  // 【補足】`name [ref]` 形式（list_agents が表示する形）なら曖昧さを解消して 1 つに送れる。
  it('delivers to the one named by "name [ref]"', async () => {
    const two = peer('s2', 'app-ab', '/w/two');
    peers(peer('s1', 'app-ab', '/w/one'), two);
    const address = `app-ab [${two.ref}]`;
    expect(await sendTo(address)).toMatchObject(SENT(address));
    expect(sendPeerFrame.mock.calls[0][0]).toBe('/tmp/s2.sock');
    expect(frameAt()).toMatchObject({ toSessionId: 's2' });
  });

  // 【補足】見つからなければ 'not-found' と近似候補（suggestPeerNames の結果）を返す。
  it('suggests near-misses when the name is unknown', async () => {
    peers(peer('s1', 'qwen-code-f7'));
    expect(await sendTo('qwen-code')).toEqual(NOT_FOUND('qwen-code-f7'));
  });

  it('refuses an empty message before building a frame', async () => {
    peers(peer('s1', 'app-ab'));
    const outcome = await sendTo('app-ab', '');
    expect(outcome).toMatchObject({ kind: 'failed', address: 'app-ab' });
    expect(reasonOf(outcome)).toContain('empty');
    expect(sendPeerFrame).not.toHaveBeenCalled();
  });

  // 【補足】書き込み失敗（ECONNREFUSED）は 'failed' になり、理由文は「古いアドレス（stale）」を示す。
  it('reports a send failure against the address it tried', async () => {
    peers(peer('s1', 'app-ab'));
    sendPeerFrame.mockRejectedValue(new PeerSendError('gone', 'ECONNREFUSED'));
    const outcome = await sendTo('app-ab');
    expect(outcome).toMatchObject({ kind: 'failed', address: 'app-ab' });
    expect(reasonOf(outcome)).toContain('stale');
  });
});

// 【補足】describeSendFailure(): 送信エラーを、モデルが次の行動を決められる説明文に変換する。
// 結果はツールの戻り値としてモデルに渡る。
describe('describeSendFailure', () => {
  // 【補足】ENOENT / ECONNREFUSED は相手がもういない（stale）、EAGAIN / EBUSY は混雑なので同じ名前で再試行、
  // と区別して伝える。
  it('tells a stale address apart from a busy one', () => {
    for (const [code, text] of [
      ['ENOENT', 'stale'],
      ['ECONNREFUSED', 'stale'],
      ['EAGAIN', 'Retry the same name'],
      ['EBUSY', 'Retry the same name'],
    ]) {
      expect(describeSendFailure(new PeerSendError('x', code))).toContain(text);
    }
  });

  // 【補足】タイムアウトは「相手がまだ読むかもしれない」ので、失われたと決めつけて再送せず受領通知を待て、と伝える。
  it('explains a timeout as possibly still readable, with a next step', () => {
    const text = describeSendFailure(new PeerSendError('x', 'ETIMEDOUT'));
    expect(text).toContain('may still read it');
    expect(text).toContain('do not assume it was lost or resend');
    expect(text).toContain('wait for a delivery receipt');
  });

  it('falls back to the message for anything else', () => {
    expect(describeSendFailure(new PeerSendError('weird', 'EWEIRD'))).toBe(
      'weird',
    );
    expect(describeSendFailure(new Error('plain'))).toBe('plain');
    expect(describeSendFailure('a string')).toBe('a string');
  });
});

// 【補足】送信済み台帳（ledger）の記録規則。台帳は受領通知を照合するためのもので、確実に届いていない
// 送信は記録しない（残すと永遠に pending のまま、本物の送信の枠を奪う）。
describe('lookupSentPeerMessageForTest', () => {
  it('remembers a delivered send under its frame id', async () => {
    const two = peer('s2', 'app-ab', '/w/two');
    peers(peer('s1', 'app-ab'), two);
    await sendTo(`app-ab [${two.ref}]`);
    const { msgId } = frameAt();
    expect(lookupSentPeerMessageForTest(msgId)).toMatchObject({
      address: `app-ab [${two.ref}]`,
    });
    // The same equivalence the receiving gate applies to ids.
    // 受信ゲートが ID に適用するのと同じ同値関係（canonicalizeMsgId: ダッシュ除去・小文字化）。
    expect(lookupSentPeerMessageForTest(msgId.toUpperCase())).toBeDefined();
  });

  /** Each send failing with one of `codes` must leave nothing in the ledger. （`codes` のいずれかで失敗した送信は、台帳に何も残してはならない。） */
  async function expectForgotten(reason: string, codes: string[]) {
    peers(peer('s1', 'app-ab'));
    for (const code of codes) {
      sendPeerFrame.mockClear();
      sendPeerFrame.mockRejectedValue(new PeerSendError(reason, code));
      await sendTo('app-ab');
      expect(ledgerAt()).toBeUndefined();
    }
  }

  // 【補足】NEVER_WRITTEN_SEND_CODES（確実に書き込まれていないエラー）なら台帳から消す。
  it('forgets a send that provably never arrived', () =>
    expectForgotten('gone', ['ENOENT', 'ECONNREFUSED', 'EMSGSIZE']));

  it("forgets a send refused by a full backlog or this side's own cap", () =>
    expectForgotten('busy', ['EAGAIN', 'EBUSY']));

  // 【補足】isReserved は「素の名前がプロセス内の経路（チーム等）に横取りされる」かを判定する関数
  // （send-message.ts が peer-routing.ts の isInProcessRecipient を渡す）。予約名と衝突するピアは
  // サジェストでも送信結果でも `name [ref]` 形式で示される。
  it('reports a reserved bare name as name [ref], in suggestions and on send', async () => {
    const shadowed = peer('s1', 'build');
    peers(shadowed);
    const isReserved = (address: string) => address === 'build';
    const address = `build [${shadowed.ref}]`;
    expect(await sendTo('buil', 'hi', { isReserved })).toEqual(
      NOT_FOUND(address),
    );
    expect(await sendTo(address, 'hi', { isReserved })).toMatchObject(
      SENT(address),
    );
  });

  it('records an address that re-resolves to the same session', async () => {
    // A teammate reserves the bare name and a second peer carries the
    // literal registry name "docs-cd [aaa111]": only "[aaa111]" selects
    // s1 uniquely, and that is what the ledger must remember.
    // チームメイトが素の名前を予約しており、2 つ目のピアはレジストリ名として文字どおり
    // "docs-cd [aaa111]" を持つ。s1 を一意に選べるのは "[aaa111]" だけで、台帳が記録すべきはそれだ。
    const s1 = { ...peer('s1', 'docs-cd'), ref: 'aaa111' };
    const s2 = { ...peer('s2', 'docs-cd [aaa111]', '/w/two'), ref: 'bbb222' };
    peers(s1, s2);
    const isReserved = (address: string) => address === 'docs-cd';

    const outcome = await sendTo('[aaa111]', 'hi', { isReserved });
    expect(outcome).toMatchObject({ ...SENT('[aaa111]'), peer: s1 });
    expect(resolvePeerTarget([s1, s2], '[aaa111]')).toEqual({
      kind: 'one',
      peer: s1,
    });
    // The ledger half: `peer-messaging` forwards `settled.address` into the
    // notice the sender reads, so recording anything but the round-trippable
    // address re-advertises the reserved bare name and a re-send lands on the
    // teammate instead of this peer.
    // 台帳側の検証: `peer-messaging` は `settled.address` を送信者が読む通知へ転記するので、往復可能な
    // （再解決して同じピアに戻る）アドレス以外を記録すると、予約済みの素の名前を再び広めてしまい、
    // 再送がこのピアではなくチームメイトに届いてしまう。
    expect(ledgerAt()).toMatchObject({ address: '[aaa111]', state: 'pending' });

    // Same session, spelled with padding the resolver trims: the ledger must
    // record the address that re-resolves, never the caller's raw target.
    // 同じセッションを、リゾルバが trim する空白付きで指定した場合: 台帳は呼び出し側の生の宛先ではなく、
    // 再解決できるアドレスを記録しなければならない。
    await sendTo('  [aaa111]  ', 'hi again', { isReserved });
    expect(ledgerAt(1)).toMatchObject({ address: '[aaa111]' });
  });

  it("records the caller's own target when no address can be advertised", async () => {
    // Every advertisable form for `docs` is taken: the bare name by the
    // caller's in-process routing, and both bracketed forms by sessions
    // carrying those exact strings as literal names (registry names are
    // other-process input and may contain brackets).
    // `docs` を表せる公開可能な形はすべて使われている: 素の名前は呼び出し側のプロセス内ルーティングに、
    // 角括弧付きの 2 つの形は、それらの文字列そのものを名前に持つセッションに（レジストリ名は他プロセス
    // からの入力なので角括弧を含みうる）。
    const docs = peer('s1', 'docs', '/w/one', 'aaa111');
    const bracketedName = peer('s2', 'docs [aaa111]', '/w/two', 'bbb222');
    const bareName = peer('s3', '[aaa111]', '/w/three', 'ccc333');
    const all = [docs, bracketedName, bareName];
    peers(...all);
    const isReserved = (address: string) => address === 'docs';
    expect(advertisablePeerAddress(docs, all, isReserved)).toBeUndefined();

    const outcome = await sendTo('aaa111', 'hi', { isReserved });
    expect(outcome).toMatchObject({ ...SENT('aaa111'), peer: docs });
    // The synthesized `[aaa111]` this used to fall back to is precisely a
    // form `advertisablePeerAddress` had already rejected: it resolves to
    // two sessions, so a receipt naming it walked the model back into the
    // ambiguous branch. The caller's own target has no such problem — it
    // just resolved uniquely to this peer.
    // かつてフォールバック先にしていた合成形 `[aaa111]` は、まさに `advertisablePeerAddress` がすでに
    // 却下した形だ。それは 2 つのセッションに解決されるので、それを示す受領通知はモデルを曖昧分岐へ
    // 引き戻していた。呼び出し側自身の宛先（'aaa111'）にはその問題が無く、ちょうどこのピアに一意に解決された。
    expect(resolvePeerTarget(all, 'aaa111')).toEqual({
      kind: 'one',
      peer: docs,
    });
    expect(resolvePeerTarget(all, '[aaa111]').kind).toBe('ambiguous');
    expect(ledgerAt()).toMatchObject({ address: 'aaa111', state: 'pending' });
  });

  it('says so when no address distinguishes an ambiguous pair', async () => {
    // One name over a 6-hex ref collision. Both sessions print the same
    // `name [ref]`, so listing it twice hands the caller one string and the
    // advice to "re-send with the full name [ref]" cannot be followed.
    // 同じ名前で、6 桁 16 進の ref も衝突している。両セッションとも同じ `name [ref]` を表示するので、
    // それを 2 回列挙しても呼び出し側には同じ文字列が 1 つ渡るだけで、「完全な name [ref] で再送せよ」
    // という助言には従えない。
    // 【補足】そのため各候補に「どのアドレスでも到達できない」旨が付くことを確認する。
    peers(
      peer('s1', 'app-ab', '/w/one', 'abc123'),
      peer('s2', 'app-ab', '/w/two', 'abc123'),
    );
    const outcome = await sendTo('app-ab');
    expect(outcome.kind).toBe('ambiguous');
    if (outcome.kind === 'ambiguous') {
      expect(outcome.matches).toHaveLength(2);
      for (const line of outcome.matches) {
        expect(line).toContain('no address reaches this one');
      }
      expect(outcome.matches[0]).toContain('/w/one');
      expect(outcome.matches[1]).toContain('/w/two');
    }
    expect(sendPeerFrame).not.toHaveBeenCalled();
  });

  // 【補足】ETIMEDOUT は届いた可能性があるので、台帳に pending のまま残して受領通知を待つ。
  it('keeps a send that timed out, since the peer may still read it', async () => {
    peers(peer('s1', 'app-ab'));
    sendPeerFrame.mockRejectedValue(new PeerSendError('slow', 'ETIMEDOUT'));
    await sendTo('app-ab');
    expect(ledgerAt()).toMatchObject({ address: 'app-ab', state: 'pending' });
  });

  it('answers only for ids this session sent', () => {
    expect(lookupSentPeerMessageForTest('never-sent')).toBeUndefined();
  });

  it('forgets the oldest send past the cap', async () => {
    peers(peer('s1', 'app-ab'));
    for (let i = 0; i <= MAX_TRACKED_SENDS; i += 1) {
      // Two hundred sends to one target is far past what its mirror
      // bucket allows in a burst; this case is about the ledger's own
      // cap, so the pacer is kept out of the way.
      // 1 つの宛先への 200 回の送信は、ミラーのバケットがバーストで許す量をはるかに超える。このケースは
      // 台帳自体の上限（MAX_TRACKED_SENDS）についてなので、ペーサーは毎回リセットして邪魔させない。
      resetSendPacerForTest();
      await sendTo('app-ab', `m${i}`);
    }
    expect(ledgerAt(0)).toBeUndefined();
    expect(ledgerAt(-1)).toBeDefined();
  });
});

// 【補足】settleSentPeerMessage(): 受領通知を台帳のエントリに適用する状態機械（RECEIPT_TRANSITIONS）。
// 新しい状態へ進む通知だけを返し（ユーザーに表示）、重複・矛盾・部外者の通知は undefined（無視）。
describe('settleSentPeerMessage', () => {
  // A distinct body each time: the mirror refuses a verbatim repeat to
  // one target inside the receiver's dedup window, and these cases are
  // about the ledger rather than about that.
  // 毎回違う本文にする: ミラーは受信側の重複排除の時間窓内で、同じ宛先への一字一句同じ再送を断る。
  // これらのケースは台帳についてで、そちらについてではない。
  let sendCounter = 0;
  async function sendOne(): Promise<string> {
    peers(peer('s1', 'app-ab'));
    sendCounter += 1;
    await sendTo('app-ab', `hi ${sendCounter}`);
    return frameAt(-1).msgId as string;
  }

  // 【補足】pending → held → delivered の正常な遷移で、各通知が直前の状態（previous）を報告する。
  it('reports the first receipt and the state it moved from', async () => {
    const id = await sendOne();
    expect(settle(id, 'held')).toEqual(receipt('pending'));
    expect(settle(id, 'delivered')).toEqual(receipt('held'));
  });

  // 【補足】同じ通知の繰り返しや、終端状態（denied）からの遷移は無視される。
  it('drops a repeated receipt', async () => {
    const id = await sendOne();
    expect(settle(id, 'held')).toBeDefined();
    expect(settle(id, 'held')).toBeUndefined();
    expect(settle(id, 'denied')).toBeDefined();
    expect(settle(id, 'denied')).toBeUndefined();
    expect(settle(id, 'held')).toBeUndefined();
  });

  // 【補足】delivered は、セッション終了時にキューに残っていた場合 expired へ 1 回だけ訂正できる。
  it('lets a delivery be corrected to expired exactly once', async () => {
    const id = await sendOne();
    expect(settle(id, 'delivered')).toBeDefined();
    expect(settle(id, 'expired')).toMatchObject({ previous: 'delivered' });
    expect(settle(id, 'expired')).toBeUndefined();
    expect(settle(id, 'delivered')).toBeUndefined();
  });

  // 【補足】セッション切り替えがキュー済みメッセージを追い越した場合の misaddressed への訂正も 1 回だけ。
  it('lets a delivery be corrected to misaddressed exactly once', async () => {
    const id = await sendOne();
    expect(settle(id, 'delivered')).toBeDefined();
    expect(settle(id, 'misaddressed')).toMatchObject({ previous: 'delivered' });
    expect(settle(id, 'misaddressed')).toBeUndefined();
  });

  it('lets a hold be corrected to expired or misaddressed', async () => {
    for (const next of ['expired', 'misaddressed'] as const) {
      const id = await sendOne();
      expect(settle(id, 'held')).toBeDefined();
      expect(settle(id, next)).toMatchObject({ previous: 'held' });
      expect(settle(id, 'delivered')).toBeUndefined();
    }
  });

  it('reports a refusal, and only from pending', async () => {
    const id = await sendOne();
    expect(settle(id, 'refused')).toMatchObject({ previous: 'pending' });

    // A message already parked was not turned away, so a 'refused'
    // receipt after a hold is a peer contradicting itself.
    // すでに保留（parked）されたメッセージは追い返されていないので、保留後の 'refused' 通知は
    // ピアの自己矛盾だ。
    const held = await sendOne();
    expect(settle(held, 'held')).toBeDefined();
    expect(settle(held, 'refused')).toBeUndefined();

    // Nor after delivery. Any process that can reach this session's socket can
    // write a receipt for any id, so a contradicting peer must not be able to
    // flip a delivered message into "does not accept messages -- don't re-send
    // it" and have the model abandon a send the recipient already has.
    // 配送後も同様。このセッションのソケットに到達できるプロセスなら、どの ID についても受領通知を
    // 書けるので、矛盾したことを言うピアが、配送済みのメッセージを「メッセージを受け付けない — 再送するな」
    // に反転させ、受信者がすでに持っている送信をモデルに諦めさせることがあってはならない。
    const delivered = await sendOne();
    expect(settle(delivered, 'delivered')).toBeDefined();
    expect(settle(delivered, 'refused')).toBeUndefined();
  });

  it('treats a terminal state as final', async () => {
    const states = 'held delivered denied refused expired misaddressed'.split(
      ' ',
    ) as State[];
    // Every state after held and delivered is terminal.
    // held と delivered より後ろの状態（denied / refused / expired / misaddressed）はすべて終端。
    for (const terminal of states.slice(2)) {
      const id = await sendOne();
      expect(settle(id, terminal)).toBeDefined();
      for (const next of states) {
        expect(settle(id, next)).toBeUndefined();
      }
    }
  });

  it('answers only for ids this session sent', () => {
    expect(settle('never-sent', 'held')).toBeUndefined();
  });

  // 【補足】ID の照合は canonicalizeMsgId() 経由なので、大文字小文字の違いは同一視される。
  it('matches ids the way the receiving gate does', async () => {
    const id = await sendOne();
    expect(settle(id.toUpperCase(), 'held')).toBeDefined();
  });
});

// 【補足】送信側ペーシング: 受信側（peer-admission.ts）のトークンバケット（容量 30、毎秒 0.5 補充）と
// 本文の重複排除（30 秒）を送信側で模倣し、受信側で捨てられる送信を書き込む前に断る。
// 断ったときの理由文はモデルに「残りを 1 通にまとめよ」等の次の行動を伝える。
describe('sender-side pacing', () => {
  beforeEach(() => {
    peers(PACED);
  });

  // 【補足】CAP 通をすべて送った後の 1 通は断られ、送った件数と「まとめて送れ」という助言が示される。
  it('refuses the send that would be dropped, and says what to do instead', async () => {
    await burst(CAP, 'message', true);
    expectRefused(
      await send('one too many'),
      `${CAP} were sent`,
      'Batch what remains into one message',
    );
  });

  it('does not write, or remember, a send it refused', async () => {
    // The ledger half matters as much as the write: a refused send left
    // in it would sit `pending` forever, and evict a real send whose
    // receipt still needs its slot.
    // 台帳側も書き込みと同じくらい重要: 断った送信が台帳に残ると永遠に `pending` のままになり、
    // 受領通知のためにまだ枠が必要な本物の送信を追い出してしまう。
    await burst(CAP);
    const writes = sendPeerFrame.mock.calls.length;
    const lastRealId = frameAt(-1).msgId as string;

    await send('one too many');
    // No frame, so no id, so nothing for a receipt to answer for.
    // フレームが無いので ID も無く、受領通知が応答する対象も無い。
    expect(sendPeerFrame.mock.calls).toHaveLength(writes);
    // And the ledger is untouched: the last thing in it is still the last
    // send that really happened.
    // そして台帳には手が付いていない: 最後のエントリは依然として実際に行われた最後の送信のまま。
    expect(lookupSentPeerMessageForTest(lastRealId)).toBeDefined();
    const bodies = sendPeerFrame.mock.calls.map((c) => c[1].message.content);
    expect(bodies.filter((body) => body === 'one too many')).toHaveLength(0);
  });

  it('gives the token back when the frame provably never left', async () => {
    // Leave one token so the failing send actually reaches the socket.
    // トークンを 1 つ残し、失敗させる送信が実際にソケットまで到達するようにする。
    await burst(CAP - 1);
    // Spend nothing: this one never reached the peer.
    // 何も消費しない: これはピアに一度も届いていない（ECONNREFUSED なのでトークンを返却する）。
    sendPeerFrame.mockRejectedValueOnce(
      new PeerSendError('gone', 'ECONNREFUSED'),
    );
    expect((await send('never arrived')).kind).toBe('failed');

    sendPeerFrame.mockResolvedValue(undefined);
    // The refund bought the token back, so the next send is written.
    // 返却でトークンが戻ったので、次の送信は書き込まれる。
    expect((await send('next one')).kind).toBe('sent');
  });

  it('keeps the token spent when the frame may still arrive', async () => {
    await burst(CAP - 1);
    // A timeout proves nothing: the peer may read the bytes once it is
    // free, so the token stays spent.
    // タイムアウトは何も証明しない: ピアは手が空けばそのバイト列を読むかもしれないので、トークンは消費したまま。
    sendPeerFrame.mockRejectedValueOnce(new PeerSendError('slow', 'ETIMEDOUT'));
    expect((await send('maybe arrived')).kind).toBe('failed');

    sendPeerFrame.mockResolvedValue(undefined);
    expect((await send('next one')).kind).toBe('failed');
  });

  // 【補足】トークン切れと本文の重複が同時に当てはまる場合は、重複（repeat）として報告する。
  it('reports a repeat when the body and token limits both bind', async () => {
    await burst(CAP);
    expectRefused(await send(`message ${CAP - 1}`), 'turns away a repeat');
  });

  it('keeps a separate mirror per target', async () => {
    peers(PACED, peer('p2', 'app-b'));
    await burst(CAP);
    expect((await send('one too many')).kind).toBe('failed');

    // A quiet peer is not paced by a noisy one.
    // 静かなピアが、騒がしいピアのせいで送信ペースを制限されることはない（ミラーは宛先ごと）。
    expect((await sendTo('app-b', 'hello')).kind).toBe('sent');
  });

  it('empties the mirror when the receiver says it was already over', async () => {
    expect((await send('first')).kind).toBe('sent');
    // Other senders share that bucket, so the receiver is the authority.
    // 受信側のバケットは他の送信者とも共有されているので、正しい値を知っているのは受信側。
    // 【補足】drainSendPacer() は rate-limited の受領通知を受けた CLI（peer-messaging.ts）が呼び、ミラーを空にする。
    drainSendPacer(PACED.ipcPath);
    const refused = await send('second');
    // One real send, not a full bucket: the drain is the receiver's
    // level, so the count the refusal quotes stays this session's own.
    // 実際の送信は 1 通で、バケット満杯分ではない: drain は受信側の水位を反映したものなので、断り文が
    // 引用する件数はこのセッション自身の送信数のまま。
    expectRefused(refused, '1 were sent');
    expect(reasonOf(refused)).not.toContain(`${CAP} were sent`);
  });

  it('a refusal late in a burst quotes the count that emptied the bucket', async () => {
    await withClock(async (advance) => {
      expect((await send('first')).kind).toBe('sent');
      drainSendPacer(PACED.ipcPath);
      // Sending at the refill rate keeps the bucket empty: odd seconds
      // refuse, even seconds spend the token that just grew back. Once a
      // refusal lands past the burst window it must still quote the
      // window that emptied the bucket, not a fresh zeroed one.
      // 補充速度（2 秒に 1 トークン）で送り続けるとバケットは空のまま: 奇数秒は断られ、偶数秒は
      // 回復したばかりのトークンを使う。バースト時間窓を過ぎて断られたときも、バケットを空にした
      // 時間窓の件数を引用しなければならず、ゼロにリセットされた新しい時間窓の件数を引用してはならない。
      let lateRefusal: Outcome | undefined;
      for (
        let seconds = 1;
        seconds <= PEER_BURST_WINDOW_MS / 1000 + 1;
        seconds++
      ) {
        const clock = advance(1000);
        const outcome = await send(`paced ${seconds}`);
        if (clock > PEER_BURST_WINDOW_MS && outcome.kind === 'failed') {
          lateRefusal = outcome;
          break;
        }
      }
      expect(lateRefusal).toBeDefined();
      expect(reasonOf(lateRefusal!)).toContain('31 were sent');
      expect(reasonOf(lateRefusal!)).not.toContain(': 0 were sent');
    });
  });

  // 【補足】バースト時間窓（PEER_BURST_WINDOW_MS = 容量 / 補充速度 = 60 秒）が過ぎれば再び送れる。
  it('refills the mirror once the burst window has passed', async () => {
    await withClock(async (advance) => {
      await burst(CAP, 'message', true);
      expect((await send('one too many')).kind).toBe('failed');

      advance(PEER_BURST_WINDOW_MS + 1);
      expect((await send('after the window')).kind).toBe('sent');
    });
  });

  it('refuses a repeat the receiver would drop, without writing it', async () => {
    // The mirror knows the receiver remembers this exact body and will
    // turn it away before policy, so writing it would spend a connection
    // there and tell the caller "sent" for a message nobody reads.
    // ミラーは、受信側がこの本文をそのまま覚えていて、ポリシー判定の前に追い返すことを知っている。
    // それを書き込めば受信側の接続を 1 つ消費し、誰も読まないメッセージについて呼び出し側に
    // 「送信済み」と伝えることになる。
    expect((await send('stuck on this')).kind).toBe('sent');
    const writes = sendPeerFrame.mock.calls.length;

    expectRefused(await send('stuck on this'), 'turns away a repeat');
    expect(sendPeerFrame.mock.calls).toHaveLength(writes);
  });

  it('does not charge the mirror for a repeat it refused', async () => {
    // The refusal costs no token, or a model looping on one body would
    // drain the mirror below the receiver's real bucket and then be
    // refused its first genuinely different message.
    // 断ってもトークンは消費しない。さもないと、1 つの本文でループするモデルがミラーを受信側の実際の
    // バケットより下まで減らし、本当に別の最初のメッセージを断られてしまう。
    expect((await send('stuck on this')).kind).toBe('sent');
    for (let index = 0; index < 40; index++) {
      expect((await send('stuck on this')).kind).toBe('failed');
    }
    await burst(CAP - 1, 'different', true);
    expect((await send('one too many')).kind).toBe('failed');
  });

  // 【補足】重複排除の時間窓（dedupWindowMs、30 秒）を過ぎれば、同じ本文も再び送れる。
  it('lets the same body through once the receiver has forgotten it', async () => {
    await withClock(async (advance) => {
      expect((await send('say it again')).kind).toBe('sent');
      expect((await send('say it again')).kind).toBe('failed');
      advance(PEER_ADMISSION_LIMITS.dedupWindowMs + 1);
      expect((await send('say it again')).kind).toBe('sent');
    });
  });
});

// 【補足】'dropped' 受領通知の送信側での扱い: pending からしか遷移できない。
describe('dropped receipts on the send side', () => {
  it('settles a pending message', () => {
    trackSentPeerMessageForTest('sent-1', 'app-a');
    expect(settle('sent-1', 'dropped')).toEqual(
      receipt('pending', 'app-a', 'app-a'),
    );
  });

  // 【補足】タプルの 4 要素目 next は省略時 'dropped'。`as const` でリテラル型のタプルとして推論させている。
  it.each([
    // A drop is decided before the message is anything to the receiver,
    // so one naming a held message is answering a later frame that reused
    // the id — applying it would say a delivered message never arrived.
    // 破棄はメッセージが受信側にとって何者にもなる前に決まるので、保留済みメッセージを指す破棄通知は
    // 同じ ID を再利用した後のフレームへの応答だ。それを適用すると、配送されたメッセージが届かなかったと
    // 言うことになる。
    ['does not un-hold a message that was already parked', 'sent-2', 'held'],
    [
      'does not un-deliver a message that already landed',
      'sent-3',
      'delivered',
    ],
    ['is terminal', 'sent-4', 'dropped', 'expired'],
  ] as const)('%s', (_title, id, first, next: State = 'dropped') => {
    trackSentPeerMessageForTest(id, 'app-a');
    settle(id, first);
    expect(settle(id, next)).toBeUndefined();
  });

  it('answers for nothing a stranger names', () => {
    expect(settle('never-sent', 'dropped')).toBeUndefined();
  });
});

// 【補足】ミラー（送信側の推定）と受信側の実状態がずれうる場面で、ミラーが受信側より緩く（＝送れば
// 捨てられる状態に）ならないこと、また不当に厳しくもならないことを検証する。
describe('the mirror and the receiver disagreeing', () => {
  beforeEach(() => {
    peers(PACED);
  });

  // 【補足】単調時計（performance.now）はシステムのサスペンド中に進まないことがあるが、受信側は
  // 壁時計（Date.now）で本文の重複記録を古くする。ミラーも壁時計を使うことを、単調時計を 0 に
  // 固定したまま壁時計だけ進めて確認する。
  it('ages repeat records across a system suspend like the receiver', async () => {
    let wall = 0;
    setSendPacerClockForTest(
      () => 0,
      () => wall,
    );
    try {
      expect((await send('same body')).kind).toBe('sent');
      wall += PEER_ADMISSION_LIMITS.dedupWindowMs + 1;
      expect((await send('same body')).kind).toBe('sent');
    } finally {
      setSendPacerClockForTest();
    }
  });

  it('keeps one mirror per inbox address when the session id changes', async () => {
    // Several sessions can share one inbox, and the receiver meters by
    // the address a frame arrives on — so a new session id under the
    // same address neither refills the bucket nor forgets the bodies,
    // or alternating between siblings would reset both on every send.
    // 複数のセッションが 1 つの受信箱を共有でき、受信側はフレームが届いたアドレス単位で計量する。
    // だから同じアドレスで新しいセッション ID になってもバケットは補充されず、本文も忘れない。
    // さもないと兄弟セッションを交互に宛先にするだけで、毎回両方がリセットされてしまう。
    expect((await send('same body')).kind).toBe('sent');
    peers({ ...PACED, sessionId: 'p2', ref: peerRef('p2') });
    expectRefused(await send('same body'), 'turns away a repeat');
  });

  it('paces two sessions behind one inbox as one destination', async () => {
    const siblingA = { ...peer('sa', 'app-aa'), ipcPath: '/tmp/shared.sock' };
    const siblingB = { ...peer('sb', 'app-bb'), ipcPath: '/tmp/shared.sock' };
    peers(siblingA, siblingB);

    // The duplicate window is shared: a body one sibling just received
    // is a repeat when addressed to the other.
    // 重複排除の時間窓は共有される: 一方の兄弟が受け取ったばかりの本文は、もう一方宛てでも重複になる。
    expect((await sendTo('app-aa', 'same body')).kind).toBe('sent');
    expectRefused(await sendTo('app-bb', 'same body'), 'turns away a repeat');

    // And the rate budget is shared: a burst exhausted against one
    // sibling leaves nothing for the other.
    // そしてレート予算も共有される: 一方の兄弟に対して使い切ったバーストは、もう一方に何も残さない。
    await burst(CAP - 1, 'burst', true, 'app-aa');
    expectRefused(await sendTo('app-bb', 'one too many'), 'rate limit');
  });

  it('does not un-drain the mirror with a refund that lands after the drain', async () => {
    // The drain is the receiver's own word on its level. A refund from a
    // send that was in flight at the time must not quietly restore the
    // token it just took away.
    // drain は受信側自身による水位の申告だ。その時点で送信中だった送信からの返却が、drain が
    // 取り上げたばかりのトークンをこっそり元に戻してはならない。
    // 【補足】drainSendPacer() は宛先の generation（世代番号）を 1 進める。予約時と generation が異なる
    // 返却はトークンを戻さない（peer-send.ts の refundPacedRecord 参照）。
    await withClock(async () => {
      expect((await send('first')).kind).toBe('sent');
      const stalled = stallNextWrite();
      const inFlight = send('second');
      // The receiver answers an earlier message while this one is still
      // on the wire.
      // このメッセージがまだ送信途中の間に、受信側が以前のメッセージへの応答（rate-limited 受領通知）を返す。
      drainSendPacer(PACED.ipcPath);
      stalled.fail?.();
      expect((await inFlight).kind).toBe('failed');

      sendPeerFrame.mockResolvedValue(undefined);
      expect((await send('third')).kind).toBe('failed');
    });
  });

  // 【補足】drain と返却が競合した後でも、断り文が「0 通送信」という矛盾した件数を引用しないこと。
  // vi.waitFor は条件が満たされるまで繰り返し確認する（ここでは送信が書き込み段階に入るのを待つ）。
  it('does not quote a zero-message burst after a drain races a refund', async () => {
    await withClock(async () => {
      const stalled = stallNextWrite();
      const inFlight = send('never arrived');
      await vi.waitFor(() => expect(stalled.fail).toBeTypeOf('function'));
      drainSendPacer(PACED.ipcPath);
      stalled.fail?.();
      await inFlight;

      sendPeerFrame.mockResolvedValue(undefined);
      const refused = await send('next body');
      expect(refused.kind).toBe('failed');
      expect(reasonOf(refused)).not.toContain(': 0 were sent');
    });
  });

  // 【補足】ECONNRESET は接続後のリセットで、届いたかどうか不明。台帳にも本文の重複記録にも残す
  // （NEVER_WRITTEN_SEND_CODES に含まれない）。
  it('keeps uncertain reset writes in the ledger and repeat baseline', async () => {
    sendPeerFrame.mockRejectedValueOnce(
      new PeerSendError('reset after connect', 'ECONNRESET'),
    );
    expect((await send('maybe arrived')).kind).toBe('failed');
    expect(ledgerAt()).toBeDefined();

    sendPeerFrame.mockResolvedValue(undefined);
    expectRefused(await send('maybe arrived'), 'turns away a repeat');
    expect(sendPeerFrame).toHaveBeenCalledTimes(1);
  });

  it('restores the body the receiver still remembers when a send is refunded', async () => {
    // Clearing the record instead would make the next send of the earlier
    // body cost a token here while the receiver drops it for free — the
    // mirror drifting below the real bucket, which it must never do.
    // 代わりに記録を消してしまうと、以前の本文（A）を次に送るときこちらではトークンを消費する一方、
    // 受信側は無料で捨てる — ミラーが実際のバケットより下へずれていくことになり、それは決してあってはならない。
    await withClock(async () => {
      expect((await send('A')).kind).toBe('sent');
      sendPeerFrame.mockRejectedValueOnce(new PeerSendError('busy', 'EAGAIN'));
      expect((await send('C')).kind).toBe('failed');
      sendPeerFrame.mockResolvedValue(undefined);

      // The receiver never saw C, and still remembers A.
      // 受信側は C を一度も見ておらず、A をまだ覚えている。
      expectRefused(await send('A'), 'turns away a repeat');
    });
  });

  // 【補足】forgetSendPacerMessages(): 受信側が未配送（重複以外の理由で破棄）と報告した本文の記録を
  // 消す（トークンは返さない）。B は忘れられて再送できるが、A は依然として重複扱い。
  it('forgets a body the receiver reports as undelivered', async () => {
    await withClock(async () => {
      expect((await send('A')).kind).toBe('sent');
      expect((await send('B')).kind).toBe('sent');
      forgetSendPacerMessages(PACED.ipcPath, [frameAt(1).msgId as string]);

      expectRefused(await send('A'), 'turns away a repeat');
      expect((await send('B')).kind).toBe('sent');
    });
  });

  // 【補足】refundSendPacerMessage(): misaddressed 等で受理前に拒否されたメッセージのトークンを返す。
  it('refunds the token for a message rejected before admission', async () => {
    await withClock(async () => {
      await burst(CAP, 'body', true);
      const firstId = frameAt().msgId as string;
      expect((await send('over capacity')).kind).toBe('failed');

      refundSendPacerMessage(PACED.ipcPath, firstId);

      expect((await send('after misaddressed')).kind).toBe('sent');
    });
  });

  // 【補足】refundSendPacerToken(): 受信側は重複の破棄でバケットを消費しないので、トークンだけ返し、
  // 本文の記録は残す（同じ本文は依然として重複として断られる）。
  it('refunds a duplicate token without forgetting its body', async () => {
    await withClock(async () => {
      await burst(CAP, 'body', true);
      refundSendPacerToken(PACED.ipcPath, frameAt(-1).msgId as string);

      expectRefused(await send(`body ${CAP - 1}`), 'turns away a repeat');
      expect((await send('different body')).kind).toBe('sent');
    });
  });

  it('does not invent a mirror for a target it never paced', async () => {
    // A receipt can name any address. Minting an empty bucket for one
    // nothing was sent to would refuse the first real send there, quoting
    // a burst of zero.
    // 受領通知はどんなアドレスでも指定できる。何も送っていない宛先に空のバケットを作ってしまうと、
    // そこへの最初の本物の送信を「0 通のバースト」を引用して断ることになる。
    drainSendPacer('/tmp/never-used.sock');
    expect((await send('hello')).kind).toBe('sent');
  });

  it('keeps the burst count bounded by the window, not by the session', async () => {
    // A drain corrects the level; it is not the start of a new burst.
    // Re-anchoring the window on every receipt would stop it ever
    // rolling, so the count a refusal quotes as "in the last minute"
    // would grow for as long as the session lives.
    // drain は水位を訂正するものであって、新しいバーストの開始ではない。受領通知のたびに時間窓の起点を
    // 置き直すと、時間窓が永遠に切り替わらなくなり、断り文が「直近 1 分間」として引用する件数が
    // セッションの寿命いっぱい増え続けてしまう。
    // 【補足】引用件数が 0 以上かつ「時間窓あたりの補充量 + 1」以下に収まることを正規表現で取り出して確認する。
    await withClock(async (advance) => {
      const perWindow =
        (PEER_BURST_WINDOW_MS / 1000) * PEER_ADMISSION_LIMITS.refillPerSecond;
      for (let step = 0; step < PEER_BURST_WINDOW_MS / 1000 + 60; step += 2) {
        advance(2000);
        await send(`paced ${step}`);
        drainSendPacer(PACED.ipcPath);
      }
      advance(1);
      const refusal = await send('one more');
      expect(refusal.kind).toBe('failed');
      const quoted = Number(
        /: (\d+) were sent/.exec(reasonOf(refusal) || '')?.[1] ?? '-1',
      );
      expect(quoted).toBeGreaterThanOrEqual(0);
      expect(quoted).toBeLessThanOrEqual(perWindow + 1);
    });
  });
});
