/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLaunchAgentPlist,
  installLaunchAgent,
  uninstallLaunchAgent,
  type LaunchctlRun,
} from './launchd.js';

// 【補足】このファイルの役割: launchd.ts（macOS の launchd に LaunchAgent を登録/解除して、ループバックポートへの接続ごとに
// リレーを起動させる仕組み）の単体テスト。plist（launchd の設定 XML）の内容と、launchctl コマンドの呼び出し順・失敗時の扱いを検証する。
// launchctl は実行せず、LaunchctlRun 型の偽関数（vi.fn）で結果を返す。plist は一時ディレクトリに書く（afterEach で削除）。
const temporary: string[] = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】一時ディレクトリ配下の LaunchAgents/<label>.plist のパスを返す（ディレクトリ自体はまだ作らない）。
function tempPlistPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-relay-launchd-'));
  temporary.push(dir);
  return path.join(dir, 'LaunchAgents', 'com.qwencode.desktop-relay.plist');
}

// 【補足】記号を含むプログラム引数とログパスで plist を 1 回生成し、各テストでその文字列を検査する。
describe('buildLaunchAgentPlist', () => {
  const plist = buildLaunchAgentPlist({
    label: 'com.qwencode.desktop-relay',
    programArguments: [
      '/usr/local/bin/node',
      '/a & b/<x>.js',
      'desktop-relay',
      'agent',
    ],
    port: 47821,
    logPath: '/Users/me/.qwen/desktop-relay/agent.log',
  });

  // 【補足】127.0.0.1 の 47821 番ポートだけで待ち受け（外部ネットワークから到達不可）、inetd 互換モード + Wait=false で
  // 接続ごとに 1 プロセスを起動すること。常駐（KeepAlive）やログイン時起動（RunAtLoad）はしない＝使わないときはプロセスが居ないこと。
  it('listens on loopback only and starts one process per connection', () => {
    expect(plist).toContain(
      '<key>SockNodeName</key>\n      <string>127.0.0.1</string>',
    );
    expect(plist).toContain(
      '<key>SockServiceName</key>\n      <string>47821</string>',
    );
    expect(plist).toContain('<key>inetdCompatibility</key>');
    expect(plist).toContain('<key>Wait</key>\n    <false/>');
    expect(plist).not.toContain('KeepAlive');
    expect(plist).not.toContain('RunAtLoad');
  });

  // 【補足】プログラム引数中の & < > が XML エスケープされること（plist が壊れたり、XML 注入されたりしないため）。
  it('escapes program arguments', () => {
    expect(plist).toContain('<string>/a &amp; b/&lt;x&gt;.js</string>');
  });

  // 【補足】リレーには stdout を使える出力先が無い（ソケットに繋がる）ので、stderr をログファイルに送ること。
  it("sends the relay's stderr to its log, the only channel it has", () => {
    expect(plist).toContain('<key>StandardErrorPath</key>');
    expect(plist).toContain(
      '<string>/Users/me/.qwen/desktop-relay/agent.log</string>',
    );
  });
});

describe('installLaunchAgent / uninstallLaunchAgent', () => {
  // 【補足】install は plist を書いた後、既に読み込まれている古い登録を bootout で外してから bootstrap で登録すること（gui/<uid> はそのユーザーのログインセッションのドメイン）。
  it('writes the plist, replaces any loaded copy, then bootstraps it', () => {
    const plistPath = tempPlistPath();
    const run = vi.fn<LaunchctlRun>(() => ({ status: 0, stderr: '' }));
    installLaunchAgent({
      plistPath,
      label: 'l',
      uid: 501,
      run,
      plist: '<plist/>',
    });
    expect(fs.readFileSync(plistPath, 'utf8')).toBe('<plist/>');
    expect(run.mock.calls.map((call) => call[0])).toEqual([
      ['bootout', 'gui/501/l'],
      ['bootstrap', 'gui/501', plistPath],
    ]);
  });

  // 【補足】bootstrap が失敗したら launchctl の stderr を含むメッセージで例外にすること。
  it('reports a failed bootstrap', () => {
    const plistPath = tempPlistPath();
    const run = vi.fn<LaunchctlRun>((args) =>
      args[0] === 'bootstrap'
        ? { status: 5, stderr: 'Bootstrap failed: 5: Input/output error\n' }
        : { status: 3, stderr: '' },
    );
    expect(() =>
      installLaunchAgent({
        plistPath,
        label: 'l',
        uid: 501,
        run,
        plist: '<plist/>',
      }),
    ).toThrow(
      'launchctl bootstrap failed: Bootstrap failed: 5: Input/output error',
    );
    // A failed install leaves no plist behind: launchd would load it at the
    // next login, and `status` would read the file as a registration.
    // 日本語
    // インストールに失敗したら plist を残さない: 残すと launchd が次回ログイン時に読み込んでしまい、
    // `status` もそのファイルを登録済みと誤って読んでしまう。
    expect(fs.existsSync(plistPath)).toBe(false);
  });

  // 【補足】uninstall は bootout で登録を外してから plist を削除すること。
  it('unloads and removes the plist', () => {
    const plistPath = tempPlistPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, '<plist/>');
    const run = vi.fn<LaunchctlRun>(() => ({ status: 0, stderr: '' }));
    uninstallLaunchAgent({ plistPath, label: 'l', uid: 501, run });
    expect(run).toHaveBeenCalledWith(['bootout', 'gui/501/l']);
    expect(fs.existsSync(plistPath)).toBe(false);
  });

  // 【補足】bootout が失敗し、確認の launchctl print が成功（status 0 ＝まだ登録が生きている）した場合は、
  // plist を消さずに例外にすること。管理用の plist だけ消えて稼働中のエージェントが残る事態を防ぐ。
  it('keeps the plist and reports the failure when the job is still loaded', () => {
    const plistPath = tempPlistPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, '<plist/>');
    const run = vi.fn<LaunchctlRun>((args) =>
      args[0] === 'bootout'
        ? {
            status: 113,
            stderr:
              'Boot-out failed: 113: Could not find specified domain/service\n',
          }
        : { status: 0, stderr: '' },
    );
    expect(() =>
      uninstallLaunchAgent({ plistPath, label: 'l', uid: 501, run }),
    ).toThrow('launchctl bootout failed');
    expect(fs.existsSync(plistPath)).toBe(true);
  });

  // 【補足】bootout が失敗しても print も失敗（＝そもそも読み込まれていない）なら、plist を削除して正常終了すること。
  it('removes the plist when bootout fails because nothing was loaded', () => {
    const plistPath = tempPlistPath();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, '<plist/>');
    const run = vi.fn<LaunchctlRun>((args) =>
      args[0] === 'bootout'
        ? {
            status: 113,
            stderr:
              'Boot-out failed: 113: Could not find specified domain/service\n',
          }
        : { status: 3, stderr: 'Could not find service\n' },
    );
    uninstallLaunchAgent({ plistPath, label: 'l', uid: 501, run });
    expect(fs.existsSync(plistPath)).toBe(false);
  });
});
