/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { defaultChromeBridgeSocketPath } from './protocol.js';
import { prepareSocketDirectory, verifySocketPeerPath } from './socket-path.js';

// 【補足】このファイルの役割: 複数の Chrome プロファイル（それぞれに拡張と Native Host がある）を
// 見つけるための「発見（discovery）」機構。各 Host は起動時に
// <ソケットのベース>/qwen-hosts/<hostInstanceId>.json という記録ファイルと
// <hostInstanceId>.sock というソケットを作る（native-host/index.ts の start()）。
// SDK 側（chrome-extension-transport.ts）は discoverChromeProfiles() でそれらを列挙し、
// 生きている Host のうち接続先を選ぶ。

// 【補足】発見された 1 つのプロファイル（Host）の接続情報。記録ファイルの JSON と同じ形。
export interface ChromeProfileEndpoint {
  extensionInstanceId: string;
  hostInstanceId: string;
  protocolVersion: number;
  extensionProtocolVersion: number;
  socketPath: string;
  pid: number;
  /** Display name such as `Chrome · Work`, when the runtime can map the id. （ランタイムが ID を対応付けられる場合の表示名。例: `Chrome · Work`） */
  profileName?: string;
  /** Whether Chrome recorded this profile as last used. （Chrome がこのプロファイルを「最後に使用」と記録しているか） */
  lastUsed?: boolean;
}

// 【補足】extensionInstanceId の配列から、表示名と「最後に使用したか」を引く関数の型。
// ChromeExtensionTransport のオプション describeProfiles として外から注入される（ベストエフォート）。
export type ChromeProfileDescriber = (
  extensionInstanceIds: string[],
) => Promise<Map<string, { name: string; lastUsed: boolean }>>;

// A dedicated directory: the socket base may be the user's whole
// /run/user/<uid>, which other programs share. The name stays short because
// macOS limits a socket path to 103 bytes and its base already spends up to
// 40 of them on /private/tmp/qwen-browser-use-<uid>.
//
// 日本語
// 専用ディレクトリにする理由: ソケットのベースはユーザーの /run/user/<uid> 全体の場合があり、
// そこは他のプログラムと共有されている。名前を短くしているのは、macOS ではソケットパスが
// 103 バイトに制限され、ベースの /private/tmp/qwen-browser-use-<uid> だけで最大 40 バイトを使うため。
export const DISCOVERY_DIRECTORY_NAME = 'qwen-hosts';

// 【補足】発見用ディレクトリのパス。QWEN_BROWSER_USE_DISCOVERY_DIR で上書き可能。
// Windows は ~/.qwen/browser-use/profiles、それ以外は既定ソケットの親ディレクトリ配下の qwen-hosts。
// `||` は空文字列も「偽」とみなすため、空白だけの環境変数値でも既定値にフォールバックする。
export function chromeDiscoveryDirectory(): string {
  return (
    process.env['QWEN_BROWSER_USE_DISCOVERY_DIR']?.trim() ||
    (process.platform === 'win32'
      ? join(homedir(), '.qwen', 'browser-use', 'profiles')
      : join(
          dirname(defaultChromeBridgeSocketPath()),
          DISCOVERY_DIRECTORY_NAME,
        ))
  );
}

// 【補足】Host ごとのソケットパス。Windows は名前付きパイプ名の末尾に hostId を付け、
// それ以外は発見用ディレクトリ内の <hostId>.sock。発見時には記録の socketPath がこの規則と
// 一致するかを検査し、記録ファイルの改ざんで任意のパスへ誘導されるのを防ぐ。
export function profileSocketPath(directory: string, hostId: string): string {
  return process.platform === 'win32'
    ? `${defaultChromeBridgeSocketPath()}-${hostId}`
    : join(directory, `${hostId}.sock`);
}

export async function prepareDiscoveryDirectory(
  directory: string,
): Promise<void> {
  if (process.platform === 'win32') {
    await mkdir(directory, { recursive: true });
    return;
  }
  // The per-user socket base may not exist yet (macOS, or Linux without
  // /run/user); create both levels private, then verify every ancestor.
  // ユーザー専用のソケットベースはまだ存在しないことがある（macOS、または /run/user の無い Linux）。
  // 両方の階層を非公開（0700）で作成し、その後すべての祖先を検証する。
  // 【補足】prepareSocketDirectory は「渡したパスの親」を検証するため、ダミー名 'discovery' を付けて
  // directory 自体を検証対象にしている。
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await prepareSocketDirectory(join(directory, 'discovery'));
}

// 【補足】発見用ディレクトリを走査して、接続可能な Host の一覧を返す。手順:
//   1. UUID 形式の <id>.json だけを対象に、本人所有かつ 0600 相当のファイルか確認
//   2. JSON を検証（isEndpoint）し、ファイル名・ソケットパスが規則どおりか確認
//   3. ソケットの安全性検証と、実際に接続できるか（socketIsLive）を確認
//      接続できず PID も死んでいれば、残骸として記録とソケットを削除する
//   4. 同じ extensionInstanceId が複数あれば、記録ファイルの更新時刻が新しい方を採用
// 各ファイルの処理は Promise.all で並列に行い、個々の失敗は無視（undefined）する。
export async function discoverChromeProfiles(
  directory = chromeDiscoveryDirectory(),
): Promise<ChromeProfileEndpoint[]> {
  await prepareDiscoveryDirectory(directory);
  const entries = await readdir(directory);
  const candidates = await Promise.all(
    entries
      .filter((entry) => /^[0-9a-f-]{36}\.json$/.test(entry))
      .map(async (entry) => {
        try {
          const file = join(directory, entry);
          const info = await lstat(file);
          if (
            !info.isFile() ||
            (process.platform !== 'win32' &&
              (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0))
          )
            return;
          const value: unknown = JSON.parse(await readFile(file, 'utf8'));
          if (
            !isEndpoint(value) ||
            value.hostInstanceId + '.json' !== entry ||
            value.socketPath !==
              profileSocketPath(directory, value.hostInstanceId)
          )
            return;
          await verifySocketPeerPath(value.socketPath);
          if (!(await socketIsLive(value.socketPath))) {
            // A Host killed before its guarded cleanup leaves both files.
            // 保護付きの後始末を行う前に kill された Host は、両方のファイルを残していく。
            if (!processIsAlive(value.pid))
              await removeDeadHost(file, value.socketPath);
            return;
          }
          return { endpoint: value, timestamp: info.mtimeMs };
        } catch {
          return;
        }
      }),
  );
  const profiles = new Map<string, ChromeProfileEndpoint>();
  for (const candidate of candidates
    .filter((entry) => entry !== undefined)
    .sort((a, b) => b.timestamp - a.timestamp)) {
    if (!profiles.has(candidate.endpoint.extensionInstanceId))
      profiles.set(candidate.endpoint.extensionInstanceId, candidate.endpoint);
  }
  return [...profiles.values()];
}

function isEndpoint(value: unknown): value is ChromeProfileEndpoint {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry['extensionInstanceId'] === 'string' &&
    entry['extensionInstanceId'].length > 0 &&
    entry['extensionInstanceId'].length <= 128 &&
    typeof entry['hostInstanceId'] === 'string' &&
    /^[0-9a-f-]{36}$/.test(entry['hostInstanceId']) &&
    typeof entry['socketPath'] === 'string' &&
    typeof entry['protocolVersion'] === 'number' &&
    typeof entry['extensionProtocolVersion'] === 'number' &&
    typeof entry['pid'] === 'number'
  );
}

// 【補足】シグナル 0 でプロセスの存在を確認する。ESRCH（該当プロセスなし）のときだけ「死んでいる」と
// 判断し、権限エラー（EPERM）や不正な PID は安全側に倒して「生きている」とみなす（誤削除防止）。
function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function removeDeadHost(record: string, socketPath: string) {
  await unlink(record).catch(() => undefined);
  const info = await lstat(socketPath).catch(() => undefined);
  if (info?.isSocket() && info.uid === process.getuid!())
    await unlink(socketPath).catch(() => undefined);
}

// 【補足】実際に接続を試み、200ms 以内に connect できれば生きているとみなす。
async function socketIsLive(path: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = connect(path);
    const timer = setTimeout(() => finish(false), 200);
    const finish = (live: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(live);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}
