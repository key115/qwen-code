/**
 * QQ Bot credential persistence.
 *
 * Reads and writes appId/appSecret to a JSON file under
 * `{qwenDir}/channels/{name}-credentials.json` with restrictive permissions.
 *
 * 日本語
 * QQ Bot の資格情報（credential）の永続化。
 *
 * appId/appSecret を `{qwenDir}/channels/{name}-credentials.json` という JSON ファイルに、
 * 制限されたパーミッション（所有者のみ読み書き可）で読み書きする。
 */

// 【補足】このファイルの役割: QQ Bot の appId/appSecret をディスクに保存・復元する小さなヘルパー群。
// 主な呼び出し元は packages/channels/qqbot/src/QQChannel.ts の fetchToken()。
// fetchToken() は「チャネル設定の値 → この資格情報ファイル → QR コードログイン（login.ts）」
// の順で資格情報を解決し、QR ログインで得た値を saveCredentials() で保存する。
// なおデーモン（qwen serve のワーカー、QWEN_CODE_SERVE=1）ではこのファイルを読まない
// （別ワークスペースが紐付けた Bot を誤って使わないため。QQChannel.ts 側のコメント参照）。

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getGlobalQwenDir } from '@qwen-code/channel-base';

/** Build the credential file path for a given safe channel name. （安全化済みのチャネル名から資格情報ファイルのパスを組み立てる） */
// 【補足】safeName は呼び出し元で英数字・`_`・`-` 以外を `_` に置換済みの名前。
// パス区切り文字などが混入してディレクトリ外に書き込む（パストラバーサル）ことを防ぐ意図。
export function getCredsFilePath(safeName: string): string {
  return join(getGlobalQwenDir(), 'channels', `${safeName}-credentials.json`);
}

/** Try to load persisted credentials. Returns null if file missing or corrupt. （保存済み資格情報の読み込みを試みる。ファイルが無いか壊れていれば null を返す） */
// 【補足】戻り値型 `{ ... } | null` は TypeScript のユニオン型。Java の Optional の代わりに
// null を返し、呼び出し側で null チェックさせる書き方。例外は投げず、JSON 破損も null に丸める
// （その場合は呼び出し元が QR ログインにフォールバックする）。
export function loadCredentials(
  credsFile: string,
): { appId: string; appSecret: string } | null {
  if (!existsSync(credsFile)) return null;
  try {
    const saved = JSON.parse(readFileSync(credsFile, 'utf-8'));
    if (saved.appId && saved.appSecret) {
      return { appId: saved.appId, appSecret: saved.appSecret };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persist credentials to disk.
 *
 * NOTE: writeFileSync with `mode: 0o600` is not atomic — the file is created
 * with default permissions (0o644) and then chmod'd. There is a sub-millisecond
 * TOCTOU window where another local process could read the credentials.
 * Exploiting this requires local shell access and precise timing; for a
 * single-user dev machine, the risk is negligible. Using openSync(fd, 'w', 0o600)
 * would close the window but adds complexity for no practical gain.
 *
 * 日本語
 * 資格情報をディスクに保存する。
 *
 * 注意: `mode: 0o600` 付きの writeFileSync はアトミックではない — ファイルはまず既定の
 * パーミッション（0o644）で作られ、その後 chmod される。そのため 1 ミリ秒未満の
 * TOCTOU（time-of-check to time-of-use）ウィンドウがあり、その間に別のローカルプロセスが
 * 資格情報を読める可能性がある。これを悪用するにはローカルのシェルアクセスと精密なタイミングが
 * 必要で、単一ユーザーの開発マシンではリスクは無視できる。openSync(fd, 'w', 0o600) を使えば
 * この隙間は塞げるが、実用上の利益が無いのに複雑さが増すだけである。
 *
 * 【補足】【注意: 実装との差異】【推測】Node.js の writeFileSync は mode を open(2) の
 * O_CREAT 時の引数として渡すため、新規作成時は最初から 0o600（umask 適用後）で作られ、
 * 後から chmod するわけではない。一方、既存ファイルを上書きする場合は mode が適用されず
 * 元のパーミッションのままになる。上記英語コメントの説明は Node の実際の挙動と異なる可能性がある。
 */
export function saveCredentials(
  credsFile: string,
  appId: string,
  appSecret: string,
): void {
  // 【補足】保存先ディレクトリ（~/.qwen/channels 相当）を先に作成する。recursive: true は
  // `mkdir -p` 相当で、既に存在してもエラーにならない。
  const dir = join(getGlobalQwenDir(), 'channels');
  mkdirSync(dir, { recursive: true });
  writeFileSync(credsFile, JSON.stringify({ appId, appSecret }), {
    mode: 0o600,
  });
}
