/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Socket path resolution, socket directory verification, and frame splitting.
 *
 * The first two concern where a session is willing to bind, which the default
 * base being world-writable makes a question worth testing directly. The third
 * is tested here rather than end-to-end because it is about which bytes arrive
 * together, and a real socket chunks however the kernel feels like. Message
 * delivery over a bound socket lives in `uds-messaging.integration.test.ts`.
 *
 * 日本語
 * ソケットパスの解決、ソケット用ディレクトリの検証、フレーム分割のテスト。
 *
 * 最初の 2 つは「セッションがどこになら bind してよいか」に関わる。既定の基点（/tmp など）は
 * 誰でも書き込めるため、直接テストする価値がある。3 つ目は E2E ではなくここでテストする。
 * これは「どのバイトが一緒に届くか」の問題であり、本物のソケットはカーネルの都合で好きなように
 * 分割して届けるからだ。bind 済みソケット越しのメッセージ配送は `uds-messaging.integration.test.ts` にある。
 *
 * 【補足】このファイルの役割: messaging/uds-server.ts（セッション間メッセージングの受信側）のテスト。
 * 同じマシン上の別の Qwen Code セッション（ピア）から Unix ドメインソケット（UDS）経由で届く
 * NDJSON フレームを受け取る部分で、主に次を検証する:
 *   - getDefaultUdsSocketPath: ソケットの置き場所の決定（XDG_RUNTIME_DIR / /tmp / uid 別 / パス長上限）
 *   - ディレクトリ検証: 0700 への締め付け、シンボリックリンク・通常ファイル・他ユーザー所有の拒否
 *   - 使用中パスの扱い: 生きているセッションのソケットを奪わない、残骸だけ回収する
 *   - フレームリーダー（attachLineReader）: 分割・結合・サイズ上限（バイト単位）・不正 UTF-8
 *   - 未登録の送信者からのメッセージを保留（hold）する受信ポリシー
 * [AC*] / [RA*] は設計書・レビュー指摘の項目番号【推測】。
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import type * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_MESSAGING_SELF_TOKEN, ENV_PRODUCT_HOME } from '../config/brand.js';
import { buildCrossSessionEnvelope } from './cross-session-envelope.js';
import {
  _resetInboundPolicyForTest,
  listHeldMessages,
  setCrossSessionInboundResolver,
  setPermissionModeGetter,
} from './inbound-policy.js';
import { toUdsAddress } from './peer-address.js';
import { peerDropReporter } from './peer-guard.js';
import {
  _resetSessionRegistryStateForTest,
  PEER_PROTOCOL_VERSION,
  writeSessionRegistryEntry,
} from './session-registry.js';
import {
  attachLineReader,
  boundMessagingSocket,
  getDefaultUdsSocketPath,
  startUdsMessaging,
  type UdsMessagingHandle,
} from './uds-server.js';

// 【補足】受理されたメッセージの投入先（プロンプトキュー）の enqueue をモックし、「配送されたか」を呼び出し回数で判定する。
// coreEvents.emitFeedback（UI への通知）も副作用を止めるためにモックする。
// ソケットディレクトリ名はブランド設定（BRAND_TEMP_PATH_SLUG）に依存するので、実装と同じ規則で組み立てる。
const enqueueMock = vi.hoisted(() => vi.fn());
const tempPathSlug = process.env['BRAND_TEMP_PATH_SLUG'] || 'qwen-code';
const socketDirName = `${tempPathSlug}-socks`;
vi.mock('../services/messageQueueManager.js', () => ({
  enqueue: enqueueMock,
  enqueuePendingNotification: vi.fn(),
}));
vi.mock('../utils/events.js', () => ({
  coreEvents: { emitFeedback: vi.fn() },
}));

/** Mirrors the platform bound the implementation enforces. （実装が強制するプラットフォーム上限と同じ値） */
// 【補足】sun_path は UDS のソケットパスを格納する OS の構造体フィールドで、macOS 等では 104 バイトが上限。超えると bind できない。
const MAX_SUN_PATH_BYTES = 104;

let workDir: string;
let previousXdg: string | undefined;
let previousHome: string | undefined;
let actualGetuid: typeof process.getuid;
const opened: UdsMessagingHandle[] = [];

/** Mirrors the frame cap the reader enforces. （リーダーが強制する 1 フレームの上限と同じ値: 1 MiB） */
const MAX_FRAME_BYTES = 1024 * 1024;

// 【補足】テストで「送信元のピア」として使うソケットパスと、そのアドレス表現。
const PEER_SOCKET = '/tmp/peer-under-test.sock';
const PEER_ADDRESS = toUdsAddress(PEER_SOCKET);

let frameCounter = 0;

/** One well-formed inbound frame, newline included. （改行を含む、正しい形式の受信フレーム 1 つ） */
// 【補足】type: 'user' のフレームを作る。本文は buildCrossSessionEnvelope で送信元アドレス付きのエンベロープに包む。
// selfToken は「自分の子孫プロセスからの送信」を示すトークン（後述のテストで使用）。
function userFrame(
  body: string,
  options: { from?: string | null; selfToken?: string } = {},
): Buffer {
  frameCounter += 1;
  // `null` sends an envelope with no address at all, as an unbound sender does.
  // （null を渡すと、ソケットを bind していない送信者と同じく、アドレスの無いエンベロープを送る）
  const from = options.from === undefined ? PEER_ADDRESS : options.from;
  return Buffer.from(
    `${JSON.stringify({
      type: 'user',
      msg_id: `frame-${frameCounter}`,
      message: {
        role: 'user',
        content: buildCrossSessionEnvelope({
          ...(from !== null && { from }),
          body,
        }),
      },
      ...(options.selfToken !== undefined && {
        self_token: options.selfToken,
      }),
    })}\n`,
    'utf8',
  );
}

/** Publishes the peer under test, so the inbound gate knows its address. （テスト対象のピアをセッション登録簿に公開し、受信ゲートがそのアドレスを知っている状態にする） */
async function registerPeer(): Promise<void> {
  await writeSessionRegistryEntry({
    pid: process.pid,
    procStart: Date.now() - 1000,
    startedAt: Date.now(),
    cwd: '/tmp/project',
    sessionId: 'peer-session',
    kind: 'interactive',
    status: 'idle',
    messagingSocketPath: PEER_SOCKET,
    peerProtocol: PEER_PROTOCOL_VERSION,
  });
}

/**
 * A connection whose chunk boundaries the test decides.
 *
 * The reader's contract is entirely about where bytes are cut — a batch in one
 * write, a frame spread over many, a newline landing last in a chunk — and a
 * real socket delivers them however the kernel chose to.
 *
 * 日本語
 * チャンク（data イベント 1 回分）の区切りをテスト側で決められる偽の接続。
 *
 * リーダーの契約は「バイト列がどこで切れるか」に尽きる（1 回の write に複数フレーム、1 フレームが
 * 多数の write に分散、改行がチャンクの最後に来る、など）。本物のソケットはカーネルが選んだ区切りで届けるため、
 * 狙ったケースを再現できない。
 * 【補足】EventEmitter を net.Socket に見せかけ、destroy をモックして「接続が切断されたか」を確認できるようにしている。
 */
function attachFakeConnection() {
  const socket = new EventEmitter() as unknown as net.Socket;
  const destroy = vi.fn();
  Object.assign(socket, {
    destroy,
    end: vi.fn(),
    setEncoding: vi.fn(),
  });
  attachLineReader(socket, {
    getSessionId: () => 'session-under-test',
    ownAddress: toUdsAddress('/tmp/receiver-under-test.sock'),
  });
  return {
    /** Delivers one `data` event with exactly these bytes. （このバイト列ちょうどで data イベントを 1 回発生させる） */
    feed: (chunk: Buffer) => socket.emit('data', chunk),
    /** Delivers the bytes one at a time, the worst case for any buffering. （1 バイトずつ届ける。バッファリング処理にとって最悪のケース） */
    drip: (chunk: Buffer) => {
      for (const byte of chunk) socket.emit('data', Buffer.from([byte]));
    },
    end: () => socket.emit('end'),
    destroyed: () => destroy.mock.calls.length > 0,
  };
}

/** Binds under `directory`, remembering the handle for teardown. （`directory` 配下に bind し、後片付け用にハンドルを記録する） */
async function bindIn(directory: string): Promise<UdsMessagingHandle | undefined> {
  const handle = await startUdsMessaging(path.join(directory, 'test.sock'), {
    getSessionId: () => 'session-under-test',
  });
  if (handle) opened.push(handle);
  return handle;
}

/**
 * Makes this process appear to be a different user.
 *
 * Ownership cannot be handed to another uid without privileges, so the test
 * moves the observer instead of the observed: a directory this user really owns
 * looks foreign once `getuid` reports somebody else. This is the seam, and its
 * limit is that it exercises the comparison rather than the kernel's answer.
 *
 * Assigned rather than spied because `process.getuid` is optional in the Node
 * types; `afterEach` puts the original back.
 *
 * 日本語
 * このプロセスが別のユーザーであるかのように見せかける。
 *
 * 特権なしでは所有権を別の uid に渡せないので、テストは「観測される側」ではなく「観測する側」を動かす。
 * `getuid` が別人を返せば、このユーザーが本当に所有しているディレクトリも他人のものに見える。
 * これが差し替えポイント（seam）であり、その限界は、カーネルの実際の判定ではなく比較処理だけを検証する点にある。
 *
 * `process.getuid` は Node の型定義でオプショナル（存在しない環境がある）なので、spy ではなく代入で差し替える。
 * `afterEach` で元に戻す。
 */
function pretendToBeAnotherUser(): void {
  const actual = process.getuid?.() ?? 0;
  process.getuid = () => actual + 1;
}

describe('uds server', () => {
  // 【補足】各テストの前に一時ディレクトリを作り、環境変数（XDG_RUNTIME_DIR / プロダクトのホーム）を退避・設定し、
  // 受信ポリシー・セッション登録簿・ドロップ報告といったプロセス全体の状態（シングルトン）をリセットする。
  // テスト間で状態が漏れると、実行順によって結果が変わってしまうため。
  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-uds-server-'));
    previousXdg = process.env['XDG_RUNTIME_DIR'];
    previousHome = process.env[ENV_PRODUCT_HOME];
    actualGetuid = process.getuid;
    delete process.env['XDG_RUNTIME_DIR'];
    // Keeps the registry read on the inbound path inside the sandbox.
    // （受信経路で読むセッション登録簿を、テスト用の一時ディレクトリ内に閉じ込める）
    process.env[ENV_PRODUCT_HOME] = path.join(workDir, 'home');
    enqueueMock.mockClear();
    _resetInboundPolicyForTest();
    _resetSessionRegistryStateForTest();
    // The reporter is a process singleton with a 60s window, so without this a
    // suppressed drop from an earlier test would make this one's assertion pass
    // or fail on test order.
    // （報告器は 60 秒の抑制ウィンドウを持つプロセス単位のシングルトンなので、これが無いと、
    // 前のテストで抑制されたドロップのせいで、このテストの検証がテスト順次第で通ったり落ちたりする）
    peerDropReporter.reset();
    setPermissionModeGetter(() => 'default');
  });

  // 【補足】開いたソケットを閉じ、getuid と環境変数を元に戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    for (const handle of opened.splice(0)) await handle.close();
    process.getuid = actualGetuid;
    _resetInboundPolicyForTest();
    _resetSessionRegistryStateForTest();
    if (previousXdg === undefined) delete process.env['XDG_RUNTIME_DIR'];
    else process.env['XDG_RUNTIME_DIR'] = previousXdg;
    if (previousHome === undefined) delete process.env[ENV_PRODUCT_HOME];
    else process.env[ENV_PRODUCT_HOME] = previousHome;
    await fs.rm(workDir, { recursive: true, force: true });
  });

  // 【補足】既定のソケットパス決定ロジック。基本形は <基点>/<slug>-socks/<pid>.sock。
  describe('getDefaultUdsSocketPath', () => {
    // 【補足】XDG_RUNTIME_DIR（Linux のユーザー専用ランタイムディレクトリ）が無ければ /tmp を基点にする。
    it('[AC1] falls back to /tmp when XDG_RUNTIME_DIR is unset', () => {
      expect(getDefaultUdsSocketPath()).toBe(
        `/tmp/${socketDirName}/${process.pid}.sock`,
      );
    });

    // 【補足】XDG_RUNTIME_DIR があればそちらを優先する（ユーザー専用で他人から見えないため安全）。
    it('[AC2] prefers XDG_RUNTIME_DIR when it is set', () => {
      process.env['XDG_RUNTIME_DIR'] = workDir;

      expect(getDefaultUdsSocketPath()).toBe(
        path.join(workDir, socketDirName, `${process.pid}.sock`),
      );
    });

    // 【補足】共有ディレクトリが既にあり、自分が所有していればそのまま使う。
    it('keeps the shared directory when this user already owns it', async () => {
      process.env['XDG_RUNTIME_DIR'] = workDir;
      await fs.mkdir(path.join(workDir, socketDirName), { mode: 0o700 });

      expect(getDefaultUdsSocketPath()).toBe(
        path.join(workDir, socketDirName, `${process.pid}.sock`),
      );
    });

    // The shared directory is 0700, so without this a second user on the host
    // could never bind: their mkdir no-ops and their chmod is refused.
    // （共有ディレクトリは 0700 なので、これが無いと同じホストの 2 人目のユーザーは決して bind できない。
    // その人の mkdir は何もせず（既にある）、chmod は権限不足で拒否されるため）
    // 【補足】そこで他人所有なら、uid 付きのディレクトリ名（<slug>-socks-<uid>）に切り替える。
    it('[AC3] scopes by uid when the shared directory belongs to someone else', async () => {
      process.env['XDG_RUNTIME_DIR'] = workDir;
      await fs.mkdir(path.join(workDir, socketDirName), { mode: 0o700 });
      pretendToBeAnotherUser();
      const foreignUid = process.getuid!();

      expect(getDefaultUdsSocketPath()).toBe(
        path.join(workDir, `${socketDirName}-${foreignUid}`, `${process.pid}.sock`),
      );
    });

    // 【補足】基点が長すぎて sun_path の上限（104 バイト）を超える場合は、/tmp/<slug>-socks-<uid>/ という短いパスに切り替える。
    it('[AC5] falls back to a shorter path when the preferred one overflows sun_path', () => {
      process.env['XDG_RUNTIME_DIR'] = `/${'x'.repeat(MAX_SUN_PATH_BYTES)}`;
      const preferredLength = Buffer.byteLength(
        path.join(
          process.env['XDG_RUNTIME_DIR'],
          socketDirName,
          `${process.pid}.sock`,
        ),
      );

      const resolved = getDefaultUdsSocketPath();

      expect(resolved).toBe(
        `/tmp/${socketDirName}-${process.getuid?.() ?? 0}/${process.pid}.sock`,
      );
      expect(Buffer.byteLength(resolved)).toBeLessThanOrEqual(
        MAX_SUN_PATH_BYTES,
      );
      // The property the previous implementation got wrong: its fallback
      // rebuilt from the same long base and so was longer still.
      // （以前の実装が誤っていた性質: そのフォールバックは同じ長い基点から組み立て直していたため、さらに長くなっていた）
      expect(Buffer.byteLength(resolved)).toBeLessThan(preferredLength);
    });
  });

  // 【補足】ソケットを置くディレクトリの安全性検証。ここでの隔離はファイルシステムのパーミッションだけが頼りなので、
  // 他人が読み書きできる/すり替えられる場所には bind しない。拒否時は startUdsMessaging が undefined を返し、
  // boundMessagingSocket()（このプロセスが bind しているソケット）も未設定のままになる。
  describe('socket directory verification', () => {
    // 【補足】自分で作ったディレクトリは 0700、ソケットファイルは 0600（自分だけが読み書き可）になる。
    it('binds inside a directory it creates itself', async () => {
      const directory = path.join(workDir, 'socks');

      const handle = await bindIn(directory);

      expect(handle).toBeDefined();
      expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(handle!.socketPath)).mode & 0o777).toBe(0o600);
    });

    // The ordinary upgrade path: ours, but created before we cared about the
    // mode. Refusing here would turn a working feature off.
    // （通常のアップグレード経路: 自分のものだが、モードを気にする前の版で作られたディレクトリ。
    // ここで拒否すると、動いていた機能が止まってしまう）
    // 【補足】だから 0755 なら 0700 に締め直して bind する。
    it('[AC4] tightens a loose directory this user owns and binds anyway', async () => {
      const directory = path.join(workDir, 'socks');
      await fs.mkdir(directory, { mode: 0o755 });

      const handle = await bindIn(directory);

      expect(handle).toBeDefined();
      expect((await fs.stat(directory)).mode & 0o777).toBe(0o700);
    });

    // Without the lstat this follows the link, and both the pre-bind unlink and
    // the socket itself land wherever the link points.
    // （lstat（リンクを辿らない stat）が無いとリンクを辿ってしまい、bind 前の unlink もソケット自体も、
    // リンク先の任意の場所で行われてしまう）
    it('[AC4] refuses a socket directory that is a symlink', async () => {
      const real = path.join(workDir, 'elsewhere');
      const link = path.join(workDir, 'socks');
      await fs.mkdir(real, { mode: 0o700 });
      await fs.symlink(real, link);

      expect(await bindIn(link)).toBeUndefined();
      expect(boundMessagingSocket()).toBeUndefined();
    });

    // 【補足】ディレクトリのはずのパスが通常ファイルなら拒否。
    it('[AC4] refuses a socket directory that is a plain file', async () => {
      const file = path.join(workDir, 'socks');
      await fs.writeFile(file, 'not a directory');

      expect(await bindIn(file)).toBeUndefined();
      expect(boundMessagingSocket()).toBeUndefined();
    });

    // 【補足】他ユーザー所有のディレクトリは拒否（中身を相手に操作され得るため）。
    it('[AC4] refuses a socket directory owned by another user', async () => {
      const directory = path.join(workDir, 'socks');
      await fs.mkdir(directory, { mode: 0o700 });
      pretendToBeAnotherUser();

      expect(await bindIn(directory)).toBeUndefined();
      expect(boundMessagingSocket()).toBeUndefined();
    });
  });

  /**
   * What happens when the path is already taken.
   *
   * Binding used to start by unlinking it, which cannot tell a crashed session's
   * leftover from a running session's socket.
   *
   * 日本語
   * パスがすでに使われているときの挙動。
   *
   * 以前は bind の最初に無条件で unlink（削除）していたが、それでは「クラッシュしたセッションの残骸」と
   * 「動作中のセッションのソケット」を区別できない。
   */
  describe('an occupied socket path', () => {
    // [RA11] The displaced session stays listening on an unreachable inode, so
    // it looks alive to itself while every message for it arrives elsewhere.
    // （追い出されたセッションは、もう到達できない inode で待ち受け続ける。自分では生きているように見えるのに、
    // 宛てたメッセージはすべて別のところに届いてしまう）
    // 【補足】isExplicit: true（ユーザーが明示指定したパス）でも、生きているセッションのソケットは奪わない。
    it('[RA11] refuses to take a socket a live session is serving', async () => {
      const directory = path.join(workDir, 'socks');
      const incumbent = await bindIn(directory);
      expect(incumbent).toBeDefined();

      const intruder = await startUdsMessaging(incumbent!.socketPath, {
        isExplicit: true,
        getSessionId: () => 'intruder',
      });

      expect(intruder).toBeUndefined();
      // The incumbent's socket is still the one on disk, still a socket, and
      // still the address this process reports.
    // （先に居たセッションのソケットがディスク上にそのまま残り、ソケットのままで、
    // このプロセスが報告するアドレスのままであること）
      expect((await fs.lstat(incumbent!.socketPath)).isSocket()).toBe(true);
      expect(boundMessagingSocket()).toBe(incumbent!.socketPath);
    });

    // [RA12] The case the unconditional unlink existed for, which still has to
    // work. Any file at the path fails bind with EADDRINUSE and answers no
    // probe, which is exactly what a crashed session's leftover socket does.
    // （無条件 unlink が本来対処していたケースで、これは引き続き動かなければならない。パスに何かファイルがあれば
    // bind は EADDRINUSE で失敗し、接続確認（probe）にも応答しない。まさにクラッシュしたセッションの残骸と同じ振る舞いだ）
    // 【補足】既定パスでは、誰も待ち受けていない残骸を削除して自分のソケットで置き換える。
    it('[RA12] reclaims a path left behind with nobody listening', async () => {
      const directory = path.join(workDir, 'socks');
      await fs.mkdir(directory, { mode: 0o700 });
      const socketPath = path.join(directory, 'test.sock');
      await fs.writeFile(socketPath, 'leftover');

      const handle = await bindIn(directory);

      expect(handle).toBeDefined();
      expect(handle!.socketPath).toBe(socketPath);
      expect((await fs.lstat(socketPath)).isSocket()).toBe(true);
    });

    // [RA12] An explicit path is user-supplied and may name anything. Removing a
    // regular file to put a socket in its place is not ours to do.
    // （明示指定のパスはユーザーが与えたもので、何を指していてもおかしくない。通常ファイルを消して
    // ソケットに置き換えるのは、こちらがしてよいことではない）
    it('[RA12] refuses to remove a non-socket at an explicit path', async () => {
      const directory = path.join(workDir, 'socks');
      await fs.mkdir(directory, { mode: 0o700 });
      const file = path.join(directory, 'test.sock');
      await fs.writeFile(file, 'precious');

      const handle = await startUdsMessaging(file, {
        isExplicit: true,
        getSessionId: () => 'intruder',
      });

      expect(handle).toBeUndefined();
      await expect(fs.readFile(file, 'utf8')).resolves.toBe('precious');
    });
  });

  /**
   * Where one frame ends and the next begins.
   *
   * The cap is a bound on a single frame. It used to be applied to the whole
   * unconsumed buffer, and counted in UTF-16 code units rather than bytes, so a
   * batch of valid frames was destroyed for being a batch while a CJK frame
   * three times over the limit sailed through.
   *
   * 日本語
   * 1 つのフレームがどこで終わり、次がどこから始まるか。
   *
   * 上限は「1 フレームあたり」の制限である。以前は未消費のバッファ全体に適用され、しかもバイトではなく
   * UTF-16 のコード単位で数えていたため、正しいフレームの束がまとめて届いただけで接続を切られる一方、
   * 上限の 3 倍ある CJK（中国語・日本語・韓国語）のフレームは素通りしていた。
   */
  describe('frame reader', () => {
    // These are about which bytes arrive together, so the sender is one the
    // gate would deliver without a question.
    // （ここでのテストは「どのバイトが一緒に届くか」についてなので、送信者は受信ゲートが確認なしで配送するもの
    // ＝登録済みのピアにしておく）
    beforeEach(registerPeer);

    // 【補足】400 KiB 強のフレーム 3 つを 1 チャンクで届ける。合計は 1 MiB を超えるが、各フレームは上限内なので全部配送され、切断されない。
    it('[RA15] delivers every frame of a batch that together exceed the cap', async () => {
      const connection = attachFakeConnection();
      const batch = Buffer.concat([
        userFrame(`one ${'x'.repeat(400 * 1024)}`),
        userFrame(`two ${'x'.repeat(400 * 1024)}`),
        userFrame(`three ${'x'.repeat(400 * 1024)}`),
      ]);
      expect(batch.length).toBeGreaterThan(MAX_FRAME_BYTES);

      connection.feed(batch);

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(3));
      expect(connection.destroyed()).toBe(false);
    });

    // 【補足】1 フレームが上限を超えたら接続を切断（destroy）し、何も配送しない（メモリを食い潰す攻撃・事故の防止）。
    it('[RA16] drops a single frame over the cap', async () => {
      const connection = attachFakeConnection();

      connection.feed(userFrame('over ' + 'x'.repeat(2 * MAX_FRAME_BYTES)));

      await vi.waitFor(() => expect(connection.destroyed()).toBe(true));
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    // The cap is in bytes. Counting the decoded string's length instead let a
    // CJK body three times over the limit through, because each of its
    // characters is one UTF-16 code unit and three bytes.
    // （上限はバイト単位。デコード後の文字列長で数えると、上限の 3 倍ある CJK 本文が通ってしまっていた。
    // CJK の各文字は UTF-16 では 1 コード単位だが、UTF-8 では 3 バイトだからだ）
    // 【補足】例: '测' × 400,000 文字 → length は 400,000（< 1 MiB）だが、UTF-8 では 1,200,000 バイト（> 1 MiB）。
    it('[RA16] measures a CJK frame in bytes, not code units', async () => {
      const connection = attachFakeConnection();
      const body = '测'.repeat(400_000);
      expect(body.length).toBeLessThan(MAX_FRAME_BYTES);
      expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(MAX_FRAME_BYTES);

      connection.feed(userFrame(body));

      await vi.waitFor(() => expect(connection.destroyed()).toBe(true));
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    // Bytes are only decoded at the parse, so malformed UTF-8 is an ordinary bad
    // frame rather than something that can disturb the accounting.
    // （バイト列はパース時にだけデコードされるので、不正な UTF-8 はサイズ計算を狂わせるものではなく、
    // ただの不正フレーム 1 つとして扱われる）
    // 【補足】不正フレームは捨てるが接続は切らず、次の正しいフレームは配送される。
    it('[RA16] treats malformed UTF-8 as one bad frame and reads on', async () => {
      const connection = attachFakeConnection();

      connection.feed(Buffer.concat([Buffer.from([0xff, 0xfe, 0xff]), Buffer.from('\n')]));
      connection.feed(userFrame('after the garbage'));

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
      expect(connection.destroyed()).toBe(false);
    });

    // 【補足】1 バイトずつ届いても正しく組み立てて 1 件配送する。
    it('[RA15] reassembles a frame delivered one byte at a time', async () => {
      const connection = attachFakeConnection();

      connection.drip(userFrame('dripped'));

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
      expect(connection.destroyed()).toBe(false);
    });

    it('[RA15] splits frames whose newline lands on a chunk boundary', async () => {
      const connection = attachFakeConnection();
      const first = userFrame('first');
      const second = userFrame('second');

      // The newline is the last byte of one chunk and the next frame starts the
      // following one — the case an off-by-one in the cursor gets wrong.
      // （改行があるチャンクの最後のバイトで、次のフレームが次のチャンクから始まる。
      // 読み取り位置（カーソル）に 1 つずれ（off-by-one）のバグがあると間違えるケース）
      connection.feed(first);
      connection.feed(second.subarray(0, second.length - 1));
      connection.feed(second.subarray(second.length - 1));

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2));
      expect(connection.destroyed()).toBe(false);
    });

    // 【補足】最後のフレームに改行が無くても、接続終了（end）時に残りを 1 フレームとして配送する。
    it('[RA15] delivers a trailing frame that arrives without a newline', async () => {
      const connection = attachFakeConnection();
      const frame = userFrame('unterminated');

      connection.feed(frame.subarray(0, frame.length - 1));
      connection.end();

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
    });
  });
  /**
   * Registry membership feeds the gate. The address is a claim, so this only
   * separates a session this machine has a record of from an arbitrary string —
   * the report that prompted it sent from a path that never existed.
   *
   * 日本語
   * セッション登録簿に載っているかどうかが受信ゲートの判断材料になる。アドレスは自己申告にすぎないので、
   * これは「このマシンに記録のあるセッション」と「任意の文字列」を区別するだけである。
   * このテストのきっかけとなった報告では、存在したことのないパスから送信されていた。
   * 【補足】未登録の送信者からのメッセージは、すぐにプロンプトキューへ入れず hold（ユーザー承認待ち）にする。
   */
  describe('unregistered senders', () => {
    // 【補足】子孫プロセス識別用トークンの環境変数を退避・復元する。
    let previousSelfToken: string | undefined;

    beforeEach(() => {
      previousSelfToken = process.env[ENV_MESSAGING_SELF_TOKEN];
    });

    afterEach(() => {
      if (previousSelfToken === undefined) {
        delete process.env[ENV_MESSAGING_SELF_TOKEN];
      } else {
        process.env[ENV_MESSAGING_SELF_TOKEN] = previousSelfToken;
      }
    });

    // 【補足】登録簿に無いアドレスからのメッセージは保留され（cause: unregistered-sender）、キューには入らない。
    it('holds a message whose address names no registered session', async () => {
      const connection = attachFakeConnection();
      connection.feed(
        userFrame('ghost', { from: toUdsAddress('/tmp/test-socks/ghost.sock') }),
      );

      await vi.waitFor(() => expect(listHeldMessages()).toHaveLength(1));
      expect(listHeldMessages()[0]).toMatchObject({
        cause: 'unregistered-sender',
        knownPeer: false,
      });
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    // 【補足】アドレスが全く無いメッセージも保留され、送信元は 'unknown' と記録される。
    it('holds a message that carries no address at all', async () => {
      const connection = attachFakeConnection();
      connection.feed(userFrame('anonymous', { from: null }));

      await vi.waitFor(() => expect(listHeldMessages()).toHaveLength(1));
      expect(listHeldMessages()[0]).toMatchObject({
        from: 'unknown',
        cause: 'unregistered-sender',
      });
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    // 【補足】登録済みピアからのメッセージは配送され、origin（出所情報）に knownPeer: true が記録される。
    it('delivers a registered peer and records that on the origin', async () => {
      await registerPeer();
      const connection = attachFakeConnection();
      connection.feed(userFrame('hello'));

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
      expect(enqueueMock.mock.calls[0]?.[0].origin).toMatchObject({
        kind: 'peer',
        knownPeer: true,
      });
    });

    // 【補足】ユーザーが明示的に「受け入れる」ポリシーを設定していれば未登録でも配送するが、origin は knownPeer: false のまま記録する。
    it('honours an explicit accept, and marks the delivered origin', async () => {
      setCrossSessionInboundResolver(() => ({
        policy: 'accept',
        source: 'user',
      }));
      const connection = attachFakeConnection();
      connection.feed(
        userFrame('ghost', { from: toUdsAddress('/tmp/test-socks/ghost.sock') }),
      );

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
      expect(enqueueMock.mock.calls[0]?.[0].origin).toMatchObject({
        knownPeer: false,
      });
    });

    // A descendant without a socket of its own sends with no address; the token
    // is the stronger provenance signal, and holding it broke a working flow.
    // （自前のソケットを持たない子孫プロセスは、アドレス無しで送ってくる。トークンの方が出所の証拠として強く、
    // それを保留すると動いていた処理の流れが壊れた）
    // 【補足】環境変数のトークンと一致する self_token を持つメッセージは、アドレスが無くても受け入れる。
    it('accepts our own descendant whether or not its address is registered', async () => {
      process.env[ENV_MESSAGING_SELF_TOKEN] = 'token-under-test';
      const connection = attachFakeConnection();
      connection.feed(
        userFrame('from a child', { from: null, selfToken: 'token-under-test' }),
      );

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
      expect(listHeldMessages()).toHaveLength(0);
    });
  });
});
