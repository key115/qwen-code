/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Browser Use のバックエンド（PlaywrightRuntime）を生成するファクトリ。
// 1. 必要なら Chrome の Native Messaging Host（Chrome 拡張とこのプロセスをつなぐ中継プログラム）の
//    マニフェストを各 Chrome プロファイルのルートに登録する（native-host-installer.ts）。
// 2. Chrome 拡張と通信するトランスポート（ChromeExtensionTransport）を作り、
//    それを使う PlaywrightRuntime を返す。
// 呼び出し元: packages/browser-use/src/sdk/context.ts の createBrowserSdkContext()。
import { fileURLToPath } from 'node:url';

import { ChromeExtensionTransport } from './bridge/index.js';
import type { ChromeProfileDescriber } from './bridge/discovery.js';
import { DEFAULT_CHROME_DOCUMENTATION } from './core/chrome-runtime-documentation.js';
import {
  describeChromeProfiles,
  ensureChromeNativeHost,
  NATIVE_HOST_SUPPORTED_PLATFORMS,
  nativeHostInstallHome,
} from './native-host-installer.js';
import { PlaywrightRuntime } from './playwright/playwright-runtime.js';

// 【補足】Pick<T, K> は型 T から指定したプロパティだけを取り出すユーティリティ型。
// SDK 側は dispatch（コマンド実行）と stop（停止）しか使わないので、その 2 つに依存を絞っている。
// 【推測】テストでモックを差し込みやすくする意図もあると思われる。
export type BrowserBackend = Pick<PlaywrightRuntime, 'dispatch' | 'stop'>;

/**
 * The transport spends its own 35s connect budget polling for a Chrome that
 * published an endpoint. Where no Native Messaging Host can be registered and
 * nothing else publishes one, that wait can only end in the disconnect error,
 * so it is cut short (#13692).
 *
 * 日本語
 * トランスポートは、エンドポイントを公開した Chrome を探して独自に 35 秒の接続待ち時間を使う。
 * Native Messaging Host を登録できず、他にエンドポイントを公開するものもない環境では、
 * その待機は切断エラーで終わるしかないので、待ち時間を打ち切る（#13692）。
 */
const UNREGISTERABLE_HOST_CONNECT_TIMEOUT_MS = 0;

/** A managed endpoint is published by something else, so no Host is needed. （管理されたエンドポイントは別の何かが公開するので、Host の登録は不要。） */
// 【補足】環境変数 QWEN_BROWSER_USE_SOCKET_PATH / QWEN_BROWSER_USE_DISCOVERY_DIR のどちらかが
// 空白以外で設定されていれば「外部管理の接続先がある」と判定する。
function hasManagedEndpointOverride(): boolean {
  return Boolean(
    process.env['QWEN_BROWSER_USE_SOCKET_PATH']?.trim() ||
      process.env['QWEN_BROWSER_USE_DISCOVERY_DIR']?.trim(),
  );
}

function supportsNativeHostRegistration(): boolean {
  return NATIVE_HOST_SUPPORTED_PLATFORMS.includes(process.platform);
}

// 【補足】バックエンド生成の流れ:
//   - 外部管理のエンドポイントが無く、Host 登録可能な OS なら ensureChromeNativeHost() で登録する。
//     どのプロファイルにも登録できなければ（ready=false）、原因に応じたメッセージで例外を投げる。
//     登録できた場合は、プロファイル名を表示するための describeProfiles を用意する。
//   - Host 登録が不可能な OS かつ外部管理も無いなら、接続待ちタイムアウトを 0 にする。
export async function createBrowserBackend(): Promise<BrowserBackend> {
  let describeProfiles: ChromeProfileDescriber | undefined;
  const managed = hasManagedEndpointOverride();
  const registrable = supportsNativeHostRegistration();
  if (!managed && registrable) {
    const options = {
      homeDir: nativeHostInstallHome(),
      nativeHostPath: fileURLToPath(
        new URL('./native-host.js', import.meta.url),
      ),
    };
    const installed = await ensureChromeNativeHost(options);
    if (installed.skippedForeignPaths.length > 0) {
      // A foreign manifest under a browser root the user does not run is
      // harmless, so this is a warning rather than a failure; but when it is
      // the browser in use, Chrome keeps launching the other program's host
      // and the bridge only ever reports a generic connection timeout.
      //
      // 日本語
      // ユーザーが使っていないブラウザのルート配下にある他プログラムのマニフェストは無害なので、
      // 失敗ではなく警告にとどめる。ただし、それが実際に使っているブラウザの場合、Chrome は
      // 他プログラムの Host を起動し続け、ブリッジは汎用的な接続タイムアウトしか報告できなくなる。
      process.stderr.write(
        'Browser Use: another program owns the Chrome Native Messaging ' +
          'manifest at ' +
          installed.skippedForeignPaths.join(', ') +
          '. It was left unchanged; if that browser is the one you use, ' +
          'Chrome will launch that host instead of Qwen Code. ' +
          'Remove or move the file, then retry Browser Use.\n',
      );
    }
    if (!installed.ready) {
      throw new Error(
        'Browser Use could not register its Native Host with any Chrome ' +
          'profile root. ' +
          (installed.skippedForeignPaths.length > 0
            ? 'Another program owns ' +
              installed.skippedForeignPaths.join(', ') +
              '; remove or move it, then retry Browser Use.'
            : 'Start Chrome once so its profile directory exists, then retry Browser Use.'),
      );
    }
    describeProfiles = (ids) =>
      describeChromeProfiles({ homeDir: options.homeDir }, ids);
  }
  // The bridge can only ever reach a Host this process registered, so where
  // registration was impossible and nothing else publishes an endpoint there
  // is provably nothing to wait for.
  // ブリッジが到達できるのはこのプロセスが登録した Host だけである。したがって、登録が不可能で
  // 他にエンドポイントを公開するものもない環境では、待つ対象が存在しないことが確実である。
  // 【補足】undefined を渡した場合はトランスポート側の既定値（35 秒）が使われる。
  const connectTimeoutMs =
    !managed && !registrable
      ? UNREGISTERABLE_HOST_CONNECT_TIMEOUT_MS
      : undefined;
  return new PlaywrightRuntime({
    bridge: new ChromeExtensionTransport({
      describeProfiles,
      connectTimeoutMs,
    }),
    documentation: DEFAULT_CHROME_DOCUMENTATION,
  });
}
