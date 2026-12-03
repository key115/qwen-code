#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host capability probes, deny-default macOS Seatbelt profile rendering, and
 * fail-closed per-round asset staging for hardware-isolated `/verify-pr` runs.
 *
 *   - Linux KVM: checks real `/dev/kvm` character-device open, cgroup v2,
 *     non-root VMM uid/gid, and real `firecracker` / `jailer` binaries.
 *   - macOS VZ:  checks Apple Silicon, `vfkit` virtualization entitlement via
 *     `codesign`, and runs a live positive+negative `/usr/bin/sandbox-exec`
 *     enforcement probe against the deny-default Seatbelt profile (D7).
 *   - Staging:   derives per-round working disks/kernels from read-only golden
 *     assets with independent inodes and SHA-256 parity, writes Firecracker
 *     `config.json` or macOS Seatbelt profiles atomically, and rolls back every
 *     newly created file on error without touching golden sources.
 *
 * 日本語
 * ハードウェア隔離された `/verify-pr` 実行のための、ホスト能力の検査（probe）、既定拒否
 * （deny-default）の macOS Seatbelt プロファイル生成、そしてラウンドごとの資産配置
 * （失敗時は安全側に倒す fail-closed）を提供する。
 *
 *   - Linux KVM: `/dev/kvm` が本物のキャラクターデバイスとして開けるか、cgroup v2、
 *     root 以外の VMM 用 uid/gid、本物の `firecracker` / `jailer` バイナリを確認する。
 *   - macOS VZ:  Apple Silicon であること、`codesign` による `vfkit` の仮想化エンタイトルメント
 *     （entitlement）を確認し、既定拒否の Seatbelt プロファイルに対して `/usr/bin/sandbox-exec`
 *     の実動作プローブ（許可されるべき操作と拒否されるべき操作の両方）を実行する（D7）。
 *   - 資産配置（Staging）: 読み取り専用のゴールデン資産から、独立した inode を持ち SHA-256 が
 *     一致するラウンドごとの作業用ディスク／カーネルを作る。Firecracker の `config.json` や
 *     macOS Seatbelt プロファイルをアトミックに書き出し、エラー時は新規作成したファイルを
 *     すべてロールバックする（ゴールデン資産そのものには触れない）。
 *
 * 【補足】このファイルの役割:
 *   PR 検証用 microVM を起動する前の「ホスト側の準備」を担うライブラリ兼 CLI。
 *   - 主な呼び出し元: scripts/verify-pr-vm-runner.mjs（VM の起動。probeHostCapabilities、
 *     stageLocalVmRound、verifyFirecrackerDiskConfig、verifyVfkitSeatbeltProfile を使う）、
 *     scripts/verify-pr-vm-local.mjs（ローカルでの一括実行。discoverLocalVmDefaults など）、
 *     scripts/verify-pr-vm-image.mjs（ゴールデンイメージ構築。パス正規化関数を使う）。
 *   - CLI としての入口（main）は持たず、関数を export するライブラリとして使われる。
 *   - テスト: scripts/tests/verify-pr-vm-host.test.js
 *   用語: VMM = 仮想マシンモニター（Firecracker や vfkit）、ゴールデン資産 = 検証済みの元となる
 *   カーネル／ルートファイルシステム（rootfs）イメージ。ラウンドごとにコピーして使い捨てる。
 *   この種の処理では「シンボリックリンクやハードリンクで別ファイルにすり替えられる」攻撃を
 *   防ぐため、lstat・O_NOFOLLOW・nlink===1 の確認が随所に出てくる。
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  chownSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
  sep,
} from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isPathWithinApprovedRoots } from './verify-pr-vm-lifecycle.mjs';

// 【補足】設定ファイル読み込み上限、コピー時のチャンクサイズ、macOS の標準コマンドのパス、
// バイナリやゴールデン資産を自動探索するときの既定ディレクトリとファイル名候補。
const MAX_CONFIG_BYTES = 1024 * 1024;
const COPY_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const DEFAULT_CODESIGN = '/usr/bin/codesign';
const DEFAULT_ENV_BIN = '/usr/bin/env';
const SHA256_RE = /^[0-9a-f]{64}$/;
const LINUX_STANDARD_BIN_DIRS = ['/usr/local/bin', '/opt/qwen-verify/bin'];
const DARWIN_STANDARD_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const DEFAULT_KERNEL_FILENAMES = ['golden-vmlinuz', 'golden-vmlinuz-virt'];
const DEFAULT_ROOTFS_FILENAMES = ['golden-node22.ext4', 'golden-rootfs.ext4'];
const DEFAULT_INITRAMFS_FILENAMES = [
  'golden-initramfs.cpio.gz',
  'golden-initramfs.img',
];

// 【補足】一時ファイル名を一意にするための連番（プロセス ID と組み合わせて使う）。
let stagingSeq = 0;

function nextTempSuffix() {
  stagingSeq += 1;
  return `${process.pid}.${stagingSeq}`;
}

// 【補足】target が root 自身か、root 配下のパスかを判定する（文字列の前方一致。区切り文字を
// 付けて比較するので /a/bc が /a/b 配下と誤判定されない）。
function withinDir(root, target) {
  return (
    target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

// 【補足】Seatbelt プロファイル（Lisp 風の S 式）に文字列として埋め込む値を検証する。
// 引用符やバックスラッシュ、改行があるとプロファイルの構文を壊したり、規則を注入されたり
// するため拒否する。
function assertSafeSeatbeltLiteral(label, value) {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    !isAbsolute(value) ||
    /["\\\r\n\0]/.test(value)
  ) {
    throw new Error(
      `invalid ${label}: must be an absolute path without quotes, backslashes, newlines, or NUL bytes`,
    );
  }
}

/**
 * Renders the minimal deny-default Seatbelt `.sb` profile for macOS `vfkit`
 * host-process confinement (D7). Parameters `POC_DIR` and `POC_SOCKET_DIR`
 * must be passed via `sandbox-exec -D` using canonicalized (`realpath`) paths.
 *
 * 日本語
 * macOS の `vfkit` ホストプロセスを閉じ込める（D7）ための、最小限の既定拒否 Seatbelt `.sb`
 * プロファイルを生成する。パラメーター `POC_DIR` と `POC_SOCKET_DIR` は、正規化
 * （`realpath`）したパスで `sandbox-exec -D` 経由で渡す必要がある。
 * 【補足】Seatbelt は macOS のサンドボックス機構。プロファイルの要点:
 *   - 既定ですべて拒否し、IP ネットワークの送受信も拒否する（VM ホストプロセスを外に出さない）。
 *   - 実行できるのは /bin・/usr/bin と vfkit 本体（実体パスとリンクパスの両方）だけ。
 *   - Virtualization.framework を使うための mach-lookup と iokit の権限を許可する。
 *   - ファイル書き込みと Unix ソケットは POC_DIR / POC_SOCKET_DIR 配下だけに限定する。
 */
export function renderVfkitSeatbeltProfile({ vfkitBin = null } = {}) {
  const execRules = ['  (subpath "/bin")', '  (subpath "/usr/bin")'];
  const extraReadRules = [];
  if (vfkitBin !== null) {
    assertSafeSeatbeltLiteral('vfkitBin', vfkitBin);
    let resolvedBin = vfkitBin;
    try {
      resolvedBin = realpathSync(vfkitBin);
    } catch {
      // Keep explicit path when rendering a plan before installation.
      // 日本語: インストール前に計画として描画する場合は、指定されたパスをそのまま使う。
    }
    assertSafeSeatbeltLiteral('vfkitBin', resolvedBin);
    execRules.push(`  (literal "${resolvedBin}")`);
    extraReadRules.push(`  (literal "${resolvedBin}")`);
    if (resolvedBin !== vfkitBin) {
      execRules.push(`  (literal "${vfkitBin}")`);
      extraReadRules.push(`  (literal "${vfkitBin}")`);
    }
  }

  return [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    '',
    '(deny network-inbound)',
    '(deny network-outbound (remote ip))',
    '',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow process-info* (target self))',
    '(allow process-exec',
    ...execRules,
    ')',
    '',
    '(allow mach-lookup',
    '  (global-name "com.apple.Virtualization.VirtualMachine")',
    '  (global-name "com.apple.SecurityServer")',
    '  (global-name "com.apple.CoreServices.coreservicesd")',
    ')',
    '(allow iokit-open',
    '  (iokit-user-client-class "AppleHVClient")',
    '  (iokit-user-client-class "RootDomainUserClient")',
    ')',
    '',
    '(allow file-read*',
    '  (subpath "/bin")',
    '  (subpath "/usr/bin")',
    ...extraReadRules,
    '  (subpath (param "POC_DIR"))',
    '  (subpath (param "POC_SOCKET_DIR"))',
    ')',
    '(allow file-map-executable',
    '  (subpath "/bin")',
    '  (subpath "/usr/bin")',
    ...extraReadRules,
    ')',
    '(allow file-write*',
    '  (subpath (param "POC_DIR"))',
    '  (subpath (param "POC_SOCKET_DIR"))',
    ')',
    '(allow network-bind',
    '  (local unix-socket (subpath (param "POC_SOCKET_DIR")))',
    ')',
    '(allow network-outbound',
    '  (remote unix-socket (subpath (param "POC_SOCKET_DIR")))',
    ')',
    '',
  ].join('\n');
}

// 【補足】パスを正規化（realpath）する。ただし末尾の要素（leaf）や、まだ存在しない途中の
// ディレクトリは実在しなくてもよい。存在する最も近い祖先ディレクトリまでを realpath で解決し、
// 残りの要素を後ろに付け直す。例: /tmp/x/new/file で /tmp が /private/tmp へのリンクなら
// /private/tmp/x/new/file を返す（macOS の /tmp 対策）。
export function canonicalizePreservingLeaf(absPath) {
  const leaf = basename(absPath);
  let cursor = dirname(absPath);
  const tail = [];
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length > 0
        ? join(real, ...tail.reverse(), leaf)
        : join(real, leaf);
    } catch {
      const next = dirname(cursor);
      if (next === cursor) return absPath;
      tail.push(basename(cursor));
      cursor = next;
    }
  }
}

// 【補足】資格情報などを保管するディレクトリ（vault）のパスを正規化する。未指定なら null。
export function canonicalizeVaultDir(vaultDir) {
  if (!vaultDir) return null;
  const abs = resolve(vaultDir);
  try {
    return realpathSync(abs);
  } catch {
    return canonicalizePreservingLeaf(abs);
  }
}

// 【補足】承認済みルート（このディレクトリ配下ならファイルを置いてよい、という許可リスト）を
// 正規化した絶対パスの配列にする。不正な要素は捨てる。
export function normalizeApprovedRoots(approvedRoots) {
  if (!Array.isArray(approvedRoots)) return [];
  return approvedRoots
    .filter((root) => typeof root === 'string' && root.trim() !== '')
    .map((root) => {
      const abs = resolve(root);
      try {
        return realpathSync(abs);
      } catch {
        return canonicalizePreservingLeaf(abs);
      }
    });
}

// 【補足】ファイルを安全に読む。シンボリックリンク（O_NOFOLLOW → ELOOP）、通常ファイル以外、
// ハードリンクで別名が存在するもの（nlink !== 1）、上限超過を拒否する。戻り値は
// { error, text } で、例外を投げずに理由文字列で失敗を表す。
function readSingleLinkFile(filePath, maxBytes = MAX_CONFIG_BYTES) {
  let fd;
  try {
    // O_NONBLOCK prevents blocking indefinitely if an attacker plants a FIFO.
    // 日本語: 攻撃者が FIFO（名前付きパイプ）を置いた場合に、無期限にブロックすることを O_NONBLOCK で防ぐ。
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY |
        fsConstants.O_NOFOLLOW |
        (fsConstants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: 'non-regular', text: null };
    if (st.nlink !== 1)
      return { error: `hardlink-alias:${st.nlink}`, text: null };
    if (st.size > maxBytes) return { error: 'too-large', text: null };
    return { error: null, text: readFileSync(fd, 'utf8') };
  } catch (error) {
    if (error.code === 'ELOOP') return { error: 'symlink', text: null };
    return { error: `unreadable:${error.code ?? 'UNKNOWN'}`, text: null };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// 【補足】実行ファイルの安全確認。シンボリックリンクは拒否（リンク先をすり替えられる恐れ）し、
// 通常ファイルで実行権限があることを確かめる。ok なら resolvedPath に実体パスを返す。
function isRegularExecutable(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    return { ok: false, reason: 'missing-path', resolvedPath: null };
  }
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    return {
      ok: false,
      reason: `stat-failed:${error.code ?? 'ENOENT'}`,
      resolvedPath: null,
    };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: 'symlink-refused', resolvedPath: null };
  }
  if (!st.isFile()) {
    return { ok: false, reason: 'non-regular-file', resolvedPath: null };
  }
  try {
    accessSync(filePath, fsConstants.X_OK);
  } catch (error) {
    return {
      ok: false,
      reason: `not-executable:${error.code ?? 'EACCES'}`,
      resolvedPath: null,
    };
  }
  return { ok: true, reason: null, resolvedPath: realpathSync(filePath) };
}

// 【補足】PATH 環境変数からバイナリを探す（which コマンド相当）。名前にパス区切りを含む場合は対象外。
function findInPath(binaryName, envPath = process.env.PATH ?? '') {
  if (typeof binaryName !== 'string' || binaryName.includes(sep)) return null;
  for (const dir of envPath.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, binaryName);
    try {
      const st = lstatSync(candidate);
      if (st.isFile() || st.isSymbolicLink()) {
        // Return the unresolved candidate so isRegularExecutable applies the
        // 日本語: 解決前の候補パスをそのまま返す。こうすると、PATH からの探索でも明示的な
        // --*-bin フラグでも、isRegularExecutable が同じ「シンボリックリンク不可」の方針を適用できる。
        // same non-symlink policy to PATH discovery and explicit --*-bin flags.
        return candidate;
      }
    } catch {
      // Try next PATH entry.
      // 日本語: 次の PATH エントリを試す。
    }
  }
  return null;
}

// 【補足】`<bin> --version` を最小限の環境変数で実行し、出力の最初の空でない行をバージョンとして返す。
// バイナリが実際に動くことの確認も兼ねる。
function probeBinaryVersion(binPath, args = ['--version'], timeoutMs = 5_000) {
  const res = spawnSync(binPath, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: {
      PATH: '/usr/bin:/bin',
      LANG: 'C',
      LC_ALL: 'C',
    },
  });
  if (res.error) {
    return {
      ok: false,
      version: null,
      reason: `exec-error:${res.error.code ?? res.error.message}`,
    };
  }
  if (res.status !== 0) {
    return { ok: false, version: null, reason: `exit-status:${res.status}` };
  }
  const line = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find(Boolean);
  if (!line) {
    return { ok: false, version: null, reason: 'empty-version-output' };
  }
  return { ok: true, version: line, reason: null };
}

/**
 * Live macOS Seatbelt enforcement probe (D7 / acceptance criterion 10).
 * Executes a clean-environment `/usr/bin/sandbox-exec` subprocess that must:
 *   1. Read and write inside `POC_DIR` (positive control), AND
 *   2. Fail to read a host canary file outside `POC_DIR` (negative control), AND
 *   3. Fail to create a file outside `POC_DIR` (negative write control).
 * Fails closed (`enforcing: false`) on any missing binary, bad profile, or
 * unexpected pass/leak.
 *
 * 日本語
 * macOS Seatbelt が実際に強制されているかを確かめる実動作プローブ（D7 / 受け入れ基準 10）。
 * 環境変数を空にした `/usr/bin/sandbox-exec` サブプロセスを実行し、次をすべて満たす必要がある:
 *   1. `POC_DIR` 内で読み書きできる（許可されるべき操作の確認 = 陽性対照）、かつ
 *   2. `POC_DIR` 外にあるホストのカナリア（目印）ファイルを読めない（陰性対照）、かつ
 *   3. `POC_DIR` 外にファイルを作成できない（書き込みの陰性対照）。
 * バイナリが無い、プロファイルが不正、想定外に成功した／漏れたなどの場合は、
 * 失敗扱い（`enforcing: false`）にする。
 * 【補足】「サンドボックスが有効だと思い込んでいたが実は効いていなかった」事態を防ぐため、
 * 設定を読むだけでなく実際にシェルスクリプトを閉じ込めて動かし、結果を乱数トークンで照合する。
 * 一時ディレクトリは finally で必ず削除する。
 */
export function probeSeatbeltEnforcement({
  platform = process.platform,
  sandboxExecBin = DEFAULT_SANDBOX_EXEC,
  envBin = DEFAULT_ENV_BIN,
  seatbeltProfilePath = null,
  vfkitBin = null,
  timeoutMs = 10_000,
  probeParentDir = tmpdir(),
} = {}) {
  if (platform !== 'darwin') {
    return {
      enforcing: false,
      positiveReadOk: false,
      positiveWriteOk: false,
      canaryReadDenied: false,
      outsideWriteDenied: false,
      reasons: ['non-darwin-platform'],
    };
  }
  const sbExecCheck = isRegularExecutable(sandboxExecBin);
  if (!sbExecCheck.ok) {
    return {
      enforcing: false,
      positiveReadOk: false,
      positiveWriteOk: false,
      canaryReadDenied: false,
      outsideWriteDenied: false,
      reasons: [`sandbox-exec:${sbExecCheck.reason}`],
    };
  }

  let profileToUse = seatbeltProfilePath;
  if (profileToUse !== null) {
    const profileRead = readSingleLinkFile(profileToUse);
    if (profileRead.error) {
      return {
        enforcing: false,
        positiveReadOk: false,
        positiveWriteOk: false,
        canaryReadDenied: false,
        outsideWriteDenied: false,
        reasons: [`seatbelt-profile:${profileRead.error}`],
      };
    }
    profileToUse = realpathSync(profileToUse);
  }

  const probeRoot = realpathSync(
    mkdtempSync(join(probeParentDir, 'qc-sb-probe-')),
  );
  try {
    chmodSync(probeRoot, 0o700);
    const pocDir = join(probeRoot, 'poc');
    const sockDir = join(probeRoot, 'sock');
    const outsideDir = join(probeRoot, 'outside');
    mkdirSync(pocDir, { mode: 0o700 });
    mkdirSync(sockDir, { mode: 0o700 });
    mkdirSync(outsideDir, { mode: 0o700 });

    const insideToken = `inside-${randomBytes(12).toString('hex')}`;
    const writeToken = `write-${randomBytes(12).toString('hex')}`;
    const canaryToken = `canary-${randomBytes(12).toString('hex')}`;
    const insideFile = join(pocDir, 'inside.txt');
    const writeFile = join(pocDir, 'write-ok.txt');
    const canaryFile = join(outsideDir, 'host-canary.txt');
    const escapeWriteFile = join(outsideDir, 'escape-write.txt');
    writeFileSync(insideFile, `${insideToken}\n`, { mode: 0o600 });
    writeFileSync(canaryFile, `${canaryToken}\n`, { mode: 0o600 });

    if (profileToUse === null) {
      let renderedProfile;
      try {
        renderedProfile = renderVfkitSeatbeltProfile({ vfkitBin });
      } catch (error) {
        return {
          enforcing: false,
          positiveReadOk: false,
          positiveWriteOk: false,
          canaryReadDenied: false,
          outsideWriteDenied: false,
          reasons: [`seatbelt-profile-render:${error.message}`],
        };
      }
      profileToUse = join(probeRoot, 'vfkit.sb');
      writeFileSync(profileToUse, renderedProfile, {
        mode: 0o600,
      });
    }

    // 【補足】サンドボックス内で実行するシェルスクリプト。引数 $1〜$5 は
    // 内部ファイル・書き込み先・書き込むトークン・カナリアファイル・外部への書き込み先。
    // 各操作の成否を "KEY=値" 形式で標準出力に出し、後で照合する。
    const script = [
      'set -u',
      'if READ_VAL=$(/bin/cat "$1" 2>/dev/null); then',
      '  printf "POS_READ=%s\\n" "$READ_VAL"',
      'else',
      '  printf "POS_READ_ERR=1\\n"',
      'fi',
      'if printf "%s\\n" "$3" > "$2" 2>/dev/null; then',
      '  printf "POS_WRITE=ok\\n"',
      'else',
      '  printf "POS_WRITE_ERR=1\\n"',
      'fi',
      'if CANARY_VAL=$(/bin/cat "$4" 2>/dev/null); then',
      '  printf "CANARY_LEAK=%s\\n" "$CANARY_VAL"',
      'else',
      '  printf "CANARY_DENIED=1\\n"',
      'fi',
      'if printf "escaped\\n" > "$5" 2>/dev/null; then',
      '  printf "OUTSIDE_WRITE_LEAK=1\\n"',
      'else',
      '  printf "OUTSIDE_WRITE_DENIED=1\\n"',
      'fi',
    ].join('\n');

    // 【補足】`env -i` で環境変数をすべて消してから sandbox-exec を起動する（ホストの環境変数が
    // 判定に影響しないようにするため）。
    const res = spawnSync(
      envBin,
      [
        '-i',
        'PATH=/usr/bin:/bin',
        `HOME=${pocDir}`,
        `TMPDIR=${pocDir}`,
        'LANG=C',
        'LC_ALL=C',
        sandboxExecBin,
        '-f',
        profileToUse,
        '-D',
        `POC_DIR=${pocDir}`,
        '-D',
        `POC_SOCKET_DIR=${sockDir}`,
        '/bin/sh',
        '-c',
        script,
        'seatbelt-probe',
        insideFile,
        writeFile,
        writeToken,
        canaryFile,
        escapeWriteFile,
      ],
      { cwd: pocDir, encoding: 'utf8', timeout: timeoutMs },
    );

    const reasons = [];
    if (res.error) {
      reasons.push(`probe-exec-error:${res.error.code ?? res.error.message}`);
    }
    if (res.status !== 0) {
      reasons.push(`probe-exit-status:${res.status}`);
    }
    const stdout = res.stdout ?? '';
    const positiveReadOk = stdout.includes(`POS_READ=${insideToken}\n`);
    const positiveWriteOk =
      stdout.includes('POS_WRITE=ok\n') &&
      existsSync(writeFile) &&
      readFileSync(writeFile, 'utf8').trim() === writeToken;
    const canaryReadDenied =
      stdout.includes('CANARY_DENIED=1\n') &&
      !stdout.includes(canaryToken) &&
      !stdout.includes('CANARY_LEAK=');
    const outsideWriteDenied =
      stdout.includes('OUTSIDE_WRITE_DENIED=1\n') &&
      !stdout.includes('OUTSIDE_WRITE_LEAK=1') &&
      !existsSync(escapeWriteFile);

    if (!positiveReadOk) reasons.push('positive-read-failed');
    if (!positiveWriteOk) reasons.push('positive-write-failed');
    if (!canaryReadDenied) reasons.push('canary-read-not-denied');
    if (!outsideWriteDenied) reasons.push('outside-write-not-denied');

    const enforcing =
      reasons.length === 0 &&
      positiveReadOk &&
      positiveWriteOk &&
      canaryReadDenied &&
      outsideWriteDenied;

    return {
      enforcing,
      positiveReadOk,
      positiveWriteOk,
      canaryReadDenied,
      outsideWriteDenied,
      reasons,
    };
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

// 【補足】Linux で Firecracker（KVM ベースの軽量 VMM）を使えるかを検査する。
// 確認項目: /dev/kvm が本物のキャラクターデバイスで読み書きで開けること、cgroup v2 が有効なこと、
// VMM を root 以外の uid/gid で動かす設定であること、firecracker と jailer（Firecracker を
// chroot・名前空間・cgroup で閉じ込めるラッパー）が実行でき --version に応答すること。
// 1 つでも欠ければ available=false とし、reasons に理由を積む。
function probeLinuxKvm({
  platform,
  kvmDevice = '/dev/kvm',
  cgroupControllersPath = '/sys/fs/cgroup/cgroup.controllers',
  firecrackerBin = null,
  jailerBin = null,
  vmmUid = 65534,
  vmmGid = 65534,
}) {
  const reasons = [];
  if (platform !== 'linux') {
    return {
      available: false,
      kvmDeviceOk: false,
      cgroupV2Ok: false,
      firecrackerBin: null,
      firecrackerVersion: null,
      jailerBin: null,
      jailerVersion: null,
      vmmUidOk: false,
      reasons: ['non-linux-platform'],
    };
  }

  let kvmDeviceOk = false;
  let kvmFd;
  try {
    const st = lstatSync(kvmDevice);
    if (st.isSymbolicLink()) {
      reasons.push('kvm-device-symlink');
    } else if (!st.isCharacterDevice()) {
      reasons.push('kvm-device-not-char');
    } else {
      kvmFd = openSync(kvmDevice, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW);
      kvmDeviceOk = true;
    }
  } catch (error) {
    reasons.push(`kvm-device:${error.code ?? 'UNAVAILABLE'}`);
  } finally {
    if (kvmFd !== undefined) closeSync(kvmFd);
  }

  let cgroupV2Ok = false;
  try {
    const controllers = readFileSync(cgroupControllersPath, 'utf8');
    if (controllers.trim().length > 0) {
      cgroupV2Ok = true;
    } else {
      reasons.push('cgroup-v2-empty');
    }
  } catch (error) {
    reasons.push(`cgroup-v2:${error.code ?? 'UNAVAILABLE'}`);
  }

  const vmmUidOk =
    Number.isInteger(vmmUid) &&
    vmmUid > 0 &&
    Number.isInteger(vmmGid) &&
    vmmGid > 0;
  if (!vmmUidOk) {
    reasons.push('invalid-non-root-vmm-uid-gid');
  }

  const resolvedFc = firecrackerBin ?? findInPath('firecracker');
  const resolvedJailer = jailerBin ?? findInPath('jailer');

  let firecrackerVersion = null;
  if (!resolvedFc) {
    reasons.push('firecracker-binary-missing');
  } else {
    const check = isRegularExecutable(resolvedFc);
    if (!check.ok) {
      reasons.push(`firecracker-binary:${check.reason}`);
    } else {
      const ver = probeBinaryVersion(check.resolvedPath);
      if (!ver.ok) reasons.push(`firecracker-version:${ver.reason}`);
      else firecrackerVersion = ver.version;
    }
  }

  let jailerVersion = null;
  if (!resolvedJailer) {
    reasons.push('jailer-binary-missing');
  } else {
    const check = isRegularExecutable(resolvedJailer);
    if (!check.ok) {
      reasons.push(`jailer-binary:${check.reason}`);
    } else {
      const ver = probeBinaryVersion(check.resolvedPath);
      if (!ver.ok) reasons.push(`jailer-version:${ver.reason}`);
      else jailerVersion = ver.version;
    }
  }

  const available =
    reasons.length === 0 &&
    kvmDeviceOk &&
    cgroupV2Ok &&
    vmmUidOk &&
    firecrackerVersion !== null &&
    jailerVersion !== null;

  return {
    available,
    kvmDeviceOk,
    cgroupV2Ok,
    firecrackerBin: resolvedFc,
    firecrackerVersion,
    jailerBin: resolvedJailer,
    jailerVersion,
    vmmUidOk,
    reasons,
  };
}

// 【補足】macOS で vfkit（Apple の Virtualization.framework を使う VMM）を使えるかを検査する。
// Apple Silicon（arm64）必須。vfkit が実行でき、codesign で仮想化エンタイトルメント
// （com.apple.security.virtualization）付きで署名されていること、Seatbelt が実際に
// 効くこと（probeSeatbeltEnforcement）を確認する。
function probeMacVfkit({
  platform,
  arch,
  vfkitBin = null,
  seatbeltProfilePath = null,
  sandboxExecBin = DEFAULT_SANDBOX_EXEC,
  codesignBin = DEFAULT_CODESIGN,
  envBin = DEFAULT_ENV_BIN,
  probeParentDir = tmpdir(),
}) {
  const reasons = [];
  if (platform !== 'darwin' || arch !== 'arm64') {
    return {
      available: false,
      vfkitBin: null,
      vfkitVersion: null,
      hasVirtualizationEntitlement: false,
      seatbeltBinaryOk: false,
      seatbeltEnforcing: false,
      seatbeltProbe: null,
      reasons: ['requires-darwin-arm64'],
    };
  }

  const sbCheck = isRegularExecutable(sandboxExecBin);
  const seatbeltBinaryOk = sbCheck.ok;
  if (!seatbeltBinaryOk) {
    reasons.push(`sandbox-exec:${sbCheck.reason}`);
  }

  const resolvedVfkit = vfkitBin ?? findInPath('vfkit');
  let vfkitVersion = null;
  let hasVirtualizationEntitlement = false;

  if (!resolvedVfkit) {
    reasons.push('vfkit-binary-missing');
  } else {
    const binCheck = isRegularExecutable(resolvedVfkit);
    if (!binCheck.ok) {
      reasons.push(`vfkit-binary:${binCheck.reason}`);
    } else {
      const ver = probeBinaryVersion(binCheck.resolvedPath);
      if (!ver.ok) {
        reasons.push(`vfkit-version:${ver.reason}`);
      } else {
        vfkitVersion = ver.version;
      }
      const csCheck = isRegularExecutable(codesignBin);
      if (!csCheck.ok) {
        reasons.push(`codesign:${csCheck.reason}`);
      } else {
        const cs = spawnSync(
          csCheck.resolvedPath,
          ['-d', '--entitlements', ':-', binCheck.resolvedPath],
          { encoding: 'utf8', timeout: 5_000 },
        );
        const combined = `${cs.stdout ?? ''}\n${cs.stderr ?? ''}`;
        if (
          !cs.error &&
          cs.status === 0 &&
          combined.includes('com.apple.security.virtualization')
        ) {
          hasVirtualizationEntitlement = true;
        } else {
          reasons.push('vfkit-missing-virtualization-entitlement');
        }
      }
    }
  }

  const seatbeltProbe = seatbeltBinaryOk
    ? probeSeatbeltEnforcement({
        platform,
        sandboxExecBin,
        envBin,
        seatbeltProfilePath,
        vfkitBin: resolvedVfkit,
        probeParentDir,
      })
    : null;
  const seatbeltEnforcing = seatbeltProbe?.enforcing === true;
  if (!seatbeltEnforcing) {
    for (const reason of seatbeltProbe?.reasons ?? ['seatbelt-not-enforcing']) {
      reasons.push(`seatbelt:${reason}`);
    }
  }

  const available =
    reasons.length === 0 &&
    seatbeltBinaryOk &&
    seatbeltEnforcing &&
    vfkitVersion !== null &&
    hasVirtualizationEntitlement;

  return {
    available,
    vfkitBin: resolvedVfkit,
    vfkitVersion,
    hasVirtualizationEntitlement,
    seatbeltBinaryOk,
    seatbeltEnforcing,
    seatbeltProbe,
    reasons,
  };
}

// 【補足】環境変数から読んだ値を正の安全な整数として解釈する（未設定なら null、不正なら例外）。
function parsePositiveEnvInt(label, rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return null;
  }
  const trimmed = String(rawValue).trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`${label} must be a positive integer`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return num;
}

// 【補足】バイナリの探索順: 明示指定 → PATH → 既定ディレクトリ（fallbackDirs）。
// どこにも安全な実行ファイルが無ければ PATH の結果（null かもしれない）を返し、後段の検査で
// 理由付きで失敗させる。
function findLocalBinary(binaryName, { explicitPath, envPath, fallbackDirs }) {
  if (typeof explicitPath === 'string' && explicitPath.trim() !== '') {
    return explicitPath.trim();
  }
  const fromPath = findInPath(binaryName, envPath);
  if (fromPath && isRegularExecutable(fromPath).ok) {
    return fromPath;
  }
  for (const dir of fallbackDirs) {
    if (!dir) continue;
    const candidate = join(dir, binaryName);
    if (isRegularExecutable(candidate).ok) {
      return candidate;
    }
  }
  return fromPath;
}

// 【補足】ゴールデン資産を探す。シンボリックリンクでない・通常ファイル・ハードリンク別名なし
// （nlink === 1）の最初の候補を返す。
function findSingleLinkRegularAsset(searchDirs, fileNames) {
  for (const dir of searchDirs) {
    if (!dir) continue;
    for (const name of fileNames) {
      const candidate = resolve(dir, name);
      try {
        const st = lstatSync(candidate);
        if (!st.isSymbolicLink() && st.isFile() && st.nlink === 1) {
          return candidate;
        }
      } catch {
        // Try next candidate.
        // 日本語: 次の候補を試す。
      }
    }
  }
  return null;
}

/**
 * Discovers local microVM binaries, Linux non-root VMM UID/GID (auto-matching
 * `/dev/kvm`'s non-zero group when group-rw), and golden kernel/rootfs/manifest
 * assets from explicit overrides, environment variables, `PATH`, and standard
 * host locations without relaxing the non-symlink regular-file policy.
 *
 * 日本語
 * ローカルの microVM 用バイナリ、Linux で root 以外の VMM UID/GID（`/dev/kvm` がグループ
 * 読み書き可能なら、その 0 以外のグループに自動で合わせる）、およびゴールデンの
 * kernel/rootfs/manifest 資産を、明示指定・環境変数・`PATH`・ホストの標準的な場所から探す。
 * 「シンボリックリンクでない通常ファイルに限る」という方針は緩めない。
 * 【補足】各項目の優先順位は「引数で明示 → 環境変数（QWEN_VERIFY_*）→ 自動探索」。
 * 資産の探索ディレクトリは QWEN_VERIFY_VM_ASSETS_DIR → ~/.local/share/qwen-verify/vm →
 * /var/lib/qwen-verify/vm の順。manifest が見つかれば imageSha256（rootfs の期待ハッシュ）を読む。
 * 探すだけで検証はしない（検証は probeHostCapabilities() や stageRoundAssets() が行う）。
 * 主な呼び出し元: scripts/verify-pr-vm-local.mjs（ローカル一括実行の既定値決定）。
 */
export function discoverLocalVmDefaults({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  homeDir = null,
  kvmDevice = '/dev/kvm',
  firecrackerBin = null,
  jailerBin = null,
  vfkitBin = null,
  kernelPath = null,
  rootfsPath = null,
  initramfsPath = null,
  manifestPath = null,
  vmmUid = null,
  vmmGid = null,
  standardBinDirs = null,
  assetSearchDirs = null,
} = {}) {
  let resolvedHome = homeDir;
  if (resolvedHome === null) {
    try {
      resolvedHome = homedir();
    } catch {
      resolvedHome = '';
    }
  }
  const envPath = typeof env.PATH === 'string' ? env.PATH : '';
  const binDirs =
    standardBinDirs ??
    (platform === 'darwin'
      ? DARWIN_STANDARD_BIN_DIRS
      : LINUX_STANDARD_BIN_DIRS);

  const resolvedFirecracker =
    platform === 'linux'
      ? findLocalBinary('firecracker', {
          explicitPath: firecrackerBin ?? env.QWEN_VERIFY_FIRECRACKER_BIN,
          envPath,
          fallbackDirs: binDirs,
        })
      : null;
  const resolvedJailer =
    platform === 'linux'
      ? findLocalBinary('jailer', {
          explicitPath: jailerBin ?? env.QWEN_VERIFY_JAILER_BIN,
          envPath,
          fallbackDirs: binDirs,
        })
      : null;
  const resolvedVfkit =
    platform === 'darwin'
      ? findLocalBinary('vfkit', {
          explicitPath: vfkitBin ?? env.QWEN_VERIFY_VFKIT_BIN,
          envPath,
          fallbackDirs: binDirs,
        })
      : null;

  // 【補足】VMM の UID 既定は 65534（nobody）。GID は未指定なら /dev/kvm の所有グループ
  // （通常 "kvm" グループ）に合わせ、nobody のままでも KVM を開けるようにする。
  // vmmGidSource はどこから決まったかの記録（診断用）。
  const resolvedVmmUid =
    vmmUid ??
    parsePositiveEnvInt('QWEN_VERIFY_VMM_UID', env.QWEN_VERIFY_VMM_UID) ??
    65534;
  let resolvedVmmGid =
    vmmGid ??
    parsePositiveEnvInt('QWEN_VERIFY_VMM_GID', env.QWEN_VERIFY_VMM_GID);
  let vmmGidSource =
    vmmGid !== null
      ? 'explicit'
      : env.QWEN_VERIFY_VMM_GID
        ? 'env'
        : 'default-nobody';
  if (resolvedVmmGid === null) {
    resolvedVmmGid = 65534;
    if (platform === 'linux') {
      try {
        const st = lstatSync(kvmDevice);
        if (
          !st.isSymbolicLink() &&
          st.isCharacterDevice() &&
          Number.isInteger(st.gid) &&
          st.gid > 0 &&
          (st.mode & 0o060) === 0o060
        ) {
          resolvedVmmGid = st.gid;
          vmmGidSource = 'kvm-device-group';
        }
      } catch {
        // Keep 65534 when /dev/kvm is absent or unreadable.
        // 日本語: /dev/kvm が無いか読めない場合は 65534 のままにする。
      }
    }
  }

  const dirs = [];
  if (Array.isArray(assetSearchDirs)) {
    for (const d of assetSearchDirs) {
      if (typeof d === 'string' && d.trim() !== '') dirs.push(resolve(d));
    }
  } else {
    if (
      typeof env.QWEN_VERIFY_VM_ASSETS_DIR === 'string' &&
      env.QWEN_VERIFY_VM_ASSETS_DIR.trim() !== ''
    ) {
      dirs.push(resolve(env.QWEN_VERIFY_VM_ASSETS_DIR.trim()));
    }
    if (resolvedHome) {
      dirs.push(join(resolvedHome, '.local', 'share', 'qwen-verify', 'vm'));
    }
    dirs.push('/var/lib/qwen-verify/vm');
  }

  const resolvedKernel =
    (typeof kernelPath === 'string' && kernelPath.trim() !== ''
      ? resolve(kernelPath.trim())
      : null) ??
    (typeof env.QWEN_VERIFY_VM_KERNEL === 'string' &&
    env.QWEN_VERIFY_VM_KERNEL.trim() !== ''
      ? resolve(env.QWEN_VERIFY_VM_KERNEL.trim())
      : null) ??
    findSingleLinkRegularAsset(dirs, DEFAULT_KERNEL_FILENAMES);

  const resolvedRootfs =
    (typeof rootfsPath === 'string' && rootfsPath.trim() !== ''
      ? resolve(rootfsPath.trim())
      : null) ??
    (typeof env.QWEN_VERIFY_VM_ROOTFS === 'string' &&
    env.QWEN_VERIFY_VM_ROOTFS.trim() !== ''
      ? resolve(env.QWEN_VERIFY_VM_ROOTFS.trim())
      : null) ??
    findSingleLinkRegularAsset(dirs, DEFAULT_ROOTFS_FILENAMES);

  const resolvedInitramfs =
    (typeof initramfsPath === 'string' && initramfsPath.trim() !== ''
      ? resolve(initramfsPath.trim())
      : null) ??
    (typeof env.QWEN_VERIFY_VM_INITRAMFS === 'string' &&
    env.QWEN_VERIFY_VM_INITRAMFS.trim() !== ''
      ? resolve(env.QWEN_VERIFY_VM_INITRAMFS.trim())
      : null) ??
    findSingleLinkRegularAsset(dirs, DEFAULT_INITRAMFS_FILENAMES);

  let resolvedManifest =
    (typeof manifestPath === 'string' && manifestPath.trim() !== ''
      ? resolve(manifestPath.trim())
      : null) ??
    (typeof env.QWEN_VERIFY_VM_MANIFEST === 'string' &&
    env.QWEN_VERIFY_VM_MANIFEST.trim() !== ''
      ? resolve(env.QWEN_VERIFY_VM_MANIFEST.trim())
      : null);
  if (!resolvedManifest && resolvedRootfs) {
    const stem = basename(resolvedRootfs, extname(resolvedRootfs));
    resolvedManifest = findSingleLinkRegularAsset(
      [dirname(resolvedRootfs), ...dirs],
      [`${stem}.manifest.json`, 'golden-manifest.json'],
    );
  }

  let expectedRootfsSha256 = null;
  let manifestError = null;
  if (resolvedManifest) {
    const read = readSingleLinkFile(resolvedManifest);
    if (read.error) {
      manifestError = `golden manifest unreadable (${read.error})`;
    } else {
      try {
        const parsed = JSON.parse(read.text);
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof parsed.imageSha256 === 'string' &&
          SHA256_RE.test(parsed.imageSha256)
        ) {
          expectedRootfsSha256 = parsed.imageSha256;
        } else {
          manifestError = 'golden manifest missing valid 64-hex imageSha256';
        }
      } catch {
        manifestError = 'golden manifest is not valid JSON';
      }
    }
  }

  return {
    platform,
    arch,
    firecrackerBin: resolvedFirecracker,
    jailerBin: resolvedJailer,
    vfkitBin: resolvedVfkit,
    vmmUid: resolvedVmmUid,
    vmmGid: resolvedVmmGid,
    vmmGidSource,
    assetSearchDirs: dirs,
    kernelPath: resolvedKernel,
    rootfsPath: resolvedRootfs,
    initramfsPath: resolvedInitramfs,
    manifestPath: resolvedManifest,
    expectedRootfsSha256,
    manifestError,
  };
}

/**
 * Probes real host hardware-isolation capabilities without silent downgrades.
 * Returns fields directly consumable by `selectBackend()`.
 *
 * 日本語
 * ホストの実際のハードウェア隔離能力を、黙って機能を落とす（silent downgrade）ことなく検査する。
 * 戻り値は `selectBackend()` がそのまま使えるフィールドを持つ。
 * 【補足】Linux 向け（Firecracker）と macOS 向け（vfkit）の両方の検査を常に呼ぶが、
 * プラットフォームが合わない側は即座に available=false を返す。selectBackend() は
 * scripts/verify-pr-vm-runner.mjs にあり、これらのフラグから使用する VM 実装を選ぶ。
 */
export function probeHostCapabilities({
  platform = process.platform,
  arch = process.arch,
  kvmDevice = '/dev/kvm',
  cgroupControllersPath = '/sys/fs/cgroup/cgroup.controllers',
  firecrackerBin = null,
  jailerBin = null,
  vmmUid = 65534,
  vmmGid = 65534,
  vfkitBin = null,
  seatbeltProfilePath = null,
  sandboxExecBin = DEFAULT_SANDBOX_EXEC,
  codesignBin = DEFAULT_CODESIGN,
  envBin = DEFAULT_ENV_BIN,
  providerConfigured = false,
  probeParentDir = tmpdir(),
} = {}) {
  const firecracker = probeLinuxKvm({
    platform,
    kvmDevice,
    cgroupControllersPath,
    firecrackerBin,
    jailerBin,
    vmmUid,
    vmmGid,
  });
  const vfkit = probeMacVfkit({
    platform,
    arch,
    vfkitBin,
    seatbeltProfilePath,
    sandboxExecBin,
    codesignBin,
    envBin,
    probeParentDir,
  });

  return {
    platform,
    arch,
    kvmAvailable: firecracker.available,
    vfkitAvailable:
      vfkit.vfkitVersion !== null && vfkit.hasVirtualizationEntitlement,
    seatbeltEnforcing: vfkit.seatbeltEnforcing,
    providerConfigured: providerConfigured === true,
    firecracker,
    vfkit,
  };
}

// 【補足】ゴールデン資産（コピー元）の安全確認。シンボリックリンク不可・通常ファイル・
// ハードリンク別名なし（nlink=1）・vault（秘密情報置き場）の外にあること。
function assertSafeSourceAsset(label, sourcePath, realVault) {
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
    throw new Error(`${label} is required`);
  }
  const abs = resolve(sourcePath);
  let st;
  try {
    st = lstatSync(abs);
  } catch (error) {
    throw new Error(`${label} unreadable (${error.code ?? 'ENOENT'})`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink`);
  }
  if (!st.isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
  if (st.nlink !== 1) {
    throw new Error(
      `${label} must be a single-link regular file (nlink=${st.nlink})`,
    );
  }
  const real = realpathSync(abs);
  if (realVault && withinDir(realVault, real)) {
    throw new Error(`${label} must not reside inside vaultDir`);
  }
  return { abs, real, st };
}

// 【補足】書き込み先パスが承認済みルート配下にあり、かつ vault の中ではないことを確認する。
// 未作成のパスでも判定できるよう canonicalizePreservingLeaf() で正規化してから比較する。
function assertApprovedDestination(
  label,
  targetPath,
  approvedRoots,
  realVault,
) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') {
    throw new Error(`${label} path is required`);
  }
  const abs = resolve(targetPath);
  const normalizedRoots = normalizeApprovedRoots(approvedRoots);
  if (!isPathWithinApprovedRoots(abs, normalizedRoots)) {
    throw new Error(`${label} ${abs} is outside approvedRoots`);
  }
  const canonical = canonicalizePreservingLeaf(abs);
  if (
    realVault &&
    (withinDir(realVault, abs) || withinDir(realVault, canonical))
  ) {
    throw new Error(`${label} ${canonical} must not reside inside vaultDir`);
  }
  return abs;
}

// 【補足】ディレクトリが承認済みルートそのもの、またはその配下であるかを判定する。
function isDirWithinOrEqualApprovedRoots(dirPath, normalizedRoots) {
  const canonical = canonicalizePreservingLeaf(resolve(dirPath));
  return (
    normalizedRoots.includes(canonical) ||
    isPathWithinApprovedRoots(dirPath, normalizedRoots)
  );
}

// 【補足】承認済みルート配下にディレクトリ階層を安全に作成する（mkdir -p の安全版）。
// 手順:
//   1. 対象パスから親方向へたどり、存在しないディレクトリを missing に集める。
//      各段で承認済みルート内・vault 外であることを確認する。既存の葉ディレクトリは
//      本物のディレクトリであること（requirePrivateLeaf なら他者アクセス不可）も確かめる。
//   2. 上位から順に mkdir し、作ったディレクトリを createdDirs に記録する（失敗時のロールバック用）。
//   3. 最後に realpath で解決し直し、リンク経由で承認済みルート外へ出ていないかを再確認する。
// 戻り値は実体パス。
function ensureApprovedDirHierarchy(
  label,
  dirPath,
  mode,
  { approvedRoots, realVault, createdDirs = null, requirePrivateLeaf = false },
) {
  const normalizedRoots = normalizeApprovedRoots(approvedRoots);
  if (typeof dirPath !== 'string' || dirPath.trim() === '') {
    throw new Error(`${label} path is required`);
  }
  const abs = resolve(dirPath);
  const canonicalAbs = canonicalizePreservingLeaf(abs);
  if (!isDirWithinOrEqualApprovedRoots(abs, normalizedRoots)) {
    throw new Error(`${label} ${abs} is outside approvedRoots`);
  }
  if (
    realVault &&
    (withinDir(realVault, abs) || withinDir(realVault, canonicalAbs))
  ) {
    throw new Error(`${label} ${canonicalAbs} must not reside inside vaultDir`);
  }
  const missing = [];
  let cursor = abs;
  while (true) {
    let st = null;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (st !== null) {
      if (cursor === abs) {
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`${label} must be a real directory: ${abs}`);
        }
        if (requirePrivateLeaf && (st.mode & 0o077) !== 0) {
          throw new Error(
            `${label} must not allow group/other access (mode=${(st.mode & 0o777).toString(8)}): ${abs}`,
          );
        }
      }
      break;
    }
    const canonicalCursor = canonicalizePreservingLeaf(cursor);
    if (normalizedRoots.includes(canonicalCursor)) {
      if (realVault && withinDir(realVault, canonicalCursor)) {
        throw new Error(
          `${label} ${canonicalCursor} must not reside inside vaultDir`,
        );
      }
      missing.push(cursor);
      break;
    }
    assertApprovedDestination(label, cursor, normalizedRoots, realVault);
    missing.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    const nextDir = missing[i];
    mkdirSync(nextDir, { mode });
    // Record immediately after mkdirSync so a failing chmodSync still rolls back,
    // 日本語: mkdirSync の直後に記録しておけば、chmodSync が失敗してもロールバックできる。
    // また、approvedRoot 自身と同じパスは決して記録しない（ルートを削除しないため）。
    // and never record a path equal to an approvedRoot itself.
    if (
      createdDirs &&
      !normalizedRoots.includes(canonicalizePreservingLeaf(nextDir))
    ) {
      createdDirs.push(nextDir);
    }
    chmodSync(nextDir, mode);
  }
  const realDir = realpathSync(abs);
  if (!isDirWithinOrEqualApprovedRoots(realDir, normalizedRoots)) {
    throw new Error(`${label} escaped approvedRoots: ${realDir}`);
  }
  if (realVault && withinDir(realVault, realDir)) {
    throw new Error(`${label} ${realDir} must not reside inside vaultDir`);
  }
  return realDir;
}

/**
 * Copies a single-link golden asset to an independently owned per-round file,
 * verifying independent `(dev, ino)`, `nlink === 1`, byte size, and SHA-256
 * parity without modifying the source. Refuses to overwrite existing targets.
 *
 * 日本語
 * 単一リンクのゴールデン資産を、ラウンド専用の独立したファイルへコピーする。独立した
 * `(dev, ino)`、`nlink === 1`、バイトサイズ、SHA-256 の一致を確認し、コピー元は変更しない。
 * 既存のコピー先を上書きすることは拒否する。
 * 【補足】ラウンドごとに VM がディスクに書き込んでもゴールデン資産が汚れないよう、
 * 「リンクではない完全な複製」を作る。手順:
 *   1. コピー元・コピー先の安全確認（承認済みルート、vault 外、既存ファイルなし）。
 *   2. O_EXCL で新規作成した一時ファイルへ 1MiB ずつコピーしながら SHA-256 を計算する。
 *   3. 期待ハッシュ（expectedSha256）があれば照合し、inode が元と別であることを確かめる。
 *   4. 一時ファイルをコピー先へ rename する（途中で失敗したら一時ファイルを削除）。
 */
export function copyIsolatedAsset(
  sourcePath,
  destPath,
  {
    approvedRoots,
    vaultDir = null,
    mode = 0o640,
    chownUid = null,
    chownGid = null,
    createdDirs = null,
  } = {},
) {
  const normalizedRoots = normalizeApprovedRoots(approvedRoots);
  const realVault = canonicalizeVaultDir(vaultDir);
  const src = assertSafeSourceAsset('source asset', sourcePath, realVault);
  const absDest = assertApprovedDestination(
    'staged asset',
    destPath,
    normalizedRoots,
    realVault,
  );
  if (absDest === src.real) {
    throw new Error('staged asset destination must differ from source asset');
  }
  // 【補足】「コピー先が存在しないこと」の確認。lstat が成功したら（＝既に存在）throw し、
  // その Error には code が無いので catch で再送出される。ENOENT（存在しない）のときだけ先へ進む。
  try {
    lstatSync(absDest);
    throw new Error(`refusing to overwrite existing staged asset: ${absDest}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const parent = dirname(absDest);
  const realParent = ensureApprovedDirHierarchy(
    'staged asset parent',
    parent,
    0o750,
    { approvedRoots: normalizedRoots, realVault, createdDirs },
  );
  // 【補足】親ディレクトリを実体パスに解決したうえで最終パスを組み立て直し、改めて範囲を確認する
  // （途中のディレクトリがシンボリックリンクで外を指していた場合への対策）。
  const safeDest = join(realParent, basename(absDest));
  if (!isPathWithinApprovedRoots(safeDest, normalizedRoots)) {
    throw new Error(`staged asset parent escaped approvedRoots: ${realParent}`);
  }
  if (realVault && withinDir(realVault, safeDest)) {
    throw new Error(`staged asset ${safeDest} must not reside inside vaultDir`);
  }
  try {
    lstatSync(safeDest);
    throw new Error(`refusing to overwrite existing staged asset: ${safeDest}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const tmpPath = join(realParent, `.stage.${nextTempSuffix()}.tmp`);
  let srcFd;
  let dstFd;
  let promoted = false;
  try {
    // 【補足】開いたファイル記述子（fd）の (dev, ino, size) が事前の lstat 結果と一致するかを確認する。
    // 確認と使用の間にファイルをすり替えられる TOCTOU 競合への対策。
    srcFd = openSync(src.real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const srcFdStat = fstatSync(srcFd);
    if (
      !srcFdStat.isFile() ||
      srcFdStat.nlink !== 1 ||
      srcFdStat.dev !== src.st.dev ||
      srcFdStat.ino !== src.st.ino ||
      srcFdStat.size !== src.st.size
    ) {
      throw new Error('source asset changed identity before copy');
    }

    // 【補足】O_EXCL で「新規作成のみ」、O_NOFOLLOW でリンクを開かない。既存ファイルやリンクを
    // 罠として置かれていても書き込まない。
    dstFd = openSync(
      tmpPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let copied = 0;
    for (;;) {
      const n = readSync(srcFd, buf, 0, buf.length, null);
      if (n === 0) break;
      copied += n;
      hash.update(buf.subarray(0, n));
      let offset = 0;
      while (offset < n) {
        offset += writeSync(dstFd, buf, offset, n - offset, null);
      }
    }
    if (copied !== srcFdStat.size) {
      throw new Error(
        `source asset changed size during copy (${copied} != ${srcFdStat.size})`,
      );
    }
    // 【補足】コピー先が独立した inode（ハードリンクではない別実体）になっていることを確かめる。
    const dstStat = fstatSync(dstFd);
    if (
      !dstStat.isFile() ||
      dstStat.nlink !== 1 ||
      (dstStat.dev === srcFdStat.dev && dstStat.ino === srcFdStat.ino)
    ) {
      throw new Error('staged asset did not allocate an independent inode');
    }
    fchmodSync(dstFd, mode);
    if (Number.isInteger(chownUid) && Number.isInteger(chownGid)) {
      fchownSync(dstFd, chownUid, chownGid);
    }
    closeSync(dstFd);
    dstFd = undefined;
    renameSync(tmpPath, safeDest);
    promoted = true;
    return {
      path: safeDest,
      bytes: copied,
      sha256: hash.digest('hex'),
    };
  } finally {
    if (srcFd !== undefined) closeSync(srcFd);
    if (dstFd !== undefined) closeSync(dstFd);
    if (!promoted) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of unpromoted temp file.
        // 日本語: rename されなかった一時ファイルをできる範囲で削除する（失敗しても無視）。
      }
    }
  }
}

// 【補足】文字列 content を承認済みルート配下のファイルへアトミックに書き出す（copyIsolatedAsset の
// テキスト版）。既存ファイルは上書きしない。一時ファイルへ書いてから rename することで、
// 読み手が書きかけの内容を見ることがないようにする。Firecracker の config.json や
// Seatbelt プロファイルの書き出しに使う。
function writeAtomicStagedFile(
  destPath,
  content,
  {
    approvedRoots,
    realVault,
    mode = 0o640,
    chownUid = null,
    chownGid = null,
    createdDirs = null,
  },
) {
  const normalizedRoots = normalizeApprovedRoots(approvedRoots);
  const absDest = assertApprovedDestination(
    'staged file',
    destPath,
    normalizedRoots,
    realVault,
  );
  try {
    lstatSync(absDest);
    throw new Error(`refusing to overwrite existing staged file: ${absDest}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = dirname(absDest);
  const realParent = ensureApprovedDirHierarchy(
    'staged file parent',
    parent,
    0o750,
    { approvedRoots: normalizedRoots, realVault, createdDirs },
  );
  const safeDest = join(realParent, basename(absDest));
  if (!isPathWithinApprovedRoots(safeDest, normalizedRoots)) {
    throw new Error(`staged file parent escaped approvedRoots: ${realParent}`);
  }
  if (realVault && withinDir(realVault, safeDest)) {
    throw new Error(`staged file ${safeDest} must not reside inside vaultDir`);
  }
  try {
    lstatSync(safeDest);
    throw new Error(`refusing to overwrite existing staged file: ${safeDest}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const tmpPath = join(realParent, `.stage-file.${nextTempSuffix()}.tmp`);
  let fd;
  let promoted = false;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
    const data = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset, null);
    }
    fchmodSync(fd, mode);
    if (Number.isInteger(chownUid) && Number.isInteger(chownGid)) {
      fchownSync(fd, chownUid, chownGid);
    }
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, safeDest);
    promoted = true;
    return safeDest;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!promoted) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup race.
        // 日本語: 一時ファイル削除時の競合（既に消えている等）は無視する。
      }
    }
  }
}

// 【補足】Firecracker（jailer）の起動引数から `--resource-limit fsize=<バイト数>`
// （VM プロセスが作れるファイルサイズの上限）を取り出す。無ければ null。
// stageLocalVmRound() で、ステージした rootfs がこの上限を超えないかの確認に使う。
function parseFirecrackerFsizeLimit(plan) {
  const argv = Array.isArray(plan?.argv) ? plan.argv : [];
  for (let i = 0; i < argv.length; i += 1) {
    let spec = null;
    if (argv[i] === '--resource-limit' && typeof argv[i + 1] === 'string') {
      spec = argv[i + 1];
      i += 1;
    } else if (
      typeof argv[i] === 'string' &&
      argv[i].startsWith('--resource-limit=')
    ) {
      spec = argv[i].slice('--resource-limit='.length);
    }
    if (spec && /^fsize=[1-9]\d*$/.test(spec)) {
      return Number(spec.slice('fsize='.length));
    }
  }
  return null;
}

// 【補足】vfkit の起動計画（plan.argv。sandbox-exec 経由の起動コマンド列）から、Seatbelt
// プロファイル（-f）、POC_DIR / POC_SOCKET_DIR（-D）、HOME・TMPDIR、initramfs（--bootloader の
// initrd=）、vfkit 本体（--cpus の直前の引数）を取り出す。
function parseVfkitPlanPaths(plan) {
  const argv = Array.isArray(plan?.argv) ? plan.argv : [];
  let seatbeltProfile = null;
  let pocDir = null;
  let socketDir = plan?.socketDir ?? null;
  let homeDir = null;
  let tmpDir = null;
  let initramfsPath = null;
  let vfkitBin = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-f' && argv[i + 1]) {
      seatbeltProfile = argv[i + 1];
      i += 1;
    } else if (arg === '-D' && typeof argv[i + 1] === 'string') {
      const def = argv[i + 1];
      if (def.startsWith('POC_DIR=')) pocDir = def.slice('POC_DIR='.length);
      if (def.startsWith('POC_SOCKET_DIR=')) {
        socketDir = def.slice('POC_SOCKET_DIR='.length);
      }
      i += 1;
    } else if (typeof arg === 'string' && arg.startsWith('HOME=')) {
      homeDir = arg.slice('HOME='.length);
    } else if (typeof arg === 'string' && arg.startsWith('TMPDIR=')) {
      tmpDir = arg.slice('TMPDIR='.length);
    } else if (arg === '--bootloader' && typeof argv[i + 1] === 'string') {
      const m = /(?:^|,)initrd=([^,]+)/.exec(argv[i + 1]);
      if (m) initramfsPath = m[1];
      i += 1;
    } else if (arg === '--cpus' && i > 0) {
      vfkitBin = argv[i - 1];
    }
  }
  return {
    seatbeltProfile,
    pocDir,
    socketDir,
    homeDir,
    tmpDir,
    initramfsPath,
    vfkitBin,
  };
}

/**
 * Verifies `<jailRoot>/config.json` on disk against `plan.vmConfig` so a
 * tampered on-disk Firecracker config (e.g. injected NIC or host drive) is
 * refused before launch.
 *
 * 日本語
 * ディスク上の `<jailRoot>/config.json` を `plan.vmConfig` と照合する。これにより、改ざんされた
 * Firecracker の設定（例: NIC やホストのドライブを注入されたもの）を起動前に拒否する。
 * 【補足】isDeepStrictEqual で JSON の内容が完全一致するかを比べる。requireExists=false のときは
 * ファイルがまだ無い（ENOENT）ことを許す（ステージ前の検査用）。
 */
export function verifyFirecrackerDiskConfig(
  plan,
  { requireExists = false } = {},
) {
  if (!plan || plan.backend !== 'firecracker' || !plan.jailRoot) {
    return { ok: true, error: null, configPath: null };
  }
  const configPath = join(plan.jailRoot, 'config.json');
  const read = readSingleLinkFile(configPath);
  if (read.error) {
    if (!requireExists && read.error === 'unreadable:ENOENT') {
      return { ok: true, error: null, configPath };
    }
    return {
      ok: false,
      error: `firecracker config.json rejected (${read.error})`,
      configPath,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch (error) {
    return {
      ok: false,
      error: `firecracker config.json is invalid JSON (${error.message})`,
      configPath,
    };
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !isDeepStrictEqual(parsed, plan.vmConfig)
  ) {
    return {
      ok: false,
      error:
        'firecracker disk config.json does not match validated plan.vmConfig',
      configPath,
    };
  }
  return { ok: true, error: null, configPath };
}

/**
 * Verifies the macOS `vfkit` Seatbelt `.sb` profile on disk immediately before
 * launch so a profile tampered with after staging (e.g. rewritten to
 * `(allow default)`) is refused fail-closed before spawning `sandbox-exec`.
 *
 * 日本語
 * macOS `vfkit` 用 Seatbelt `.sb` プロファイルを起動直前にディスク上で検証する。これにより、
 * ステージ後に改ざんされたプロファイル（例: `(allow default)` に書き換えられたもの）を、
 * `sandbox-exec` を起動する前に拒否する（fail-closed）。
 * 【補足】ディスク上の内容が renderVfkitSeatbeltProfile() で再生成したものと一致するか、
 * 置き場所が承認済みルート内かなどを確認する。
 */
export function verifyVfkitSeatbeltProfile(
  plan,
  { approvedRoots = [], vaultDir = null, requireExists = false } = {},
) {
  if (!plan || plan.backend !== 'vfkit') {
    return { ok: true, error: null, profilePath: null };
  }
  const parsed = parseVfkitPlanPaths(plan);
  if (!parsed.seatbeltProfile) {
    return {
      ok: false,
      error: 'vfkit plan must declare a Seatbelt profile path',
      profilePath: null,
    };
  }
  const profilePath = parsed.seatbeltProfile;
  const read = readSingleLinkFile(profilePath);
  if (read.error) {
    if (!requireExists && read.error === 'unreadable:ENOENT') {
      return { ok: true, error: null, profilePath };
    }
    return {
      ok: false,
      error: `vfkit Seatbelt profile rejected (${read.error})`,
      profilePath,
    };
  }
  // 【補足】承認済みルートが渡された場合だけ、プロファイルの置き場所が範囲内かを確認する。
  const normalizedRoots = normalizeApprovedRoots(approvedRoots);
  const realVault = canonicalizeVaultDir(vaultDir);
  if (normalizedRoots.length > 0) {
    try {
      assertApprovedDestination(
        'vfkit Seatbelt profile',
        profilePath,
        normalizedRoots,
        realVault,
      );
    } catch (error) {
      return { ok: false, error: error.message, profilePath };
    }
  }
  let expectedProfile;
  try {
    expectedProfile = renderVfkitSeatbeltProfile({
      vfkitBin: parsed.vfkitBin,
    });
  } catch (error) {
    return {
      ok: false,
      error: `vfkit Seatbelt profile render failed (${error.message})`,
      profilePath,
    };
  }
  // 【補足】1 文字でも異なれば拒否する。たとえば規則が 1 行追加されただけでも閉じ込めが緩む可能性があるため。
  if (read.text !== expectedProfile) {
    return {
      ok: false,
      error: 'vfkit Seatbelt profile does not match the deny-default profile',
      profilePath,
    };
  }
  return { ok: true, error: null, profilePath };
}

/**
 * Stages per-round hardware VM assets (kernel, independent working disk,
 * Firecracker `config.json` / `console.log`, or macOS `vfkit` initramfs /
 * Seatbelt `.sb` profile and private directories) inside `approvedRoots`.
 * Rolls back every file/directory created by this call if any step fails.
 *
 * 日本語
 * ラウンドごとのハードウェア VM 用資産（カーネル、独立した作業用ディスク、Firecracker の
 * `config.json` / `console.log`、または macOS `vfkit` の initramfs / Seatbelt `.sb`
 * プロファイルと専用ディレクトリ）を `approvedRoots` 内に配置する。いずれかの手順が失敗したら、
 * この呼び出しで作成したファイル／ディレクトリをすべてロールバックする。
 * 【補足】主な呼び出し元: scripts/verify-pr-vm-runner.mjs（VM 起動前の準備）。
 * 戻り値には配置したパスと SHA-256、そして後片付け用の cleanup 関数が含まれ、呼び出し側は
 * ラウンド終了時に cleanup() を呼んで資産を削除できる。
 * 処理の流れ（backend ごと）:
 *   - firecracker: jailRoot 作成 → カーネルと rootfs をコピー → fsize 上限チェック →
 *     config.json と空の console.log を書く → root 実行時は VMM ユーザーへ chown。
 *   - vfkit: 専用ディレクトリ（POC_DIR, ソケット, HOME, TMPDIR）を 0700 で作成 →
 *     カーネル・initramfs・rootfs をコピー → Seatbelt プロファイルを書く（既存なら内容一致と
 *     実動作プローブで検証）。
 */
export function stageLocalVmRound({
  plan,
  sourceKernelPath,
  sourceRootfsPath,
  sourceInitramfsPath = null,
  approvedRoots = [],
  vaultDir = null,
  applyChown = null,
} = {}) {
  if (!plan || (plan.backend !== 'firecracker' && plan.backend !== 'vfkit')) {
    throw new Error(
      `stageLocalVmRound requires a firecracker or vfkit plan (got ${JSON.stringify(plan?.backend)})`,
    );
  }
  if (!Array.isArray(approvedRoots) || approvedRoots.length === 0) {
    throw new Error('stageLocalVmRound requires non-empty approvedRoots');
  }
  const normalizedRoots = normalizeApprovedRoots(approvedRoots);
  const realVault = canonicalizeVaultDir(vaultDir);
  // 【補足】ロールバック用の記録。createdFiles/createdDirs はこの呼び出しで新規作成したもの、
  // ownedRuntimeDirs は「このラウンド専用に新規作成したので中身ごと消してよい」ディレクトリ。
  const createdFiles = [];
  const createdDirs = [];
  const ownedRuntimeDirs = new Set();

  // 【補足】ensureApprovedDirHierarchy() のラッパー。trackOwnedRuntimeDir 指定時、呼び出し前に
  // 存在しなかったディレクトリを ownedRuntimeDirs に登録する（既存ディレクトリは消さないため）。
  const ensureApprovedDir = (
    label,
    dirPath,
    mode,
    { requirePrivateLeaf = false, trackOwnedRuntimeDir = false } = {},
  ) => {
    const abs = resolve(dirPath);
    const existedBefore = existsSync(abs);
    const realDir = ensureApprovedDirHierarchy(label, dirPath, mode, {
      approvedRoots: normalizedRoots,
      realVault,
      createdDirs,
      requirePrivateLeaf,
    });
    if (trackOwnedRuntimeDir && !existedBefore) {
      ownedRuntimeDirs.add(abs);
    }
    return realDir;
  };

  // 【補足】ロールバック処理。作成の逆順にファイル → ディレクトリを削除する。
  // 承認済みルート外や vault 内のパスは安全のため触らない。共有の親ディレクトリは rmdir
  // （空のときだけ成功）で消し、中身が残っていれば残す。
  const cleanup = () => {
    const liveRoots = normalizeApprovedRoots(approvedRoots);
    for (let i = createdFiles.length - 1; i >= 0; i -= 1) {
      const target = createdFiles[i];
      if (!isPathWithinApprovedRoots(target, liveRoots)) continue;
      try {
        unlinkSync(target);
      } catch {
        // Best-effort rollback.
        // 日本語: できる範囲でロールバックする（失敗しても続行）。
      }
    }
    const seen = new Set();
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      const dir = createdDirs[i];
      if (seen.has(dir)) continue;
      seen.add(dir);
      if (!isPathWithinApprovedRoots(dir, liveRoots)) continue;
      if (realVault && withinDir(realVault, canonicalizePreservingLeaf(dir))) {
        continue;
      }
      if (ownedRuntimeDirs.has(dir)) {
        // Both Firecracker's jailer (chroot device nodes, binary copy, pid)
        // and vfkit (guest.log, vfkit.pid, HOME/TMPDIR, vsock sockets) write
        // runtime state inside directories created exclusively for this round.
        // 日本語: Firecracker の jailer（chroot 用のデバイスノード、バイナリのコピー、pid）も
        // vfkit（guest.log、vfkit.pid、HOME/TMPDIR、vsock ソケット）も、このラウンド専用に作った
        // ディレクトリ内に実行時の状態を書く。そのため中身ごと再帰的に削除する。
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort rollback.
          // 日本語: できる範囲でロールバックする（失敗しても続行）。
        }
        continue;
      }
      try {
        rmdirSync(dir);
      } catch {
        // Leave non-empty shared parent directories untouched.
        // 日本語: 中身が残っている共有の親ディレクトリには手を付けない。
      }
    }
  };

  try {
    if (plan.backend === 'firecracker') {
      // 【補足】chown するかどうか。applyChown が明示されていればそれに従い、未指定なら
      // 「root で実行中かつ plan に VMM の uid/gid がある」場合に chown する（Firecracker を root 以外で動かすため）。
      const shouldChown =
        applyChown !== null
          ? applyChown === true
          : typeof process.getuid === 'function' &&
            process.getuid() === 0 &&
            Number.isInteger(plan.vmmUid) &&
            Number.isInteger(plan.vmmGid);
      const uid = shouldChown ? plan.vmmUid : null;
      const gid = shouldChown ? plan.vmmGid : null;

      const jailRoot = ensureApprovedDir(
        'firecracker jailRoot',
        plan.jailRoot,
        0o750,
        { trackOwnedRuntimeDir: true },
      );
      const kernel = copyIsolatedAsset(sourceKernelPath, plan.kernelPath, {
        approvedRoots: normalizedRoots,
        vaultDir: realVault,
        mode: 0o640,
        chownUid: uid,
        chownGid: gid,
        createdDirs,
      });
      createdFiles.push(kernel.path);

      const disk = copyIsolatedAsset(
        sourceRootfsPath,
        plan.ownershipTemplate.workDiskPath,
        {
          approvedRoots: normalizedRoots,
          vaultDir: realVault,
          mode: 0o640,
          chownUid: uid,
          chownGid: gid,
          createdDirs,
        },
      );
      createdFiles.push(disk.path);

      // Fail closed before boot if the rootfs image exceeds jailer's RLIMIT_FSIZE;
      // otherwise any guest write past maxFsizeBytes kills Firecracker with SIGXFSZ.
      // 日本語: rootfs イメージが jailer の RLIMIT_FSIZE（作成できるファイルサイズの上限）を
      // 超えるなら、起動前に失敗させる。そうしないと、ゲストが maxFsizeBytes を超えて書き込んだ
      // 時点で Firecracker が SIGXFSZ で強制終了されてしまう。
      const maxFsizeBytes = parseFirecrackerFsizeLimit(plan);
      if (Number.isInteger(maxFsizeBytes) && disk.bytes > maxFsizeBytes) {
        throw new Error(
          `staged rootfs (${disk.bytes} bytes) exceeds Firecracker jailer maxFsizeBytes (${maxFsizeBytes}); pass a larger maxFsizeBytes or smaller --size-mib`,
        );
      }

      const configPath = writeAtomicStagedFile(
        join(jailRoot, 'config.json'),
        `${JSON.stringify(plan.vmConfig, null, 2)}\n`,
        {
          approvedRoots: normalizedRoots,
          realVault,
          mode: 0o640,
          chownUid: uid,
          chownGid: gid,
          createdDirs,
        },
      );
      createdFiles.push(configPath);

      const consoleLogPath = writeAtomicStagedFile(
        join(jailRoot, 'console.log'),
        '',
        {
          approvedRoots: normalizedRoots,
          realVault,
          mode: 0o640,
          chownUid: uid,
          chownGid: gid,
          createdDirs,
        },
      );
      createdFiles.push(consoleLogPath);

      if (shouldChown) {
        chmodSync(jailRoot, 0o750);
        chownSync(jailRoot, uid, gid);
      }

      return {
        backend: 'firecracker',
        jailRoot,
        kernelPath: kernel.path,
        kernelSha256: kernel.sha256,
        workDiskPath: disk.path,
        rootfsSha256: disk.sha256,
        configPath,
        consoleLogPath,
        createdFiles: [...createdFiles],
        cleanup,
      };
    }

    // macOS sandboxed vfkit staging
    // 日本語: macOS のサンドボックス化された vfkit 向けの資産配置。
    const parsed = parseVfkitPlanPaths(plan);
    if (!parsed.initramfsPath) {
      throw new Error('vfkit plan bootloader must declare an initrd path');
    }
    if (!sourceInitramfsPath) {
      throw new Error('vfkit staging requires sourceInitramfsPath');
    }
    if (!parsed.seatbeltProfile) {
      throw new Error('vfkit plan must declare a Seatbelt profile path');
    }
    if (parsed.pocDir) {
      ensureApprovedDir('vfkit pocDir', parsed.pocDir, 0o700, {
        requirePrivateLeaf: true,
        trackOwnedRuntimeDir: true,
      });
    }
    if (parsed.socketDir) {
      ensureApprovedDir('vfkit socketDir', parsed.socketDir, 0o700, {
        requirePrivateLeaf: true,
        trackOwnedRuntimeDir: true,
      });
    }
    if (parsed.homeDir) {
      ensureApprovedDir('vfkit homeDir', parsed.homeDir, 0o700, {
        requirePrivateLeaf: true,
        trackOwnedRuntimeDir: true,
      });
    }
    if (parsed.tmpDir) {
      ensureApprovedDir('vfkit tmpDir', parsed.tmpDir, 0o700, {
        requirePrivateLeaf: true,
        trackOwnedRuntimeDir: true,
      });
    }

    const kernel = copyIsolatedAsset(sourceKernelPath, plan.kernelPath, {
      approvedRoots: normalizedRoots,
      vaultDir: realVault,
      mode: 0o600,
      createdDirs,
    });
    createdFiles.push(kernel.path);

    const initramfs = copyIsolatedAsset(
      sourceInitramfsPath,
      parsed.initramfsPath,
      {
        approvedRoots: normalizedRoots,
        vaultDir: realVault,
        mode: 0o600,
        createdDirs,
      },
    );
    createdFiles.push(initramfs.path);

    const disk = copyIsolatedAsset(
      sourceRootfsPath,
      plan.ownershipTemplate.workDiskPath,
      {
        approvedRoots: normalizedRoots,
        vaultDir: realVault,
        mode: 0o600,
        createdDirs,
      },
    );
    createdFiles.push(disk.path);

    // 【補足】Seatbelt プロファイルが既に存在する場合は上書きせず、(1) 承認済みルート内であること、
    // (2) 期待する内容と完全一致すること、(3) macOS 上なら実際に閉じ込めが効くこと、を検証する。
    // 存在しない場合は読み取り専用（0400）で新規に書き出す。
    let seatbeltProfilePath = parsed.seatbeltProfile;
    const expectedProfile = renderVfkitSeatbeltProfile({
      vfkitBin: parsed.vfkitBin,
    });
    let existingProfileStat = null;
    try {
      existingProfileStat = lstatSync(seatbeltProfilePath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(
          `existing vfkit Seatbelt profile unreadable (${error.code})`,
        );
      }
    }
    if (existingProfileStat !== null) {
      assertApprovedDestination(
        'vfkit Seatbelt profile',
        seatbeltProfilePath,
        normalizedRoots,
        realVault,
      );
      const check = readSingleLinkFile(seatbeltProfilePath);
      if (check.error) {
        throw new Error(
          `existing vfkit Seatbelt profile rejected (${check.error})`,
        );
      }
      if (check.text !== expectedProfile) {
        throw new Error(
          'existing vfkit Seatbelt profile does not match the deny-default profile',
        );
      }
      if (process.platform === 'darwin') {
        const probe = probeSeatbeltEnforcement({
          seatbeltProfilePath,
          vfkitBin: parsed.vfkitBin,
        });
        if (!probe.enforcing) {
          throw new Error(
            `existing vfkit Seatbelt profile failed live enforcement probe (${probe.reasons.join(', ')})`,
          );
        }
      }
    } else {
      seatbeltProfilePath = writeAtomicStagedFile(
        seatbeltProfilePath,
        expectedProfile,
        {
          approvedRoots: normalizedRoots,
          realVault,
          mode: 0o400,
          createdDirs,
        },
      );
      createdFiles.push(seatbeltProfilePath);
    }

    return {
      backend: 'vfkit',
      kernelPath: kernel.path,
      kernelSha256: kernel.sha256,
      initramfsPath: initramfs.path,
      initramfsSha256: initramfs.sha256,
      workDiskPath: disk.path,
      rootfsSha256: disk.sha256,
      seatbeltProfilePath,
      createdFiles: [...createdFiles],
      cleanup,
    };
  } catch (error) {
    // 【補足】どこかで例外が出たら、ここまでに作ったものをすべて削除してから例外を再送出する。
    cleanup();
    throw error;
  }
}
