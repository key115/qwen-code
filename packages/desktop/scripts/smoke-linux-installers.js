#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  verifyBundledNode,
  verifyBundledRipgrep,
  verifyRuntimeIntegrity,
} from './runtime-smoke-checks.js';

// 【補足】このファイルの役割: Tauri が生成した Linux インストーラー（AppImage / .deb / .rpm）を展開し、
// 中に同梱ランタイムが正しく入っているか、ライブラリ依存関係が配布先で壊れないかを検証するスモークテスト。
// 実行: `npm run smoke:linux-installers -- <bundle-root> [--require ...] [--expect-glibc X.Y]`
// （.github/workflows/desktop-release.yml の「Verify Linux installer runtimes」ステップ）。
// export された関数は scripts/test-release.js から単体テストされる。
// 処理の流れ: parseInstallerArgs → findLinuxInstallers → 各インストーラーを smokeInstaller で展開・検証。
//   - 共通: verifyExtractedRuntime（runtime-smoke-checks.js の完全性・ripgrep・Node 起動確認）
//   - AppImage: verifyAppImageClosure（同梱 .so の依存閉包とホストライブラリの重複チェック）
//   - rpm: verifyRpmDependencies（アーキテクチャ、WebKitGTK 依存、要求 glibc バージョンの上限チェック）

// AppImage's excludelist: these are supplied by the AppImage runtime or the
// host's graphics/C++ runtime. Bundling them conflicts with the host drivers
// or its glibc and C++ ABI. Keep this list in sync with the upstream file.
// https://github.com/AppImageCommunity/pkg2appimage/blob/master/excludelist
//
// 日本語
// AppImage の除外リスト（excludelist）: これらは AppImage ランタイム、またはホスト（実行先マシン）の
// グラフィックス/C++ ランタイムが提供するライブラリ。同梱するとホストのドライバーや glibc・C++ ABI と衝突する。
// このリストは上流（upstream）のファイルと同期させておくこと。
// 【補足】値は soname（共有ライブラリの互換性名、例: libc.so.6）。
const APPIMAGE_HOST_LIBRARIES = new Set([
  'ld-linux-aarch64.so.1',
  'ld-linux-x86-64.so.2',
  'ld-linux.so.2',
  'libBrokenLocale.so.1',
  'libEGL.so.1',
  'libGL.so.1',
  'libGLdispatch.so.0',
  'libGLX.so.0',
  'libICE.so.6',
  'libOpenGL.so.0',
  'libSM.so.6',
  'libX11-xcb.so.1',
  'libX11.so.6',
  'libanl.so.1',
  'libasound.so.2',
  'libc.so.6',
  'libcidn.so.1',
  'libcom_err.so.2',
  'libdl.so.2',
  'libdrm.so.2',
  'libexpat.so.1',
  'libfontconfig.so.1',
  'libfreetype.so.6',
  'libfribidi.so.0',
  'libgbm.so.1',
  'libgcc_s.so.1',
  'libglapi.so.0',
  'libgmp.so.10',
  'libgpg-error.so.0',
  'libharfbuzz.so.0',
  'libjack.so.0',
  'libm.so.6',
  'libmvec.so.1',
  'libnss_compat.so.2',
  'libnss_dns.so.2',
  'libnss_files.so.2',
  'libnss_hesiod.so.2',
  'libnss_nis.so.2',
  'libnss_nisplus.so.2',
  'libpipewire-0.3.so.0',
  'libpthread.so.0',
  'libresolv.so.2',
  'librt.so.1',
  'libstdc++.so.6',
  'libthread_db.so.1',
  'libusb-1.0.so.0',
  'libutil.so.1',
  'libuuid.so.1',
  'libwayland-client.so.0',
  'libxcb.so.1',
  'libxcb-dri2.so.0',
  'libxcb-dri3.so.0',
  'libz.so.1',
]);

// The rest of the wayland family. Upstream does not exclude these, but they
// share libwayland-client's versioning: a library built against the host's
// newer client rejects these older copies. #18486 verified that dropping all
// four renders, so the host supplies the siblings too.
//
// 日本語
// wayland 系列の残り。上流ではこれらを除外していないが、libwayland-client とバージョン管理を共有している。
// ホスト側のより新しい client に対してビルドされたライブラリは、これらの古いコピーを受け付けない。
// #18486 で 4 つすべてを除いても描画できることを確認済みなので、兄弟ライブラリもホストに提供させる。
const HOST_PROVIDED_SONAMES = new Set([
  'libwayland-cursor.so.0',
  'libwayland-egl.so.1',
  'libwayland-server.so.0',
]);

// Both closure rules below read this union: a copy in the image shadows the
// host library, and a dependency nothing supplies may come from the host.
//
// 日本語
// 下の 2 つの閉包（closure）ルールはどちらもこの和集合を参照する: イメージ内のコピーはホストのライブラリを
// 覆い隠してしまう（ので同梱禁止）、そして何も提供していない依存はホストから来てよい（ので不足扱いしない）。
// 【補足】`new Set([...a, ...b])` はスプレッド構文で 2 つの Set を展開して結合した新しい Set を作る。
const HOST_BASELINE_SONAMES = new Set([
  ...APPIMAGE_HOST_LIBRARIES,
  ...HOST_PROVIDED_SONAMES,
]);

// 【補足】bundleRoot 配下からインストーラーファイルを探し、種類ごとにちょうど 1 つ見つかることを要求する。
// 戻り値は { appImage: パス, deb: パス } のように、required で指定した種類だけをキーに持つオブジェクト。
// 0 個や 2 個以上なら only() が例外を投げる（古い成果物が混ざって別のファイルを検証してしまうのを防ぐ）。
export function findLinuxInstallers(
  bundleRoot,
  required = ['appImage', 'deb'],
) {
  const files = walkFiles(bundleRoot);
  const matchers = {
    appImage: ['AppImage', (file) => file.endsWith('.AppImage')],
    deb: ['deb', (file) => file.endsWith('.deb')],
    rpm: ['rpm', (file) => file.endsWith('.rpm')],
  };
  return Object.fromEntries(
    required.map((kind) => {
      const [label, matches] = matchers[kind];
      return [kind, only(files.filter(matches), label)];
    }),
  );
}

// 【補足】コマンドライン引数を解析する。受け付ける形式:
//   <bundle-root>（位置引数ちょうど 1 つ）、--require appImage,deb,rpm（複数指定可）、--expect-glibc 2.39
// 制約: rpm を検証するなら --expect-glibc 必須、rpm 以外では --expect-glibc を指定できない。
// 未知のオプションや不正な値は例外にする（CI 設定の誤りを黙って見逃さないため）。
export function parseInstallerArgs(argv) {
  // The default keeps the existing guarantee: an AppImage/deb leg must ship
  // both. An rpm leg ships one artifact, so it asks for exactly that.
  //
  // 日本語
  // 既定値は従来の保証を維持する: AppImage/deb のジョブ（leg）は両方を出荷しなければならない。
  // rpm のジョブは成果物を 1 つだけ出荷するので、ちょうどそれだけを要求する。
  const required = [];
  let expectGlibc = '';
  let bundleRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const argument = argv[i];
    if (argument === '--require') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new Error('--require needs a comma-separated installer list');
      }
      const names = value.split(',').map((name) => name.trim());
      if (names.some((name) => !['appImage', 'deb', 'rpm'].includes(name))) {
        throw new Error(
          `--require accepts appImage, deb, and rpm; got '${value}'`,
        );
      }
      required.push(...names);
    } else if (argument === '--expect-glibc') {
      const value = argv[++i];
      if (!value || value.startsWith('--') || !/^\d+\.\d+$/.test(value)) {
        throw new Error('--expect-glibc needs a version such as 2.43');
      }
      expectGlibc = value;
    } else if (argument.startsWith('-')) {
      throw new Error(`Unknown installer smoke option: ${argument}`);
    } else if (bundleRoot) {
      throw new Error(
        `Expected one bundle root, got '${bundleRoot}' and '${argument}'`,
      );
    } else {
      bundleRoot = argument;
    }
  }
  const selected = required.length ? required : ['appImage', 'deb'];
  if (selected.includes('rpm') && !expectGlibc) {
    throw new Error('RPM smoke checks require --expect-glibc');
  }
  if (!selected.includes('rpm') && expectGlibc) {
    throw new Error('--expect-glibc is only valid with --require rpm');
  }
  return {
    bundleRoot,
    required: selected,
    expectGlibc,
  };
}

// 【補足】展開済みツリーから runtime/qwen-code/manifest.json をちょうど 1 つ探し、そのディレクトリ（ランタイムのルート）を返す。
// パッケージ形式ごとにインストール先のパス（/usr/lib/... など）が異なるため、固定パスではなく探索している。
export function findRuntimeRoot(extractedRoot) {
  const manifests = walkFiles(extractedRoot).filter((file) =>
    file.endsWith(path.join('runtime', 'qwen-code', 'manifest.json')),
  );
  const manifest = only(manifests, 'bundled runtime manifest');
  return path.dirname(manifest);
}

// 【補足】配列の要素がちょうど 1 つであることを確認してそれを返す。そうでなければ見つかった一覧付きで例外。
function only(matches, description) {
  if (matches.length !== 1) {
    throw new Error(
      `Expected one ${description}, found ${matches.length}: ${matches.join(', ')}`,
    );
  }
  return matches[0];
}

function walkFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory() ? walkFiles(absolute) : [absolute];
  });
}

export function verifyExtractedRuntime(extractedRoot) {
  const runtimeRoot = findRuntimeRoot(extractedRoot);
  const manifest = verifyRuntimeIntegrity(runtimeRoot);
  verifyBundledRipgrep(runtimeRoot, manifest.target);
  verifyBundledNode(runtimeRoot);
}

// 【補足】AppImage の依存閉包（dependency closure）検証。AppImage は「必要なライブラリを自分で同梱し、
// それ以外はホストに頼る」形式なので、次の 2 点を確認する:
//   1. ホスト基準ライブラリ（HOST_BASELINE_SONAMES）を同梱していないこと（同梱するとホストの新しい版を覆い隠す）
//   2. 同梱された全 ELF ファイルの NEEDED（必要な共有ライブラリ）が、同梱物かホスト基準ライブラリのどちらかで満たされること
// NEEDED は `readelf -d` の出力から正規表現で抜き出す（LC_ALL=C で出力形式をロケールに依存させない）。
export function verifyAppImageClosure(extractedRoot) {
  const files = walkFiles(extractedRoot);
  const bundled = new Set(files.map((file) => path.basename(file)));
  const elfFiles = files.filter(isElf);
  if (elfFiles.length === 0) {
    throw new Error('AppImage contains no ELF files');
  }
  // A bundled copy of a host-baseline library is as fatal as a missing one:
  // the bundle dir leads LD_LIBRARY_PATH, so it shadows the host's newer copy.
  // An old libwayland-client lacks wl_fixes_interface, which breaks dlopening
  // the host's libEGL_mesa.so.0 and leaves the window gray (mesa#11316).
  //
  // 日本語
  // ホスト基準ライブラリのコピーを同梱することは、欠けているのと同じくらい致命的: 同梱ディレクトリは
  // LD_LIBRARY_PATH の先頭に来るので、ホストのより新しいコピーを覆い隠してしまう。古い libwayland-client には
  // wl_fixes_interface が無く、ホストの libEGL_mesa.so.0 の dlopen が壊れて、ウィンドウが灰色のままになる（mesa#11316）。
  const shadowed = files
    .filter((file) => HOST_BASELINE_SONAMES.has(path.basename(file)))
    .map((file) => path.relative(extractedRoot, file))
    .sort();
  if (shadowed.length > 0) {
    // Include the packaging remedy here because the extraction tree is deleted.
    // 展開ツリーは（finally で）削除されてしまうので、パッケージング時の対処法をここでメッセージに含める。
    throw new Error(
      `AppImage must not bundle host-baseline libraries: ${shadowed.join(', ')}. ` +
        'Stop linuxdeploy from copying them at packaging time, e.g. ' +
        '`linuxdeploy --exclude-library=<soname>` or an equivalent in the ' +
        'AppImage build step.',
    );
  }
  const missing = new Set();
  for (const elf of elfFiles) {
    const result = spawnSync('readelf', ['-d', elf], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    });
    if (result.error || result.status !== 0) {
      throw new Error(
        `Failed to read dynamic dependencies for ${path.relative(extractedRoot, elf)}: ${result.error?.message ?? result.stderr}`,
      );
    }
    for (const [, soname] of result.stdout.matchAll(
      /\(NEEDED\).*\[([^\]]+)\]/g,
    )) {
      if (!bundled.has(soname) && !HOST_BASELINE_SONAMES.has(soname)) {
        missing.add(soname);
      }
    }
  }
  if (missing.size > 0) {
    throw new Error(
      `AppImage dependency closure is incomplete: ${[...missing].sort().join(', ')}`,
    );
  }
}

// 【補足】ファイル先頭 4 バイトが ELF のマジックナンバー（0x7f 'E' 'L' 'F'）かどうかで、
// 実行ファイル/共有ライブラリかを判定する。読めないファイルは ELF ではない扱い。
function isElf(file) {
  try {
    const buffer = Buffer.alloc(4);
    const fd = fs.openSync(file, 'r');
    try {
      return (
        fs.readSync(fd, buffer, 0, 4, 0) === 4 &&
        buffer.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// 【補足】インストーラー 1 つを一時ディレクトリへ展開して検証する（実際にシステムへインストールはしない）。
//   - AppImage: 自身の --appimage-extract で squashfs-root/ に展開（APPIMAGE_EXTRACT_AND_RUN=1 で FUSE 不要にする）
//   - rpm: `rpm2cpio | cpio` で展開。ファイルパスは sh の位置引数 "$1" で渡し、シェル文字列に埋め込まない
//     （'smoke' は sh -c の $0 に入るダミー名）
//   - deb: dpkg-deb --extract で展開
// 検証後は成功・失敗にかかわらず finally で展開先を削除する。
function smokeInstaller(installer, type, expectGlibc = '') {
  const extractedRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), `qwen-desktop-${type}-smoke-`),
  );
  try {
    if (type === 'appimage') {
      execFileSync(installer, ['--appimage-extract'], {
        cwd: extractedRoot,
        env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' },
        stdio: 'inherit',
      });
    } else if (type === 'rpm') {
      execFileSync(
        'sh',
        [
          '-c',
          'rpm2cpio "$1" | cpio -idm --quiet',
          'smoke',
          path.resolve(installer),
        ],
        { cwd: extractedRoot, stdio: 'inherit' },
      );
    } else {
      execFileSync('dpkg-deb', ['--extract', installer, extractedRoot], {
        stdio: 'inherit',
      });
    }
    verifyExtractedRuntime(extractedRoot);
    if (type === 'rpm') verifyRpmDependencies(installer, expectGlibc);
    if (type === 'appimage') verifyAppImageClosure(extractedRoot);
  } finally {
    fs.rmSync(extractedRoot, { recursive: true, force: true });
  }
}

// 【補足】rpm パッケージのメタデータを `rpm -qp` で検査する。確認内容:
//   1. ネイティブアーキテクチャを宣言している（noarch ではない）
//   2. WebKitGTK（libwebkit2gtk-4.1.so.0）をディストリビューションのパッケージとして要求している
//   3. WebKitGTK のライブラリ自体を同梱していない
//   4. 要求する glibc の最高バージョン（glibc >= X や GLIBC_X シンボル要求の最大値）が expectGlibc 以下である
//      （= 想定した最古のディストリビューションでもインストールできる）
// run 引数はコマンド実行関数で、テスト（test-release.js）では偽の出力を返す関数に差し替える。
export function verifyRpmDependencies(
  installer,
  expectGlibc,
  run = (command, args) => execFileSync(command, args, { encoding: 'utf8' }),
) {
  const architecturals = run('rpm', ['-qp', '--qf', '%{ARCH}\n', installer])
    .trim()
    .split('\n')
    .filter(Boolean);
  if (architecturals.length === 0 || architecturals.includes('noarch')) {
    throw new Error('The Desktop rpm must declare a native architecture');
  }
  const requires = run('rpm', ['-qp', '--requires', installer])
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (
    !requires.some((entry) =>
      /^libwebkit2gtk-4\.1\.so\.0(?:\([^)]*\))*$/.test(entry),
    )
  ) {
    throw new Error(
      'The Desktop rpm must require libwebkit2gtk-4.1.so.0 from the distribution',
    );
  }
  const files = run('rpm', ['-qpl', installer])
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (files.some((file) => /(^|\/)libwebkit2gtk-4\.1\.so(?:\.|$)/.test(file))) {
    throw new Error('The Desktop rpm must not carry its own WebKitGTK library');
  }
  const glibcVersions = requires.flatMap((entry) => {
    const direct = entry.match(/^glibc\s*>=\s*(\d+\.\d+(?:\.\d+)?)/)?.[1];
    const symbol = entry.match(
      /^GLIBC_(\d+\.\d+(?:\.\d+)?)(?:\([^)]*\))*$/,
    )?.[1];
    return [direct, symbol].filter(Boolean);
  });
  const requiredFloor = glibcVersions.sort(compareVersions).at(-1);
  if (!requiredFloor) {
    throw new Error('The Desktop rpm must declare a glibc requirement');
  }
  if (compareVersions(requiredFloor, expectGlibc) > 0) {
    throw new Error(
      `Expected the Desktop rpm to require glibc no newer than ${expectGlibc}, found ${requiredFloor}`,
    );
  }
}

// 【補足】"2.9" と "2.17" のようなバージョン文字列を数値として比較する（numeric: true で "2.17" > "2.9" になる）。
function compareVersions(left, right) {
  return left.localeCompare(right, undefined, { numeric: true });
}

function main() {
  const { bundleRoot, required, expectGlibc } = parseInstallerArgs(
    process.argv.slice(2),
  );
  if (!bundleRoot) {
    throw new Error(
      'Usage: node scripts/smoke-linux-installers.js <bundle-root> [--require appImage,deb|rpm] [--expect-glibc VERSION]',
    );
  }
  const installers = findLinuxInstallers(path.resolve(bundleRoot), required);
  const kinds = {
    appimage: installers.appImage,
    deb: installers.deb,
    rpm: installers.rpm,
  };
  for (const [type, installer] of Object.entries(kinds)) {
    if (installer) smokeInstaller(installer, type, expectGlibc);
  }
}

// 【補足】直接実行されたときだけ main() を呼ぶ（Python の `if __name__ == "__main__":` に相当）。
// test-release.js から import された場合は関数定義だけが読み込まれ、main() は実行されない。
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
