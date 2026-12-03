/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A LaunchAgent in inetd mode: launchd owns the loopback socket and starts one
 * process per accepted connection, with that connection as its stdin and
 * stdout. Nothing runs while nobody is connecting.
 *
 * 日本語
 * inetd モードの LaunchAgent: launchd がループバックソケットを所有し、受け付けた接続ごとに
 * プロセスを 1 つ起動し、その接続をプロセスの stdin と stdout にする。
 * 誰も接続していない間は何も動いていない。
 *
 * 【補足】このファイルの役割: LaunchAgent の plist 生成と launchctl による登録/解除。
 * cli.ts の install()/uninstall() から呼ばれる。launchd が起動するのは
 * `node .../index.js desktop-relay agent --home <dir>`（runtime.ts の runAgent()）。
 */

export interface LaunchAgentSpec {
  label: string;
  programArguments: string[];
  port: number;
  logPath: string;
}

// 【補足】plist（XML）に埋め込む値のエスケープ。パスにスペースや & が含まれても壊れないようにする。
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 【補足】plist の要点: Sockets で 127.0.0.1:<port> の TCP ソケットを launchd に待ち受けさせ、
// inetdCompatibility.Wait=false で「接続ごとに新プロセス」を指定する。stderr は logPath に出る。
export function buildLaunchAgentPlist(spec: LaunchAgentSpec): string {
  const args = spec.programArguments
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>Sockets</key>
  <dict>
    <key>Listeners</key>
    <dict>
      <key>SockNodeName</key>
      <string>127.0.0.1</string>
      <key>SockServiceName</key>
      <string>${spec.port}</string>
      <key>SockType</key>
      <string>stream</string>
    </dict>
  </dict>
  <key>inetdCompatibility</key>
  <dict>
    <key>Wait</key>
    <false/>
  </dict>
  <key>StandardErrorPath</key>
  <string>${escapeXml(spec.logPath)}</string>
</dict>
</plist>
`;
}

export type LaunchctlRun = (args: string[]) => {
  status: number | null;
  stderr: string;
};

// 【補足】本番用の launchctl 実行。テストでは LaunchctlRun を差し替えて実コマンドを呼ばない。
export const runLaunchctl: LaunchctlRun = (args) => {
  const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
  return {
    status: result.status,
    stderr: result.stderr || result.error?.message || '',
  };
};

// 【補足】uid は launchd のドメイン `gui/<uid>` を指定するために使う（cli.ts の currentUid() で決定）。
export interface LaunchAgentTarget {
  plistPath: string;
  label: string;
  uid: number;
  run: LaunchctlRun;
}

export function installLaunchAgent(
  target: LaunchAgentTarget & { plist: string },
): void {
  fs.mkdirSync(path.dirname(target.plistPath), { recursive: true });
  fs.writeFileSync(target.plistPath, target.plist);
  // Replace a previous registration; failing here only means none was loaded.
  // 以前の登録を置き換える。ここで失敗するのは、何も読み込まれていなかったという意味でしかない。
  target.run(['bootout', `gui/${target.uid}/${target.label}`]);
  const result = target.run([
    'bootstrap',
    `gui/${target.uid}`,
    target.plistPath,
  ]);
  if (result.status !== 0) {
    // Leave nothing behind: launchd loads every plist in ~/Library/LaunchAgents
    // at the next login, and `status` reads this file as the registration.
    // 何も残さない: launchd は次回ログイン時に ~/Library/LaunchAgents 内の全 plist を読み込み、
    // また `status` コマンドはこのファイルの存在を「登録済み」とみなすため。
    fs.rmSync(target.plistPath, { force: true });
    throw new Error(`launchctl bootstrap failed: ${result.stderr.trim()}`);
  }
}

export function uninstallLaunchAgent(target: LaunchAgentTarget): void {
  const bootout = target.run(['bootout', `gui/${target.uid}/${target.label}`]);
  if (bootout.status !== 0) {
    // A failed bootout means "nothing was loaded" or "could not unload"; only
    // the latter leaves a live agent behind, so confirm before deleting the
    // plist that manages it.
    // bootout の失敗は「何も読み込まれていなかった」か「アンロードできなかった」のどちらか。
    // 後者だけが稼働中のエージェントを残すので、それを管理する plist を消す前に確認する。
    // 【補足】`launchctl print` が成功する＝まだ登録が生きている、と判定して例外を投げる。
    const probe = target.run(['print', `gui/${target.uid}/${target.label}`]);
    if (probe.status === 0) {
      throw new Error(
        `launchctl bootout failed: ${bootout.stderr.trim() || `exit ${String(bootout.status)}`}`,
      );
    }
  }
  fs.rmSync(target.plistPath, { force: true });
}
