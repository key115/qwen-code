/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// 【補足】このファイルの役割: peer-directory.ts（同一マシン上の別 qwen セッション＝ピアの一覧取得と、
// モデルが入力した宛先文字列 `name` / `name [ref]` / `[ref]` / 素の ref をソケットへ解決する処理）の単体テスト。
// 本体は packages/core/src/tools/list-agents.ts（list_agents ツール）や tools/send-message.ts、ipc/peer-send.ts から使われる。
// 検証の柱:
// - peerRef(): セッション ID から決まる 6 桁 16 進の短い識別子。
// - toPeerSessionInfo(): レジストリのレコード（他プロセスが書いた信頼できない入力）を、制御文字を潰した宛先情報へ変換。
// - listMessageablePeers(): ソケットの疎通確認（probe）で到達可能なものだけ残し、同じセッションの双子を重複排除。
// - resolvePeerTarget(): 宛先の解決。曖昧なら推測せず ambiguous を返す（誤ったセッションへの注入は取り返せないため）。
// - formatPeerAddress() / advertisablePeerAddress() / suggestPeerNames(): 表示用アドレスの生成と、打ち間違い時の候補提案。
//
// 【補足】レジストリの列挙と probe だけをモックにするため、テスト側で vi.fn() を作ってモジュールモックから委譲している。
// `(...args) => listLiveSessions(...args)` と包んでいるのは、vi.mock の巻き上げ時点ではまだ変数が初期化されていないので、
// 呼び出し時に参照を解決させるため。
const listLiveSessions = vi.fn();
const probePeerSocketVerdict = vi.fn();

// Only the enumeration is stubbed; everything else this module reads from
// the registry — how a `kind` reads back, above all — stays real, so a
// projection test is checking the projection rather than a copy of it.
//
// 日本語
// スタブにするのは列挙（listLiveSessions）だけ。このモジュールがレジストリから読む他のすべて —
// とりわけ `kind` がどう読み戻されるか（describeSessionKind）— は本物のままにするので、変換のテストは
// 変換の複製ではなく変換そのものを検証できる。
// 【補足】vi.importActual() で本物のモジュールを読み込み、スプレッドで展開してから一部だけ上書きしている。
vi.mock('../services/session-registry.js', async () => ({
  ...(await vi.importActual<typeof import('../services/session-registry.js')>(
    '../services/session-registry.js',
  )),
  listLiveSessions: (...args: unknown[]) => listLiveSessions(...args),
}));
vi.mock('./uds-client.js', () => ({
  probePeerSocketVerdict: (...args: unknown[]) =>
    probePeerSocketVerdict(...args),
}));

// 【補足】モック設定後に動的 import（トップレベル await）で対象モジュールを読み込む。ESM ではトップレベルで
// await が使える。これにより、モック済みの依存を確実に参照させている。
const {
  advertisablePeerAddress,
  formatPeerAddress,
  listMessageablePeers,
  peerRef,
  resolvePeerTarget,
  suggestPeerNames,
  toPeerSessionInfo,
} = await import('./peer-directory.js');

// 【補足】Peer 型は「listMessageablePeers() の戻り値（Promise）を解いた配列の要素型」。
// Awaited<T> は Promise の中身の型、ReturnType<F> は関数の戻り値型、[number] は配列要素型を取り出す型演算。
type Peer = Awaited<ReturnType<typeof listMessageablePeers>>[number];

// 【補足】テスト用のピア情報を作るファクトリ。必須の sessionId と name 以外は既定値で埋め、over で上書きする。
function peer(over: Partial<Peer> & { sessionId: string; name: string }): Peer {
  return {
    ref: peerRef(over.sessionId),
    cwd: '/w/app',
    pid: 100,
    ipcPath: `/tmp/${over.sessionId}.sock`,
    startedAt: 1_000,
    ...over,
  } as Peer;
}

// 【補足】セッションレジストリのレコード（他プロセスが書いた JSON）を模すファクトリ。既定では ipcPath（受信箱）を持たない。
function record(over: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    pid: 100,
    procStart: null,
    pidNs: null,
    sessionId: 's1',
    cwd: '/w/app',
    name: 'app-ab',
    startedAt: 1_000,
    qwenVersion: null,
    ...over,
  };
}

// 【補足】既定では probe はすべて 'alive'（到達可能）を返す。
beforeEach(() => {
  listLiveSessions.mockReset();
  probePeerSocketVerdict.mockReset();
  probePeerSocketVerdict.mockResolvedValue('alive');
});

describe('peerRef', () => {
  it('is six hex characters', () => {
    expect(peerRef('some-session-id')).toMatch(/^[0-9a-f]{6}$/);
  });

  it('is stable for the same session and differs across sessions', () => {
    expect(peerRef('a')).toBe(peerRef('a'));
    expect(peerRef('a')).not.toBe(peerRef('b'));
  });
});

/** Lists peers with the registry holding `records`. （レジストリが `records` を保持している状態でピア一覧を取得する） */
const listWith = (records: unknown[]) => {
  listLiveSessions.mockResolvedValue(records);
  return listMessageablePeers();
};

/** Two live records of one session id: pid 100 started first, pid 101 later. （同じセッション ID の稼働中レコード 2 件: pid 100 が先に、pid 101 が後で起動。`qwen --resume <id>` を別ペインで実行した状況） */
const twins = (
  older: Record<string, unknown>,
  newer: Record<string, unknown>,
) => [
  record({ sessionId: 'shared', pid: 100, startedAt: 1_000, ...older }),
  record({ sessionId: 'shared', pid: 101, startedAt: 2_000, ...newer }),
];

/** Probes answer `alive` only for addresses ending in `suffix`. （probe は末尾が `suffix` のアドレスにだけ `alive` を返し、他は `otherwise`（既定 'dead'）を返す） */
const aliveOnly = (suffix: string, otherwise: string = 'dead') =>
  probePeerSocketVerdict.mockImplementation(async (path: string) =>
    path.endsWith(suffix) ? 'alive' : otherwise,
  );

// 【補足】resolvePeerTarget() の「一意に解決」結果の期待値を作る。
const one = (target: Peer) => ({ kind: 'one', peer: target });

describe('toPeerSessionInfo', () => {
  /** Projects a record that advertises `/tmp/s1.sock`. （`/tmp/s1.sock` を受信箱として公開するレコードを変換する） */
  const info = (over: Record<string, unknown> = {}) =>
    toPeerSessionInfo(record({ ipcPath: '/tmp/s1.sock', ...over }) as never);

  it('is null for a record with no inbox', () => {
    expect(toPeerSessionInfo(record({}) as never)).toBeNull();
  });

  // 【補足】名前や cwd は他プロセスが書いた値でツール出力やエラーに載るため、ESC（\u001b）や改行などの
  // 制御文字は空白に潰される（端末エスケープシーケンスによる表示改ざんを防ぐ）。
  it('flattens a name and cwd that carry control characters', () => {
    const projected = info({ name: 'app\u001b[31m-ab\n', cwd: '/w/\rapp' });
    expect(projected?.name).toBe('app [31m-ab');
    expect(projected?.cwd).toBe('/w/ app');
  });

  it('is null for a record whose name flattens to nothing', () => {
    expect(info({ name: '\u0000\u0007' })).toBeNull();
  });

  it('projects the addressable fields and derives the ref', () => {
    expect(info()).toEqual({
      sessionId: 's1',
      name: 'app-ab',
      ref: peerRef('s1'),
      cwd: '/w/app',
      pid: 100,
      kind: 'tui',
      ipcPath: '/tmp/s1.sock',
      startedAt: 1_000,
    });
  });

  it("carries the record's own kind, and reads a record without one as tui", () => {
    expect(info({ kind: 'serve' })?.kind).toBe('serve');
    // A record written before the field existed came from the interactive
    // UI: nothing else registered then.
    // このフィールドが存在する前に書かれたレコードは対話型 UI 由来である: 当時は他に登録するものが無かった。
    expect(info()?.kind).toBe('tui');
  });
});

describe('listMessageablePeers', () => {
  // 【補足】受信箱（ipcPath）を持たないレコードは probe すらせず除外する。
  it('skips records with no inbox advertised', async () => {
    const peers = await listWith([
      record({ sessionId: 's1', ipcPath: '/tmp/s1.sock' }),
      record({ sessionId: 's2' }),
    ]);
    expect(peers.map((p) => p.sessionId)).toEqual(['s1']);
    expect(probePeerSocketVerdict).toHaveBeenCalledTimes(1);
  });

  it('collapses one session id hosted by two live processes', async () => {
    // `qwen --resume <id>` in a second pane registers a second pid for the
    // same session. Both records flatten to the same name AND the same ref,
    // so every address in the grammar would resolve `ambiguous` and the
    // session would vanish from list_agents until one process exits.
    //
    // 日本語
    // 2 つ目のペインで `qwen --resume <id>` を実行すると、同じセッションに 2 つ目の pid が登録される。
    // 両レコードは同じ名前・同じ ref に平坦化されるので、文法上のすべての宛先が `ambiguous` に解決され、
    // どちらかのプロセスが終了するまで、そのセッションは list_agents から消えてしまう。
    const peers = await listWith(
      twins({ ipcPath: '/tmp/a.sock' }, { ipcPath: '/tmp/b.sock' }),
    );

    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({ sessionId: 'shared', pid: 101 });
    // Newest wins.
    // 最も新しく起動したもの（pid 101）が残る。
    expect(resolvePeerTarget(peers, 'app-ab')).toEqual(one(peers[0]));
  });

  it('falls back to the older twin when the newest does not answer', async () => {
    // A record outlives its process by the width of a crash, so the newest
    // twin can be the dead one. Collapsing before the probe would drop the
    // reachable original along with it and black the session out anyway.
    // クラッシュの間隙分だけレコードはプロセスより長生きするので、新しい方の双子が死んでいることもある。
    // probe の前にまとめてしまうと、到達可能な元のプロセスも一緒に捨ててしまい、結局セッションが見えなくなる。
    aliveOnly('a.sock');
    const peers = await listWith(
      twins({ ipcPath: '/tmp/a.sock' }, { ipcPath: '/tmp/b.sock' }),
    );

    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({ sessionId: 'shared', pid: 100 });
  });

  it('lets an answering twin outlive a newer one whose probe was inconclusive', async () => {
    // Descriptor exhaustion is reachable here: the probes above are an
    // uncapped Promise.all over every record, in a process already holding
    // the UI's, MCP servers' and children's fds. If `unknown` read as
    // reachable, the newer non-answering twin would win the `startedAt`
    // tie-break and the one session that could receive the message would
    // be the one dropped.
    //
    // 日本語
    // ここではファイルディスクリプタ（fd）の枯渇が現実に起こり得る: 上の probe は全レコードに対する上限なしの
    // Promise.all であり、そのプロセスはすでに UI・MCP サーバー・子プロセスの fd を保持している。
    // もし `unknown` を到達可能と読んだら、応答しない新しい双子が `startedAt` による決着で勝ち、
    // メッセージを受け取れる唯一のセッションの方が捨てられてしまう。
    aliveOnly('answering.sock', 'unknown');
    const peers = await listWith(
      twins(
        { ipcPath: '/tmp/answering.sock' },
        { ipcPath: '/tmp/inconclusive.sock' },
      ),
    );

    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({ pid: 100 });
  });

  it('keeps differently named incarnations of one session id', async () => {
    // Names are cwd-derived, so `qwen --resume <id>` from another directory
    // (or a later `/cd`) registers a second, differently named process.
    // Each bare name resolves on its own; only the shared ref is ambiguous.
    // Collapsing them would turn the older, still-listening process into
    // `not-found` for any peer that was told its name.
    //
    // 日本語
    // 名前は cwd から派生するので、別ディレクトリからの `qwen --resume <id>`（あるいは後の `/cd`）は、
    // 別名の 2 つ目のプロセスを登録する。素の名前はそれぞれ単独で解決でき、曖昧なのは共有の ref だけ。
    // まとめてしまうと、まだ待ち受けている古い方のプロセスが、その名前を知らされたピアにとって `not-found` になる。
    const peers = await listWith(
      twins(
        { cwd: '/w/app', name: 'app-f7', ipcPath: '/tmp/a.sock' },
        { cwd: '/w/other', name: 'other-f7', ipcPath: '/tmp/b.sock' },
      ),
    );

    expect(peers.map((p) => p.pid).sort()).toEqual([100, 101]);
    expect(resolvePeerTarget(peers, 'app-f7')).toMatchObject({
      kind: 'one',
      peer: { pid: 100 },
    });
    expect(resolvePeerTarget(peers, 'other-f7')).toMatchObject({
      kind: 'one',
      peer: { pid: 101 },
    });
    expect(resolvePeerTarget(peers, `[${peerRef('shared')}]`)).toMatchObject({
      kind: 'ambiguous',
    });
  });

  it('skips records whose socket does not answer', async () => {
    aliveOnly('s1.sock');
    const peers = await listWith([
      record({ sessionId: 's1', ipcPath: '/tmp/s1.sock' }),
      record({ sessionId: 's2', ipcPath: '/tmp/s2.sock' }),
    ]);
    expect(peers.map((p) => p.sessionId)).toEqual(['s1']);
  });

  it('probes each inbox address once, not once per record', async () => {
    // A process hosting several sessions advertises one inbox in every
    // one of their records. Dialling per record would open a fistful of
    // simultaneous connections to a single socket on every listing and
    // every send, from every session on the machine — and the answer is
    // a property of the address, so asking twice cannot differ.
    //
    // 日本語
    // 複数セッションをホストするプロセスは、それら全レコードで 1 つの受信箱を公開する。レコードごとに接続すると、
    // 一覧取得や送信のたびに（マシン上の全セッションから）1 つのソケットへ大量の同時接続が発生する —
    // しかも答えはアドレスの性質なので、2 回聞いても結果は変わり得ない。
    probePeerSocketVerdict.mockResolvedValue('alive');
    const peers = await listWith([
      record({ sessionId: 'a', cwd: '/w/a', ipcPath: '/tmp/hosted.sock' }),
      record({ sessionId: 'b', cwd: '/w/b', ipcPath: '/tmp/hosted.sock' }),
      record({ sessionId: 'c', cwd: '/w/c', ipcPath: '/tmp/hosted.sock' }),
      record({ sessionId: 'd', cwd: '/w/d', ipcPath: '/tmp/other.sock' }),
    ]);

    expect(probePeerSocketVerdict).toHaveBeenCalledTimes(2);
    expect(
      probePeerSocketVerdict.mock.calls.map(([path]) => path).sort(),
    ).toEqual(['/tmp/hosted.sock', '/tmp/other.sock']);
    // Every record behind the one answer is still advertised.
    // 1 回の応答の背後にあるすべてのレコードが引き続き公開される。
    expect(peers.map((peer) => peer.sessionId).sort()).toEqual([
      'a',
      'b',
      'c',
      'd',
    ]);
  });

  it('drops every record behind an address that does not answer', async () => {
    aliveOnly('/tmp/other.sock');
    const peers = await listWith([
      record({ sessionId: 'a', cwd: '/w/a', ipcPath: '/tmp/hosted.sock' }),
      record({ sessionId: 'b', cwd: '/w/b', ipcPath: '/tmp/hosted.sock' }),
      record({ sessionId: 'd', cwd: '/w/d', ipcPath: '/tmp/other.sock' }),
    ]);
    expect(peers.map((peer) => peer.sessionId)).toEqual(['d']);
  });

  // 【補足】probe を並行実行していることを、同時実行数のピーク（peak）で確認する（逐次なら 1 になる）。
  // なお、このモックは 'alive' ではなく true を返すので結果のピアは空になるが、このテストは同時実行数だけを見ている。
  it('probes concurrently rather than one at a time', async () => {
    let inFlight = 0;
    let peak = 0;
    probePeerSocketVerdict.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return true;
    });

    await listWith([
      record({ sessionId: 's1', ipcPath: '/tmp/s1.sock' }),
      record({ sessionId: 's2', ipcPath: '/tmp/s2.sock' }),
      record({ sessionId: 's3', ipcPath: '/tmp/s3.sock' }),
    ]);
    expect(peak).toBe(3);
  });

  it('returns an empty list when nothing is registered', async () => {
    expect(await listWith([])).toEqual([]);
    expect(probePeerSocketVerdict).not.toHaveBeenCalled();
  });
});

// 【補足】宛先解決の各パターン。a と b は同名（app-ab）で cwd が違う別セッション、c は一意の名前、
// bracketed は名前自体に角括弧を含むセッション、x と y は ref が衝突する 2 セッション。
describe('resolvePeerTarget', () => {
  const a = peer({ sessionId: 's1', name: 'app-ab' });
  const b = peer({ sessionId: 's2', name: 'app-ab', cwd: '/w/other' });
  const c = peer({ sessionId: 's3', name: 'docs-cd' });
  const bracketed = peer({ sessionId: 's2', name: 'notes [deadbeef]' });
  // Two sessions whose refs collide.
  // ref が衝突する 2 つのセッション（6 桁なので現実にも起こり得る）。
  const x = peer({ sessionId: 's1', name: 'app-ab', ref: 'abc123' });
  const y = peer({ sessionId: 's2', name: 'docs-cd', ref: 'abc123' });
  const none = { kind: 'none' };

  /** Resolves `target`, checks it is ambiguous, and returns the matches. （`target` を解決して曖昧（ambiguous）であることを確認し、候補一覧を返す） */
  const ambiguousMatches = (peers: Peer[], target: string) => {
    const result = resolvePeerTarget(peers, target);
    expect(result.kind).toBe('ambiguous');
    return result.kind === 'ambiguous' ? result.matches : [];
  };

  it.each<[string, Peer[], string, object]>([
    ['resolves a unique bare name', [a, c], 'docs-cd', one(c)],
    ['resolves "name [ref]"', [a, b], `app-ab [${b.ref}]`, one(b)],
    ['accepts a bare ref', [a, b], b.ref, one(b)],
    ['accepts a bracketed ref with no name', [a, b], `[${b.ref}]`, one(b)],
    [
      'accepts an uppercase ref',
      [a, b],
      `app-ab [${b.ref.toUpperCase()}]`,
      one(b),
    ],
    ['tolerates surrounding whitespace', [c], '  docs-cd  ', one(c)],
    [
      'rejects a ref that does not belong to the named session',
      [a, c],
      `docs-cd [${a.ref}]`,
      none,
    ],
    ['rejects an unknown name', [a], 'nope', none],
    ['rejects an empty target', [a], '   ', none],
    ['resolves nothing against an empty directory', [], 'app-ab', none],
    [
      'round-trips a peer whose literal name carries brackets',
      [a, bracketed],
      'notes [deadbeef]',
      one(bracketed),
    ],
  ])('%s', (_title, peers, target, expected) => {
    expect(resolvePeerTarget(peers, target)).toEqual(expected);
  });

  it('refuses to guess between two sessions sharing a name', () => {
    expect(ambiguousMatches([a, b, c], 'app-ab')).toHaveLength(2);
  });

  // 【補足】素の文字列は「名前」と「ref」の両方として読まれ、別々のピアに該当すれば ambiguous。
  // 他人の ref と同じ名前を名乗る（shadow）ことで宛先を横取りされるのを防ぐ。
  it("refuses to guess when a bare string is one peer's name and another's ref", () => {
    const victim = peer({ sessionId: 's1', name: 'app-ab', ref: 'abc123' });
    const shadow = peer({ sessionId: 's2', name: 'abc123', ref: 'ffffff' });
    const matches = ambiguousMatches([victim, shadow], 'abc123');
    expect(matches).toEqual(expect.arrayContaining([victim, shadow]));
    expect(matches).toHaveLength(2);
  });

  it('refuses to guess between two sessions whose refs collide', () => {
    expect(ambiguousMatches([x, y], 'abc123')).toEqual([x, y]);
  });

  it('does not let a name match by prefix or case', () => {
    expect(resolvePeerTarget([c], 'docs')).toEqual(none);
    expect(resolvePeerTarget([c], 'DOCS-CD')).toEqual(none);
  });

  it('refuses to guess a bracketed ref shared by two sessions', () => {
    expect(ambiguousMatches([x, y], '[abc123]')).toEqual([x, y]);
  });

  // 【補足】'notes [cafe12]' は「名前 notes + ref cafe12」とも「リテラル名 'notes [cafe12]'」とも読めるので ambiguous。
  it('treats literal and ref readings of the same address as ambiguous', () => {
    const notes = peer({ sessionId: 's1', name: 'notes', ref: 'cafe12' });
    const literal = peer({ sessionId: 's2', name: 'notes [cafe12]' });
    expect(ambiguousMatches([notes, literal], 'notes [cafe12]')).toEqual(
      expect.arrayContaining([notes, literal]),
    );
  });
});

// 【補足】出力用の表記: 名前が一意なら素の名前、競合するか予約済み（呼び出し側でプロセス内のチームメイト等に
// ルーティングされる名前）なら `name [ref]`。生成した表記を resolvePeerTarget に戻すと同じピアになること（往復性）も確認する。
describe('formatPeerAddress', () => {
  const a = peer({ sessionId: 's1', name: 'app-ab' });
  const b = peer({ sessionId: 's2', name: 'app-ab' });
  const c = peer({ sessionId: 's3', name: 'docs-cd' });

  it('is the bare name when it is unique', () => {
    expect(formatPeerAddress(c, [a, c])).toBe('docs-cd');
  });

  it('appends the ref only when the name is contested', () => {
    expect(formatPeerAddress(a, [a, b, c])).toBe(`app-ab [${a.ref}]`);
  });

  it('appends the ref when the caller reserves the bare name', () => {
    const reserved = (address: string) => address === 'docs-cd';
    expect(formatPeerAddress(c, [a, c], reserved)).toBe(`docs-cd [${c.ref}]`);
    expect(formatPeerAddress(a, [a, c], reserved)).toBe('app-ab');
  });

  it('round-trips through resolvePeerTarget', () => {
    const peers = [a, b, c];
    for (const each of peers) {
      expect(resolvePeerTarget(peers, formatPeerAddress(each, peers))).toEqual(
        one(each),
      );
    }
  });
});

// 【補足】list_agents が公開するアドレス: `name` → `name [ref]` → `[ref]` の順に試し、予約されておらず
// かつ自分自身に一意に解決し戻る最短の候補を返す。どれも該当しなければ undefined（別の宛先に届くより安全）。
describe('advertisablePeerAddress', () => {
  const a = peer({ sessionId: 's1', name: 'app-ab', ref: 'aaa111' });
  const b = peer({ sessionId: 's2', name: 'app-ab', ref: 'bbb222' });
  const c = peer({ sessionId: 's3', name: 'docs-cd', ref: 'ccc333' });

  it('prefers the bare name when it selects the peer uniquely', () => {
    expect(advertisablePeerAddress(c, [a, c])).toBe('docs-cd');
  });

  it('appends the ref when the name is contested or reserved', () => {
    expect(advertisablePeerAddress(a, [a, b, c])).toBe('app-ab [aaa111]');
    expect(
      advertisablePeerAddress(c, [a, c], (address) => address === 'docs-cd'),
    ).toBe('docs-cd [ccc333]');
  });

  it('falls back to the bare ref when the bracketed form is taken literally', () => {
    const literal = peer({
      sessionId: 's4',
      name: 'docs-cd [ccc333]',
      ref: 'ddd444',
    });
    expect(
      advertisablePeerAddress(
        c,
        [c, literal],
        (address) => address === 'docs-cd',
      ),
    ).toBe('[ccc333]');
  });

  it('is undefined when no candidate selects the peer', () => {
    const twin = peer({ sessionId: 's5', name: 'app-ab', ref: 'aaa111' });
    expect(advertisablePeerAddress(a, [a, twin])).toBeUndefined();
  });

  it('never returns a string the caller reserves', () => {
    expect(advertisablePeerAddress(c, [c], () => true)).toBeUndefined();
  });
});

// 【補足】宛先が解決できないときの候補提案。前方一致と部分一致のみ（編集距離は使わない）で、前方一致を優先し、
// 既定で最大 3 件。`name [ab` のような途中で切れた角括弧付きの入力にも名前部分で対応する。
describe('suggestPeerNames', () => {
  const a = peer({ sessionId: 's1', name: 'qwen-code-f7' });
  const b = peer({ sessionId: 's2', name: 'qwen-code-37' });
  const c = peer({ sessionId: 's3', name: 'docs-cd' });

  it.each([
    [
      'suggests names sharing a prefix',
      'qwen-code',
      ['qwen-code-f7', 'qwen-code-37'],
    ],
    ['suggests on a substring too', 'code-37', ['qwen-code-37']],
    [
      'suggests for a bracketed target by its name part',
      `docs-cd [${c.ref}]`,
      ['docs-cd'],
    ],
    ['suggests for a truncated bracket too', 'docs-cd [aa', ['docs-cd']],
  ])('%s', (_title, target, expected) => {
    expect(suggestPeerNames([a, b, c], target)).toEqual(expected);
  });

  it('disambiguates its suggestions when names collide', () => {
    const d = peer({ sessionId: 's4', name: 'qwen-code-f7' });
    expect(suggestPeerNames([a, d], 'qwen')).toEqual([
      `qwen-code-f7 [${a.ref}]`,
      `qwen-code-f7 [${d.ref}]`,
    ]);
  });

  it('never suggests a bare name the caller would route in-process', () => {
    const reserved = (address: string) => address === 'docs-cd';
    expect(suggestPeerNames([a, b, c], 'docs', 3, reserved)).toEqual([
      `docs-cd [${c.ref}]`,
    ]);
  });

  it('returns nothing rather than guessing wildly', () => {
    expect(suggestPeerNames([a, b, c], 'zzz')).toEqual([]);
    expect(suggestPeerNames([a, b, c], '  ')).toEqual([]);
  });

  it('caps the number of suggestions', () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      peer({ sessionId: `s${i}`, name: `app-${i}` }),
    );
    expect(suggestPeerNames(many, 'app')).toHaveLength(3);
  });

  it('keeps a non-hex bracket that is part of the name', () => {
    const n = peer({ sessionId: 's9', name: 'notes [draft]' });
    expect(suggestPeerNames([n], 'notes [draft]')).toEqual(['notes [draft]']);
  });

  it('ranks prefix matches ahead of substring matches before the cap', () => {
    const peers = [
      peer({ sessionId: 'x1', name: 'my-app-1' }),
      peer({ sessionId: 'x2', name: 'my-app-2' }),
      peer({ sessionId: 'x3', name: 'my-app-3' }),
      peer({ sessionId: 'x4', name: 'app-server' }),
    ];
    expect(suggestPeerNames(peers, 'app')).toEqual([
      'app-server',
      'my-app-1',
      'my-app-2',
    ]);
  });
});
