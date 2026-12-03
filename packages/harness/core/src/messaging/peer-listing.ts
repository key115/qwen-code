/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Peer enumeration and rendering.
 *
 * The listing the model sees is also the address book it sends to: whatever
 * label appears in a row is a valid `to` for `SendMessage`. Every session also
 * answers to its *handle* — two hex characters derived from the socket it
 * listens on, carried in the name of any session that has not titled itself.
 * A name changes as a session's work changes; a handle does not.
 *
 * 日本語
 * ピア（同じマシン上で動いている別の Qwen Code セッション）の列挙と表示。
 *
 * モデルに見せる一覧は、そのまま送信先の「アドレス帳」でもある。一覧の行に出ている
 * ラベルはどれも `SendMessage` の `to` に指定できる。さらに各セッションは
 * *ハンドル（handle）* でも宛先指定できる。ハンドルは待ち受けソケットのパスから導出した
 * 16 進 2 文字で、タイトルを付けていないセッションの名前にも含まれている。
 * 名前はセッションの作業内容に応じて変わるが、ハンドルは変わらない。
 */

// 【補足】このファイルの役割:
// - session-registry.ts が列挙した「生きているピアセッション」を PeerEntry に変換し、
//   表示名・ハンドル・ref（6 桁ハッシュ）を付与する（listAllPeers）。
// - ListAgents ツールの結果文字列を組み立てる（formatPeersForModel。list-agents-tool.ts から呼ばれる）。
// - SendMessage の `to` 文字列をどのピアに当たるか解決する（resolvePeerRecipient。
//   agents/teams/agent-team-tools.ts の送信処理や peer-mention.ts の @メンション解決から呼ばれる）。
// - 名前が衝突した場合は「ラダー（ladder＝段階的に長くなるラベル）」で区別できるまで
//   ラベルを伸ばす（assignPeerLabels）。
// 【補足】用語: handle = ソケットパス由来の 16 進 2 文字（例: "46"）、
// ref = 同じくソケットパス由来の 16 進 6 文字（例: "46f3a1"。peer-address.ts の shortRef）。

import * as path from 'node:path';
import { BRAND_NAME } from '../config/brand.js';
import { isCrossSessionMessagingEnabled } from './cross-session-feature.js';
import {
  listLivePeerSessions,
  type LivePeerSession,
} from './session-registry.js';
import { boundMessagingSocket } from './uds-server.js';
import {
  HANDLE_LENGTH,
  UDS_ADDRESS_PREFIX,
  isLocalIpcPath,
  isValidPeerAddress,
  parsePeerAddress,
  peerHandle,
  peerHandleFromAddress,
  shortRef,
  toUdsAddress,
} from './peer-address.js';
import { labelCarriesHandle } from './peer-message-preview.js';

// Derived from an address rather than from a listing, so they live in
// `peer-address.ts`; re-exported here because this is where a peer's identity
// is assembled and where callers have always found them.
//
// 日本語
// これらは一覧ではなくアドレスから導出される値なので `peer-address.ts` に置かれている。
// ただしピアの識別情報を組み立てるのはこのファイルであり、呼び出し側も昔からここから
// import しているため、ここで再エクスポート（re-export）している。
export { peerHandle, peerHandleFromAddress, shortRef };

// 【補足】一覧の 1 行分（1 ピア）を表すデータ。Java の DTO に相当する。
// address は "uds:<ソケットパス>" 形式で、SendMessage で直接宛先として使える。
// displayName は衝突回避前の表示名、handle/ref はソケットパス由来の不変 ID。
export interface PeerEntry {
  transport: 'uds';
  address: string;
  session: LivePeerSession;
  /** The name before any disambiguation: the session's title, or its cwd. （区別用サフィックスを付ける前の名前。セッションのタイトル、無ければ cwd） */
  baseName: string;
  displayName: string;
  handle: string;
  ref: string;
}

/**
 * The socket a recipient string addresses, or undefined when it is not an
 * address at all.
 *
 * Only the `uds:` form counts. {@link parsePeerAddress} also reads a bare
 * absolute path as one, but a session is free to be *named* something starting
 * with `/`, and treating that as an address would take it out of the naming
 * ladder for good.
 *
 * 日本語
 * 宛先文字列が指しているソケットのパスを返す。そもそもアドレスでなければ undefined。
 *
 * アドレスとみなすのは `uds:` 形式だけ。{@link parsePeerAddress} は先頭が `/` の絶対パスも
 * アドレスとして読むが、セッションが `/` で始まる *名前* を付けることも許されているので、
 * それをアドレス扱いすると、そのセッションは名前による解決（ラダー）から永久に外れてしまう。
 */
function addressedSocketPath(recipient: string): string | undefined {
  if (!recipient.startsWith(UDS_ADDRESS_PREFIX)) return undefined;
  if (!isValidPeerAddress(recipient)) return undefined;
  const parsed = parsePeerAddress(recipient);
  // The same bar the send path holds a socket to. The address charset permits
  // `:` and `/`, so `uds:http://host/x.sock` decodes to a target that is
  // well-formed as a string and is not a socket we could ever have published.
  //
  // 日本語
  // 送信処理がソケットに課すのと同じ基準で判定する。アドレスの文字種は `:` や `/` を許すため、
  // `uds:http://host/x.sock` は文字列としては正しい形でも、自分たちが公開し得るソケットではない。
  // isLocalIpcPath でローカル IPC のパスかどうかを確認して弾く。
  return parsed.scheme === 'uds' && isLocalIpcPath(parsed.target)
    ? parsed.target
    : undefined;
}

/** The parts of a session this naming rule reads. （この命名規則が参照するセッションの項目） */
// 【補足】`name?:` の `?` は省略可能プロパティ（値は string | undefined）。
// Java の null 許容フィールドに近いが、プロパティ自体が存在しないこともある。
export interface NameableSession {
  name?: string;
  cwd?: string;
  /** Socket the session listens on; absent when it never bound one. （セッションが待ち受けるソケット。bind しなかった場合は無い） */
  messagingSocketPath?: string;
}

/**
 * A session's name before any disambiguation.
 *
 * Read from the record rather than recovered from a rendering: a session titled
 * `Fix login bug-9c` would otherwise acquire a base name it never had, and any
 * later change to the rendering would silently change what resolves.
 *
 * 日本語
 * 区別用サフィックスを付ける前のセッション名。
 *
 * 表示文字列から逆算せず、レコード（タイトル/cwd）から直接読む。逆算すると
 * `Fix login bug-9c` というタイトルのセッションが、本来持っていない基底名
 * （`Fix login bug`）を得てしまい、表示形式を後で変えたときに解決結果も黙って変わってしまう。
 * 【補足】優先順: タイトル → cwd のディレクトリ名 → "(untitled)"。
 */
export function baseNameForSession(session: NameableSession): string {
  const name = session.name?.trim();
  if (name) return name;
  const base =
    session.cwd && session.cwd !== '?' ? path.basename(session.cwd) : '';
  return base || '(untitled)';
}

/**
 * Human-facing name for a session.
 *
 * A titled session is called what it called itself. An untitled one is named
 * after its working directory — which every session in that directory would
 * share — so it carries its handle: `qwen-4-46`. A session that never bound
 * a socket has no handle, and is named by its base alone.
 *
 * Deliberately structural rather than typed to {@link LivePeerSession}: a
 * session describes *itself* with this function too, so both ends of the wire
 * agree on what a session is called by construction rather than by two copies
 * of one rule.
 *
 * 日本語
 * 人間向けのセッション名。
 *
 * タイトル付きのセッションは自分で付けた名前で呼ばれる。タイトルの無いセッションは作業
 * ディレクトリ名で呼ばれるが、同じディレクトリのセッションはすべて同じ名前になってしまうため、
 * ハンドルを付けて `qwen-4-46` のようにする。ソケットを bind しなかったセッションには
 * ハンドルが無いので、基底名だけになる。
 *
 * あえて {@link LivePeerSession} 型ではなく構造的な型（NameableSession）を受け取る。
 * セッションが *自分自身* を名乗るときにもこの関数を使うため、送信側と受信側の
 * 両端で「同じ規則のコピーが 2 つある」のではなく「同じ関数を使う」ことで名前が一致する。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、必要なプロパティさえ
 * 持っていれば LivePeerSession も自分の情報オブジェクトもそのまま渡せる（Java の
 * 名前的型付けとの違い）。
 */
export function displayNameForSession(session: NameableSession): string {
  const base = baseNameForSession(session);
  if (session.name?.trim()) return base;
  const socketPath = session.messagingSocketPath;
  return socketPath ? `${base}-${peerHandle(socketPath)}` : base;
}

/** Enumerates reachable peers. Returns empty when the feature is disabled. （到達可能なピアを列挙する。機能が無効なら空配列） */
// 【補足】ListAgents ツール（list-agents-tool.ts）や SendMessage の宛先解決
// （agents/teams/agent-team-tools.ts）から呼ばれる。レジストリ上の生存セッションを
// PeerEntry に変換するだけで、ラベルの衝突解決は assignPeerLabels が担当する。
export async function listAllPeers(): Promise<PeerEntry[]> {
  if (!isCrossSessionMessagingEnabled()) return [];
  const sessions = await listLivePeerSessions();
  return sessions.map((session) => ({
    transport: 'uds' as const,
    address: toUdsAddress(session.messagingSocketPath),
    session,
    baseName: baseNameForSession(session),
    displayName: displayNameForSession(session),
    handle: peerHandle(session.messagingSocketPath),
    ref: shortRef('session', session.messagingSocketPath),
  }));
}

/** How this session identifies itself to its peers. （このセッションがピアに対して名乗る識別情報） */
export interface OwnPeerIdentity {
  /** Reply handle for the socket this process listens on. （このプロセスが待ち受けるソケットへの返信用アドレス） */
  address: string;
  /** The socket itself, for naming this session the way peers name it. （ソケットパスそのもの。ピアと同じ方法で自分の名前を算出するため） */
  socketPath: string;
  /** The two-character address peers can reach this session by. （ピアがこのセッションを宛先指定できる 2 文字のハンドル） */
  handle: string;
  /** The ref a peer computes for this session; survives renames. （ピアがこのセッションについて計算する ref。改名しても変わらない） */
  ref: string;
}

/**
 * This session's own address, handle and ref, or undefined when it never bound.
 *
 * Derived from {@link boundMessagingSocket} rather than the inheritable
 * environment variable, so a child that failed to bind reports nothing instead
 * of reporting its parent. Both derivations are the same calls
 * {@link listAllPeers} makes directly above, which is what makes a session's
 * self-reported identity and the identity its peers compute for it the same
 * strings by construction rather than by two copies of one rule.
 *
 * 日本語
 * このセッション自身のアドレス・ハンドル・ref。ソケットを bind していなければ undefined。
 *
 * 子プロセスに継承される環境変数ではなく {@link boundMessagingSocket}（実際に bind できた
 * ソケット）から導出する。そうすることで、bind に失敗した子プロセスが親の情報を名乗って
 * しまうことを防ぐ。導出には {@link listAllPeers} と全く同じ関数呼び出しを使うので、
 * セッションが自己申告する識別情報と、ピアが計算する識別情報は必ず同じ文字列になる。
 */
export function boundPeerIdentity(): OwnPeerIdentity | undefined {
  const socket = boundMessagingSocket();
  if (!socket) return undefined;
  return {
    address: toUdsAddress(socket),
    socketPath: socket,
    handle: peerHandle(socket),
    ref: shortRef('session', socket),
  };
}

/**
 * A peer's age as a recency fact, e.g. `3m ago`.
 *
 * Exported so the `@`-mention completion states recency by the same rule the
 * `ListAgents` listing does, rather than growing a second vocabulary for the
 * same fact.
 *
 * 日本語
 * ピアの経過時間を「どれくらい前か」として表す（例: `3m ago`）。
 *
 * `@` メンションの補完候補でも `ListAgents` の一覧と同じ規則で新しさを表示できるよう
 * エクスポートしている（同じ事実に別の言い回しを作らないため）。
 * 【補足】単位は 60 秒未満→秒、60 分未満→分、48 時間未満→時間、それ以上→日。
 * startedAt が 0（不明）なら 'unknown age'。
 */
export function humanizeAge(startedAt: number, now: number): string {
  if (!startedAt) return 'unknown age';
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * The rungs one peer can be labelled at, shortest first.
 *
 * One vocabulary at every level: the same `-suffix` an untitled name already
 * carries, lengthened from the handle to the ref. A titled session sits at rung
 * 0 until something collides with it; an untitled one's rung 0 and rung 1 are
 * the same string, so it simply stays where it is.
 *
 * 日本語
 * 1 つのピアに付けられるラベルの段（rung）を、短い順に返す。
 *
 * どの段も同じ語彙で、タイトル無しの名前がすでに持っている `-サフィックス` を、
 * ハンドル（2 文字）から ref（6 文字）へ伸ばしていくだけ。タイトル付きセッションは
 * 何かと衝突するまで段 0 に留まる。タイトル無しセッションは段 0 と段 1 が同じ文字列なので、
 * 実質そのまま。
 * 【補足】例（タイトル "api" / handle "46" / ref "46f3a1"）:
 *   段 0: "api"  段 1: "api-46"  段 2: "api-46f3a1"
 */
function labelRungs(peer: PeerEntry): string[] {
  return [
    peer.displayName,
    `${peer.baseName}-${peer.handle}`,
    `${peer.baseName}-${peer.ref}`,
  ];
}

/**
 * Labels for a whole listing, escalating only as far as collisions force.
 *
 * Assigned across the listing because which rung a peer needs depends on who
 * else is present. **Escalation changes what is rendered, never what resolves**:
 * a row shown as `Fix login bug-46f3a1` still answers to `-46`, and to `Fix
 * login bug` once no other row claims that name. That is what keeps an address
 * captured from an earlier listing usable, and it is why the handle itself is
 * never lengthened — a session's identity must not depend on which other
 * sessions happen to exist.
 *
 * 日本語
 * 一覧全体のラベルを決める。衝突によって必要になった分だけ段を上げる。
 *
 * どの段が必要かは他に誰がいるかで決まるので、一覧全体を見て割り当てる。
 * **段を上げても変わるのは表示だけで、解決できる宛先は変わらない**:
 * `Fix login bug-46f3a1` と表示された行は引き続き `-46` で宛先指定でき、他に同名の行が
 * 無くなれば `Fix login bug` でも指定できる。これにより、以前の一覧から控えたアドレスが
 * 使い続けられる。同じ理由でハンドル自体は決して長くしない。セッションの識別情報が
 * 「他にどんなセッションが存在するか」に左右されてはならないからである。
 *
 * 【補足】アルゴリズム（段ごとに繰り返す）:
 *   1. まだラベルが決まっていないピアについて、この段の候補文字列の出現数を数える（claims）。
 *   2. 候補が 1 回しか出現せず、既に他ピアのラベルとして使われていない（taken）ものを確定。
 *   3. 確定しなかったピアは次の段で再挑戦する。
 *   最終段でも決まらなければ、最終段の文字列をそのまま使う（下のコメント参照）。
 * `readonly PeerEntry[]` は読み取り専用配列型で、関数内で push 等の変更ができない。
 * Map のキーは PeerEntry オブジェクトの参照（Java の IdentityHashMap に近い挙動）。
 */
export function assignPeerLabels(
  peers: readonly PeerEntry[],
): Map<PeerEntry, string> {
  const rungs = peers.map(labelRungs);
  const labels = new Map<PeerEntry, string>();
  const taken = new Set<string>();

  // 【補足】`rungs[0]?.length` はピアが 0 件なら undefined となり、比較が false でループしない。
  for (let rung = 0; rung < rungs[0]?.length; rung++) {
    const claims = new Map<string, number>();
    peers.forEach((peer, index) => {
      if (labels.has(peer)) return;
      const candidate = rungs[index][rung];
      claims.set(candidate, (claims.get(candidate) ?? 0) + 1);
    });
    peers.forEach((peer, index) => {
      if (labels.has(peer)) return;
      const candidate = rungs[index][rung];
      if (claims.get(candidate) !== 1 || taken.has(candidate)) return;
      labels.set(peer, candidate);
      taken.add(candidate);
    });
  }

  // Exhausting the ladder means two peers share a base name *and* a ref, which
  // is a hash collision on distinct socket paths. They render alike, and
  // `resolvePeerRecipient` reports them ambiguous rather than guessing.
  //
  // 日本語
  // ラダーを使い切るのは、2 つのピアが基底名 *と* ref の両方を共有している場合、つまり
  // 異なるソケットパスでハッシュが衝突した場合だけ。両者は同じ表示になるが、
  // `resolvePeerRecipient` は推測せず「曖昧（ambiguous）」として報告する。
  peers.forEach((peer, index) => {
    if (!labels.has(peer)) labels.set(peer, rungs[index][2]);
  });
  return labels;
}

/** Label the model should copy into `SendMessage`. （モデルが `SendMessage` にコピーすべきラベル） */
export function addressLabel(
  peers: readonly PeerEntry[],
  peer: PeerEntry,
): string {
  return assignPeerLabels(peers).get(peer) ?? peer.displayName;
}

/**
 * The `handle -46` fact for a row, or undefined when its label already says it.
 *
 * Stating one identity twice on a row is what the old `— ref [x]` column did
 * once names could differ; this is the same suppression, against the ladder.
 *
 * 日本語
 * 行に付ける `handle -46` という情報。ラベル自体がすでにハンドルを含んでいれば undefined。
 *
 * 1 行に同じ識別情報を 2 回書くのは、名前が変わり得るようになった頃の旧 `— ref [x]` 列が
 * していたことであり、これはラダーに対して同じ重複抑制を行うもの。
 * 【補足】例: ラベル "qwen-4-46" はハンドル 46 を含むので追記しない。ラベル "api" なら
 * "handle -46" を付ける。
 */
export function handleFact(label: string, peer: PeerEntry): string | undefined {
  const carried =
    labelCarriesHandle(label, peer.handle) ||
    labelCarriesHandle(label, peer.ref);
  return carried ? undefined : `handle -${peer.handle}`;
}

export interface AgentListingExtras {
  /** Names of in-process agents reachable by plain `SendMessage`. （素の `SendMessage` で届く、同一プロセス内エージェントの名前） */
  localAgents: string[];
}

/** Renders the tool result for `ListAgents`. （`ListAgents` ツールの結果文字列を組み立てる） */
// 【補足】list-agents-tool.ts から呼ばれ、戻り値はそのままモデルへのツール結果になる。
// 出力例:
//   Agents in this session (address by name):
//   - reviewer
//
//   Peer sessions (other Qwen Code sessions on this machine):
//   - qwen-4-46 — interactive, idle, started 3m ago, cwd /home/u/qwen-4
//   ...（最後に宛先指定方法の案内文）
// `now` は既定値付き引数。テストで固定時刻を渡せるようにしている。
export function formatPeersForModel(
  peers: readonly PeerEntry[],
  extras: AgentListingExtras,
  now: number = Date.now(),
): string {
  const lines: string[] = [];

  if (extras.localAgents.length > 0) {
    lines.push('Agents in this session (address by name):');
    for (const name of extras.localAgents) lines.push(`- ${name}`);
    lines.push('');
  }

  if (peers.length === 0) {
    lines.push('Peer sessions: none reachable right now.');
    return lines.join('\n').trim();
  }

  lines.push(
    `Peer sessions (other ${BRAND_NAME} sessions on this machine):`,
  );
  const labels = assignPeerLabels(peers);
  for (const peer of peers) {
    const label = labels.get(peer) ?? peer.displayName;
    const handle = handleFact(label, peer);
    const facts = [
      peer.session.kind ?? 'interactive',
      peer.session.status ?? 'unknown',
      `started ${humanizeAge(peer.session.startedAt, now)}`,
      `cwd ${peer.session.cwd}`,
      ...(handle ? [handle] : []),
    ].join(', ');
    lines.push(`- ${label} — ${facts}`);
  }

  // A session renames itself as its work changes, so a name captured now may
  // not resolve later. The handle derives from the socket path and outlives
  // every rename, which makes it the address worth keeping hold of.
  //
  // 日本語
  // セッションは作業内容に応じて改名するので、いま控えた名前が後で解決できるとは限らない。
  // ハンドルはソケットパスから導出され、どの改名よりも長生きするので、控えておく価値がある
  // アドレスはハンドルの方である（その旨をモデルに案内する）。
  lines.push('');
  lines.push(
    `Address a peer by the label in its row, or by its handle alone (for ` +
      `example "-${peers[0].handle}"). A name changes as a session's work ` +
      `changes; its handle does not, for as long as that session is running.`,
  );
  return lines.join('\n');
}

export interface PeerMatch {
  peer: PeerEntry;
}

/** A well-formed peer address that no live session answers at. （形式は正しいが、応答する生存セッションがいないピアアドレス） */
export interface StalePeerAddress {
  staleAddress: true;
  address: string;
}

// 【補足】宛先解決の結果を表すユニオン型（union type）。次の 3 通りのどれか:
//   - PeerMatch: 1 つのピアに一意に解決できた
//   - { ambiguous: true, ... }: 複数ピアに当たり曖昧
//   - StalePeerAddress: アドレス形式だが該当セッションが終了済み
// 呼び出し側は `'peer' in result` や `result.ambiguous` などで分岐する（Java の sealed
// interface + instanceof に近い使い方）。見つからない場合は関数が undefined を返す。
export type PeerRecipientResolution =
  | PeerMatch
  | {
      ambiguous: true;
      displayName: string;
      count: number;
      /**
       * Every peer the winning tier matched.
       *
       * Carried rather than left to the caller to re-derive, because
       * `displayName` alone cannot recover them: it names `candidates[0]`, and
       * a tier that matches on something *other* than the display name — the
       * bare base name, most commonly two untitled sessions in one directory —
       * matches peers whose display names all differ. Filtering the listing by
       * this one name then returns a single peer for a two-peer ambiguity, and
       * reports it under a label that would have resolved perfectly well.
       *
       * 日本語
       * 勝ち残った段（tier）でマッチしたすべてのピア。
       *
       * 呼び出し側に再計算させずに持たせているのは、`displayName` だけでは復元できないから。
       * displayName は `candidates[0]` の名前にすぎず、表示名 *以外* でマッチする段
       * （典型的には同じディレクトリの 2 つのタイトル無しセッションが共有する基底名）では、
       * 表示名がすべて異なるピア同士がマッチする。この 1 つの名前で一覧を絞り込むと、
       * 2 件の曖昧さなのに 1 件しか返らず、しかも本来は問題なく解決できたラベルで報告してしまう。
       */
      candidates: readonly PeerEntry[];
    }
  | StalePeerAddress;

/**
 * Resolves a `to` value against the peer listing.
 *
 * An address is handled ahead of everything else, then names are tried in tiers,
 * most authoritative first, stopping at the first tier any peer answers. Only
 * the first name tier consults the rendered listing; the rest are functions of
 * the peer alone, which is what keeps escalation additive — a form that
 * identified a peer before an escalation still identifies it after.
 *
 * A tier matching several peers is reported rather than guessed at, so a
 * message never silently goes to the wrong session.
 *
 * 日本語
 * `to` の値をピア一覧と照合して解決する。
 *
 * アドレス形式は他の何よりも先に処理し、その後は名前を「段（tier）」ごとに、権威の高い順に
 * 試して、どれかのピアがマッチした最初の段で止める。描画済みの一覧（ラベル割り当て）を
 * 参照するのは最初の名前段だけで、残りはピア単体から決まる関数である。これにより
 * 段上げ（escalation）は追加的になる。つまり段上げ前にピアを特定できた形式は、段上げ後も
 * 同じピアを特定できる。
 *
 * 1 つの段で複数ピアにマッチした場合は推測せず報告するので、メッセージが黙って別の
 * セッションに届くことはない。
 * 【補足】この JSDoc は位置的に ResolvePeerOptions に付いているが、内容は直後の
 * resolvePeerRecipient 関数の説明である。
 */
export interface ResolvePeerOptions {
  /**
   * Whether a bare base name — the last tier — may match.
   *
   * Defaults to true, which is what `SendMessage` wants: that tier exists for a
   * *model* holding a name from a listing taken a while ago, and dropping it
   * would break an address that used to work.
   *
   * A caller resolving text a human typed should pass false. An untitled
   * session's base name is its working directory's basename, so `api`, `docs`,
   * `web` and `core` are all live recipients — and all ordinary English words.
   * "look at the @core module" would otherwise resolve to a session, and the
   * file pipeline cannot intercept it first, because the file mention regex
   * deliberately excludes bare dotless segments.
   *
   * 日本語
   * 最後の段である「素の基底名」でのマッチを許すかどうか。
   *
   * 既定値は true で、これは `SendMessage` が望む挙動。この段は、少し前の一覧から名前を
   * 控えている *モデル* のためにあり、無くすと以前は使えたアドレスが壊れてしまう。
   *
   * 人間が入力したテキストを解決する呼び出し側は false を渡すべき。タイトル無しセッションの
   * 基底名は作業ディレクトリのベース名なので、`api`、`docs`、`web`、`core` がすべて
   * 有効な宛先になり得るが、どれも普通の英単語でもある。true のままだと
   * 「look at the @core module」がセッションに解決されてしまう。ファイルメンションの正規表現は
   * ドットを含まない素の単語を意図的に除外しているため、ファイル処理が先に拾うこともできない。
   * 【補足】false を渡すのは peer-mention.ts（ユーザー入力の @メンション解決）。
   */
  allowBareBaseName?: boolean;
}

export function resolvePeerRecipient(
  peers: readonly PeerEntry[],
  recipient: string,
  options: ResolvePeerOptions = {},
): PeerRecipientResolution | undefined {
  const { allowBareBaseName = true } = options;
  const trimmed = recipient.trim();

  // The reply handle the envelope hands the model, which the SendMessage
  // description tells it to copy back verbatim. Resolved ahead of the ladder
  // rather than as a rung of it: an address names one socket, so it can never be
  // ambiguous, and it cannot match a name tier either — letting it fall through
  // produced "unknown name" for the one form a caller cannot have gotten wrong.
  //
  // Matched on the socket path rather than through peerHandleFromAddress: the
  // address carries the exact path, and narrowing it to two hex characters would
  // discard that and reintroduce collisions the ladder would have to report as
  // ambiguous.
  //
  // 日本語
  // エンベロープ（受信メッセージの包み）がモデルに渡す返信用アドレスで、SendMessage の説明文は
  // これをそのままコピーして返すよう指示している。ラダーの 1 段としてではなく、その前に解決する。
  // アドレスは 1 つのソケットを指すので曖昧にはならず、名前段にもマッチし得ない。素通りさせると、
  // 呼び出し側が間違えようのない唯一の形式に対して「不明な名前」と返してしまっていた。
  //
  // peerHandleFromAddress を使わずソケットパスで照合する。アドレスは正確なパスを持っているので、
  // それを 16 進 2 文字に縮めるとその情報を捨て、ラダーが曖昧として報告すべき衝突を再び招く。
  const addressed = addressedSocketPath(trimmed);
  if (addressed !== undefined) {
    const match = peers.find(
      (peer) => peer.session.messagingSocketPath === addressed,
    );
    return match ? { peer: match } : { staleAddress: true, address: trimmed };
  }

  // 【補足】bracketed: 旧形式 "名前 [46f3a1]" や "[46f3a1]"（[1]=名前部分, [2]=ref）。
  // bareHandle: "-46" のようなハンドル単独指定（[1]=ハンドル）。マッチしなければ null。
  const bracketed = trimmed.match(/^(.*?)\s*\[([0-9a-f]{6})\]$/);
  const bareHandle = trimmed.match(
    new RegExp(`^-([0-9a-f]{${HANDLE_LENGTH}})$`),
  );

  const labels = assignPeerLabels(peers);

  // 【補足】段（tier）の一覧。上から順に試し、最初にマッチがあった段で決着する。
  //   段 1: 一覧に実際に表示されたラベルと完全一致
  //   段 2: "基底名-ref" または旧ブラケット形式（明示的で長い）
  //   段 3: displayName と完全一致
  //   段 4: "-ハンドル" 単独、または "基底名-ハンドル"
  //   段 5: 素の基底名（allowBareBaseName が true の場合のみ）
  const tiers: Array<readonly PeerEntry[]> = [
    // The string the listing actually showed. First because it is the one form
    // a caller cannot have gotten wrong, and because escalation can otherwise
    // leave a rendered label ambiguous: a peer titled `api-46` and an untitled
    // one whose suffixed name spells `api-46` share a display name, and only
    // the assignment says which of them the row labelled `api-46` was.
    //
    // 日本語
    // 一覧が実際に表示した文字列。最初に試すのは、呼び出し側が間違えようのない形式だから。
    // また段上げがあると表示ラベルが曖昧になり得る: `api-46` というタイトルのピアと、
    // サフィックス付きの名前がたまたま `api-46` になるタイトル無しピアは表示名が同じで、
    // `api-46` と表示された行がどちらだったかは、ラベル割り当てだけが知っている。
    peers.filter((peer) => labels.get(peer) === trimmed),
    // Explicit and long: the ladder's last rung, and the bracket forms an
    // earlier build published. Refs are a truncated hash, so these can still
    // collide — which the ambiguity report below covers.
    //
    // 日本語
    // 明示的で長い形式: ラダーの最終段と、以前のビルドが公開していたブラケット形式。
    // ref は切り詰めたハッシュなので衝突し得るが、それは下の曖昧さ報告で扱う。
    peers.filter((peer) =>
      bracketed
        ? peer.ref === bracketed[2] &&
          (bracketed[1] === '' || peer.displayName === bracketed[1])
        : trimmed === `${peer.baseName}-${peer.ref}`,
    ),
    peers.filter((peer) => peer.displayName === trimmed),
    peers.filter((peer) =>
      bareHandle
        ? peer.handle === bareHandle[1]
        : trimmed === `${peer.baseName}-${peer.handle}`,
    ),
    // Last: the name without its suffix, which a model that listed peers a
    // while ago may be holding. Unique matches only, and skipped entirely for
    // a caller that is resolving typed prose rather than a remembered address.
    //
    // 日本語
    // 最後: サフィックスを除いた名前。少し前に一覧を取ったモデルが持っている可能性がある。
    // 一意にマッチした場合のみ有効で、控えたアドレスではなく入力された文章を解決する
    // 呼び出し側では、この段自体をスキップする。
    allowBareBaseName
      ? peers.filter((peer) => peer.baseName === trimmed)
      : [],
  ];

  for (const matches of tiers) {
    if (matches.length === 0) continue;
    if (matches.length > 1) {
      return {
        ambiguous: true,
        displayName: matches[0].displayName,
        count: matches.length,
        candidates: matches,
      };
    }
    return { peer: matches[0] };
  }
  return undefined;
}
