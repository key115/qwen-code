/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_FEATURE_PREFIX } from '../config/brand.js';
import { CROSS_SESSION_FEATURE_NAME } from './cross-session-feature.js';
import { toUdsAddress } from './peer-address.js';
import {
  addressLabel,
  assignPeerLabels,
  baseNameForSession,
  boundPeerIdentity,
  displayNameForSession,
  formatPeersForModel,
  handleFact,
  listAllPeers,
  peerHandle,
  peerHandleFromAddress,
  resolvePeerRecipient,
  shortRef,
  type PeerEntry,
} from './peer-listing.js';
import type { LivePeerSession } from './session-registry.js';

// 【補足】このファイルの役割: peer-listing.ts（他セッション＝ピアの一覧作成・命名・宛先解決）を検証する。
// 主な概念:
// - 表示名（displayName）: タイトルがあればタイトル、無ければ「作業ディレクトリ名-ハンドル」（例: `api-4f`）
// - ハンドル（handle）: ソケットパスのハッシュから作る 2 桁の 16 進。マシン上のどの一覧でも同じ値になる
// - ref: 同じく 6 桁の 16 進（ハンドルが衝突したとき用のより長い識別子）
// - ラベルラダー（label ladder）: 一覧で名前が衝突したら「名前 → 名前-ハンドル → 名前-ref」と段階的に長くして一意にする
// - resolvePeerRecipient(): SendMessage の宛先文字列（名前・ハンドル・ref・uds: アドレス）からピアを特定する。
//   一意に決まらなければ推測せず ambiguous を返す（誤送信防止）
// 一覧に表示した文字列は必ず同じピアに解決し戻せる（往復できる）こと、が全体を通した最重要の性質。
// [ACn] [RAn] は受け入れ条件・レビュー指摘の管理番号と思われる【推測】。

// 【補足】モック: boundMessagingSocket は「このプロセスが bind したソケットのパス」、
// listLivePeerSessions はセッションレジストリから生存セッション一覧を読む関数。
// どちらも実際のソケット/ファイルに触れずに結果を制御するため差し替える。
const mocks = vi.hoisted(() => ({
  boundMessagingSocket: vi.fn<() => string | undefined>(() => undefined),
  listLivePeerSessions: vi.fn(),
}));

vi.mock('./uds-server.js', () => ({
  boundMessagingSocket: mocks.boundMessagingSocket,
}));

vi.mock('./session-registry.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./session-registry.js')>();
  return { ...actual, listLivePeerSessions: mocks.listLivePeerSessions };
});

const FEATURE_ENV = `${ENV_FEATURE_PREFIX}${CROSS_SESSION_FEATURE_NAME}`;

// 【補足】生存ピアセッション 1 件のテストデータ（既定は /home/dev/project で待機中の対話型セッション）。
function session(overrides: Partial<LivePeerSession> = {}): LivePeerSession {
  return {
    pid: 100,
    procStart: 0,
    startedAt: Date.now() - 60_000,
    cwd: '/home/dev/project',
    messagingSocketPath: '/tmp/socks/100.sock',
    peerProtocol: 1,
    kind: 'interactive',
    status: 'idle',
    ...overrides,
  };
}

// 【補足】本物の命名関数を使ってピア一覧の 1 件を作る。name を undefined にするとタイトル無しのセッションになる。
function peer(
  name: string | undefined,
  socketPath: string,
  overrides: Partial<LivePeerSession> = {},
): PeerEntry {
  const live = session({
    messagingSocketPath: socketPath,
    ...(name !== undefined && { name }),
    ...overrides,
  });
  return {
    transport: 'uds',
    address: `uds:${socketPath}`,
    session: live,
    baseName: baseNameForSession(live),
    displayName: displayNameForSession(live),
    handle: peerHandle(socketPath),
    ref: shortRef('session', socketPath),
  };
}

/** An untitled session in `cwd`, which is how a peer is normally named. （`cwd` で動くタイトル無しのセッション。ピアは通常この形で名付けられる） */
function untitled(cwd: string, socketPath: string): PeerEntry {
  return peer(undefined, socketPath, { cwd });
}

describe('peer listing', () => {
  // 【補足】セッション 1 件から表示名を作る規則の検証。
  describe('displayNameForSession', () => {
    it('[AC2] prefers the session name, unsuffixed', () => {
      expect(displayNameForSession(session({ name: 'worker' }))).toBe('worker');
    });

    // 【補足】タイトル無しなら作業ディレクトリ名の末尾（basename）にハンドルを付ける。
    it('[AC1] suffixes the working directory basename with the handle', () => {
      const live = session();
      expect(displayNameForSession(live)).toBe(
        `project-${peerHandle(live.messagingSocketPath)}`,
      );
    });

    // 【補足】同じディレクトリで 2 つ起動しても、ソケットが違えばハンドルが違うので表示名が区別される。
    it('[AC1] two untitled sessions in one directory are named apart', () => {
      const first = session({ messagingSocketPath: '/tmp/socks/1.sock' });
      const second = session({ messagingSocketPath: '/tmp/socks/2.sock' });

      expect(displayNameForSession(first)).not.toBe(
        displayNameForSession(second),
      );
    });

    // 【補足】作業ディレクトリが不明（'?'）なら '(untitled)' を基本名にする。
    it('falls back again when there is no cwd', () => {
      const live = session({ cwd: '?' });
      expect(displayNameForSession(live)).toBe(
        `(untitled)-${peerHandle(live.messagingSocketPath)}`,
      );
    });

    // A session that failed to bind can still send, cannot be replied to, and
    // has no handle to offer.
    // ソケットの bind に失敗したセッションでも送信はできるが、返信は受けられず、示せるハンドルも無い。
    it('omits the handle when the session never bound a socket', () => {
      expect(displayNameForSession({ cwd: '/home/dev/project' })).toBe(
        'project',
      );
    });

    it('reads the base name from the record, not from a rendering', () => {
      // A title ending in a handle-shaped suffix must not be mistaken for one.
      // ハンドルのような形のサフィックス（-9c）で終わるタイトルを、ハンドルと取り違えてはならない。
      // 【補足】表示名を分解して基本名を推測するのではなく、レジストリの記録（name）から直接読むことで誤認を防ぐ。
      expect(baseNameForSession(session({ name: 'Fix login bug-9c' }))).toBe(
        'Fix login bug-9c',
      );
    });
  });

  describe('peerHandle', () => {
    // 【補足】ハンドルは 16 進 2 桁で、同じソケットの ref（6 桁）の先頭 2 桁と一致する（同じハッシュから作るため）。
    it('is two hex digits and a prefix of the ref', () => {
      const handle = peerHandle('/tmp/a.sock');
      expect(handle).toMatch(/^[0-9a-f]{2}$/);
      expect(shortRef('session', '/tmp/a.sock').startsWith(handle)).toBe(true);
    });

    // [AC10] The property that makes it safe for one session to tell another,
    // in prose, to ask `-46`: the handle is a function of the socket alone.
    // [AC10] あるセッションが別のセッションに文章で「`-46` に聞いて」と伝えても安全である理由となる性質。
    // ハンドルはソケットだけから決まる関数である（誰が計算しても同じ値になる）。
    it('[AC10] is the same in every listing on the machine', () => {
      expect(peerHandle('/tmp/a.sock')).toBe(peerHandle('/tmp/a.sock'));
      expect(peerHandleFromAddress('uds:/tmp/a.sock')).toBe(
        peerHandle('/tmp/a.sock'),
      );
    });

    // 【補足】UDS 以外のアドレスにはハンドルが無い。
    it('has no handle for an address that is not a socket', () => {
      expect(peerHandleFromAddress('bridge:abc')).toBeUndefined();
    });
  });

  // 【補足】boundPeerIdentity(): このセッション自身の身元（アドレス・ハンドル・ref）。送信者名や /status 表示に使う。
  describe('boundPeerIdentity', () => {
    let previousFeature: string | undefined;

    beforeEach(() => {
      previousFeature = process.env[FEATURE_ENV];
      mocks.boundMessagingSocket.mockReturnValue(undefined);
      mocks.listLivePeerSessions.mockResolvedValue([]);
    });

    afterEach(() => {
      if (previousFeature === undefined) delete process.env[FEATURE_ENV];
      else process.env[FEATURE_ENV] = previousFeature;
    });

    it('is undefined when this process never bound a socket', () => {
      expect(boundPeerIdentity()).toBeUndefined();
    });

    it('reports the address, handle and ref of the bound socket', () => {
      mocks.boundMessagingSocket.mockReturnValue('/tmp/socks/42.sock');

      expect(boundPeerIdentity()).toEqual({
        address: 'uds:/tmp/socks/42.sock',
        socketPath: '/tmp/socks/42.sock',
        handle: peerHandle('/tmp/socks/42.sock'),
        ref: shortRef('session', '/tmp/socks/42.sock'),
      });
    });

    // The point of deriving this in core: a session's self-reported ref and the
    // ref every peer computes for it must be the same string. Asserting through
    // the real listAllPeers is what makes a change to either derivation fail
    // here rather than silently desynchronizing the two.
    // これを core で導出する狙い: セッションが自己申告する ref と、各ピアがそのセッションについて計算する ref は
    // 同じ文字列でなければならない。本物の listAllPeers を通して検証することで、どちらかの導出方法が変わったときに、
    // 2 つが黙ってずれるのではなく、ここでテストが失敗するようになる。
    it('reports the same ref a peer computes for the same socket', async () => {
      process.env[FEATURE_ENV] = '1';
      const socketPath = '/tmp/socks/42.sock';
      mocks.boundMessagingSocket.mockReturnValue(socketPath);
      mocks.listLivePeerSessions.mockResolvedValue([
        session({ messagingSocketPath: socketPath }),
      ]);

      const [entry] = await listAllPeers();

      expect(entry.ref).toBe(boundPeerIdentity()?.ref);
      expect(entry.handle).toBe(boundPeerIdentity()?.handle);
      expect(entry.address).toBe(boundPeerIdentity()?.address);
    });
  });

  // 【補足】shortRef(): 16 進 6 桁の安定した（同じ入力なら常に同じ）識別子。
  describe('shortRef', () => {
    it('is stable and six hex digits', () => {
      const ref = shortRef('session', '/tmp/a.sock');
      expect(ref).toMatch(/^[0-9a-f]{6}$/);
      expect(shortRef('session', '/tmp/a.sock')).toBe(ref);
      expect(shortRef('session', '/tmp/b.sock')).not.toBe(ref);
    });
  });

  // 【補足】addressLabel() / assignPeerLabels(): 一覧の中で各ピアに一意なラベルを割り当てる（ラベルラダー）。
  describe('addressLabel', () => {
    it('[AC2] leaves a unique title alone', () => {
      const peers = [peer('alpha', '/tmp/a.sock'), peer('beta', '/tmp/b.sock')];
      expect(addressLabel(peers, peers[0])).toBe('alpha');
    });

    // 【補足】同じタイトルが 2 つあれば、1 段上げて「タイトル-ハンドル」にする。
    it('escalates a shared title to the handle rung', () => {
      const peers = [peer('twin', '/tmp/a.sock'), peer('twin', '/tmp/b.sock')];
      expect(addressLabel(peers, peers[0])).toBe(`twin-${peers[0].handle}`);
      expect(addressLabel(peers, peers[1])).toBe(`twin-${peers[1].handle}`);
    });

    // 【補足】ハンドル（2 桁）まで衝突したら、さらに上げて「タイトル-ref（6 桁）」にする。
    // 衝突は実際のパスからは作りにくいので、handle を 'aa' に上書きして人工的に作っている。
    it('escalates to the ref rung when handles collide too', () => {
      const collided = (name: string, socketPath: string) => ({
        ...peer(name, socketPath),
        handle: 'aa',
      });
      const peers = [
        collided('twin', '/tmp/a.sock'),
        collided('twin', '/tmp/b.sock'),
      ];

      expect(addressLabel(peers, peers[0])).toBe(`twin-${peers[0].ref}`);
      expect(addressLabel(peers, peers[1])).toBe(`twin-${peers[1].ref}`);
    });

    // 【補足】タイトル無しのピアは表示名に既にハンドルが入っているので、同じディレクトリでも段を上げる必要がない。
    it('[AC1] untitled peers in one directory need no escalation', () => {
      const peers = [
        untitled('/home/dev/api', '/tmp/a.sock'),
        untitled('/home/dev/api', '/tmp/b.sock'),
      ];
      const labels = assignPeerLabels(peers);

      expect(labels.get(peers[0])).toBe(peers[0].displayName);
      expect(labels.get(peers[1])).toBe(peers[1].displayName);
    });

    // A title can spell exactly what another peer's suffixed name spells. The
    // rung the untitled peer already occupies is not taken from it.
    // タイトルが、別のピアのサフィックス付きの名前とまったく同じ綴りになることがある。
    // タイトル無しのピアが既に使っている段（ラベル）は、そのピアから奪われない。
    // 【補足】なりすまし（impostor）の方が段を上げられる。
    it('escalates the title that collides with a suffixed name', () => {
      const plain = untitled('/home/dev/api', '/tmp/a.sock');
      const impostor = peer(plain.displayName, '/tmp/b.sock');
      const labels = assignPeerLabels([plain, impostor]);

      expect(labels.get(plain)).toBe(plain.displayName);
      expect(labels.get(impostor)).toBe(
        `${impostor.baseName}-${impostor.handle}`,
      );
    });
  });

  // 【補足】handleFact(): 一覧の行に「handle -xx」という補足を付けるか。ラベルが既にハンドルや ref を含むなら付けない。
  describe('handleFact', () => {
    it('states the handle for a label that does not carry it', () => {
      const alpha = peer('alpha', '/tmp/a.sock');
      expect(handleFact('alpha', alpha)).toBe(`handle -${alpha.handle}`);
    });

    it('says nothing when the label already ends in the suffix', () => {
      const plain = untitled('/home/dev/api', '/tmp/a.sock');
      expect(handleFact(plain.displayName, plain)).toBeUndefined();
      expect(handleFact(`api-${plain.ref}`, plain)).toBeUndefined();
    });
  });

  // 【補足】formatPeersForModel(): ListAgents ツールがモデルに返す一覧テキストを作る。
  describe('formatPeersForModel', () => {
    it('says so when nothing is reachable', () => {
      expect(formatPeersForModel([], { localAgents: [] })).toContain(
        'none reachable',
      );
    });

    // 【補足】プロセス内のエージェント（チームメイト等）と、他セッション（Peer sessions）は別のグループとして表示する。
    it('lists local agents separately from peers', () => {
      const output = formatPeersForModel([peer('alpha', '/tmp/a.sock')], {
        localAgents: ['Reviewer'],
      });
      expect(output).toContain('Reviewer');
      expect(output).toContain('alpha');
      expect(output).toContain('Peer sessions');
    });

    // 【補足】各ピアの状態（idle/busy）と作業ディレクトリも載せ、モデルがどの相手か判断できるようにする。
    it('includes status and working directory', () => {
      const output = formatPeersForModel([peer('alpha', '/tmp/a.sock')], {
        localAgents: [],
      });
      expect(output).toContain('idle');
      expect(output).toContain('/home/dev/project');
    });

    // 【補足】タイトル付きピアは名前にハンドルが含まれないので、行にハンドルを明記する（改名後も届く宛先として使える）。
    it('[AC3] states the handle of a titled peer, whose name omits it', () => {
      const alpha = peer('alpha', '/tmp/a.sock');
      const output = formatPeersForModel([alpha], { localAgents: [] });

      expect(output).toContain(`handle -${alpha.handle}`);
      expect(output).toContain('its handle does not');
    });

    // 【補足】名前に既にハンドルが入っている行では繰り返さない。
    it('[AC3] does not repeat the handle when the name already carries it', () => {
      const peers = [
        untitled('/home/dev/api', '/tmp/a.sock'),
        untitled('/home/dev/api', '/tmp/b.sock'),
      ];
      const output = formatPeersForModel(peers, { localAgents: [] });

      const rows = output.split('\n').filter((line) => line.startsWith('- api'));
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).not.toContain('handle -');
    });

    it('[AC3] does not repeat it on an escalated row either', () => {
      const collided = (name: string, socketPath: string) => ({
        ...peer(name, socketPath),
        handle: 'aa',
      });
      const peers = [
        collided('twin', '/tmp/a.sock'),
        collided('twin', '/tmp/b.sock'),
      ];
      const output = formatPeersForModel(peers, { localAgents: [] });

      for (const row of output.split('\n').filter((l) => l.startsWith('- twin'))) {
        expect(row).not.toContain('handle -');
      }
    });

    // 【補足】以前の形式 `ref [xxxxxx]` はもう一覧に出さない（解決側では後方互換として受け付ける）。
    it('no longer publishes the bracketed ref', () => {
      const output = formatPeersForModel([peer('alpha', '/tmp/a.sock')], {
        localAgents: [],
      });
      expect(output).not.toContain('ref [');
    });
  });

  // 【補足】resolvePeerRecipient(): 宛先文字列からピアを特定する。戻り値は次のどれか（ユニオン型）:
  //   { peer } 一意に特定 / { ambiguous: true, count, candidates } 複数一致 / { staleAddress: true } 終了済みのアドレス / undefined 不明
  // `'peer' in match` は、ユニオン型のどれかをプロパティの有無で見分ける TypeScript の型の絞り込み（narrowing）。
  describe('resolvePeerRecipient', () => {
    it('resolves a unique name', () => {
      const peers = [peer('alpha', '/tmp/a.sock')];
      const match = resolvePeerRecipient(peers, 'alpha');
      expect(match && 'peer' in match && match.peer.displayName).toBe('alpha');
    });

    it('returns undefined for an unknown name', () => {
      expect(resolvePeerRecipient([peer('alpha', '/tmp/a.sock')], 'nope')).toBeUndefined();
    });

    it('refuses to guess between same-named peers', () => {
      const peers = [peer('twin', '/tmp/a.sock'), peer('twin', '/tmp/b.sock')];
      const match = resolvePeerRecipient(peers, 'twin');
      expect(match).toMatchObject({ ambiguous: true, count: 2 });
    });

    // 【補足】`名前 [ref]` の形で書けば同名のピアを区別できる。
    it('disambiguates with the ref form', () => {
      const peers = [peer('twin', '/tmp/a.sock'), peer('twin', '/tmp/b.sock')];
      const match = resolvePeerRecipient(peers, `twin [${peers[1].ref}]`);
      expect(match && 'peer' in match && match.peer.address).toBe(
        'uds:/tmp/b.sock',
      );
    });

    // 【補足】`[ref]` だけでも宛先になる。
    it('accepts a bare ref', () => {
      const peers = [peer('twin', '/tmp/a.sock')];
      const match = resolvePeerRecipient(peers, `[${peers[0].ref}]`);
      expect(match && 'peer' in match).toBe(true);
    });

    it('[AC10] a bare ref still reaches the session after it is renamed', () => {
      const before = peer('planning', '/tmp/a.sock');
      const captured = `[${before.ref}]`;

      // Same session, same socket, new name — what `/rename` or a `SetTopic`
      // now produces in a peer's next listing.
      // 同じセッション・同じソケットで名前だけ新しい。`/rename` や `SetTopic` を実行すると、ピアの次の一覧はこうなる。
      // 【補足】ref はソケットから決まるので、改名前に控えた ref でも届く。
      const after = peer('implementing', '/tmp/a.sock');
      expect(after.displayName).not.toBe(before.displayName);

      expect(resolvePeerRecipient([after], before.displayName)).toBeUndefined();
      const match = resolvePeerRecipient([after], captured);
      expect(match && 'peer' in match && match.peer.address).toBe(
        'uds:/tmp/a.sock',
      );
    });

    it('returns undefined for an unknown ref', () => {
      expect(
        resolvePeerRecipient([peer('twin', '/tmp/a.sock')], 'twin [abcdef]'),
      ).toBeUndefined();
    });

    // 【補足】`-ハンドル` だけでも宛先になる。
    it('[AC4] resolves the handle alone', () => {
      const peers = [
        untitled('/home/dev/api', '/tmp/a.sock'),
        peer('other', '/tmp/b.sock'),
      ];
      const match = resolvePeerRecipient(peers, `-${peers[0].handle}`);
      expect(match && 'peer' in match && match.peer.address).toBe(
        'uds:/tmp/a.sock',
      );
    });

    // 【補足】ハンドルも改名に影響されない。古い表示名ではもう届かないが、ハンドルなら届く。
    it('[AC6] the handle still reaches the session after it is renamed', () => {
      const before = untitled('/home/dev/api', '/tmp/a.sock');
      const captured = `-${before.handle}`;
      const after = peer('implementing', '/tmp/a.sock');

      expect(after.displayName).not.toBe(before.displayName);
      expect(resolvePeerRecipient([after], before.displayName)).toBeUndefined();
      const match = resolvePeerRecipient([after], captured);
      expect(match && 'peer' in match && match.peer.address).toBe(
        'uds:/tmp/a.sock',
      );
    });

    // 【補足】基本名（ディレクトリ名、例 'api'）に一致するピアが 1 つだけなら、それに解決する。
    it('[AC4] resolves a base name that only one peer answers to', () => {
      const peers = [
        untitled('/home/dev/api', '/tmp/a.sock'),
        untitled('/home/dev/web', '/tmp/b.sock'),
      ];
      const match = resolvePeerRecipient(peers, 'api');
      expect(match && 'peer' in match && match.peer.address).toBe(
        'uds:/tmp/a.sock',
      );
    });

    // 【補足】基本名が同じピアが複数あれば曖昧（ambiguous）として返し、推測で選ばない。
    it('[AC5] refuses to guess between peers sharing a base name', () => {
      const peers = [
        untitled('/home/dev/api', '/tmp/a.sock'),
        untitled('/home/dev/api', '/tmp/b.sock'),
      ];
      expect(resolvePeerRecipient(peers, 'api')).toMatchObject({
        ambiguous: true,
        count: 2,
      });
    });

    // Two peers can present the same display name: one titled `api-46`, one
    // untitled whose suffixed name spells it. The listing gives that row to the
    // untitled peer and escalates the other, and the input resolves to whichever
    // row was labelled with it.
    // 2 つのピアが同じ表示名になることがある。一方は `api-46` というタイトル付き、もう一方はサフィックス付きの名前が
    // たまたまそう綴られるタイトル無しのピア。一覧ではその行をタイトル無しのピアに与え、もう一方の段を上げる。
    // そして入力は、そのラベルが付けられた行のピアに解決される。
    it('[AC7] resolves the label the listing showed, not the collision', () => {
      const plain = untitled('/home/dev/api', '/tmp/a.sock');
      const impostor = peer(plain.displayName, '/tmp/b.sock');
      const peers = [plain, impostor];

      expect(assignPeerLabels(peers).get(plain)).toBe(plain.displayName);
      const match = resolvePeerRecipient(peers, plain.displayName);
      expect(match && 'peer' in match && match.peer.address).toBe(
        'uds:/tmp/a.sock',
      );

      // …and the escalated peer is reachable at the label it was given.
      // …そして段を上げられたピアも、割り当てられたラベルで到達できる。
      const escalated = assignPeerLabels(peers).get(impostor) as string;
      const other = resolvePeerRecipient(peers, escalated);
      expect(other && 'peer' in other && other.peer.address).toBe(
        'uds:/tmp/b.sock',
      );
    });

    describe('colliding refs', () => {
      // Refs are a truncated hash, so a collision is possible. Producing one
      // from real socket paths would mean finding a SHA-256 prefix collision,
      // so the entries are built with equal refs directly.
      // ref は切り詰めたハッシュなので衝突はありうる。実際のソケットパスから衝突を作るには SHA-256 の先頭部分が
      // 一致する組を探す必要があるので、同じ ref を持つエントリを直接組み立てている。
      const collided = (name: string, socketPath: string) => ({
        ...peer(name, socketPath),
        ref: 'aaaaaa',
      });

      it('refuses to guess when a ref matches two peers', () => {
        const peers = [
          collided('twin', '/tmp/a.sock'),
          collided('twin', '/tmp/b.sock'),
        ];
        const match = resolvePeerRecipient(peers, 'twin [aaaaaa]');
        expect(match).toMatchObject({ ambiguous: true, count: 2 });
      });

      // 【補足】ref が衝突していても、`名前 [ref]` の名前部分で区別できれば解決する。
      it('still resolves when the display name disambiguates', () => {
        const peers = [
          collided('alpha', '/tmp/a.sock'),
          collided('beta', '/tmp/b.sock'),
        ];
        const match = resolvePeerRecipient(peers, 'beta [aaaaaa]');
        expect(match && 'peer' in match && match.peer.address).toBe(
          'uds:/tmp/b.sock',
        );
      });

      it('is ambiguous for a bare colliding ref', () => {
        const peers = [
          collided('alpha', '/tmp/a.sock'),
          collided('beta', '/tmp/b.sock'),
        ];
        expect(resolvePeerRecipient(peers, '[aaaaaa]')).toMatchObject({
          ambiguous: true,
        });
      });
    });

    // 【補足】曖昧な場合に返す候補（candidates）の中身の検証。SendMessage のエラーメッセージで候補ラベルを示すのに使う。
    describe('ambiguity candidates', () => {
      it('carries every peer the winning tier matched', () => {
        const peers = [peer('twin', '/tmp/a.sock'), peer('twin', '/tmp/b.sock')];
        const match = resolvePeerRecipient(peers, 'twin');
        expect(match).toMatchObject({ ambiguous: true, count: 2 });
        expect(
          match && 'ambiguous' in match ? match.candidates : [],
        ).toEqual(peers);
      });

      /**
       * The case `displayName` alone cannot express. Two untitled sessions in
       * one directory share a base name but *not* a display name, so recovering
       * the candidates by filtering the listing on `displayName` finds one peer
       * for a two-peer ambiguity — and names it with a label that resolves.
       *
       * 日本語
       * `displayName` だけでは表現できないケース。同じディレクトリのタイトル無しセッション 2 つは基本名を共有するが、
       * 表示名は共有 *しない*。そのため一覧を `displayName` で絞り込んで候補を復元すると、2 つのピアの曖昧さに対して
       * 1 つしか見つからず、しかもそれを（実際には解決できてしまう）ラベルで示してしまう。
       * 【補足】だから解決器自身が、一致した段のピアをすべて candidates として返す。
       */
      it('carries both peers when the matched tier was the bare base name', () => {
        const peers = [
          untitled('/home/dev/peer-cli-4', '/tmp/a.sock'),
          untitled('/home/dev/peer-cli-4', '/tmp/b.sock'),
        ];
        const match = resolvePeerRecipient(peers, 'peer-cli-4');

        expect(match).toMatchObject({ ambiguous: true, count: 2 });
        if (!match || !('ambiguous' in match)) throw new Error('expected two');

        expect(match.candidates).toEqual(peers);
        expect(new Set(match.candidates.map((c) => c.displayName)).size).toBe(2);
        // What the old re-derivation would have recovered: one peer for a
        // two-peer ambiguity.
        // 古い再導出方式で復元できたはずのもの: 2 つのピアの曖昧さに対して 1 つのピアだけ。
        expect(
          peers.filter((p) => p.displayName === match.displayName),
        ).toHaveLength(1);
      });

      // 【補足】各候補の addressLabel() は、それぞれちょうどそのピアに解決できること。
      it('offers candidates that each resolve uniquely', () => {
        const peers = [
          untitled('/home/dev/peer-cli-4', '/tmp/a.sock'),
          untitled('/home/dev/peer-cli-4', '/tmp/b.sock'),
        ];
        const match = resolvePeerRecipient(peers, 'peer-cli-4');
        const candidates =
          match && 'ambiguous' in match ? match.candidates : [];

        for (const candidate of candidates) {
          const label = addressLabel(peers, candidate);
          expect(resolvePeerRecipient(peers, label)).toHaveProperty(
            'peer',
            candidate,
          );
        }
      });
    });

    /**
     * The reply handle, which is the form the envelope hands the model and the
     * `SendMessage` description tells it to copy back. Nothing resolved it, so
     * the documented way to answer a peer failed every time.
     *
     * 日本語
     * 返信用ハンドル。エンベロープがモデルに渡し、`SendMessage` の説明文が「そのままコピーして返せ」と指示する形式。
     * 以前はこれを解決する処理が無かったため、ドキュメントどおりにピアへ返信しようとすると毎回失敗していた。
     */
    describe('a uds: address', () => {
      it('[RA1] resolves the address the envelope carries', () => {
        const peers = [peer('alpha', '/tmp/a.sock'), peer('beta', '/tmp/b.sock')];
        const match = resolvePeerRecipient(peers, 'uds:/tmp/b.sock');
        expect(match && 'peer' in match && match.peer.address).toBe(
          'uds:/tmp/b.sock',
        );
      });

      // The wire form is percent-encoded; the same session has to answer to it.
      // 通信上の形式はパーセントエンコードされている。同じセッションがその形でも応答しなければならない。
      it('[RA1] resolves a percent-encoded address', () => {
        const socketPath = '/tmp/test socks/100.sock';
        const peers = [peer('alpha', socketPath)];
        const match = resolvePeerRecipient(peers, toUdsAddress(socketPath));
        expect(match && 'peer' in match && match.peer.session.messagingSocketPath).toBe(
          socketPath,
        );
      });

      // An address names one socket, so it outranks the naming ladder: a peer
      // that happens to be *called* another peer's address must not intercept a
      // reply meant for that peer.
      // アドレスは 1 つのソケットを指すので、名前のラダーより優先される。別のピアのアドレスと同じ *名前* を
      // たまたま持つピアが、そのピア宛ての返信を横取りしてはならない。
      it('[RA1] outranks a peer named after the address', () => {
        const peers = [
          peer('uds:/tmp/b.sock', '/tmp/a.sock'),
          peer('beta', '/tmp/b.sock'),
        ];
        const match = resolvePeerRecipient(peers, 'uds:/tmp/b.sock');
        expect(match && 'peer' in match && match.peer.address).toBe(
          'uds:/tmp/b.sock',
        );
      });

      // Distinguished from an unknown name: the caller copied this string out of
      // a message it received, so "check the spelling" is the wrong answer.
      // 未知の名前とは区別する。呼び出し側はこの文字列を受信したメッセージからコピーしたので、「綴りを確認して」は誤った答えになる。
      // 【補足】staleAddress: true を返し、「相手は終了した」と案内できるようにする。
      it('[RA2] reports a well-formed address that nobody answers', () => {
        const peers = [peer('alpha', '/tmp/a.sock')];
        expect(resolvePeerRecipient(peers, 'uds:/tmp/gone.sock')).toEqual({
          staleAddress: true,
          address: 'uds:/tmp/gone.sock',
        });
      });

      // The case a caller most often hits, and the one an early "no peers, give
      // up" return used to swallow.
      // 呼び出し側が最もよく遭遇するケースであり、以前は「ピアがいないので諦める」早期 return に握りつぶされていたケース。
      it('[RA2] reports a stale address even when no peer is left', () => {
        expect(resolvePeerRecipient([], 'uds:/tmp/gone.sock')).toEqual({
          staleAddress: true,
          address: 'uds:/tmp/gone.sock',
        });
      });

      // A session is free to be named something starting with `/`, and
      // parsePeerAddress reads a bare absolute path as an address. Only the
      // explicit `uds:` form may leave the naming ladder.
      // セッションは `/` で始まる名前を自由に付けられるし、parsePeerAddress は素の絶対パスをアドレスとして読む。
      // 名前のラダーから外れて（アドレスとして）扱ってよいのは、明示的な `uds:` 形式だけである。
      it('[RA2] leaves a name that looks like a path in the ladder', () => {
        const peers = [peer('/tmp/notes.sock', '/tmp/a.sock')];
        const match = resolvePeerRecipient(peers, '/tmp/notes.sock');
        expect(match && 'peer' in match && match.peer.address).toBe(
          'uds:/tmp/a.sock',
        );
      });

      // 【補足】空・長すぎる・URL 形式・相対パスなど不正な uds: アドレスは undefined（終了済みとは扱わない）。
      it('[RA2] returns undefined for a malformed address', () => {
        const peers = [peer('alpha', '/tmp/a.sock')];
        for (const bad of [
          'uds:',
          `uds:${'x'.repeat(400)}`,
          'uds:http://evil/x.sock',
          'uds:relative.sock',
        ]) {
          expect(resolvePeerRecipient(peers, bad)).toBeUndefined();
        }
      });
    });
  });

  /**
   * The property the enumerated cases above are examples of.
   *
   * A listing is an address book, so the two halves have to agree: every string
   * it prints must come back to the row that printed it. Asserting it over
   * generated listings — including ones that force each rung of the ladder — is
   * what catches an escalation rule that renders something nothing can resolve,
   * which an example-based test only catches if someone thought of the example.
   *
   * 日本語
   * 上で列挙した個々のケースは、この性質の具体例である。
   *
   * 一覧はアドレス帳なので、2 つの半分（ラベル割り当てと宛先解決）は一致していなければならない。一覧が表示する
   * どの文字列も、それを表示した行に戻ってこなければならない。ラダーの各段を強制的に使わせるものを含む、
   * 用意した複数の一覧に対してこれを検証することで、「何にも解決できないものを表示してしまう段上げ規則」を検出できる。
   * 例ベースのテストでは、誰かがその例を思いついた場合にしか検出できない。
   * 【補足】性質ベーステスト（property-based testing）に近い考え方。listings の各一覧ごとに 2 つの it を動的に生成する。
   */
  describe('[AC7] round trip', () => {
    const listings: Array<[string, PeerEntry[]]> = [
      ['distinct titles', [peer('alpha', '/tmp/a.sock'), peer('beta', '/tmp/b.sock')]],
      [
        'untitled peers in one directory',
        [
          untitled('/home/dev/api', '/tmp/a.sock'),
          untitled('/home/dev/api', '/tmp/b.sock'),
          untitled('/home/dev/api', '/tmp/c.sock'),
        ],
      ],
      [
        'untitled peers across directories',
        [
          untitled('/home/dev/api', '/tmp/a.sock'),
          untitled('/home/dev/web', '/tmp/b.sock'),
        ],
      ],
      ['shared titles', [peer('twin', '/tmp/a.sock'), peer('twin', '/tmp/b.sock')]],
      [
        'a title spelling another peer suffixed name',
        (() => {
          const plain = untitled('/home/dev/api', '/tmp/a.sock');
          return [plain, peer(plain.displayName, '/tmp/b.sock')];
        })(),
      ],
      [
        'titled and untitled sharing a directory',
        [
          untitled('/home/dev/api', '/tmp/a.sock'),
          peer('api', '/tmp/b.sock', { cwd: '/home/dev/api' }),
        ],
      ],
      [
        'colliding handles',
        [
          { ...peer('twin', '/tmp/a.sock'), handle: 'aa' },
          { ...peer('twin', '/tmp/b.sock'), handle: 'aa' },
        ],
      ],
    ];

    for (const [name, peers] of listings) {
      it(`labels are unique and resolve back: ${name}`, () => {
        const labels = assignPeerLabels(peers);
        const rendered = peers.map((entry) => labels.get(entry) as string);

        expect(new Set(rendered).size).toBe(peers.length);

        for (const entry of peers) {
          const match = resolvePeerRecipient(peers, labels.get(entry) as string);
          expect(match && 'peer' in match && match.peer).toBe(entry);
        }
      });

      it(`every row's own suffix reaches it: ${name}`, () => {
        const labels = assignPeerLabels(peers);

        for (const entry of peers) {
          const sharesHandle =
            peers.filter((other) => other.handle === entry.handle).length > 1;
          const match = resolvePeerRecipient(peers, `-${entry.handle}`);

          if (sharesHandle) {
            // Fails closed rather than guessing; the row's label still works.
            // 推測せず安全側に倒して失敗する（fail closed）。その行のラベルなら引き続き使える。
            expect(match).toMatchObject({ ambiguous: true });
            expect(labels.get(entry)).toBeDefined();
            continue;
          }
          expect(match && 'peer' in match && match.peer).toBe(entry);
        }
      });
    }
  });
});
