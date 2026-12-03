/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Peer addressing and loop detection.
 *
 * A peer address is the reply handle carried on every cross-session message.
 * Only one scheme exists today: `uds:<percent-encoded socket path>`.
 *
 * 日本語
 * ピア（他セッション）のアドレス指定と、転送ループの検出。
 *
 * ピアアドレスは、すべてのセッション間メッセージに付く返信先のハンドル。
 * 現在あるスキームは 1 つだけ: `uds:<パーセントエンコードしたソケットパス>`。
 *
 * 【補足】このファイルの役割: アドレスの生成・解析・検証、セッションを短く指し示すハンドル
 * （例: `-46`）や表示名の重複を区別する短い参照（shortRef）の計算、hop chain によるループ検出。
 * 例: ソケット `/tmp/qwen/a b.sock` → アドレス `uds:/tmp/qwen/a%20b.sock`。
 * 利用元: cross-session-envelope.ts（長さ上限）、uds-client.ts / uds-server.ts、peer-listing.ts など。
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';

export const UDS_ADDRESS_PREFIX = 'uds:';

/** Upper bound on a serialized address, enforced by the envelope parser. （直列化したアドレスの長さ上限。エンベロープのパーサーが強制する） */
export const MAX_PEER_ADDRESS_LENGTH = 300;

/**
 * Longest hop chain we will accept. Beyond this the envelope fails to parse and
 * the message is dropped, which is the only bound on chain length: this session
 * only ever emits a one-hop chain of its own address.
 *
 * 日本語
 * 受け入れる hop chain（中継経路）の最大長。これを超えるとエンベロープの解析に失敗して
 * メッセージは破棄される。チェーン長の上限はこれだけである。このセッション自身が出すのは、
 * 常に自分のアドレス 1 つだけの 1 ホップのチェーンだからだ。
 */
export const MAX_HOP_CHAIN = 32;

/** Hex length of one hop identifier. （1 つのホップ識別子の 16 進桁数） */
export const HOP_ID_LENGTH = 24;

/** Hex digits of the disambiguating suffix a peer listing escalates to. （ピア一覧で名前が衝突したときに区別用として使う、より長いサフィックスの 16 進桁数） */
const SHORT_REF_LENGTH = 6;

/** Hex digits of the handle a session is addressed by. （セッションを指し示すハンドルの 16 進桁数。例: `-46` の 2 桁） */
export const HANDLE_LENGTH = 2;

// 【補足】アドレス全体として許す文字集合（パーセントエンコード後の形）。
const ADDRESS_CHARSET = /^[A-Za-z0-9%:_/.\\-]+$/;

/** Characters that survive percent-encoding unescaped. （パーセントエンコードでエスケープされずにそのまま残る文字） */
const SAFE_ADDRESS_CHAR = /[A-Za-z0-9_/.-]/;

// 【補足】安全な文字以外を UTF-8 のバイト単位で `%XX` に変換する。encodeURIComponent と違い
// `/` を残すので、パスの形が読みやすいまま保たれる。`for (const char of value)` はコードポイント単位の反復
// （サロゲートペアの絵文字なども 1 文字として扱われる）。
function percentEncode(value: string): string {
  let out = '';
  for (const char of value) {
    if (SAFE_ADDRESS_CHAR.test(char)) {
      out += char;
      continue;
    }
    for (const byte of Buffer.from(char, 'utf8')) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

function percentDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // A malformed escape means the address was not produced by us. Returning it
    // verbatim keeps the caller's own validation in charge of rejecting it.
    // エスケープが不正ということは、そのアドレスは自分たちが生成したものではない。
    // そのまま返すことで、拒否するかどうかの判断を呼び出し側の検証に任せる。
    return value;
  }
}

/** Wraps a socket path into the `uds:` address used as a reply handle. （ソケットパスを、返信先ハンドルとして使う `uds:` アドレスに包む） */
export function toUdsAddress(socketPath: string): string {
  return `${UDS_ADDRESS_PREFIX}${percentEncode(socketPath)}`;
}

export interface ParsedPeerAddress {
  scheme: 'uds' | 'other';
  target: string;
}

/**
 * Splits an address into scheme and target. A bare absolute path is accepted as
 * a `uds` address so hand-written configuration stays usable.
 *
 * 日本語
 * アドレスをスキームと宛先（target）に分ける。手書きの設定でも使えるよう、
 * プレフィックスの無い絶対パスも `uds` アドレスとして受け付ける。
 */
export function parsePeerAddress(address: string): ParsedPeerAddress {
  if (address.startsWith(UDS_ADDRESS_PREFIX)) {
    return {
      scheme: 'uds',
      target: percentDecode(address.slice(UDS_ADDRESS_PREFIX.length)),
    };
  }
  if (address.startsWith('/')) return { scheme: 'uds', target: address };
  return { scheme: 'other', target: address };
}

/** Whether a string is shaped like an address we are willing to parse. （文字列が、解析してもよい形のアドレスかどうか） */
export function isValidPeerAddress(address: string): boolean {
  return (
    address.length > 0 &&
    address.length <= MAX_PEER_ADDRESS_LENGTH &&
    ADDRESS_CHARSET.test(address)
  );
}

/**
 * Whether a path is safe to `connect()` to.
 *
 * Rejects anything that is not a plain absolute path, so a crafted address can
 * never steer a connection at a URL or a relative path resolved against an
 * attacker-influenced cwd.
 *
 * 日本語
 * そのパスに `connect()` しても安全かどうか。
 *
 * 単純な絶対パス以外はすべて拒否する。これにより、細工されたアドレスで接続先を URL に向けたり、
 * 攻撃者が影響を与えうるカレントディレクトリ（cwd）基準で解決される相対パスに向けたりできなくなる。
 * 【補足】`\0`（NUL 文字）を含むパスも拒否する。Linux の抽象名前空間ソケットや、
 * パス途中での切り詰めによる取り違えを防ぐため。
 */
export function isLocalIpcPath(candidate: string): boolean {
  if (!candidate || candidate.includes('\0')) return false;
  if (candidate.includes('://')) return false;
  return path.isAbsolute(candidate);
}

// 【補足】`種類:ID` の SHA-256 を 16 進文字列で返す。shortRef / peerHandle の元になる共通のハッシュ。
function sessionDigest(kind: string, id: string): string {
  return createHash('sha256').update(`${kind}:${id}`).digest('hex');
}

/** Short, stable disambiguator for two peers sharing a display name. （同じ表示名を持つ 2 つのピアを区別するための、短く安定した識別子） */
export function shortRef(kind: string, id: string): string {
  return sessionDigest(kind, id).slice(0, SHORT_REF_LENGTH);
}

/**
 * The address a session answers to for as long as it runs.
 *
 * A function of the socket path alone, so every session on this machine derives
 * the same handle for the same peer — which is what makes it safe for one
 * session to tell another, in prose, to ask `-46`. It is a *prefix* of
 * {@link shortRef}, so a listing escalates to a longer slice of one hash rather
 * than to a second identity; the two live together here so that stays true.
 *
 * 日本語
 * セッションが動いている間ずっと使われる、そのセッションのアドレス（ハンドル）。
 *
 * ソケットパスだけから決まる関数なので、このマシン上のどのセッションも、同じピアに対して
 * 同じハンドルを導出する。だからこそ、あるセッションが別のセッションに文章で「`-46` に聞いて」と
 * 伝えても安全に通じる。これは {@link shortRef} の *接頭辞* になっているので、一覧で区別が必要に
 * なったときは、2 つ目の識別子を作るのではなく同じハッシュをより長く切り出すだけで済む。
 * この性質を保つため、2 つの関数をここに並べて置いている。
 * 【補足】peer-listing.ts は shortRef('session', ソケットパス) で呼ぶので、両者は同じハッシュになり
 * 接頭辞関係が成り立つ（例: ハンドル `46`、shortRef `46a1f0`）。
 */
export function peerHandle(socketPath: string): string {
  return sessionDigest('session', socketPath).slice(0, HANDLE_LENGTH);
}

/**
 * The handle of whoever sent a message, from the address it asks replies at.
 *
 * The address is sender-authored and is not an authenticator. What deriving a
 * handle from it buys is falsifiability: the result either names a row in the
 * peer listing or names nothing, where a claimed name can only be read.
 *
 * 日本語
 * メッセージの送信者のハンドルを、そのメッセージが返信先として指定したアドレスから求める。
 *
 * アドレスは送信者が書いたものであり、本人確認（認証）にはならない。それでもアドレスから
 * ハンドルを導出する利点は「反証可能性（falsifiability）」にある。結果はピア一覧のどれかの行を
 * 指すか、何も指さないかのどちらかになる。一方、名乗られた名前はただ読むことしかできない
 * （本物かどうか照合しようがない）。
 */
export function peerHandleFromAddress(address: string): string | undefined {
  const parsed = parsePeerAddress(address);
  return parsed.scheme === 'uds' && parsed.target
    ? peerHandle(parsed.target)
    : undefined;
}

/**
 * Stable per-address hop identifier.
 *
 * Unkeyed on purpose: loop detection only works if every session derives the
 * same identifier for the same address, so any key would have to be shared
 * machine-wide and would buy no secrecy. See design §5 decision 10.
 *
 * 日本語
 * アドレスごとに安定したホップ識別子。
 *
 * 意図的に鍵なし（HMAC ではない単純なハッシュ）にしている。ループ検出は、すべてのセッションが
 * 同じアドレスから同じ識別子を導出できて初めて機能する。鍵を使うならマシン全体で共有する
 * 必要があり、秘匿性は何も得られない。設計ドキュメント §5 の決定 10 を参照。
 */
export function hopIdForAddress(address: string): string {
  return createHash('sha256')
    .update(address)
    .digest('hex')
    .slice(0, HOP_ID_LENGTH);
}

/**
 * Whether a chain already passed through the given hop.
 *
 * The receiving half of loop detection, and the only half there is. Sending is
 * always one hop (see `uds-client.ts`), because relaying here is a model calling
 * `SendMessage` and nothing distinguishes that from replying — so this guard
 * exists for a chain some other relay built, not for one of ours.
 *
 * 日本語
 * チェーンが既に指定のホップを通過しているかどうか。
 *
 * ループ検出の受信側の半分であり、実際にはこれが唯一の半分である。送信は常に 1 ホップ
 * （`uds-client.ts` を参照）。ここでの「中継」とはモデルが `SendMessage` を呼ぶことであり、
 * それを返信と区別する手段が無いためだ。したがってこのガードは、自分たちではなく
 * 他の中継者が組み立てたチェーンに対して存在する。
 */
export function hopChainContains(
  chain: readonly string[] | undefined,
  hopId: string,
): boolean {
  return chain?.includes(hopId) ?? false;
}
