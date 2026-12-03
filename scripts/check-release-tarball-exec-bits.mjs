#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Release gate for the exec bits of spawned vendored binaries in the
 * published CLI tarball (#12668).
 *
 * From 0.24.4 on the release published the generated CLI with `pnpm publish`,
 * whose packer writes 0755 for the entries named in the manifest's `bin` map
 * and 0644 for every other entry — so every vendored binary shipped without
 * an exec bit and a fresh install could not spawn it. `npm pack` keeps the
 * working-tree mode. This gate packs the prepared CLI with the same packer
 * the publish step uses and reads the modes recorded in the archive (no
 * extraction, so the umask cannot mask them), failing when any spawned
 * vendored binary lacks all three exec bits: a root-owned
 * `sudo npm install -g` is only executable by others with 0111 set, and the
 * runtime heals cannot chmod such an install.
 *
 * Usage: node scripts/check-release-tarball-exec-bits.mjs [package-dir]
 * Exit 0 = every spawned vendored binary keeps 0111; exit 1 = one does not,
 * or the gate could not measure (a Windows host, an unreadable directory, no
 * tarball, or no spawned vendored binaries). It never passes vacuously.
 *
 * 日本語
 * 公開される CLI の tarball（npm パッケージの .tgz）に同梱され、実行時に子プロセスとして
 * 起動される vendored バイナリ（同梱の外部実行ファイル）の実行ビット（exec bit）を検査する
 * リリースゲート（#12668）。
 *
 * 0.24.4 以降、リリースは生成した CLI を `pnpm publish` で公開していた。その packer は
 * マニフェストの `bin` に挙げたエントリだけを 0755、それ以外のすべてのエントリを 0644 で書き込む。
 * そのため vendored バイナリはすべて実行ビットなしで出荷され、新規インストールでは起動できなかった。
 * `npm pack` は作業ツリー上のモードを保持する。このゲートは、準備済みの CLI を公開ステップと
 * 同じ packer で pack し、アーカイブに記録されたモードを読む（展開しないので umask にモードを
 * 隠されることがない）。起動対象の vendored バイナリのどれかが 3 つの実行ビットをすべて
 * 持っていなければ失敗する: root 所有の `sudo npm install -g` では 0111 が立っていないと
 * 他ユーザーから実行できず、実行時の自己修復（chmod）もそのようなインストールには chmod できないため。
 *
 * 使い方: node scripts/check-release-tarball-exec-bits.mjs [package-dir]
 * 終了コード 0 = 起動対象の vendored バイナリすべてが 0111 を保持。終了コード 1 = 保持していないものが
 * ある、またはゲートが測定できなかった（Windows ホスト、読めないディレクトリ、tarball がない、
 * 起動対象の vendored バイナリがない）。対象ゼロで「何も検査せずに合格」することは決してない。
 *
 * 【補足】.github/workflows/release.yml のリリース手順（.github/scripts/run-release-step.sh 経由）で
 * dist/ に対して実行される。checkReleaseTarballExecBits() は export されており
 * scripts/tests/release-workflow.test.js 等から参照される。
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Vendored binaries the CLI spawns directly, one expected entry per platform
// directory. Platform membership comes from the directory name alone: a
// platform directory whose binary is missing is itself a broken package and
// must fail the gate, never shrink the expected set. `rg.exe` is a 0644
// Windows binary by design, so `-win32` platforms are excluded;
// `landlock-run/src` is a source directory, not a platform, and is excluded
// by name. Any future vendored binary spawned the same way belongs here —
// its runtime heal shares the ripgrep heal's limit of being unable to chmod
// a root-owned or read-only install (#12668).
//
// 日本語
// CLI が直接起動する vendored バイナリ。プラットフォームのディレクトリごとに 1 エントリを期待する。
// どのプラットフォームが対象かはディレクトリ名だけで決める: バイナリが欠けたプラットフォーム
// ディレクトリはそれ自体が壊れたパッケージなので、期待集合を縮めるのではなくゲートを失敗させる。
// `rg.exe` は設計上 0644 の Windows バイナリなので `-win32` のプラットフォームは除外する。
// `landlock-run/src` はプラットフォームではなくソースディレクトリなので名前で除外する。
// 同じ方法で起動される vendored バイナリを将来追加したら、ここに加えること — その実行時の
// 自己修復は ripgrep の修復と同じく、root 所有や読み取り専用のインストールを chmod できないという限界を持つため。
// 【補足】root はパッケージ内のディレクトリ、leaf は各プラットフォームディレクトリ内のファイル名、
// skip は除外するディレクトリ名の判定関数。例: vendor/ripgrep/x64-linux/rg が期待エントリになる。
const SPAWNED_VENDORED_BINARIES = [
  {
    root: ['vendor', 'ripgrep'],
    leaf: 'rg',
    skip: (platform) => platform.endsWith('-win32'),
  },
  {
    root: ['vendor', 'landlock-run'],
    leaf: 'qwen-landlock-run',
    skip: (platform) => platform === 'src',
  },
];

// read/write/exec bit values for owner, group and other, in tar order.
// 日本語: 所有者・グループ・その他それぞれの読み/書き/実行ビットの値（tar 表示の並び順）。
const MODE_CLASSES = [
  [0o400, 0o200, 0o100],
  [0o40, 0o20, 0o10],
  [0o4, 0o2, 0o1],
];

/**
 * Converts a tar listing's symbolic mode (`-rwxr-xr-x`) to its permission
 * bits, so the assertion reads the record instead of the extracted file.
 *
 * 日本語
 * tar の一覧表示に出る記号表記のモード（`-rwxr-xr-x`）をパーミッションビットに変換する。
 * これにより、展開後のファイルではなくアーカイブ内の記録そのものを検査できる。
 * 【補足】例: `-rwxr-xr-x` → 0o755、`-rw-r--r--` → 0o644。先頭 1 文字はファイル種別。
 */
function symbolicModeToOctal(mode) {
  if (!/^[-bcdlps][rwxstST-]{9}$/.test(mode)) {
    throw new Error(`unparsable tar entry mode: ${mode}`);
  }
  let bits = 0;
  for (let index = 0; index < MODE_CLASSES.length; index += 1) {
    const [read, write, exec] = MODE_CLASSES[index];
    const triplet = mode.slice(1 + index * 3, 4 + index * 3);
    if (triplet[0] === 'r') bits |= read;
    if (triplet[1] === 'w') bits |= write;
    // A lowercase `s`/`t` sets a special bit that also carries the class's
    // exec bit; the uppercase `S`/`T` forms leave it unset.
    // 日本語: 小文字の `s`/`t` は特殊ビット（setuid/setgid/sticky）と同時にそのクラスの実行ビットも
    // 立っていることを表し、大文字の `S`/`T` は実行ビットが立っていないことを表す。
    if ('xst'.includes(triplet[2])) bits |= exec;
  }
  return bits;
}

// 【補足】`tar -tvzf` の出力 1 行（例: `-rwxr-xr-x user/group 1234 2026-01-01 00:00 package/vendor/ripgrep/x64-linux/rg`）
// から、先頭 10 文字のモードと最後の列のパスを取り出す。先頭が `-` の行（通常ファイル）だけを対象にする。
/** Maps every regular-file entry in the archive to its recorded mode. */
function listTarEntryModes(tarball) {
  const listing = spawnSync('tar', ['-tvzf', tarball], { encoding: 'utf8' });
  if (listing.status !== 0) {
    throw new Error(
      `tar -tvzf ${tarball} failed: ${String(listing.stderr ?? '').trim()}`,
    );
  }
  const entries = new Map();
  for (const line of listing.stdout.split('\n')) {
    if (line[0] !== '-') continue;
    const name = line.trim().split(/\s+/).pop();
    if (name !== undefined) {
      entries.set(name, symbolicModeToOctal(line.slice(0, 10)));
    }
  }
  return entries;
}

/**
 * Packs `packageDir` the way the release publishes it and asserts every
 * spawned vendored binary entry keeps 0111. Throws with a per-entry report
 * otherwise.
 *
 * 日本語
 * `packageDir` をリリースが公開するのと同じ方法で pack し、起動対象の vendored バイナリの
 * 各エントリが 0111 を保持していることを検査する。そうでなければエントリごとの報告付きで例外を投げる。
 * 【補足】処理手順:
 * 1. Windows なら tar のモードを読めないので即エラー。
 * 2. ディスク上のディレクトリから期待エントリ一覧を作る（expectedSpawnedEntries）。
 * 3. 一時ディレクトリに npm pack し、tarball 内のモードを一覧化する。
 * 4. 期待エントリが無い／実行ビットが欠けている場合を problems に集めて例外にする。
 * 一時ディレクトリは finally で必ず削除する。
 */
export function checkReleaseTarballExecBits(packageDir = 'dist') {
  if (process.platform === 'win32') {
    throw new Error(
      'the release tarball exec-bit gate cannot read POSIX tar entry modes on Windows',
    );
  }
  const expected = expectedSpawnedEntries(packageDir);
  const destination = mkdtempSync(join(tmpdir(), 'release-tarball-exec-bits-'));
  try {
    const tarball = pack(packageDir, destination);
    const actual = listTarEntryModes(tarball);
    const problems = [];
    for (const name of expected) {
      const mode = actual.get(name);
      if (mode === undefined) {
        problems.push(`${name}: missing from the packed tarball`);
      } else if ((mode & 0o111) !== 0o111) {
        problems.push(`${name}: ${octal(mode)} lacks an exec bit`);
      }
    }
    if (problems.length > 0) {
      throw new Error(
        [
          `the CLI tarball ships a spawned vendored binary without all exec bits (${packageDir})`,
          ...problems.map((problem) => `  ${problem}`),
        ].join('\n'),
      );
    }
    return {
      tarball,
      entries: expected.map((name) => [name, actual.get(name)]),
    };
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
}

// 【補足】tarball 内で存在すべきパス（`package/vendor/<種類>/<プラットフォーム>/<バイナリ名>`）の一覧を作る。
// npm pack の tarball では全ファイルが `package/` 接頭辞の下に入るため、それに合わせている。
function expectedSpawnedEntries(packageDir) {
  const expected = [];
  for (const spec of SPAWNED_VENDORED_BINARIES) {
    const root = join(packageDir, ...spec.root);
    let platforms;
    try {
      platforms = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      throw new Error(
        `cannot read ${root}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const platform of platforms) {
      if (!platform.isDirectory() || spec.skip(platform.name)) continue;
      expected.push(
        `package/${spec.root.join('/')}/${platform.name}/${spec.leaf}`,
      );
    }
  }
  if (expected.length === 0) {
    throw new Error(
      `no spawned vendored executables under ${join(packageDir, 'vendor')}; the gate refuses to pass vacuously`,
    );
  }
  expected.sort();
  return expected;
}

// 【補足】packageDir で `npm pack` を実行し、生成された .tgz のパスを返す（ちょうど 1 個であることを確認）。
function pack(packageDir, destination) {
  const packed = spawnSync('npm', ['pack', '--pack-destination', destination], {
    cwd: packageDir,
    encoding: 'utf8',
  });
  if (packed.status !== 0) {
    throw new Error(
      `npm pack failed in ${packageDir}: ${String(packed.stderr ?? '').trim()}`,
    );
  }
  const tarballs = readdirSync(destination).filter((name) =>
    name.endsWith('.tgz'),
  );
  if (tarballs.length !== 1) {
    throw new Error(
      `npm pack in ${packageDir} produced ${tarballs.length} tarballs; expected one`,
    );
  }
  return join(destination, tarballs[0]);
}

function octal(bits) {
  return `0${bits.toString(8).padStart(3, '0')}`;
}

// 【補足】CLI エントリポイント。失敗時は 1 行目を GitHub Actions の `::error::` 注釈として標準出力に、
// 詳細全文を標準エラーに出す。
function main(argv) {
  const packageDir = argv[2] ?? 'dist';
  try {
    const { tarball, entries } = checkReleaseTarballExecBits(packageDir);
    process.stdout.write(
      `ok: ${entries.length} spawned vendored binaries keep 0111 in ${tarball} (${packageDir})\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error::${message.split('\n')[0]}\n`);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

// 【補足】直接実行時のみ main() を呼ぶ。シンボリックリンク経由の起動でも一致するよう realpathSync で実体パスに解決している。
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv);
}
