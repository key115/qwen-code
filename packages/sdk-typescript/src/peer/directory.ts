/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Turning what someone typed into a session to write to.
 *
 * Sessions are addressed by name, because a name reads back to a person
 * and survives a restart where a socket path does not. Names are not
 * unique, so each session also has a short `ref`, and an address that could
 * mean two sessions is an error rather than a guess: a message delivered to
 * the wrong session cannot be taken back.
 *
 * 日本語
 * 人が入力した宛先を、書き込み先のセッションに変換する（宛先解決）。
 *
 * セッションは名前で指定する。名前は人が読み返せるし、ソケットパスと違って再起動後も変わらないから。
 * 名前は一意ではないので、各セッションには短い `ref` もある。そして 2 つのセッションを指し得る宛先は、
 * 推測で選ばずにエラーにする。誤ったセッションに配達されたメッセージは取り消せないため。
 *
 * 【補足】このファイルの役割: registry.ts のレコード → 宛先候補（PeerDirectoryEntry）への変換、
 * 到達性の確認、名前/ref による宛先の一意特定、候補名の提案を行う。
 * endpoint.ts の list() / send() から使われる。宛先の書式例: "my-project-3f"、"my-project-3f [a1b2c3]"、"[a1b2c3]"、"a1b2c3"。
 */

import { probePeerSocketVerdict, type PeerSocketVerdict } from './client.js';
import { flattenPeerLabel, peerRef } from './label.js';
import type { SessionRecord } from './registry.js';

/** A live session that advertises an inbox. （受信箱を公開している、生きているセッション 1 件） */
export interface PeerDirectoryEntry {
  sessionId: string;
  name: string;
  ref: string;
  cwd: string;
  pid: number;
  /** What the session says registered it; absent reads as `tui`. （セッションが自己申告する登録主体の種類。無ければ `tui` とみなす） */
  kind: string;
  ipcPath: string;
  ipcToken?: string;
  startedAt: number;
}

/** The addressable view of a record, or null when it has no inbox. （レコードを宛先として扱える形にしたもの。受信箱が無ければ null） */
export function toDirectoryEntry(
  record: SessionRecord,
): PeerDirectoryEntry | null {
  if (!record.ipcPath) return null;
  const name = flattenPeerLabel(record.name);
  if (name.length === 0) return null;
  return {
    sessionId: record.sessionId,
    name,
    ref: peerRef(record.sessionId),
    cwd: flattenPeerLabel(record.cwd),
    pid: record.pid,
    kind: record.kind ?? 'tui',
    ipcPath: record.ipcPath,
    ...(record.ipcToken !== undefined ? { ipcToken: record.ipcToken } : {}),
    startedAt: record.startedAt,
  };
}

/**
 * The entries whose inbox answers a dial.
 *
 * Each distinct address is dialed once: a process hosting several sessions
 * advertises one inbox in all their records, and asking once per record
 * would open that many connections to one socket on every lookup.
 *
 * Then, unless `collapseTwins` is false, one entry per (session id, name) is
 * kept, the newest: resuming a session in a second terminal runs the same id
 * under another process, and two identical entries would make every address
 * for it ambiguous. The collapse also means a copied record shadows the
 * original, so a caller about to present a credential turns it off and
 * treats the pair as the ambiguity it is.
 *
 * 日本語
 * 受信箱が接続（dial）に応答するエントリだけを返す。
 *
 * 異なるアドレスごとに 1 回だけ接続を試す。複数セッションを抱えるプロセスは全レコードで同じ受信箱を
 * 公開しているので、レコードごとに試すと、検索のたびに 1 つのソケットへ同じ数だけ接続を開くことになる。
 *
 * その後、`collapseTwins` が false でない限り、(セッション ID, 名前) ごとに最新の 1 件だけを残す。
 * 2 つ目のターミナルでセッションを再開（resume）すると、同じ ID が別プロセスで動くことになり、
 * 同一のエントリが 2 つあるとそのセッション宛のあらゆる宛先が曖昧になるから。
 * ただしこの集約は、コピーされたレコードが本物を隠せることも意味する。そのため資格情報（トークン）を
 * 提示しようとしている呼び出し側はこれをオフにし、2 件を本来どおりの曖昧さとして扱う。
 *
 * 【補足】`probe` 引数は既定で probePeerSocketVerdict（client.ts）。テストで差し替えられるよう引数にしている。
 * 手順: 1) レコード→エントリ変換 2) ipcPath を重複排除して並行に probe 3) 'alive' のものだけ残す 4) 必要なら集約。
 * キーの `\0`（NUL 文字）は区切り文字で、名前に含まれ得ない文字を使って衝突を防いでいる。
 */
export async function reachableEntries(
  records: readonly SessionRecord[],
  probe: (
    socketPath: string,
  ) => Promise<PeerSocketVerdict> = probePeerSocketVerdict,
  options: { collapseTwins?: boolean } = {},
): Promise<PeerDirectoryEntry[]> {
  const candidates = records
    .map(toDirectoryEntry)
    .filter((entry): entry is PeerDirectoryEntry => entry !== null);
  const verdicts = new Map(
    await Promise.all(
      [...new Set(candidates.map((entry) => entry.ipcPath))].map(
        async (ipcPath) => [ipcPath, await probe(ipcPath)] as const,
      ),
    ),
  );
  const reachable = candidates.filter(
    (entry) => verdicts.get(entry.ipcPath) === 'alive',
  );
  if (options.collapseTwins === false) return reachable;
  const newest = new Map<string, PeerDirectoryEntry>();
  for (const entry of reachable) {
    const key = `${entry.sessionId}\0${entry.name}`;
    const seen = newest.get(key);
    if (!seen || entry.startedAt > seen.startedAt) newest.set(key, entry);
  }
  return [...newest.values()];
}

// 【補足】宛先解決の結果: 一意に決まった（one）/ 該当なし（none）/ 曖昧（ambiguous）の判別共用体。
export type PeerResolution =
  | { kind: 'one'; peer: PeerDirectoryEntry }
  | { kind: 'none' }
  | { kind: 'ambiguous'; matches: PeerDirectoryEntry[] };

/**
 * Match `name`, `name [ref]`, `[ref]` or a bare ref.
 *
 * Every string is read every way it can be — `name [ref]` is also a
 * candidate literal name, a bare word is also a candidate ref — and the
 * matches are merged rather than ranked. Ranking would quietly pick one
 * session when two have a claim.
 *
 * 日本語
 * `name`、`name [ref]`、`[ref]`、ref 単体のいずれかに一致させる。
 *
 * どの文字列も、読み取れるあらゆる解釈で読む — `name [ref]` はそれ自体が名前である可能性もあり、
 * 単語 1 つは ref である可能性もある — そして一致結果は順位付けせずに統合する。
 * 順位付けすると、2 つのセッションが該当するときに黙って片方を選んでしまうから。
 * 【補足】例: 名前が文字通り "foo [abc1]" のセッションと、名前 foo・ref abc1 のセッションが両方あれば ambiguous。
 * ref は 4〜12 桁の 16 進で、前方一致ではなく完全一致（peerRef() は 6 桁を返す）。
 */
export function resolvePeerTarget(
  peers: readonly PeerDirectoryEntry[],
  target: string,
): PeerResolution {
  const trimmed = target.trim();
  if (trimmed.length === 0) return { kind: 'none' };
  const decide = (matches: PeerDirectoryEntry[]): PeerResolution => {
    const unique = [...new Set(matches)];
    if (unique.length === 1) return { kind: 'one', peer: unique[0]! };
    if (unique.length > 1) return { kind: 'ambiguous', matches: unique };
    return { kind: 'none' };
  };

  const withRef = /^(.*?)\s*\[([0-9a-f]{4,12})\]$/i.exec(trimmed);
  if (withRef) {
    const namePart = withRef[1]!;
    const ref = withRef[2]!.toLowerCase();
    return decide([
      ...peers.filter((peer) => peer.name === trimmed),
      ...peers.filter(
        (peer) =>
          peer.ref === ref && (namePart.length === 0 || peer.name === namePart),
      ),
    ]);
  }
  return decide([
    ...peers.filter((peer) => peer.name === trimmed),
    ...peers.filter((peer) => peer.ref === trimmed.toLowerCase()),
  ]);
}

/**
 * The shortest address that resolves back to exactly this peer, or
 * undefined when adversarial names leave none. No address is better than
 * one that routes somewhere else.
 *
 * 日本語
 * このピアにちょうど解決される最短の宛先。悪意ある名前のせいでそれが存在しなければ undefined。
 * 別の場所に届く宛先を示すくらいなら、宛先なしの方がましだから。
 * 【補足】候補を短い順（名前 → 名前 [ref] → [ref]）に試し、resolvePeerTarget() で自分自身に戻るものを選ぶ。
 */
export function advertisablePeerAddress(
  peer: PeerDirectoryEntry,
  peers: readonly PeerDirectoryEntry[],
): string | undefined {
  return [peer.name, `${peer.name} [${peer.ref}]`, `[${peer.ref}]`].find(
    (candidate) => {
      const resolved = resolvePeerTarget(peers, candidate);
      return resolved.kind === 'one' && resolved.peer === peer;
    },
  );
}

/**
 * Up to `limit` names containing what was typed, prefix matches first. No
 * edit distance: a confident suggestion of the wrong session is worse than
 * none.
 *
 * 日本語
 * 入力文字列を含む名前を最大 `limit` 件返す（前方一致を優先）。編集距離（あいまい検索）は使わない。
 * 間違ったセッションを自信ありげに提案するくらいなら、提案しない方がよいから。
 * 【補足】宛先が見つからなかったときのエラーメッセージ（「もしかして: ...」）用。
 * 同名が複数あれば `name [ref]` の形で返す。
 */
export function suggestPeerNames(
  peers: readonly PeerDirectoryEntry[],
  target: string,
  limit = 3,
): string[] {
  const needle = target
    .trim()
    .replace(/\s*\[[0-9a-f]{0,12}\]?$/i, '')
    .trim()
    .toLowerCase();
  if (needle.length === 0) return [];
  return peers
    .filter((peer) => peer.name.toLowerCase().includes(needle))
    .sort(
      (a, b) =>
        Number(!a.name.toLowerCase().startsWith(needle)) -
        Number(!b.name.toLowerCase().startsWith(needle)),
    )
    .slice(0, limit)
    .map((peer) =>
      peers.filter((other) => other.name === peer.name).length > 1
        ? `${peer.name} [${peer.ref}]`
        : peer.name,
    );
}
