/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The listening side: one UNIX domain socket that reads NDJSON frames.
 *
 * Access control is the filesystem plus a token. The directory is 0700 and
 * the socket 0600, so only this user can connect; the first line of every
 * connection must present the token published in this endpoint's record,
 * or the connection is dropped unread. A token proves the connection is
 * allowed, not who opened it, so every field of a frame stays a claim.
 *
 * This inbox accepts exactly one token. It does not keep the review
 * machinery a Qwen Code session keeps for itself — rate limits, holds,
 * trusted controllers — because a program that joins the directory decides
 * for itself what to do with a message it receives.
 *
 * 日本語
 * 待ち受け側: NDJSON（1 行 1 JSON）のフレームを読む UNIX ドメインソケット 1 つ。
 *
 * アクセス制御はファイルシステムとトークンの組み合わせ。ディレクトリは 0700、ソケットは 0600 なので、
 * 接続できるのはこのユーザーだけ。さらに各接続の最初の行で、このエンドポイントのレコードに公開した
 * トークンを提示しなければならず、提示しなければ何も読まずに接続を切る。トークンが証明するのは
 * 「接続が許可されている」ことであって「誰が開いたか」ではないので、フレームの各フィールドは主張にすぎない。
 *
 * この受信箱が受け付けるトークンは 1 つだけ。Qwen Code セッションが自分用に持つレビューの仕組み
 * — レート制限、保留（hold）、信頼済みコントローラー — は持たない。ディレクトリに参加するプログラムは、
 * 受け取ったメッセージをどうするかを自分で決めるからだ。
 *
 * 【補足】このファイルの役割: endpoint.ts の PeerEndpoint.start() が startPeerInbox() を呼んで受信ソケットを作り、
 * 届いたフレームを onFrame コールバックで受け取る。ソケットのパスとトークンは registry.ts のレコード
 * （ipcPath / ipcToken）として公開され、送信側（client.ts / Qwen Code 本体）はそれを見て接続してくる。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { isLocalIpcPath, probePeerSocketVerdict } from './client.js';
import { describeError, PeerEndpointError } from './errors.js';
import {
  MAX_FRAME_CHARS,
  parsePeerAuthLine,
  parsePeerFrame,
  type PeerFrame,
} from './frames.js';

/**
 * Longest usable socket path: `sun_path` holds 108 bytes on Linux and 104
 * on macOS, NUL included, and bind fails rather than truncating.
 *
 * 日本語
 * 使えるソケットパスの最大長。`sun_path`（ソケットアドレス構造体のパス欄）は NUL を含めて
 * Linux で 108 バイト、macOS で 104 バイトで、超えると切り詰められるのではなく bind が失敗する。
 * 【補足】小さい方の macOS に合わせて 103 バイト（NUL 分を除く）にしている。
 */
export const MAX_SOCKET_PATH_BYTES = 103;

/** The directory (or, in a shared temp directory, the prefix) of a socket. （ソケットを置くディレクトリ名。共有の一時ディレクトリではその接頭辞） */
export const SOCKET_DIR_NAME = 'qwen-socks';

/**
 * Most connections open at once. A sender connects, writes and hangs up,
 * so anything past a handful is a bug or a flood, and without a ceiling one
 * process could hold this one's descriptors.
 *
 * 日本語
 * 同時に開いておける接続の最大数。送信側は接続→書き込み→切断するだけなので、数個を超えるのは
 * バグか洪水（flood）攻撃であり、上限がないと他プロセスがこのプロセスのディスクリプタを占有できてしまう。
 */
export const MAX_PEER_CONNECTIONS = 64;

/**
 * How long a connection may go without completing a line that counts.
 *
 * Only the auth line and a frame that parses re-arm it. A timer any byte
 * resets could be held open by a peer dribbling one byte at a time, and one
 * a junk line resets by a peer writing a junk line per period.
 *
 * 日本語
 * 接続が「意味のある行」を完成させないまま放置できる時間。
 *
 * タイマーを再設定するのは認証行と、解析に成功したフレームだけ。どのバイトでもリセットされるタイマーだと
 * 1 バイトずつ垂れ流す相手に接続を開かれ続けてしまい、ゴミ行でもリセットされるタイマーだと
 * 期間ごとにゴミ行を 1 つ書く相手に開かれ続けてしまう（いわゆる Slowloris 型の攻撃対策）。
 */
export const LINE_DEADLINE_MS = 30_000;

const SOCKET_DIR_MODE = 0o700;
const SOCKET_MODE = 0o600;

// 【補足】`qwen-socks-<16進16桁>` 形式のディレクトリ名。このモジュールが一時ディレクトリに作った
// 自分専用ディレクトリかどうかの判定に使う（そうなら close 時に削除してよい）。
const NONCE_DIRNAME = new RegExp(`^${SOCKET_DIR_NAME}-[0-9a-f]{16}$`);

// 【補足】startPeerInbox() の設定。
export interface PeerInboxOptions {
  /**
   * Bind here instead of walking the candidate paths. If something live
   * already answers there, a sibling `<name>-<8 hex>.sock` is bound instead;
   * the returned inbox's `socketPath` is the address actually bound.
   *
   * 日本語
   * 候補パスを順に試す代わりに、ここで bind する。既に何かが生きて応答しているなら、隣の
   * `<name>-<16進8桁>.sock` で bind する。返される inbox の `socketPath` が実際に bind したアドレス。
   */
  socketPath?: string;
  /** The token a connection's first line must present. （接続の 1 行目で提示されなければならないトークン） */
  requiredToken: string;
  /** Called for each frame that parses. Should not throw. （解析できたフレームごとに呼ばれる。例外を投げないこと） */
  onFrame: (frame: PeerFrame) => void;
  /** Keep the process running while the inbox is open. Default true. （受信箱が開いている間、Node プロセスを終了させない。既定 true） */
  keepAlive?: boolean;
  /** Override {@link LINE_DEADLINE_MS}, for tests. （テスト用に {@link LINE_DEADLINE_MS} を上書きする） */
  lineDeadlineMs?: number;
}

// 【補足】起動済みの受信箱を操作するハンドル。
export interface PeerInbox {
  readonly socketPath: string;
  /** Drop live connections, stop listening and remove the socket file. （生きている接続を切り、待ち受けをやめ、ソケットファイルを削除する） */
  close(): Promise<void>;
  /** The same, for an exit handler where nothing can await. （同じ処理の、await できない終了ハンドラ用の同期版） */
  closeSync(): void;
}

/**
 * Where this process may bind, best first.
 *
 * `$XDG_RUNTIME_DIR` is a per-user directory that disappears at logout,
 * the right lifetime for a socket. Anywhere else the temp directory may be
 * shared with other users, where a predictable directory name is a target
 * someone else can create first — so the name carries a nonce, and peers
 * learn the address from the record, never by deriving it.
 *
 * 日本語
 * このプロセスが bind してよい場所の候補（良い順）。
 *
 * `$XDG_RUNTIME_DIR` はユーザーごとのディレクトリで、ログアウト時に消える。ソケットにちょうど良い寿命。
 * それ以外の一時ディレクトリは他ユーザーと共有されている可能性があり、予測可能なディレクトリ名は
 * 他人が先に作成できる標的になる。そのため名前にナンス（nonce、使い捨て乱数）を含め、ピアはアドレスを
 * 導出せず必ずレコードから知るようにする。
 * 【補足】Windows では空配列（＝unsupported-platform）。sun_path に収まらない候補と重複は除外する。
 * 例: /run/user/1000/qwen-socks/12345.sock、/tmp/qwen-socks-0123456789abcdef/12345.sock
 */
export function resolveInboxCandidates(pid: number = process.pid): string[] {
  if (process.platform === 'win32') return [];
  const candidates: string[] = [];
  const runtimeDir = process.env['XDG_RUNTIME_DIR'];
  if (runtimeDir) {
    candidates.push(path.join(runtimeDir, SOCKET_DIR_NAME, `${pid}.sock`));
  }
  const nonce = randomBytes(8).toString('hex');
  candidates.push(
    path.join(os.tmpdir(), `${SOCKET_DIR_NAME}-${nonce}`, `${pid}.sock`),
    path.join('/tmp', `${SOCKET_DIR_NAME}-${nonce}`, `${pid}.sock`),
  );
  return candidates.filter(
    (candidate, index) =>
      Buffer.byteLength(candidate) <= MAX_SOCKET_PATH_BYTES &&
      candidates.indexOf(candidate) === index,
  );
}

/**
 * A name beside `socketPath` keyed by the same PID, for when the PID-keyed
 * one is held: two PID namespaces sharing a runtime directory can both
 * resolve it. Null when the sibling would not fit `sun_path`.
 *
 * 日本語
 * `socketPath` の隣にある、同じ PID をキーとする別名。PID キーの名前が使用中のときに使う
 * （ランタイムディレクトリを共有する 2 つの PID 名前空間が、どちらも同じ名前を導き得るため）。
 * 隣の名前が `sun_path` に収まらなければ null。
 */
function siblingSocketPath(socketPath: string): string | null {
  const base = path.basename(socketPath, '.sock').split('-')[0]!;
  const sibling = path.join(
    path.dirname(socketPath),
    `${base}-${randomBytes(4).toString('hex')}.sock`,
  );
  return Buffer.byteLength(sibling) <= MAX_SOCKET_PATH_BYTES ? sibling : null;
}

// 【補足】トークン比較。timingSafeEqual は比較時間が内容に依存しない定数時間比較で、
// 応答時間の差からトークンを 1 文字ずつ推測するタイミング攻撃を防ぐ（長さが違うと例外になるので先に長さを比較）。
function tokenMatches(expected: string, presented: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Split a connection's bytes into lines, applying the cap to each complete
 * line and to the unfinished tail rather than the size of the whole batch.
 *
 * 日本語
 * 接続から届くバイト列を行に分割する。上限は、届いたまとまり（チャンク）全体の大きさではなく、
 * 完成した各行と未完成の末尾部分それぞれに適用する。
 * 【補足】TCP/ソケットの 'data' イベントは行単位では届かない（途中で切れたり複数行がまとめて来たりする）ので、
 * バッファに貯めて改行ごとに onLine を呼ぶ。上限超過時は onOverflow で接続を切る。クロージャで buffer を保持する。
 */
function createLineReader(
  onLine: (line: string) => void,
  onOverflow: () => void,
): (chunk: string) => void {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      if (newline > MAX_FRAME_CHARS) {
        buffer = '';
        onOverflow();
        return;
      }
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim().length > 0) onLine(line);
      newline = buffer.indexOf('\n');
    }
    if (buffer.length > MAX_FRAME_CHARS) {
      buffer = '';
      onOverflow();
    }
  };
}

// 【補足】server.listen() をコールバック形式から Promise に変換する小さなヘルパー。
// 'error' イベント（EADDRINUSE など）が来たら reject する。
function listen(server: net.Server, target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(target, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

// 【補足】指定パス 1 つで受信箱の bind を試みる本体。手順:
//   1. パスの検証（ローカル絶対パス・長さ）
//   2. ディレクトリ作成と安全確認（実ディレクトリか・自分の所有か）、必要なら 0700 に
//   3. 古いソケットファイルの扱い（確実に dead なら削除、そうでなければ隣の名前を使う）
//   4. サーバー作成（接続ごとに認証→フレーム解析→onFrame）
//   5. listen（競合時は隣の名前で 1 回だけ再試行）と、ソケットを 0600 に
//   6. close / closeSync を持つ PeerInbox を返す
// 失敗時は自分が作ったディレクトリを片付けてから例外を投げる。
async function bindAt(
  requested: string,
  options: PeerInboxOptions,
): Promise<PeerInbox> {
  if (!isLocalIpcPath(requested)) {
    throw new Error(`not an absolute local path: ${requested}`);
  }
  if (Buffer.byteLength(requested) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`longer than ${MAX_SOCKET_PATH_BYTES} bytes: ${requested}`);
  }
  const dir = path.dirname(requested);
  const ownsDir = NONCE_DIRNAME.test(path.basename(dir));
  const dropDirIfOurs = () =>
    ownsDir ? fs.rmdir(dir).catch(() => {}) : Promise.resolve();

  const created = await fs.mkdir(dir, {
    recursive: true,
    mode: SOCKET_DIR_MODE,
  });
  try {
    // mkdir and chmod both follow a symlink, and a shared temp directory is
    // somewhere another user can create this name first. Insist on a real
    // directory this user owns before trusting its permissions.
    // mkdir も chmod もシンボリックリンクを辿るし、共有の一時ディレクトリでは他ユーザーがこの名前を
    // 先に作れる。そのパーミッションを信用する前に、このユーザーが所有する本物のディレクトリであることを確かめる。
    // 【補足】process.getuid?.() はオプショナル呼び出し。Windows には getuid が無いので undefined になる。
    const stats = await fs.lstat(dir);
    if (!stats.isDirectory()) throw new Error(`${dir} is not a directory`);
    const uid = process.getuid?.();
    if (uid !== undefined && stats.uid !== uid) {
      throw new Error(`${dir} belongs to uid ${stats.uid}, not ${uid}`);
    }
    // Tightened only when it is a directory inboxes keep for themselves —
    // one this call created, or one named for sockets. A directory a caller
    // chose for its socket keeps its own permissions: the socket's 0600 is
    // the access control, and taking traversal away from a shared directory
    // would break whatever else lives there.
    // 権限を絞るのは、受信箱が自分専用に使うディレクトリ — この呼び出しで作ったもの、またはソケット用の名前のもの —
    // の場合だけ。呼び出し側がソケット用に選んだディレクトリは元のパーミッションのままにする。
    // アクセス制御はソケットの 0600 で足りるし、共有ディレクトリから走査権限を奪うと、そこにある他のものが壊れるから。
    // 【補足】fs.mkdir(recursive) は新規作成したときだけ最初に作ったパスを返し、既存なら undefined を返す。
    if (
      created !== undefined ||
      ownsDir ||
      path.basename(dir) === SOCKET_DIR_NAME
    ) {
      await fs.chmod(dir, SOCKET_DIR_MODE);
    }
  } catch (error) {
    await dropDirIfOurs();
    throw error;
  }

  // A socket file left by a crash blocks bind forever, so it has to go —
  // but only when nothing answers on it. Anything short of a definitive
  // `dead` takes a sibling name instead: unlinking a live socket would make
  // its owner silently unreachable.
  // クラッシュで残ったソケットファイルは bind を永久に妨げるので消す必要がある — ただし何も応答しない場合に限る。
  // 確定的な `dead` 以外なら、代わりに隣の名前を使う。生きているソケットを unlink すると、
  // その持ち主が黙って到達不能になってしまうから。
  let target = requested;
  if ((await probePeerSocketVerdict(target)) !== 'dead') {
    const sibling = siblingSocketPath(target);
    if (sibling === null) {
      await dropDirIfOurs();
      throw new Error(`${target} is in use and no sibling name fits`);
    }
    target = sibling;
  }
  await fs.unlink(target).catch(() => {});

  const keepAlive = options.keepAlive ?? true;
  const lineDeadlineMs = options.lineDeadlineMs ?? LINE_DEADLINE_MS;
  const connections = new Set<net.Socket>();

  // 【補足】接続ごとの処理。allowHalfOpen: true は、相手が送信側を閉じても（FIN）こちら側を自動で閉じない設定。
  // 状態: authed（認証済み）/ refused（拒否済み、以降の行は無視）。最初の行が正しい認証行でなければ即切断。
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    connections.add(socket);
    socket.setEncoding('utf8');
    if (!keepAlive) socket.unref();

    let deadline: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => socket.destroy(), lineDeadlineMs);
      deadline.unref();
    };
    arm();

    let authed = false;
    // Terminal: lines already buffered from the same chunk must not revive
    // a connection that failed to authenticate.
    // 終端状態: 同じチャンクに既にバッファされていた後続行が、認証に失敗した接続を生き返らせてはならない。
    let refused = false;
    const read = createLineReader(
      (line) => {
        if (refused) return;
        if (!authed) {
          const presented = parsePeerAuthLine(line);
          if (
            presented !== null &&
            tokenMatches(options.requiredToken, presented)
          ) {
            authed = true;
            arm();
            return;
          }
          refused = true;
          socket.destroy();
          return;
        }
        const frame = parsePeerFrame(line);
        if (frame === null) return;
        arm();
        try {
          options.onFrame(frame);
        } catch {
          // A throwing callback must not take the connection down with it.
          // コールバックが例外を投げても、接続を巻き添えにしてはならない。
        }
      },
      () => {
        refused = true;
        socket.destroy();
      },
    );
    socket.on('data', read);
    // The server is half-open so a sender can end its side right after
    // writing; close this side too, or the connection lingers.
    // サーバーはハーフオープンなので、送信側は書き込み直後に自分側を閉じられる。
    // こちら側も閉じないと、接続が残り続けてしまう。
    socket.on('end', () => socket.end());
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(deadline);
      connections.delete(socket);
    });
  });
  // 【補足】上限を超えた新規接続は Node が自動で拒否する。
  server.maxConnections = MAX_PEER_CONNECTIONS;

  try {
    await listen(server, target);
  } catch (error) {
    // The path was taken between the probe and the listen. One sibling
    // settles that; a second failure is a real one.
    // probe と listen の間にパスを取られた。隣の名前で 1 回試せば片が付く。2 回目の失敗は本物の失敗。
    const sibling =
      (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? siblingSocketPath(target)
        : null;
    if (sibling === null) {
      await dropDirIfOurs();
      throw error;
    }
    try {
      await listen(server, sibling);
      target = sibling;
    } catch (retryError) {
      await dropDirIfOurs();
      throw retryError;
    }
  }
  server.on('error', () => {});

  try {
    await fs.chmod(target, SOCKET_MODE);
  } catch (error) {
    // The permission bits are the whole of the access control here; a
    // socket that cannot be locked down is worse than none.
    // ここではパーミッションビットがアクセス制御のすべて。締められないソケットは、無いよりも悪い。
    server.close();
    await fs.unlink(target).catch(() => {});
    await dropDirIfOurs();
    throw error;
  }
  if (!keepAlive) server.unref();

  let closed = false;
  const destroyConnections = () => {
    for (const socket of connections) socket.destroy();
    connections.clear();
  };
  return {
    socketPath: target,
    async close() {
      if (closed) return;
      closed = true;
      destroyConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.unlink(target).catch(() => {});
      await dropDirIfOurs();
    },
    closeSync() {
      if (closed) return;
      closed = true;
      destroyConnections();
      server.close();
      try {
        fsSync.unlinkSync(target);
        if (ownsDir) fsSync.rmdirSync(dir);
      } catch {
        // Best effort on the way out.
        // 終了間際なので可能な範囲で（失敗は無視）。
      }
    },
  };
}

/**
 * Bind an inbox at `options.socketPath`, or at the first candidate path
 * that works.
 *
 * Throws {@link PeerEndpointError} `unsupported-platform` where there is no
 * candidate at all, and `bind-failed` when every candidate failed — naming
 * the first, which is the one configuration or the environment chose.
 *
 * 日本語
 * `options.socketPath`、または候補パスのうち最初に成功したものに受信箱を bind する。
 *
 * 候補が 1 つもなければ {@link PeerEndpointError} `unsupported-platform` を、すべて失敗すれば
 * `bind-failed` を投げる — メッセージには最初の候補（設定または環境が選んだもの）の失敗理由を含める。
 * 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子で、最初の失敗だけを記録している。
 */
export async function startPeerInbox(
  options: PeerInboxOptions,
): Promise<PeerInbox> {
  const candidates =
    options.socketPath !== undefined
      ? [options.socketPath]
      : resolveInboxCandidates();
  if (candidates.length === 0) {
    throw new PeerEndpointError(
      'unsupported-platform',
      'peer inboxes need UNIX domain sockets, which this platform does not offer here',
    );
  }
  let firstFailure: string | undefined;
  for (const candidate of candidates) {
    try {
      return await bindAt(candidate, options);
    } catch (error) {
      firstFailure ??= `${candidate}: ${describeError(error)}`;
    }
  }
  throw new PeerEndpointError(
    'bind-failed',
    `could not bind a peer inbox (tried ${candidates.length} path${
      candidates.length === 1 ? '' : 's'
    }; first: ${firstFailure})`,
  );
}
