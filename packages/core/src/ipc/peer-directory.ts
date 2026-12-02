/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Turning "the name a model typed" into "a socket to write to".
 *
 * Discovery reads the session registry, keeps the records that advertise
 * an inbox, and dials each one — a record can outlive its process by the
 * width of a crash, and a stale socket file still stats fine, so only a
 * connection proves reachability.
 *
 * Addressing is by **name**, not by path. A socket path is an
 * implementation detail that changes every restart; a name survives one,
 * reads back to the user, and is what `qwen sessions ps` already prints.
 * Names are not unique, so each peer also carries a short `ref` derived
 * from its session id, and an ambiguous name is an error rather than a
 * guess — see {@link resolvePeerTarget}.
 *
 * 日本語
 * 「モデルが入力した名前」を「書き込み先のソケット」に変換する。
 *
 * ディスカバリ（発見処理）はセッションレジストリを読み、受信箱（inbox）を公開している
 * レコードだけを残し、それぞれに接続を試みる — クラッシュの間隙分だけレコードがプロセスより
 * 長生きすることがあり、古いソケットファイルも stat は成功するので、到達可能性を証明できるのは
 * 実際の接続だけである。
 *
 * 宛先指定はパスではなく **名前** で行う。ソケットパスは再起動のたびに変わる実装詳細だが、
 * 名前は再起動をまたいで残り、ユーザーにも読み返せ、`qwen sessions ps` がすでに表示しているものだ。
 * 名前は一意ではないので、各ピアはセッション ID から派生した短い `ref` も持ち、曖昧な名前は
 * 推測ではなくエラーとして扱う — {@link resolvePeerTarget} を参照。
 *
 * 【補足】このファイルの役割: ピア（同一マシン上の別 qwen セッション）の一覧取得と宛先解決。
 * 主な呼び出し元は packages/core/src/tools/list-agents.ts（list_agents ツールでの一覧表示）、
 * packages/core/src/tools/send-message.ts と ipc/peer-send.ts（送信先の解決）。
 * 宛先の文法: `name` / `name [ref]` / `[ref]` / 素の ref（16 進 6 文字）。
 * packages/sdk-typescript/src/peer/directory.ts に SDK 側の類似実装がある。
 */

import { createHash } from 'node:crypto';
import {
  describeSessionKind,
  listLiveSessions,
  type SessionRegistryRecord,
} from '../services/session-registry.js';
import { flattenPeerLabel } from './peer-envelope.js';
import { probePeerSocketVerdict } from './uds-client.js';

/** A live session that can be sent to. （メッセージを送信できる稼働中のセッション） */
export interface PeerSessionInfo {
  sessionId: string;
  name: string;
  /** Short disambiguator, stable for the life of the session. （同名セッションを区別する短い識別子。セッションの存続中は不変） */
  ref: string;
  cwd: string;
  pid: number;
  /**
   * What the peer says registered it — see `SessionKind`. A claim, like
   * `name` and `cwd`: it tells a reader what to expect on the other end
   * (a person at a terminal, a session a daemon drives), never what the
   * sender may do. Always a string here; a record without one reads as
   * `tui`.
   *
   * 日本語
   * ピアが自己申告する登録元の種別 — `SessionKind` を参照。`name` や `cwd` と同じく「主張」に
   * すぎず、相手側に何がいるか（端末の前の人間か、daemon が駆動するセッションか）を読み手に
   * 伝えるだけで、送信者に何を許すかを決めるものではない。ここでは常に文字列で、値の無い
   * レコードは `tui` として扱う。
   */
  kind: string;
  ipcPath: string;
  /**
   * Inbox auth token from the peer's record. Absent for a peer written by
   * a build without tokens. Never printed: `list_agents` projects
   * explicit fields, and this must stay out of any model-visible output.
   *
   * 日本語
   * ピアのレコードに含まれる受信箱（inbox）の認証トークン。トークン非対応のビルドが書いた
   * ピアでは存在しない。決して表示しない: `list_agents` は明示的に選んだフィールドだけを出力し、
   * これはモデルから見えるあらゆる出力に含めてはならない。
   */
  ipcToken?: string;
  startedAt: number;
}

/**
 * Short handle for a session, derived from its id.
 *
 * Six hex characters: long enough that a collision between the handful of
 * sessions on one machine is unlikely, short enough to type. Derived
 * rather than random so the same session always prints the same ref, even
 * across separate `list_agents` calls.
 *
 * 日本語
 * セッション ID から派生させた、セッションの短いハンドル。
 *
 * 16 進 6 文字: 1 台のマシン上の数個のセッション間で衝突する可能性は低く、かつ手で入力できる短さ。
 * ランダムではなく派生させるので、別々の `list_agents` 呼び出しをまたいでも同じセッションは
 * 常に同じ ref を表示する。
 * 【補足】SHA-256 ハッシュの 16 進表現の先頭 6 文字。
 */
export function peerRef(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 6);
}

/**
 * The addressable view of a registry record, or null if it has no inbox.
 *
 * `name` and `cwd` are read from a file another process wrote and end up
 * in tool output and error messages, so they are flattened the way the
 * envelope flattens a sender's label: control characters collapsed and
 * the length capped. A name that flattens to nothing cannot be typed, so
 * the record is not addressable.
 *
 * 日本語
 * レジストリのレコードを宛先指定可能な形に変換する。受信箱が無ければ null を返す。
 *
 * `name` と `cwd` は別プロセスが書いたファイルから読んだ値で、ツール出力やエラーメッセージに
 * 含まれるため、エンベロープが送信者ラベルを平坦化するのと同じ方法で平坦化する（制御文字を
 * 潰し、長さを制限する）。平坦化して空になる名前は入力できないので、そのレコードは宛先にできない。
 */
export function toPeerSessionInfo(
  record: SessionRegistryRecord,
): PeerSessionInfo | null {
  if (!record.ipcPath) return null;
  const name = flattenPeerLabel(record.name);
  if (name.length === 0) return null;
  return {
    sessionId: record.sessionId,
    name,
    ref: peerRef(record.sessionId),
    cwd: flattenPeerLabel(record.cwd),
    pid: record.pid,
    // Not flattened: the registry's own read guard already bounds `kind`
    // to lowercase ASCII, digits and dashes, which is narrower than
    // anything flattening would remove.
    //
    // 日本語
    // 平坦化しない: レジストリ自身の読み取りガードがすでに `kind` を小文字 ASCII・数字・ダッシュに
    // 制限しており、平坦化で除去されるものよりも狭い範囲に収まっているため。
    kind: describeSessionKind(record.kind),
    ipcPath: record.ipcPath,
    // 【補足】スプレッド構文による条件付きプロパティ: トークンがあるときだけ ipcToken キーを含める
    // （undefined の値を持つキーを作らないため）。
    ...(record.ipcToken !== undefined ? { ipcToken: record.ipcToken } : {}),
    startedAt: record.startedAt,
  };
}

/**
 * Every peer session that is live *and* currently accepting messages.
 *
 * Probes run concurrently and each is capped at 250 ms, so the whole call
 * costs about one probe's latency however many sessions are registered.
 *
 * 日本語
 * 稼働中で *かつ* 現在メッセージを受け付けているピアセッションをすべて返す。
 *
 * 疎通確認（probe）は並行に実行され、それぞれ 250 ms で打ち切られるので、登録セッション数に
 * 関係なく全体のコストはおよそ 1 回分の probe の遅延で済む。
 * 【補足】処理手順: (1) レジストリから稼働中レコードを取得 (2) 受信箱を持つものに絞る
 * (3) ソケットパスごとに 1 回だけ probe (4) `alive` のものだけ残す (5) 同名の双子を重複排除。
 * 呼び出し元: tools/list-agents.ts、tools/send-message.ts など。
 */
export async function listMessageablePeers(): Promise<PeerSessionInfo[]> {
  const records = await listLiveSessions();
  // 【補足】`(peer): peer is PeerSessionInfo => ...` は型ガード（type predicate）。
  // filter 後の配列型から null を除外したことをコンパイラに伝える。
  const candidates = records
    .map(toPeerSessionInfo)
    .filter((peer): peer is PeerSessionInfo => peer !== null);

  // One address per probe, not one record per probe. A process hosting
  // several sessions advertises the same inbox in every one of their
  // records, and dialling it once per record would mean a fistful of
  // simultaneous connections to a single socket on every listing and
  // every send — from every session on the machine. The answer is a
  // property of the address, so asking once is also the honest shape.
  //
  // 日本語
  // probe はレコード単位ではなくアドレス単位で 1 回。複数セッションをホストするプロセスは、
  // それら全レコードで同じ受信箱を公開しており、レコードごとに接続すると、一覧取得や送信のたびに
  // （しかもマシン上の全セッションから）1 つのソケットへ同時接続が大量に発生する。
  // 結果はアドレスの性質なので、1 回だけ問い合わせるのが素直な形でもある。
  // 【補足】`new Set` でパスを重複排除し、Promise.all で並行 probe、`[path, verdict] as const` の
  // タプル配列から Map を作る。`as const` はタプル型（読み取り専用の固定長配列）として推論させるため。
  const verdicts = new Map(
    await Promise.all(
      [...new Set(candidates.map((peer) => peer.ipcPath))].map(
        async (ipcPath) =>
          [ipcPath, await probePeerSocketVerdict(ipcPath)] as const,
      ),
    ),
  );
  // Only a definitive `alive` advertises a peer. An `unknown` verdict --
  // local descriptor exhaustion, a permission error, the 250 ms deadline --
  // establishes nothing about the peer, and admitting it here would let a
  // newer, unreachable twin shadow the one that answers in the dedupe
  // below, whose tie-break is `startedAt` alone.
  //
  // 日本語
  // ピアとして公開するのは確定的に `alive` のものだけ。`unknown` 判定 — ローカルのファイル
  // ディスクリプタ枯渇、権限エラー、250 ms の期限切れ — はピアについて何も証明しない。
  // ここで受け入れると、下の重複排除（同順位の決め手は `startedAt` のみ）で、新しいが到達不能な
  // 双子が、応答する方を覆い隠してしまう。
  return dedupeSameNameTwins(
    candidates.filter((peer) => verdicts.get(peer.ipcPath) === 'alive'),
  );
}

/**
 * Keep one peer per (session id, name), the most recently started.
 *
 * The registry is keyed by pid, so one session id can be live under two of
 * them: `qwen --resume <id>` in a second pane starts another process without
 * signalling the original, and no lease covers the interactive TUI. When
 * both panes sit in the same directory the records flatten to the same
 * name AND the same ref — every address in the grammar (`name`,
 * `name [ref]`, `[ref]`, bare ref) then resolves `ambiguous`,
 * `advertisablePeerAddress` gives up on both, and `list_agents` omits the
 * session while the send error advises a full `name [ref]` that cannot
 * resolve either. The session blacks out until one process exits.
 *
 * Two value-equal peers are not a real choice — they are one session seen
 * twice — so collapsing them is what preserves the grammar. Newest-first
 * matches the registry's own ordering, and is the process a user who just
 * ran `--resume` is looking at.
 *
 * Names are derived from the cwd, so the same session resumed from a
 * different directory (or re-pointed by `/cd`) is a *differently named*
 * incarnation. Those are not collapsed: each bare name still resolves to
 * exactly one process, only the shared `[ref]` is ambiguous, and dropping
 * one would turn a name a peer was just told about into `not-found`.
 *
 * Runs after the probe, over reachable peers only, so a twin whose socket
 * does not answer never shadows the one that does.
 *
 * 日本語
 * （セッション ID, 名前）ごとに、最も新しく起動したピアを 1 つだけ残す。
 *
 * レジストリは pid をキーにしているので、1 つのセッション ID が 2 つの pid で同時に稼働し得る:
 * 2 つ目のペインで `qwen --resume <id>` を実行すると、元のプロセスに通知せずに別プロセスが起動し、
 * 対話型 TUI にはリース（lease）による排他もない。両ペインが同じディレクトリにあると、レコードは
 * 同じ名前・同じ ref に平坦化される — すると文法上のすべての宛先（`name`、`name [ref]`、`[ref]`、
 * 素の ref）が `ambiguous` に解決され、`advertisablePeerAddress` は両方をあきらめ、`list_agents` は
 * そのセッションを省略し、送信エラーはこれまた解決できない完全形 `name [ref]` を勧めてしまう。
 * 一方のプロセスが終了するまでそのセッションは見えなくなる。
 *
 * 値が等しい 2 つのピアは本当の選択肢ではなく、1 つのセッションが 2 回見えているだけなので、
 * まとめることで文法が保たれる。新しい順はレジストリ自身の並び順と一致し、`--resume` を実行した
 * ばかりのユーザーが見ているプロセスでもある。
 *
 * 名前は cwd から派生するので、別ディレクトリから（あるいは `/cd` で移動して）再開した同じセッションは
 * *別名の* 実体になる。これらはまとめない: 素の名前はそれぞれちょうど 1 つのプロセスに解決され、
 * 曖昧なのは共有の `[ref]` だけであり、一方を捨てると、ピアがたった今知らされた名前が `not-found`
 * になってしまう。
 *
 * probe の後、到達可能なピアだけを対象に実行するので、ソケットが応答しない双子が応答する方を
 * 覆い隠すことはない。
 */
function dedupeSameNameTwins(
  peers: readonly PeerSessionInfo[],
): PeerSessionInfo[] {
  const newestByKey = new Map<string, PeerSessionInfo>();
  // 【補足】キーは「セッション ID + NUL 文字 + 名前」。NUL は名前に現れない区切りとして使っている。
  for (const peer of peers) {
    const key = `${peer.sessionId}\0${peer.name}`;
    const seen = newestByKey.get(key);
    if (!seen || peer.startedAt > seen.startedAt) {
      newestByKey.set(key, peer);
    }
  }
  return [...newestByKey.values()];
}

// 【補足】宛先解決の結果。`kind` で判別する判別共用体（discriminated union）で、
// Java の sealed interface + record に近い。`one`=一意に解決、`none`=該当なし、`ambiguous`=複数候補。
export type PeerResolution =
  | { kind: 'one'; peer: PeerSessionInfo }
  | { kind: 'none' }
  | { kind: 'ambiguous'; matches: PeerSessionInfo[] };

/**
 * Parse `"name"`, `"name [ref]"`, or a bare ref, and match it against the
 * reachable peers.
 *
 * An ambiguous bare name resolves to nothing and reports the matches
 * instead of picking one. Injecting a message into the wrong session is
 * not recoverable by retrying — the other session has already acted on
 * it — so the caller is made to say which one it meant. That also makes
 * pinning unnecessary: a bare name that could mean two sessions never
 * silently switches between them, because it never resolves at all.
 *
 * 日本語
 * `"name"`、`"name [ref]"`、または素の ref を解析し、到達可能なピアと照合する。
 *
 * 曖昧な素の名前は、どれかを選ばずに「解決なし」とし、候補を報告する。誤ったセッションへの
 * メッセージ注入は再試行では取り返せない — 相手のセッションはすでにそれに基づいて行動している —
 * ので、呼び出し側にどれを意図したか明示させる。これにより固定（pinning）も不要になる:
 * 2 つのセッションを指し得る素の名前はそもそも解決されないので、両者の間で黙って切り替わることがない。
 */
export function resolvePeerTarget(
  peers: readonly PeerSessionInfo[],
  target: string,
): PeerResolution {
  const trimmed = target.trim();
  if (trimmed.length === 0) return { kind: 'none' };

  // "name [ref]" — the form list_agents prints. It has two readings: the
  // bracketed form names a session by ref, but the whole string is also a
  // candidate literal name — registry names are other-process input and
  // can themselves contain brackets. Resolve both and merge: picking one
  // reading silently injects into the wrong session when both have a
  // claim, and a literal bracketed name must round-trip to itself.
  //
  // 日本語
  // "name [ref]" — list_agents が表示する形式。2 通りの読み方がある: 角括弧の形式は ref で
  // セッションを指すが、文字列全体もリテラルの名前の候補である — レジストリの名前は他プロセス由来の
  // 入力で、それ自体が角括弧を含み得る。両方を解決してマージする: 片方の読み方だけを選ぶと、
  // 両方に該当がある場合に黙って誤ったセッションへ注入してしまい、角括弧を含むリテラル名は
  // そのまま自分自身に解決されなければならない。
  // 【補足】正規表現: 末尾の `[` + 16 進 4〜12 文字 + `]` を ref、その前（非貪欲 `.*?`）を名前部分とする。
  // 名前部分が空（`[ref]` だけ）なら ref のみで照合する。`!` は非 null アサーション（TS 固有）。
  const withRef = /^(.*?)\s*\[([0-9a-f]{4,12})\]$/i.exec(trimmed);
  if (withRef) {
    const [, namePart, ref] = withRef;
    const bracketed = peers.filter(
      (peer) =>
        peer.ref === ref!.toLowerCase() &&
        (namePart!.length === 0 || peer.name === namePart),
    );
    const literal = peers.filter((peer) => peer.name === trimmed);
    const matches = [...new Set([...literal, ...bracketed])];
    if (matches.length === 1) return { kind: 'one', peer: matches[0]! };
    if (matches.length > 1) return { kind: 'ambiguous', matches };
    return { kind: 'none' };
  }

  // A bare string is read two ways as well — as a name, and as a ref (an
  // error message quotes one, and making the user reconstruct "name
  // [ref]" from it would be busywork). Merged, not ranked: a name that
  // equals another session's ref is a claim from both, and resolving it
  // by priority would inject into whichever one the ladder happened to
  // try first.
  //
  // 日本語
  // 素の文字列も 2 通りに読む — 名前として、そして ref として（エラーメッセージは ref を引用するので、
  // そこから "name [ref]" をユーザーに組み立て直させるのは無駄な手間になる）。順位付けではなく
  // マージする: 別セッションの ref と等しい名前は両方からの主張であり、優先順位で解決すると、
  // 判定の段をたまたま先に試した方に注入してしまう。
  const byName = peers.filter((peer) => peer.name === trimmed);
  const byRef = peers.filter((peer) => peer.ref === trimmed.toLowerCase());
  const matches = [...new Set([...byName, ...byRef])];
  if (matches.length === 1) return { kind: 'one', peer: matches[0]! };
  if (matches.length > 1) return { kind: 'ambiguous', matches };

  return { kind: 'none' };
}

/**
 * How a peer is addressed in output: bare name, or `name [ref]`.
 *
 * The ref is appended when the bare name is contested by another peer,
 * or when `isReserved` says the caller's own routing would keep the bare
 * name in-process (a teammate of the same name, the broadcast keyword) —
 * an address that reads as a peer but routes elsewhere is worse than a
 * longer one.
 *
 * 日本語
 * 出力でピアをどう表記するか: 素の名前、または `name [ref]`。
 *
 * 素の名前が他のピアと競合する場合、または `isReserved` が「呼び出し側自身のルーティングでは
 * 素の名前がプロセス内に留まる」（同名のチームメイトや、ブロードキャスト用キーワード）と判断する場合に
 * ref を付ける — ピアに見えるのに別の宛先へ送られる表記は、長い表記よりも悪い。
 * 【補足】`isReserved?.(...)` はオプショナルチェーンによる関数呼び出しで、isReserved が未指定なら undefined。
 */
export function formatPeerAddress(
  peer: PeerSessionInfo,
  peers: readonly PeerSessionInfo[],
  isReserved?: (address: string) => boolean,
): string {
  const contested =
    peers.filter((other) => other.name === peer.name).length > 1;
  return contested || isReserved?.(peer.name) === true
    ? `${peer.name} [${peer.ref}]`
    : peer.name;
}

/**
 * The address to print for a peer: the shortest candidate in the grammar
 * that the caller's own routing leaves alone and that resolves back to
 * exactly this peer, or undefined when none does.
 *
 * `list_agents` advertises by this, and `sendToPeer` records and reports
 * by it, so the string a receipt later names is one the model could have
 * typed and one that would select the same session again. Ranked
 * shortest-first so the common case stays a bare, typeable name; a ref
 * collision plus adversarial literal names can leave no candidate, and
 * then no address is better than one that routes elsewhere.
 *
 * 日本語
 * ピアについて表示するアドレス: 文法上の候補のうち、呼び出し側のルーティングに横取りされず、
 * かつちょうどこのピアに解決し戻る最短のもの。該当が無ければ undefined。
 *
 * `list_agents` はこれで公開し、`sendToPeer` はこれで記録・報告するので、後で受領通知（receipt）が
 * 示す文字列は、モデルが入力し得た文字列であり、かつ再び同じセッションを選ぶ文字列になる。
 * 一般的なケースで素の入力しやすい名前になるよう短い順に試す。ref の衝突と悪意あるリテラル名が
 * 重なると候補が残らないこともあり、その場合は別の宛先に送られるアドレスより「アドレス無し」の方がよい。
 * 【補足】候補の順: `name` → `name [ref]` → `[ref]`。
 */
export function advertisablePeerAddress(
  peer: PeerSessionInfo,
  peers: readonly PeerSessionInfo[],
  isReserved?: (address: string) => boolean,
): string | undefined {
  const candidates = [peer.name, `${peer.name} [${peer.ref}]`, `[${peer.ref}]`];
  return candidates.find((candidate) => {
    if (isReserved?.(candidate) === true) return false;
    const resolved = resolvePeerTarget(peers, candidate);
    return resolved.kind === 'one' && resolved.peer === peer;
  });
}

/**
 * Suggest the closest names when a target does not resolve.
 *
 * Prefix and substring only — no edit distance. A near-miss on this list
 * is almost always a truncation or a forgotten suffix, and a fuzzy match
 * that confidently proposes the wrong session is worse than no
 * suggestion.
 *
 * 日本語
 * 宛先が解決できないときに、最も近い名前を提案する。
 *
 * 前方一致と部分一致のみで、編集距離は使わない。この一覧でのニアミスはほぼ常に途中切れか
 * 接尾辞の付け忘れであり、誤ったセッションを自信満々に提案するあいまい一致は、提案無しより悪い。
 * 【補足】`limit = 3` はデフォルト引数（Java のオーバーロードの代わりに使える TS/JS の機能）。
 */
export function suggestPeerNames(
  peers: readonly PeerSessionInfo[],
  target: string,
  limit = 3,
  isReserved?: (address: string) => boolean,
): string[] {
  // The model is told to address a session as `name [ref]`, so a near-miss
  // usually arrives in that form — and matching the whole string against a
  // bare name never hits, which turned every bracketed typo into zero
  // suggestions. Match on the name part instead. The closing bracket is
  // optional: a truncated `name [ab` is exactly the typo worth catching.
  // A hex-looking bracket only; `notes [draft]` is a legitimate name.
  //
  // 日本語
  // モデルにはセッションを `name [ref]` で指定するよう伝えているので、ニアミスは通常その形で届く —
  // 文字列全体を素の名前と照合しても決して一致せず、角括弧付きの打ち間違いはすべて提案ゼロになっていた。
  // そこで名前部分で照合する。閉じ括弧は省略可: 途中で切れた `name [ab` こそ拾う価値のある誤りだ。
  // 対象は 16 進らしい角括弧だけ。`notes [draft]` は正当な名前である。
  const needle = target
    .trim()
    .replace(/\s*\[[0-9a-f]{0,12}\]?$/i, '')
    .trim()
    .toLowerCase();
  if (needle.length === 0) return [];
  // Ranked before the cap, not filtered by a disjunction: `includes`
  // subsumes `startsWith`, so the prefix arm never decided anything and
  // registry order could push the better matches past `limit`.
  //
  // 日本語
  // OR 条件で絞り込むのではなく、上限で切る前に順位付けする: `includes` は `startsWith` を包含するので、
  // 前方一致の条件は何も決めておらず、レジストリの並び順次第でより良い一致が `limit` の外に
  // 押し出され得たからである。
  // 【補足】sort の比較関数: 前方一致なら 0、そうでなければ 1 として昇順に並べる（前方一致が先頭）。
  return peers
    .filter((peer) => peer.name.toLowerCase().includes(needle))
    .sort(
      (a, b) =>
        Number(!a.name.toLowerCase().startsWith(needle)) -
        Number(!b.name.toLowerCase().startsWith(needle)),
    )
    .slice(0, limit)
    .map((peer) => formatPeerAddress(peer, peers, isReserved));
}
