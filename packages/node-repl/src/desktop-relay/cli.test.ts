/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  currentUid,
  isRelayHome,
  purgeRelayHome,
  runDesktopRelayCommand,
} from './cli.js';
import { createRecordStore } from './runtime.js';

// 【補足】このファイルの役割: cli.ts（`node-repl-mcp desktop-relay <command>` サブコマンド: install / uninstall / disconnect など）の単体テスト。
// 実際にファイルシステムと子プロセスを使い、次の安全策を確認する:
// - disconnect は記録されたプロセス識別子（process.title）が一致する場合だけそのプロセスを終了させる
// - uninstall --purge / install は「desktop-relay のランタイムディレクトリ」と判定できる場所しか消さない・使わない
// - macOS の launchd 用 uid の決定（sudo 経由の実行時）
//
// 【補足】temporary: テストで作った一時ディレクトリの一覧。afterEach で毎回すべて削除する（splice(0) で配列を空にしつつ取り出す）。
const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】一時ディレクトリを作り、指定の name を持つ package.json を置く。name が 'qwen-desktop-relay-runtime' ならランタイムディレクトリの目印になる。
function tempHome(name: string): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-relay-cli-'));
  temporary.push(home);
  fs.writeFileSync(path.join(home, 'package.json'), JSON.stringify({ name }));
  return home;
}

// 【補足】describe.skipIf: Windows ではプロセスタイトルによる識別やシグナル送信の前提が違うのでスキップする。
describe.skipIf(process.platform === 'win32')(
  'desktop-relay disconnect',
  () => {
    // 【補足】手順:
    // 1. node -e で process.title を固有の識別子にした子プロセスを起動し、'ready' 出力まで待つ
    // 2. 状態ファイルに「その pid だが識別子は別物（unrelated）」を記録して disconnect → 終了させない
    //    （process.kill(pid, 0) はシグナル 0 で生存確認だけを行い、死んでいれば例外になる）。メッセージは「一致するリレーなし」
    // 3. 識別子を正しい値に書き換えて disconnect → 子プロセスが SIGTERM で終了する
    // ループバックの HTTP リスナーが動いていなくても、状態ファイルだけで切断（権限の取り消し）できることも確認している。
    // pid は OS で再利用されるため、pid だけを信じて無関係なプロセスを殺さないための検証。
    it('revokes without a loopback listener and refuses a mismatched process identity', async () => {
      const home = tempHome('qwen-desktop-relay-runtime');
      const identity = `relay-disconnect-test-${process.pid}`;
      const child = spawn(
        process.execPath,
        [
          '-e',
          `process.title=${JSON.stringify(identity)};process.stdout.write('ready');setTimeout(()=>{},30000)`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      await once(child.stdout, 'data');
      const exited = once(child, 'exit');
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      const store = createRecordStore(home);
      const record = {
        pid: child.pid!,
        processIdentity: 'unrelated',
        origin: 'https://example.com',
        daemonUrl: 'https://example.com',
        sessionId: 'test',
        phase: 'connected' as const,
        updatedAt: '',
      };
      try {
        store.write(record);
        expect(
          await runDesktopRelayCommand(['disconnect', '--home', home]),
        ).toBe(0);
        process.kill(child.pid!, 0);
        expect(output).toHaveBeenLastCalledWith(
          'No matching live desktop relay was found.\n',
        );
        store.write({ ...record, processIdentity: identity });
        expect(
          await runDesktopRelayCommand(['disconnect', '--home', home]),
        ).toBe(0);
        await expect(exited).resolves.toEqual([null, 'SIGTERM']);
      } finally {
        child.kill('SIGTERM');
        output.mockRestore();
        await exited;
      }
    });
  },
);

describe('desktop-relay uninstall --purge', () => {
  // 【補足】ファイルシステムのルート・ホームディレクトリ・目印の無いディレクトリはランタイムディレクトリとみなさないこと（誤って丸ごと削除しないため）。
  it('recognizes only marked runtime directories outside broad roots', () => {
    expect(isRelayHome(path.parse(process.cwd()).root)).toBe(false);
    expect(isRelayHome(os.homedir())).toBe(false);
    expect(isRelayHome(tempHome('another-project'))).toBe(false);
    expect(isRelayHome(tempHome('qwen-desktop-relay-runtime'))).toBe(true);
  });

  // 【補足】目印の無いディレクトリは purge で削除しない。
  it('refuses to remove an unmarked directory', () => {
    const home = tempHome('another-project');
    expect(purgeRelayHome(home)).toBe(false);
    expect(fs.existsSync(home)).toBe(true);
  });

  // 【補足】目印のあるランタイムディレクトリは purge で削除される。
  it('removes a marked runtime directory', () => {
    const home = tempHome('qwen-desktop-relay-runtime');
    expect(purgeRelayHome(home)).toBe(true);
    expect(fs.existsSync(home)).toBe(false);
  });
});

describe('desktop-relay install safety', () => {
  // 【補足】install は launchd（macOS）前提なので process.platform を 'darwin' に偽装する（getter を spyOn で差し替え）。
  // 既存の無関係なディレクトリを --home に指定すると、何も書き込まずに終了コード 1 で拒否すること。
  it('rejects an existing unmarked directory before installing into it', async () => {
    const home = fs.mkdtempSync(
      path.join(os.tmpdir(), 'desktop-relay-existing-'),
    );
    temporary.push(home);
    const platform = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('darwin');
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await expect(
      runDesktopRelayCommand(['install', '--home', home]),
    ).resolves.toBe(1);
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('is not a desktop relay runtime directory'),
    );
    expect(fs.existsSync(path.join(home, 'package.json'))).toBe(false);

    stderr.mockRestore();
    platform.mockRestore();
  });

  // 【補足】--home の値が欠けている（次のフラグが来る）か空文字なら、使い方エラー（終了コード 2）にすること。
  it('rejects a missing or empty --home value', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await expect(
      runDesktopRelayCommand(['uninstall', '--home', '--purge']),
    ).resolves.toBe(2);
    await expect(
      runDesktopRelayCommand(['uninstall', '--home', '']),
    ).resolves.toBe(2);
    expect(stderr).toHaveBeenCalledWith(
      '--home requires a non-empty directory.\n',
    );
    stderr.mockRestore();
  });
});

// 【補足】launchd のユーザードメイン（gui/<uid>）を決めるための uid の決定ロジック。
// vi.stubEnv で環境変数を一時的に差し替え、afterEach の unstubAllEnvs で元に戻す。
describe('desktop-relay launchd domain', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】sudo で実行された場合は root ではなく、呼び出した本人（SUDO_UID）のドメインを対象にすること。
  it("targets the invoking user's gui domain under sudo", () => {
    vi.stubEnv('SUDO_UID', '501');
    expect(currentUid()).toBe(501);
  });

  // 【補足】SUDO_UID が 0（root）・負数・小数・数値でない・空なら使わず、実効 uid にフォールバックすること。
  it('falls back to the effective uid when SUDO_UID is unusable', () => {
    const effective = process.getuid?.() ?? os.userInfo().uid;
    for (const value of ['0', '-1', '501.5', 'not-a-number', '']) {
      vi.stubEnv('SUDO_UID', value);
      expect(currentUid()).toBe(effective);
    }
  });
});
