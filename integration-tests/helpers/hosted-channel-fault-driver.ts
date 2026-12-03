/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// FG7 (issue #13802): the parametric driver of the channel fault gates. One
// run executes one phase of one case; phases compose across runs through the
// adapter's real persisted state, so every restart is a genuine cold load.
// Embedded: the lose-once reverse proxy in front of the control plane's
// internal listener, the real ManagedEmailAdapter with scripted IMAP and
// scriptable SMTP deps, and a recording control-plane client wrapping the
// production HttpManagedChannelControlPlane (the probe/resend probes fetch
// the surface directly). Orchestrated by HostedChannelFaultGatesIT /
// HostedChannelProcessCrashIT, which read `resultFile` and the FG7_* markers.
//
// 日本語
// FG7（issue #13802）: チャネルのフォールトゲートを担うパラメーター化されたドライバー。1 回の実行で、1 つの
// ケースの 1 つのフェーズ（phase）を実行する。フェーズは、アダプターが実際に永続化した状態を通じて複数回の実行に
// またがって組み合わされるので、すべての再起動は本物のコールドロードになる。
// 内蔵しているもの: コントロールプレーンの内部リスナーの前に置く「1 回だけ応答を失う」リバースプロキシ、
// 台本化した IMAP と挙動を指定できる SMTP の依存を持つ本物の ManagedEmailAdapter、そして本番の
// HttpManagedChannelControlPlane を包んで記録するコントロールプレーンのクライアント（probe / resend の
// 検査はその API を直接呼ぶ）。HostedChannelFaultGatesIT / HostedChannelProcessCrashIT（Java）が
// オーケストレーションし、`resultFile` と FG7_* マーカー（標準出力）を読む。
//
// 【補足】このファイルの役割: メールチャネル（managed-email）の受信 → 承認（admit）→ 配信の取得（claim）→
// SMTP 送信 → 受領通知（receipt）の各段階で応答喪失・プロセス停止などのフォールトを起こし、
// 「メールが二重に送られない」「確実に 1 回だけ配信される（exactly-once）」ことを検証する。
// 設計は docs/design/2026-10-10-channel-fault-gates.md。Java 側は HostedChannelGateSupport.java から
// `node --import tsx` でこのファイルを起動する。

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
// The integration-tests root declares no workspace dependencies, so the
// adapter comes from the sibling package's build output directly — the same
// artifact `qwen channel managed-email` runs.
// integration-tests のルートはワークスペースの依存を宣言していないので、アダプターは兄弟パッケージの
// ビルド出力から直接取り込む — `qwen channel managed-email` が実行するのと同じ成果物。
import {
  createManagedEmailDeps,
  ManagedEmailAdapter,
  type ManagedChannelControlPlane,
  type ManagedChannelPolicy,
  type ManagedClaimedDelivery,
  type ManagedInboundEvent,
  type ManagedReceipt,
} from '../../packages/channels/email/dist/index.js';
// The production adapter client, so the gate's wire shape can never drift
// from the shape production uses.
// 本番のアダプタークライアント。これを使うことで、ゲートの通信形式が本番の形式からずれることはない。
import { HttpManagedChannelControlPlane } from '../../packages/cli/src/commands/channel/managed-channel-client.js';
import { relayUpstream } from './hosted-relay-headers.js';

// 【補足】Java 側が書く設定 JSON（process.argv[2]）。phase が実行するフェーズ:
//   admit = 受信メールを承認させるまで、admit-attempt = 承認を 1 回だけ試みる、full-turn = 受信から送信・受領まで、
//   pull / pull-parked / pull-terminate = 配信の取得と送信（停止・強制終了の各変種）、resume-cold = コールド起動での再開、
//   probe = 計画外の序数での受領通知が拒否されるか、resend = 再送が 1 回だけ確定するか。
interface DriverConfig {
  phase:
    | 'admit'
    | 'admit-attempt'
    | 'full-turn'
    | 'pull'
    | 'pull-parked'
    | 'pull-terminate'
    | 'resume-cold'
    | 'probe'
    | 'resend';
  faultCase: string;
  tenantId: string;
  channelId: string;
  actorId: string;
  workspaceId: string;
  cwdRelative: string;
  /** The control plane's internal listener base URL (the proxy target). （コントロールプレーンの内部リスナーのベース URL。プロキシの転送先。） */
  internalUrl: string;
  stateDir: string;
  mailboxAddress: string;
  /** The scripted inbound's UID; distinct UIDs are distinct platform events. （台本の受信メールの UID。UID が異なれば別のプラットフォームイベントになる。） */
  mailUid?: number;
  /** The scripted inbound sender; empty mailbox when omitted. （台本の受信メールの送信者。省略時はメールボックスが空になる。） */
  sender?: string;
  subject?: string;
  bodyText?: string;
  /** Drop the first armed answer of this verb. （この操作（verb）の、最初の有効な応答を捨てる。） */
  dropVerb?: DropVerb;
  /** Fake SMTP behaviour. （フェイク SMTP の振る舞い。） */
  smtpMode?: SmtpMode;
  /** The file whose creation releases a parked send. （作成されると、停止中の送信を再開させるファイル。） */
  smtpReleaseFile?: string;
  /**
   * After the send is recorded, hold the receipt behind this file: the
   * SIGSTOP case freezes the process inside the hold, settles by lease,
   * then lets the honest receipt cross.
   *
   * 日本語
   * 送信が記録された後、このファイルが現れるまで受領通知を保留する: SIGSTOP のケースはこの保留の中で
   * プロセスを凍結し、リース（lease）切れで確定させ、その後で本来の受領通知を通す。
   */
  holdAfterSendFile?: string;
  expectDelivery?: boolean;
  /** The settled send count of this phase (multi-delivery pulls). （このフェーズで確定すべき送信数。複数配信の取得用。） */
  expectedSends?: number;
  /**
   * Zero-send loops that must outlive the armed fault, then a few extra
   * ticks: the phase ends only after the armed drop has fired.
   *
   * 日本語
   * 送信ゼロのループを、仕掛けたフォールトが発火するまで続け、その後さらに数回ティックする:
   * フェーズは、仕掛けた応答破棄が発火した後にだけ終わる。
   */
  holdAfterDrop?: boolean;
  /**
   * With `holdAfterDrop`, keep the zero-send loop alive past the drop and
   * across a control-plane bounce until this file exists: the crash case's
   * warm retries must prove they reach the fresh generation.
   *
   * 日本語
   * `holdAfterDrop` と併用し、送信ゼロのループを応答破棄の後も、コントロールプレーンの再起動をまたいで、
   * このファイルが存在するまで生かしておく: クラッシュのケースでは、ウォームな再試行が新しい世代
   * （再起動後のプロセス）に届くことを証明しなければならない。
   */
  holdUntilFile?: string;
  maxTicks?: number;
  /** Exit the run as soon as one receipt post hard-fails (restart cases). （受領通知の送信が 1 回でも決定的に失敗したら、すぐに実行を終える（再起動のケース用）。） */
  exitAfterFirstReceiptError?: boolean;
  /** resend phase: the original delivery to resend. （resend フェーズ: 再送する元の配信。） */
  resendDeliveryId?: string;
  /** probe phase: the claimed delivery the wrong ordinal arrives for. （probe フェーズ: 誤った序数の受領通知が届く、取得済みの配信。） */
  probeDeliveryId?: string;
  resultFile: string;
}

// 【補足】Verb はプロキシが識別するコントロールプレーン操作、DropVerb は応答を捨てられる操作、
// SmtpMode はフェイク SMTP の挙動（ok = 即送信、park = 解放ファイルまで停止、accept-timeout = 送信後にタイムアウトを装う）。
type Verb = 'register' | 'inbound' | 'claim' | 'receipt' | 'resend';
type DropVerb = 'inbound' | 'claim' | 'receipt';
type SmtpMode = 'ok' | 'park' | 'accept-timeout';

// 【補足】プロキシを通った 1 回の中継の記録（操作、何回目か、捨てたか、上流のステータス、時刻）。
interface RelayRecord {
  verb: Verb;
  attempt: number;
  dropped: boolean;
  status: number;
  ts: number;
}

// 【補足】resultFile に書き出す結果。Java 側はここから送信数・受領・承認された入力 ID などを読んで検証する。
interface Results {
  faultCase: string;
  relays: RelayRecord[];
  sends: Array<{ messageId: string; to: string; text: string }>;
  receipts: Array<{ deliveryId: string; outcome: string }>;
  receiptErrors: number;
  admissionInputIds: string[];
  resent?: {
    deliveryId: string;
    resentFrom: string;
    possibleDuplicate: boolean;
  };
  claimResponses: Array<{
    deliveryId: string;
    segments: Array<{ ordinal: number; segmentId: string }>;
  }>;
  probeStatus?: number;
  probeErrorCode?: string;
  pendingAfterAttempt?: number;
}

/**
 * The production client of the trusted adapter surface, wrapped so every
 * outcome is also written into the results file: the assertions read
 * identities and counts from it; the rest rides as red-lane forensics in
 * the failure dump the ITs attach.
 *
 * 日本語
 * 信頼されたアダプター向け API の本番クライアントを包み、すべての結果を結果ファイルにも書き込むようにしたもの:
 * アサーションは ID や回数をそこから読み、それ以外は IT（Java の結合テスト）が添付する失敗時ダンプの
 * 調査用情報（red-lane forensics）として載る。
 * 【補足】デコレーター（委譲）パターン: 各メソッドは delegate に処理を任せ、前後で結果を記録するだけ。
 */
class RecordingControlPlane implements ManagedChannelControlPlane {
  private readonly delegate: HttpManagedChannelControlPlane;

  constructor(
    baseUrl: string,
    tenantId: string,
    actorId: string,
    channelId: string,
    workspaceId: string,
    cwdRelative: string,
    private readonly results: Results,
  ) {
    this.delegate = new HttpManagedChannelControlPlane({
      baseUrl,
      tenantId,
      channelId,
      actorId,
      workspaceId,
      cwdRelative,
    });
  }

  register(request: {
    platform: 'email';
    accountId: string;
    accountGeneration: number;
    policy: ManagedChannelPolicy;
  }): Promise<void> {
    return this.delegate.register(request);
  }

  disconnect(): Promise<void> {
    return this.delegate.disconnect();
  }

  async submitInbound(event: ManagedInboundEvent) {
    const admitted = await this.delegate.submitInbound(event);
    this.results.admissionInputIds.push(admitted.inputId);
    return admitted;
  }

  async claimDeliveries(limit: number): Promise<ManagedClaimedDelivery[]> {
    const deliveries = await this.delegate.claimDeliveries(limit);
    for (const delivery of deliveries) {
      this.results.claimResponses.push({
        deliveryId: delivery.deliveryId,
        segments: delivery.segments.map((segment) => ({
          ordinal: segment.ordinal,
          segmentId: segment.segmentId,
        })),
      });
      console.log(`FG7_CLAIMED ${delivery.deliveryId}`);
    }
    return deliveries;
  }

  async receipt(deliveryId: string, receipt: ManagedReceipt): Promise<void> {
    try {
      await this.delegate.receipt(deliveryId, receipt);
    } catch (cause) {
      this.results.receiptErrors += 1;
      throw cause;
    }
    this.results.receipts.push({ deliveryId, outcome: receipt.outcome });
  }
}

// 【補足】台本どおりに振る舞うフェイク IMAP クライアント。source が null なら空のメールボックス、
// そうでなければ UID = uid のメール 1 通だけを持つ。アダプターが使うメソッド（connect / mailboxOpen /
// status / search / fetchAll / fetchOne / close）だけを実装している。
class FakeImap extends EventEmitter {
  usable = false;
  constructor(
    private readonly source: Buffer | null,
    private readonly uid: number,
  ) {
    super();
  }
  async connect() {
    this.usable = true;
  }
  async mailboxOpen() {
    // A fresh mailbox is empty at open: the scripted message arrives after
    // the initial cursor (`status` reports it), or the adapter's bootstrap
    // skips it as history it never saw.
    // 新しいメールボックスは開いた時点では空: 台本のメッセージは初期カーソルの後に届く（`status` がそれを報告する）。
    // そうしないと、アダプターの初回起動処理が、それを「見たことのない過去の履歴」として読み飛ばしてしまう。
    return { uidValidity: '7', uidNext: 1 };
  }
  async status() {
    return {
      uidNext: this.source === null ? 1 : this.uid + 1,
      uidValidity: '7',
      messages: this.source === null ? 0 : 1,
    };
  }
  async search(query: { uid: string }) {
    const [start, end] = query.uid.split(':').map(Number);
    return this.source !== null && this.uid >= start && this.uid <= end
      ? [this.uid]
      : [];
  }
  async fetchAll(uids: number[]) {
    return uids.map((uid) => ({ uid, size: this.source!.length }));
  }
  async fetchOne(
    uid: number,
    query: { headers?: boolean; source?: { maxLength: number } },
  ) {
    if (this.source === null || uid !== this.uid) return false;
    if (query.headers)
      return {
        uid,
        headers: Buffer.from(
          this.source.toString('utf8').split('\r\n\r\n')[0] + '\r\n\r\n',
        ),
      };
    return { uid, source: this.source.subarray(0, query.source?.maxLength) };
  }
  close() {
    this.usable = false;
  }
}

/* TS-private at compile time only: the phases below drive the adapter one
 * half-step at a time (inbound poll without the outbox pull), and peek at
 * the pending ledger. Choreography selectors, never gate evidence.
 *
 * 日本語
 * コンパイル時にだけ TS の private であるもの: 下のフェーズはアダプターを半歩ずつ動かし（送信箱の取得なしで
 * 受信のポーリングだけ）、保留中の台帳を覗く。これは進行を制御するための手段であって、ゲートの証拠には決して使わない。
 * 【補足】TypeScript の `private` は実行時には存在しないので、型を付け替えれば外から呼べる。 */
interface AdapterInternals {
  state?: { pending: Array<unknown> };
  poll(): Promise<void>;
}

const config = JSON.parse(
  await readFile(process.argv[2]!, 'utf8'),
) as DriverConfig;
// 【補足】maxTicks はループの最大ティック数（既定 40）。attempts は操作ごとの試行回数、
// droppedForVerb は指定操作の応答をすでに 1 回捨てたかどうか（0 / 1）。
const maxTicks = config.maxTicks ?? 40;
await mkdir(config.stateDir, { recursive: true });

const results: Results = {
  faultCase: config.faultCase,
  relays: [],
  sends: [],
  receipts: [],
  receiptErrors: 0,
  admissionInputIds: [],
  claimResponses: [],
};
const attempts = new Map<Verb, number>();
let droppedForVerb = 0;

// 【補足】HTTP メソッドとパスから、コントロールプレーンのどの操作かを判定する（該当しなければ null）。
function verbOf(method: string | undefined, pathname: string): Verb | null {
  if (method === 'PUT') return 'register';
  if (pathname.endsWith('/inbound')) return 'inbound';
  if (pathname.endsWith('/deliveries:claim')) return 'claim';
  if (pathname.includes(':receipt')) return 'receipt';
  if (pathname.includes(':resend')) return 'resend';
  return null;
}

// 【補足】アダプターとコントロールプレーンの間に置く「1 回だけ応答を失う」リバースプロキシ。
// リクエストをそのまま上流に転送し、応答を受け取った「後で」、指定された操作の最初の有効な応答だけを
// 捨てる（接続を破棄する）。上流ではすでに処理が確定しているので、アダプターは効果ではなく ID で
// 回復しなければならない（同じ ID で再送し、二重処理しないこと）。
// createServer のコールバックは Promise を返せないので、`void (async () => { ... })()` で非同期処理を起動している。
const proxy = createServer((req, res) => {
  void (async () => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const target = new URL(req.url!, config.internalUrl);
      const upstream = await fetch(target, {
        method: req.method,
        headers: {
          'content-type': 'application/json',
          'x-qwen-tenant-id': config.tenantId,
        },
        body: body.length ? body : undefined,
        // A pure safety net, far past any attach cost; never a gate knob.
        // 純粋な安全網で、どんな接続コストよりもずっと長い。ゲートの調整つまみではない。
        signal: AbortSignal.timeout(120_000),
      });
      const answer = Buffer.from(await upstream.arrayBuffer());
      const verb = verbOf(req.method, target.pathname);
      if (verb !== null) {
        const attempt = (attempts.get(verb) ?? 0) + 1;
        attempts.set(verb, attempt);
        // A claim arm must catch the answer that carries the delivery, not
        // the empty scans ahead of the plan; the other verbs are singular.
        // claim の仕掛けは、計画より前の空振りのスキャンではなく、配信を運ぶ応答を捕まえなければならない。
        // 他の操作は 1 回きりなので、成功応答ならそのまま対象になる。
        let armed = upstream.ok;
        if (verb === 'claim') {
          try {
            const body = JSON.parse(answer.toString('utf8')) as {
              deliveries?: unknown[];
            };
            armed = (body.deliveries?.length ?? 0) > 0;
          } catch {
            armed = false;
          }
        }
        const drop = config.dropVerb === verb && droppedForVerb === 0 && armed;
        if (drop) droppedForVerb = 1;
        results.relays.push({
          verb,
          attempt,
          dropped: drop,
          status: upstream.status,
          ts: Date.now(),
        });
        if (drop) {
          // The committed answer is consumed upstream; the adapter sees a
          // transport failure and must recover by identity, not by effect.
          // 確定した応答は上流で消費済み。アダプターには通信障害に見え、効果ではなく ID によって回復しなければならない。
          res.destroy();
          console.log(`FG7_DROPPED ${verb}`);
          return;
        }
      }
      relayUpstream(res, upstream, answer);
    } catch (cause) {
      // A controller restart or a client abort makes one relay die; the
      // adapter sees a transport failure, which is its own retry signal.
      // The cause must reach the log — an injected drop and a misrouted
      // relay read identically at the client without it. The useful half
      // lives on cause.cause ("fetch failed" alone says nothing).
      // コントローラーの再起動やクライアントの中断で、1 回の中継が失敗することがある。アダプターには通信障害に
      // 見え、それ自体が再試行の合図になる。原因はログに残さなければならない — それが無いと、注入した応答破棄と
      // 誤った経路への中継が、クライアントからは同じに見えてしまう。有用な情報は cause.cause にある
      // （"fetch failed" だけでは何もわからない）。
      console.log(
        `FG7_RELAY_FAILED ${String(cause)}${
          cause instanceof Error && cause.cause
            ? ` cause: ${String(cause.cause)}`
            : ''
        }`,
      );
      res.destroy();
    }
  })();
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const proxyAddress = proxy.address();
assert(proxyAddress && typeof proxyAddress !== 'string');
const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;
const channelRoot = `${proxyUrl}/internal/managed-channels/v1/channels/${encodeURIComponent(config.channelId)}`;
// 【補足】channelRoot はプロキシ経由のチャネル API のルート（probe / resend フェーズが直接呼ぶ）。
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function rawMail(): Buffer {
  // One platform event is one identity across every re-drive and restart:
  // the Message-ID is deterministic per (channel, uid), or a resubmission
  // would mint a second route by content and double the sends the case
  // counts.
  // 1 つのプラットフォームイベントは、すべての再実行と再起動をまたいで 1 つの ID になる: Message-ID は
  // （チャネル, uid）ごとに決定的。そうしないと、再提出が内容から 2 つ目の経路を作り出し、ケースが数える
  // 送信数が倍になってしまう。
  // 【補足】RFC 5322 形式の生メール（ヘッダー + 空行 + 本文、改行は CRLF）を組み立てる。
  return Buffer.from(
    `From: ${config.sender}\r\nTo: ${config.mailboxAddress}\r\nSubject: ${config.subject}\r\nMessage-ID: <${config.channelId}-uid${config.mailUid ?? 1}@fg7.fixture>\r\nDate: Wed, 07 Oct 2026 12:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${config.bodyText}\r\n`,
    'utf8',
  );
}

// 【補足】フェイク SMTP クライアント。sendMail の流れ:
//   1. park モードなら解放ファイルができるまで停止（FG7_CLAIM_PARKED を出力）
//   2. 送信を results.sends に記録（FG7_SEND_DONE）
//   3. accept-timeout モードなら、送信済みなのにタイムアウトしたように ETIMEDOUT を投げる
//   4. pull-terminate フェーズなら結果を書き出して永久に待つ（Java がこのプロセスを kill する）
//   5. holdAfterSendFile があれば結果を書き出してから、そのファイルができるまで受領通知を保留する
function makeSmtp() {
  return {
    close() {},
    async sendMail(message: Record<string, unknown>) {
      const mode = config.smtpMode ?? 'ok';
      if (mode === 'park') {
        console.log('FG7_CLAIM_PARKED');
        for (;;) {
          const released = config.smtpReleaseFile
            ? await readFile(config.smtpReleaseFile)
                .then(() => true)
                .catch(() => false)
            : false;
          if (released) break;
          await sleep(100);
        }
      }
      results.sends.push({
        messageId: String(message['messageId']),
        to: JSON.stringify(message['to']),
        text: String(message['text']),
      });
      console.log(`FG7_SEND_DONE ${String(message['messageId'])}`);
      if (mode === 'accept-timeout') {
        throw Object.assign(new Error('FG7 provider answer timed out'), {
          code: 'ETIMEDOUT',
        });
      }
      if (config.phase === 'pull-terminate') {
        // The bytes reached the provider; the claim ends here. Java kills
        // this process at the marker, so the evidence lands before it.
        // バイト列はプロバイダーに届いた。取得（claim）はここで終わる。Java はマーカーを見てこのプロセスを kill するので、
        // 証拠（結果ファイル）はその前に書き出しておく。
        await writeFile(config.resultFile, JSON.stringify(results, null, 2));
        console.log('FG7_AWAIT_KILL');
        await new Promise(() => {});
      }
      if (config.holdAfterSendFile !== undefined) {
        // The hold point is deterministic: the receipt exists neither in
        // the state file nor on the wire while the process waits here.
        // 保留の位置は決定的: プロセスがここで待っている間、受領通知は状態ファイルにも通信路上にも存在しない。
        await writeFile(config.resultFile, JSON.stringify(results, null, 2));
        console.log('FG7_HELD');
        for (;;) {
          const released = await readFile(config.holdAfterSendFile)
            .then(() => true)
            .catch(() => false);
          if (released) break;
          await sleep(100);
        }
      }
      return { messageId: message['messageId'] };
    },
  };
}

// 【補足】本物の ManagedEmailAdapter を、フェイク IMAP / SMTP と記録付きコントロールプレーン（プロキシ経由）で組み立てる。
// 状態は config.stateDir に永続化されるので、別プロセスで同じディレクトリを使えばコールドロードになる。
// pollLoop: false で自動ポーリングを止め、このドライバーが tick() / poll() を明示的に呼んで進める。
function buildAdapter(mail: Buffer | null): ManagedEmailAdapter {
  const realDeps = createManagedEmailDeps();
  return new ManagedEmailAdapter({
    name: config.channelId,
    cwd: config.stateDir,
    config: {
      type: 'email',
      address: config.mailboxAddress,
      imapHost: 'imap.fixture',
      imapUser: 'u',
      imapPassword: 'p',
      imapSecure: false,
      smtpHost: 'smtp.fixture',
      smtpUser: 'u',
      smtpPassword: 'p',
      smtpSecure: false,
      folder: 'INBOX',
      pollInterval: 100,
      privatePolicy: 'allowlist',
      ...(config.sender !== undefined ? { allowedUsers: [config.sender] } : {}),
    },
    controlPlane: new RecordingControlPlane(
      proxyUrl,
      config.tenantId,
      config.actorId,
      config.channelId,
      config.workspaceId,
      config.cwdRelative,
      results,
    ),
    deps: {
      ...realDeps,
      createImap: async () => new FakeImap(mail, config.mailUid ?? 1) as never,
      createSmtp: async () => makeSmtp() as never,
      lock: async () => async () => {},
      log: (line) => console.log(`FG7_ADAPTER ${line}`),
    },
    pollLoop: false,
  });
}

/** One fault-tolerant tick: a refused hop is the adapter's to re-drive. （フォールト許容の 1 ティック: 拒否された中継の再実行はアダプターの責任。） */
async function tickOrNote(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (cause) {
    console.log(`FG7_TICK_REFUSED ${String(cause)}`);
  }
}

/** One poll snapshot: why an admit skipped, when it happens. （1 回のポーリング時点の状態。承認がスキップされたとき、その理由を知るためのもの。） */
interface AdapterStatePeek {
  pending: Array<{ uid: number; eventId: string }>;
  lastUid: number;
}

/** Inbound-only ticks: the outbox stays untouched for paced cancellation. （受信だけのティック: 段階的なキャンセルのため、送信箱には触れない。） */
// 【補足】保留が空になり、承認された入力 ID が記録されたら成功。5 ティック以上たっても承認されずに保留が空なら、
// 受信メールが提出前に捨てられたとみなして失敗させる。
async function pollUntilAdmitted(adapter: ManagedEmailAdapter): Promise<void> {
  const internals = adapter as unknown as AdapterInternals;
  for (let tick = 1; tick <= maxTicks; tick++) {
    await tickOrNote(() => internals.poll());
    const peek = internals.state as unknown as AdapterStatePeek | undefined;
    if ((peek?.pending.length ?? 0) === 0) {
      if (results.admissionInputIds.length > 0) return;
      if (tick >= 5) {
        throw new Error(
          `the scripted inbound was dropped before submission (lastUid=${peek?.lastUid ?? -1})`,
        );
      }
    }
    await sleep(200);
  }
  throw new Error('the scripted inbound was never admitted');
}

/** The exact once-window closed: one physical send and one receipt per delivery, per delivery. （exactly-once の窓が閉じたことの確認: 配信ごとに、物理的な送信 1 回と受領通知 1 回。） */
function assertSettledExactly(quota: number): void {
  assert.equal(
    results.sends.length,
    quota,
    `exactly ${quota} physical send(s)`,
  );
  assert.equal(
    results.receipts.length,
    quota,
    `exactly ${quota} receipt(s) reported`,
  );
  assert.equal(
    new Set(results.receipts.map((receipt) => receipt.deliveryId)).size,
    quota,
    `exactly ${quota} distinct deliveries reported`,
  );
}

// 【補足】送信が一度も起きていないことを確認する。
function assertNothingSent(): void {
  assert.equal(results.sends.length, 0, 'no send may ever happen');
}

/** Full ticks until every expected send is sent and reported once. （期待されるすべての送信が送られ、1 回ずつ報告されるまで完全なティックを回す。） */
// 【補足】終了条件の分岐:
//   - holdAfterDrop で応答破棄が発火した → （holdUntilFile があれば再起動をまたいで）数ティック追加して終了
//   - 送信があり、受領エラーで終える指定なら終了（後のコールド実行が再開を担う）
//   - 期待数の送信と受領が揃った → 数ティック追加して重複が出ないことを確かめ、exactly-once を検証
//   - 送信が期待されず 5 ティック静かなら、何も送られていないことを検証して終了
async function tickUntilSettled(adapter: ManagedEmailAdapter): Promise<void> {
  const expectDelivery = config.expectDelivery ?? true;
  const quota = config.expectedSends ?? (expectDelivery ? 1 : 0);
  for (let tick = 1; tick <= maxTicks; tick++) {
    await tickOrNote(() => adapter.tick());
    if (config.holdAfterDrop === true && droppedForVerb === 1) {
      if (config.holdUntilFile !== undefined) {
        // Hold across the bounce: warm retries must reach the restarted
        // generation before Java releases the case file. The outer bound
        // sits under the case's own process budget.
        // 再起動をまたいで保持する: Java がケースのファイルを解放する前に、ウォームな再試行が再起動後の世代に
        // 届かなければならない。外側の上限は、ケース自体のプロセス時間の予算内に収まる。
        for (let extra = 0; extra < maxTicks * 2; extra++) {
          await tickOrNote(() => adapter.tick());
          await sleep(200);
          try {
            await readFile(config.holdUntilFile);
            break;
          } catch {
            // still holding
            // まだ保持中
          }
        }
        // The release lands only after the new generation is already
        // serving; keep ticking so the warm retry that reaches it is
        // recorded past the case's bounce mark.
        // 解放は新しい世代がすでに稼働してから届く。ティックを続け、そこに届くウォームな再試行が
        // ケースの再起動マークより後に記録されるようにする。
        for (let extra = 0; extra < 5; extra++) {
          await tickOrNote(() => adapter.tick());
          await sleep(200);
        }
        return;
      }
      // The armed fault fired; let a few more rounds prove nothing moves.
      // 仕掛けたフォールトが発火した。さらに数ラウンド回して、何も動かないことを証明する。
      for (let extra = 0; extra < 4; extra++) {
        await tickOrNote(() => adapter.tick());
        await sleep(150);
      }
      return;
    }
    if (results.sends.length > 0) {
      if (!expectDelivery) break;
      if (config.exitAfterFirstReceiptError && results.receiptErrors > 0) {
        // The process ends behind a persisted outbound entry whose first
        // report hard-failed; a cold run owns the re-drive.
        // プロセスは、最初の報告が決定的に失敗した永続化済みの送信エントリーを残して終わる。再実行はコールド実行が担う。
        return;
      }
      if (results.sends.length >= quota && results.receipts.length >= quota) {
        for (let extra = 0; extra < 3; extra++) {
          await tickOrNote(() => adapter.tick());
          await sleep(150);
        }
        assertSettledExactly(quota);
        return;
      }
    } else if (
      !expectDelivery &&
      config.holdAfterDrop === undefined &&
      tick >= 5
    ) {
      // Five claim rounds and the outbox stayed silent: nothing was owed.
      // 5 ラウンド取得しても送信箱は静かなまま: 送るべきものは何も無かった。
      assertNothingSent();
      return;
    }
    await sleep(200);
  }
  if (expectDelivery) {
    assertSettledExactly(quota);
  } else {
    assertNothingSent();
  }
}

const scriptedMail = config.sender !== undefined ? rawMail() : null;

// 【補足】フェーズごとの処理。各フェーズは準備ができたら FG7_READY を出力し、成功時は最後に
// FG7_<PHASE>_OK を出力する（Java 側はこれらのマーカーで進行を把握する）。
try {
  switch (config.phase) {
    case 'admit': {
      const adapter = buildAdapter(scriptedMail);
      await adapter.connect();
      console.log('FG7_READY');
      await pollUntilAdmitted(adapter);
      break;
    }
    case 'admit-attempt': {
      const adapter = buildAdapter(scriptedMail);
      await adapter.connect();
      console.log('FG7_READY');
      const internals = adapter as unknown as AdapterInternals;
      await internals.poll().catch((cause) => {
        console.log(`FG7_ATTEMPT_REFUSED ${String(cause)}`);
      });
      results.pendingAfterAttempt = internals.state?.pending.length ?? -1;
      break;
    }
    case 'full-turn': {
      const adapter = buildAdapter(scriptedMail);
      await adapter.connect();
      console.log('FG7_READY');
      await tickUntilSettled(adapter);
      await adapter.disconnect().catch(() => undefined);
      break;
    }
    case 'pull':
    case 'pull-parked':
    case 'pull-terminate': {
      const adapter = buildAdapter(null);
      await adapter.connect();
      console.log('FG7_READY');
      if (config.phase === 'pull-terminate') {
        // The ticks never return: the send parks the process until Java kills it.
        // ティックは戻ってこない: 送信が、Java が kill するまでプロセスを止めておく。
        await adapter.tick();
      } else {
        await tickUntilSettled(adapter);
        await adapter.disconnect().catch(() => undefined);
      }
      break;
    }
    case 'resume-cold': {
      const adapter = buildAdapter(null);
      await adapter.connect(); // reportOrphanedOutbound re-drives here （ここで reportOrphanedOutbound が再実行する）
      console.log('FG7_READY');
      for (let tick = 0; tick < 3; tick++) {
        await tickOrNote(() => adapter.tick());
        await sleep(150);
      }
      await adapter.disconnect().catch(() => undefined);
      break;
    }
    case 'probe': {
      // A receipt for an ordinal outside the plan: the adapter that claimed
      // the delivery is parked behind its send while this arrives.
      // 計画外の序数に対する受領通知: これが届く間、その配信を取得したアダプターは送信の手前で停止している。
      // 【補足】コントロールプレーンが 409 で拒否することを確認する。
      assert(config.probeDeliveryId, 'probeDeliveryId is required');
      const refused = await fetch(
        `${channelRoot}/deliveries/${encodeURIComponent(config.probeDeliveryId)}:receipt`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-qwen-tenant-id': config.tenantId,
          },
          body: JSON.stringify({
            outcome: 'accepted',
            ordinal: 1,
            providerMessageId: `<${randomUUID()}@fg7.fixture>`,
            acceptedAt: Date.now(),
          }),
        },
      );
      results.probeStatus = refused.status;
      const probeBody = await refused.text();
      try {
        // The refusal envelope nests the discriminator: {"error":{"code":...}}
        // 拒否のエンベロープでは、識別子が入れ子になっている: {"error":{"code":...}}
        const parsed = JSON.parse(probeBody) as {
          code?: unknown;
          error?: { code?: unknown };
        };
        const code =
          typeof parsed.error?.code === 'string'
            ? parsed.error.code
            : parsed.code;
        if (typeof code === 'string') {
          results.probeErrorCode = code;
        }
      } catch {
        // A non-JSON refusal body just leaves the code unset; the status
        // stays the asserted witness below.
        // JSON でない拒否ボディならコードは未設定のまま。下でアサートするステータスが証拠になる。
      }
      assert.equal(refused.status, 409, probeBody);
      console.log('FG7_PROBE_REFUSED');
      break;
    }
    case 'resend': {
      assert(config.resendDeliveryId, 'resendDeliveryId is required');
      const response = await fetch(
        `${channelRoot}/deliveries/${encodeURIComponent(config.resendDeliveryId)}:resend`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-qwen-tenant-id': config.tenantId,
          },
          body: '{}',
        },
      );
      const text = await response.text();
      assert.equal(response.status, 200, text);
      const body = JSON.parse(text) as Record<string, unknown>;
      results.resent = {
        deliveryId: String(body['deliveryId']),
        resentFrom: String(body['resentFrom']),
        possibleDuplicate: body['possibleDuplicate'] === true,
      };
      console.log(`FG7_RESEND ${results.resent.deliveryId}`);
      const adapter = buildAdapter(null);
      await adapter.connect();
      console.log('FG7_READY');
      for (let tick = 1; tick <= maxTicks; tick++) {
        await tickOrNote(() => adapter.tick());
        if (
          results.receipts.some(
            (receipt) => receipt.deliveryId === results.resent!.deliveryId,
          )
        ) {
          // Settle ticks: a duplicate re-driven on a later tick must be
          // observed before the exactly-once window closes.
          // 確定のためのティック: 後のティックで再実行された重複は、exactly-once の窓が閉じる前に観測されなければならない。
          for (let extra = 0; extra < 3; extra++) {
            await tickOrNote(() => adapter.tick());
            await sleep(150);
          }
          break;
        }
        await sleep(200);
      }
      assert.equal(
        results.receipts.filter(
          (receipt) => receipt.deliveryId === results.resent!.deliveryId,
        ).length,
        1,
        'the resend chain settled exactly once',
      );
      await adapter.disconnect().catch(() => undefined);
      break;
    }
    default:
      throw new Error(`unknown phase ${config.phase as string}`);
  }
} catch (cause) {
  // A failed phase is the run that needs its evidence most: persist the
  // accumulated state before re-throwing so the IT's artifact carries it.
  // 失敗したフェーズこそ証拠が最も必要な実行: 再送出の前に蓄積した状態を永続化し、IT の成果物にそれが含まれるようにする。
  await writeFile(config.resultFile, JSON.stringify(results, null, 2)).catch(
    () => undefined,
  );
  throw cause;
} finally {
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}

await writeFile(config.resultFile, JSON.stringify(results, null, 2));
console.log(`FG7_${config.phase.replaceAll('-', '_').toUpperCase()}_OK`);
