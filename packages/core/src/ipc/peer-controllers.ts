/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Controller grants: the tokens a user mints so a process outside any
 * session may drive their sessions.
 *
 * The inbound gate delivers a message without review only between two
 * sessions in the same review class, and holds anything from a sender
 * that asserts no class at all. That is right for peers — `fromMode` is
 * a self-description and the registry record is written by the process
 * it describes — but it makes the one case a user actually wants
 * unusable: a voice front-end, a dictation bridge, an automation daemon
 * relaying the user's own words has no class to assert, so every message
 * it sends parks for per-message review.
 *
 * What makes this honest is *where the grant comes from*. Any process
 * running as this user can read a session's 0600 registry record and
 * write whatever it likes into a frame, so a claim to be a controller —
 * in the frame, in the record, in a settings key naming a program — is
 * worth nothing. A grant here is a secret the user minted by hand and
 * handed to one program, presented on the connection's auth line, and
 * classified by the transport exactly like the child token in #10764:
 * a fact about the connection that no frame can set.
 *
 * ## Why only the hash is stored
 *
 * The obvious shape is a 0600 file holding the token, the way the
 * session registry holds inbox tokens. It does not hold here. A session
 * *is* a program that reads files on request: a model in any session on
 * this machine can be talked into `cat`-ing a 0600 file in the user's
 * home and printing what it finds, and a controller token in plaintext
 * is then a credential that turns every held message into a delivered
 * one. So the file keeps `sha256(token)` and the plaintext is printed
 * once, at mint time, for the user to paste into the controller's own
 * configuration. Reading this file gets an attacker a hash it cannot
 * present.
 *
 * (The inbox token in the registry record has no such problem to solve:
 * it grants only what reaching the socket already grants — the ability
 * to send a message that the gate still judges.)
 *
 * ## Scope and revocation
 *
 * A grant belongs to the Qwen home, not to one session: a controller the
 * user trusts to relay their instructions is trusted by whichever
 * sessions they are running, and per-session enrolment would mean
 * re-granting on every restart. Sessions read this file on every auth
 * line rather than caching it, so `add` and `remove` both take effect on
 * the next connection with nothing to restart.
 *
 * 日本語
 * コントローラー権限（controller grant）: セッション外のプロセスがユーザーのセッションを操作できるよう、
 * ユーザーが発行（mint）するトークン。
 *
 * 受信ゲート（inbound gate）が審査なしでメッセージを配送するのは、同じレビュー分類（review class）に
 * 属する 2 つのセッション間だけであり、分類を何も主張しない送信者からのものはすべて保留する。
 * これはピアに対しては正しい — `fromMode` は自己申告で、レジストリのレコードも記述対象のプロセス自身が
 * 書く — が、ユーザーが本当に望む唯一のケースを使い物にならなくする: 音声フロントエンド、ディクテーション
 * のブリッジ、ユーザー自身の言葉を中継する自動化 daemon には主張する分類が無く、送るメッセージが
 * 1 件ずつ審査待ちで止まってしまう。
 *
 * これを正当なものにしているのは *権限がどこから来るか* である。このユーザーとして動くプロセスは誰でも
 * セッションの 0600 のレジストリレコードを読め、フレームに好きなことを書けるので、コントローラーである
 * という主張 — フレーム内でも、レコード内でも、プログラム名を指す設定キーでも — には価値がない。
 * ここでの権限は、ユーザーが手作業で発行して 1 つのプログラムに渡した秘密であり、接続の認証行（auth line）
 * で提示され、#10764 の子プロセス用トークンとまったく同じようにトランスポート層で分類される:
 * どのフレームからも設定できない、接続についての事実である。
 *
 * ## なぜハッシュだけを保存するのか
 *
 * 自然な形は、セッションレジストリが受信箱トークンを保持するのと同じく、トークンを保持する 0600 の
 * ファイルだ。ここではそれが成り立たない。セッションは *まさに* 頼まれればファイルを読むプログラムである:
 * このマシン上のどのセッションのモデルも、ユーザーのホームにある 0600 のファイルを `cat` して中身を
 * 表示するよう言いくるめられ得る。平文のコントローラートークンは、保留中のメッセージをすべて配送済みに
 * 変える資格情報になってしまう。そこでファイルには `sha256(token)` だけを保存し、平文は発行時に 1 回だけ
 * 表示して、ユーザーがコントローラー側の設定に貼り付ける。このファイルを読んでも、攻撃者が得られるのは
 * 提示に使えないハッシュだけである。
 *
 * （レジストリレコード内の受信箱トークンにはこの問題が無い: それが与えるのは、ソケットに到達できれば
 * すでに得られるもの — ゲートが引き続き審査するメッセージを送る能力 — だけだからだ。）
 *
 * ## 適用範囲と失効
 *
 * 権限は 1 つのセッションではなく Qwen ホーム（~/.qwen）に属する: ユーザーが指示の中継を任せる
 * コントローラーは、ユーザーが動かしているどのセッションからも信頼される。セッション単位の登録だと、
 * 再起動のたびに付与し直す必要が出てしまう。セッションはキャッシュせず認証行のたびにこのファイルを
 * 読むので、`add` も `remove` も、何も再起動せずに次の接続から有効になる。
 *
 * 【補足】このファイルの役割: コントローラー権限レジストリ（~/.qwen/peer-controllers.json）の読み書きと
 * トークン照合。主な呼び出し元:
 *   - packages/cli/src/commands/sessions/controllers.ts（CLI の追加・一覧・削除コマンド）
 *   - packages/cli/src/ui/commands/peers-command.ts（/peers コマンドの一覧・失効）
 *   - packages/cli/src/peerMessaging/peer-messaging.ts（受信箱の認証行で resolveControllerToken）
 * 書き込みはプロセス内 Mutex（async-mutex）＋プロセス間ファイルロック（proper-lockfile）の二重排他で行い、
 * 楽観的チェック（読んだ時点のテキストと一致するか）で古いスナップショットによる上書きを防ぐ。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Mutex } from 'async-mutex';
import lockfile from 'proper-lockfile';
import { Storage } from '../config/storage.js';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isNodeError } from '../utils/errors.js';
import { flattenPeerLabel } from './peer-envelope.js';

const debugLogger = createDebugLogger('PEER_CONTROLLERS');

// 【補足】レジストリファイル（JSON）のスキーマバージョン。一致しないファイルは読まない（空扱い or エラー）。
export const PEER_CONTROLLER_SCHEMA_VERSION = 1;

/**
 * Marks a minted token as what it is.
 *
 * Secret scanners and a user staring at a config file both benefit from
 * a credential that announces its own kind, and the receiving side gets
 * a free pre-filter: a presented token without this prefix cannot be a
 * controller token, so it is rejected before anything is hashed or read
 * from disk.
 *
 * 日本語
 * 発行したトークンが何であるかを示す接頭辞。
 *
 * シークレットスキャナーにとっても、設定ファイルを眺めるユーザーにとっても、自分の種類を名乗る資格情報は
 * ありがたい。受信側にとっても無償の事前フィルタになる: この接頭辞の無いトークンはコントローラー
 * トークンではあり得ないので、ハッシュ計算やディスク読み取りの前に拒否できる。
 */
export const CONTROLLER_TOKEN_PREFIX = 'qpc_';

/** Bytes of entropy behind a minted token. （発行トークンのエントロピー〔バイト数〕） */
const CONTROLLER_TOKEN_BYTES = 32;

/**
 * Longest presented string that is worth hashing.
 *
 * A minted token is `qpc_` plus 64 hex characters. The auth line is
 * bounded only by the 1 MiB frame cap, so without a ceiling a peer could
 * make this session hash a megabyte per connection.
 *
 * 日本語
 * ハッシュ計算する価値のある、提示文字列の最大長。
 *
 * 発行トークンは `qpc_` ＋ 16 進 64 文字。認証行の上限は 1 MiB のフレーム上限しかないので、
 * 上限が無ければピアは接続ごとにこのセッションに 1 MB 分のハッシュ計算をさせられる。
 */
const MAX_PRESENTED_TOKEN_CHARS = 256;

/** Longest label a controller may be given. （コントローラーに付けられるラベルの最大長） */
export const MAX_CONTROLLER_LABEL_CHARS = 40;

/**
 * Most grants one Qwen home may hold.
 *
 * Not a security property — a user with 32 controllers has bigger
 * problems than the 33rd — but a list a person is expected to review
 * and revoke from has to stay reviewable.
 *
 * 日本語
 * 1 つの Qwen ホームが保持できる権限の最大数。
 *
 * セキュリティ上の性質ではない — 32 個のコントローラーを持つユーザーには 33 個目より大きな問題がある —
 * が、人が見直して失効させることを想定した一覧は、見直せる量に保つ必要がある。
 */
export const MAX_CONTROLLERS = 32;

/** Refuse to parse anything larger; the whole file is a few kilobytes. （これより大きいファイルは解析しない。通常ファイル全体でも数 KB） */
const MAX_REGISTRY_BYTES = 64 * 1024;

// 【補足】ファイルは所有者のみ読み書き可（0600）、ディレクトリは所有者のみアクセス可（0700）。`0o` は 8 進リテラル。
const REGISTRY_FILE_MODE = 0o600;
const REGISTRY_DIRECTORY_MODE = 0o700;

// 【補足】proper-lockfile のオプション。stale=5000 は「5 秒更新されないロックは放棄されたとみなす」。
// realpath: false はロック対象パスの実体解決をしない（呼び出し側 withRegistryLock で解決済みのパスを渡すため）。
// onCompromised: ロックが奪われた（stale 判定で他者に取られた）ときのコールバック。
// proper-lockfile の既定動作は例外送出だが、ここではデバッグログのみにして処理を継続させる。
const LOCK_OPTIONS: lockfile.LockOptions = {
  realpath: false,
  stale: 5000,
  onCompromised: (error) => {
    debugLogger.debug(
      `controller registry lock compromised: ${describe(error)}`,
    );
  },
};

// How long a writer waits while another process holds the lock. It must
// outlast a lock left by a crashed holder, so the waiter takes it over
// instead of failing (#15991). The holder refreshes the lock's mtime every
// `stale / 2`, but proper-lockfile stamps a process's first lock up to
// 1 s in the future while it probes mtime precision, so a dead holder's
// lock can take `stale` + 1 s to go stale. 8 s leaves about 2 s of margin.
//
// 日本語
// 別プロセスがロックを保持している間、書き込み側が待つ時間。クラッシュした保持者が残したロックより
// 長く待てる必要があり、そうすれば待機側は失敗せずにロックを引き継げる（#15991）。保持者は `stale / 2`
// ごとにロックの mtime を更新するが、proper-lockfile はプロセスの最初のロックで mtime の精度を調べる間、
// 最大 1 秒未来の時刻を刻むので、死んだ保持者のロックが stale になるまで `stale` + 1 秒かかり得る。
// 8 秒なら約 2 秒の余裕がある。
const LOCK_WAIT_MS = 8000;

// How many times in all a mutation is attempted while the registry keeps
// changing under it (see `writeRegistry`).
//
// 日本語
// 変更処理中にレジストリが変わり続ける場合に、変更処理を試みる合計回数（`writeRegistry` 参照）。
const MAX_MUTATION_ATTEMPTS = 3;

// 【補足】ID は `c_` + 16 進 8 文字、トークンハッシュは 16 進 64 文字（SHA-256）の形式チェック用。
const CONTROLLER_ID_RE = /^c_[0-9a-f]{8}$/;
const TOKEN_HASH_RE = /^[0-9a-f]{64}$/;

/** One grant, as recorded on disk. （ディスク上に記録される権限 1 件分） */
export interface PeerControllerRecord {
  /** Stable handle the user types to revoke it. （失効させるときにユーザーが入力する安定した識別子） */
  id: string;
  /** What the user called it, shown wherever a controller is named. （ユーザーが付けた名前。コントローラーを示すあらゆる場所で表示される） */
  label: string;
  /** `sha256` of the minted token, hex. The token itself is never stored. （発行トークンの `sha256`〔16 進〕。トークン自体は保存しない） */
  tokenHash: string;
  /** Epoch milliseconds. （エポックからのミリ秒） */
  createdAt: number;
}

// 【補足】peer-controllers.json 全体の構造。
export interface PeerControllerRegistry {
  schemaVersion: number;
  controllers: PeerControllerRecord[];
}

/**
 * What a matched grant tells the rest of the system.
 *
 * Deliberately not the record: the hash has no business travelling with
 * a message into an envelope, a transcript line or a held-message list.
 *
 * 日本語
 * 一致した権限が、システムの他の部分に伝える情報。
 *
 * 意図的にレコードそのものではない: ハッシュがメッセージと一緒にエンベロープ、トランスクリプトの行、
 * 保留メッセージの一覧に運ばれる理由は無いからだ。
 * 【補足】peer-envelope.ts の PeerEnvelopeFields.controller などで使われる。
 */
export interface PeerControllerIdentity {
  id: string;
  label: string;
}

// 【補足】PeerControllerError の種類。invalid-label=ラベル不正、duplicate-label=同名あり、too-many=上限超過、
// invalid-registry=ファイル破損、unsafe-path=シンボリックリンク等、registry-changed=書き込み中に他者が更新。
export type PeerControllerErrorCode =
  | 'invalid-label'
  | 'duplicate-label'
  | 'too-many'
  | 'invalid-registry'
  | 'unsafe-path'
  | 'registry-changed';

// 【補足】`readonly code` はコンストラクタ引数でのプロパティ宣言（parameter property）。
// Java でフィールド宣言＋代入を書くのと同じ効果を 1 行で行う TS 固有の構文。
export class PeerControllerError extends Error {
  constructor(
    message: string,
    readonly code: PeerControllerErrorCode,
  ) {
    super(message);
    this.name = 'PeerControllerError';
  }
}

/**
 * The registry changed between a mutation's read and its write. The
 * mutation is redone, and only the last attempt's error reaches a caller.
 *
 * 日本語
 * 変更処理の読み取りから書き込みまでの間にレジストリが変わったことを示す例外。変更処理はやり直され、
 * 呼び出し側に届くのは最後の試行のエラーだけ（withRegistryLock 参照）。
 */
class RegistryChangedError extends PeerControllerError {
  constructor(filePath: string) {
    super(
      `${filePath} kept changing while this write was in progress; nothing was saved. Try again.`,
      'registry-changed',
    );
  }
}

// 【補足】パスの遅延初期化用キャッシュ（モジュールスコープの変数。Java の static フィールドに相当）。
let defaultRegistryPath: string | undefined;

// 【補足】`??=` は左辺が null/undefined のときだけ代入する（初回だけパスを計算）。通常は ~/.qwen/peer-controllers.json。
/** Where grants live: one file per Qwen home, beside the session registry. （権限の保存場所: Qwen ホームごとに 1 ファイル、セッションレジストリの隣） */
export function getPeerControllerRegistryPath(): string {
  defaultRegistryPath ??= path.resolve(
    Storage.getGlobalQwenDir(),
    'peer-controllers.json',
  );
  return defaultRegistryPath;
}

// 【補足】テスト用: キャッシュしたパスを破棄し、次回呼び出しで再計算させる。
export function resetPeerControllerRegistryPathForTest(): void {
  defaultRegistryPath = undefined;
}

// 【補足】トークンの SHA-256（16 進）。ディスクにはこの値だけを保存する。
export function hashControllerToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

// 【補足】新しいトークンを生成する: `qpc_` + 暗号学的乱数 32 バイトの 16 進（64 文字）。
export function mintControllerToken(): string {
  return (
    CONTROLLER_TOKEN_PREFIX +
    randomBytes(CONTROLLER_TOKEN_BYTES).toString('hex')
  );
}

function emptyRegistry(): PeerControllerRegistry {
  return { schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION, controllers: [] };
}

function describe(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error);
}

// 【補足】型ガード: value が（配列でない）プレーンなオブジェクトかを判定し、true なら
// 以降 Record<string, unknown> として扱えるとコンパイラに伝える。`unknown` は any より安全な「型不明」。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Keep a record only if every field is the shape this code writes.
 *
 * A malformed entry is skipped rather than failing the whole file: the
 * cost of one unusable grant is that its controller has to be re-added,
 * while discarding the file would silently revoke the others.
 *
 * 日本語
 * すべてのフィールドがこのコードの書く形をしている場合にだけ、レコードを残す。
 *
 * 不正なエントリはファイル全体を失敗させずに読み飛ばす: 使えない権限 1 件のコストはそのコントローラーを
 * 追加し直すことだけだが、ファイルを捨てると他の権限まで黙って失効させてしまう。
 */
function toValidRecord(value: unknown): PeerControllerRecord | null {
  if (!isRecord(value)) return null;
  const { id, label, tokenHash, createdAt } = value;
  if (typeof id !== 'string' || !CONTROLLER_ID_RE.test(id)) return null;
  // Hashes are compared with `timingSafeEqual`, which throws on a length
  // mismatch, so the shape is enforced here rather than at the comparison.
  //
  // 日本語
  // ハッシュは `timingSafeEqual` で比較され、これは長さが違うと例外を投げるので、形式は比較時ではなく
  // ここで強制する。
  if (typeof tokenHash !== 'string' || !TOKEN_HASH_RE.test(tokenHash)) {
    return null;
  }
  if (typeof label !== 'string') return null;
  const flattened = flattenPeerLabel(label);
  if (flattened.length === 0 || flattened.length > MAX_CONTROLLER_LABEL_CHARS) {
    return null;
  }
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  // Store the flattened form: this label is printed into an envelope
  // attribute and a terminal listing, and the file can be edited by hand.
  //
  // 日本語
  // 平坦化した形で保持する: このラベルはエンベロープの属性や端末の一覧に出力され、
  // しかもファイルは手で編集され得るから。
  return { id, label: flattened, tokenHash, createdAt };
}

/**
 * Read the grants, synchronously, treating every problem as "no grants".
 *
 * Synchronous on purpose: the one hot caller is the inbox's auth-line
 * check, which must answer before it can decide whether to keep the
 * connection, and re-reading per connection is what makes a revocation
 * immediate. The file is small, capped, and read at most once per
 * connection — a rate already bounded by `MAX_PEER_CONNECTIONS`.
 *
 * Failing to an empty registry is the safe direction: no grant means no
 * message bypasses review.
 *
 * 日本語
 * 権限一覧を同期的に読む。どんな問題も「権限なし」として扱う。
 *
 * 意図的に同期処理にしている: 唯一の頻繁な呼び出し元は受信箱の認証行チェックで、接続を維持するか
 * 決める前に答えを出さねばならず、接続ごとに読み直すことで失効が即時に反映される。ファイルは小さく、
 * 上限があり、読むのは接続ごとに最大 1 回 — その頻度はすでに `MAX_PEER_CONNECTIONS` で制限されている。
 *
 * 空のレジストリに倒すのは安全側である: 権限が無ければ、審査を迂回するメッセージは無い。
 * 【補足】管理コマンド系（add/remove/list）が使う厳格版 readPeerControllerRegistryStrictSync は
 * 問題があれば例外を投げる。こちらは受信経路用の寛容版（fail-closed: 失敗時は権限なし）。
 */
export function readPeerControllerRegistrySync(
  filePath: string = getPeerControllerRegistryPath(),
): PeerControllerRegistry {
  let raw: string;
  try {
    // lstat, not stat: a symlink here is not something this code wrote,
    // and following one would read a file chosen by whoever planted it.
    //
    // 日本語
    // stat ではなく lstat を使う: ここにあるシンボリックリンクはこのコードが書いたものではなく、
    // 辿ると、それを仕掛けた誰かが選んだファイルを読むことになる。
    const stats = fsSync.lstatSync(filePath);
    if (!stats.isFile()) {
      debugLogger.debug(
        `ignoring the controller registry at ${filePath}: not a regular file`,
      );
      return emptyRegistry();
    }
    if (stats.size > MAX_REGISTRY_BYTES) {
      debugLogger.debug(
        `ignoring the controller registry at ${filePath}: ${stats.size} bytes exceeds the ${MAX_REGISTRY_BYTES}-byte cap`,
      );
      return emptyRegistry();
    }
    raw = fsSync.readFileSync(filePath, 'utf8');
  } catch (error) {
    // A missing file is the normal state — most users never mint a
    // controller — so it is not worth a log line.
    //
    // 日本語
    // ファイルが無いのは通常の状態（ほとんどのユーザーはコントローラーを発行しない）なので、
    // ログに残すほどのことではない。
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      debugLogger.debug(
        `could not read the controller registry at ${filePath}: ${describe(error)}`,
      );
    }
    return emptyRegistry();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    debugLogger.debug(
      `the controller registry at ${filePath} is not JSON: ${describe(error)}`,
    );
    return emptyRegistry();
  }
  if (!isRecord(parsed)) return emptyRegistry();
  if (parsed['schemaVersion'] !== PEER_CONTROLLER_SCHEMA_VERSION) {
    debugLogger.debug(
      `ignoring the controller registry at ${filePath}: unsupported schemaVersion ${String(
        parsed['schemaVersion'],
      )}`,
    );
    return emptyRegistry();
  }
  const controllers = parsed['controllers'];
  if (!Array.isArray(controllers)) return emptyRegistry();

  const valid: PeerControllerRecord[] = [];
  for (const entry of controllers) {
    const record = toValidRecord(entry);
    if (record === null) {
      debugLogger.debug(
        `skipping a malformed entry in the controller registry at ${filePath}`,
      );
      continue;
    }
    valid.push(record);
  }
  return { schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION, controllers: valid };
}

/**
 * The grant a presented token belongs to, or undefined.
 *
 * Every record is compared, with no early exit on a hit, so the time
 * this takes says nothing about which grant matched — and the
 * comparison itself is constant-time, so it says nothing about how close
 * a guess was either.
 *
 * 日本語
 * 提示されたトークンが属する権限を返す。無ければ undefined。
 *
 * 一致しても途中で抜けずに全レコードを比較するので、かかる時間からどの権限が一致したかは分からない。
 * 比較自体も定数時間なので、推測がどれだけ近かったかも分からない。
 * 【補足】タイミング攻撃（timing attack）対策。`timingSafeEqual` は Node.js の定数時間比較関数。
 */
export function matchControllerToken(
  registry: PeerControllerRegistry,
  presented: string,
): PeerControllerIdentity | undefined {
  if (!isPresentableControllerToken(presented)) return undefined;
  const presentedHash = Buffer.from(hashControllerToken(presented), 'hex');
  let matched: PeerControllerIdentity | undefined;
  for (const record of registry.controllers) {
    const candidate = Buffer.from(record.tokenHash, 'hex');
    if (
      candidate.length === presentedHash.length &&
      timingSafeEqual(candidate, presentedHash)
    ) {
      matched = { id: record.id, label: record.label };
    }
  }
  return matched;
}

/**
 * Cheap shape test, before anything is hashed or read from disk.
 *
 * Every stored hash is of a string that starts with the prefix, so one
 * that does not cannot match any grant — and the prefix is not a secret,
 * so rejecting on it early leaks nothing a peer does not already know.
 *
 * 日本語
 * ハッシュ計算やディスク読み取りの前に行う、安価な形式チェック。
 *
 * 保存されたハッシュはすべて接頭辞で始まる文字列のものなので、接頭辞で始まらないものはどの権限にも
 * 一致し得ない — しかも接頭辞は秘密ではないので、それで早期に拒否してもピアが知らない情報は漏れない。
 */
function isPresentableControllerToken(presented: string): boolean {
  return (
    presented.length <= MAX_PRESENTED_TOKEN_CHARS &&
    presented.startsWith(CONTROLLER_TOKEN_PREFIX)
  );
}

/**
 * Resolve a token straight from disk — the form the inbox wires in.
 *
 * The shape test runs before the read so an ordinary peer connection,
 * which presents a token that is not a controller's, costs nothing at
 * all on a machine that has never minted one.
 *
 * 日本語
 * トークンをディスクから直接解決する — 受信箱に組み込まれる形。
 *
 * 形式チェックを読み取りの前に行うので、コントローラーのものではないトークンを提示する通常のピア接続は、
 * 一度も発行したことのないマシンでは何のコストもかからない。
 * 【補足】呼び出し元: packages/cli/src/peerMessaging/peer-messaging.ts（受信箱の認証行の分類）。
 */
export function resolveControllerToken(
  presented: string,
  filePath?: string,
): PeerControllerIdentity | undefined {
  if (!isPresentableControllerToken(presented)) return undefined;
  return matchControllerToken(
    readPeerControllerRegistrySync(filePath),
    presented,
  );
}

/**
 * Refuse to write through a symlink.
 *
 * The write itself passes `noFollow`, which *replaces* a symlink with a
 * regular file rather than writing through it — safe, but it would
 * silently destroy a link the user placed on purpose, and the read path
 * ignores a symlinked registry anyway. Saying so is better than either.
 *
 * 日本語
 * シンボリックリンク越しの書き込みを拒否する。
 *
 * 書き込み自体は `noFollow` を指定しており、シンボリックリンクを辿って書くのではなく通常ファイルで
 * *置き換える* — 安全ではあるが、ユーザーが意図的に置いたリンクを黙って壊してしまうし、読み取り側は
 * どのみちシンボリックリンクのレジストリを無視する。どちらよりも、はっきりエラーにする方がよい。
 */
async function assertWritablePath(filePath: string): Promise<void> {
  try {
    const stats = await fs.lstat(filePath);
    if (!stats.isFile()) {
      throw new PeerControllerError(
        `${filePath} is not a regular file; move it aside first.`,
        'unsafe-path',
      );
    }
  } catch (error) {
    if (error instanceof PeerControllerError) throw error;
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw error;
  }
}

/**
 * Replace the registry, but only over the text the mutation read
 * (`basis`; null when there was no file).
 *
 * Under the lock that text cannot change. But a holder stalled past
 * `stale` (SIGSTOP, a laptop suspend) loses its lock to a waiter. Without
 * this check it would resume and overwrite the waiter's write with its
 * older snapshot, dropping a new grant or restoring a revoked one. A stall
 * between the check and the rename can still do that; the check shrinks
 * the window from the whole mutation to the write itself.
 *
 * 日本語
 * レジストリを置き換える。ただし、変更処理が読んだテキスト（`basis`。ファイルが無かったときは null）の
 * 上に限る。
 *
 * ロック中ならそのテキストは変わらない。しかし `stale` を超えて停止した保持者（SIGSTOP やノート PC の
 * サスペンド）は、待機者にロックを奪われる。このチェックが無いと、再開した保持者が古いスナップショットで
 * 待機者の書き込みを上書きし、新しい権限を落としたり失効した権限を復活させたりする。チェックとリネームの
 * 間で停止すれば依然起こり得るが、危険な時間窓を変更処理全体から書き込みそのものに縮められる。
 * 【補足】いわゆる楽観的並行性制御（optimistic concurrency control）。不一致なら RegistryChangedError を
 * 投げ、withRegistryLock が最大 MAX_MUTATION_ATTEMPTS 回までやり直す。
 */
async function writeRegistry(
  filePath: string,
  registry: PeerControllerRegistry,
  basis: string | null,
): Promise<void> {
  await assertWritablePath(filePath);
  if (readRegistryTextSync(filePath) !== basis) {
    throw new RegistryChangedError(filePath);
  }
  await atomicWriteJSON(filePath, registry, {
    mode: REGISTRY_FILE_MODE,
    // The file holds credentials-in-effect: an over-permissive copy
    // restored from a backup must be healed, not preserved.
    //
    // 日本語
    // このファイルは実質的な資格情報を保持する: バックアップから復元された権限の緩すぎるコピーは、
    // そのまま保つのではなく修正（0600 に戻す）しなければならない。
    forceMode: true,
    noFollow: true,
  });
}

// 【補足】レジストリ破損時のエラーを作る。readOnly（一覧表示）か変更処理かで案内文を変える。
function invalidRegistry(
  filePath: string,
  reason: string,
  readOnly = false,
): PeerControllerError {
  return new PeerControllerError(
    readOnly
      ? `Cannot read ${filePath}: ${reason}. Repair it, or move it aside to revoke every grant.`
      : `Refusing to modify ${filePath}: ${reason}. Move it aside or repair it first.`,
    'invalid-registry',
  );
}

/** The registry's text as it stands, or null when there is no file. （現在のレジストリのテキスト。ファイルが無ければ null） */
function readRegistryTextSync(
  filePath: string,
  readOnly = false,
): string | null {
  try {
    const stats = fsSync.lstatSync(filePath);
    if (!stats.isFile()) {
      if (stats.isSymbolicLink()) {
        throw new PeerControllerError(
          `${filePath} is not a regular file; move it aside first.`,
          'unsafe-path',
        );
      }
      throw invalidRegistry(filePath, 'it is not a regular file', readOnly);
    }
    if (stats.size > MAX_REGISTRY_BYTES) {
      throw invalidRegistry(
        filePath,
        `it exceeds the ${MAX_REGISTRY_BYTES}-byte limit`,
        readOnly,
      );
    }
    return fsSync.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

// 【補足】厳格版の読み取り: 問題があれば PeerControllerError を投げる（寛容版 readPeerControllerRegistrySync と対）。
function readPeerControllerRegistryStrictSync(
  filePath: string,
  options: { skipMalformedEntries?: boolean; readOnly?: boolean } = {},
): PeerControllerRegistry {
  return parseRegistry(
    filePath,
    readRegistryTextSync(filePath, options.readOnly),
    options,
  );
}

// 【補足】テキストを検証付きで解析する。skipMalformedEntries=true なら不正エントリを読み飛ばし、
// false（既定、addPeerController が使用）なら 1 件でも不正があれば例外にする。
function parseRegistry(
  filePath: string,
  raw: string | null,
  options: { skipMalformedEntries?: boolean; readOnly?: boolean } = {},
): PeerControllerRegistry {
  if (raw === null) return emptyRegistry();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidRegistry(filePath, 'it is not valid JSON', options.readOnly);
  }
  if (
    !isRecord(parsed) ||
    parsed['schemaVersion'] !== PEER_CONTROLLER_SCHEMA_VERSION ||
    !Array.isArray(parsed['controllers'])
  ) {
    throw invalidRegistry(
      filePath,
      'it has an unsupported shape or version',
      options.readOnly,
    );
  }

  const controllers: PeerControllerRecord[] = [];
  for (const entry of parsed['controllers']) {
    const record = toValidRecord(entry);
    if (record === null) {
      if (options.skipMalformedEntries) continue;
      throw invalidRegistry(
        filePath,
        'it contains a malformed controller',
        options.readOnly,
      );
    }
    controllers.push(record);
  }
  return { schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION, controllers };
}

// One `Mutex` per registry lock path. Writers in this process queue in
// memory so only one reaches for the `proper-lockfile` lock at a time;
// the file lock still guards writers in other processes. Without it,
// same-process writers stampede the file lock and the last one exhausts
// its retry budget whenever the holder's write is slow — an fsync on a
// busy disk (#15581). Mirrors mailbox.ts's `withInboxLock`. Entries are
// never evicted; there is one registry path per Qwen home.
//
// 日本語
// レジストリのロックパスごとに 1 つの `Mutex`。このプロセス内の書き込み側はメモリ上で順番待ちするので、
// `proper-lockfile` のロックを取りに行くのは一度に 1 つだけになる。他プロセスの書き込み側は引き続き
// ファイルロックで守られる。これが無いと、同一プロセス内の書き込み側がファイルロックに殺到し、保持者の
// 書き込みが遅い（混雑したディスクでの fsync など）たびに最後の 1 つが再試行回数を使い切る（#15581）。
// mailbox.ts の `withInboxLock` と同じ構造。エントリは追い出さない。Qwen ホームごとにレジストリパスは 1 つだから。
const registryLocks = new Map<string, Mutex>();

function getRegistryLock(lockPath: string): Mutex {
  let lock = registryLocks.get(lockPath);
  if (!lock) {
    lock = new Mutex();
    registryLocks.set(lockPath, lock);
  }
  return lock;
}

/**
 * Take the cross-process lock, waiting only while another process holds
 * it. proper-lockfile's own `retries` would retry every error, so a lock
 * that can never be taken (a regular file at the lock path, a read-only
 * home) would also sit through the whole wait before failing.
 *
 * 日本語
 * プロセス間ロックを取得する。待つのは別プロセスが保持している間（ELOCKED）だけ。proper-lockfile 自身の
 * `retries` はあらゆるエラーで再試行するので、決して取れないロック（ロックパスに通常ファイルがある、
 * ホームが読み取り専用など）でも待ち時間をすべて費やしてから失敗してしまう。
 * 【補足】待ち時間は 5ms から倍々（上限 100ms）で増やし、ランダムなジッター（jitter）を加える指数バックオフ。
 * 戻り値はロック解放用の関数（release）。
 */
async function acquireRegistryLock(
  lockPath: string,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    try {
      return await lockfile.lock(lockPath, LOCK_OPTIONS);
    } catch (error) {
      if (
        !isNodeError(error) ||
        error.code !== 'ELOCKED' ||
        Date.now() >= deadline
      ) {
        throw error;
      }
      const pause = Math.min(delay * (1 + Math.random()), 100);
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}

// 【補足】レジストリの変更処理 mutate を排他実行する共通ラッパー（ジェネリクス <T> は mutate の戻り値型）。
// 手順: (1) ディレクトリを 0700 で作成 (2) realpath で正規化したロックパスを決定
// (3) プロセス内 Mutex で直列化 (4) ファイルロック取得 → mutate 実行 → 解放
// (5) RegistryChangedError なら最大 MAX_MUTATION_ATTEMPTS 回までやり直す。
async function withRegistryLock<T>(
  filePath: string,
  mutate: () => Promise<T>,
): Promise<T> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, {
    recursive: true,
    mode: REGISTRY_DIRECTORY_MODE,
  });
  const lockPath = path.join(
    await fs.realpath(directory),
    path.basename(filePath),
  );
  return getRegistryLock(lockPath).runExclusive(async () => {
    for (let attempt = 1; ; attempt++) {
      const release = await acquireRegistryLock(lockPath);
      try {
        return await mutate();
      } catch (error) {
        // Another writer took the lock over mid-mutation and landed its
        // write: redo this mutation from a fresh read under a fresh lock.
        //
        // 日本語
        // 変更処理の途中で別の書き込み側がロックを奪い、書き込みを完了させた: 新しいロックの下で、
        // 読み直しからこの変更処理をやり直す。
        if (
          !(error instanceof RegistryChangedError) ||
          attempt >= MAX_MUTATION_ATTEMPTS
        ) {
          throw error;
        }
      } finally {
        try {
          await release();
        } catch {
          // A completed registry mutation must not be reported as failed
          // merely because a stale-lock takeover already removed the lock.
          //
          // 日本語
          // 完了したレジストリ変更を、stale ロックの引き継ぎで既にロックが消されていたというだけの理由で
          // 失敗として報告してはならない。
        }
      }
    }
  });
}

/** Every grant this Qwen home holds, newest last. （この Qwen ホームが保持する全権限。新しいものが末尾） */
export async function listPeerControllers(
  filePath: string = getPeerControllerRegistryPath(),
): Promise<PeerControllerRecord[]> {
  return readPeerControllerRegistryStrictSync(filePath, {
    skipMalformedEntries: true,
    readOnly: true,
  }).controllers;
}

/**
 * Mint a grant and return the token exactly once.
 *
 * The caller is the only place the plaintext ever exists after this
 * returns: nothing here logs it, and the file gets only its hash.
 *
 * 日本語
 * 権限を発行し、トークンをちょうど 1 回だけ返す。
 *
 * これが戻った後、平文が存在するのは呼び出し側だけである: ここでは一切ログに出さず、
 * ファイルにはハッシュだけを書く。
 * 【補足】手順: (1) ラベルを平坦化して長さ検証 (2) ロック下でレジストリを読み (3) 同名（大文字小文字無視）と
 * 上限数をチェック (4) トークンを発行し、既存 ID と重複しない `c_xxxxxxxx` の ID を生成 (5) ハッシュ付きレコードを追記して書き込み。
 * 呼び出し元: packages/cli/src/commands/sessions/controllers.ts。
 */
export async function addPeerController(
  label: string,
  filePath: string = getPeerControllerRegistryPath(),
): Promise<{ record: PeerControllerRecord; token: string }> {
  const flattened = flattenPeerLabel(label);
  if (flattened.length === 0) {
    throw new PeerControllerError(
      'A controller needs a label: something you will recognize when you come to revoke it.',
      'invalid-label',
    );
  }
  if (flattened.length > MAX_CONTROLLER_LABEL_CHARS) {
    throw new PeerControllerError(
      `A controller label may be at most ${MAX_CONTROLLER_LABEL_CHARS} characters.`,
      'invalid-label',
    );
  }

  return withRegistryLock(filePath, async () => {
    const basis = readRegistryTextSync(filePath);
    const registry = parseRegistry(filePath, basis);
    if (
      registry.controllers.some(
        (record) => record.label.toLowerCase() === flattened.toLowerCase(),
      )
    ) {
      throw new PeerControllerError(
        `A controller called "${flattened}" already exists. Labels are how you tell them apart when revoking, so pick another.`,
        'duplicate-label',
      );
    }
    if (registry.controllers.length >= MAX_CONTROLLERS) {
      throw new PeerControllerError(
        `This Qwen home already holds ${MAX_CONTROLLERS} controllers. Revoke one before adding another.`,
        'too-many',
      );
    }

    const token = mintControllerToken();
    const taken = new Set(registry.controllers.map((record) => record.id));
    let id = `c_${randomBytes(4).toString('hex')}`;
    while (taken.has(id)) {
      id = `c_${randomBytes(4).toString('hex')}`;
    }
    const record: PeerControllerRecord = {
      id,
      label: flattened,
      tokenHash: hashControllerToken(token),
      createdAt: Date.now(),
    };
    await writeRegistry(
      filePath,
      {
        schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION,
        controllers: [...registry.controllers, record],
      },
      basis,
    );
    return { record, token };
  });
}

/**
 * Revoke a grant by id. Returns what was removed, or null if no grant
 * had that id.
 *
 * Messages this controller already sent are unaffected: one that is
 * parked stays parked under its original attribution, and one already
 * delivered has been read. Revocation decides what happens on the next
 * connection, which is the only thing a token can decide.
 *
 * 日本語
 * ID を指定して権限を失効させる。取り除いたレコードを返し、その ID の権限が無ければ null を返す。
 *
 * このコントローラーが既に送ったメッセージには影響しない: 保留中のものは元の帰属のまま保留され、
 * 配送済みのものは既に読まれている。失効が決めるのは次の接続で何が起きるかであり、それこそが
 * トークンが決められる唯一のことだ。
 * 【補足】ID 照合は大文字小文字を無視し、削除はトークンハッシュの一致で行う。
 * 呼び出し元: packages/cli/src/commands/sessions/controllers.ts、packages/cli/src/ui/commands/peers-command.ts。
 */
export async function removePeerController(
  id: string,
  filePath: string = getPeerControllerRegistryPath(),
): Promise<PeerControllerRecord | null> {
  return withRegistryLock(filePath, async () => {
    const basis = readRegistryTextSync(filePath);
    const registry = parseRegistry(filePath, basis, {
      skipMalformedEntries: true,
    });
    const needle = id.trim().toLowerCase();
    const removed = registry.controllers.find(
      (record) => record.id.toLowerCase() === needle,
    );
    if (!removed) return null;
    await writeRegistry(
      filePath,
      {
        schemaVersion: PEER_CONTROLLER_SCHEMA_VERSION,
        controllers: registry.controllers.filter(
          (record) => record.tokenHash !== removed.tokenHash,
        ),
      },
      basis,
    );
    return removed;
  });
}
