/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `probePeerSocket` against a real socket for the reachable/stale cases,
 * and against a scripted `net.connect` for the errno and deadline rules
 * that a real socket cannot be made to produce on demand.
 *
 * The verdict suite below carries the three-valued answer. The boolean
 * suite covers `probePeerSocket`, which no caller in this repository uses
 * any more: it predates the verdict, and the one consumer it had -- the
 * read-only peer listing -- moved to `probePeerSocketVerdict` so its own
 * tests could tell `unknown` from `dead`. The wrapper stays exported for
 * callers outside this repository, and its suite is what pins the collapse
 * they get. Kept apart from the verdict suite because the interesting
 * cases are exactly the ones where the two disagree -- `unknown` and
 * `dead` both read as `false`.
 *
 * 日本語
 * 到達可能/古い（stale）ケースは本物のソケットに対して、本物のソケットでは狙って起こせない
 * errno や期限（deadline）の規則は台本どおりに動く `net.connect` に対して、`probePeerSocket` を
 * 検証する。
 *
 * 下の判定（verdict）スイートは 3 値の答えを扱う。真偽値スイートが扱う `probePeerSocket` は、
 * もはやこのリポジトリ内のどの呼び出し側も使っていない。これは判定版より前からあり、唯一の
 * 利用者だった読み取り専用のピア一覧は、自身のテストで `unknown` と `dead` を区別できるよう
 * `probePeerSocketVerdict` に移行した。このラッパーはリポジトリ外の呼び出し側のために export が
 * 残されており、そのスイートが彼らの受け取る「潰し方（collapse）」を固定している。判定スイートと
 * 分けているのは、興味深いケースがまさに両者の食い違う箇所（`unknown` と `dead` がどちらも
 * `false` として読まれる）だから。
 */

// 【補足】このファイルの役割: uds-client.ts の生存確認プローブ（probePeerSocketVerdict /
// probePeerSocket）の単体テスト。probePeerSocketVerdict は uds-inbox.ts の孤児ソケット掃除
// （sweepOrphanSockets / sweepOrphanSocketDirs）から呼ばれ、'dead' のときだけファイル削除が
// 許される。そのため「確定できないものを 'dead' と誤判定しない」ことが最重要の検証点になる。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { leaveStaleSocket } from '../test-utils/stale-socket.js';

// 【補足】node:net の connect を差し替えるための仕組み。connectImpl が null なら本物の
// net.connect を呼び、関数が設定されていればそれ（台本どおりの偽ソケット）を返す。
// connectCalls は呼び出し引数の記録で、「接続を試みなかった」ことの検証に使う。
type ConnectImpl = (...args: unknown[]) => unknown;
let connectImpl: ConnectImpl | null = null;
const connectCalls: unknown[][] = [];

// 【補足】ESM では `import * as net` と `import net from`（default）の両方の参照があり得るので、
// 名前付きエクスポートと default の両方の connect を差し替えている。
vi.mock('node:net', async () => {
  const real = await vi.importActual<typeof import('node:net')>('node:net');
  const connect = (...args: unknown[]) => {
    connectCalls.push(args);
    return connectImpl
      ? connectImpl(...args)
      : (real.connect as ConnectImpl)(...args);
  };
  return { ...real, default: { ...real, connect }, connect };
});

// 【補足】vi.mock の登録後に動的 import し、テスト対象がモック版の node:net を使うようにする。
const { probePeerSocket, probePeerSocketVerdict, PROBE_TIMEOUT_MS } =
  await import('./uds-client.js');
const { startPeerInbox } = await import('./uds-inbox.js');

const isWindows = process.platform === 'win32';

/** A socket that never connects; the test scripts what it emits. （接続しないソケット。何を emit するかはテストが台本として決める。） */
// 【補足】`EventEmitter & { destroy: () => void }` は交差型（intersection type）。Java の
// 「クラス継承 + インターフェース実装」に近く、両方のメンバーを持つ型を表す。
function scriptedSocket(): EventEmitter & { destroy: () => void } {
  const socket = new EventEmitter() as EventEmitter & { destroy: () => void };
  socket.destroy = vi.fn();
  return socket;
}

/** Drive one `connect` failure through the probe, for errnos a real
 * socket cannot be made to produce on demand.
 * 日本語: 本物のソケットでは狙って起こせない errno 用に、`connect` の失敗を 1 回だけプローブに流し込む。
 * 【補足】queueMicrotask で 'error' の emit を遅らせるのは、プローブ側が socket.on('error', …) を
 * 登録し終えてから発火させるため（同期的に emit すると誰も受け取れない）。 */
function scriptErrno(code: string): void {
  const socket = scriptedSocket();
  connectImpl = () => {
    queueMicrotask(() =>
      socket.emit('error', Object.assign(new Error(code), { code })),
    );
    return socket;
  };
}

// 【補足】指定 errno で失敗させたときの判定（3 値）と真偽値をそれぞれ返すヘルパー。
// パス '/tmp/scripted.sock' は isLocalIpcPath() を通過させるための絶対パスで、実在は不要。
async function probeVerdictWithError(code: string) {
  scriptErrno(code);
  return probePeerSocketVerdict('/tmp/scripted.sock');
}

async function probeBooleanWithError(code: string) {
  scriptErrno(code);
  return probePeerSocket('/tmp/scripted.sock');
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-probe-'));
  connectImpl = null;
  connectCalls.length = 0;
});

// 【補足】偽タイマー（vi.useFakeTimers）を使ったテストの後も、必ず本物のタイマーに戻す。
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// 【補足】真偽値版 probePeerSocket(): 'alive' のときだけ true、'dead' と 'unknown' はどちらも false。
describe.skipIf(isWindows)('probePeerSocket', () => {
  // 【補足】実際に startPeerInbox() で受信箱を立ち上げ、待ち受け中のソケットなら true になることを確認する。
  it('is true for a socket something is listening on', async () => {
    const inbox = await startPeerInbox({
      socketPath: path.join(tmpDir, 'socks', 'live.sock'),
      onFrame: () => {},
    });
    if (!inbox) throw new Error('inbox failed to start');
    try {
      expect(await probePeerSocket(inbox.socketPath)).toBe(true);
    } finally {
      await inbox.close();
    }
  });

  // 【補足】ファイル自体が無い（ENOENT）場合は false。
  it('is false for an address nothing listens on', async () => {
    expect(await probePeerSocket(path.join(tmpDir, 'gone.sock'))).toBe(false);
  });

  it('is false for a stale socket file left by a dead process', async () => {
    // A leftover inode stats fine; only the dial (ECONNREFUSED) says it is dead.
    // 残った inode は stat では正常に見える。死んでいると分かるのは接続試行（ECONNREFUSED）だけ。
    const stale = path.join(tmpDir, 'stale.sock');
    await leaveStaleSocket(stale);
    expect(await probePeerSocket(stale)).toBe(false);
  });

  // 【補足】相対パスや UNC 風パスは isLocalIpcPath() で弾かれ、net.connect 自体が呼ばれない
  // （connectCalls が空）ことを検証する。悪意あるレジストリレコード対策。
  it('refuses to dial a non-local path', async () => {
    expect(await probePeerSocket('relative/peer.sock')).toBe(false);
    expect(await probePeerSocket('//host/share/peer.sock')).toBe(false);
    expect(connectCalls).toHaveLength(0);
  });

  it('is false for every answer short of a listener, conclusive or not', async () => {
    // The collapse this consumer wants: only `alive` advertises a peer as
    // messageable, so an inconclusive probe reads the same as a dead one.
    // この利用者が望む潰し方: メッセージ送信可能としてピアを示すのは `alive` だけなので、
    // 決め手のないプローブは死んだものと同じに読まれる。
    // 【補足】EAGAIN（listen バックログ満杯）は「リスナーがいて混雑中」= 'alive' なので true になる。
    // EMFILE（'unknown'）と ECONNREFUSED（'dead'）はどちらも false に潰れる。
    expect(await probeBooleanWithError('EAGAIN')).toBe(true);
    expect(await probeBooleanWithError('EMFILE')).toBe(false);
    expect(await probeBooleanWithError('ECONNREFUSED')).toBe(false);
  });

  // 【補足】偽タイマーで時間を進め、PROBE_TIMEOUT_MS（250ms）の 1ms 手前では未決着、ちょうどで
  // false に決着し、ソケットが destroy() されて fd が解放されることを確認する。
  it('gives up after PROBE_TIMEOUT_MS when the listener never accepts', async () => {
    vi.useFakeTimers();
    const socket = scriptedSocket();
    connectImpl = () => socket;
    let settled: boolean | null = null;
    void probePeerSocket('/tmp/hung.sock').then((alive) => {
      settled = alive;
    });
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    expect(socket.destroy).toHaveBeenCalled();
  });
});

// 【補足】3 値判定版 probePeerSocketVerdict(): 'alive' / 'dead' / 'unknown' の振り分け規則を検証する。
describe.skipIf(isWindows)('probePeerSocketVerdict', () => {
  it('is alive only when a listener answers or the backlog is full', async () => {
    const inbox = await startPeerInbox({
      socketPath: path.join(tmpDir, 'socks', 'live.sock'),
      onFrame: () => {},
    });
    if (!inbox) throw new Error('inbox failed to start');
    try {
      expect(await probePeerSocketVerdict(inbox.socketPath)).toBe('alive');
    } finally {
      await inbox.close();
    }
    // A saturated listen backlog is a busy session, not a dead one.
    // listen バックログが飽和しているのは混雑したセッションであって、死んだセッションではない。
    // 【補足】EAGAIN は POSIX、EBUSY は Windows 名前付きパイプでのバックログ満杯に相当する。
    expect(await probeVerdictWithError('EAGAIN')).toBe('alive');
    expect(await probeVerdictWithError('EBUSY')).toBe('alive');
  });

  it('is dead only when the dial reached the path and found nothing', async () => {
    expect(await probePeerSocketVerdict(path.join(tmpDir, 'gone.sock'))).toBe(
      'dead',
    );
    // A leftover inode stats fine; only the dial (ECONNREFUSED) says it is
    // dead, and this is the one verdict that licenses an unlink.
    // 残った inode は stat では正常に見える。死んでいると分かるのは接続試行（ECONNREFUSED）だけで、
    // これが unlink（削除）を許可する唯一の判定。
    const stale = path.join(tmpDir, 'stale.sock');
    await leaveStaleSocket(stale);
    expect(await probePeerSocketVerdict(stale)).toBe('dead');
  });

  it('is unknown when the probe establishes nothing about the peer', async () => {
    // Descriptor exhaustion and permission errors are about this process,
    // not the peer; an unenumerated errno has not been reasoned about at
    // all. None of them may be spent as proof of death.
    // ディスクリプタ枯渇や権限エラーはピアではなくこのプロセス側の事情。列挙されていない errno は
    // そもそも検討されていない。どれも死亡の証拠として使ってはならない。
    expect(await probeVerdictWithError('EMFILE')).toBe('unknown');
    expect(await probeVerdictWithError('ENFILE')).toBe('unknown');
    expect(await probeVerdictWithError('EACCES')).toBe('unknown');
    expect(await probeVerdictWithError('EPERM')).toBe('unknown');
    expect(await probeVerdictWithError('EPROTOTYPE')).toBe('unknown');
    // Nothing was dialled at all here, so nothing was established.
    // ここでは接続をまったく試みていないので、何も確定していない。
    expect(await probePeerSocketVerdict('relative/peer.sock')).toBe('unknown');
  });

  it('is unknown, not dead, when the deadline wins', async () => {
    // The case the sweep turns on: a slow peer and a stalled prober are
    // indistinguishable from here, so the timeout must not delete anything.
    // 掃除処理の成否を分けるケース: 遅いピアと停滞したプローブ側はここからは区別できないので、
    // タイムアウトで何かを削除してはならない（'dead' ではなく 'unknown' を返す）。
    vi.useFakeTimers();
    const socket = scriptedSocket();
    connectImpl = () => socket;
    let settled: string | null = null;
    void probePeerSocketVerdict('/tmp/hung.sock').then((verdict) => {
      settled = verdict;
    });
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
    expect(settled).toBe('unknown');
  });
});
