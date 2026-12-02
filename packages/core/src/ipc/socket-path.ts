/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Where a session's peer-messaging socket lives, and what counts as a
 * local IPC path.
 *
 * 日本語
 * セッションのピアメッセージング用ソケットをどこに置くか、および何を「ローカル IPC パス」と
 * みなすかを定める。
 */

// 【補足】このファイルの役割: ソケットパスの候補生成（resolvePeerSocketCandidates）と、
// 接続先パスの安全性チェック（isLocalIpcPath）。
// - 候補は packages/core/src/ipc/uds-inbox.ts の startPeerInbox() が順にバインドを試す。
// - isLocalIpcPath は uds-client.ts（送信・プローブ前）と uds-inbox.ts（バインド前）で使われる。
// IPC = プロセス間通信（Inter-Process Communication）。

import { randomBytes } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Longest usable socket path.
 *
 * `sockaddr_un.sun_path` is 108 bytes on Linux and 104 on macOS, including
 * the NUL terminator. 103 is the largest value safe on both, and bind()
 * fails with ENAMETOOLONG rather than truncating, so the check has to
 * happen before we try.
 *
 * 日本語
 * 使用可能なソケットパスの最大長。
 *
 * `sockaddr_un.sun_path` は Linux で 108 バイト、macOS で 104 バイト（終端の NUL を含む）。
 * 103 は両方で安全な最大値で、bind() は切り詰めずに ENAMETOOLONG で失敗するので、
 * 試す前にチェックしておく必要がある。
 */
export const MAX_SOCKET_PATH_BYTES = 103;

/** Directory name (or prefix, in shared temp dirs) holding a socket. （ソケットを置くディレクトリ名。共有の一時ディレクトリではその接頭辞。） */
export const SOCKET_DIR_NAME = 'qwen-socks';

/**
 * The socket path this process would prefer.
 *
 * The first candidate, not the address the inbox ends up on: the bind
 * walks the whole chain and may settle on a fallback directory or on a
 * `<pid>-<8hex>.sock` sibling. Nothing in this repository calls it, and
 * nothing should read a running session's address from it -- peers take
 * `ipcPath` from the session registry record. Kept exported, and pinned
 * by its own suite, for callers outside this package that only want the
 * preference.
 *
 * Prefers `$XDG_RUNTIME_DIR` — a per-user tmpfs that the OS cleans up on
 * logout, which is exactly the lifetime a session socket wants. Already
 * per-user, so the directory name there needs no user key.
 *
 * Anywhere else the temp directory can be shared with other users, and a
 * fixed or uid-derived directory name is either a cross-user collision
 * (whoever creates it first locks everyone else out) or a pre-creatable
 * denial-of-service target. Use an unpredictable name there instead;
 * peers learn the address from the session registry record, not from a
 * well-known path. Falls back to `/tmp` itself when even that is too
 * long to bind.
 *
 * 日本語
 * このプロセスが望むソケットパス。
 *
 * これは最初の候補であって、受信箱が最終的に使うアドレスではない。バインド処理は候補の連鎖を
 * すべて辿り、フォールバック先のディレクトリや `<pid>-<8hex>.sock` という兄弟名に落ち着くことがある。
 * このリポジトリ内に呼び出し元はなく、実行中セッションのアドレスをここから読むべきでもない
 * （ピアはセッションレジストリのレコードから `ipcPath` を得る）。希望のパスだけを知りたい
 * パッケージ外の呼び出し側のために export したままにし、専用のテストで固定している。
 *
 * `$XDG_RUNTIME_DIR` を優先する。これはユーザーごとの tmpfs で、ログアウト時に OS が片付けるため、
 * まさにセッションソケットが望む寿命と一致する。すでにユーザー単位なので、そこではディレクトリ名に
 * ユーザーを識別するキーは不要。
 *
 * それ以外の場所では一時ディレクトリが他ユーザーと共有されうるので、固定名や uid 由来の
 * ディレクトリ名は、ユーザー間の衝突（最初に作った人が他の全員を締め出す）か、事前作成による
 * サービス拒否の標的になる。そこでは予測できない名前を使う。ピアはよく知られたパスではなく、
 * セッションレジストリのレコードからアドレスを知る。それでもバインドするには長すぎる場合は
 * `/tmp` そのものにフォールバックする。
 */
// 【補足】末尾の `!` は非 null アサーション（non-null assertion）。`[0]` の要素が undefined でないことを
// コンパイラに保証する（実行時チェックはない）。最後の /tmp 候補は短いので、候補が空になることはない。
export function resolvePeerSocketPath(pid: number = process.pid): string {
  return resolvePeerSocketCandidates(pid)[0]!;
}

/**
 * Every place this process could bind its socket, best first.
 *
 * The runtime directory is preferred but is not always usable: in a
 * rootless container or a user namespace it can be absent, owned by an
 * unmapped uid, or mounted read-only, and a session whose inbox silently
 * fails there is a session nobody can reach and nobody knows why. So the
 * bind tries these in order and only gives up when the last one fails.
 * Candidates over the `sun_path` limit are dropped up front.
 *
 * 日本語
 * このプロセスがソケットをバインドしうる場所の一覧（良い順）。
 *
 * ランタイムディレクトリを優先するが、常に使えるとは限らない。ルートレスコンテナや
 * ユーザー名前空間では、存在しない、マッピングされていない uid の所有になっている、
 * 読み取り専用でマウントされている、といったことがある。そこで受信箱が黙って失敗すると、
 * 誰も到達できず誰も理由が分からないセッションになる。そのためバインド処理はこれらを順に試し、
 * 最後の候補が失敗したときだけ諦める。`sun_path` の上限を超える候補は最初に除外する。
 */
// 【補足】候補の順序: 1) $XDG_RUNTIME_DIR/qwen-socks/<pid>.sock
//   2) os.tmpdir()/qwen-socks-<16桁の16進ランダム値>/<pid>.sock  3) /tmp/qwen-socks-<同じ値>/<pid>.sock
// filter の 2 つ目の条件（indexOf === index）は重複除去（os.tmpdir() が /tmp の場合 2 と 3 が同じになる）。
export function resolvePeerSocketCandidates(
  pid: number = process.pid,
): string[] {
  const candidates: string[] = [];
  const runtimeDir = process.env['XDG_RUNTIME_DIR'];
  if (runtimeDir) {
    candidates.push(path.join(runtimeDir, SOCKET_DIR_NAME, `${pid}.sock`));
  }
  const nonce = randomBytes(8).toString('hex');
  candidates.push(
    path.join(os.tmpdir(), `${SOCKET_DIR_NAME}-${nonce}`, `${pid}.sock`),
  );
  candidates.push(
    path.join('/tmp', `${SOCKET_DIR_NAME}-${nonce}`, `${pid}.sock`),
  );

  return candidates.filter(
    (candidate, index) =>
      Buffer.byteLength(candidate) <= MAX_SOCKET_PATH_BYTES &&
      candidates.indexOf(candidate) === index,
  );
}

/**
 * True when `candidate` is a path we are willing to connect to.
 *
 * A peer address arrives from a file another process wrote, so it is
 * input, not fact. Connecting to an arbitrary string would let a hostile
 * record point this session at a socket in someone else's tree (or, on
 * Windows, at a named pipe on a remote host — `\\server\pipe\...` is a
 * legal pipe path that `net.connect` will happily dial off-machine).
 *
 * The rule is narrow on purpose: an absolute POSIX path, or a
 * `\\.\pipe\` / `\\?\pipe\` local pipe on Windows. Nothing relative,
 * nothing UNC.
 *
 * 日本語
 * `candidate` が接続してもよいパスなら true。
 *
 * ピアのアドレスは別プロセスが書いたファイルから来るので、事実ではなく入力である。任意の文字列に
 * 接続すると、悪意あるレコードがこのセッションを他人のディレクトリツリー内のソケットに
 * （Windows ならリモートホスト上の名前付きパイプに。`\\server\pipe\...` は正当なパイプパスで、
 * `net.connect` は喜んでマシン外へ接続してしまう）向けられる。
 *
 * 規則は意図的に狭くしている: POSIX の絶対パス、または Windows のローカルパイプ
 * `\\.\pipe\` / `\\?\pipe\` だけ。相対パスも UNC パスも不可。
 */
// 【補足】セキュリティ上の入力検証: 他プロセスが書いたレコード由来の接続先を、ローカルの絶対パスに限定する。
export function isLocalIpcPath(candidate: string): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  // A NUL would truncate the path inside libc while passing JS checks.
  // NUL 文字があると、JS 側のチェックを通過したまま libc 内部でパスが切り詰められてしまう。
  if (candidate.includes('\0')) return false;

  if (process.platform === 'win32') {
    const normalized = candidate.replace(/\//g, '\\').toLowerCase();
    return (
      normalized.startsWith('\\\\.\\pipe\\') ||
      normalized.startsWith('\\\\?\\pipe\\')
    );
  }

  // Reject UNC-looking paths even on POSIX: they are not meaningful here
  // and accepting them only widens what a malformed record can express.
  // POSIX でも UNC 風のパスは拒否する。ここでは意味がなく、受け入れても不正なレコードが
  // 表現できる範囲を広げるだけだから。
  if (candidate.startsWith('//')) return false;
  return path.isAbsolute(candidate);
}
