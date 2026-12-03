/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  describeChromeProfiles,
  ensureChromeNativeHost,
  installChromeNativeHost,
  NativeHostNewerError,
  nativeHostInstallHome,
  statusChromeNativeHost,
  uninstallChromeNativeHost,
} from './native-host-installer.js';
import {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_IDS,
  CHROME_NATIVE_HOST_NAME,
  CHROME_NATIVE_HOST_REVISION,
} from './bridge/protocol.js';
import { arePermissionBitsEnforced } from './test-utils/permission-bits.js';

// 【補足】このファイルの役割: src/native-host-installer.ts（Chrome の Native Messaging Host を
// macOS / Linux のユーザー環境に登録・確認・削除するインストーラー）の単体テスト。
// 実際のホームディレクトリには触れず、一時ディレクトリに偽のホーム（createFixture）と
// ブラウザーのプロファイルディレクトリ（createBrowserProfile）を作って検証する。
// 主な観点:
//   - インストール済み Host が CLI 側のファイル削除・更新から独立していること（内容ハッシュ名でコピー）
//   - 冪等性（2 回目のインストールでファイルを書き換えない）とパーミッションの修復
//   - 他者（foreign）のランチャー・マニフェストを決して上書き・削除しないこと
//   - 初回利用時の ensureChromeNativeHost() によるプロトコル版・リビジョン比較（更新・再利用・拒否）
//   - Chrome の Local State と拡張ストレージからのプロファイル名推定（describeChromeProfiles）
// 呼び出し元: scripts/native-host-setup.ts（install/status/uninstall）、src/runtime.ts（ensure/describe）。
// arePermissionBitsEnforced() は root 実行などでパーミッションが効かない環境を判定し、該当テストを skip する。

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 【補足】旧形式のランチャー。自分のマーカー行はあるが、3 行目のインストール情報（# installation {...}）が無い。
const LEGACY_LAUNCHER =
  '#!/bin/sh\n# qwen-browser-use native host\nexec /old/node /old/host.js\n';

describe('Chrome Native Host installer', () => {
  // 【補足】Host スクリプトは内容の SHA-256 名のディレクトリへコピーされるため:
  //   1. 'first' 版をインストールして起動 → 'first' を出力
  //   2. 'second' 版を再インストール → 別パスにコピーされ、元の CLI 側ファイル（ディレクトリごと）を消しても状態は ready
  //   3. 起動中の 'first' プロセスは影響を受けず応答し続け、新たに起動すると 'second' が動く
  // ことを確認する。CLI の更新や別チェックアウトの削除で、Chrome が使っている Host が壊れないための設計。
  // onTestFinished() はテスト終了時に必ず呼ばれる後始末の登録（起動した子プロセスを kill する）。
  it.skipIf(process.platform === 'win32')(
    'keeps installed and running Hosts independent of CLI files and updates',
    async () => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
      const options = {
        ...fixture,
        nodePath: process.execPath,
        platform: 'linux' as const,
      };
      const host = (version: string) =>
        `import process from 'node:process'; console.log('${version}'); process.stdin.on('data', () => console.log('${version}'));`;
      fs.writeFileSync(fixture.nativeHostPath, host('first'));
      const first = await installChromeNativeHost(options);
      const launch = (launcherPath: string) => {
        const child = spawn(launcherPath);
        onTestFinished(async () => {
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        });
        return child;
      };
      const running = launch(first.launcherPath);
      expect(String((await once(running.stdout, 'data'))[0]).trim()).toBe(
        'first',
      );
      fs.writeFileSync(fixture.nativeHostPath, host('second'));
      const second = await installChromeNativeHost(options);
      expect(second.nativeHostPath).not.toBe(first.nativeHostPath);
      fs.rmSync(path.dirname(fixture.nativeHostPath), { recursive: true });
      expect(fs.existsSync(first.nativeHostPath!)).toBe(true);
      expect((await statusChromeNativeHost(options)).ready).toBe(true);
      const oldReply = once(running.stdout, 'data');
      running.stdin.write('still alive\n');
      expect(String((await oldReply)[0]).trim()).toBe('first');
      const fresh = launch(second.launcherPath);
      expect(String((await once(fresh.stdout, 'data'))[0]).trim()).toBe(
        'second',
      );
    },
  );

  // 【補足】statusChromeNativeHost() がランチャーのインストール情報を読むだけでファイルを書き換えないことと、
  // 次の各状態を正しく報告することを確認する:
  //   - プロトコル版を 1 に書き換え → protocolVersion: 1 として報告
  //   - 旧形式ランチャー（インストール情報なし）→ ready: false、protocolVersion: null（mtime も不変）
  //   - コピー済み Host ファイルが消えた → ready: false
  it('reports legacy, missing and incompatible installation metadata without rewriting files', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    const options = { ...fixture, platform: 'linux' as const };
    const installed = await installChromeNativeHost(options);
    const launcher = fs.readFileSync(installed.launcherPath, 'utf8');
    fs.writeFileSync(
      installed.launcherPath,
      launcher.replace(
        `"protocolVersion":${CHROME_BRIDGE_PROTOCOL_VERSION}`,
        '"protocolVersion":1',
      ),
    );
    expect((await statusChromeNativeHost(options)).protocolVersion).toBe(1);
    fs.writeFileSync(installed.launcherPath, LEGACY_LAUNCHER);
    const before = fs.statSync(installed.launcherPath);
    expect(await statusChromeNativeHost(options)).toMatchObject({
      ready: false,
      protocolVersion: null,
    });
    expect(fs.statSync(installed.launcherPath).mtimeMs).toBe(before.mtimeMs);
    fs.writeFileSync(installed.launcherPath, launcher);
    fs.rmSync(installed.nativeHostPath!);
    expect((await statusChromeNativeHost(options)).ready).toBe(false);
  });

  // 【補足】ready になるには、ランチャーに実行権限があり（0600 では不可・0700 で可）、
  // ランチャーが指す Node 実行ファイルが存在することが必要であることを確認する。
  it.skipIf(process.platform === 'win32')(
    'requires an executable launcher and the installed Node interpreter',
    async () => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
      const options = { ...fixture, platform: 'linux' as const };
      const installed = await installChromeNativeHost(options);
      fs.chmodSync(installed.launcherPath, 0o600);
      expect((await statusChromeNativeHost(options)).ready).toBe(false);
      fs.chmodSync(installed.launcherPath, 0o700);
      expect((await statusChromeNativeHost(options)).ready).toBe(true);
      fs.rmSync(fixture.nodePath);
      expect((await statusChromeNativeHost(options)).ready).toBe(false);
    },
  );

  // 【補足】macOS の Chrome プロファイルがある環境でのインストール結果を検証する:
  //   - manifestPaths は候補 3 つ（Chrome / Chrome for Testing / Chromium）で、Chrome 用のパスを含む
  //   - マニフェストの内容（name、description、path=ランチャー、type=stdio、allowed_origins=許可拡張 ID 全部）
  //   - ランチャーは 0700 の /bin/sh スクリプトで、Host パスをシェル用にシングルクォートでエスケープして埋め込む
  //   - Host は hosts/<64 桁の SHA-256>/native-host.mjs にコピーされ、内容は元と同じ
  it('installs the manifest for an existing macOS Chrome profile', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
    const result = await installChromeNativeHost({
      ...fixture,
      platform: 'darwin',
    });
    expect(result.manifestPaths).toHaveLength(3);
    expect(result.manifestPaths).toContain(
      path.join(
        fixture.homeDir,
        'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.qwen.browser_use.json',
      ),
    );
    const manifest = JSON.parse(
      fs.readFileSync(result.manifestPaths[0]!, 'utf8'),
    ) as Record<string, unknown>;
    expect(manifest).toEqual({
      name: CHROME_NATIVE_HOST_NAME,
      description: 'Qwen Browser Use',
      path: result.launcherPath,
      type: 'stdio',
      allowed_origins: CHROME_EXTENSION_IDS.map(
        (id) => 'chrome-extension://' + id + '/',
      ),
    });
    if (process.platform !== 'win32') {
      expect(fs.statSync(result.launcherPath).mode & 0o777).toBe(0o700);
    }
    const launcher = fs.readFileSync(result.launcherPath, 'utf8');
    expect(launcher.startsWith('#!/bin/sh\n')).toBe(true);
    expect(launcher).toContain(
      "'" + result.nativeHostPath!.replaceAll("'", "'\\''") + "'",
    );
    expect(result.nativeHostPath).toMatch(
      /hosts[\\/][a-f0-9]{64}[\\/]native-host\.mjs$/,
    );
    expect(fs.readFileSync(result.nativeHostPath!, 'utf8')).toBe('# host');
    expect(result.protocolVersion).toBe(CHROME_BRIDGE_PROTOCOL_VERSION);
  });

  // 【補足】macOS の Chrome for Testing（自動テスト用 Chrome）のプロファイルにもマニフェストを登録することを確認する。
  it('registers the documented macOS Chrome for Testing profile', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'darwin', 'chrome-for-testing');
    const options = { ...fixture, platform: 'darwin' as const };
    await installChromeNativeHost(options);
    expect((await statusChromeNativeHost(options)).installedPaths).toContain(
      path.join(
        fixture.homeDir,
        'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/com.qwen.browser_use.json',
      ),
    );
  });

  // 【補足】ランチャーまたはマニフェストが読めない（パーミッション 0）他者のファイルに置き換わっている場合、
  // install / status / uninstall のいずれも EACCES で失敗し、そのファイルの権限も内容も変えないことを確認する。
  // 自分のものか判定できないファイルを勝手に上書き・削除しないための安全策。
  it.skipIf(!arePermissionBitsEnforced()).each(['launcher', 'manifest'])(
    'preserves an unreadable %s during install, status and uninstall',
    async (kind) => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
      const options = { ...fixture, platform: 'darwin' as const };
      const installed = await installChromeNativeHost(options);
      const target =
        kind === 'launcher'
          ? installed.launcherPath
          : installed.manifestPaths[0]!;
      fs.writeFileSync(target, 'foreign file');
      fs.chmodSync(target, 0);
      try {
        for (const operation of [
          installChromeNativeHost,
          statusChromeNativeHost,
          uninstallChromeNativeHost,
        ]) {
          await expect(operation(options)).rejects.toMatchObject({
            code: 'EACCES',
          });
          expect(fs.statSync(target).mode & 0o777).toBe(0);
        }
      } finally {
        fs.chmodSync(target, 0o600);
      }
      expect(fs.readFileSync(target, 'utf8')).toBe('foreign file');
    },
  );

  // 【補足】Linux（Chrome と Chromium のプロファイルあり）で:
  //   - 2 回目のインストールは結果が同一で、ファイルの inode・mtime も変わらない（冪等＝書き換えない）
  //   - マニフェスト候補は ~/.config 配下の google-chrome / google-chrome-for-testing / chromium の 3 つ
  //   - プロファイルの無い Chrome for Testing（候補 [1]）には書かず、installedPaths はそれ以外とランチャー
  //   - status の installedPaths もインストール結果と一致する
  it('uses the documented Linux user paths and updates idempotently', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    createBrowserProfile(fixture.homeDir, 'linux', 'chromium');
    const first = await installChromeNativeHost({
      ...fixture,
      platform: 'linux',
    });
    const files = [
      first.launcherPath,
      ...first.manifestPaths.filter((file) => fs.existsSync(file)),
    ];
    const before = files.map((file) => fs.statSync(file));
    const second = await installChromeNativeHost({
      ...fixture,
      platform: 'linux',
    });
    expect(second).toEqual(first);
    expect(files.map((file) => fs.statSync(file).ino)).toEqual(
      before.map((file) => file.ino),
    );
    expect(files.map((file) => fs.statSync(file).mtimeMs)).toEqual(
      before.map((file) => file.mtimeMs),
    );
    expect(second.manifestPaths).toEqual(
      expect.arrayContaining([
        path.join(
          fixture.homeDir,
          '.config/google-chrome/NativeMessagingHosts/com.qwen.browser_use.json',
        ),
        path.join(
          fixture.homeDir,
          '.config/google-chrome-for-testing/NativeMessagingHosts/com.qwen.browser_use.json',
        ),
        path.join(
          fixture.homeDir,
          '.config/chromium/NativeMessagingHosts/com.qwen.browser_use.json',
        ),
      ]),
    );
    expect(second.installedPaths).toEqual([
      second.manifestPaths[0],
      second.manifestPaths[2],
      second.launcherPath,
    ]);
    expect(fs.existsSync(second.manifestPaths[1]!)).toBe(false);
    const status = await statusChromeNativeHost({
      ...fixture,
      platform: 'linux',
    });
    expect(status.installedPaths).toEqual(second.installedPaths);
  });

  // 【補足】ランチャーやマニフェストが既に正しい内容なら、置き場所のディレクトリが読み取り専用（0500）でも
  // 再インストールは成功し、ファイルに一切触れない（inode・mtime・mode が不変）ことを確認する。
  // 内容が同じなら書き込まない atomicWrite の振る舞いの検証。
  it
    .skipIf(!arePermissionBitsEnforced())
    .each(['launcher', 'manifest'] as const)(
    'keeps a correct %s usable in a read-only directory',
    async (kind) => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
      const options = { ...fixture, platform: 'darwin' as const };
      const installed = await installChromeNativeHost(options);
      const target =
        kind === 'launcher'
          ? installed.launcherPath
          : installed.manifestPaths[0]!;
      const before = fs.statSync(target);
      const directory = path.dirname(target);
      fs.chmodSync(directory, 0o500);
      try {
        await expect(installChromeNativeHost(options)).resolves.toEqual(
          installed,
        );
        expect(fs.statSync(target)).toMatchObject({
          ino: before.ino,
          mtimeMs: before.mtimeMs,
          mode: before.mode,
        });
      } finally {
        fs.chmodSync(directory, 0o700);
      }
    },
  );

  // 【補足】内容が変わっていない自分のファイルでも、権限が崩れていれば再インストールで修復する
  // （ランチャー 0600 → 0700、マニフェスト 0644 → 0600）ことを確認する。
  it.skipIf(process.platform === 'win32')(
    'repairs permissions on unchanged owned files',
    async () => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
      const options = { ...fixture, platform: 'darwin' as const };
      const installed = await installChromeNativeHost(options);
      const manifest = installed.manifestPaths[0]!;
      fs.chmodSync(installed.launcherPath, 0o600);
      fs.chmodSync(manifest, 0o644);

      await installChromeNativeHost(options);

      expect(fs.statSync(installed.launcherPath).mode & 0o777).toBe(0o700);
      expect(fs.statSync(manifest).mode & 0o777).toBe(0o600);
    },
  );

  // 【補足】Node のパスが変わってランチャーの更新が必要なのにディレクトリが書き込み不可なら、
  // エラー（EACCES）を握りつぶさず呼び出し元に伝え、ランチャーは元のまま残ることを確認する。
  // 書き込み可能に戻せば、新しい Node パスでランチャーが更新される。
  it.skipIf(!arePermissionBitsEnforced())(
    'propagates a required launcher update failure and updates when writable',
    async () => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
      const options = { ...fixture, platform: 'darwin' as const };
      const installed = await installChromeNativeHost(options);
      const before = fs.readFileSync(installed.launcherPath, 'utf8');
      const updatedNode = path.join(
        path.dirname(fixture.nodePath),
        'updated-node',
      );
      fs.copyFileSync(fixture.nodePath, updatedNode);
      const updated = { ...options, nodePath: updatedNode };
      const directory = path.dirname(installed.launcherPath);
      fs.chmodSync(directory, 0o500);
      try {
        await expect(installChromeNativeHost(updated)).rejects.toMatchObject({
          code: 'EACCES',
        });
        expect(fs.readFileSync(installed.launcherPath, 'utf8')).toBe(before);
      } finally {
        fs.chmodSync(directory, 0o700);
      }

      await installChromeNativeHost(updated);

      expect(fs.readFileSync(installed.launcherPath, 'utf8')).toContain(
        "exec '" + updatedNode + "'",
      );
    },
  );

  // 【補足】アンインストール時、他者のもの（name が違う）に置き換わったマニフェストは skippedForeignPaths に入れて残し、
  // 自分のランチャーと残りのマニフェストだけを削除することを確認する。
  it('uninstalls owned files without deleting a foreign manifest', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
    const installed = await installChromeNativeHost({
      ...fixture,
      platform: 'darwin',
    });
    const foreign = installed.manifestPaths[0]!;
    fs.writeFileSync(foreign, JSON.stringify({ name: 'foreign.host' }));
    const result = await uninstallChromeNativeHost({
      ...fixture,
      platform: 'darwin',
    });
    expect(result.skippedForeignPaths).toEqual([foreign]);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(result.launcherPath)).toBe(false);
    for (const manifestPath of installed.manifestPaths.slice(1)) {
      expect(fs.existsSync(manifestPath)).toBe(false);
    }
  });

  // 【補足】インストール時、同じ場所に既に他者のマニフェストがあれば上書きせずスキップすることを確認する。
  it('does not overwrite a foreign manifest during install', async () => {
    const fixture = createFixture();
    const manifestPath = path.join(
      fixture.homeDir,
      'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.qwen.browser_use.json',
    );
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({ name: 'foreign.host' }));
    const result = await installChromeNativeHost({
      ...fixture,
      platform: 'darwin',
    });
    expect(result.skippedForeignPaths).toEqual([manifestPath]);
    expect(fs.readFileSync(manifestPath, 'utf8')).toContain('foreign.host');
  });

  // 【補足】Host 名・拡張 ID が同じでも、path が別のランチャーを指すマニフェストは自分のものとみなさず、
  // スキップすることを確認する（別の場所にインストールされた Qwen Code の登録を奪わない）。
  it('does not claim a matching host manifest for another launcher', async () => {
    const fixture = createFixture();
    const manifestPath = path.join(
      fixture.homeDir,
      'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.qwen.browser_use.json',
    );
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        name: CHROME_NATIVE_HOST_NAME,
        path: path.join(fixture.homeDir, 'other-launcher.sh'),
        type: 'stdio',
        allowed_origins: ['chrome-extension://' + CHROME_EXTENSION_ID + '/'],
      }),
    );

    const result = await installChromeNativeHost({
      ...fixture,
      platform: 'darwin',
    });

    expect(result.skippedForeignPaths).toContain(manifestPath);
  });

  it.each([
    ['naming another extension', ['c'.repeat(32)]],
    ['with no extension at all', [] as string[]],
  ])('leaves a registration %s alone', async (_label, extraIds) => {
    // 【補足】allowed_origins に許可外の拡張 ID を含む、または空のマニフェストは（ランチャーのパスが自分のものでも）
    // 他者の登録とみなし、ensureChromeNativeHost() が内容を一切変えずにスキップすることを確認する。
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
    const options = { ...fixture, platform: 'darwin' as const };
    const installed = await installChromeNativeHost(options);
    const manifestPath = installed.manifestPaths[0]!;
    const foreign = JSON.stringify({
      name: CHROME_NATIVE_HOST_NAME,
      description: 'Qwen Browser Use',
      path: installed.launcherPath,
      type: 'stdio',
      allowed_origins: extraIds.map((id) => 'chrome-extension://' + id + '/'),
    });
    fs.writeFileSync(manifestPath, foreign);

    const result = await ensureChromeNativeHost(options);

    expect(result.skippedForeignPaths).toContain(manifestPath);
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(foreign);
  });

  // 【補足】信頼する拡張 ID の一覧がドキュメントどおりの 2 つ（開発版とウェブストア版【推測】）に固定されていることを確認する。
  it('trusts exactly the documented extension ids', () => {
    // A typo or placeholder id here would widen what the Native Host accepts
    // and what Chrome may launch it for, with every other test still green.
    // ここに誤字や仮の ID が入ると、他のテストはすべて緑のまま、Native Host が受け付ける相手や
    // Chrome が Host を起動してよい拡張機能の範囲が広がってしまう。
    expect(CHROME_EXTENSION_IDS).toEqual([
      'idkijaaipeeinemigojbjkmfmabokbdk',
      'hdhmmjclhibojdddmancfgbkleahfaph',
    ]);
  });

  it.each(CHROME_EXTENSION_IDS)(
    'upgrades a registration that lists only %s',
    async (id) => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
      const options = { ...fixture, platform: 'darwin' as const };
      const installed = await installChromeNativeHost(options);
      const manifestPath = installed.manifestPaths[0]!;
      // What an install from before the other id existed left behind.
      // もう一方の ID が存在する前のインストールが残していったもの（許可 ID が 1 つだけのマニフェスト）。
      // 【補足】自分の ID の一部だけを列挙した登録は自分の古いインストールとみなし、全 ID を列挙する形に更新されること。
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          name: CHROME_NATIVE_HOST_NAME,
          description: 'Qwen Browser Use',
          path: installed.launcherPath,
          type: 'stdio',
          allowed_origins: ['chrome-extension://' + id + '/'],
        }),
      );

      const result = await ensureChromeNativeHost(options);

      expect(result.skippedForeignPaths).toEqual([]);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        allowed_origins: string[];
      };
      expect(manifest.allowed_origins).toEqual(
        CHROME_EXTENSION_IDS.map((each) => 'chrome-extension://' + each + '/'),
      );
    },
  );

  // 【補足】Host スクリプトのパスが相対パスなら拒否すること（Chrome が起動するときの作業ディレクトリは不定なため）。
  it('requires absolute executable paths', async () => {
    const fixture = createFixture();
    await expect(
      installChromeNativeHost({
        ...fixture,
        nativeHostPath: 'native-host.js',
        platform: 'linux',
      }),
    ).rejects.toThrow('must be absolute');
  });

  // 【補足】Node のパスが相対（'node'）なら拒否し、~/.qwen を作成するなどの書き込みも一切行わないこと。
  it('requires an absolute Node path', async () => {
    const fixture = createFixture();
    await expect(
      installChromeNativeHost({
        ...fixture,
        nodePath: 'node',
        platform: 'linux',
      }),
    ).rejects.toThrow('must be absolute');
    expect(fs.existsSync(path.join(fixture.homeDir, '.qwen'))).toBe(false);
  });

  // 【補足】Host スクリプトが存在しなければ ENOENT で失敗し、~/.qwen もマニフェスト用ディレクトリも作らないこと
  // （中途半端なインストール状態を残さない）。
  it('rejects a missing Native Host before writing anything', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    await expect(
      installChromeNativeHost({
        ...fixture,
        nativeHostPath: path.join(fixture.homeDir, 'missing/native-host.js'),
        platform: 'linux',
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(path.join(fixture.homeDir, '.qwen'))).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          fixture.homeDir,
          '.config/google-chrome/NativeMessagingHosts',
        ),
      ),
    ).toBe(false);
  });

  // 【補足】未対応プラットフォーム（win32）では、macOS と Linux のみ対応である旨のエラーで拒否し、ホームディレクトリすら作らないこと。
  it('refuses unsupported platforms without writing anything', async () => {
    const fixture = createFixture();
    await expect(
      installChromeNativeHost({ ...fixture, platform: 'win32' }),
    ).rejects.toThrow(
      'Automatic Native Messaging installation supports macOS and Linux',
    );
    expect(fs.existsSync(fixture.homeDir)).toBe(false);
  });

  // 【補足】ランチャーの位置（~/.qwen/browser-use/host.sh）に自分のマーカーが無い他者のスクリプトがある場合:
  //   - install は置き換えを拒否するエラーになり、マニフェスト用ディレクトリも作らない
  //   - status は installedPaths が空、skippedForeignPaths にそのランチャーを報告する
  //   - uninstall もそのランチャーを削除せずスキップする
  it('refuses to replace a foreign launcher and skips it afterwards', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
    const options = { ...fixture, platform: 'darwin' as const };
    const launcherPath = path.join(
      fixture.homeDir,
      '.qwen/browser-use/host.sh',
    );
    // A different program's launcher: a shell script without the owned marker.
    // 別のプログラムのランチャー: 所有マーカーの無いシェルスクリプト。
    const foreign = '#!/bin/sh\nexec /other/tool "$@"\n';
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.writeFileSync(launcherPath, foreign, { mode: 0o755 });
    const manifestDirectory = path.join(
      fixture.homeDir,
      'Library/Application Support/Google/Chrome/NativeMessagingHosts',
    );

    await expect(installChromeNativeHost(options)).rejects.toThrow(
      'Refusing to replace a foreign Native Host launcher: ' + launcherPath,
    );
    expect(fs.readFileSync(launcherPath, 'utf8')).toBe(foreign);
    expect(fs.existsSync(manifestDirectory)).toBe(false);

    const status = await statusChromeNativeHost(options);
    expect(status.installedPaths).toEqual([]);
    expect(status.skippedForeignPaths).toEqual([launcherPath]);

    const uninstalled = await uninstallChromeNativeHost(options);
    expect(uninstalled.skippedForeignPaths).toEqual([launcherPath]);
    expect(fs.readFileSync(launcherPath, 'utf8')).toBe(foreign);
  });

  // 【補足】アンインストールで、インストールした全ファイル（マニフェスト 2 つ + ランチャー）と
  // コピー済み Host のディレクトリが削除され、status の installedPaths も空になることを確認する。
  it('removes every owned manifest on uninstall', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    createBrowserProfile(fixture.homeDir, 'linux', 'chromium');
    const options = { ...fixture, platform: 'linux' as const };
    const installed = await installChromeNativeHost(options);
    expect(installed.installedPaths).toHaveLength(3);
    for (const file of installed.installedPaths) {
      expect(fs.existsSync(file)).toBe(true);
    }

    const result = await uninstallChromeNativeHost(options);

    expect(result.skippedForeignPaths).toEqual([]);
    for (const file of installed.installedPaths) {
      expect(fs.existsSync(file)).toBe(false);
    }
    expect((await statusChromeNativeHost(options)).installedPaths).toEqual([]);
    expect(fs.existsSync(path.dirname(installed.nativeHostPath!))).toBe(false);
  });

  // 【補足】Host の内容を変えて 2 回インストールすると hosts/ 配下にハッシュ違いのコピーが 2 つ残るが、
  // アンインストールでは hosts ディレクトリごと（古いコピーも含めて）削除されることを確認する。
  it('removes every installed Host copy on uninstall', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    const options = { ...fixture, platform: 'linux' as const };
    const first = await installChromeNativeHost(options);
    fs.appendFileSync(fixture.nativeHostPath, '\n// a later build\n');
    const second = await installChromeNativeHost(options);
    expect(second.nativeHostPath).not.toBe(first.nativeHostPath);
    const store = path.join(path.dirname(first.launcherPath), 'hosts');
    expect(fs.readdirSync(store)).toHaveLength(2);

    await uninstallChromeNativeHost(options);

    expect(fs.existsSync(store)).toBe(false);
  });

  // 【補足】アンインストール時、同じ Host 名でも別のランチャーを指すマニフェストは削除せず残し、自分のランチャーは削除することを確認する。
  it('keeps a same-name manifest for another launcher on uninstall', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
    const options = { ...fixture, platform: 'darwin' as const };
    const installed = await installChromeNativeHost(options);
    const manifestPath = installed.manifestPaths[0]!;
    const other = JSON.stringify({
      name: CHROME_NATIVE_HOST_NAME,
      description: 'Qwen Browser Use',
      path: path.join(fixture.homeDir, 'other-launcher.sh'),
      type: 'stdio',
      allowed_origins: ['chrome-extension://' + CHROME_EXTENSION_ID + '/'],
    });
    fs.writeFileSync(manifestPath, other);

    const result = await uninstallChromeNativeHost(options);

    expect(result.skippedForeignPaths).toEqual([manifestPath]);
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(other);
    expect(fs.existsSync(installed.launcherPath)).toBe(false);
  });

  // 【補足】Node のパス（空白入り）や Host のパス（アポストロフィ ' 入り）をシェル用に正しくクォートして
  // ランチャーに書き込むことを確認する。Node の代わりに「引数を 1 行ずつ出力するだけのスクリプト」を置き、
  // ランチャーを実際に実行して、Host パスと追加引数（--stdio）が分割・破損せずに渡ることを検証する。
  // クォートを誤ると、パス次第で任意コマンドが実行されるシェルインジェクションにもなりうる。
  it.skipIf(process.platform === 'win32')(
    'quotes the interpreter and an apostrophe-bearing host path in the launcher',
    async () => {
      const fixture = createFixture();
      createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
      const nativeHostPath = path.join(
        path.dirname(fixture.nativeHostPath),
        "it's here/native-host.js",
      );
      fs.mkdirSync(path.dirname(nativeHostPath), { recursive: true });
      fs.writeFileSync(nativeHostPath, '# host');
      // A stand-in interpreter that echoes its operands one per line.
      // 受け取った引数を 1 行に 1 つずつ出力する、代役のインタープリター。
      fs.writeFileSync(fixture.nodePath, '#!/bin/sh\nprintf "%s\\n" "$@"\n', {
        mode: 0o755,
      });

      const installed = await installChromeNativeHost({
        ...fixture,
        nativeHostPath,
        platform: 'linux',
      });

      const launcher = fs.readFileSync(installed.launcherPath, 'utf8');
      expect(launcher).toContain(
        "exec '" +
          fixture.nodePath +
          "' '" +
          installed.nativeHostPath!.replace("'", "'\\''") +
          '\' "$@"',
      );
      const output = execFileSync(installed.launcherPath, ['--stdio'], {
        encoding: 'utf8',
      });
      expect(output.split('\n')).toEqual([
        installed.nativeHostPath,
        '--stdio',
        '',
      ]);
    },
  );
});

// 【補足】初回利用時の自動セットアップ ensureChromeNativeHost()（src/runtime.ts から呼ばれる）の判定を検証する。
// 既存の Host を「新規インストール（installed）」「そのまま再利用（reused）」「拒否（NativeHostNewerError）」のどれにするか。
describe('first-use Native Host setup', () => {
  // 【補足】1 回目はインストール（installed）。その後、別チェックアウトの同プロトコル版 Host が現れても
  // 2 回目は再利用（reused）してランチャーを向け直さず、新しく現れたブラウザー（Chromium）にはマニフェストを追加することを確認する。
  // 複数のチェックアウトの CLI が交互に Host を置き換え合うのを防ぐため。
  it('installs once, then reuses a same-protocol Host without repointing it', async () => {
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    const options = { ...fixture, platform: 'linux' as const };

    const first = await ensureChromeNativeHost(options);
    expect(first).toMatchObject({ action: 'installed', ready: true });
    const launcher = fs.readFileSync(first.launcherPath, 'utf8');

    // Another checkout of the same protocol bundles a different Host build,
    // and a second browser appeared since.
    // 同じプロトコルの別チェックアウトが異なる Host ビルドを同梱しており、さらにその後 2 つ目のブラウザーが現れた。
    fs.writeFileSync(fixture.nativeHostPath, '# another checkout');
    const chromium = path.join(
      createBrowserProfile(fixture.homeDir, 'linux', 'chromium'),
      'NativeMessagingHosts',
      CHROME_NATIVE_HOST_NAME + '.json',
    );
    const second = await ensureChromeNativeHost(options);
    expect(second).toMatchObject({
      action: 'reused',
      ready: true,
      nativeHostPath: first.nativeHostPath,
    });
    expect(second.installedPaths).toContain(chromium);
    expect(fs.readFileSync(first.launcherPath, 'utf8')).toBe(launcher);
  });

  // 【補足】ランチャーに埋め込まれたインストール情報 JSON の protocolVersion / revision を delta だけずらす
  // 文字列置換関数を返すヘルパー（既存インストールが古い／新しい状況を作るため）。
  const bump = (field: 'protocolVersion' | 'revision', delta: number) => {
    const current =
      field === 'revision'
        ? CHROME_NATIVE_HOST_REVISION
        : CHROME_BRIDGE_PROTOCOL_VERSION;
    return (launcher: string) =>
      launcher.replace(
        `"${field}":${current}`,
        `"${field}":${current + delta}`,
      );
  };
  it.each([
    ['upgrades an older protocol', bump('protocolVersion', -1), 'installed'],
    ['upgrades a lower Host revision', bump('revision', -1), 'installed'],
    [
      'upgrades a launcher without an installation record',
      () => LEGACY_LAUNCHER,
      'installed',
    ],
    ['reuses a higher Host revision', bump('revision', 1), 'reused'],
    [
      'never downgrades a newer protocol',
      bump('protocolVersion', 1),
      'refused',
    ],
  ] as const)('%s', async (_label, edit, outcome) => {
    // 【補足】既存のランチャーを書き換えたうえで ensureChromeNativeHost() を呼び、期待どおりの結果になることを確認する:
    //   - プロトコルが古い／リビジョンが低い／インストール情報が無い → installed（ランチャーが書き直される）
    //   - リビジョンが高い → reused（ランチャーはそのまま）
    //   - プロトコルが新しい → NativeHostNewerError（「Qwen Code を更新して」）で拒否し、ダウングレードしない
    // 最後の expect は「installed のときだけランチャーが書き換わった」ことを検証している。
    const fixture = createFixture();
    createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    const options = { ...fixture, platform: 'linux' as const };
    const installed = await installChromeNativeHost(options);
    const launcher = fs.readFileSync(installed.launcherPath, 'utf8');
    const edited = edit(launcher);
    expect(edited).not.toBe(launcher);
    fs.writeFileSync(installed.launcherPath, edited);

    const result = await ensureChromeNativeHost(options).catch(
      (error: unknown) => error,
    );

    if (outcome === 'refused') {
      expect(result).toBeInstanceOf(NativeHostNewerError);
      expect(result).toMatchObject({
        installedProtocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION + 1,
        message: expect.stringContaining('Update Qwen Code'),
      });
    } else {
      expect(result).toMatchObject({
        action: outcome,
        ready: true,
        protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
      });
    }
    expect(fs.readFileSync(installed.launcherPath, 'utf8') === edited).toBe(
      outcome !== 'installed',
    );
  });

  // 【補足】旧プロトコル 2 の Qwen Code は、別名の Host（com.qwen.browser）と別パスのランチャー（native-host.sh）を
  // 初回利用のたびに書き直す。現行版の登録（別名・host.sh）はそれと衝突せず、旧版が登録を向け直しても
  // 現行の status は ready のまま・ランチャーも不変で、ensure も reused になる（旧版の登録には触らない）ことを確認する。
  it('is unaffected by the protocol 2 registration older Qwen Code rewrites', async () => {
    const fixture = createFixture();
    const browserRoot = createBrowserProfile(
      fixture.homeDir,
      'linux',
      'chrome',
    );
    const options = { ...fixture, platform: 'linux' as const };
    // What a protocol 2 CLI writes on every first use.
    // プロトコル 2 の CLI が初回利用のたびに書き込むもの。
    const legacyLauncher = path.join(
      fixture.homeDir,
      '.qwen/browser-use/native-host.sh',
    );
    const legacyManifest = path.join(
      browserRoot,
      'NativeMessagingHosts',
      'com.qwen.browser.json',
    );
    const writeLegacy = (host: string) => {
      fs.mkdirSync(path.dirname(legacyLauncher), { recursive: true });
      fs.writeFileSync(
        legacyLauncher,
        `#!/bin/sh\n# qwen-browser-use native host\nexec /old/node ${host} "$@"\n`,
        { mode: 0o700 },
      );
      fs.mkdirSync(path.dirname(legacyManifest), { recursive: true });
      fs.writeFileSync(
        legacyManifest,
        JSON.stringify({
          name: 'com.qwen.browser',
          description: 'Qwen Browser Use',
          path: legacyLauncher,
          type: 'stdio',
          allowed_origins: [`chrome-extension://${CHROME_EXTENSION_ID}/`],
        }),
      );
    };
    writeLegacy('/old/checkout-a/native-host.js');

    const installed = await ensureChromeNativeHost(options);
    expect(CHROME_NATIVE_HOST_NAME).not.toBe('com.qwen.browser');
    expect(installed.launcherPath).not.toBe(legacyLauncher);
    expect(installed.installedPaths).not.toContain(legacyManifest);
    const launcher = fs.readFileSync(installed.launcherPath, 'utf8');

    // An older CLI runs again and repoints its own registration.
    // 古い CLI が再び実行され、自分の登録を向け直す。
    writeLegacy('/old/checkout-b/native-host.js');

    await expect(statusChromeNativeHost(options)).resolves.toMatchObject({
      ready: true,
      protocolVersion: CHROME_BRIDGE_PROTOCOL_VERSION,
      skippedForeignPaths: [],
    });
    expect(fs.readFileSync(installed.launcherPath, 'utf8')).toBe(launcher);
    await expect(ensureChromeNativeHost(options)).resolves.toMatchObject({
      action: 'reused',
    });
    expect(fs.readFileSync(legacyLauncher, 'utf8')).toContain('checkout-b');
  });
});

// 【補足】describeChromeProfiles()（拡張のインスタンス ID → 「ブラウザー名 · プロファイル名」と最後に使用したか）の検証。
describe('Chrome profile descriptions', () => {
  // 【補足】プロファイルの拡張ストレージ（Local Extension Settings/<拡張 ID>）に、拡張が chrome.storage.local へ
  // 保存した browserUseInstanceId を模した LevelDB 風のファイル（.log / .ldb）を作る。
  // LevelDB は短い文字列をそのまま書き込むので、先頭のダミーバイトの後に生の文字列を置けば実装の単純検索に一致する。
  // storedId が undefined ならディレクトリだけ作る。
  function seedProfile(
    browserRoot: string,
    directory: string,
    storedId: string | undefined,
    file = '000003.log',
  ) {
    const storage = path.join(
      browserRoot,
      directory,
      'Local Extension Settings',
      CHROME_EXTENSION_ID,
    );
    fs.mkdirSync(storage, { recursive: true });
    if (storedId !== undefined)
      fs.writeFileSync(
        path.join(storage, file),
        Buffer.concat([
          Buffer.from([1, 0, 0, 0, 0x1a]),
          Buffer.from('browserUseInstanceId"' + storedId + '"'),
        ]),
      );
  }

  // 【補足】Chrome と Chromium の Local State（profile.info_cache と last_used）から名前を付けることを確認する:
  //   - 名前があれば「Chrome · Work」、空ならディレクトリ名（「Chrome · Profile 1」）を使う
  //   - last_used に一致するプロファイルだけ lastUsed: true（ブラウザーごとに判定）
  //   - .log でも .ldb でも ID を見つけられ、どこにも無い ID（id-unknown）は結果から省く
  it('names profiles from Local State and marks the last used one', async () => {
    const fixture = createFixture();
    const chrome = createBrowserProfile(fixture.homeDir, 'linux', 'chrome');
    const chromium = createBrowserProfile(fixture.homeDir, 'linux', 'chromium');
    fs.writeFileSync(
      path.join(chrome, 'Local State'),
      JSON.stringify({
        profile: {
          last_used: 'Profile 1',
          info_cache: { Default: { name: 'Work' }, 'Profile 1': { name: '' } },
        },
      }),
    );
    fs.writeFileSync(
      path.join(chromium, 'Local State'),
      JSON.stringify({
        profile: {
          last_used: 'Default',
          info_cache: { Default: { name: 'Lab' } },
        },
      }),
    );
    seedProfile(chrome, 'Default', 'id-work');
    seedProfile(chrome, 'Profile 1', 'id-personal', '000005.ldb');
    seedProfile(chromium, 'Default', 'id-lab');

    const described = await describeChromeProfiles(
      { homeDir: fixture.homeDir, platform: 'linux' },
      ['id-work', 'id-personal', 'id-lab', 'id-unknown'],
    );

    expect(Object.fromEntries(described)).toEqual({
      'id-work': { name: 'Chrome · Work', lastUsed: false },
      'id-personal': { name: 'Chrome · Profile 1', lastUsed: true },
      'id-lab': { name: 'Chromium · Lab', lastUsed: true },
    });
  });

  // 【補足】Local State が無ければ ID が保存されていても何も返さず、Local State があっても
  // 該当 ID が拡張ストレージに無ければ何も返さない（空の Map）ことを確認する。
  it('describes nothing without Local State or extension storage', async () => {
    const fixture = createFixture();
    const chrome = createBrowserProfile(fixture.homeDir, 'darwin', 'chrome');
    seedProfile(chrome, 'Default', 'id-a');
    await expect(
      describeChromeProfiles({ homeDir: fixture.homeDir, platform: 'darwin' }, [
        'id-a',
      ]),
    ).resolves.toEqual(new Map());
    fs.writeFileSync(
      path.join(chrome, 'Local State'),
      JSON.stringify({ profile: { info_cache: { Default: { name: 'A' } } } }),
    );
    await expect(
      describeChromeProfiles({ homeDir: fixture.homeDir, platform: 'darwin' }, [
        'id-b',
      ]),
    ).resolves.toEqual(new Map());
  });
});

// 【補足】インストール先ホームの決定（環境変数 QWEN_BROWSER_USE_INSTALL_HOME 優先、空白だけなら未設定扱い、
// 未設定なら OS のホームディレクトリ）を検証する。
describe('nativeHostInstallHome', () => {
  it('resolves a configured install home', () => {
    expect(
      nativeHostInstallHome({ QWEN_BROWSER_USE_INSTALL_HOME: '/custom/home' }),
    ).toBe(path.resolve('/custom/home'));
  });

  it.each(['', '   '])(
    'treats a blank QWEN_BROWSER_USE_INSTALL_HOME (%j) as unset',
    (value) => {
      expect(
        nativeHostInstallHome({ QWEN_BROWSER_USE_INSTALL_HOME: value }),
      ).toBe(path.resolve(os.homedir()));
    },
  );

  it('falls back to the home directory when unset', () => {
    expect(nativeHostInstallHome({})).toBe(path.resolve(os.homedir()));
  });
});

// 【補足】一時ディレクトリにテスト用の環境を作る。わざと空白やアポストロフィを含むパス
// （"user's home"、"extension with spaces"、"node with spaces"）にして、シェルのクォート処理を常に試す。
// homeDir はまだ作成しない（何も書き込まないことの検証に使う）。nodePath は何もせず終了する偽の Node。
function createFixture(): {
  homeDir: string;
  nativeHostPath: string;
  nodePath: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qbu-install-'));
  roots.push(root);
  const homeDir = path.join(root, "user's home");
  const nativeHostPath = path.join(
    root,
    'extension with spaces/native-host.js',
  );
  fs.mkdirSync(path.dirname(nativeHostPath), { recursive: true });
  fs.writeFileSync(nativeHostPath, '# host');
  const nodePath = path.join(root, 'node with spaces');
  fs.writeFileSync(nodePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return { homeDir, nativeHostPath, nodePath };
}

// 【補足】指定ブラウザーのユーザーデータディレクトリ（macOS は ~/Library/Application Support/...、
// Linux は ~/.config/...）を作り、そのパスを返す。インストーラーは、このディレクトリが存在するブラウザーにだけ
// マニフェストを書く（未インストールのブラウザーには書かない）。
function createBrowserProfile(
  homeDir: string,
  platform: 'darwin' | 'linux',
  browser: 'chrome' | 'chrome-for-testing' | 'chromium',
): string {
  const roots =
    platform === 'darwin'
      ? {
          chrome: 'Library/Application Support/Google/Chrome',
          'chrome-for-testing':
            'Library/Application Support/Google/Chrome for Testing',
          chromium: 'Library/Application Support/Chromium',
        }
      : {
          chrome: '.config/google-chrome',
          'chrome-for-testing': '.config/google-chrome-for-testing',
          chromium: '.config/chromium',
        };
  const root = path.join(homeDir, roots[browser]);
  fs.mkdirSync(root, { recursive: true });
  return root;
}
