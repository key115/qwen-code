/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The bind-time failures no real filesystem can be made to produce: a
 * socket `chmod` that fails after `listen()` already succeeded, a
 * directory that disappears between its own `mkdir` and `chmod`, and a
 * `listen()` that fails twice over.
 *
 * Every other failure in `bindAt` has a fixture that produces it -- a
 * file where a directory belongs, a path over `sun_path`, a live
 * squatter. These do not. The socket is created by `listen()` a
 * microsecond before the chmod, inside a directory this process just
 * chmod'd to 0700 and owns; the window in which a sweeper or a tmpfs
 * cleaner can remove that directory is two syscalls wide; and a sibling
 * name is eight random bytes, so nothing can be planted in its way.
 * Stubbing is the only way in.
 *
 * They live in their own file because the stubs have to be module-level,
 * and routing the real-socket suite in `uds-inbox.test.ts` through a
 * patched `node:fs/promises` and `node:net` would put mocks under sixty
 * tests that have no need of them.
 *
 * 日本語
 * 本物のファイルシステムでは起こせないバインド時の失敗: `listen()` が成功した後に失敗する
 * ソケットの `chmod`、自身の `mkdir` と `chmod` の間に消えるディレクトリ、そして 2 回とも失敗する
 * `listen()`。
 *
 * `bindAt` の他の失敗はどれも再現用のフィクスチャがある（ディレクトリがあるべき場所のファイル、
 * `sun_path` を超えるパス、生きている居座り者（squatter））。これらには無い。ソケットは chmod の
 * 1 マイクロ秒前に `listen()` で作られ、その場所はこのプロセスが 0700 に chmod したばかりの自分の
 * ディレクトリの中。掃除処理や tmpfs のクリーナーがそのディレクトリを消せる隙間はシステムコール
 * 2 つ分しかない。そして兄弟名は 8 バイトのランダム値なので、その行く手に何かを仕込むこともできない。
 * スタブ（差し替え）だけが唯一の手段。
 *
 * これらが専用ファイルにあるのは、スタブをモジュールレベルで置く必要があるため。`uds-inbox.test.ts`
 * の本物のソケットを使うスイートを差し替え済みの `node:fs/promises` と `node:net` 経由で動かすと、
 * モックを必要としない 60 個のテストの下にモックを敷くことになる。
 */

// 【補足】このファイルの役割: uds-inbox.ts の startPeerInbox() → bindAt() が、狙って起こせない
// 失敗を正しい原因区分（PeerInboxFailureCause）で報告し、後片付け（ソケット/ディレクトリ削除）を
// 行うことを検証する。報告内容は getLastPeerInboxFailure() / describePeerInboxFailure() を通じて
// 起動時の警告や /peers コマンド（packages/cli/src/ui/commands/peers-command.ts）に表示されるので、
// 「ユーザーが対処できる正しいパスと理由を示すか」が検証の主眼。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】以下 3 つはモックの挙動を切り替えるスイッチ（null なら本物の動作）。beforeEach/afterEach でリセットする。
/** A `chmod` to fail: which path suffix, and with which errno. （失敗させる `chmod`: どのパス末尾に対し、どの errno で。） */
let chmodFailure: { suffix: string; code: string } | null = null;

/** A recursive `mkdir` to fail: which path suffix, and with which errno. （失敗させる再帰 `mkdir`: どのパス末尾に対し、どの errno で。） */
let mkdirFailure: { suffix: string; code: string } | null = null;

/** Set to an errno every `listen()` should fail with; null binds for real. （すべての `listen()` を失敗させる errno。null なら本当にバインドする。） */
let failListenWith: string | null = null;

// 【補足】node:fs/promises の mkdir と chmod だけを、指定のパス末尾に一致したら errno 付きの
// Error を投げるラッパーに差し替える。Object.assign で Error に code プロパティを足し、
// Node の ErrnoException と同じ形にしている（uds-inbox.ts の classify() は error.code で分岐する）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const mkdir = (async (...args: unknown[]) => {
    const target = String(args[0]);
    if (mkdirFailure !== null && target.endsWith(mkdirFailure.suffix)) {
      throw Object.assign(
        new Error(`${mkdirFailure.code}: mkdir '${target}'`),
        { code: mkdirFailure.code },
      );
    }
    return (actual.mkdir as (...inner: unknown[]) => Promise<unknown>)(...args);
  }) as typeof actual.mkdir;
  const chmod: typeof actual.chmod = async (target, mode) => {
    if (chmodFailure !== null && String(target).endsWith(chmodFailure.suffix)) {
      throw Object.assign(
        new Error(`${chmodFailure.code}: chmod '${String(target)}'`),
        { code: chmodFailure.code },
      );
    }
    return actual.chmod(target, mode);
  };
  return { ...actual, mkdir, chmod, default: { ...actual, mkdir, chmod } };
});

// 【補足】node:net の createServer を包み、生成されたサーバーの listen() を差し替える。
// failListenWith が設定されていれば、実際にはバインドせず 'error' イベントを非同期に発火させる。
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  // `createServer` is overloaded, so the wrapper is typed through the
  // namespace member rather than by restating either signature.
  // `createServer` はオーバーロードされているので、どちらかのシグネチャを書き直すのではなく、
  // 名前空間のメンバーの型（typeof actual.createServer）を通してラッパーに型を付ける。
  type CreateServer = typeof actual.createServer;
  const createServer = ((...args: unknown[]) => {
    const server = (actual.createServer as (...a: unknown[]) => net.Server)(
      ...args,
    );
    const listen = server.listen.bind(server);
    server.listen = ((...listenArgs: never[]) => {
      if (failListenWith === null) return listen(...listenArgs);
      // Asynchronously, the way a real bind failure arrives: `listenAt`
      // subscribes and then returns to the event loop.
      // 本物のバインド失敗と同じく非同期に届ける: `listenAt` は 'error' を購読してから
      // イベントループに戻る（setImmediate で次のイベントループ周回まで遅らせる）。
      setImmediate(() =>
        server.emit(
          'error',
          Object.assign(new Error(`${failListenWith}: address in use`), {
            code: failListenWith,
          }),
        ),
      );
      return server;
    }) as typeof server.listen;
    return server;
  }) as CreateServer;
  return { ...actual, createServer, default: { ...actual, createServer } };
});

// 【補足】モック登録後に動的 import する。fs もモック版を取得しているが、mkdirFailure 等が
// null のときは本物と同じに振る舞うので、フィクスチャ作成や後片付けにもそのまま使える。
const fs = await import('node:fs/promises');
const { describePeerInboxFailure, getLastPeerInboxFailure, startPeerInbox } =
  await import('./uds-inbox.js');

const isWindows = process.platform === 'win32';

let tmpDir: string;

beforeEach(async () => {
  chmodFailure = null;
  mkdirFailure = null;
  failListenWith = null;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-bindfail-'));
});

afterEach(async () => {
  chmodFailure = null;
  mkdirFailure = null;
  failListenWith = null;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

/** A live listener holding `socketPath`, as a peer session would. （ピアセッションのように `socketPath` を保持する生きたリスナー。） */
// 【補足】既にパスが使用中の状況を作り、bindAt() に兄弟名（<pid>-<8hex>.sock）への退避をさせるために使う。
// unref() はこのサーバーがテストプロセスの終了を妨げないようにするため。
async function occupy(socketPath: string): Promise<net.Server> {
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  server.unref();
  return server;
}

// 【補足】listen() 後のソケットの chmod 0600 が失敗するケース。
describe.skipIf(isWindows)('a socket that cannot be locked down', () => {
  it('reports chmod_failed and leaves nothing behind', async () => {
    // A socket this process cannot restrict to 0600 is worse than no
    // socket at all -- the permission bits are the whole access-control
    // story -- so the bind is abandoned rather than completed. Drop the
    // `chmod_failed` override and `classify` returns `permission` for
    // EPERM, whose sentence blames the *directory* and sends the user to
    // fix permissions that are already correct; drop the cleanup and the
    // bound socket and its directory are orphaned where no sweep derives
    // a parent from.
    //
    // 日本語
    // このプロセスが 0600 に制限できないソケットは、ソケットが無いより悪い（パーミッションビットが
    // アクセス制御のすべて）ので、バインドは完了させずに放棄する。`chmod_failed` の上書きを外すと、
    // `classify` は EPERM に対して `permission` を返し、その文言は「ディレクトリ」のせいにして、
    // すでに正しいパーミッションを直すようユーザーを誘導してしまう。後片付けを外すと、バインド済みの
    // ソケットとそのディレクトリが、どの掃除処理も親として導かない場所に孤児として残る。
    // 【補足】tmpDir/socks は 'qwen-socks' でも 'qwen-socks-<nonce>' でもないので、sweepAround() の対象外。
    // だからこそバインド失敗時に自分で消す必要がある。
    const socketPath = path.join(tmpDir, 'socks', '4242.sock');
    chmodFailure = { suffix: '.sock', code: 'EPERM' };

    const started = await startPeerInbox({ socketPath, onFrame: () => {} });

    expect(started).toBeNull();
    const failure = getLastPeerInboxFailure();
    expect(failure?.cause).toBe('chmod_failed');
    expect(failure?.socketPath).toBe(socketPath);
    await expect(fs.stat(socketPath)).rejects.toThrow();
    await expect(fs.stat(path.dirname(socketPath))).rejects.toThrow();
  });

  it('blames the configured path, not the sibling it moved aside to', async () => {
    // A failure after a sibling advance must still name what the user
    // configured. The sibling is a name this process minted seconds ago:
    // putting it in the startup banner and in `/peers` sends the user to
    // inspect a file that appears nowhere in their settings, while the
    // path they can actually act on goes unmentioned. Node's errno
    // message keeps naming the sibling in `detail`, which is where a log
    // reader wants it.
    //
    // 日本語
    // 兄弟名へ進んだ後の失敗でも、ユーザーが設定したものを示さなければならない。兄弟名はこの
    // プロセスが数秒前に生成した名前で、それを起動時のバナーや `/peers` に出すと、設定のどこにも
    // 現れないファイルを調べるようユーザーを誘導し、実際に対処できるパスは言及されないままになる。
    // Node の errno メッセージは `detail` の中で兄弟名を示し続ける。ログを読む人にはそこが望ましい。
    const requested = path.join(tmpDir, 'socks', '4242.sock');
    const squatter = await occupy(requested);
    chmodFailure = { suffix: '.sock', code: 'EPERM' };
    try {
      const started = await startPeerInbox({
        socketPath: requested,
        onFrame: () => {},
      });

      expect(started).toBeNull();
      const failure = getLastPeerInboxFailure();
      expect(failure?.cause).toBe('chmod_failed');
      // The advance happened -- otherwise this test proves nothing about
      // it -- and the report still names the requested path.
      // 兄弟名への移行は実際に起きており（そうでなければこのテストは何も証明しない）、
      // それでも報告は要求されたパスを示す。
      expect(failure?.detail).toMatch(/4242-[0-9a-f]{8}\.sock/);
      expect(failure?.socketPath).toBe(requested);
      // And the live session next door is untouched.
      // そして隣の生きたセッション（squatter）のソケットには手を付けていない。
      expect((await fs.lstat(requested)).isSocket()).toBe(true);
    } finally {
      squatter.close();
    }
  });
});

// 【補足】listen() が元の名前でも兄弟名でも EADDRINUSE で失敗するケース（競合リトライの失敗）。
describe.skipIf(isWindows)('a listen that fails at both names', () => {
  it('blames the configured path, not the sibling it retried at', async () => {
    // The raced-EADDRINUSE retry: the path was taken between the probe
    // and the listen, the retry at a sibling fails too, and what is left
    // to report is a real bind failure. It must be reported against the
    // path the user configured. Naming the sibling instead puts a
    // filename this process minted eight random bytes ago into the
    // startup banner and into `/peers`, and sends the user to inspect a
    // file that exists in no configuration of theirs. Node's message
    // keeps naming the attempted path in `detail`.
    //
    // 日本語
    // 競合した EADDRINUSE の再試行: プローブと listen の間にパスが取られ、兄弟名での再試行も
    // 失敗し、残るのは本物のバインド失敗の報告。それはユーザーが設定したパスに対して報告しなければ
    // ならない。代わりに兄弟名を示すと、このプロセスが 8 バイトの乱数から生成したばかりのファイル名が
    // 起動時のバナーや `/peers` に載り、ユーザーの設定のどこにも存在しないファイルを調べさせることに
    // なる。Node のメッセージは試行したパスを `detail` の中で示し続ける。
    // 【補足】classify() には EADDRINUSE の case が無いので 'unknown' になり、bindAt() がそれを
    // 'bind_failed' に読み替える。
    const requested = path.join(tmpDir, 'socks', '4242.sock');
    failListenWith = 'EADDRINUSE';

    const started = await startPeerInbox({
      socketPath: requested,
      onFrame: () => {},
    });

    expect(started).toBeNull();
    const failure = getLastPeerInboxFailure();
    expect(failure?.cause).toBe('bind_failed');
    expect(failure?.socketPath).toBe(requested);
    expect(failure?.socketPath).not.toMatch(/-[0-9a-f]{8}\.sock$/);
    // The directory the failed candidate created is not left behind.
    // 失敗した候補が作ったディレクトリは残されない（dropDirIfEmpty で削除される）。
    await expect(fs.stat(path.dirname(requested))).rejects.toThrow();
  });
});

// 【補足】セットアップ途中でソケットディレクトリが消える/作れないケース。ENOENT の解釈を検証する。
describe.skipIf(isWindows)('a socket directory that vanishes mid-setup', () => {
  // 【補足】親（tmpDir）は存在するのに mkdir が ENOENT を返した場合、classifyMkdirFailure() は
  // 「親が無い」ではなく 'permission'（作成や権限の絞り込みができない）と判断することを確認する。
  it('reports permission when mkdir returns ENOENT under an existing parent', async () => {
    const socketPath = path.join(tmpDir, 'socks', '4242.sock');
    mkdirFailure = { suffix: `${path.sep}socks`, code: 'ENOENT' };

    const started = await startPeerInbox({ socketPath, onFrame: () => {} });

    expect(started).toBeNull();
    const failure = getLastPeerInboxFailure();
    expect(failure?.cause).toBe('permission');
    expect(failure?.socketPath).toBe(socketPath);
    expect(describePeerInboxFailure(failure!)).toContain(
      'cannot create or lock down',
    );
  });

  it('names the missing ancestor rather than an unknown error', async () => {
    // `mkdir` is recursive, so it creates the ancestors it needs and
    // ENOENT never comes from there -- which left `missing_ancestor` with
    // no producer at all. It is still reachable: `mkdir`, `lstat` and
    // `chmod` are three syscalls, and a sweeper or a tmpfs cleaner
    // removing the directory in between makes the next one fail ENOENT.
    // Stubbing the directory chmod reproduces that window exactly.
    //
    // Drop the ENOENT case from `classify` and this renders as `unknown`,
    // which hands the user a raw errno string instead of naming the
    // parent that is gone.
    //
    // 日本語
    // `mkdir` は再帰的なので必要な祖先ディレクトリを作り、そこから ENOENT が来ることはない。その結果
    // `missing_ancestor` を生み出す経路がまったく無くなっていた。それでも到達はしうる: `mkdir`、
    // `lstat`、`chmod` は 3 つのシステムコールで、その間に掃除処理や tmpfs のクリーナーが
    // ディレクトリを消すと、次の呼び出しが ENOENT で失敗する。ディレクトリの chmod をスタブすれば
    // その隙間を正確に再現できる。
    //
    // `classify` から ENOENT の case を外すと、これは `unknown` として表示され、消えた親を示す代わりに
    // 生の errno 文字列をユーザーに渡すことになる。
    const socketPath = path.join(tmpDir, 'socks', '4242.sock');
    chmodFailure = { suffix: `${path.sep}socks`, code: 'ENOENT' };

    const started = await startPeerInbox({ socketPath, onFrame: () => {} });

    expect(started).toBeNull();
    const failure = getLastPeerInboxFailure();
    expect(failure?.cause).toBe('missing_ancestor');
    expect(failure?.socketPath).toBe(socketPath);
    expect(describePeerInboxFailure(failure!)).toContain('does not exist');
  });
});
