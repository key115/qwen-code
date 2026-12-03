// 【補足】このファイルの役割: managed-email-adapter.ts の ManagedEmailAdapter（マネージド経路のメールアダプター）の単体テスト。
// アダプター自身はモデルを動かさず、IMAP で受けたメールを制御プレーン（control plane）へイベントとして投入し、
// 制御プレーンの送信箱（outbox）から取り出した返信を SMTP で送って受領確認（receipt）を報告する。
// このテストでは次の偽物（fake）を使い、ネットワークなしで振る舞いを再現する:
// - FakeImap: メモリ上のメールボックス（Mailbox）を返す IMAP クライアント（imapflow の ImapFlow の代役）
// - FakeControlPlane: 制御プレーンの代役。応答消失・拒否・世代フェンスなどの障害を注入できる
// - sent: SMTP の sendMail のスパイ（実際には送らない）
// 永続台帳は QWEN_HOME を差し替えた一時ディレクトリに実ファイルとして書かれ、state() で中身を検査する。
import { EventEmitter } from 'node:events';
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
import type { ImapFlow } from 'imapflow';
import type { Transporter } from 'nodemailer';
import { simpleParser } from 'mailparser';
import { MANAGED_OUTBOUND_LIMIT } from '@qwen-code/channel-base';
import {
  ManagedEmailAdapter,
  type ManagedChannelControlPlane,
  type ManagedClaimedDelivery,
  type ManagedInboundEvent,
  type ManagedReceipt,
} from './managed-email-adapter.js';

// The managed path replays the Legacy adapter's behavioral cases against a
// fake control plane: one input per platform event, the (sender,
// Message-ID) dedupe window, in-flight claims that survive a lost answer,
// the mailbox-epoch rollover, and sends whose outcome is reported exactly
// as the provider proved it — never retried on the adapter's own.
//
// 日本語
// マネージド経路でも、レガシー版アダプターの振る舞いのケースを偽の制御プレーン相手に再現する:
// プラットフォームイベント 1 件につき入力 1 件、（送信者, Message-ID）による重複排除ウィンドウ、
// 応答が失われても生き残る処理中の占有（claim）、メールボックス世代（epoch）の切り替わり、
// そしてプロバイダー（SMTP サーバー）が証明したとおりにだけ結果を報告する送信 — アダプター独自に再試行はしない。

// 【補足】テスト用のメモリ上メールボックス。epoch = UIDVALIDITY（これが変わると UID の意味がリセットされる）、
// next = 次に割り当てる UID（uidNext）、messages = UID → 生のメール（RFC 822 形式のバイト列）。
interface Mailbox {
  epoch: bigint;
  next: number;
  messages: Map<number, Buffer>;
}

// 【補足】IMAP クライアント（ImapFlow）の偽物。アダプターが使うメソッドだけを Mailbox に対して実装する。
// - search: 'start:end' 形式の UID 範囲で絞り込む
// - fetchAll: UID とサイズだけ返す（本文を読む前のサイズ確認用）
// - fetchOne: headers 指定ならヘッダー部分だけ、source 指定なら maxLength までの本文を返す
//   （送信者の許可判定を本文を読む前にヘッダーだけで行う挙動のテストに使う）
// EventEmitter を継承しているのは、本物の ImapFlow が 'close' 等のイベントを発行するのを模すため。
class FakeImap extends EventEmitter {
  usable = false;
  constructor(private readonly box: Mailbox) {
    super();
  }
  async connect() {
    this.usable = true;
  }
  async mailboxOpen() {
    return { uidValidity: this.box.epoch, uidNext: this.box.next };
  }
  async status() {
    return {
      uidNext: this.box.next,
      uidValidity: this.box.epoch,
      messages: this.box.messages.size,
    };
  }
  async search(query: { uid: string }) {
    const [start, end] = query.uid.split(':').map(Number);
    return [...this.box.messages.keys()].filter(
      (uid) => uid >= start && uid <= end,
    );
  }
  async fetchAll(uids: number[]) {
    return uids.map((uid) => ({
      uid,
      size: this.box.messages.get(uid)!.length,
    }));
  }
  async fetchOne(
    uid: number,
    query: { headers?: boolean; source?: { maxLength: number } },
  ) {
    const source = this.box.messages.get(uid);
    if (!source) return false;
    if (query.headers)
      return {
        uid,
        headers: Buffer.from(
          source.toString().split('\r\n\r\n')[0] + '\r\n\r\n',
        ),
      };
    return { uid, source: source.subarray(0, query.source?.maxLength) };
  }
  close() {
    this.usable = false;
  }
}

// 【補足】制御プレーン（ManagedChannelControlPlane）の偽物。呼び出しを記録し、障害を注入できる。
// 主なフィールド:
// - registrations / events / receipts: register・submitInbound・receipt の呼び出し記録
// - admitted: 「世代:イベントID」→ 入力 ID。同じキーの再投入は replayed=true として扱う（冪等性の再現）
// - failSubmits: 受理はしたが応答が失われた（ECONNRESET）状況を指定回数再現する
// - refuseSubmitsWithStatus: 何も受理せず決定的に拒否する HTTP ステータス
// - submitErrors / receiptErrors: 次の呼び出しで投げる HTTP エラーのキュー（status と code）
// - enforceGenerationFence / highestGeneration: アカウント世代の単調増加フェンスを再現する
// - registerGate / registerEntered: register の途中で止めて並行動作を検証するためのフック
class FakeControlPlane implements ManagedChannelControlPlane {
  destinationKey = '';
  registrations: Array<{ accountGeneration: number }> = [];
  events: ManagedInboundEvent[] = [];
  admitted = new Map<string, string>();
  receipts: Array<{ deliveryId: string; receipt: ManagedReceipt }> = [];
  outbox: ManagedClaimedDelivery[] = [];
  failSubmits = 0;
  refuseSubmitsWithStatus = 0;
  failRegisters = 0;
  enforceGenerationFence = false;
  highestGeneration = 0;
  registerGate?: Promise<void>;
  registerEntered?: () => void;
  submitErrors: Array<{ status: number; code?: string }> = [];
  receiptErrors: Array<{ status: number; code?: string }> = [];
  submitAttempts = 0;
  disconnected = false;

  async register(request: { accountGeneration: number }) {
    this.registerEntered?.();
    if (this.registerGate) await this.registerGate;
    this.registrations.push({ accountGeneration: request.accountGeneration });
    // Mirror the control plane's monotonic fence: a generation below the
    // highest it has seen is refused channel_generation_stale (R1-8).
    //
    // 日本語
    // 制御プレーンの単調増加フェンスを再現する: これまでに見た最大値より小さい世代は
    // channel_generation_stale として拒否される（R1-8）。
    if (this.enforceGenerationFence) {
      if (request.accountGeneration < this.highestGeneration) {
        throw Object.assign(new Error('HTTP 409'), {
          status: 409,
          code: 'channel_generation_stale',
        });
      }
      this.highestGeneration = request.accountGeneration;
    }
    if (this.failRegisters > 0) {
      this.failRegisters -= 1;
      throw new Error('ECONNRESET');
    }
  }
  async disconnect() {
    this.disconnected = true;
  }
  async submitInbound(event: ManagedInboundEvent) {
    this.submitAttempts += 1;
    if (this.submitErrors.length > 0) {
      const failure = this.submitErrors.shift()!;
      throw Object.assign(new Error(`HTTP ${failure.status}`), {
        status: failure.status,
        code: failure.code,
      });
    }
    const key = `${event.accountGeneration}:${event.platformEventId}`;
    if (this.refuseSubmitsWithStatus) {
      // A deterministic refusal: nothing was admitted.
      // 決定的な拒否: 何も受理されていない。
      throw Object.assign(new Error(`HTTP ${this.refuseSubmitsWithStatus}`), {
        status: this.refuseSubmitsWithStatus,
      });
    }
    if (this.failSubmits > 0) {
      this.failSubmits -= 1;
      // The control plane admitted it, but the answer was lost.
      // 制御プレーンは受理したが、その応答が失われた。
      this.admitted.set(key, `chin-${key}`);
      this.events.push(event);
      throw new Error('ECONNRESET');
    }
    const replayed = this.admitted.has(key);
    if (!replayed) {
      this.admitted.set(key, `chin-${key}`);
      this.events.push(event);
    }
    return {
      inputId: this.admitted.get(key)!,
      sessionId: 'session-1',
      replayed,
    };
  }
  // 【補足】送信箱に積まれた配信をすべて取り出して空にする（制御プレーン側で「占有済み」になる動作の簡略版）。
  async claimDeliveries(_limit: number) {
    const claimed = this.outbox;
    this.outbox = [];
    return claimed;
  }
  async receipt(deliveryId: string, receipt: ManagedReceipt) {
    if (this.receiptErrors.length > 0) {
      const failure = this.receiptErrors.shift()!;
      throw Object.assign(new Error(`HTTP ${failure.status}`), {
        status: failure.status,
        code: failure.code,
      });
    }
    this.receipts.push({ deliveryId, receipt });
  }
}

// 【補足】テストごとに beforeEach で作り直す共有状態。
// - directory: 一時ディレクトリ（cwd と QWEN_HOME に使う）
// - lockCompromised: アダプターに渡したロック喪失コールバック（テストから呼んでロックを奪われた状況を再現する）
// - lifecycle: ロック解放などの後始末が呼ばれた順番の記録
let directory: string;
let box: Mailbox;
let sent: ReturnType<typeof vi.fn>;
let plane: FakeControlPlane;
let adapters: ManagedEmailAdapter[];
let lockCompromised: (() => void) | undefined;
let lifecycle: string[] = [];

// 【補足】テスト用の生メール（ヘッダー + 空行 + 本文、改行は CRLF）を作るヘルパー。id は Message-ID に使われる。
function raw(
  id: string,
  text = 'hello agent',
  headers: string[] = [],
  from = 'Alice <alice@example.com>',
): Buffer {
  return Buffer.from(
    [
      `From: ${from}`,
      'To: agent@example.com',
      `Message-ID: <${id}@example.com>`,
      'Subject: Task',
      ...headers,
      '',
      text,
    ].join('\r\n'),
  );
}

// 【補足】メールボックスにメールを追加して、割り当てた UID を返す（新着メールの到着を再現）。
function append(source: Buffer): number {
  const uid = box.next++;
  box.messages.set(uid, source);
  return uid;
}

// 【補足】テスト用アダプターの生成ヘルパー。
// - extra: メール設定（config）の上書き
// - depsExtra: 依存（deps）の上書き（IMAP/SMTP 生成、パーサー、ロック、時計 now、ログなど）
// - options.pollLoop: 既定 false。true でなければ自動ポーリングせず、テストが adapter.tick() で 1 回ずつ進める
// allowedUsers を大文字で指定しているのは、アドレス比較が大文字小文字を区別しないことも兼ねて確認するため。
// ロックは本物を使わず、onCompromised を lockCompromised に保存し、解放時に lifecycle へ 'lock' を記録する偽物。
function make(
  extra: Record<string, unknown> = {},
  depsExtra: Record<string, unknown> = {},
  options: { pollLoop?: boolean } = {},
): ManagedEmailAdapter {
  const adapter = new ManagedEmailAdapter({
    name: 'mail',
    cwd: directory,
    config: {
      type: 'email',
      address: 'agent@example.com',
      imapHost: 'imap.example.com',
      imapUser: 'agent',
      imapPassword: 'secret-imap-password',
      smtpHost: 'smtp.example.com',
      smtpUser: 'agent',
      smtpPassword: 'secret-smtp-password',
      allowedUsers: ['ALICE@EXAMPLE.COM'],
      privatePolicy: 'allowlist',
      pollInterval: 5,
      ...extra,
    },
    controlPlane: plane,
    pollLoop: options.pollLoop ?? false,
    deps: {
      createImap: async () => new FakeImap(box) as unknown as ImapFlow,
      createSmtp: async () =>
        ({ sendMail: sent, close() {} }) as unknown as Transporter,
      parse: async () => simpleParser,
      lock: async (_dir: string, onCompromised: () => void) => {
        lockCompromised = onCompromised;
        return async () => {
          lifecycle.push('lock');
        };
      },
      now: () => 1_750_000_000_000,
      log: () => {},
      ...depsExtra,
    },
  });
  adapters.push(adapter);
  return adapter;
}

// 【補足】アダプターの台帳ファイル（JSON）を読み込んで返す。台帳への永続化を直接検査するため。
function state(adapter: ManagedEmailAdapter) {
  return JSON.parse(readFileSync(adapter.stateFile, 'utf8'));
}

// 【補足】各テストの前に、一時ディレクトリ・空のメールボックス（epoch=1, UID は 1 から）・
// 成功する SMTP 送信スパイ・新しい偽制御プレーンを用意する。テスト後は全アダプターを切断してディレクトリを削除する。
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'qwen-managed-email-'));
  vi.stubEnv('QWEN_HOME', directory);
  box = { epoch: 1n, next: 1, messages: new Map() };
  sent = vi.fn(async () => ({ accepted: ['alice@example.com'] }));
  plane = new FakeControlPlane();
  adapters = [];
  lockCompromised = undefined;
  lifecycle = [];
});

afterEach(async () => {
  await Promise.all(adapters.map((adapter) => adapter.disconnect()));
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

// 【補足】受信側（IMAP → 制御プレーンへの投入）のテスト群。
describe('managed email inbound', () => {
  // 【補足】基本動作の確認:
  // 1. connect() 前からあったメール（履歴）は取り込まない
  // 2. 新着 1 通につきイベント 1 件を投入し、platformEventId は「UIDVALIDITY:UID」、返信用の情報（replyContext）を含む
  // 3. 投入後は台帳の lastUid が進み、pending は空になる
  // 4. 本文が同じでも別のメールなら別イベント。Message-ID が同じなら重複として投入しない
  it('skips history, admits one event per message, and keeps identical text apart', async () => {
    append(raw('old'));
    const adapter = make();
    await adapter.connect();
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
    const first = append(raw('new', 'Please investigate'));
    await adapter.tick();
    expect(plane.events).toHaveLength(1);
    expect(plane.events[0]).toMatchObject({
      accountGeneration: 1,
      platformEventId: `1:${first}`,
      semanticRevision: 1,
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: 'alice@example.com',
      },
      senderId: 'alice@example.com',
      subject: 'Task',
      text: 'Please investigate',
      attachments: [],
      replyContext: {
        to: 'alice@example.com',
        parent: '<new@example.com>',
        references: ['<new@example.com>'],
        subject: 'Task',
      },
    });
    expect(state(adapter)).toMatchObject({
      lastUid: first,
      pending: [],
      generation: 1,
    });
    // A second real message with the same text is a second event.
    // 同じ本文の 2 通目の本物のメッセージは、2 件目のイベントになる。
    const second = append(raw('again', 'Please investigate'));
    await adapter.tick();
    expect(plane.events.map((event) => event.platformEventId)).toEqual([
      `1:${first}`,
      `1:${second}`,
    ]);
    // The same Message-ID under a new UID is the Legacy dedupe window's
    // duplicate: skipped before any admission.
    //
    // 日本語
    // 新しい UID でも Message-ID が同じものはレガシー版の重複排除ウィンドウにおける重複: 受理の前にスキップされる。
    append(raw('again', 'Please investigate'));
    await adapter.tick();
    expect(plane.events).toHaveLength(2);
    expect(state(adapter).recent).toHaveLength(2);
  });

  // 【補足】送信者ポリシー（allowlist）に合わないメールは本文を読む前（ヘッダーだけで）に拒否されること。
  // 拒否対象: 表示名だけ許可アドレスに偽装したもの（実アドレスは mallory）・自分自身からのメール（ループ防止）・
  // 許可リスト外（bob）・メーリングリスト（List-Id ヘッダー付き）。拒否したメールも lastUid は進む（再処理しない）。
  it('denies senders outside the policy before reading bodies', async () => {
    const adapter = make();
    await adapter.connect();
    append(
      raw('blocked', 'secret', [], 'alice@example.com <mallory@example.com>'),
    );
    append(raw('self', 'secret', [], 'agent@example.com'));
    append(raw('bob', 'secret', [], 'bob@example.com'));
    append(raw('list', 'secret', ['List-Id: test']));
    const good = append(raw('good'));
    await adapter.tick();
    expect(plane.events.map((event) => event.platformEventId)).toEqual([
      `1:${good}`,
    ]);
    expect(state(adapter).lastUid).toBe(good);
  });

  // 【補足】制御プレーンへの投入の応答が失われた（受理済みだがアダプターには届かない）場合、
  // 処理中の占有（pending）として台帳に残し、次の tick で再投入すること。再投入は制御プレーン側で replayed 扱いになり、
  // 入力は 1 件のまま（二重入力にならない）であることを確認する。
  it('keeps a lost admission answer as an in-flight claim and re-drives it, once', async () => {
    const adapter = make();
    await adapter.connect();
    plane.failSubmits = 1;
    const uid = append(raw('lost', 'hello'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([{ uid, eventId: `1:${uid}` }]);
    expect(plane.events).toHaveLength(1);
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events).toHaveLength(1);
    expect(plane.admitted.size).toBe(1);
  });

  // 【補足】応答消失で pending が残ったまま再起動しても、新しいアダプターがメールボックス上の元メール
  // （プラットフォーム側の不変のコピー）からイベントを組み立て直して再投入できること。
  it('re-drives in-flight claims after a restart from the immutable platform copy', async () => {
    const adapter = make();
    await adapter.connect();
    plane.failSubmits = 1;
    const uid = append(raw('restart', 'hello after restart'));
    await adapter.tick();
    await adapter.disconnect();
    expect(state(adapter).pending).toEqual([{ uid, eventId: `1:${uid}` }]);
    const restarted = make();
    await restarted.connect();
    await restarted.tick();
    expect(state(restarted).pending).toEqual([]);
    expect(plane.events).toHaveLength(1);
    expect(plane.events[0]!.text).toBe('hello after restart');
  });

  // 【補足】再起動後のポリシーで送信者が許可されなくなった場合、pending の占有は再投入せずに破棄し、
  // その理由（current sender policy で拒否）をログに出すこと。
  // `(adapter as unknown as {...}).log = log` は private フィールドを差し替えるためのテスト用の型キャスト。
  it('drops an in-flight claim whose sender the restarted policy no longer allows, without resubmitting', async () => {
    const log = vi.fn();
    const adapter = make();
    (adapter as unknown as { log: (line: string) => void }).log = log;
    await adapter.connect();
    plane.failSubmits = 1;
    append(raw('gone', 'still pending'));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(1);
    expect(plane.submitAttempts).toBe(1);
    await adapter.disconnect();
    // The allowlist no longer covers the sender when the adapter restarts.
    //
    // 日本語
    // 再起動時には、許可リストがもうその送信者を含んでいない。
    const restarted = make({ allowedUsers: [] });
    (restarted as unknown as { log: (line: string) => void }).log = log;
    await restarted.connect();
    await restarted.tick();
    await restarted.tick();
    expect(state(restarted).pending).toEqual([]);
    // The event was never resubmitted: one attempt at first sight, none
    // after the policy dropped the claim.
    //
    // 日本語
    // イベントは再投入されていない: 最初に見たときの 1 回だけで、ポリシーが占有を破棄した後は 0 回。
    expect(plane.submitAttempts).toBe(1);
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'refused by the current sender policy',
    );
  });

  // 【補足】状態ロックを別の所有者に奪われた（lockCompromised）後は、ポーリングを止めて何も投入・占有しないこと。
  // 同じメールボックスを 2 つのプロセスが同時に処理すると、二重投入や台帳の上書きが起きるため。
  it('stops polling and stays silent when another owner takes the state lock', async () => {
    const adapter = make();
    await adapter.connect();
    expect(lockCompromised).toBeTypeOf('function');
    append(raw('lost', 'hello'));
    lockCompromised!();
    await adapter.tick();
    await adapter.tick();
    // Nothing is admitted or claimed after a compromise reaps the lock.
    //
    // 日本語
    // ロック喪失でロックが回収された後は、何も受理・占有されない。
    expect(plane.events).toHaveLength(0);
    expect(state(adapter).pending).toEqual([]);
    await adapter.disconnect();
  });

  // 【補足】tick の途中（制御プレーンの応答待ち）でロックを奪われた場合、応答後の台帳保存（store.save）も行わないこと。
  // 手順: submitInbound をゲートで止める → 止まったことを確認 → ロック喪失を発生 → ゲートを開ける → save が呼ばれないことを確認。
  it('stops persisting after the state lock is compromised (#17173 R6/R7 parity)', async () => {
    const adapter = make();
    await adapter.connect();
    const store = (
      adapter as unknown as { store: { save: (s: unknown) => void } }
    ).store;
    const saveSpy = vi.spyOn(store, 'save');
    // Park the tick inside submitInbound so its post-answer persist lands after
    // the compromise — the in-flight tick, not a shutdown drain, is the writer
    // the ownership guard must silence.
    //
    // 日本語
    // tick を submitInbound の中で待機させ、応答後の永続化がロック喪失の後に来るようにする —
    // 所有権ガードが黙らせるべき書き込み手は、シャットダウン時の後始末ではなく実行中の tick である。
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });
    let submitEntered!: () => void;
    const enteredSubmit = new Promise<void>((resolve) => {
      submitEntered = resolve;
    });
    const originalSubmit = plane.submitInbound.bind(plane);
    plane.submitInbound = async (event) => {
      submitEntered();
      await submitGate;
      return originalSubmit(event);
    };
    append(raw('m1', 'hello'));
    const ticking = adapter.tick();
    // The email tick polls the mailbox before it submits; wait until it is
    // actually parked inside submitInbound, not merely started.
    //
    // 日本語
    // メールの tick は投入の前にメールボックスをポーリングする。単に開始しただけでなく、
    // 実際に submitInbound の中で待機しているところまで待つ。
    await enteredSubmit;
    saveSpy.mockClear();
    lockCompromised!(); // a second owner won the mailbox mid-tick （2 つ目の所有者が tick の途中でメールボックスを獲得した）
    releaseSubmit();
    await ticking;
    expect(saveSpy).not.toHaveBeenCalled();
    await adapter.disconnect();
  });

  // 【補足】メールボックスの UIDVALIDITY が変わる（世代 2 になる）と再登録（register）が必要になる。
  // その再登録が 1 回失敗しても、次のポーリングで再登録をやり直し、新世代のメールを取りこぼさないこと。
  it('re-drives a failed re-register on the next poll, never skipping new mail', async () => {
    const adapter = make();
    await adapter.connect();
    append(raw('before', 'epoch one'));
    await adapter.tick();
    expect(plane.events).toHaveLength(1);
    // The mailbox re-keys, and the generation-2 registration dies on the
    // wire once. The next polls must re-register, not let the new epoch's
    // mail hit an unregistered generation.
    //
    // 日本語
    // メールボックスのキーが変わり（epoch 1 → 2）、世代 2 の登録が通信上で 1 回失敗する。
    // 以後のポーリングは再登録をしなければならず、新しい世代のメールを未登録の世代へ送ってはならない。
    plane.failRegisters = 1;
    box.epoch = 2n;
    box.messages.clear();
    box.next = 1;
    await expect(adapter.tick()).rejects.toThrow();
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 2 },
    ]);
    append(raw('after', 'epoch two mail'));
    await adapter.tick();
    await adapter.tick();
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 2 },
      { accountGeneration: 2 },
    ]);
    expect(plane.events.at(-1)).toMatchObject({
      accountGeneration: 2,
      text: 'epoch two mail',
    });
  });

  // 【補足】制御プレーンが世代の登録を忘れていた（409 channel_generation_unregistered）場合、
  // メールは pending に残したまま、次のポーリングで再登録してから再投入すること。
  it('re-registers when the control plane forgot the generation, keeping the mail', async () => {
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [
      { status: 409, code: 'channel_generation_unregistered' },
    ];
    append(raw('waiting', 'register forgot'));
    await adapter.tick();
    // The event stays claimed, and the lost registration — not the
    // message — is what the next poll re-drives.
    //
    // 日本語
    // イベントは占有されたまま残り、次のポーリングが再実行するのはメッセージではなく失われた登録のほうである。
    expect(state(adapter).pending).toHaveLength(1);
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
    await adapter.tick();
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 1 },
    ]);
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events.at(-1)).toMatchObject({ text: 'register forgot' });
  });

  // 【補足】制御プレーンが「切断済み」（409 channel_disconnected）と応答した場合も、登録の問題として扱い再登録すること。
  // ログには「応答なし（did not answer）」ではなく「拒否された（was refused）」と出ることも確認する。
  it('re-registers when the control plane reports disconnected, keeping the mail (R3-3)', async () => {
    // A disconnect answer is the poll-level registration claim too: an
    // unfenced disconnect flipped the instance under the live adapter, and
    // only register heals `connected` — dropping the mail as a per-message
    // deterministic refusal would advance lastUid with nothing left to
    // re-drive, losing every further inbound until a process restart.
    //
    // 日本語
    // 切断（disconnect）の応答も、ポーリング単位の登録問題の申し立てである: フェンスされていない切断が
    // 稼働中のアダプターの下でインスタンスの状態を切り替えたのであり、`connected` を回復できるのは register だけ。
    // これをメッセージ単位の決定的拒否として破棄すると、再実行するものが何も残らないまま lastUid が進み、
    // プロセスを再起動するまで以後のすべての受信を失ってしまう。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    plane.submitErrors = [{ status: 409, code: 'channel_disconnected' }];
    append(raw('waiting', 'disconnect flip'));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(1);
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
    await adapter.tick();
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 1 },
    ]);
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events.at(-1)).toMatchObject({ text: 'disconnect flip' });
    // The control plane answered, deterministically: the log says
    // "refused", never "did not answer".
    //
    // 日本語
    // 制御プレーンは決定的に応答した: ログは "did not answer" ではなく "refused" と書く。
    expect(lines.some((line) => line.includes('did not answer'))).toBe(false);
    expect(lines.some((line) => line.includes('was refused'))).toBe(true);
  });

  // 【補足】拒否された（切断中の）イベントの元メールが、その後プロバイダー側で削除（expunge）されても、
  // メモリ上に保持したイベントから再投入できること（メールボックスから組み立て直せなくても失わない）。
  it('keeps a refused event the provider later expunges (R3-3)', async () => {
    // The refusal branch's pendingEvents.set is the only thing standing
    // between this mail and a provider expunge during the disconnect:
    // without it the re-drive rebuilds from the platform copy, finds the
    // message gone, and drops the claim the branch exists to keep.
    //
    // 日本語
    // 拒否時の分岐にある pendingEvents.set だけが、切断中にプロバイダーが expunge したこのメールを守っている:
    // それが無いと再実行はプラットフォームのコピーから組み立て直そうとしてメッセージが無いことに気づき、
    // この分岐が守るために存在する占有を破棄してしまう。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    plane.submitErrors = [{ status: 409, code: 'channel_disconnected' }];
    const uid = append(raw('waiting', 'expunge me'));
    await adapter.tick();
    box.messages.delete(uid);
    await adapter.tick();
    expect(plane.events.at(-1)).toMatchObject({ text: 'expunge me' });
    expect(
      lines.some((line) => line.includes('can no longer be rebuilt')),
    ).toBe(false);
  });

  // 【補足】ポーリング単位の拒否（登録リセット）が 1 回起きたら、その tick では残りの pending を再投入しないこと。
  // どうせ全部拒否されるので、1 件ごとに拒否と再試行待ちを繰り返すのは無駄なため。
  it('stops re-driving the pending backlog once a refusal resets registration (R3-3)', async () => {
    // The first poll-level refusal already proves no later submit this
    // tick can converge: the rest of the backlog waits for the next
    // poll's re-register instead of each eating a refused submit plus a
    // retry delay.
    //
    // 日本語
    // ポーリング単位の最初の拒否だけで、この tick の後続の投入が収束しえないことは既に証明されている:
    // 残りのバックログは、それぞれが拒否された投入と再試行の待ち時間を消費するのではなく、
    // 次のポーリングの再登録を待つ。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [
      { status: 409, code: 'channel_disconnected' },
      { status: 409, code: 'channel_disconnected' },
      { status: 409, code: 'channel_disconnected' },
    ];
    append(raw('one', 'first'));
    await adapter.tick();
    // The backlog's second entry arrives on the next poll: the admit
    // loop stopped with the first refusal, so it is searched again.
    //
    // 日本語
    // バックログの 2 件目は次のポーリングで届く: 受理ループは最初の拒否で止まったので、もう一度検索される。
    append(raw('two', 'second'));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(2);
    expect(plane.submitAttempts).toBe(3);
    plane.submitErrors = [{ status: 409, code: 'channel_disconnected' }];
    const before = plane.submitAttempts;
    await adapter.tick();
    expect(plane.submitAttempts - before).toBe(1);
    expect(state(adapter).pending).toHaveLength(2);
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events).toHaveLength(2);
  });

  // 【補足】登録の問題ではない 409（世代が古い等）はメッセージ単位の決定的な拒否として、そのメールを破棄し、再登録もしないこと。
  it('drops a 409 that is not a registration refusal, visibly (R3-3)', async () => {
    // Any other 409 verdict — a stale generation, a route conflict — is
    // a deterministic per-message refusal: the mail is skipped, and no
    // re-register follows.
    //
    // 日本語
    // それ以外の 409 の判定 — 古い世代、ルートの競合 — はメッセージ単位の決定的な拒否である:
    // メールはスキップされ、再登録は行われない。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [{ status: 409, code: 'channel_generation_stale' }];
    append(raw('waiting', 'stale generation'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
    expect(plane.events).toEqual([]);
  });

  // 【補足】投入時の 404（ワークスペースが無い等）はメッセージ単位の判定として、その 1 通だけ破棄し、
  // 後続のメールは同じポーリングで流れること（メールボックス全体を止めない）。
  it('drops a per-message 404 that is not a registration refusal, never freezing the mailbox (R3-1)', async () => {
    // A 404 on submit can name a route session or workspace gone under a
    // live, connected instance — a per-message verdict, not a poll-level
    // registration claim. Treating it as one keeps the poison claim
    // pending and re-registers every poll, and the dead-tick guard then
    // freezes every later claim behind it.
    //
    // 日本語
    // 投入時の 404 は、接続中の稼働インスタンスの下でルートのセッションやワークスペースが消えたことを示しうる —
    // これはメッセージ単位の判定であって、ポーリング単位の登録問題の申し立てではない。登録問題として扱うと、
    // 毒メッセージの占有が pending のまま残って毎回のポーリングで再登録し、さらに無進捗 tick のガードが
    // その後ろのすべての占有を凍結してしまう。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [{ status: 404, code: 'workspace_not_found' }];
    append(raw('one', 'first'));
    append(raw('two', 'second'));
    await adapter.tick();
    await adapter.tick();
    // The poison message is dropped visibly, the mail behind it flows in
    // the same poll, and no re-register is ever armed.
    //
    // 日本語
    // 毒メッセージは目に見える形で破棄され、その後ろのメールは同じポーリングで流れ込み、再登録は一度も準備されない。
    expect(plane.events.map((event) => event.text)).toEqual(['second']);
    expect(state(adapter).pending).toEqual([]);
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
  });

  // 【補足】インスタンス単位の拒否（ワークスペースの結び付けが壊れている）が続くとき、
  // 「初回だけは毒メッセージとして破棄する」という犠牲を 1 つのエピソードにつき 1 回に抑えること。
  // 間に別のメール（既存スレッドへの返信）の受理が挟まっても、連続回数（instanceRefusals）をリセットしない。
  it('bounds the workspace refusal sacrifice per episode, never re-granted by an interleaved admission (R10-1)', async () => {
    // The streak counts CONSECUTIVE instance-scoped verdicts, but the
    // reply-driven traffic of a real mailbox interleaves fresh
    // admissions between the refusals: an already-bound thread's reply
    // resolves its workspace through the existing binding row, so it
    // admits while the binding a new route meets stays broken. If each
    // such admission zeroed the streak, the consecutive pair the stall
    // needs would never form and every refusal would drop as a first
    // occurrence — destroying one message per interleave, unbounded,
    // while the stall that exists to bound it never arms. The lift
    // waits for the held claim's own fresh admission, the one answer
    // that proves the binding itself answers again.
    //
    // 日本語
    // 連続回数は「連続した」インスタンス単位の判定を数えるが、実際のメールボックスの返信主体のトラフィックでは
    // 拒否の合間に新規の受理が挟まる: 既に結び付けられたスレッドへの返信は既存の結び付け行を通じてワークスペースを
    // 解決するので受理されるが、新しいルートが出会う結び付けは壊れたままである。そのような受理のたびに連続回数を
    // ゼロにすると、停止（stall）に必要な連続 2 回が決して成立せず、すべての拒否が「初回」として破棄される —
    // 挟まるたびに 1 通ずつ、際限なくメッセージを失い、それを抑えるために存在する停止が決して発動しない。
    // 解除は、保持中の占有自身の新たな受理 — 結び付けそのものが再び応答することを証明する唯一の応答 — を待つ。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    const submit = plane.submitInbound.bind(plane);
    // refuse (a new route meets the broken binding) -> admit fresh (a
    // bound thread's reply short-circuits the resolution) -> refuse.
    //
    // 日本語
    // 拒否（新しいルートが壊れた結び付けに出会う）→ 新規受理（結び付け済みスレッドの返信が解決を省略する）→ 拒否。
    const script: Array<{ status: number; code: string } | undefined> = [
      { status: 404, code: 'workspace_not_found' },
      undefined,
      { status: 404, code: 'workspace_not_found' },
    ];
    plane.submitInbound = async (event: ManagedInboundEvent) => {
      const failure = script.shift();
      if (failure) {
        plane.submitAttempts += 1;
        throw Object.assign(new Error(`HTTP ${failure.status}`), {
          status: failure.status,
          code: failure.code,
        });
      }
      return submit(event);
    };
    append(raw('one', 'first'));
    append(raw('two', 'bound-thread reply'));
    const held = append(raw('three', 'third'));
    await adapter.tick();
    // The first refusal dropped as the poison message it may be (R3-1);
    // the interleaved fresh admission re-grants nothing, so the second
    // refusal is the consecutive pair that holds its claim and arms the
    // stall — never a second first-occurrence drop.
    //
    // 日本語
    // 最初の拒否は、毒メッセージかもしれないものとして破棄された（R3-1）。間に挟まった新規受理は何も再付与しないので、
    // 2 回目の拒否が「連続 2 回」となって占有を保持し停止を発動する — 2 回目の「初回扱いの破棄」には決してならない。
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    expect(
      lines.filter((line) => line.includes('the message is skipped')),
    ).toHaveLength(1);
    expect(lines.some((line) => line.includes('stopped admitting'))).toBe(true);
    expect(plane.events.map((event) => event.text)).toEqual([
      'bound-thread reply',
    ]);
  });

  // 【補足】workspace_not_found（インスタンス単位の拒否）が連続したら、全メールを破棄するのではなく受理を停止（stall）すること。
  // 流れ: 1 通目は破棄 → 2 通目で停止し占有を保持（held: true）→ 停止中はポーリングごとに保持中の 1 件だけ再試行（プローブ）
  // → 結び付けが回復したら保持中の占有と後続メールが同じポーリングで流れ込み、連続回数は 0 に戻る。
  // 停止のログには対処方法（--workspace オプション）が含まれることも確認する。
  it('stalls admission on consecutive workspace_not_found refusals instead of dropping every message (R5-1)', async () => {
    // workspace_not_found is instance-scoped: every determinant of the
    // verdict comes from the channel instance row, so each inbound meets
    // it identically and no retry heals it. Dropping each as an
    // independent poison claim destroys the whole inbound flow behind
    // one routine log line while the channel keeps reporting connected.
    // The first drop stays (R3-1); the second consecutive verdict holds
    // its claim and stalls the search, so the mail stays re-searchable
    // until the binding answers again.
    //
    // 日本語
    // workspace_not_found はインスタンス単位: 判定の決定要因はすべてチャンネルインスタンスの行から来るので、
    // どの受信メールも同じようにこれに遭遇し、再試行しても治らない。それぞれを独立した毒メッセージとして破棄すると、
    // チャンネルが接続中と報告し続ける裏で、ありふれたログ 1 行を残して受信の流れ全体を失ってしまう。
    // 最初の破棄はそのまま（R3-1）。連続 2 回目の判定は占有を保持して検索を止めるので、
    // 結び付けが再び応答するまでメールは再検索可能なまま残る。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    const submit = plane.submitInbound.bind(plane);
    plane.submitInbound = async () => {
      plane.submitAttempts += 1;
      throw Object.assign(new Error('HTTP 404'), {
        status: 404,
        code: 'workspace_not_found',
      });
    };
    append(raw('one', 'first'));
    const held = append(raw('two', 'second'));
    append(raw('three', 'third'));
    await adapter.tick();
    // The first poison claim dropped (R3-1); the second tripped the
    // stall and is held, so the search stopped at it and the mail behind
    // it was never admitted.
    //
    // 日本語
    // 最初の毒メッセージの占有は破棄された（R3-1）。2 件目が停止を発動して保持されたので、検索はそこで止まり、
    // その後ろのメールは受理されなかった。
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    expect(state(adapter).lastUid).toBe(held);
    expect(plane.events).toEqual([]);
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
    append(raw('four', 'fourth'));
    await adapter.tick();
    // One probe re-drive per poll, and the mail that arrived under the
    // stall is never admitted to its destruction.
    //
    // 日本語
    // ポーリングごとにプローブの再実行は 1 回で、停止中に届いたメールが受理されて失われることはない。
    expect(plane.submitAttempts).toBe(3);
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    expect(state(adapter).lastUid).toBe(held);
    expect(plane.events).toEqual([]);
    const stalled = lines.filter((line) => line.includes('stopped admitting'));
    expect(stalled).toHaveLength(1);
    expect(stalled[0]).toContain('--workspace');
    expect(lines.join('\n')).toContain('the message is skipped');
    expect(state(adapter).instanceRefusals).toBeGreaterThan(1);
    // The binding answers again: the held claim converges and the
    // mailbox behind it flows in the same poll, no restart.
    //
    // 日本語
    // 結び付けが再び応答する: 保持中の占有が収束し、その後ろのメールボックスも同じポーリングで流れ込む。再起動は不要。
    plane.submitInbound = submit;
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events.map((event) => event.text)).toEqual([
      'second',
      'third',
      'fourth',
    ]);
    // The held claim's fresh admission proves the binding: the streak
    // resets, so the next episode starts clean.
    //
    // 日本語
    // 保持中の占有自身の新規受理が結び付けの回復を証明する: 連続回数はリセットされ、次のエピソードはまっさらな状態で始まる。
    expect(state(adapter).instanceRefusals).toBe(0);
  });

  // 【補足】workspace_forbidden（403）と workspace_unavailable（409）も workspace_not_found と同じく
  // インスタンス単位の拒否として、同じ「上限付きの停止」で扱うこと。
  it.each([
    { status: 403, code: 'workspace_forbidden' },
    { status: 409, code: 'workspace_unavailable' },
  ])(
    'stalls admission on consecutive $code refusals instead of dropping every message (R6-1)',
    async ({ status, code }) => {
      // workspace_forbidden (the actor demoted past create) and
      // workspace_unavailable (the bound workspace no longer ACTIVE) are
      // instance-scoped like workspace_not_found: every determinant of
      // the verdict comes from the channel instance row, so each inbound
      // meets it identically and no retry heals it. They take the same
      // bounded stall — the first drop stays (R3-1), the second
      // consecutive verdict holds its claim — not an unbounded
      // first-occurrence drop destroying every new-thread message behind
      // one routine log line while the channel reports connected.
      //
      // 日本語
      // workspace_forbidden（アクターの権限が作成可能な範囲より下に降格された）と workspace_unavailable
      // （結び付けられたワークスペースがもう ACTIVE でない）は workspace_not_found と同様にインスタンス単位:
      // 判定の決定要因はすべてチャンネルインスタンスの行から来るので、どの受信メールも同じようにこれに遭遇し、
      // 再試行しても治らない。同じ上限付きの停止を適用する — 最初の破棄はそのまま（R3-1）、連続 2 回目は占有を保持する —
      // チャンネルが接続中と報告する裏で、新規スレッドのメッセージをすべて失う際限のない「初回扱いの破棄」にはしない。
      const lines: string[] = [];
      const adapter = make({}, { log: (line: string) => lines.push(line) });
      await adapter.connect();
      plane.submitInbound = async () => {
        plane.submitAttempts += 1;
        throw Object.assign(new Error(`HTTP ${status}`), { status, code });
      };
      append(raw('one', 'first'));
      const held = append(raw('two', 'second'));
      append(raw('three', 'third'));
      await adapter.tick();
      // The first poison claim dropped (R3-1); the second tripped the
      // stall and is held, so the third was never admitted.
      //
      // 日本語
      // 最初の毒メッセージの占有は破棄された（R3-1）。2 件目が停止を発動して保持されたので、3 件目は受理されなかった。
      expect(state(adapter).pending).toEqual([
        { uid: held, eventId: `1:${held}`, held: true },
      ]);
      expect(state(adapter).lastUid).toBe(held);
      expect(plane.events).toEqual([]);
      append(raw('four', 'fourth'));
      await adapter.tick();
      // The stall gates the search: mail arriving under it is never
      // admitted to its destruction either.
      //
      // 日本語
      // 停止は検索をせき止める: 停止中に届いたメールも、受理されて失われることはない。
      expect(state(adapter).pending).toEqual([
        { uid: held, eventId: `1:${held}`, held: true },
      ]);
      expect(state(adapter).lastUid).toBe(held);
      expect(plane.events).toEqual([]);
      expect(
        lines.filter((line) => line.includes('stopped admitting')),
      ).toHaveLength(1);
    },
  );

  // 【補足】停止中は、ポーリングごとに保持中の占有 1 件だけを再試行（プローブ）すること。
  // その後ろの pending まで再投入しても、同じ tick 内では判定が変わらないので無駄に時間を使うだけ。
  it('re-probes one held claim per poll while the workspace stall holds (R5-1)', async () => {
    // The held claim's re-drive is the probe that lifts the stall, and
    // one probe per poll is enough: the verdict cannot change within a
    // tick, so re-driving the entries behind it would only spend a
    // refused submit plus the retry delay each, stretching the tick
    // toward the claim lease.
    //
    // 日本語
    // 保持中の占有の再実行こそが停止を解除するプローブであり、ポーリングごとに 1 回で十分:
    // 判定は tick の中では変わりえないので、その後ろのエントリーまで再実行しても、それぞれが拒否された投入と
    // 再試行の待ち時間を消費するだけで、tick を占有のリース期限（claim lease）に近づけてしまう。
    const adapter = make();
    await adapter.connect();
    plane.failSubmits = 3;
    append(raw('a', 'lost a'));
    append(raw('b', 'lost b'));
    append(raw('c', 'lost c'));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(3);
    const submit = plane.submitInbound.bind(plane);
    plane.submitInbound = async () => {
      plane.submitAttempts += 1;
      throw Object.assign(new Error('HTTP 404'), {
        status: 404,
        code: 'workspace_not_found',
      });
    };
    await adapter.tick();
    // The first verdict dropped the oldest claim as the poison message
    // it may be (R3-1); the second held its claim and stalled the
    // search, leaving the third entry behind them.
    //
    // 日本語
    // 最初の判定は最古の占有を、毒メッセージかもしれないものとして破棄した（R3-1）。2 回目は占有を保持して検索を止め、
    // 3 件目のエントリーはその後ろに残っている。
    expect(state(adapter).pending.map((entry) => entry.uid)).toEqual([2, 3]);
    const before = plane.submitAttempts;
    await adapter.tick();
    expect(plane.submitAttempts - before).toBe(1);
    expect(state(adapter).pending.map((entry) => entry.uid)).toEqual([2, 3]);
    // The binding answers again: the probe converges, the stall lifts,
    // and the rest of the backlog re-drives in the same poll. A held
    // claim can never converge as a replay — it was held because the
    // server left no admitted row behind — so the recovery converges on
    // fresh admissions: the first tick's lost-answer admits are cleared,
    // or the lift meets a replayed 200, which proves nothing about the
    // binding (R8-1).
    //
    // 日本語
    // 結び付けが再び応答する: プローブが収束し、停止が解除され、残りのバックログも同じポーリングで再実行される。
    // 保持中の占有はリプレイ（replayed）としては決して収束しえない — サーバーが受理済みの行を残さなかったから保持されたのだ —
    // ので、回復は新規受理として収束する: 最初の tick の「応答消失」による受理記録は消去しておく。
    // さもないと解除処理がリプレイの 200 に出会うが、それは結び付けについて何も証明しない（R8-1）。
    plane.admitted.clear();
    plane.submitInbound = submit;
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.admitted.size).toBe(2);
  });

  // 【補足】リプレイ（replayed: 既に受理済みのイベントへの冪等な応答）の 200 では、拒否の連続回数をリセットしないこと。
  // シナリオ（submitInbound の応答を script で順に制御）:
  // 1. 1 回目の tick: X は拒否で破棄（初回の犠牲）、M は受理されたが応答消失（pending に残る）、H は連続 2 回目の拒否で保持
  // 2. 2 回目の tick: H のプローブがメッセージ単位の拒否（409 route_conflict）で破棄 → 保持が無くなり停止解除。M はリプレイで収束
  // 3. 新着 N: 結び付けはまだ壊れている。連続回数が残っているので N は破棄されず保持される（リプレイでリセットしていたら破棄されてしまう）
  // 4. 結び付け回復: N の新規受理で停止が解除される
  it('never resets the refusal streak on a replayed answer (R8-1)', async () => {
    // A replayed 200 is the server's idempotent answer to a claim it
    // already admitted: the existing binding row short-circuits the
    // workspace resolution, so the answer proves nothing about the
    // refusal's cause. Resetting the streak on it re-grants the
    // episode's sacrifice with the binding still broken, and the next
    // fresh submit's refusal falls to the first-occurrence drop —
    // destroying the mail the stall kept re-searchable. Held claims
    // probe first (R9-1), so a replay reaches the probe only once
    // nothing is held: the held claim's drop on a per-message verdict
    // lifts the stall — nothing remains to probe with — and leaves the
    // replayable claim behind it.
    //
    // 日本語
    // リプレイの 200 は、サーバーが既に受理した占有に対する冪等な応答である: 既存の結び付け行がワークスペースの解決を
    // 省略するので、その応答は拒否の原因について何も証明しない。これで連続回数をリセットすると、結び付けが壊れたまま
    // エピソードの犠牲を再付与することになり、次の新規投入の拒否が「初回扱いの破棄」に落ちる — 停止が再検索可能に
    // 保っていたメールを失ってしまう。保持中の占有が先にプローブする（R9-1）ので、リプレイがプローブに届くのは何も
    // 保持されていないときだけ: 保持中の占有がメッセージ単位の判定で破棄されると停止が解除され — プローブに使うものが
    // 何も残らない — その後ろにリプレイ可能な占有が残る。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    append(raw('x', 'first occurrence'));
    const lost = append(raw('m', 'lost answer'));
    const held = append(raw('h', 'held'));
    // One tick builds pending = [M, H]: the first refusal drops its
    // claim as the poison message it may be (R3-1), M is admitted
    // server-side but its answer is lost, and H's refusal — the second
    // consecutive — is held with the stall armed.
    //
    // 日本語
    // 1 回の tick で pending = [M, H] を作る: 最初の拒否は毒メッセージかもしれないものとしてその占有を破棄し（R3-1）、
    // M はサーバー側で受理されたが応答が失われ、H の拒否 — 連続 2 回目 — は停止を発動して保持される。
    const submit = plane.submitInbound.bind(plane);
    const script: Array<(event: ManagedInboundEvent) => never> = [
      () => {
        throw Object.assign(new Error('HTTP 404'), {
          status: 404,
          code: 'workspace_not_found',
        });
      },
      (event) => {
        const key = `${event.accountGeneration}:${event.platformEventId}`;
        plane.admitted.set(key, `chin-${key}`);
        plane.events.push(event);
        throw new Error('answer lost');
      },
      () => {
        throw Object.assign(new Error('HTTP 404'), {
          status: 404,
          code: 'workspace_not_found',
        });
      },
      // The held claim's probe meets a per-message verdict and drops:
      // only the replayable claim remains, and the stall lifts with
      // nothing held.
      //
      // 日本語
      // 保持中の占有のプローブがメッセージ単位の判定に出会って破棄される: リプレイ可能な占有だけが残り、
      // 何も保持されないまま停止が解除される。
      () => {
        throw Object.assign(new Error('HTTP 409'), {
          status: 409,
          code: 'channel_route_conflict',
        });
      },
    ];
    plane.submitInbound = async (event) => {
      const step = script.shift();
      if (step) {
        plane.submitAttempts += 1;
        return step(event);
      }
      // The binding stays broken for a fresh submit; a claim the server
      // already admitted replays.
      //
      // 日本語
      // 新規投入に対しては結び付けは壊れたまま。サーバーが既に受理した占有はリプレイになる。
      const key = `${event.accountGeneration}:${event.platformEventId}`;
      if (plane.admitted.has(key)) return submit(event);
      plane.submitAttempts += 1;
      throw Object.assign(new Error('HTTP 404'), {
        status: 404,
        code: 'workspace_not_found',
      });
    };
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: lost, eventId: `1:${lost}` },
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    // The sacrifice's first-occurrence drop is the one expected skip.
    //
    // 日本語
    // 犠牲となった「初回扱いの破棄」が、想定される唯一のスキップ。
    expect(
      lines.filter((line) => line.includes('the message is skipped')),
    ).toHaveLength(1);
    // The held claim's probe drops on the per-message verdict: with
    // nothing held the stall lifts — the drop is no proof the binding
    // answers — and the replayable claim behind it settles within the
    // same poll. The lift is the drop's own; the replay that settles M
    // proves nothing, so the streak stands.
    //
    // 日本語
    // 保持中の占有のプローブはメッセージ単位の判定で破棄される: 何も保持されなくなるので停止は解除され —
    // この破棄は結び付けが応答する証明ではない — その後ろのリプレイ可能な占有は同じポーリングで決着する。
    // 解除は破棄そのものによるもの。M を決着させたリプレイは何も証明しないので、連続回数はそのまま残る。
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(
      lines.filter((line) => line.includes('the message is skipped')),
    ).toHaveLength(2);
    expect(lines.filter((line) => line.includes('resumed'))).toHaveLength(1);
    // The binding still refuses fresh submits. Had the replay zeroed the
    // streak, this refusal would fall to the first-occurrence drop and
    // destroy the mail; the preserved streak re-holds it instead.
    //
    // 日本語
    // 結び付けは依然として新規投入を拒否する。もしリプレイが連続回数をゼロにしていたら、この拒否は「初回扱いの破棄」に
    // 落ちてメールを失っていた。保持されている連続回数のおかげで、代わりにそれを再び保持する。
    const behind = append(raw('n', 'new mail behind the stall'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: behind, eventId: `1:${behind}`, held: true },
    ]);
    expect(
      lines.filter((line) => line.includes('the message is skipped')),
    ).toHaveLength(2);
    // The binding answers again: the held claim's fresh admission is the
    // one proof that lifts the stall.
    //
    // 日本語
    // 結び付けが再び応答する: 保持中の占有自身の新規受理こそが、停止を解除する唯一の証明である。
    plane.submitInbound = submit;
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events.map((event) => event.text)).toEqual([
      'lost answer',
      'new mail behind the stall',
    ]);
    expect(lines.some((line) => line.includes('resumed'))).toBe(true);
  });

  // 【補足】停止中のプローブは、pending の先頭ではなく保持中（held）の占有から行うこと。
  // 保持中の占有は常に pending の末尾にあるので、先頭から順に試すと、応答が返らない古い占有が邪魔をして
  // 保持中の占有が一度も試されず、停止が永遠に解除されない（pending は永続化されるので再起動しても続く）。
  it('probes the held claim first, so a stuck earlier claim cannot shadow the stall lift (R9-1)', async () => {
    // The stall's one probe per poll lifts only inside submit() on a
    // fresh admission, and the held claim is always the LAST entry of
    // pending — pushed by the admit that armed the stall, behind every
    // earlier in-flight claim. Probing in push order submits the
    // earliest claim and returns on the still-armed stall, so an
    // earlier claim whose answer never comes shadows the probe: the
    // held claim is never submitted, the stall never lifts, and inbound
    // mail wedges behind it, across restarts (pending is persisted).
    //
    // 日本語
    // 停止の「ポーリングごとに 1 回のプローブ」は、submit() の中で新規受理があったときにだけ解除する。そして保持中の占有は
    // 常に pending の「最後」のエントリーである — 停止を発動した受理処理が、それより前のすべての処理中占有の後ろに追加したもの。
    // 追加順にプローブすると最も古い占有を投入し、停止がまだ有効なので戻ってしまう。そのため応答が決して来ない古い占有が
    // プローブの影になる: 保持中の占有は投入されず、停止は解除されず、受信メールはその後ろで詰まる。
    // pending は永続化されるので、再起動をまたいでも続く。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    const stuck = append(raw('a', 'stuck behind'));
    const sacrifice = append(raw('b', 'first occurrence'));
    const held = append(raw('c', 'held mail'));
    // One tick builds pending = [A, H]: A's submit answer is lost (no
    // verdict — the claim stays pending), B's refusal drops as the
    // poison message it may be (R3-1), and H's — the second consecutive
    // instance-scoped refusal — is held with the stall armed.
    //
    // 日本語
    // 1 回の tick で pending = [A, H] を作る: A の投入の応答は失われ（判定なし — 占有は pending に残る）、
    // B の拒否は毒メッセージかもしれないものとして破棄され（R3-1）、H の拒否 — インスタンス単位の連続 2 回目 — は
    // 停止を発動して保持される。
    const submit = plane.submitInbound.bind(plane);
    const script: Record<string, Array<() => never>> = {
      [`1:${stuck}`]: [
        () => {
          throw new Error('answer lost');
        },
        () => {
          throw Object.assign(new Error('HTTP 400'), { status: 400 });
        },
      ],
      [`1:${sacrifice}`]: [
        () => {
          throw Object.assign(new Error('HTTP 404'), {
            status: 404,
            code: 'workspace_not_found',
          });
        },
      ],
      [`1:${held}`]: [
        () => {
          throw Object.assign(new Error('HTTP 404'), {
            status: 404,
            code: 'workspace_not_found',
          });
        },
      ],
    };
    plane.submitInbound = async (event) => {
      const step = script[event.platformEventId]?.shift();
      if (step) {
        plane.submitAttempts += 1;
        return step();
      }
      return submit(event);
    };
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: stuck, eventId: `1:${stuck}` },
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    // The stuck claim's re-drive fails again — a per-message verdict
    // this time — while the held claim's submit now succeeds. The held
    // claim probes first: the stall lifts on its fresh admission, and
    // the stuck claim drops behind it instead of shadowing the probe.
    //
    // 日本語
    // 詰まった占有の再実行は再び失敗する — 今回はメッセージ単位の判定 — 一方、保持中の占有の投入は今度は成功する。
    // 保持中の占有が先にプローブするので、その新規受理で停止が解除され、詰まった占有はプローブの影になる代わりに
    // その後ろで破棄される。
    await adapter.tick();
    expect(lines.some((line) => line.includes('resumed'))).toBe(true);
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events.map((event) => event.text)).toEqual(['held mail']);
    // The search reopens behind the lifted stall.
    // 解除された停止の後ろで、検索が再開する。
    append(raw('d', 'after the lift'));
    await adapter.tick();
    expect(plane.events.map((event) => event.text)).toEqual([
      'held mail',
      'after the lift',
    ]);
  });

  // 【補足】メールボックスの世代（UIDVALIDITY）が変わったら、停止と連続回数をリセットして新しい世代を始めること。
  // 旧世代の保持中の占有は他の占有と一緒に破棄されるため、停止を残すとプローブするものが無いままメールボックスが詰まる。
  it('starts the workspace streak clean after a mailbox epoch change (R5-1)', async () => {
    // The epoch change drops the stall's held claim with the rest of the
    // old generation's in-flight set: a stall that kept gating the new
    // epoch's search would wedge the mailbox with nothing left to
    // re-probe it, so the streak starts clean with the new generation.
    //
    // 日本語
    // 世代の変更は、停止の保持中の占有を旧世代の他の処理中の占有と一緒に破棄する: 新しい世代の検索をせき止め続ける停止は、
    // 再プローブするものが何も残らないままメールボックスを詰まらせてしまうので、連続回数は新しい世代とともにまっさらな状態から始まる。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [
      { status: 404, code: 'workspace_not_found' },
      { status: 404, code: 'workspace_not_found' },
    ];
    append(raw('one', 'first'));
    append(raw('two', 'second'));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(1);
    expect(state(adapter).instanceRefusals).toBe(2);
    // The mailbox re-keys under the stall; the new epoch's mail must
    // meet a fresh streak, not the old one's gate.
    //
    // 日本語
    // 停止中にメールボックスのキーが変わる。新しい世代のメールは、古い世代のゲートではなく新しい連続回数に出会わなければならない。
    box.epoch = 2n;
    box.messages.clear();
    box.next = 1;
    await adapter.tick();
    expect(state(adapter)).toMatchObject({
      uidValidity: '2',
      pending: [],
      instanceRefusals: 0,
    });
    const uid = append(raw('three', 'new epoch'));
    await adapter.tick();
    expect(plane.events.at(-1)).toMatchObject({
      accountGeneration: 2,
      platformEventId: `2:${uid}`,
    });
  });

  // 【補足】保持中の占有がメッセージ単位の判定（インスタンス単位ではない拒否）で破棄されたら、検索を再開すること。
  // ゲートは「実際に占有を保持している間」だけ有効。連続回数は上限を超えたまま残る。
  it('reopens the search once a stalled claim drops on a per-message verdict (R7-1)', async () => {
    // The stall's held claim can still meet a deterministic verdict that
    // is not instance-scoped — a route conflict, a failing body — and
    // drop. If the stall flag kept gating the search past that drop, no
    // claim would remain to probe with and the mailbox would wedge for
    // the rest of the process's life: the gate holds only while a claim
    // is actually held. The streak stays above the limit, so the next
    // instance-scoped refusal re-holds without an extra drop.
    //
    // 日本語
    // 停止の保持中の占有も、インスタンス単位ではない決定的な判定 — ルートの競合、本文の不備 — に出会って破棄されることがある。
    // その破棄の後も停止フラグが検索をせき止め続けると、プローブに使う占有が何も残らず、プロセスが終わるまでメールボックスが
    // 詰まってしまう: ゲートは占有が実際に保持されている間だけ有効。連続回数は上限を超えたままなので、次のインスタンス単位の拒否は
    // 追加の破棄なしに再び保持する。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [
      { status: 404, code: 'workspace_not_found' },
      { status: 404, code: 'workspace_not_found' },
    ];
    append(raw('one', 'first'));
    const held = append(raw('two', 'second'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    // The held claim's re-drive meets a per-message verdict and drops.
    // 保持中の占有の再実行がメッセージ単位の判定に出会って破棄される。
    plane.submitErrors = [{ status: 409, code: 'channel_route_conflict' }];
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    // With nothing held the search reopens: the next mail is admitted.
    // 何も保持されていないので検索が再開する: 次のメールは受理される。
    const fifth = append(raw('five', 'fifth'));
    await adapter.tick();
    expect(plane.events.map((event) => event.text)).toEqual(['fifth']);
    expect(state(adapter).lastUid).toBe(fifth);
  });

  // 【補足】保持中の占有がメッセージ単位の判定で破棄されたら停止を解除し、1 ポーリングで複数通を処理する通常のスループットに戻ること。
  // ただし連続回数は残るので、結び付けがまだ壊れていれば次のメールは（破棄ではなく）再び保持される。
  it('lifts the stall when the held claim drops on a per-message verdict, resuming full throughput', async () => {
    // The held claim is the stall's only probe: once a per-message
    // verdict drops it, nothing remains to probe with, and a flag kept
    // armed gates every later poll to a single admit — one mail per
    // minute at the default interval — while pinning every settled
    // event in the cache behind resubmitPending's stall return. The
    // refusal streak stands, so a still-broken binding re-holds the
    // next mail without a new sacrifice.
    //
    // 日本語
    // 保持中の占有は停止の唯一のプローブである: メッセージ単位の判定がそれを破棄したら、プローブに使うものは何も残らない。
    // それでもフラグを有効にしたままだと、以後のすべてのポーリングを 1 通の受理に制限し — 既定の間隔だと 1 分に 1 通 —
    // しかも決着済みのすべてのイベントを、resubmitPending の停止時の早期 return の陰でキャッシュに留め続けてしまう。
    // 拒否の連続回数は残るので、まだ壊れている結び付けは新たな犠牲なしに次のメールを再び保持する。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [
      { status: 404, code: 'workspace_not_found' },
      { status: 404, code: 'workspace_not_found' },
    ];
    append(raw('one', 'first'));
    const held = append(raw('two', 'second'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    // The held claim's re-drive meets a per-message verdict and drops.
    // 保持中の占有の再実行がメッセージ単位の判定に出会って破棄される。
    plane.submitErrors = [{ status: 409, code: 'channel_route_conflict' }];
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    // The mail behind the dropped claim flows in ONE poll, not one
    // message per poll.
    //
    // 日本語
    // 破棄された占有の後ろのメールは、1 ポーリングに 1 通ではなく、1 回のポーリングでまとめて流れ込む。
    append(raw('n1', 'one behind'));
    append(raw('n2', 'two behind'));
    append(raw('n3', 'three behind'));
    await adapter.tick();
    expect(plane.events.map((event) => event.text)).toEqual([
      'one behind',
      'two behind',
      'three behind',
    ]);
    // The refusal streak still stands: a still-broken binding re-holds
    // the next mail instead of dropping it as a first occurrence.
    //
    // 日本語
    // 拒否の連続回数は残っている: まだ壊れている結び付けは、次のメールを「初回扱い」で破棄するのではなく再び保持する。
    plane.submitErrors = [{ status: 404, code: 'workspace_not_found' }];
    const reheld = append(raw('n4', 're-held'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: reheld, eventId: `1:${reheld}`, held: true },
    ]);
    expect(plane.events).toHaveLength(3);
  });

  // 【補足】保持中の占有がリプレイ（応答消失後の再投入）で決着した場合も停止を解除し、イベントキャッシュ（pendingEvents）を空にすること。
  // リプレイは結び付けの回復の証明にはならないので連続回数は残る。
  it('lifts the stall when a replayed answer settles the held claim, draining the event cache', async () => {
    // The binding answers again but the fresh admission's own answer is
    // lost on the wire: the next poll's re-drive settles the held claim
    // as a REPLAY — no proof the binding answers, so the streak stands,
    // yet with nothing held the stall has no probe left and must lift,
    // or every later poll admits a single message and every settled
    // event stays in the cache.
    //
    // 日本語
    // 結び付けは再び応答するが、新規受理自身の応答が通信上で失われる: 次のポーリングの再実行は保持中の占有を「リプレイ」として
    // 決着させる — 結び付けが応答する証明ではないので連続回数は残る — が、何も保持されなくなれば停止にはプローブが残らないので
    // 解除しなければならない。さもないと以後のすべてのポーリングは 1 通しか受理せず、決着済みのすべてのイベントがキャッシュに残る。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [
      { status: 404, code: 'workspace_not_found' },
      { status: 404, code: 'workspace_not_found' },
    ];
    append(raw('one', 'first'));
    const held = append(raw('two', 'held'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    // The probe is admitted server-side, but the answer never arrives.
    // プローブはサーバー側で受理されるが、応答は決して届かない。
    plane.failSubmits = 1;
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(1);
    // The re-drive settles the claim as a replay: the stall lifts and
    // the settled event leaves the cache, but the streak stands.
    //
    // 日本語
    // 再実行が占有をリプレイとして決着させる: 停止は解除され、決着したイベントはキャッシュから消えるが、連続回数は残る。
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(state(adapter).instanceRefusals).toBe(2);
    expect(
      (adapter as unknown as { pendingEvents: Map<number, unknown> })
        .pendingEvents.size,
    ).toBe(0);
    // Full throughput resumes: the mail behind it flows in one poll.
    // 通常のスループットが再開する: その後ろのメールは 1 回のポーリングで流れ込む。
    append(raw('n1', 'one behind'));
    append(raw('n2', 'two behind'));
    append(raw('n3', 'three behind'));
    await adapter.tick();
    expect(plane.events.map((event) => event.text)).toEqual([
      'held',
      'one behind',
      'two behind',
      'three behind',
    ]);
    // A lost-answer cycle after the lift leaves nothing cached either.
    // 解除後の「応答消失」のサイクルでも、キャッシュには何も残らない。
    plane.failSubmits = 1;
    append(raw('n4', 'four behind'));
    await adapter.tick();
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(
      (adapter as unknown as { pendingEvents: Map<number, unknown> })
        .pendingEvents.size,
    ).toBe(0);
  });

  // 【補足】再起動後、永続化された held 目印から停止を復元しても、保持中の占有の元メールが既に無く（組み立て直せず）破棄された場合は、
  // 停止を解除して通常どおり受信を続けること。
  it('lifts the stall when the restarted held claim can no longer be rebuilt', async () => {
    // A restart re-arms the stall from the persisted held marker, but
    // the platform copy the re-drive rebuilds from can be gone: the
    // claim drops, and a flag kept armed would throttle the mailbox it
    // can no longer probe.
    //
    // 日本語
    // 再起動は永続化された held 目印から停止を再び有効にするが、再実行で組み立て直す元のプラットフォーム上のコピーが
    // 消えていることがある: その占有は破棄され、フラグを有効にしたままだと、もうプローブできないメールボックスを絞り続けてしまう。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [
      { status: 404, code: 'workspace_not_found' },
      { status: 404, code: 'workspace_not_found' },
    ];
    append(raw('one', 'first'));
    const held = append(raw('two', 'held'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    await adapter.disconnect();
    box.messages.delete(held);
    const restarted = make();
    await restarted.connect();
    await restarted.tick();
    expect(state(restarted).pending).toEqual([]);
    append(raw('n1', 'one behind'));
    append(raw('n2', 'two behind'));
    append(raw('n3', 'three behind'));
    await restarted.tick();
    expect(plane.events.map((event) => event.text)).toEqual([
      'one behind',
      'two behind',
      'three behind',
    ]);
  });

  // 【補足】停止で保持中の占有は、再起動をまたいでも「初回扱いの破棄」にせず保持し続けること（held 目印の永続化の効果）。
  // 再起動後も停止のログ（対処のヒント）が再出力され、結び付けが回復したら保持中のメールが受理される。
  it('keeps a stall-held claim across a restart instead of dropping it as a first occurrence (R7-2)', async () => {
    // The streak and the stall flag are in-memory, but the claim they
    // hold is persisted: an unmarked claim meets the restart with a
    // zeroed streak, falls to the first-occurrence drop, and the mail
    // the stall promised to keep is destroyed — one held message per
    // process start for as long as the refusal persists. The held
    // marker persists with the claim, so the restarted process re-holds
    // and re-probes it instead.
    //
    // 日本語
    // 連続回数と停止フラグはメモリ上にあるが、それらが保持する占有は永続化されている: 目印の無い占有は、連続回数がゼロに
    // 戻った状態で再起動を迎え、「初回扱いの破棄」に落ち、停止が守ると約束したメールが失われる — 拒否が続く限り、
    // プロセスを起動するたびに保持中のメッセージを 1 通ずつ失う。held 目印は占有と一緒に永続化されるので、
    // 再起動したプロセスは代わりにそれを再び保持して再プローブする。
    const adapter = make();
    await adapter.connect();
    const submit = plane.submitInbound.bind(plane);
    plane.submitInbound = async () => {
      plane.submitAttempts += 1;
      throw Object.assign(new Error('HTTP 404'), {
        status: 404,
        code: 'workspace_not_found',
      });
    };
    append(raw('one', 'first'));
    const held = append(raw('two', 'held mail'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    await adapter.disconnect();
    const restartedLines: string[] = [];
    const restarted = make(
      {},
      { log: (line: string) => restartedLines.push(line) },
    );
    await restarted.connect();
    await restarted.tick();
    // The held claim survives the restart: no first-occurrence drop, no
    // "skipped" line, and the operator's stall hint is re-emitted.
    //
    // 日本語
    // 保持中の占有は再起動を生き延びる: 「初回扱いの破棄」も "skipped" のログ行も無く、運用者向けの停止のヒントが再出力される。
    expect(state(restarted).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    expect(plane.events).toEqual([]);
    expect(restartedLines.join('\n')).not.toContain('the message is skipped');
    expect(
      restartedLines.some((line) => line.includes('stopped admitting')),
    ).toBe(true);
    // The binding answers again: the held mail is admitted, not lost.
    // 結び付けが再び応答する: 保持中のメールは失われずに受理される。
    plane.submitInbound = submit;
    await restarted.tick();
    expect(plane.events.map((event) => event.text)).toEqual(['held mail']);
    expect(state(restarted).pending).toEqual([]);
  });

  // 【補足】再起動時、永続化された held 目印から停止と連続回数を復元すること。
  // 復元しないと、保持中の占有の後ろで検索が再開し、次のメールが新しい連続回数で「初回扱い」として破棄されてしまう。
  it('restores the workspace stall from the persisted held claim across a restart (R7-2)', async () => {
    // The streak and the stall flag are in-memory: if nothing derives
    // them from the persisted held marker, a restart re-opens the search
    // behind the held claim, and the next message's admission meets the
    // still-broken binding with a fresh streak — dropped as a first
    // occurrence, one mail destroyed per process start, while the held
    // claim's own re-drive meets a verdict-less failure that never
    // re-arms the stall.
    //
    // 日本語
    // 連続回数と停止フラグはメモリ上にある: 永続化された held 目印から何もそれらを導き出さなければ、再起動は保持中の占有の後ろで
    // 検索を再開してしまい、次のメッセージの受理はまだ壊れている結び付けに新しい連続回数で出会う — 「初回扱い」として破棄され、
    // プロセスを起動するたびに 1 通ずつ失われる。一方、保持中の占有自身の再実行は判定の無い失敗に出会い、停止を再び有効にすることがない。
    const adapter = make();
    await adapter.connect();
    const submit = plane.submitInbound.bind(plane);
    plane.submitInbound = async () => {
      plane.submitAttempts += 1;
      const failure = plane.submitErrors.shift();
      if (failure) {
        throw Object.assign(new Error(`HTTP ${failure.status}`), {
          status: failure.status,
          code: failure.code,
        });
      }
      throw Object.assign(new Error('HTTP 404'), {
        status: 404,
        code: 'workspace_not_found',
      });
    };
    append(raw('one', 'first'));
    const held = append(raw('two', 'held mail'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    await adapter.disconnect();
    // The restart's first re-drive of the held claim meets a 503 — a
    // failure without a verdict — while the binding still refuses, and
    // new mail arrives behind the held claim.
    //
    // 日本語
    // 再起動後の保持中の占有の最初の再実行は 503 — 判定の無い失敗 — に出会い、結び付けはまだ拒否を続け、
    // 保持中の占有の後ろに新しいメールが届く。
    plane.submitErrors = [{ status: 503 }];
    const restartedLines: string[] = [];
    const restarted = make(
      {},
      { log: (line: string) => restartedLines.push(line) },
    );
    await restarted.connect();
    // The stall is restored from the persisted marker at load, so the
    // operator hint is re-emitted before the first re-drive.
    //
    // 日本語
    // 停止は読み込み時に永続化された目印から復元されるので、運用者向けのヒントは最初の再実行より前に再出力される。
    expect(
      restartedLines.some((line) => line.includes('stopped admitting')),
    ).toBe(true);
    const behind = append(raw('three', 'behind the stall'));
    await restarted.tick();
    await restarted.tick();
    // The search stays closed behind the held claim: the new mail is
    // never admitted to the refusal that would drop it.
    //
    // 日本語
    // 保持中の占有の後ろで検索は閉じたまま: 新しいメールは、それを破棄してしまう拒否のもとで受理されることはない。
    expect(state(restarted).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    expect(state(restarted).lastUid).toBe(held);
    expect(plane.events).toEqual([]);
    expect(restartedLines.join('\n')).not.toContain('the message is skipped');
    // The binding answers again: the held mail and the mail behind it
    // are admitted, nothing skipped.
    //
    // 日本語
    // 結び付けが再び応答する: 保持中のメールとその後ろのメールが受理され、何もスキップされない。
    plane.submitInbound = submit;
    await restarted.tick();
    expect(plane.events.map((event) => event.text)).toEqual([
      'held mail',
      'behind the stall',
    ]);
    expect(state(restarted).pending).toEqual([]);
    expect(state(restarted).lastUid).toBe(behind);
  });

  // 【補足】「初回の犠牲」はエピソードにつき 1 回という予算なので、犠牲を払った直後に再起動しても、
  // 永続化された連続回数（instanceRefusals）によって次の拒否は「連続 2 回目」として保持され、再び破棄されないこと。
  it('keeps the paid sacrifice across a restart, so the next refusal holds instead of dropping again (R10-1)', async () => {
    // The sacrifice is a PER-EPISODE budget, but the streak behind it
    // is in-memory: a restart between the paid drop and the next
    // verdict reloads it as 0, so each process start destroys one more
    // message while the binding stays broken — the loss the persisted
    // held marker exists to prevent, one drop earlier. The streak
    // persists with the state, so the restarted process resumes the
    // episode: the next instance-scoped refusal is the consecutive
    // pair that holds its claim and arms the stall.
    //
    // 日本語
    // 犠牲は「エピソードごと」の予算だが、その裏にある連続回数はメモリ上にある: 犠牲を払った破棄と次の判定の間に再起動すると
    // それが 0 として読み直されるので、結び付けが壊れたまま、プロセスを起動するたびにもう 1 通ずつ失われる —
    // 永続化された held 目印が防ぐために存在する損失が、1 つ手前で起きる。連続回数は状態と一緒に永続化されるので、
    // 再起動したプロセスはエピソードを再開する: 次のインスタンス単位の拒否は連続 2 回目となり、占有を保持して停止を発動する。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    plane.submitInbound = async () => {
      plane.submitAttempts += 1;
      throw Object.assign(new Error('HTTP 404'), {
        status: 404,
        code: 'workspace_not_found',
      });
    };
    append(raw('one', 'first'));
    await adapter.tick();
    // The episode's one sacrifice is paid: dropped visibly, nothing
    // pending, nothing held.
    //
    // 日本語
    // このエピソードの唯一の犠牲は支払われた: 目に見える形で破棄され、pending も保持もない。
    expect(state(adapter).pending).toEqual([]);
    expect(
      lines.filter((line) => line.includes('the message is skipped')),
    ).toHaveLength(1);
    await adapter.disconnect();
    const restarted = make({}, { log: (line: string) => lines.push(line) });
    await restarted.connect();
    const held = append(raw('two', 'held after the restart'));
    await restarted.tick();
    // The restored streak makes this refusal the second of the episode:
    // the claim is held and the stall arms instead of paying the
    // sacrifice again.
    //
    // 日本語
    // 復元された連続回数により、この拒否はエピソードの 2 回目になる: 犠牲を再び払う代わりに、占有が保持されて停止が発動する。
    expect(state(restarted).pending).toEqual([
      { uid: held, eventId: `1:${held}`, held: true },
    ]);
    expect(
      lines.filter((line) => line.includes('the message is skipped')),
    ).toHaveLength(1);
    expect(lines.some((line) => line.includes('stopped admitting'))).toBe(true);
    expect(plane.events).toEqual([]);
  });

  // 【補足】契約上分類されていないコードの 404（例: 'not_found'）は、このメッセージへの判定ではないので破棄せず、
  // 応答消失と同じく pending に残して次のポーリングで再実行すること。
  it('re-drives an unrecognized 404 as a lost answer, never dropping the mail (R3-1)', async () => {
    // A 404 whose code the contract never classified — an unmapped route
    // answering not_found while the adapter surface is down, a proxy's
    // synthesized envelope — is not a verdict on this message. Dropping
    // on the bare status would destroy the mail: the claim takes the
    // same bounded re-drive as a lost answer and converges once the
    // route answers again.
    //
    // 日本語
    // 契約が一度も分類したことのないコードを持つ 404 — アダプター向けの API が停止している間に未対応のルートが not_found を
    // 返した場合や、プロキシが合成したエラー応答など — は、このメッセージに対する判定ではない。ステータスだけを見て破棄すると
    // メールが失われる: その占有は応答消失と同じ上限付きの再実行を受け、ルートが再び応答すれば収束する。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    plane.submitErrors = [{ status: 404, code: 'not_found' }];
    append(raw('held', 'held by an unknown 404'));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(1);
    expect(plane.events).toEqual([]);
    const log = lines.join('\n');
    expect(log).toContain('did not answer');
    expect(log).not.toContain('the message is skipped');
    // The route answers again: the next poll's re-drive converges.
    // ルートが再び応答する: 次のポーリングの再実行が収束する。
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.events.map((event) => event.text)).toEqual([
      'held by an unknown 404',
    ]);
  });

  // 【補足】ポーリング単位の拒否（channel_disconnected）で登録がリセットされたら、その tick では新着メールの受理も止めること。
  // 受理されなかったメールは lastUid が進まないので、次のポーリングで再検索されて失われない。
  it('stops admitting new mail once a refusal resets registration, re-searching it next poll (R3-2)', async () => {
    // The admit loop owns the same dead-tick invariant resubmitPending
    // stops on: after a refusal, every later admit this tick is a
    // guaranteed-refused submit carrying a full event body. The loop
    // returns instead — the un-admitted mail is searched again once the
    // next poll re-registers, so nothing is lost.
    //
    // 日本語
    // 受理ループも、resubmitPending が停止の根拠にしている「無進捗 tick」の不変条件を同じく担う: 拒否の後、この tick の
    // 以後のすべての受理は、イベント本文をまるごと載せた確実に拒否される投入になる。そのためループは return する —
    // 受理されなかったメールは次のポーリングが再登録した後に再び検索されるので、何も失われない。
    const adapter = make();
    await adapter.connect();
    plane.submitErrors = [{ status: 409, code: 'channel_disconnected' }];
    const first = append(raw('one', 'first'));
    append(raw('two', 'second'));
    await adapter.tick();
    expect(plane.submitAttempts).toBe(1);
    expect(state(adapter).pending).toEqual([
      { uid: first, eventId: `1:${first}` },
    ]);
    await adapter.tick();
    expect(plane.events.map((event) => event.text)).toEqual([
      'first',
      'second',
    ]);
    expect(state(adapter).pending).toEqual([]);
  });

  // 【補足】設定の maxTextLength が大きくても、制御プレーンへ送る本文は通信上の上限（32,000 文字）に切り詰められること。
  it('truncates to the wire text bound even when the adapter setting is wider', async () => {
    const adapter = make({ maxTextLength: 40_000 });
    await adapter.connect();
    append(raw('wide', 'x'.repeat(33_000)));
    await adapter.tick();
    expect(plane.events).toHaveLength(1);
    expect(plane.events[0]!.text.length).toBeLessThanOrEqual(32_000);
  });

  // 【補足】pending のイベントを再起動後に組み立て直すとき、現在のサイズ上限（maxMessageBytes）を満たさなくなっていたら
  // 再投入せずに破棄すること（初回は通ったサイズチェックを、設定変更後も守るため）。
  it('rebuilds a pending event only while it still fits the current message bound', async () => {
    const adapter = make();
    await adapter.connect();
    plane.failSubmits = 1;
    append(raw('big', 'x'.repeat(9_000)));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(1);
    await adapter.disconnect();
    // The operator shrank the bound before the restart: the in-flight
    // event can no longer meet the size gate its first drive passed.
    //
    // 日本語
    // 運用者が再起動の前に上限を縮めた: 処理中のイベントは、初回の処理で通過したサイズの関門をもう満たせない。
    const restarted = make({ maxMessageBytes: 2_000 });
    await restarted.connect();
    await restarted.tick();
    expect(state(restarted).pending).toEqual([]);
    expect(plane.submitAttempts).toBe(1);
  });

  // 【補足】メールボックスの世代（UIDVALIDITY）が変わったら、アカウント世代を 1 つ進めて再登録し、
  // 旧世代の処理中の占有は（ログを出して）破棄すること。新世代のイベント ID は「2:UID」になる。
  it('rolls the account generation on a mailbox epoch change and drops the old in-flight claims visibly', async () => {
    const log = vi.fn();
    const adapter = make();
    (adapter as unknown as { log: (line: string) => void }).log = log;
    await adapter.connect();
    plane.failSubmits = 1;
    append(raw('inflight', 'x'));
    await adapter.tick();
    expect(state(adapter).pending).toHaveLength(1);
    box.epoch = 2n;
    box.messages.clear();
    box.next = 1;
    await adapter.tick();
    expect(state(adapter)).toMatchObject({
      uidValidity: '2',
      generation: 2,
      pending: [],
    });
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 2 },
    ]);
    const uid = append(raw('fresh', 'new epoch'));
    await adapter.tick();
    expect(plane.events.at(-1)).toMatchObject({
      accountGeneration: 2,
      platformEventId: `2:${uid}`,
    });
  });

  // 【補足】制御プレーンが決定的に拒否（ここでは 400）した受理はログに出してスキップし、再実行しないこと。
  // 毒メッセージ 1 通でメールボックス全体が止まらず、後続のメールが流れることも確認。
  it('skips a deterministically refused admission visibly, never re-driving it', async () => {
    const log = vi.fn();
    const adapter = make();
    (adapter as unknown as { log: (line: string) => void }).log = log;
    await adapter.connect();
    plane.refuseSubmitsWithStatus = 400;
    append(raw('poison', 'this body is refused'));
    await adapter.tick();
    expect(state(adapter).pending).toEqual([]);
    expect(plane.admitted.size).toBe(0);
    expect(plane.events).toHaveLength(0);
    expect(plane.submitAttempts).toBe(1);
    expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
      'refused (400)',
    );
    // The message is gone from the in-flight set, so no later poll
    // re-drives it, and the rest of the mailbox still flows.
    //
    // 日本語
    // メッセージは処理中の集合から外れたので、以後のポーリングで再実行されることはなく、メールボックスの残りは引き続き流れる。
    plane.refuseSubmitsWithStatus = 0;
    append(raw('fine', 'ordinary mail'));
    await adapter.tick();
    expect(plane.events).toHaveLength(1);
    expect(plane.events[0]!.text).toBe('ordinary mail');
    expect(plane.submitAttempts).toBe(2);
  });

  // 【補足】添付ファイルのサイズ上限を、制御プレーンが運べる大きさ（デコード後 1,500,000 バイト = base64 で 2,000,000 文字）に
  // 制限すること。1 バイト超えた添付は落とし（本文は送る）、ちょうどの添付は送る（境界値テスト）。
  // base64 / mime はテスト用の MIME マルチパートメールを組み立てるローカルヘルパー（76 文字ごとに改行するのは MIME の規約）。
  it('clamps the upload bound to what the control plane can carry', async () => {
    const adapter = make();
    await adapter.connect();
    const base64 = (bytes: Buffer) =>
      bytes
        .toString('base64')
        .match(/.{1,76}/g)!
        .join('\r\n');
    const mime = (
      id: string,
      file: string,
      size: string,
      content: string,
    ): Buffer =>
      Buffer.from(
        [
          'From: Alice <alice@example.com>',
          'To: agent@example.com',
          `Message-ID: <${id}@example.com>`,
          'Subject: Files',
          'Content-Type: multipart/mixed; boundary="b1"',
          '',
          '--b1',
          'Content-Type: text/plain',
          '',
          'see attached',
          '--b1',
          `Content-Type: application/octet-stream; name="${file}"`,
          `Content-Disposition: attachment; filename="${file}"; size=${size}`,
          'Content-Transfer-Encoding: base64',
          '',
          content,
          '--b1--',
          '',
        ].join('\r\n'),
      );
    const oversized = base64(Buffer.alloc(1_500_001, 0x61));
    append(mime('big', 'big.pdf', String(1_500_001), oversized));
    await adapter.tick();
    expect(plane.events).toHaveLength(1);
    expect(plane.events[0]!.text).toBe('see attached');
    expect(plane.events[0]!.attachments).toEqual([]);
    // The exact wire bound still uploads: 1,500,000 decoded bytes are
    // 2,000,000 base64 characters, the most the control plane admits.
    //
    // 日本語
    // 通信上の上限ちょうどならアップロードされる: デコード後 1,500,000 バイトは base64 で 2,000,000 文字で、制御プレーンが受け付ける最大値。
    const exact = base64(Buffer.alloc(1_500_000, 0x62));
    append(mime('exact', 'exact.pdf', String(1_500_000), exact));
    await adapter.tick();
    expect(plane.events).toHaveLength(2);
    expect(plane.events[1]!.attachments).toHaveLength(1);
    expect(plane.events[1]!.attachments[0]!.bytesBase64.length).toBe(2_000_000);
  });

  // 【補足】上限内の添付ファイルを base64 で（ファイル名・MIME タイプ付きで）イベントに載せること。
  // 【注意: 実装との差異】テスト名は「カレンダーやメッセージ（message/rfc822）パートをスキップする」とあるが、
  // このテスト本文ではテキスト添付 1 件のケースしか確認していない。
  it('stages bounded attachments as base64 and skips calendar and message parts', async () => {
    const adapter = make();
    await adapter.connect();
    const boundary = 'b1';
    const message = Buffer.from(
      [
        'From: Alice <alice@example.com>',
        'To: agent@example.com',
        'Message-ID: <att@example.com>',
        'Subject: Files',
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: text/plain',
        '',
        'see attached',
        `--${boundary}`,
        'Content-Type: text/plain; name="notes.txt"',
        'Content-Disposition: attachment; filename="notes.txt"',
        '',
        'hello',
        `--${boundary}--`,
        '',
      ].join('\r\n'),
    );
    append(message);
    await adapter.tick();
    expect(plane.events).toHaveLength(1);
    expect(plane.events[0]!.attachments).toEqual([
      {
        fileName: 'notes.txt',
        mimeType: 'text/plain',
        bytesBase64: Buffer.from('hello').toString('base64'),
      },
    ]);
  });
});

// 【補足】送信側（制御プレーンの送信箱 → SMTP 送信 → 受領確認 receipt の報告）のテスト群。
// 原則: プロバイダー（SMTP サーバー）が証明した結果だけを報告し、アダプター自身は再送しない（二重送信を防ぐ）。
describe('managed email outbound', () => {
  // 【補足】制御プレーンが返す「占有済み配信」1 件を作るヘルパー。返信先（replyContext）と本文セグメント 1 つを持つ。
  function delivery(id = 'd-1', text = 'Done.'): ManagedClaimedDelivery {
    return {
      deliveryId: id,
      replyContext: {
        to: 'alice@example.com',
        parent: '<new@example.com>',
        references: ['<new@example.com>'],
        subject: 'Task',
      },
      segments: [{ ordinal: 0, segmentId: `${id}:0`, text }],
    };
  }

  // 【補足】受領確認の報告が失われ続けても、永続化する送信台帳（outbound）は共有上限 MANAGED_OUTBOUND_LIMIT 件までに抑えること。
  // 上限を超えて保存すると、validManagedState の件数チェックで次回起動時に台帳を読めなくなるため。
  it('caps the persisted outbound ledger at the shared limit (R1-3)', async () => {
    const adapter = make();
    await adapter.connect();
    // Receipt answers are lost so every sent segment stays in the ledger.
    // 受領確認の応答が失われるので、送信したセグメントはすべて台帳に残る。
    plane.receipt = async () => {
      throw Object.assign(new Error('answer lost'), { status: 503 });
    };
    plane.outbox = Array.from({ length: MANAGED_OUTBOUND_LIMIT + 1 }, (_, i) =>
      delivery(`d-${i}`),
    );
    await adapter.tick();
    expect(sent).toHaveBeenCalledTimes(MANAGED_OUTBOUND_LIMIT + 1);
    // The append slices to the cap, so the persisted ledger stays loadable.
    // 追加時に上限で切り詰めるので、永続化された台帳は読み込み可能なまま保たれる。
    expect(state(adapter).outbound).toHaveLength(MANAGED_OUTBOUND_LIMIT);
    await adapter.disconnect();
  });

  // 【補足】返信を元のスレッドに送り（Re: 件名、In-Reply-To / References ヘッダー、自動返信を示す Auto-Submitted ヘッダー）、
  // プロバイダーの受理を accepted として報告すること。さらに、送信したメールの Message-ID が返信ルートに加わり、
  // 相手がそれに返信すると同じスレッド（threadId）のイベントとして扱われることを確認する。
  it('sends a claimed reply into the thread and reports the provider acceptance', async () => {
    const adapter = make();
    await adapter.connect();
    append(raw('new', 'question'));
    await adapter.tick();
    plane.outbox = [delivery()];
    await adapter.tick();
    expect(sent).toHaveBeenCalledTimes(1);
    const mail = sent.mock.calls[0]![0] as Record<string, unknown>;
    expect(mail).toMatchObject({
      to: 'alice@example.com',
      envelope: { from: 'agent@example.com', to: ['alice@example.com'] },
      subject: 'Re: Task',
      inReplyTo: '<new@example.com>',
      references: ['<new@example.com>'],
      text: 'Done.',
      headers: {
        'Auto-Submitted': 'auto-replied',
        'X-Qwen-Code-Agent': 'email-channel',
      },
    });
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-1',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: mail['messageId'],
          acceptedAt: 1_750_000_000_000,
        },
      },
    ]);
    expect(state(adapter).outbound).toEqual([]);
    // Our Message-ID joined the thread, so a reply to it maps back.
    // 自分の Message-ID がスレッドに加わったので、それへの返信は元のスレッドに対応付けられる。
    expect(state(adapter).routes[0].ids).toContain(mail['messageId']);
    const followup = append(
      raw('reply', 'thanks', [
        `In-Reply-To: ${mail['messageId']}`,
        `References: <new@example.com> ${mail['messageId']}`,
      ]),
    );
    await adapter.tick();
    expect(plane.events.at(-1)).toMatchObject({
      platformEventId: `1:${followup}`,
      threadId: plane.events[0]!.threadId,
    });
  });

  // 【補足】SMTP の確定的な拒否（5xx 応答コード、ここでは 550）は rejected、タイムアウトなど結果が曖昧なものは unknown として報告し、
  // どちらも再送しないこと（曖昧な場合に再送すると、実は届いていたときに二重送信になる）。
  it('reports a definitive SMTP refusal as rejected and anything ambiguous as unknown, retrying neither', async () => {
    const adapter = make();
    await adapter.connect();
    sent.mockRejectedValueOnce(
      Object.assign(new Error('550 no such user'), { responseCode: 550 }),
    );
    plane.outbox = [delivery('d-rejected')];
    await adapter.tick();
    sent.mockRejectedValueOnce(new Error('socket timeout'));
    plane.outbox = [delivery('d-unknown')];
    await adapter.tick();
    await adapter.tick();
    expect(sent).toHaveBeenCalledTimes(2);
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-rejected', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-unknown', receipt: { outcome: 'unknown' } },
    ]);
    expect(state(adapter).outbound).toEqual([]);
  });

  // 【補足】返信先がポリシーで許可されていない（allowlist 外）か返信情報が無い配信は、別の宛先を推測せずに送信せず rejected と報告すること。
  it('refuses a reply target the policy does not allow without guessing another', async () => {
    const adapter = make();
    await adapter.connect();
    plane.outbox = [
      {
        ...delivery('d-foreign'),
        replyContext: {
          ...(delivery().replyContext as object),
          to: 'mallory@example.com',
        },
      },
      { ...delivery('d-bare'), replyContext: null },
    ];
    await adapter.tick();
    expect(sent).not.toHaveBeenCalled();
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-foreign', receipt: { outcome: 'rejected' } },
      { deliveryId: 'd-bare', receipt: { outcome: 'rejected' } },
    ]);
  });

  // 【補足】送信中にクラッシュした（プロバイダーは受け取ったかもしれない）セグメントは、台帳に unknown として残り、
  // 再起動時にそのまま unknown と報告されて、二度と送信されないこと。
  it('reports a segment sent before a crash as unknown on restart, never sending it again', async () => {
    const adapter = make();
    await adapter.connect();
    sent.mockImplementationOnce(async () => {
      // The process dies after the provider took the message.
      // プロバイダーがメッセージを受け取った後にプロセスが死ぬ。
      throw Object.assign(new Error('crash'), { crash: true });
    });
    plane.outbox = [delivery('d-crash')];
    // Simulate the crash window: the claim persists, the receipt never
    // happens because the adapter is torn down mid-send.
    //
    // 日本語
    // クラッシュの時間窓を再現する: 占有は永続化されるが、送信の途中でアダプターが破棄されるので受領確認は行われない。
    const original = plane.receipt.bind(plane);
    plane.receipt = async () => {
      throw new Error('process died');
    };
    // The send-level isolation keeps the entry (and its batch) moving: the
    // tick resolves, the persisted outcome stays behind.
    //
    // 日本語
    // 送信単位の分離により、エントリー（とそのバッチ）は進み続ける: tick は正常に終わり、永続化された結果は残る。
    await adapter.tick();
    await adapter.disconnect();
    expect(state(adapter).outbound).toEqual([
      {
        deliveryId: 'd-crash',
        ordinal: 0,
        messageId: expect.stringMatching(/^<.+@example\.com>$/),
        receipt: { outcome: 'unknown' },
      },
    ]);
    plane.receipt = original;
    const restarted = make();
    await restarted.connect();
    expect(plane.receipts).toEqual([
      { deliveryId: 'd-crash', receipt: { outcome: 'unknown' } },
    ]);
    expect(state(restarted).outbound).toEqual([]);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  // 【補足】受領確認の報告が一時的に失敗しても、台帳に永続化した結果を次の tick で（再起動を待たずに）再報告すること。SMTP の再送はしない。
  it('re-drives a persisted receipt from the tick loop, without a restart', async () => {
    const adapter = make();
    await adapter.connect();
    plane.outbox = [delivery('d-blip')];
    // The one HTTP call of the receipt dies after the provider accepted.
    // 受領確認の唯一の HTTP 呼び出しが、プロバイダーが受理した後に失敗する。
    const original = plane.receipt.bind(plane);
    plane.receipt = async () => {
      throw new Error('control plane blip');
    };
    await adapter.tick();
    expect(state(adapter).outbound).toHaveLength(1);
    // The next tick re-drives the persisted receipt; the ledger converges
    // without waiting for a restart.
    //
    // 日本語
    // 次の tick が永続化された受領確認を再実行する。台帳は再起動を待たずに収束する。
    plane.receipt = original;
    await adapter.tick();
    expect(state(adapter).outbound).toEqual([]);
    expect(plane.receipts).toEqual([
      {
        deliveryId: 'd-blip',
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: expect.any(String),
          acceptedAt: 1_750_000_000_000,
        },
      },
    ]);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  // 【補足】制御プレーンが受領確認を恒久的に拒否する（409 workspace_unavailable 等）場合はその受領確認を捨て、
  // 後続の配信が詰まらないようにすること。
  it('drops a persisted receipt the control plane refuses for good, so later deliveries still send', async () => {
    const adapter = make();
    await adapter.connect();
    plane.outbox = [delivery('d-closed')];
    // The route Session closed while its reply was in flight: every receipt
    // for that delivery is refused deterministically.
    //
    // 日本語
    // 返信の送信中にルートの Session が閉じられた: その配信に対する受領確認はすべて決定的に拒否される。
    const original = plane.receipt.bind(plane);
    plane.receipt = async (deliveryId: string, receipt: ManagedReceipt) => {
      if (deliveryId === 'd-closed') {
        throw Object.assign(new Error('HTTP 409'), {
          status: 409,
          code: 'workspace_unavailable',
        });
      }
      await original(deliveryId, receipt);
    };
    // The failed report is swallowed into the persisted outbound: the
    // entry stays with its receipt for the next tick's refusal verdict.
    //
    // 日本語
    // 報告の失敗は飲み込まれて永続化された送信台帳に入る: エントリーは受領確認とともに残り、次の tick の拒否判定を待つ。
    await adapter.tick();
    expect(state(adapter).outbound).toHaveLength(1);
    // Another thread's reply must not wait behind the refused receipt.
    // 別スレッドの返信は、拒否された受領確認の後ろで待たされてはならない。
    plane.outbox = [delivery('d-next')];
    await adapter.tick();
    expect(state(adapter).outbound).toEqual([]);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual(['d-next']);
  });

  // 【補足】バッチ内の 1 件目の受領確認報告が失敗しても、残りの配信は同じ tick で送信・報告されること。
  // 失敗した 1 件は accepted の結果を持ったまま台帳に残り、次の tick で受領確認だけが再報告される（SMTP 再送なし）。
  it('keeps the rest of a claimed batch sending when one receipt answer dies', async () => {
    // The batch was already claimed server-side: an unreportable first
    // receipt must not strand the still-unsent rest of it (R8 P1).
    //
    // 日本語
    // バッチはサーバー側で既に占有されている: 最初の受領確認が報告できなくても、まだ送っていない残りを取り残してはならない（R8 P1）。
    const adapter = make();
    await adapter.connect();
    plane.outbox = [
      delivery('d-batch-1'),
      delivery('d-batch-2'),
      delivery('d-batch-3'),
    ];
    const original = plane.receipt.bind(plane);
    plane.receipt = async (deliveryId: string, receipt: ManagedReceipt) => {
      if (deliveryId === 'd-batch-1') throw new Error('control plane blip');
      await original(deliveryId, receipt);
    };
    await adapter.tick();
    // The other two still send and report this tick; the first one stays
    // outbound with its accepted outcome persisted.
    //
    // 日本語
    // 他の 2 件はこの tick のうちに送信・報告される。1 件目は accepted の結果を永続化したまま送信台帳に残る。
    expect(sent).toHaveBeenCalledTimes(3);
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual([
      'd-batch-2',
      'd-batch-3',
    ]);
    expect(state(adapter).outbound).toEqual([
      {
        deliveryId: 'd-batch-1',
        ordinal: 0,
        messageId: expect.any(String),
        receipt: {
          outcome: 'accepted',
          ordinal: 0,
          providerMessageId: expect.any(String),
          acceptedAt: 1_750_000_000_000,
        },
      },
    ]);
    // The next tick re-drives exactly that receipt, never an SMTP resend.
    // 次の tick はまさにその受領確認だけを再実行し、SMTP で再送することは決してない。
    plane.receipt = original;
    await adapter.tick();
    expect(state(adapter).outbound).toEqual([]);
    expect(plane.receipts.map((entry) => entry.deliveryId).slice(2)).toEqual([
      'd-batch-1',
    ]);
    expect(sent).toHaveBeenCalledTimes(3);
  });

  // 【補足】送信箱からの取り出し（claimDeliveries）が 409 channel_disconnected で失敗した場合も、
  // 次の tick で再登録して送信を回復すること。ログには判定（409 とコード）が含まれることも確認する。
  it('re-registers when the outbox claim reports disconnected, recovering the send (R3-3)', async () => {
    // claimDeliveries answers the same 409 channel_disconnected; without
    // the registration reset every tick re-throws from pullOutbox with the
    // claim lease still proving aliveness, stalling outbound until a
    // restart heals the instance by chance.
    //
    // 日本語
    // claimDeliveries も同じ 409 channel_disconnected を返す。登録のリセットが無いと、占有のリースが生存を証明し続けたまま
    // 毎回の tick が pullOutbox から例外を投げ直し、再起動で偶然インスタンスが回復するまで送信が止まってしまう。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    plane.outbox = [delivery()];
    let claimFaults = 1;
    const original = plane.claimDeliveries.bind(plane);
    plane.claimDeliveries = async (limit: number) => {
      if (claimFaults > 0) {
        claimFaults -= 1;
        throw Object.assign(new Error('HTTP 409'), {
          status: 409,
          code: 'channel_disconnected',
        });
      }
      return original(limit);
    };
    await adapter.tick();
    expect(sent).toHaveBeenCalledTimes(0);
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
    await adapter.tick();
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 1 },
    ]);
    expect(sent).toHaveBeenCalledTimes(1);
    // The refusal log names the verdict, so a transient disconnect flap
    // is distinguishable from a permanent 404 in the server's own log.
    //
    // 日本語
    // 拒否のログは判定を明示するので、一時的な切断の揺れと恒久的な 404 を、サーバー自身のログ上で区別できる。
    const refusal = lines.find((line) => line.includes('outbox claim'));
    expect(refusal).toContain('409');
    expect(refusal).toContain('channel_disconnected');
  });

  // 【補足】送信箱からの取り出しが「インスタンスが存在しない」（404）と応答した場合も再登録すること。
  it('re-registers when the outbox claim reports the instance is gone (R3-3)', async () => {
    const adapter = make();
    await adapter.connect();
    plane.outbox = [delivery()];
    let claimFaults = 1;
    const original = plane.claimDeliveries.bind(plane);
    plane.claimDeliveries = async (limit: number) => {
      if (claimFaults > 0) {
        claimFaults -= 1;
        // The fault precedes the delegation: the fake's claim consumes
        // the batch, so a later throw would leave nothing to recover.
        //
        // 日本語
        // 障害は委譲より前に起こす: 偽物の占有処理はバッチを消費してしまうので、後から例外を投げると回復できるものが何も残らない。
        throw Object.assign(new Error('HTTP 404'), {
          status: 404,
          code: 'channel_not_found',
        });
      }
      return original(limit);
    };
    await adapter.tick();
    expect(sent).toHaveBeenCalledTimes(0);
    await adapter.tick();
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 1 },
    ]);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  // 【補足】受領確認の報告に失敗して台帳に残った（保持中の）受領確認を再報告したとき、「インスタンスが無い」（404 channel_not_found）と
  // 応答されたら、その tick を落とさずに再登録を予約し、後ろの送信箱の取り出し・送信も続けること。
  it('re-registers when a held receipt reports the instance is gone (R3-3)', async () => {
    // A send whose receipt answer died leaves its accepted outcome held in
    // state.outbound, and reportOrphanedOutbound re-drives it ahead of
    // every outbox pull. When the instance row is gone that re-drive meets
    // the same 404 channel_not_found as the claim route: without the
    // poll-level arm the tick dies before pullOutbox and nothing ever
    // re-registers — outbound wedges behind the held receipt.
    //
    // 日本語
    // 受領確認の応答が失われた送信は、accepted の結果を state.outbound に保持したまま残し、reportOrphanedOutbound が
    // 送信箱の取り出しのたびにその前に再実行する。インスタンスの行が無くなっていると、その再実行は占有ルートと同じ
    // 404 channel_not_found に出会う: ポーリング単位の準備（再登録の予約）が無いと tick は pullOutbox の前に失敗し、
    // 誰も再登録しない — 送信は保持中の受領確認の後ろで詰まってしまう。
    const lines: string[] = [];
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await adapter.connect();
    plane.outbox = [delivery('d-held')];
    const original = plane.receipt.bind(plane);
    plane.receipt = async () => {
      throw new Error('answer lost');
    };
    await adapter.tick();
    plane.receipt = original;
    expect(state(adapter).outbound).toHaveLength(1);
    plane.receiptErrors = [{ status: 404, code: 'channel_not_found' }];
    plane.outbox = [delivery('d-queued')];
    // The tick resolves: the held receipt keeps its entry and resets the
    // generation, and the pull behind it still sends.
    //
    // 日本語
    // tick は正常に終わる: 保持中の受領確認はエントリーを保ったまま世代（登録）をリセットし、その後ろの取り出しは引き続き送信する。
    await adapter.tick();
    expect(sent).toHaveBeenCalledTimes(2);
    await adapter.tick();
    expect(plane.registrations).toEqual([
      { accountGeneration: 1 },
      { accountGeneration: 1 },
    ]);
    expect(state(adapter).outbound).toEqual([]);
    expect(plane.receipts.map((entry) => entry.deliveryId)).toEqual([
      'd-queued',
      'd-held',
    ]);
    expect(lines.some((line) => line.includes('not registered'))).toBe(true);
  });

  // 【補足】delivery_not_found（配信が存在しない）はインスタンスではなくその占有についての判定なので、
  // 保持中の受領確認を破棄するだけで、再登録は予約しないこと。
  it('drops a held receipt whose delivery is gone, without arming a re-register (R3-1)', async () => {
    // delivery_not_found names the claim, not the instance: the re-driven
    // receipt meets the deterministic drop, and the poll-level
    // registration claim stays disarmed.
    //
    // 日本語
    // delivery_not_found はインスタンスではなく占有を指している: 再実行された受領確認は決定的な破棄となり、
    // ポーリング単位の登録問題の申し立ては準備されないままになる。
    const adapter = make();
    await adapter.connect();
    plane.outbox = [delivery('d-held')];
    const original = plane.receipt.bind(plane);
    plane.receipt = async () => {
      throw new Error('answer lost');
    };
    await adapter.tick();
    plane.receipt = original;
    expect(state(adapter).outbound).toHaveLength(1);
    plane.receiptErrors = [{ status: 404, code: 'delivery_not_found' }];
    await adapter.tick();
    expect(state(adapter).outbound).toEqual([]);
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
  });

  // 【補足】送信箱の取り出しが通信障害（ECONNRESET）で失敗した場合は拒否ではないので、例外をそのまま投げ直し
  // （実行ループが再接続する）、余計な再登録はしないこと。
  it('rethrows a transport failure from the outbox claim (R3-3)', async () => {
    // A claim that did not answer is not a refusal: the tick fails and
    // the run loop reconnects, and no spurious re-register follows.
    //
    // 日本語
    // 応答しなかった占有は拒否ではない: tick は失敗して実行ループが再接続し、見当違いの再登録は行われない。
    const adapter = make();
    await adapter.connect();
    plane.outbox = [delivery()];
    plane.claimDeliveries = async () => {
      throw new Error('ECONNRESET');
    };
    await expect(adapter.tick()).rejects.toThrow('ECONNRESET');
    expect(plane.registrations).toEqual([{ accountGeneration: 1 }]);
  });

  // 【補足】disconnect() では、制御プレーンへのリモート切断を完了してからロックを解放すること（順番: 'remote' → 'lock'）。
  it('completes the remote disconnect while the mailbox is still owned', async () => {
    // Releasing the lock first would let a replacement register and have
    // its fresh registration revoked by our unfenced disconnect (R8 P1).
    //
    // 日本語
    // 先にロックを解放すると、代わりのプロセスが登録した後で、こちらのフェンスされていない切断がその新しい登録を取り消してしまう（R8 P1）。
    const adapter = make();
    await adapter.connect();
    const original = FakeControlPlane.prototype.disconnect;
    plane.disconnect = async () => {
      lifecycle.push('remote');
      return original.call(plane);
    };
    await adapter.disconnect();
    expect(lifecycle).toEqual(['remote', 'lock']);
  });

  // 【補足】本番と同じ自動ポーリング（pollLoop: true）の場合でも、実行ループの後片付けがリモート切断より先にロックを解放しないこと。
  it('completes the remote disconnect with ownership through the production run-loop teardown', async () => {
    // The production shape (pollLoop: true): the run loop's own teardown
    // must not free the mailbox before the remote close, either (R10).
    //
    // 日本語
    // 本番の形（pollLoop: true）: 実行ループ自身の後片付けも、リモートの切断より前にメールボックスを解放してはならない（R10）。
    const adapter = make({}, {}, { pollLoop: true });
    await adapter.connect();
    const original = FakeControlPlane.prototype.disconnect;
    plane.disconnect = async () => {
      lifecycle.push('remote');
      return original.call(plane);
    };
    await adapter.disconnect();
    expect(lifecycle).toEqual(['remote', 'lock']);
  });

  // 【補足】マルチバイト文字（漢字 22,000 文字 ≒ 66KB）の受信本文を、文字数上限だけでなくイベントの外枠（envelope）の
  // バイト数上限（64KiB − 4096 の余裕）にも収まるよう切り詰めて受理すること。収まらないと制御プレーンが決定的に拒否してしまう。
  it('admits a multibyte inbound truncated into the envelope byte line (F2)', async () => {
    const adapter = make();
    await adapter.connect();
    append(raw('cjk', '汉'.repeat(22_000)));
    await adapter.tick();
    const event = plane.events.at(-1)!;
    // The character line stays, and the text the envelope carries now fits
    // its own byte line with headroom — never a deterministic refuse.
    //
    // 日本語
    // 文字数の上限は守られ、外枠が運ぶ本文は余裕を持って自身のバイト数上限にも収まる — 決定的な拒否にはならない。
    expect(event.text.startsWith('汉')).toBe(true);
    expect(Buffer.byteLength(event.text, 'utf8')).toBeLessThanOrEqual(
      64 * 1024 - 4096,
    );
    // The adapter stayed healthy past the truncated message.
    // 切り詰めたメッセージの後もアダプターは正常に動作し続けている。
    plane.outbox = [delivery()];
    await adapter.tick();
    expect(sent).toHaveBeenCalledTimes(1);
  });

  // 【補足】登録（register）が決定的に拒否（409）された場合、ログは「応答なし」ではなく「拒否された（was refused (409)）」と書くこと。
  it('logs a deterministically refused register as refused, not unanswered', async () => {
    // A 409 register threw "did not answer … re-drives" before the exit:
    // the wording claims the verdict is latency, which it is not (R6).
    //
    // 日本語
    // 409 の register が終了前に「did not answer … re-drives」と出力していた: その文言は判定が遅延によるものだと主張しているが、そうではない（R6）。
    const lines: string[] = [];
    plane.register = async () => {
      throw Object.assign(new Error('HTTP 409'), {
        status: 409,
        code: 'channel_ownership_conflict',
      });
    };
    const adapter = make({}, { log: (line: string) => lines.push(line) });
    await expect(adapter.connect()).rejects.toThrow('HTTP 409');
    expect(lines.some((line) => line.includes('was refused (409)'))).toBe(true);
    expect(lines.some((line) => line.includes('did not answer'))).toBe(false);
  });

  // 【補足】制御プレーンは受領確認を記録したが応答だけ失われた場合、再起動時に永続化した受領確認（accepted と providerMessageId）を
  // そのまま再報告すること。一律に unknown として報告すると、実際には送れた配信が「不明」扱いになってしまう。
  it('replays the persisted provider receipt on restart instead of settling unknown', async () => {
    const adapter = make();
    await adapter.connect();
    plane.outbox = [delivery('d-receipted')];
    // The provider accepted the segment and the control plane committed
    // the receipt — only the HTTP answer was lost.
    //
    // 日本語
    // プロバイダーはセグメントを受理し、制御プレーンも受領確認を確定した — 失われたのは HTTP の応答だけ。
    const original = plane.receipt.bind(plane);
    plane.receipt = async (deliveryId: string, receipt: ManagedReceipt) => {
      await original(deliveryId, receipt);
      throw new Error('answer lost');
    };
    await adapter.tick();
    await adapter.disconnect();
    const persisted = state(adapter).outbound;
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      deliveryId: 'd-receipted',
      receipt: { outcome: 'accepted' },
    });
    plane.receipt = original;
    const restarted = make();
    await restarted.connect();
    // The committed outcome is replayed verbatim, so a delivery the
    // server already settled still converges — never a blanket unknown.
    //
    // 日本語
    // 確定済みの結果がそのまま再送されるので、サーバーが既に決着させた配信も収束する — 一律の unknown には決してならない。
    expect(plane.receipts).toHaveLength(2);
    expect(plane.receipts[1]).toEqual({
      deliveryId: 'd-receipted',
      receipt: {
        outcome: 'accepted',
        ordinal: 0,
        providerMessageId: persisted[0].receipt.providerMessageId,
        acceptedAt: 1_750_000_000_000,
      },
    });
    expect(state(restarted).outbound).toEqual([]);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  // 【補足】切断時に制御プレーンへ disconnect を通知すること。
  it('tells the control plane when it disconnects', async () => {
    const adapter = make();
    await adapter.connect();
    await adapter.disconnect();
    expect(plane.disconnected).toBe(true);
  });
});

// 【補足】登録 ID（destinationKey = 制御プレーン上のテナント・ワークスペース等の組）ごとに台帳が分離されることを、
// アダプター全体として検証するテスト群。アダプターは plane.destinationKey を ManagedEmailStateStore の identityKey に使う。
describe('managed email adapter registration-identity isolation', () => {
  // 【補足】アップグレード前の旧形式台帳 managed-state.json の内容を作るヘルパー（pending 件数・outbound 件数を指定）。
  function legacyState(pending: number, outbound: number) {
    return {
      version: 1,
      uidValidity: '1',
      generation: 1,
      lastUid: pending,
      pending: Array.from({ length: pending }, (_, i) => ({
        uid: i + 1,
        eventId: `1:${i + 1}`,
      })),
      outbound: Array.from({ length: outbound }, (_, i) => ({
        deliveryId: `d-${i}`,
        ordinal: i,
        messageId: `<m-${i}@example.com>`,
      })),
      recent: [],
      routes: [],
    };
  }

  // 【補足】登録先テナントが変わったら、前のテナントの pending を新しい登録で再投入しないこと（別ファイルの台帳になる）。
  it('a destination change never replays one tenant pending into another', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const a = make();
    await a.connect();
    // A real message at uid 1 so a replayed claim would reach the wire: a
    // hand-written claim against an empty mailbox is dropped before submission
    // and cannot witness the cross-tenant replay at all.
    //
    // 日本語
    // uid 1 に本物のメッセージを置くので、もし占有がリプレイされれば実際に送信まで到達する: 空のメールボックスに対して
    // 手書きした占有は投入前に破棄されてしまい、テナントをまたいだリプレイをまったく検出できない。
    append(raw('tenant-a-mail'));
    const sA = state(a);
    sA.pending = [{ uid: 1, eventId: '1:1' }];
    sA.lastUid = 1;
    writeFileSync(a.stateFile, JSON.stringify(sA));
    await a.disconnect();
    const stateFileA = a.stateFile;

    plane.destinationKey = 'cp|tenant-b|chan|actor|ws|.';
    const b = make();
    await b.connect();
    expect(b.stateFile).not.toBe(stateFileA);
    expect(dirname(b.stateFile)).toBe(dirname(stateFileA));
    expect(state(b).pending).toEqual([]);
    await b.tick();
    expect(plane.submitAttempts).toBe(0);
    expect(plane.events).toHaveLength(0);
    await b.disconnect();
  });

  // 【補足】同じテナント内でもワークスペースが変われば台帳が分離されること。
  it('a workspace change within one tenant isolates the ledger', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const a = make();
    await a.connect();
    const sA = state(a);
    sA.pending = [{ uid: 1, eventId: '1:1' }];
    sA.lastUid = 1;
    writeFileSync(a.stateFile, JSON.stringify(sA));
    await a.disconnect();

    plane.destinationKey = 'cp|tenant-a|chan|actor|ws-2|.';
    const b = make();
    await b.connect();
    expect(b.stateFile).not.toBe(a.stateFile);
    expect(state(b).pending).toEqual([]);
    await b.disconnect();
  });

  // 【補足】アップグレード時に取り残された旧台帳を見つけたら、黙って捨てずに件数と影響をログに出し、
  // 退避（リネーム）して、取り込みはしないこと。2 回目の起動では再通知しないことも確認する。
  // ログに含まれる内容: 旧台帳のパス、pending/outbound 件数、再取得しないこと、配信状態不明のセグメントを捨てたこと、
  // 旧カーソル（UID 2）と現在の固定カーソル（UID 5）の間のメールは受理されないこと。
  it('logs the stranded legacy ledger on upgrade rather than dropping it silently', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify(legacyState(2, 3)),
    );
    // Mail up to UID 5 arrived while down, so the legacy cursor (2) sits below
    // the tip and the offline window is genuine.
    //
    // 日本語
    // 停止中に UID 5 までのメールが届いていたので、旧カーソル（2）は最新位置より下にあり、オフラインの時間窓は本物である。
    for (let i = 0; i < 5; i++) append(raw(`strand-${i}`));
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain(join(dir, 'managed-state.json'));
    expect(stranded[0]).toContain('2 pending');
    expect(stranded[0]).toContain('3 outbound');
    expect(stranded[0]).toContain('does not re-fetch them');
    expect(stranded[0]).toContain(
      'outbound segments with an unknown delivery status were dropped',
    );
    // The legacy cursor (lastUid 2) is named as a skipped offline window even
    // though this legacy also carries pending/outbound (R1-1), bounded by the
    // pinned cursor (the fresh tip, 5).
    //
    // 日本語
    // 旧カーソル（lastUid 2）は、この旧台帳が pending/outbound も持っているにもかかわらず（R1-1）、スキップされたオフライン時間窓として
    // 明示される。その範囲の上限は固定されたカーソル（新しい最新位置 5）。
    expect(stranded[0]).toContain(
      'Mail between the legacy cursor (UID 2) and the pinned cursor (UID 5)',
    );
    // Not adopted: the legacy pending never enters this registration's state.
    // 取り込まない: 旧台帳の pending がこの登録の状態に入ることは決してない。
    expect(state(adapter).pending).toEqual([]);
    // Archive contract: renamed (not deleted), claims preserved, path logged,
    // and a second start does not re-announce it.
    //
    // 日本語
    // 退避の契約: 削除ではなくリネームし、占有は保存され、パスはログに出され、2 回目の起動では再通知しない。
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
    expect(lines.some((l) => l.includes(join(dir, archived[0])))).toBe(true);
    await adapter.disconnect();
    lines.length = 0;
    const second = make({}, { log: (l: string) => lines.push(l) });
    await second.connect();
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(0);
    await second.disconnect();
  });

  // 【補足】カーソル（lastUid）を持たず占有も無い（0/0）旧台帳は報告はするが、損失に関する文言（再取得しない・配信状態不明・
  // カーソル間のメール）は出さないこと。本当に損失が無いのに警告を出すと運用者を混乱させるため。
  it('a genuinely cursor-less quiescent legacy (0/0) reports no loss', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    // No lastUid: a genuinely cursor-less legacy skips no offline window.
    // カーソルが無い: 本当にカーソルを持たない旧台帳は、オフラインの時間窓を何もスキップしない。
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), lastUid: undefined }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 pending');
    expect(stranded[0]).toContain('0 outbound');
    expect(stranded[0]).not.toContain('re-fetch');
    expect(stranded[0]).not.toContain('unknown delivery status');
    expect(stranded[0]).not.toContain('Mail between the legacy cursor');
    await adapter.disconnect();
  });

  // 【補足】占有は無い（0/0）がカーソルを持つ旧台帳では、旧カーソルと現在位置の間のメール（スキップされるオフライン時間窓）を
  // ログで明示し、実際にそれらのメールは受理されないこと。
  it('names the skipped offline window for a quiescent cursor-bearing legacy', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    // UIDs 1..5 arrived while the adapter was stopped (tip 5); the legacy
    // cursor sits at 2, so 3..5 are below the fresh tip and never re-fetched.
    //
    // 日本語
    // アダプター停止中に UID 1..5 が届いた（最新位置は 5）。旧カーソルは 2 にあるので、3..5 は新しい最新位置より下にあり、再取得されない。
    for (let i = 0; i < 5; i++) append(raw(`offline-${i}`));
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), lastUid: 2 }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 pending');
    expect(stranded[0]).toContain('0 outbound');
    expect(stranded[0]).toContain(
      'Mail between the legacy cursor (UID 2) and the pinned cursor (UID 5)',
    );
    expect(stranded[0]).toContain('will not be admitted');
    // The skipped mail is never admitted: the fresh ledger starts at the tip.
    // スキップされたメールは受理されない: 新しい台帳は最新位置から始まる。
    await adapter.tick();
    expect(plane.events).toHaveLength(0);
    await adapter.disconnect();
  });

  // 【補足】読めない（壊れた）旧台帳は件数を「unknown」とし、「読めなかった」こと（損失の可能性）を報告すること。0 件とは報告しない。
  it('an unreadable legacy ledger reports unknown counts and a possible loss', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'managed-state.json'), '{not json');
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('unknown pending');
    expect(stranded[0]).toContain('unknown outbound');
    expect(stranded[0]).toContain('could not be read');
    expect(stranded[0]).not.toContain('0 pending');
    await adapter.disconnect();
  });

  // 【補足】ロールバック後に（キー付き台帳が既にある状態で）旧台帳が再作成されても報告すること。
  // ただしキー付き台帳は自分のカーソルを持っているので、損失の文言（再取得しない・カーソル間のメール）は出さない。
  it('a legacy ledger staged after a rollback is still reported (keyed ledger exists)', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const first = make({}, { log: (l: string) => lines.push(l) });
    await first.connect();
    await first.disconnect();
    expect(
      lines.filter((l) => l.includes('is stranded and not replayed')),
    ).toHaveLength(0);
    // A rollback stages a fresh legacy after the keyed ledger already exists.
    // ロールバックにより、キー付き台帳が既に存在する状態で新しい旧台帳が置かれる。
    writeFileSync(
      join(dirname(first.stateFile), 'managed-state.json'),
      JSON.stringify(legacyState(1, 0)),
    );
    lines.length = 0;
    const second = make({}, { log: (l: string) => lines.push(l) });
    await second.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('1 pending');
    // Roll-forward: the keyed ledger keeps its own cursor (below the legacy
    // cursor) and re-fetches, so the loss clauses must NOT fire (R1-2).
    //
    // 日本語
    // ロールフォワード: キー付き台帳は自分のカーソル（旧カーソルより下）を保持して再取得するので、損失の文言は出てはならない（R1-2）。
    expect(stranded[0]).not.toContain('re-fetch');
    expect(stranded[0]).not.toContain('Mail between the legacy cursor');
    await second.disconnect();
  });

  // 【補足】受領確認が確定済み（accepted/rejected）の送信セグメントしか無い旧台帳は、outbound を 0 件と報告し、配信状態不明の損失とは言わないこと。
  it('reports settled-receipt outbound as zero, not an unknown-status loss', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({
        ...legacyState(0, 0),
        outbound: [
          {
            deliveryId: 'd-a',
            ordinal: 0,
            messageId: '<a@x>',
            receipt: {
              outcome: 'accepted',
              ordinal: 0,
              providerMessageId: '<a@x>',
              acceptedAt: 1,
            },
          },
          {
            deliveryId: 'd-r',
            ordinal: 1,
            messageId: '<r@x>',
            receipt: { outcome: 'rejected' },
          },
        ],
      }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('0 outbound');
    expect(stranded[0]).not.toContain('unknown delivery status');
    await adapter.disconnect();
  });

  // 【補足】サーバー側がより高い世代（2）を持っているのに、新規台帳が世代 1 で登録しようとすると拒否されること（世代フェンスの前提確認）。
  it('a fresh generation-1 ledger is refused when the server holds a higher generation', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    plane.enforceGenerationFence = true;
    plane.highestGeneration = 2;
    const adapter = make();
    await expect(adapter.connect()).rejects.toThrow();
    expect(plane.registrations).toContainEqual({ accountGeneration: 1 });
  });

  // 【補足】旧台帳の世代（2）を初期値として引き継ぐので、アップグレード後もサーバーの世代フェンスを通過して登録できること。
  // 引き継ぐのは世代番号だけで、pending やカーソルは取り込まない。
  it('seeds the legacy generation so a re-keyed mailbox still registers after upgrade', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    plane.enforceGenerationFence = true;
    plane.highestGeneration = 2;
    const adapter = make();
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), generation: 2 }),
    );
    await adapter.connect();
    expect(plane.registrations).toContainEqual({ accountGeneration: 2 });
    expect(state(adapter).generation).toBe(2);
    // Seeding the counter adopts no pending/cursor state.
    // カウンターを引き継いでも、pending やカーソルの状態は何も取り込まない。
    expect(state(adapter).pending).toEqual([]);
    await adapter.disconnect();
  });

  // 【補足】旧台帳の世代が整数でない（2.5）場合は引き継がないこと。引き継ぐと新しい台帳が検証に通らず、次回から読めなくなる。
  it('does not seed a non-integer legacy generation that would brick the fresh ledger', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const first = make();
    const dir = dirname(first.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), generation: 2.5 }),
    );
    await first.connect();
    // A float generation is not a safe integer: seeding it would persist a
    // state the validator rejects on the next load, bricking the ledger.
    //
    // 日本語
    // 小数の世代は安全な整数ではない: それを引き継ぐと次回読み込み時に検証関数が拒否する状態を永続化してしまい、台帳が使えなくなる。
    expect(state(first).generation).toBe(1);
    await first.disconnect();
    const second = make();
    await second.connect();
    expect(state(second).generation).toBe(1);
    await second.disconnect();
  });

  // 【補足】connect() の途中（register の最中）でロックを失ったら、接続を失敗させること。
  // registerGate で register を止め、その間に lockCompromised を発生させてから再開している。
  it('rejects when the lock is lost during connection', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    let release!: () => void;
    plane.registerGate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const enteredP = new Promise<void>((r) => {
      entered = r;
    });
    plane.registerEntered = entered;
    const adapter = make();
    const connecting = adapter.connect();
    await enteredP;
    lockCompromised!();
    release();
    await expect(connecting).rejects.toThrow(/stopped during connection/);
  });

  // 【補足】初回起動が失敗した（register が失敗）場合は旧台帳を退避せずに残すこと。ロールバックで旧ビルドに戻したときに使えるようにするため。
  it('a failed first start leaves the legacy unarchived for a rollback', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make();
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify(legacyState(1, 0)),
    );
    plane.failRegisters = 1;
    await expect(adapter.connect()).rejects.toThrow();
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
    expect(
      readdirSync(dir).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(0);
  });

  // 【補足】1 つ目の登録 A が旧台帳を退避した後でも、同じテナント・チャンネルの 2 つ目の登録 B が、退避ファイル等から
  // 世代の最高値（2）を引き継いで登録できること。制御プレーンの世代は (tenant, channel) 単位で共有されるため。
  it('a second registration seeds the archived generation high-water', async () => {
    plane.enforceGenerationFence = true;
    plane.highestGeneration = 2;
    plane.destinationKey = 'cp|tenant-a|chan|actor-a|ws|.';
    const a = make();
    const dir = dirname(a.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), generation: 2 }),
    );
    await a.connect();
    expect(plane.registrations).toContainEqual({ accountGeneration: 2 });
    // A archived the literal legacy on its successful start.
    // A は起動に成功した時点で旧台帳そのものを退避した。
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(false);
    await a.disconnect();
    // B is a different actor/workspace of the same tenant/channel: it shares
    // the control plane's generation row but keys a different ledger, and the
    // literal legacy is gone — the seed must come from the archives/siblings.
    //
    // 日本語
    // B は同じテナント・チャンネルの別のアクター/ワークスペース: 制御プレーンの世代の行は共有するが、キー付けされる台帳は別で、
    // 旧台帳そのものは既に無い — 初期値は退避ファイルや兄弟台帳から得なければならない。
    plane.destinationKey = 'cp|tenant-a|chan|actor-b|ws|.';
    const b = make();
    await b.connect();
    expect(b.stateFile).not.toBe(a.stateFile);
    expect(plane.registrations.at(-1)).toEqual({ accountGeneration: 2 });
    expect(state(b).generation).toBe(2);
    await b.disconnect();
  });

  // 【補足】退避ファイルの世代（4）がどのキー付き台帳よりも高い場合、2 つ目の登録はその値を初期値にすること。
  it('a second registration seeds from an archive that outranks every ledger', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor-a|ws|.';
    const a = make();
    await a.connect();
    const dir = dirname(a.stateFile);
    await a.disconnect();
    // The rollback case: an archive carries a generation above A's keyed ledger
    // (the pre-upgrade build advanced it, then the file was archived), so the
    // archive arm — not any live ledger — must decide the seed.
    //
    // 日本語
    // ロールバックのケース: 退避ファイルが A のキー付き台帳より高い世代を持つ（アップグレード前のビルドが世代を進め、
    // その後ファイルが退避された）ので、初期値を決めるのは稼働中のどの台帳でもなく退避ファイルである。
    writeFileSync(
      join(dir, 'managed-state.json.stranded-fixture'),
      JSON.stringify({ ...legacyState(0, 0), generation: 4 }),
    );
    plane.enforceGenerationFence = true;
    plane.highestGeneration = 4;
    plane.destinationKey = 'cp|tenant-a|chan|actor-b|ws|.';
    const b = make();
    await b.connect();
    expect(plane.registrations.at(-1)).toEqual({ accountGeneration: 4 });
    expect(state(b).generation).toBe(4);
    await b.disconnect();
  });

  // 【補足】初回起動が失敗した後の再試行でも、旧台帳の損失に関する文言を繰り返し出すこと。
  // ただし再試行では、初回に UID 5 で固定（pin）された台帳を読み込むので、損失の範囲は 5 までと書き、
  // その後に届いたメール（UID 6）を損失扱いしたり、「新しい台帳」と書いたりしないこと。UID 6 は次のポーリングで受理される。
  it('repeats the loss clauses on the retry after a failed first start', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const first = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(first.stateFile);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 5; i++) append(raw(`retry-${i}`));
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(1, 0), lastUid: 2 }),
    );
    plane.failRegisters = 1;
    await expect(first.connect()).rejects.toThrow();
    const s1 = lines.filter((l) => l.includes('is stranded and not replayed'));
    expect(s1[0]).toContain('does not re-fetch them');
    expect(s1[0]).toContain(
      'Mail between the legacy cursor (UID 2) and the pinned cursor (UID 5)',
    );
    await first.disconnect();
    // Mail arrives after the failed start. The retry loads the ledger pinned to
    // 5, so the notice must bound the lost window by 5 (not claim the new mail
    // is lost) and must not describe the loaded ledger as a fresh one.
    //
    // 日本語
    // 失敗した起動の後にメールが届く。再試行は 5 に固定された台帳を読み込むので、通知は失われた時間窓の上限を 5 としなければならず
    // （新しいメールが失われたと主張してはならない）、読み込んだ台帳を新規のものとして説明してもいけない。
    append(raw('retry-after'));
    lines.length = 0;
    const second = make({}, { log: (l: string) => lines.push(l) });
    await second.connect();
    const s2 = lines.filter((l) => l.includes('is stranded and not replayed'));
    expect(s2).toHaveLength(1);
    expect(s2[0]).toContain('so they are not re-fetched');
    expect(s2[0]).toContain("this ledger's cursor (UID 5)");
    expect(s2[0]).toContain(
      'Mail between the legacy cursor (UID 2) and the pinned cursor (UID 5)',
    );
    expect(s2[0]).not.toContain('fresh ledger');
    expect(s2[0]).not.toContain('UID 6');
    // The mail above the pinned cursor is admitted by the next poll, not lost.
    // 固定されたカーソルより上のメールは次のポーリングで受理され、失われない。
    await second.tick();
    expect(plane.events).toHaveLength(1);
    await second.disconnect();
  });

  // 【補足】旧台帳の退避（リネーム）に失敗した場合、ログに出して旧台帳をそのまま残し、次の起動で再度報告すること（起動自体は失敗させない）。
  // archiveStrandedLegacy をスパイで undefined（失敗）を返すように差し替えている。
  it('logs and keeps the legacy when the archive rename fails', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify(legacyState(1, 0)),
    );
    const store = (
      adapter as unknown as {
        store: { archiveStrandedLegacy(): string | undefined };
      }
    ).store;
    const spy = vi
      .spyOn(store, 'archiveStrandedLegacy')
      .mockReturnValue(undefined);
    try {
      await adapter.connect();
      expect(
        lines.some((l) => l.includes('could not archive the legacy ledger')),
      ).toBe(true);
      expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
      expect(
        readdirSync(dir).filter((f) =>
          f.startsWith('managed-state.json.stranded-'),
        ),
      ).toHaveLength(0);
      await adapter.disconnect();
      // The kept legacy is reported again on the next start.
      // 残された旧台帳は、次の起動で再び報告される。
      lines.length = 0;
      const second = make({}, { log: (l: string) => lines.push(l) });
      await second.connect();
      expect(
        lines.filter((l) => l.includes('is stranded and not replayed')),
      ).toHaveLength(1);
      await second.disconnect();
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】メールボックスの世代変更時、アカウント世代を 1 つずつ進めるのではなく、ディレクトリ内で永続化されている最高値（3）まで
  // 一気に進めること。世代 2 で登録しようとするとサーバーのフェンスで 409 になってしまうため。
  it('the epoch branch clamps a multi-generation lag to the durable high-water', async () => {
    plane.destinationKey = 'cp|tenant-a|chan|actor-a|ws|.';
    const a = make();
    await a.connect();
    const dir = dirname(a.stateFile);
    // A sibling registration advanced the shared row to 3 while A was down.
    // A が停止している間に、兄弟の登録が共有の行を 3 まで進めた。
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), generation: 3 }),
    );
    await a.disconnect();
    plane.enforceGenerationFence = true;
    plane.highestGeneration = 3;
    box.epoch = 3n;
    box.messages.clear();
    box.next = 1;
    // A loads its generation-1 ledger; the epoch branch must jump to the
    // high-water (3), not register generation 2 and meet a 409 before the seed.
    //
    // 日本語
    // A は世代 1 の台帳を読み込む。世代変更の分岐は最高値（3）へ一気に進まなければならず、世代 2 を登録して初期値の反映前に 409 に出会ってはならない。
    const a2 = make();
    await a2.connect();
    expect(plane.registrations.at(-1)).toEqual({ accountGeneration: 3 });
    expect(state(a2).generation).toBe(3);
    await a2.disconnect();
  });

  // 【補足】読み込んだ台帳の世代が兄弟登録の最高値より遅れている場合、世代を最高値に引き上げ（修復）、
  // 旧世代で準備された（もう登録できない）占有はログに出して破棄すること。そうしないと起動のたびに詰まる。
  it('heals a lagging loaded ledger and drops its dead staged claims visibly', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor-a|ws|.';
    const a = make({}, { log: (l: string) => lines.push(l) });
    await a.connect();
    const dir = dirname(a.stateFile);
    const sA = state(a);
    sA.pending = [{ uid: 1, eventId: '1:1' }];
    sA.lastUid = 1;
    writeFileSync(a.stateFile, JSON.stringify(sA));
    // A sibling of the same mailbox advanced the shared row to 2.
    // 同じメールボックスの兄弟が、共有の行を 2 に進めた。
    writeFileSync(
      join(dir, 'managed-state-aaaaaaaaaaaaaaaa.json'),
      JSON.stringify({ ...legacyState(0, 0), generation: 2 }),
    );
    await a.disconnect();
    plane.enforceGenerationFence = true;
    plane.highestGeneration = 2;
    lines.length = 0;
    // A2 loads the generation-1 ledger with a staged claim, epoch unchanged.
    // The claim's generation can never be registered (the row is ahead), so it
    // is dead: heal to 2 and drop it visibly rather than wedge on every start.
    //
    // 日本語
    // A2 は準備済みの占有を持つ世代 1 の台帳を読み込む（メールボックスの世代は変わらない）。その占有の世代はもう決して登録できない
    // （行のほうが先に進んでいる）ので、死んでいる: 起動のたびに詰まるのではなく、2 に修復して目に見える形で破棄する。
    const a2 = make({}, { log: (l: string) => lines.push(l) });
    await a2.connect();
    expect(state(a2).generation).toBe(2);
    expect(state(a2).pending).toEqual([]);
    expect(plane.registrations.at(-1)).toEqual({ accountGeneration: 2 });
    expect(lines.some((l) => l.includes('admit nothing further'))).toBe(true);
    await a2.disconnect();
  });

  // 【補足】再試行時のカーソルが旧カーソルと等しい（両方 0）場合は、スキップされたオフライン時間窓は無いので、その文言を出さないこと。
  // 失敗した起動の後に届いたメールは、次のポーリング（カーソル + 1 から）で受理される。
  it('does not claim a skipped offline window when the retry cursor equals the legacy cursor', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const first = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(first.stateFile);
    mkdirSync(dir, { recursive: true });
    // Quiescent upgrade: the legacy cursor sits at the tip (0); the first start
    // pins the fresh ledger to that same tip, then fails at registration.
    //
    // 日本語
    // 静穏なアップグレード: 旧カーソルは最新位置（0）にある。最初の起動は新しい台帳を同じ最新位置に固定し、その後登録で失敗する。
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), lastUid: 0 }),
    );
    plane.failRegisters = 1;
    await expect(first.connect()).rejects.toThrow();
    await first.disconnect();
    // Mail arrives after the failed start; the retry cursor still equals the
    // legacy cursor, so the next poll (cursor + 1) admits it — no skipped window.
    //
    // 日本語
    // 失敗した起動の後にメールが届く。再試行時のカーソルは旧カーソルとまだ等しいので、次のポーリング（カーソル + 1）がそれを受理する — スキップされる時間窓は無い。
    append(raw('after-failed-start'));
    lines.length = 0;
    const second = make({}, { log: (l: string) => lines.push(l) });
    await second.connect();
    const s2 = lines.filter((l) => l.includes('is stranded and not replayed'));
    expect(s2).toHaveLength(1);
    expect(s2[0]).not.toContain('Mail between the legacy cursor');
    await second.tick();
    expect(plane.events.length).toBeGreaterThan(0);
    await second.disconnect();
  });

  // 【補足】読めない旧台帳があり、かつサーバーが新規の世代を拒否して起動できない場合、ログに
  // 「再起動前に復元または修復すること」「それが唯一のローカルコピーであること」という対処手順を含めること。
  it('an unreadable legacy carries a restore instruction when the row refuses the fresh generation', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    plane.enforceGenerationFence = true;
    plane.highestGeneration = 2;
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'managed-state.json'), '{not json');
    await expect(adapter.connect()).rejects.toThrow();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).toContain('restore or repair it before restarting');
    expect(stranded[0]).toContain('only local copy');
  });

  // 【補足】読めない旧台帳は退避せず元の場所に残すこと（運用者が修復できるように）。
  it('keeps an unreadable legacy in place for repair instead of archiving it', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'managed-state.json'), '{not json');
    await adapter.connect();
    // The repair target stays at the printed path; archiving it would
    // invalidate the restore instruction and make the warning permanent.
    //
    // 日本語
    // 修復対象はログに出したパスに残る。退避してしまうと復元手順が無効になり、警告が永遠に消えなくなる。
    expect(existsSync(join(dir, 'managed-state.json'))).toBe(true);
    expect(
      readdirSync(dir).filter((f) =>
        f.startsWith('managed-state.json.stranded-'),
      ),
    ).toHaveLength(0);
    expect(
      lines.some((l) => l.includes('restore or repair it before restarting')),
    ).toBe(true);
    await adapter.disconnect();
  });

  // 【補足】起動中だけでなく、実行時にメールボックスを開き直したとき（IMAP 接続が使えなくなった後の tick）にも、
  // 読めない世代の取得元ファイルをログで名指しすること。起動時のログは 1 回だけ（修復処理で重複して出さない）。
  it('names an unreadable generation source on a runtime mailbox reopen', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    const corrupt = join(dir, 'managed-state-aaaaaaaaaaaaaaaa.json');
    writeFileSync(corrupt, '{not json');
    await adapter.connect();
    // Exactly one line per start: openMailbox names it, the heal does not re-log.
    // ちょうど 1 起動につき 1 行: openMailbox がそれを名指しし、修復処理は再度ログに出さない。
    expect(
      lines.filter((l) => l.includes('could not read the generation source')),
    ).toHaveLength(1);
    lines.length = 0;
    // Force a runtime reopen: tick() re-enters openMailbox without connect().
    // 実行時の開き直しを強制する: tick() は connect() を経ずに openMailbox に再び入る。
    (adapter as unknown as { imap: { usable: boolean } }).imap.usable = false;
    await adapter.tick();
    expect(
      lines.filter(
        (l) =>
          l.includes('could not read the generation source') &&
          l.includes(corrupt),
      ),
    ).toHaveLength(1);
    await adapter.disconnect();
  });

  // 【補足】旧カーソル 0・メールボックスも空（最新位置 0）の静穏なアップグレードでは、損失は無いのでオフライン時間窓の文言を出さないこと。
  it('does not report a skipped offline window for a lossless quiescent upgrade', async () => {
    const lines: string[] = [];
    plane.destinationKey = 'cp|tenant-a|chan|actor|ws|.';
    const adapter = make({}, { log: (l: string) => lines.push(l) });
    const dir = dirname(adapter.stateFile);
    mkdirSync(dir, { recursive: true });
    // Quiescent at the pre-upgrade cursor: legacy lastUid 0, empty mailbox (tip
    // 0). Nothing arrived while down, so the upgrade skipped no offline window.
    //
    // 日本語
    // アップグレード前のカーソルで静穏: 旧台帳の lastUid は 0、メールボックスは空（最新位置 0）。停止中に何も届いていないので、
    // アップグレードはオフラインの時間窓を何もスキップしていない。
    writeFileSync(
      join(dir, 'managed-state.json'),
      JSON.stringify({ ...legacyState(0, 0), lastUid: 0 }),
    );
    await adapter.connect();
    const stranded = lines.filter((l) =>
      l.includes('is stranded and not replayed'),
    );
    expect(stranded).toHaveLength(1);
    expect(stranded[0]).not.toContain('Mail between the legacy cursor');
    await adapter.disconnect();
  });
});
