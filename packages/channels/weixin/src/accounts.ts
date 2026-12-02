/**
 * Credential storage for WeChat account.
 * Stores account data in ~/.qwen/channels/weixin/
 *
 * 日本語
 * WeChat アカウントの認証情報（credential）ストア。
 * アカウントデータを ~/.qwen/channels/weixin/ に保存する。
 */

// 【補足】このファイルの役割: QR コードログインで得た Bot トークンを account.json として保存・読込・削除する。
// - 保存: packages/cli/src/commands/channel/configure.ts（`qwen channel configure-weixin`）と
//   packages/cli/src/serve/routes/weixin-auth.ts（デーモンの /auth/weixin ルート）の saveAccount()
// - 読込: WeixinAdapter.ts の connect() が loadAccount() でトークンを取得する
// - 削除: 上記 2 ファイルのログアウト/取り消し処理から clearAccount()
// トークンは秘密情報なので、書き込みはシンボリックリンク攻撃や権限の隙を防ぐ手順で行っている（saveAccount 参照）。
// monitor.ts のポーリングカーソル（cursor.txt）も同じ状態ディレクトリに置かれる。

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
  renameSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { getGlobalQwenDir } from '@qwen-code/channel-base';

// 【補足】iLink Bot API の既定エンドポイント。ログイン時にサーバーが別の baseurl を返した場合はそちらを保存して使う。
export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';

// 【補足】account.json の中身。token は API 呼び出しの Bearer トークン、savedAt は保存時刻（ISO 文字列）。
export interface AccountData {
  token: string;
  baseUrl: string;
  userId?: string;
  savedAt: string;
}

// 【補足】状態ディレクトリを返す（無ければ作成）。環境変数 WEIXIN_STATE_DIR で上書きでき、
// テスト（accounts.test.ts）では一時ディレクトリを指すのに使われる。
export function getStateDir(): string {
  const dir =
    process.env['WEIXIN_STATE_DIR'] ||
    join(getGlobalQwenDir(), 'channels', 'weixin');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function accountPath(): string {
  return join(getStateDir(), 'account.json');
}

// 【補足】未ログイン（ファイル無し）や JSON 破損時は null を返す。例外を投げないので呼び出し側は null チェックだけでよい。
export function loadAccount(): AccountData | null {
  const p = accountPath();
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as AccountData;
  } catch {
    return null;
  }
}

export function saveAccount(data: AccountData): void {
  const p = accountPath();
  // The temp path must not be pre-creatable. A fixed `${p}.tmp` can be planted
  // in advance by anyone able to write to the directory, and a plain write
  // follows a symlink found there — which would send the token wherever it
  // points. `randomBytes` rather than a `Date.now()`/pid/`Math.random()` suffix
  // because those are guessable and V8's `Math.random` is not a CSPRNG; this
  // matches `ChannelLoopStore`, the sibling store with the same requirement.
  //
  // 日本語
  // 一時ファイルのパスは事前に作成できないものでなければならない。固定の `${p}.tmp` だと、ディレクトリに
  // 書き込める誰かが前もって置いておけてしまい、通常の書き込みはそこにあるシンボリックリンクをたどる
  // ため、トークンがリンク先に送られてしまう。`Date.now()`・pid・`Math.random()` の接尾辞ではなく
  // `randomBytes` を使うのは、前者が推測可能で、V8 の `Math.random` は暗号論的に安全な乱数生成器
  // （CSPRNG）ではないため。同じ要件を持つ兄弟ストア `ChannelLoopStore` と揃えている。
  //
  // 【補足】保存の全体手順: (1) 推測不能な名前の一時ファイルを排他作成（0600）→ (2) rename で本番パスに置き換え
  // （同一ディレクトリ内の rename はアトミックなので、読み手が書きかけのファイルを見ることはない）→
  // (3) 途中で失敗したら一時ファイルを消して例外を再送出。
  const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    // `wx` is `O_CREAT|O_EXCL`: it refuses an existing path, and the kernel
    // fails it on a symlink at the final component rather than following it.
    // The unguessable name makes a plant unlikely; the flag makes it
    // ineffective — so this does not rest on the name alone.
    //
    // `O_EXCL` also guarantees this call is the one that creates the file,
    // which is what makes `mode` take effect: it is silently ignored for a path
    // that already exists. Writing first and narrowing afterwards would leave
    // the token readable at the umask default (0644 under the usual 022) for
    // the window between the two calls.
    //
    // 日本語
    // `wx` は `O_CREAT|O_EXCL` に相当する。既存のパスを拒否し、最終要素がシンボリックリンクの場合も
    // カーネルはそれをたどらずに失敗させる。推測できない名前で仕込みを起こりにくくし、このフラグで
    // 仕込みを無効にする。つまり名前だけに頼っているわけではない。
    //
    // `O_EXCL` はこの呼び出しが確実にファイルを新規作成することも保証し、それによって `mode` が有効になる
    // （既存パスに対しては mode は黙って無視される）。先に書き込んでから後で権限を絞ると、その 2 つの
    // 呼び出しの間、トークンが umask 既定値（通常の 022 なら 0644）で他人から読める状態になってしまう。
    writeFileSync(tmp, JSON.stringify(data, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
      flag: 'wx',
    });
    // Rename carries the 0600 mode onto the destination, so an account.json
    // written by an older version is narrowed rather than left as it was.
    // rename により 0600 の権限がそのまま保存先に引き継がれるので、旧バージョンが書いた account.json も
    // そのまま残されず、権限が絞られたものに置き換わる。
    renameSync(tmp, p);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort cleanup （ベストエフォートの後始末） */
    }
    throw e;
  }
}

// 【補足】ログアウト処理。account.json と、保存途中で残った一時ファイル（account.json.<乱数>.tmp）を削除する。
export function clearAccount(): void {
  const dir = getStateDir();
  const p = join(dir, 'account.json');
  if (existsSync(p)) {
    unlinkSync(p);
  }
  // A save killed between the write and the rename leaves a temp file holding a
  // live token. The name is never reused, so nothing else would ever remove it:
  // without this sweep the credential outlives the logout meant to revoke it.
  //
  // 日本語
  // 書き込みと rename の間で保存処理が強制終了されると、有効なトークンを含む一時ファイルが残る。
  // その名前は二度と使われないので、他の誰もそれを消さない。この掃除がないと、資格情報を無効化する
  // はずのログアウトの後も資格情報が生き残ってしまう。
  for (const f of readdirSync(dir)) {
    if (f.startsWith('account.json.') && f.endsWith('.tmp')) {
      try {
        unlinkSync(join(dir, f));
      } catch {
        /* best-effort cleanup （ベストエフォートの後始末） */
      }
    }
  }
}
