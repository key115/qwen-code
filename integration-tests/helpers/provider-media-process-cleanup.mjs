/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: provider-media 系のテスト補助プロセス（MySQL、ドライバーが起動する子プロセス等）
// の後片付けと、一時ディレクトリ名の接頭辞を共通化する。呼び出し元: provider-media-mysql.mjs、
// hosted-provider-media-driver.ts（PROVIDER_MEDIA_HARNESS_PREFIX）、provider-media-fixtures.node-test.ts。
// 接頭辞が `qwen-e2e-home-` で始まるのは、テスト後の一時ディレクトリ掃除の対象として識別するため【推測】。
import { once } from 'node:events';
import { setTimeout, clearTimeout } from 'node:timers';

export const PROVIDER_MEDIA_MYSQL_PREFIX =
  'qwen-e2e-home-provider-media-mysql-';
export const PROVIDER_MEDIA_HARNESS_PREFIX =
  'qwen-e2e-home-provider-media-harness-';
export const PROVIDER_MEDIA_FIXTURES_PREFIX =
  'qwen-e2e-home-provider-media-fixtures-';
export const PROVIDER_MEDIA_PROBE_PREFIX =
  'qwen-e2e-home-provider-media-probe-';

// 【補足】子プロセスを確実に終了させる。
// 1. 既に終了済み（exitCode か signalCode がある）なら何もしない。
// 2. shutdown()（既定は SIGKILL。呼び出し側で SIGTERM やクリーンな停止処理を渡せる）を呼ぶ。
//    shutdown が例外を投げたら即 SIGKILL。
// 3. graceMs 以内に exit しなければタイマーで SIGKILL する（停止を受け付けたのに終わらない子への保険）。
// 4. exit イベントを待ち、最後にタイマーを解除する。
// exit の待機（once）は shutdown 前に登録しておく（直後に終了しても取りこぼさないため）。
export async function stopFixtureProcess(
  child,
  shutdown = () => child.kill('SIGKILL'),
  graceMs = 1000,
) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const exited = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
  try {
    try {
      shutdown();
    } catch {
      child.kill('SIGKILL');
    }
    await exited;
  } finally {
    clearTimeout(timer);
  }
}
