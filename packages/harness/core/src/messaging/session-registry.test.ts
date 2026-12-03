/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setConfigHomeDirOverride } from '../utils/paths.js';
import { toUdsAddress } from './peer-address.js';
import {
  PEER_PROTOCOL_VERSION,
  _resetSessionRegistryStateForTest,
  getSessionRegistryDir,
  getSessionRegistryPath,
  isKnownPeerAddress,
  isProcessAlive,
  listLivePeerSessions,
  probeSocket,
  readSessionRegistry,
  refreshSessionRegistryEntry,
  removeSessionRegistryEntry,
  writeSessionRegistryEntry,
  type SessionRegistryEntry,
} from './session-registry.js';

// Pass-through, so the registry still reads a real directory; the spy is how
// a test counts reads.
// 素通し（pass-through）のモックなので、レジストリは引き続き本物のディレクトリを読む。スパイは、テストが読み込み回数を数えるための手段。
//
// 【補足】このファイルの役割: session-registry.ts（生存セッションのレジストリ）を検証する。
// 各セッションは `<設定ホーム>/sessions/<pid>.json` に自分の情報（pid・作業ディレクトリ・状態・待ち受けソケットのパス等）を書き、
// 他セッションはこのディレクトリを読んでピアを見つける。ファイルは誰でも書けるので信用せず、読むたびに検証し、
// 生存確認はソケットへの実際の接続（probe）で行う。テストでは setConfigHomeDirOverride() で設定ホームを一時ディレクトリに差し替え、
// 本物のソケットを listen して probe の対象にしている。
// vi.fn(actual.readdir) は「本物の readdir を呼びつつ呼び出し回数を記録する」ラッパー（Mockito の spy に相当）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

// 【補足】テストごとの一時ディレクトリ（設定ホームとソケット置き場）と、後で閉じるために記録するサーバー一覧。
let configHome: string;
let socketDir: string;
const servers: net.Server[] = [];

// 【補足】レジストリエントリ 1 件のテストデータ。既定の pid はこのテストプロセス自身。
function entry(
  overrides: Partial<SessionRegistryEntry> = {},
): SessionRegistryEntry {
  return {
    pid: process.pid,
    procStart: Date.now() - 1000,
    startedAt: Date.now(),
    cwd: '/tmp/project',
    sessionId: 'session-1',
    kind: 'interactive',
    status: 'idle',
    messagingSocketPath: '',
    peerProtocol: PEER_PROTOCOL_VERSION,
    ...overrides,
  };
}

/** Binds a real listening socket so probes have something to find. （probe が見つけられるよう、本物の待ち受けソケットを bind する） */
async function listen(name: string): Promise<string> {
  const socketPath = path.join(socketDir, name);
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  server.unref();
  servers.push(server);
  return socketPath;
}

// 【補足】検証を通さずに生のファイルをレジストリディレクトリへ書く。他人が書いた不正なファイルを模すために使う。
async function writeRaw(fileName: string, contents: string): Promise<string> {
  const file = path.join(getSessionRegistryDir(), fileName);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
  return file;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls until the published entry satisfies `predicate`.
 *
 * Refresh is fire-and-forget behind a coalescing timer, so there is nothing to
 * await. Polling the artefact peers actually read is both the honest assertion
 * and the only one available.
 *
 * 日本語
 * 公開されたエントリが `predicate` を満たすまでポーリングする。
 *
 * 更新（refresh）はまとめ用タイマーの後ろで動く「投げっぱなし（fire-and-forget）」なので、await できるものがない。
 * ピアが実際に読む成果物（レジストリのファイル）をポーリングするのが、正直な検証であり、唯一可能な検証でもある。
 * 【補足】for (;;) は無限ループ。10ms ごとに読み直し、timeoutMs を過ぎたら最後に見た値を添えて失敗させる。
 */
async function waitForEntry(
  predicate: (row: SessionRegistryEntry | undefined) => boolean,
  timeoutMs = 2000,
): Promise<SessionRegistryEntry | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = (await readSessionRegistry())[0];
    if (predicate(row)) return row;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for registry entry; last saw ${JSON.stringify(row)}`,
      );
    }
    await sleep(10);
  }
}

describe('session registry', () => {
  // 【補足】各テストで新しい一時ディレクトリを用意し、設定ホームをそこへ向け、モジュール内のキャッシュ等の状態をリセットする。
  // afterEach では listen したサーバーを閉じ、設定ホームの上書きを解除し、一時ディレクトリを削除する。
  beforeEach(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'test-registry-'));
    configHome = path.join(root, 'config');
    socketDir = path.join(root, 'socks');
    await fs.mkdir(configHome, { recursive: true });
    await fs.mkdir(socketDir, { recursive: true });
    setConfigHomeDirOverride(configHome);
    _resetSessionRegistryStateForTest();
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    _resetSessionRegistryStateForTest();
    setConfigHomeDirOverride(undefined);
    await fs.rm(path.dirname(configHome), { recursive: true, force: true });
  });

  // 【補足】基本の書き込み → 読み込み。writeSessionRegistryEntry() は成功すると true を返す。
  it('writes and reads back an entry', async () => {
    const written = entry({ messagingSocketPath: '/tmp/a.sock' });
    expect(await writeSessionRegistryEntry(written)).toBe(true);

    const rows = await readSessionRegistry();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pid: written.pid,
      cwd: '/tmp/project',
      messagingSocketPath: '/tmp/a.sock',
      kind: 'interactive',
      status: 'idle',
    });
  });

  it('removes an entry', async () => {
    await writeSessionRegistryEntry(entry());
    await removeSessionRegistryEntry();
    expect(await readSessionRegistry()).toHaveLength(0);
  });

  // 【補足】レジストリディレクトリ自体が無くても例外にせず空配列を返す（初回起動時など）。
  it('returns empty when the directory is absent', async () => {
    expect(await readSessionRegistry()).toHaveLength(0);
  });

  /**
   * The weakest useful check, offered as exactly that: there is no
   * kernel-verified sender identity, so this only separates "a peer this machine
   * has a record of" from "a string someone supplied".
   *
   * 日本語
   * 役に立つ中では最も弱いチェックであり、まさにそういうものとして提供している。カーネルが検証した送信者の身元は
   * 存在しないので、これは「このマシンに記録があるピア」と「誰かが書いただけの文字列」を区別するにすぎない。
   * 【補足】isKnownPeerAddress() は受信ゲート（uds-server.ts）が、返信先アドレスがレジストリに載っているかを調べるのに使う。
   */
  describe('isKnownPeerAddress', () => {
    it('matches a registry row by socket path', async () => {
      await writeSessionRegistryEntry(
        entry({ messagingSocketPath: '/tmp/peer.sock' }),
      );
      expect(await isKnownPeerAddress('uds:/tmp/peer.sock')).toBe(true);
    });

    it('rejects an address with no registry row', async () => {
      await writeSessionRegistryEntry(
        entry({ messagingSocketPath: '/tmp/peer.sock' }),
      );
      expect(await isKnownPeerAddress('uds:/tmp/ghost.sock')).toBe(false);
    });

    it('rejects a non-uds address', async () => {
      expect(await isKnownPeerAddress('bridge:whatever')).toBe(false);
    });

    // 【補足】空白入りパスをパーセントエンコードしたアドレスでも、デコードして照合できる。
    it('reads the percent-encoded wire form', async () => {
      const socketPath = '/tmp/test socks/1.sock';
      await writeSessionRegistryEntry(
        entry({ messagingSocketPath: socketPath }),
      );
      expect(await isKnownPeerAddress(toUdsAddress(socketPath))).toBe(true);
    });

    it('returns false when nothing is published', async () => {
      expect(await isKnownPeerAddress('uds:/tmp/peer.sock')).toBe(false);
    });

    // Every inbound message asks this, including one about to be refused, so the
    // answer comes from a snapshot rather than a readdir per message. The cost is
    // bounded staleness, which is the point being asserted here.
    // 受信したすべてのメッセージ（拒否されるものも含む）がこれを問い合わせるので、メッセージごとに readdir するのではなく
    // スナップショット（キャッシュ）から答える。その代償は上限付きの古さ（staleness）であり、ここで検証しているのはまさにその点。
    // 【補足】vi.useFakeTimers({ toFake: ['Date'] }) で Date だけを偽物にし、advanceTimersByTime() で時間経過を模擬する
    // （setTimeout などは本物のまま）。
    describe('snapshot lifetime', () => {
      beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
      afterEach(() => vi.useRealTimers());

      // 【補足】一度読んだ後に登録されたエントリは、スナップショットが無効化（リセット）されるまで見えない。
      it('answers from a snapshot until it is invalidated', async () => {
        expect(await isKnownPeerAddress('uds:/tmp/late.sock')).toBe(false);

        await writeSessionRegistryEntry(
          entry({ messagingSocketPath: '/tmp/late.sock' }),
        );
        expect(await isKnownPeerAddress('uds:/tmp/late.sock')).toBe(false);

        _resetSessionRegistryStateForTest();
        expect(await isKnownPeerAddress('uds:/tmp/late.sock')).toBe(true);
      });

      // A miss now holds the message for review, so a peer that registered just
      // after our snapshot gets a second look once the snapshot is not brand new.
      // 見つからない（miss）とメッセージはレビュー待ちとして保留される。だから、スナップショットの直後に登録したピアも、
      // スナップショットが出来たてでなくなれば（250ms 経てば）もう一度確認してもらえる。
      it('re-reads on a miss once the snapshot is a quarter-second old', async () => {
        expect(await isKnownPeerAddress('uds:/tmp/late.sock')).toBe(false);
        await writeSessionRegistryEntry(
          entry({ messagingSocketPath: '/tmp/late.sock' }),
        );

        vi.advanceTimersByTime(250);
        expect(await isKnownPeerAddress('uds:/tmp/late.sock')).toBe(true);
      });

      // 【補足】同時に 10 件の miss が来ても、ディレクトリの読み直し（readdir）は 1 回にまとめられる（読み込み中の Promise を共有）。
      // 大量の偽メッセージでディスク読み込みを連打させる攻撃への対策。
      it('shares one read between concurrent misses', async () => {
        await writeSessionRegistryEntry(
          entry({ messagingSocketPath: '/tmp/peer.sock' }),
        );
        expect(await isKnownPeerAddress('uds:/tmp/peer.sock')).toBe(true);
        vi.advanceTimersByTime(300);

        const readdir = vi.mocked(fs.readdir);
        readdir.mockClear();
        const answers = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            isKnownPeerAddress(`uds:/tmp/ghost-${i}.sock`),
          ),
        );

        expect(answers).toEqual(Array(10).fill(false));
        expect(readdir).toHaveBeenCalledTimes(1);
      });

      // 【補足】見つかった（positive）答えはキャッシュされ、時間が経っても読み直さない。
      it('keeps a positive answer cached', async () => {
        await writeSessionRegistryEntry(
          entry({ messagingSocketPath: '/tmp/peer.sock' }),
        );
        expect(await isKnownPeerAddress('uds:/tmp/peer.sock')).toBe(true);
        vi.advanceTimersByTime(500);

        const readdir = vi.mocked(fs.readdir);
        readdir.mockClear();
        expect(await isKnownPeerAddress('uds:/tmp/peer.sock')).toBe(true);
        expect(readdir).not.toHaveBeenCalled();
      });
    });
  });

  // 【補足】他者が書いた（かもしれない）レジストリファイルの検証・無害化。
  describe('sanitization', () => {
    // 【補足】'007.json' のように正規形（先頭ゼロ無しの pid）でないファイル名は削除する。
    it('deletes files whose name is not exactly <pid>.json', async () => {
      const file = await writeRaw('007.json', JSON.stringify(entry()));
      await readSessionRegistry();
      await expect(fs.stat(file)).rejects.toThrow();
    });

    it('skips unparseable JSON', async () => {
      await writeRaw('4242.json', 'not json');
      expect(await readSessionRegistry()).toHaveLength(0);
    });

    // 【補足】相対パスのソケットは受け付けず、空文字に置き換える（エントリ自体は残る）。
    it('rejects a non-absolute socket path', async () => {
      await writeRaw(
        '4243.json',
        JSON.stringify({ ...entry(), messagingSocketPath: 'relative.sock' }),
      );
      expect((await readSessionRegistry())[0]?.messagingSocketPath).toBe('');
    });

    // 【補足】あり得ない時刻は 0 に、未知の kind / status は undefined にする（不正値をそのまま表示や判断に使わない）。
    it('drops out-of-range timestamps and unknown enum values', async () => {
      await writeRaw(
        '4244.json',
        JSON.stringify({
          ...entry(),
          startedAt: 9e15,
          kind: 'root',
          status: 'compromised',
        }),
      );
      const row = (await readSessionRegistry())[0];
      expect(row?.startedAt).toBe(0);
      expect(row?.kind).toBeUndefined();
      expect(row?.status).toBeUndefined();
    });

    // 【補足】サイズ上限を超える巨大なファイルは読まない（メモリ浪費攻撃の防止）。
    it('ignores a file above the size cap', async () => {
      await writeRaw(
        '4245.json',
        JSON.stringify({ ...entry(), cwd: 'x'.repeat(300 * 1024) }),
      );
      expect(await readSessionRegistry()).toHaveLength(0);
    });
  });

  // 【補足】probeSocket(): 実際にソケットへ接続して、待ち受け中のプロセスがいるかを確かめる（生存確認の本体）。
  describe('probeSocket', () => {
    it('finds a listening socket', async () => {
      expect(await probeSocket(await listen('live.sock'))).toBe(true);
    });

    it('rejects a path with no listener', async () => {
      expect(await probeSocket(path.join(socketDir, 'missing.sock'))).toBe(
        false,
      );
    });

    it('rejects a non-local path', async () => {
      expect(await probeSocket('relative.sock')).toBe(false);
    });
  });

  describe('listLivePeerSessions', () => {
    it('lists every reachable session that is not this process', async () => {
      // Both rows survive. The second one stands for the session that spawned
      // us: its path arrives in an inherited ENV_MESSAGING_SOCKET, and passing
      // that in as "our own socket" is what used to take a child's own parent
      // out of the listing it was about to address.
      // 両方の行が残る。2 つ目は、我々を起動した（spawn した）セッションを表す。そのパスは継承された環境変数
      // ENV_MESSAGING_SOCKET で届くが、以前はそれを「自分自身のソケット」として渡していたため、子プロセスが
      // これから宛先にしようとしている自分の親を一覧から除外してしまっていた。
      const peerSocket = await listen('peer.sock');
      const parentSocket = await listen('parent.sock');
      await writeRaw(
        '4321.json',
        JSON.stringify(entry({ pid: 4321, messagingSocketPath: peerSocket })),
      );
      await writeRaw(
        '4322.json',
        JSON.stringify(entry({ pid: 4322, messagingSocketPath: parentSocket })),
      );

      const live = await listLivePeerSessions();
      expect(live.map((session) => session.messagingSocketPath).sort()).toEqual(
        [peerSocket, parentSocket].sort(),
      );
    });

    // 【補足】自分自身（同じ pid）のエントリは一覧から除外する。
    it('excludes an entry for this process', async () => {
      const socketPath = await listen('self.sock');
      await writeSessionRegistryEntry(
        entry({ messagingSocketPath: socketPath }),
      );
      expect(await listLivePeerSessions()).toHaveLength(0);
    });

    it('collects the file of a dead unreachable session', async () => {
      // pid 1 exists; use an implausible pid so the reaper sees it as dead.
      // pid 1 は存在するので、あり得ない pid を使い、回収処理（reaper）に死んだプロセスとみなさせる。
      // 【補足】プロセスが死んでいてソケットにも繋がらないエントリは、ファイルごと削除（ゴミ掃除）される。
      const file = await writeRaw(
        '999999.json',
        JSON.stringify(
          entry({ pid: 999999, messagingSocketPath: '/tmp/gone.sock' }),
        ),
      );
      await listLivePeerSessions();
      await expect(fs.stat(file)).rejects.toThrow();
    });

    // 【補足】プロセスは生きているがソケットに繋がらない場合は、一時的な不調かもしれないのでファイルは消さない。
    it('keeps the file of a live but unreachable session', async () => {
      const file = await writeRaw(
        `${process.pid + 0}.json`,
        JSON.stringify(
          entry({ pid: process.pid, messagingSocketPath: '/tmp/gone.sock' }),
        ),
      );
      await listLivePeerSessions();
      await expect(fs.stat(file)).resolves.toBeDefined();
    });

    it('skips entries with no socket', async () => {
      await writeRaw('4444.json', JSON.stringify(entry({ pid: 4444 })));
      expect(await listLivePeerSessions()).toHaveLength(0);
    });
  });

  // 【補足】isProcessAlive(): pid のプロセスが存在するか。0 や負数は無効として false。
  describe('isProcessAlive', () => {
    it('recognises this process', () => {
      expect(isProcessAlive(process.pid)).toBe(true);
    });

    it('rejects invalid pids', () => {
      expect(isProcessAlive(0)).toBe(false);
      expect(isProcessAlive(-1)).toBe(false);
    });
  });

  it('derives the registry path from the config home', () => {
    expect(getSessionRegistryPath(77)).toBe(
      path.join(configHome, 'sessions', '77.json'),
    );
  });

  // 【補足】refreshSessionRegistryEntry(): 公開済みエントリの一部（名前・状態など）を更新する。
  // 呼び出しは即座に戻り、実際の書き込みは 250ms のまとめ（coalesce）タイマー後に行う。変化が止まらなくても最大 2 秒で書く。
  describe('refreshSessionRegistryEntry', () => {
    it('[AC1] republishes a changed name without a second full write', async () => {
      await writeSessionRegistryEntry(entry({ name: 'before' }));
      refreshSessionRegistryEntry({ name: 'after' });

      const row = await waitForEntry((r) => r?.name === 'after');
      expect(row?.name).toBe('after');
    });

    // 【補足】セッション ID の差し替えと名前の消去（undefined）を同時に反映できる（/clear 等で新しいセッションに切り替わる場合）。
    it('replaces the session id and clears the previous name together', async () => {
      await writeSessionRegistryEntry(
        entry({ sessionId: 'old-session', name: 'old-name' }),
      );
      refreshSessionRegistryEntry({
        sessionId: 'new-session',
        name: undefined,
      });

      const row = await waitForEntry(
        (current) => current?.sessionId === 'new-session',
      );
      expect(row?.name).toBeUndefined();
    });

    // 【補足】起動時刻・プロセス開始時刻・pid は更新で変わらない（プロセスを識別する不変の値）。
    it('[AC3] preserves startedAt, procStart and pid', async () => {
      const original = entry({ name: 'before' });
      await writeSessionRegistryEntry(original);
      refreshSessionRegistryEntry({ name: 'after' });

      const row = await waitForEntry((r) => r?.name === 'after');
      expect(row?.startedAt).toBe(original.startedAt);
      expect(row?.procStart).toBe(original.procStart);
      expect(row?.pid).toBe(original.pid);
    });

    // 【補足】型をキャストして不変フィールドを無理に渡しても無視される。
    it('[AC3] ignores immutable fields even when a caller forces them', async () => {
      const original = entry({ name: 'before' });
      await writeSessionRegistryEntry(original);
      refreshSessionRegistryEntry({
        name: 'after',
        startedAt: 1,
        procStart: 2,
      } as Partial<SessionRegistryEntry>);

      const row = await waitForEntry((r) => r?.name === 'after');
      expect(row?.startedAt).toBe(original.startedAt);
      expect(row?.procStart).toBe(original.procStart);
    });

    // 【補足】一度も公開していない状態で更新しても、何も書かない（マージする元が無いので）。
    it('[AC4] writes nothing when no entry was ever published', async () => {
      refreshSessionRegistryEntry({ name: 'ghost' });
      await sleep(400);
      expect(await readSessionRegistry()).toHaveLength(0);
    });

    it('[AC4] writes nothing after a failed publish', async () => {
      // An entry whose directory cannot be created never becomes published, so
      // a later refresh has no base to merge onto.
      // ディレクトリを作れなかったエントリは公開済みにならないので、後の更新にはマージする元が無い。
      // 【補足】'sessions' という名前の通常ファイルを先に置いて、ディレクトリ作成を失敗させている。
      const blocked = path.join(configHome, 'sessions');
      await fs.writeFile(blocked, 'not a directory');
      expect(await writeSessionRegistryEntry(entry())).toBe(false);

      refreshSessionRegistryEntry({ name: 'ghost' });
      await sleep(400);
      await fs.rm(blocked, { force: true });
      expect(await readSessionRegistry()).toHaveLength(0);
    });

    // 【補足】マージ結果が今と同じなら書き込まない。ファイルの更新時刻（mtimeMs）が変わらないことで確認する。
    it('[AC6] does not write when the merged entry is unchanged', async () => {
      await writeSessionRegistryEntry(
        entry({ name: 'stable', status: 'idle' }),
      );
      const before = await fs.stat(getSessionRegistryPath());

      refreshSessionRegistryEntry({ name: 'stable' });
      refreshSessionRegistryEntry({ status: 'idle' });
      await sleep(400);

      const after = await fs.stat(getSessionRegistryPath());
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });

    // 【補足】まとめ期間内に busy → idle と戻った変更は、結局変化なしなので書き込まない。
    it('[AC6] drops a queued change that is reverted inside the window', async () => {
      await writeSessionRegistryEntry(entry({ status: 'idle' }));
      const before = await fs.stat(getSessionRegistryPath());

      refreshSessionRegistryEntry({ status: 'busy' });
      refreshSessionRegistryEntry({ status: 'idle' });
      await sleep(400);

      const after = await fs.stat(getSessionRegistryPath());
      expect(after.mtimeMs).toBe(before.mtimeMs);
    });

    it('[decision 6] forces a write when changes never stop arriving', async () => {
      await writeSessionRegistryEntry(entry({ status: 'idle' }));

      // Faster than the 250ms coalesce window, so a plain trailing debounce
      // would never fire; the 2s maximum wait is what makes this terminate.
      // 250ms のまとめ期間より速く変化させるので、単純な末尾デバウンス（trailing debounce）では永遠に発火しない。
      // 最大 2 秒の待ち時間があるからこそ、これは終わる。
      // 【補足】setInterval で 50ms ごとに状態を変え続け、それでも 4 秒以内に書き込まれることを確認する。finally でタイマーを必ず止める。
      const statuses = ['busy', 'waiting', 'shell'] as const;
      let index = 0;
      const flapping = setInterval(() => {
        refreshSessionRegistryEntry({ status: statuses[index++ % 3] });
      }, 50);

      try {
        const row = await waitForEntry((r) => r?.status !== 'idle', 4000);
        expect(row?.status).toBeDefined();
      } finally {
        clearInterval(flapping);
      }
    });

    // 【補足】終了処理（removeSessionRegistryEntry）の後に、保留中の更新がファイルを復活させないこと。
    it('[AC7] a pending refresh cannot outlive teardown', async () => {
      await writeSessionRegistryEntry(entry({ name: 'before' }));
      refreshSessionRegistryEntry({ name: 'after' });
      await removeSessionRegistryEntry();

      await sleep(400);
      expect(await readSessionRegistry()).toHaveLength(0);
    });

    it('[AC9] concurrent writes all succeed, and the last one issued wins', async () => {
      // Every write in this process shares one temp path, so these race each
      // other directly: unserialized, they truncate each other's bytes and all
      // but one rename fails ENOENT. Refresh coalesces, so it is this primitive
      // — not a burst of refreshes — that has to hold the line.
      // このプロセス内の書き込みはすべて同じ一時ファイルのパスを使うので、これらは直接競合する。直列化しなければ
      // 互いのバイトを切り詰め合い、1 つを除くすべての rename が ENOENT で失敗する。refresh はまとめられるので、
      // 防衛線を守らなければならないのは refresh の連打ではなく、この基本操作（writeSessionRegistryEntry）である。
      // 【補足】20 件を同時に書いても全部成功し、最後に発行した 'n19' が残ることを確認する。
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          writeSessionRegistryEntry(
            entry({ name: `n${i}`, sessionId: `s${i}` }),
          ),
        ),
      );

      expect(results.every(Boolean)).toBe(true);
      const row = (await readSessionRegistry())[0];
      expect(row?.name).toBe('n19');
      expect(row?.sessionId).toBe('s19');
    });

    it('[AC9] a refresh flushed onto an in-flight write is not lost', async () => {
      await writeSessionRegistryEntry(entry({ name: 'first' }));

      // Queue a second full publish and a refresh in the same tick. The refresh
      // merges onto whatever is published when it flushes, and must not be
      // overtaken by the write it was issued after.
      // 2 回目の全体公開と refresh を同じティック（イベントループの 1 周）で積む。refresh は書き出す時点で公開済みの内容に
      // マージされるので、自分より前に発行された書き込みに追い越されてはならない。
      const publish = writeSessionRegistryEntry(
        entry({ name: 'second', status: 'busy' }),
      );
      refreshSessionRegistryEntry({ name: 'third' });
      await publish;

      const row = await waitForEntry((r) => r?.name === 'third');
      expect(row?.name).toBe('third');
    });
  });
});
